import { prepareMirror } from "./mirror";
import { TFolder, TFile, normalizePath } from "obsidian";

import { retryAttachment, fileModify, invalidateFileRevision, receiveFileUpload, receiveFileSyncUpdate, receiveFileSyncDelete, receiveFileSyncMtime, receiveFileSyncChunkDownload, receiveFileSyncEnd, checkAndUploadAttachments, receiveFileSyncRename, receiveFileRenameAck, receiveFileUploadAck, receiveFileDeleteAck, isPluginUnloading, resetFileDownloadSessions, failStalledFileDownloadSessions, clearUploadQueue, releasePendingFileOpSlots, hasPendingDownloadCommit, recoverInterruptedDownloads, resetDownloadCommitAttempts } from "./operator_file";
import { isExternalDocumentPath, attachmentVersionHash, COMPLETE_SAMPLE_LIMIT, hashQueue, hashContent, hashContentAsync, dump, dumpError, isPathExcluded, isFolderSyncPathExcluded, configIsPathExcluded, isPathInConfigSyncDirs, getConfigSyncCustomDirs, generateUUID, showSyncNotice, isLargeBinarySyncRisk, describeBinarySyncLimit, hashFileWithSize, readFileSnapshot, readVaultNoteText, formatFileSize, yieldToMain, conflictDirectory, conflictBackupStem, sleep } from "../utils/helpers";
import { configModify, hasActiveConfigWrite, invalidateConfigRevision, receiveConfigSyncModify, receiveConfigUpload, receiveConfigSyncMtime, receiveConfigSyncDelete, receiveConfigSyncEnd, configRead, readStableConfigSnapshot, configAllPaths, configShouldSyncFile, receiveConfigSyncClear, receiveConfigModifyAck, receiveConfigDeleteAck, releasePendingConfigDeleteAckSlots, hasPendingConfigUploadWait, isConfigUploadRefused, hasRefusedConfigUpload, clearConfigUploadRefusals, liveConfigWriteSlotPaths, releaseRoundConfigWrites } from "./operator_config";
import { noteModify, invalidateNoteRevision, receiveNoteSyncModify, receiveNoteUpload, receiveNoteSyncMtime, receiveNoteSyncDelete, receiveNoteSyncEnd, receiveNoteSyncRename, receiveNoteModifyAck, receiveNoteRenameAck, receiveNoteDeleteAck, releasePendingNoteOpSlots, isPendingRenameConflictSource } from "./operator_note";
import { probeEmptyNoteInsteadOfUpload } from "./empty_note_probe";
import { type ResourceHeadItem, computeRevisionAsync, hydrateResourceHeads, supportsResourceHeads, useNoteCommit, useResourceCommit } from "./vnext_protocol";
import { SyncMode, SnapFile, SnapFolder, SyncEndData, PathHashFile, NoteSyncData, FileSyncData, ConfigSyncData, FolderSyncData } from "../utils/types";
import { receiveFolderSyncModify, receiveFolderSyncDelete, receiveFolderSyncRename, receiveFolderSyncEnd, receiveFolderModifyAck, receiveFolderRenameAck, receiveFolderDeleteAck, pendingFolderRenameAffects, pendingFolderDeleteAffects } from "./operator_folder";
import { FileCloudPreview } from "../storage/file_cloud_preview";
import { SyncLogManager } from "./sync_log_manager";
import * as WSAction from "./websocket_action";
import type FastSync from "../../main";
import type { ManualSyncRequest } from "./sync_state";
import { $ } from "../../i18n/lang";
import { SyncType } from "./sync_progress_tracker";
import { ConfirmModal } from "../../views/confirm-modal";

// C9: 离线超墓碑期保护 — 默认与服务端 soft-delete-retention-time 默认值对应（90 天）
const OFFLINE_TOMBSTONE_GUARD_MS = 90 * 24 * 60 * 60 * 1000;

// 排队和超时重试共用连接归属检查。 / Queued work and replays belong to the original account and vault.
function manualRequest(plugin: FastSync, isLoadLastTime: boolean, syncMode: SyncMode, deepScan: boolean): ManualSyncRequest {
  const { api, apiToken, vault } = plugin.settings;
  return {
    isLoadLastTime, syncMode, deepScan,
    inScope: () => api === plugin.settings.api && apiToken === plugin.settings.apiToken && vault === plugin.settings.vault,
  };
}

// 只在可立即取得同步锁时出队。断线或重入时，留给重连或下一次收尾。
// Dequeue only when the lock can be acquired synchronously. Otherwise let auth or round end retry.
export function consumeQueuedManualSync(plugin: FastSync): boolean {
  const next = plugin.syncState.queuedManualSync;
  if (!next) return false;
  if (plugin.unloaded || !next.inScope() || plugin.websocket?.isRegister === false) {
    plugin.syncState.queuedManualSync = undefined;
    return false;
  }
  if (plugin.isSyncing || plugin.syncState.activeSyncContext || plugin.syncState.pendingSyncType ||
      plugin.websocket?.oneWayPending || !plugin.websocket?.isAuth || plugin.websocket.isConnected?.() === false) return false;
  plugin.syncState.queuedManualSync = undefined;
  void handleSync(plugin, next.isLoadLastTime, next.syncMode, undefined, next.deepScan, true);
  return true;
}

// 上一次扫描停滞下载会话的时间戳，节流避免每 100ms 重复遍历
let lastStallScanTime = 0;

const uploadSuccessFields = { note: "lastNoteSyncSuccessTime", file: "lastFileSyncSuccessTime" } as const;

function isOfflineTombstoneGuardDue(plugin: FastSync, type: keyof typeof uploadSuccessFields): boolean {
  const storage = plugin.localStorageManager;
  const lastSuccess = Number(storage.getMetadata(uploadSuccessFields[type]) ?? storage.getMetadata("lastSyncSuccessTime"));
  // 从无成功同步记录（首次使用）不触发 / Never synced successfully before (first use): do not trigger
  if (!lastSuccess) return false;
  return Date.now() - lastSuccess > OFFLINE_TOMBSTONE_GUARD_MS;
}

// 同一轮中的笔记与附件共用确认队列，取消时后续弹窗全部失效。
// Serialize note/file prompts per round and invalidate the queue on cancellation.
async function confirmOfflineTombstoneUploadSerialized(plugin: FastSync, uploadCount: number): Promise<boolean> {
  const state = plugin.syncState;
  const guard = state.offlineGuard ??= { tail: Promise.resolve() };
  const prev = guard.tail;
  let release!: () => void;
  const tail = guard.tail = new Promise<void>((resolve) => { release = resolve; });
  await prev;
  try {
    if (state.offlineGuard !== guard) return false;
    return await new Promise<boolean>((resolve) => {
      const modal = new ConfirmModal(
        plugin.app,
        $("ui.offline_guard.title"),
        $("ui.offline_guard.message", { count: String(uploadCount) }),
        () => resolve(true),
        $("ui.offline_guard.confirm"),
        $("ui.button.cancel"),
        true,
        () => resolve(false)
      );
      guard.dismiss = () => { resolve(false); modal.close(); };
      modal.open();
    });
  } catch (error) {
    dumpError("Offline upload confirmation failed", error);
    return false;
  } finally {
    guard.dismiss = undefined;
    release();
    if (state.offlineGuard === guard && guard.tail === tail) {
      state.offlineGuard = undefined;
      plugin.progressTracker.resetSyncEndWait?.();
      plugin.progressTracker.touchActivity?.();
    }
  }
}


function canSendDeletions(plugin: FastSync): boolean {
  return plugin.settings.offlineDeleteSyncEnabled && !plugin.settings.readonlySyncEnabled && !plugin.syncState.direction;
}

// Quick sync uses the same baseline as automatic sync. The first run builds it.
export const startupSync = (plugin: FastSync, manual = true) =>
  handleSync(plugin, plugin.localStorageManager.getMetadata("isInitSync") === true, "auto", undefined, false, manual);
export const startupInventorySync = (plugin: FastSync) => handleSync(plugin, false);
export const startupFullSync = (plugin: FastSync) => handleSync(plugin, false, "auto", undefined, true);

function monitorRound(plugin: FastSync, context: string) {
  // 启动进度检测循环,每 100ms 检测一次(更频繁以获得更平滑的进度更新)
  // 同时记录开始时间，用于活跃度看门狗兜底
  const syncStartTime = Date.now();
  lastStallScanTime = syncStartTime;
  plugin.progressTracker.touchActivity();
  const progressCheckInterval = window.setInterval(() => {
    void checkSyncCompletion(plugin, progressCheckInterval, syncStartTime, context);
  }, 100);
  plugin.syncState.progressCheckIntervalId = progressCheckInterval;
}

// A missing item is a scoped paged request, never a vault inventory.
// 缺失文件复用分页和超时机制，但不参与全库清单结算。
export async function requestSinglePull(plugin: FastSync, path: string, type: "note" | "file" | "setting", beforeWrite?: () => Promise<void>) {
  const state = plugin.syncState;
  if (plugin.unloaded || plugin.isSyncing || state.activeSyncContext || plugin.websocket.oneWayPending) return false;
  const context = generateUUID();
  const missing = [{ path, pathHash: hashContent(path) }];
  const [action, timestamp, payload] = type === "note"
    ? ["NoteSync", "lastNoteSyncTime", { notes: [], missingNotes: missing }] as const
    : type === "file"
      ? ["FileSync", "lastFileSyncTime", { files: [], missingFiles: missing }] as const
      : ["SettingSync", "lastConfigSyncTime", { settings: [], missingSettings: missing }] as const;
  plugin.isSyncing = plugin.isSyncRequesting = true;
  state.activeSyncContext = context;
  plugin.currentSyncType = "incremental";
  state.singlePull = { path, type, beforeWrite };
  try {
    plugin.resetSyncTasks();
    plugin.syncPageStateMap.clear();
    plugin.progressTracker.reset([type]);
    plugin.progressTracker.finishSearch();
    const strictNoteCommit = plugin.syncState?.serverCommitProtocol?.requireNoteCommit === true;
    const strictResourceCommit = plugin.syncState?.serverCommitProtocol?.requireResourceCommit === true;
    const strictPull = (type === "note" && strictNoteCommit) || ((type === "file" || type === "setting") && strictResourceCommit);
    const sent = await plugin.websocket.SendMessage(action, {
      ...payload, context, vault: plugin.settings.vault,
      ...(strictPull || beforeWrite ? { direction: "pull" } : {}),
      // Only missing[] is needed. Exclude unrelated deltas without advancing any saved cursor.
      lastTime: beforeWrite ? Number.MAX_SAFE_INTEGER : Number(plugin.localStorageManager.getMetadata(timestamp)) || 0,
      batchIndex: 0, totalBatches: 1,
    });
    if (state.activeSyncContext !== context) return false;
    if (!sent) throw new Error($("ui.retry.pull_request_failed"));
    plugin.isSyncRequesting = false;
    monitorRound(plugin, context);
    showSyncNotice($("ui.retry.pull_requested", { path }), 2500, { tone: "info" });
    return true;
  } catch (error) {
    if (state.activeSyncContext === context) finishSinglePull(plugin, false);
    throw error;
  }
}

function finishSinglePull(plugin: FastSync, success: boolean) {
  const pull = plugin.syncState.singlePull;
  plugin.syncState.activeSyncContext = null;
  plugin.isSyncing = plugin.isSyncRequesting = false;
  plugin.resetSyncTasks();
  plugin.syncPageStateMap.clear();
  plugin.progressTracker.forceComplete(success);
  plugin.syncTypeCompleteCount = 0;
  if (pull?.beforeWrite) {
    if (success) plugin.smartSync?.ackStructural?.(pull.path);
    showSyncNotice($(success ? "ui.single.done" : "ui.single.failed", {path: pull.path}), 5000,
      {tone: success ? "success" : "warning"});
  }
  if (pull && success) {
    plugin.smartSync?.resetPathRetry?.(pull.path);
    SyncLogManager.getInstance().resolveFailures?.(
      pull.beforeWrite ? [
        "TransferRetry", "ScanRetry", "IndexRecovery",
        ...(pull.type === "file" ? ["FileDownload", "FileDownloadConflict", "FileDownloadRecover", "FileSyncUpdate", "FileUpload", "FileCommit", "FileCommitAck", "FileUploadCheck", "FileUploadAck"]
          : pull.type === "note" ? ["NoteModify", "NoteModifyConflict", "NoteSyncModify", "NoteCommit", "NoteCommitAck"]
            : ["ConfigModify", "SettingModify", "SettingSyncModify", "SettingCommit", "SettingCommitAck", "ConfigModifyConflict"]),
      ] : [
        "TransferRetry", "ScanRetry", "IndexRecovery",
        "ConfigModify", "SettingCommit", "SettingCommitAck", "SettingCommitDelete", "SettingCommitDeleteAck", "ConfigModifyConflict",
        "FileDownload", "FileUpload", "FileCommit", "FileCommitAck", "FileCommitRename", "FileCommitRenameAck", "FileCommitDelete", "FileCommitDeleteAck",
        "NoteModify", "NoteCommit", "NoteCommitAck", "NoteCommitRename", "NoteCommitRenameAck", "NoteCommitDelete", "NoteCommitDeleteAck", "NoteDeleteConflict",
        "FolderCommit", "FolderCommitAck", "FolderCommitRename", "FolderCommitRenameAck", "FolderCommitDelete", "FolderCommitDeleteAck",
      ],
      pull.path, plugin.settings.vault
    );
  }
  plugin.updateStatusBar($(success ? "ui.status.completed" : "ui.status.failed"));
  void plugin.configManager.flushPendingChanges().catch(error => dumpError("Deferred config sync failed", error));
  plugin.eventManager?.flushDeferredVaultEvents?.();
  consumeQueuedManualSync(plugin);
}

const contentIssues = {
  note: ["NoteModify", "NoteSyncModify", "NoteModifyCheck", "NoteCommit", "NoteCommitAck", "NoteModifyAck"],
  setting: ["ConfigModify", "SettingSyncModify", "SettingModify", "SettingModifyCheck", "SettingCommit", "SettingCommitAck", "SettingModifyAck"],
  file: ["FileUploadCheck", "FileUpload", "FileUploadAck", "FileCommit", "FileCommitAck", "FileDownload", "FileSyncUpdate"],
};

async function matchesRemote(p: FastSync, path: string, head: ResourceHeadItem | undefined, current: () => boolean, background = false) {
  if (!head?.exists || head.deleted || head.path !== path || head.lastTime === undefined || !current()) return false;
  const adapter = p.app.vault.adapter;
  const before = await adapter.stat(path);
  if (!before || before.type !== "file" || !current()) return false;
  if (background && (before.size > COMPLETE_SAMPLE_LIMIT || isLargeBinarySyncRisk(before.size, p))) return false;
  const bytes = await adapter.readBinary(path);
  const revision = await computeRevisionAsync(head.lastTime, head.mtime ?? 0, bytes);
  if (revision !== head.revision || !current()) return false;
  const after = await adapter.stat(path);
  return current() && p.websocket.isAuth && after?.type === "file" &&
    before.mtime === after.mtime && before.size === after.size && bytes.byteLength === after.size &&
    !p.configConflictManager?.isBlocked?.(path) && !p.syncState.conflictedPaths?.has(path);
}

// A successful round alone is not evidence for an individual path. Check a bounded
// rotating sample of unresolved content errors, even if the normal scan skipped them.
const issueOffset = new WeakMap<FastSync, number>();
export async function verifyOpenIssues(p: FastSync, active: SyncType[]) {
  if (!p.websocket?.isAuth || !supportsResourceHeads?.(p)) return;
  const logs = SyncLogManager.getInstance();
  const issues = logs.openPathIssues?.();
  if (!issues?.length) return;
  const scope = manualRequest(p, true, "auto", false);
  const socket = p.websocket.ws;
  const current = () => !p.unloaded && !p.isSyncing && scope.inScope() && socket === p.websocket.ws && p.websocket.isAuth;
  const verified = new Set<typeof issues[number]>();
  const start = (issueOffset.get(p) ?? 0) % issues.length;
  const batch = issues.slice(start, start + 8);
  issueOffset.set(p, (start + batch.length) % issues.length);
  for (const kind of ["note", "setting", "file"] as const) {
    if (!active.includes(kind) || !current()) continue;
    const eligible = (path: string) => {
      if (isExternalDocumentPath(path) || normalizePath(path) !== path || path.split("/").some(part => !part || part === "." || part === "..")) return false;
      const state = p.syncState;
      if (kind === "setting") return p.settings.configSyncEnabled && configShouldSyncFile(path, p) &&
        !path.startsWith(p.localStorageManager.syncPathPrefix) && !p.pendingConfigModifies?.has(path) &&
        !state.pendingConfigDeleteAcks.has(path) && !hasActiveConfigWrite(p, path);
      if (!p.settings.syncEnabled || isPathInConfigSyncDirs(path, p) || isPathExcluded(path, p) ||
          (kind === "note") !== /\.md$/i.test(path) || p.syncOutbox?.protected?.(path)) return false;
      if (kind === "note") return !state.pendingNoteSendSnapshots.has(path) && !state.pendingNoteDeleteAcks.has(path) &&
        !Array.from(state.pendingNoteRenames.values()).some(move => move.oldPath === path || move.newPath === path);
      // Download sessions are keyed by session ID (or a temporary key), not by path.
      return !state.pendingFileSendSnapshots.has(path) && !state.pendingFileDeleteAcks.has(path) &&
        !state.pendingFileRenames.some(move => move.oldPath === path || move.newPath === path) &&
        !hasPendingDownloadCommit(p, path) &&
        !Array.from(state.fileDownloadSessions.values()).some(session => normalizePath(session.path) === path);
    };
    const rows = batch.filter(row => row.path &&
      (contentIssues[kind].includes(row.action) || row.action === "TransferRetry") && eligible(row.path));
    const paths = [...new Set(rows.map(row => row.path!))];
    if (!paths.length) continue;
    const heads = await hydrateResourceHeads(p, kind, paths);
    for (const path of paths) {
      if (!current()) return;
      try {
        if (await matchesRemote(p, path, heads.get(path), () => current() && eligible(path), true)) {
          for (const row of rows) if (row.path === path) verified.add(row);
        }
      } catch { /* An unreadable or changing path stays open. */ }
    }
  }
  if (verified.size && current()) logs.resolveFailuresMatching((_, row) => verified.has(row));
}

/**
 * 仅针对单个失败/暂停重试的文件执行定向同步，不触发全库扫描。
 * Retry synchronization for a single failed/paused path without running a full vault scan.
 */
export const retrySingleFile = async (
  plugin: FastSync,
  rawPath: string,
  category?: string
): Promise<boolean> => {
  const normalizedPath = normalizePath(rawPath);
  if (!normalizedPath) return false;
  const connected = plugin.websocket?.isConnected
    ? plugin.websocket.isAuth && plugin.websocket.isConnected()
    : plugin.menuManager?.ribbonIconStatus;
  if (!connected) {
    plugin.websocket?.triggerReconnect?.();
    showSyncNotice($("ui.menu.reconnecting"), 2500, { tone: "warning" });
    return false;
  }
  if (plugin.isSyncing) {
    showSyncNotice($("ui.retry.sync_in_progress"), 2500, { tone: "info" });
    return false;
  }

  const shortName = normalizedPath.split("/").pop() || normalizedPath;
  const isConfig = category === "config" || isPathInConfigSyncDirs(normalizedPath, plugin);
  const isNote = !isConfig && (category === "note" || normalizedPath.toLowerCase().endsWith(".md"));

  if (!isConfig && isNote && plugin.syncState?.conflictedPaths?.has(normalizedPath)) {
    showSyncNotice($("ui.retry.note_has_conflict", { name: shortName }), 3000, { tone: "warning" });
    return false;
  }

  const { api, apiToken, vault } = plugin.settings;
  const socket = plugin.websocket?.ws;
  const current = () => !plugin.unloaded && plugin.settings.api === api && plugin.settings.apiToken === apiToken &&
    plugin.settings.vault === vault && plugin.websocket?.ws === socket && !plugin.isSyncing;
  type Skip = "unchanged" | "busy" | "excluded" | "conflict" | "encoding";
  let skip: Skip | undefined;
  const skipped = (reason: Skip) => { skip = reason; };
  let temporaryHold = false;
  try {
    let sent = false;
    if (isConfig) {
      if (!plugin.settings.configSyncEnabled) {
        showSyncNotice($("ui.retry.config_sync_disabled"), 2500, { tone: "warning" });
        return false;
      }
      const exists = await configRead(normalizedPath, () => plugin.app.vault.adapter.exists(normalizedPath));
      if (!current()) return false;
      if (exists) {
        if (plugin.settings.readonlySyncEnabled) {
          showSyncNotice($("ui.retry.readonly_cannot_upload", { name: shortName }), 2500, { tone: "warning" });
          return false;
        }
        invalidateConfigRevision?.(plugin, normalizedPath);
        sent = await configModify(normalizedPath, plugin, false, undefined, undefined, undefined, skipped) === true;
      } else {
        return await requestSinglePull(plugin, normalizedPath, "setting");
      }
    } else {
      if (!plugin.settings.syncEnabled) {
        showSyncNotice($("ui.retry.sync_disabled"), 2500, { tone: "warning" });
        return false;
      }
      const abstractFile = plugin.app.vault.getAbstractFileByPath(normalizedPath);
      if (!isNote && abstractFile instanceof TFile && !plugin.settings.readonlySyncEnabled &&
          useResourceCommit?.(plugin) && supportsResourceHeads?.(plugin)) {
        const result = await retryAttachment(abstractFile, plugin, backup => new Promise<boolean>(resolve => {
          new ConfirmModal(plugin.app, $("ui.retry.divergent"),
            $("ui.retry.backup_detail", { path: normalizedPath, backup }),
            () => resolve(true), $("ui.retry.backup_upload"), undefined, true, () => resolve(false)).open();
        }));
        if (result === "cancelled") return false;
        if (result === "verified") {
          plugin.smartSync?.resetPathRetry?.(normalizedPath);
          showSyncNotice($("ui.retry.verified", { name: shortName }), 3000, { tone: "success" });
          return true;
        }
        if (result === "blocked") {
          showSyncNotice($("ui.single.unavailable"), 4000, { tone: "warning" });
          return false;
        }
        sent = result === "sent";
      } else {
        if (plugin.fileHashManager?.awaitingRepair?.(normalizedPath)) {
          const active = () => !isPluginUnloading && !!plugin.websocket?.isAuth;
          await plugin.fileHashManager.repairPartitions?.(active, async () => false).catch(() => false);
          if (plugin.fileHashManager.awaitingRepair(normalizedPath)) {
            temporaryHold = true;
            plugin.fileHashManager.releaseRepairHold?.(normalizedPath);
          }
        }
        if (abstractFile instanceof TFile) {
          if (plugin.settings.readonlySyncEnabled) {
            showSyncNotice($("ui.retry.readonly_cannot_upload", { name: shortName }), 2500, { tone: "warning" });
            return false;
          }
          if (isNote) {
            invalidateNoteRevision?.(plugin, normalizedPath);
            sent = await noteModify(abstractFile, plugin, false, undefined, skipped) === true;
          } else {
            invalidateFileRevision?.(plugin, normalizedPath);
            sent = await fileModify(abstractFile, plugin, false, "force") === true;
          }
        } else {
          return await requestSinglePull(plugin, normalizedPath, isNote ? "note" : "file");
        }
      }
    }

    if (!current()) return false;
    if (skip === "unchanged") {
      // A cache hit proves nothing about the peer. Compare the full local bytes
      // against a fresh server revision without authorizing a write to either side.
      if (supportsResourceHeads?.(plugin)) {
        const kind = isConfig ? "setting" : "note";
        const head = (await hydrateResourceHeads(plugin, kind, [normalizedPath])).get(normalizedPath);
        if (!current() || !plugin.websocket.isAuth) return false;
        if (head?.exists && !head.deleted && head.path === normalizedPath && head.lastTime !== undefined) {
          if (await matchesRemote(plugin, normalizedPath, head, current)) {
            plugin.smartSync?.resetPathRetry?.(normalizedPath);
            SyncLogManager.getInstance().resolveFailures?.([...contentIssues[kind], "TransferRetry", "ScanRetry", "IndexRecovery"], normalizedPath, vault);
            showSyncNotice($("ui.retry.equal", {name: shortName}), 3500, {tone:"success"});
            return true;
          }
        }
      }
      showSyncNotice($("ui.retry.unverified", {name: shortName}), 5000, {tone:"warning"});
      return false;
    }
    if (!sent && skip) {
      showSyncNotice($(`ui.retry.${skip}`, {name: shortName}), 4500, {tone:"warning"});
      return false;
    }
    // 发送不等于同步完成，收到 ACK 后才清除失败日志。
    // Only a matching ACK can resolve a failed upload.
    if (!sent) {
      showSyncNotice($("ui.retry.request_not_sent", { name: shortName }), 3000, { tone: "warning" });
      return false;
    }
    plugin.smartSync?.resetPathRetry?.(normalizedPath);
    showSyncNotice($("ui.retry.request_submitted", { name: shortName }), 2500, { tone: "info" });
    return true;
  } catch (error) {
    dumpError(`[RetrySingleFile] Failed for ${normalizedPath}:`, error);
    showSyncNotice($("ui.retry.failed", { name: shortName, error: error instanceof Error ? error.message : String(error) }), 4000, { tone: "error" });
    return false;
  } finally {
    if (temporaryHold) plugin.fileHashManager.restoreRepairHold?.(normalizedPath);
  }
};

