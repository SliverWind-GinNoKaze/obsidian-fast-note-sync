import { EventRef } from "obsidian";

import { hashContent, dump, dumpError, isExternalDocumentPath, SyncRule, type FileSnapshot } from "../utils/helpers";
import { configModify } from "../sync/operator_config";
import type FastSync from "../../main";

type MetadataField =
    | 'lastNoteSyncTime' | 'lastFileSyncTime' | 'lastConfigSyncTime' | 'lastFolderSyncTime'
    | 'idlePauseDays' | 'idlePauseLocked' | 'idleResumeTime'
    | 'lastSyncSuccessTime' | 'lastNoteSyncSuccessTime' | 'lastFileSyncSuccessTime' | 'conflictScopeTime'
    | 'clientName' | 'isInitSync' | 'serverVersion' | 'serverChangelog'
    | 'serverVersionIsNew' | 'serverVersionNewName' | 'serverVersionNewLink' | 'serverVersionNewChangelogContent'
    | 'serverVersionChangelogContent' | 'pluginVersionIsNew' | 'pluginVersionNewName' | 'pluginVersionNewLink'
    | 'pluginVersionNewChangelogContent' | 'pluginVersionChangelogContent' | 'internalExcludes' | 'apiToken'
    | 'apiUrl' | 'vault' | 'autoRedirectEnabled' | 'wsPreProbeEnabled'
    | 'serverVersionHistory' | 'pluginVersionHistory';


/**
 * LocalStorage 管理器
 * 负责将 localStorage 中的特定项映射为虚拟文件进行同步
 */
export class LocalStorageManager {
    private plugin: FastSync;
    /**
     * 同步虚拟路径前缀
     */
    public syncPathPrefix: string = "_localStorage/";
    private lastHashes: Map<string, string> = new Map();
    private lastMtimes: Map<string, number> = new Map();
    private watchTimer: number | null = null;
    private storageHandler: ((event: StorageEvent) => void) | null = null;
    private leafChangeRef: EventRef | null = null;

    /**
     * 底层读原子操作
     */
    private read(key: string): string | null {
        return this.plugin.app.loadLocalStorage(key) as string | null;
    }

    private write(key: string, value: string | null): void {
        try {
            this.plugin.app.saveLocalStorage(key, value);
        } catch (error) {
            dumpError(`[LocalStorageManager] Failed to save localStorage key "${key}":`, error);
        }
    }

    // Remote config writes must prove the value reached localStorage before the
    // caller acknowledges them. A quota/blocked-storage failure must never turn
    // into a silently completed sync page.
    private writeVerified(key: string, value: string | null): boolean {
        try {
            this.plugin.app.saveLocalStorage(key, value);
        } catch (error) {
            dumpError(`[LocalStorageManager] Failed to save localStorage key "${key}":`, error);
            return false;
        }
        if (this.read(key) !== value) {
            dumpError(`[LocalStorageManager] localStorage value did not persist: ${key}`);
            return false;
        }
        return true;
    }

    private getInternalKey(field: string): string {
        // Obsidian 的 loadLocalStorage/saveLocalStorage 已按 vault(appId) 隔离，无需再叠加 vault 显示名做前缀。
        // 旧实现用 `fns-${vaultName}-${field}`：vault 一旦被改名（iCloud 手机端同步冲突会把库文件夹改成 "Vault 1" 等，
        // 非常常见），新 key 读不到旧值 → api/token/vault 被判为空 → 又被回存覆盖，同步配置永久丢失。
        // 改用与 vault 名无关的稳定 key，配合 readWithLegacyFallback 的历史键迁移逻辑找回旧数据。
        return `fns-${field}`;
    }

    /**
     * 读取内部键；新键不存在时依次回溯绑定库名的历史键并自动迁移到新键
     */
    private readWithLegacyFallback(field: string): string | null {
        const newKey = this.getInternalKey(field);
        const value = this.read(newKey);
        if (value !== null) return value;

        const vaultName = this.plugin.app.vault.getName();
        const remoteVault = this.plugin.settings?.vault;
        const legacyKeys = [
            `fns-${vaultName}-${field}`,
            `fast-note-sync-${vaultName}-${field}`,
        ];
        if (remoteVault && remoteVault !== vaultName) {
            legacyKeys.push(`fns-${remoteVault}-${field}`);
            legacyKeys.push(`fast-note-sync-${remoteVault}-${field}`);
        }

        for (const legacyKey of legacyKeys) {
            const oldValue = this.read(legacyKey);
            if (oldValue !== null) {
                this.write(newKey, oldValue);
                return oldValue;
            }
        }
        return null;
    }

