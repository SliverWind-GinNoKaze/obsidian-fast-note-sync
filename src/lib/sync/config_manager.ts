import { normalizePath } from "obsidian";
import { showSyncNotice, dump, dumpError, configAddPathExcluded, configIsPathExcluded, isPathInConfigSyncDirs, getConfigSyncCustomDirs, getPluginDir, isSyncRulesFilePath } from "../utils/helpers";
import { configRead, configRootFor, verifyConfigRoot, configModify, configDelete, configAllPaths, configShouldSyncFile } from "./operator_config";
import type FastSync from "../../main";

export class ConfigManager {
  private static readonly AUDIT_SNAPSHOT_TTL_MS = 10 * 60_000;
  private static readonly STEADY_DEBOUNCE_MS = 250;
  private static readonly HOT_PATH_WINDOW_MS = 1500;
  private static readonly HOT_PATH_DEBOUNCE_MS = 1200;
  private static readonly STARTUP_QUIESCENCE_WINDOW_MS = 25_000;
  private plugin: FastSync;
  private lastWarning = new Map<string, number>();
  private fileStates: Map<string, number> = new Map();
  private pendingChanges: Map<string, boolean> = new Map();
  private retryTimers = new Map<string, number>();
  private lastProcessedAt: Map<string, number> = new Map();
  private initialization: Promise<void> | null = null;
  private initialized = false;
  private flushing = false;
  private flushTimer: number | null = null;
  private readonly createdAt = Date.now();
  private lastRawEventAt = 0;
  private auditSnapshotPaths: string[] | null = null;
  private auditSnapshotAt = 0;
  private auditSnapshotKey = "";
  public enabledPlugins: Set<string> = new Set();

  constructor(plugin: FastSync) {
    this.plugin = plugin;
    configAddPathExcluded(plugin.app.vault.configDir + "/plugins/hot-reload/", plugin);
    configAddPathExcluded(getPluginDir(plugin) + "/data.json", plugin);
    // Reuse startup inventory. Early events still initialize on demand.
    void this.loadEnabledPlugins();
  }

  /**
   * 确保配置状态已初始化（支持运行时动态开启 configSyncEnabled 后按需初始化）
   * Ensure file states are initialized (supports enabling configSyncEnabled at runtime).
   */
  public async ensureInitialized(): Promise<void> {
    if (this.initialized || !this.plugin.settings.configSyncEnabled) return;
    if (this.plugin.smartSync?.hasConfigBaseline?.()) { this.markInventoryReady(); return; }
    if (!this.initialization) {
      this.initialization = this.initializeFileStates()
        .then(() => {
          this.initialized = true;
        })
        .catch(error => {
          dumpError("ConfigManager: Failed to initialize file states", error);
        })
        .finally(() => {
          this.initialization = null;
        });
    }
    await this.initialization;
  }

  public markInventoryReady(): void {
    this.initialized = true;
  }

  public clearAuditSnapshot(): void {
    this.auditSnapshotPaths = null;
    this.auditSnapshotAt = 0;
    this.auditSnapshotKey = "";
  }

  // Routine verification is read-only. Even a missing path here can only
  // request a verified inventory; it never becomes a delete instruction.
  async auditInventory(offset: number, current: () => boolean, pause: () => Promise<boolean>,
      checkpoint: (offset: number) => void) {
    const p = this.plugin;
    const roots = [p.app.vault.configDir, ...getConfigSyncCustomDirs(p)];
    const snapshotKey = `${p.settings.vault ?? ""}\0${roots.join("\0")}`;
    const canReuse = offset > 0 &&
      this.auditSnapshotPaths !== null &&
      this.auditSnapshotKey === snapshotKey &&
      Date.now() - this.auditSnapshotAt < ConfigManager.AUDIT_SNAPSHOT_TTL_MS;
    let paths: string[];
    if (canReuse) {
      paths = this.auditSnapshotPaths!;
    } else {
      this.clearAuditSnapshot();
      paths = await configAllPaths(roots, p, false, current);
      if (!current()) return;
      this.auditSnapshotPaths = paths;
      this.auditSnapshotAt = Date.now();
      this.auditSnapshotKey = snapshotKey;
    }
    const seen = new Set(paths);
    const changed: string[] = [];
    let slice = Date.now();
    if (offset >= paths.length) offset = 0;
    for (let i = offset; i < paths.length; i++) {
      if (!current()) return;
      const path = paths[i];
      const stat = await configRead(path, () => p.app.vault.adapter.stat(path));
      if (!current()) return;
      if (!stat) {
        this.clearAuditSnapshot();
        return {changed, missing:true, complete:false};
      }
      const isConflicted = !!p.configConflictManager?.has(path);
      if (!isConflicted && p.configHashManager.getValidHash(path, stat.mtime, stat.size) === null) {
        // Persist discoveries before advancing a resumable cursor.
        p.smartSync.auditConfigChanged(path);
        changed.push(path);
      }
      if (!isConflicted) this.updateFileState(path, stat.mtime);
      checkpoint(i + 1);
      if (changed.length >= 32 && i + 1 < paths.length) return {changed, missing:false, complete:false};
      if (Date.now() - slice >= 3 || (i + 1) % 20 === 0) {
        if (await pause()) return;
        slice = Date.now();
      }
    }
    const missing = p.configHashManager.getAllPaths().some(path =>
      !p.configConflictManager?.has(path) && !seen.has(path) && !path.startsWith(p.localStorageManager.syncPathPrefix) && configShouldSyncFile(path, p));
    this.clearAuditSnapshot();
    if (!missing) this.markInventoryReady();
    return {changed, missing, complete:true};
  }

