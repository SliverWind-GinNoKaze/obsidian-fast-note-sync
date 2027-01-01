import { SyncGuide, defaultExclusions, tr } from "./views/sync-guide";
import { addSingleFileActions } from "./views/file-actions";
import { Plugin, TFile, Platform, addIcon, normalizePath } from "obsidian";

import { dump, dumpError, checkAndNotifyCaseConflict, setLogEnabled, isPathOrSubPathMatch, clearRegexCache, parseRules, stringifyRules, getPluginDir, getSyncRulesFilePath, showSyncNotice, loadApiToken, saveApiToken, loadApiUrl, saveApiUrl, loadVault, saveVault, loadAutoRedirect, saveAutoRedirect, loadWsPreProbe, saveWsPreProbe, obfuscateToken } from "./lib/utils/helpers";
import { clearAllTempChunks, abortAllFileOperations, resetFileOperations, resetFileDownloadSessions, clearAllFileAckWatchdogs, clearAllDownloadCommits } from "./lib/sync/operator_file";
import { clearAllNoteAckWatchdogs } from "./lib/sync/operator_note";
import { SettingTab, PluginSettings, DEFAULT_SETTINGS } from "./setting";
import { SyncLogView, SYNC_LOG_VIEW_TYPE } from "./views/sync-log-view";
import { ShareIndicatorManager } from "./lib/ui/share_indicator_manager";
import { FolderSnapshotManager } from "./lib/storage/folder_snapshot_manager";
import { AppWithInternal } from "./lib/utils/types";
import { LocalStorageManager } from "./lib/storage/local_storage_manager";
import { ConcurrencyLimiter } from "./lib/sync/concurrency_limiter";
import { ConfigHashManager } from "./lib/storage/config_hash_manager";
import { RecycleBinModal } from "./views/recycle-bin-modal";
import { FileCloudPreview } from "./lib/storage/file_cloud_preview";
import { FileHashManager } from "./lib/storage/file_hash_manager";
import { DebugLogManager } from "./lib/utils/debug_log_manager";
import { installDashboard, Dashboard, DASHBOARD } from "./views/dashboard";
import { SyncLogManager, type LogFilterRequest } from "./lib/sync/sync_log_manager";
import { DebugLogModal } from "./views/debug-log-modal";
import { setDiagnosticRedactionContext } from "./lib/utils/redact_log";
import { recordStartupState, copySyncDiagnostics } from "./lib/sync/sync_diagnostics";
import { VersionManager } from "./lib/utils/version_manager";
import { ConfigManager } from "./lib/sync/config_manager";
import { EventManager } from "./lib/utils/events_manager";
import { WebSocketManager } from "./lib/sync/websocket_manager";
import { registerPaletteCommands } from "./lib/ui/commands";
import { MenuManager } from "./lib/ui/menu_manager";
import { LockManager } from "./lib/sync/lock_manager";
import { SyncOutbox } from "./lib/sync/sync_outbox";
import { SmartSync } from "./lib/sync/smart_sync";
import { handleSync, cancelSync, cancelDisabledRound } from "./lib/sync/operator";
import { cleanupConfigReloadTimer, clearAllConfigAckWatchdogs } from "./lib/sync/operator_config";
import { clearPendingFolderRenames } from "./lib/sync/operator_folder";
import { HttpApiService } from "./lib/api/http_api_service";
import { SyncState } from "./lib/sync/sync_state";
import { resetRemoteSyncState, commitRemoteDestinationChange } from "./lib/settings/vault_name";
import { RuntimeConfig } from "./lib/sync/runtime_config";
import { $ } from "./i18n/lang";
import {
  SYNC_RULES_FILE_VERSION,
  SYNC_CONTROL_KEYS,
  parseSyncRulesFileContent,
  buildSyncRulesFilePayload,
  type SyncControlKey,
} from "./lib/settings/sync_rules_file";
import { SsoImportModal } from "./views/sso-import-modal";
import { StatusBarManager, type StatusIssueCounts } from "./lib/ui/status_bar_manager";
import { keepDisplayCompatibility, reviewDisplayUpgrade } from "./lib/settings/display_upgrade";
import { UiProfile } from "./lib/settings/ui_profile";
import { normalizeStatusBarIcons } from "./lib/ui/status_bar_icons"
import { normalizeFloatingButtons } from "./lib/ui/floating_buttons";
import { SyncProgressTracker } from "./lib/sync/sync_progress_tracker";
import { HealthManager } from "./lib/sync/health_manager";
import { ConflictChoices } from "./lib/sync/conflict_choices";
import { ConfigConflictManager } from "./lib/sync/config_conflict_manager";



interface LegacySettings extends Partial<PluginSettings> {
  apiToken?: string;
  api?: string;
  vault?: string;
  autoRedirectEnabled?: boolean;
  wsPreProbeEnabled?: boolean;
  syncExcludeFolders?: string;
  configExclude?: string;
  configExcludeWhitelist?: string;
  showSyncNotice?: boolean;
}


export default class FastSync extends Plugin {
  // ─── Obsidian Plugin lifecycle + Manager instances ───────────────────────────
  settingTab: SettingTab                           // 设置面板
  settings: PluginSettings                        // 插件设置
  api: HttpApiService                             // HTTP API 服务
  websocket: WebSocketManager                     // WebSocket 客户端
  versionManager: VersionManager                  // 版本提示与自动升级管理器
  configManager: ConfigManager                    // 配置管理器
  lockManager: LockManager                        // 锁管理器
  concurrencyLimiter: ConcurrencyLimiter          // 并发管理器
  eventManager: EventManager                      // 事件管理器
  menuManager: MenuManager                        // 菜单管理器
  shareIndicatorManager: ShareIndicatorManager    // 分享指示器管理器 / Share indicator manager
  fileHashManager: FileHashManager                // 文件哈希管理器
  configHashManager: ConfigHashManager            // 配置哈希管理器
  localStorageManager: LocalStorageManager        // 本地存储管理器
  fileCloudPreview: FileCloudPreview              // 云端文件预览管理器
  folderSnapshotManager: FolderSnapshotManager    // 文件夹快照管理器
  statusBarManager: StatusBarManager              // 状态栏管理器
  healthManager: HealthManager                    // 服务健康与完整性管理器 / Server health & integrity manager
  configConflictManager: ConfigConflictManager    // 配置冲突管理器 / Config conflict manager
  readonly progressTracker = new SyncProgressTracker() // 进度追踪器
  private menuManagerInitialized = false          // 防止 onLayoutReady 重复初始化 / Guard against duplicate onLayoutReady init
  get unloaded() { return this.isUnloaded }
  private serviceGeneration = 0
  private attachmentPolicy?: Pick<PluginSettings, "cloudPreviewEnabled" | "cloudPreviewTypeRestricted" | "binarySyncLimitEnabled" | "attachmentSyncLimit">
  private isUnloaded = false                      // 插件卸载标记，阻断异步回调复活 / Unload guard to prevent post-unload resurrection
  private activityTimer: number | null = null     // 活动指示器定时器 / Activity indicator timer
  private applyingExternalSettings = false        // 防止 onExternalSettingsChange 重入保存循环 / Re-entrancy guard
  private externalSettingsDirty = false           // #324: 重载期间收到新的外部配置变更时标记再跑一轮 / Re-run once if external settings changed mid-apply
  private ignoredFileCounts = new Map<string, number>()        // 文件忽略引用计数 / Ref-counted ignored files
  private ignoredConfigFileCounts = new Map<string, number>()  // 配置忽略引用计数 / Ref-counted ignored configs

  // ─── Aggregated state objects (replaces 30+ scattered fields) ────────────────
  /** 同步会话运行时状态 / Sync-session runtime state */
  manualLogRound = false
  readonly syncState = new SyncState()
  clearDownloadCommits() {
    clearAllDownloadCommits(this);
  }
  reportRepairFailure(paths: string[]) {
    SyncLogManager.getInstance().addPathFailures(
      "IndexRecovery", "未能确认同步基准，请先备份并核对两端版本。\n", paths)
  }

  readonly conflictChoices = new ConflictChoices(this)
  readonly syncOutbox = new SyncOutbox(this)
  readonly smartSync = new SmartSync(this, full => {
    void handleSync(this, !full && this.localStorageManager.getMetadata("isInitSync") === true, "auto", undefined, false, false)
  })

  // ─── Sync page state tracking ───────────────────────────────────────────────
  /**
   * 追踪每个同步类型的当前下载分页状态
   */
  readonly syncPageStateMap = new Map<string, {
    pageIndex: number;
    pageSize: number;
    totalCount: number;
    isLast: boolean;
    completedCount: number;
    context: string;
  }>();

  setupProgressTracker() {
    this.progressTracker.onPageComplete = (type, pageIndex) => {
      this.sendSyncPageAck(type, pageIndex);
    };
    this.progressTracker.onChange = (pct, detail, phase) => {
      this.statusBarManager?.render(pct, detail, phase);
    };
    this.progressTracker.onProgressChange = (pct, detail, phase) => {
      // Broadcast progress via workspace event bus to decouple plugin from view reference.
      // 通过 workspace 事件总线广播进度，解耦 plugin 与 view 的直接引用。
      (this.app.workspace as unknown as { trigger: (name: string, data: unknown) => void })
        .trigger('fns:sync-progress', { pct, detail, phase });
    };
    this.syncState.onCompletedChange = (type) => {
      // pageIndex 由 recordSyncCompleted() 通过 syncState 瞬时字段传入（见 sync_state.ts 注释），
      // 读取后立即清空；裸 `xxxSyncTasks.completed++` 调用点读到的会是 undefined，天然回退旧路径
      // pageIndex is smuggled in via the syncState transient field by recordSyncCompleted() (see
      // sync_state.ts comment); read and clear immediately. Bare `xxxSyncTasks.completed++` call
      // sites read undefined here, naturally falling back to the legacy path.
      const pageIndex = this.syncState.pendingCompletionPageIndex;
      this.syncState.pendingCompletionPageIndex = undefined;
      this.progressTracker.recordCompleted(type, pageIndex);
    };
  }

  /**
   * 记录一条下行同步条目完成（设计稿 §4.3 C3）。pageIndex 有值时归账到对应下载页（多页在途场景，
   * 供 ack 水位线推进）；undefined 时走 progressTracker 的旧路径（单页全局计数），语义与改造前一致。
   * Record completion of one downstream sync item (design §4.3, C3). When pageIndex is provided,
   * it's attributed to that download page (multi-page-in-flight case, drives the ack watermark);
   * undefined falls back to progressTracker's legacy path (single-page global count), unchanged.
   */
  recordSyncCompleted(type: "note" | "file" | "setting" | "folder", pageIndex?: number, context?: string): void {
    // A live broadcast has no page or context. It must never finish an unrelated page.
    // ACK handlers that already matched a pending upload omit the third argument.
    if (context !== undefined && (!context ? pageIndex === undefined : context !== this.syncState.activeSyncContext)) return;
    this.syncState.pendingCompletionPageIndex = pageIndex;
    const tasks = type === "note" ? this.noteSyncTasks : type === "file" ? this.fileSyncTasks : type === "setting" ? this.configSyncTasks : this.folderSyncTasks;
    tasks.completed++;
  }