export const resetSettingSyncTime = async (plugin: FastSync, silent = false) => {
  plugin.configConflictManager?.clearAll?.();
  plugin.localStorageManager.clearSyncTime();
  // PR #315: 保留中断标记以防残缺文件上传，但立即清零重试计数以便重新触发恢复下载
  resetDownloadCommitAttempts?.(plugin);
  if (!silent) {
    showSyncNotice($("setting.debug.clear_time_success"), 2500, { tone: "success" });
  }
};

export const rebuildAllHashes = async (plugin: FastSync) => {
  plugin.smartSync?.invalidate?.();
  await plugin.fileHashManager.rebuildHashMap();
  await plugin.configHashManager.rebuildHashMap();
};

export const clearAllHashes = async (plugin: FastSync) => {
  plugin.smartSync?.invalidate?.();
  plugin.fileHashManager.clearAll();
  plugin.configHashManager.clearAll();
};

type ScannedHashMap = Map<string, { hash: string; mtime: number; size: number }>;

/**
 * 提交扫描期算出的哈希，并只移除本次已提交的条目。
 * scannedXxxHashes 是挂在 syncState 上的全局表，整表 clear 会连带清掉另一轮
 * 并发扫描刚算出、还没落盘的哈希，导致这些文件的哈希白算、下次同步继续重算。
 *
 * Commit hashes computed during the scan, removing only the entries just committed.
 * The scanned maps live on syncState (global), so clearing the whole map would also
 * discard hashes a concurrent scan just computed but not yet persisted.
 */
function commitScannedHashes(scanned: ScannedHashMap, commit: (m: ScannedHashMap) => void): void {
  if (scanned.size === 0) return;
  const committed: ScannedHashMap = new Map(scanned);
  commit(committed);
  for (const path of committed.keys()) {
    scanned.delete(path);
  }
}



// Only round-owned snapshots carry a sync context. Context-less snapshots belong
// to live in-flight uploads and must survive round cleanup, mirroring resetSession().
function clearRoundSendSnapshots(plugin: FastSync): void {
  for (const snapshots of [plugin.syncState.pendingNoteSendSnapshots, plugin.syncState.pendingFileSendSnapshots]) {
    if (!snapshots) continue;
    for (const [path, snapshot] of snapshots) {
      if (snapshot?.context) snapshots.delete(path);
    }
  }
}

type LimiterTaskHandle = { key?: string; resolve?: (acquired: boolean) => void };
type LimiterIntrospection = {
  activeKeys?: Set<string>;
  queue?: {
    length?: number;
    paths?: Map<string, LimiterTaskHandle[]>;
    lanes?: Map<string, LimiterTaskHandle[]>;
  };
  releaseSlot?: (key?: string, fifoGroup?: string) => void;
  releaseRound?: (preserveKeys?: Iterable<string>) => void;
  clear?: () => void;
};

function roundOwnedLimiterKeys(plugin: FastSync): Set<string> {
  const keys = new Set<string>();
  const state = plugin.syncState;
  for (const snapshots of [state?.pendingNoteSendSnapshots, state?.pendingFileSendSnapshots]) {
    if (!snapshots) continue;
    for (const [path, snapshot] of snapshots) if (snapshot?.context) keys.add(path);
  }
  for (const path of state?.pendingNotePushPaths ?? []) keys.add(path);
  for (const path of state?.pendingFilePushPaths ?? []) keys.add(path);
  for (const path of state?.pendingConfigPushPaths ?? []) keys.add(path);
  for (const pending of plugin.pendingFileRenames ?? []) if (pending?.newPath) keys.add(pending.newPath);
  for (const [path] of plugin.pendingNoteRenames ?? []) keys.add(path);
  for (const path of plugin.pendingNoteDeleteAcks ?? []) keys.add(path);
  for (const path of plugin.pendingFileDeleteAcks ?? []) keys.add(path);
  for (const path of plugin.pendingConfigDeleteAcks ?? []) keys.add(path);
  return keys;
}

// 只取消轮次上传队列；true 保留 context-less live 上传句柄与断点。
// Cancel only round uploads while preserving context-less live upload handles/checkpoints.
function clearRoundUploadQueue(): void {
  if (typeof clearUploadQueue !== "function") return;
  clearUploadQueue(true);
}

// 取消时只清轮次 pending 标记，保留 context-less live 上传/配置写对应的条目。
// Clear only round-owned pending markers; live upload baselines survive cancellation.
function clearRoundPendingMarkers(plugin: FastSync): void {
  const liveNoteHashes = new Map<string, string>();
  for (const [path, snapshot] of plugin.syncState?.pendingNoteSendSnapshots ?? []) {
    if (!snapshot?.context && typeof snapshot?.hash === "string") liveNoteHashes.set(path, snapshot.hash);
  }
  for (const [path, hash] of Array.from(plugin.pendingNoteModifies ?? new Map<string, string>())) {
    if (liveNoteHashes.get(path) !== hash) plugin.pendingNoteModifies.delete(path);
  }
  const liveFileHashes = new Map<string, string>();
  for (const [path, snapshot] of plugin.syncState?.pendingFileSendSnapshots ?? []) {
    if (!snapshot?.context && typeof snapshot?.hash === "string") liveFileHashes.set(path, snapshot.hash);
  }
  for (const [path, hash] of Array.from(plugin.pendingUploadHashes ?? new Map<string, string>())) {
    if (liveFileHashes.get(path) !== hash) plugin.pendingUploadHashes.delete(path);
  }
  const liveConfigPaths = new Set(liveConfigWriteSlotPaths?.(plugin) ?? []);
  for (const path of Array.from(plugin.pendingConfigModifies ?? new Map<string, string>()).map(([path]) => path)) {
    if (!liveConfigPaths.has(path)) plugin.pendingConfigModifies.delete(path);
  }
  const persist = (field: "pendingNoteModifies" | "pendingUploadHashes" | "pendingConfigModifies", map: Map<string, string>) => {
    if (typeof plugin.localStorageManager?.savePending === "function") {
      plugin.localStorageManager.savePending(field, map);
    } else if (map.size === 0 && typeof plugin.localStorageManager?.clearPending === "function") {
      plugin.localStorageManager.clearPending(field);
    }
  };
  persist("pendingConfigModifies", plugin.pendingConfigModifies);
  persist("pendingNoteModifies", plugin.pendingNoteModifies);
  persist("pendingUploadHashes", plugin.pendingUploadHashes);
}

// Cancel only round-owned limiter work. Context-less live upload snapshots and
// slot-owning live config writes keep their slots and queued positions.
function releaseRoundConcurrency(plugin: FastSync): void {
  // 先按所有权清理轮次 ConfigWrite（槽位、看门狗、等待者与排队修改）。
  // Coordinate round-owned ConfigWrite cleanup before touching limiter bookkeeping.
  if (typeof releaseRoundConfigWrites === "function") releaseRoundConfigWrites(plugin);
  const limiter = plugin.concurrencyLimiter as unknown as LimiterIntrospection | undefined;
  if (!limiter) return;
  const preserve = new Set<string>();
  for (const snapshots of [plugin.syncState?.pendingNoteSendSnapshots, plugin.syncState?.pendingFileSendSnapshots]) {
    if (!snapshots) continue;
    for (const [path, snapshot] of snapshots) if (!snapshot?.context) preserve.add(path);
  }
  for (const path of liveConfigWriteSlotPaths?.(plugin) ?? []) preserve.add(path);

  // 优先走 limiter 的显式轮次清理（含下载簿记回滚）；保留鸭子类型兜底以兼容测试桩。
  // Prefer the limiter's explicit round API, falling back to duck typing for stubs.
  if (typeof limiter.releaseRound === "function") {
    limiter.releaseRound([...preserve]);
    return;
  }
  const queue = limiter.queue;
  const activeKeys = limiter.activeKeys;
  // Use duck typing: plugin modules may run in another realm (vm/iframe) where
  // instanceof against this module's Set/Map returns false.
  const inspectActive = !!activeKeys && typeof activeKeys.has === "function" &&
    typeof activeKeys.delete === "function" && typeof activeKeys[Symbol.iterator] === "function";
  const inspectQueue = !!queue && !!queue.paths && typeof queue.paths.get === "function" &&
    typeof queue.paths.delete === "function" && typeof queue.paths.keys === "function";
  if (!inspectActive && !inspectQueue) {
    if (preserve.size === 0) {
      limiter.clear?.();
      return;
    }
    for (const key of roundOwnedLimiterKeys(plugin)) {
      if (!preserve.has(key)) limiter.releaseSlot?.(key);
    }
    return;
  }
  if (!inspectQueue && preserve.size === 0) {
    limiter.clear?.();
    return;
  }
  if (inspectQueue && queue?.paths) {
    const removed = new Set<LimiterTaskHandle>();
    for (const [key, tasks] of Array.from(queue.paths)) {
      if (preserve.has(key)) continue;
      queue.paths.delete(key);
      for (const task of tasks) {
        if (removed.has(task)) continue;
        removed.add(task);
        if (typeof queue.length === "number") queue.length = Math.max(0, queue.length - 1);
        try { task.resolve?.(false); } catch { /* ignore */ }
      }
    }
    const lanes = queue.lanes;
    if (lanes && typeof lanes.get === "function" && typeof lanes.set === "function" &&
        typeof lanes.delete === "function" && typeof lanes.keys === "function") {
      for (const [laneKey, lane] of Array.from(lanes)) {
        const kept = lane.filter(task => !removed.has(task));
        if (kept.length) lanes.set(laneKey, kept);
        else lanes.delete(laneKey);
      }
    }
  }
  if (inspectActive && activeKeys) {
    for (const key of Array.from(activeKeys)) {
      if (preserve.has(key)) continue;
      if (typeof limiter.releaseSlot === "function") limiter.releaseSlot(key);
      else activeKeys.delete(key);
    }
  } else if (!inspectQueue) {
    for (const key of roundOwnedLimiterKeys(plugin)) {
      if (!preserve.has(key)) limiter.releaseSlot?.(key);
    }
  }
}

export function settleConfigComparisons(plugin: FastSync) {
  const state = plugin.syncState;
  if (!state.pendingConfigComparisons?.size || !plugin.configSyncEnd || plugin.configSyncTasks.failed ||
      state.direction || state.offlineGuardSkippedThisRound ||
      !plugin.settings.configSyncEnabled || !plugin.configHashManager?.isReady()) return;
  let changed = false;
  for (const [path, hash] of state.pendingConfigComparisons) {
    if (plugin.configConflictManager?.has(path)) continue;
    // A refused read-only upload was explicitly not received by the peer.
    if (isConfigUploadRefused?.(plugin, path)) continue;
    const pendingHash = plugin.pendingConfigModifies.get(path);
    // Local read-only edits never enter an upload path; they are not baselines
    // until the peer confirms them (stale pending uploads still settle below).
    if (plugin.settings.readonlySyncEnabled && pendingHash === undefined) continue;
    if ((pendingHash !== undefined && pendingHash !== hash) || state.pendingConfigPushPaths.has(path) ||
        plugin.pendingConfigDeleteAcks.has(path) || !configShouldSyncFile(path, plugin)) continue;
    if (path.startsWith(plugin.localStorageManager.syncPathPrefix)) {
      plugin.configHashManager.setFileHash(path, hash);
    }
    if (plugin.configHashManager.getPathHash(path) !== hash) continue;
    plugin.configHashManager.confirm(path, hash);
    if (pendingHash === hash) {
      plugin.pendingConfigModifies.delete(path);
      changed = true;
    }
  }
  if (changed) plugin.localStorageManager.savePending("pendingConfigModifies", plugin.pendingConfigModifies);
}

// 重连前保存原请求，避免清理会话后丢失；只恢复用户手动触发的普通同步。
// Capture the original manual request before either timeout clears the active round.
function saveManualReplay(plugin: FastSync): void {
  const state = plugin.syncState;
  if (state.currentManualSync && !state.direction && !plugin.unloaded && plugin.settings.manualSyncEnabled &&
      plugin.websocket.isRegister && !plugin.websocket.oneWayPending) {
    state.pendingManualReplay = state.currentManualSync;
  }
}

// 设置只能取消已参与的模块，不能让未收到的明细变成“已完成”。
// A disabled domain invalidates its round, including any outstanding page details.
export function cancelDisabledRound(plugin: FastSync): boolean {
  if (!plugin.syncState.activeSyncContext) return false;
  const disabled = plugin.progressTracker.getActiveTypes?.()?.some(type =>
    type === "setting" ? plugin.settings.configSyncEnabled === false : plugin.settings.syncEnabled === false);
  if (!disabled) return false;
  cancelSync(plugin, false, true, "scope");
  return true;
}

// PR #285 / 147d413: Paged-sync stall watchdog & bounded auto-restart.
// When server paged download cache expires or evicts before the final page arrives,
// never advance last*SyncTime; end the round (preserving pending local edits) and
// restart after 5s up to MAX_STALLED_SYNC_RESTARTS consecutive rounds.
export const SYNC_STALL_RESTART_MS = 300000;
export const MAX_STALLED_SYNC_RESTARTS = 3;

interface SyncStallTracker {
  context?: string;
  signature: string;
  lastProgressAt: number;
  restartCount: number;
  restartTimer?: number;
}

const syncStallStates = new WeakMap<FastSync, SyncStallTracker>();

function getSyncStallState(plugin: FastSync): SyncStallTracker {
  let state = syncStallStates.get(plugin);
  if (!state) {
    state = { signature: "", lastProgressAt: 0, restartCount: 0 };
    syncStallStates.set(plugin, state);
  }
  return state;
}

export function resetStalledSyncState(plugin: FastSync, resetCounter = true): void {
  const state = syncStallStates.get(plugin);
  if (!state) return;
  if (state.restartTimer !== undefined) {
    window.clearTimeout(state.restartTimer);
    state.restartTimer = undefined;
  }
  state.context = undefined;
  state.signature = "";
  state.lastProgressAt = 0;
  if (resetCounter) {
    state.restartCount = 0;
  }
}

export function isSyncStalled(plugin: FastSync, ownerContext: string | undefined, now = Date.now()): boolean {
  if (!ownerContext || plugin.syncState.direction || plugin.syncState.singlePull || plugin.websocket?.oneWayPending) {
    return false;
  }
  const phase = plugin.progressTracker?.getPhase?.();
  if (phase && phase !== "download") return false;
  const state = getSyncStallState(plugin);
  const signature = JSON.stringify([
    plugin.noteSyncTasks.completed, plugin.fileSyncTasks.completed,
    plugin.folderSyncTasks.completed, plugin.configSyncTasks.completed,
    plugin.noteSyncTasks.failed, plugin.fileSyncTasks.failed,
    plugin.uploadedChunksCount, plugin.downloadedChunksCount,
    plugin.progressTracker.getOverallPct(),
  ]);
  if (state.context !== ownerContext || state.signature !== signature) {
    state.context = ownerContext;
    state.signature = signature;
    state.lastProgressAt = now;
    return false;
  }
  const limiter = plugin.concurrencyLimiter as unknown as { activeKeys?: { size: number }; queue?: unknown[] } | undefined;
  const activeCount = limiter?.activeKeys?.size ?? 0;
  const queueLen = limiter?.queue?.length ?? 0;
  const idle = activeCount === 0 && queueLen === 0
    && plugin.fileDownloadSessions.size === 0 && !plugin.isSyncRequesting;
  return idle && now - state.lastProgressAt > SYNC_STALL_RESTART_MS;
}

export function restartStalledSync(plugin: FastSync, intervalId?: number): boolean {
  const state = getSyncStallState(plugin);
  if (state.restartCount >= MAX_STALLED_SYNC_RESTARTS) {
    dump(`[Sync] Stalled sync auto-restart budget exhausted (${state.restartCount}/${MAX_STALLED_SYNC_RESTARTS}); stopping auto-restart.`);
    return false;
  }
  state.restartCount++;
  if (state.restartTimer !== undefined) {
    window.clearTimeout(state.restartTimer);
    state.restartTimer = undefined;
  }
  if (intervalId) {
    window.clearInterval(intervalId);
    if (plugin.syncState.progressCheckIntervalId === intervalId) {
      plugin.syncState.progressCheckIntervalId = null;
    }
  }
  const stalledContext = plugin.syncState.activeSyncContext;
  dump(`Sync stalled waiting for server pages; restarting (attempt ${state.restartCount}/${MAX_STALLED_SYNC_RESTARTS}). Tasks: note=${JSON.stringify(plugin.noteSyncTasks)}, file=${JSON.stringify(plugin.fileSyncTasks)}`);
  SyncLogManager.getInstance().addOrUpdateLog({
    id: `summary-${Date.now()}`,
    type: 'info',
    action: 'SyncSummary',
    status: 'error',
    message: JSON.stringify({ syncType: plugin.syncState.currentSyncType, hasChanges: false, stalled: true }),
    timestamp: Date.now()
  });
  plugin.syncState.activeSyncContext = null;
  plugin.syncTypeCompleteCount = 0;
  resetFileDownloadSessions(plugin);
  settleAllBatchSendSessionsOnClose();
  releaseRoundConcurrency(plugin);
  plugin.smartSync?.abortRound?.(stalledContext ?? undefined);
  plugin.resetSyncTasks();
  plugin.syncPageStateMap.clear();
  plugin.syncState.pendingNotePushPageIndex.clear();
  plugin.syncState.pendingFilePushPageIndex.clear();
  plugin.syncState.pendingConfigPushPageIndex.clear();
  plugin.syncState.pendingNotePushPaths?.clear?.();
  plugin.syncState.pendingFilePushPaths?.clear?.();
  plugin.syncState.pendingConfigPushPaths?.clear?.();
  clearRoundSendSnapshots(plugin);
  plugin.syncState.pendingSyncEndTimestamps = {};
  plugin.totalFilesToDownload = 0;
  plugin.downloadedFilesCount = 0;
  plugin.totalChunksToDownload = 0;
  plugin.downloadedChunksCount = 0;
  plugin.totalChunksToUpload = 0;
  plugin.uploadedChunksCount = 0;
  plugin.isSyncing = false;
  plugin.isSyncRequesting = false;
  plugin.progressTracker.forceComplete(false);
  plugin.updateStatusBar($("ui.status.stalled_restarting"));
  state.context = undefined;
  state.signature = "";
  state.lastProgressAt = 0;
  state.restartTimer = window.setTimeout(() => {
    state.restartTimer = undefined;
    if (!plugin.unloaded && plugin.websocket?.isOpen && plugin.websocket?.isAuth && !plugin.isSyncing && !plugin.syncState.activeSyncContext) {
      void handleSync(plugin, Boolean(plugin.localStorageManager?.getMetadata("isInitSync")));
    }
  }, 5000);
  return true;
}

/**
 * 检查同步是否完成
 */
