import { moment, Platform, normalizePath, TFolder } from "obsidian";

import { confirmUploadPrefix, failWindowDownload, handleFileChunkDownload, BINARY_PREFIX_FILE_SYNC, clearUploadQueue, clearAllFileAckWatchdogs, receiveFileUploadSessionNotFound, resetFileDownloadSessions, acceptFileClientOpError, fileRename } from "./operator_file";
import { clearAllNoteAckWatchdogs, clearRenameConflictSourceByNewPath, registerRenameConflictSource, acceptNoteClientOpError, noteRename } from "./operator_note";
import { clearEmptyNoteProbes, releaseEmptyNoteProbe, markEmptyNoteAutoFill } from "./empty_note_probe";
import { cancelConfigWrite, clearAllConfigAckWatchdogs, clearConfigDeleteAck, acceptConfigClientOpError } from "./operator_config";
import { clearPendingFolderRenames, clearPendingFolderRenamePath, clearPendingFolderDeletePath, getPendingFolderRenameOrigin, acceptFolderClientOpError, folderModify, folderRename, folderDeleteByPath, ensureFolderCommitted, notifyFolderCommitSettled } from "./operator_folder";
import { dump, dumpError, hashContent, hashContentAsync, addRandomParam, showSyncNotice, safeStringify, conflictDirectory, conflictScope, ensureConflictDirectory, conflictBackupStem, isPathExcluded, isFolderSyncPathExcluded, configIsPathExcluded, clearNotifiedSyncFailures } from "../utils/helpers";
import { enSendDTOToProtobuf, deReceivePacket } from "../../pb/protobuf_mapper";
import { cancelSync, consumeQueuedManualSync, handleSync, receiveOperators, startupSync, startupFullSync, startupInventorySync, settleAllBatchSendSessionsOnClose, resetStalledSyncState } from "./operator";
import { SyncLogManager } from "./sync_log_manager";
import * as WSAction from "./websocket_action";
import { WebSocketClient } from "./websocket_client";
import {
  CLIENT_VERSION_TOO_OLD_CODE,
  CLIENT_VERSION_TOO_OLD_CLOSE_CODE,
  CLIENT_VERSION_TOO_OLD_CLOSE_REASON,
  NOTE_CONFLICT_CODE,
  SYNC_CONFLICT_CODE,
  REVISION_ABSENT,
  parseServerCapabilities,
  parseVersionGateError,
  checkServerVersionRequirement,
  parseConflictPayload,
  classifyConflict,
  handleResourceHeadsAck,
  clearPendingResourceHeads,
  clearAllCachedRevisions,
  getCachedRevision,
  setCachedRevision,
  deleteCachedRevision,
  recordTombstoneRevision,
  isLiveRevision,
  isTombstoneRevision,
  beginPendingDeleteTrack,
  clearPendingDeleteTracks,
  countPendingDescendantDeletes,
  hadRecentDescendantDelete,
  notifyPendingDeleteSettled,
  waitForDescendantDeletesSettled,
  type ResourceKind,
  type ConflictCause,
  type ConflictSnapshot,
  type VersionBlockedState,
} from "./vnext_protocol";
import { CLIENT_TYPE } from "../utils/types";
import { VersionBlockedModal } from "../../views/version-blocked-modal";
import type FastSync from "../../main";
import { $, logMessageLabel } from "../../i18n/lang";


// 冲突相关错误码
const ERROR_SYNC_CONFLICT = SYNC_CONFLICT_CODE;
const MAX_FOLDER_PARENT_HEAL_ATTEMPTS = 2;
const MAX_FOLDER_NOT_EMPTY_HEAL_ATTEMPTS = 4;
const MAX_RENAME_HEAL_ATTEMPTS = 2;
const FOLDER_NOT_EMPTY_HEAL_BACKOFF_MS = [300, 600, 1200, 2000];

function isVaultFolder(entry: unknown): entry is TFolder {
  if (!entry || typeof entry !== "object") return false;
  if (typeof TFolder === "function") return entry instanceof TFolder;
  return "children" in entry && Array.isArray((entry as { children?: unknown }).children);
}

function conflictCauseMessageKey(cause: ConflictCause): Parameters<typeof $>[0] {
  switch (cause) {
    case "target_exists":
      return "ui.log.conflict.target_exists";
    case "folder_not_empty":
      return "ui.log.conflict.folder_not_empty";
    case "parent_missing":
      return "ui.log.conflict.parent_missing";
    case "not_found":
      return "ui.log.conflict.not_found";
    default:
      return "ui.log.conflict.rejected";
  }
}

const AUTH_ERROR_REIMPORT_CODES = new Set([307, 308, 309, 310]);

// 用户自发编辑类消息：默认不自动注入 activeSyncContext，仅在显式传入 context（同步轮次 NeedPush 推送）时携带
// Live-edit actions: never auto-inject activeSyncContext unless caller explicitly passes a sync context
const LIVE_EDIT_ACTIONS = new Set<WSAction.WSSendAction>([
  WSAction.NoteReceiveModify,
  WSAction.NoteReceiveDelete,
  WSAction.NoteReceiveRename,
  WSAction.NoteCommit,
  WSAction.NoteCommitDelete,
  WSAction.NoteCommitRename,
  WSAction.FileReceiveUploadCheck,
  WSAction.FileReceiveDelete,
  WSAction.FileReceiveRename,
  WSAction.FileCommit,
  WSAction.FileCommitDelete,
  WSAction.FileCommitRename,
  WSAction.FolderReceiveModify,
  WSAction.FolderReceiveDelete,
  WSAction.FolderReceiveRename,
  WSAction.FolderCommit,
  WSAction.FolderCommitDelete,
  WSAction.FolderCommitRename,
  WSAction.SettingReceiveModify,
  WSAction.SettingReceiveDelete,
  WSAction.SettingCommit,
  WSAction.SettingCommitDelete,
  WSAction.ResourceHeads,
]);

export function skipDirectionalAction(direction: "pull" | "push", action: string): boolean {
  if (/^(Note|File|Folder|Setting)Sync(Delete|Rename|Clear)$/.test(action)) return true;
  if (direction === "pull") return ["NoteSyncNeedPush", "FileUpload", "SettingSyncNeedUpload"].includes(action);
  return /^(Note|File|Folder|Setting)Sync(Modify|Update|Mtime|ChunkDownload)$/.test(action);
}

const AUTH_ERROR_FALLBACK_MESSAGES: Record<number, string> = {
  307: "Authorization token is missing",
  308: "Session expired or token has been revoked",
  309: "Authorization token is invalid or incomplete",
  310: "Authorization token has expired",
  312: "Authorization token is restricted by IP",
  313: "Authorization token is restricted by user agent",
  314: "Authorization token is restricted by client",
  315: "Authorization token scope is restricted",
};

export interface StructuredMessageData {
  receipt?: string;
  code: number;
  status?: boolean;
  message?: string;
  details?: string;
  data?: Record<string, unknown> | null;
  vault?: string;
  context?: string; // 当前同步上下文 / Current sync context
  // WSResponse 信封 pageIndex，线上值 1-based：0/undefined=非分页消息，n>0=下载第 n-1 页（设计稿 §4.3，
  // 用户澄清覆盖设计稿 §2.4 的旧假设）。JSON 模式下该字段随服务端顶层 JSON 天然携带；pb 模式由
  // protobuf_mapper.ts 的 deReceivePacket 透传。1-based->0-based 转换统一在 handleStructuredMessage 做。
  // WSResponse envelope pageIndex, wire value is 1-based: 0/undefined=non-paginated message,
  // n>0=download page n-1 (design §4.3; this supersedes design §2.4's original assumption per
  // user clarification). JSON mode carries it naturally as a top-level key; pb mode passes it
  // through via protobuf_mapper.ts's deReceivePacket. The 1-based->0-based conversion happens in
  // exactly one place: handleStructuredMessage below.
  pageIndex?: number;
}

function normalizeNoticeValue(value: unknown): string {
  if (value == null) return "";
  if (Array.isArray(value)) {
    return value
      .map(item => normalizeNoticeValue(item))
      .filter(Boolean)
      .join(", ");
  }

  const text = safeStringify(value).trim();
  if (text.startsWith("ui.")) return logMessageLabel(text);
  return text === "undefined" ? "" : text;
}

export function formatAuthorizationError(data: StructuredMessageData): string {
  const message = normalizeNoticeValue(data.message) || AUTH_ERROR_FALLBACK_MESSAGES[data.code] || "Authorization failed";
  const details = normalizeNoticeValue(data.details);
  const detailsText = details ? " Details=" + details : "";
  const authFailureText = (message + " " + details).toLowerCase();
  const needsReimportHint = AUTH_ERROR_REIMPORT_CODES.has(data.code) ||
    authFailureText.includes("rotated") ||
    authFailureText.includes("revoked") ||
    authFailureText.includes("no longer exists") ||
    authFailureText.includes("missing");
  const hint = needsReimportHint ? " Hint=Please re-import the API configuration from the management console." : "";

  return "Service Authorization Error: Code=" + data.code + " Msg=" + message + detailsText + hint;
}

export class WebSocketManager {
  public uploadProgressSupported = false;
  public client: WebSocketClient;
  private plugin: FastSync;
  private currentStartHandleId = 0;
  private temporary?: { incremental: boolean; direction: "pull" | "push"; timer: number };
  get oneWayPending() { return !!this.temporary; }

  // A paused client must never enter the normal startup or reconnect path.
  async runOneWay(direction: "pull" | "push", incremental = false) {
    const p = this.plugin;
    if (p.unloaded || this.temporary || p.isSyncing || p.syncState.activeSyncContext ||
        !p.settings.syncEnabled || (direction === "push" && p.settings.readonlySyncEnabled) ||
        !p.settings.api || !p.settings.apiToken || !p.settings.vault) {
      showSyncNotice($("ui.tools.unavailable"), 2500, { tone: "warning" });
      return;
    }
    if (this.isRegister) {
      if (!this.isAuth) return showSyncNotice($("ui.tools.waitConnection"), 2500, { tone: "warning" });
      return handleSync(p, incremental, "note", direction);
    }
    p.syncState.pendingSyncType = null;
    const request = { direction, incremental, timer: window.setTimeout(() => {
      if (this.temporary === request) {
        this.unRegister(true);
        showSyncNotice($("ui.status.failed"), 2500, { tone: "error" });
      }
    }, 30000) };
    this.temporary = request;
    showSyncNotice($("ui.menu.reconnecting"), 2500, { tone: "warning" });
    try {
      await this.client.register();
    } catch {
      if (this.temporary === request) {
        this.unRegister(true);
        showSyncNotice($("ui.status.failed"), 2500, { tone: "error" });
      }
    }
  }

  private endTemporary() {
    if (!this.temporary) return;
    window.clearTimeout(this.temporary.timer);
    this.temporary = undefined;
    this.plugin.syncState.onRoundEnd = undefined;
    this.plugin.syncState.pendingSyncType = null;
    this.client.unRegister(true);
  }
  // startupDelay 按设置文案（setting.sync.startup_delay_desc）本意是只延迟"首次"检查更新，
  // 用于错开 Obsidian 启动时其他插件并发加载造成的卡顿；不应在每次断线重连时都重复套用。
  // startupDelay is documented as delaying only the "first" update check, to avoid contending
  // with other plugins loading at Obsidian startup — it should not be re-applied on every reconnect.
  private hasAppliedStartupDelay = false;

  // WebSocket 建连后发送 Authorization 的鉴权超时保护（默认 6 秒）
  public authTimeoutMs = 6000;
  private authTimeoutTimer: number | null = null;
  private hasNotifiedAuthTimeout = false;

  private clearAuthTimeout(): void {
    if (this.authTimeoutTimer !== null) {
      window.clearTimeout(this.authTimeoutTimer);
      this.authTimeoutTimer = null;
    }
  }

  // --- 轻量事件总线，用于分批发送时等待服务端 BatchAck ---
  // Lightweight event bus for awaiting server BatchAck during batch send
  private _listeners: Map<string, Set<(...args: unknown[]) => void>> = new Map();
  // Bounded per-path counter for silent FolderCommit `parent_missing` auto-heal retries.
  private folderParentHealAttempts = new Map<string, number>();
  // Bounded per-path counter & timers for silent FolderCommitDelete `folder_not_empty` auto-heal retries.
  private folderNotEmptyHealAttempts = new Map<string, number>();
  private folderNotEmptyHealTimers = new Map<string, { timer: number; release?: () => void }>();
  // Bounded per-path counter for silent *CommitRename auto-heal retries (tombstone destination or identical-content stale revision).
  private renameHealAttempts = new Map<string, number>();

  private getRenameHealAttempts(): Map<string, number> {
    if (!this.renameHealAttempts) {
      this.renameHealAttempts = new Map<string, number>();
    }
    return this.renameHealAttempts;
  }

  private getFolderParentHealAttempts(): Map<string, number> {
    if (!this.folderParentHealAttempts) {
      this.folderParentHealAttempts = new Map<string, number>();
    }
    return this.folderParentHealAttempts;
  }

  private getFolderNotEmptyHealAttempts(): Map<string, number> {
    if (!this.folderNotEmptyHealAttempts) {
      this.folderNotEmptyHealAttempts = new Map<string, number>();
    }
    return this.folderNotEmptyHealAttempts;
  }

  private getFolderNotEmptyHealTimers(): Map<string, { timer: number; release?: () => void }> {
    if (!this.folderNotEmptyHealTimers) {
      this.folderNotEmptyHealTimers = new Map<string, { timer: number; release?: () => void }>();
    }
    return this.folderNotEmptyHealTimers;
  }

  private cancelFolderNotEmptyHeal(path: string, resetAttempts = false): void {
    const normalized = path ? normalizePath(path) : "";
    if (!normalized) return;
    const timers = this.folderNotEmptyHealTimers;
    const existing = timers?.get(normalized);
    if (existing) {
      window.clearTimeout(existing.timer);
      timers.delete(normalized);
      existing.release?.();
    }
    if (resetAttempts) {
      this.folderNotEmptyHealAttempts?.delete(normalized);
    }
  }

  private clearAllFolderNotEmptyHeals(): void {
    if (this.folderNotEmptyHealTimers) {
      for (const entry of Array.from(this.folderNotEmptyHealTimers.values())) {
        window.clearTimeout(entry.timer);
        entry.release?.();
      }
      this.folderNotEmptyHealTimers.clear();
    }
    this.folderNotEmptyHealAttempts?.clear();
  }

  /**
   * 订阅事件 / Subscribe to an event
   */
  public on(event: string, cb: (...args: unknown[]) => void): void {
    if (!this._listeners.has(event)) {
      this._listeners.set(event, new Set());
    }
    this._listeners.get(event)!.add(cb);
  }

  /**
   * 取消订阅事件 / Unsubscribe from an event
   */
  public off(event: string, cb: (...args: unknown[]) => void): void {
    const cbs = this._listeners.get(event);
    if (cbs) {
      cbs.delete(cb);
      if (cbs.size === 0) {
        this._listeners.delete(event);
      }
    }
  }

  /**
   * 触发事件 / Emit an event
   */
  public emit(event: string, ...args: unknown[]): void {
    const cbs = this._listeners.get(event);
    if (cbs) {
      cbs.forEach(cb => cb(...args));
    }
  }

