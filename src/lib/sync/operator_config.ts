import { normalizePath, App } from "obsidian";

import { COMPLETE_SAMPLE_LIMIT, fullContentDigest, getPluginDir, latestTimeIsDecisive, conflictScope, getConfigSyncCustomDirs, hashArrayBuffer, hashContent, dump, dumpError, configIsPathExcluded, isPathInConfigSyncDirs, showSyncNotice, isInWhitelist, readFileSnapshot, checkAndNotifyCaseConflict, notifySyncFailureOnce, parseRules, isPathMatch, SyncRule, isSyncRulesFilePath, isSyncRulesAncestor, generateClientOpId, adapterRemove } from "../utils/helpers";
import { SyncLogManager } from "./sync_log_manager";
import { ReceiveMessage, ReceiveMtimeMessage, ReceivePathMessage, SyncEndData } from "../utils/types";
import {
    supportsClientOpId,
    supportsResourceHeads,
    hydrateResourceHeads,
    useResourceCommit,
    applyOrInvalidateRevision,
    deleteCachedRevision,
    getCachedRevision,
    isLiveRevision,
    isTombstoneRevision,
    isValidRevisionToken,
    REVISION_ABSENT,
    STALE_BASE_REVISION,
    recordTombstoneOrInvalidate,
    resolveCommitBaseHash,
} from "./vnext_protocol";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";

export interface ConfigConflictResolveMeta {
    remoteRevision?: string;
    remoteHash?: string;
    remoteContent?: string;
    remoteDeleted?: boolean;
}

/**
 * Legacy SettingModify/SettingSync hashes disk configs via UTF-8 bytes (hashArrayBuffer),
 * whereas vNext SettingCommit validates UTF-16 code units (hashContent / util.EncodeHash32).
 * Treat either hash of the same <=15 MiB text snapshot as equivalent to prevent false
 * non-ASCII config conflicts and ping-pong loops.
 */
function configContentMatchesHash(
    expected: string | null | undefined,
    snapshot: { hash: string; size: number; text?: string } | null | undefined
): boolean {
    if (!expected || !snapshot) return false;
    if (snapshot.hash === expected) return true;
    return snapshot.size <= COMPLETE_SAMPLE_LIMIT &&
        snapshot.text !== undefined &&
        typeof hashContent === "function" &&
        hashContent(snapshot.text) === expected;
}

async function resolveConfigConflictBaseHash(
    plugin: FastSync,
    normalizedPath: string,
    meta: ConfigConflictResolveMeta
): Promise<string> {
    if (meta.remoteRevision && isValidRevisionToken(meta.remoteRevision)) {
        return meta.remoteRevision;
    }
    const cached = getCachedRevision(plugin, "setting", normalizedPath);
    if (cached && isValidRevisionToken(cached)) {
        return cached;
    }
    if (supportsResourceHeads(plugin)) {
        const heads = await hydrateResourceHeads(plugin, "setting", [normalizedPath]);
        const head = heads.get(normalizedPath);
        if (head) {
            if (!head.exists && !head.deleted) {
                return REVISION_ABSENT;
            }
            if (head.deleted) {
                if (meta.remoteDeleted && isTombstoneRevision(head.revision)) {
                    return head.revision;
                }
                return STALE_BASE_REVISION;
            }
            if (head.exists && isLiveRevision(head.revision)) {
                if (!meta.remoteHash) {
                    return head.revision;
                }
                if (head.contentHash === meta.remoteHash) {
                    return head.revision;
                }
                if (meta.remoteContent !== undefined) {
                    if (head.contentHash === hashContent(meta.remoteContent)) {
                        return head.revision;
                    }
                    if (typeof hashArrayBuffer === "function") {
                        const bytes = new TextEncoder().encode(meta.remoteContent);
                        if (head.contentHash === await hashArrayBuffer(bytes.buffer)) {
                            return head.revision;
                        }
                    }
                }
                return STALE_BASE_REVISION;
            }
        }
    }
    const fallback = await resolveCommitBaseHash(
        plugin,
        "setting",
        normalizedPath,
        "modify",
        meta.remoteHash || confirmedConfigHash(plugin, normalizedPath)
    );
    return fallback.baseHash;
}


export function invalidateConfigRevision(plugin: FastSync, path: string): void {
    deleteCachedRevision(plugin, "setting", path);
}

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

// Better Plugins Manager 按设备生成的本地缓存与社区插件索引缓存（与 workspace.json 同属本机状态）
const CONFIG_ROOT_EPHEMERAL_FILE_RE = /^better-plugins-manager-(?:device-[^/]+|community-plugins-cache)\.json$/i;

function isDefaultExcludedPluginSubdirSegment(segment: string): boolean {
    return (segment.length > 1 && segment.startsWith(".")) || segment.toLowerCase() === "conflict-backups";
}

function isDefaultExcludedPluginInternalPath(normalized: string, configRoot: string, isDir: boolean): boolean {
    const prefix = configRoot + "/plugins/";
    if (!normalized.startsWith(prefix)) return false;
    const rest = normalized.slice(prefix.length);
    const parts = rest.split("/");
    const end = isDir ? parts.length : parts.length - 1;
    for (let i = 1; i < end; i++) {
        if (isDefaultExcludedPluginSubdirSegment(parts[i])) return true;
    }
    return false;
}

// 每路径静默自动重试计数（遇到插件并发写/瞬时文件锁时先自动退避重试，实在不行再报红提示）
const transientConfigReadAttempts = new Map<string, number>();
const MAX_SILENT_CONFIG_RETRIES = 3;
const SILENT_CONFIG_RETRY_DELAYS = [1500, 4000, 8000];

// 实时配置写操作 ACK 看门狗：防止 SettingModify/SettingDelete 丢 ACK 时长期占用并发槽位
const LIVE_CONFIG_ACK_TIMEOUT_MS = 30000;
const configAckTimers = new WeakMap<FastSync, Map<string, number>>();
// Ownership token for each SettingDelete attempt so a stale watchdog can never
// release a slot or pending marker that now belongs to a newer write/delete.
const configDeleteAckOwners = new WeakMap<FastSync, Map<string, number>>();
const configDeleteOpIds = new WeakMap<FastSync, Map<string, string>>();
let configDeleteOwnerSeq = 0;
let localConfigClientOpSeq = 0;
function newConfigClientOpId(): string {
    if (typeof generateClientOpId === "function") return generateClientOpId();
    return `config-op-${Date.now().toString(36)}-${++localConfigClientOpSeq}-${Math.random().toString(36).slice(2, 10)}`;
}
const hasConfigClientOpId = (value: unknown): value is string => typeof value === "string" && value.length > 0;

// SettingModifyAck only names a path. Reserve it before reading bytes, including
// while the (re-entrant) global limiter is busy. Never retain the file body.
type ConfigWrite = {
    snapshot?: { hash: string; mtime: number; size: number; digest?: string };
    base: string | null;
    current: () => boolean;
    queued?: { content?: string; deleted?: boolean };
    manual: boolean;
    clientOpId?: string;
    push?: { pageIndex?: number; context?: string };
    // True only after this write actually acquired the path's concurrency slot.
    // A reserved write still reading bytes must not block delete slot release.
    slotHeld: boolean;
    done: Promise<void>;
    release: () => void;
};
const configWrites = new WeakMap<FastSync, Map<string, ConfigWrite>>();
// Counts NeedPush upload coroutines waiting for an earlier live config ACK.
const pendingConfigUploadWaits = new WeakMap<FastSync, number>();

// Read-only rounds must not treat refused upload requests as peer-confirmed
// baselines or advance the config checkpoint for them. Limit the marker to the
// active sync context so a later round starts clean.
type ConfigUploadRefusal = { context: string | null | undefined; paths: Set<string> };
const configUploadRefusals = new WeakMap<FastSync, ConfigUploadRefusal>();

function configPathKey(plugin: FastSync, path: string): string {
    const prefix = plugin.localStorageManager?.syncPathPrefix;
    const isVirtual = !!prefix && path.startsWith(prefix);
    return isVirtual ? path : normalizePath(path);
}

function markConfigUploadRefused(plugin: FastSync, path: string): void {
    const context = plugin.syncState?.activeSyncContext ?? null;
    let entry = configUploadRefusals.get(plugin);
    if (!entry || entry.context !== context) {
        const next: ConfigUploadRefusal = { context, paths: new Set() };
        configUploadRefusals.set(plugin, next);
        entry = next;
    }
    entry.paths.add(configPathKey(plugin, path));
}

export function isConfigUploadRefused(plugin: FastSync, path: string): boolean {
    const entry = configUploadRefusals.get(plugin);
    if (!entry || entry.context !== plugin.syncState?.activeSyncContext) return false;
    return entry.paths.has(configPathKey(plugin, path));
}

export function hasRefusedConfigUpload(plugin: FastSync): boolean {
    const entry = configUploadRefusals.get(plugin);
    return !!entry && entry.context === plugin.syncState?.activeSyncContext && entry.paths.size > 0;
}

export function clearConfigUploadRefusals(plugin: FastSync): void {
    configUploadRefusals.delete(plugin);
}

export function hasPendingConfigUploadWait(plugin: FastSync): boolean {
    return (pendingConfigUploadWaits.get(plugin) ?? 0) > 0;
}

// A timeout leaves an ambiguous ACK on this connection. Only a retry of the
// same path needs a fresh socket, and only if the old ACK has not arrived.
const expiredConfigWrites = new WeakMap<WebSocket, Set<string>>();

function needsFreshConfigSocket(plugin: FastSync, path: string) {
    // vNext servers echo clientOpId on every ACK, so a timed-out write never makes a later ACK ambiguous.
    if (supportsClientOpId(plugin)) return false;
    const socket = plugin.websocket?.ws;
    if (!socket || !expiredConfigWrites.get(socket)?.has(path)) return false;
    plugin.smartSync?.retryTransfer(path, true);
    plugin.websocket.forceReconnect?.("SettingModifyAck timeout");
    return true;
}

function reserveConfigWrite(plugin: FastSync, path: string, manual = false): ConfigWrite {
    let writes = configWrites.get(plugin);
    if (!writes) configWrites.set(plugin, writes = new Map<string, ConfigWrite>());
    const { api, apiToken, vault } = plugin.settings;
    const socket = plugin.websocket?.ws;
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    const write: ConfigWrite = {
        base: confirmedConfigHash(plugin, path), manual, done, release, slotHeld: false,
        current: () => writes.get(path) === write && !plugin.unloaded &&
            plugin.websocket?.ws === socket && plugin.settings.api === api &&
            plugin.settings.apiToken === apiToken && plugin.settings.vault === vault,
    };
    writes.set(path, write);
    return write;
}

function activeConfigWrite(plugin: FastSync, path: string) {
    const write = configWrites.get(plugin)?.get(path);
    if (write?.current()) return write;
    if (write) cancelConfigWrite(plugin, path);
}

export function hasActiveConfigWrite(plugin: FastSync, path: string) {
    return !!activeConfigWrite(plugin, path);
}

// A reserved write that has not reached waitForSlot does not own the slot.
function configWriteOwnsSlot(plugin: FastSync, path: string) {
    const write = configWrites.get(plugin)?.get(path);
    return !!write?.slotHeld && write.current();
}

// 本地配置删除等待 SettingDeleteAck 时也拥有该路径槽位；远端删除处理不得误释放。
// A local delete awaiting SettingDeleteAck also owns the path slot.
function configDeleteOwnsSlot(plugin: FastSync, path: string) {
    return plugin.pendingConfigDeleteAcks?.has?.(path) === true ||
        configDeleteAckOwners.get(plugin)?.has(path) === true;
}