  sendSyncPageAck(type: "note" | "file" | "setting" | "folder", pageIndex: number) {
    let action = "";
    if (type === "note") action = "NoteSyncPageAck";
    else if (type === "file") action = "FileSyncPageAck";
    else if (type === "setting") action = "SettingSyncPageAck";
    else if (type === "folder") action = "FolderSyncPageAck";

    if (!action) return;

    // 如果是首拉 ACK 信号 (pageIndex === -1)，强行忽略可能残留的 pageState，强制使用当前的 activeSyncContext
    // If it's the initial ACK signal (pageIndex === -1), ignore any stale pageState and force activeSyncContext
    const pageKey = `${type}:${pageIndex}`;
    const pageState = pageIndex === -1 ? undefined : (this.syncPageStateMap.get(pageKey) ?? this.syncPageStateMap.get(type));
    const msgContext = pageState?.context || this.syncState.activeSyncContext || "";

    dump(`[sendSyncPageAck] Sending ACK for type: ${type}, action: ${action}, pageIndex: ${pageIndex}, context: ${msgContext}`);

    this.websocket.Send(action, {
      context: msgContext,
      vault: this.settings.vault,
      pageIndex: pageIndex
    });

    // 只有当存在真正的 pageState 且非首拉时，才在发送后删除对应状态
    // Only delete from the map if we used a real pageState and it's not the initial ACK
    if (pageIndex !== -1) {
      this.syncPageStateMap.delete(pageKey);
      this.syncPageStateMap.delete(type);
    }
  }
  /** 运行时 API 配置 / Runtime API configuration */
  readonly runtimeConfig = new RuntimeConfig()

  // ─── Misc plugin-level fields ────────────────────────────────────────────────
  clipboardReadTip = "" // 剪贴板读取提示信息

  // ─── Compatibility getters/setters ───────────────────────────────────────────
  // All sub-modules continue to use `plugin.xxx` without any modification.
  // 所有子模块继续使用 `plugin.xxx`，无需任何修改。

  // RuntimeConfig proxies
  get runApi() { return this.runtimeConfig.runApi }
  set runApi(v: string) { this.runtimeConfig.runApi = v }
  get runWsApi() { return this.runtimeConfig.runWsApi }
  set runWsApi(v: string) { this.runtimeConfig.runWsApi = v }
  get wsSettingChange() { return this.runtimeConfig.wsSettingChange }
  set wsSettingChange(v: boolean) { this.runtimeConfig.wsSettingChange = v }

  // SyncState — control flags
  get isSyncing() { return this.syncState.isSyncing }
  set isSyncing(v: boolean) { this.syncState.isSyncing = v }
  get isSyncRequesting() { return this.syncState.isSyncRequesting }
  set isSyncRequesting(v: boolean) { this.syncState.isSyncRequesting = v }
  get isFirstSync() { return this.syncState.isFirstSync }
  set isFirstSync(v: boolean) { this.syncState.isFirstSync = v }
  get isWaitClearSync() { return this.syncState.isWaitClearSync }
  set isWaitClearSync(v: boolean) { this.syncState.isWaitClearSync = v }
  get currentSyncType() { return this.syncState.currentSyncType }
  set currentSyncType(v: "full" | "incremental") { this.syncState.currentSyncType = v }

  // SyncState — task stats
  get noteSyncTasks() { return this.syncState.noteSyncTasks }
  set noteSyncTasks(v: SyncState["noteSyncTasks"]) { this.syncState.noteSyncTasks = v }
  get fileSyncTasks() { return this.syncState.fileSyncTasks }
  set fileSyncTasks(v: SyncState["fileSyncTasks"]) { this.syncState.fileSyncTasks = v }
  get configSyncTasks() { return this.syncState.configSyncTasks }
  set configSyncTasks(v: SyncState["configSyncTasks"]) { this.syncState.configSyncTasks = v }
  get folderSyncTasks() { return this.syncState.folderSyncTasks }
  set folderSyncTasks(v: SyncState["folderSyncTasks"]) { this.syncState.folderSyncTasks = v }

  // SyncState — progress counters
  get syncTypeCompleteCount() { return this.syncState.syncTypeCompleteCount }
  set syncTypeCompleteCount(v: number) { this.syncState.syncTypeCompleteCount = v }
  get expectedSyncCount() { return this.syncState.expectedSyncCount }
  set expectedSyncCount(v: number) { this.syncState.expectedSyncCount = v }
  get totalFilesToDownload() { return this.syncState.totalFilesToDownload }
  set totalFilesToDownload(v: number) { this.syncState.totalFilesToDownload = v }
  get downloadedFilesCount() { return this.syncState.downloadedFilesCount }
  set downloadedFilesCount(v: number) { this.syncState.downloadedFilesCount = v }
  get totalChunksToDownload() { return this.syncState.totalChunksToDownload }
  set totalChunksToDownload(v: number) { this.syncState.totalChunksToDownload = v }
  get downloadedChunksCount() { return this.syncState.downloadedChunksCount }
  set downloadedChunksCount(v: number) { this.syncState.downloadedChunksCount = v }
  get totalChunksToUpload() { return this.syncState.totalChunksToUpload }
  set totalChunksToUpload(v: number) { this.syncState.totalChunksToUpload = v }
  get uploadedChunksCount() { return this.syncState.uploadedChunksCount }
  set uploadedChunksCount(v: number) { this.syncState.uploadedChunksCount = v }

  // SyncState — sync-end flags
  get noteSyncEnd() { return this.syncState.noteSyncEnd }
  set noteSyncEnd(v: boolean) { this.syncState.noteSyncEnd = v }
  get fileSyncEnd() { return this.syncState.fileSyncEnd }
  set fileSyncEnd(v: boolean) { this.syncState.fileSyncEnd = v }
  get configSyncEnd() { return this.syncState.configSyncEnd }
  set configSyncEnd(v: boolean) { this.syncState.configSyncEnd = v }
  get folderSyncEnd() { return this.syncState.folderSyncEnd }
  set folderSyncEnd(v: boolean) { this.syncState.folderSyncEnd = v }

  // SyncState — pending queues
  get pendingFileRenames(): SyncState["pendingFileRenames"] { return this.syncState.pendingFileRenames }
  set pendingFileRenames(v: SyncState["pendingFileRenames"]) { this.syncState.pendingFileRenames = v }
  get pendingNoteRenames(): SyncState["pendingNoteRenames"] { return this.syncState.pendingNoteRenames }
  set pendingNoteRenames(v: SyncState["pendingNoteRenames"]) { this.syncState.pendingNoteRenames = v }
  get pendingUploadHashes() { return this.syncState.pendingUploadHashes }
  set pendingUploadHashes(v: Map<string, string>) { this.syncState.pendingUploadHashes = v }
  get pendingNoteModifies() { return this.syncState.pendingNoteModifies }
  set pendingNoteModifies(v: Map<string, string>) { this.syncState.pendingNoteModifies = v }
  get pendingNoteDeleteAcks() { return this.syncState.pendingNoteDeleteAcks }
  set pendingNoteDeleteAcks(v: Set<string>) { this.syncState.pendingNoteDeleteAcks = v }
  get pendingFileDeleteAcks() { return this.syncState.pendingFileDeleteAcks }
  set pendingFileDeleteAcks(v: Set<string>) { this.syncState.pendingFileDeleteAcks = v }
  get pendingConfigDeleteAcks() { return this.syncState.pendingConfigDeleteAcks }
  set pendingConfigDeleteAcks(v: Set<string>) { this.syncState.pendingConfigDeleteAcks = v }
  get pendingConfigModifies() { return this.syncState.pendingConfigModifies }
  set pendingConfigModifies(v: Map<string, string>) { this.syncState.pendingConfigModifies = v }
  get pendingDeleteNotePaths() { return this.syncState.pendingDeleteNotePaths }
  set pendingDeleteNotePaths(v: Set<string>) { this.syncState.pendingDeleteNotePaths = v }
  get pendingDeleteFilePaths() { return this.syncState.pendingDeleteFilePaths }
  set pendingDeleteFilePaths(v: Set<string>) { this.syncState.pendingDeleteFilePaths = v }
  get pendingDeleteFolderPaths() { return this.syncState.pendingDeleteFolderPaths }
  set pendingDeleteFolderPaths(v: Set<string>) { this.syncState.pendingDeleteFolderPaths = v }
  get pendingDeleteConfigPaths() { return this.syncState.pendingDeleteConfigPaths }
  set pendingDeleteConfigPaths(v: Set<string>) { this.syncState.pendingDeleteConfigPaths = v }

  // SyncState — scanned hash caches
  get scannedNoteHashes() { return this.syncState.scannedNoteHashes }
  get scannedFileHashes() { return this.syncState.scannedFileHashes }
  get scannedConfigHashes() { return this.syncState.scannedConfigHashes }

  // SyncState — watch / tracking sets
  get ignoredFiles() { return this.syncState.ignoredFiles }
  set ignoredFiles(v: Set<string>) { this.syncState.ignoredFiles = v }
  get ignoredConfigFiles() { return this.syncState.ignoredConfigFiles }
  set ignoredConfigFiles(v: Set<string>) { this.syncState.ignoredConfigFiles = v }
  get lastSyncMtime() { return this.syncState.lastSyncMtime }
  set lastSyncMtime(v: Map<string, number>) { this.syncState.lastSyncMtime = v }
  get lastSyncPathDeleted() { return this.syncState.lastSyncPathDeleted }
  set lastSyncPathDeleted(v: Set<string>) { this.syncState.lastSyncPathDeleted = v }
  get lastSyncPathRenamed() { return this.syncState.lastSyncPathRenamed }
  set lastSyncPathRenamed(v: Set<string>) { this.syncState.lastSyncPathRenamed = v }
  get syncTimer() { return this.syncState.syncTimer }
  set syncTimer(v: number | null) { this.syncState.syncTimer = v }
  get fileDownloadSessions() { return this.syncState.fileDownloadSessions }
  set fileDownloadSessions(v: SyncState["fileDownloadSessions"]) { this.syncState.fileDownloadSessions = v }

  // ─── Delegated helpers (keep API surface unchanged) ──────────────────────────

  /** 重置所有任务统计 / Reset all per-session task statistics */
  resetSyncTasks() {
    this.syncState.resetSession()
  }

  /** 计算总任务数 / Calculate total task count */
  getTotalTasks() {
    return this.syncState.getTotalTasks()
  }