  constructor(plugin: FastSync) {
    this.plugin = plugin;
    this.client = new WebSocketClient(this.plugin, {
      getWsUrl: (count) => {
        const client = CLIENT_TYPE;
        const clientName = encodeURIComponent(this.plugin.getClientName());
        const clientVersion = this.plugin.manifest.version || "";
        // Always include protocol=protobuf regardless of settings
        // 无论设置如何，始终包含 protocol=protobuf 参数
        const useProtoParam = "&protocol=protobuf";
        // pv=3：声明客户端支持 vNext 协议协商（兼容 3.9.0 服务端 pv >= 2 检查）
        // pb=1/0：客户端本地 protobufEnabled 设置，供服务端判定是否提前升级 pb（设计稿 §2.2）
        const isProtobufEnabled = this.plugin.settings.protobufEnabled !== false;
        const negotiationParams = "&pv=3&pb=" + (isProtobufEnabled ? "1" : "0");
        return addRandomParam(
          this.plugin.runWsApi +
          "/api/user/sync?lang=" +
          moment.locale() +
          "&count=" +
          count +
          "&client=" +
          client +
          "&clientName=" +
          clientName +
          "&clientVersion=" +
          clientVersion +
          useProtoParam +
          negotiationParams
        );
      },
      preConnectProbe: async () => {
        if (this.checkIdlePause()) return false;
        const needProbe = this.plugin.settings.autoRedirectEnabled || this.plugin.settings.wsPreProbeEnabled;
        if (needProbe) {
          return await this.plugin.api.probeApiRedirect(this.plugin.runApi);
        }
        return true;
      },
      onOpen: (client) => {
        if (this.checkIdlePause()) return;
        client.Send(WSAction.ClientReceiveAuth, this.plugin.settings.apiToken);
        dump("Service authorization");
        this.clearAuthTimeout();
        const openedWs = client.ws;
        this.authTimeoutTimer = window.setTimeout(() => {
          this.authTimeoutTimer = null;
          if (this.client.ws !== openedWs || this.client.isAuth || !this.client.isOpen) return;
          dump("Service authorization timeout:", { timeoutMs: this.authTimeoutMs });
          if (!this.hasNotifiedAuthTimeout) {
            this.hasNotifiedAuthTimeout = true;
            showSyncNotice("同步服务鉴权超时，请检查网络连接或服务端状态", 5000, { tone: "warning" });
          }
          this.client.forceReconnect("auth-timeout");
        }, this.authTimeoutMs);
      },
      onClose: (_client, code, reason) => {
        this.endTemporary();
        this.resetConnectionRuntimeState();
        if (code === CLIENT_VERSION_TOO_OLD_CLOSE_CODE || reason === CLIENT_VERSION_TOO_OLD_CLOSE_REASON) {
          if (!this.plugin.syncState.versionBlocked) {
            this.enterVersionBlockedState({ reason: "CLIENT_VERSION_TOO_OLD", upgradeRequired: true }, false);
          } else {
            this.plugin.updateStatusBar?.($("ui.status.version_blocked"));
          }
        }
      },
      onMessage: (_client, action, data) => {
        this.handleStructuredMessage(action, data);
      },
      serializeMessage: (action, payload) => {
        return enSendDTOToProtobuf(action, payload);
      },
      deserializeMessage: (data) => {
        return deReceivePacket(data) as unknown as { action: string; [key: string]: unknown };
      },
    });

    // 绑定大流量下载 binary handler
    this.client.registerBinaryHandler(BINARY_PREFIX_FILE_SYNC, (data) => {
      if ((!this.temporary || this.plugin.syncState.activeSyncContext) && this.plugin.syncState.direction !== "push") void handleFileChunkDownload(data, this.plugin);
    });
  }

  /**
   * 统一清理连接级运行时状态（在 onClose 和 unRegister 时均调用），
   * 防止残留的同步上下文、下载会话、并发槽位、批发送会话或旧 pv2 协商参数污染下次连接。
   */
  private resetConnectionRuntimeState(): void {
    this.plugin.conflictChoices?.disconnected();
    if (this.plugin.smartSync) {
      for (const path of this.plugin.syncState.pendingFileSendSnapshots.keys()) this.plugin.smartSync.retryTransfer(path);
      for (const path of this.plugin.syncState.pendingNoteSendSnapshots.keys()) this.plugin.smartSync.retryTransfer(path);
      for (const path of this.plugin.syncState.pendingConfigPushPaths) this.plugin.smartSync.retryTransfer(path, true);
      this.plugin.smartSync.disconnect();
    }
    this.currentStartHandleId++;
    this.plugin.isSyncing = false;
    this.plugin.isSyncRequesting = false;
    this.plugin.syncState.activeSyncContext = null;
    this.plugin.syncState.pendingSyncEndTimestamps = {};
    this.plugin.syncState.pendingNotePushPaths.clear();
    this.plugin.syncState.pendingFilePushPaths.clear();
    this.plugin.syncState.pendingConfigPushPaths.clear();
    this.plugin.syncState.pendingNotePushPageIndex.clear();
    this.plugin.syncState.pendingFilePushPageIndex.clear();
    this.plugin.syncState.pendingConfigPushPageIndex.clear();
    this.plugin.syncState.pendingNoteSendSnapshots.clear();
    this.plugin.syncState.pendingFileSendSnapshots.clear();
    this.plugin.syncPageStateMap.clear();
    if (this.plugin.syncState.progressCheckIntervalId !== null) {
      window.clearInterval(this.plugin.syncState.progressCheckIntervalId);
      this.plugin.syncState.progressCheckIntervalId = null;
    }

    // 重置 pv2/vNext 协商字段为默认值，避免重连到旧版本服务端时沿用上一次协商参数
    // 注意：保留 syncState.versionBlocked，直至用户修改配置/切换远端或手动重试
    this.plugin.syncState.pipelineWindowUp = 0;
    this.plugin.syncState.pipelineWindowDown = 0;
    this.plugin.syncState.syncUpChunkNum = 100;
    this.plugin.syncState.syncDownChunkNum = 50;
    this.plugin.syncState.negotiated = false;
    if (typeof this.plugin.syncState.resetServerCapabilities === "function") {
      this.plugin.syncState.resetServerCapabilities();
    } else {
      this.plugin.syncState.serverProtocolVersion = 0;
      this.plugin.syncState.serverSupportsClientOpId = false;
      this.plugin.syncState.serverSupportsConflictSnapshot = false;
      this.plugin.syncState.serverSupportsResourceHeads = false;
      this.plugin.syncState.serverCommitProtocol = null;
    }

    this.clearAuthTimeout();
    clearPendingResourceHeads(this.plugin);
    clearEmptyNoteProbes(this.plugin);
    clearNotifiedSyncFailures?.(this.plugin);
    resetStalledSyncState(this.plugin, true);
    resetFileDownloadSessions(this.plugin);
    clearAllNoteAckWatchdogs(this.plugin);
    clearAllFileAckWatchdogs(this.plugin);
    clearAllConfigAckWatchdogs(this.plugin);
    clearPendingFolderRenames(this.plugin);
    this.folderParentHealAttempts?.clear();
    this.renameHealAttempts?.clear();
    this.clearAllFolderNotEmptyHeals();
    clearPendingDeleteTracks?.(this.plugin);
    clearUploadQueue();
    // Limiter is created by startLocalServices(); an imported device reads its connection
    // before services start, so resetting the connection must tolerate a not-yet-created limiter.
    // 并发管理器在 startLocalServices() 创建；导入设备在服务启动前读取连接，重置时须容忍未初始化。
    this.plugin.concurrencyLimiter?.clear?.();
    settleAllBatchSendSessionsOnClose();
    this.plugin.progressTracker.forceComplete();
  }

  // 代理一些 WebSocketClient 的方法和属性以保持向后兼容性
  public get ws(): WebSocket | null {
    return this.client.ws;
  }
  public get isOpen(): boolean {
    return this.client.isOpen;
  }
  public get isAuth(): boolean {
    return this.client.isAuth;
  }
  public set isAuth(val: boolean) {
    this.client.isAuth = val;
  }
  public get useProtobuf(): boolean {
    return this.client.useProtobuf;
  }
  public get isRegister(): boolean {
    return this.client.isRegister;
  }
  public set isRegister(val: boolean) {
    this.client.isRegister = val;
  }
  public get count(): number {
    return this.client.count;
  }
  public get lastReceiveAt(): number {
    return this.client.lastReceiveAt;
  }

  public addStatusListener(listener: (status: boolean) => void) {
    this.client.addStatusListener(listener);
  }
  public removeStatusListener(listener: (status: boolean) => void) {
    this.client.removeStatusListener(listener);
  }
  public addActivityListener(listener: () => void) {
    this.client.addActivityListener(listener);
  }
  // This device only. Never advance the real sync clock or the offline deletion guard on resume.
  private idleDeadline = Infinity;
  private idleTimer?: number;
  public idlePaused = false;