// Slot-owning live writes (no round push context) must survive round cleanup.
export function liveConfigWriteSlotPaths(plugin: FastSync): string[] {
    const paths: string[] = [];
    const writes = configWrites.get(plugin);
    if (!writes) return paths;
    for (const [path, write] of writes) {
        if (write.slotHeld && write.current() && (!write.push || !write.push.context)) paths.push(path);
    }
    return paths;
}

function isSupersededConfigEcho(plugin: FastSync, path: string, hash?: string, content?: string) {
    const write = activeConfigWrite(plugin, path);
    // Large snapshots use a sampled hash, so equality alone cannot prove identity.
    if (!write || !hash || (hash !== write.base && hash !== write.snapshot?.hash)) return false;
    const threshold = 10 * 1024 * 1024;
    return !content || content.length <= threshold / 3 ||
        (content.length <= threshold && new TextEncoder().encode(content).byteLength <= threshold);
}

// Transport cleanup owns the limiter and round counters.
export function cancelConfigWrite(plugin: FastSync, path: string) {
    plugin.configConflictManager?.cancelResolution?.(path);
    const writes = configWrites.get(plugin);
    const write = writes?.get(path);
    if (!write) return;
    writes?.delete(path);
    clearConfigAckWatchdog(plugin, `modify:${path}`);
    write.release();
}

function queueConfigDelete(plugin: FastSync, path: string) {
    const write = activeConfigWrite(plugin, path);
    if (!write) return false;
    write.queued = { deleted: true };
    plugin.smartSync?.configChanged?.(path);
    return true;
}

function replayQueuedConfigWrite(plugin: FastSync, path: string, queued: ConfigWrite["queued"]) {
    if (!queued || plugin.settings.manualSyncEnabled) return;
    if (queued.deleted && !path.startsWith(plugin.localStorageManager.syncPathPrefix)) {
        // Recheck the filesystem and sync root. An atomic save can recreate the path.
        plugin.configManager?.scheduleDeferredPath?.(path, 0, false);
        return;
    }
    const task = queued.deleted ? configDelete(path, plugin) : configModify(path, plugin, false, queued.content);
    void task.catch(() => plugin.smartSync?.retryTransfer(path, true));
}

function finishConfigWrite(plugin: FastSync, path: string, write: ConfigWrite) {
    if (!write.current()) return;
    const queued = write.queued;
    if (write.slotHeld) {
        write.slotHeld = false;
        plugin.concurrencyLimiter?.releaseSlot?.(path);
    }
    cancelConfigWrite(plugin, path);
    replayQueuedConfigWrite(plugin, path, queued);
}

// 轮次取消/失败时清理带 push.context 的 ConfigWrite：解绑槽位/看门狗/等待者并补发排队修改；
// 无 context 的 live 写保留，交给 ACK 或自身看门狗继续结算。
// Cancel round-owned config writes while preserving context-less live writes.
export function releaseRoundConfigWrites(plugin: FastSync): void {
    const writes = configWrites.get(plugin);
    if (!writes) return;
    for (const [path, write] of Array.from(writes)) {
        if (!write.push?.context || writes.get(path) !== write) continue;
        const queued = write.queued;
        const ownedSlot = write.slotHeld;
        write.slotHeld = false;
        writes.delete(path);
        clearConfigAckWatchdog(plugin, `modify:${path}`);
        plugin.configConflictManager?.cancelResolution?.(path);
        write.release();
        if (ownedSlot) plugin.concurrencyLimiter?.releaseSlot?.(path);
        // 延后到本轮清理完成后再补发，避免立即抢到刚释放的槽位又被轮次清理误撤销。
        // Replay after the synchronous round cleanup so the new write never races it.
        if (queued) void Promise.resolve().then(() => replayQueuedConfigWrite(plugin, path, queued));
    }
}

function watchConfigWrite(plugin: FastSync, path: string, write: ConfigWrite) {
    if (!write.current()) return; // ACK may have arrived inside SendMessage.
    scheduleConfigAckWatchdog(plugin, `modify:${path}`, () => {
        if (!write.current()) return;
        dump(`[LiveAckWatchdog] SettingModifyAck timeout for ${path}; releasing slot`);
        const socket = plugin.websocket.ws;
        if (socket && !supportsClientOpId(plugin)) {
            let expired = expiredConfigWrites.get(socket);
            if (!expired) expiredConfigWrites.set(socket, expired = new Set());
            expired.add(path);
        }
        const ownedSlot = write.slotHeld;
        const queued = write.queued;
        write.slotHeld = false;
        cancelConfigWrite(plugin, path);
        if (ownedSlot) plugin.concurrencyLimiter.releaseSlot(path);
        // 排队的新内容会完全取代超时写入；清掉过期标记以便立即补发，由新写入自身看门狗兜底。
        // Queued content supersedes the timed-out write, so allow its immediate replay.
        if (socket && queued && !queued.deleted) expiredConfigWrites.get(socket)?.delete(path);
        plugin.smartSync?.retryTransfer(path, true);
        completeConfigPush(plugin, path, write, false);
        replayQueuedConfigWrite(plugin, path, queued);
    });
}

function completeConfigPush(plugin: FastSync, path: string, write: ConfigWrite, success: boolean) {
    const push = write.push;
    if (!push || (push.context && push.context !== plugin.syncState.activeSyncContext) ||
        !plugin.syncState.pendingConfigPushPaths.delete(path)) return;
    plugin.syncState.pendingConfigPushPageIndex.delete(path);
    if (!success) plugin.configSyncTasks.failed++;
    else if (plugin.syncState.appliedConfig) plugin.syncState.appliedConfig.upload++;
    plugin.recordSyncCompleted('setting', push.pageIndex, push.context ?? "");
}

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

export function clearConfigDeleteAck(plugin: FastSync, path: string): void {
    clearConfigAckWatchdog(plugin, `delete:${path}`);
    configDeleteAckOwners.get(plugin)?.delete(path);
    configDeleteOpIds.get(plugin)?.delete(path);
}

function dropPendingConfigDeleteAck(plugin: FastSync, path: string): void {
    clearConfigDeleteAck(plugin, path);
    plugin.pendingConfigDeleteAcks?.delete(path);
}

export function clearAllConfigAckWatchdogs(plugin: FastSync): void {
    plugin.configConflictManager?.cancelResolution?.();
    transientConfigReadAttempts.clear();
    const writes = configWrites.get(plugin);
    writes?.forEach(write => { write.slotHeld = false; write.release(); });
    writes?.clear();
    configDeleteAckOwners.delete(plugin);
    configDeleteOpIds.delete(plugin);
    const timers = configAckTimers.get(plugin);
    if (timers) {
        for (const timer of timers.values()) window.clearTimeout(timer);
        timers.clear();
    }
}

export function releasePendingConfigDeleteAckSlots(plugin: FastSync): void {
    for (const path of plugin.pendingConfigDeleteAcks) {
        const isVirtual = path.startsWith(plugin.localStorageManager.syncPathPrefix);
        const key = isVirtual ? path : normalizePath(path);
        clearConfigDeleteAck(plugin, key);
        if (!configWriteOwnsSlot(plugin, key)) {
            plugin.concurrencyLimiter?.releaseSlot?.(key);
        }
    }
    configDeleteAckOwners.delete(plugin);
    configDeleteOpIds.delete(plugin);
    plugin.pendingConfigDeleteAcks.clear();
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

function isInvalidUtf8ConfigError(error: unknown): boolean {
    const isTypeError = error instanceof TypeError || (error instanceof Error && error.name === "TypeError");
    return isTypeError && /utf-?8|encoded data|decoding/i.test(error.message);
}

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
const pendingConfigUpdates = new Map<string, { data: string; current: () => boolean; baseline?: {mtime: number; size: number} }>();
const ignoredConfigReleaseTimers = new Map<FastSync, Map<string, { timer: number; count: number; deadline: number; onReleased?: () => void }>>();

function recheckConfigAfterIgnore(plugin: FastSync, normalizedPath: string, expected: { mtime: number; size: number } | null): void {
    if (plugin.unloaded || !plugin.settings.configSyncEnabled || plugin.settings.readonlySyncEnabled) return;
    if (plugin.ignoredConfigFiles?.has(normalizedPath)) return;
    if (normalizedPath.startsWith(plugin.localStorageManager.syncPathPrefix)) return;
    if (plugin.configConflictManager?.has(normalizedPath)) return;
    void (async () => {
        try {
            const stat = await configRead(normalizedPath, () => plugin.app.vault.adapter.stat(normalizedPath));
            if (plugin.unloaded || plugin.ignoredConfigFiles?.has(normalizedPath)) return;
            if (expected === null) {
                if (!stat) return;
            } else if (stat && stat.mtime === expected.mtime && (stat.size === 0 || expected.size === 0 || stat.size === expected.size)) {
                return;
            }
            plugin.smartSync?.configChanged?.(normalizedPath);
            if (plugin.websocket?.isAuth && !plugin.settings.manualSyncEnabled && !plugin.settings.readonlySyncEnabled) {
                await plugin.configManager?.handleRawEvent(normalizedPath, true);
            }
        } catch (error) {
            dump("[ConfigEcho] Post-ignore recheck failed:", error);
        }
    })();
}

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
export function releaseIgnoredConfigFileDelayed(plugin: FastSync, normalizedPath: string, delayMs = 800, onReleased?: () => void): void {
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
    const effectiveOnReleased = onReleased ?? existing?.onReleased;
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
        if (entry.onReleased && !plugin.unloaded && !plugin.ignoredConfigFiles.has(normalizedPath)) {
            entry.onReleased();
        }
    }, effectiveDelay);
    pluginTimers.set(normalizedPath, { timer, count: releaseCount, deadline, onReleased: effectiveOnReleased });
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