  /** 计算已完成任务数 / Calculate completed task count */
  getCompletedTasks() {
    return this.syncState.getCompletedTasks()
  }

  /**
   * 获取统一的客户端名称
   * 格式: [自定义名称] [平台标识] (例如: "我的测试 Mac")
   */
  getClientName(customName?: string): string {
    let platformName = "";
    if (Platform.isDesktopApp && Platform.isMacOS) {
      platformName = "Mac";
    } else if (Platform.isDesktopApp && Platform.isWin) {
      platformName = "Win";
    } else if (Platform.isDesktopApp && Platform.isLinux) {
      platformName = "Linux";
    } else if (Platform.isIosApp && Platform.isTablet) {
      platformName = "iPad";
    } else if (Platform.isIosApp && Platform.isPhone) {
      platformName = "iPhone";
    } else if (Platform.isAndroidApp && Platform.isTablet) {
      platformName = "Android";
    } else if (Platform.isAndroidApp && Platform.isPhone) {
      platformName = "Android";
    }

    const storedClientName = this.localStorageManager.getMetadata("clientName");
    const clientMetadata = customName ?? (typeof storedClientName === "string" ? storedClientName : "");
    return clientMetadata + (clientMetadata !== "" && platformName !== "" ? " " + platformName : platformName);
  }

  addIgnoredFile(path: string) {
    const normalized = normalizePath(path)
    const count = (this.ignoredFileCounts.get(normalized) ?? 0) + 1
    this.ignoredFileCounts.set(normalized, count)
    this.ignoredFiles.add(normalized)
  }

  removeIgnoredFile(path: string) {
    const normalized = normalizePath(path)
    const current = this.ignoredFileCounts.get(normalized) ?? 0
    if (current <= 1) {
      this.ignoredFileCounts.delete(normalized)
      this.ignoredFiles.delete(normalized)
    } else {
      this.ignoredFileCounts.set(normalized, current - 1)
    }
  }

  isIgnoredFile(path: string): boolean {
    const normalized = normalizePath(path)
    if (this.ignoredFiles.has(normalized)) return true
    for (const ignoredPath of this.ignoredFiles) {
      if (isPathOrSubPathMatch(normalized, ignoredPath, true)) return true
    }
    return false
  }

  addIgnoredConfigFile(path: string) {
    const normalized = normalizePath(path)
    const count = (this.ignoredConfigFileCounts.get(normalized) ?? 0) + 1
    this.ignoredConfigFileCounts.set(normalized, count)
    this.ignoredConfigFiles.add(normalized)
  }

  removeIgnoredConfigFile(path: string) {
    const normalized = normalizePath(path)
    const current = this.ignoredConfigFileCounts.get(normalized) ?? 0
    if (current <= 1) {
      this.ignoredConfigFileCounts.delete(normalized)
      this.ignoredConfigFiles.delete(normalized)
    } else {
      this.ignoredConfigFileCounts.set(normalized, current - 1)
    }
  }

  private clearIgnoredTracking() {
    this.ignoredFileCounts.clear()
    this.ignoredConfigFileCounts.clear()
    this.ignoredFiles.clear()
    this.ignoredConfigFiles.clear()
  }

  updateRibbonIcon(status: boolean) {
    this.menuManager.updateRibbonIcon(status)
  }

  updateStatusBar(text: string, current?: number, total?: number, counts?: StatusIssueCounts) {
    if (this.statusBarManager) {
      this.statusBarManager.update(text, current, total, counts);
    }
  }

  /**
   * 将 mobileToastTop 设置注入为 CSS 变量，覆盖 .fns-mobile-toast 的 top 值。
   * Inject mobileToastTop as CSS variable to override .fns-mobile-toast top.
   */
  applyMobileToastTop() {
    if (!Platform.isMobile) return
    const targetBody = this.app.workspace.containerEl?.doc?.body ?? activeDocument.body
    targetBody.setCssProps({ "--fns-toast-top": `${this.settings.mobileToastTop}px` })
  }

  // Only a connection already present in this Obsidian profile is trusted.
  // A data.json copied by another sync tool is a hint, never a login.
  importedConnection?: { api: string; vault: string };
  private importedSavedConfigSync?: boolean;
  private waitingForDevice = false;
  private acceptingDevice = false;
  private localServicesStarted = false;
  private deviceVerifyRegistered = false;
  private deviceVerifyGuide?: SyncGuide;

  // A shared rules file must not opt a new device into automatic sync.
  setSetupHold(enabled: boolean) {
    this.app.saveLocalStorage("fns-local-setup-hold", enabled ? "manual" : null);
  }
  private get setupHold() {
    return this.app.loadLocalStorage("fns-local-setup-hold") === "manual";
  }

  async onload() {
    this.isUnloaded = false;
    (window as Window & {
      FastSyncDebug?: {
        dumpError: typeof dumpError;
        checkAndNotifyCaseConflict: typeof checkAndNotifyCaseConflict;
        DebugLogManager: typeof DebugLogManager;
      };
    }).FastSyncDebug = {
      dumpError,
      checkAndNotifyCaseConflict,
      DebugLogManager
    };

    // 注册自定义颜色图标 / Register custom colored icons
    resetFileOperations()
    const colors = {
      'note': 'var(--color-green)',
      'attachment': 'var(--color-purple)',
      'folder': 'var(--color-cyan)',
      'config': 'var(--color-orange)',
      'other': 'var(--color-blue)',
      'send': 'var(--color-orange)',
      'receive': 'var(--color-blue)'
    };

    Object.entries(colors).forEach(([key, color]) => {
      // Obsidian addIcon 默认 viewBox 是 0 0 100 100，因此居中需要 50, 50
      // Default viewBox for addIcon is 0 0 100 100, so 50, 50 is the center
      addIcon(`fns-dot-${key}`, `<circle cx="50" cy="50" r="30" fill="${color}" />`);
    });

    this.setupProgressTracker();
    this.localStorageManager = new LocalStorageManager(this)
    this.api = new HttpApiService(this)
    this.websocket = new WebSocketManager(this)
    this.healthManager = new HealthManager(this)
    this.configConflictManager = new ConfigConflictManager(this)
    this.register(() => this.healthManager?.dispose())
    if (window.sessionStorage.getItem("fast-note-sync:paused:" + this.app.vault.getName())) this.websocket.isRegister = false

    await this.loadSettings()
    this.websocket.refreshIdlePause()
    this.register(() => this.websocket.clearIdleTimer())
    await this.syncOutbox.prepareMobile()

    // PR #335: 注册诊断日志脱敏上下文（每次脱敏时现取，支持运行期改设置立即生效）
    setDiagnosticRedactionContext(() => {
      let vaultPath = "";
      try {
        const adapter = this.app.vault.adapter as unknown as { getBasePath?: () => string };
        vaultPath = typeof adapter.getBasePath === "function" ? adapter.getBasePath() : "";
      } catch {
        vaultPath = "";
      }
      const debugRemoteUrls = typeof this.settings?.debugRemoteUrls === "string"
        ? this.settings.debugRemoteUrls.split(/\r?\n/)
        : [];
      return {
        vaultPath,
        vaultName: this.settings?.vault || this.app.vault.getName(),
        serverHosts: [this.settings?.api || "", this.runApi || "", this.runWsApi || "", ...debugRemoteUrls],
      };
    });

    this.updateAttachmentPolicy()

    if (this.importedConnection) {
      this.waitingForDevice = true;
      this.registerDeviceVerification();
      this.app.workspace.onLayoutReady(() => this.openDeviceVerification());
      return;
    }
    this.startLocalServices();
    this.app.workspace.onLayoutReady(() => {
      if (!this.unloaded) void reviewDisplayUpgrade(this, task => this.writeLocalSettings(task), data => this.persistLocalSettings(data))
        .catch(error => dumpError("Display settings review skipped", error));
    });
  }

  private registerDeviceVerification() {
    if (this.deviceVerifyRegistered) return;
    this.deviceVerifyRegistered = true;
    this.register(() => this.deviceVerifyGuide?.close());
    this.addCommand({
      id: "verify-local-device",
      name: tr("验证此设备", "Verify this device"),
      checkCallback: checking => {
        if (!this.waitingForDevice || !this.importedConnection) return false;
        if (!checking) this.openDeviceVerification();
        return true;
      },
    });
  }

  private openDeviceVerification() {
    if (this.isUnloaded || !this.waitingForDevice || !this.importedConnection) return;
    this.deviceVerifyGuide?.close();
    this.deviceVerifyGuide = new SyncGuide(this);
    this.deviceVerifyGuide.open();
  }

  async matchesImportedToken(token: string) {
    const data = await this.loadData() as LegacySettings | null;
    return !!data?.apiToken && (data.apiToken === token || data.apiToken === obfuscateToken(this.app, token));
  }

  async acceptDevice(afterSave?: () => void) {
    if (this.isUnloaded) return;
    const previousConfigSync = this.settings.configSyncEnabled;
    const previousImportedConfigSync = this.importedSavedConfigSync;
    const previousImportedConnection = this.importedConnection;
    if (this.importedSavedConfigSync !== undefined) {
      this.settings.configSyncEnabled = this.importedSavedConfigSync;
    }
    this.acceptingDevice = true;
    try {
      if (!this.waitingForDevice) {
        // External settings changes can create importedConnection while services already run.
        // 外部设置变更可能在服务已运行时产生 importedConnection。
        await this.saveAndReloadServices("api", afterSave);
        this.importedSavedConfigSync = undefined;
        this.importedConnection = undefined;
        return;
      }
      await this.saveSettings();
      if (this.isUnloaded) return;
      this.importedSavedConfigSync = undefined;
      // Reset stale remote scope after the durable save succeeds and before services start/reconnect.
      // 落盘成功后再重置旧远端范围，且早于本地服务启动/重连。
      afterSave?.();
      this.importedConnection = undefined;
      this.waitingForDevice = false;
      if (this.localServicesStarted) {
        this.reloadServices(true, "api");
      } else {
        this.startLocalServices();
      }
    } catch (error) {
      if (!this.isUnloaded) {
        this.settings.configSyncEnabled = previousConfigSync;
        // A failed save/reset must keep the pending verification state retryable instead of
        // clearing the imported marker and stranding the device.
        // 保存/重置失败必须保留待验证状态以便重试，避免清空导入标记导致设备卡死。
        if (this.waitingForDevice) {
          this.importedSavedConfigSync = previousImportedConfigSync;
          this.importedConnection = previousImportedConnection;
          this.waitingForDevice = true;
        }
      }
      throw error;
    } finally {
      this.acceptingDevice = false;
    }
  }

