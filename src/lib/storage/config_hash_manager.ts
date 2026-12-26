import { normalizePath, Platform } from "obsidian";

import { hashContent, hashContentAsync, dump, dumpError, configIsPathExcluded, getConfigSyncCustomDirs, showSyncNotice, readFileSnapshot, debounce, LocalStateFileMirror } from "../utils/helpers";
import { configAllPaths } from "../sync/operator_config";
import type FastSync from "../../main";

/** Persisted config hash cache schema; incompatible/old formats are discarded and rebuilt. */
export const CONFIG_HASH_SCHEMA_VERSION = 2;

/**
 * 哈希缓存结构
 */
interface HashCache {
    hash: string;
    mtime: number;
    size: number;
    confirmedBy?: string;
    confirmedDigest?: string;
    legacyBaselineBy?: string;
    previousHash?: string;
    previousPeer?: string;
}

/**
 * 配置哈希管理器
 * 负责管理配置文件路径与哈希值的映射关系,存储在 localStorage 中
 */
export class ConfigHashManager {
    private plugin: FastSync;
    private hashMap: Map<string, HashCache> = new Map();
    // Only peer-confirmed content can be omitted from an incremental request.
    // A local inventory (including a cache rebuild) is not an acknowledgement.
    private peerKey(): string {
        const {api, apiToken, vault} = this.plugin.settings;
        // Match the SmartSync scope without storing credentials in the file mirror.
        return "v1:" + hashContent(JSON.stringify([api, apiToken, vault]));
    }

    getConfirmedDigest(path: string): string | undefined {
        const entry = this.hashMap.get(path);
        return entry?.confirmedBy === this.peerKey() ? entry.confirmedDigest : undefined;
    }

    confirm(path: string, hash: string, digest?: string): void {
        const entry = this.hashMap.get(path);
        if (!entry || entry.hash !== hash) return;
        const peer = this.peerKey();
        if (entry.confirmedBy === peer && !entry.legacyBaselineBy && entry.confirmedDigest === digest) return;
        if (digest) entry.confirmedDigest = digest;
        else delete entry.confirmedDigest;
        entry.confirmedBy = peer;
        delete entry.legacyBaselineBy;
        delete entry.previousHash;
        delete entry.previousPeer;
        this.scheduleSave();
    }

    wasConfirmed(path: string, hash: string): boolean {
        const entry = this.hashMap.get(path);
        return entry?.hash === hash && entry.confirmedBy === this.peerKey();
    }

    /**
     * Whether the stored hash is an accepted sync baseline for the current peer:
     * either explicitly peer-confirmed, or migrated from a persisted legacy 3.2.x
     * synced baseline (loaded when lastConfigSyncTime > 0).
     * Freshly scanned/rebuilt local hashes return false until confirmed.
     */
    hasConfirmedBaseline(path: string, hash: string): boolean {
        const entry = this.hashMap.get(path);
        if (!entry || entry.hash !== hash) return false;
        const peer = this.peerKey();
        return entry.confirmedBy === peer || entry.legacyBaselineBy === peer;
    }

    // A scan can replace the local cache before the peer's response pages arrive.
    // Keep the last agreed version separate until a new version is acknowledged.
    getConfirmedHash(path: string): string | null {
        const entry = this.hashMap.get(path);
        if (!entry) return null;
        if (this.hasConfirmedBaseline(path, entry.hash)) return entry.hash;
        return entry.previousPeer === this.peerKey() ? entry.previousHash ?? null : null;
    }

    private cacheHash(path: string, hash: string, mtime: number, size: number): void {
        const previous = this.hashMap.get(path);
        const sameHash = previous?.hash === hash;
        const confirmedBy = sameHash ? previous.confirmedBy : undefined;
        const legacyBaselineBy = sameHash ? previous.legacyBaselineBy : undefined;
        const next: HashCache = { hash, mtime, size };
        if (sameHash && previous.size === size && previous.confirmedDigest) next.confirmedDigest = previous.confirmedDigest;
        if (confirmedBy !== undefined) next.confirmedBy = confirmedBy;
        if (legacyBaselineBy !== undefined) next.legacyBaselineBy = legacyBaselineBy;
        if (previous && !confirmedBy && !legacyBaselineBy) {
            const committed = previous.confirmedBy ?? previous.legacyBaselineBy;
            const priorPeer = committed ?? previous.previousPeer;
            const priorHash = committed ? previous.hash : previous.previousHash;
            if (priorPeer && priorHash) {
                next.previousPeer = priorPeer;
                next.previousHash = priorHash;
            }
        }
        this.hashMap.set(path, next);
    }