export const configModify = async function (path: string, plugin: FastSync, eventEnter: boolean = false, content?: string,
    resolverGuard?: (content: string) => boolean, resolveMeta?: ConfigConflictResolveMeta,
    onSkip?: (reason: "unchanged" | "busy" | "excluded" | "conflict" | "encoding") => void) {
    if (plugin.settings.configSyncEnabled == false || plugin.settings.readonlySyncEnabled) return;
    const isVirtual = path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalizedPath = isVirtual ? path : normalizePath(path);
    if (!isPathInConfigSyncDirs(normalizedPath, plugin)) {
        if (resolverGuard) dumpError("[ConfigConflict] configModify rejected (outside config sync dirs):", normalizedPath);
        return;
    }
    if (eventEnter && plugin.ignoredConfigFiles.has(normalizedPath)) return;
    if (!configShouldSyncFile(normalizedPath, plugin)) {
        onSkip?.("excluded");
        if (resolverGuard) dumpError("[ConfigConflict] configModify rejected (excluded by config sync rules):", normalizedPath);
        return;
    }

    // 如果是文件系统事件（无 content），拦截 LocalStorage 虚拟路径
    if (content === undefined && isVirtual) return;

    // 未解决的配置冲突锁住该路径，避免本地自动上传在用户选择前覆盖远端
    // Keep unresolved config conflicts from auto-uploading over the remote copy
    if (!resolverGuard && plugin.configConflictManager?.isBlocked(normalizedPath)) {
        // An external editor may have resolved the conflict without opening the dialog.
        await plugin.configConflictManager.reconcileLocalCopy?.(normalizedPath);
        onSkip?.(plugin.configConflictManager.has?.(normalizedPath) ? "conflict" : "unchanged");
        if (plugin.configConflictManager.has?.(normalizedPath)) {
            dump(`ConfigModify skipped (unresolved config conflict): ${normalizedPath}`);
        }
        return false;
    }

    plugin.syncState?.pendingConfigComparisons?.delete(normalizedPath);
    plugin.syncState?.pendingSampledConfigChanges?.delete(normalizedPath);
    const previous = activeConfigWrite(plugin, normalizedPath);
    if (previous) {
        // A manual decision must revalidate its exact content. Tell the resolver
        // it is locked rather than replaying the choice against another version.
        if (resolverGuard) {
            dumpError("[ConfigConflict] configModify rejected (active config write still in flight):", normalizedPath);
            return false;
        }
        onSkip?.("busy");
        previous.queued = { content };
        plugin.smartSync?.configChanged?.(normalizedPath);
        return false;
    }

    const canSend = liveConfigGuard(plugin, normalizedPath);
    if (needsFreshConfigSocket(plugin, normalizedPath)) return false;
    const write = reserveConfigWrite(plugin, normalizedPath, !!resolverGuard);
    try {
        let digest: string | undefined;
        let size = content?.length ?? 0;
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
                    size = res.snapshot.size;
                    digest = res.snapshot.digest;
                    mtime = res.snapshot.mtime;
                    ctime = res.snapshot.ctime;
                } else if (res.status === "busy") {
                    onSkip?.("busy");
                    const attempt = (transientConfigReadAttempts.get(normalizedPath) ?? 0) + 1;
                    if (attempt <= MAX_SILENT_CONFIG_RETRIES) {
                        transientConfigReadAttempts.set(normalizedPath, attempt);
                        const delay = SILENT_CONFIG_RETRY_DELAYS[attempt - 1] ?? 4000;
                        dump(`[ConfigModify] Config busy (${attempt}/${MAX_SILENT_CONFIG_RETRIES}), auto-retrying in ${delay}ms: ${normalizedPath}`);
                        plugin.configManager?.scheduleDeferredPath?.(normalizedPath, delay, eventEnter, true);
                        plugin.smartSync?.configChanged?.(normalizedPath);
                        return;
                    }
                    transientConfigReadAttempts.delete(normalizedPath);
                    plugin.smartSync?.retryTransfer(normalizedPath, true);
                    SyncLogManager.getInstance().addLog('send', 'ConfigModify', `读取配置失败（文件持续被占用，自动重试未成功）· ${normalizedPath}`, 'error', normalizedPath);
                    return;
                }
            } catch (error) {
                if (isInvalidUtf8ConfigError(error)) {
                    transientConfigReadAttempts.delete(normalizedPath);
                    onSkip?.("encoding");
                    dump(`[ConfigModify] Skipping non-UTF-8 config file: ${normalizedPath}`);
                    SyncLogManager.getInstance().addLog('send', 'ConfigModify', `跳过非 UTF-8 配置文件 · ${normalizedPath}`, 'warning', normalizedPath);
                    return;
                }
                const attempt = (transientConfigReadAttempts.get(normalizedPath) ?? 0) + 1;
                if (attempt <= MAX_SILENT_CONFIG_RETRIES) {
                    transientConfigReadAttempts.set(normalizedPath, attempt);
                    const delay = SILENT_CONFIG_RETRY_DELAYS[attempt - 1] ?? 4000;
                    dump(`[ConfigModify] Transient read error (${attempt}/${MAX_SILENT_CONFIG_RETRIES}), auto-retrying in ${delay}ms: ${normalizedPath}`, error);
                    plugin.configManager?.scheduleDeferredPath?.(normalizedPath, delay, eventEnter, true);
                    plugin.smartSync?.configChanged?.(normalizedPath);
                    return;
                }
                transientConfigReadAttempts.delete(normalizedPath);
                plugin.smartSync?.retryTransfer(normalizedPath, true);
                dumpError("读取配置文件出错:", error);
                SyncLogManager.getInstance().addLog('send', 'ConfigModify', `读取配置失败 · ${normalizedPath} · ${String(error)}`, 'error', normalizedPath);
            }
        }

        if (!write.current() || contentHash === "" || mtime === 0) {
            return;
        }

        // --- 哈希校验：相同内容即使 mtime 改变也无需再次上传，避免插件重写配置导致回声 ---
        const savedHash = plugin.configHashManager?.getPathHash(normalizedPath);
        const currentSnapshot = { hash: contentHash, size, text: contentStr };
        // A later save can change only the gaps between the protocol samples.
        const verified = isVirtual || size <= COMPLETE_SAMPLE_LIMIT ||
            (!!digest && digest === plugin.configHashManager?.getConfirmedDigest?.(normalizedPath));
        const confirmedHash = plugin.configHashManager?.getConfirmedHash?.(normalizedPath);
        if (!resolverGuard && verified && configContentMatchesHash(savedHash, currentSnapshot) &&
            (!plugin.configHashManager?.getConfirmedHash || configContentMatchesHash(confirmedHash, currentSnapshot))) {
            if (plugin.configManager && !isVirtual) {
                plugin.configManager.updateFileState(normalizedPath, mtime);
            }
            onSkip?.("unchanged");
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
        if (!acquired) {
            // 实时写队列被清理时重新排队，避免静默丢失。 / Live edits must retry after round cleanup.
            plugin.smartSync?.retryTransfer(normalizedPath, true);
            return;
        }
        write.slotHeld = true;
        const virtualKey = isVirtual ? plugin.localStorageManager.pathToKey(normalizedPath) : null;
        const valid = () => write.current() && canSend() &&
            (!isVirtual || (virtualKey !== null && plugin.localStorageManager.getItemValue(virtualKey) === contentStr)) &&
            (resolverGuard ? resolverGuard(contentStr) : !plugin.configConflictManager?.isBlocked(normalizedPath));
        if (!valid()) {
            if (resolverGuard) {
                dumpError("[ConfigConflict] configModify rejected (guard failed after read/slot):", normalizedPath, {
                    writeCurrent: write.current(),
                    canSend: canSend(),
                    guardOk: resolverGuard(contentStr),
                });
            }
            write.slotHeld = false;
            plugin.concurrencyLimiter.releaseSlot(normalizedPath);
            return;
        }

        const useCommit = useResourceCommit(plugin);
        let commitBaseHash = "";
        if (useCommit) {
            if (resolveMeta) {
                commitBaseHash = await resolveConfigConflictBaseHash(plugin, normalizedPath, resolveMeta);
            } else {
                const resolved = await resolveCommitBaseHash(plugin, "setting", normalizedPath, "modify", confirmedConfigHash(plugin, normalizedPath));
                commitBaseHash = resolved.baseHash;
            }
            if (!valid()) {
                if (resolverGuard) dumpError("[ConfigConflict] configModify rejected (guard failed after baseHash resolution):", normalizedPath);
                write.slotHeld = false;
                plugin.concurrencyLimiter.releaseSlot(normalizedPath);
                return;
            }
        }

        dropPendingConfigDeleteAck(plugin, normalizedPath);
        const clientOpId = newConfigClientOpId();
        const wireHash = useCommit ? hashContent(contentStr) : contentHash;
        write.clientOpId = clientOpId;
        write.snapshot = { hash: wireHash, mtime, size, digest };
        plugin.pendingConfigModifies.set(normalizedPath, wireHash);
        plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);

        const payload = useCommit
            ? {
                vault: plugin.settings.vault,
                path: normalizedPath,
                pathHash: hashContent(normalizedPath),
                content: contentStr,
                contentHash: wireHash,
                baseHash: commitBaseHash,
                mtime: mtime > 0 ? mtime : Date.now(),
                ctime: ctime > 0 ? ctime : (mtime > 0 ? mtime : Date.now()),
                clientOpId,
            }
            : { ...data, clientOpId };
        const sent = await plugin.websocket.SendMessage(useCommit ? "SettingCommit" : "SettingModify", payload, () => !valid()).catch(() => false);
        if (sent) {
            watchConfigWrite(plugin, normalizedPath, write);
        } else if (write.current()) {
            write.snapshot = undefined;
            write.clientOpId = undefined;
            write.slotHeld = false;
            plugin.smartSync?.retryTransfer(normalizedPath, true);
            plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        }
        return sent;
    } finally {
        if (!write.snapshot) {
            if (write.slotHeld) {
                write.slotHeld = false;
                plugin.concurrencyLimiter.releaseSlot(normalizedPath);
            }
            finishConfigWrite(plugin, normalizedPath, write);
        }
    }
};