  public clearIdleTimer() {
    if (this.idleTimer !== undefined) window.clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private scheduleIdleCheck(delay: number) {
    this.clearIdleTimer();
    this.idleTimer = window.setTimeout(() => {
      this.idleTimer = undefined;
      if (!this.plugin.unloaded) this.refreshIdlePause();
    }, Math.min(delay, 86400000));
  }

  public refreshIdlePause() {
    this.clearIdleTimer();
    const store = this.plugin.localStorageManager;
    const days = Number(store.getMetadata("idlePauseDays"));
    const last = Math.max(Number(store.getMetadata("lastSyncSuccessTime")) || 0,
      Number(store.getMetadata("idleResumeTime")) || 0);
    this.idleDeadline = Number.isSafeInteger(days) && days > 0 && last > 0 ? last + days * 86400000 : Infinity;
    this.idlePaused = store.getMetadata("idlePauseLocked") === "1";
    if (!this.checkIdlePause() && Number.isFinite(this.idleDeadline) && this.idleTimer === undefined) {
      this.scheduleIdleCheck(Math.max(1000, this.idleDeadline - Date.now()));
    }
  }

  public checkIdlePause(): boolean {
    if (this.temporary || (!this.idlePaused && Date.now() < (this.idleDeadline ?? Infinity))) return false;
    const p = this.plugin;
    if (!this.idlePaused && (p.isSyncing || p.syncState.activeSyncContext ||
        p.fileDownloadSessions?.size || p.syncState.pendingFileSendSnapshots?.size ||
        p.syncState.pendingNoteSendSnapshots?.size || p.syncState.pendingConfigPushPaths?.size)) {
      if (this.idleTimer === undefined) this.scheduleIdleCheck(30000);
      return false;
    }
    const newlyPaused = !this.idlePaused;
    this.idlePaused = true;
    this.clearIdleTimer();
    if (newlyPaused) p.localStorageManager.setMetadata("idlePauseLocked", "1");
    if (this.isRegister) this.unRegister(true);
    if (newlyPaused) showSyncNotice($("ui.menu.idle_paused"), 6000, { tone: "warning" });
    return true;
  }

  public pause() {
    this.connectOnly = false;
    window.sessionStorage.setItem("fast-note-sync:paused:" + this.plugin.app.vault.getName(), "1");
    this.unRegister(true);
  }
  private connectOnly = false;
  public resume(connectOnly = false) {
    if (this.temporary) return;
    if (this.idlePaused) {
      if (connectOnly) return;
      const store = this.plugin.localStorageManager;
      store.setMetadata("idleResumeTime", Date.now());
      store.setMetadata("idlePauseLocked", "0");
      this.refreshIdlePause();
      if (this.idlePaused) return;
    }
    this.connectOnly = connectOnly;
    this.plugin.syncState.versionBlocked = null;
    window.sessionStorage.removeItem("fast-note-sync:paused:" + this.plugin.app.vault.getName());
    return this.register();
  }
  public register() {
    if (this.checkIdlePause()) return Promise.resolve();
    this.plugin.syncState.versionBlocked = null;
    return this.client.register();
  }
  public unRegister(setUnregistered = false) {
    // 停用或切换连接时作废旧恢复请求。 / Do not carry a replay through pause or account changes.
    this.plugin.syncState.pendingManualReplay = undefined;
    if (setUnregistered || this.plugin.wsSettingChange) {
      this.plugin.syncState.queuedManualSync = undefined;
      this.plugin.syncState.pendingSyncType = null;
    }
    if (this.plugin.wsSettingChange) {
      this.plugin.syncState.versionBlocked = null;
      clearAllCachedRevisions(this.plugin);
    }
    this.clearAuthTimeout();
    if (setUnregistered) this.hasNotifiedAuthTimeout = false;
    if (this.temporary) this.endTemporary();
    else this.client.unRegister(setUnregistered);
    this.resetConnectionRuntimeState();
  }

  /**
   * Safe Version Gate Blocked State (code 316 / close 4426 / ClientVersionTooOld):
   * stops reconnect loops, cancels any active sync without resetting watermarks or
   * mutating local files, updates status bar, and surfaces a single clear upgrade notice.
   */
  private enterVersionBlockedState(blocked: VersionBlockedState, disconnect = true): void {
    const alreadyBlocked = this.plugin.syncState.versionBlocked !== null;
    this.plugin.syncState.versionBlocked = blocked;
    this.client.isRegister = false;
    this.clearAuthTimeout();
    if (this.plugin.isSyncing || this.plugin.syncState.activeSyncContext) {
      cancelSync(this.plugin, true, true, "failure");
    }
    if (disconnect) {
      this.unRegister(true);
    }
    const statusLabel = $("ui.status.version_blocked") || "Plugin update required";
    this.plugin.updateStatusBar?.(statusLabel);
    if (!alreadyBlocked) {
      const reqParts: string[] = [];
      if (blocked.minClientVersion) reqParts.push(`>= ${blocked.minClientVersion}`);
      if (blocked.minProtocolVersion) reqParts.push(`pv >= ${blocked.minProtocolVersion}`);
      const requirement = reqParts.join(", ") || blocked.reason;
      const noticeText = $("ui.status.version_blocked_notice", { requirement }) ||
        `Sync paused: server requires a newer plugin version (${requirement}). Please update the plugin; local files were not modified.`;
      SyncLogManager.getInstance().addLog("receive", "VersionGateBlocked", noticeText, "error", undefined, this.plugin.settings.vault);
      showSyncNotice(noticeText, 12000, { tone: "error" });
      // 强制升级弹窗：每次进入阻塞态只弹一次，提供一键原地升级与发布页链接。
      try {
        new VersionBlockedModal(this.plugin.app, this.plugin, blocked).open();
      } catch (e) {
        dumpError("Failed to open version-blocked modal:", e);
      }
    }
  }
  public isConnected(): boolean {
    return this.client.isConnected();
  }
  public triggerReconnect() {
    if (this.isRegister && !this.temporary) this.client.triggerReconnect();
  }
  /**
   * 强制断开可能处于半开/僵尸状态的连接并立即重连（用于网络切换、系统休眠唤醒、长时间后台恢复等场景）。
   * 仅在已注册且非临时单向同步会话时执行。
   */
  public forceReconnect(reason = "force"): void {
    if (this.temporary || !this.isRegister) return;
    dump(`[WebSocket] Force reconnecting (${reason})`);
    this.client.unRegister(false);
    this.resetConnectionRuntimeState();
    this.client.triggerReconnect();
  }
  /**
   * 若连接已断开，或已超过 staleMs 未收到任何消息，则重连；否则保留当前健康连接。
   */
  public reconnectIfStale(staleMs = 45000, reason = "stale"): boolean {
    if (this.temporary || !this.isRegister) return false;
    if (!this.isConnected()) {
      if (this.client.ws) {
        this.forceReconnect(reason);
      } else {
        this.client.triggerReconnect();
      }
      return true;
    }
    const lastReceiveAt = this.client.lastReceiveAt;
    const isStale = lastReceiveAt === 0 || Date.now() - lastReceiveAt > staleMs;
    if (isStale) {
      this.forceReconnect(reason);
      return true;
    }
    return false;
  }
  /**
   * 同步在等待服务端响应阶段长时间无回报（典型为半开/僵尸连接卡在 50%）时，
   * 主动断开旧 socket 并立即触发重连，由重连后的新会话自动恢复同步。
   */
  public forceReconnectStalledSync() {
    this.forceReconnect("stalled-sync");
  }
  /**
   * 等待 Obsidian 启动期其他插件加载造成的主线程高峰回落，最多等待 maxWaitMs，
   * 避免在事件循环严重卡顿时发起首轮扫描和 WebSocket 同步导致超时或假死。
   */
  private async waitForMainThreadQuiescence(isStillValid: () => boolean, maxWaitMs = 2500): Promise<void> {
    const start = Date.now();
    const probeMs = 120;
    const lagThresholdMs = 80;
    let calmTicks = 0;
    while (isStillValid() && Date.now() - start < maxWaitMs) {
      const tickStart = Date.now();
      await new Promise<void>((resolve) => window.setTimeout(resolve, probeMs));
      if (!isStillValid()) return;
      const lag = Date.now() - tickStart - probeMs;
      if (lag <= lagThresholdMs) {
        calmTicks++;
        if (calmTicks >= 2) return;
      } else {
        calmTicks = 0;
      }
    }
  }
  public SendMessage(action: WSAction.WSSendAction, data: unknown, before?: () => boolean, after?: () => void, context?: string): Promise<boolean> {
    if (this.checkIdlePause()) return Promise.resolve(false);
    if (LIVE_EDIT_ACTIONS.has(action) && (this.plugin.syncState.direction === "pull" || (this.temporary && !context))) return Promise.resolve(false);
    const injectedData = this.injectContext(action, data, context);
    return this.client.SendMessage(action, injectedData, before, () => {
      // Record the send event in sync logs
      // 在同步日志中记录发送事件
      SyncLogManager.getInstance().logSentMessage(action, injectedData as object | string, this.plugin.currentSyncType);
      after?.();
    });
  }
  public Send(action: WSAction.WSSendAction, data: unknown, after?: () => void, context?: string): boolean {
    if (this.checkIdlePause()) return false;
    if (LIVE_EDIT_ACTIONS.has(action) && (this.plugin.syncState.direction === "pull" || (this.temporary && !context))) return false;
    const injectedData = this.injectContext(action, data, context);
    return this.client.Send(action, injectedData, () => {
      // Record the send event in sync logs
      // 在同步日志中记录发送事件
      SyncLogManager.getInstance().logSentMessage(action, injectedData as object | string, this.plugin.currentSyncType);
      after?.();
    });
  }

  /**
   * Injects the current sync context into outgoing payload if appropriate.
   * 用户自发 live-edit 动作不自动注入 activeSyncContext，防止实时编辑 ACK 误归账到同步轮次进度。
   */
  private injectContext(action: WSAction.WSSendAction, data: unknown, context?: string): unknown {
    const ctx = LIVE_EDIT_ACTIONS.has(action)
      ? context
      : (context || this.plugin.syncState.activeSyncContext);
    if (
      ctx &&
      data !== null &&
      typeof data === 'object' &&
      !('context' in (data as Record<string, unknown>))
    ) {
      return { ...(data as Record<string, unknown>), context: ctx };
    }
    return data;
  }
  public SendBinary(data: ArrayBuffer | Uint8Array, prefix: string, before?: () => boolean, after?: () => void) {
    if (this.plugin.syncState.direction === "pull") return Promise.resolve("cancelled" as const);
    return this.client.SendBinary(data, prefix, before, after);
  }

  private isStructuredMessageData(obj: unknown): obj is StructuredMessageData {
    if (typeof obj !== "object" || obj === null) {
      return false;
    }
    const record = obj as Record<string, unknown>;
    return typeof record.code === "number";
  }

  private handleStructuredMessage(msgAction: string, data: unknown) {
    if (this.checkIdlePause()) return;
    if (!this.isStructuredMessageData(data)) {
      return;
    }

    if (msgAction === WSAction.ResourceHeadsAck) {
      if (this.isAuth && (!data.vault || data.vault === this.plugin.settings.vault)) {
        handleResourceHeadsAck(this.plugin, data);
      }
      return;
    }
    if (msgAction === "SyncUploadPrefix") {
      if (this.isAuth && data.code === 200 && data.vault === this.plugin.settings.vault && data.data)
        confirmUploadPrefix(this.plugin,data.data);
      return;
    }
    if (msgAction === "SyncChunkError") {
      if (this.isAuth && data.vault === this.plugin.settings.vault && typeof data.data?.session === "string")
        void failWindowDownload(this.plugin, data.data.session, "Server could not finish the download");
      return;
    }
    if (msgAction === "SyncHead" || msgAction === "SyncApplied") {
      if (this.temporary || !this.isAuth || data.code !== 200 || !data.data ||
          data.vault !== this.plugin.settings.vault) return;
      if (msgAction === "SyncHead") this.plugin.smartSync?.observe(data.data);
      else if (typeof data.data.path === "string") {
        const clientName = typeof data.data.clientName === "string" ? data.data.clientName : undefined;
        SyncLogManager.getInstance().addLog("receive", "PeerApplied", $("setting.sync.peer_applied"),
          "success", data.data.path, data.vault, { clientName });
      }
      return;
    }
    // Reject stale rounds before logging. Handshake replies are connection-scoped.
    const incomingContext = typeof data.context === "string" ? data.context : "";
    if (data.code === CLIENT_VERSION_TOO_OLD_CODE) {
      if (!data.vault || data.vault === this.plugin.settings.vault) {
        this.enterVersionBlockedState(parseVersionGateError(data.data, data.details));
      }
      return;
    }
    if (msgAction !== WSAction.ClientReceiveAuth && msgAction !== WSAction.ClientReceiveInfo) {
      if (this.temporary && !this.plugin.syncState.activeSyncContext) return;

      // 校验 Vault 归属（错误与成功分支均需先校验，防止跨库消息污染本库计数与状态）
      if (typeof data === "object" && "vault" in data && data.vault != null && data.vault !== "" && data.vault !== this.plugin.settings.vault) {
        // PR #335: 库名放进结构化字段，落日志时与脱敏口径一致地遮成 [vault]
        dump("Service vault mismatch", {
          action: msgAction,
          remoteVault: data.vault,
          localVault: this.plugin.settings.vault,
        });
        return;
      }
      // Keep only a hint for same-vault live changes, never apply them inside a mirror.
      if (this.plugin.syncState.direction && !data.context && /^(Note|File|Folder|Setting)Sync(Modify|Delete|Rename|Update|Mtime|Clear)$/.test(msgAction)) {
        const pullChanges = this.plugin.syncState.pullChanges;
        if (pullChanges && data.code === 200 && data.data && typeof data.data === "object" &&
            /^(Note|File|Folder)Sync(Modify|Delete|Rename|Update|Mtime)$/.test(msgAction)) {
          const payload = data.data as { path?: unknown; oldPath?: unknown };
          const folder = msgAction.startsWith("Folder");
          for (const raw of [payload.path, payload.oldPath]) {
            if (typeof raw !== "string" || !raw || normalizePath(raw) !== raw) continue;
            if (folder ? isFolderSyncPathExcluded(raw, this.plugin) : isPathExcluded(raw, this.plugin)) continue;
            pullChanges.add(raw);
          }
        }
        return;
      }

      // 基于 Context 进行过滤（Issue #279 / PR #280 / P1-12）：
      // 只要消息显式携带非空 context 且与当前 activeSyncContext（包括 null，即已取消/超时）不一致即丢弃；
      // 放行无 context 的实时广播与实时编辑 ACK/NoteSyncMtime 回复
      if (incomingContext !== "" && incomingContext !== this.plugin.syncState.activeSyncContext) {
        dump(`[SyncContext] Discard message ${msgAction} due to mismatched context. Expected: ${this.plugin.syncState.activeSyncContext}, Got: ${incomingContext}`);
        return;
      }
    }
    // 记录接收到的消息（先按当前排除规则过滤，避免服务器遗留数据刷屏）
    if (msgAction) {
      const messagePath = typeof data.data === "object" && data.data !== null
        ? ((data.data as { path?: string; Path?: string }).path ?? (data.data as { Path?: string }).Path)
        : undefined;
      const normalized = typeof messagePath === "string" && messagePath !== "" ? messagePath.replace(/\\/g, "/") : "";
      const excluded = normalized !== "" && (
        /^(Setting|Config)/.test(msgAction) ? configIsPathExcluded(normalized, this.plugin) :
        /^Folder/.test(msgAction) ? isFolderSyncPathExcluded(normalized, this.plugin) :
        /^(Note|File)/.test(msgAction) ? isPathExcluded(normalized, this.plugin) : false);
      const isStructuredVNextError =
        (data.code <= 0 || data.code >= 300) &&
        (data.details === "OP_ID_REUSED" ||
          ((data.code === NOTE_CONFLICT_CODE || data.code === ERROR_SYNC_CONFLICT) &&
            Boolean(parseConflictPayload(data.data, data.details)?.conflict)));
      if (!isStructuredVNextError && (!excluded || data.code <= 0 || data.code >= 300)) {
        SyncLogManager.getInstance().logReceivedMessage(msgAction, data, this.plugin.currentSyncType);
      }
    }

    if (msgAction === WSAction.ClientReceiveAuth) {
      this.clearAuthTimeout();
      if (data.code <= 0 || data.code >= 300) {
        if (this.temporary) this.unRegister(true);
        showSyncNotice(formatAuthorizationError(data), 6000, { tone: "error" });
        return;
      } else {
        this.hasNotifiedAuthTimeout = false;
        // A duplicate success on this socket must not schedule another
        // startup inventory. A real reconnect clears isAuth on open.
        if (this.client.isAuth) return;
        // Client-side version gate: block immediately before starting any sync when server
        // is >= 3.10.0 on a pre-3.3.0 client or advertises higher minClientVersion/minProtocolVersion.
        const incomingServerVersion = typeof data.data?.["version"] === "string" ? data.data["version"] : undefined;
        const clientGateBlock = checkServerVersionRequirement(
          incomingServerVersion,
          this.plugin.manifest?.version,
          data.data
        );
        if (clientGateBlock) {
          if (incomingServerVersion) {
            this.plugin.localStorageManager.setMetadata("serverVersion", incomingServerVersion);
          }
          this.enterVersionBlockedState(clientGateBlock, true);
          return;
        }
        this.client.isAuth = true;
        const paths = (data.data?.["paths"] as string[]) || [];
        this.plugin.shareIndicatorManager?.updateSharedPaths(paths);
        if (data.data) {
          const serverVersion = (data.data["version"] as string) ?? this.plugin.localStorageManager.getMetadata("serverVersion");
          const serverChangelog = (data.data["changelog"] as string) ?? this.plugin.localStorageManager.getMetadata("serverChangelog");
          this.plugin.localStorageManager.setMetadata("serverVersion", serverVersion);
          this.plugin.localStorageManager.setMetadata("serverChangelog", serverChangelog);
          this.plugin.versionManager?.notifyOutdatedServerIfNeeded?.(serverVersion);
        }

        // 握手合并（设计稿 §5.2）：pv>=2 的服务端在 auth 响应追加协商块，此处必须在 StartHandle() 之前
        // 写入 syncState，因为 sendSyncInBatches 的窗口大小/chunkNum 默认取 syncState 当前值。
        // 旧服务端（无协商块）：所有协商字段保持 sync_state.ts 的默认值（negotiated=false, window=0），
        // 即现状 stop-and-wait，行为零变化。
        if (data.data) {
          const nego = data.data;
          let negotiated = false;
          if (typeof nego.syncUpChunkNum === "number") {
            this.plugin.syncState.syncUpChunkNum = nego.syncUpChunkNum;
            negotiated = true;
          }
          if (typeof nego.syncDownChunkNum === "number") {
            this.plugin.syncState.syncDownChunkNum = nego.syncDownChunkNum;
            negotiated = true;
          }
          if (typeof nego.pipelineWindowUp === "number") {
            this.plugin.syncState.pipelineWindowUp = nego.pipelineWindowUp;
            negotiated = true;
          }
          if (typeof nego.pipelineWindowDown === "number") {
            this.plugin.syncState.pipelineWindowDown = nego.pipelineWindowDown;
            negotiated = true;
          }
          this.plugin.syncState.negotiated = negotiated;
          // Parse vNext capability block (protocolVersion, clientOpId, conflictSnapshot, resourceHeads, commitProtocol)
          const caps = parseServerCapabilities(nego);
          this.plugin.syncState.serverProtocolVersion = caps.protocolVersion;
          this.plugin.syncState.serverSupportsClientOpId = caps.clientOpId;
          this.plugin.syncState.serverSupportsConflictSnapshot = caps.conflictSnapshot;
          this.plugin.syncState.serverSupportsResourceHeads = caps.resourceHeads;
          this.plugin.syncState.serverCommitProtocol = caps.commitProtocol;
          this.plugin.syncState.versionBlocked = null;
          // protobufAck===true：服务端已在 auth 响应后提前 setUseProtobuf，本连接后续下行帧即为 pb，
          // 客户端同步跟进，无需再等 ClientInfo 响应触发升级（websocket_client.ts 该触发仍保留作旧服务端路径）
          if (nego.protobufAck === true && this.plugin.settings.protobufEnabled !== false) {
            this.client.useProtobuf = true;
            dump("WS Client upgraded to Protobuf via auth negotiation (pv2)");
          }
        }

        this.uploadProgressSupported = !this.temporary && data.data?.syncWindow === true;
        dump("Service authorization success");
        void this.plugin.healthManager?.refresh(true);
        this.client.notifyStatusChange(true);

        this.sendClientInfo();
        if (!this.temporary) {
          const watch = (sequence: boolean) => {
            try { this.client.Send("SyncWatch", { vault: this.plugin.settings.vault, sequence,
              window: data.data?.syncWindow === true,
              ...(sequence && data.data?.syncReplay === true ? this.plugin.smartSync?.watchCursor() : {}) }); }
            catch (error) { dumpError("SyncWatch", error); }
          };
          const probe = data.data?.syncSequence === true ? () => watch(true) : undefined;
          if ((data.data?.syncReceipts === true || data.data?.syncWindow === true) && !(probe && this.plugin.settings.changeSequence)) watch(false);
          this.plugin.conflictChoices?.wake();
          this.plugin.syncOutbox?.wake();
          this.plugin.smartSync?.connect(probe);
        }
        void this.StartHandle();
      }
      return;
    }

    if (msgAction === WSAction.ClientReceiveInfo) {
      if (data.code <= 0 || data.code >= 300) {
        return;
      } else {
        if (data.data) {
          this.plugin.versionManager.updateFromClientInfo(data.data);
        }
      }
      return;
    }

    if (data.code <= 0 || data.code >= 300) {
      // A failed inventory or page has no successful SyncEnd to wait for.
      // Stop only this round. Keep the local changes and previous checkpoints.
      if (incomingContext && /^(Note|File|Folder|Setting)Sync(Page|PageAck)?$/.test(msgAction)) {
        if (msgAction === "NoteSync" && data.code === 439 && !this.plugin.syncState.direction) {
          this.plugin.smartSync?.retryIncompletePage?.(incomingContext);
        }
        cancelSync(this.plugin, true, true, "failure");
        this.plugin.updateStatusBar($("ui.status.failed"));
        SyncLogManager.getInstance().addLog("receive", msgAction, normalizeNoticeValue(data.message), "error");
        showSyncNotice($("ui.status.failed") + " · " + normalizeNoticeValue(data.message), 10000, { tone: "error" });
        return;
      }
      // Error frames for paged details carry the same 1-based envelope pageIndex as success
      // frames; convert and claim the page item so failure accounting lands on the right page.
      // 分页明细错误帧携带与成功帧相同的 1-based pageIndex；转换并认领页面条目，确保失败归属正确页。
      const rawPageIndex = typeof data.pageIndex === "number" ? data.pageIndex : 0;
      const errorPageIndex = rawPageIndex > 0 ? rawPageIndex - 1 : undefined;
      const errorPath = (data.data as { path?: string } | undefined)?.path;
      if (incomingContext && errorPageIndex !== undefined && errorPath) {
        const errorHandler = receiveOperators.get(msgAction);
        if (errorHandler) {
          const errorKind = msgAction.startsWith("Note") ? "note" : msgAction.startsWith("File") ? "file" :
            msgAction.startsWith("Folder") ? "folder" : "setting";
          if (this.plugin.progressTracker?.claimPageItem &&
              !this.plugin.progressTracker.claimPageItem(errorKind, errorPageIndex, msgAction, errorPath)) return;
        }
      }
      this.handleErrorMessage(msgAction, data, errorPageIndex);
      return;
    }

    const handler = receiveOperators.get(msgAction);
    if (handler) {
      // WSResponse 信封 pageIndex 转换（设计稿 §4.3，唯一转换点）：线上 1-based，
      // 0/undefined = 非分页消息（不并入 payload，下游按 undefined 走旧路径）；
      // n>0 = 下载第 n-1 页，转换为内部 0-based 值并入 payload.pageIndex
      const rawPageIndex = typeof data.pageIndex === 'number' ? data.pageIndex : 0;
      const pageIndex = rawPageIndex > 0 ? rawPageIndex - 1 : undefined;

      const direction = this.plugin.syncState.direction;
      const path = (data.data as {path?:string} | undefined)?.path;
      const kind = msgAction.startsWith("Note") ? "note" : msgAction.startsWith("File") ? "file" :
        msgAction.startsWith("Folder") ? "folder" : "setting";
      if (incomingContext && pageIndex !== undefined && path &&
          !this.plugin.progressTracker.claimPageItem(kind, pageIndex, msgAction, path)) return;
      // An incremental response can include unrelated deltas. Acknowledge them without applying.
      // 单文件拉取只接收目标内容，其他增量仅计入分页完成数。
      const pull = this.plugin.syncState.singlePull;
      if (pull && incomingContext) {
        if (kind !== pull.type) return;
        if (!/Sync(End|Page|BatchAck)$/.test(msgAction) &&
            (path !== pull.path || !/^(NoteSyncModify|FileSyncUpdate|FileSyncChunkDownload|SettingSyncModify)$/.test(msgAction))) {
          this.plugin.recordSyncCompleted(kind, pageIndex, incomingContext);
          return;
        }
      }
      const outsideMirror = direction && path && (!this.plugin.syncState.mirror?.allowed.has(path)) &&
        /^(NoteSyncModify|NoteSyncMtime|FileSyncUpdate|FileSyncMtime|FileSyncChunkDownload|FolderSyncModify|NoteSyncNeedPush|FileUpload)$/.test(msgAction) &&
        this.plugin.syncState.activeSyncContext?.startsWith("mirror-v1-");
      if (direction === "push" && path && !outsideMirror && /^(Note|File)SyncMtime$/.test(msgAction)) {
        // 单向推送中，服务端对我们 NeedPush 上传的回复是 *SyncMtime：这是上传确认而非下行改动，
        // 必须释放并发槽、清理推送登记并按登记页码记账，否则整轮挂死到 300s 超时。
        // In one-way push, *SyncMtime is the ACK of our own NeedPush upload: settle it instead of dropping it.
        const state = this.plugin.syncState;
        const own = normalizePath(path);
        const isNote = msgAction === "NoteSyncMtime";
        const paths = isNote ? state.pendingNotePushPaths : state.pendingFilePushPaths;
        const pages = isNote ? state.pendingNotePushPageIndex : state.pendingFilePushPageIndex;
        if (paths.has(own) || pages.has(own)) {
          const pushPage = pages.get(own);
          const snapshots = isNote ? state.pendingNoteSendSnapshots : state.pendingFileSendSnapshots;
          // Capture the confirmed upload snapshot before deleting it for baseline confirmation.
          // 删除前先捕获已确认的上传快照，用于写入基线。
          const snapshot = snapshots.get(own);
          paths.delete(own);
          pages.delete(own);
          snapshots.delete(own);
          const payload = data.data && typeof data.data === "object" ? data.data : {};
          const rawMtime = Number(payload.mtime);
          const confirmedMtime = Number.isSafeInteger(rawMtime) && rawMtime > 0
            ? rawMtime
            : (typeof snapshot?.mtime === "number" ? snapshot.mtime : 0);
          const rawSize = Number(payload.size);
          const confirmedSize = Number.isFinite(rawSize) && rawSize > 0
            ? rawSize
            : (typeof snapshot?.size === "number" ? snapshot.size : 0);
          const snapshotHash = snapshot?.hash;
          if (typeof snapshotHash === "string" && snapshotHash) {
            snapshot?.onAccepted?.();
            this.plugin.fileHashManager?.setFileHash?.(own, snapshotHash, confirmedMtime, confirmedSize);
            this.plugin.lastSyncMtime?.set?.(own, confirmedMtime);
            if (isNote) {
              this.plugin.pendingNoteModifies?.delete?.(own);
              if (this.plugin.pendingNoteModifies) {
                this.plugin.localStorageManager?.savePending?.("pendingNoteModifies", this.plugin.pendingNoteModifies);
              }
            } else {
              this.plugin.pendingUploadHashes?.delete?.(own);
              if (this.plugin.pendingUploadHashes) {
                this.plugin.localStorageManager?.savePending?.("pendingUploadHashes", this.plugin.pendingUploadHashes);
              }
            }
            this.plugin.smartSync?.ackStructural?.(own);
          }
          this.plugin.concurrencyLimiter?.releaseSlot?.(own);
          this.plugin.recordSyncCompleted(kind, pushPage ?? pageIndex, incomingContext);
          return;
        }
      }
      if (direction && (outsideMirror || skipDirectionalAction(direction, msgAction))) {
        // A refused chunk session is not another page item. Its FileSyncUpdate was already counted.
        if (outsideMirror && msgAction === "FileSyncChunkDownload") {
          const chunk = data.data as { window?: boolean; sessionId?: string };
          if (chunk.window && chunk.sessionId) this.requestChunk(chunk.sessionId, -1);
          return;
        }
        // Skipped page entries still count towards the ACK watermark. Live broadcasts do not.
        if (incomingContext || pageIndex !== undefined) {
          this.plugin.recordSyncCompleted(kind, pageIndex);
        }
        return;
      }

      if (!direction && !pull && path && kind !== "setting" &&
          /^(Note|File|Folder)Sync(Modify|Delete|Rename|Update)$/.test(msgAction)) {
        const item = data.data as { oldPath?: unknown; lastTime?: unknown };
        if (!incomingContext && pageIndex === undefined) {
          this.plugin.smartSync?.liveChange?.(kind, path, item.oldPath, item.lastTime);
        } else if (incomingContext && this.plugin.smartSync?.stalePage?.(incomingContext, kind, path, item.lastTime)) {
          this.plugin.recordSyncCompleted(kind, pageIndex, incomingContext);
          return;
        }
      }
      let payload: unknown = data.data;
      if (typeof data.data === 'object' && data.data !== null) {
        const merged = { ...data.data };
        delete merged.receipt;
        if (!incomingContext && typeof data.receipt === "string") merged.receipt = data.receipt;
        if (data.context) merged.context = data.context;
        if (pageIndex !== undefined) merged.pageIndex = pageIndex;
        payload = merged;
      }
      if (msgAction === WSAction.FolderCommitAck && path) {
        this.folderParentHealAttempts?.delete(normalizePath(path));
      } else if ((msgAction === WSAction.FolderCommitDeleteAck || msgAction === WSAction.FolderDeleteAck) && path) {
        this.cancelFolderNotEmptyHeal(normalizePath(path), true);
      } else if (
        (msgAction === WSAction.NoteCommitRenameAck ||
          msgAction === WSAction.NoteRenameAck ||
          msgAction === WSAction.FileCommitRenameAck ||
          msgAction === WSAction.FileRenameAck ||
          msgAction === WSAction.FolderCommitRenameAck ||
          msgAction === WSAction.FolderRenameAck) &&
        path
      ) {
        const normTarget = normalizePath(path);
        const kindPrefix = msgAction.startsWith("Note") ? "note:" : msgAction.startsWith("File") ? "file:" : "folder:";
        this.renameHealAttempts?.delete(`${kindPrefix}${normTarget}`);
      }
      void handler(payload, this.plugin);
      this.client.notifyActivity();
    }
  }

  private handleErrorMessage(msgAction: string, data: StructuredMessageData, pageIndex?: number): void {
    const payloadData = data.data;
    const rawSessionId = payloadData && typeof payloadData === "object"
      ? (payloadData.sessionID ?? payloadData.sessionId)
      : undefined;
    const sessionId = typeof rawSessionId === "string" && rawSessionId !== "" ? rawSessionId : null;

    const rawPath = payloadData && typeof payloadData === "object"
      ? (payloadData.path ?? payloadData.Path)
      : undefined;
    const rawPathStr = typeof rawPath === "string" && rawPath !== "" ? rawPath : null;
    const rawClientOpId = payloadData && typeof payloadData === "object"
      ? (payloadData.clientOpId ?? payloadData.ClientOpId ?? payloadData.ClientOpID)
      : undefined;
    const clientOpId = typeof rawClientOpId === "string" && rawClientOpId !== "" ? rawClientOpId : null;
    // Capture pending rename origin BEFORE accept*ClientOpError / cleanupCommitErrorState clears it,
    // so vNext rename conflict self-heal (tombstone target or identical-content stale source revision) knows oldPath.
    let pendingRenameOldPath: string | undefined;
    if (msgAction.includes("Rename")) {
      const candidateNewPath = rawPathStr ? normalizePath(rawPathStr) : "";
      if (msgAction.startsWith("Note")) {
        const direct = candidateNewPath ? this.plugin.pendingNoteRenames?.get?.(candidateNewPath) : undefined;
        if (direct && (!clientOpId || (direct as { clientOpId?: string }).clientOpId === clientOpId)) {
          pendingRenameOldPath = direct.oldPath;
        } else if (clientOpId && this.plugin.pendingNoteRenames) {
          for (const entry of this.plugin.pendingNoteRenames.values()) {
            if ((entry as { clientOpId?: string }).clientOpId === clientOpId) {
              pendingRenameOldPath = entry.oldPath;
              break;
            }
          }
        }
      } else if (msgAction.startsWith("File")) {
        const list = this.plugin.pendingFileRenames ?? [];
        const matched = list.find(item =>
          (clientOpId && (item as { clientOpId?: string }).clientOpId === clientOpId) ||
          (!clientOpId && candidateNewPath && normalizePath(item.newPath) === candidateNewPath)
        );
        if (matched) pendingRenameOldPath = matched.oldPath;
      } else if (msgAction.startsWith("Folder") && candidateNewPath) {
        pendingRenameOldPath = getPendingFolderRenameOrigin?.(this.plugin, candidateNewPath);
      }
    }
    if (clientOpId) {
      // Error ACKs echo clientOpId. Only let an error that belongs to the current
      // pending operation mutate state; stale/unknown opIds are ignored so newer
      // snapshots, watchdogs, pending markers and slots remain intact.
      // 错误 ACK 会回显 clientOpId；仅当它属于当前待确认操作时才清理状态，过期/未知 opId 直接忽略。
      const accept = msgAction.startsWith("Note")
        ? acceptNoteClientOpError
        : msgAction.startsWith("File")
          ? acceptFileClientOpError
          : msgAction.startsWith("Setting") || msgAction.startsWith("Config")
            ? acceptConfigClientOpError
            : msgAction.startsWith("Folder")
              ? acceptFolderClientOpError
              : undefined;
      if (typeof accept === "function" && accept(this.plugin, msgAction, rawPathStr ?? "", clientOpId) === false) {
        dump(`Ignoring stale/unknown ${msgAction} error ACK (clientOpId=${clientOpId})`);
        return;
      }
    }
    const configModifyWrite = /^(Setting|Config)(Modify|Commit)(Ack)?$/.test(msgAction);
    const configDelete = /^(Setting|Config)(Delete|CommitDelete)(Ack)?$/.test(msgAction);
    const configWrite = configModifyWrite || configDelete;
    const virtualPrefix = this.plugin.localStorageManager?.syncPathPrefix;
    const normalizedPath = rawPathStr && configWrite && virtualPrefix && rawPathStr.startsWith(virtualPrefix)
      ? rawPathStr : rawPathStr ? normalizePath(rawPathStr) : null;

    // vNext OP_ID_REUSED: non-retryable — immediately stop retrying this opId and clean up state.
    const parsedConflict = parseConflictPayload(payloadData, data.details);
    if (data.details === "OP_ID_REUSED" || parsedConflict?.reason === "OP_ID_REUSED") {
      dump(`[vNext] OP_ID_REUSED for ${msgAction} (path=${normalizedPath ?? ""}, clientOpId=${clientOpId ?? ""}); stopping retries.`);
      SyncLogManager.getInstance().addLog(
        "receive",
        msgAction,
        $("ui.log.conflict.op_id_reused"),
        "error",
        normalizedPath ?? undefined,
        this.plugin.settings.vault, {cause: "op_id_reused"}
      );
      this.cleanupCommitErrorState(msgAction, normalizedPath, rawPathStr, data.context, pageIndex, true);
      return;
    }

    // vNext structured REVISION_CHANGED with authoritative ConflictSnapshot
    if (
      (data.code === NOTE_CONFLICT_CODE || data.code === ERROR_SYNC_CONFLICT) &&
      parsedConflict?.conflict
    ) {
      const conflict = parsedConflict.conflict;
      const kind: ResourceKind =
        conflict.kind === "note" || conflict.kind === "file" || conflict.kind === "setting" || conflict.kind === "folder"
          ? conflict.kind
          : msgAction.startsWith("Note")
            ? "note"
            : msgAction.startsWith("File")
              ? "file"
              : msgAction.startsWith("Folder")
                ? "folder"
                : "setting";
      const conflictPath = conflict.path
        ? (kind === "setting" && virtualPrefix && conflict.path.startsWith(virtualPrefix) ? conflict.path : normalizePath(conflict.path))
        : (normalizedPath ?? "");
      // A rejected file write does not establish a common baseline.
      const rejectedUpload = kind === "file" && (conflict.cause === "modified" || conflict.cause === "already_exists");
      if (conflictPath && !rejectedUpload) {
        if (isLiveRevision(conflict.revision) || isTombstoneRevision(conflict.revision)) {
          setCachedRevision(this.plugin, kind, conflictPath, conflict.revision);
        } else if (conflict.deleted && conflict.lastTime) {
          recordTombstoneRevision(this.plugin, kind, conflictPath, conflict.lastTime);
        } else if (!conflict.exists && !conflict.deleted) {
          setCachedRevision(this.plugin, kind, conflictPath, "absent");
        }
      }

      const noteSnapshot = normalizedPath && kind === "note"
        ? this.plugin.syncState.pendingNoteSendSnapshots.get(normalizedPath)
        : undefined;
      const fileSnapshot = normalizedPath && kind === "file"
        ? this.plugin.syncState.pendingFileSendSnapshots.get(normalizedPath)
        : undefined;
      const classified = classifyConflict(parsedConflict, data.details, fileSnapshot && !fileSnapshot.retryManifest ? {
        contentHash: fileSnapshot.hash,
        size: fileSnapshot.size,
      } : undefined);

      // Delete against an already-absent or already-deleted server item converges cleanly without error.
      if ((classified.kind === "not_found" || classified.kind === "deleted") && msgAction.includes("Delete")) {
        const pushMeta = this.cleanupCommitErrorState(msgAction, normalizedPath, rawPathStr, data.context, pageIndex, false);
        if (normalizedPath) {
          if (kind === "note" || kind === "file") {
            this.plugin.fileHashManager?.removeFileHash?.(normalizedPath);
            this.plugin.lastSyncMtime?.delete?.(normalizedPath);
          } else if (kind === "setting") {
            this.plugin.configHashManager?.removeFileHash?.(normalizedPath);
            this.plugin.lastSyncMtime?.delete?.(normalizedPath);
          } else if (kind === "folder") {
            this.plugin.folderSnapshotManager?.removeFolder?.(normalizedPath);
            this.cancelFolderNotEmptyHeal(normalizedPath, true);
          }
          if (kind !== "setting") this.plugin.syncOutbox?.ackDelete(normalizedPath);
          notifyPendingDeleteSettled?.(this.plugin, normalizedPath);
          this.plugin.smartSync?.ackStructural?.(normalizedPath);
        }
        if (pushMeta.wasSyncPush) {
          this.plugin.recordSyncCompleted(kind, pushMeta.pushPageIndex);
        }
        return;
      }

      // FolderCommit create against an already-existing folder converges cleanly.
      if (kind === "folder" && classified.kind === "already_exists" && !msgAction.includes("Delete") && !msgAction.includes("Rename")) {
        const pushMeta = this.cleanupCommitErrorState(msgAction, normalizedPath, rawPathStr, data.context, pageIndex, false);
        if (normalizedPath) {
          this.plugin.syncOutbox?.folderCreated(normalizedPath);
          this.folderParentHealAttempts?.delete(normalizedPath);
          this.plugin.folderSnapshotManager?.setFolderMtime?.(normalizedPath, conflict.lastTime || Date.now());
          this.plugin.smartSync?.ackStructural?.(normalizedPath);
          SyncLogManager.getInstance().resolveFailures?.(
            ["TransferRetry", "ScanRetry", "IndexRecovery", "FolderModify", "FolderModifyAck", "FolderCommit", "FolderCommitAck"],
            normalizedPath,
            this.plugin.settings.vault
          );
          notifyFolderCommitSettled?.(this.plugin, normalizedPath, true);
        }
        if (pushMeta.wasSyncPush) {
          this.plugin.recordSyncCompleted("folder", pushMeta.pushPageIndex);
        }
        return;
      }

      // File identical-content fast auto-converge (synchronous check via captured snapshot)
      if (kind === "file" && classified.kind === "identical" && normalizedPath && fileSnapshot) {
        const pushMeta = this.cleanupCommitErrorState(msgAction, normalizedPath, rawPathStr, data.context, pageIndex, false);
        if (isLiveRevision(conflict.revision)) setCachedRevision(this.plugin, "file", normalizedPath, conflict.revision);
        fileSnapshot.onAccepted?.();
        const confirmedMtime = conflict.mtime || fileSnapshot.mtime;
        this.plugin.fileHashManager?.setFileHash?.(normalizedPath, fileSnapshot.hash, confirmedMtime, fileSnapshot.size);
        this.plugin.lastSyncMtime?.set?.(normalizedPath, confirmedMtime);
        this.plugin.pendingUploadHashes?.delete?.(normalizedPath);
        if (this.plugin.pendingUploadHashes) {
          this.plugin.localStorageManager?.savePending?.("pendingUploadHashes", this.plugin.pendingUploadHashes);
        }
        this.plugin.smartSync?.ackStructural?.(normalizedPath);
        SyncLogManager.getInstance().resolveFailures?.(
          ["TransferRetry", "ScanRetry", "IndexRecovery", "FileUpload", "FileUploadAck", "FileCommit", "FileCommitAck", "FileDownloadConflict"],
          normalizedPath,
          this.plugin.settings.vault
        );
        if (pushMeta.wasSyncPush) {
          this.plugin.recordSyncCompleted("file", pushMeta.pushPageIndex);
        }
        return;
      }

      const pushMeta = this.cleanupCommitErrorState(msgAction, normalizedPath, rawPathStr, data.context, pageIndex, false);
      void this.handleStructuredRevisionConflict(msgAction, data, kind, conflict, {
        normalizedPath: normalizedPath ?? conflictPath,
        pushMeta,
        noteSnapshot,
        pendingRenameOldPath,
      });
      return;
    }

    if (normalizedPath) {
      releaseEmptyNoteProbe(this.plugin, normalizedPath);
    }

    if (normalizedPath && configDelete) {
      clearConfigDeleteAck?.(this.plugin, normalizedPath);
      if (rawPathStr) clearConfigDeleteAck?.(this.plugin, rawPathStr);
      this.plugin.pendingConfigDeleteAcks?.delete(normalizedPath);
      if (rawPathStr) this.plugin.pendingConfigDeleteAcks?.delete(rawPathStr);
    }
    if (configModifyWrite && normalizedPath) cancelConfigWrite(this.plugin, normalizedPath);

    const isRateLimited = data.code === 303;
    const nonRetryable = data.code === 305 || data.code === 401 || data.code === 403 ||
      data.code === NOTE_CONFLICT_CODE || data.code === CLIENT_VERSION_TOO_OLD_CODE ||
      data.details === "OP_ID_REUSED" || data.details === "COMMIT_REQUIRED" || data.details === "NOTE_COMMIT_REQUIRED";
    // Conflicts and rate limits are warnings, not hard failures.
    // 冲突与限流属于告警，不计为硬失败。
    const warningFailure = isRateLimited || data.code === ERROR_SYNC_CONFLICT || data.code === NOTE_CONFLICT_CODE;
    const failTask = (tasks: { failed: number; warned?: number }) => {
      tasks.failed++;
      if (warningFailure) tasks.warned = (tasks.warned ?? 0) + 1;
    };
    const retriableConfigAction = /^(Setting|Config)(Modify|Delete|Commit|CommitDelete)(Ack)?$/.test(msgAction);
    if (normalizedPath && data.code !== ERROR_SYNC_CONFLICT && !nonRetryable &&
        (retriableConfigAction || /^(Note|File|Setting)(Modify|Commit|Upload|ChunkDownload|SyncChunkDownload|UploadCheck|SyncUpdate)(Ack)?$/.test(msgAction))) {
      this.plugin.smartSync?.retryTransfer(normalizedPath, /^(Setting|Config)/.test(msgAction), isRateLimited ? 303 : undefined);
      if (isRateLimited) {
        SyncLogManager.getInstance().addLog("receive", "RateLimited",
          `服务端限流（303）· ${msgAction} · 延迟重试`, "warning", normalizedPath, this.plugin.settings.vault);
      }
    } else if (isRateLimited) {
      this.plugin.smartSync?.noteRateLimit?.();
      SyncLogManager.getInstance().addLog("receive", "RateLimited",
        `服务端限流（303）· ${msgAction} · 全局冷却`, "warning");
    }
    if (data.code === ERROR_SYNC_CONFLICT && configWrite && normalizedPath) {
      // A live SettingModify/Delete rejected as conflict stays in the config
      // domain: drop phantom pending state and let the next config scan retry,
      // never manufacturing a note conflict record for a setting path.
      if (configModifyWrite) {
        this.plugin.pendingConfigModifies?.delete(normalizedPath);
        if (rawPathStr) this.plugin.pendingConfigModifies?.delete(rawPathStr);
        this.plugin.localStorageManager?.savePending?.("pendingConfigModifies", this.plugin.pendingConfigModifies);
      } else if (configDelete) {
        clearConfigDeleteAck?.(this.plugin, normalizedPath);
        if (rawPathStr) clearConfigDeleteAck?.(this.plugin, rawPathStr);
        this.plugin.pendingConfigDeleteAcks?.delete(normalizedPath);
        if (rawPathStr) this.plugin.pendingConfigDeleteAcks?.delete(rawPathStr);
      }
      this.plugin.smartSync?.retryTransfer(normalizedPath, true);
    }
    // 处理冲突相关错误码
    if (data.code === ERROR_SYNC_CONFLICT && !configWrite) {
      void this.handleConflictError(data);
      if (normalizedPath) {
        this.plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        if (rawPathStr && rawPathStr !== normalizedPath) {
          this.plugin.concurrencyLimiter.releaseSlot(rawPathStr);
        }
        const wasSyncPush =
          this.plugin.syncState.pendingNotePushPaths.delete(normalizedPath) ||
          (rawPathStr !== null && this.plugin.syncState.pendingNotePushPaths.delete(rawPathStr)) ||
          this.plugin.syncState.pendingNotePushPageIndex.has(normalizedPath);
        const pushPageIndex = this.plugin.syncState.pendingNotePushPageIndex.get(normalizedPath)
          ?? (rawPathStr ? this.plugin.syncState.pendingNotePushPageIndex.get(rawPathStr) : undefined);
        this.plugin.syncState.pendingNotePushPageIndex.delete(normalizedPath);
        if (rawPathStr) this.plugin.syncState.pendingNotePushPageIndex.delete(rawPathStr);
        this.plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
        if (wasSyncPush) {
          this.plugin.recordSyncCompleted('note', pushPageIndex);
        }
      }
      return;
    }

    if (sessionId && this.plugin.fileDownloadSessions?.has(sessionId)) {
      void failWindowDownload(this.plugin, sessionId, "Server rejected attachment download: " + data.code);
      return;
    }
    if (data.code === 463 && sessionId && !/Download|SyncUpdate/.test(msgAction)) {
      receiveFileUploadSessionNotFound(sessionId, this.plugin);
      return;
    }

    const errorMsg = normalizeNoticeValue(data.message);
    const errorDetails = data.details ? " Details=" + normalizeNoticeValue(data.details) : "";
    showSyncNotice("Service Error: Code=" + data.code + " Message=" + errorMsg + errorDetails, 2500, { tone: "error" });

    // 含有 sessionID 时先按上传会话清理
    if (sessionId && !/Download|SyncUpdate/.test(msgAction)) {
      receiveFileUploadSessionNotFound(sessionId, this.plugin);
      return;
    }

    if (!normalizedPath) {
      return;
    }

    // 按 msgAction 精准分发错误清理与完成计数，不再盲目自增 fileSyncTasks.completed
    if (
      msgAction === WSAction.FileReceiveChunkDownload ||
      msgAction === WSAction.FileSyncChunkDownload ||
      msgAction === WSAction.FileSyncUpdate
    ) {
      const tempKeyNorm = `temp_${normalizedPath}`;
      const tempKeyRaw = rawPathStr ? `temp_${rawPathStr}` : tempKeyNorm;
      const tempSession = this.plugin.fileDownloadSessions.get(tempKeyNorm) ?? this.plugin.fileDownloadSessions.get(tempKeyRaw);
      this.plugin.fileDownloadSessions.delete(tempKeyNorm);
      this.plugin.fileDownloadSessions.delete(tempKeyRaw);
      const slotKey = tempSession?.initialSlotKey || `download_${normalizedPath}`;
      this.plugin.concurrencyLimiter.releaseSlot(slotKey);
      if (rawPathStr && rawPathStr !== normalizedPath) {
        this.plugin.concurrencyLimiter.releaseSlot(`download_${rawPathStr}`);
      }
      if ((tempSession?.context || data.context) && this.plugin.syncState.activeSyncContext) {
        failTask(this.plugin.fileSyncTasks);
        this.plugin.recordSyncCompleted('file', tempSession?.pageIndex ?? pageIndex);
      }
      return;
    }

    if (msgAction.startsWith("Note")) {
      this.plugin.concurrencyLimiter.releaseSlot(normalizedPath, msgAction.includes("Rename") ? "note" : "default");
      if (rawPathStr && rawPathStr !== normalizedPath) {
        this.plugin.concurrencyLimiter.releaseSlot(rawPathStr, msgAction.includes("Rename") ? "note" : "default");
      }
      this.plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
      this.plugin.pendingNoteDeleteAcks.delete(normalizedPath);
      if (msgAction.includes("Delete")) {
        notifyPendingDeleteSettled?.(this.plugin, normalizedPath);
      }
      if (msgAction.includes("Rename")) {
        this.plugin.pendingNoteRenames.delete(normalizedPath);
      }
      const wasSyncPush =
        this.plugin.syncState.pendingNotePushPaths.delete(normalizedPath) ||
        (rawPathStr !== null && this.plugin.syncState.pendingNotePushPaths.delete(rawPathStr)) ||
        this.plugin.syncState.pendingNotePushPageIndex.has(normalizedPath);
      const pushPageIndex = this.plugin.syncState.pendingNotePushPageIndex.get(normalizedPath)
        ?? (rawPathStr ? this.plugin.syncState.pendingNotePushPageIndex.get(rawPathStr) : undefined);
      this.plugin.syncState.pendingNotePushPageIndex.delete(normalizedPath);
      if (rawPathStr) this.plugin.syncState.pendingNotePushPageIndex.delete(rawPathStr);
      if (wasSyncPush) {
        failTask(this.plugin.noteSyncTasks);
        this.plugin.recordSyncCompleted('note', pushPageIndex);
      } else if (data.context && data.context === this.plugin.syncState.activeSyncContext && pageIndex !== undefined) {
        // A failed page detail still consumes its page slot; without pageIndex indexed pages never ACK.
        // 分页明细失败也要计入所属页，否则 indexedDetails 模式下页面计数永远不推进。
        failTask(this.plugin.noteSyncTasks);
        this.plugin.recordSyncCompleted('note', pageIndex);
      }
      return;
    }

    if (msgAction.startsWith("Setting") || msgAction.startsWith("Config")) {
      this.plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      if (rawPathStr && rawPathStr !== normalizedPath) {
        this.plugin.concurrencyLimiter.releaseSlot(rawPathStr);
      }
      const wasSyncPush =
        this.plugin.syncState.pendingConfigPushPaths.delete(normalizedPath) ||
        (rawPathStr !== null && this.plugin.syncState.pendingConfigPushPaths.delete(rawPathStr)) ||
        this.plugin.syncState.pendingConfigPushPageIndex.has(normalizedPath);
      const pushPageIndex = this.plugin.syncState.pendingConfigPushPageIndex.get(normalizedPath)
        ?? (rawPathStr ? this.plugin.syncState.pendingConfigPushPageIndex.get(rawPathStr) : undefined);
      this.plugin.syncState.pendingConfigPushPageIndex.delete(normalizedPath);
      if (rawPathStr) this.plugin.syncState.pendingConfigPushPageIndex.delete(rawPathStr);
      if (wasSyncPush) {
        failTask(this.plugin.configSyncTasks);
        this.plugin.recordSyncCompleted('setting', pushPageIndex);
      } else if (data.context && data.context === this.plugin.syncState.activeSyncContext && pageIndex !== undefined) {
        failTask(this.plugin.configSyncTasks);
        this.plugin.recordSyncCompleted('setting', pageIndex);
      }
      return;
    }

    if (msgAction.startsWith("Folder")) {
      clearPendingFolderRenamePath(this.plugin, normalizedPath);
      clearPendingFolderDeletePath?.(this.plugin, normalizedPath || undefined);
      if (normalizedPath && !msgAction.includes("Delete") && !msgAction.includes("Rename")) {
        notifyFolderCommitSettled?.(this.plugin, normalizedPath, false);
      }
      this.plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      if (data.context && data.context === this.plugin.syncState.activeSyncContext) {
        failTask(this.plugin.folderSyncTasks);
        // Preserve page attribution for paged folder detail errors; non-page errors stay undefined.
        // 分页文件夹明细错误保留页归属；非分页错误仍为 undefined。
        this.plugin.recordSyncCompleted('folder', pageIndex);
      }
      return;
    }

    if (msgAction.startsWith("File")) {
      this.plugin.syncState.pendingFileSendSnapshots.delete(normalizedPath);
      this.plugin.pendingFileDeleteAcks.delete(normalizedPath);
      if (msgAction.includes("Delete")) {
        notifyPendingDeleteSettled?.(this.plugin, normalizedPath);
      }
      if (msgAction.includes("Rename")) {
        const idx = this.plugin.pendingFileRenames.findIndex(item => normalizePath(item.newPath) === normalizedPath);
        if (idx !== -1) this.plugin.pendingFileRenames.splice(idx, 1);
      }
      this.plugin.concurrencyLimiter.releaseSlot(normalizedPath, msgAction.includes("Rename") ? "file" : "default");
      this.plugin.concurrencyLimiter.releaseSlot(`download_${normalizedPath}`);
      if (rawPathStr && rawPathStr !== normalizedPath) {
        this.plugin.concurrencyLimiter.releaseSlot(rawPathStr);
        this.plugin.concurrencyLimiter.releaseSlot(`download_${rawPathStr}`);
      }
      const wasSyncPush =
        this.plugin.syncState.pendingFilePushPaths.delete(normalizedPath) ||
        (rawPathStr !== null && this.plugin.syncState.pendingFilePushPaths.delete(rawPathStr)) ||
        this.plugin.syncState.pendingFilePushPageIndex.has(normalizedPath);
      const pushPageIndex = this.plugin.syncState.pendingFilePushPageIndex.get(normalizedPath)
        ?? (rawPathStr ? this.plugin.syncState.pendingFilePushPageIndex.get(rawPathStr) : undefined);
      this.plugin.syncState.pendingFilePushPageIndex.delete(normalizedPath);
      if (rawPathStr) this.plugin.syncState.pendingFilePushPageIndex.delete(rawPathStr);
      if (wasSyncPush) {
        failTask(this.plugin.fileSyncTasks);
        this.plugin.recordSyncCompleted('file', pushPageIndex);
      } else if (data.context && data.context === this.plugin.syncState.activeSyncContext && pageIndex !== undefined) {
        failTask(this.plugin.fileSyncTasks);
        this.plugin.recordSyncCompleted('file', pageIndex);
      }
      return;
    }

    // 未知动作兜底仅释放可能占用的并发槽位，不污染特定类型任务计数
    this.plugin.concurrencyLimiter.releaseSlot(normalizedPath);
  }

  public requestChunk(session: string, index: number, digest?: string) {
    if (!this.isAuth) return false;
    try {
      return this.client.Send("SyncChunk", { vault: this.plugin.settings.vault, session, index, digest, cancel: index < 0 });
    } catch (e) { dumpError("SyncChunk",e); return false; }
  }

  public confirmApplied(receipt?: string) {
    if (!receipt || !this.isAuth || this.temporary || this.plugin.syncState.direction) return;
    try { this.client.Send("SyncApplied", { vault: this.plugin.settings.vault, receipt }); }
    catch (error) { dumpError("SyncApplied", error); }
  }

  public sendClientInfo() {
    if (!this.client.isAuth) {
      return;
    }

    const clientName = this.plugin.getClientName();
    const isProtobufEnabled = this.plugin.settings.protobufEnabled !== false;

    if (!isProtobufEnabled) {
      // Reset client's Protobuf flag immediately to fallback to JSON format
      // 立即将客户端的 Protobuf 标志重置为 false 以退回到 JSON 格式
      this.client.useProtobuf = false;
    }

    this.Send(WSAction.ClientReceiveInfo, {
      name: clientName,
      version: this.plugin.manifest.version,
      type: CLIENT_TYPE,
      isDesktop: Platform.isDesktop,
      isMobile: Platform.isMobile,
      isPhone: Platform.isPhone,
      isTablet: Platform.isTablet,
      isMacOS: Platform.isMacOS,
      isWin: Platform.isWin,
      isLinux: Platform.isLinux,
      offlineSyncStrategy: this.plugin.settings.offlineSyncStrategy,
      protobuf: isProtobufEnabled,
    });
  }

  private getPendingStorageManagers(): string[] {
    const pending: string[] = [];
    if (!this.plugin.fileHashManager?.isReady()) {
      pending.push("fileHashManager");
    }
    if (
      this.plugin.settings.syncEnabled &&
      this.plugin.folderSnapshotManager &&
      !this.plugin.folderSnapshotManager.isReady()
    ) {
      pending.push("folderSnapshotManager");
    }
    if (
      this.plugin.settings.configSyncEnabled &&
      this.plugin.configHashManager &&
      !this.plugin.configHashManager.isReady()
    ) {
      pending.push("configHashManager");
    }
    return pending;
  }

  private areStorageManagersReady(): boolean {
    return this.getPendingStorageManagers().length === 0;
  }

  public async StartHandle() {
    const handleId = ++this.currentStartHandleId;
    const isStillValid = () =>
      handleId === this.currentStartHandleId && this.client.isAuth && this.isConnected();

    dump(`Service start handle, id: ${handleId}`);

    // 验收断言（设计稿 §5.2 第 2 点）：协商写入必须先于 StartHandle 调用完成——
    // 要么本连接已完成 pv2 协商（negotiated=true），要么服务端是不支持协商的 v1（协商字段维持默认值，
    // 后续走 stop-and-wait）。这里只做非阻断式告警，禁止把 handleStructuredMessage 里的协商写入移到
    // StartHandle() 调用之后。
    if (!this.plugin.syncState.negotiated) {
      dump(`[Negotiation] StartHandle entered without pv2 negotiation — treating server as v1 (stop-and-wait fallback)`);
    }

    if (!this.temporary && !this.hasAppliedStartupDelay) {
      this.hasAppliedStartupDelay = true;
      if (this.plugin.settings.startupDelay > 0) {
        dump(`Startup delay: ${this.plugin.settings.startupDelay}ms`);
        await new Promise((resolve) => window.setTimeout(resolve, this.plugin.settings.startupDelay));
      }
      if (!isStillValid()) {
        dump(`Service start handle cancelled, id: ${handleId}`);
        return;
      }
      await this.waitForMainThreadQuiescence(isStillValid, 2500);
    }

    if (!isStillValid()) {
      dump(`Service start handle cancelled, id: ${handleId}`);
      return;
    }

    // 等待本地存储管理器初始化完成 (fileHashManager / folderSnapshotManager / configHashManager)
    if (!this.areStorageManagersReady()) {
      dump(`Waiting for storage managers to be ready: ${this.getPendingStorageManagers().join(", ")}...`);

      // 最多等待 30 秒
      const maxWaitTime = 30000;
      const startTime = Date.now();

      while (!this.areStorageManagersReady()) {
        if (!isStillValid()) {
          dump(`Service start handle cancelled while waiting for storage managers (${this.getPendingStorageManagers().join(", ")}), id: ${handleId}`);
          return;
        }
        if (Date.now() - startTime > maxWaitTime) {
          dump(`Storage managers initialization timeout after ${maxWaitTime}ms: ${this.getPendingStorageManagers().join(", ")}`);
          showSyncNotice("同步索引管理器初始化超时,同步可能不稳定", 2500, { tone: "warning" });
          break;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 100));
      }

      if (!isStillValid()) {
        dump(`Service start handle cancelled after storage managers wait, id: ${handleId}`);
        return;
      }

      if (this.areStorageManagersReady()) {
        dump("Storage managers are ready, proceeding with sync");
      }
    }

    if (!isStillValid()) {
      dump(`Service start handle aborted (connection/auth lost), id: ${handleId}`);
      return;
    }

    const request = this.temporary;
    if (request) {
      window.clearTimeout(request.timer);
      const state = this.plugin.syncState;
      if (state.onRoundEnd) return;
      state.onRoundEnd = () => this.endTemporary();
      try {
        await handleSync(this.plugin, request.incremental, "note", request.direction);
      } finally {
        if (this.temporary === request && !state.activeSyncContext) this.endTemporary();
      }
      return;
    }

    if (this.connectOnly) {
      this.connectOnly = false;
      return;
    }
    this.plugin.isFirstSync = true;

    // 检查是否有用户手动触发的待执行同步 / Check if user manually triggered a pending sync
    const pendingType = this.plugin.syncState.pendingSyncType;
    this.plugin.syncState.pendingSyncType = null;

    const replay = this.plugin.syncState.pendingManualReplay;
    this.plugin.syncState.pendingManualReplay = undefined;
    if (this.plugin.unloaded) return;
    if (!pendingType && replay && this.plugin.settings.manualSyncEnabled &&
        replay.inScope() &&
        !this.plugin.isSyncing && !this.plugin.syncState.activeSyncContext) {
      void handleSync(this.plugin, replay.isLoadLastTime, replay.syncMode, undefined, replay.deepScan, true, true);
      return;
    }
    if (pendingType === "inventory") void startupInventorySync(this.plugin);
    else if (pendingType === "full") void startupFullSync(this.plugin);
    else if (pendingType === "quick") void startupSync(this.plugin, true);
    else if (!consumeQueuedManualSync?.(this.plugin) && !this.plugin.settings.manualSyncEnabled)
      void startupSync(this.plugin, false);
  }