    private storageKey: string;
    private isInitialized: boolean = false;
    // 脏标记 + 防抖落盘：高频单条写入（下载/Ack 路径）不再逐条同步整表 JSON.stringify，
    // 避免高频写 localStorage 阻塞主线程导致界面白屏
    private isDirty: boolean = false;
    private debouncedFlush: (() => void) & { cancel: () => void };
    // 文件镜像：localStorage 被移动端系统清除后的兜底恢复
    private mirror: LocalStateFileMirror;

    constructor(plugin: FastSync) {
        this.plugin = plugin;
        // 与 vault 名无关的稳定存储键：iCloud 手机端会把库文件夹改名，绑定 vault 名的旧 key 会失效
        // (与 local_storage_manager.ts getInternalKey 的修复同理)，历史键迁移见 loadFromStorage
        this.storageKey = `fns-configHashMap`;
        this.debouncedFlush = debounce(() => this.flush(), 500);
        this.mirror = new LocalStateFileMirror(plugin, "configHashMap.json");
    }

    /**
     * 标记为脏并安排一次防抖落盘（用于高频单条写入路径）
     */
    private scheduleSave(): void {
        this.isDirty = true;
        this.debouncedFlush();
    }

    /**
     * 立即将脏数据落盘（用于同步结束、插件卸载等需要保证持久化的时机）
     */
    flush(): void {
        this.debouncedFlush.cancel();
        if (this.isDirty) {
            this.isDirty = false;
            this.saveToStorage();
        }
        // 最后冲镜像：既包含 saveToStorage 刚安排的一份，也包含与 isDirty 无关的防抖中镜像写
        this.mirror.flush();
    }

    /**
     * 初始化哈希表
     * 只在 localStorage 不存在时执行完整的配置文件遍历；localStorage 未命中时先尝试文件镜像恢复，
     * 镜像也没有才真正重建
     */
    async initialize(): Promise<void> {
        dump("ConfigHashManager: 开始初始化");

        // 尝试从 localStorage 加载
        const loaded = this.loadFromStorage();

        if (loaded) {
            dump(`ConfigHashManager: 从 localStorage 加载成功,共 ${this.hashMap.size} 个配置`);
            this.isInitialized = true;
            return;
        }

        // localStorage 未命中：尝试从文件镜像恢复，不弹通知、不重建
        const mirrored = await this.mirror.read();
        if (mirrored && this.parseAndLoad(mirrored)) {
            dump("ConfigHashManager: 从文件镜像恢复哈希表");
            this.saveToStorage();
            this.isInitialized = true;
            return;
        }

        dump("ConfigHashManager: localStorage 与文件镜像均无数据,开始构建配置哈希映射");
        await this.buildConfigHashMap();
        this.isInitialized = true;
    }

    /**
     * 检查是否已初始化
     */
    isReady(): boolean {
        return this.isInitialized;
    }

