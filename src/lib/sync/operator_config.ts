import { normalizePath, App } from "obsidian";

import { getConfigSyncCustomDirs, hashContent, dump, dumpError, configIsPathExcluded, isPathInConfigSyncDirs, showSyncNotice, isInWhitelist, readFileSnapshot, checkAndNotifyCaseConflict, parseRules, isPathMatch, SyncRule, isSyncRulesFilePath, isSyncRulesAncestor } from "../utils/helpers";
import { SyncLogManager } from "./sync_log_manager";
import { ReceiveMessage, ReceiveMtimeMessage, ReceivePathMessage, SyncEndData } from "../utils/types";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";


/**
 * 排除监听文件的常量（针对 .obsidian 根目录）
 */
export const CONFIG_ROOT_FILES_EXCLUDE = ["workspace.json", "workspace-mobile.json"];
export const CONFIG_PLUGIN_EXTS_TO_WATCH = [".json", ".js", ".css"];
export const CONFIG_THEME_EXTS_TO_WATCH = [".css", ".json"];

// 已知非 UTF-8 二进制文件扩展名：无论位于 .obsidian 还是自定义配置目录均拒绝进入 SettingSync，
// 避免 TextDecoder("utf-8", { fatal: true }) 陷入死循环报错（Issue #278 / P1-2）
const CONFIG_BINARY_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|ico|pdf|zip|gz|tar|7z|rar|sqlite|sqlite3|db|wasm|ttf|otf|woff2?|mp3|mp4|mov|avi|wav|ogg|m4a|flac|exe|dll|so|dylib|node|bin|dat)$/i;

// 第三方插件原子写入/锁/缓存临时产物：不应纳入 SettingSync，避免启动期瞬时消失导致整轮报错
const CONFIG_TEMP_ARTIFACT_RE = /(?:^|\/)(?:~\$|\.#)|(?:\.(?:tmp|temp|lock|swp|swo|part|crdownload|bak|orig|wal|shm)|-wal|-shm|~)$/i;

// 每路径静默自动重试计数（遇到插件并发写/瞬时文件锁时先自动退避重试，实在不行再报红提示）
const transientConfigReadAttempts = new Map<string, number>();
const MAX_SILENT_CONFIG_RETRIES = 3;
const SILENT_CONFIG_RETRY_DELAYS = [1500, 4000, 8000];

// 实时配置写操作 ACK 看门狗：防止 SettingModify/SettingDelete 丢 ACK 时长期占用并发槽位
const LIVE_CONFIG_ACK_TIMEOUT_MS = 30000;
const configAckTimers = new WeakMap<FastSync, Map<string, number>>();

function getConfigAckTimeoutMs(plugin: FastSync): number {
    const custom = (plugin as FastSync & { liveAckTimeoutMs?: number }).liveAckTimeoutMs;
    return typeof custom === "number" && custom > 0 ? custom : LIVE_CONFIG_ACK_TIMEOUT_MS;
}

function clearConfigAckWatchdog(plugin: FastSync, key: string): void {
    const timers = configAckTimers.get(plugin);
    const timer = timers?.get(key);
    if (timer !== undefined) {
        window.clearTimeout(timer);
        timers?.delete(key);
    }
}

export function clearAllConfigAckWatchdogs(plugin: FastSync): void {
    const timers = configAckTimers.get(plugin);
    if (timers) {
        for (const timer of timers.values()) window.clearTimeout(timer);
        timers.clear();
    }
}

function scheduleConfigAckWatchdog(plugin: FastSync, key: string, onTimeout: () => void): void {
    clearConfigAckWatchdog(plugin, key);
    let timers = configAckTimers.get(plugin);
    if (!timers) {
        timers = new Map<string, number>();
        configAckTimers.set(plugin, timers);
    }
    const timer = window.setTimeout(() => {
        configAckTimers.get(plugin)?.delete(key);
        if (plugin.unloaded) return;
        onTimeout();
    }, getConfigAckTimeoutMs(plugin));
    timers.set(key, timer);
}

// .obsidian 目录内允许通过 SettingSync 同步的 UTF-8 文本配置/字典/样式扩展名（Issue #278）
const CONFIG_TEXT_EXT_RE = /\.(json|jsonc|jsonl|js|mjs|cjs|css|md|canvas|base|yaml|yml|txt|csv|ts|svg|html|htm|xml|toml|ini|conf|cfg|properties|env|dict|aff|dic|plist|sh|bat|ps1|lua|py|rb|sql|graphql|gql|scss|less|styl)$/i;

const REGEX_META_RE = /[.*+?^${}()|[\]\\]/;

function couldWhitelistMatchDescendant(dir: string, whitelist: SyncRule[]): boolean {
    if (whitelist.length === 0) return false;
    const normalizedDir = dir.replace(/\\/g, "/").replace(/\/+$/, "");
    for (const rule of whitelist) {
        if (isPathMatch(normalizedDir, rule.pattern, rule.caseSensitive)) {
            return true;
        }
        const normalizedPattern = rule.pattern.replace(/\\/g, "/").replace(/\/+$/, "");
        if (REGEX_META_RE.test(normalizedPattern)) {
            return true;
        }
        const d = rule.caseSensitive ? normalizedDir : normalizedDir.toLowerCase();
        const p = rule.caseSensitive ? normalizedPattern : normalizedPattern.toLowerCase();
        if (p === d || p.startsWith(d + "/")) {
            return true;
        }
    }
    return false;
}

/**
 * 配置操作函数导出
 */

let reloadTimer: number | null = null;
const pendingConfigUpdates = new Map<string, { data: string; current: () => boolean }>();
const ignoredConfigReleaseTimers = new Map<FastSync, Map<string, { timer: number; count: number; deadline: number }>>();

/**
 * 取消某路径上待执行的延迟解除忽略定时器，并结算其持有的忽略计数
 * Cancel any pending delayed-release timer for a config path and settle its held ignore count
 */
function cancelPendingIgnoredConfigRelease(plugin: FastSync, normalizedPath: string): void {
    const pluginTimers = ignoredConfigReleaseTimers.get(plugin);
    const pending = pluginTimers?.get(normalizedPath);
    if (!pending) return;
    window.clearTimeout(pending.timer);
    pluginTimers?.delete(normalizedPath);
    if (pluginTimers && pluginTimers.size === 0) {
        ignoredConfigReleaseTimers.delete(plugin);
    }
    for (let i = 0; i < pending.count; i++) {
        plugin.removeIgnoredConfigFile(normalizedPath);
    }
}

/**
 * 写入或重载配置文件前登记忽略状态；若同一路径存在待执行的延迟解除定时器则先取消，防止过早移除
 * Mark a config path as ignored before write/reload, canceling any pending release timer to avoid premature removal
 */
function acquireIgnoredConfigFile(plugin: FastSync, normalizedPath: string): void {
    cancelPendingIgnoredConfigRelease(plugin, normalizedPath);
    plugin.addIgnoredConfigFile(normalizedPath);
}

/**
 * 延迟解除配置文件的忽略状态，避免写盘或重载后 Obsidian / 第三方插件触发的 raw 回声事件回传服务端
 * Release a config path from ignoredConfigFiles after a delay to suppress post-write / post-reload raw event echoes
 */
export function releaseIgnoredConfigFileDelayed(plugin: FastSync, normalizedPath: string, delayMs = 800): void {
    if (plugin.unloaded) {
        cancelPendingIgnoredConfigRelease(plugin, normalizedPath);
        plugin.removeIgnoredConfigFile(normalizedPath);
        return;
    }
    let pluginTimers = ignoredConfigReleaseTimers.get(plugin);
    if (!pluginTimers) {
        pluginTimers = new Map();
        ignoredConfigReleaseTimers.set(plugin, pluginTimers);
    }
    const existing = pluginTimers.get(normalizedPath);
    const now = Date.now();
    let releaseCount = 1;
    let effectiveDelay = delayMs;
    if (existing) {
        window.clearTimeout(existing.timer);
        releaseCount += existing.count;
        effectiveDelay = Math.max(delayMs, existing.deadline - now);
    }
    const deadline = now + effectiveDelay;
    const timer = window.setTimeout(() => {
        const currentTimers = ignoredConfigReleaseTimers.get(plugin);
        const entry = currentTimers?.get(normalizedPath);
        if (!entry || entry.timer !== timer) return;
        currentTimers?.delete(normalizedPath);
        if (currentTimers && currentTimers.size === 0) {
            ignoredConfigReleaseTimers.delete(plugin);
        }
        for (let i = 0; i < entry.count; i++) {
            plugin.removeIgnoredConfigFile(normalizedPath);
        }
    }, effectiveDelay);
    pluginTimers.set(normalizedPath, { timer, count: releaseCount, deadline });
}

/**
 * 清理模块级 reloadTimer 及延迟解除忽略定时器（插件卸载时调用，避免定时器在插件卸载后仍触发回调）
 * Clean up module-level reloadTimer and delayed ignored-config release timers (called on plugin unload
 * to prevent timer callbacks from firing after the plugin instance has been unloaded)
 */
export const cleanupConfigReloadTimer = function (): void {
    if (reloadTimer) {
        window.clearTimeout(reloadTimer);
        reloadTimer = null;
    }
    pendingConfigUpdates.clear();
    for (const [plugin, pluginTimers] of ignoredConfigReleaseTimers.entries()) {
        for (const [normalizedPath, entry] of pluginTimers.entries()) {
            window.clearTimeout(entry.timer);
            for (let i = 0; i < entry.count; i++) {
                plugin.removeIgnoredConfigFile(normalizedPath);
            }
        }
        pluginTimers.clear();
    }
    ignoredConfigReleaseTimers.clear();
};

// Recheck scope and rules after asynchronous reads and slot contention.
function liveConfigGuard(plugin: FastSync, path: string) {
    const {api, apiToken, vault} = plugin.settings;
    const socket = plugin.websocket?.ws;
    return () => !plugin.unloaded && plugin.websocket?.ws === socket && socket?.readyState === 1 &&
        plugin.settings.api === api && plugin.settings.apiToken === apiToken && plugin.settings.vault === vault &&
        plugin.settings.configSyncEnabled && !plugin.settings.readonlySyncEnabled && configShouldSyncFile(path, plugin);
}

export const configModify = async function (path: string, plugin: FastSync, eventEnter: boolean = false, content?: string) {
    if (plugin.settings.configSyncEnabled == false || plugin.settings.readonlySyncEnabled) return;
    const isVirtual = path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalizedPath = isVirtual ? path : normalizePath(path);
    if (!isPathInConfigSyncDirs(normalizedPath, plugin)) return;
    if (eventEnter && plugin.ignoredConfigFiles.has(normalizedPath)) return;
    if (!configShouldSyncFile(normalizedPath, plugin)) return;

    // 如果是文件系统事件（无 content），拦截 LocalStorage 虚拟路径
    if (content === undefined && isVirtual) return;

    // 未解决的配置冲突锁住该路径，避免本地自动上传在用户选择前覆盖远端
    // Keep unresolved config conflicts from auto-uploading over the remote copy
    if (plugin.configConflictManager?.isBlocked(normalizedPath)) {
        dump(`ConfigModify skipped (unresolved config conflict): ${normalizedPath}`);
        return false;
    }

    plugin.syncState?.pendingConfigComparisons?.delete(normalizedPath);
    const canSend = liveConfigGuard(plugin, normalizedPath);
    plugin.addIgnoredConfigFile(normalizedPath);
    try {
        let contentStr = content || "";
        let contentHash = "";
        let mtime = 0;
        let ctime = 0;

        if (content !== undefined) {
            // 直接使用传入的内容（通常是 LocalStorage）
            contentHash = hashContent(content);
            mtime = Date.now();
            ctime = Date.now();
        } else {
            // 从文件系统读取；统一快照以真实读取字节处理 Android stat.size=0，
            // 并校验读前后 stat 一致性，避免启动期其他插件正在写入配置时读到半成品或误报失败
            try {
                const res = await readStableConfigSnapshot(plugin.app, normalizedPath, { includeContent: true, verifyConsistency: true, ms: 12000 });
                if (res.status === "ok") {
                    transientConfigReadAttempts.delete(normalizedPath);
                    contentHash = res.snapshot.hash;
                    contentStr = res.snapshot.text ?? "";
                    mtime = res.snapshot.mtime;
                    ctime = res.snapshot.ctime;
                } else if (res.status === "busy") {
                    const attempt = (transientConfigReadAttempts.get(normalizedPath) ?? 0) + 1;
                    if (attempt <= MAX_SILENT_CONFIG_RETRIES) {
                        transientConfigReadAttempts.set(normalizedPath, attempt);
                        const delay = SILENT_CONFIG_RETRY_DELAYS[attempt - 1] ?? 4000;
                        dump(`[ConfigModify] Config busy (${attempt}/${MAX_SILENT_CONFIG_RETRIES}), auto-retrying in ${delay}ms: ${normalizedPath}`);
                        plugin.configManager?.scheduleDeferredPath?.(normalizedPath, delay, eventEnter);
                        plugin.smartSync?.configChanged?.(normalizedPath);
                        return;
                    }
                    transientConfigReadAttempts.delete(normalizedPath);
                    plugin.smartSync?.retryTransfer(normalizedPath, true);
                    SyncLogManager.getInstance().addLog('send', 'ConfigModify', `读取配置失败（文件持续被占用，自动重试未成功）· ${normalizedPath}`, 'error', normalizedPath);
                    return;
                }
            } catch (error) {
                const attempt = (transientConfigReadAttempts.get(normalizedPath) ?? 0) + 1;
                if (attempt <= MAX_SILENT_CONFIG_RETRIES) {
                    transientConfigReadAttempts.set(normalizedPath, attempt);
                    const delay = SILENT_CONFIG_RETRY_DELAYS[attempt - 1] ?? 4000;
                    dump(`[ConfigModify] Transient read error (${attempt}/${MAX_SILENT_CONFIG_RETRIES}), auto-retrying in ${delay}ms: ${normalizedPath}`, error);
                    plugin.configManager?.scheduleDeferredPath?.(normalizedPath, delay, eventEnter);
                    plugin.smartSync?.configChanged?.(normalizedPath);
                    return;
                }
                transientConfigReadAttempts.delete(normalizedPath);
                plugin.smartSync?.retryTransfer(normalizedPath, true);
                dumpError("读取配置文件出错:", error);
                SyncLogManager.getInstance().addLog('send', 'ConfigModify', `读取配置失败 · ${normalizedPath} · ${String(error)}`, 'error', normalizedPath);
            }
        }

        if (contentHash === "" || mtime === 0) {
            return;
        }

        // --- 哈希校验：相同内容即使 mtime 改变也无需再次上传，避免插件重写配置导致回声 ---
        const savedHash = plugin.configHashManager?.getPathHash(normalizedPath);
        if (savedHash === contentHash) {
            if (plugin.configManager && !isVirtual) {
                plugin.configManager.updateFileState(normalizedPath, mtime);
            }
            dump(`Config modify intercepted (content unchanged): ${normalizedPath}`);
            return;
        }

        const data = {
            vault: plugin.settings.vault,
            path: normalizedPath,
            pathHash: hashContent(normalizedPath),
            content: contentStr,
            contentHash: contentHash,
            mtime: mtime,
            ctime: ctime,
        };

        const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath);
        if (!acquired) return;
        if (!canSend()) {
            plugin.concurrencyLimiter.releaseSlot(normalizedPath);
            return;
        }

        plugin.pendingConfigDeleteAcks.delete(normalizedPath);
        plugin.pendingConfigModifies.set(normalizedPath, contentHash);
        plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);

        const sent = await plugin.websocket.SendMessage("SettingModify", data).catch(() => false);
        if (!sent) {
            plugin.smartSync?.retryTransfer(normalizedPath, true);
            plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        } else {
            scheduleConfigAckWatchdog(plugin, `modify:${normalizedPath}`, () => {
                dump(`[LiveAckWatchdog] SettingModifyAck timeout for ${normalizedPath}; releasing slot`);
                plugin.concurrencyLimiter.releaseSlot(normalizedPath);
                plugin.smartSync?.retryTransfer(normalizedPath, true);
            });
        }
        return sent;
    } finally {
        plugin.removeIgnoredConfigFile(normalizedPath);
    }
};