export async function checkSyncCompletion(plugin: FastSync, intervalId?: number, syncStartTime?: number, ownerContext?: string) {
  // 非会话 ACK 不得完成或重置同步。 / Live-edit ACKs must not finish an inactive round.
  if (!plugin.syncState.activeSyncContext) {
    if (intervalId) window.clearInterval(intervalId);
    return;
  }
  // 会话归属守卫：本轮检测所属的 context 已被新会话取代，说明是旧会话的迟到定时器
  // （例如断线重连后旧会话的 BatchAck 超时才姗姗来迟），此时只清理自己的 interval，
  // 不再触碰任何共享同步状态，避免把新会话的进度/上下文误清掉
  // Ownership guard: if this check's context has been superseded by a newer sync
  // session (e.g. a stale timer from an old session after reconnect), only clean up
  // its own interval and leave shared sync state untouched to avoid clobbering the new session.
  if (ownerContext && plugin.syncState.activeSyncContext !== ownerContext) {
    if (intervalId) {
      window.clearInterval(intervalId);
      if (plugin.syncState.progressCheckIntervalId === intervalId) {
        plugin.syncState.progressCheckIntervalId = null;
      }
    }
    return;
  }
  if (cancelDisabledRound(plugin)) return;
  // 定期清理长时间无分片进展的停滞下载会话（每 5s 检查一次，120s 无活动视为停滞）
  const now = Date.now();
  if (now - lastStallScanTime >= 5000) {
    lastStallScanTime = now;
    failStalledFileDownloadSessions(plugin, 120000);
  }

  // 等待用户决定的时间不计入响应或无进展超时。 / Human decisions have no network deadline.
  if (plugin.syncState.offlineGuard) return;

  // PR #285: 服务端分页下载缓存过期导致本地空闲停滞时，有界自动重启新一轮（保留本地待传编辑）
  if (ownerContext && isSyncStalled(plugin, ownerContext, now)) {
    if (restartStalledSync(plugin, intervalId)) {
      return;
    }
  }

  const ws = plugin.websocket.ws;
  const bufferedAmount = ws && ws.readyState === WebSocket.OPEN ? ws.bufferedAmount : 0;
  const bufferCleared = bufferedAmount === 0;

  // 增量首响 8 秒，部分响应 15 秒，全量 25 秒；下载另用 300 秒无进展保护。
  // Budget 8s for the first incremental reply, 15s for partial replies, 25s for full scans.
  const SYNC_STALL_TIMEOUT_MS = 300000;
  const lastActivity = Math.max(syncStartTime || 0, plugin.progressTracker.getLastActivityTime());
  const awaitingSyncEnd = !plugin.isSyncRequesting && plugin.progressTracker.getPhase?.() === "upload";
  const wait = awaitingSyncEnd ? plugin.progressTracker.getSyncEndWait?.(now, bufferCleared) : undefined;
  const syncEndTimeoutMs = plugin.currentSyncType === "full" ? 25000 : wait?.partial ? 15000 : 8000;

  // Waiting for a live config write ACK is local confirmation time, not a
  // stalled server response; its own 30s watchdog bounds the wait.
  const waitingConfigUpload = hasPendingConfigUploadWait?.(plugin) === true;
  if (waitingConfigUpload) plugin.progressTracker.resetSyncEndWait?.();
  const stalledAwaitingSyncEnd = awaitingSyncEnd && !waitingConfigUpload &&
    (wait?.elapsedMs ?? (bufferCleared ? now - lastActivity : 0)) >= syncEndTimeoutMs;

  // 临时单向连接超时后恢复暂停；正常重连会被该连接的保护逻辑拦截。
  // Temporary one-way connections must return to paused state, not enter normal reconnect.
  if (plugin.websocket.oneWayPending && (stalledAwaitingSyncEnd || now - lastActivity > SYNC_STALL_TIMEOUT_MS)) {
    plugin.websocket.unRegister(true);
    plugin.resetSyncTasks();
    plugin.syncTypeCompleteCount = 0;
    plugin.totalFilesToDownload = plugin.downloadedFilesCount = 0;
    plugin.totalChunksToDownload = plugin.downloadedChunksCount = 0;
    plugin.totalChunksToUpload = plugin.uploadedChunksCount = 0;
    const message = "单向同步超时，已恢复暂停。请手动重试。";
    SyncLogManager.getInstance().addLog("info", "SyncTimeout", message, "error");
    plugin.updateStatusBar(message);
    showSyncNotice(message, 5000, { tone: "error" });
    return;
  }

  if (stalledAwaitingSyncEnd) {
    if (intervalId) {
      window.clearInterval(intervalId);
      if (plugin.syncState.progressCheckIntervalId === intervalId) {
        plugin.syncState.progressCheckIntervalId = null;
      }
    }
    dump(`SyncEnd response timeout after ${syncEndTimeoutMs}ms (phase=upload); reconnecting stalled socket.`);
    SyncLogManager.getInstance().addLog("info", "SyncTimeout", "等待服务端同步响应超时，正在重新连接", "warning");
    if (plugin.websocket?.forceReconnectStalledSync) {
      saveManualReplay(plugin);
      plugin.websocket.forceReconnectStalledSync();
    } else {
      const stalledDirection = plugin.syncState.direction;
      plugin.syncState.activeSyncContext = null;
      plugin.isSyncing = false;
      plugin.isSyncRequesting = false;
      plugin.progressTracker.forceComplete(false);
      if (!stalledDirection && plugin.websocket?.isAuth && (!plugin.websocket.isConnected || plugin.websocket.isConnected())) {
        plugin.eventManager?.flushDeferredVaultEvents?.();
        flushAfterInterruptedRound(plugin);
      }
    }
    plugin.updateStatusBar($("ui.menu.reconnecting") || $("ui.status.timeout_partial"));
    return;
  }

  if (now - lastActivity > SYNC_STALL_TIMEOUT_MS) {
    if (intervalId) {
      window.clearInterval(intervalId);
      if (plugin.syncState.progressCheckIntervalId === intervalId) {
        plugin.syncState.progressCheckIntervalId = null;
      }
    }
    dump(`Sync inactivity timeout after ${SYNC_STALL_TIMEOUT_MS}ms. Tasks: note=${JSON.stringify(plugin.noteSyncTasks)}, file=${JSON.stringify(plugin.fileSyncTasks)}, folder=${JSON.stringify(plugin.folderSyncTasks)}, config=${JSON.stringify(plugin.configSyncTasks)}`);
    const timedOutDirection = plugin.syncState.direction;
    const timedOutContext = plugin.syncState.activeSyncContext;
    if (ws?.readyState === WebSocket.OPEN) saveManualReplay(plugin);
    plugin.syncState.activeSyncContext = null;
    plugin.isSyncing = false;
    plugin.isSyncRequesting = false;
    plugin.syncTypeCompleteCount = 0;
    resetFileDownloadSessions(plugin);
    settleAllBatchSendSessionsOnClose();
    releaseRoundConcurrency(plugin);
    plugin.smartSync?.abortRound?.(timedOutContext ?? undefined);
    plugin.resetSyncTasks();
    plugin.syncPageStateMap.clear();
    plugin.totalFilesToDownload = 0;
    plugin.downloadedFilesCount = 0;
    plugin.totalChunksToDownload = 0;
    plugin.downloadedChunksCount = 0;
    plugin.totalChunksToUpload = 0;
    plugin.uploadedChunksCount = 0;
    plugin.progressTracker.forceComplete(false);
    SyncLogManager.getInstance().addLog("info", "SyncTimeout", $("ui.status.timeout_partial"), "warning");
    // 超时总是未完成，不能因没有附件下载就显示成功。 / Timeout is never success.
    plugin.updateStatusBar($("ui.status.timeout_partial"));
    if (ws && ws.readyState === WebSocket.OPEN && plugin.websocket?.forceReconnectStalledSync) {
      plugin.websocket.forceReconnectStalledSync();
    } else if (!timedOutDirection && plugin.websocket?.isAuth && (!plugin.websocket.isConnected || plugin.websocket.isConnected())) {
      plugin.eventManager?.flushDeferredVaultEvents?.();
      flushAfterInterruptedRound(plugin);
    }
    return;
  }

  // 模块进度的完成判定：使用新版基于 SyncPage 的 isTypeFullyDone 进行精确判断
  const noteSyncDone = plugin.progressTracker.isTypeFullyDone('note');
  const fileSyncDone = plugin.progressTracker.isTypeFullyDone('file');
  const configSyncDone = plugin.progressTracker.isTypeFullyDone('setting');
  const folderSyncDone = plugin.progressTracker.isTypeFullyDone('folder');

  // isTypeFullyDone already excludes types outside the initial round.
  const allSyncDone = noteSyncDone && folderSyncDone && fileSyncDone && configSyncDone;

  const allDownloadsComplete = plugin.fileDownloadSessions.size === 0;

  // 计算整体权重进度
  const overallPercentage = plugin.progressTracker.getOverallPct();

  if (allSyncDone && allDownloadsComplete && bufferCleared && !plugin.isSyncRequesting) {
    // A server comparing only protocol samples can return no work. Wait for
    // every page before sending proven local changes not claimed by a reply.
    // Reuse the normal guarded upload and its ACK/timeout accounting.
    const state = plugin.syncState;
    if (state.pendingConfigPushPaths?.size) return;
    if (plugin.configSyncTasks.failed && state.pendingSampledConfigChanges?.size) {
      for (const path of state.pendingSampledConfigChanges.keys()) plugin.smartSync?.retryTransfer(path, true);
      state.pendingSampledConfigChanges.clear();
    }
    if (!state.singlePull && state.pendingSampledConfigChanges?.size && plugin.configSyncEnd &&
        !plugin.configSyncTasks.failed && !state.offlineGuardSkippedThisRound &&
        state.pendingSyncEndTimestamps.setting && !plugin.progressTracker.hasIncompleteDownload("setting") &&
        !plugin.settings.readonlySyncEnabled && !state.direction) {
      const context = state.activeSyncContext;
      if (!context) return;
      const [path] = state.pendingSampledConfigChanges.keys();
      state.pendingSampledConfigChanges.delete(path);
      plugin.isSyncRequesting = true;
      try {
        await receiveConfigUpload({path, context}, plugin);
      } catch (error) {
        if (state.activeSyncContext !== context) return;
        plugin.smartSync?.retryTransfer(path, true);
        plugin.configSyncTasks.failed++;
        dumpError("[ConfigUpload] Sampled config upload failed", error);
      } finally {
        if (state.activeSyncContext === context) plugin.isSyncRequesting = false;
      }
      return;
    }
    if (intervalId) {
      window.clearInterval(intervalId);
      if (plugin.syncState.progressCheckIntervalId === intervalId) {
        plugin.syncState.progressCheckIntervalId = null;
      }
    }

    // Older servers may silently drop unreadable items or send a terminal
    // page after cache eviction. Do not advance past the missing changes.
    for (const [type, tasks] of [
      ["note", plugin.noteSyncTasks], ["file", plugin.fileSyncTasks],
      ["folder", plugin.folderSyncTasks], ["setting", plugin.configSyncTasks],
    ] as const) {
      if (plugin.progressTracker.hasIncompleteDownload(type)) tasks.failed++;
    }

    const pull = plugin.syncState.singlePull;
    if (pull) {
      const [stats, tasks] = pull.type === "note" ? [plugin.syncState.appliedNote, plugin.noteSyncTasks]
        : pull.type === "file" ? [plugin.syncState.appliedFile, plugin.fileSyncTasks]
          : [plugin.syncState.appliedConfig, plugin.configSyncTasks];
      finishSinglePull(plugin, stats.modify > 0 && tasks.failed === 0);
      return;
    }

    // 收集本轮同步的统计数据并生成小结日志
    // Collect stats of the current sync round and generate summary log
    const direction = plugin.syncState.direction;
    const pullChanges = direction === "pull" ? plugin.syncState.pullChanges : undefined;
    const syncType = plugin.syncState.currentSyncType;
    // 仅统计本轮实际落盘/上传/删除的文件数（不包含协议侧已跳过、同哈希、仅改 mtime 或排除项）
    const noteStats = plugin.syncState.appliedNote
      ? { ...plugin.syncState.appliedNote }
      : { upload: 0, modify: 0, delete: 0 };
    const fileStats = plugin.syncState.appliedFile
      ? { ...plugin.syncState.appliedFile }
      : { upload: 0, modify: 0, delete: 0 };
    // Protocol totals include ignored paths, metadata-only replies and echoes.
    const configStats = { ...plugin.syncState.appliedConfig };

    let foldersDeleted = plugin.syncState.appliedFolder?.delete ?? 0;
    const alreadyAbsent = plugin.syncState.alreadyAbsentDeletes ?? 0;
    if (direction) {
      const ctx = plugin.syncState.activeSyncContext;
      try {
        if (!plugin.syncState.mirror || plugin.syncState.offlineGuardSkippedThisRound || plugin.noteSyncTasks.failed || plugin.fileSyncTasks.failed || plugin.folderSyncTasks.failed)
          throw Error("Incomplete mirror transfer");
        const removed = await plugin.syncState.mirror.finish();
        if (plugin.syncState.activeSyncContext !== ctx) return;
        foldersDeleted = removed.folder;
        noteStats.delete = removed.note;
        fileStats.delete = removed.file;
      } catch (e) {
        if (plugin.syncState.activeSyncContext !== ctx) return;
        cancelSync(plugin, true, true, "failure");
        const reason = e instanceof Error ? e.message : String(e);
        SyncLogManager.getInstance().addLog("info", "MirrorFailed", reason, "error");
        showSyncNotice($("ui.status.failed") + " · " + reason, 10000, { tone: "error" });
        return;
      }
      for (const stats of [noteStats, fileStats]) {
        if (direction === "push") stats.modify = 0;
        else stats.upload = 0;
      }
    }
    const hasChanges = (foldersDeleted > 0 ||
      Object.values(noteStats).some(v => v > 0) ||
      Object.values(fileStats).some(v => v > 0) ||
      Object.values(configStats).some(v => v > 0)
    );

    // 汇总本轮写盘失败数：completed 仍然是"已处理数量"（成功+失败），驱动完成判定不变；
    // failed 是单独计数的失败子集，仅用于向用户如实展示"完成但有 N 项失败"，避免误报全部成功
    // Total write failures this round: completed still means "processed count" (success+failure)
    // and keeps driving completion detection unchanged; failed is a separate failure subset used
    // only to honestly surface "completed with N failures" instead of falsely reporting full success
    // Deferred pull paths never entered the transfer queue. Keep them as a
    // separate informational count; they are retried/handed off, not failures.
    const deferred = direction === "pull" ? plugin.syncState.mirror?.deferred?.size ?? 0 : 0;
    // Warnings are a subset of failed counters; split them out for the summary.
    // 告警是 failed 计数中的子集；在小结中拆出为独立告警。
    const warnedByCategory = {
      note: Math.min(plugin.noteSyncTasks.warned ?? 0, plugin.noteSyncTasks.failed),
      attachment: Math.min(plugin.fileSyncTasks.warned ?? 0, plugin.fileSyncTasks.failed),
      folder: Math.min(plugin.folderSyncTasks.warned ?? 0, plugin.folderSyncTasks.failed),
      config: Math.min(plugin.configSyncTasks.warned ?? 0, plugin.configSyncTasks.failed),
    };
    const failedByCategory = {
      note: plugin.noteSyncTasks.failed - warnedByCategory.note,
      attachment: plugin.fileSyncTasks.failed - warnedByCategory.attachment,
      folder: plugin.folderSyncTasks.failed - warnedByCategory.folder,
      config: plugin.configSyncTasks.failed - warnedByCategory.config,
    };
    const vaultFailed = failedByCategory.note + failedByCategory.attachment + failedByCategory.folder;
    const configFailed = failedByCategory.config;
    const totalFailed = vaultFailed + configFailed;
    const totalWarned = warnedByCategory.note + warnedByCategory.attachment + warnedByCategory.folder + warnedByCategory.config;

    const summaryMessage = JSON.stringify({
      syncType, direction,
      hasChanges,
      foldersDeleted,
      ...(alreadyAbsent > 0 ? { alreadyAbsent } : {}),
      note: noteStats,
      file: fileStats,
      config: configStats,
      failed: totalFailed, failedByCategory,
      ...(totalWarned > 0 ? { warned: totalWarned, warnedByCategory } : {}),
      deferred
    });

    SyncLogManager.getInstance().addOrUpdateLog({
      id: `summary-${Date.now()}`,
      type: 'info',
      action: 'SyncSummary',
      status: totalFailed > 0 ? "error" : totalWarned > 0 ? "warning" : plugin.syncState.offlineGuardSkippedThisRound ? "cancelled" : "success",
      failureIds: totalFailed || totalWarned
        ? SyncLogManager.getInstance().roundIssues?.(plugin.syncState.activeSyncContext, failedByCategory, warnedByCategory)
          ?? (!totalWarned ? SyncLogManager.getInstance().scanFailuresFor?.(plugin.syncState.activeSyncContext, totalFailed) : undefined)
        : undefined,
      message: summaryMessage,
      timestamp: Date.now()
    });

    // C9: 在 resetSyncTasks（会连带重置 offlineGuardSkippedThisRound 与 pendingSyncEndTimestamps）之前
    // 先取走本轮状态并按类型在 failed === 0 时推进延迟的 last*SyncTime（P0-6）
    const offlineGuardSkippedThisRound = plugin.syncState.offlineGuardSkippedThisRound;
    const pendingTs = direction || offlineGuardSkippedThisRound ? {} : { ...plugin.syncState.pendingSyncEndTimestamps };
    for (const kind of ["note", "file", "folder"] as const) {
      const end = pendingTs[kind];
      if (end) pendingTs[kind] = plugin.smartSync?.checkpoint?.(plugin.syncState.activeSyncContext ?? "", kind, end) ?? end;
    }
    const activeTypes = plugin.progressTracker.getActiveTypes();
    const vaultActive = activeTypes.includes("note") || activeTypes.includes("file") || activeTypes.includes("folder");
    const configActive = activeTypes.includes("setting");
    const folderCleanSuccess = !offlineGuardSkippedThisRound && activeTypes.includes("folder") && plugin.folderSyncTasks.failed === 0;

    const heldNote = plugin.smartSync?.heldDomain?.("note");
    const heldFile = plugin.smartSync?.heldDomain?.("file");
    if (!heldNote && pendingTs.note && plugin.noteSyncTasks.failed === 0 && pendingTs.note > Number(plugin.localStorageManager.getMetadata("lastNoteSyncTime"))) {
      plugin.localStorageManager.setMetadata("lastNoteSyncTime", pendingTs.note);
    }
    if (!heldFile && pendingTs.file && plugin.fileSyncTasks.failed === 0 && pendingTs.file > Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))) {
      plugin.localStorageManager.setMetadata("lastFileSyncTime", pendingTs.file);
    }
    if (pendingTs.folder && plugin.folderSyncTasks.failed === 0) {
      if (pendingTs.folder > Number(plugin.localStorageManager.getMetadata("lastFolderSyncTime"))) {
        plugin.localStorageManager.setMetadata("lastFolderSyncTime", pendingTs.folder);
      }
      const pendingFolderPaths = plugin.syncState.pendingFolderSnapshotPaths;
      if (pendingFolderPaths?.size && plugin.folderSnapshotManager?.setFolderMtimes) {
        plugin.folderSnapshotManager.setFolderMtimes(Array.from(pendingFolderPaths), pendingTs.folder);
        pendingFolderPaths.clear();
      }
    }
    const refusedConfigUpload = hasRefusedConfigUpload?.(plugin) === true;
    const unsettledReadonlyConfig = plugin.settings.readonlySyncEnabled &&
      Array.from(plugin.syncState.pendingConfigComparisons?.keys?.() ?? []).some(path =>
        plugin.pendingConfigModifies.get(path) === undefined &&
        !plugin.pendingConfigDeleteAcks.has(path) &&
        !plugin.configConflictManager?.has(path) &&
        configShouldSyncFile(path, plugin));
    if (pendingTs.setting) settleConfigComparisons(plugin);
    if (pendingTs.setting && !refusedConfigUpload && !unsettledReadonlyConfig && plugin.configSyncTasks.failed === 0 && pendingTs.setting > Number(plugin.localStorageManager.getMetadata("lastConfigSyncTime"))) {
      plugin.localStorageManager.setMetadata("lastConfigSyncTime", pendingTs.setting);
    }

    plugin.fileHashManager?.flush();
    plugin.configHashManager?.flush();
    plugin.folderSnapshotManager?.flush();
    const vaultOk = vaultFailed === 0 && !offlineGuardSkippedThisRound;
    const configOk = configFailed === 0 && !offlineGuardSkippedThisRound && pendingTs.setting !== 0 &&
      !refusedConfigUpload && !unsettledReadonlyConfig;
    const indexed = !direction && plugin.smartSync?.finish(plugin.syncState.activeSyncContext ?? "",
      { vault: vaultOk, config: configOk });
    if (!direction) {
      const paused = plugin.smartSync?.pausedTransfers() ?? [];
      if (paused.length) SyncLogManager.getInstance().addPathFailures(
        "TransferRetry", "自动重试已暂停，下次同步时重新核对 · ", paused);
    }
    if (!indexed && !direction && folderCleanSuccess && plugin.folderSnapshotManager?.isReady()) {
      plugin.folderSnapshotManager.reconcileWithVault();
    }

    plugin.syncState.activeSyncContext = null; // 同步完成，清空活跃的上下文 / Sync completed, reset the active context
    resetStalledSyncState(plugin, true);
    plugin.isSyncing = false;
    plugin.isSyncRequesting = false;
    plugin.syncTypeCompleteCount = 0;
    plugin.resetSyncTasks();
    plugin.syncPageStateMap.clear(); // 同步完成，清空残留的页状态 / Sync completed, clear page state map
    // Hand only path hints to the ordinary idle reconciler, after releasing mirror ownership.
    queuePullChangeHints(plugin, pullChanges);
    plugin.totalFilesToDownload = 0;
    plugin.downloadedFilesCount = 0;
    plugin.totalChunksToDownload = 0;
    plugin.downloadedChunksCount = 0;
    plugin.totalChunksToUpload = 0;
    plugin.uploadedChunksCount = 0;

    plugin.progressTracker.forceComplete(totalFailed === 0 && !offlineGuardSkippedThisRound);

    const completionText = totalFailed > 0 && totalWarned > 0
      ? `${$("ui.status.completed_with_failures", { count: String(totalFailed) })} · ${$("ui.status.completed_with_warnings", { count: String(totalWarned) })}`
      : totalFailed > 0
      ? $("ui.status.completed_with_failures", { count: String(totalFailed) })
      : totalWarned > 0
      ? $("ui.status.completed_with_warnings", { count: String(totalWarned) })
      : offlineGuardSkippedThisRound ? $("ui.status.cancelled") : $("ui.status.completed");
    if (plugin.settings.isShowNotice && (plugin.manualLogRound || totalFailed > 0 || totalWarned > 0 || offlineGuardSkippedThisRound)) {
      showSyncNotice(completionText, 2500, { tone: totalFailed > 0 ? "warning" : totalWarned > 0 ? "warning" : offlineGuardSkippedThisRound ? "warning" : "success" });
    }
    plugin.updateStatusBar(
      completionText,
      undefined,
      undefined,
      totalFailed > 0 || totalWarned > 0 ? { failed: totalFailed, warned: totalWarned } : undefined
    );

    // 同步成功完成后，如果在此次同步中捕获到了需要手动合并解决的新冲突，则在此时一并弹出冲突文件列表视图
    if (plugin.syncState.newConflictedPathsThisRound.size > 0) {
      plugin.syncState.newConflictedPathsThisRound.clear();
      void (async () => {
        const { ConflictListModal } = await import("../../views/conflict-list-modal");
        new ConflictListModal(plugin.app, plugin).open();
      })();
    }

    // 每次同步结束，均核实并更新一次状态栏冲突角标
    plugin.statusBarManager.updateConflictBadge();

    const initSyncReady = plugin.settings.syncEnabled
      ? (vaultActive && vaultOk)
      : (configActive && configOk);
    if (!heldNote && !heldFile && !direction && !offlineGuardSkippedThisRound && initSyncReady && plugin.expectedSyncCount > 0 && !plugin.localStorageManager.getMetadata("isInitSync")) {
      plugin.localStorageManager.setMetadata("isInitSync", true);
    }

    if (!heldNote && !heldFile && !direction && !offlineGuardSkippedThisRound && totalFailed === 0) {
      const storage = plugin.localStorageManager;
      const successTime = Date.now();
      // 先保留未参与类型的旧基准，再更新仪表盘时间。 / Migrate inactive types before updating the dashboard clock.
      for (const type of ["note", "file"] as const) {
        const field = uploadSuccessFields[type];
        if (activeTypes.includes(type)) storage.setMetadata(field, successTime);
        else if (storage.getMetadata(field) == null) storage.setMetadata(field, storage.getMetadata("lastSyncSuccessTime") ?? 0);
      }
      storage.setMetadata("lastSyncSuccessTime", successTime);
      plugin.websocket?.refreshIdlePause?.();
      void verifyOpenIssues(plugin, activeTypes).catch(error => dump("Log verification deferred", error));
    }

    // PR #315: 同步一轮结束后先恢复上次写盘被打断的附件，再按需执行云预览检查
    if (!direction) {
      const recovery = typeof recoverInterruptedDownloads === "function"
        ? recoverInterruptedDownloads(plugin).catch(e => dumpError("[Sync] Interrupted download recovery failed", e))
        : Promise.resolve();
      void recovery.finally(() => {
        if (plugin.settings.cloudPreviewEnabled) {
          void checkAndUploadAttachments(plugin);
        }
      });
    }

    // 同步完成后刷新分享指示器状态
    // Refresh share indicator state after sync completion
    void plugin.shareIndicatorManager?.syncWithServer();
    // 补发同步期间的本地配置变更（包括单向镜像轮次；方向已随上下文清空）。
    // Replay local config edits deferred during the round, including mirror rounds
    // whose direction has already been cleared with the session context.
    if (plugin.configManager?.flushPendingChanges) {
      void plugin.configManager.flushPendingChanges().catch(error => dumpError("Deferred config sync failed", error));
    }
    // 补发同步期间暂存的本地 vault 事件。 / Replay local vault events deferred during the round.
    if (!direction) plugin.eventManager?.flushDeferredVaultEvents?.();
    // 若同步期间用户手动触发了新的同步请求，本轮结束后立即接力执行
    consumeQueuedManualSync(plugin);

  } else {
    // --- 强制完成逻辑与 90% 补偿 ---
    let statusText = $("ui.status.syncing");
    if (bufferedAmount > 0) {
      const bufferMB = (bufferedAmount / 1024 / 1024).toFixed(2);
      statusText = `${$("ui.status.syncing")} (缓冲区: ${bufferMB}MB)`;
    }

    const detailText = plugin.progressTracker.getDetailText();
    const finalStatusText = detailText ? `${statusText} · ${detailText}` : statusText;

    plugin.updateStatusBar(finalStatusText, overallPercentage, 100);
  }
}
/**
 * 消息接收调度
 */