  private async initializeFileStates(): Promise<void> {
    if (!this.plugin.settings.configSyncEnabled) return;
    const paths = await configAllPaths([this.plugin.app.vault.configDir, ...getConfigSyncCustomDirs(this.plugin)], this.plugin);
    for (const path of paths) {
      const normalized = normalizePath(path);
      try {
        const stat = await this.plugin.app.vault.adapter.stat(normalized);
        if (stat?.type === "file" && !this.fileStates.has(normalized)) {
          this.fileStates.set(normalized, stat.mtime);
        }
      } catch {
        // 忽略单个无法读取的文件状态
      }
    }
    dump("ConfigManager: Initialized file states", this.fileStates.size);
  }

  private isTrackedPathOrAncestor(normalized: string): boolean {
    const prefix = normalized + "/";
    for (const key of this.fileStates.keys()) {
      if (key === normalized || key.startsWith(prefix)) return true;
    }
    const hashPaths = this.plugin.configHashManager?.getAllPaths() ?? [];
    for (const key of hashPaths) {
      if (key === normalized || key.startsWith(prefix)) return true;
    }
    return false;
  }

  public noteRawWrite(path: string): void {
    if (!path) return;
    const normalized = normalizePath(path);
    if (!this.plugin.settings.configSyncEnabled || !isPathInConfigSyncDirs(normalized, this.plugin)) return;
    if (normalized.split("/").some(part => part === ".git" || part === ".DS_Store")) return;
    if (this.plugin.ignoredConfigFiles?.has(normalized) || this.plugin.lastSyncPathDeleted?.has(normalized)) return;
    this.lastRawEventAt = Date.now();
  }

  public async handleRawEvent(path: string, eventEnter = false): Promise<void> {
    const normalized = normalizePath(path);
    if (!this.plugin.settings.configSyncEnabled || !isPathInConfigSyncDirs(normalized, this.plugin)) return;
    this.lastRawEventAt = Date.now();
    if (normalized.split("/").some(part => part === ".git" || part === ".DS_Store")) return;
    if (eventEnter && this.plugin.ignoredConfigFiles.has(normalized)) return;
    if (this.plugin.lastSyncPathDeleted.has(normalized)) return;

    // 恢复本地 manifest.json 版本号刷新逻辑，确保插件热更新/手工替换后运行时版本号及时同步
    const selfManifestPath = normalizePath(`${getPluginDir(this.plugin)}/manifest.json`);
    if (normalized === selfManifestPath) {
      window.setTimeout(() => {
        void (async () => {
          try {
            if (await this.plugin.app.vault.adapter.exists(normalized)) {
              const content = await this.plugin.app.vault.adapter.read(normalized);
              const manifest = JSON.parse(content) as { version?: string };
              if (manifest.version && manifest.version !== this.plugin.manifest.version) {
                (this.plugin.manifest as { version: string }).version = manifest.version;
                dump(`[FastNoteSync] Local manifest updated to ${this.plugin.manifest.version}`);
              }
            }
          } catch (e) {
            dumpError("[FastNoteSync] Failed to read local manifest:", e);
          }
        })();
      }, 500);
    }

    // 仅对可同步的配置路径，或可能包含可同步子文件的目录/已追踪路径入队
    if (!configShouldSyncFile(normalized, this.plugin)) {
      let mayContainSyncable = this.isTrackedPathOrAncestor(normalized);
      if (!mayContainSyncable) {
        try {
          const stat = await this.plugin.app.vault.adapter.stat(normalized);
          if (stat?.type === "folder") {
            mayContainSyncable = true;
          }
        } catch {
          mayContainSyncable = false;
        }
      }
      if (!mayContainSyncable) return;
    }

    // 同一配置文件若短时间内被其他插件连续高频写盘（如启动期写缓存/状态），合并防抖后再读盘，避免读到半成品
    const now = Date.now();
    const lastProcessed = this.lastProcessedAt.get(normalized) ?? 0;
    if (now - lastProcessed < ConfigManager.HOT_PATH_WINDOW_MS) {
      this.scheduleDeferredPath(normalized, ConfigManager.HOT_PATH_DEBOUNCE_MS, eventEnter);
      return;
    }

    // 同步期间保留最后一次事件，完成后统一重查磁盘，不丢弃本地改动。
    // Retain events during a sync and re-read disk after the shared cycle finishes.
    this.pendingChanges.set(normalized, eventEnter);
    await this.flushPendingChanges();
  }