export const configDelete = async function (path: string, plugin: FastSync, eventEnter: boolean = false) {
    if (plugin.settings.configSyncEnabled == false || plugin.settings.readonlySyncEnabled) return;
    const isVirtual = path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalizedPath = isVirtual ? path : normalizePath(path);
    if (!isPathInConfigSyncDirs(normalizedPath, plugin)) return;
    if (eventEnter && plugin.ignoredConfigFiles.has(normalizedPath)) return;
    if (!configShouldSyncFile(normalizedPath, plugin)) return;

    // --- 新增：删除拦截 ---
    if (plugin.lastSyncPathDeleted.has(normalizedPath)) {
        dump(`Config delete intercepted: ${normalizedPath}`);
        return;
    }

    plugin.syncState?.pendingConfigComparisons?.delete(normalizedPath);
    const canSend = liveConfigGuard(plugin, normalizedPath);
    plugin.addIgnoredConfigFile(normalizedPath);
    try {
        const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath);
        if (!acquired) return;
        if (!canSend()) {
            plugin.concurrencyLimiter.releaseSlot(normalizedPath);
            return;
        }

        const data = {
            vault: plugin.settings.vault,
            path: normalizedPath,
            pathHash: hashContent(normalizedPath),
        };
        const sent = await plugin.websocket.SendMessage("SettingDelete", data, undefined, () => {
            // 消息真正写入 TCP 缓冲区后加入 pending set，等待 SettingDeleteAck 再删 hash
            plugin.pendingConfigDeleteAcks.add(normalizedPath);
        });
        if (!sent) {
            plugin.smartSync?.retryTransfer(normalizedPath, true);
            plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        } else {
            scheduleConfigAckWatchdog(plugin, `delete:${normalizedPath}`, () => {
                dump(`[LiveAckWatchdog] SettingDeleteAck timeout for ${normalizedPath}; releasing slot`);
                plugin.pendingConfigDeleteAcks.delete(normalizedPath);
                plugin.concurrencyLimiter.releaseSlot(normalizedPath);
                plugin.smartSync?.retryTransfer(normalizedPath, true);
            });
        }
    } finally {
        plugin.removeIgnoredConfigFile(normalizedPath);
    }
};