export type OperatorHandler = (data: unknown, plugin: FastSync) => Promise<void> | void;
export const receiveOperators: Map<WSAction.WSReceiveAction, OperatorHandler> = new Map([
  [WSAction.NoteSyncModify, receiveNoteSyncModify],
  [WSAction.NoteSyncNeedPush, receiveNoteUpload],
  [WSAction.NoteSyncMtime, receiveNoteSyncMtime],
  [WSAction.NoteSyncDelete, receiveNoteSyncDelete],
  [WSAction.NoteSyncRename, receiveNoteSyncRename],
  [WSAction.NoteModifyAck, (data, plugin) => receiveNoteModifyAck(data as { lastTime?: number; path?: string; clientOpId?: string; revision?: string }, plugin)],
  [WSAction.NoteRenameAck, (data, plugin) => receiveNoteRenameAck(data as { lastTime?: number; path?: string; clientOpId?: string; revision?: string }, plugin)],
  [WSAction.NoteDeleteAck, (data, plugin) => receiveNoteDeleteAck(data as { lastTime?: number; path?: string; clientOpId?: string; revision?: string }, plugin)],
  [WSAction.NoteCommitAck, (data, plugin) => receiveNoteModifyAck(data as { lastTime?: number; path?: string; clientOpId?: string; revision?: string }, plugin)],
  [WSAction.NoteCommitRenameAck, (data, plugin) => receiveNoteRenameAck(data as { lastTime?: number; path?: string; clientOpId?: string; revision?: string }, plugin)],
  [WSAction.NoteCommitDeleteAck, (data, plugin) => receiveNoteDeleteAck(data as { lastTime?: number; path?: string; clientOpId?: string; revision?: string }, plugin)],
  [WSAction.NoteSyncEnd, (data, plugin) => receiveSyncEndWrapper(data, plugin, "note")],
  [WSAction.FileUpload, receiveFileUpload],
  [WSAction.FileSyncUpdate, receiveFileSyncUpdate],
  [WSAction.FileSyncChunkDownload, receiveFileSyncChunkDownload],
  [WSAction.FileSyncDelete, receiveFileSyncDelete],
  [WSAction.FileSyncRename, receiveFileSyncRename],
  [WSAction.FileSyncMtime, receiveFileSyncMtime],
  [WSAction.FileSyncEnd, (data, plugin) => receiveSyncEndWrapper(data, plugin, "file")],
  [WSAction.FileRenameAck, receiveFileRenameAck],
  [WSAction.FileUploadAck, receiveFileUploadAck],
  [WSAction.FileDeleteAck, (data, plugin) => receiveFileDeleteAck(data as { lastTime?: number; path?: string; clientOpId?: string; revision?: string }, plugin)],
  [WSAction.FileCommitRenameAck, receiveFileRenameAck],
  [WSAction.FileCommitAck, receiveFileUploadAck],
  [WSAction.FileCommitDeleteAck, (data, plugin) => receiveFileDeleteAck(data as { lastTime?: number; path?: string; clientOpId?: string; revision?: string }, plugin)],
  [WSAction.SettingSyncModify, receiveConfigSyncModify],
  [WSAction.SettingSyncNeedUpload, receiveConfigUpload],
  [WSAction.SettingSyncMtime, receiveConfigSyncMtime],
  [WSAction.SettingSyncDelete, receiveConfigSyncDelete],
  [WSAction.SettingSyncEnd, (data, plugin) => receiveSyncEndWrapper(data, plugin, "config")],
  [WSAction.SettingSyncClear, receiveConfigSyncClear],
  [WSAction.SettingModifyAck, receiveConfigModifyAck],
  [WSAction.SettingDeleteAck, receiveConfigDeleteAck],
  [WSAction.SettingCommitAck, receiveConfigModifyAck],
  [WSAction.SettingCommitDeleteAck, receiveConfigDeleteAck],
  [WSAction.FolderSyncModify, receiveFolderSyncModify],
  [WSAction.FolderSyncDelete, receiveFolderSyncDelete],
  [WSAction.FolderSyncRename, receiveFolderSyncRename],
  [WSAction.FolderModifyAck, (data, plugin) => receiveFolderModifyAck(data as { lastTime?: number; path?: string; clientOpId?: string; revision?: string }, plugin)],
  [WSAction.FolderRenameAck, (data, plugin) => receiveFolderRenameAck(data as { lastTime?: number; path?: string; clientOpId?: string; revision?: string }, plugin)],
  [WSAction.FolderDeleteAck, (data, plugin) => receiveFolderDeleteAck(data as { lastTime?: number; path?: string; clientOpId?: string; revision?: string }, plugin)],
  [WSAction.FolderCommitAck, (data, plugin) => receiveFolderModifyAck(data as { lastTime?: number; path?: string; clientOpId?: string; revision?: string }, plugin)],
  [WSAction.FolderCommitRenameAck, (data, plugin) => receiveFolderRenameAck(data as { lastTime?: number; path?: string; clientOpId?: string; revision?: string }, plugin)],
  [WSAction.FolderCommitDeleteAck, (data, plugin) => receiveFolderDeleteAck(data as { lastTime?: number; path?: string; clientOpId?: string; revision?: string }, plugin)],
  [WSAction.FolderSyncEnd, (data, plugin) => receiveSyncEndWrapper(data, plugin, "folder")],
  // --- 分批同步确认 BatchAck handlers ---
  // Each handler emits the event on the websocket bus so sendInBatches can unblock the await.
  [WSAction.NoteSyncBatchAck, (data, plugin) => { plugin.websocket.emit("NoteSyncBatchAck", data); }],
  [WSAction.FileSyncBatchAck, (data, plugin) => { plugin.websocket.emit("FileSyncBatchAck", data); }],
  [WSAction.SettingSyncBatchAck, (data, plugin) => { plugin.websocket.emit("SettingSyncBatchAck", data); }],
  [WSAction.FolderSyncBatchAck, (data, plugin) => { plugin.websocket.emit("FolderSyncBatchAck", data); }],
  [WSAction.ShareSyncRefresh, receiveShareSyncRefresh],
  [WSAction.FolderSyncPage, (data, plugin) => handleSyncPage(data, plugin, "folder")],
  [WSAction.NoteSyncPage, (data, plugin) => handleSyncPage(data, plugin, "note")],
  [WSAction.FileSyncPage, (data, plugin) => handleSyncPage(data, plugin, "file")],
  [WSAction.SettingSyncPage, (data, plugin) => handleSyncPage(data, plugin, "setting")],
] as [WSAction.WSReceiveAction, OperatorHandler][]);

/**
 * 统一处理分页控制消息
 */
async function handleSyncPage(data: unknown, plugin: FastSync, type: "note" | "file" | "setting" | "folder"): Promise<void> {
  const pageMsg = data as {
    pageIndex: number;
    pageSize: number;
    totalCount: number;
    isLast: boolean;
    context: string;
  };

  if (!pageMsg.context || pageMsg.context !== plugin.syncState.activeSyncContext) return;
  dump(`[PageSync] Received page info for ${type}, pageIndex: ${pageMsg.pageIndex}, totalCount: ${pageMsg.totalCount}, isLast: ${pageMsg.isLast}, context: ${pageMsg.context}`);

  // 通知进度追踪器
  plugin.progressTracker.recordPageProgress(type, pageMsg.pageIndex, pageMsg.totalCount, pageMsg.isLast);

  // 登记当前下载分页状态（按 type:pageIndex 键控，避免 W_down > 0 多页在途时互相覆盖）
  // Register page metadata keyed by type:pageIndex so pipelined pages do not overwrite each other
  plugin.syncPageStateMap.set(`${type}:${pageMsg.pageIndex}`, {
    pageIndex: pageMsg.pageIndex,
    pageSize: pageMsg.pageSize,
    totalCount: pageMsg.totalCount,
    isLast: pageMsg.isLast,
    completedCount: 0,
    context: pageMsg.context
  });

  if (pageMsg.totalCount === 0) {
    dump(`[PageSync] Page ${pageMsg.pageIndex} for ${type} is empty. Sending ACK immediately.`);
    // 如果是最后一页，无需发送确认 ACK (已由服务端主动销毁缓存)
    // If it's the last page, no need to send confirmation ACK (cache cleared by server)
    if (pageMsg.isLast) {
      dump(`[PageSync] Page ${pageMsg.pageIndex} for ${type} is the last page and empty. Skipping ACK.`);
    } else if (plugin.syncState.pipelineWindowDown > 0) {
      // 新旧路径选路点：协商下行窗口 W_down>0 时可能有多页在途，空页也要遵守 ack 水位线顺序，
      // 不能无条件立即发（可能因为前面的页还没完成而应暂缓）——交给 pages Map 水位线机制判定
      // Route selection point: with a negotiated download window W_down>0, multiple pages may be
      // in flight, so even an empty page must respect ack-watermark ordering (may need to hold
      // back if an earlier page isn't done yet) — defer to the pages-Map watermark mechanism
      plugin.progressTracker.tryAckEmptyPage(type, pageMsg.pageIndex);
    } else {
      // W_down==0（旧服务端未协商 / 回滚开关）：同一时刻只有一页在途，立即触发与现状完全一致
      // W_down==0 (pre-negotiation server / rollback switch): only one page is ever in flight at a
      // time, so firing immediately is exactly equivalent to the current behavior
      plugin.progressTracker.onPageComplete?.(type, pageMsg.pageIndex);
    }
    return;
  }
}

/**
 * 收到分享状态变更通知，全量刷新分享路径
 * Received share state change notification, full refresh share paths
 */
function receiveShareSyncRefresh(_data: unknown, plugin: FastSync): void {
  dump("Receive ShareSyncRefresh, triggering share indicator sync");
  void plugin.shareIndicatorManager?.syncWithServer();
}

/**
 * 统一处理 SyncEnd 消息的装饰器
 */
async function receiveSyncEndWrapper(data: unknown, plugin: FastSync, type: "note" | "file" | "config" | "folder") {
  const syncData = (data && typeof data === "object" ? data : {}) as SyncEndData;
  dump(`Receive ${type} sync end (wrapper):`, syncData.context, syncData);

  if (!syncData.context || plugin.syncState.activeSyncContext !== syncData.context) {
    dump(`[SyncContext] Discard stale ${type} SyncEnd (context=${syncData.context})`);
    return;
  }

  const trackerType: SyncType = type === "config" ? "setting" : type;

  // 147d413 + PR #492 cross-end fallback guard:
  // Detect duplicate all-zero fallback SyncEnd emitted by the server on paged download cache miss (!ok).
  // Must run BEFORE receivedSyncEnds.has(trackerType), never advancing last*SyncTime or clobbering pending edits.
  const alreadyEnded =
    Boolean(plugin.syncState.receivedSyncEnds?.has(trackerType)) ||
    (type === "note"
      ? Boolean(plugin.noteSyncEnd)
      : type === "file"
        ? Boolean(plugin.fileSyncEnd)
        : type === "config"
          ? Boolean(plugin.configSyncEnd)
          : Boolean(plugin.folderSyncEnd));
  const isEmptyFallback =
    !(syncData.lastTime || 0) &&
    !(syncData.needUploadCount || 0) &&
    !(syncData.needModifyCount || 0) &&
    !(syncData.needSyncMtimeCount || 0) &&
    !(syncData.needDeleteCount || 0);
  if (alreadyEnded && isEmptyFallback) {
    plugin.progressTracker?.clearStagnationTimer?.(trackerType);
    const allPagesReceived =
      typeof plugin.progressTracker?.hasReceivedAllPages === "function"
        ? plugin.progressTracker.hasReceivedAllPages(trackerType)
        : true;
    if (allPagesReceived) {
      dump(`[Sync] Ignoring late empty fallback SyncEnd for ${type}; all pages already received.`);
      return;
    }
    dump(`[Sync] Received empty fallback SyncEnd for ${type} before final page; restarting sync round.`);
    if (
      plugin.isSyncing &&
      plugin.syncState.activeSyncContext &&
      !plugin.syncState.direction &&
      !plugin.syncState.singlePull &&
      !plugin.websocket?.oneWayPending
    ) {
      restartStalledSync(plugin, plugin.syncState.progressCheckIntervalId ?? undefined);
    }
    return;
  }

  if (plugin.syncState.receivedSyncEnds?.has(trackerType)) return;
  plugin.syncState.receivedSyncEnds?.add(trackerType);

  // SyncEnd 隐式全 ack（设计稿 §3.2）：核对 context 后结算本类型的在途上行批发送会话
  const batchAckEventByType: Record<"note" | "file" | "config" | "folder", string> = {
    note: "NoteSyncBatchAck",
    file: "FileSyncBatchAck",
    config: "SettingSyncBatchAck",
    folder: "FolderSyncBatchAck",
  };
  settleBatchSendSessionOnSyncEnd(batchAckEventByType[type], syncData.context);

  // 1. 基础任务计数解析
  const tasks = type === "note" ? plugin.noteSyncTasks : type === "file" ? plugin.fileSyncTasks : type === "config" ? plugin.configSyncTasks : plugin.folderSyncTasks;
  tasks.needUpload = syncData.needUploadCount || 0;
  tasks.needModify = syncData.needModifyCount || 0;
  tasks.needSyncMtime = syncData.needSyncMtimeCount || 0;
  tasks.needDelete = syncData.needDeleteCount || 0;

  // C9: 离线超墓碑期保护 — 串行化弹窗确认；确认后复检 context 归属，取消则直接早退（不删除 pendingDelete、不清空 pendingModifies、不提交 scannedHashes、不推进 last*SyncTime）
  let offlineGuardSkipped = false;
  if (!plugin.syncState.singlePull && plugin.syncState.direction !== "pull" && (type === "note" || type === "file") && tasks.needUpload > 0 && isOfflineTombstoneGuardDue(plugin, type)) {
    const proceed = await confirmOfflineTombstoneUploadSerialized(plugin, tasks.needUpload);
    if (syncData.context && plugin.syncState.activeSyncContext !== syncData.context) {
      dump(`[SyncContext] ${type} SyncEnd superseded while waiting for offline guard prompt (context=${syncData.context})`);
      return;
    }
    if (!proceed) {
      offlineGuardSkipped = true;
    }
  }

  if (offlineGuardSkipped) {
    plugin.syncState.offlineGuardSkippedThisRound = true;
    tasks.needUpload = 0;
    tasks.needModify = 0;
    tasks.needSyncMtime = 0;
    tasks.needDelete = 0;
    plugin.progressTracker.setDownloadTotal(trackerType, 0, plugin.syncState.syncDownChunkNum);
    plugin.progressTracker.recordUploadComplete(trackerType, tasks.completed);
    if (type === "note") {
      plugin.noteSyncEnd = true;
    } else if (type === "file") {
      plugin.fileSyncEnd = true;
    }
    plugin.syncTypeCompleteCount++;
    dump(`[OfflineGuard] Skipped ${type} sync round by user cancellation; preserving pending queues and lastSyncTime`);
    return;
  }

  const trueTotal = tasks.needUpload + tasks.needModify + tasks.needSyncMtime + tasks.needDelete;
  plugin.progressTracker.setDownloadTotal(trackerType, trueTotal, plugin.syncState.syncDownChunkNum);
  plugin.progressTracker.recordUploadComplete(trackerType, tasks.completed);

  // A filtered round cannot commit the bidirectional checkpoint or clear unsent changes.
  if (plugin.syncState.direction || plugin.syncState.singlePull) {
    if (type === "note") plugin.noteSyncEnd = true;
    else if (type === "file") plugin.fileSyncEnd = true;
    else if (type === "folder") plugin.folderSyncEnd = true;
    else plugin.configSyncEnd = true;
    plugin.syncTypeCompleteCount++;
  } else {
    // Only checkSyncCompletion can commit a checkpoint, including for empty inventories.
    // 清空广播可能早于本轮 SettingSyncEnd。 / A clear can precede this round's SettingSyncEnd.
    const pending = plugin.syncState.pendingSyncEndTimestamps;
    if (syncData.lastTime && !(trackerType === "setting" && pending.setting === 0)) {
      pending[trackerType] = syncData.lastTime;
    }
    // 2. SyncEnd 到达说明服务端已处理本轮删除，将 pendingDelete 路径从 hashManager/snapshotManager 移除；
    // 仅当 trueTotal === 0 时清理 pending*Modifies；trueTotal > 0 时保留 pending*Modifies 等待各自 ACK 提交，
    // 并将 syncData.lastTime 暂存至 pendingSyncEndTimestamps，待该类型全部无失败完成后再推进 last*SyncTime（P0-6）
    if (type === "note") {
      plugin.fileHashManager.removeFileHashes(plugin.pendingDeleteNotePaths);
      plugin.pendingDeleteNotePaths.clear();
      if (trueTotal === 0 && !plugin.noteSyncTasks.failed) {
        for (const path of plugin.pendingNoteModifies.keys()) {
          if (!plugin.syncState.pendingNoteSendSnapshots.has(path) && !plugin.fileHashManager.awaitingRepair?.(path)) plugin.pendingNoteModifies.delete(path);
        }
        plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
      }
      commitScannedHashes(plugin.scannedNoteHashes, (m) => plugin.fileHashManager.bulkSetFromScanned(m));
      plugin.fileHashManager.flush();
    } else if (type === "file") {
      plugin.fileHashManager.removeFileHashes(plugin.pendingDeleteFilePaths);
      plugin.pendingDeleteFilePaths.clear();
      if (trueTotal === 0 && !plugin.fileSyncTasks.failed) {
        for (const path of plugin.pendingUploadHashes.keys()) {
          if (!plugin.syncState.pendingFileSendSnapshots.has(path) && !plugin.fileHashManager.awaitingRepair?.(path)) plugin.pendingUploadHashes.delete(path);
        }
        plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);
      }
      commitScannedHashes(plugin.scannedFileHashes, (m) => plugin.fileHashManager.bulkSetFromScanned(m));
      plugin.fileHashManager.flush();
    } else if (type === "folder") {
      plugin.folderSnapshotManager.removeFolders(plugin.pendingDeleteFolderPaths);
      plugin.pendingDeleteFolderPaths.clear();
      plugin.folderSnapshotManager.flush();
    } else if (type === "config") {
      if (plugin.configHashManager && plugin.configHashManager.isReady()) {
        plugin.configHashManager.removeFileHashes(plugin.pendingDeleteConfigPaths);
      }
      plugin.pendingDeleteConfigPaths.clear();
      // Config pages follow SyncEnd. Reconcile interrupted live ACKs only once
      // the full response is accounted for, including mixed upload rounds.
      commitScannedHashes(plugin.scannedConfigHashes, (m) => plugin.configHashManager.bulkSetFromScanned(m));
      plugin.configHashManager.flush();
    }

    // 3. 调用原始 End 处理函数
    const handlers = { note: receiveNoteSyncEnd, file: receiveFileSyncEnd, config: receiveConfigSyncEnd, folder: receiveFolderSyncEnd };
    await handlers[type](data, plugin);
    if (plugin.syncState.activeSyncContext !== syncData.context) return;
    if (type === "note") plugin.noteSyncEnd = true;
    else if (type === "file") plugin.fileSyncEnd = true;
    else if (type === "config") plugin.configSyncEnd = true;
    else plugin.folderSyncEnd = true;
  }

  // 4. 针对已就绪的本模块，如果存在服务端待下载任务，且尚未发送过首拉，则立即触发首拉 Ack 信号
  const taskTotal = plugin.progressTracker.getTypeTaskTotal(trackerType);
  if (taskTotal > 0 && !plugin.progressTracker.isInitialAckSent(trackerType)) {
    dump(`[Sync] Triggering initial ACK for type: ${trackerType}, total tasks: ${taskTotal}`);
    plugin.progressTracker.setInitialAckSent(trackerType, true);
    plugin.sendSyncPageAck(trackerType, -1);
  } else {
    dump(`[Sync] Skipping initial ACK for type: ${trackerType} because total tasks is 0 or initial ACK already sent`);
  }
}

// A retry entry is only a hint to re-read a path found in the next inventory.
// Never replay old bytes, infer deletion from a retry, or start a sync in manual mode.
type ScanKind = "note" | "file" | "config" | "folder";

function scanRecovery(plugin: FastSync, context: string, mirror: boolean) {
  const pull = mirror && plugin.syncState.direction === "pull";
  const { api, apiToken, vault } = plugin.settings;
  const key = "fns-scan-retry-v1-" + hashContent(JSON.stringify([api, apiToken, vault]));
  const current = () => plugin.syncState.activeSyncContext === context && !isPluginUnloading;
  const pending = new Map<string, ScanKind>();
  const failed = new Set<string>();
  const deferred: string[] = [];
  const failureIds: string[] = [];
  const tasks = { note: plugin.noteSyncTasks, file: plugin.fileSyncTasks, config: plugin.configSyncTasks, folder: plugin.folderSyncTasks };
  const log = (path: string, message: string) =>
    SyncLogManager.getInstance().addLog("info", "ScanRetry", message, "error", path);
  if (!mirror) {
    try {
      const entries: unknown = plugin.app.loadLocalStorage(key);
      if (Array.isArray(entries)) {
        const isScanKind = (v: unknown): v is ScanKind =>
          v === "note" || v === "file" || v === "folder" || v === "config";
        for (const entry of entries) {
          if (Array.isArray(entry) && typeof entry[0] === "string" && isScanKind(entry[1])) {
            pending.set(entry[0], entry[1]);
          }
        }
      }
    } catch (error) {
      log("", "无法读取上次未检索的文件清单：" + String(error));
    }
  }
  const retry = (path: string) => pending.has(path);
  function defer(path: string, reason: string) {
    if (!current() || failed.has(path)) return;
    failed.add(path);
    failureIds.push(log(path, "本轮拉取已跳过，保留本地文件 · " + path + " · " + reason));
  }
  function miss(kind: ScanKind, path: string, error: unknown, overBudget = false) {
    if (!current() || failed.has(path)) return;
    const reason = error instanceof Error ? error.message : String(error);
    if (pull) return defer(path, reason);
    failed.add(path);
    pending.set(path, kind);
    tasks[kind].failed++;
    if (overBudget) {
      deferred.push(path);
      return;
    }
    const message = mirror ? "单向同步已中止" : "未完成检索，下次同步重试";
    failureIds.push(log(path, message + " · " + path + " · " + reason));
  }
  function finish(notes: boolean, configs: boolean) {
    if (!current() || mirror || (!pending.size && !failed.size)) return;
    // Batch budget notices so a large import does not start one disk write per file.
    for (let i = 0; i < deferred.length; i += 50) {
      log("", "已达到单轮哈希数量上限，下次同步重试 · " + deferred.slice(i, i + 50).join("\n"));
    }
    for (const [path, kind] of pending) {
      if ((kind === "config" ? configs : notes) && !failed.has(path)) pending.delete(path);
    }
    try {
      plugin.app.saveLocalStorage(key, pending.size ? Array.from(pending) : null);
    } catch (error) {
      log("", "无法保存重试清单：" + String(error));
    }
  }
  function excluded(kind: ScanKind, path: string, limit: string) {
    if (mirror) miss(kind, path, "超过大小限制 " + limit);
    else SyncLogManager.getInstance().addLog("info", "ScanExcluded", "超出同步大小限制 " + limit + " · " + path, "cancelled", path);
  }
  let hasVaultPending = false;
  let hasConfigPending = false;
  for (const kind of pending.values()) {
    if (kind === "config") hasConfigPending = true;
    else hasVaultPending = true;
  }
  return { retry, miss, defer, finish, failed, failureIds, excluded, hasPending: pending.size > 0, hasVaultPending, hasConfigPending };
}