    private async buildConfigHashMap(): Promise<void> {
        const notice = showSyncNotice("正在初始化配置哈希映射...", 0, { tone: "info" });
        const nextHashMap = new Map<string, HashCache>();

        try {
            // 获取所有配置文件路径
            const configDir = this.plugin.app.vault.configDir;
            const customDirs = getConfigSyncCustomDirs(this.plugin);
            const configPaths = await configAllPaths([configDir, ...customDirs], this.plugin);

            // 添加 LocalStorage 虚拟路径
            const localStorageConfigs = await this.plugin.localStorageManager.getStorageConfigs();
            const allPaths = [...configPaths, ...localStorageConfigs.map(c => c.path)];

            const totalConfigs = allPaths.length;
            let processedConfigs = 0;

            dump(`ConfigHashManager: 开始遍历 ${totalConfigs} 个配置`);

            // --- PERF: bounded concurrency for cold-build read+hash ---
            // 冷建路径原先完全串行 read+hash，参照 operator.ts 扫描阶段的 6 路有限并发改造
            const MAX_CONCURRENT_HASH = 6;
            const hashInFlight = new Set<Promise<void>>();
            const scheduleHashTask = async (task: () => Promise<void>) => {
                let p: Promise<void>;
                p = task().finally(() => hashInFlight.delete(p));
                hashInFlight.add(p);
                if (hashInFlight.size >= MAX_CONCURRENT_HASH) {
                    await Promise.race(hashInFlight);
                }
            };

            for (const path of allPaths) {
                // 跳过已排除的配置
                if (configIsPathExcluded(path, this.plugin)) {
                    processedConfigs++;
                    continue;
                }

                await scheduleHashTask(async () => {
                    let contentHash: string;

                    // 检查是否为 LocalStorage 虚拟路径
                    if (path.startsWith(this.plugin.localStorageManager.syncPathPrefix)) {
                        const key = this.plugin.localStorageManager.pathToKey(path);
                        if (key) {
                            let value: string | null = this.plugin.localStorageManager.getItemValue(key);
                            if (value !== null) {
                                contentHash = await hashContentAsync(value);
                                nextHashMap.set(path, { hash: contentHash, mtime: 0, size: 0 });
                                value = null; // 显式释放引用 (Explicitly release reference)
                            }
                        }
                    } else {
                        // 从文件系统读取配置文件
                        // 注意：configAllPaths 返回的已经是相对于 Vault 的路径，无需再拼接 configDir
                        const filePath = normalizePath(path);
                        try {
                            const snapshot = await readFileSnapshot(this.plugin.app, filePath);
                            if (snapshot) {
                                contentHash = snapshot.hash;
                                nextHashMap.set(path, { hash: contentHash, mtime: snapshot.mtime, size: snapshot.size });
                            }
                        } catch (error) {
                            dumpError("读取配置文件出错:", error);
                        }
                    }
                });

                processedConfigs++;

                // 每处理 50 个配置更新一次进度
                if (processedConfigs % 50 === 0) {
                    notice.setMessage(`正在初始化配置哈希映射... (${processedConfigs}/${totalConfigs})`);
                    // 让出主线程,避免阻塞 UI
                    await new Promise(resolve => window.setTimeout(resolve, 0));
                }
            }

            // 等待所有并发哈希任务收尾，确保后续落盘基于完整结果
            if (hashInFlight.size > 0) {
                await Promise.all(Array.from(hashInFlight));
            }

            // 原子替换并保存到 localStorage
            this.hashMap = nextHashMap;
            this.saveToStorage();

            notice.setMessage(`配置哈希映射初始化完成! 共处理 ${totalConfigs} 个配置`);
            window.setTimeout(() => notice.hide(), 3000);

            dump(`ConfigHashManager: 构建完成,共 ${totalConfigs} 个配置`);
        } catch (error) {
            notice.hide();
            const errorMsg = error instanceof Error ? error.message : String(error);
            showSyncNotice(`配置哈希映射初始化失败: ${errorMsg}`, 2500, { tone: "error" });
            dump("ConfigHashManager: 构建失败", error);
            throw error;
        }
    }

    /**
     * 获取有效的哈希缓存条目；仅在 Android 平台容忍 stat.size=0 命中已记录真实大小的缓存。
     */
    getValidHashEntry(path: string, mtime: number, size: number): HashCache | null {
        const cache = this.hashMap.get(path);
        if (cache && mtime !== 0 && cache.mtime === mtime &&
            (cache.size === size || (Boolean(Platform?.isAndroidApp) && size === 0 && cache.size > 0))) {
            return cache;
        }
        return null;
    }

    /**
     * 获取有效的哈希值
     */
    getValidHash(path: string, mtime: number, size: number): string | null {
        return this.getValidHashEntry(path, mtime, size)?.hash ?? null;
    }

    /**
     * 获取指定路径的哈希值
     */
    getPathHash(path: string): string | null {
        return this.hashMap.get(path)?.hash || null;
    }

    /**
     * 获取哈希表中存储的所有配置路径
     */
    getAllPaths(): string[] {
        return Array.from(this.hashMap.keys());
    }

    /**
     * 添加或更新单个配置的哈希
     */
    setFileHash(path: string, hash: string, mtime: number = 0, size: number = 0): void {
        this.cacheHash(path, hash, mtime, size);
        this.scheduleSave();
    }

    /**
     * Update only the confirmed baseline hash without binding the current file stat (#341).
     * Used when local config changed again before Ack: getConfirmedHash/getPathHash keeps
     * the server-confirmed hash while getValidHash stays invalid (mtime 0) so the local
     * content is re-checked on the next scan or vNext ResourceHeads hydration.
     */
    setBaselineHash(path: string, hash: string, digest?: string): void {
        const next: HashCache = {
            hash,
            mtime: 0,
            size: 0,
            confirmedBy: this.peerKey(),
        };
        if (digest) next.confirmedDigest = digest;
        this.hashMap.set(path, next);
        this.scheduleSave();
    }