  private cleanupCommitErrorState(
    msgAction: string,
    normalizedPath: string | null,
    rawPathStr: string | null,
    context: string | undefined,
    pageIndex: number | undefined,
    recordFailedNow: boolean
  ): { wasSyncPush: boolean; pushPageIndex: number | undefined } {
    if (!normalizedPath) {
      return { wasSyncPush: false, pushPageIndex: undefined };
    }
    let wasSyncPush = false;
    let pushPageIndex: number | undefined = undefined;
    let kind: ResourceKind = "note";

    if (msgAction.startsWith("Note")) {
      kind = "note";
      this.plugin.concurrencyLimiter?.releaseSlot?.(normalizedPath, msgAction.includes("Rename") ? "note" : "default");
      if (rawPathStr && rawPathStr !== normalizedPath) {
        this.plugin.concurrencyLimiter?.releaseSlot?.(rawPathStr, msgAction.includes("Rename") ? "note" : "default");
      }
      this.plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
      this.plugin.pendingNoteDeleteAcks.delete(normalizedPath);
      if (msgAction.includes("Delete")) {
        notifyPendingDeleteSettled?.(this.plugin, normalizedPath);
      }
      if (msgAction.includes("Rename")) {
        this.plugin.pendingNoteRenames.delete(normalizedPath);
      }
      wasSyncPush =
        this.plugin.syncState.pendingNotePushPaths.delete(normalizedPath) ||
        (rawPathStr !== null && this.plugin.syncState.pendingNotePushPaths.delete(rawPathStr)) ||
        this.plugin.syncState.pendingNotePushPageIndex.has(normalizedPath);
      pushPageIndex = this.plugin.syncState.pendingNotePushPageIndex.get(normalizedPath)
        ?? (rawPathStr ? this.plugin.syncState.pendingNotePushPageIndex.get(rawPathStr) : undefined);
      this.plugin.syncState.pendingNotePushPageIndex.delete(normalizedPath);
      if (rawPathStr) this.plugin.syncState.pendingNotePushPageIndex.delete(rawPathStr);
      if (!wasSyncPush && context && context === this.plugin.syncState.activeSyncContext && pageIndex !== undefined) {
        wasSyncPush = true;
        pushPageIndex = pageIndex;
      }
    } else if (msgAction.startsWith("Setting") || msgAction.startsWith("Config")) {
      kind = "setting";
      cancelConfigWrite(this.plugin, normalizedPath);
      clearConfigDeleteAck?.(this.plugin, normalizedPath);
      if (rawPathStr) clearConfigDeleteAck?.(this.plugin, rawPathStr);
      this.plugin.pendingConfigDeleteAcks?.delete(normalizedPath);
      if (rawPathStr) this.plugin.pendingConfigDeleteAcks?.delete(rawPathStr);
      this.plugin.concurrencyLimiter?.releaseSlot?.(normalizedPath);
      if (rawPathStr && rawPathStr !== normalizedPath) {
        this.plugin.concurrencyLimiter?.releaseSlot?.(rawPathStr);
      }
      wasSyncPush =
        this.plugin.syncState.pendingConfigPushPaths.delete(normalizedPath) ||
        (rawPathStr !== null && this.plugin.syncState.pendingConfigPushPaths.delete(rawPathStr)) ||
        this.plugin.syncState.pendingConfigPushPageIndex.has(normalizedPath);
      pushPageIndex = this.plugin.syncState.pendingConfigPushPageIndex.get(normalizedPath)
        ?? (rawPathStr ? this.plugin.syncState.pendingConfigPushPageIndex.get(rawPathStr) : undefined);
      this.plugin.syncState.pendingConfigPushPageIndex.delete(normalizedPath);
      if (rawPathStr) this.plugin.syncState.pendingConfigPushPageIndex.delete(rawPathStr);
      if (!wasSyncPush && context && context === this.plugin.syncState.activeSyncContext && pageIndex !== undefined) {
        wasSyncPush = true;
        pushPageIndex = pageIndex;
      }
    } else if (msgAction.startsWith("File")) {
      kind = "file";
      this.plugin.syncState.pendingFileSendSnapshots.delete(normalizedPath);
      this.plugin.pendingFileDeleteAcks.delete(normalizedPath);
      if (msgAction.includes("Delete")) {
        notifyPendingDeleteSettled?.(this.plugin, normalizedPath);
      }
      if (msgAction.includes("Rename")) {
        const idx = this.plugin.pendingFileRenames.findIndex(item => normalizePath(item.newPath) === normalizedPath);
        if (idx !== -1) this.plugin.pendingFileRenames.splice(idx, 1);
      }
      this.plugin.concurrencyLimiter?.releaseSlot?.(normalizedPath, msgAction.includes("Rename") ? "file" : "default");
      this.plugin.concurrencyLimiter?.releaseSlot?.(`download_${normalizedPath}`);
      if (rawPathStr && rawPathStr !== normalizedPath) {
        this.plugin.concurrencyLimiter?.releaseSlot?.(rawPathStr);
        this.plugin.concurrencyLimiter?.releaseSlot?.(`download_${rawPathStr}`);
      }
      wasSyncPush =
        this.plugin.syncState.pendingFilePushPaths.delete(normalizedPath) ||
        (rawPathStr !== null && this.plugin.syncState.pendingFilePushPaths.delete(rawPathStr)) ||
        this.plugin.syncState.pendingFilePushPageIndex.has(normalizedPath);
      pushPageIndex = this.plugin.syncState.pendingFilePushPageIndex.get(normalizedPath)
        ?? (rawPathStr ? this.plugin.syncState.pendingFilePushPageIndex.get(rawPathStr) : undefined);
      this.plugin.syncState.pendingFilePushPageIndex.delete(normalizedPath);
      if (rawPathStr) this.plugin.syncState.pendingFilePushPageIndex.delete(rawPathStr);
      if (!wasSyncPush && context && context === this.plugin.syncState.activeSyncContext && pageIndex !== undefined) {
        wasSyncPush = true;
        pushPageIndex = pageIndex;
      }
    } else if (msgAction.startsWith("Folder")) {
      kind = "folder";
      clearPendingFolderRenamePath(this.plugin, normalizedPath);
      clearPendingFolderDeletePath?.(this.plugin, normalizedPath || undefined);
      if (recordFailedNow && !msgAction.includes("Delete") && !msgAction.includes("Rename")) {
        notifyFolderCommitSettled?.(this.plugin, normalizedPath, false);
      }
      this.plugin.concurrencyLimiter?.releaseSlot?.(normalizedPath);
      if (context && context === this.plugin.syncState.activeSyncContext) {
        wasSyncPush = true;
        pushPageIndex = pageIndex;
      }
    }

    if (recordFailedNow && wasSyncPush) {
      if (kind === "note") this.plugin.noteSyncTasks.failed++;
      else if (kind === "file") this.plugin.fileSyncTasks.failed++;
      else if (kind === "setting") this.plugin.configSyncTasks.failed++;
      else if (kind === "folder") this.plugin.folderSyncTasks.failed++;
      this.plugin.recordSyncCompleted(kind, pushPageIndex);
    }
    return { wasSyncPush, pushPageIndex };
  }