/** 启动全量/增量同步 */
export const handleSync = async function (plugin: FastSync, isLoadLastTime: boolean = true, syncMode: SyncMode = "auto", direction?: "pull" | "push", deepScan = false, manual = true, replayed = false) {
  if (!direction && plugin.websocket?.checkIdlePause?.()) {
    if (manual) showSyncNotice($("ui.menu.idle_paused"), 4000, { tone: "warning" });
    return;
  }
  if ((!direction && plugin.websocket?.oneWayPending) || plugin.isSyncing) {
    if (manual && !direction && plugin.isSyncing && !plugin.websocket?.oneWayPending) {
      const queued = plugin.syncState.queuedManualSync;
      const prev = queued?.inScope() ? queued : undefined;
      plugin.syncState.queuedManualSync = manualRequest(plugin,
        isLoadLastTime && !prev?.deepScan && prev?.isLoadLastTime !== false,
        prev && prev.syncMode !== syncMode ? "auto" : syncMode,
        deepScan || !!prev?.deepScan);
      showSyncNotice("当前正在同步，本轮结束后将自动执行", 2500, { tone: "info" });
    }
    dump("Sync already in progress, skipping");
    return;
  }
  // A scan resets rename receipts. Let a live move finish before taking the inventory.
  if (!direction && plugin.syncState.hasLiveNoteMove?.()) {
    if (!manual) {
      plugin.smartSync?.scheduleCatchUp?.();
      return;
    }
    const scope = manualRequest(plugin, isLoadLastTime, syncMode, deepScan);
    for (let n = 0; n < 100 && plugin.syncState.hasLiveNoteMove(); n++) {
      await sleep(50);
      if (plugin.unloaded || !scope.inScope() || !plugin.websocket?.isAuth) return;
    }
    if (plugin.syncState.hasLiveNoteMove()) {
      showSyncNotice("笔记移动仍在等待服务端确认，请稍后再同步", 2500, { tone: "info" });
      return;
    }
    await handleSync(plugin, isLoadLastTime, syncMode, direction, deepScan, manual, replayed);
    return;
  }
  // Only manual requests may enter the reconnect queue. A fresh auth
  // already schedules its own reconciliation. Never infer auth from an icon.
  const connected = () => plugin.websocket?.isConnected
    ? plugin.websocket.isAuth && plugin.websocket.isConnected()
    : plugin.menuManager.ribbonIconStatus;
  if (!manual && !connected()) return;
  // 新请求替代待恢复的旧请求。重放不再创建新的重试机会。
  // A new request supersedes pending recovery. Never re-arm a replay.
  plugin.syncState.pendingManualReplay = undefined;
  const request = manual && !replayed && !direction && plugin.settings.manualSyncEnabled
    ? manualRequest(plugin, isLoadLastTime, syncMode, deepScan)
    : undefined;
  plugin.manualLogRound = manual;
  plugin.isSyncing = true;

  // Directional deltas compare live inventories, never the two-way sync watermark.
  if (direction) plugin.smartSync?.invalidate();
  else if (syncMode === "auto" && plugin.smartSync?.requiresFullScan()) isLoadLastTime = false;
  const incrementalMirror = !!direction && isLoadLastTime;
  if (direction) {
    isLoadLastTime = false;
    syncMode = "note";
  }

  // 在任何异步清理前取得会话归属，取消后旧任务不得重新占用同步锁。
  // Claim ownership before the first await so cancelled cleanup cannot reclaim a newer round.
  const context = direction ? `mirror-v1-${direction}:${incrementalMirror ? "delta:" : ""}${generateUUID()}` : generateUUID();
  const current = () => plugin.syncState.activeSyncContext === context && !isPluginUnloading;
  let released = false;
  const release = () => {
    if (plugin.syncState.activeSyncContext !== context) return;
    released = true;
    plugin.syncState.activeSyncContext = null;
  };
  try {
    plugin.syncState.activeSyncContext = context;
    plugin.syncState.direction = direction;
    if (direction === "pull" && !plugin.websocket.oneWayPending && !plugin.settings.manualSyncEnabled &&
        !plugin.settings.readonlySyncEnabled) plugin.syncState.pullChanges = new Set();
    clearConfigUploadRefusals?.(plugin);
    dump(`Sync context generated: ${context}`);

    // 同步开始前，仅清理已无对应未解决冲突的残留 conflict-notes 备份文件，保留仍在 conflictedPaths 中的 .base.md/.remote.md/.meta.json
    // Before sync: prune only orphaned conflict-notes backups while preserving active unresolved conflict backups
    const adapter = plugin.app.vault.adapter;
    const conflictDir = conflictDirectory(plugin);
    try {
      if (!direction && await adapter.exists(conflictDir)) {
        if (!current()) return;
        const { files } = await adapter.list(conflictDir);
        if (!current()) return;
        const active = new Set(Array.from(plugin.syncState.conflictedPaths, conflictBackupStem));
        for (const file of files) {
          const name = file.split("/").pop() || "";
          const match = /^(.+_-?\d+)\.(?:base\.md|remote\.md|meta\.json)$/.exec(name);
          if (match && !active.has(match[1])) {
            await adapter.remove(file);
            if (!current()) return;
          }
        }
      }
    } catch (e) {
      dump("Failed to clear orphaned conflict-notes files:", e);
    }

    if (!current()) return;

    // 仅清空本轮捕获的局部新冲突集合，防止上一轮残留的冲突引起本轮再次多余弹出冲突列表。
    // 我们不再清空全局和持久化的 conflictedPaths 集合，这样在未解决冲突前，角标和状态栏均会一直保留它。
    plugin.syncState.newConflictedPathsThisRound.clear();
    if (direction && (!plugin.websocket.isAuth || !plugin.menuManager.ribbonIconStatus ||
        !plugin.settings.syncEnabled || (direction === "push" && plugin.settings.readonlySyncEnabled))) {
      release();
      showSyncNotice($("ui.tools.unavailable"), 2500, { tone: "warning" });
      return;
    }
    if (!connected()) {
      if (plugin.websocket.isRegister === false) {
        release();
        showSyncNotice(plugin.websocket.idlePaused ? $("ui.menu.idle_paused") : $("ui.menu.disable_sync_desc"), 2500, { tone: "info" });
        return;
      }
      // WebSocket 处于断开/退避状态，立即触发重连，连接成功后自动执行同步
      // WebSocket is disconnected/in backoff, trigger immediate reconnect and auto-sync on connect
      if (!manual || replayed) {
        release();
        return;
      }
      plugin.syncState.pendingSyncType = isLoadLastTime ? 'quick' : deepScan ? 'full' : 'inventory';
      plugin.websocket.triggerReconnect();
      showSyncNotice($("ui.menu.reconnecting"), 2500, { tone: "warning" });
      release(); // 早期退出，清空上下文 / Early return, reset the context
      return;
    }

    if (plugin.settings.readonlySyncEnabled) {
      dump("Read-only mode: Proceeding with state gathering for remote-to-local sync.");
    }

    plugin.syncState.currentManualSync = request;
    plugin.currentSyncType = isLoadLastTime || incrementalMirror ? 'incremental' : 'full';
    plugin.syncTypeCompleteCount = 0;
    plugin.resetSyncTasks();

    const shouldSyncNotes = syncMode === "auto" || syncMode === "note";
    const shouldSyncConfigs = syncMode === "auto" || syncMode === "config";

    const activeTypes: SyncType[] = [];
    if (plugin.settings.syncEnabled && shouldSyncNotes) {
      activeTypes.push('note', 'folder');
      if (!plugin.settings.cloudPreviewEnabled || plugin.settings.cloudPreviewTypeRestricted) {
        activeTypes.push('file');
      }
    }
    if (plugin.settings.configSyncEnabled && shouldSyncConfigs) {
      activeTypes.push('setting');
    }
    plugin.progressTracker.reset(activeTypes);
    plugin.syncPageStateMap.clear(); // 开始新一轮同步，清空上一轮的页状态残留，防 Context 错乱 / Start new sync, clear stale page states
    plugin.totalFilesToDownload = 0;
    plugin.downloadedFilesCount = 0;
    plugin.totalChunksToDownload = 0;
    plugin.downloadedChunksCount = 0;
    plugin.totalChunksToUpload = 0;
    plugin.uploadedChunksCount = 0;
    // 清空 pending rename / delete ACK 队列前，必须同步释放对应 ConcurrencyLimiter 槽位与看门狗，避免同连接下永久槽位泄漏
    // Release held ConcurrencyLimiter slots & op watchdogs before clearing pending rename/delete ACK queues
    if (typeof releasePendingFileOpSlots === "function") releasePendingFileOpSlots(plugin);
    for (const pending of plugin.pendingFileRenames ?? []) plugin.concurrencyLimiter?.releaseSlot?.(pending.newPath, "file");
    plugin.pendingFileRenames = [];
    for (const path of plugin.pendingFileDeleteAcks ?? []) {
      if (!plugin.syncState.pendingFileSendSnapshots?.has(path)) plugin.concurrencyLimiter?.releaseSlot?.(path);
    }
    plugin.pendingFileDeleteAcks?.clear?.();

    if (typeof releasePendingNoteOpSlots === "function") releasePendingNoteOpSlots(plugin);
    for (const pending of plugin.pendingNoteRenames?.values?.() ?? []) plugin.concurrencyLimiter?.releaseSlot?.(pending.newPath, "note");
    plugin.pendingNoteRenames = new Map();
    for (const path of plugin.pendingNoteDeleteAcks ?? []) {
      if (!plugin.syncState.pendingNoteSendSnapshots?.has(path)) plugin.concurrencyLimiter?.releaseSlot?.(path);
    }
    plugin.pendingNoteDeleteAcks?.clear?.();

    if (typeof releasePendingConfigDeleteAckSlots === "function") releasePendingConfigDeleteAckSlots(plugin);
    for (const path of plugin.pendingConfigDeleteAcks ?? []) {
      if (!plugin.syncState.pendingConfigPushPaths?.has(path)) plugin.concurrencyLimiter?.releaseSlot?.(path);
    }
    plugin.pendingConfigDeleteAcks?.clear?.();
    // 清空 pending 删除路径集合，避免旧的 pending 条目干扰本次同步
    // Clear pending delete path sets to avoid stale entries interfering with this sync
    plugin.pendingDeleteNotePaths.clear();
    plugin.pendingDeleteFilePaths.clear();
    plugin.pendingDeleteFolderPaths.clear();
    plugin.pendingDeleteConfigPaths.clear();
    // 清空上一轮 NeedPush→Ack 页归属查找表（C3，见 sync_state.ts 注释），避免残留条目误归账到新一轮的页
    // Clear the previous round's NeedPush->Ack page-attribution lookup maps (C3, see sync_state.ts
    // comment), preventing stale entries from misattributing completions in the new round
    plugin.syncState.pendingNotePushPageIndex.clear()
    plugin.syncState.pendingFilePushPageIndex.clear()
    plugin.syncState.pendingConfigPushPageIndex.clear()
    // 注意：不清空 pendingConfigModifies，与 pendingNoteModifies 对齐——
    // 该集合记录扫描期间用户本地新改动的配置路径，需保留到扫描阶段用于跳过判断，
    // 由 receiveSyncEndWrapper (config SyncEnd) 或 cancelSync 负责清空
    // Note: do NOT clear pendingConfigModifies here, mirroring pendingNoteModifies —
    // it tracks configs locally modified since last scan and must survive into the
    // scan filter below; cleared by receiveSyncEndWrapper (config SyncEnd) or cancelSync

    let expectedCount = 0;
    if (plugin.settings.syncEnabled && shouldSyncNotes) {
      expectedCount += 1; // NoteSync
      expectedCount += 1; // FolderSync
      if (!plugin.settings.cloudPreviewEnabled || plugin.settings.cloudPreviewTypeRestricted) {
        expectedCount += 1; // FileSync
      }
    }
    if (plugin.settings.configSyncEnabled && shouldSyncConfigs) expectedCount += 1;
    plugin.expectedSyncCount = expectedCount;
    if (expectedCount === 0) {
      plugin.updateStatusBar("");
      release(); // 无同步任务，清空上下文 / No tasks, reset the context
      return;
    }

    if (manual && plugin.settings.isShowNotice && (plugin.settings.syncEnabled || plugin.settings.configSyncEnabled)) {
      showSyncNotice($("ui.status.starting"), 2500, { tone: "info" });
    }
    plugin.updateStatusBar($("ui.status.syncing"), 0, 1);

    const syncNotesActive = plugin.settings.syncEnabled && shouldSyncNotes;
    const syncConfigsActive = plugin.settings.configSyncEnabled && shouldSyncConfigs;
    // 本轮完整同步已接管断连期间的本地变化；丢弃旧 authRetry 定时器，防止过时重命名/删除在同步结束后倒放覆盖
    // Full reconnect sync supersedes queued offline auth retries; discard them so stale ops do not replay post-sync.
    if (syncNotesActive && !direction && plugin.websocket?.isAuth && plugin.fileHashManager?.isReady()) {
      plugin.eventManager?.discardAuthRetriesForSync?.();
    }
    // In manual-only mode no automatic network work is allowed. Use the
    // user's explicit request to repair instead of leaving a shard stuck.
    if (manual && plugin.settings.manualSyncEnabled && syncNotesActive && !direction &&
        plugin.fileHashManager?.repairCount?.()) {
      const socket = plugin.websocket.ws;
      const active = () => !isPluginUnloading && plugin.syncState.activeSyncContext === context &&
        socket === plugin.websocket.ws && plugin.websocket.isAuth;
      await plugin.fileHashManager.repairPartitions(active, async () => {
        await yieldToMain();
        return !active();
      });
      if (!active()) return;
    }
    const recovery = scanRecovery(plugin, context, !!direction);
    const vaultComplete = syncNotesActive && (syncMode === "auto" || syncMode === "note");
    const configComplete = syncConfigsActive && (syncMode === "auto" || syncMode === "config");
    const indexedFiles = !direction && (syncNotesActive || syncConfigsActive)
      ? plugin.smartSync?.begin(context, isLoadLastTime && !deepScan, vaultComplete, recovery.hasVaultPending, configComplete) ?? null
      : null;
    // Read synchronous storage once per round. Filter against the same
    // watermark we send, including any change-sequence rewind.
    const configBaseline = isLoadLastTime ? Number(plugin.localStorageManager.getMetadata("lastConfigSyncTime")) : 0;
    const cursor = (kind: SyncType, value: number) => plugin.smartSync?.cursor(context, kind, value) ?? value;
    let noteTime = isLoadLastTime ? cursor("note", Number(plugin.localStorageManager.getMetadata("lastNoteSyncTime"))) : 0;
    let fileTime = isLoadLastTime ? cursor("file", Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))) : 0;
    let folderTime = isLoadLastTime ? cursor("folder", Number(plugin.localStorageManager.getMetadata("lastFolderSyncTime"))) : 0;
    const configTime = isLoadLastTime ? cursor("setting", configBaseline) : 0;
    const vaultList = indexedFiles ?? (syncNotesActive ? plugin.app.vault.getAllLoadedFiles() : []);
    const configDirs = [plugin.app.vault.configDir, ...getConfigSyncCustomDirs(plugin)];
    let configPaths: string[] = [];
    let configScanFailed = false;
    let indexedConfigs = false;
    const configScanStartedAt = Date.now();
    let configScanEndedAt = 0;
    const indexedMissingConfigs: string[] = [];
    const indexedVirtualConfigs: string[] = [];
    // Start at idle priority and overlap the probes with the vault scan.
    const configScan = (async () => {
      if (!syncConfigsActive) return;
      try {
        // 若启动期刚捕获到其他插件写入 .obsidian 配置目录的事件，先短暂等待写盘平稳再扫描
        if (!direction) {
          await plugin.configManager?.waitForStartupQuiescence?.(
            () => plugin.syncState.activeSyncContext === context && !isPluginUnloading,
            1800,
            8000
          );
          if (plugin.syncState.activeSyncContext !== context || isPluginUnloading) return;
        }
        const changed = !direction ? plugin.smartSync?.configCandidates(context,
          isLoadLastTime && !deepScan && !recovery.hasConfigPending && configTime > 0) : null;
        if (changed) {
          indexedConfigs = true;
          const existingChanged: string[] = [];
          for (const path of changed) {
            if (configIsPathExcluded(path, plugin) || !configShouldSyncFile(path, plugin)) continue;
            if (path.startsWith(plugin.localStorageManager.syncPathPrefix)) {
              indexedVirtualConfigs.push(path);
              continue;
            }
            const exists = await configRead(path, () => plugin.app.vault.adapter.exists(path));
            if (!current()) return;
            if (exists) {
              existingChanged.push(path);
            } else if (plugin.configHashManager?.isReady?.() && plugin.configHashManager.getPathHash(path) !== null) {
              indexedMissingConfigs.push(path);
            }
          }
          configPaths = existingChanged;
        }
        if (!indexedConfigs) {
          await new Promise<void>(resolve => {
            if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(() => resolve(), { timeout: 32 });
            else window.setTimeout(resolve, 0);
          });
          if (plugin.syncState.activeSyncContext !== context) return;
          configPaths = await configAllPaths(configDirs, plugin, true);
        }
      } catch (e: unknown) {
        return { error: e };
      } finally {
        configScanEndedAt = Date.now();
      }
    })();

    const willTrackVaultFiles = !indexedFiles && syncNotesActive && (canSendDeletions(plugin) || isLoadLastTime);
    const trackedPathsTotal = willTrackVaultFiles ? plugin.fileHashManager.getAllPaths().length : 0;
    const trackedFolderPathsTotal = willTrackVaultFiles && plugin.folderSnapshotManager?.isReady()
      ? plugin.folderSnapshotManager.getAllPaths().length : 0;
    const searchTasks: Array<{ id: string; total: number }> = [];
    if (syncNotesActive) searchTasks.push({ id: 'vault', total: vaultList.length });
    if (trackedPathsTotal + trackedFolderPathsTotal > 0) searchTasks.push({ id: 'tracked', total: trackedPathsTotal + trackedFolderPathsTotal });
    // Configuration paths are unknown until listing finishes. Reserve a
    // quarter of mixed search for adapter I/O without moving the bar back.
    const inventoryUnits = vaultList.length + trackedPathsTotal + trackedFolderPathsTotal;
    const configUnits = inventoryUnits ? Math.ceil(inventoryUnits / 3) : 100;
    if (syncConfigsActive) searchTasks.push({ id: 'config', total: configUnits });
    plugin.progressTracker.beginSearch(searchTasks);

    // --- 新增：初始化哈希扫描日志 ---
    const hashingLogId = `hashing-${context}`;
    if (plugin.settings.syncEnabled || plugin.settings.configSyncEnabled) {
      SyncLogManager.getInstance().addOrUpdateLog({
        id: hashingLogId,
        type: 'info',
        action: `VaultScanning_${plugin.currentSyncType}`,
        status: 'pending',
        progress: 0,
        message: plugin.currentSyncType === 'full' ? '正在检查全部文件…' : '正在检查文件变化…'
      });
    }

    const stage = (name: string, done = 0, total = 0) => {
      if (!current()) return;
      SyncLogManager.getInstance().addOrUpdateLog({
        id: hashingLogId, type: "info", action: "VaultScanning_" + plugin.currentSyncType,
        status: "pending", progress: plugin.progressTracker.getOverallPct(),
        message: name + (total ? " " + done + "/" + total + " · 本阶段 " + Math.floor(100 * done / total) + "%" : "")
      });
    };
    const scanClock = () => (typeof window !== "undefined" ? window.performance?.now() : undefined) ?? Date.now();
    let sliceStart = scanClock();
    const yieldScan = async () => {
      if (scanClock() - sliceStart >= 6) {
        await yieldToMain();
        sliceStart = scanClock();
      }
    };

    const notes: SnapFile[] = [], files: SnapFile[] = [], configs: SnapFile[] = [], folders: SnapFolder[] = [];
    // Only locally verified zero-size reports need a separate cache revision for mirror planning.
    const verifiedZero = new Map<string, { revision: number; digest?: string }>();
    const delNotes: PathHashFile[] = [], delFiles: PathHashFile[] = [], delConfigs: PathHashFile[] = [], delFolders: PathHashFile[] = [];
    const missingNotes: PathHashFile[] = [], missingFiles: PathHashFile[] = [], missingConfigs: PathHashFile[] = [], missingFolders: PathHashFile[] = [];

    // 预先标记未参与本次同步的模块为已结束，避免 checkSyncCompletion 永远等待它们
    // Pre-mark modules not participating in this sync as ended to prevent checkSyncCompletion from waiting forever
    if (!(plugin.settings.syncEnabled && shouldSyncNotes)) {
      plugin.noteSyncEnd = true;
      plugin.fileSyncEnd = true;
      plugin.folderSyncEnd = true;
    } else if (plugin.settings.cloudPreviewEnabled && !plugin.settings.cloudPreviewTypeRestricted) {
      plugin.fileSyncEnd = true;
    }
    if (!(plugin.settings.configSyncEnabled && shouldSyncConfigs)) {
      plugin.configSyncEnd = true;
    }

    if (syncNotesActive) {
      const list = vaultList;
      let processedCount = 0;
      const totalFiles = list.length;

      // --- PERF: Limit hash computations per sync cycle ---
      // Prevents V8 heap exhaustion on first full scan of large vaults.
      const MAX_HASH_PER_CYCLE = isLoadLastTime && !direction && plugin.settings.hashSyncLimitEnabled !== false ? (plugin.settings.hashSyncLimit ?? 20000) : Infinity;
      let hashComputeCount = 0;

      const hashes = hashQueue(plugin);
      // 单向拉取不进入双向重试队列。在同一个超时预算内只补读一次。
      // Retry a transient pull read once, without scheduling a two-way sync.
      async function readForScan<T>(read: () => Promise<T>): Promise<T> {
        try {
          return await read();
        } catch (error) {
          if (direction !== "pull" || !current()) throw error;
          return read();
        }
      }

      const vaultStage = indexedFiles ? "笔记和附件变更" : "本地文件清单";
      if (totalFiles) stage(vaultStage, 0, totalFiles);
      for (const file of list) {
        if (processedCount && processedCount % 20 === 0) {
          await yieldScan();
          if (!current()) return;
          plugin.progressTracker.recordSearchProgress('vault', processedCount);
          if (processedCount % 100 === 0) stage(vaultStage, processedCount, totalFiles);
        }
        processedCount++;

        try {
          if (file instanceof TFolder) {
            if (file.path === "/") continue;
            if (isFolderSyncPathExcluded(file.path, plugin)) continue;
            if (!direction && (plugin.eventManager?.hasDeferredRenameTarget?.(file.path) || plugin.syncOutbox?.protected(file.path))) continue;
            const snapshotMtime = plugin.folderSnapshotManager.getMtime(file.path);
            // Without a prior watermark or snapshot this folder must be reported.
            // A snapshot set to the server-confirmed watermark is already accounted for (inclusive).
            if (isLoadLastTime && folderTime > 0 && snapshotMtime !== null && snapshotMtime <= folderTime) continue;
            folders.push({
              path: file.path,
              pathHash: hashContent(file.path),
            });
            continue;
          }

          if (file instanceof TFile) {
            if (isPathExcluded(file.path, plugin)) continue;
            if (!direction && (plugin.eventManager?.hasDeferredRenameTarget?.(file.path) || plugin.syncOutbox?.protected(file.path))) continue;
            // A lost baseline cannot safely authorize a bidirectional push.
            if (!direction && plugin.fileHashManager.awaitingRepair?.(file.path)) {
              if (plugin.smartSync?.dirty(context, file.path) || recovery.retry(file.path)) plugin.smartSync?.holdRepair?.(file.path);
              continue;
            }
            if (file.extension.toLowerCase() === "md") {
              // Issue #276: 处于未解决冲突状态的笔记不得在同步扫描期强制推送，防止覆盖其他设备
              if (!direction && (plugin.syncState.conflictedPaths.has(file.path) || isPendingRenameConflictSource?.(plugin, file.path))) continue;

              const cachedNoteHash = deepScan || plugin.smartSync?.dirty(context, file.path) || recovery.retry(file.path) || (direction && !incrementalMirror) ? null : plugin.fileHashManager.getValidHash(file.path, file.stat.mtime, file.stat.size);
              // P0-1: 增量跳过要求本地有效缓存哈希与云端同步基准表（syncHashMap）一致
              if (isLoadLastTime
                && file.stat.mtime < noteTime
                && cachedNoteHash !== null
                && cachedNoteHash === plugin.fileHashManager.getPathHash(file.path)
                && !plugin.pendingNoteModifies.has(file.path)) continue;

              // Skip excessively large .md files (>noteSyncLimit MB)
              const noteLimit = (plugin.settings.noteSyncLimit ?? 20) * 1024 * 1024;
              if (file.stat.size > noteLimit) {
                recovery.excluded("note", file.path, formatFileSize(noteLimit));
                continue;
              }

              // #326 legacy-server scan guard: on pre-vNext servers without NoteCommit, probe
              // never-synced 0-byte notes before reporting them in NoteSync so an auto-created
              // empty daily note never overwrites remote content.
              if (
                !useNoteCommit(plugin) &&
                !direction &&
                !plugin.settings.readonlySyncEnabled &&
                !plugin.settings.manualSyncEnabled &&
                file.stat.size === 0 &&
                plugin.fileHashManager.getPathHash(file.path) === null &&
                probeEmptyNoteInsteadOfUpload(plugin, file.path, "", null)
              ) {
                continue;
              }

              if (cachedNoteHash !== null) {
                const baseHash = plugin.fileHashManager.getPathHash(file.path);
                notes.push({
                  path: file.path,
                  pathHash: hashContent(file.path),
                  contentHash: cachedNoteHash,
                  mtime: file.stat.mtime,
                  ctime: file.stat.ctime,
                  size: file.stat.size,
                  ...(baseHash !== null ? { baseHash } : { baseHashMissing: true }),
                });
              } else {
                if (hashComputeCount >= MAX_HASH_PER_CYCLE) {
                  recovery.miss("note", file.path, null, true);
                  continue;
                }
                hashComputeCount++;
                const notePath = file.path, noteMtime = file.stat.mtime, noteCtime = file.stat.ctime, noteSize = file.stat.size;
                await hashes.schedule(file.stat.size, async () => {
                  if (!current()) return;
                  let timeoutId: number | null = null;
                  try {
                    // PR #281 / P2-8: 将 vault.read 与 hashContentAsync 一并纳入超时竞速，并在 finally 释放定时器
                    // 同时拦截非空文件读出空串或读取失败，避免将其按空文档入库或覆盖远端
                    const contentHash = await Promise.race([
                      readForScan(async () => {
                        const content = typeof readVaultNoteText === "function"
                          ? await readVaultNoteText(plugin.app, file)
                          : await plugin.app.vault.read(file);
                        return await hashContentAsync(content);
                      }),
                      new Promise<never>((_, reject) => {
                        timeoutId = window.setTimeout(() => reject(new Error("Hash timeout")), 15000);
                      })
                    ]);
                    if (plugin.syncState.activeSyncContext !== context || isPluginUnloading) return;
                    // 读后复检 mtime/size：若扫描期间用户或插件改写了该笔记，不写入错配的 (newHash, oldMtime) 缓存
                    const latestNote = plugin.app.vault.getFileByPath?.(notePath) ?? file;
                    if (latestNote instanceof TFile && (latestNote.stat.mtime !== noteMtime || latestNote.stat.size !== noteSize)) {
                      if (direction === "pull") recovery.defer(notePath, "读取期间笔记发生变化");
                      else plugin.smartSync?.retryTransfer(notePath);
                      return;
                    }
                    SyncLogManager.getInstance().resolveFailures?.(["ScanRetry"],notePath);
                    plugin.scannedNoteHashes.set(notePath, { hash: contentHash, mtime: noteMtime, size: noteSize });
                    const baseHash = plugin.fileHashManager.getPathHash(notePath);
                    notes.push({
                      path: notePath,
                      pathHash: hashContent(notePath),
                      contentHash: contentHash,
                      mtime: noteMtime,
                      ctime: noteCtime,
                      size: noteSize,
                      ...(baseHash !== null ? { baseHash } : { baseHashMissing: true }),
                    });
                  } catch (error) {
                    recovery.miss("note", notePath, error);
                  } finally {
                    if (timeoutId !== null) window.clearTimeout(timeoutId);
                  }
                });
                if (!current()) return;
              }
            } else {
              if (isLargeBinarySyncRisk(file.stat.size, plugin)) {
                recovery.excluded("file", file.path, describeBinarySyncLimit(plugin));
                continue;
              }
              // PR #315: 上次下载写盘被打断，本地文件可能残缺：本轮不上传，同步结束后重新下载
              if (hasPendingDownloadCommit?.(plugin, file.path)) continue;
              const skipSync = plugin.settings.cloudPreviewEnabled && (!plugin.settings.cloudPreviewTypeRestricted || FileCloudPreview.isRestrictedType("." + file.extension));
              if (skipSync) continue;

              const cachedFileEntry = deepScan || plugin.smartSync?.dirty(context, file.path) || recovery.retry(file.path) ||
                (direction && (!incrementalMirror || file.stat.size === 0)) ? null :
                plugin.fileHashManager.getValidHashEntry(file.path, file.stat.mtime, file.stat.size);
              const cachedFileHash = cachedFileEntry?.hash ?? null;
              // P0-1: 增量跳过要求本地有效缓存哈希与云端同步基准表（syncHashMap）一致
              if (isLoadLastTime
                && file.stat.mtime < fileTime
                && cachedFileHash !== null
                && cachedFileHash === plugin.fileHashManager.getPathHash(file.path)
                && !plugin.pendingUploadHashes.has(file.path)) continue;

              if (cachedFileHash !== null) {
                const baseHash = plugin.fileHashManager.getPathHash(file.path);
                files.push({
                  path: file.path,
                  pathHash: hashContent(file.path),
                  contentHash: cachedFileHash,
                  mtime: file.stat.mtime,
                  ctime: file.stat.ctime,
                  size: cachedFileEntry?.size ?? file.stat.size,
                  ...(baseHash !== null ? { baseHash } : { baseHashMissing: true }),
                });
              } else {
                if (hashComputeCount >= MAX_HASH_PER_CYCLE) {
                  recovery.miss("file", file.path, null, true);
                  continue;
                }
                hashComputeCount++;
                const attPath = file.path, attMtime = file.stat.mtime, attCtime = file.stat.ctime, attSize = file.stat.size;
                await hashes.schedule(file.stat.size, async () => {
                  if (!current()) return;
                  let timeoutId: number | null = null;
                  try {
                    const deadline = new Promise<never>((_, reject) => {
                      timeoutId = window.setTimeout(() => reject(new Error("Hash timeout")), 15000);
                    });
                    const read = async (): Promise<{ hash: string; size: number; mtime?: number; digest?: string }> => {
                      if (attSize !== 0 || direction === "push") return hashFileWithSize(plugin.app, attPath);
                      const snapshot = await readFileSnapshot(plugin.app, attPath, { includeDigest: true });
                      if (!snapshot) throw Error("Attachment missing during scan");
                      return snapshot;
                    };
                    const hashed = await Promise.race([readForScan(read), deadline]);
                    if (plugin.syncState.activeSyncContext !== context || isPluginUnloading) return;
                    const actualSize = hashed.size;
                    if (actualSize !== attSize && isLargeBinarySyncRisk(actualSize, plugin)) {
                      recovery.excluded("file", attPath, describeBinarySyncLimit(plugin));
                      return;
                    }
                    let contentHash = hashed.hash;
                    if (actualSize > COMPLETE_SAMPLE_LIMIT && plugin.fileHashManager.getPathHash(attPath) &&
                        (contentHash === plugin.fileHashManager.getPathHash(attPath) || plugin.fileHashManager.getConfirmedDigest?.(attPath))) {
                      const bytes = await plugin.app.vault.adapter.readBinary(attPath);
                      if (bytes.byteLength !== actualSize) throw Error("Attachment size changed during scan");
                      contentHash = await attachmentVersionHash(plugin, attPath, bytes, contentHash);
                    }
                    // 文件在读取期间被改写时不要把旧快照发给服务端，否则会话大小与实际分片不一致
                    const adapter = plugin.app.vault.adapter;
                    const after = await Promise.race([adapter.stat(attPath), deadline]);
                    if (!current()) return;
                    // Android 可报告零字节和滞后的 TFile 时间。仅在两次读取一致且磁盘版本稳定时接受。
                    // Never infer stability from a time tolerance or cache a hash under a stale timestamp.
                    const staleZero = direction !== "push" && attSize === 0 && actualSize > 0 &&
                      after?.type === "file" && after.size === 0 && after.mtime !== attMtime;
                    let stable = after?.type === "file" && after.mtime === attMtime &&
                      (after.size === 0 || after.size === actualSize);
                    if (staleZero) {
                      const again = await Promise.race([read(), deadline]);
                      const latest = await Promise.race([adapter.stat(attPath), deadline]);
                      if (!current()) return;
                      stable = latest?.type === "file" && latest.mtime === after.mtime && latest.size === after.size &&
                        hashed.mtime === after.mtime && again.mtime === after.mtime &&
                        again.size === actualSize && again.hash === hashed.hash &&
                        (actualSize <= COMPLETE_SAMPLE_LIMIT || (!!hashed.digest && again.digest === hashed.digest)) &&
                        plugin.app.vault.getFileByPath(attPath) === file && file.path === attPath &&
                        file.stat.mtime === attMtime && file.stat.size === attSize;
                    }
                    if (!stable) {
                      if (direction === "pull") recovery.defer(attPath, "读取期间附件发生变化");
                      else {
                        plugin.smartSync?.retryTransfer(attPath);
                        if (staleZero) recovery.miss("file", attPath, "两次读取的附件版本不一致");
                      }
                      return;
                    }
                    SyncLogManager.getInstance().resolveFailures?.(["ScanRetry"],attPath);
                    if (staleZero && direction === "pull") verifiedZero.set(attPath, {revision: attMtime, digest: hashed.digest});
                    if (!staleZero) plugin.scannedFileHashes.set(attPath, { hash: contentHash, mtime: attMtime, size: actualSize });
                    const baseHash = plugin.fileHashManager.getPathHash(attPath);
                    files.push({
                      path: attPath,
                      pathHash: hashContent(attPath),
                      contentHash: contentHash,
                      mtime: staleZero ? after.mtime : attMtime,
                      ctime: attCtime,
                      size: actualSize,
                      ...(baseHash !== null ? { baseHash } : { baseHashMissing: true }),
                    });
                  } catch (error) {
                    recovery.miss("file", attPath, error);
                  } finally {
                    if (timeoutId !== null) window.clearTimeout(timeoutId);
                  }
                });
                if (!current()) return;
              }
            }
          }
        } catch (error) {
          const kind = file instanceof TFolder ? "folder" : file.path.toLowerCase().endsWith(".md") ? "note" : "file";
          recovery.miss(kind, file.path, error);
        }
      }

      // 等待所有并发哈希任务收尾，确保后续的落盘/统计基于完整结果
      // Drain remaining in-flight concurrent hash tasks before persisting/reporting stats
      await hashes.drain();

      if (plugin.syncState.activeSyncContext !== context || isPluginUnloading) return;
      // Persist any newly computed hashes (breaks the Catch-22)
      commitScannedHashes(plugin.scannedNoteHashes, (m) => plugin.fileHashManager.bulkSetFromScanned(m));
      commitScannedHashes(plugin.scannedFileHashes, (m) => plugin.fileHashManager.bulkSetFromScanned(m));
      plugin.progressTracker.recordSearchProgress('vault', totalFiles);
      dump(`[ScanPerf] Scan done: ${hashComputeCount}/${MAX_HASH_PER_CYCLE} hashes computed, notes=${notes.length}, files=${files.length}, folders=${folders.length}`);

      // 检测被删除的文件 (对比哈希表和本地 Vault)
      const trackedTotal = trackedPathsTotal + trackedFolderPathsTotal;
      if (trackedTotal) stage("核对缺失文件", 0, trackedTotal);
      let trackedProcessed = 0;
      const reportTracked = () => {
        plugin.progressTracker.recordSearchProgress('tracked', trackedProcessed);
        stage("核对缺失文件", trackedProcessed, trackedTotal);
      };
      // A partial inventory cannot establish absence, even for read-only pulls.
      if (!indexedFiles && canSendDeletions(plugin)) {
        const trackedPaths = plugin.fileHashManager.getAllPaths();
        const localPathsSet = new Set(list.map(f => f.path)); // 优化：使用 Set 提高查找效率
        let delCount = 0;
        for (const path of trackedPaths) {
          delCount++;
          trackedProcessed++;
          if (delCount % 100 === 0) {
            await yieldScan();
            if (!current()) return;
            reportTracked();
          }
          if (localPathsSet.has(path) || isPathExcluded(path, plugin)) continue;
          if (!plugin.syncState?.direction && (plugin.eventManager?.hasDeferredRenameOrigin?.(path) || plugin.syncOutbox?.protected(path))) continue;
          const isNote = path.toLowerCase().endsWith(".md");
          // PR #315: 写盘被打断时本地文件可能不存在，这不是用户删除，不上报
          if (!isNote && hasPendingDownloadCommit?.(plugin, path)) continue;
          if (isNote && (plugin.syncState?.conflictedPaths?.has(path) || isPendingRenameConflictSource?.(plugin, path))) continue;
          if (!isNote && plugin.settings?.cloudPreviewEnabled) {
            const dot = path.lastIndexOf(".");
            const ext = dot >= 0 ? path.slice(dot) : "";
            if (!plugin.settings.cloudPreviewTypeRestricted || FileCloudPreview.isRestrictedType(ext)) continue;
          }
          if (!plugin.smartSync?.recovering(path)) {
            const item = { path: path, pathHash: hashContent(path) };
            if (!plugin.syncState?.direction && plugin.fileHashManager.requiresVerification?.(path)) {
              (isNote ? missingNotes : missingFiles).push(item);
              continue;
            }
            if (isNote) {
              delNotes.push(item);
            } else {
              delFiles.push(item);
            }
          }
        }

        // 检测被删除的文件夹
        if (plugin.folderSnapshotManager && plugin.folderSnapshotManager.isReady()) {
          const trackedFolderPaths = plugin.folderSnapshotManager.getAllPaths();
          const localFolderPathsSet = new Set(list.filter(f => f instanceof TFolder).map(f => f.path));
          let folderCount = 0;
          for (const path of trackedFolderPaths) {
            folderCount++;
            trackedProcessed++;
            if (folderCount % 100 === 0) {
              await yieldScan();
              if (!current()) return;
              reportTracked();
            }
            if (!localFolderPathsSet.has(path) && !isFolderSyncPathExcluded(path, plugin) &&
                !pendingFolderRenameAffects?.(plugin, path) && !pendingFolderDeleteAffects?.(plugin, path) &&
                !(!plugin.syncState?.direction && (plugin.eventManager?.hasDeferredRenameOrigin?.(path) || plugin.syncOutbox?.protected(path)))) {
              const target = !plugin.syncState?.direction && plugin.smartSync?.interruptedUnder?.(path) ? missingFolders : delFolders;
              target.push({ path: path, pathHash: hashContent(path) });
            }
          }
          // Delete nested folders bottom-up (deepest first) to match tree dependencies.
          delFolders.sort((a, b) => {
            const depthDiff = b.path.split("/").length - a.path.split("/").length;
            return depthDiff !== 0 ? depthDiff : b.path.localeCompare(a.path);
          });
        }
      } else if (!indexedFiles && isLoadLastTime) {
        // 增量同步且未开启离线删除同步：检测缺失的文件（哈希表中有但本地不存在）
        const trackedPaths = plugin.fileHashManager.getAllPaths();
        const localPathsSet = new Set(list.map(f => f.path));
        let missingCount = 0;
        for (const path of trackedPaths) {
          missingCount++;
          trackedProcessed++;
          if (missingCount % 100 === 0) {
            await yieldScan();
            if (!current()) return;
            reportTracked();
          }
          if (!localPathsSet.has(path) && !isPathExcluded(path, plugin)) {
            if (!plugin.syncState?.direction && (plugin.eventManager?.hasDeferredRenameOrigin?.(path) || plugin.syncOutbox?.protected(path))) continue;
            const isNote = path.toLowerCase().endsWith(".md");
            if (isNote && isPendingRenameConflictSource?.(plugin, path)) continue;
            if (!isNote && plugin.settings?.cloudPreviewEnabled) {
              const dot = path.lastIndexOf(".");
              const ext = dot >= 0 ? path.slice(dot) : "";
              if (!plugin.settings.cloudPreviewTypeRestricted || FileCloudPreview.isRestrictedType(ext)) continue;
            }
            const item = { path: path, pathHash: hashContent(path) };
            if (isNote) {
              missingNotes.push(item);
            } else {
              missingFiles.push(item);
            }
          }
        }

        // 检测缺失的文件夹
        if (plugin.folderSnapshotManager && plugin.folderSnapshotManager.isReady()) {
          const trackedFolderPaths = plugin.folderSnapshotManager.getAllPaths();
          const localFolderPathsSet = new Set(list.filter(f => f instanceof TFolder).map(f => f.path));
          let folderCount = 0;
          for (const path of trackedFolderPaths) {
            folderCount++;
            trackedProcessed++;
            if (folderCount % 100 === 0) {
              await yieldScan();
              if (!current()) return;
              reportTracked();
            }
            if (!localFolderPathsSet.has(path) && !isFolderSyncPathExcluded(path, plugin) &&
                !pendingFolderRenameAffects?.(plugin, path) && !pendingFolderDeleteAffects?.(plugin, path) &&
                !(!plugin.syncState?.direction && (plugin.eventManager?.hasDeferredRenameOrigin?.(path) || plugin.syncOutbox?.protected(path)))) {
              missingFolders.push({ path: path, pathHash: hashContent(path) });
            }
          }
        }
      }
      if (trackedProcessed > 0) plugin.progressTracker.recordSearchProgress('tracked', trackedProcessed);
    }

    if (!direction && syncNotesActive) {
      const retryMissing = plugin.smartSync?.missingRetries?.(context) ?? [];
      if (retryMissing.length) {
        const seenMissing = new Set([...missingNotes, ...missingFiles].map(item => item.path));
        for (const path of retryMissing) {
          const existing = plugin.app.vault.getAbstractFileByPath?.(path) ?? plugin.app.vault.getFileByPath?.(path);
          if (seenMissing.has(path) || isPathExcluded(path, plugin) || plugin.syncState.conflictedPaths.has(path) || isPendingRenameConflictSource?.(plugin, path) || (plugin.eventManager?.hasDeferredRenameOrigin?.(path) || plugin.syncOutbox?.protected(path)) || existing) continue;
          const isNote = path.toLowerCase().endsWith(".md");
          if (!isNote && plugin.settings.cloudPreviewEnabled) {
            const dot = path.lastIndexOf(".");
            const ext = dot >= 0 ? path.slice(dot) : "";
            if (!plugin.settings.cloudPreviewTypeRestricted || FileCloudPreview.isRestrictedType(ext)) continue;
          }
          seenMissing.add(path);
          (isNote ? missingNotes : missingFiles).push({ path, pathHash: hashContent(path) });
        }
      }
    }

    if (!direction && syncNotesActive && isLoadLastTime && plugin.fileHashManager.recoveryPulls) {
      const missing = new Set([...missingNotes, ...missingFiles].map(item => item.path));
      for (const path of plugin.fileHashManager.recoveryPulls()) {
        if (missing.has(path) || isPathExcluded(path, plugin) || plugin.app.vault.getAbstractFileByPath(path)) continue;
        const target = path.toLowerCase().endsWith(".md") ? missingNotes : missingFiles;
        target.push({path, pathHash:hashContent(path)});
      }
    }

    // Dispatch the completed vault inventory without waiting for slow settings.
    // Keep one context and one completion barrier. Mirrors need the full plan.
    const omitConfirmedConfig = (path: string, hash: string) =>
      configTime > 0 && configTime === configBaseline
      && !deepScan && !recovery.retry(path) && !plugin.smartSync?.recovering(path)
      && !plugin.pendingConfigModifies.has(path) && !plugin.pendingConfigDeleteAcks.has(path)
      && plugin.configHashManager.wasConfirmed?.(path, hash);
    let vaultSend: Promise<{error: unknown} | undefined> | undefined;
    if (!direction && syncNotesActive && syncConfigsActive && syncMode === "auto") {
      if (plugin.syncState.activeSyncContext !== context || isPluginUnloading) return;
      plugin.isSyncRequesting = true;
      for (const item of files) plugin.syncState.declaredFileSnapshots.set(item.path,
        { contentHash: item.contentHash, size: item.size, mtime: item.mtime });
      vaultSend = handleRequestSend(plugin, "note",
        {context, lastTime: noteTime, notes, delNotes, missingNotes},
        {context, lastTime: fileTime, files, delFiles, missingFiles},
        {context, lastTime: configTime, configs: [], delConfigs: [], missingConfigs: []},
        {context, lastTime: folderTime, folders, delFolders, missingFolders})
        .then(() => undefined, (error: unknown) => ({ error }));
    }
    if (syncConfigsActive && !configScanEndedAt) stage("读取配置目录");
    const scanResult = await configScan;
    if (plugin.syncState.activeSyncContext !== context || isPluginUnloading) return;
    if (scanResult) {
      const e = scanResult.error;
      // P0-2: 配置目录扫描异常仅隔离失败配置同步（跳过 delConfigs/missingConfigs/SettingSync），不中断笔记/附件/文件夹同步
      configScanFailed = true;
      plugin.smartSync?.retryTransfer(plugin.app.vault.configDir, true);
      dumpError("[FastSync] Config scan failed, isolating failure to config sync only:", e);
      recovery.failureIds.push(SyncLogManager.getInstance().addLog('info', 'ConfigScan', e instanceof Error ? e.message : String(e), 'error'));
      plugin.configSyncTasks.failed++;
      plugin.configSyncEnd = true;
      plugin.progressTracker.setDownloadTotal('setting', 0, plugin.syncState.syncDownChunkNum);
      plugin.progressTracker.recordUploadComplete('setting', 0);
    }
    let configCount = 0;
    const configLoopStartedAt = Date.now();
    const totalConfigs = configPaths.length;

    // Overlap at most one extra metadata probe. Consume results in order
    // and keep binary reads serial, including Android zero-size reports.
    const probe = async (path: string) => {
      try {
        if (configIsPathExcluded(path, plugin) || plugin.configConflictManager?.has(path)) return { skip: true } as const;
        const fullPath = normalizePath(path);
        const stat = await configRead(path, () => plugin.app.vault.adapter.stat(fullPath));
        return { fullPath, stat };
      } catch (error: unknown) { return { error }; }
    };
    const configStage = indexedConfigs ? "配置变更" : "配置文件清单";
    if (totalConfigs) stage(configStage, 0, totalConfigs);
    let nextProbe: ReturnType<typeof probe> | undefined;
    for (const path of configPaths) {
      if (!current()) return;
      const pending = nextProbe ?? probe(path);
      nextProbe = configCount + 1 < totalConfigs && !plugin.smartSync?.editing?.()
        ? probe(configPaths[configCount + 1]) : undefined;
      try {
        const result = await pending;
        if (!current()) return;
        if ("error" in result) throw result.error;
        if ("skip" in result) continue;
        const { fullPath, stat } = result;
        if (!stat) {
          // 启动期其他插件可能创建并立即删除临时/原子替换文件；未纳入历史追踪且非单向镜像时直接跳过，避免整轮误报失败
          const isTracked = !!plugin.configHashManager?.isReady?.() && plugin.configHashManager.getPathHash(path) !== null;
          if (!direction && !isTracked) {
            dump(`[ConfigScan] Transient untracked config disappeared during scan, skipping: ${path}`);
            continue;
          }
          throw new Error("配置文件在检索期间消失或无法读取");
        }
        plugin.configManager?.updateFileState?.(path, stat.mtime);
        // Enforce known sizes before reading. A zero from Android still
        // needs the actual byte count checked after the snapshot.
        if (stat.size > 0 && isLargeBinarySyncRisk(stat.size, plugin)) {
          recovery.excluded("config", path, describeBinarySyncLimit(plugin));
          continue;
        }
        const forceRead = deepScan || plugin.smartSync?.configDirty(context, path) || plugin.smartSync?.recovering(path) || recovery.retry(path);
        let cachedEntry: { hash: string; mtime: number; size: number } | null = null;
        if (!forceRead) {
          const cachedHash = plugin.configHashManager.getValidHash(path, stat.mtime, stat.size);
          if (cachedHash !== null) {
            cachedEntry = plugin.configHashManager.getValidHashEntry?.(path, stat.mtime, stat.size)
              ?? { hash: cachedHash, mtime: stat.mtime, size: stat.size };
          }
        }
        if (cachedEntry && isLoadLastTime && stat.mtime < configTime &&
          omitConfirmedConfig(path, cachedEntry.hash)) continue;

        // A metadata miss or dirty event invalidates a sampled hash. Reuse the
        // single binary read for a digest only when we have one to compare.
        const sampled = !cachedEntry && (stat.size > COMPLETE_SAMPLE_LIMIT || stat.size === 0);
        const baselineDigest = sampled ? plugin.configHashManager.getConfirmedDigest?.(path) : undefined;
        const hasConfirmedHash = sampled && !!plugin.configHashManager.getConfirmedHash?.(path);
        const readResult = await readStableConfigSnapshot(plugin.app, fullPath, {
          cached: cachedEntry, stat, ms: 30000,
          includeDigest: !!baselineDigest || hasConfirmedHash, verifyConsistency: !!baselineDigest || hasConfirmedHash
        });
        if (!current()) return;
        if (readResult.status === "busy") {
          // 其他插件正在持续写入该配置文件：不把本轮标为失败，交由防抖队列和下一轮静默补齐
          dump(`[ConfigScan] Config file is actively being written by another plugin, deferring: ${path}`);
          plugin.configManager?.scheduleDeferredPath?.(path, 1200, false);
          plugin.smartSync?.configChanged?.(path);
          continue;
        }
        if (readResult.status === "missing") {
          const isTracked = !!plugin.configHashManager?.isReady?.() && plugin.configHashManager.getPathHash(path) !== null;
          if (!direction && !isTracked) {
            dump(`[ConfigScan] Transient untracked config vanished before read, skipping: ${path}`);
            continue;
          }
          throw new Error("配置文件在检索期间消失或无法读取");
        }
        const snapshot = readResult.snapshot;
        if (isLargeBinarySyncRisk(snapshot.size, plugin)) {
          recovery.excluded("config", path, describeBinarySyncLimit(plugin));
          continue;
        }
        if (snapshot.size > 2 * 1024 * 1024) {
          SyncLogManager.getInstance().addOrUpdateLog({
            id: hashingLogId,
            type: 'info',
            action: `VaultScanning_${plugin.currentSyncType}`,
            message: `正在检查设置文件: ${path.split('/').pop()} (${formatFileSize(snapshot.size)})`
          });
        }

        const contentHash = snapshot.hash;
        const uncertain = !cachedEntry && snapshot.size > COMPLETE_SAMPLE_LIMIT &&
          plugin.configHashManager.getConfirmedHash?.(path) === contentHash &&
          (!snapshot.digest || snapshot.digest !== baselineDigest);
        if (uncertain) {
          // Do not let an empty SyncEnd pair a stale sample with fresh metadata.
          plugin.scannedConfigHashes.delete(path);
          if (snapshot.digest && !direction && !plugin.settings.readonlySyncEnabled) {
            plugin.syncState.pendingSampledConfigChanges.set(path, snapshot.mtime);
          }
        } else if (!cachedEntry || cachedEntry.hash !== contentHash) {
          SyncLogManager.getInstance().resolveFailures?.(["ScanRetry","ConfigScan"],path);
          plugin.scannedConfigHashes.set(path, { hash: contentHash, mtime: snapshot.mtime, size: snapshot.size });
        }

        // The service requests uploads for advertised paths outside its delta.
        // Omit only confirmed replays. Preserve retries, rewinds and full scans.
        if (!uncertain && omitConfirmedConfig(path, contentHash)) continue;
        configs.push({
          path: path,
          pathHash: hashContent(path),
          contentHash: contentHash,
          mtime: snapshot.mtime,
          ctime: snapshot.ctime,
          size: snapshot.size
        });
      } catch (e) {
        if (!current()) return;
        plugin.smartSync?.retryTransfer(path, true);
        recovery.miss("config", path, e);
        dump(`Error processing config file ${path}:`, e);
      } finally {
        configCount++;
        if (current() && (configCount % 10 === 0 || configCount === totalConfigs)) {
          plugin.progressTracker.recordSearchProgress("config", configUnits * 0.95 * configCount / totalConfigs);
          stage(configStage, configCount, totalConfigs);
          await yieldScan();
        }
      }
    }
    if (!current()) return;
    const configLoopEndedAt = Date.now();
    if (syncConfigsActive) {
      if (!configScanFailed) {
        if (!plugin.configSyncTasks.failed) plugin.configManager?.markInventoryReady?.();
        stage("核对配置清单");
      }
      plugin.syncState.lastConfigScanStats = {
        elapsedMs: Math.max(0, (configScanEndedAt || configLoopEndedAt) - configScanStartedAt) +
          Math.max(0, configLoopEndedAt - configLoopStartedAt),
        paths: configPaths.length,
        advertised: configs.length,
        indexed: indexedConfigs,
        failed: plugin.configSyncTasks?.failed ?? 0,
      };
      const stats = plugin.syncState.lastConfigScanStats;
      if (!configScanFailed && !stats.failed && !indexedConfigs) {
        SyncLogManager.getInstance().resolveFailures?.(["ConfigScan","ConfigScanStats"]);
      }
      SyncLogManager.getInstance().addOrUpdateLog({
        id: `config-scan-stats-${context}`,
        type: 'info',
        action: 'ConfigScanStats',
        status: configScanFailed ? 'error' : 'success',
        message: `配置扫描 ${stats.elapsedMs}ms · 路径 ${stats.paths} · 待发送 ${stats.advertised} · 索引 ${stats.indexed ? '命中' : '全量'} · 失败 ${stats.failed}`
      });
    }

    if (plugin.syncState.activeSyncContext !== context || isPluginUnloading) return;
    recovery.finish(syncNotesActive, syncConfigsActive && !configScanFailed);
    if (direction === "push" && recovery.failed.size) {
      SyncLogManager.getInstance().addOrUpdateLog({
        id: hashingLogId, type: "info", action: "VaultScanning_" + plugin.currentSyncType,
        status: "error", failureIds: recovery.failureIds, message: "清单不完整，已停止单向同步"
      });
      throw new Error("清单不完整，已停止单向同步");
    }

    // 加入 LocalStorage 同步项
    const storageConfigs = plugin.settings.configSyncEnabled && shouldSyncConfigs && !configScanFailed
      ? await plugin.localStorageManager.getStorageConfigs()
      : [];
    if (!current()) return;
    // A confirmed virtual item may be omitted from the upload list but is still present.
    for (const path of indexedVirtualConfigs) {
      if (!storageConfigs.some(sc => sc.path === path) && plugin.configHashManager?.isReady?.()
          && plugin.configHashManager.getPathHash(path) !== null) indexedMissingConfigs.push(path);
    }
    for (const sc of storageConfigs) {
      if (configIsPathExcluded(sc.path, plugin) || plugin.configConflictManager?.has(sc.path)) continue;
      if (omitConfirmedConfig(sc.path, sc.contentHash)) continue;
      configs.push(sc);
    }

    // 检测被删除/缺失的配置文件（P0-2: 过滤未启用的虚拟键及不符合 configShouldSyncFile 的路径）
    if (!indexedConfigs && plugin.settings.configSyncEnabled && shouldSyncConfigs && !configScanFailed) {
      const enabledVirtualKeys = new Set(plugin.localStorageManager.getKeys());
      const shouldCheckTrackedConfig = (trackedPath: string): boolean => {
        if (configIsPathExcluded(trackedPath, plugin) || plugin.configConflictManager?.has(trackedPath)) return false;
        const virtualKey = plugin.localStorageManager.pathToKey(trackedPath);
        if (virtualKey !== null) {
          return enabledVirtualKeys.has(virtualKey);
        }
        return configShouldSyncFile(trackedPath, plugin);
      };

      let trackedConfigProcessed = 0;
      if (canSendDeletions(plugin)) {
        if (plugin.configHashManager && plugin.configHashManager.isReady()) {
          const trackedConfigPaths = plugin.configHashManager.getAllPaths();
          const localConfigPathsSet = new Set(configPaths);
          for (const sc of storageConfigs) {
            localConfigPathsSet.add(sc.path);
          }

          for (const path of trackedConfigPaths) {
            trackedConfigProcessed++;
            if (trackedConfigProcessed % 100 === 0) {
              await yieldScan();
              if (!current()) return;
            }
            if (localConfigPathsSet.has(path) || !shouldCheckTrackedConfig(path)) continue;
            if (!plugin.smartSync?.recovering(path)) {
              delConfigs.push({ path: path, pathHash: hashContent(path) });
            }
          }
        }
      } else if (isLoadLastTime) {
        if (plugin.configHashManager && plugin.configHashManager.isReady()) {
          const trackedConfigPaths = plugin.configHashManager.getAllPaths();
          const localConfigPathsSet = new Set(configPaths);
          for (const sc of storageConfigs) {
            localConfigPathsSet.add(sc.path);
          }

          for (const path of trackedConfigPaths) {
            trackedConfigProcessed++;
            if (trackedConfigProcessed % 100 === 0) {
              await yieldScan();
              if (!current()) return;
            }
            if (!localConfigPathsSet.has(path) && shouldCheckTrackedConfig(path)) {
              missingConfigs.push({ path: path, pathHash: hashContent(path) });
            }
          }
        }
      }
    } else if (indexedConfigs && indexedMissingConfigs.length > 0 && plugin.settings.configSyncEnabled && shouldSyncConfigs && !configScanFailed) {
      if (canSendDeletions(plugin)) {
        for (const path of indexedMissingConfigs) {
          if (plugin.configConflictManager?.has(path)) continue;
          if (!plugin.smartSync?.recovering(path)) {
            delConfigs.push({ path, pathHash: hashContent(path) });
          }
        }
      } else if (isLoadLastTime) {
        for (const path of indexedMissingConfigs) {
          if (plugin.configConflictManager?.has(path)) continue;
          missingConfigs.push({ path, pathHash: hashContent(path) });
        }
      }
    }

    // 分批发送方案替代原截断方案：不再对 sync 数组截断，所有数据通过 sendInBatches 分批发送
    // Replaced truncation with batch-send: arrays are no longer capped; sendInBatches handles chunking
    dump(`[Sync] Arrays ready: notes=${notes.length}, files=${files.length}, folders=${folders.length}, configs=${configs.length}`);

    if (direction) {
      const plan = await prepareMirror(plugin, context, direction, [...notes, ...files, ...folders], {
        missed: recovery.failed, report: recovery.defer, verifiedZero,
      });
      if (plugin.syncState.activeSyncContext !== context) return;
      plugin.syncState.mirror = plan;
      if (incrementalMirror && direction === "pull") {
        // Request exactly the changed paths against each inventory's own revision.
        // Never advance or reuse the bidirectional watermark.
        noteTime = plan.revisions.note;
        fileTime = plan.revisions.file;
        folderTime = plan.revisions.folder;
        for (const [path, kind] of plan.changes) {
          const requests = kind === "folder" ? missingFolders : kind === "note" ? missingNotes : missingFiles;
          requests.push({path, pathHash:hashContent(path)});
        }
      }
    }
    const included = (item: {path:string}) => incrementalMirror
      ? direction === "push" && plugin.syncState.mirror?.changes.has(item.path)
      : plugin.syncState.mirror?.allowed.has(item.path);
    const noteData: NoteSyncData = { lastTime: noteTime, notes: direction ? notes.filter(included) : notes, delNotes, missingNotes };
    const fileData: FileSyncData = { lastTime: fileTime, files: direction ? files.filter(included) : files, delFiles, missingFiles };
    if (!vaultSend) for (const item of fileData.files) {
      plugin.syncState.declaredFileSnapshots.set(item.path, { contentHash: item.contentHash, size: item.size, mtime: item.mtime });
    }
    if (!configScanFailed && syncConfigsActive) {
      const canCheckConfirmed = typeof plugin.configHashManager?.wasConfirmed === "function";
      for (const item of configs) {
        if (plugin.syncState.pendingSampledConfigChanges?.has(item.path)) continue;
        const pendingHash = plugin.pendingConfigModifies.get(item.path);
        if (pendingHash === item.contentHash || (pendingHash === undefined && canCheckConfirmed && !plugin.configHashManager.wasConfirmed(item.path, item.contentHash))) {
          plugin.syncState.pendingConfigComparisons.set(item.path, item.contentHash);
        }
      }
    }
    const configData: ConfigSyncData = { lastTime: configTime, configs, delConfigs, missingConfigs };
    // The server creates missing folders directly from this inventory.
    const folderData: FolderSyncData = { lastTime: folderTime, folders: direction === "pull" ? [] : direction ? folders.filter(included) : folders, delFolders, missingFolders };

    noteData.context = context;
    fileData.context = context;
    configData.context = context;
    folderData.context = context;

    // --- 结束哈希扫描日志 ---
    if (plugin.settings.syncEnabled || plugin.settings.configSyncEnabled) {
      const scanDeferred = direction === "pull" ? recovery.failed.size : 0;
      const scanErrors = (direction === "pull" ? 0 : recovery.failed.size) + Number(configScanFailed);
      const failureIds = scanErrors && recovery.failureIds.length === scanErrors ? [...recovery.failureIds] : undefined;
      SyncLogManager.getInstance().addOrUpdateLog({
        id: hashingLogId,
        type: 'info',
        action: `VaultScanning_${plugin.currentSyncType}`,
        status: scanErrors ? 'error' : 'success', failureIds,
        progress: 100,
        message: (scanErrors ? "未完成检索 " + scanErrors + " 项，请查看失败日志 · " : scanDeferred ? "部分路径延后处理 " + scanDeferred + " 项 · " : "") + `${plugin.currentSyncType === 'full' ? '全量' : '增量'}扫描完成 | 笔记: ${notes.length} | 附件: ${files.length} | 配置: ${configs.length} | 文件夹: ${folders.length}`
      });
    }

    if (syncConfigsActive) plugin.progressTracker.recordSearchProgress('config', configUnits);
    plugin.progressTracker.finishSearch();

    // Yield to let the 100% progress message render before entering WebSocket send phase
    await sleep(0);

    if (plugin.syncState.activeSyncContext !== context || cancelDisabledRound(plugin)) return;

    // 本轮只发送已扫描的模块，新启用的模块留给下一轮。
    // Never send an empty inventory for a domain enabled after the scan began.
    const sendMode = vaultSend || !syncNotesActive ? "config" : syncConfigsActive ? "auto" : "note";
    // 设置发起请求状态位，防止 checkSyncCompletion 过早判定结束 (Set requesting flag to prevent premature completion detection)
    plugin.isSyncRequesting = true;

    try {
      const [, vaultResult] = await Promise.all([
        handleRequestSend(plugin, sendMode, noteData, fileData, configData, folderData, configScanFailed),
        vaultSend
      ]);
      if (vaultResult) throw vaultResult.error;
    } finally {
      if (plugin.syncState.activeSyncContext === context) plugin.isSyncRequesting = false;
    }
    if (plugin.syncState.activeSyncContext !== context) return;

    monitorRound(plugin, context);
  } catch (error) {
    dump("Sync failed with error: " + (error instanceof Error ? error.message : String(error)));
    // 归属判断：只有当前活跃上下文仍是本次会话时才清空/重置，防止旧会话的迟到异常把新会话清掉
    if (plugin.syncState.activeSyncContext === context) {
      const pullChanges = direction === "pull" ? plugin.syncState.pullChanges : undefined;
      release();
      plugin.isSyncing = false;
      plugin.isSyncRequesting = false;
      clearRoundUploadQueue();
      resetFileDownloadSessions(plugin, true);
      settleAllBatchSendSessionsOnClose();
      releaseRoundConcurrency(plugin);
      plugin.resetSyncTasks();
      plugin.syncPageStateMap?.clear?.();
      plugin.pendingDeleteNotePaths?.clear?.();
      plugin.pendingDeleteFilePaths?.clear?.();
      plugin.pendingDeleteFolderPaths?.clear?.();
      plugin.pendingDeleteConfigPaths?.clear?.();
      plugin.syncState.pendingNotePushPageIndex?.clear?.();
      plugin.syncState.pendingFilePushPageIndex?.clear?.();
      plugin.syncState.pendingConfigPushPageIndex?.clear?.();
      plugin.syncState.pendingNotePushPaths?.clear?.();
      plugin.syncState.pendingFilePushPaths?.clear?.();
      plugin.syncState.pendingConfigPushPaths?.clear?.();
      clearRoundSendSnapshots(plugin);
      plugin.syncState.pendingSyncEndTimestamps = {};
      plugin.smartSync?.abortRound?.(context);
      queuePullChangeHints(plugin, pullChanges);
      SyncLogManager.getInstance().addLog("info", "SyncFailed",
        "同步未完成 · " + (error instanceof Error ? error.message : String(error)), "error");
      plugin.progressTracker.forceComplete(false);
      if (direction) showSyncNotice($("ui.status.failed") + " · " + String(error), 10000, { tone: "error" });
      plugin.updateStatusBar($("ui.status.failed") || "Sync Failed");
    } else {
      dump(`[SyncContext] Stale sync session (context=${context}) failed after being superseded; skip clobbering active state.`);
    }
  } finally {
    // 发送结束后仍须保持会话锁，直到所有下载和 ACK 完成。
    // Keep the round locked after sending, until downloads and ACKs finish.
    if (released && plugin.syncState.activeSyncContext === null) {
      plugin.isSyncing = false;
      plugin.isSyncRequesting = false;
      const connectedAfter = plugin.websocket?.isAuth &&
        (!plugin.websocket.isConnected || plugin.websocket.isConnected());
      if (connectedAfter) {
        if (!direction) plugin.eventManager?.flushDeferredVaultEvents?.();
        flushAfterInterruptedRound(plugin);
      }
      consumeQueuedManualSync(plugin);
    }
  }
};