  /**
   * Import an SSO-provided connection transactionally: apply, persist durably, then reset
   * stale remote state/reload; failures restore settings, local token metadata and connection.
   * 事务化导入 SSO 连接：先应用并落盘，成功后再重置旧远端状态并重载；
   * 失败时恢复设置、本地令牌元数据与旧连接。
   */
  async importSsoConnection(data: Record<string, string>, isHighRisk: boolean): Promise<void> {
    try {
      const nextApi = (data.pushApi || "").trim().replace(/\/+$/, "");
      const nextToken = (data.pushApiToken || "").trim();
      const nextVault = data?.pushVault ? data.pushVault.trim() : this.settings.vault;
      const existingApi = (this.settings.api || "").trim().replace(/\/+$/, "");
      const existingToken = (this.settings.apiToken || "").trim();
      // Switching target server/vault or device token invalidates the old remote scope.
      // 切换目标服务器/库或设备令牌会使旧远端范围失效。
      const endpointChanged = nextApi !== existingApi ||
        nextVault !== this.settings.vault ||
        (!!nextToken && nextToken !== existingToken);
      const clearOldToken = isHighRisk && !nextToken;

      // Cancel any pending debounced settings edit before committing this explicit import.
      // 显式导入前取消设置页中防抖中的连接编辑。
      this.settingTab?.cancelRemoteSave?.(true);
      await commitRemoteDestinationChange(this, {
        shouldReset: endpointChanged,
        setItem: "api",
        clearEmptyToken: clearOldToken,
        clearEmptyApi: nextApi === "",
        clearEmptyVault: !!data?.pushVault && nextVault === "",
        apply: () => {
          this.settings.api = nextApi;
          if (nextToken) {
            this.settings.apiToken = nextToken;
          } else if (isHighRisk) {
            // 切换目标服务器或库时，禁止沿用旧服务器的 token。
            // Never carry over an old server's token across host switches.
            this.settings.apiToken = "";
          }
          if (data?.pushVault) {
            this.settings.vault = nextVault;
          }
          this.wsSettingChange = true;
        },
      });
      this.settingTab?.refresh?.();
      showSyncNotice($("ui.status.config_imported"), 5000, { tone: "success" });
    } catch (error) {
      this.settingTab?.refresh?.();
      dumpError("Fast Note Sync: Failed to import SSO configuration", error);
      showSyncNotice(
        tr("导入配置失败，请检查存储权限。", "Could not import configuration. Check storage permissions."),
        5000,
        { tone: "error" },
      );
    }
  }

  private startLocalServices() {
    this.localServicesStarted = true;
    // Initialize VersionManager after settings are loaded to avoid reading undefined 'settings.vault'
    // 在加载设置后初始化 VersionManager，避免在 settings 未加载时访问 settings.vault
    this.versionManager = new VersionManager(this)

    this.settingTab = new SettingTab(this.app, this)
    // 注册设置选项
    this.addSettingTab(this.settingTab)

    // 启动监听 (必须在依赖组件实例化后)
    this.localStorageManager.startWatch()

    // 初始化锁管理器 (必须在事件管理器和操作模块之前)
    this.lockManager = new LockManager()

    // 初始化并发管理器
    this.concurrencyLimiter = new ConcurrencyLimiter(this)


    // 注册协议处理器 (核心功能)
    const ssoAction = "fast-note-sync/sso";
    try {
      this.registerObsidianProtocolHandler(ssoAction, async (data: Record<string, string>) => {
        if (data?.pushApi) {
          const getDomainOrHost = (urlStr: string): string => {
            if (!urlStr) return "";
            try {
              let formattedUrl = urlStr.trim();
              if (!/^[a-zA-Z]+:\/\//.test(formattedUrl)) {
                formattedUrl = "http://" + formattedUrl;
              }
              return new URL(formattedUrl).hostname || "";
            } catch {
              let host = urlStr.trim();
              host = host.replace(/^(https?:\/\/|wss?:\/\/)/i, "");
              return host.split("/")[0].split(":")[0] || "";
            }
          };

          const currentApi = (this.settings.api || "").trim();
          const currentToken = (this.settings.apiToken || "").trim();
          const isCurrentEmpty = !currentApi && !currentToken;

          const importApi = (data.pushApi || "").trim();
          const isSameOrSameDomain = !!currentApi && (
            currentApi === importApi ||
            getDomainOrHost(currentApi) === getDomainOrHost(importApi)
          );

          const isHighRisk = !(isCurrentEmpty || isSameOrSameDomain);

          new SsoImportModal(
            this.app,
            {
              pushApi: data.pushApi,
              pushApiToken: data.pushApiToken,
              pushVault: data.pushVault,
            },
            () => {
              void this.importSsoConnection(data, isHighRisk);
            },
            isHighRisk
          ).open();
        }
      });
    } catch (e) {
      console.warn(`Fast Note Sync: Protocol handler ${ssoAction} registration skipped or already exists. / 协议处理器注册跳过或已存在:`, e);
    }

    // 提前创建 MenuManager 并初始化 ribbon，必须在 onLayoutReady 之前完成，
    // 这样 Obsidian 应用保存的 ribbon 排序配置时按钮已存在，用户调整的位置才能被正确恢复。
    // Create MenuManager and init ribbon before onLayoutReady so that when Obsidian
    // applies the saved ribbon order config, the button already exists and its position is preserved.
    this.statusBarManager = new StatusBarManager(this)
    this.statusBarManager.init()
    this.menuManager = new MenuManager(this)
    this.menuManager.statusBarManager = this.statusBarManager
    this.menuManager.initRibbon()
    this.registerView(DASHBOARD, leaf => new Dashboard(leaf, this))

    // 大部分初始化逻辑移动到 onLayoutReady 之后，避免阻塞 Obsidian 启动
    this.app.workspace.onLayoutReady(() => {
      void this.initializeAfterLayoutReady().catch(error => {
        dumpError("Fast Note Sync: Failed during onLayoutReady initialization", error);
      });
    });
  }