export const configDelete = async function (path: string, plugin: FastSync, eventEnter: boolean = false) {
    if (plugin.settings.configSyncEnabled == false || plugin.settings.readonlySyncEnabled) return;
    const isVirtual = path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalizedPath = isVirtual ? path : normalizePath(path);
    if (!isPathInConfigSyncDirs(normalizedPath, plugin)) return;
    if (eventEnter && plugin.ignoredConfigFiles.has(normalizedPath)) return;
    if (!configShouldSyncFile(normalizedPath, plugin)) return;

    if (plugin.configConflictManager?.has(normalizedPath)) return;

    // --- 新增：删除拦截 ---
    if (plugin.lastSyncPathDeleted.has(normalizedPath)) {
        dump(`Config delete intercepted: ${normalizedPath}`);
        return;
    }

    if (queueConfigDelete(plugin, normalizedPath)) return;
    plugin.syncState?.pendingConfigComparisons?.delete(normalizedPath);
    plugin.syncState?.pendingSampledConfigChanges?.delete(normalizedPath);
    const canSend = liveConfigGuard(plugin, normalizedPath);
    let ownsSlot = false;
    plugin.addIgnoredConfigFile(normalizedPath);
    try {
        ownsSlot = await plugin.concurrencyLimiter.waitForSlot(normalizedPath);
        if (!ownsSlot) {
            plugin.smartSync?.retryTransfer(normalizedPath, true);
            return;
        }
        const valid = () => canSend() && !plugin.configConflictManager?.has(normalizedPath) &&
            !hasActiveConfigWrite(plugin, normalizedPath);
        if (!valid()) return;

        // Atomic saves may recreate the path while deletion waits for its slot.
        // The watcher is muted, so explicitly queue the replacement for upload.
        const key = isVirtual ? plugin.localStorageManager.pathToKey(normalizedPath) : null;
        const recreated = isVirtual
            ? key !== null && plugin.localStorageManager.getItemValue(key) !== null
            : await configRead(normalizedPath, () => plugin.app.vault.adapter.exists(normalizedPath));
        if (!valid()) return;
        if (recreated) {
            keepLocalConfig(plugin, normalizedPath);
            return;
        }

        const useCommit = useResourceCommit(plugin);
        let commitBaseHash = "";
        if (useCommit) {
            const resolved = await resolveCommitBaseHash(plugin, "setting", normalizedPath, "delete", confirmedConfigHash(plugin, normalizedPath));
            if (!valid()) return;
            if (resolved.alreadyDeleted) {
                if (plugin.configHashManager && plugin.configHashManager.isReady()) {
                    plugin.configHashManager.removeFileHash(normalizedPath);
                }
                return;
            }
            commitBaseHash = resolved.baseHash;
        }

        const clientOpId = newConfigClientOpId();
        const token = ++configDeleteOwnerSeq;
        const data = useCommit
            ? {
                vault: plugin.settings.vault,
                path: normalizedPath,
                oldPath: "",
                baseHash: commitBaseHash,
                clientOpId,
            }
            : {
                vault: plugin.settings.vault,
                path: normalizedPath,
                pathHash: hashContent(normalizedPath),
                clientOpId,
            };
        const sent = await plugin.websocket.SendMessage(useCommit ? "SettingCommitDelete" : "SettingDelete", data, () => !valid(), () => {
            // 消息真正写入 TCP 缓冲区后加入 pending set，等待 SettingDeleteAck 再删 hash
            plugin.pendingConfigDeleteAcks.add(normalizedPath);
            let owners = configDeleteAckOwners.get(plugin);
            if (!owners) configDeleteAckOwners.set(plugin, owners = new Map<string, number>());
            owners.set(normalizedPath, token);
            let opIds = configDeleteOpIds.get(plugin);
            if (!opIds) configDeleteOpIds.set(plugin, opIds = new Map<string, string>());
            opIds.set(normalizedPath, clientOpId);
        });
        if (!sent) {
            if (configDeleteAckOwners.get(plugin)?.get(normalizedPath) === token) {
                configDeleteAckOwners.get(plugin)?.delete(normalizedPath);
                configDeleteOpIds.get(plugin)?.delete(normalizedPath);
                plugin.pendingConfigDeleteAcks.delete(normalizedPath);
            }
            plugin.smartSync?.retryTransfer(normalizedPath, true);
        } else {
            ownsSlot = false; // The ACK or its watchdog is now responsible for release.
            scheduleConfigAckWatchdog(plugin, `delete:${normalizedPath}`, () => {
                const owners = configDeleteAckOwners.get(plugin);
                const currentOwner = owners?.get(normalizedPath);
                if (currentOwner !== token) return;
                owners?.delete(normalizedPath);
                configDeleteOpIds.get(plugin)?.delete(normalizedPath);
                if (!plugin.pendingConfigDeleteAcks.has(normalizedPath)) return;
                // The outstanding delete is settled regardless; only release the
                // slot when no submitted write took over ownership of it.
                plugin.pendingConfigDeleteAcks.delete(normalizedPath);
                if (configWriteOwnsSlot(plugin, normalizedPath)) {
                    dump(`[LiveAckWatchdog] SettingDeleteAck timeout for ${normalizedPath}; slot owned by active write`);
                    return;
                }
                dump(`[LiveAckWatchdog] SettingDeleteAck timeout for ${normalizedPath}; releasing slot`);
                plugin.concurrencyLimiter.releaseSlot(normalizedPath);
                plugin.smartSync?.retryTransfer(normalizedPath, true);
            });
        }
    } catch (error) {
        if (canSend()) plugin.smartSync?.retryTransfer(normalizedPath, true);
        dumpError("[ConfigDelete] Failed to verify or send deletion", error);
    } finally {
        if (ownsSlot && !configWriteOwnsSlot(plugin, normalizedPath)) {
            plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        }
        plugin.removeIgnoredConfigFile(normalizedPath);
    }
};

// A local file watcher may ignore our writes. Incoming server changes must instead
// wait for earlier changes to that path. Keep these slots independent of outbound
// uploads so a queued mtime cannot block subsequent remote changes.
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

// Only a peer-confirmed version is a common ancestor. A scan may already have
// cached the new local bytes before the first page from the server arrives.
function confirmedConfigHash(plugin: FastSync, path: string) {
    const manager = plugin.configHashManager;
    if (manager?.getConfirmedHash) return manager.getConfirmedHash(path);
    const cached = manager?.getPathHash?.(path);
    return cached && isConfigBaselineConfirmed(plugin, path, cached) ? cached : null;
}

function queueRoundWinner(plugin: FastSync, path: string, mtime: number, context?: string) {
    const state = plugin.syncState;
    if (!context || context !== state.activeSyncContext || !state.pendingSampledConfigChanges) return false;
    // Let the guarded upload at SyncEnd own the ACK, including in manual rounds.
    state.pendingSampledConfigChanges.set(path, mtime);
    return true;
}

function keepLocalConfig(plugin: FastSync, path: string) {
    plugin.smartSync?.configChanged?.(path);
    // The watcher may have been muted by the incoming change. Re-read after
    // this round, without converting manual sync into a live upload.
    if (!plugin.settings.manualSyncEnabled) plugin.configManager?.scheduleDeferredPath?.(path, 900, false);
}

function canChooseLatest(plugin: FastSync, localTime: number, remoteTime: number) {
    const policy = plugin.settings.configSyncStrategy || plugin.settings.offlineSyncStrategy;
    return (policy === "" || policy === "latest") && !plugin.settings.readonlySyncEnabled &&
        !plugin.syncState.direction && !plugin.websocket?.oneWayPending &&
        latestTimeIsDecisive(localTime, remoteTime, plugin.settings.conflictWindowSeconds);
}

// Only a persisted pending marker for the exact on-disk version may be
// superseded. Never compete with a live upload, deletion or user resolution.
function canSettleConfig(plugin: FastSync, path: string, localHash: string, pending: string | undefined, altLocalHash?: string) {
    return !plugin.conflictChoices?.has(path) && plugin.pendingConfigModifies.get(path) === pending &&
        (pending === undefined || pending === localHash || (altLocalHash !== undefined && pending === altLocalHash)) &&
        !plugin.syncState?.pendingConfigPushPaths?.has(path) && !hasActiveConfigWrite(plugin, path) &&
        !plugin.pendingConfigDeleteAcks.has(path) && !plugin.configConflictManager?.isResolving?.(path);
}

// Store the losing version locally before allowing either device to overwrite it.
async function archiveConfig(plugin: FastSync, path: string, content: string, mtime: number, side: "local" | "remote") {
    const adapter = plugin.app.vault.adapter;
    const dir = getPluginDir(plugin) + "/conflict-archive";
    if (!await adapter.exists(dir)) {
        try { await adapter.mkdir(dir); }
        catch (error) { if (!await adapter.exists(dir)) throw error; }
    }
    const file = dir + "/" + conflictScope(plugin) + "-" + hashContent(path) + "-" + Date.now() + "-" + side + ".json";
    if (await adapter.exists(file)) throw Error("Backup already exists");
    const copy = JSON.stringify({path, mtime, side, content});
    await adapter.write(file, copy);
    if (await adapter.read(file) !== copy) throw Error("Incomplete configuration backup");
}

// Reuse the initial stat as the read boundary. A changed version must get a
// new sync decision instead of applying the old decision to a new local edit.
async function configBeforeApply(app: App, path: string, stat: { type?: string; mtime: number; ctime?: number; size: number }) {
    const result = await readStableConfigSnapshot(app, path, {
        stat, includeContent: true, verifyConsistency: true, maxRetries: 0,
    });
    if (result.status !== "ok") throw Error("配置读取期间发生变化，已保留并等待重试：" + path);
    return result.snapshot;
}