    async setFileHashes(entries: Iterable<[string, string]>, getStat?: (path: string) => Promise<{ mtime?: number; size?: number } | null | undefined> | { mtime?: number; size?: number } | null | undefined): Promise<void> {
        let changed = false;
        for (const [path, hash] of entries) {
            const stat = await getStat?.(path);
            this.cacheHash(path, hash, stat?.mtime || 0, stat?.size || 0);
            changed = true;
        }
        if (changed) this.saveToStorage();
    }

    /**
     * 批量从扫描的哈希表中设置并持久化一次
     */
    bulkSetFromScanned(scanned: Map<string, { hash: string; mtime: number; size: number }>): void {
        if (scanned.size === 0) return;
        let changed = false;
        for (const [path, cache] of scanned) {
            const existing = this.hashMap.get(path);
            if (!existing || existing.mtime <= cache.mtime) {
                this.cacheHash(path, cache.hash, cache.mtime, cache.size);
                changed = true;
            }
        }
        if (changed) this.saveToStorage();
    }


    /**
     * 删除指定路径的哈希
     */
    removeFileHash(path: string): void {
        const deleted = this.hashMap.delete(path);
        if (deleted) {
            this.scheduleSave();
        }
    }

    removeFileHashes(paths: Iterable<string>): void {
        let changed = false;
        for (const path of paths) {
            changed = this.hashMap.delete(path) || changed;
        }
        if (changed) this.scheduleSave();
    }

    /**
     * 从 localStorage 加载哈希映射
     */
    private loadFromStorage(): boolean {
        try {
            let data = this.plugin.app.loadLocalStorage(this.storageKey) as string | null;
            let migratedFromLegacy = false;

            // 迁移逻辑：如果新键无数据，按由新到旧依次回溯历史键格式
            if (!data) {
                const vaultName = this.plugin.app.vault.getName();
                const legacyKeys = [
                    `fns-${vaultName}-configHashMap`,                     // 上一版：绑定本地库名的稳定前缀
                    `fast-note-sync-${vaultName}-configHashMap`,          // 更早版
                    `fast-note-sync-${vaultName}-config-hash-map`,        // 更更早版
                    `fast-note-sync-config-hash-map-${vaultName}`,        // 最原始格式
                ];
                for (const legacyKey of legacyKeys) {
                    data = this.plugin.app.loadLocalStorage(legacyKey) as string | null;
                    if (data) break;
                }

                if (data) {
                    dump("ConfigHashManager: 发现旧版配置哈希数据，执行迁移");
                    migratedFromLegacy = true;
                } else {
                    return false;
                }
            }

            const ok = this.parseAndLoad(data);
            if (ok && migratedFromLegacy) {
                this.saveToStorage();
            }
            return ok;
        } catch (error) {
            dump("ConfigHashManager: 从 localStorage 加载失败", error);
            return false;
        }
    }