// A local file watcher may ignore our writes. Incoming server changes must instead
// wait for earlier changes to that path. Keep these slots independent of outbound
// uploads: a queued mtime may itself be the acknowledgement that releases one.
type ConfigQueue = {
    tails: Map<string, Promise<void>>;
    available: number;
    waiting: Array<() => void>;
};
const configQueues = new WeakMap<FastSync, ConfigQueue>();
const uploadQueues = new WeakMap<FastSync, ConfigQueue>();

function orderedConfigChange<T extends { path: string; context?: string }>(
    apply: (data: T, plugin: FastSync, current: () => boolean) => Promise<void>,
    queues = configQueues
) {
    return async (data: T, plugin: FastSync) => {
        if (!plugin.settings.configSyncEnabled || plugin.unloaded) return;
        const path = data.path.startsWith(plugin.localStorageManager.syncPathPrefix) ? data.path : normalizePath(data.path);
        const { api, apiToken, vault } = plugin.settings;
        const socket = plugin.websocket?.ws;
        const sameScope = () => !plugin.unloaded && plugin.settings.api === api &&
            plugin.settings.apiToken === apiToken && plugin.settings.vault === vault;
        const current = () => sameScope() && (!data.context || data.context === plugin.syncState.activeSyncContext) && plugin.settings.configSyncEnabled && plugin.websocket?.ws === socket &&
            (!socket || socket.readyState === 1);
        let queue = queues.get(plugin);
        if (!queue) {
            queue = { tails: new Map(), available: 4, waiting: [] };
            queues.set(plugin, queue);
        }
        const q = queue;
        if (current()) plugin.syncState?.pendingConfigComparisons?.delete(path);
        const previous = q.tails.get(path);
        const work = async () => {
            if (q.available) q.available--;
            else await new Promise<void>(resolve => q.waiting.push(resolve));
            try {
                if (current()) await apply(data, plugin, current);
                if (!current() && sameScope()) plugin.smartSync?.retryTransfer(path, true);
            } finally {
                const next = q.waiting.shift();
                if (next) next();
                else q.available++;
            }
        };
        const task = (previous ?? Promise.resolve()).then(work, work);
        q.tails.set(path, task);
        try {
            await task;
        } finally {
            if (q.tails.get(path) === task) q.tails.delete(path);
        }
    };
}

function isConfigBaselineConfirmed(plugin: FastSync, path: string, hash: string): boolean {
    const manager = plugin.configHashManager;
    if (!manager) return false;
    if (typeof manager.hasConfirmedBaseline === "function") {
        return manager.hasConfirmedBaseline(path, hash);
    }
    return !!manager.wasConfirmed?.(path, hash);
}