/**
 * 取消当前正在进行的同步，并重置所有运行时状态。
 * @param silent 为 true（插件卸载场景）时静默清理，不记录取消日志
 */
function flushAfterInterruptedRound(plugin: FastSync) {
  if (plugin.unloaded || !plugin.websocket?.isAuth || !plugin.settings?.configSyncEnabled ||
      plugin.settings.manualSyncEnabled || plugin.settings.readonlySyncEnabled) return;
  void plugin.configManager?.flushPendingChanges?.().catch(error => dumpError("Deferred configuration sync failed", error));
}

// Queue local paths touched during a one-way pull for the next normal idle
// reconciliation. Never initiate an upload from manual/readonly/paused modes.
function queuePullChangeHints(plugin: FastSync, hints?: Set<string>): void {
  if (!hints?.size || plugin.unloaded) return;
  const s = plugin.settings;
  if (!s.syncEnabled || s.manualSyncEnabled || s.readonlySyncEnabled) return;
  if (plugin.websocket?.oneWayPending || plugin.syncState.direction) return;
  for (const path of hints) if (path) plugin.smartSync?.retryTransfer(path, false, undefined, true);
}

export function cancelSync(plugin: FastSync, silent = false, preservePending = false, reason: "cancel" | "failure" | "scope" = "cancel"): void {
  if (reason === "cancel") {
    plugin.syncState.queuedManualSync = undefined;
    plugin.syncState.pendingSyncType = null;
  }
  plugin.syncState.pendingManualReplay = undefined;
  if (plugin.syncState.progressCheckIntervalId !== null) {
    window.clearInterval(plugin.syncState.progressCheckIntervalId);
    plugin.syncState.progressCheckIntervalId = null;
  }

  const direction = plugin.syncState.direction;
  const pullChanges = direction === "pull" ? plugin.syncState.pullChanges : undefined;
  const singlePull = plugin.syncState.singlePull;
  if (singlePull) preservePending = true;
  if (plugin.websocket?.oneWayPending && !plugin.syncState.activeSyncContext) plugin.websocket.unRegister(true);
  plugin.syncState.activeSyncContext = null;
  plugin.isSyncRequesting = false;
  plugin.syncTypeCompleteCount = 0;

  // 清理下载会话、批发送窗口会话与并发槽位（P0-6 / P1-5）
  clearRoundUploadQueue();
  resetFileDownloadSessions(plugin, preservePending);
  settleAllBatchSendSessionsOnClose();
  releaseRoundConcurrency(plugin);
  plugin.smartSync?.abortRound?.();

  plugin.resetSyncTasks();
  plugin.syncPageStateMap.clear();
  plugin.totalFilesToDownload = 0;
  plugin.downloadedFilesCount = 0;
  plugin.totalChunksToDownload = 0;
  plugin.downloadedChunksCount = 0;
  plugin.totalChunksToUpload = 0;
  plugin.uploadedChunksCount = 0;

  if (!singlePull) {
    // 清理待确认与重命名队列 / Clear pending queues and renames
    plugin.pendingFileRenames = [];
    plugin.pendingNoteRenames = new Map();
    plugin.pendingDeleteNotePaths.clear();
    plugin.pendingDeleteFilePaths.clear();
    plugin.pendingDeleteFolderPaths.clear();
    plugin.pendingDeleteConfigPaths.clear();
    plugin.pendingNoteDeleteAcks.clear();
    plugin.pendingFileDeleteAcks.clear();
    plugin.pendingConfigDeleteAcks.clear();
    plugin.syncState.pendingNotePushPageIndex.clear();
    plugin.syncState.pendingFilePushPageIndex.clear();
    plugin.syncState.pendingConfigPushPageIndex.clear();
    plugin.syncState.pendingNotePushPaths?.clear?.();
    plugin.syncState.pendingFilePushPaths?.clear?.();
    plugin.syncState.pendingConfigPushPaths?.clear?.();
    clearRoundSendSnapshots(plugin);
    plugin.syncState.pendingSyncEndTimestamps = {};
  }
  if (!direction && !preservePending) {
    clearRoundPendingMarkers(plugin);
  }

  plugin.progressTracker.forceComplete();
  resetStalledSyncState(plugin, true);
  plugin.isSyncing = false;
  if (reason !== "scope") queuePullChangeHints(plugin, pullChanges);
  if (reason !== "scope" && (!silent || reason === "failure")) flushAfterInterruptedRound(plugin);

  if (reason !== "cancel") {
    // 先提示中断，再检查是否仍有用户请求。 / Report interruption before the next request.
    void Promise.resolve().then(() => consumeQueuedManualSync(plugin));
    if (reason === "failure") return;
  }
  if (silent) return;

  if (!direction && plugin.websocket?.isAuth && (!plugin.websocket.isConnected || plugin.websocket.isConnected())) {
    plugin.eventManager?.flushDeferredVaultEvents?.();
  }

  plugin.updateStatusBar($("ui.status.cancelled") || "Sync Cancelled");

  // 记录一条“同步取消”的小结日志，供同步日志视图渲染卡片
  const syncType = plugin.syncState.currentSyncType;
  const summaryMessage = JSON.stringify({
    syncType, direction,
    hasChanges: false
  });

  SyncLogManager.getInstance().addOrUpdateLog({
    id: `summary-${Date.now()}`,
    type: 'info',
    action: 'SyncSummary',
    status: 'cancelled',
    message: summaryMessage,
    timestamp: Date.now()
  });

  dump(reason === "scope" ? "Sync scope disabled" : "Sync cancelled by user");
}