  /**
   * 启动期内若刚捕获到其他插件写入 .obsidian 配置目录的事件，短暂等待写盘平稳后再扫描，
   * 避免与启动期抢占主线程、频繁改写自身配置/缓存的插件正面相撞。无近期写入时 0ms 直接返回。
   */
  public async waitForStartupQuiescence(
    isStillValid: () => boolean,
    quietMs = 1800,
    maxWaitMs = 8000
  ): Promise<void> {
    const now = Date.now();
    if (now - this.createdAt > ConfigManager.STARTUP_QUIESCENCE_WINDOW_MS) return;
    if (!this.lastRawEventAt || now - this.lastRawEventAt >= quietMs) return;
    const deadline = now + maxWaitMs;
    while (isStillValid() && Date.now() < deadline) {
      const remaining = quietMs - (Date.now() - this.lastRawEventAt);
      if (remaining <= 0) return;
      await new Promise<void>(resolve => window.setTimeout(resolve, Math.min(250, remaining)));
    }
  }

  public scheduleDeferredPath(path: string, delayMs = ConfigManager.STEADY_DEBOUNCE_MS, eventEnter = false, backoff = false): void {
    const normalized = normalizePath(path);
    if (backoff) {
      // Keep a busy path out of the active drain loop until its own deadline.
      const previous = this.retryTimers.get(normalized);
      if (previous !== undefined) window.clearTimeout(previous);
      const timer = window.setTimeout(() => {
        this.retryTimers.delete(normalized);
        this.pendingChanges.set(normalized, eventEnter);
        void this.flushPendingChanges().catch(error => dumpError("ConfigManager: Retry failed", error));
      }, delayMs);
      this.retryTimers.set(normalized, timer);
      return;
    }
    this.pendingChanges.set(normalized, eventEnter);
    if (this.plugin.isSyncing) return;
    if (this.flushTimer !== null) {
      window.clearTimeout(this.flushTimer);
    }
    this.flushTimer = window.setTimeout(() => {
      this.flushTimer = null;
      void this.flushPendingChanges().catch(error => dumpError("ConfigManager: Deferred flush failed", error));
    }, Math.max(0, delayMs));
  }