export const receiveConfigSyncModify = orderedConfigChange(async function (data: ReceiveMessage, plugin: FastSync, current: () => boolean) {
    if (plugin.settings.configSyncEnabled == false) return;

    const isVirtual = data.path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalizedPath = isVirtual ? data.path : normalizePath(data.path);

    if (!isPathInConfigSyncDirs(normalizedPath, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        return;
    }

    if (!configShouldSyncFile(normalizedPath, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        return;
    }

    acquireIgnoredConfigFile(plugin, normalizedPath);
    try {
        // 拦截 LocalStorage 更新
        if (isVirtual) {
            const key = plugin.localStorageManager.pathToKey(normalizedPath);
            const value = key === null ? null : plugin.localStorageManager.getItemValue(key);
            if (plugin.configConflictManager?.has(normalizedPath)) {
                const remoteContent = data.content || "";
                const remoteHash = data.contentHash || hashContent(remoteContent);
                if (value !== null && value === remoteContent && (!data.contentHash || hashContent(value) === data.contentHash)) {
                    dump(`[FastSync] Config already matches server hash, converging cleanly: ${normalizedPath}`);
                    if (plugin.configHashManager && plugin.configHashManager.isReady()) {
                        const mtime = data.mtime || Date.now();
                        plugin.configHashManager.setFileHash(normalizedPath, remoteHash, mtime, remoteContent.length);
                        plugin.configHashManager.confirm?.(normalizedPath, remoteHash);
                        plugin.lastSyncMtime.set(normalizedPath, mtime);
                    }
                    plugin.pendingConfigModifies.delete(normalizedPath);
                    plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);
                    plugin.pendingConfigDeleteAcks.delete(normalizedPath);
                    await plugin.configConflictManager.drop(normalizedPath, true);
                    plugin.websocket?.confirmApplied?.(data.receipt);
                    return;
                }
                if (value !== null) {
                    await plugin.configConflictManager.recordConflict({
                        path: normalizedPath,
                        localContent: value,
                        remoteContent,
                        remoteHash,
                        remoteMtime: data.mtime || 0,
                        remoteCtime: data.ctime || 0,
                        reason: "localStorage",
                    });
                    return;
                }
            }
            if (plugin.smartSync?.protectLocal?.()) {
                if (value !== null && value !== data.content &&
                    (plugin.pendingConfigModifies.has(normalizedPath) ||
                     !isConfigBaselineConfirmed(plugin, normalizedPath, hashContent(value)))) {
                    if (plugin.configConflictManager) {
                        await plugin.configConflictManager.recordConflict({
                            path: normalizedPath,
                            localContent: value,
                            remoteContent: data.content || "",
                            remoteHash: data.contentHash || hashContent(data.content || ""),
                            remoteMtime: data.mtime || 0,
                            remoteCtime: data.ctime || 0,
                            reason: "localStorage",
                        });
                        return;
                    }
                    throw Error("此设备的设置有未同步的变化，已保留：" + normalizedPath);
                }
            }
            const updated = await plugin.localStorageManager.handleReceivedUpdate(normalizedPath, data.content);
            if (current() && updated) {
                if (data.context && plugin.syncState.appliedConfig) plugin.syncState.appliedConfig.modify++;
                if (plugin.configHashManager && plugin.configHashManager.isReady()) {
                    const mtime = data.mtime || Date.now();
                    const size = data.content?.length || 0;
                    const hash = data.contentHash || hashContent(data.content || "");
                    plugin.configHashManager.setFileHash(normalizedPath, hash, mtime, size);
                    plugin.configHashManager.confirm?.(normalizedPath, hash);
                    plugin.lastSyncMtime.set(normalizedPath, mtime);
                }
                plugin.pendingConfigModifies.delete(normalizedPath);
                plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);
                plugin.pendingConfigDeleteAcks.delete(normalizedPath);
            }
            return;
        }

        const folder = normalizedPath.split("/").slice(0, -1).join("/");
        if (folder !== "") {
            const fullFolderPath = normalizePath(folder);
            if (!(await configRead(fullFolderPath, () => plugin.app.vault.adapter.exists(fullFolderPath)))) {
                if (!current()) return;
                await plugin.app.vault.adapter.mkdir(fullFolderPath);
            }
        }

        // Fail-safe：写盘前检查本地是否有未推送的编辑，避免服务端推送盲覆盖用户刚做的改动
        const hasPendingLocalEdit = plugin.pendingConfigModifies.has(normalizedPath);
        let hasDivergedSinceLastSync = false;
        let localContentHash: string | null = null;
        let localSnapshot: Awaited<ReturnType<typeof readFileSnapshot>> = null;
        const existingStat = await configRead(normalizedPath, () => plugin.app.vault.adapter.stat(normalizedPath));

        // 已记录配置冲突：只刷新远端快照或检测收敛，绝不覆盖本地内容
        // Existing config conflict: refresh remote snapshot or converge without overwriting local
        if (plugin.configConflictManager?.has(normalizedPath)) {
            if (!existingStat) {
                await plugin.configConflictManager.recordConflict({
                    path: normalizedPath,
                    localContent: "",
                    remoteContent: data.content || "",
                    remoteHash: data.contentHash || hashContent(data.content || ""),
                    remoteMtime: data.mtime || 0,
                    remoteCtime: data.ctime || 0,
                    reason: "modify",
                });
                return;
            }
            const conflictSnapshot = await configRead(normalizedPath, () => readFileSnapshot(plugin.app, normalizedPath, { includeContent: true }), 30000);
            if (!current()) return;
            const remoteContent = data.content || "";
            const localConflictHash = conflictSnapshot?.hash ?? null;
            if (conflictSnapshot?.text === remoteContent &&
                (!data.contentHash || localConflictHash === data.contentHash)) {
                dump(`[FastSync] Config already matches server hash, converging cleanly: ${normalizedPath}`);
                const effectiveMtime = existingStat.mtime || data.mtime || 0;
                const conflictHash = data.contentHash || localConflictHash || hashContent(remoteContent);
                if (plugin.configHashManager && plugin.configHashManager.isReady()) {
                    plugin.configHashManager.setFileHash(normalizedPath, conflictHash, effectiveMtime, conflictSnapshot?.size ?? existingStat.size ?? 0);
                    plugin.configHashManager.confirm?.(normalizedPath, conflictHash);
                    plugin.lastSyncMtime.set(normalizedPath, data.mtime || effectiveMtime);
                }
                plugin.configManager?.updateFileState(normalizedPath, effectiveMtime);
                plugin.pendingConfigModifies.delete(normalizedPath);
                plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);
                plugin.pendingConfigDeleteAcks.delete(normalizedPath);
                await plugin.configConflictManager.drop(normalizedPath, true);
                plugin.websocket?.confirmApplied?.(data.receipt);
                return;
            }
            await plugin.configConflictManager.recordConflict({
                path: normalizedPath,
                localContent: conflictSnapshot?.text ?? "",
                remoteContent,
                remoteHash: data.contentHash || hashContent(remoteContent),
                remoteMtime: data.mtime || 0,
                remoteCtime: data.ctime || 0,
                reason: "modify",
            });
            return;
        }

        if (!hasPendingLocalEdit && existingStat) {
            const knownBaseHash = plugin.configHashManager.getPathHash(normalizedPath);
            if (knownBaseHash !== null || plugin.smartSync?.protectLocal?.()) {
                localSnapshot = await configRead(normalizedPath, () => readFileSnapshot(plugin.app, normalizedPath, { includeContent: true }), 30000);
                localContentHash = localSnapshot?.hash ?? null;
                hasDivergedSinceLastSync = localContentHash !== knownBaseHash ||
                    (!!plugin.smartSync?.protectLocal?.() && (!knownBaseHash ||
                        !isConfigBaselineConfirmed(plugin, normalizedPath, knownBaseHash)));
            }
        }

        // A delta can echo our own upload after the previous round's read watermark.
        // Do not rewrite/reload an unchanged file. A sampled hash alone is insufficient.
        if (!hasPendingLocalEdit && !hasDivergedSinceLastSync && existingStat &&
            data.contentHash && localContentHash === data.contentHash &&
            typeof data.content === "string" && localSnapshot?.text === data.content) {
            if (!current()) return;
            plugin.configHashManager.setFileHash(normalizedPath, data.contentHash, existingStat.mtime, localSnapshot?.size ?? existingStat.size);
            plugin.configHashManager.confirm?.(normalizedPath, data.contentHash);
            plugin.configManager?.updateFileState(normalizedPath, existingStat.mtime);
            plugin.websocket?.confirmApplied?.(data.receipt);
            dump(`[ConfigSync] Identical replay, no disk write: ${normalizedPath} context=${data.context ?? "live"}`);
            return;
        }

        if (!current()) return;
        if (hasPendingLocalEdit || hasDivergedSinceLastSync) {
            // P1-10: 若本地内容哈希与服务端一致，说明已收敛，直接更新状态而不产生误报冲突
            if (existingStat) {
                if (localContentHash === null || localSnapshot === null) {
                    localSnapshot = await configRead(normalizedPath, () => readFileSnapshot(plugin.app, normalizedPath, { includeContent: true }), 30000);
                    localContentHash = localSnapshot?.hash ?? null;
                }
                if (!current()) return;
                if (data.contentHash && localContentHash === data.contentHash &&
                    localSnapshot?.text === data.content) {
                    if (!current()) return;
                    dump(`[FastSync] Config already matches server hash, converging cleanly: ${normalizedPath}`);
                    const effectiveMtime = existingStat.mtime || data.mtime || 0;
                    if (plugin.configHashManager && plugin.configHashManager.isReady()) {
                        plugin.configHashManager.setFileHash(normalizedPath, data.contentHash, effectiveMtime, localSnapshot?.size ?? existingStat.size ?? 0);
                        plugin.configHashManager.confirm?.(normalizedPath, data.contentHash);
                        plugin.lastSyncMtime.set(normalizedPath, effectiveMtime);
                    }
                    plugin.configManager?.updateFileState(normalizedPath, effectiveMtime);
                    plugin.pendingConfigModifies.delete(normalizedPath);
                    plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);
                    plugin.pendingConfigDeleteAcks.delete(normalizedPath);
                    plugin.websocket?.confirmApplied?.(data.receipt);
                    await plugin.configConflictManager?.drop(normalizedPath, true);
                    return;
                }
            }

            if (plugin.configConflictManager) {
                let conflictLocalContent = localSnapshot?.text ?? "";
                if (!localSnapshot && existingStat) {
                    localSnapshot = await configRead(normalizedPath, () => readFileSnapshot(plugin.app, normalizedPath, { includeContent: true }), 30000);
                    if (!current()) return;
                    conflictLocalContent = localSnapshot?.text ?? "";
                } else if (!existingStat) {
                    conflictLocalContent = "";
                }
                await plugin.configConflictManager.recordConflict({
                    path: normalizedPath,
                    localContent: conflictLocalContent,
                    remoteContent: data.content || "",
                    remoteHash: data.contentHash || hashContent(data.content || ""),
                    remoteMtime: data.mtime || 0,
                    remoteCtime: data.ctime || 0,
                    reason: "modify",
                });
                return;
            }

            if (plugin.smartSync?.protectLocal?.()) {
                plugin.configSyncTasks.failed++;
                plugin.smartSync.retryTransfer(normalizedPath, true);
            }
            dump(`[FastSync] Skip config overwrite, local unsynced edit detected: ${normalizedPath}`);
            showSyncNotice($("ui.status.config_conflict_protected", { path: normalizedPath }), 8000, { tone: "warning" });
            SyncLogManager.getInstance().addLog('receive', 'ConfigModifyConflict', `本地配置存在未同步的改动，跳过服务端覆盖，等待下一轮同步处理冲突: ${normalizedPath}`, 'cancelled', normalizedPath);
            return;
        }

        if (!configShouldSyncFile(normalizedPath, plugin)) return;
        await plugin.app.vault.adapter.write(normalizedPath, data.content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) });

        if (!current()) return;
        if (data.context && plugin.syncState.appliedConfig) plugin.syncState.appliedConfig.modify++;
        if (isSyncRulesFilePath(plugin, normalizedPath)) {
            await plugin.reloadSyncRulesFromFile();
        }

        if (!current()) return;
        await configReload(normalizedPath, plugin, false, data.content);

        // P2-9: 写盘后优先以磁盘实际 stat.mtime 为准（部分移动端/文件系统不支持自定义 mtime）
        const stat = await configRead(normalizedPath, () => plugin.app.vault.adapter.stat(normalizedPath));
        if (!current()) return;
        const effectiveMtime = stat?.mtime || data.mtime || 0;
        // Android 个别文件 stat.size=0；刚写入的正文长度是可靠的真实大小兜底。
        const contentBytes = data.content
            ? (typeof TextEncoder !== "undefined" ? new TextEncoder().encode(data.content).byteLength : data.content.length)
            : 0;
        const effectiveSize = stat?.size || contentBytes;

        if (plugin.configManager) {
            plugin.configManager.updateFileState(normalizedPath, effectiveMtime);
        }


        if (plugin.configHashManager && plugin.configHashManager.isReady()) {
            plugin.configHashManager.setFileHash(normalizedPath, data.contentHash, effectiveMtime, effectiveSize);
            plugin.configHashManager.confirm?.(normalizedPath, data.contentHash);
            plugin.lastSyncMtime.set(normalizedPath, effectiveMtime);
        }

        plugin.pendingConfigModifies.delete(normalizedPath);
        plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);
        plugin.pendingConfigDeleteAcks.delete(normalizedPath);
        plugin.websocket?.confirmApplied?.(data.receipt);
        SyncLogManager.getInstance().addLog("receive", data.context ? "ConfigAppliedScan" : "ConfigAppliedLive",
            undefined, "success", normalizedPath, plugin.settings.vault, { skipPersist: true });
    } catch (e) {
        if (!current()) return;
        dumpError("[writeConfigFile] error:", e);
        if (!checkAndNotifyCaseConflict(e, normalizedPath, plugin, 'ConfigModify')) {
            SyncLogManager.getInstance().addLog('receive', 'ConfigModify', e instanceof Error ? e.message : String(e), 'error', normalizedPath);
        }
        plugin.smartSync?.retryTransfer(normalizedPath, true);
        plugin.configSyncTasks.failed++;
    } finally {
        releaseIgnoredConfigFileDelayed(plugin, normalizedPath, 800);
        if (current()) plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
    }
});