type AbsenceLists = Partial<Record<`${"del" | "missing"}${"Notes" | "Files" | "Folders" | "Settings"}`, PathHashFile[]>>;

// 清单生成后可能还要等待扫描、批次 ACK 和重传。只复查当前批次中的缺失项。
// Recheck absences at dispatch. Mirror pulls deliberately request existing paths.
function checkBatchPresence(plugin: FastSync, action: string, context: string | undefined, payload: AbsenceLists) {
  if (plugin.syncState.direction) return;
  const [del, missing, pending] = action === "SettingSync" ? ["delSettings", "missingSettings", plugin.pendingDeleteConfigPaths] as const
    : action === "FolderSync" ? ["delFolders", "missingFolders", plugin.pendingDeleteFolderPaths] as const
    : action === "NoteSync" ? ["delNotes", "missingNotes", plugin.pendingDeleteNotePaths] as const
    : ["delFiles", "missingFiles", plugin.pendingDeleteFilePaths] as const;
  if (!payload[del]?.length && !payload[missing]?.length) return;

  const vault = plugin.app.vault;
  const config = action === "SettingSync";
  const candidates = [...(payload[del] ?? []), ...(payload[missing] ?? [])];
  const present = new Set<string>();
  const assertCurrent = () => {
    if (plugin.unloaded || isPluginUnloading || (context && plugin.syncState.activeSyncContext !== context)) {
      throw new Error("Sync session superseded");
    }
  };
  const inVault = (path: string) => !config && (vault.getAbstractFileByPath?.(path) ?? vault.getFileByPath?.(path));
  const storageKey = (path: string) => config ? plugin.localStorageManager.pathToKey(path) : null;
  let next = 0;
  const check = async () => {
    while (next < candidates.length) {
      assertCurrent();
      const { path } = candidates[next++];
      if (storageKey(path) !== null) continue;
      if (inVault(path) || await vault.adapter.exists(path)) present.add(path);
    }
  };
  // Bound both adapter concurrency and the whole wait. A failed probe aborts the batch.
  let timer: number | undefined;
  return Promise.race([
    Promise.all(Array.from({ length: Math.min(8, candidates.length) }, check)),
    new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => reject(new Error("Batch presence check timed out")), 12000);
    }),
  ]).finally(() => {
    next = candidates.length;
    window.clearTimeout(timer);
  }).then(() => {
    assertCurrent();
    const absent = ({ path }: PathHashFile) => {
      if (present.has(path) || inVault(path) || (config && plugin.configConflictManager?.has(path))) return false;
      const key = storageKey(path);
      return key === null || plugin.localStorageManager.getItemValue(key) === null;
    };
    // Register only actual outbound deletes, before SendMessage can trigger SyncEnd.
    if (payload[del]?.length) {
      for (const item of payload[del]) pending.delete(item.path);
      payload[del] = canSendDeletions(plugin) ? payload[del].filter(absent) : [];
      for (const item of payload[del]) pending.add(item.path);
    }
    if (payload[missing]?.length) {
      payload[missing] = payload[missing].filter(absent);
      if (!payload[missing].length) delete payload[missing];
    }
  });
}