    /**
     * 解析哈希表数据并装入 this.hashMap，兼容旧版仅存哈希字符串的格式
     */
    private parseAndLoad(data: string): boolean {
        try {
            const parsed: unknown = JSON.parse(data);
            if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
                dump("ConfigHashManager: 哈希表数据格式非法（非对象）");
                return false;
            }
            const envelope = parsed as Record<string, unknown>;
            if (envelope.schema !== CONFIG_HASH_SCHEMA_VERSION ||
                envelope.entries === null || typeof envelope.entries !== "object" || Array.isArray(envelope.entries)) {
                dump(`ConfigHashManager: 不兼容的配置哈希 schema，已丢弃并重新构建 (expected ${CONFIG_HASH_SCHEMA_VERSION})`);
                return false;
            }
            const migratedMap = new Map<string, HashCache>();
            let needsSave = false;

            const confirmationTracked = envelope.confirmationTracked === true;
            const lastConfigSyncTime = Number(this.plugin.localStorageManager?.getMetadata?.("lastConfigSyncTime") ?? 0);
            const migrateLegacyBaseline = !confirmationTracked && Number.isFinite(lastConfigSyncTime) && lastConfigSyncTime > 0;
            const peer = migrateLegacyBaseline ? this.peerKey() : "";
            const persistedPending = migrateLegacyBaseline
                ? this.plugin.localStorageManager?.loadPending?.("pendingConfigModifies")
                : undefined;
            if (!confirmationTracked) {
                needsSave = true;
            }

            for (const [path, value] of Object.entries(envelope.entries as Record<string, unknown>)) {
                if (typeof value === "string") {
                    const next: HashCache = { hash: value, mtime: 0, size: 0 };
                    if (migrateLegacyBaseline && !this.plugin.pendingConfigModifies?.has(path) && !persistedPending?.has(path)) {
                        next.legacyBaselineBy = peer;
                    }
                    migratedMap.set(path, next);
                    needsSave = true;
                } else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
                    const entry = value as Record<string, unknown>;
                    if (
                        typeof entry.hash !== "string" ||
                        typeof entry.mtime !== "number" ||
                        !Number.isFinite(entry.mtime) ||
                        typeof entry.size !== "number" ||
                        !Number.isFinite(entry.size)
                    ) {
                        dump("ConfigHashManager: 哈希表条目格式非法", path);
                        return false;
                    }
                    const confirmedBy = typeof entry.confirmedBy === "string" ? entry.confirmedBy : undefined;
                    let legacyBaselineBy = typeof entry.legacyBaselineBy === "string" ? entry.legacyBaselineBy : undefined;
                    if (!confirmedBy && !legacyBaselineBy && migrateLegacyBaseline &&
                        !this.plugin.pendingConfigModifies?.has(path) && !persistedPending?.has(path)) {
                        legacyBaselineBy = peer;
                    }
                    const next: HashCache = { hash: entry.hash, mtime: entry.mtime, size: entry.size };
                    if (confirmedBy && typeof entry.confirmedDigest === "string") next.confirmedDigest = entry.confirmedDigest;
                    if (typeof entry.previousHash === "string" && typeof entry.previousPeer === "string") {
                        next.previousHash = entry.previousHash;
                        next.previousPeer = entry.previousPeer;
                    }
                    if (confirmedBy !== undefined) next.confirmedBy = confirmedBy;
                    if (legacyBaselineBy !== undefined) next.legacyBaselineBy = legacyBaselineBy;
                    migratedMap.set(path, next);
                } else {
                    dump("ConfigHashManager: 哈希表条目值类型非法", path);
                    return false;
                }
            }

            this.hashMap = migratedMap;
            if (needsSave) this.saveToStorage();

            return true;
        } catch (error) {
            dump("ConfigHashManager: 解析哈希表数据失败", error);
            return false;
        }
    }

    /**
     * 保存哈希映射到 localStorage，同时镜像写入文件 (兜底移动端 localStorage 被清除)
     */
    private saveToStorage(): void {
        this.isDirty = false;
        this.debouncedFlush.cancel();
        let data: string;
        try {
            const obj = Object.fromEntries(this.hashMap);
            data = JSON.stringify({ schema: CONFIG_HASH_SCHEMA_VERSION, confirmationTracked: true, entries: obj });
        } catch (error) {
            dump("ConfigHashManager: 序列化哈希表失败", error);
            return;
        }

        try {
            this.plugin.app.saveLocalStorage(this.storageKey, data);
        } catch (error) {
            dump("ConfigHashManager: 保存到 localStorage 失败", error);
            const errorMsg = error instanceof Error ? error.message : String(error);
            showSyncNotice(`保存配置哈希映射失败: ${errorMsg}`, 2500, { tone: "error" });
        }

        // 即使 localStorage 写入失败 (如配额)，镜像写入也照常进行
        this.mirror.scheduleWrite(data);
    }

    /**
     * 手动重建哈希表
     * 用于命令面板
     */
    async rebuildHashMap(): Promise<void> {
        dump("ConfigHashManager: 手动重建配置哈希映射");
        await this.buildConfigHashMap();
    }

    /**
     * 清理哈希表内容
     */
    clearAll(): void {
        this.hashMap.clear();
        this.saveToStorage();
    }

    /**
     * 清理已排除配置的哈希
     * 当配置排除设置变更时调用
     */
    cleanupExcludedHashes(): void {
        let deletedCount = 0;
        for (const path of this.hashMap.keys()) {
            if (configIsPathExcluded(path, this.plugin)) {
                this.hashMap.delete(path);
                deletedCount++;
            }
        }

        if (deletedCount > 0) {
            dump(`ConfigHashManager: 清理了 ${deletedCount} 个已排除配置的哈希`);
            this.scheduleSave();
        }
    }

    /**
     * 获取统计信息
     */
    getStats(): { totalConfigs: number; storageKey: string } {
        return {
            totalConfigs: this.hashMap.size,
            storageKey: this.storageKey,
        };
    }
}