export const receiveConfigUpload = orderedConfigChange(async function (data: ReceivePathMessage, plugin: FastSync, current: () => boolean) {
    // Issue #275: 入口处即拦截 configSyncEnabled=false 或只读模式，不读取也不上传配置
    if (!plugin.settings.configSyncEnabled || plugin.settings.readonlySyncEnabled) {
        if (plugin.settings.readonlySyncEnabled) {
            dump(`Read-only mode: Intercepted config upload request for ${data.path}`);
        }
        plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        return;
    }

    const isVirtual = data.path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalizedPath = isVirtual ? data.path : normalizePath(data.path);

    if (!isPathInConfigSyncDirs(normalizedPath, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        return;
    }

    if (!configShouldSyncFile(normalizedPath, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        return;
    }
    if (isVirtual) {
        plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        return;
    }
    if (plugin.configConflictManager?.has(normalizedPath)) {
        dump(`[ConfigUpload] Skipped while config conflict is unresolved: ${normalizedPath}`);
        plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        return;
    }

    let contentStr = "";
    let contentHash = "";
    let mtime = 0;
    let ctime = 0;
    let found = false;

    try {
        const res = await readStableConfigSnapshot(plugin.app, normalizedPath, { includeContent: true, ms: 12000 });
        if (res.status === "ok") {
            contentStr = res.snapshot.text ?? "";
            contentHash = res.snapshot.hash;
            mtime = res.snapshot.mtime;
            ctime = res.snapshot.ctime;
            found = true;
        } else if (res.status === "busy") {
            if (!current()) return;
            dump(`[ConfigUpload] Config file is actively being written, deferring upload: ${normalizedPath}`);
            plugin.configManager?.scheduleDeferredPath?.(normalizedPath, 1000, false);
            plugin.smartSync?.configChanged?.(normalizedPath);
            plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
            return;
        }
    } catch (error) {
        if (!current()) return;
        dumpError("读取配置文件出错:", error);
        SyncLogManager.getInstance().addLog('send', 'ConfigModify', `读取配置失败 · ${normalizedPath} · ${String(error)}`, 'error', normalizedPath);
        plugin.smartSync?.retryTransfer(normalizedPath, true);
        plugin.configSyncTasks.failed++;
        plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        return;
    }

    if (!current()) return;
    if (!found || mtime === 0) {
        plugin.smartSync?.retryTransfer(normalizedPath, true);
        plugin.configSyncTasks.failed++;
        plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        return;
    }

    const sendData = {
        vault: plugin.settings.vault,
        path: normalizedPath,
        pathHash: hashContent(normalizedPath),
        content: contentStr,
        contentHash: contentHash,
        mtime: mtime,
        ctime: ctime,
    };

    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath);
    if (!acquired) {
        dump(`Config upload aborted (concurrency slot cancelled): ${normalizedPath}`);
        return;
    }

    if (!current() || !configShouldSyncFile(normalizedPath, plugin)) {
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        if (!current()) return;
        plugin.recordSyncCompleted("setting", data.pageIndex, data.context ?? "");
        return;
    }
    // 登记 NeedPush 驱动的配置上传路径，供 SettingModifyAck 精确归账（P2-3）
    plugin.syncState.pendingConfigPushPaths.add(normalizedPath);
    if (data.pageIndex !== undefined) {
        plugin.syncState.pendingConfigPushPageIndex.set(normalizedPath, data.pageIndex);
    }
    plugin.pendingConfigModifies.set(normalizedPath, contentHash);
    plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);

    const pushContext = (data as ReceivePathMessage & { context?: string }).context || plugin.syncState.activeSyncContext || undefined;
    const sent = await plugin.websocket.SendMessage("SettingModify", sendData, undefined, undefined, pushContext).catch(() => false);
    if (!sent) {
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        plugin.syncState.pendingConfigPushPaths.delete(normalizedPath);
        plugin.syncState.pendingConfigPushPageIndex.delete(normalizedPath);
        plugin.smartSync?.retryTransfer(normalizedPath, true);
        plugin.configSyncTasks.failed++;
        plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
    }
}, uploadQueues);

export const receiveConfigSyncMtime = orderedConfigChange(async function (data: ReceiveMtimeMessage & { context?: string }, plugin: FastSync, current: () => boolean) {
    if (plugin.settings.configSyncEnabled == false) return;

    const isVirtual = data.path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalizedPath = isVirtual ? data.path : normalizePath(data.path);

    if (!isPathInConfigSyncDirs(normalizedPath, plugin)) {
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        return;
    }

    if (!configShouldSyncFile(normalizedPath, plugin)) {
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        return;
    }

    acquireIgnoredConfigFile(plugin, normalizedPath);
    try {
        if (plugin.configConflictManager?.has(normalizedPath)) {
            dump(`[ConfigMtime] Skipped while config conflict is unresolved: ${normalizedPath}`);
            return;
        }
        if (!isVirtual && await configRead(normalizedPath, () => plugin.app.vault.adapter.exists(normalizedPath))) {
            const content = await configRead(normalizedPath, () => plugin.app.vault.adapter.readBinary(normalizedPath));
            if (!current() || !configShouldSyncFile(normalizedPath, plugin)) return;
            await plugin.app.vault.adapter.writeBinary(normalizedPath, content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) });

            const stat = await configRead(normalizedPath, () => plugin.app.vault.adapter.stat(normalizedPath));
            if (!current()) return;
            const effectiveMtime = stat?.mtime || data.mtime || 0;
            const effectiveSize = stat?.size || content.byteLength;

            plugin.configManager?.updateFileState(normalizedPath, effectiveMtime);
            plugin.lastSyncMtime.set(normalizedPath, effectiveMtime);

            if (plugin.configHashManager && plugin.configHashManager.isReady()) {
                const pendingHash = plugin.pendingConfigModifies.get(normalizedPath);
                const hashToStore = pendingHash ?? plugin.configHashManager.getPathHash(normalizedPath);
                if (hashToStore !== null) {
                    plugin.configHashManager.setFileHash(normalizedPath, hashToStore, effectiveMtime, effectiveSize);
                }
                if (pendingHash !== undefined) {
                    plugin.pendingConfigModifies.delete(normalizedPath);
                    plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);
                }
            }
        }

    } catch (e) {
        if (!current()) return;
        dumpError("[updateConfigFileTime] error:", e);
        if (!checkAndNotifyCaseConflict(e, normalizedPath, plugin, 'ConfigMtime')) {
            SyncLogManager.getInstance().addLog('receive', 'ConfigMtime', e instanceof Error ? e.message : String(e), 'error', normalizedPath);
        }
        plugin.smartSync?.retryTransfer(normalizedPath, true);
        plugin.configSyncTasks.failed++;
    } finally {
        releaseIgnoredConfigFileDelayed(plugin, normalizedPath, 800);
        if (current()) {
            plugin.concurrencyLimiter.releaseSlot(normalizedPath);
            const wasSyncPush =
                plugin.syncState.pendingConfigPushPaths.delete(normalizedPath) ||
                plugin.syncState.pendingConfigPushPageIndex.has(normalizedPath);
            const pushPageIndex = data.pageIndex ?? plugin.syncState.pendingConfigPushPageIndex.get(normalizedPath);
            plugin.syncState.pendingConfigPushPageIndex.delete(normalizedPath);

            const isSyncRoundMtime =
                data.pageIndex !== undefined ||
                wasSyncPush ||
                (plugin.syncState.activeSyncContext !== null && typeof data.context === "string" && data.context === plugin.syncState.activeSyncContext);
            if (isSyncRoundMtime) {
                plugin.recordSyncCompleted('setting', pushPageIndex);
            }
        }
    }
});