    /**
     * Whether the field has an explicit stored value (including an explicit empty string).
     * 字段是否存在显式存储值（包括显式空字符串），用于区分「未提供」与「显式清空」。
     */
    hasMetadata(field: MetadataField): boolean {
        return this.readWithLegacyFallback(field) !== null;
    }

    getMetadata(field: MetadataField): unknown {
        const value = this.readWithLegacyFallback(field);
        // 缺键需继承旧版时间，显式 0 表示该类型从未同步。 / Missing means pre-upgrade, zero means never synced.
        if ((field === 'lastNoteSyncSuccessTime' || field === 'lastFileSyncSuccessTime') && value == null) return null;
        if (field.endsWith('Time')) {
            return value ? Number(value) : 0;
        }
        if (field === 'isInitSync' || field === 'serverVersionIsNew' || field === 'pluginVersionIsNew') {
            return value === 'true';
        }
        return value || "";
    }

    /**
     * 设置元数据项
     * Set metadata; destination resets may explicitly override the active directional-round guard.
     */
    setMetadata(field: MetadataField, value: unknown, options?: { overrideDirectionGuard?: boolean }): void {
        if (!options?.overrideDirectionGuard && this.plugin.syncState?.direction && /^last(Note|File|Folder|Config)SyncTime$/.test(field)) return;
        this.write(this.getInternalKey(field), String(value));
    }

    /**
     * 获取内部排除规则 (Internal Sync Excludes)
     */
    getInternalExcludes(): SyncRule[] {
        const value = this.getMetadata('internalExcludes');
        if (!value) return [];
        try {
            return JSON.parse(value as string) as SyncRule[];
        } catch (e) {
            dump("[LocalStorageManager] Failed to parse internalExcludes:", e);
            return [];
        }
    }

    /**
     * 设置内部排除规则 (Internal Sync Excludes)
     */
    setInternalExcludes(rules: SyncRule[]): void {
        this.setMetadata('internalExcludes', JSON.stringify(rules));
    }

    // --- pending 持久化方法 ---
    // Pending persistence methods: protect against data loss on crash

    /**
     * 将内存中的 pending Map 序列化写入 localStorage
     * Serialize in-memory pending Map to localStorage
     */
    savePending(field: 'pendingNoteModifies' | 'pendingUploadHashes' | 'pendingConfigModifies' | 'pendingDownloadCommits', map: Map<string, string>): void {
        try {
            this.write(this.getInternalKey(field), JSON.stringify(Object.fromEntries(map)));
        } catch (e) {
            dump(`[LocalStorageManager] Failed to persist ${field}:`, e);
        }
    }