  private async initializeAfterLayoutReady(): Promise<void> {
      // 防止重复初始化或卸载后执行 (Prevent duplicate or post-unload initialization)
      if (this.isUnloaded || this.menuManagerInitialized) return;
      this.menuManagerInitialized = true;
      if (!this.settings.apiToken) {
        try {
          if (!this.app.loadLocalStorage("fns-setup-seen-v1")) {
            const guide = new SyncGuide(this)
            this.register(() => guide.close())
            guide.open()
            this.app.saveLocalStorage("fns-setup-seen-v1", true)
          }
        } catch (error) { dumpError("Setup guide unavailable", error) }
      }

      // 校验与清洗陈旧的版本元数据标记 (Validate and clean up redundant version badges)
      this.versionManager.validateAndRefreshTags();

      // 0. 清理残留的临时下载目录 (Cleanup residual temp download dirs)
      void clearAllTempChunks(this).catch(e => dumpError("Temporary download cleanup failed",e))

      // 1. 初始化统计和日志 (UI)
      void SyncLogManager.getInstance().init(this)
      this.registerView(SYNC_LOG_VIEW_TYPE, (leaf) => new SyncLogView(leaf, this))

      // 2. 注册命令
      this.addCommand({
        id: "open-recycle-bin",
        name: $("ui.recycle_bin.title"),
        callback: () => {
          new RecycleBinModal(this.app, this).open();
        },
      });

      this.addCommand({
        id: "open-debug-log",
        name: $("ui.log.debug_title"),
        callback: () => {
          new DebugLogModal(this.app).open();
        },
      });

      this.addCommand({
        id: "copy-sync-diagnostics",
        name: $("setting.support.copy_diagnostics"),
        callback: () => {
          void copySyncDiagnostics(this).then(ok => {
            showSyncNotice(
              ok ? $("ui.history.copied") : $("setting.support.copy_diagnostics_failed"),
              2500,
              { tone: ok ? "success" : "error" },
            );
          });
        },
      });

      // 3. 初始化 UI 管理器（ribbon 已在 onLayoutReady 之前创建，这里只完成其余初始化）
      // UI manager: ribbon was already created before onLayoutReady; finish the rest here
      this.menuManager.init()
      installDashboard(this)
      registerPaletteCommands(this)

      // 注册 WebSocket 状态监听 (Register WebSocket status listener)
      this.websocket.addStatusListener((status: boolean) => {
        if (!this.isUnloaded) this.updateRibbonIcon(status)
      })

      // 注册 WebSocket 数据传输活动监听 — 任何数据收发时显示同步指示器 / Register data transfer activity listener
      this.websocket.addActivityListener(() => {
        if (this.isUnloaded) return;
        this.menuManager.setSyncStatus(true);
        if (this.activityTimer) window.clearTimeout(this.activityTimer);
        this.activityTimer = window.setTimeout(() => {
          this.activityTimer = null;
          if (!this.isUnloaded) {
            this.menuManager.setSyncStatus(false);
          }
        }, 1000);
      });

      // 初始化分享指示器管理器 / Initialize share indicator manager
      this.shareIndicatorManager = new ShareIndicatorManager(this)
      void this.shareIndicatorManager.initialize()

      // 4. 初始化功能管理器 (实例化)
      this.fileCloudPreview = new FileCloudPreview(this)
      this.fileHashManager = new FileHashManager(this)
      this.configHashManager = new ConfigHashManager(this)
      this.folderSnapshotManager = new FolderSnapshotManager(this)
      this.configManager = new ConfigManager(this)

      // 5. 并行初始化哈希和快照 (耗时任务)
      const initPromises: Promise<void>[] = [
        this.fileHashManager.initialize(),
        this.folderSnapshotManager.initialize()
      ]
      if (this.settings.configSyncEnabled) {
        initPromises.push(this.configHashManager.initialize())
      }
      await Promise.all(initPromises)
      if (this.isUnloaded) return;
      // Restore config conflicts only after the hash manager is ready, so an
      // auto-resolved conflict can record its confirmed remote baseline first.
      await this.conflictChoices.initialize()
      await this.configConflictManager.initialize()
      if (this.isUnloaded) return;

      // 崩溃恢复：从 localStorage 恢复持久化的 pending Map，过滤本地已不存在的路径
      // Crash recovery: restore persisted pending Maps, filtering out paths that no longer exist locally
      const restoredNoteModifies = this.localStorageManager.loadPending('pendingNoteModifies')
      for (const [path] of restoredNoteModifies) {
        if (!this.app.vault.getFileByPath(path)) restoredNoteModifies.delete(path)
      }
      if (restoredNoteModifies.size > 0) {
        this.pendingNoteModifies = restoredNoteModifies
        dump(`[Crash Recovery] Restored ${restoredNoteModifies.size} pendingNoteModifies`)
      } else {
        this.localStorageManager.clearPending('pendingNoteModifies')
      }

      const restoredUploadHashes = this.localStorageManager.loadPending('pendingUploadHashes')
      for (const [path] of restoredUploadHashes) {
        if (!this.app.vault.getFileByPath(path)) restoredUploadHashes.delete(path)
      }
      if (restoredUploadHashes.size > 0) {
        this.pendingUploadHashes = restoredUploadHashes
        dump(`[Crash Recovery] Restored ${restoredUploadHashes.size} pendingUploadHashes`)
      } else {
        this.localStorageManager.clearPending('pendingUploadHashes')
      }

      const restoredConfigModifies = this.localStorageManager.loadPending('pendingConfigModifies')
      // 配置文件不过滤路径：getAllLoadedFiles 不含 .obsidian/ 路径，且 configModify 发送前会重新读文件，文件不存在时自动跳过
      // Config paths not filtered: getAllLoadedFiles excludes .obsidian/ paths; configModify re-reads files before sending and skips missing ones
      if (restoredConfigModifies.size > 0) {
        this.pendingConfigModifies = restoredConfigModifies
        dump(`[Crash Recovery] Restored ${restoredConfigModifies.size} pendingConfigModifies`)
      } else {
        this.localStorageManager.clearPending('pendingConfigModifies')
      }

      // 清理过期的断点续传 checkpoint（超过 20 分钟即视为过期，与服务端 session 超时一致）
      // Clean up expired upload resume checkpoints (>20 min matches server session timeout; match Obsidian's ${appId}- prefix)
      const anyUploadCheckpointPattern = /(^|-)fns-.+-uploadSession-/
      const expireMs = 20 * 60 * 1000
      const now = Date.now()

      // 注意：这里需要清理的是 localStorage 中的项，由于 app.loadLocalStorage 不支持遍历，
      // 我们只能继续使用 window.localStorage，但仅限于清理。
      for (let i = window.localStorage.length - 1; i >= 0; i--) {
        const key = window.localStorage.key(i)
        if (key && anyUploadCheckpointPattern.test(key)) {
          try {
            const data = window.localStorage.getItem(key)
            const cp = JSON.parse(data || '{}') as { timestamp?: number }
            if (!cp.timestamp || now - cp.timestamp > expireMs) {
              window.localStorage.removeItem(key)
            }
          } catch {
            window.localStorage.removeItem(key)
          }
        }
      }

      // 总是实例化 EventManager；若 fileHashManager 尚未就绪，其内部会安全轮询重试注册
      // Always instantiate EventManager; registerEvents() retries safely if fileHashManager is not ready yet
      this.eventManager = new EventManager(this)
      this.smartSync.start()
      void this.eventManager.registerEvents()
      this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
        if (file instanceof TFile) addSingleFileActions(menu, this, file.path, true)
      }))

      // 7. 刷新运行时设置 (包含网络探测，不阻塞主流程)
      this.reloadServices()
      if (this.settings.api) void this.healthManager?.refresh(true);

      // 8. 监听外观变更 (Listen for CSS/Theme changes)
      this.registerEvent(
        this.app.workspace.on("css-change", () => {
          this.menuManager?.refreshUpgradeBadge()
          this.shareIndicatorManager?.regenerateCss()
        })
      )

      // 应用移动端 toast 高度 CSS 变量 / Apply mobile toast top CSS variable on startup
      this.applyMobileToastTop()

      // 从本地存储还原当前处于手动合并冲突锁定状态的文件路径，并清理已不存在于本地的僵尸冲突记录
      // Restore persisted manual-merge conflict paths and prune ghost conflicts whose files no longer exist
      this.syncState.conflictedPaths = this.localStorageManager.getConflictedPaths()
      const prunedConflicts = this.syncState.pruneMissingConflicts(
        (p) => this.app.vault.getAbstractFileByPath(p) !== null,
        normalizePath
      )
      if (prunedConflicts.length > 0) {
        this.localStorageManager.setConflictedPaths(this.syncState.conflictedPaths)
        dump(`[Conflict] Pruned ${prunedConflicts.length} missing conflict path(s) on startup`)
      }
      this.statusBarManager?.updateConflictBadge()
      // PR #335: 在恢复并清理失效冲突记录后采集本次启动诊断快照
      recordStartupState(this)
  }

  onunload() {
    setDiagnosticRedactionContext(null)
    this.isUnloaded = true
    this.versionManager?.upgradeDialogs.forEach(dialog => dialog.dispose())
    this.settingTab?.cancelRemoteSave()
    this.conflictChoices.dispose()
    this.syncOutbox.stop()
    this.syncOutbox.closeMobile()
    this.smartSync.stop()
    if (this.syncTimer) {
      window.clearTimeout(this.syncTimer)
      this.syncTimer = null
    }
    if (this.activityTimer) {
      window.clearTimeout(this.activityTimer)
      this.activityTimer = null
    }
    // 静默取消当前正在进行的同步并清理全部运行时状态，不写伪造取消日志或挂新的 10s 定时器
    // Silently cancel any active sync and release all runtime resources without spawning new timers
    if (this.concurrencyLimiter) cancelSync(this, true, true)
    abortAllFileOperations()
    resetFileDownloadSessions(this)
    clearAllNoteAckWatchdogs(this)
    clearAllFileAckWatchdogs(this)
    clearAllConfigAckWatchdogs(this)
    clearPendingFolderRenames(this)
    this.progressTracker.dispose()
    this.eventManager?.stop()
    this.localStorageManager?.stopWatch()
    this.shareIndicatorManager?.unload()
    this.menuManager?.unload()
    this.statusBarManager?.unload()
    // 清理配置重载模块级计时器与 ConfigManager 待刷队列，避免插件卸载后仍触发回调
    cleanupConfigReloadTimer()
    this.configManager?.clearPendingChanges()
    this.configConflictManager?.dispose()
    // 卸载前强制落盘防抖累积的哈希/快照写入，避免丢失
    this.fileHashManager?.flush()
    this.configHashManager?.flush()
    this.folderSnapshotManager?.stop()
    // 永久注销 WebSocket，阻断在途 preConnectProbe / 重连定时器复活连接
    this.healthManager?.dispose()
    this.websocket?.unRegister(true)
    this.clearIgnoredTracking()
    this.lastSyncMtime.clear()
    this.lastSyncPathDeleted.clear()
    this.lastSyncPathRenamed.clear()
    SyncLogManager.getInstance().dispose()
    clearRegexCache()
    delete (window as Window & { FastSyncDebug?: unknown }).FastSyncDebug
  }

  readonly uiProfile = new UiProfile()
  get uiProfilePath() { return this.app.vault.configDir + "/fns-ui.json" }

  refreshProfileUi() {
    this.applyMobileToastTop()
    this.menuManager?.refreshStatusBarIcons()
    this.menuManager?.refreshUpgradeBadge()
    this.menuManager?.updateRibbonIcon(this.websocket?.isAuth ?? false)
    this.shareIndicatorManager?.regenerateCss()
    this.app.workspace.trigger("fns:settings-change")
    this.settingTab?.refresh()
  }

  async reloadUiProfile(initial = false, force = false) {
    try {
      await this.uiProfile.load(this.app.vault.adapter, this.uiProfilePath, this.settings, initial, force)
      if (!initial) this.refreshProfileUi()
    } catch (error) {
      dumpError("Cannot load fns-ui.json", error)
      showSyncNotice(tr("无法加载统一界面，请检查 fns-ui.json。", "Could not load fns-ui.json."), 5000, { tone: "error" })
    }
  }

  async saveUiProfile(enabled?: boolean) {
    await this.uiProfile.save(this.app.vault.adapter, this.uiProfilePath, this.settings, () => {
      if (this.settings.configSyncEnabled) {
        void this.configManager?.handleRawEvent(this.uiProfilePath, true).catch(error => dumpError("UI sync failed", error))
      }
    }, enabled)
    if (enabled !== undefined) this.refreshProfileUi()
  }

  async loadSettings() {
    const data = await this.loadData() as LegacySettings | null
    this.rememberDisplay(data)
    this.settings = Object.assign({}, DEFAULT_SETTINGS, data, {
      sharedPaths: Array.isArray(data?.sharedPaths) ? [...data.sharedPaths] : [...DEFAULT_SETTINGS.sharedPaths],
      largeFileNoticeShown: Array.isArray(data?.largeFileNoticeShown) ? [...data.largeFileNoticeShown] : [...DEFAULT_SETTINGS.largeFileNoticeShown],
      statusBarIcons: normalizeStatusBarIcons(data?.statusBarIcons, data?.showConcurrencyIndicator),
      floatingButtons: normalizeFloatingButtons(data?.floatingButtons),
    })

    let hasMigration = false

    // 同步控制页设置从独立配置文件读取（不存在时回退到 data.json 旧字段并迁移落盘）
    // Load Sync Control settings from the standalone file (fallback to legacy data.json fields and migrate)
    const fileRules = await this.readSyncRulesFile()
    const hasRulesFile = fileRules !== null
    if (fileRules) {
      for (const [key, value] of Object.entries(fileRules.fields)) {
        (this.settings as unknown as Record<string, unknown>)[key] = value
      }
      if (fileRules.version < SYNC_RULES_FILE_VERSION || fileRules.schemaVersion !== SYNC_RULES_FILE_VERSION ||
          Object.keys(fileRules.fields).length < SYNC_CONTROL_KEYS.length) {
        hasMigration = true
      }
    } else {
      hasMigration = true
    }
    const hasLegacySyncControlFields = !!data &&
      SYNC_CONTROL_KEYS.some(key => data[key] !== undefined)
    if (hasRulesFile && hasLegacySyncControlFields) {
      hasMigration = true
    }

    // 注意加载顺序：先 vault，再 api/token。getMetadata 的历史键迁移会用到 this.settings.vault
    // （远端库名）来回溯旧键，因此必须先把 vault 装载好，否则 token 的迁移兜底拿不到远端库名。

    // 1. 处理 Vault (LocalStorage 缓存 > data.json 兜底)
    const vault = await loadVault(this.app, this, data?.vault);
    this.settings.vault = vault || this.app.vault.getName();

    // 2. 处理 API URL (LocalStorage 缓存 > data.json 兜底)
    const localApi = await loadApiUrl(this.app, this);
    const localToken = await loadApiToken(this.app, this);
    if (data?.apiToken && !(localApi && localToken)) {
      this.importedConnection = { api: data.api || localApi, vault: this.settings.vault };
    }
    const api = this.importedConnection ? "" : localApi || data?.api || "";
    this.settings.api = api;
    this.runtimeConfig.update(api || "");

    // Never authenticate with a token recovered only from the shared vault.
    const apiToken = this.importedConnection || !localApi ? "" : localToken;
    this.settings.apiToken = apiToken;

    // 4. 处理自动重定向设置 (LocalStorage > data.json)
    const autoRedirect = await loadAutoRedirect(this.app, this, data?.autoRedirectEnabled);
    this.settings.autoRedirectEnabled = autoRedirect;

    // 4.1 处理 WS 前探测设置 (LocalStorage > data.json)
    const wsPreProbe = await loadWsPreProbe(this.app, this, data?.wsPreProbeEnabled);
    this.settings.wsPreProbeEnabled = wsPreProbe;

    // 触发一次保存的场景：
    // - data.json 仍留有需迁出的旧字段（autoRedirect/wsPreProbe 仍走 LocalStorage，不再写 data.json）
    // - 连接配置已在内存/LocalStorage 但 data.json 尚未持久兜底（首次升级到「data.json 混淆兜底 + LocalStorage 缓存」双写）
    const dataMissingConn =
      (!!this.settings.apiToken && data?.apiToken !== obfuscateToken(this.app, this.settings.apiToken)) ||
      (!!this.settings.api && data?.api !== this.settings.api) ||
      (!!this.settings.vault && data?.vault !== this.settings.vault);
    if (data && (data.autoRedirectEnabled !== undefined || data.wsPreProbeEnabled !== undefined)) {
      hasMigration = true;
    }
    if (dataMissingConn) {
      hasMigration = true;
    }

    // 数据迁移与清理：统一规则格式为 JSON

    // 1. 处理同步排除文件夹 (syncExcludeFolders)
    const pluginSelfDir = getPluginDir(this);
    const internalExcludes = this.localStorageManager.getInternalExcludes();
    const folderRules = parseRules(this.settings.syncExcludeFolders)
    const initialFolderRulesStr = this.settings.syncExcludeFolders;

    // 迁移：如果 data.json 中包含插件目录规则，则移动到 LocalStorage
    if (!hasRulesFile && data && data.syncExcludeFolders) {
      const rawRules = parseRules(data.syncExcludeFolders);
      const toMove = rawRules.filter(r => isPathOrSubPathMatch(r.pattern, pluginSelfDir));
      if (toMove.length > 0) {
        toMove.forEach(rule => {
          if (!internalExcludes.some(ir => ir.pattern === rule.pattern)) {
            internalExcludes.push(rule);
          }
        });
        this.localStorageManager.setInternalExcludes(internalExcludes);
        hasMigration = true;
      }
    }

    // 迁移旧版配置排除 (configExclude)
    if (!hasRulesFile && data && data.configExclude) {
      const oldConfigRules = parseRules(data.configExclude)
      oldConfigRules.forEach(oldRule => {
        if (!folderRules.some(r => r.pattern === oldRule.pattern)) {
          folderRules.push(oldRule)
        }
      })
      delete (this.settings as PluginSettings & { configExclude?: unknown }).configExclude
      hasMigration = true
    }

    // 仅在首次安装（无旧数据）时自动添加插件自身目录及核心配置排除
    // Automatically add this plugin's own directory and core config exclusions only during clean install (no legacy data)
    if (!data) {
      const defaultExcludes = [
        `${pluginSelfDir}/data.json`,
        `${pluginSelfDir}/configHashMap.json`,
        `${pluginSelfDir}/fileHashMap.json`,
        `${pluginSelfDir}/folderSnapshot.json`,
        ...defaultExclusions(this.app.vault.configDir),
      ];
      defaultExcludes.forEach(pattern => {
        if (!folderRules.some(r => r.pattern === pattern)) {
          folderRules.push({ pattern: pattern, caseSensitive: false });
        }
      });
    }

    // 确保运行时始终包含内部排除规则，并计算最终规则字符串
    const externalRules = folderRules.filter(r => !isPathOrSubPathMatch(r.pattern, pluginSelfDir));
    const mergedRules = [...externalRules, ...internalExcludes];
    const finalExternalRulesStr = stringifyRules(externalRules);
    const finalFolderRulesStr = stringifyRules(mergedRules);

    // 变更检测：仅当持久化部分的 externalRules 发生变化或需要格式迁移时才写回配置；
    // 运行时合并进内存的 internalExcludes（保存在 LocalStorage）不得误判为迁移，
    // 否则每次启动都会触发 saveSettings() → smartSync.invalidate()，导致热启动基线被清空并退化为全量扫描。
    const needsFolderFormatMigration = initialFolderRulesStr && !initialFolderRulesStr.startsWith("[");
    this.settings.syncExcludeFolders = finalFolderRulesStr;
    if (finalExternalRulesStr !== initialFolderRulesStr || needsFolderFormatMigration) {
      hasMigration = true;
    }

    // 2. 处理同步白名单 (syncExcludeWhitelist)
    const whitelistRules = parseRules(this.settings.syncExcludeWhitelist)
    const initialWhitelistStr = this.settings.syncExcludeWhitelist;

    // 迁移旧版白名单 (configExcludeWhitelist)
    if (!hasRulesFile && data && data.configExcludeWhitelist) {
      const oldWhitelistRules = parseRules(data.configExcludeWhitelist)
      oldWhitelistRules.forEach(oldRule => {
        if (!whitelistRules.some(r => r.pattern === oldRule.pattern)) {
          whitelistRules.push(oldRule)
        }
      })
      delete (this.settings as PluginSettings & { configExcludeWhitelist?: unknown }).configExcludeWhitelist
      hasMigration = true
    }

    const finalWhitelistStr = stringifyRules(whitelistRules);
    const needsWhitelistFormatMigration = initialWhitelistStr && !initialWhitelistStr.startsWith("[");
    if (finalWhitelistStr !== initialWhitelistStr || needsWhitelistFormatMigration) {
      this.settings.syncExcludeWhitelist = finalWhitelistStr;
      hasMigration = true;
    }

    // 3. 处理扩展名排除 (syncExcludeExtensions) - 确保格式统一
    const initialExtStr = this.settings.syncExcludeExtensions;
    if (initialExtStr && !initialExtStr.startsWith("[")) {
      const extRules = parseRules(initialExtStr)
      this.settings.syncExcludeExtensions = stringifyRules(extRules)
      hasMigration = true
    }

    // 4. 迁移旧版通知设置 (showSyncNotice)
    if (data && data.showSyncNotice !== undefined) {
      if (data.isShowNotice === undefined) {
        this.settings.isShowNotice = data.showSyncNotice
      }
      delete (this.settings as PluginSettings & { showSyncNotice?: unknown }).showSyncNotice
      hasMigration = true
    }

    // 5. 处理日志设置迁移 (Migration for log setting)
    if (data && typeof data.logEnabled === "boolean") {
      this.settings.logEnabled = data.logEnabled ? "console" : "off"
      hasMigration = true
    }

    await this.reloadUiProfile(true)
    if (this.setupHold) this.settings.manualSyncEnabled = true;
    if (this.importedConnection) {
      this.importedSavedConfigSync = this.settings.configSyncEnabled;
      this.settings.manualSyncEnabled = true;
      this.settings.configSyncEnabled = false;
      return;
    }
    if (hasMigration) {
      await this.saveSettings()
    }
  }

  private updateAttachmentPolicy() {
    const previous = this.attachmentPolicy
    const { cloudPreviewEnabled, cloudPreviewTypeRestricted, binarySyncLimitEnabled, attachmentSyncLimit } = this.settings
    this.attachmentPolicy = { cloudPreviewEnabled, cloudPreviewTypeRestricted, binarySyncLimitEnabled, attachmentSyncLimit }
    if (!previous) return
    const expanded = (previous.cloudPreviewEnabled && (!cloudPreviewEnabled ||
        (!previous.cloudPreviewTypeRestricted && cloudPreviewTypeRestricted))) ||
      (previous.binarySyncLimitEnabled && (!binarySyncLimitEnabled || attachmentSyncLimit > previous.attachmentSyncLimit))
    if (expanded) {
      this.localStorageManager.setMetadata("lastFileSyncTime", 0)
      this.smartSync.invalidate()
    }
  }

  async onExternalSettingsChange() {
    if (this.isUnloaded || this.waitingForDevice || this.acceptingDevice) return
    if (this.applyingExternalSettings) {
      this.externalSettingsDirty = true
      return
    }
    this.applyingExternalSettings = true
    try {
      do {
        this.externalSettingsDirty = false
        if (this.isUnloaded || this.waitingForDevice || this.acceptingDevice) return
        dump("onExternalSettingsChange")
        // 仅重载设置（若发生格式迁移 loadSettings 会按需落盘），不再无条件回写 data.json 避免死循环
        // Reload only (loadSettings persists only when migration is needed); avoid unconditional rewrite loops
        const previous = this.settings
        await this.loadSettings()
        await this.syncOutbox?.prepareMobile?.()
        if (this.isUnloaded) return
        this.updateAttachmentPolicy()
        if (this.importedConnection) {
          // Keep the pending-verification guard active while the imported device awaits acceptance.
          // 导入设备等待确认期间保持重入/导入守卫生效。
          this.waitingForDevice = true;
          this.websocket.unRegister();
          this.registerDeviceVerification();
          this.openDeviceVerification();
          break;
        } else {
          const connectionChanged = previous.api !== this.settings.api || previous.vault !== this.settings.vault ||
            previous.apiToken !== this.settings.apiToken
          const controlsChanged = SYNC_CONTROL_KEYS.some(key => previous[key] !== this.settings[key])
          if (connectionChanged) {
            // Cancel any round still bound to the old destination before clearing its state,
            // then reset the remote scope exactly once before reloading services.
            // 先取消仍绑定旧目标的同步轮次，再在重载服务前清空一次远端范围。
            if (this.syncState.activeSyncContext) cancelSync(this, true, true, "scope")
            resetRemoteSyncState(this)
          }
          if (connectionChanged || controlsChanged || previous.cloudPreviewEnabled !== this.settings.cloudPreviewEnabled ||
              previous.cloudPreviewTypeRestricted !== this.settings.cloudPreviewTypeRestricted) {
            this.smartSync.invalidateIfPolicyChanged()
            this.reloadServices(true, connectionChanged ? "api" : "configSyncEnabled")
            if (previous.offlineSyncStrategy !== this.settings.offlineSyncStrategy) this.websocket?.sendClientInfo()
            this.app.workspace.trigger("fns:settings-change")
          }
        }
        setLogEnabled(this.settings.logEnabled || "off")
        this.applyMobileToastTop()
        this.menuManager?.refreshStatusBarIcons()
      } while (this.externalSettingsDirty)
    } finally {
      this.applyingExternalSettings = false
      this.externalSettingsDirty = false
    }
  }

  /**
   * 读取独立同步控制配置文件
   * Read the standalone Sync Control config file
   */
  async readSyncRulesFile(): Promise<{
    version: number;
    schemaVersion: number;
    fields: Partial<Record<SyncControlKey, string | number | boolean>>;
  } | null> {
    const path = getSyncRulesFilePath(this)
    try {
      const adapter = this.app.vault.adapter
      if (!(await adapter.exists(path))) return null
      const raw = await adapter.read(path)
      return parseSyncRulesFileContent(raw)
    } catch (e) {
      dumpError("Failed to read sync rules file:", e)
      return null
    }
  }

  /**
   * 将当前同步控制页设置写入独立配置文件
   * Write current Sync Control settings to the standalone config file
   * @returns 是否有实际变化 / Whether the file content changed
   * @throws 当读取或写入异常失败时抛出，由调用方保留 data.json 兜底并报错
   */
  private async writeSyncRulesFile(externalFolderRules: ReturnType<typeof parseRules>): Promise<"changed" | "unchanged"> {
    const path = getSyncRulesFilePath(this)
    const payload = buildSyncRulesFilePayload(this.settings, externalFolderRules)
    const content = JSON.stringify(payload, null, 2) + "\n"
    let current: string | null = null
    try {
      const adapter = this.app.vault.adapter
      if (await adapter.exists(path)) current = await adapter.read(path)
    } catch (e) {
      dumpError("Failed to read sync rules file:", e)
      throw e
    }
    if (current === content) return "unchanged"
    try {
      await this.app.vault.adapter.write(path, content)
    } catch (e) {
      dumpError("Failed to write sync rules file:", e)
      throw e
    }
    return "changed"
  }

  /**
   * 规则文件变化（本地编辑或远端配置同步）后重新载入运行时设置
   * Reload runtime settings after the rules file changes (local edit or remote config sync)
   */
  async reloadSyncRulesFromFile(): Promise<void> {
    const fileRules = await this.readSyncRulesFile()
    if (!fileRules) return
    const pluginSelfDir = getPluginDir(this)
    const internalRules = this.localStorageManager.getInternalExcludes()
    let changed = false
    let reloadKey = ""
    for (const [key, value] of Object.entries(fileRules.fields)) {
      if (key === "manualSyncEnabled" && this.setupHold) continue;
      if (key === "syncExcludeFolders") {
        const externalRules = parseRules(String(value))
          .filter(r => !isPathOrSubPathMatch(r.pattern, pluginSelfDir))
        const folders = stringifyRules([...externalRules, ...internalRules])
        if (this.settings.syncExcludeFolders !== folders) {
          this.settings.syncExcludeFolders = folders
          changed = true
        }
        continue
      }
      if (key === "configSyncOtherDirs") {
        const dirs = stringifyRules(parseRules(String(value)))
        if (this.settings.configSyncOtherDirs !== dirs) {
          this.settings.configSyncOtherDirs = dirs
          changed = true
          reloadKey = "configSyncOtherDirs"
        }
        continue
      }
      const current = (this.settings as unknown as Record<string, unknown>)[key]
      if (current !== value) {
        (this.settings as unknown as Record<string, unknown>)[key] = value
        changed = true
        if (key === "configSyncEnabled") reloadKey = "configSyncEnabled"
        else if (key === "syncEnabled" && !reloadKey) reloadKey = "syncEnabled"
        else if (key === "offlineSyncStrategy" && !reloadKey) reloadKey = "offlineSyncStrategy"
      }
    }
    if (!changed) return
    this.updateAttachmentPolicy()
    this.smartSync.invalidate()
    this.fileHashManager?.cleanupExcludedHashes()
    this.configHashManager?.cleanupExcludedHashes()
    this.reloadServices(true, reloadKey)
    if (reloadKey === "offlineSyncStrategy") this.websocket?.sendClientInfo()
    this.app.workspace.trigger("fns:settings-change")
    dump("Sync control settings reloaded from rules file")
  }

  async setDeveloperLogOutput(value: boolean) {
    this.settings.developerLogOutput = value
    SyncLogManager.getInstance().refreshViews()
    await this.saveSettings()
  }

  private storedDisplay?: Record<string, unknown>
  private rememberDisplay(data: { statusBarIcons?: unknown; floatingButtons?: unknown; showConcurrencyIndicator?: unknown } | null) {
    this.storedDisplay = data ? { statusBarIcons: data.statusBarIcons, floatingButtons: data.floatingButtons,
      showConcurrencyIndicator: data.showConcurrencyIndicator } : undefined
  }

  private async persistLocalSettings(data: Record<string, unknown>) {
    await this.saveData(data)
    this.rememberDisplay(data)
  }

  private localWrites = Promise.resolve()
  private writeLocalSettings(task: () => Promise<void>) {
    const result = this.localWrites.then(task)
    this.localWrites = result.catch(() => {})
    return result
  }

  async saveSettings(options?: { clearEmptyToken?: boolean; clearEmptyApi?: boolean; clearEmptyVault?: boolean }) {
    this.updateAttachmentPolicy()
    this.smartSync.invalidateIfPolicyChanged()
    if (this.settings.api && this.settings.apiToken) {
      this.settings.api = this.settings.api.replace(/\/+$/, "") // 去除尾部斜杠
    }
    this.fileHashManager?.cleanupExcludedHashes()
    this.configHashManager?.cleanupExcludedHashes()
    // 文件夹暂未实现 cleanupExcludedHashes，但 FolderHashManager 初始化时会自动过滤

    // 拆分规则：将匹配插件自身目录的规则存入 LocalStorage，其余存入 data.json
    const pluginSelfDir = getPluginDir(this);
    const allRules = parseRules(this.settings.syncExcludeFolders);
    const internalRules = allRules.filter(r => isPathOrSubPathMatch(r.pattern, pluginSelfDir));
    const externalRules = allRules.filter(r => !isPathOrSubPathMatch(r.pattern, pluginSelfDir));

    this.localStorageManager.setInternalExcludes(internalRules);

    // 同步控制页设置全部存入 fns-sync-rules.json（随配置同步）。
    // 若规则文件写入失败，必须保留 data.json 兜底字段并向用户报错，避免静默丢失设置。
    // All Sync Control settings live in fns-sync-rules.json (synced by config sync). If writing
    // the rules file fails, keep the data.json fallback fields and report an error instead of
    // silently dropping user settings.
    let rulesFileSaveFailed = false;
    let rulesFileChanged = false;
    try {
      rulesFileChanged = (await this.writeSyncRulesFile(externalRules)) === "changed";
    } catch (error) {
      rulesFileSaveFailed = true;
      dumpError("Failed to write sync rules file; retaining data.json fallback:", error);
      showSyncNotice(
        tr("保存同步设置失败，已保留本地兜底。请检查存储权限。", "Could not save sync settings. A local fallback was kept. Check storage permissions."),
        4000,
        { tone: "error" },
      );
    }
    if (rulesFileChanged && this.settings.configSyncEnabled) {
      void this.configManager?.handleRawEvent(getSyncRulesFilePath(this), true).catch(err => {
        dumpError("Failed to notify sync rules file change:", err);
      });
    }

    // autoRedirectEnabled / wsPreProbeEnabled 仍只走 LocalStorage，不入 data.json
    const {
      apiToken, api, vault, autoRedirectEnabled, wsPreProbeEnabled,
      ...restSettings
    } = this.settings;

    // --- 连接配置持久化：LocalStorage(缓存) + data.json(持久兜底) 双写 ---
    // iOS 上 Obsidian 的 LocalStorage 是 webview 存储，系统在存储压力下会清掉；连接配置若只存这里，
    // 被清后 api/token/vault 同时消失且无处恢复 → 手机端「配好、用一阵、同步设置全丢、无法同步」。
    // 因此同时把连接配置写进 data.json（随库文件持久、不被 iOS 清、可跨设备），token 以混淆形式落盘（不明文）。
    // 空值兜底：saveSettings 会被 onExternalSettingsChange 及每次无关开关触发，一旦此刻内存值因偶发读空为空，
    // 沿用存储中已有的非空值，绝不用空覆盖好值（重置按钮走独立备份/恢复流程，不受影响）。
    const storedTokenEnc = (this.localStorageManager.getMetadata("apiToken") as string) || "";
    const storedApi = (this.localStorageManager.getMetadata("apiUrl") as string) || "";
    const storedVault = (this.localStorageManager.getMetadata("vault") as string) || "";

    // 1) 写 LocalStorage 缓存（内存值为空且存储已有非空值时跳过；显式清空除外）
    // Write LocalStorage cache; skip empty over existing values unless an explicit clear is requested.
    const clearEmptyToken = options?.clearEmptyToken === true && !apiToken;
    const clearEmptyApi = options?.clearEmptyApi === true && !api;
    const clearEmptyVault = options?.clearEmptyVault === true && !vault;
    if (apiToken || !storedTokenEnc || clearEmptyToken) {
      await saveApiToken(this.app, this, apiToken || "");
    }
    if (api || !storedApi || clearEmptyApi) {
      await saveApiUrl(this.app, this, api || "");
    }
    if (vault || !storedVault || clearEmptyVault) {
      await saveVault(this.app, this, vault || "");
    }
    await saveAutoRedirect(this.app, this, autoRedirectEnabled || false);
    await saveWsPreProbe(this.app, this, wsPreProbeEnabled !== false);

    // 2) 计算 data.json 兜底值：优先用内存有效值，否则沿用 LocalStorage 里已有的（token 存混淆串）
    //    显式清空的字段写空值，未提供且内存为空时才沿用存储兜底。
    // Explicit clears persist empty; otherwise missing in-memory values keep the stored fallback.
    const persistTokenEnc = apiToken ? obfuscateToken(this.app, apiToken) : (clearEmptyToken ? "" : storedTokenEnc);
    const persistApi = api || (clearEmptyApi ? "" : storedApi);
    const persistVault = vault || (clearEmptyVault ? "" : storedVault);

    const settingsToSave: Record<string, unknown> = {
      ...restSettings,
      ...this.uiProfile.localSettings,
      apiToken: persistTokenEnc,
      api: persistApi,
      vault: persistVault,
    };
    // 规则文件写入失败时保留 data.json 中的同步控制字段作为兜底，成功时继续从 data.json 移除。
    // Keep Sync Control fields in data.json when the rules file write failed; remove them on success.
    if (!rulesFileSaveFailed) {
      for (const key of SYNC_CONTROL_KEYS) delete settingsToSave[key];
    }

    await this.writeLocalSettings(async () => {
      if (this.storedDisplay) keepDisplayCompatibility(this.storedDisplay, settingsToSave)
      await this.persistLocalSettings(settingsToSave)
    })
    if (this.uiProfile.enabled) {
      try {
        await this.saveUiProfile()
      } catch (error) {
        dumpError("UI profile write failed", error)
        showSyncNotice(tr("统一界面未保存，请检查配置文件。", "Shared display settings were not saved."), 5000, { tone: "error" })
        await this.reloadUiProfile(false, true)
      }
    }
  }

  async saveAndReloadServices(setItem: string = "", beforeReload?: () => void) {
    // 先取消，避免保存期间又开启开关而掩盖已跳过的明细。
    // Cancel before saving so a quick re-enable cannot hide skipped details.
    if (setItem === "syncEnabled" || setItem === "configSyncEnabled") cancelDisabledRound(this);
    await this.saveSettings()
    // Destination changes use this hook to clear stale remote state after a durable save
    // and before services reconnect.
    // 目标变更通过此钩子在落盘成功后、服务重连前清理旧远端状态。
    beforeReload?.()
    await this.syncOutbox?.prepareMobile?.()
    this.reloadServices(true, setItem)
  }

  /**
   * Cancel an active sync round (including directional rounds) before a destination reset
   * clears its stale watermarks, hashes and pending queues.
   * 目标重置清空旧水位线、哈希与待确认队列前，取消活跃同步轮次（含单向轮次）。
   */
  cancelActiveSyncRoundForDestinationChange() {
    if (this.syncState?.direction || this.syncState?.activeSyncContext) {
      cancelSync(this, true, true, "scope")
    }
  }

  reloadServices(forceRegister: boolean = true, setItem: string = "") {
    if (this.isUnloaded || this.waitingForDevice) return;
    const generation = this.serviceGeneration = (this.serviceGeneration ?? 0) + 1;
    // 规则文件的变更直接走这里。 / Rule-file changes enter here directly.
    if (this.syncState.activeSyncContext) {
      if (this.wsSettingChange) {
        // A destination reset must cancel the old active round even when sync domains stay enabled.
        // 目标重置即使同步域仍开启，也必须取消旧的活跃轮次。
        cancelSync(this, true, true, "scope");
      } else {
        cancelDisabledRound(this);
      }
    }

    if (setItem === "api" || !this.runApi) {
      this.runtimeConfig.update(this.settings.api || "");
    }

    // 运行期开启配置同步或修改自定义配置目录时，懒初始化哈希表、文件状态与隐藏目录监听
    // Lazily initialize config hash/state and hidden-dir watchers when config sync is enabled at runtime
    if (this.settings.configSyncEnabled && (setItem === "configSyncEnabled" || setItem === "configSyncOtherDirs")) {
      this.eventManager?.watchCustomHiddenDirs();
      void (async () => {
        if (this.configHashManager && !this.configHashManager.isReady()) {
          await this.configHashManager.initialize();
        }
        await this.configManager?.ensureInitialized();
      })().catch(error => {
        dumpError("Fast Note Sync: Failed to initialize config sync at runtime", error);
      });
    }

    if (forceRegister && this.settings.api && this.settings.apiToken) {
      const shouldResetConnection = this.wsSettingChange;
      if (shouldResetConnection) {
        this.eventManager?.clearPendingEvents();
        this.configManager?.clearPendingChanges();
        cleanupConfigReloadTimer();
        clearAllNoteAckWatchdogs(this);
        clearAllFileAckWatchdogs(this);
        clearAllConfigAckWatchdogs(this);
        clearPendingFolderRenames(this);
        this.clearIgnoredTracking();
        this.lastSyncMtime.clear();
        this.lastSyncPathDeleted.clear();
        this.lastSyncPathRenamed.clear();
        resetFileDownloadSessions(this);
      }

      const runRegister = () => {
        if (this.isUnloaded || generation !== this.serviceGeneration) return;

        if (this.wsSettingChange) {
          this.websocket?.unRegister();
          this.wsSettingChange = false;
        }

        if (this.websocket?.isRegister) {
          void this.websocket?.register();
        }

        if (this.syncTimer) {
          window.clearTimeout(this.syncTimer);
          this.syncTimer = null;
        }
        // 用于首次同步测试
        if (this.isFirstSync && this.websocket?.isAuth) {
          this.syncTimer = window.setTimeout(() => {
            this.syncTimer = null;
            if (this.isUnloaded) return;
            if (setItem == "syncEnabled" && this.settings.syncEnabled) {
              void handleSync(this, false, "note");
            } else if (setItem == "configSyncEnabled" && this.settings.configSyncEnabled) {
              void (async () => {
                if (this.configHashManager && !this.configHashManager.isReady()) {
                  await this.configHashManager.initialize();
                }
                await this.configManager?.ensureInitialized();
                if (!this.isUnloaded) {
                  await handleSync(this, false, "config");
                }
              })().catch(error => {
                dumpError("Fast Note Sync: Deferred config sync trigger failed", error);
              });
            }
          }, 2000);
        }
      };

      const needProbe = this.settings.autoRedirectEnabled || this.settings.wsPreProbeEnabled;
      if (needProbe) {
        // 1. 前置探测跳转，更新 runApi (后台异步执行)
        this.api?.probeApiRedirect().then(() => {
          if (!this.isUnloaded && generation === this.serviceGeneration) {
            runRegister();
          }
        }).catch(e => {
          dumpError("Fast Note Sync: Background API probe failed", e);
        });
      } else {
        runRegister();
      }
    } else {
      if (this.syncTimer) {
        window.clearTimeout(this.syncTimer);
        this.syncTimer = null;
      }
      this.websocket?.unRegister();
      this.eventManager?.clearPendingEvents();
      this.configManager?.clearPendingChanges();
      cleanupConfigReloadTimer();
      clearAllNoteAckWatchdogs(this);
      clearAllFileAckWatchdogs(this);
      clearAllConfigAckWatchdogs(this);
      clearPendingFolderRenames(this);
      this.clearIgnoredTracking();
      this.lastSyncMtime.clear();
      this.lastSyncPathDeleted.clear();
      this.lastSyncPathRenamed.clear();
      resetFileDownloadSessions(this);
      this.updateStatusBar("");
    }

    setLogEnabled(this.settings.logEnabled || "off");
  }

  /**
   * 获取命令当前的快捷键字符串 (Linkage with system hotkeys)
   */
  getCommandHotkey(commandId: string): string {
    const fullId = `${this.manifest.id}:${commandId}`;
    const hotkeyManager = (this.app as unknown as { hotkeyManager?: { getHotkeys(id: string): { modifiers: string[]; key: string }[]; getDefaultHotkeys(id: string): { modifiers: string[]; key: string }[] } }).hotkeyManager;
    let hotkeys = hotkeyManager?.getHotkeys(fullId);

    // 如果没有自定义热键，尝试获取默认热键
    if (!hotkeys || hotkeys.length === 0) {
      hotkeys = hotkeyManager?.getDefaultHotkeys(fullId);
    }

    if (hotkeys && hotkeys.length > 0) {
      const { modifiers, key } = hotkeys[0];
      const parts = [...modifiers];
      if (key) parts.push(key.toUpperCase());
      return parts.join("+");
    }
    return "";
  }

  /**
   * 设置命令的快捷键 (Linkage with system hotkeys)
   */
  async setCommandHotkey(commandId: string, shortcutStr: string) {
    const fullId = `${this.manifest.id}:${commandId}`;
    const parts = shortcutStr.split("+");
    const modifiers = parts.filter(p => ["Mod", "Ctrl", "Alt", "Shift", "Meta"].includes(p));
    const key = parts.find(p => !["Mod", "Ctrl", "Alt", "Shift", "Meta"].includes(p));

    const hotkey = { modifiers, key: key || "" };
    const hotkeyManager = (this.app as unknown as { hotkeyManager?: { setHotkeys(id: string, hotkeys: { modifiers: string[]; key: string }[]): Promise<void> } }).hotkeyManager;
    await hotkeyManager?.setHotkeys(fullId, [hotkey]);
  }

  /**
   * 更新运行时 API 地址
   * 当检测到 301/302 重定向时调用
   * @param newBaseUrl 新的基准地址（http/https）
   */
  updateRuntimeApi(newBaseUrl: string) {
    const cleanUrl = newBaseUrl.trim().replace(/\/+$/, "");
    if (this.runApi === cleanUrl) return;

    dump(`Updating runtime API due to redirect: ${this.runApi} -> ${cleanUrl}`);
    this.runtimeConfig.update(cleanUrl);
  }

  async openDashboard() {
    const workspace = this.app.workspace;
    const existing = workspace.getLeavesOfType(DASHBOARD);
    let leaf = existing.find(candidate => candidate.getRoot() === workspace.rootSplit);
    if (!leaf) {
      leaf = workspace.getLeaf("tab");
      await leaf.setViewState({ type: DASHBOARD, active: true });
    }
    // 移动端从侧栏日志视图切回时先收起侧栏，确保主视图可见 / Collapse mobile sidebars so the main dashboard view is visible
    const isMobile = (this.app as unknown as { isMobile?: boolean }).isMobile ?? Platform.isMobile;
    if (isMobile) workspace.rightSplit?.collapse();
    await workspace.revealLeaf(leaf);
    if (isMobile) {
      workspace.leftSplit?.collapse();
      workspace.rightSplit?.collapse();
    }
    for (const old of workspace.getLeavesOfType(DASHBOARD)) {
      if (old.getRoot() === workspace.leftSplit || old.getRoot() === workspace.rightSplit) old.detach();
    }
  }

  async activateLogView(onlyFailed?: boolean, filters?: LogFilterRequest) {
    const { workspace } = this.app;
    const rightSplit = workspace.rightSplit;
    const leaves = workspace.getLeavesOfType(SYNC_LOG_VIEW_TYPE);
    const forceOpen = !!onlyFailed || !!filters;

    if (forceOpen) {
      const request = onlyFailed ? {...filters, onlyFailed:true} : filters!;
      SyncLogManager.getInstance().requestLogFilterRequest(request);
      workspace.trigger("fns:log-view-set-filters",request);
    }

    if (leaves.length > 0) {
      const leaf = leaves[0];
      // 检查当前日志面板是否处于完全可见状态：1. 右侧边栏未折叠 2. 日志视图的容器元素在 DOM 中是显示状态
      // Check if the current log panel is fully visible: 1. Right sidebar is not collapsed 2. The log view's container element is shown in the DOM
      const isVisible = !rightSplit?.collapsed && leaf.view.containerEl.isShown();

      if (isVisible && !forceOpen) {
        // 如果已经显示且处于活动状态，则折叠右侧栏以“隐藏”它，避免销毁视图保留 React 状态
        // If already visible and active, collapse the right sidebar to "hide" it, keeping React state without destroying the view
        rightSplit?.collapse();
      } else {
        // 如果被遮挡或右侧栏已折叠，则重新激活并展开右侧栏
        // If hidden by other tabs or the right sidebar is collapsed, reveal it and expand right sidebar
        void workspace.revealLeaf(leaf);
        rightSplit?.expand();
      }
    } else {
      // 否则创建新的叶子节点，设置视图状态，并展开右侧栏
      // Otherwise, create a new leaf, set view state, and expand the right sidebar
      const leaf = workspace.getRightLeaf(false);
      await leaf?.setViewState({ type: SYNC_LOG_VIEW_TYPE, active: true });
      if (leaf) {
        void workspace.revealLeaf(leaf);
        rightSplit?.expand();
      }
    }
  }

  async activateRecycleBinView() {
    new RecycleBinModal(this.app, this).open();
  }

  activateSettings() {
    const appWithInternal = this.app as AppWithInternal;
    if (appWithInternal.setting) {
      appWithInternal.setting.open();
      appWithInternal.setting.openTabById(this.manifest.id);
    }
  }

}