export const receiveConfigSyncDelete = orderedConfigChange(async function (data: { path: string, lastTime?: number, pageIndex?: number; context?: string }, plugin: FastSync, current: () => boolean) {
    if (plugin.settings.configSyncEnabled == false) return;

    const isVirtual = data.path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalizedPath = isVirtual ? data.path : normalizePath(data.path);

    if (!isPathInConfigSyncDirs(normalizedPath, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        return;
    }

    if (!configShouldSyncFile(normalizedPath, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        return;
    }

    pendingConfigUpdates.delete(normalizedPath);
    acquireIgnoredConfigFile(plugin, normalizedPath);
    try {
        if (plugin.configConflictManager?.has(normalizedPath)) {
            const existingConflict = plugin.configConflictManager.getLoaded(normalizedPath);
            if (existingConflict) {
                const snapshot = await configRead(normalizedPath, () => readFileSnapshot(plugin.app, normalizedPath, { includeContent: true }), 30000);
                if (!current()) return;
                await plugin.configConflictManager.recordConflict({
                    path: normalizedPath,
                    localContent: snapshot?.text ?? existingConflict.localContent,
                    remoteContent: "",
                    remoteHash: "",
                    remoteDeleted: true,
                    reason: "delete",
                });
            }
            return;
        }
        if (isVirtual) {
            const key = plugin.localStorageManager.pathToKey(normalizedPath);
            const value = key === null ? null : plugin.localStorageManager.getItemValue(key);
            if (value !== null) {
                if (plugin.smartSync?.protectLocal?.()) {
                    const localHash = hashContent(value);
                    if (!isConfigBaselineConfirmed(plugin, normalizedPath, localHash) || plugin.pendingConfigModifies.has(normalizedPath)) {
                        if (plugin.configConflictManager) {
                            await plugin.configConflictManager.recordConflict({
                                path: normalizedPath,
                                localContent: value,
                                remoteContent: "",
                                remoteHash: "",
                                remoteDeleted: true,
                                reason: "delete",
                            });
                            return;
                        }
                        throw Error("此设备的设置有未同步的变化，已保留：" + normalizedPath);
                    }
                }
                const deleted = plugin.localStorageManager.handleReceivedDelete?.(normalizedPath);
                if (deleted && data.context && current() && plugin.syncState.appliedConfig) {
                    plugin.syncState.appliedConfig.delete++;
                }
            }
        } else if (await configRead(normalizedPath, () => plugin.app.vault.adapter.exists(normalizedPath))) {
            if (!current() || !configShouldSyncFile(normalizedPath, plugin)) return;
            if (plugin.smartSync?.protectLocal?.()) {
                const base = plugin.configHashManager.getPathHash(normalizedPath);
                const snapshot = await configRead(normalizedPath, () => readFileSnapshot(plugin.app, normalizedPath, { includeContent: true }), 30000);
                if (!current()) return;
                if (!base || snapshot?.hash !== base || !isConfigBaselineConfirmed(plugin, normalizedPath, base) || plugin.pendingConfigModifies.has(normalizedPath)) {
                    if (plugin.configConflictManager) {
                        await plugin.configConflictManager.recordConflict({
                            path: normalizedPath,
                            localContent: snapshot?.text ?? "",
                            remoteContent: "",
                            remoteHash: "",
                            remoteDeleted: true,
                            reason: "delete",
                        });
                        return;
                    }
                    throw Error("配置文件有未核实的变化，已保留：" + normalizedPath);
                }
            }
            plugin.lastSyncPathDeleted.add(normalizedPath);
            try {
                await plugin.app.vault.adapter.remove(normalizedPath);
                if (data.context && current() && plugin.syncState.appliedConfig) plugin.syncState.appliedConfig.delete++;
            } finally {
                window.setTimeout(() => {
                    plugin.lastSyncPathDeleted.delete(normalizedPath);
                }, 500);
            }
        }
        if (!current()) return;
        if (plugin.configManager && !isVirtual) {
            plugin.configManager.removeFileState(normalizedPath);
        }
        if (plugin.configHashManager && plugin.configHashManager.isReady()) {
            plugin.configHashManager.removeFileHash(normalizedPath);
        }
        plugin.pendingConfigModifies.delete(normalizedPath);
        plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);
    } catch (e) {
        if (!current()) return;
        dumpError("[receiveConfigSyncDelete] error:", e);
        SyncLogManager.getInstance().addLog('receive', 'ConfigDelete', e instanceof Error ? e.message : String(e), 'error', normalizedPath);
        plugin.smartSync?.retryTransfer(normalizedPath, true);
        plugin.configSyncTasks.failed++;
    } finally {
        releaseIgnoredConfigFileDelayed(plugin, normalizedPath, 800);
        if (current()) {
            plugin.concurrencyLimiter.releaseSlot(normalizedPath);
            plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        }
    }
});

export const receiveConfigSyncEnd = async function (data: unknown, plugin: FastSync) {
    if (plugin.settings.configSyncEnabled == false) return;
    dump(`Receive config sync end:`, data);

    const syncData = data as SyncEndData;
    // 更新任务统计信息，用于进度条计算 (Update task stats for progress bar)
    plugin.configSyncTasks.needUpload = syncData.needUploadCount || 0;
    plugin.configSyncTasks.needModify = syncData.needModifyCount || 0;
    plugin.configSyncTasks.needSyncMtime = syncData.needSyncMtimeCount || 0;
    plugin.configSyncTasks.needDelete = syncData.needDeleteCount || 0;

    plugin.syncTypeCompleteCount++;
};

export const receiveConfigSyncClear = async function (_data: unknown, plugin: FastSync) {
    plugin.localStorageManager.setMetadata("lastConfigSyncTime", 0);
    // 清空广播不占下载页名额。零值只在当前轮次阻止旧游标提交，下一轮重置。
    // Clear is a control message, not page work. Fence this round's checkpoint until resetSession.
    if (plugin.syncState.activeSyncContext && plugin.progressTracker.getActiveTypes().includes("setting")) {
        plugin.syncState.pendingSyncEndTimestamps.setting = 0;
    }
    showSyncNotice($("ui.status.clear_success"), 2500, { tone: "success" });

    if (plugin.isWaitClearSync) {
        plugin.isWaitClearSync = false;
        const { handleSync } = await import("./operator");
        void handleSync(plugin, false, "config");
    }
};

/**
 * 收到 SettingModifyAck，将 pending hash 转移到正式 configHashManager
 * Receive SettingModifyAck, move pending hash to formal configHashManager
 */
export const receiveConfigModifyAck = async function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
    const isVirtual = !!data.path && data.path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalizedPath = data.path ? (isVirtual ? data.path : normalizePath(data.path)) : "";

    if (normalizedPath) {
        clearConfigAckWatchdog(plugin, `modify:${normalizedPath}`);
        const contentHash = plugin.pendingConfigModifies.get(normalizedPath);
        if (contentHash !== undefined) {
            if (plugin.configHashManager && plugin.configHashManager.isReady()) {
                let mtime = 0;
                let size = 0;
                if (isVirtual) {
                    mtime = Date.now();
                    size = plugin.localStorageManager.getItemValue(plugin.localStorageManager.pathToKey(normalizedPath) || "")?.length || 0;
                } else {
                    const {api, apiToken, vault} = plugin.settings;
                    const socket = plugin.websocket?.ws;
                    // ACKs must release their slot even if the adapter stalls.
                    const stat = await configRead(normalizedPath, () => plugin.app.vault.adapter.stat(normalizedPath))
                        .catch(() => null);
                    if (plugin.unloaded || plugin.websocket?.ws !== socket || plugin.settings.api !== api ||
                        plugin.settings.apiToken !== apiToken || plugin.settings.vault !== vault ||
                        plugin.pendingConfigModifies.get(normalizedPath) !== contentHash) return;
                    mtime = stat?.mtime || 0;
                    size = stat?.size || 0;
                }
                plugin.configHashManager.setFileHash(normalizedPath, contentHash, mtime, size);
                plugin.configHashManager.confirm?.(normalizedPath, contentHash);
            }
            plugin.pendingConfigModifies.delete(normalizedPath);
            plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);
            plugin.configConflictManager?.handleModifyAck(normalizedPath, contentHash);
        }
    }


    if (normalizedPath) {
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
    }

    // P2-3: 仅当本次 ACK 对应同步轮次 NeedPush 上传时才推进同步进度
    const wasSyncPush = normalizedPath !== "" && (
        plugin.syncState.pendingConfigPushPaths.delete(normalizedPath) ||
        plugin.syncState.pendingConfigPushPageIndex.has(normalizedPath)
    );
    const pushPageIndex = normalizedPath ? plugin.syncState.pendingConfigPushPageIndex.get(normalizedPath) : undefined;
    if (normalizedPath) {
        plugin.syncState.pendingConfigPushPageIndex.delete(normalizedPath);
    }
    if (wasSyncPush) {
        if (plugin.syncState.appliedConfig) plugin.syncState.appliedConfig.upload++;
        plugin.recordSyncCompleted('setting', pushPageIndex);
    }
};

/**
 * 收到 SettingDeleteAck，仅当路径仍在 pending set 中时才从 configHashManager 移除
 */
export const receiveConfigDeleteAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
    const isVirtual = !!data.path && data.path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalizedPath = data.path ? (isVirtual ? data.path : normalizePath(data.path)) : "";

    if (normalizedPath) {
        clearConfigAckWatchdog(plugin, `delete:${normalizedPath}`);
    }
    if (normalizedPath && plugin.pendingConfigDeleteAcks.has(normalizedPath)) {
        if (plugin.configHashManager && plugin.configHashManager.isReady()) {
            plugin.configHashManager.removeFileHash(normalizedPath);
        }
        plugin.pendingConfigDeleteAcks.delete(normalizedPath);
    }
    if (normalizedPath) {
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
    }
};

/**
 * 辅助逻辑提取
 */

/**
 * 全量扫描和 raw 事件共用配置范围，避免嵌套插件数据被漏掉。
 * Share eligibility between scans and raw events, including nested plugin data.
 */
export const configShouldSyncFile = function (path: string, plugin: FastSync): boolean {
    const isVirtual = path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalized = isVirtual ? path : normalizePath(path);
    if (!isPathInConfigSyncDirs(normalized, plugin) || configIsPathExcluded(normalized, plugin)) return false;
    if (normalized.split('/').some(part => part === '.git' || part === '.DS_Store')) return false;
    // Setting 协议仅支持 UTF-8 文本，拒绝已知二进制文件扩展名与临时/锁文件（含自定义目录），避免陷入报错循环
    if (!isVirtual && (CONFIG_BINARY_EXT_RE.test(normalized) || CONFIG_TEMP_ARTIFACT_RE.test(normalized))) return false;
    if (isVirtual) {
        const key = plugin.localStorageManager.pathToKey(normalized);
        return key !== null && plugin.localStorageManager.getKeys().includes(key);
    }
    if (isInWhitelist(normalized, plugin)) return true;
    const configRoot = normalizePath(plugin.app.vault.configDir);
    if (!normalized.startsWith(configRoot + '/')) return true;
    const relative = normalized.slice(configRoot.length + 1);
    if (CONFIG_ROOT_FILES_EXCLUDE.includes(relative)) return false;
    return CONFIG_TEXT_EXT_RE.test(relative);
};