export const receiveConfigSyncModify = orderedConfigChange(async function (data: ReceiveMessage, plugin: FastSync, current: () => boolean) {
    if (plugin.settings.configSyncEnabled == false) return;

    const isVirtual = data.path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalizedPath = isVirtual ? data.path : normalizePath(data.path);
    plugin.syncState?.pendingSampledConfigChanges?.delete(normalizedPath);

    if (!isPathInConfigSyncDirs(normalizedPath, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        return;
    }

    if (!configShouldSyncFile(normalizedPath, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        return;
    }

    if (isSupersededConfigEcho(plugin, normalizedPath, data.contentHash, data.content)) {
        plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        return;
    }
    let ignored = false;
    let writeBaseline: { mtime: number; size: number } | undefined;
    try {
        // 拦截 LocalStorage 更新
        if (isVirtual) {
            const key = plugin.localStorageManager.pathToKey(normalizedPath);
            const value = key === null ? null : plugin.localStorageManager.getItemValue(key);
            const conflicts = plugin.configConflictManager;
            const prior = conflicts?.getLoaded?.(normalizedPath);
            if (!prior && conflicts?.has(normalizedPath)) throw Error("配置冲突备份暂时不可读，已保留：" + normalizedPath);
            const pending = plugin.pendingConfigModifies.get(normalizedPath);
            const localHash = value === null ? "" : hashContent(value);
            const remote = data.content ?? "";
            const remoteHash = data.contentHash || hashContent(remote);
            const changed = value !== null && (hasActiveConfigWrite(plugin, normalizedPath) ||
                pending !== undefined || !isConfigBaselineConfirmed(plugin, normalizedPath, localHash));
            if ((prior || changed) && (value !== data.content || plugin.conflictChoices?.has(normalizedPath))) {
                const localTime = key !== null && value !== null ? plugin.localStorageManager.getKnownMtime?.(key, value) ?? 0 : 0;
                const base = confirmedConfigHash(plugin, normalizedPath);
                const eligible = () => !prior?.remoteDeleted && canChooseLatest(plugin, localTime, data.mtime) &&
                    canSettleConfig(plugin, normalizedPath, localHash, pending) &&
                    conflicts?.getLoaded?.(normalizedPath) === prior && confirmedConfigHash(plugin, normalizedPath) === base;
                let apply = false;
                if (key !== null && value !== null && typeof data.content === "string" && eligible()) {
                    const keep = localTime > data.mtime;
                    try {
                        await archiveConfig(plugin, normalizedPath, keep ? remote : value,
                            keep ? data.mtime : localTime, keep ? "remote" : "local");
                        if (!current() || !configShouldSyncFile(normalizedPath, plugin)) return;
                        if (plugin.localStorageManager.getItemValue(key) !== value ||
                            plugin.localStorageManager.getKnownMtime(key, value) !== localTime) {
                            throw Error("配置已更改，等待重新同步：" + normalizedPath);
                        }
                        if (eligible()) {
                            if (keep) {
                                applyOrInvalidateRevision(plugin, "setting", normalizedPath, data.revision);
                                if (prior) await conflicts.drop(normalizedPath, true);
                                if (!current()) return;
                                if (queueRoundWinner(plugin, normalizedPath, localTime, data.context)) return;
                                plugin.smartSync?.configChanged?.(normalizedPath);
                                // A virtual key has no disk watcher to replay this decision.
                                if (!plugin.settings.manualSyncEnabled && plugin.websocket?.isAuth &&
                                    plugin.localStorageManager.getItemValue(key) === value) {
                                    await configModify(normalizedPath, plugin, false, value);
                                }
                                return;
                            }
                            apply = true;
                        }
                    } catch (error) {
                        if (!current()) return;
                        if (plugin.localStorageManager.getItemValue(key) !== value || prior !== conflicts?.getLoaded?.(normalizedPath)) throw error;
                        dumpError("Could not preserve the previous configuration version", error);
                    }
                }
                if (!apply) {
                    applyOrInvalidateRevision(plugin, "setting", normalizedPath, data.revision);
                    if (!conflicts) throw Error("此设备的设置有未同步的变化，已保留：" + normalizedPath);
                    await conflicts.recordConflict({
                        path: normalizedPath, localContent: value ?? prior?.localContent ?? "",
                        remoteContent: remote, remoteHash, remoteRevision: data.revision, remoteMtime: data.mtime || 0, remoteClientName: data.clientName,
                        remoteCtime: data.ctime || 0, reason: "localStorage",
                    });
                    return;
                }
            }
            if (value === data.content) {
                applyOrInvalidateRevision(plugin, "setting", normalizedPath, data.revision);
                if (plugin.configHashManager && plugin.configHashManager.isReady()) {
                    const mtime = data.mtime || Date.now();
                    const size = data.content?.length || 0;
                    const hash = data.contentHash || hashContent(data.content || "");
                    plugin.configHashManager.setFileHash(normalizedPath, hash, mtime, size);
                    plugin.configHashManager.confirm?.(normalizedPath, hash);
                    plugin.lastSyncMtime.set(normalizedPath, mtime);
                }
                if (!hasActiveConfigWrite(plugin, normalizedPath)) {
                    plugin.pendingConfigModifies.delete(normalizedPath);
                    plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);
                    dropPendingConfigDeleteAck(plugin, normalizedPath);
                }
                if (prior) await conflicts.drop(normalizedPath, true);
                plugin.websocket?.confirmApplied?.(data.receipt);
                return;
            }
            acquireIgnoredConfigFile(plugin, normalizedPath);
            ignored = true;
            const updated = await plugin.localStorageManager.handleReceivedUpdate(normalizedPath, data.content);
            if (!current()) return;
            if (!updated) throw Error("虚拟配置写入本地存储失败，已保留并等待重试：" + normalizedPath);
            if (data.context && plugin.syncState.appliedConfig) plugin.syncState.appliedConfig.modify++;
            if (plugin.configHashManager && plugin.configHashManager.isReady()) {
                const mtime = data.mtime || Date.now();
                const size = data.content?.length || 0;
                const hash = data.contentHash || hashContent(data.content || "");
                plugin.configHashManager.setFileHash(normalizedPath, hash, mtime, size);
                plugin.configHashManager.confirm?.(normalizedPath, hash);
                plugin.lastSyncMtime.set(normalizedPath, mtime);
            }
            applyOrInvalidateRevision(plugin, "setting", normalizedPath, data.revision);
            if (!hasActiveConfigWrite(plugin, normalizedPath)) {
                plugin.pendingConfigModifies.delete(normalizedPath);
                plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);
                dropPendingConfigDeleteAck(plugin, normalizedPath);
            }
            if (prior && conflicts.getLoaded(normalizedPath) === prior) await conflicts.drop(normalizedPath, true);
            plugin.websocket?.confirmApplied?.(data.receipt);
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

        const adapter = plugin.app.vault.adapter;
        const path = normalizedPath;
        const existing = await configRead(path, () => adapter.stat(path));
        const prior = plugin.configConflictManager?.getLoaded?.(path);
        if (!prior && plugin.configConflictManager?.has(path)) {
            throw Error("配置冲突备份暂时不可读，已保留：" + path);
        }
        const base = confirmedConfigHash(plugin, path);
        const snapshot = existing ? await configBeforeApply(plugin.app, path, existing) : null;
        if (!current() || !configShouldSyncFile(path, plugin)) return;
        if (base !== confirmedConfigHash(plugin, path)) throw Error("配置基线已变化，等待重新同步：" + path);
        const local = snapshot?.text;
        const remote = data.content ?? "";
        const remoteHash = data.contentHash;
        const conflicts = plugin.configConflictManager;
        const replace = plugin.syncState?.singlePullGuard?.(data.context, path, "setting");
        if (replace && (typeof data.content !== "string" || !remoteHash ||
            (hashContent(remote) !== remoteHash && await hashArrayBuffer(new TextEncoder().encode(remote).buffer) !== remoteHash))) {
            throw Error($("ui.single.invalid"));
        }
        if (!plugin.conflictChoices?.has(path) && snapshot && local === remote && typeof data.content === "string") {
            if (replace) {
                await replace();
                if (!current()) return;
                plugin.syncState.appliedConfig.modify++;
            }
            const mtime = snapshot.mtime || data.mtime || 0;
            applyOrInvalidateRevision(plugin, "setting", path, data.revision);
            if (plugin.configHashManager?.isReady()) {
                plugin.configHashManager.setFileHash(path, snapshot.hash, mtime, snapshot.size);
                plugin.configHashManager.confirm?.(path, snapshot.hash, snapshot.digest);
                plugin.lastSyncMtime.set(path, data.mtime || mtime);
            }
            plugin.configManager?.updateFileState(path, mtime);
            if (!hasActiveConfigWrite(plugin, path)) {
                if (plugin.pendingConfigModifies.delete(path)) {
                    plugin.localStorageManager.savePending("pendingConfigModifies", plugin.pendingConfigModifies);
                }
                dropPendingConfigDeleteAck(plugin, path);
            }
            if (conflicts?.has(path)) await conflicts.drop(path, true);
            plugin.websocket?.confirmApplied?.(data.receipt);
            return;
        }

        const pendingNow = plugin.pendingConfigModifies.get(path);
        const activeUpload = plugin.syncState?.pendingConfigPushPaths?.has(path) || hasActiveConfigWrite(plugin, path);
        // A matching sampled hash cannot rule out edits between the sampled blocks.
        const sampled = !!snapshot && snapshot.size > COMPLETE_SAMPLE_LIMIT;
        const localTextHash = !sampled && snapshot?.text !== undefined && typeof hashContent === "function"
            ? hashContent(snapshot.text)
            : undefined;
        const localMatchesBase = configContentMatchesHash(base, snapshot);
        const redundant = !!base && localMatchesBase &&
            configContentMatchesHash(pendingNow, snapshot) && !activeUpload;
        const outstanding = (pendingNow !== undefined && !redundant) || !!activeUpload ||
            !!conflicts?.isResolving?.(path) || plugin.pendingConfigDeleteAcks.has(path);
        const verified = !sampled || (!!snapshot?.digest && snapshot.digest === plugin.configHashManager?.getConfirmedDigest?.(path));
        const changed = !replace && snapshot && (!verified || base === null || !localMatchesBase);
        const remoteOnly = !plugin.conflictChoices?.has(path) && prior && !prior.remoteDeleted && snapshot && verified &&
            localMatchesBase && !outstanding && !plugin.syncState.direction;
        let conflict = !replace && !!((conflicts?.has(path) && !remoteOnly) || outstanding || changed);
        // Replayed base, local-only edit. Do not manufacture a second author.
        // A sampled large-file hash alone cannot establish remote equality.
        const remoteSampled = !!base && remote.length > COMPLETE_SAMPLE_LIMIT / 3 &&
            typeof TextEncoder !== "undefined" &&
            new TextEncoder().encode(remote).length > COMPLETE_SAMPLE_LIMIT;
        let remoteMatchesBase = !!base && remoteHash === base;
        if (!!base && !remoteMatchesBase && !remoteSampled && typeof data.content === "string") {
            if (typeof hashContent === "function" && hashContent(remote) === base) {
                remoteMatchesBase = true;
            } else if (typeof hashArrayBuffer === "function" && typeof TextEncoder !== "undefined") {
                remoteMatchesBase = await hashArrayBuffer(new TextEncoder().encode(remote).buffer) === base;
            }
        }
        if (changed && !sampled && !remoteSampled && base && remoteMatchesBase && !prior?.remoteDeleted &&
            canSettleConfig(plugin, path, snapshot.hash, pendingNow, localTextHash) &&
            !plugin.settings.readonlySyncEnabled && !plugin.syncState.direction) {
            if (prior) await conflicts.drop(path, true);
            if (current()) keepLocalConfig(plugin, path);
            return;
        }

        // For other note strategies we leave divergent configuration files to
        // the resolver. Never text-merge CSS, JavaScript or JSON.
        if (changed && snapshot && local !== undefined && typeof data.content === "string" && remoteHash &&
            (!remoteMatchesBase || sampled || remoteSampled) &&
            !prior?.remoteDeleted && canSettleConfig(plugin, path, snapshot.hash, pendingNow, localTextHash) && canChooseLatest(plugin, snapshot.mtime, data.mtime)) {
            const localWins = snapshot.mtime > data.mtime;
            try {
                await archiveConfig(plugin, path, localWins ? remote : local,
                    localWins ? data.mtime : snapshot.mtime, localWins ? "remote" : "local");
                if (!current() || !configShouldSyncFile(path, plugin)) return;
                const fresh = await configRead(path, () => adapter.read(path));
                const stat = await configRead(path, () => adapter.stat(path));
                if (!current()) return;
                if (fresh === local && stat?.mtime === snapshot.mtime && (!stat.size || stat.size === snapshot.size) &&
                    canSettleConfig(plugin, path, snapshot.hash, pendingNow, localTextHash) && confirmedConfigHash(plugin, path) === base &&
                    canChooseLatest(plugin, snapshot.mtime, data.mtime) && prior === conflicts?.getLoaded?.(path)) {
                    if (localWins) {
                        applyOrInvalidateRevision(plugin, "setting", path, data.revision);
                        if (prior) await conflicts.drop(path, true);
                        if (current() && !queueRoundWinner(plugin, path, snapshot.mtime, data.context)) keepLocalConfig(plugin, path);
                        return;
                    }
                    conflict = false;
                }
            } catch (error) {
                dumpError("Could not preserve the previous configuration version", error);
            }
        }
        if (!current()) return;
        if (conflict) {
            applyOrInvalidateRevision(plugin, "setting", path, data.revision);
            if (!conflicts) {
                plugin.configSyncTasks.failed++;
                plugin.configSyncTasks.warned = (plugin.configSyncTasks.warned ?? 0) + 1;
                plugin.smartSync?.retryTransfer(path, true);
                showSyncNotice($("ui.status.config_conflict_protected", { path }), 8000, {tone: "warning"});
                return;
            }
            await conflicts.recordConflict({
                path, localContent: local ?? prior?.localContent ?? "", remoteContent: remote,
                remoteHash, remoteRevision: data.revision, remoteMtime: data.mtime || 0, remoteClientName: data.clientName,
                remoteCtime: data.ctime || 0, reason: "modify",
            });
            return;
        }

        if (replace) await replace();
        if (!current() || !configShouldSyncFile(normalizedPath, plugin)) return;
        acquireIgnoredConfigFile(plugin, normalizedPath);
        ignored = true;
        await plugin.app.vault.adapter.write(normalizedPath, data.content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) });

        if (!current()) return;
        if (data.context && plugin.syncState.appliedConfig) plugin.syncState.appliedConfig.modify++;
        if (isSyncRulesFilePath(plugin, normalizedPath)) {
            await plugin.reloadSyncRulesFromFile();
        } else if (normalizedPath === plugin.uiProfilePath) {
            await plugin.reloadUiProfile();
        }

        if (!current()) return;


        // P2-9: 写盘后优先以磁盘实际 stat.mtime 为准（部分移动端/文件系统不支持自定义 mtime）
        const stat = await configRead(normalizedPath, () => plugin.app.vault.adapter.stat(normalizedPath));
        if (!current()) return;
        const effectiveMtime = stat?.mtime || data.mtime || 0;
        // Android 个别文件 stat.size=0；刚写入的正文长度是可靠的真实大小兜底。
        const contentBytesArr = data.content && typeof TextEncoder !== "undefined" ? new TextEncoder().encode(data.content) : null;
        const contentBytes = contentBytesArr ? contentBytesArr.byteLength : (data.content?.length || 0);
        const effectiveSize = stat?.size || contentBytes;
        if (stat) writeBaseline = { mtime: effectiveMtime, size: effectiveSize };
        await configReload(normalizedPath, plugin, false, data.content, writeBaseline);

        if (plugin.configManager) {
            plugin.configManager.updateFileState(normalizedPath, effectiveMtime);
        }


        if (plugin.configHashManager && plugin.configHashManager.isReady()) {
            const digest = contentBytesArr && contentBytesArr.byteLength > COMPLETE_SAMPLE_LIMIT
                ? await fullContentDigest(contentBytesArr.buffer)
                : undefined;
            if (!current()) return;
            plugin.configHashManager.setFileHash(normalizedPath, data.contentHash, effectiveMtime, effectiveSize);
            plugin.configHashManager.confirm?.(normalizedPath, data.contentHash, digest);
            plugin.lastSyncMtime.set(normalizedPath, effectiveMtime);
        }
        applyOrInvalidateRevision(plugin, "setting", normalizedPath, data.revision);

        if (!hasActiveConfigWrite(plugin, normalizedPath)) {
            plugin.pendingConfigModifies.delete(normalizedPath);
            plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);
            dropPendingConfigDeleteAck(plugin, normalizedPath);
        }
        if (prior && conflicts?.getLoaded?.(path) === prior) await conflicts.drop(path, true);
        plugin.websocket?.confirmApplied?.(data.receipt);
        SyncLogManager.getInstance().addLog("receive", data.context ? "ConfigAppliedScan" : "ConfigAppliedLive",
            undefined, "success", normalizedPath, plugin.settings.vault, { skipPersist: true });
    } catch (e) {
        if (!current()) return;
        dumpError("[writeConfigFile] error:", e);
        if (!checkAndNotifyCaseConflict(e, normalizedPath, plugin, 'ConfigModify')) {
            const message = e instanceof Error ? e.message : String(e);
            SyncLogManager.getInstance().addLog('receive', 'ConfigModify', message, 'error', normalizedPath);
            notifySyncFailureOnce?.(plugin, data.path, message);
        }
        plugin.smartSync?.retryTransfer(normalizedPath, true);
        plugin.configSyncTasks.failed++;
    } finally {
        if (ignored) {
            releaseIgnoredConfigFileDelayed(
                plugin,
                normalizedPath,
                800,
                writeBaseline ? () => recheckConfigAfterIgnore(plugin, normalizedPath, writeBaseline!) : undefined
            );
        }
        if (current()) plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
    }
});