  private async handleStructuredRevisionConflict(
    msgAction: string,
    data: StructuredMessageData,
    kind: ResourceKind,
    conflict: ConflictSnapshot,
    opts: {
      normalizedPath: string;
      pushMeta: { wasSyncPush: boolean; pushPageIndex: number | undefined };
      noteSnapshot?: { mtime: number; size: number; commitBaseHash?: string; sentEmpty?: boolean };
      pendingRenameOldPath?: string;
    }
  ): Promise<void> {
    const requested = opts.normalizedPath || conflict.path;
    // An edit can be rejected after its file moved. Attach both versions to the
    // surviving note and suppress stale source replay until the user resolves it.
    const movedTo = kind === "note" && msgAction === WSAction.NoteCommitAck
      ? this.plugin.syncOutbox?.destination(requested) : undefined;
    const path = movedTo ?? requested;
    const renameOldPath = movedTo ? requested : opts.pendingRenameOldPath ? normalizePath(opts.pendingRenameOldPath) : "";
    const { wasSyncPush, pushPageIndex } = opts.pushMeta;
    const recordFailureIfPush = () => {
      if (!wasSyncPush) return;
      // Conflict snapshots are warnings: keep the processed count but classify as warned.
      // 冲突快照属于告警：保留完成计数，但归类为 warned。
      if (kind === "note") { this.plugin.noteSyncTasks.failed++; this.plugin.noteSyncTasks.warned = (this.plugin.noteSyncTasks.warned ?? 0) + 1; }
      else if (kind === "file") { this.plugin.fileSyncTasks.failed++; this.plugin.fileSyncTasks.warned = (this.plugin.fileSyncTasks.warned ?? 0) + 1; }
      else if (kind === "setting") { this.plugin.configSyncTasks.failed++; this.plugin.configSyncTasks.warned = (this.plugin.configSyncTasks.warned ?? 0) + 1; }
      else if (kind === "folder") { this.plugin.folderSyncTasks.failed++; this.plugin.folderSyncTasks.warned = (this.plugin.folderSyncTasks.warned ?? 0) + 1; }
      this.plugin.recordSyncCompleted(kind, pushPageIndex);
    };

    if (conflict.cause === "modified" || conflict.cause === "already_exists") {
      if (kind === "note" && path) {
        const vault = this.plugin.app.vault;
        const file = vault.getFileByPath?.(path);
        // PR #326 (vNext 1-RTT empty-note auto-fill):
        // When an unsynced 0-byte note commits with baseHash="absent" and the server reports
        // already_exists, verify under path lock that the local file is still empty and unchanged:
        // - inline content (<=256 KiB): write directly to disk, update hash/mtime/revision, zero modal/error!
        // - omitted content (>256 KiB): issue NoteRePush (existence is confirmed, so no NoteSyncDelete risk).
        // - user typed during the 1 RTT: fall through seamlessly to normal conflict merge (zero lost keystrokes).
        const isEmptyAbsentCommit =
          conflict.cause === "already_exists" &&
          opts.noteSnapshot?.commitBaseHash === REVISION_ABSENT &&
          opts.noteSnapshot?.sentEmpty === true;
        if (isEmptyAbsentCommit && file) {
          const scope = conflictScope(this.plugin);
          const snapMtime = opts.noteSnapshot!.mtime;
          const snapSize = opts.noteSnapshot!.size;
          const withPathLock = this.plugin.lockManager?.withLock
            ? <T>(fn: () => Promise<T>) => this.plugin.lockManager.withLock(path, fn, { maxRetries: 5, retryInterval: 50 })
            : <T>(fn: () => Promise<T>) => fn();
          const outcome = await withPathLock(async (): Promise<"filled" | "repushed" | "diverged" | "skipped"> => {
            if (this.plugin.unloaded || scope !== conflictScope(this.plugin)) return "skipped";
            const latestFile = vault.getFileByPath?.(path);
            if (!latestFile) return "skipped";
            if (this.plugin.syncState.pendingNoteSendSnapshots.has(path)) return "diverged";
            if (latestFile.stat.mtime !== snapMtime || latestFile.stat.size !== snapSize) return "diverged";
            const localContent = await vault.read(latestFile);
            if (this.plugin.unloaded || scope !== conflictScope(this.plugin)) return "skipped";
            if (
              this.plugin.conflictChoices?.has(path) ||
              localContent !== "" ||
              vault.getFileByPath?.(path) !== latestFile ||
              latestFile.stat.mtime !== snapMtime ||
              latestFile.stat.size !== snapSize ||
              this.plugin.syncState.pendingNoteSendSnapshots.has(path)
            ) {
              return "diverged";
            }
            if (!conflict.contentOmitted && typeof conflict.content === "string") {
              this.plugin.addIgnoredFile?.(path);
              try {
                await vault.modify(latestFile, conflict.content, {
                  ...(conflict.ctime && conflict.ctime > 0 ? { ctime: conflict.ctime } : {}),
                  ...(conflict.mtime && conflict.mtime > 0 ? { mtime: conflict.mtime } : {}),
                });
              } finally {
                window.setTimeout(() => this.plugin.removeIgnoredFile?.(path), 500);
              }
              const confirmedHash = conflict.contentHash || await hashContentAsync(conflict.content);
              const updatedFile = vault.getFileByPath?.(path);
              const nextMtime = conflict.mtime || updatedFile?.stat?.mtime || Date.now();
              const fallbackBytes = typeof TextEncoder !== "undefined"
                ? new TextEncoder().encode(conflict.content).byteLength
                : conflict.content.length;
              const nextSize = (updatedFile?.stat?.size && updatedFile.stat.size > 0)
                ? updatedFile.stat.size
                : fallbackBytes;
              this.plugin.fileHashManager?.setFileHash?.(path, confirmedHash, nextMtime, nextSize);
              this.plugin.lastSyncMtime?.set?.(path, conflict.lastTime || nextMtime);
              if (isLiveRevision(conflict.revision)) {
                setCachedRevision(this.plugin, "note", path, conflict.revision);
              }
              this.plugin.pendingNoteModifies?.delete?.(path);
              if (this.plugin.pendingNoteModifies) {
                this.plugin.localStorageManager?.savePending?.("pendingNoteModifies", this.plugin.pendingNoteModifies);
              }
              this.plugin.syncState.dropConflict(
                path,
                () => this.plugin.localStorageManager?.setConflictedPaths?.(this.plugin.syncState.conflictedPaths),
                () => this.plugin.statusBarManager?.updateConflictBadge?.()
              );
              if (typeof clearRenameConflictSourceByNewPath === "function") {
                clearRenameConflictSourceByNewPath(this.plugin, path);
              }
              SyncLogManager.getInstance().resolveFailures?.(
                ["TransferRetry", "ScanRetry", "IndexRecovery", "NoteModify", "NoteModifyAck", "NoteCommit", "NoteCommitAck", "NoteModifyConflict", "NoteDeleteConflict", "NoteManualMergeConflict"],
                path,
                this.plugin.settings.vault
              );
              this.plugin.smartSync?.ackStructural?.(path);
              dump(`[vNext] Silently auto-filled empty unsynced note from inline conflict snapshot: ${path}`);
              return "filled";
            }
            if (conflict.contentOmitted) {
              this.plugin.pendingNoteModifies?.delete?.(path);
              if (this.plugin.pendingNoteModifies) {
                this.plugin.localStorageManager?.savePending?.("pendingNoteModifies", this.plugin.pendingNoteModifies);
              }
              markEmptyNoteAutoFill(this.plugin, path);
              dump(`[vNext] Empty unsynced note exists on server (>256 KiB omitted); requesting NoteRePush: ${path}`);
              void this.plugin.websocket.SendMessage("NoteRePush", {
                vault: this.plugin.settings.vault,
                path,
                pathHash: hashContent(path),
              });
              return "repushed";
            }
            return "diverged";
          }).catch((error) => {
            dump("[vNext] Failed during empty-note auto-fill lock; falling back to conflict handling:", error);
            return "diverged" as const;
          });
          if (outcome === "filled" || outcome === "repushed" || outcome === "skipped") {
            if (wasSyncPush) this.plugin.recordSyncCompleted("note", pushPageIndex);
            return;
          }
        }
        if (file && !conflict.contentOmitted && typeof conflict.content === "string") {
          const scope = conflictScope(this.plugin);
          const { mtime, size } = file.stat;
          try {
            const localContent = await vault.read(file);
            if (this.plugin.unloaded || scope !== conflictScope(this.plugin)) return;
            if (
              !this.plugin.conflictChoices?.has(path) &&
              localContent === conflict.content &&
              file === vault.getFileByPath(path) &&
              mtime === file.stat.mtime &&
              size === file.stat.size &&
              !this.plugin.syncState.pendingNoteSendSnapshots.has(path)
            ) {
              // For NoteCommitRename: identical content means ZERO unseen remote edits on oldPath,
              // NOT that the rename already happened! Retry noteRename with the freshly cached
              // authoritative revision so oldPath is actually moved on the server instead of
              // staying alive and getting pulled back as a duplicate on the next sync.
              if (movedTo || msgAction.includes("Rename")) {
                const effectiveOldPath = renameOldPath || (conflict.path && normalizePath(conflict.path) !== path ? normalizePath(conflict.path) : "");
                const healKey = `note:${path}`;
                const healAttempts = this.getRenameHealAttempts();
                const attempts = healAttempts.get(healKey) ?? 0;
                if (
                  effectiveOldPath &&
                  effectiveOldPath !== path &&
                  !vault.getFileByPath?.(effectiveOldPath) &&
                  !this.plugin.settings.readonlySyncEnabled &&
                  this.plugin.settings.syncEnabled &&
                  typeof noteRename === "function" &&
                  attempts < MAX_RENAME_HEAL_ATTEMPTS
                ) {
                  healAttempts.set(healKey, attempts + 1);
                  dump("[vNext] Silently retrying NoteCommitRename after stale source revision (identical content):", {
                    oldPath: effectiveOldPath,
                    newPath: path,
                    attempt: attempts + 1,
                  });
                  await noteRename(file, effectiveOldPath, this.plugin, false);
                  return;
                }
                healAttempts.delete(healKey);
              } else {
                // Identical content on NoteCommit: silently auto-converge with zero user interruption!
                const confirmedHash = conflict.contentHash || await hashContentAsync(localContent);
                this.plugin.fileHashManager?.setFileHash?.(path, confirmedHash, mtime, size);
                this.plugin.lastSyncMtime?.set?.(path, conflict.lastTime || conflict.mtime || mtime);
                this.plugin.pendingNoteModifies?.delete?.(path);
                if (this.plugin.pendingNoteModifies) {
                  this.plugin.localStorageManager?.savePending?.("pendingNoteModifies", this.plugin.pendingNoteModifies);
                }
                this.plugin.syncState.dropConflict(
                  path,
                  () => this.plugin.localStorageManager?.setConflictedPaths?.(this.plugin.syncState.conflictedPaths),
                  () => this.plugin.statusBarManager?.updateConflictBadge?.()
                );
                if (typeof clearRenameConflictSourceByNewPath === "function") {
                  clearRenameConflictSourceByNewPath(this.plugin, path);
                }
                SyncLogManager.getInstance().resolveFailures?.(
                  ["TransferRetry", "ScanRetry", "IndexRecovery", "NoteModify", "NoteModifyAck", "NoteCommit", "NoteCommitAck", "NoteModifyConflict", "NoteDeleteConflict", "NoteManualMergeConflict"],
                  path,
                  this.plugin.settings.vault
                );
                this.plugin.smartSync?.ackStructural?.(path);
                if (wasSyncPush) this.plugin.recordSyncCompleted("note", pushPageIndex);
                return;
              }
            }
          } catch (error) {
            dump("[vNext] Unable to read local note during REVISION_CHANGED check:", error);
          }
        }
        // Divergent note conflict: hand off cleanly to existing conflict resolution flow with authoritative snapshot.
        // If this was a NoteCommitRename whose remote oldPath diverged, suppress oldPath from missingNotes
        // resurrection until the conflict on newPath is resolved.
        if (movedTo || msgAction.includes("Rename")) {
          const effectiveOldPath = renameOldPath || (conflict.path && normalizePath(conflict.path) !== path ? normalizePath(conflict.path) : "");
          if (effectiveOldPath && effectiveOldPath !== path && typeof registerRenameConflictSource === "function") {
            registerRenameConflictSource(this.plugin, effectiveOldPath, path);
          }
        }
        if (!conflict.contentOmitted && typeof conflict.content === "string") {
          const serverHash = conflict.contentHash || await hashContentAsync(conflict.content);
          await this.handleConflictError({
            ...data,
            data: {
              path,
              serverContent: conflict.content,
              serverHash,
              serverMtime: conflict.mtime || 0,
              serverClientName: conflict.clientName,
              serverRevision: conflict.revision,
            },
          }, true);
        } else {
          dump("[vNext] Note conflict with omitted content:", { path, cause: conflict.cause, revision: conflict.revision });
          SyncLogManager.getInstance().addLog("receive", "NoteModifyConflict", $("ui.log.conflict.note_modified"), "warning", path, this.plugin.settings.vault);
          showSyncNotice($("ui.status.conflict", { path }), 10000, { tone: "warning" });
        }
        if (wasSyncPush) this.plugin.recordSyncCompleted("note", pushPageIndex);
        return;
      }

      if (kind === "setting" && path) {
        let localContent: string | undefined;
        try {
          const virtualPrefix = this.plugin.localStorageManager?.syncPathPrefix;
          if (virtualPrefix && path.startsWith(virtualPrefix)) {
            localContent = this.plugin.localStorageManager?.getStorageSnapshot?.(path)?.text;
          } else if (await this.plugin.app.vault.adapter?.exists?.(path)) {
            localContent = await this.plugin.app.vault.adapter.read(path);
          }
        } catch (error) {
          dump("[vNext] Unable to read local config during REVISION_CHANGED check:", error);
        }
        if (!this.plugin.conflictChoices?.has(path) && !conflict.contentOmitted && typeof conflict.content === "string" && localContent === conflict.content) {
          const confirmedHash = conflict.contentHash || await hashContentAsync(localContent);
          const stat = await this.plugin.app.vault.adapter?.stat?.(path).catch(() => null);
          const mtime = stat?.mtime || conflict.mtime || Date.now();
          const size = stat?.size || localContent.length;
          if (this.plugin.configHashManager?.isReady?.()) {
            this.plugin.configHashManager.setFileHash(path, confirmedHash, mtime, size);
            this.plugin.configHashManager.confirm?.(path, confirmedHash);
          }
          this.plugin.lastSyncMtime?.set?.(path, conflict.lastTime || mtime);
          this.plugin.pendingConfigModifies?.delete?.(path);
          if (this.plugin.pendingConfigModifies) {
            this.plugin.localStorageManager?.savePending?.("pendingConfigModifies", this.plugin.pendingConfigModifies);
          }
          if (this.plugin.configConflictManager?.has?.(path)) {
            await this.plugin.configConflictManager.drop(path, true);
          }
          SyncLogManager.getInstance().resolveFailures?.(
            ["TransferRetry", "ScanRetry", "IndexRecovery", "ConfigModify", "SettingModify", "SettingModifyAck", "SettingCommit", "SettingCommitAck", "ConfigModifyConflict"],
            path,
            this.plugin.settings.vault
          );
          if (wasSyncPush) this.plugin.recordSyncCompleted("setting", pushPageIndex);
          return;
        }
        this.plugin.pendingConfigModifies?.delete?.(path);
        if (this.plugin.pendingConfigModifies) {
          this.plugin.localStorageManager?.savePending?.("pendingConfigModifies", this.plugin.pendingConfigModifies);
        }
        if (
          this.plugin.configConflictManager?.recordConflict &&
          !conflict.contentOmitted &&
          typeof conflict.content === "string"
        ) {
          await this.plugin.configConflictManager.recordConflict({
            path,
            localContent: localContent ?? "",
            remoteContent: conflict.content,
            remoteHash: conflict.contentHash || "",
            remoteRevision: conflict.revision || undefined,
            remoteMtime: conflict.mtime || 0,
            remoteClientName: conflict.clientName,
            remoteCtime: conflict.ctime || 0,
            reason: "modify",
          });
        } else {
          SyncLogManager.getInstance().addLog("receive", "ConfigModifyConflict", $("ui.log.conflict.config_modified"), "warning", path, this.plugin.settings.vault);
          showSyncNotice($("ui.status.config_conflict_protected", { path }), 8000, { tone: "warning" });
        }
        recordFailureIfPush();
        return;
      }

      if (kind === "file" && path) {
        this.plugin.pendingUploadHashes?.delete?.(path);
        if (this.plugin.pendingUploadHashes) {
          this.plugin.localStorageManager?.savePending?.("pendingUploadHashes", this.plugin.pendingUploadHashes);
        }
        dump("[vNext] Divergent attachment conflict:", { path, cause: conflict.cause, revision: conflict.revision });
        SyncLogManager.getInstance().addLog("receive", msgAction, $("ui.log.conflict.attachment_changed"), "warning", path, this.plugin.settings.vault, {cause: "attachment_changed"});
        showSyncNotice($("ui.status.conflict", { path }), 10000, { tone: "warning" });
        recordFailureIfPush();
        return;
      }

      if (kind === "folder" && path && !msgAction.includes("Delete") && !msgAction.includes("Rename")) {
        notifyFolderCommitSettled?.(this.plugin, path, false);
      }
      recordFailureIfPush();
      return;
    }

    if (conflict.cause === "deleted") {
      // Tombstone revision is already recorded; never silently resurrect or overwrite!
      if (path) {
        if (kind === "note") {
          this.plugin.pendingNoteModifies?.delete?.(path);
          if (this.plugin.pendingNoteModifies) {
            this.plugin.localStorageManager?.savePending?.("pendingNoteModifies", this.plugin.pendingNoteModifies);
          }
          const vault = this.plugin.app?.vault;
          const file = vault?.getFileByPath?.(path);
          if (file && vault?.adapter) {
            try {
              const scope = conflictScope(this.plugin);
              const localContent = await vault.read(file).catch(() => "");
              const conflictDir = conflictDirectory(this.plugin);
              await ensureConflictDirectory(this.plugin, conflictDir);
              const stem = conflictBackupStem(path);
              const emptyHash = await hashContentAsync("");
              await vault.adapter.write(`${conflictDir}/${stem}.base.md`, localContent);
              await vault.adapter.write(`${conflictDir}/${stem}.remote.md`, "");
              await vault.adapter.write(`${conflictDir}/${stem}.meta.json`, JSON.stringify({
                path,
                serverHash: emptyHash,
                ...(conflict.revision ? { serverRevision: conflict.revision } : {}),
                remoteMtime: conflict.mtime || conflict.lastTime || 0,
                remoteClientName: conflict.clientName,
                remoteDeleted: true,
                reason: "delete",
                updatedAt: Date.now(),
              }));
              if (scope === conflictScope(this.plugin)) {
                this.plugin.syncState.conflictedPaths.add(path);
                this.plugin.syncOutbox?.conflict(path);
                this.plugin.syncState.newConflictedPathsThisRound.add(path);
                this.plugin.localStorageManager?.setConflictedPaths?.(this.plugin.syncState.conflictedPaths);
                this.plugin.statusBarManager?.updateConflictBadge?.();
              }
            } catch (error) {
              dumpError("[vNext] Failed to persist remote-deleted note conflict snapshot:", error);
            }
          }
        } else if (kind === "file") {
          this.plugin.pendingUploadHashes?.delete?.(path);
          if (this.plugin.pendingUploadHashes) {
            this.plugin.localStorageManager?.savePending?.("pendingUploadHashes", this.plugin.pendingUploadHashes);
          }
        } else if (kind === "setting") {
          this.plugin.pendingConfigModifies?.delete?.(path);
          if (this.plugin.pendingConfigModifies) {
            this.plugin.localStorageManager?.savePending?.("pendingConfigModifies", this.plugin.pendingConfigModifies);
          }
          if (this.plugin.configConflictManager?.recordConflict) {
            let localContent: string | undefined;
            try {
              const virtualPrefix = this.plugin.localStorageManager?.syncPathPrefix;
              if (virtualPrefix && path.startsWith(virtualPrefix)) {
                localContent = this.plugin.localStorageManager?.getStorageSnapshot?.(path)?.text;
              } else if (await this.plugin.app.vault.adapter?.exists?.(path)) {
                localContent = await this.plugin.app.vault.adapter.read(path);
              }
            } catch (error) {
              dump("[vNext] Unable to read local config during deleted conflict:", error);
            }
            if (localContent !== undefined) {
              await this.plugin.configConflictManager.recordConflict({
                path,
                localContent,
                remoteContent: "",
                remoteHash: "",
                remoteRevision: conflict.revision || undefined,
                remoteMtime: conflict.mtime || conflict.lastTime || 0,
                remoteClientName: conflict.clientName,
                remoteDeleted: true,
                reason: "delete",
              });
            }
          }
        } else if (kind === "folder" && !msgAction.includes("Delete") && !msgAction.includes("Rename")) {
          notifyFolderCommitSettled?.(this.plugin, path, false);
        }
        dump("[vNext] Commit blocked by remote tombstone (no silent resurrection):", { path, kind, revision: conflict.revision });
        SyncLogManager.getInstance().addLog(
          "receive",
          kind === "note" ? "NoteDeleteConflict" : msgAction,
          $("ui.log.conflict.remote_deleted"),
          "warning",
          path,
          this.plugin.settings.vault, {cause: "remote_deleted"}
        );
        showSyncNotice($("ui.status.conflict_protected_delete", { path }), 10000, { tone: "warning" });
      }
      recordFailureIfPush();
      return;
    }

    // Silent bounded auto-heal for nested FolderCommit `parent_missing`:
    // commit missing parent folder(s) top-down and retry child cleanly without surfacing scary errors.
    if (
      kind === "folder" &&
      conflict.cause === "parent_missing" &&
      !msgAction.includes("Delete") &&
      !msgAction.includes("Rename")
    ) {
      const childPath = opts.normalizedPath;
      const missingParentPath = conflict.path ? normalizePath(conflict.path) : "";
      const canHeal = Boolean(
        childPath &&
        missingParentPath &&
        childPath.startsWith(missingParentPath + "/") &&
        !this.plugin.unloaded &&
        this.plugin.settings.syncEnabled &&
        !this.plugin.settings.readonlySyncEnabled &&
        !isFolderSyncPathExcluded(childPath, this.plugin) &&
        !isFolderSyncPathExcluded(missingParentPath, this.plugin) &&
        typeof ensureFolderCommitted === "function" &&
        typeof folderModify === "function"
      );
      const childEntry = canHeal ? this.plugin.app?.vault?.getAbstractFileByPath?.(childPath) : null;
      const parentEntry = canHeal ? this.plugin.app?.vault?.getAbstractFileByPath?.(missingParentPath) : null;
      const healAttempts = this.getFolderParentHealAttempts();
      const attempts = childPath ? (healAttempts.get(childPath) ?? 0) : 0;

      if (canHeal && isVaultFolder(childEntry) && isVaultFolder(parentEntry) && attempts < MAX_FOLDER_PARENT_HEAL_ATTEMPTS) {
        healAttempts.set(childPath, attempts + 1);
        // Evict any stale live cached revision for the missing parent so ensureFolderCommitted commits it fresh.
        if (isLiveRevision(getCachedRevision(this.plugin, "folder", missingParentPath))) {
          deleteCachedRevision(this.plugin, "folder", missingParentPath);
        }
        dump("[vNext] Silently auto-healing parent_missing for folder commit:", {
          childPath,
          missingParentPath,
          attempt: attempts + 1,
          maxAttempts: MAX_FOLDER_PARENT_HEAL_ATTEMPTS,
        });
        const parentOk = await ensureFolderCommitted(parentEntry, this.plugin);
        if (this.plugin.unloaded || !this.plugin.settings.syncEnabled || this.plugin.settings.readonlySyncEnabled) {
          notifyFolderCommitSettled?.(this.plugin, childPath, false);
          return;
        }
        if (parentOk) {
          const latestChild = this.plugin.app?.vault?.getAbstractFileByPath?.(childPath);
          if (isVaultFolder(latestChild) && !isFolderSyncPathExcluded(childPath, this.plugin)) {
            await folderModify(latestChild, this.plugin, false);
            return;
          }
          // Child folder no longer exists locally; no need to log an error.
          healAttempts.delete(childPath);
          notifyFolderCommitSettled?.(this.plugin, childPath, false);
          if (wasSyncPush) this.plugin.recordSyncCompleted("folder", pushPageIndex);
          return;
        }
      }
      if (childPath) {
        healAttempts.delete(childPath);
      }
    }

    // Silent bounded auto-heal for FolderCommitDelete `folder_not_empty`:
    // when deleting a nested folder tree, descendant note/file/subfolder deletes
    // may still be settling on the server. Wait for them and retry silently before
    // surfacing an error, while immediately reporting genuinely non-empty remote
    // folders that had no local descendant deletions.
    if (
      kind === "folder" &&
      conflict.cause === "folder_not_empty" &&
      msgAction.includes("Delete") &&
      path
    ) {
      const normalizedFolderPath = normalizePath(path);
      const stillAbsentLocally = !this.plugin.app?.vault?.getAbstractFileByPath?.(normalizedFolderPath);
      const hasDescendantActivity =
        (countPendingDescendantDeletes?.(this.plugin, normalizedFolderPath) ?? 0) > 0 ||
        (hadRecentDescendantDelete?.(this.plugin, normalizedFolderPath) ?? false);
      const canHeal = Boolean(
        normalizedFolderPath &&
        stillAbsentLocally &&
        hasDescendantActivity &&
        !this.plugin.unloaded &&
        this.plugin.settings.syncEnabled &&
        !this.plugin.settings.readonlySyncEnabled &&
        !isFolderSyncPathExcluded(normalizedFolderPath, this.plugin) &&
        typeof folderDeleteByPath === "function"
      );
      const healAttempts = this.getFolderNotEmptyHealAttempts();
      const attempts = normalizedFolderPath ? (healAttempts.get(normalizedFolderPath) ?? 0) : 0;

      if (canHeal && attempts < MAX_FOLDER_NOT_EMPTY_HEAL_ATTEMPTS) {
        healAttempts.set(normalizedFolderPath, attempts + 1);
        const backoffMs =
          FOLDER_NOT_EMPTY_HEAL_BACKOFF_MS[attempts] ??
          FOLDER_NOT_EMPTY_HEAL_BACKOFF_MS[FOLDER_NOT_EMPTY_HEAL_BACKOFF_MS.length - 1];
        this.cancelFolderNotEmptyHeal(normalizedFolderPath, false);
        const releaseHealTrack = beginPendingDeleteTrack?.(this.plugin, normalizedFolderPath);
        dump("[vNext] Silently auto-healing folder_not_empty for nested folder delete:", {
          path: normalizedFolderPath,
          attempt: attempts + 1,
          maxAttempts: MAX_FOLDER_NOT_EMPTY_HEAL_ATTEMPTS,
          backoffMs,
        });
        const timers = this.getFolderNotEmptyHealTimers();
        const timer = window.setTimeout(() => {
          const currentEntry = timers.get(normalizedFolderPath);
          if (currentEntry?.timer === timer) {
            timers.delete(normalizedFolderPath);
          }
          void (async () => {
            try {
              if (
                this.plugin.unloaded ||
                !this.plugin.settings.syncEnabled ||
                this.plugin.settings.readonlySyncEnabled ||
                !this.client.isAuth ||
                isFolderSyncPathExcluded(normalizedFolderPath, this.plugin) ||
                this.plugin.app?.vault?.getAbstractFileByPath?.(normalizedFolderPath)
              ) {
                healAttempts.delete(normalizedFolderPath);
                return;
              }
              await waitForDescendantDeletesSettled?.(this.plugin, normalizedFolderPath);
              if (
                this.plugin.unloaded ||
                !this.plugin.settings.syncEnabled ||
                this.plugin.settings.readonlySyncEnabled ||
                !this.client.isAuth ||
                isFolderSyncPathExcluded(normalizedFolderPath, this.plugin) ||
                this.plugin.app?.vault?.getAbstractFileByPath?.(normalizedFolderPath)
              ) {
                healAttempts.delete(normalizedFolderPath);
                return;
              }
              await folderDeleteByPath(normalizedFolderPath, this.plugin);
            } catch (error: unknown) {
              dump("[vNext] folder_not_empty auto-heal retry failed:", { path: normalizedFolderPath, error });
            } finally {
              releaseHealTrack?.();
            }
          })();
        }, backoffMs);
        timers.set(normalizedFolderPath, { timer, release: releaseHealTrack });
        return;
      }
      if (normalizedFolderPath) {
        this.cancelFolderNotEmptyHeal(normalizedFolderPath, true);
        this.plugin.syncOutbox?.keepPopulatedFolder(normalizedFolderPath);
        if (hasDescendantActivity && !stillAbsentLocally) {
          // Folder was recreated locally while an older nested delete was settling; no error needed.
          if (wasSyncPush) this.plugin.recordSyncCompleted("folder", pushPageIndex);
          return;
        }
      }
    }

    // Silent bounded auto-heal for *CommitRename `target_exists` against a server tombstone:
    // moving a note/file/folder onto a path that was deleted in an earlier session returns
    // `target_exists` with `deleted: true` and `revision: "deleted:<ts>"` (already cached above).
    // Retry the rename once with that authoritative targetBaseHash so the move succeeds cleanly
    // instead of abandoning oldPath on the server and pulling it back as a duplicate on next sync.
    if (
      msgAction.includes("Rename") &&
      conflict.cause === "target_exists" &&
      conflict.deleted &&
      isTombstoneRevision(conflict.revision) &&
      path &&
      renameOldPath &&
      renameOldPath !== path &&
      !this.plugin.unloaded &&
      this.plugin.settings.syncEnabled &&
      !this.plugin.settings.readonlySyncEnabled
    ) {
      const healKey = `${kind}:${path}`;
      const healAttempts = this.getRenameHealAttempts();
      const attempts = healAttempts.get(healKey) ?? 0;
      const vault = this.plugin.app?.vault;
      if (attempts < MAX_RENAME_HEAL_ATTEMPTS && !vault?.getAbstractFileByPath?.(renameOldPath)) {
        if (kind === "note" && typeof noteRename === "function") {
          const targetFile = vault?.getFileByPath?.(path);
          if (targetFile) {
            healAttempts.set(healKey, attempts + 1);
            dump("[vNext] Silently retrying NoteCommitRename onto server tombstone:", {
              oldPath: renameOldPath,
              newPath: path,
              targetBaseHash: conflict.revision,
              attempt: attempts + 1,
            });
            await noteRename(targetFile, renameOldPath, this.plugin, false);
            return;
          }
        } else if (kind === "file" && typeof fileRename === "function") {
          const targetFile = vault?.getFileByPath?.(path);
          if (targetFile) {
            healAttempts.set(healKey, attempts + 1);
            dump("[vNext] Silently retrying FileCommitRename onto server tombstone:", {
              oldPath: renameOldPath,
              newPath: path,
              targetBaseHash: conflict.revision,
              attempt: attempts + 1,
            });
            await fileRename(targetFile, renameOldPath, this.plugin, false);
            return;
          }
        } else if (kind === "folder" && typeof folderRename === "function") {
          const targetFolder = vault?.getAbstractFileByPath?.(path);
          if (isVaultFolder(targetFolder)) {
            healAttempts.set(healKey, attempts + 1);
            dump("[vNext] Silently retrying FolderCommitRename onto server tombstone:", {
              oldPath: renameOldPath,
              newPath: path,
              targetBaseHash: conflict.revision,
              attempt: attempts + 1,
            });
            await folderRename(targetFolder, renameOldPath, this.plugin, false);
            return;
          }
        }
      }
      healAttempts.delete(healKey);
    }

    // target_exists / folder_not_empty / parent_missing (unhealable or retries exhausted) / not_found / other
    if (kind === "folder" && path && !msgAction.includes("Delete") && !msgAction.includes("Rename")) {
      notifyFolderCommitSettled?.(this.plugin, path, false);
    }
    dump("[vNext] Structural/precondition conflict:", { msgAction, kind, path, cause: conflict.cause, revision: conflict.revision });
    SyncLogManager.getInstance().addLog(
      "receive",
      msgAction,
      $(conflictCauseMessageKey(conflict.cause)),
      "error",
      path || undefined,
      this.plugin.settings.vault, {cause: conflict.cause}
    );
    recordFailureIfPush();
  }