// The vault adapter has no abort signal. Bound only the read, so a late
// result can never trigger a delete or update a newer sync session.
export async function configRead<T>(path: string, read: () => Promise<T>, ms = 12000): Promise<T> {
    // A busy adapter can finish the original read while a retry is running.
    // Accept the first successful result, never fan out more than two concurrent reads,
    // and tolerate short transient FS errors (e.g. third-party plugin atomic rename during startup).
    const retryDelays = [120, 260, 520];
    return new Promise<T>((resolve, reject) => {
        let settled = false;
        let failures = 0;
        let stallRetried = false;
        let inFlight = 0;
        const finish = (done: () => void) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(retry);
            window.clearTimeout(deadline);
            done();
        };
        const attempt = () => {
            if (settled) return;
            inFlight++;
            void Promise.resolve().then(read).then(value => {
                inFlight--;
                finish(() => resolve(value));
            }, (error: unknown) => {
                inFlight--;
                failures++;
                if (failures > retryDelays.length) {
                    finish(() => reject(error instanceof Error ? error : new Error(String(error))));
                    return;
                }
                if (inFlight === 0 && !settled) {
                    const delay = retryDelays[failures - 1] ?? 260;
                    window.clearTimeout(retry);
                    retry = window.setTimeout(attempt, delay);
                }
            });
        };
        const onStall = () => {
            if (settled || stallRetried || inFlight >= 2) return;
            stallRetried = true;
            attempt();
        };
        let retry = window.setTimeout(onStall, Math.floor(ms / 3));
        const deadline = window.setTimeout(() => finish(() =>
            reject(new Error(`读取配置超时，已保留远端文件：${path}`))), ms);
        attempt();
    });
}

export type StableConfigSnapshotResult =
    | { status: "ok"; snapshot: NonNullable<Awaited<ReturnType<typeof readFileSnapshot>>> }
    | { status: "busy" }
    | { status: "missing" };

/**
 * 读取配置文件快照并验证读前后 stat 一致性，防止启动期其他插件并发写入（如原子替换或连续写盘）
 * 导致读到半成品、ENOENT 或错误地触发失败日志。
 */
export async function readStableConfigSnapshot(
    app: App,
    path: string,
    options: {
        cached?: { hash: string; mtime: number; size: number } | null;
        stat?: { type?: string; mtime: number; ctime?: number; size: number } | null;
        includeContent?: boolean;
        verifyConsistency?: boolean;
        maxRetries?: number;
        ms?: number;
    } = {}
): Promise<StableConfigSnapshotResult> {
    const maxRetries = options.maxRetries ?? 3;
    const ms = options.ms ?? 30000;
    const statMs = Math.min(ms, 12000);
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const before = attempt === 0 && options.stat
            ? options.stat
            : await configRead(path, () => app.vault.adapter.stat(path), statMs);
        if (!before || (before.type !== undefined && before.type !== "file")) {
            if (attempt < maxRetries) {
                await new Promise<void>(resolve => window.setTimeout(resolve, 150 * (attempt + 1)));
                continue;
            }
            return { status: "missing" };
        }
        const cached = attempt === 0 ? options.cached : null;
        let snapshot: Awaited<ReturnType<typeof readFileSnapshot>> = null;
        try {
            snapshot = await configRead(
                path,
                () => readFileSnapshot(app, path, { cached, stat: before as { type: "file"; mtime: number; ctime: number; size: number }, includeContent: options.includeContent }),
                ms
            );
        } catch (error) {
            if (attempt < maxRetries) {
                await new Promise<void>(resolve => window.setTimeout(resolve, 180 * (attempt + 1)));
                continue;
            }
            throw error;
        }
        if (!snapshot) {
            if (attempt < maxRetries) {
                await new Promise<void>(resolve => window.setTimeout(resolve, 150 * (attempt + 1)));
                continue;
            }
            return { status: "missing" };
        }
        // 扫描场景下避免为每个未变更/大小一致的文件额外增加一倍 stat()（移动端 SAF I/O 预算），
        // 仅在显式开启 verifyConsistency（实时写/上传单文件）或读到的实际字节数与 stat.size 出现偏差时复检 stat。
        const sizeDrifted = before.size > 0 && snapshot.size !== before.size;
        if (!options.verifyConsistency && !sizeDrifted) {
            return { status: "ok", snapshot };
        }
        // 缓存命中快速路径，无需额外一次 stat
        if (cached && snapshot.hash === cached.hash && snapshot.mtime === cached.mtime && !options.includeContent && !sizeDrifted) {
            return { status: "ok", snapshot };
        }
        const after = await configRead(path, () => app.vault.adapter.stat(path), statMs).catch(() => null);
        if (after && (after.type === undefined || after.type === "file") &&
            after.mtime === before.mtime && (after.size === 0 || after.size === snapshot.size)) {
            return { status: "ok", snapshot };
        }
        if (attempt < maxRetries) {
            await new Promise<void>(resolve => window.setTimeout(resolve, 180 * (attempt + 1)));
            continue;
        }
        return after ? { status: "busy" } : { status: "missing" };
    }
    return { status: "busy" };
}

export async function verifyConfigRoot(plugin: FastSync, root: string) {
    for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt) await new Promise<void>(resolve => window.setTimeout(resolve, 24));
        try {
            if (await configRead(root, () => plugin.app.vault.adapter.exists(root), 6000)) return;
        } catch { /* allow a short mount recovery */ }
    }
    throw new Error(`配置目录暂时不可用，未发送删除。请检查存储权限后重新同步：${root}`);
}

export function configRootFor(path: string, plugin: FastSync) {
    return [plugin.app.vault.configDir, ...getConfigSyncCustomDirs(plugin)]
        .map(normalizePath).filter(dir => path === dir || path.startsWith(dir + "/"))
        .sort((a,b) => b.length - a.length)[0];
}

export const configAllPaths = async function (configDirs: string[], plugin: FastSync, verify = false, active?: () => boolean): Promise<string[]> {
    const paths = new Set<string>();
    const visited = new Set<string>();
    const adapter = plugin.app.vault.adapter;
    const whitelistRules = parseRules(plugin.settings.syncExcludeWhitelist || "");

    const tracked = verify ? plugin.configHashManager?.getAllPaths() ?? [] : [];
    const roots = new Set(configDirs.map(normalizePath));
    const scan = async (rawDir: string): Promise<void> => {
        if (active && !active()) throw Error("Paused background inventory");
        const dir = normalizePath(rawDir);
        if (visited.has(dir) || dir.split('/').includes('.git')) return;
        visited.add(dir);
        const required = verify && (dir === normalizePath(plugin.app.vault.configDir) ||
            (roots.has(dir) && tracked.some(path => path.startsWith(dir + "/"))));
        if (required) await verifyConfigRoot(plugin, dir);
        else if (roots.has(dir) && !(await configRead(dir, () => adapter.exists(dir)))) return;
        // A listed child disappearing is an incomplete inventory, never a deletion.
        const result = await configRead(dir, () => adapter.list(dir));
        if (active && !active()) throw Error("Paused background inventory");
        if (required && !result.files.length && !result.folders.length &&
            tracked.some(path => path.startsWith(dir + "/") && configShouldSyncFile(path, plugin))) {
            throw new Error(`配置目录意外为空，请核对权限及备份后重试：${dir}`);
        }
        for (const file of result.files) {
            if (configShouldSyncFile(file, plugin)) paths.add(normalizePath(file));
            else dump('Config scan excluded unsupported or filtered file:', file);
        }
        // 跳过已被排除的目录，除非存在显式白名单规则可能命中其后代路径
        // Skip descending into excluded folders unless an explicit whitelist rule could match a descendant
        for (const folder of result.folders) {
            const normalizedFolder = normalizePath(folder);
            if (configIsPathExcluded(normalizedFolder, plugin) && !isSyncRulesAncestor(plugin, normalizedFolder) && !couldWhitelistMatchDescendant(normalizedFolder, whitelistRules)) {
                dump('Config scan skipped excluded folder:', normalizedFolder);
                continue;
            }
            await scan(normalizedFolder);
        }
    };
    for (const dir of configDirs) await scan(dir);
    if (verify && plugin.settings.offlineDeleteSyncEnabled) {
        const checkRoots = new Set<string>();
        for (const path of tracked) {
            if (paths.has(path) || !configShouldSyncFile(path, plugin)) continue;
            const root = configRootFor(path, plugin);
            if (!root) continue;
            if (await configRead(path, () => adapter.exists(path))) {
                throw new Error(`配置清单不完整，未发送删除：${path}`);
            }
            checkRoots.add(root);
        }
        for (const root of checkRoots) await verifyConfigRoot(plugin, root);
    }
    return Array.from(paths);
};