export const receiveConfigUpload = orderedConfigChange(async function (data: ReceivePathMessage, plugin: FastSync, current: () => boolean) {
    // Issue #275: 入口处即拦截 configSyncEnabled=false 或只读模式，不读取也不上传配置
    if (!plugin.settings.configSyncEnabled || plugin.settings.readonlySyncEnabled) {
        if (plugin.settings.readonlySyncEnabled) {
            dump(`Read-only mode: Intercepted config upload request for ${data.path}`);
            markConfigUploadRefused(plugin, data.path);
            const refusedPath = configPathKey(plugin, data.path);
            plugin.syncState?.pendingConfigComparisons?.delete(refusedPath);
            plugin.syncState?.pendingSampledConfigChanges?.delete(refusedPath);
        }
        plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        return;
    }

    const isVirtual = data.path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalizedPath = isVirtual ? data.path : normalizePath(data.path);
    // The peer explicitly says it lacks this local version; only a completed
    // upload can confirm it, never the end-of-round comparison settlement.
    plugin.syncState?.pendingConfigComparisons?.delete(normalizedPath);
    plugin.syncState?.pendingSampledConfigChanges?.delete(normalizedPath);

    if (!isPathInConfigSyncDirs(normalizedPath, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        return;
    }

    if (!configShouldSyncFile(normalizedPath, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        return;
    }
    if (plugin.configConflictManager?.has(normalizedPath)) {
        dump(`[ConfigUpload] Skipped while config conflict is unresolved: ${normalizedPath}`);
        plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        return;
    }

    for (let previous = activeConfigWrite(plugin, normalizedPath); previous; previous = activeConfigWrite(plugin, normalizedPath)) {
        pendingConfigUploadWaits.set(plugin, (pendingConfigUploadWaits.get(plugin) ?? 0) + 1);
        try {
            await previous.done;
        } finally {
            const remaining = (pendingConfigUploadWaits.get(plugin) ?? 1) - 1;
            if (remaining > 0) pendingConfigUploadWaits.set(plugin, remaining);
            else pendingConfigUploadWaits.delete(plugin);
        }
        if (!current()) return;
    }
    if (needsFreshConfigSocket(plugin, normalizedPath)) {
        if (current()) {
            plugin.configSyncTasks.failed++;
            plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        }
        return;
    }
    const write = reserveConfigWrite(plugin, normalizedPath);
    try {
        await uploadConfigSnapshot(data, plugin, normalizedPath, write, current);
    } finally {
        if (!write.snapshot) {
            if (write.slotHeld) {
                write.slotHeld = false;
                plugin.concurrencyLimiter.releaseSlot(normalizedPath);
            }
            finishConfigWrite(plugin, normalizedPath, write);
        }
    }
}, uploadQueues);

async function uploadConfigSnapshot(data: ReceivePathMessage, plugin: FastSync, normalizedPath: string, write: ConfigWrite, current: () => boolean) {
    // 标记本次上传是否属于同步轮次，用于 waitForSlot 被取消时区分重试与取消语义。
    // Whether this upload belongs to a sync round; drives cancel vs retry semantics.
    const roundOwnedUpload = !!(data.context || data.pageIndex !== undefined);
    let size = 0;
    let contentStr = "";
    let contentHash = "";
    let mtime = 0;
    let ctime = 0;
    let found = false;
    let digest: string | undefined;

    try {
        let res: StableConfigSnapshotResult;
        if (normalizedPath.startsWith(plugin.localStorageManager.syncPathPrefix)) {
            const snapshot = plugin.localStorageManager.getStorageSnapshot(normalizedPath);
            res = snapshot ? { status: "ok", snapshot } : { status: "missing" };
        } else {
            res = await readStableConfigSnapshot(plugin.app, normalizedPath, { includeContent: true, verifyConsistency: true, ms: 12000 });
        }
        if (res.status === "ok") {
            contentStr = res.snapshot.text ?? "";
            contentHash = res.snapshot.hash;
            size = res.snapshot.size;
            digest = res.snapshot.digest;
            mtime = res.snapshot.mtime;
            ctime = res.snapshot.ctime;
            found = true;
        } else if (res.status === "busy") {
            if (!current()) return;
            dump(`[ConfigUpload] Config file is actively being written, deferring upload: ${normalizedPath}`);
            plugin.configSyncTasks.failed++;
            plugin.configManager?.scheduleDeferredPath?.(normalizedPath, 1000, false, true);
            plugin.smartSync?.configChanged?.(normalizedPath);
            plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
            return;
        }
    } catch (error) {
        if (!current()) return;
        if (isInvalidUtf8ConfigError(error)) {
            dump(`[ConfigUpload] Skipping non-UTF-8 config file: ${normalizedPath}`);
            SyncLogManager.getInstance().addLog('send', 'ConfigModify', `跳过非 UTF-8 配置文件 · ${normalizedPath}`, 'warning', normalizedPath);
            plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
            return;
        }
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
        if (plugin.settings.readonlySyncEnabled) markConfigUploadRefused(plugin, normalizedPath);
        if (!roundOwnedUpload) plugin.smartSync?.retryTransfer(normalizedPath, true);
        dump(`Config upload aborted (concurrency slot cancelled): ${normalizedPath}`);
        return;
    }
    write.slotHeld = true;

    const validUpload = () => write.current() && current() && !plugin.settings.readonlySyncEnabled &&
        !plugin.configConflictManager?.has(normalizedPath) && configShouldSyncFile(normalizedPath, plugin);
    if (!validUpload()) {
        write.slotHeld = false;
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        if (plugin.settings.readonlySyncEnabled) markConfigUploadRefused(plugin, normalizedPath);
        if (!current()) return;
        plugin.recordSyncCompleted("setting", data.pageIndex, data.context ?? "");
        return;
    }
    const useCommit = useResourceCommit(plugin);
    let commitBaseHash = "";
    if (useCommit) {
        const resolved = await resolveCommitBaseHash(plugin, "setting", normalizedPath, "modify", confirmedConfigHash(plugin, normalizedPath));
        if (!validUpload()) {
            write.slotHeld = false;
            plugin.concurrencyLimiter.releaseSlot(normalizedPath);
            if (plugin.settings.readonlySyncEnabled) markConfigUploadRefused(plugin, normalizedPath);
            if (!current()) return;
            plugin.recordSyncCompleted("setting", data.pageIndex, data.context ?? "");
            return;
        }
        commitBaseHash = resolved.baseHash;
    }
    // 登记 NeedPush 驱动的配置上传路径，供 SettingModifyAck / SettingCommitAck 精确归账（P2-3）
    const clientOpId = newConfigClientOpId();
    const wireHash = useCommit ? hashContent(contentStr) : contentHash;
    write.clientOpId = clientOpId;
    write.snapshot = { hash: wireHash, mtime, size, digest };
    write.push = { pageIndex: data.pageIndex, context: data.context || plugin.syncState.activeSyncContext || undefined };
    plugin.syncState.pendingConfigPushPaths.add(normalizedPath);
    if (data.pageIndex !== undefined) {
        plugin.syncState.pendingConfigPushPageIndex.set(normalizedPath, data.pageIndex);
    }
    plugin.pendingConfigModifies.set(normalizedPath, wireHash);
    plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);

    const uploadPayload = useCommit
        ? {
            vault: plugin.settings.vault,
            path: normalizedPath,
            pathHash: hashContent(normalizedPath),
            content: contentStr,
            contentHash: wireHash,
            baseHash: commitBaseHash,
            mtime: mtime > 0 ? mtime : Date.now(),
            ctime: ctime > 0 ? ctime : (mtime > 0 ? mtime : Date.now()),
            clientOpId,
        }
        : { ...sendData, clientOpId };
    const sent = await plugin.websocket.SendMessage(useCommit ? "SettingCommit" : "SettingModify", uploadPayload, () => !validUpload(), undefined, write.push.context).catch(() => false);
    if (sent) {
        watchConfigWrite(plugin, normalizedPath, write);
    } else if (write.current()) {
        write.snapshot = undefined;
        write.clientOpId = undefined;
        write.slotHeld = false;
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        plugin.smartSync?.retryTransfer(normalizedPath, true);
        completeConfigPush(plugin, normalizedPath, write, false);
    }
}

export const receiveConfigSyncMtime = orderedConfigChange(async function (data: ReceiveMtimeMessage & { context?: string }, plugin: FastSync, current: () => boolean) {
    if (plugin.settings.configSyncEnabled == false) return;

    const isVirtual = data.path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalizedPath = isVirtual ? data.path : normalizePath(data.path);

    // SettingSyncMtime has no content identity and cannot acknowledge a write.
    const writing = () => hasActiveConfigWrite(plugin, normalizedPath) ||
        plugin.pendingConfigModifies?.has(normalizedPath) || plugin.pendingConfigDeleteAcks?.has(normalizedPath);
    const complete = () => {
        if (current() && (data.pageIndex !== undefined || data.context)) {
            plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        }
    };
    const changedAt = plugin.syncState?.pendingSampledConfigChanges?.get(normalizedPath);
    if (changedAt !== undefined) {
        // Never stamp over the edit or push blindly over a newer remote copy.
        if (data.mtime > changedAt) {
            plugin.syncState.pendingSampledConfigChanges.delete(normalizedPath);
            plugin.smartSync?.retryTransfer(normalizedPath, true);
            plugin.configSyncTasks.failed++;
        }
        complete();
        return;
    }
    if (writing() || !isPathInConfigSyncDirs(normalizedPath, plugin) || !configShouldSyncFile(normalizedPath, plugin)) {
        complete();
        return;
    }

    let ignored = false;
    let writeBaseline: { mtime: number; size: number } | undefined;
    try {
        if (plugin.configConflictManager?.has(normalizedPath)) {
            dump(`[ConfigMtime] Skipped while config conflict is unresolved: ${normalizedPath}`);
            return;
        }
        if (!isVirtual && await configRead(normalizedPath, () => plugin.app.vault.adapter.exists(normalizedPath))) {
            const adapter = plugin.app.vault.adapter;
            const before = await configRead(normalizedPath, () => adapter.stat(normalizedPath));
            if (!before || !current()) return;
            const content = await configRead(normalizedPath, () => adapter.readBinary(normalizedPath));
            const after = await configRead(normalizedPath, () => adapter.stat(normalizedPath));
            if (!current() || writing() || !configShouldSyncFile(normalizedPath, plugin)) return;
            if (!after || after.size !== before.size || after.mtime !== before.mtime ||
                (after.size > 0 && after.size !== content.byteLength) || plugin.configConflictManager?.has(normalizedPath)) {
                plugin.smartSync?.configChanged?.(normalizedPath);
                return;
            }
            acquireIgnoredConfigFile(plugin, normalizedPath);
            ignored = true;
            await plugin.app.vault.adapter.writeBinary(normalizedPath, content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) });

            const stat = await configRead(normalizedPath, () => plugin.app.vault.adapter.stat(normalizedPath));
            if (!current() || writing()) return;
            const effectiveMtime = stat?.mtime || data.mtime || 0;
            const effectiveSize = stat?.size || content.byteLength;
            if (stat) writeBaseline = { mtime: effectiveMtime, size: effectiveSize };
            if (stat) SyncLogManager.getInstance().resolveFailures?.(["ConfigMtime"], normalizedPath);

            plugin.configManager?.updateFileState(normalizedPath, effectiveMtime);
            plugin.lastSyncMtime.set(normalizedPath, effectiveMtime);
            applyOrInvalidateRevision(plugin, "setting", normalizedPath, data.revision);

            if (plugin.configHashManager && plugin.configHashManager.isReady()) {
                const hashToStore = plugin.configHashManager.getPathHash(normalizedPath);
                if (hashToStore !== null) {
                    plugin.configHashManager.setFileHash(normalizedPath, hashToStore, effectiveMtime, effectiveSize);
                }
            }
        }

    } catch (e) {
        if (!current()) return;
        dumpError("[updateConfigFileTime] error:", e);
        if (!checkAndNotifyCaseConflict(e, normalizedPath, plugin, 'ConfigMtime')) {
            const message = e instanceof Error ? e.message : String(e);
            SyncLogManager.getInstance().addLog('receive', 'ConfigMtime', message, 'error', normalizedPath);
            notifySyncFailureOnce?.(plugin, data.path, message);
        }
        plugin.smartSync?.retryTransfer(normalizedPath, true);
        plugin.configSyncTasks.failed++;
    } finally {
        if (ignored) {
            releaseIgnoredConfigFileDelayed(
                plugin,
                normalizedPath,
                800,
                writeBaseline ? () => recheckConfigAfterIgnore(plugin, normalizedPath, writeBaseline!) : undefined
            );
        }
        complete();
    }
});