    /**
     * 从 localStorage 加载 pending Map，并过滤本地已不存在的路径
     * Load pending Map from localStorage, filtering out paths that no longer exist locally
     */
    loadPending(field: 'pendingNoteModifies' | 'pendingUploadHashes' | 'pendingConfigModifies' | 'pendingDownloadCommits'): Map<string, string> {
        try {
            const raw = this.readWithLegacyFallback(field);
            if (!raw) return new Map();
            const parsed: unknown = JSON.parse(raw);
            if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
                return new Map();
            }
            const result = new Map<string, string>();
            for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
                if (typeof v === "string") {
                    result.set(k, v);
                }
            }
            return result;
        } catch (e) {
            dump(`[LocalStorageManager] Failed to load pending ${field}:`, e);
            return new Map();
        }
    }

    /**
     * 清除 localStorage 中的 pending 持久化数据
     * Clear persisted pending data from localStorage
     */
    clearPending(field: 'pendingNoteModifies' | 'pendingUploadHashes' | 'pendingConfigModifies' | 'pendingDownloadCommits'): void {
        const key = this.getInternalKey(field);
        // An explicit empty map also masks legacy keys from the old destination.
        this.write(key, "{}");
    }

    /**
     * 清理所有同步记录时间戳，同时清除持久化的冲突路径记录
     * Clear all sync timestamps and persisted conflicted paths.
     * Must be called together when the user resets the sync cache,
     * so stale conflict paths don't ghost-resurrect after a fresh sync.
     */
    clearSyncTime(options?: { overrideDirectionGuard?: boolean }): void {
        this.setMetadata('lastNoteSyncTime', 0, options);
        this.setMetadata('lastFileSyncTime', 0, options);
        this.setMetadata('lastConfigSyncTime', 0, options);
        this.setMetadata('lastFolderSyncTime', 0, options);
        this.setMetadata('isInitSync', false, options);
        // 同步清除持久化的冲突路径，避免重启后旧冲突记录在全新同步后误触发冲突列表弹窗
        // Also clear persisted conflicted paths so stale conflicts don't re-surface after a fresh sync
        this.setConflictedPaths(new Set());
        this.setConflictedConfigPaths(new Set());
    }

    constructor(plugin: FastSync) {
        this.plugin = plugin;
    }

    /**
     * 启动定时检查
     */
    startWatch() {
        if (this.watchTimer) return;

        dump("[LocalStorageManager] Starting watch...");
        // 加载持久化的哈希和时间戳状态
        this.loadState();

        // 1. 注册工作区布局就绪事件 (Check on layout ready)
        this.plugin.app.workspace.onLayoutReady(() => {
            void this.checkChanges();
        });

        // 2. 注册活动笔记切换事件 (Check when switching notes)
        if (this.leafChangeRef) {
            this.plugin.app.workspace.offref(this.leafChangeRef);
            this.leafChangeRef = null;
        }
        this.leafChangeRef = this.plugin.app.workspace.on("active-leaf-change", () => {
            void this.checkChanges();
        });
        this.plugin.registerEvent(this.leafChangeRef);

        // 3. 监听跨窗口/标签页的 localStorage 变更 (Listen for cross-tab changes)
        if (this.storageHandler) {
            window.removeEventListener("storage", this.storageHandler);
        }
        const appWithId = this.plugin.app as { appId?: string };
        this.storageHandler = (e) => {
            if (!e.key) return;
            const watchedKeys = this.getKeys();
            const appId = appWithId.appId;
            const eventKey = e.key;
            const matched = watchedKeys.some(
                (key) =>
                    eventKey === key ||
                    (appId ? eventKey === `${appId}-${key}` : false) ||
                    eventKey.endsWith(`-${key}`)
            );
            if (matched) {
                void this.checkChanges();
            }
        };
        window.addEventListener("storage", this.storageHandler);

        // 标记为已启动 (Reuse watchTimer as a boolean flag)
        this.watchTimer = 1;
    }

    /**
     * 停止定时检查
     */
    stopWatch() {
        if (this.leafChangeRef) {
            this.plugin.app.workspace.offref(this.leafChangeRef);
            this.leafChangeRef = null;
        }
        if (this.storageHandler) {
            window.removeEventListener("storage", this.storageHandler);
            this.storageHandler = null;
        }
        this.watchTimer = null;
    }

    /**
     * 检查变更并触发同步
     */
    private async checkChanges() {
        // 如果未连接、未鉴权或处于手动/只读模式，跳过检查且不提前覆盖 lastHashes
        if (!this.plugin.websocket || !this.plugin.websocket.isConnected() || !this.plugin.websocket.isAuth) {
            // dump("[LocalStorageManager] Skip check: WebSocket not ready or not authenticated.");
            return;
        }
        if (this.plugin.settings.manualSyncEnabled || this.plugin.settings.readonlySyncEnabled) {
            return;
        }
        if (this.plugin.isSyncing) {
            // dump("[LocalStorageManager] Skip check: Syncing in progress.");
            return;
        }
        if (!this.plugin.isFirstSync) {
            // dump("[LocalStorageManager] Skip check: First sync not completed.");
            return;
        }
        if (!this.plugin.settings.configSyncEnabled) {
            // dump("[LocalStorageManager] Skip check: Config sync disabled.");
            return;
        }

        const keys = this.getKeys();
        for (const key of keys) {
            const val = this.getItemValue(key);
            if (val === null) continue;

            const currentHash = hashContent(val);
            const lastHash = this.lastHashes.get(key);

            if (currentHash !== lastHash) {
                dump(`[LocalStorageManager] Detected change in key: ${key}`);
                // 内容发生变化，更新时间戳并触发同步
                const mtime = Date.now();
                this.lastHashes.set(key, currentHash);
                this.lastMtimes.set(key, mtime);
                this.saveState();

                const path = this.keyToPath(key);
                dump(`[LocalStorageManager] Triggering configModify for path: ${path}`);
                void configModify(path, this.plugin, false, val);
            }
        }
    }

    /**
     * 保存状态（哈希表和时间戳）到 localStorage
     */
    private saveState() {
        try {
            const state = {
                hashes: Object.fromEntries(this.lastHashes),
                mtimes: Object.fromEntries(this.lastMtimes)
            };
            this.write(this.getInternalKey("local-storage-state"), JSON.stringify(state));
            dump("[LocalStorageManager] State saved.");
        } catch (e) {
            dump("[LocalStorageManager] Failed to save state:", e);
        }
    }

    /**
     * 从 localStorage 加载状态
     */
    private loadState() {
        try {
            const stored = this.readWithLegacyFallback("local-storage-state");
            if (stored) {
                const parsed: unknown = JSON.parse(stored);
                if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
                    const state = parsed as { hashes?: Record<string, string>; mtimes?: Record<string, number> };
                    if (state.hashes && typeof state.hashes === "object" && !Array.isArray(state.hashes)) {
                        this.lastHashes = new Map(Object.entries(state.hashes));
                    }
                    if (state.mtimes && typeof state.mtimes === "object" && !Array.isArray(state.mtimes)) {
                        this.lastMtimes = new Map(Object.entries(state.mtimes));
                    }
                    dump("[LocalStorageManager] State loaded from storage.");
                }
            } else {
                // 兼容旧版
                const oldHashes = this.readWithLegacyFallback("local-storage-hashes");
                if (oldHashes) {
                    const parsed: unknown = JSON.parse(oldHashes);
                    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
                        this.lastHashes = new Map(Object.entries(parsed as Record<string, string>));
                        dump("[LocalStorageManager] Old hashes loaded.");
                    }
                } else {
                    dump("[LocalStorageManager] No stored state found.");
                }
            }
        } catch (e) {
            dump("[LocalStorageManager] Failed to load state:", e);
        }
    }

    /**
    * 获取需要同步的键列表
    */
    getKeys(): string[] {
        const keys: string[] = [];
        if (this.plugin.settings.pdfSyncEnabled) {
            keys.push("pdfjs.history");
        }
        return keys;
    }

    /**
     * 将键转换为虚拟路径
     */
    keyToPath(key: string): string {
        return `${this.syncPathPrefix}${key}`;
    }

    /**
     * 将虚拟路径转换为键
     */
    pathToKey(path: string): string | null {
        if (path.startsWith(this.syncPathPrefix)) {
            return path.substring(this.syncPathPrefix.length);
        }
        return null;
    }

    /**
     * 读取同步项内容
     */
    getItemValue(key: string): string | null {
        return this.read(key);
    }

    /**
     * 写入同步项内容
     */
    setItemValue(key: string, value: string): void {
        this.write(key, value);
    }

    getKnownMtime(key: string, value: string): number {
        return this.lastHashes.get(key) === hashContent(value) ? this.lastMtimes.get(key) ?? 0 : 0;
    }

    // Use the same content and timestamp rules for the inventory and a requested upload.
    getStorageSnapshot(path: string): FileSnapshot | null {
        const key = this.pathToKey(path);
        if (key === null || !this.getKeys().includes(key)) return null;
        const text = this.getItemValue(key);
        if (text === null) return null;
        const hash = hashContent(text);
        let mtime = this.lastMtimes.get(key);
        if (!mtime || this.lastHashes.get(key) !== hash) {
            mtime = Date.now();
            this.lastMtimes.set(key, mtime);
            this.lastHashes.set(key, hash);
            this.saveState();
        }
        return { text, hash, mtime, ctime: mtime, size: text.length };
    }

    /**
     * 获取所有同步项的虚拟配置信息
     */
    async getStorageConfigs(): Promise<{ path: string; pathHash: string; contentHash: string; mtime: number; ctime: number; size: number; isLocalStorage: boolean }[]> {
        const keys = this.getKeys();
        const configs = [];

        for (const key of keys) {
            const path = this.keyToPath(key);
            const snapshot = this.getStorageSnapshot(path);
            if (!snapshot) continue;
            configs.push({
                path: path,
                pathHash: hashContent(path),
                contentHash: snapshot.hash,
                mtime: snapshot.mtime,
                ctime: snapshot.ctime,
                size: snapshot.size,
                isLocalStorage: true
            });
        }

        return configs;
    }

    /**
     * 处理接收到的同步项更新
     */
    async handleReceivedUpdate(path: string, content: string): Promise<boolean> {
        const key = this.pathToKey(path);
        if (key) {
            dump(`[LocalStorageManager] Received remote update for key: ${key}`);
            const contentHash = hashContent(content);
            if (!this.writeVerified(key, content)) return false;

            // 更新本地哈希和时间戳状态，防止产生回环同步
            this.lastHashes.set(key, contentHash);
            this.lastMtimes.set(key, Date.now()); // 远端同步过来视为一次修改
            this.saveState();
            return true;
        }
        return false;
    }

    /**
     * 处理接收到的同步项删除（例如远端删除 _localStorage/pdfjs.history）
     */
    handleReceivedDelete(path: string): boolean {
        const key = this.pathToKey(path);
        if (!key) return false;
        dump(`[LocalStorageManager] Received remote delete for key: ${key}`);
        if (!this.writeVerified(key, null)) return false;
        this.lastHashes.delete(key);
        this.lastMtimes.delete(key);
        this.saveState();
        return true;
    }

    /**
     * 获取持久化挂起冲突的文件路径集合
     */
    getConflictedPaths(): Set<string> {
        try {
            const raw = this.read("fns-conflicted-paths");
            if (!raw) return new Set();
            const arr = JSON.parse(raw) as string[];
            const isExternal = (p: string) => typeof isExternalDocumentPath === "function" && isExternalDocumentPath(p);
            const filtered = arr.filter((p) => typeof p === "string" && !isExternal(p));
            if (filtered.length !== arr.length) {
                this.write("fns-conflicted-paths", JSON.stringify(filtered));
            }
            return new Set(filtered);
        } catch (e) {
            dump("[LocalStorageManager] Failed to load conflicted paths:", e);
            return new Set();
        }
    }

    /**
     * 保存持久化挂起冲突的文件路径集合
     */
    setConflictedPaths(paths: Set<string>): void {
        try {
            const isExternal = (p: string) => typeof isExternalDocumentPath === "function" && isExternalDocumentPath(p);
            const filtered = Array.from(paths).filter((p) => typeof p === "string" && !isExternal(p));
            this.write("fns-conflicted-paths", JSON.stringify(filtered));
        } catch (e) {
            dump("[LocalStorageManager] Failed to save conflicted paths:", e);
        }
    }

    /**
     * 获取持久化挂起的配置冲突路径集合
     */
    getConflictedConfigPaths(): Set<string> {
        try {
            const raw = this.read("fns-conflicted-config-paths");
            if (!raw) return new Set();
            const arr = JSON.parse(raw) as unknown;
            if (!Array.isArray(arr)) return new Set();
            return new Set(arr.filter((item): item is string => typeof item === "string"));
        } catch (e) {
            dump("[LocalStorageManager] Failed to load conflicted config paths:", e);
            return new Set();
        }
    }

    /**
     * 保存持久化挂起的配置冲突路径集合
     */
    setConflictedConfigPaths(paths: Set<string>): void {
        try {
            this.write("fns-conflicted-config-paths", JSON.stringify(Array.from(paths)));
        } catch (e) {
            dump("[LocalStorageManager] Failed to save conflicted config paths:", e);
        }
    }
}