  public clearPendingChanges(): void {
    if (this.flushTimer !== null) {
      window.clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    for (const timer of this.retryTimers.values()) window.clearTimeout(timer);
    this.retryTimers.clear();
    this.pendingChanges.clear();
    this.fileStates.clear();
    this.clearAuditSnapshot();
    this.initialized = false;
  }

  public async flushPendingChanges(): Promise<void> {
    // readyState becomes CLOSING before onclose resets isAuth. Leave the
    // remaining paths queued for the post-reconnect inventory in that window.
    const canFlush = () => !this.plugin.isSyncing && this.plugin.settings.configSyncEnabled
      && !this.plugin.settings.manualSyncEnabled && !this.plugin.settings.readonlySyncEnabled
      && this.plugin.websocket?.isAuth && this.plugin.websocket.ws?.readyState === 1;
    if (this.flushing || !this.pendingChanges.size || !canFlush()) return;
    this.flushing = true;
    try {
      await this.ensureInitialized();
      const failedThisPass = new Set<string>();
      while (this.pendingChanges.size > 0) {
        if (!canFlush()) break;
        const entries = Array.from(this.pendingChanges.entries()).filter(([path]) => !failedThisPass.has(path) && !this.retryTimers.has(path));
        if (entries.length === 0) break;
        for (const [path, eventEnter] of entries) {
          if (!canFlush()) break;
          this.pendingChanges.delete(path);
          try {
            this.lastProcessedAt.set(path, Date.now());
            await this.checkFileChange(path, eventEnter);
          } catch (error) {
            dumpError("ConfigManager: Failed to process configuration change", path, error);
            // 本轮标记失败并保留待下次触发重试，同时继续处理队列中的其他及并发新到达的路径
            this.plugin.smartSync?.retryTransfer(path, true);
            failedThisPass.add(path);
            this.pendingChanges.set(path, eventEnter);
          }
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  async loadEnabledPlugins(): Promise<void> {
    try {
      const filePath = normalizePath(this.plugin.app.vault.configDir + "/community-plugins.json");
      if (await this.plugin.app.vault.adapter.exists(filePath)) {
        const plugins: unknown = JSON.parse(await this.plugin.app.vault.adapter.read(filePath));
        if (Array.isArray(plugins) && plugins.every(item => typeof item === "string")) {
          this.enabledPlugins = new Set(plugins);
        }
      }
    } catch (error) {
      dumpError("ConfigManager: Failed to load enabled plugins", error);
    }
  }

  private async checkFileChange(path: string, eventEnter: boolean): Promise<void> {
    const normalized = normalizePath(path);
    const stat = await configRead(normalized, () => this.plugin.app.vault.adapter.stat(normalized));
    if (!stat) {
      const root = configRootFor(normalized, this.plugin);
      if (!root) return;
      const socket = this.plugin.websocket.ws;
      const vault = this.plugin.settings.vault;
      try {
        await verifyConfigRoot(this.plugin, root);
        if (await configRead(normalized, () => this.plugin.app.vault.adapter.exists(normalized))) {
          this.plugin.smartSync?.configChanged(normalized);
          return;
        }
      } catch (error) {
        if (this.plugin.websocket.ws === socket && vault === this.plugin.settings.vault) {
          this.plugin.smartSync?.retryTransfer(normalized, true);
          if (Date.now() - (this.lastWarning.get(root) ?? 0) > 30000) {
            this.lastWarning.set(root, Date.now());
            showSyncNotice(String(error), 5000, {tone:"error"});
          }
        }
        throw error;
      }
      if (normalized === this.plugin.uiProfilePath) await this.plugin.reloadUiProfile();
      const knownPaths = new Set([...this.fileStates.keys(), ...(this.plugin.configHashManager?.getAllPaths() ?? [])]);
      for (const cachedPath of knownPaths) {
        if ((cachedPath === normalized || cachedPath.startsWith(normalized + "/")) && configShouldSyncFile(cachedPath, this.plugin)) {
          if (socket !== this.plugin.websocket.ws || vault !== this.plugin.settings.vault ||
              !this.plugin.websocket.isAuth || this.plugin.settings.manualSyncEnabled || this.plugin.unloaded) return;
          await configDelete(cachedPath, this.plugin, eventEnter);
          this.fileStates.delete(cachedPath);
        }
      }
      return;
    }
    if (stat.type === "folder") {
      const descendants = await configAllPaths([normalized], this.plugin);
      for (const descendant of descendants) {
        await this.checkFileChange(descendant, eventEnter);
      }
      return;
    }
    if (!configShouldSyncFile(normalized, this.plugin) || configIsPathExcluded(normalized, this.plugin)) return;
    if (normalized === normalizePath(this.plugin.app.vault.configDir + "/community-plugins.json")) {
      await this.loadEnabledPlugins();
    }
    // 由内容哈希去重，不仅依赖 mtime，覆盖保留旧时间戳的配置写入。
    // Deduplicate by content, including edits that preserve the previous mtime.
    await configModify(normalized, this.plugin, eventEnter);
    if (isSyncRulesFilePath(this.plugin, normalized)) {
      await this.plugin.reloadSyncRulesFromFile();
    } else if (normalized === this.plugin.uiProfilePath) {
      await this.plugin.reloadUiProfile();
    }
    this.fileStates.set(normalized, stat.mtime);
  }

  public updateFileState(filePath: string, mtime: number): void {
    this.fileStates.set(normalizePath(filePath), mtime);
  }

  public removeFileState(filePath: string): void {
    const path = normalizePath(filePath);
    for (const cachedPath of Array.from(this.fileStates.keys())) {
      if (cachedPath === path || cachedPath.startsWith(path + "/")) {
        this.fileStates.delete(cachedPath);
      }
    }
  }
}