export const receiveConfigSyncDelete = orderedConfigChange(async function (data: { path: string, clientName?: string, lastTime?: number, pageIndex?: number; context?: string }, plugin: FastSync, current: () => boolean) {
    if (plugin.settings.configSyncEnabled == false) return;

    const isVirtual = data.path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalizedPath = isVirtual ? data.path : normalizePath(data.path);
    plugin.syncState?.pendingSampledConfigChanges?.delete(normalizedPath);

    if (!isPathInConfigSyncDirs(normalizedPath, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        return;
    }

    if (!configShouldSyncFile(normalizedPath, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex, data.context ?? "");
        return;
    }

    pendingConfigUpdates.delete(normalizedPath);
    let ignored = false;
    let deletedDisk = false;
    try {
        if (plugin.configConflictManager?.has(normalizedPath)) {
            const existingConflict = plugin.configConflictManager.getLoaded(normalizedPath);
            if (!existingConflict) throw Error("配置冲突备份暂时不可读，已保留：" + normalizedPath);
            const key = isVirtual ? plugin.localStorageManager.pathToKey(normalizedPath) : null;
            const local = key !== null ? plugin.localStorageManager.getItemValue(key)
                : (await configRead(normalizedPath, () => readFileSnapshot(plugin.app, normalizedPath, { includeContent: true }), 30000))?.text;
            if (!current()) return;
            const tombRev = recordTombstoneOrInvalidate(plugin, "setting", normalizedPath, data.lastTime);
            await plugin.configConflictManager.recordConflict({
                path: normalizedPath,
                localContent: local ?? existingConflict.localContent,
                remoteContent: "",
                remoteHash: "",
                remoteRevision: tombRev || undefined,
                remoteDeleted: true, remoteClientName: data.clientName,
                reason: "delete",
            });
            return;
        }
        if (isVirtual) {
            const key = plugin.localStorageManager.pathToKey(normalizedPath);
            const value = key === null ? null : plugin.localStorageManager.getItemValue(key);
            if (value !== null) {
                if (hasActiveConfigWrite(plugin, normalizedPath) || plugin.pendingConfigModifies.has(normalizedPath) ||
                    !isConfigBaselineConfirmed(plugin, normalizedPath, hashContent(value))) {
                    const tombRev = recordTombstoneOrInvalidate(plugin, "setting", normalizedPath, data.lastTime);
                    if (plugin.configConflictManager) {
                        await plugin.configConflictManager.recordConflict({
                            path: normalizedPath,
                            localContent: value,
                            remoteContent: "",
                            remoteHash: "",
                            remoteRevision: tombRev || undefined,
                            remoteDeleted: true, remoteClientName: data.clientName,
                            reason: "delete",
                        });
                        return;
                    }
                    throw Error("此设备的设置有未同步的变化，已保留：" + normalizedPath);
                }
                acquireIgnoredConfigFile(plugin, normalizedPath);
                ignored = true;
                const deleted = plugin.localStorageManager.handleReceivedDelete?.(normalizedPath);
                if (!current()) return;
                if (!deleted) throw Error("虚拟配置删除本地存储失败，已保留并等待重试：" + normalizedPath);
                if (data.context && plugin.syncState.appliedConfig) {
                    plugin.syncState.appliedConfig.delete++;
                }
                SyncLogManager.getInstance().addLog("receive", "SettingSyncDelete", undefined, "success", normalizedPath, plugin.settings.vault, {
                    skipPersist: true,
                    ...(data.clientName ? { clientName: data.clientName } : {}),
                });
            } else if (data.context && data.context === plugin.syncState.activeSyncContext) {
                plugin.syncState.alreadyAbsentDeletes = (plugin.syncState.alreadyAbsentDeletes ?? 0) + 1;
            }
        } else {
            const existing = await configRead(normalizedPath, () => plugin.app.vault.adapter.stat(normalizedPath));
            if (!current() || !configShouldSyncFile(normalizedPath, plugin)) return;
            if (existing) {
                const base = confirmedConfigHash(plugin, normalizedPath);
                const snapshot = await configBeforeApply(plugin.app, normalizedPath, existing);
                if (!current()) return;
                if (!base || !configContentMatchesHash(base, snapshot) || snapshot.size > 10 * 1024 * 1024 ||
                    plugin.pendingConfigModifies.has(normalizedPath)) {
                    const tombRev = recordTombstoneOrInvalidate(plugin, "setting", normalizedPath, data.lastTime);
                    if (plugin.configConflictManager) {
                        await plugin.configConflictManager.recordConflict({
                            path: normalizedPath,
                            localContent: snapshot?.text ?? "",
                            remoteContent: "",
                            remoteHash: "",
                            remoteRevision: tombRev || undefined,
                            remoteDeleted: true, remoteClientName: data.clientName,
                            reason: "delete",
                        });
                        return;
                    }
                    throw Error("配置文件有未核实的变化，已保留：" + normalizedPath);
                }
                if (!configShouldSyncFile(normalizedPath, plugin) || plugin.configConflictManager?.has(normalizedPath) ||
                    hasActiveConfigWrite(plugin, normalizedPath) || confirmedConfigHash(plugin, normalizedPath) !== base) {
                    throw Error("配置同步状态已变化，已保留并等待重试：" + normalizedPath);
                }
                acquireIgnoredConfigFile(plugin, normalizedPath);
                ignored = true;
                plugin.lastSyncPathDeleted.add(normalizedPath);
                try {
                    await adapterRemove(plugin.app.vault.adapter, normalizedPath);
                    if (typeof plugin.app.vault.adapter?.exists === "function" && await plugin.app.vault.adapter.exists(normalizedPath)) {
                        throw new Error("Config file still exists after removal");
                    }
                    deletedDisk = true;
                    if (data.context && current() && plugin.syncState.appliedConfig) plugin.syncState.appliedConfig.delete++;
                    SyncLogManager.getInstance().addLog("receive", "SettingSyncDelete", undefined, "success", normalizedPath, plugin.settings.vault, {
                        skipPersist: true,
                        ...(data.clientName ? { clientName: data.clientName } : {}),
                    });
                } finally {
                    window.setTimeout(() => {
                        plugin.lastSyncPathDeleted.delete(normalizedPath);
                    }, 500);
                }
            } else if (data.context && data.context === plugin.syncState.activeSyncContext) {
                plugin.syncState.alreadyAbsentDeletes = (plugin.syncState.alreadyAbsentDeletes ?? 0) + 1;
            }
        }
        if (!current()) return;
        recordTombstoneOrInvalidate(plugin, "setting", normalizedPath, data.lastTime);
        if (plugin.configManager && !isVirtual) {
            plugin.configManager.removeFileState(normalizedPath);
            if (normalizedPath === plugin.uiProfilePath) await plugin.reloadUiProfile();
        }
        if (plugin.configHashManager && plugin.configHashManager.isReady()) {
            plugin.configHashManager.removeFileHash(normalizedPath);
        }
        if (!hasActiveConfigWrite(plugin, normalizedPath)) {
            plugin.pendingConfigModifies.delete(normalizedPath);
            plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);
        }
    } catch (e) {
        if (!current()) return;
        dumpError("[receiveConfigSyncDelete] error:", e);
        const message = e instanceof Error ? e.message : String(e);
        SyncLogManager.getInstance().addLog('receive', 'ConfigDelete', message, 'error', normalizedPath);
        notifySyncFailureOnce?.(plugin, data.path, message);
        plugin.smartSync?.retryTransfer(normalizedPath, true);
        plugin.configSyncTasks.failed++;
    } finally {
        if (ignored) {
            releaseIgnoredConfigFileDelayed(
                plugin,
                normalizedPath,
                800,
                deletedDisk ? () => recheckConfigAfterIgnore(plugin, normalizedPath, null) : undefined
            );
        }
        if (current()) {
            if (!configWriteOwnsSlot(plugin, normalizedPath) && !configDeleteOwnsSlot(plugin, normalizedPath)) {
                plugin.concurrencyLimiter.releaseSlot(normalizedPath);
            }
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
export const receiveConfigModifyAck = async function (data: { lastTime?: number; path?: string; clientOpId?: string; revision?: string }, plugin: FastSync) {
    const isVirtual = !!data.path && data.path.startsWith(plugin.localStorageManager.syncPathPrefix);
    let normalizedPath = data.path ? (isVirtual ? data.path : normalizePath(data.path)) : "";
    const clientOpId = hasConfigClientOpId(data.clientOpId) ? data.clientOpId : "";
    const directOpCorrelation = supportsClientOpId(plugin);

    if (directOpCorrelation || clientOpId) {
        if (!clientOpId) {
            dump(`SettingModifyAck ignored (missing clientOpId on vNext server): ${normalizedPath}`);
            return;
        }
        // 带 opId 时只接受与当前 ConfigWrite 匹配的 ACK；其余安全忽略，绝不触碰新写入/槽位/基线。
        const writes = configWrites.get(plugin);
        let write = normalizedPath ? writes?.get(normalizedPath) : undefined;
        if (!write || write.clientOpId !== clientOpId) {
            let matchedPath = "";
            if (writes) {
                for (const [candidatePath, candidate] of writes) {
                    if (candidate.clientOpId === clientOpId) {
                        matchedPath = candidatePath;
                        write = candidate;
                        break;
                    }
                }
            }
            if (!write) {
                dump(`SettingModifyAck ignored (unknown/stale clientOpId): ${clientOpId}`);
                return;
            }
            normalizedPath = matchedPath;
        }
    }
    if (!normalizedPath) return;
    if (!directOpCorrelation) {
        const socket = plugin.websocket?.ws;
        if (socket && expiredConfigWrites.get(socket)?.delete(normalizedPath)) return;
    }
    const write = activeConfigWrite(plugin, normalizedPath);
    if (!write?.snapshot) return;
    if (clientOpId && write.clientOpId !== clientOpId) {
        dump(`SettingModifyAck ignored (opId no longer active): ${clientOpId}`);
        return;
    }
    applyOrInvalidateRevision(plugin, "setting", normalizedPath, data.revision);
    const { hash, mtime, size } = write.snapshot;
    try {
        // The disk may already contain a successor. Never pair its stat with
        // the acknowledged bytes, or a scan can classify it as synchronized.
        if (plugin.pendingConfigModifies.get(normalizedPath) === hash) {
            if (plugin.configHashManager?.isReady()) {
                plugin.configHashManager.setFileHash(normalizedPath, hash, mtime, size);
                plugin.configHashManager.confirm?.(normalizedPath, hash, write.snapshot.digest);
            }
            plugin.pendingConfigModifies.delete(normalizedPath);
            plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);
            if (write.manual) plugin.configConflictManager?.handleModifyAck(normalizedPath, hash);
        } else if (plugin.configHashManager?.isReady()) {
            // PR #341: local config changed again while this upload was in flight;
            // advance confirmed baseline to the acknowledged server version and invalidate stat cache (mtime: 0).
            if (typeof plugin.configHashManager.setBaselineHash === "function") {
                plugin.configHashManager.setBaselineHash(normalizedPath, hash, write.snapshot.digest);
            } else {
                plugin.configHashManager.setFileHash(normalizedPath, hash, 0, 0);
                plugin.configHashManager.confirm?.(normalizedPath, hash, write.snapshot.digest);
            }
        }
        completeConfigPush(plugin, normalizedPath, write, true);
    } finally {
        write.slotHeld = false;
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        finishConfigWrite(plugin, normalizedPath, write);
    }
};

/**
 * 收到 SettingDeleteAck，仅当路径仍在 pending set 中时才从 configHashManager 移除
 */
export const receiveConfigDeleteAck = function (data: { lastTime?: number; path?: string; clientOpId?: string; revision?: string }, plugin: FastSync) {
    const isVirtual = !!data.path && data.path.startsWith(plugin.localStorageManager.syncPathPrefix);
    let normalizedPath = data.path ? (isVirtual ? data.path : normalizePath(data.path)) : "";
    const clientOpId = hasConfigClientOpId(data.clientOpId) ? data.clientOpId : "";
    const directOpCorrelation = supportsClientOpId(plugin);

    if (directOpCorrelation || clientOpId) {
        if (!clientOpId) {
            dump(`SettingDeleteAck ignored (missing clientOpId on vNext server): ${normalizedPath}`);
            return;
        }
        const opIds = configDeleteOpIds.get(plugin);
        const pending = plugin.pendingConfigDeleteAcks;
        let matchedPath = "";
        if (normalizedPath && pending?.has?.(normalizedPath) && opIds?.get(normalizedPath) === clientOpId) {
            matchedPath = normalizedPath;
        }
        if (!matchedPath && opIds) {
            for (const [candidatePath, candidateOpId] of opIds) {
                if (candidateOpId === clientOpId && pending?.has?.(candidatePath)) {
                    matchedPath = candidatePath;
                    break;
                }
            }
        }
        if (!matchedPath) {
            dump(`SettingDeleteAck ignored (unknown/stale clientOpId): ${clientOpId}`);
            return;
        }
        normalizedPath = matchedPath;
    }
    if (normalizedPath) {
        if (data.revision) {
            applyOrInvalidateRevision(plugin, "setting", normalizedPath, data.revision);
        } else {
            recordTombstoneOrInvalidate(plugin, "setting", normalizedPath, data.lastTime);
        }
        clearConfigAckWatchdog(plugin, `delete:${normalizedPath}`);
        configDeleteAckOwners.get(plugin)?.delete(normalizedPath);
    }
    if (normalizedPath && plugin.pendingConfigDeleteAcks.has(normalizedPath)) {
        if (plugin.configHashManager && plugin.configHashManager.isReady()) {
            plugin.configHashManager.removeFileHash(normalizedPath);
        }
        dropPendingConfigDeleteAck(plugin, normalizedPath);
        if (!configWriteOwnsSlot(plugin, normalizedPath)) plugin.concurrencyLimiter.releaseSlot(normalizedPath);
    } else if (normalizedPath) {
        clearConfigDeleteAck(plugin, normalizedPath);
    }
};

/**
 * 判断带 clientOpId 的错误 ACK 是否属于当前待确认配置操作。
 * Legacy errors (no clientOpId) pass through; stale/unknown opIds must not
 * cancel or release newer config writes/deletes.
 */
export function acceptConfigClientOpError(plugin: FastSync, action: string, path: string, clientOpId?: string | null): boolean {
    if (!clientOpId) return true;
    if (action.includes("Delete")) {
        const opIds = configDeleteOpIds.get(plugin);
        const pending = plugin.pendingConfigDeleteAcks;
        if (!opIds || !pending) return false;
        let matchedPath = "";
        if (path && pending.has(path) && opIds.get(path) === clientOpId) matchedPath = path;
        if (!matchedPath) {
            for (const [candidatePath, candidateOpId] of opIds) {
                if (candidateOpId === clientOpId && pending.has(candidatePath)) {
                    matchedPath = candidatePath;
                    break;
                }
            }
        }
        if (!matchedPath) return false;
        if (matchedPath !== path) {
            clearConfigDeleteAck(plugin, matchedPath);
            pending.delete(matchedPath);
            if (!configWriteOwnsSlot(plugin, matchedPath)) plugin.concurrencyLimiter?.releaseSlot?.(matchedPath);
        }
        return true;
    }
    const writes = configWrites.get(plugin);
    if (!writes) return false;
    let matchedPath = "";
    let matched: ConfigWrite | undefined;
    if (path) {
        const candidate = writes.get(path);
        if (candidate?.clientOpId === clientOpId) {
            matchedPath = path;
            matched = candidate;
        }
    }
    if (!matched) {
        for (const [candidatePath, candidate] of writes) {
            if (candidate.clientOpId === clientOpId) {
                matchedPath = candidatePath;
                matched = candidate;
                break;
            }
        }
    }
    if (!matched) return false;
    if (matchedPath !== path) {
        cancelConfigWrite(plugin, matchedPath);
        if (matched.slotHeld) {
            matched.slotHeld = false;
            plugin.concurrencyLimiter?.releaseSlot?.(matchedPath);
        }
    }
    return true;
}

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
    if (CONFIG_ROOT_FILES_EXCLUDE.includes(relative) || CONFIG_ROOT_EPHEMERAL_FILE_RE.test(relative)) return false;
    if (isDefaultExcludedPluginInternalPath(normalized, configRoot, false)) return false;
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
                if (isInvalidUtf8ConfigError(error) || failures > retryDelays.length) {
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
        includeDigest?: boolean;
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
                () => readFileSnapshot(app, path, { cached, stat: before as { type: "file"; mtime: number; ctime: number; size: number }, includeContent: options.includeContent, includeDigest: options.includeDigest }),
                ms
            );
        } catch (error) {
            if (isInvalidUtf8ConfigError(error)) {
                throw error;
            }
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
    const configRoot = normalizePath(plugin.app.vault.configDir);
    const roots = new Set(configDirs.map(normalizePath));
    const scan = async (rawDir: string): Promise<void> => {
        if (active && !active()) throw Error("Paused background inventory");
        const dir = normalizePath(rawDir);
        if (visited.has(dir) || dir.split('/').includes('.git')) return;
        if (isDefaultExcludedPluginInternalPath(dir, configRoot, true) && !isSyncRulesAncestor(plugin, dir) && !couldWhitelistMatchDescendant(dir, whitelistRules)) {
            dump('Config scan skipped excluded plugin internal folder:', dir);
            return;
        }
        visited.add(dir);
        const required = verify && (dir === configRoot ||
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
            const excludedFolder = isDefaultExcludedPluginInternalPath(normalizedFolder, configRoot, true) || configIsPathExcluded(normalizedFolder, plugin);
            if (excludedFolder && !isSyncRulesAncestor(plugin, normalizedFolder) && !couldWhitelistMatchDescendant(normalizedFolder, whitelistRules)) {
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

export const configReload = async function (path: string, plugin: FastSync, _eventEnter: boolean = false, data: string = "", baseline?: {mtime: number; size: number}) {
    const { api, apiToken, vault } = plugin.settings;
    const current = () => !plugin.unloaded && plugin.settings.configSyncEnabled &&
        api === plugin.settings.api && apiToken === plugin.settings.apiToken && vault === plugin.settings.vault;
    pendingConfigUpdates.set(normalizePath(path), { data, current, baseline });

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
        for (const [p] of updates) {
            plugin.addIgnoredConfigFile(p);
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
                if (p === configDir + "/app.json" || p === configDir + "/appearance.json" || p === configDir + "/community-plugins.json") {
                    // Never replay an old JSON snapshot into Obsidian after a local save.
                    try {
                        const latest = await configRead(p, () => app.vault.adapter.read(p));
                        if (!update.current() || pendingConfigUpdates.has(p)) continue;
                        if (latest !== d) {
                            plugin.smartSync?.configChanged?.(p);
                            continue;
                        }
                    } catch (error) {
                        if (update.current()) plugin.smartSync?.retryTransfer(p, true);
                        dumpError("[Sync] Failed to verify pending configuration", error);
                        continue;
                    }
                }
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
            for (const [p, update] of updates) {
                const expected = update.baseline;
                releaseIgnoredConfigFileDelayed(plugin, p, 1200, expected ? () => {
                    if (update.current()) recheckConfigAfterIgnore(plugin, p, expected);
                } : undefined);
            }
        }
    };

    reloadTimer = window.setTimeout(() => { void checkAndReload(); }, 1000);
};