  private async handleConflictError(data: StructuredMessageData, forceManualConflict = false) {
    const payloadData = data.data;
    let path = "";
    let serverContent = "";
    let hasServerContent = false;
    let baseContent = "";
    let serverHash = "";
    let serverRevision = "";
    let remoteMtime = 0;
    let remoteClientName: string | undefined;

    if (payloadData && typeof payloadData === "object") {
      const rawPath = payloadData.path ?? payloadData.Path;
      if (typeof rawPath === "string") {
        path = normalizePath(rawPath);
      }
      const time = Number(payloadData.serverMtime ?? payloadData.ServerMtime ?? payloadData.remoteMtime ?? payloadData.RemoteMtime);
      if (Number.isSafeInteger(time) && time > 0) remoteMtime = time;
      const name = payloadData.serverClientName ?? payloadData.remoteClientName ?? payloadData.clientName;
      if (typeof name === "string") remoteClientName = name.trim() || undefined;
      const rawServerContent = payloadData.serverContent ?? payloadData.ServerContent;
      if (typeof rawServerContent === "string") {
        serverContent = rawServerContent;
        hasServerContent = true;
      }
      const rawBaseContent = payloadData.baseContent ?? payloadData.BaseContent;
      if (typeof rawBaseContent === "string") {
        baseContent = rawBaseContent;
      }
      const rawServerHash = payloadData.serverHash ?? payloadData.ServerHash;
      if (typeof rawServerHash === "string") {
        serverHash = rawServerHash;
      } else if (typeof rawServerHash === "number") {
        serverHash = String(rawServerHash);
      }
      const rawServerRevision = payloadData.serverRevision ?? payloadData.revision;
      if (typeof rawServerRevision === "string" && (isLiveRevision(rawServerRevision) || isTombstoneRevision(rawServerRevision))) {
        serverRevision = rawServerRevision;
        if (path) setCachedRevision(this.plugin, "note", path, serverRevision);
      }
    }

    dump("[ConflictDebug] handleConflictError triggered. Path:", path,
         "serverContent length:", hasServerContent ? serverContent.length : "undefined/null",
         "serverHash:", serverHash,
         "strategy:", this.plugin.settings.offlineSyncStrategy);

    if (path && hasServerContent && serverHash) {
      const vault = this.plugin.app.vault;
      const file = vault.getFileByPath?.(path);
      if (file) {
        const scope = conflictScope(this.plugin);
        const { mtime, size } = file.stat;
        try {
          const same = await vault.read(file) === serverContent && await hashContentAsync(serverContent) === serverHash;
          if (this.plugin.unloaded || scope !== conflictScope(this.plugin)) return;
          if (same && !this.plugin.conflictChoices?.has(path) && file === vault.getFileByPath(path) && mtime === file.stat.mtime && size === file.stat.size &&
              !this.plugin.syncState.pendingNoteSendSnapshots.has(path)) {
            this.plugin.fileHashManager.setFileHash(path, serverHash, mtime, size);
            this.plugin.pendingNoteModifies.delete(path);
            this.plugin.localStorageManager.savePending("pendingNoteModifies", this.plugin.pendingNoteModifies);
            this.plugin.syncState.dropConflict(path,
              () => this.plugin.localStorageManager.setConflictedPaths(this.plugin.syncState.conflictedPaths),
              () => this.plugin.statusBarManager.updateConflictBadge());
            if (typeof clearRenameConflictSourceByNewPath === "function") {
              clearRenameConflictSourceByNewPath(this.plugin, path);
            }
            return;
          }
        } catch (error) {
          dump("Unable to verify conflict content", error);
          if (this.plugin.unloaded || scope !== conflictScope(this.plugin)) return;
        }
      }
    }

    if ((forceManualConflict || this.plugin.conflictChoices?.has(path) || this.plugin.settings.offlineSyncStrategy === "manualMerge") &&
        path !== "" && hasServerContent && serverHash !== "") {

      const conflictData = {
        scope: conflictScope(this.plugin),
        serverContent,
        remoteMtime,
        remoteClientName,
        baseContent: baseContent || "",
        serverHash,
        ...(serverRevision ? { serverRevision } : {}),
        message: $("ui.log.error_code.530") || "检测到同步冲突，需要手动处理"
      };

      SyncLogManager.getInstance().addLog(
        'info',
        'NoteManualMergeConflict',
        JSON.stringify(conflictData),
        'warning',
        path,
        this.plugin.settings.vault
      );

      // 写入 Base、Remote 和 Meta 物理冲突文件到 conflict-notes (位于插件目录下，文件名附加路径哈希以防碰撞)
      try {
        const adapter = this.plugin.app.vault.adapter;
        const conflictDir = conflictDirectory(this.plugin);
        await ensureConflictDirectory(this.plugin, conflictDir);

        const stem = conflictBackupStem(path);
        const baseBackupPath = `${conflictDir}/${stem}.base.md`;
        const remoteBackupPath = `${conflictDir}/${stem}.remote.md`;
        const metaBackupPath = `${conflictDir}/${stem}.meta.json`;

        await adapter.write(baseBackupPath, baseContent);
        await adapter.write(remoteBackupPath, serverContent);
        await adapter.write(metaBackupPath, JSON.stringify({
          path,
          serverHash,
          ...(serverRevision ? { serverRevision } : {}),
          remoteMtime,
          remoteClientName,
          updatedAt: Date.now(),
        }));
      } catch (e) {
        dumpError("Failed to create conflict-notes backup files:", e);
        showSyncNotice($("ui.conflict.action_failed") || "Conflict backup failed", 4000, { tone: "error" });
        this.plugin.smartSync?.retryTransfer(path);
        return;
      }

      if (conflictData.scope !== conflictScope(this.plugin)) return;
      this.plugin.syncState.conflictedPaths.add(path);
      this.plugin.syncState.newConflictedPathsThisRound.add(path);
      this.plugin.localStorageManager.setConflictedPaths(this.plugin.syncState.conflictedPaths);
      this.plugin.syncOutbox?.conflict(path);
      this.plugin.statusBarManager.updateConflictBadge();
    } else {
      if (path !== "") {
        dump("Conflict detected:", { code: data.code, Path: path, message: data.message });
        showSyncNotice($("ui.status.conflict", { path: path }), 10000, { tone: "warning" });
      }
    }
  }
}