export const configEmptyFoldersClean = async function (configDir: string, plugin: FastSync) {
    if (plugin.settings.configSyncEnabled == false) return;
    const folders = [normalizePath(`${configDir}/plugins`), normalizePath(`${configDir}/themes`)];
    for (const root of folders) {
        try {
            if (!(await plugin.app.vault.adapter.exists(root))) continue;
            const res = await plugin.app.vault.adapter.list(root);
            for (const folder of res.folders) {
                if (configIsPathExcluded(folder, plugin)) continue;
                const itemRes = await plugin.app.vault.adapter.list(folder);
                if (itemRes.files.length === 0 && itemRes.folders.length === 0) {
                    await plugin.app.vault.adapter.rmdir(normalizePath(folder), true);
                }
            }
        } catch { /* ignore */ }
    }
};

export const configReload = async function (path: string, plugin: FastSync, _eventEnter: boolean = false, data: string = "") {
    const { api, apiToken, vault } = plugin.settings;
    const current = () => !plugin.unloaded && plugin.settings.configSyncEnabled &&
        api === plugin.settings.api && apiToken === plugin.settings.apiToken && vault === plugin.settings.vault;
    pendingConfigUpdates.set(normalizePath(path), { data, current });

    if (reloadTimer) {
        window.clearTimeout(reloadTimer);
    }

    const checkAndReload = async () => {
        if (!current()) { cleanupConfigReloadTimer(); return; }
        if (plugin.isSyncing) {
            const tasks = plugin.configSyncTasks;
            const totalTasks = tasks.needModify + tasks.needSyncMtime + tasks.needDelete;
            if (!plugin.configSyncEnd || tasks.completed < totalTasks) {
                reloadTimer = window.setTimeout(() => { void checkAndReload(); }, 500);
                return;
            }
        }

        const app = plugin.app as App & {
            vault: {
                reloadConfig?(): Promise<void>;
                getConfig(key: string): unknown;
                setConfig(key: string, value: unknown): void;
            };
            customCss?: {
                themes: Record<string, unknown>;
                theme: string;
                setTheme(theme: string): void;
                onConfigChange(): void;
                readSnippets(): Promise<void>;
            };
            plugins: {
                enabledPlugins: Set<string>;
                disablePlugin(id: string): Promise<void>;
                enablePlugin(id: string): Promise<void>;
            };
            hotkeys?: {
                load(): Promise<void>;
            };
            setting?: {
                activeTab?: {
                    display(): void;
                };
            };
        };
        const configDir = normalizePath(plugin.app.vault.configDir);

        const updates = Array.from(pendingConfigUpdates.entries());
        reloadTimer = null;
        if (!updates.length) return;

        // 重载前重新忽略所有本次更新的配置路径，防止 Obsidian 或第三方插件重载时回写/格式化配置引发多端回声
        const reloadedPaths: string[] = [];
        for (const [p] of updates) {
            acquireIgnoredConfigFile(plugin, p);
            reloadedPaths.push(p);
        }

        try {
            try {
                if (app.vault.reloadConfig) await app.vault.reloadConfig();
            } catch (e) {
                dumpError("[Sync] reloadConfig 失败:", e);
            }

            if (!current()) return;
            let communityPluginsUpdated = false;
            const pluginsToReload = new Set<string>();
            for (const [p, update] of updates) {
                if (pendingConfigUpdates.get(p) !== update) continue;
                pendingConfigUpdates.delete(p);
                if (!update.current()) continue;
                const d = update.data;
                if (p === `${configDir}/app.json` || p === `${configDir}/appearance.json`) {
                    try {
                        const config = JSON.parse(d) as Record<string, unknown>;
                        for (const key in config) {
                            if (Object.prototype.hasOwnProperty.call(config, key)) {
                                if (app.vault.getConfig(key) !== config[key]) {
                                    app.vault.setConfig(key, config[key]);
                                }
                            }
                        }

                        if (p === `${configDir}/appearance.json` && app.customCss) {
                            const targetTheme = config.cssTheme as string | undefined;
                            if (targetTheme !== undefined) {
                                const themes = (app.customCss as unknown as { themes?: Record<string, unknown> }).themes || {};
                                if (targetTheme === "" || Object.prototype.hasOwnProperty.call(themes, targetTheme)) {
                                    if (app.customCss.theme !== targetTheme) {
                                        app.customCss.setTheme(targetTheme);
                                        app.customCss.onConfigChange();
                                    }
                                } else {
                                    console.warn(`[Sync] 主题 "${targetTheme}" 本地尚未就绪，暂不切换以防重置为默认`);
                                }
                            }
                        }
                    } catch (e) {
                        dumpError(`[Sync] 处理 ${p} 失败:`, e);
                    }
                } else if (p === `${configDir}/community-plugins.json`) {
                    communityPluginsUpdated = true;
                    try {
                        const newP = JSON.parse(d) as string[];
                        const oldP = plugin.configManager ? Array.from(plugin.configManager.enabledPlugins) : [];
                        const toE = newP.filter((id: string) => !oldP.includes(id));
                        const toD = oldP.filter((id: string) => !newP.includes(id));
                        if (plugin.configManager) {
                            plugin.configManager.enabledPlugins = new Set(newP);
                        }
                        const selfId = plugin.manifest?.id || "fast-note-sync-rev";
                        const protectedPluginIds = new Set(["hot-reload", "fast-note-sync", selfId]);
                        for (const id of toE) {
                            if (!protectedPluginIds.has(id)) {
                                pluginsToReload.add(id);
                            }
                        }
                        for (const id of toD) {
                            if (!protectedPluginIds.has(id)) {
                                try {
                                    await app.plugins.disablePlugin(id);
                                } catch (e) {
                                    dumpError(`[Sync] 停用插件 ${id} 失败:`, e);
                                }
                            }
                        }
                    } catch (e) {
                        dumpError("[Sync] 处理 community-plugins.json 失败:", e);
                    }
                } else if (p === `${configDir}/hotkeys.json`) {
                    try {
                        if (app.hotkeys) await app.hotkeys.load();
                    } catch (e) {
                        dumpError("[Sync] 重载 hotkeys.json 失败:", e);
                    }
                } else if (p.startsWith(`${configDir}/snippets/`) && p.endsWith(".css")) {
                    try {
                        if (app.customCss) await app.customCss.readSnippets();
                    } catch (e) {
                        dumpError("[Sync] 重载 snippets 失败:", e);
                    }
                } else if (p.startsWith(`${configDir}/plugins/`)) {
                    // Issue #249 / #269: 仅当插件核心代码（main.js / manifest.json）更新时才触发完整重载；
                    // data.json 变更绝不盲目执行 disablePlugin + enablePlugin，避免跨设备无限重载/弹窗循环
                    const parts = p.split("/");
                    // .obsidian/plugins/id/file -> parts=[".obsidian", "plugins", "id", "file"]
                    if (parts.length === 4 && (parts[3] === "main.js" || parts[3] === "manifest.json")) {
                        const id = parts[2];
                        pluginsToReload.add(id);
                    }
                }
            }

            // 将本插件移到最后处理，确保其他插件先重载
            const sortedPlugins = Array.from(pluginsToReload);
            const selfId = plugin.manifest?.id || "fast-note-sync-rev";
            if (sortedPlugins.includes(selfId)) {
                const index = sortedPlugins.indexOf(selfId);
                sortedPlugins.splice(index, 1);
                sortedPlugins.push(selfId);
            }

            for (const id of sortedPlugins) {
                if (id === "hot-reload") continue;

                const hasMainJsUpdate = updates.some(([p]) => p === `${configDir}/plugins/${id}/main.js`);
                const hasManifestUpdate = updates.some(([p]) => p === `${configDir}/plugins/${id}/manifest.json`);

                if (id === selfId) {
                    if (hasMainJsUpdate || hasManifestUpdate) {
                        dump(`[FastNoteSync] Detected critical update for self, triggering reload.`);
                        plugin.websocket.unRegister();
                    } else {
                        continue;
                    }
                }

                const isCurrentlyEnabled = app.plugins.enabledPlugins.has(id);
                const shouldBeEnabled = plugin.configManager && plugin.configManager.enabledPlugins.has(id);

                try {
                    if (isCurrentlyEnabled) {
                        if (hasMainJsUpdate || hasManifestUpdate) {
                            await app.plugins.disablePlugin(id);
                            await app.plugins.enablePlugin(id);
                        }
                    } else if (communityPluginsUpdated && shouldBeEnabled) {
                        await app.plugins.enablePlugin(id);
                    }
                } catch (e) {
                    dumpError(`[Sync] 重载插件 ${id} 失败:`, e);
                }
            }
            if (app.setting?.activeTab) app.setting.activeTab.display();
        } finally {
            for (const p of reloadedPaths) {
                releaseIgnoredConfigFileDelayed(plugin, p, 1200);
            }
        }
    };

    reloadTimer = window.setTimeout(() => { void checkAndReload(); }, 1000);
};