// 旧服务端按批等待 ACK。 / Stop-and-wait transport for legacy servers.
async function sendSyncInBatchesLegacy<T1, T2, T3>(
  plugin: FastSync,
  action: string,
  batchAckEvent: string,
  context: string | undefined,
  mainItems: T1[],
  delItems: T2[],
  missingItems: T3[],
  buildPayload: (
    mainChunk: T1[],
    delChunk: T2[],
    missingChunk: T3[],
    batchIndex: number,
    totalBatches: number
  ) => Record<string, unknown>,
  onLastBatchAcked?: () => void,
  syncUpChunkNum = plugin.syncState.syncUpChunkNum
): Promise<void> {
  const maxLen = Math.max(mainItems.length, delItems.length, missingItems.length);
  const totalBatches = Math.max(1, Math.ceil(maxLen / syncUpChunkNum));

  for (let batchIndex = 0; batchIndex < totalBatches; batchIndex++) {
    if (context && plugin.syncState.activeSyncContext !== context) throw new Error("Sync session superseded");
    const start = batchIndex * syncUpChunkNum;
    const end = start + syncUpChunkNum;

    const mainChunk = mainItems.slice(start, end);
    const delChunk = delItems.slice(start, end);
    const missingChunk = missingItems.slice(start, end);

    const isLast = batchIndex === totalBatches - 1;
    const payload = buildPayload(mainChunk, delChunk, missingChunk, batchIndex, totalBatches);
    const checking = checkBatchPresence(plugin, action, context, payload);
    if (checking) await checking;
    if (context && plugin.syncState.activeSyncContext !== context) throw new Error("Sync session superseded");

    if (!isLast) {
      // 非最后批：发送并阻塞等待服务端 BatchAck，超时则抛出异常
      // Non-final batch: send and await server BatchAck; throw on timeout
      await new Promise<void>((resolve, reject) => {
        let timer: number;
        const ackHandler = (data: unknown) => {
          const d = data as { context?: string; batchIndex?: number };
          if (d.context === context && d.batchIndex === batchIndex) {
            window.clearTimeout(timer);
            plugin.websocket.off(batchAckEvent, ackHandler);
            resolve();
          }
        };
        plugin.websocket.on(batchAckEvent, ackHandler);
        timer = window.setTimeout(() => {
          plugin.websocket.off(batchAckEvent, ackHandler);
          reject(new Error(`[BatchSync] ${action} batch ${batchIndex}/${totalBatches} ack timeout (15s)`));
        }, 15000);
        void plugin.websocket.SendMessage(action, payload).then((sent) => {
          if (!sent) {
            window.clearTimeout(timer);
            plugin.websocket.off(batchAckEvent, ackHandler);
            reject(new Error(`[BatchSync] ${action} batch ${batchIndex}/${totalBatches} failed to send`));
          }
        }).catch(error => {
          window.clearTimeout(timer);
          plugin.websocket.off(batchAckEvent, ackHandler);
          reject(error instanceof Error ? error : new Error("Sync batch send failed"));
        });
      });
    } else {
      // 最后批：发送后调用回调，交由原有 SyncEnd 流程完成
      const sent = await plugin.websocket.SendMessage(action, payload, undefined, () => {
        if (plugin.syncState.activeSyncContext === context) onLastBatchAcked?.();
      });
      if (!sent) {
        throw new Error(`[BatchSync] ${action} final batch ${batchIndex}/${totalBatches} failed to send`);
      }
    }
  }
}

/**
 * 单个上行批发送会话的滑动窗口状态机（设计稿 §3.2）。
 * P1-5 修复：发送前先占坑 inFlight、pump 重入保护、覆盖旧会话前先结算、SyncEnd 校验 context
 */
class BatchSendSession {
  private nextToSend = 0;
  private readonly inFlight = new Map<number, { payload: Record<string, unknown>; retries: number; timer: number | null }>();
  private readonly acked = new Set<number>();
  private settled = false;
  private pumping = false;
  private pendingPump = false;
  private resolveFn!: () => void;
  private rejectFn!: (e: Error) => void;
  public readonly promise: Promise<void>;
  private readonly ackHandler: (...args: unknown[]) => void;

  constructor(
    private readonly plugin: FastSync,
    private readonly action: string,
    private readonly batchAckEvent: string,
    public readonly context: string | undefined,
    private readonly totalBatches: number,
    private readonly window: number,
    private readonly buildPayloadForIndex: (batchIndex: number) => Record<string, unknown>,
    private readonly onLastBatchSent?: () => void,
  ) {
    this.promise = new Promise<void>((resolve, reject) => {
      this.resolveFn = resolve;
      this.rejectFn = reject;
    });
    this.ackHandler = (data: unknown) => this.onAck(data);
    this.plugin.websocket.on(this.batchAckEvent, this.ackHandler);

    // 覆盖前先结算同类型遗留会话，避免旧定时器/监听器泄漏
    const existing = activeBatchSendSessions.get(this.batchAckEvent);
    if (existing && existing !== this) {
      existing.settleFromClose();
    }
    activeBatchSendSessions.set(this.batchAckEvent, this);
    void this.pump().catch(error => this.fail(error));
  }

  private cleanup(): void {
    if (this.settled) return;
    this.settled = true;
    this.plugin.websocket.off(this.batchAckEvent, this.ackHandler);
    for (const entry of this.inFlight.values()) {
      if (entry.timer !== null) window.clearTimeout(entry.timer);
    }
    this.inFlight.clear();
    if (activeBatchSendSessions.get(this.batchAckEvent) === this) {
      activeBatchSendSessions.delete(this.batchAckEvent);
    }
  }

  private fail(error: unknown): void {
    if (this.settled) return;
    this.cleanup();
    this.rejectFn(error instanceof Error ? error : new Error("Sync batch send failed"));
  }

  private finalSent = false;

  private markFinalSent() {
    if (this.finalSent || this.nextToSend !== this.totalBatches) return;
    this.finalSent = true;
    this.onLastBatchSent?.();
  }

  private async pump(): Promise<void> {
    if (this.pumping) {
      this.pendingPump = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.pendingPump = false;
        while (!this.settled && this.nextToSend < this.totalBatches && this.inFlight.size < this.window) {
          const idx = this.nextToSend++;
          await this.sendBatch(idx);
          if (this.settled) return;
          if (idx === this.totalBatches - 1) {
            this.markFinalSent();
          }
        }
      } while (this.pendingPump && !this.settled);
    } finally {
      this.pumping = false;
    }
  }

  private async sendBatch(idx: number, isRetry = false): Promise<void> {
    let entry = this.inFlight.get(idx);
    let payload: Record<string, unknown>;
    if (isRetry) {
      if (!entry) return;
      payload = entry.payload = { ...entry.payload };
    } else {
      payload = this.buildPayloadForIndex(idx);
      // 在 await SendMessage 之前先登记 inFlight（timer: null），防止窗口并发超发与 ACK 先于注册到达
      entry = { payload, retries: 0, timer: null };
      this.inFlight.set(idx, entry);
    }

    const checking = checkBatchPresence(this.plugin, this.action, this.context, payload);
    if (checking) await checking;
    if (this.settled || !this.inFlight.has(idx)) return;
    if (this.context && this.plugin.syncState.activeSyncContext !== this.context) throw new Error("Sync session superseded");
    const sent = await this.plugin.websocket.SendMessage(this.action, payload);
    if (this.settled) return;
    const currentEntry = this.inFlight.get(idx);
    if (!currentEntry) return; // 发送期间已收到该批次 ACK
    if (!sent) {
      this.fail(new Error(`[BatchSync] ${this.action} batch ${idx}/${this.totalBatches} failed to send`));
      return;
    }
    // 重传 timer 从 SendMessage 实际写入 socket 后起算
    currentEntry.timer = window.setTimeout(() => this.onTimeout(idx), 10000);
  }

  private onAck(data: unknown): void {
    if (this.settled) return;
    const d = data as { context?: string; batchIndex?: number };
    if (d.context !== this.context || typeof d.batchIndex !== "number") return;
    const entry = this.inFlight.get(d.batchIndex);
    if (!entry) return;
    if (entry.timer !== null) window.clearTimeout(entry.timer);
    this.inFlight.delete(d.batchIndex);
    this.acked.add(d.batchIndex);

    if (this.acked.size >= this.totalBatches) {
      this.markFinalSent();
      this.cleanup();
      this.resolveFn();
      return;
    }
    void this.pump().catch(error => this.fail(error));
  }

  private onTimeout(idx: number): void {
    if (this.settled) return;
    const entry = this.inFlight.get(idx);
    if (!entry) return;
    if (entry.retries >= 3) {
      this.cleanup();
      this.rejectFn(new Error(`[BatchSync] ${this.action} batch ${idx}/${this.totalBatches} ack timeout after 3 retries (10s each)`));
      return;
    }
    entry.retries++;
    entry.timer = null;
    dump(`[BatchSync] ${this.action} batch ${idx} ack timeout, retry ${entry.retries}/3`);
    void this.sendBatch(idx, true).catch(error => this.fail(error));
  }

  /** SyncEnd 到达：视为本类型全部批隐式 ack，清空 timer 并成功结束会话 */
  public settleFromSyncEnd(): void {
    if (this.settled) return;
    this.markFinalSent();
    this.cleanup();
    this.resolveFn();
  }

  /** 连接断开或取消：清空全部 timer，会话直接终止 */
  public settleFromClose(): void {
    if (this.settled) return;
    this.cleanup();
    this.rejectFn(new Error(`[BatchSync] ${this.action} session aborted: connection closed`));
  }
}

/** 当前存活的窗口发送会话，按 batchAckEvent（如 "NoteSyncBatchAck"）索引，供 SyncEnd/onClose 钩子定位 */
const activeBatchSendSessions = new Map<string, BatchSendSession>();

/**
 * SyncEnd 到达时核对 context 后隐式结束对应类型的在途批发送会话
 */
function settleBatchSendSessionOnSyncEnd(batchAckEvent: string, context?: string): void {
  const session = activeBatchSendSessions.get(batchAckEvent);
  if (!session) return;
  if (context && session.context && session.context !== context) return;
  session.settleFromSyncEnd();
}

/**
 * 连接断开时清空所有在途批发送会话的 timer（设计稿 §3.2 异常路径表，挂在 websocket_manager onClose 现有清理处）。
 */
export function settleAllBatchSendSessionsOnClose(): void {
  for (const session of Array.from(activeBatchSendSessions.values())) {
    session.settleFromClose();
  }
}

/**
 * 串行分批发送 WebSocket 同步消息的通用辅助函数，支持同时对主项目、删除项目和缺失项目进行分片对齐发送。
 * W = min(syncState.pipelineWindowUp, 32)：W>0 走滑动窗口状态机（不等 ack 连发最多 W 批在途）；
 * W==0（旧服务端未协商 / 回滚开关）或 totalBatches<=1 快速路径，分发到保留的原 stop-and-wait 实现。
 *
 * Generic helper for serial batch-sending WebSocket sync messages, aligned-slicing main, delete, and missing arrays.
 * W = min(syncState.pipelineWindowUp, 32): W>0 uses the sliding-window state machine (up to W
 * batches in flight without waiting for acks); W==0 (pre-negotiation server / rollback switch) or
 * the totalBatches<=1 fast path dispatches to the preserved original stop-and-wait implementation.
 */
async function sendSyncInBatches<T1, T2, T3>(
  plugin: FastSync,
  action: string,
  batchAckEvent: string,
  context: string | undefined,
  mainItems: T1[],
  delItems: T2[],
  missingItems: T3[],
  buildPayload: (
    mainChunk: T1[],
    delChunk: T2[],
    missingChunk: T3[],
    batchIndex: number,
    totalBatches: number
  ) => Record<string, unknown>,
  onLastBatchAcked?: () => void,
  syncUpChunkNum = plugin.syncState.syncUpChunkNum
): Promise<void> {
  const maxLen = Math.max(mainItems.length, delItems.length, missingItems.length);
  const totalBatches = Math.max(1, Math.ceil(maxLen / syncUpChunkNum));
  const W = Math.min(plugin.syncState.pipelineWindowUp, 32);

  // 新旧路径选路点：W<=0（含旧服务端/协商窗口关闭）或单批快速路径 → 保留的原 stop-and-wait 分支
  // Route selection point: W<=0 (incl. pre-negotiation server / window disabled) or the
  // single-batch fast path -> preserved original stop-and-wait branch
  if (W <= 0 || totalBatches <= 1) {
    return sendSyncInBatchesLegacy(plugin, action, batchAckEvent, context, mainItems, delItems, missingItems, buildPayload, onLastBatchAcked, syncUpChunkNum);
  }

  const buildPayloadForIndex = (batchIndex: number): Record<string, unknown> => {
    const start = batchIndex * syncUpChunkNum;
    const end = start + syncUpChunkNum;
    return buildPayload(mainItems.slice(start, end), delItems.slice(start, end), missingItems.slice(start, end), batchIndex, totalBatches);
  };

  const session = new BatchSendSession(plugin, action, batchAckEvent, context, totalBatches, W, buildPayloadForIndex, onLastBatchAcked);
  return session.promise;
}

function folderPathDepth(path: string): number {
  const normalized = typeof normalizePath === "function"
    ? normalizePath(path)
    : path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
  if (!normalized) return 0;
  let depth = 1;
  for (let i = 0; i < normalized.length; i++) {
    if (normalized.charCodeAt(i) === 47) depth++;
  }
  return depth;
}

function compareFolderPathsTopDown(a: { path: string }, b: { path: string }): number {
  const depthDiff = folderPathDepth(a.path) - folderPathDepth(b.path);
  if (depthDiff !== 0) return depthDiff;
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

/**
 * 发送同步请求
 * folder/note/file/setting 四类清单并发发出（不再串行等待 folder 屏障）；
 * 并发下的 createFolder 竞态由各消息处理器的惰性建目录兜底承接（设计稿 §6.2）
 * Send sync requests
 * The four batch types (folder/note/file/setting) are dispatched concurrently (folder barrier removed);
 * concurrent createFolder races are absorbed by each handler's lazy folder-creation fallback (design §6.2)
 */
export const handleRequestSend = async function (
  plugin: FastSync,
  syncMode: SyncMode,
  noteData: NoteSyncData,
  fileData: FileSyncData,
  configData: ConfigSyncData,
  folderData: FolderSyncData,
  configScanFailed = false
) {
  const shouldSyncNotes = syncMode === "auto" || syncMode === "note";
  const shouldSyncConfigs = (syncMode === "auto" || syncMode === "config") && !configScanFailed;

  const jobs: Promise<void>[] = [];

  const strictNoteCommit = plugin.syncState?.serverCommitProtocol?.requireNoteCommit === true;
  const strictResourceCommit = plugin.syncState?.serverCommitProtocol?.requireResourceCommit === true;

  if (plugin.settings.syncEnabled && shouldSyncNotes) {
    // 并发分批发送 FolderSync / NoteSync / FileSync
    // Snapshot the round once so every batch uses the same direction. Omit it for two-way sync.
    // In vNext strict commit mode, NoteSync/FileSync/FolderSync carry direction: "pull" on the wire.
    const { direction } = plugin.syncState;
    const noteSyncOptions = direction ? { direction } : (strictNoteCommit ? { direction: "pull" as const } : {});
    const resourceSyncOptions = direction ? { direction } : (strictResourceCommit ? { direction: "pull" as const } : {});
    const sendNoteDeletions = canSendDeletions(plugin) && !strictNoteCommit;
    const sendResourceDeletions = canSendDeletions(plugin) && !strictResourceCommit;
    dump(`[Sync] Starting batch send: ${folderData.folders.length} folders, ${noteData.notes.length} notes, ${fileData.files.length} files`);
    // Ensure parents always precede descendants across single and multi-batch FolderSync uploads.
    const orderedFolders = plugin.settings.readonlySyncEnabled
      ? []
      : [...folderData.folders].sort(compareFolderPathsTopDown);
    jobs.push(sendSyncInBatches(
      plugin,
      "FolderSync",
      "FolderSyncBatchAck",
      folderData.context,
      orderedFolders,
      sendResourceDeletions ? folderData.delFolders : [],
      folderData.missingFolders,
      (mainChunk, delChunk, missingChunk, batchIndex, totalBatches) => ({
        vault: plugin.settings.vault,
        lastTime: folderData.lastTime,
        ...resourceSyncOptions,
        folders: mainChunk,
        context: folderData.context,
        batchIndex,
        totalBatches,
        ...(sendResourceDeletions ? { delFolders: delChunk } : {}),
        ...(missingChunk.length > 0 ? { missingFolders: missingChunk } : {}),
      }),
      () => {
        if (plugin.settings.readonlySyncEnabled) return;
        const paths = folderData.folders.map(f => f.path);
        const state = plugin.syncState;
        if (!state) return;
        if (!state.pendingFolderSnapshotPaths) state.pendingFolderSnapshotPaths = new Set();
        state.pendingFolderSnapshotPaths.clear();
        for (const path of paths) state.pendingFolderSnapshotPaths.add(path);
      }
    ));

    jobs.push(sendSyncInBatches(
      plugin,
      "NoteSync",
      "NoteSyncBatchAck",
      noteData.context,
      noteData.notes,
      sendNoteDeletions ? noteData.delNotes : [],
      noteData.missingNotes,
      (mainChunk, delChunk, missingChunk, batchIndex, totalBatches) => ({
        vault: plugin.settings.vault,
        lastTime: noteData.lastTime,
        ...noteSyncOptions,
        notes: mainChunk,
        context: noteData.context,
        batchIndex,
        totalBatches,
        ...(sendNoteDeletions ? { delNotes: delChunk } : {}),
        ...(missingChunk.length > 0 ? { missingNotes: missingChunk } : {}),
      })
    ));

    // 云预览模式且未开启类型限制时跳过 FileSync
    if (!plugin.settings.cloudPreviewEnabled || plugin.settings.cloudPreviewTypeRestricted) {
      jobs.push(sendSyncInBatches(
        plugin,
        "FileSync",
        "FileSyncBatchAck",
        fileData.context,
        fileData.files,
        sendResourceDeletions ? fileData.delFiles : [],
        fileData.missingFiles,
        (mainChunk, delChunk, missingChunk, batchIndex, totalBatches) => ({
          vault: plugin.settings.vault,
          lastTime: fileData.lastTime,
          ...resourceSyncOptions,
          files: mainChunk,
          context: fileData.context,
          batchIndex,
          totalBatches,
          ...(sendResourceDeletions ? { delFiles: delChunk } : {}),
          ...(missingChunk.length > 0 ? { missingFiles: missingChunk } : {}),
        })
      ));
    }
  }

  if (plugin.settings.configSyncEnabled && shouldSyncConfigs) {
    const isCover = Number(plugin.localStorageManager.getMetadata("lastConfigSyncTime")) === 0;
    const sendSettingDeletions = canSendDeletions(plugin) && !strictResourceCommit;
    jobs.push(sendSyncInBatches(
      plugin,
      "SettingSync",
      "SettingSyncBatchAck",
      configData.context,
      configData.configs,
      sendSettingDeletions ? configData.delConfigs : [],
      configData.missingConfigs,
      (mainChunk, delChunk, missingChunk, batchIndex, totalBatches) => ({
        vault: plugin.settings.vault,
        lastTime: configData.lastTime,
        settings: mainChunk,
        cover: isCover,
        context: configData.context,
        batchIndex,
        totalBatches,
        ...(sendSettingDeletions ? { delSettings: delChunk } : {}),
        ...(missingChunk.length > 0 ? { missingSettings: missingChunk } : {}),
      })
    ));
  }

  // 等待各类发送收尾，并将失败交给会话错误处理，避免空等超时
  const results = await Promise.allSettled(jobs);
  const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failure) {
    const reason: unknown = failure.reason;
    if (reason instanceof Error) throw reason;
    const rawMessage = typeof reason === "object" && reason !== null && "message" in reason
      ? reason.message
      : "";
    const message = typeof rawMessage === "string" ? rawMessage : "";
    throw new Error(message || "Sync batch send failed");
  }
};
