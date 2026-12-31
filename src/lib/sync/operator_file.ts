import { DownloadWindow, PrivateChunks, cacheLife, cacheName, resumeDirectory } from "./download_window";
import { blockAliasedRemoteMutation } from "./remote_path_guard";
import { TFile, TAbstractFile, normalizePath, Platform } from "obsidian";

import { ReceiveFileSyncUpdateMessage, FileUploadMessage, FileSyncChunkDownloadMessage, FileDownloadSession, ReceiveMtimeMessage, ReceivePathMessage, SyncEndData } from "../utils/types";
import { attachmentVersionHash, captureRename, COMPLETE_SAMPLE_LIMIT, fullContentDigest as attachmentDigest, hashContent, hashArrayBuffer, getPluginDir, latestTimeIsDecisive, dump, dumpError, sleep, isPathExcluded, getSafeCtime, isLargeBinarySyncRisk, describeBinarySyncLimit, showSyncNotice, checkAndNotifyCaseConflict, notifySyncFailureOnce, logMemorySnapshot, hashFileAsync, hashFileWithSize, vaultDelete, trashVaultItem, ensureParentFolder, generateClientOpId } from "../utils/helpers";
import { FileCloudPreview } from "../storage/file_cloud_preview";
import { SyncLogManager } from "./sync_log_manager";
import { HttpApiService } from "../api/http_api_service";
import {
  supportsClientOpId,
  supportsResourceHeads,
  hydrateResourceHeads,
  computeRevisionAsync,
  isLiveRevision,
  useResourceCommit,
  applyOrInvalidateRevision,
  deleteCachedRevision,
  recordTombstoneOrInvalidate,
  moveCachedRevision,
  resolveCommitBaseHash,
  resolveRenameTargetBaseHash,
  formatAttachmentManifestAsync,
  beginPendingDeleteTrack,
  notifyPendingDeleteSettled,
} from "./vnext_protocol";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";


// 下载内存缓冲控制 (20MB 阈值防止 OOM)
let currentDownloadBufferBytes = 0;
const uploadDigests = new WeakMap<object, string>();

const LARGE_TRANSFER = 8 * 1024 * 1024;
const MAX_DOWNLOAD_BUFFER_BYTES = 20 * 1024 * 1024;

// PR #315: 大文件流式落盘与写盘中断恢复标记 (pendingDownloadCommits)
// On mobile, Obsidian's writeBinary for data >= 5 MiB truncates and appends in 1 MiB pieces.
// If killed mid-write, a truncated file stays on disk and could be uploaded on next scan.
// 1) Stream >= 5 MiB downloads chunk by chunk with appendBinary (1-chunk peak RAM);
// 2) Persist a pendingDownloadCommits marker & invalidate cached vNext Revision + fileHashManager BEFORE chunk 0;
// 3) Clear the marker and commit hash/mtime/revision ONLY after all chunks are written and verified;
// 4) Leftover markers block uploads/deletions and re-download the complete file after sync rounds.
export const STREAM_COMMIT_MIN_BYTES = 5 * 1024 * 1024;
const MAX_DOWNLOAD_RECOVERY_ATTEMPTS = 3;
export const DOWNLOAD_RECOVERY_COOLDOWN_MS = 24 * 60 * 60 * 1000;
// PrivateChunks uses 12-byte IV + 16-byte AES-GCM authentication tag per sealed chunk.
const PRIVATE_CHUNK_OVERHEAD_BYTES = 12 + 16;

interface DownloadCommitMeta {
  revision?: string;
  moved?: boolean;
  needsReview?: boolean;
  size: number;
  mtime: number;
  ctime: number;
  contentHash?: string;
  startedAt: number;
  attempts?: number;
  lastAttemptAt?: number;
}

const downloadCommits = new WeakMap<FastSync, Map<string, string>>();

const getDownloadCommits = (plugin: FastSync): Map<string, string> => {
  let commits = downloadCommits.get(plugin);
  if (!commits) {
    try {
      commits = plugin.localStorageManager?.loadPending?.("pendingDownloadCommits") ?? new Map<string, string>();
    } catch (e) {
      dumpError("Failed to load pending download commits", e);
      commits = new Map<string, string>();
    }
    downloadCommits.set(plugin, commits);
  }
  return commits;
};

const persistDownloadCommits = (plugin: FastSync, commits: Map<string, string>): void => {
  try {
    if (commits.size > 0) plugin.localStorageManager?.savePending?.("pendingDownloadCommits", commits);
    else plugin.localStorageManager?.clearPending?.("pendingDownloadCommits");
  } catch (e) {
    dumpError("Failed to persist pending download commits", e);
  }
};

const readDownloadCommit = (plugin: FastSync, path: string): DownloadCommitMeta | null => {
  const raw = getDownloadCommits(plugin).get(normalizePath(path));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as DownloadCommitMeta;
  } catch {
    return null;
  }
};

function sameDownloadVersion(previous: DownloadCommitMeta, next: Pick<DownloadCommitMeta, "size" | "mtime" | "contentHash">) {
  return previous.size === next.size && previous.mtime === next.mtime &&
    (previous.contentHash || "") === (next.contentHash || "");
}

const markDownloadCommit = (plugin: FastSync, path: string, meta: DownloadCommitMeta): void => {
  const commits = getDownloadCommits(plugin);
  commits.set(normalizePath(path), JSON.stringify(meta));
  persistDownloadCommits(plugin, commits);
};

export const clearDownloadCommit = (plugin: FastSync, path: string): void => {
  const commits = getDownloadCommits(plugin);
  if (commits.delete(normalizePath(path))) persistDownloadCommits(plugin, commits);
};

const moveDownloadCommit = (
  plugin: FastSync,
  oldPath: string,
  newPath: string,
  patch?: Partial<DownloadCommitMeta>,
): boolean => {
  const normalizedOld = normalizePath(oldPath);
  const normalizedNew = normalizePath(newPath);
  const meta = readDownloadCommit(plugin, normalizedOld);
  if (!meta) return false;
  const commits = getDownloadCommits(plugin);
  commits.delete(normalizedOld);
  const moved = { ...meta, ...patch };
  if (!sameDownloadVersion(meta, moved)) {
    delete moved.attempts;
    delete moved.lastAttemptAt;
  }
  commits.set(normalizedNew, JSON.stringify(moved));
  persistDownloadCommits(plugin, commits);
  return true;
};

// The vault keeps the same TFile object when it is renamed. Move the
// interrupted-write marker synchronously, before another modify event.
export function movePartialDownload(plugin: FastSync, from: string, to: string) {
  const meta = readDownloadCommit(plugin, from);
  if (!meta || !moveDownloadCommit(plugin, from, to, { moved: true })) return;
  return meta;
}

export function replacedPartialDownload(plugin: FastSync, path: string) {
  const meta = readDownloadCommit(plugin, path);
  const file = plugin.app.vault.getFileByPath(path);
  if (!meta?.moved || !file?.stat || plugin.isIgnoredFile?.(path)) return false;
  if (file.stat.size !== meta.size) {
    // An explicit edit of a partial file may itself be partial. Preserve both
    // versions instead of uploading a fragment or downloading over the edit.
    if (!meta.needsReview) {
      markDownloadCommit(plugin, path, { ...meta, needsReview: true });
      showSyncNotice("下载中移动的附件又发生了修改，已暂停覆盖，请核对本地文件：" + path, 8000, { tone: "warning" });
    }
    return false;
  }
  clearDownloadCommit(plugin, path);
  return true;
}

export function partialDownloadNeedsReview(plugin: FastSync, path: string) {
  return readDownloadCommit(plugin, path)?.needsReview === true;
}

export const resetDownloadCommitAttempts = (plugin: FastSync): void => {
  const commits = getDownloadCommits(plugin);
  if (commits.size === 0) return;
  let changed = false;
  for (const [path, raw] of Array.from(commits.entries())) {
    try {
      const meta = JSON.parse(raw) as DownloadCommitMeta;
      if (meta.attempts !== undefined || meta.lastAttemptAt !== undefined) {
        delete meta.attempts;
        delete meta.lastAttemptAt;
        commits.set(path, JSON.stringify(meta));
        changed = true;
      }
    } catch {
      // Skip malformed entry; recovery will clear it.
    }
  }
  if (changed) persistDownloadCommits(plugin, commits);
};

export const clearAllDownloadCommits = (plugin: FastSync): void => {
  const commits = getDownloadCommits(plugin);
  if (commits.size === 0) return;
  commits.clear();
  persistDownloadCommits(plugin, commits);
};

export const hasPendingDownloadCommit = (plugin: FastSync, path: string): boolean => {
  return getDownloadCommits(plugin).has(normalizePath(path));
};

// 上传中的文件追踪，用于删除/重命名/463 时取消上传
interface UploadHandle {
  cancelled: boolean;
  session: string;
  chunk: number;
  confirmed: number;
  wake?: () => void;
  /** Context-less live uploads survive round cancellation / clearUploadQueue(true). */
  liveContextless?: boolean;
}
const activeUploadsMap = new Map<string, UploadHandle>();
function cancelUpload(upload: UploadHandle) {
  upload.cancelled = true;
  upload.wake?.();
}

// 全局中止信号，用于插件卸载时
export let isPluginUnloading = false;

// 会话 ID 到文件路径的映射，用于处理 463 会话不存在错误
const sessionIdToPathMap = new Map<string, string>();

// 每个下载会话的扩展运行时状态（不修改 types.ts 的情况下跟踪活动时间、完成锁和本地文件快照）
interface DownloadSessionRuntime {
  window?: DownloadWindow;
  cipher?: PrivateChunks;
  resume?: boolean;
  lastActivityAt: number;
  completing: boolean;
  committing?: boolean;
  slotCleared?: boolean;
  revoked?: boolean;
  localSnapshot: { existed: boolean; mtime: number; size: number };
}
// A delete can arrive before a queued download has a session ID.
const waitingDownloads = new WeakMap<FastSync, Set<{ path: string; deleted: boolean }>>();
export function hasWaitingDownload(plugin: FastSync, path: string) {
  return Array.from(waitingDownloads.get(plugin) ?? []).some(r => r.path === path && !r.deleted);
}
export function hasPendingAttachmentTransfer(plugin: FastSync, path: string) {
  return attachmentPending(plugin, path) || hasWaitingDownload(plugin, path) || hasPendingDownloadCommit(plugin, path);
}
// Late packets already in the socket when a transfer is revoked are expected.
const revokedDownloads = new WeakMap<FastSync, Set<string>>();
function forgetDownload(plugin: FastSync, id: string) {
  if (!id) return;
  let ids = revokedDownloads.get(plugin);
  if (!ids) revokedDownloads.set(plugin, ids = new Set<string>());
  ids.add(id);
  if (ids.size > 256) {
    const first = ids.values().next();
    if (!first.done && typeof first.value === "string") ids.delete(first.value);
  }
}

const sessionRuntimeMap = new WeakMap<FileDownloadSession, DownloadSessionRuntime>();

// 每个下载 sessionId 的串行处理链，避免并发分片乱序写盘或重复触发组装
const chunkProcessingChains = new Map<string, Promise<void>>();

// 活跃文件下载停滞清理定时器：仅在存在活跃下载会话期间每 15s 扫描一次，
// 会话清空或插件卸载时自动停止，避免实时（非批量）下载停滞后长期泄漏会话、临时分片与并发槽位
const LIVE_DOWNLOAD_STALL_SWEEP_INTERVAL_MS = 15000;
const LIVE_DOWNLOAD_STALL_IDLE_TIMEOUT_MS = 120000;
let liveDownloadStallTimer: number | null = null;
let liveDownloadStallPlugin: FastSync | null = null;

// 实时附件上传 ACK 看门狗与渐进降级优先级：单文件丢 ACK 超时后主动释放槽位并逐次降低优先级，防止阻塞其他文件同步
const LIVE_FILE_ACK_TIMEOUT_MS = 30000;
const fileAckTimers = new WeakMap<FastSync, Map<string, number>>();
const fileAckDecay = new WeakMap<FastSync, Map<string, number>>();
const fileOpAckTimers = new WeakMap<FastSync, Map<string, number>>();

// Ownership tokens for FileDelete reservations. A late ACK or watchdog from a
// retired/deleted attempt must never clear a newer reservation or release a slot
// that a newer upload/delete now owns.
// 删除操作所有权令牌：过期 ACK 或看门狗不得清理更新的预留或释放新操作占用的槽位。
type FileDeleteAckState = {
  owners: Map<string, number>;
  opIds: Map<string, string>;
  retiredAcks: Map<string, RetiredAckEntry[]>;
};
type RetiredAckEntry = { at: number; clientOpId?: string };
type PendingFileRename = ReturnType<typeof captureRename> & { clientOpId?: string };
const hasFileClientOpId = (value: unknown): value is string => typeof value === "string" && value.length > 0;
let localFileClientOpSeq = 0;
function newFileClientOpId(): string {
  if (typeof generateClientOpId === "function") return generateClientOpId();
  return `file-op-${Date.now().toString(36)}-${++localFileClientOpSeq}-${Math.random().toString(36).slice(2, 10)}`;
}

const fileDeleteAckStates = new WeakMap<FastSync, FileDeleteAckState>();
let fileDeleteAckOwnerSeq = 0;
const RETIRED_FILE_DELETE_ACK_TTL_MS = 30000;
// Path-only FileUploadAck has no upload generation. Retired upload snapshots
// leave a short-lived tombstone so their late ACK cannot confirm a new upload
// reusing the same path.
// 协议 ACK 只有路径没有代次：丢弃未确认上传快照时记录迟到 ACK 墓碑。
const fileUploadAckStates = new WeakMap<FastSync, Map<string, RetiredAckEntry[]>>();
const RETIRED_FILE_UPLOAD_ACK_TTL_MS = 30000;

function fileDeleteAckState(plugin: FastSync): FileDeleteAckState {
  let state = fileDeleteAckStates.get(plugin);
  if (!state) {
    state = { owners: new Map<string, number>(), opIds: new Map<string, string>(), retiredAcks: new Map<string, RetiredAckEntry[]>() };
    fileDeleteAckStates.set(plugin, state);
  }
  return state;
}

function pruneRetiredFileEntries(entries: RetiredAckEntry[] | undefined, ttl: number): RetiredAckEntry[] {
  if (!entries) return [];
  const cutoff = Date.now() - ttl;
  return entries.filter(entry => entry.at >= cutoff);
}

function pruneRetiredFileDeleteAcks(state: FileDeleteAckState, path: string): RetiredAckEntry[] {
  const active = pruneRetiredFileEntries(state.retiredAcks.get(path), RETIRED_FILE_DELETE_ACK_TTL_MS);
  if (active.length) state.retiredAcks.set(path, active);
  else state.retiredAcks.delete(path);
  return active;
}

function markFileDeleteAckRetired(plugin: FastSync, path: string, clientOpId?: string): void {
  // vNext servers correlate ACKs directly via clientOpId; skip retired-ACK tombstone bookkeeping.
  if (supportsClientOpId(plugin)) return;
  const state = fileDeleteAckState(plugin);
  const entries = pruneRetiredFileDeleteAcks(state, path);
  entries.push({ at: Date.now(), ...(clientOpId ? { clientOpId } : {}) });
  state.retiredAcks.set(path, entries.slice(-8));
}

function consumeRetiredFileDeleteAck(plugin: FastSync, path: string): boolean {
  const state = fileDeleteAckStates.get(plugin);
  if (!state) return false;
  const entries = pruneRetiredFileDeleteAcks(state, path);
  if (!entries.length) return false;
  entries.shift();
  if (entries.length) state.retiredAcks.set(path, entries);
  else state.retiredAcks.delete(path);
  return true;
}

function consumeRetiredFileDeleteAckByOpId(plugin: FastSync, path: string, clientOpId: string): boolean {
  const state = fileDeleteAckStates.get(plugin);
  if (!state) return false;
  const entries = pruneRetiredFileDeleteAcks(state, path);
  const index = entries.findIndex(entry => entry.clientOpId === clientOpId);
  if (index === -1) return false;
  entries.splice(index, 1);
  if (entries.length) state.retiredAcks.set(path, entries);
  else state.retiredAcks.delete(path);
  return true;
}

function pruneRetiredFileUploadAcks(plugin: FastSync, path: string): RetiredAckEntry[] {
  let state = fileUploadAckStates.get(plugin);
  if (!state) {
    state = new Map<string, RetiredAckEntry[]>();
    fileUploadAckStates.set(plugin, state);
  }
  const active = pruneRetiredFileEntries(state.get(path), RETIRED_FILE_UPLOAD_ACK_TTL_MS);
  if (active.length) state.set(path, active);
  else state.delete(path);
  return active;
}

function markFileUploadAckRetired(plugin: FastSync, path: string, clientOpId?: string): void {
  // vNext servers correlate ACKs directly via clientOpId; skip retired-ACK tombstone bookkeeping.
  if (supportsClientOpId(plugin)) return;
  const entries = pruneRetiredFileUploadAcks(plugin, path);
  entries.push({ at: Date.now(), ...(clientOpId ? { clientOpId } : {}) });
  fileUploadAckStates.get(plugin)?.set(path, entries.slice(-8));
}

function consumeRetiredFileUploadAck(plugin: FastSync, path: string): boolean {
  const state = fileUploadAckStates.get(plugin);
  if (!state) return false;
  const entries = pruneRetiredFileUploadAcks(plugin, path);
  if (!entries.length) return false;
  entries.shift();
  if (entries.length) state.set(path, entries);
  else state.delete(path);
  return true;
}

function consumeRetiredFileUploadAckByOpId(plugin: FastSync, path: string, clientOpId: string): boolean {
  const state = fileUploadAckStates.get(plugin);
  if (!state) return false;
  const entries = pruneRetiredFileUploadAcks(plugin, path);
  const index = entries.findIndex(entry => entry.clientOpId === clientOpId);
  if (index === -1) return false;
  entries.splice(index, 1);
  if (entries.length) state.set(path, entries);
  else state.delete(path);
  return true;
}

function retireFileUploadSnapshot(plugin: FastSync, path: string): boolean {
  const snapshots = plugin.syncState?.pendingFileSendSnapshots;
  if (!snapshots?.has?.(path)) return false;
  const clientOpId = snapshots.get(path)?.clientOpId;
  snapshots.delete(path);
  clearFileAckWatchdog(plugin, path, false);
  markFileUploadAckRetired(plugin, path, clientOpId);
  return true;
}

function canReleaseFileDeleteSlot(plugin: FastSync, path: string): boolean {
  return !plugin.syncState?.pendingFileSendSnapshots?.has?.(path) &&
    !activeUploadsMap.has(path) &&
    !plugin.pendingUploadHashes?.has?.(path);
}

function setFileDeleteOwner(plugin: FastSync, path: string, token: number, clientOpId?: string): void {
  const state = fileDeleteAckState(plugin);
  state.owners.set(path, token);
  if (clientOpId) state.opIds.set(path, clientOpId);
  else state.opIds.delete(path);
}

function dropPendingFileDeleteReservation(
  plugin: FastSync,
  path: string,
  options: { markRetired?: boolean; releaseSlot?: boolean } = {}
): boolean {
  const normalized = normalizePath(path);
  const state = fileDeleteAckStates.get(plugin);
  const pendingSet = plugin.pendingFileDeleteAcks;
  const hadPending = pendingSet?.has?.(normalized) === true;
  const hadOwner = state?.owners.has(normalized) === true;
  const clientOpId = state?.opIds.get(normalized);
  if (state) {
    state.owners.delete(normalized);
    state.opIds.delete(normalized);
  }
  pendingSet?.delete?.(normalized);
  if (hadPending || hadOwner) {
    clearFileOpAckWatchdog(plugin, `delete:${normalized}`);
    if (options.markRetired !== false) markFileDeleteAckRetired(plugin, normalized, clientOpId);
    if (options.releaseSlot && canReleaseFileDeleteSlot(plugin, normalized)) {
      plugin.concurrencyLimiter?.releaseSlot?.(normalized);
    }
  }
  return hadPending;
}

function clearFileOpAckWatchdog(plugin: FastSync, key: string): void {
  const timers = fileOpAckTimers.get(plugin);
  const timer = timers?.get(key);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    timers?.delete(key);
  }
}

function scheduleFileOpAckWatchdog(plugin: FastSync, key: string, onTimeout: () => void): void {
  clearFileOpAckWatchdog(plugin, key);
  let timers = fileOpAckTimers.get(plugin);
  if (!timers) {
    timers = new Map<string, number>();
    fileOpAckTimers.set(plugin, timers);
  }
  const timer = window.setTimeout(() => {
    fileOpAckTimers.get(plugin)?.delete(key);
    if (isPluginUnloading || plugin.unloaded) return;
    onTimeout();
  }, getFileAckTimeoutMs(plugin));
  timers.set(key, timer);
}

function getFileAckTimeoutMs(plugin: FastSync): number {
  const custom = (plugin as FastSync & { liveAckTimeoutMs?: number }).liveAckTimeoutMs;
  return typeof custom === "number" && custom > 0 ? custom : LIVE_FILE_ACK_TIMEOUT_MS;
}

function getFileDecayCount(plugin: FastSync, path: string): number {
  return fileAckDecay.get(plugin)?.get(path) ?? 0;
}

function clearFileAckWatchdog(plugin: FastSync, path: string, resetDecay = false): void {
  const timers = fileAckTimers.get(plugin);
  const timer = timers?.get(path);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    timers?.delete(path);
  }
  if (resetDecay) {
    fileAckDecay.get(plugin)?.delete(path);
  }
}

export function clearAllFileAckWatchdogs(plugin: FastSync): void {
  const timers = fileAckTimers.get(plugin);
  if (timers) {
    for (const timer of timers.values()) window.clearTimeout(timer);
    timers.clear();
  }
  const opTimers = fileOpAckTimers.get(plugin);
  if (opTimers) {
    for (const timer of opTimers.values()) window.clearTimeout(timer);
    opTimers.clear();
  }
  fileAckDecay.get(plugin)?.clear();
  notifyPendingDeleteSettled?.(plugin);
}

export function releasePendingFileOpSlots(plugin: FastSync): void {
  for (const pending of plugin.pendingFileRenames) {
    const key = normalizePath(pending.newPath);
    clearFileOpAckWatchdog(plugin, `rename:${key}`);
    plugin.concurrencyLimiter?.releaseSlot?.(pending.newPath, "file");
  }
  plugin.pendingFileRenames = [];
  for (const path of plugin.pendingFileDeleteAcks) {
    const key = normalizePath(path);
    clearFileOpAckWatchdog(plugin, `delete:${key}`);
    if (canReleaseFileDeleteSlot(plugin, key)) {
      plugin.concurrencyLimiter?.releaseSlot?.(key);
    }
  }
  fileDeleteAckStates.delete(plugin);
  plugin.pendingFileDeleteAcks.clear();
}

function scheduleFileAckWatchdog(
  plugin: FastSync,
  normalizedPath: string,
  snapshot: { hash: string; mtime: number; size: number; dirty?: boolean; sessionId?: string }
): void {
  clearFileAckWatchdog(plugin, normalizedPath, false);
  let timers = fileAckTimers.get(plugin);
  if (!timers) {
    timers = new Map<string, number>();
    fileAckTimers.set(plugin, timers);
  }
  const timer = window.setTimeout(() => {
    fileAckTimers.get(plugin)?.delete(normalizedPath);
    if (isPluginUnloading || plugin.unloaded) return;
    if (plugin.syncState.pendingFileSendSnapshots.get(normalizedPath) !== snapshot) return;
    if (activeUploadsMap.has(normalizedPath)) return;
    plugin.syncState.pendingFileSendSnapshots.delete(normalizedPath);
    plugin.concurrencyLimiter.releaseSlot(normalizedPath);
    let decays = fileAckDecay.get(plugin);
    if (!decays) {
      decays = new Map<string, number>();
      fileAckDecay.set(plugin, decays);
    }
    const nextDecay = (decays.get(normalizedPath) ?? 0) + 1;
    decays.set(normalizedPath, nextDecay);
    dump(`[LiveAckWatchdog] FileUploadAck timeout (${nextDecay}x) for ${normalizedPath}; releasing slot & decaying priority`);
    plugin.smartSync?.retryTransfer(normalizedPath);
    if (snapshot.dirty && plugin.websocket?.isAuth) {
      const latest = plugin.app.vault.getFileByPath(normalizedPath);
      if (latest instanceof TFile) {
        window.setTimeout(() => {
          if (!isPluginUnloading && !plugin.unloaded && plugin.websocket?.isAuth) {
            void fileModify(latest, plugin, false);
          }
        }, Math.min(5000, 500 * nextDecay));
      }
    }
  }, getFileAckTimeoutMs(plugin));
  timers.set(normalizedPath, timer);
}

function stopLiveDownloadStallWatchdog(): void {
  if (liveDownloadStallTimer !== null) {
    if (typeof window.clearInterval === "function") {
      window.clearInterval(liveDownloadStallTimer);
    }
    liveDownloadStallTimer = null;
  }
  liveDownloadStallPlugin = null;
}

function stopLiveDownloadStallWatchdogIfEmpty(plugin: FastSync): void {
  if (plugin.fileDownloadSessions.size === 0) {
    stopLiveDownloadStallWatchdog();
  }
}

function ensureLiveDownloadStallWatchdog(plugin: FastSync): void {
  if (isPluginUnloading || plugin.fileDownloadSessions.size === 0) {
    stopLiveDownloadStallWatchdog();
    return;
  }
  liveDownloadStallPlugin = plugin;
  if (liveDownloadStallTimer !== null) return;
  if (typeof window.setInterval !== "function") return;
  liveDownloadStallTimer = window.setInterval(() => {
    const activePlugin = liveDownloadStallPlugin;
    if (isPluginUnloading || !activePlugin || activePlugin.fileDownloadSessions.size === 0) {
      stopLiveDownloadStallWatchdog();
      return;
    }
    failStalledFileDownloadSessions(activePlugin, LIVE_DOWNLOAD_STALL_IDLE_TIMEOUT_MS);
    if (activePlugin.fileDownloadSessions.size === 0) {
      stopLiveDownloadStallWatchdog();
    }
  }, LIVE_DOWNLOAD_STALL_SWEEP_INTERVAL_MS);
}

// 大文件跳过同步通知去重：本会话内已提示过的 "path|size"，避免同一文件每轮同步重复弹 toast
const sessionLargeFileNotified = new Set<string>();

function getFileExtension(path: string): string {
  const dotIdx = path.lastIndexOf(".");
  return dotIdx > path.lastIndexOf("/") ? path.substring(dotIdx).toLowerCase() : "";
}

export function shouldSkipForCloudPreview(path: string, plugin: FastSync): boolean {
  if (!plugin.settings.cloudPreviewEnabled) return false;
  if (plugin.settings.cloudPreviewTypeRestricted) {
    return FileCloudPreview.isRestrictedType(getFileExtension(path));
  }
  return true;
}

function captureLocalFileSnapshot(plugin: FastSync, normalizedPath: string): { existed: boolean; mtime: number; size: number } {
  const existing = plugin.app.vault.getFileByPath(normalizedPath);
  if (existing instanceof TFile) {
    return { existed: true, mtime: existing.stat.mtime, size: existing.stat.size };
  }
  return { existed: false, mtime: 0, size: 0 };
}

/**
 * 大文件跳过同步的通知去重：同一 (path, size) 组合本会话或历史设置中已提示过则只 dump，不再弹 toast
 */
function notifyLargeFileSkipped(plugin: FastSync, path: string, size: number, message: string): void {
  const key = `${path}|${size}`;
  const shown = plugin.settings.largeFileNoticeShown ?? [];
  if (sessionLargeFileNotified.has(key) || shown.includes(key)) {
    dump(`Large file skip notice suppressed (already shown): ${key}`);
    return;
  }
  showSyncNotice(message, 5000, { tone: "warning" });
  sessionLargeFileNotified.add(key);
  // 重新赋值而非 push：settings 可能与 DEFAULT_SETTINGS 浅拷贝共享同一数组引用，原地 push 会污染默认值
  const next = [...shown, key];
  if (next.length > 200) next.shift();
  plugin.settings.largeFileNoticeShown = next;
  void plugin.saveSettings();
}

/**
 * 获取临时分片目录路径
 */
export const getTempChunksDir = (plugin: FastSync, sessionId?: string) => {
  const base = normalizePath(`${getPluginDir(plugin)}/temp-chunks`);
  return sessionId ? normalizePath(`${base}/${sessionId}`) : base;
};

/**
 * 清理指定会话的临时目录
 */
export const clearTempChunksDir = async (plugin: FastSync, sessionId: string) => {
  const path = getTempChunksDir(plugin, sessionId);
  if (await plugin.app.vault.adapter.exists(path)) {
    await plugin.app.vault.adapter.rmdir(path, true);
  }
};

const shouldUseMemoryDownload = (size: number) => Platform.isMobile && size <= MAX_DOWNLOAD_BUFFER_BYTES;

const createDownloadStorage = (plugin: FastSync, sessionId: string, size: number): Pick<FileDownloadSession, "chunks" | "downloadedChunks" | "tempDir"> => {
  if (shouldUseMemoryDownload(size)) {
    return { chunks: new Map<number, ArrayBuffer>() };
  }
  return {
    downloadedChunks: new Set<number>(),
    tempDir: getTempChunksDir(plugin, sessionId),
  };
};

const getCompletedDownloadChunks = (session: FileDownloadSession) => {
  return session.tempDir ? session.downloadedChunks?.size || 0 : session.chunks?.size || 0;
};

const getSessionMemoryBytes = (session: FileDownloadSession) => {
  if (session.tempDir) return 0;
  return Array.from(session.chunks?.values() || []).reduce((sum, c) => sum + c.byteLength, 0);
};

const releaseSessionMemory = (session: FileDownloadSession) => {
  const sessionSize = getSessionMemoryBytes(session);
  if (sessionSize > 0) {
    currentDownloadBufferBytes = Math.max(0, currentDownloadBufferBytes - sessionSize);
  }
  session.chunks?.clear();
};

const formatDownloadError = (e: unknown) => {
  return e instanceof Error ? e.message : String(e);
};

function stopWindow(plugin: FastSync, session: FileDownloadSession) {
  const rt = sessionRuntimeMap.get(session);
  if (!rt?.window) return;
  rt.window.stop();
  plugin.websocket.requestChunk(session.sessionId, -1);
}

async function removeChunks(plugin: FastSync, session: FileDownloadSession) {
  const path = session.tempDir;
  if (!path) return;
  const adapter = plugin.app.vault.adapter;
  if (await adapter.exists(path)) await adapter.rmdir(path, true);
}

export async function failWindowDownload(plugin: FastSync, id: string, message: string) {
  const session = plugin.fileDownloadSessions.get(id);
  if (!session) return;
  const rt = sessionRuntimeMap.get(session);
  if (rt?.completing) return;
  if (rt) rt.completing = true;
  await failFileDownloadSession(plugin,session,message);
}

const cleanupFileDownloadSession = async (plugin: FastSync, session: FileDownloadSession, failed = false) => {
  stopWindow(plugin,session);
  releaseSessionMemory(session);
  // A redirected temp request remains keyed by the original path until metadata arrives.
  for (const [key, pending] of plugin.fileDownloadSessions) {
    if (pending === session) plugin.fileDownloadSessions.delete(key);
  }
  stopLiveDownloadStallWatchdogIfEmpty(plugin);
  if (session.tempDir && session.sessionId && !(failed && sessionRuntimeMap.get(session)?.resume)) {
    try {
      await removeChunks(plugin, session);
    } catch (e) {
      dump(`Failed to clear temp chunks dir for ${session.sessionId}:`, e);
    }
  }
  if (failed) plugin.smartSync?.retryTransfer(session.path);
  const ownsRound = session.context ? session.context === plugin.syncState.activeSyncContext :
    session.pageIndex !== undefined && !!plugin.syncState.activeSyncContext;
  if (failed && ownsRound) plugin.fileSyncTasks.failed++;
  if (!failed || ownsRound) plugin.recordSyncCompleted("file", session.pageIndex, session.context ?? "");
};

const failFileDownloadSession = async (plugin: FastSync, session: FileDownloadSession, message: string, releaseSlot = true) => {
  if (sessionRuntimeMap.get(session)?.revoked) return;
  dumpError(`File download failed: ${session.path} (${session.sessionId}) - ${message}`);
  const completedCount = getCompletedDownloadChunks(session);
  SyncLogManager.getInstance().addOrUpdateLog({
    id: session.sessionId || `download_${session.path}`,
    type: 'receive',
    action: 'FileDownload',
    path: session.path,
    status: 'error',
    progress: session.totalChunks === 0 ? 0 : Math.floor((completedCount / session.totalChunks) * 100),
    message
  });
  notifySyncFailureOnce?.(plugin, session.path, message);
  await cleanupFileDownloadSession(plugin, session, true);
  if (releaseSlot) {
    const slotKey = session.initialSlotKey || `download_${session.path}`;
    plugin.concurrencyLimiter.releaseSlot(slotKey);
  }
};

/**
 * 重置所有活跃的文件下载会话（断线、取消同步或超时时调用）
 */
export const resetFileDownloadSessions = (plugin: FastSync, recover = true): void => {
  let hadDownloads = false;
  for (const [key, session] of Array.from(plugin.fileDownloadSessions.entries())) {
    const rt = sessionRuntimeMap.get(session);
    // Once local disk assembly of already-verified chunks is underway, let it finish
    // writing to disk cleanly even if WebSocket drops mid-write (unless plugin is unloading).
    if (rt?.committing && !isPluginUnloading) {
      rt.slotCleared = true;
      continue;
    }
    hadDownloads = true;
    if (rt) { rt.completing = true; rt.revoked = true; }
    if (recover) plugin.smartSync?.retryTransfer(session.path);
    releaseSessionMemory(session);
    stopWindow(plugin,session);
    if (session.tempDir && session.sessionId && !(recover && rt?.resume)) {
      void removeChunks(plugin,session).catch(e => {
        dump(`Failed to clean temp dir on reset for ${session.sessionId}:`, e);
      });
    }
    const slotKey = session.initialSlotKey || `download_${session.path}`;
    plugin.concurrencyLimiter.releaseSlot(slotKey);
    plugin.fileDownloadSessions.delete(key);
    chunkProcessingChains.delete(key);
  }
  if (plugin.fileDownloadSessions.size === 0) {
    stopLiveDownloadStallWatchdog();
    currentDownloadBufferBytes = 0;
  }
  if (hadDownloads) plugin.smartSync?.checkpointDownloads();
};

/**
 * 扫描并失败化超过 idleTimeoutMs 无新分片进展的停滞下载会话，返回被清理的会话数
 */
export const failStalledFileDownloadSessions = (plugin: FastSync, idleTimeoutMs = 120000): number => {
  const now = Date.now();
  let stalledCount = 0;
  for (const [key, session] of Array.from(plugin.fileDownloadSessions.entries())) {
    const rt = sessionRuntimeMap.get(session);
    if (rt?.completing) continue;
    const lastActivity = rt?.lastActivityAt ?? 0;
    if (lastActivity > 0 && now - lastActivity > idleTimeoutMs) {
      stalledCount++;
      if (rt) rt.completing = true;
      plugin.fileDownloadSessions.delete(key);
      const idleSec = Math.round((now - lastActivity) / 1000);
      void failFileDownloadSession(plugin, session, `File download stalled for ${idleSec}s without activity`, true);
    }
  }
  stopLiveDownloadStallWatchdogIfEmpty(plugin);
  return stalledCount;
};

const storeMemoryChunk = (session: FileDownloadSession, chunkIndex: number, chunkData: ArrayBuffer) => {
  if (!session.chunks) session.chunks = new Map<number, ArrayBuffer>();
  const existingChunk = session.chunks.get(chunkIndex);
  session.chunks.set(chunkIndex, chunkData);
  if (existingChunk) {
    currentDownloadBufferBytes = Math.max(0, currentDownloadBufferBytes - existingChunk.byteLength + chunkData.byteLength);
    return false;
  }
  currentDownloadBufferBytes += chunkData.byteLength;
  return true;
};

const fallbackFileDownloadSessionToMemory = async (plugin: FastSync, session: FileDownloadSession, chunkIndex: number, chunkData: ArrayBuffer) => {
  const oldTempDir = session.tempDir;
  const downloadedChunks = Array.from(session.downloadedChunks || []);
  const staged = new Map<number, ArrayBuffer>();

  if (oldTempDir) {
    for (const index of downloadedChunks) {
      const chunkPath = normalizePath(`${oldTempDir}/${index}.bin`);
      if (await plugin.app.vault.adapter.exists(chunkPath)) {
        const chunk = await plugin.app.vault.adapter.readBinary(chunkPath);
        staged.set(index, chunk);
      }
    }
  }

  // Commit accounting atomically only once every disk read succeeded.
  if (sessionRuntimeMap.get(session)?.revoked || session.tempDir !== oldTempDir ||
      plugin.fileDownloadSessions.get(session.sessionId) !== session) return false;
  session.chunks = staged;
  for (const bytes of staged.values()) currentDownloadBufferBytes += bytes.byteLength;
  const wasNewChunk = storeMemoryChunk(session, chunkIndex, chunkData);
  session.tempDir = undefined;
  session.downloadedChunks = undefined;
  if (oldTempDir && session.sessionId) await clearTempChunksDir(plugin, session.sessionId);
  return wasNewChunk;
};

/**
 * 清理所有残留的临时目录（#329 容错清理，保留未过期断点缓存目录与在途下载会话目录）
 */
export const clearAllTempChunks = async (plugin: FastSync) => {
  const adapter = plugin.app.vault.adapter;
  const path = getTempChunksDir(plugin);

  const removeEntries = async (dirPath: string): Promise<void> => {
    if (typeof adapter.list !== "function") return;
    try {
      const entries = await adapter.list(dirPath);
      for (const file of entries.files || []) {
        try {
          await adapter.remove(file);
        } catch (err) {
          dumpError(`Failed to remove temp chunk file: ${file}`, err);
        }
      }
      for (const folder of entries.folders || []) {
        await removeEntries(folder);
        try {
          await adapter.rmdir(folder, true);
        } catch (err) {
          dumpError(`Failed to remove temp chunk folder: ${folder}`, err);
        }
      }
    } catch (err) {
      dumpError(`Failed to list temp chunk dir: ${dirPath}`, err);
    }
  };

  try {
    if (await adapter.exists(path)) {
      const entries = typeof adapter.list === "function" ? await adapter.list(path) : { files: [], folders: [] };
      for (const file of entries.files || []) {
        try {
          await adapter.remove(file);
        } catch (err) {
          dumpError(`Failed to remove stray temp chunk file: ${file}`, err);
        }
      }
      for (const dir of entries.folders || []) {
        const match = cacheName.exec(dir.slice(path.length + 1));
        const age = match ? Date.now() - Number(match[1]) : Infinity;
        if (!plugin.settings.privateChunks && age >= 0 && age < cacheLife) continue;
        if ([...plugin.fileDownloadSessions.values()].some(s => s.tempDir === dir)) continue;
        try {
          await adapter.rmdir(dir, true);
        } catch (e) {
          dumpError(`Failed to remove temp chunk dir: ${dir}`, e);
          await removeEntries(dir);
          try {
            if (await adapter.exists(dir)) {
              await adapter.rmdir(dir, true);
            }
          } catch (retryErr) {
            dumpError(`Failed to remove temp chunk dir after entry cleanup: ${dir}`, retryErr);
          }
        }
      }
    }
  } catch (e) {
    dumpError(`Failed to clean temp chunks: ${path}`, e);
  }

  try {
    if (!(await adapter.exists(path))) {
      await adapter.mkdir(path);
    }
  } catch (e) {
    dumpError(`Failed to ensure temp chunks dir exists: ${path}`, e);
  }
};

export const clearUploadQueue = (preserveLiveContextless: boolean = false) => {
  for (const [path, upload] of Array.from(activeUploadsMap.entries())) {
    if (preserveLiveContextless && upload.liveContextless === true) continue;
    cancelUpload(upload);
    activeUploadsMap.delete(path);
  }
  if (preserveLiveContextless) {
    for (const [sessionId, path] of Array.from(sessionIdToPathMap.entries())) {
      const active = activeUploadsMap.get(path);
      if (!active || active.session !== sessionId) sessionIdToPathMap.delete(sessionId);
    }
  } else {
    sessionIdToPathMap.clear();
  }
};

/**
 * 中止所有进行中的文件操作 (插件卸载时调用)
 */
export const abortAllFileOperations = () => {
  isPluginUnloading = true;
  stopLiveDownloadStallWatchdog();
  for (const upload of activeUploadsMap.values()) {
    cancelUpload(upload);
  }
  dump("All file operations aborted.");
};

/**
 * 重置文件操作状态 (插件加载时调用)
 */
export const resetFileOperations = () => {
  isPluginUnloading = false;
};

export function invalidateFileRevision(plugin: FastSync, path: string): void {
  deleteCachedRevision(plugin, "file", path);
}

export const BINARY_PREFIX_FILE_SYNC = "00";

interface AttachmentRetry {
  baseHash: string;
  manifest: string;
  current: () => boolean;
}

// 重试只授权本次操作，不能把冲突回包当作已同步基准。
// Bind consent to one local manifest and one server revision, never to a path alone.
export async function retryAttachment(file: TFile, plugin: FastSync, confirm: (backup: string) => Promise<boolean>, explicitPush?: () => boolean) {
  const { path, stat: { mtime, size } } = file;
  const vault = plugin.app.vault;
  const inScope = fileDeliveryGuard(plugin);
  const base = plugin.fileHashManager.getPathHash(path);
  const current = () => inScope() && !plugin.isSyncing && plugin.websocket.isAuth &&
    !plugin.settings.readonlySyncEnabled && useResourceCommit(plugin) && !isPathExcluded(path, plugin) &&
    !hasPendingDownloadCommit(plugin, path) && (explicitPush ? explicitPush() : !plugin.smartSync?.interruptedPath?.(path)) &&
    !plugin.syncState.conflictedPaths.has(path) &&
    file === vault.getFileByPath(path) && file.path === path && file.stat.mtime === mtime &&
    file.stat.size === size && plugin.fileHashManager.getPathHash(path) === base;
  const ready = () => current() && !plugin.syncState.pendingFileSendSnapshots.has(path) && !activeUploadsMap.has(path);
  if (!ready() || isLargeBinarySyncRisk(size, plugin)) return "blocked";
  const head = (await hydrateResourceHeads(plugin, "file", [path])).get(path);
  if (!head || !ready() || (!head.exists && !head.deleted && head.revision !== "absent")) return "blocked";
  if (head.deleted) {
    showSyncNotice($("ui.log.conflict.remote_deleted"), 5000, { tone: "warning" });
    return "blocked";
  }
  const bytes = await vault.readBinary(file);
  if (!ready() || bytes.byteLength !== size) return "blocked";
  const manifest = await formatAttachmentManifestAsync(bytes);
  if (head.exists) {
    const { lastTime, mtime: remoteTime = 0, revision, contentHash } = head;
    if (!isLiveRevision(revision) || lastTime === undefined ||
        !contentHash || isLargeBinarySyncRisk(head.size ?? 0, plugin)) return "blocked";
    const matches = async (data: ArrayBuffer) => await computeRevisionAsync(lastTime, remoteTime, data) === revision;
    if (await matches(bytes)) {
      const digest = await attachmentDigest(bytes);
      if (!ready() || await formatAttachmentManifestAsync(await vault.readBinary(file)) !== manifest || !ready()) return "blocked";
      plugin.fileHashManager.setFileHash(path, contentHash, mtime, size, digest);
      plugin.lastSyncMtime.set(path, mtime);
      applyOrInvalidateRevision(plugin, "file", path, revision);
      if (plugin.pendingUploadHashes.delete(path)) plugin.localStorageManager.savePending("pendingUploadHashes", plugin.pendingUploadHashes);
      plugin.smartSync?.ackStructural?.(path);
      plugin.smartSync?.recheckRepair?.();
      SyncLogManager.getInstance().resolveFailures?.(
        ["TransferRetry", "ScanRetry", "IndexRecovery", "FileUploadCheck", "FileUpload", "FileUploadAck", "FileCommit", "FileCommitAck", "FileDownloadConflict"],
        path, plugin.settings.vault);
      return "verified";
    }
    const dir = getPluginDir(plugin) + "/conflict-archive";
    const backup = dir + "/" + hashContent(path) + "-" + Date.now() + "-remote.bin";
    if (!ready() || !await confirm(backup)) return "cancelled";
    if (!ready()) return "blocked";
    const remote = await plugin.api.readAttachmentForBackup(path);
    if (!await matches(remote) || !ready()) throw Error($("ui.retry.backup_failed"));
    const adapter = vault.adapter;
    if (!await adapter.exists(dir)) await adapter.mkdir(dir);
    if (await adapter.exists(backup) || !ready()) throw Error($("ui.retry.backup_failed"));
    await adapter.writeBinary(backup, remote);
    if (!await matches(await adapter.readBinary(backup))) throw Error($("ui.retry.backup_failed"));
  }
  if (!ready()) return "blocked";
  return await fileModify(file, plugin, false, { baseHash: head.revision, manifest, current }) ? "sent" : "blocked";
}


/**
 * 文件（非笔记）修改事件处理
 */
export const fileModify = async function (file: TAbstractFile, plugin: FastSync, eventEnter: boolean = false, request?: AttachmentRetry | "force") {
  const retry = request === "force" ? undefined : request;
  if (!retry && plugin.smartSync?.holdRepair?.(normalizePath(file.path))) return;
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
  if (!(file instanceof TFile)) return;
  const normalizedPath = normalizePath(file.path);
  if (normalizedPath.toLowerCase().endsWith(".md")) return;
  if (eventEnter && plugin.isIgnoredFile(normalizedPath)) return;
  if (isPathExcluded(normalizedPath, plugin)) return;
  if (!retry && plugin.syncOutbox?.protected(normalizedPath)) return;
  // PR #315: 上次下载写盘被打断，本地文件可能残缺：不上传，等重新下载覆盖
  if (hasPendingDownloadCommit(plugin, normalizedPath)) {
    dump(`Skip file modify: previous download write was interrupted: ${normalizedPath}`);
    return;
  }

  if (isLargeBinarySyncRisk(file.stat.size, plugin)) {
    dump(`Skip file modify for large attachment (${describeBinarySyncLimit(plugin)} limit): ${normalizedPath}`, file.stat.size);
    notifyLargeFileSkipped(plugin, normalizedPath, file.stat.size, `Fast Note Sync skipped large file: ${normalizedPath}`);
    return;
  }

  const sentToSocket = await plugin.lockManager.withLock(normalizedPath, async () => {
    const latestFile = plugin.app.vault.getFileByPath(normalizedPath);
    if (!(latestFile instanceof TFile)) return;

    const inFlight = plugin.syncState.pendingFileSendSnapshots.get(normalizedPath);
    if (inFlight) {
      inFlight.dirty = true;
      return;
    }
    // Vault create events can refer to a zero-byte placeholder. Pair the
    // hash with adapter metadata from the same stable version, not TFile.stat.
    const baseHash = plugin.fileHashManager.getPathHash(normalizedPath);
    const lastSyncMtime = plugin.lastSyncMtime.get(normalizedPath);
    const adapter = plugin.app.vault.adapter;
    let snapshot: {mtime: number; size: number; contentHash: string; sampleHash: string} | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt || latestFile.stat.size === 0) await sleep(100);
      const before = await adapter.stat(normalizedPath);
      if (!before || before.type !== "file" || latestFile.path !== normalizedPath) return;
      const {mtime, size} = before;
      if (isLargeBinarySyncRisk(size, plugin)) {
        notifyLargeFileSkipped(plugin, normalizedPath, size, `Fast Note Sync skipped large file: ${normalizedPath}`);
        return;
      }
      // A real modify event invalidates metadata-only hits (same size and timestamp).
      const cachedEntry = eventEnter || request ? null : plugin.fileHashManager.getValidHashEntry(normalizedPath, mtime, size);
      let contentHash: string;
      let sampleHash: string;
      let actualSize = size;
      if (cachedEntry) {
        contentHash = cachedEntry.hash;
        sampleHash = cachedEntry.hash;
        actualSize = cachedEntry.size > 0 ? cachedEntry.size : size;
      } else {
        const hashed = await hashFileWithSize(plugin.app, normalizedPath);
        contentHash = hashed.hash;
        sampleHash = hashed.hash;
        actualSize = hashed.size;
        if (actualSize > COMPLETE_SAMPLE_LIMIT && (contentHash === baseHash || plugin.fileHashManager.getConfirmedDigest?.(normalizedPath))) {
          const bytes = await plugin.app.vault.readBinary(latestFile);
          if (bytes.byteLength !== actualSize) continue;
          contentHash = await attachmentVersionHash(plugin, normalizedPath, bytes, contentHash);
        }
      }
      const after = await adapter.stat(normalizedPath);
      if (after?.type === "file" && after.mtime === mtime && (after.size === actualSize || after.size === 0)) {
        if (isLargeBinarySyncRisk(actualSize, plugin)) {
          notifyLargeFileSkipped(plugin, normalizedPath, actualSize, `Fast Note Sync skipped large file: ${normalizedPath}`);
          return;
        }
        snapshot = {mtime, size: actualSize, contentHash, sampleHash};
        break;
      }
    }
    if (!snapshot) {
      plugin.smartSync?.retryTransfer(normalizedPath);
      return;
    }
    const {mtime, size, contentHash, sampleHash} = snapshot;
    // An unchanged attachment needs no upload slot. Keep remote baselines and
    // explicit repairs independent from this local metadata refresh.
    // 仅刷新本机时间缓存，不改变服务端基准，也不拦截强制修复。
    if (!request && contentHash === baseHash && !attachmentPending(plugin, normalizedPath) &&
        !plugin.fileHashManager.requiresVerification?.(normalizedPath) &&
        !plugin.fileHashManager.hasRepairBypass?.(normalizedPath) &&
        plugin.fileHashManager.getPathHash(normalizedPath) === baseHash &&
        plugin.app.vault.getFileByPath(normalizedPath) === latestFile) {
      if (lastSyncMtime === mtime) return;
      if (size <= COMPLETE_SAMPLE_LIMIT || plugin.fileHashManager.getConfirmedDigest?.(normalizedPath)) {
        plugin.fileHashManager.setLocalHashCache(normalizedPath, contentHash, mtime, size);
        plugin.lastSyncMtime.set(normalizedPath, mtime);
        return;
      }
    }

    const data = {
      vault: plugin.settings.vault,
      path: normalizedPath,
      pathHash: hashContent(normalizedPath),
      contentHash: contentHash,
      mtime,
      ctime: getSafeCtime(latestFile.stat),
      size,
      ...(baseHash !== null ? { baseHash } : { baseHashMissing: true }),
    };

    const useCommit = useResourceCommit(plugin);
    // FileCommit authenticates full bytes via SHA-256 manifest; server verifyAttachment
    // checks contentHash against the canonical 3-slice rolling hash (sampleHash).
    const wireHash = useCommit ? sampleHash : contentHash;
    let commitPayload: Record<string, unknown> | null = null;
    if (useCommit) {
      let bytes: ArrayBuffer;
      try {
        bytes = await plugin.app.vault.readBinary(latestFile);
      } catch {
        plugin.smartSync?.retryTransfer(normalizedPath);
        return;
      }
      if (bytes.byteLength !== size) {
        plugin.smartSync?.retryTransfer(normalizedPath);
        return;
      }
      const manifest = await formatAttachmentManifestAsync(bytes);
      if (retry && (manifest !== retry.manifest || !retry.current())) return;
      const resolved = retry ?? await resolveCommitBaseHash(plugin, "file", normalizedPath, "modify", baseHash);
      commitPayload = {
        vault: plugin.settings.vault,
        path: normalizedPath,
        pathHash: hashContent(normalizedPath),
        content: manifest,
        contentHash: wireHash,
        baseHash: resolved.baseHash,
        mtime: mtime > 0 ? mtime : Date.now(),
        ctime: getSafeCtime(latestFile.stat) || Date.now(),
      };
    }

    const basePriority = size >= LARGE_TRANSFER ? -20 : 0;
    const priority = Math.max(-60, basePriority - getFileDecayCount(plugin, normalizedPath) * 10);
    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath, false, priority, "default", true);
    if (!acquired) {
      // Live edits have no round context: cancellation must re-queue them, not drop them.
      plugin.smartSync?.retryTransfer(normalizedPath);
      return;
    }

    if (retry && (!useCommit || !retry.current())) {
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      return;
    }
    const earlier = plugin.syncState.pendingFileSendSnapshots.get(normalizedPath);
    if (earlier) {
      earlier.dirty = true;
      return;
    }
    const clientOpId = newFileClientOpId();
    const checkSnapshot = {
      hash: wireHash, mtime, size, clientOpId, retryManifest: retry?.manifest,
      repairUpload: !!retry || plugin.fileHashManager.hasRepairBypass?.(normalizedPath),
    };
    if (useCommit && !retry) plugin.syncOutbox?.edit(normalizedPath, wireHash);
    plugin.syncState.pendingFileSendSnapshots.set(normalizedPath, checkSnapshot);
    dropPendingFileDeleteReservation(plugin, normalizedPath, { markRetired: true });
    plugin.pendingUploadHashes.set(normalizedPath, wireHash);
    plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);

    let sent = false;
    try {
      sent = await plugin.websocket.SendMessage(
        useCommit ? "FileCommit" : "FileUploadCheck",
        useCommit ? { ...commitPayload!, clientOpId } : { ...data, clientOpId }
      );
    } finally {
      if (!sent) {
        plugin.syncState.pendingFileSendSnapshots.delete(normalizedPath);
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        plugin.smartSync?.retryTransfer(normalizedPath);
      }
    }
    if (!sent) return;
    scheduleFileAckWatchdog(plugin, normalizedPath, checkSnapshot);
    dump(`File modify check sent`, data.path, data.contentHash);
    return true;
  }, { maxRetries: 5, retryInterval: 50 });
  return sentToSocket === true;
};

/**
 * 文件删除事件处理
 */
export const fileDelete = async function (file: TAbstractFile, plugin: FastSync, eventEnter: boolean = false) {
  if (plugin.smartSync?.holdRepair?.(normalizePath(file.path))) return;
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
  if (!(file instanceof TFile)) return;
  const normalizedPath = normalizePath(file.path);
  if (normalizedPath.toLowerCase().endsWith(".md")) return;
  if (eventEnter && plugin.isIgnoredFile(normalizedPath)) return;
  if (isPathExcluded(normalizedPath, plugin)) return;
  if (shouldSkipForCloudPreview(normalizedPath, plugin)) return;

  if (plugin.lastSyncPathDeleted.has(normalizedPath)) {
    dump(`File delete intercepted: ${normalizedPath}`);
    return;
  }
  // PR #315: 用户显式删除上次未写完的附件：正常同步删除并清除中断标记
  clearDownloadCommit(plugin, normalizedPath);

  const releaseDeleteTrack = beginPendingDeleteTrack?.(plugin, normalizedPath);
  try {
    await plugin.lockManager.withLock(normalizedPath, async () => {
    const stale = () => !!plugin.syncState.conflictedPaths?.has(normalizedPath) ||
      !!plugin.app.vault.getFileByPath?.(normalizedPath) || !plugin.settings.syncEnabled || !!plugin.settings.readonlySyncEnabled;
    if (stale()) return;
    retireFileUploadSnapshot(plugin, normalizedPath);
    clearFileAckWatchdog(plugin, normalizedPath, false);
    const existsOnServer = plugin.fileHashManager.getPathHash(normalizedPath) !== null;

    if (activeUploadsMap.has(normalizedPath)) {
      cancelUpload(activeUploadsMap.get(normalizedPath)!);
      dump(`Upload cancelled due to file deletion: ${normalizedPath}`);
      plugin.pendingUploadHashes.delete(normalizedPath);
      plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);
      if (!existsOnServer) {
        // 新文件从未成功落库服务端，取消上传即可
        plugin.fileHashManager.removeFileHash(normalizedPath);
        return;
      }
      // 文件已在服务端存在（syncHashMap 命中）：取消覆盖上传后仍需继续发送 FileDelete，避免云端旧版本复活
    }

    plugin.pendingUploadHashes.delete(normalizedPath);
    plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);

    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath);
    if (!acquired) return;
    // 排队期间同名附件已被重建（如远端刚同步下来）时，删除指令已过期，不得删除服务端新版本
    if (stale()) {
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      return;
    }

    const useCommit = useResourceCommit(plugin);
    let commitBaseHash = "";
    if (useCommit) {
      const resolved = await resolveCommitBaseHash(plugin, "file", normalizedPath, "delete", plugin.fileHashManager.getPathHash(normalizedPath));
      if (stale()) {
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        return;
      }
      if (resolved.alreadyDeleted) {
        plugin.syncOutbox?.ackDelete(normalizedPath);
        plugin.fileHashManager?.removeFileHash?.(normalizedPath);
        plugin.lastSyncMtime?.delete?.(normalizedPath);
        plugin.smartSync?.ackStructural?.(normalizedPath);
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        return;
      }
      commitBaseHash = resolved.baseHash;
    }

    const clientOpId = newFileClientOpId();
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
    const deleteToken = ++fileDeleteAckOwnerSeq;
    const sent = await plugin.websocket.SendMessage(useCommit ? "FileCommitDelete" : "FileDelete", data, stale, () => {
      plugin.pendingFileDeleteAcks.add(normalizedPath);
      setFileDeleteOwner(plugin, normalizedPath, deleteToken, clientOpId);
    });
    if (!sent) {
      if (fileDeleteAckStates.get(plugin)?.owners.get(normalizedPath) === deleteToken) {
        fileDeleteAckStates.get(plugin)?.owners.delete(normalizedPath);
        fileDeleteAckStates.get(plugin)?.opIds.delete(normalizedPath);
        plugin.pendingFileDeleteAcks.delete(normalizedPath);
      }
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      plugin.smartSync?.retryTransfer(normalizedPath);
      return;
    }
    scheduleFileOpAckWatchdog(plugin, `delete:${normalizedPath}`, () => {
      const state = fileDeleteAckStates.get(plugin);
      if (state?.owners.get(normalizedPath) !== deleteToken ||
          !plugin.pendingFileDeleteAcks.has(normalizedPath)) return;
      dump(`[LiveAckWatchdog] FileDeleteAck timeout for ${normalizedPath}; releasing slot`);
      state.owners.delete(normalizedPath);
      state.opIds.delete(normalizedPath);
      plugin.pendingFileDeleteAcks.delete(normalizedPath);
      clearFileOpAckWatchdog(plugin, `delete:${normalizedPath}`);
      notifyPendingDeleteSettled?.(plugin, normalizedPath);
      plugin.fileHashManager?.removeFileHash?.(normalizedPath);
      if (!plugin.app.vault.getFileByPath?.(normalizedPath)) {
        plugin.smartSync?.ackStructural?.(normalizedPath);
      }
      if (canReleaseFileDeleteSlot(plugin, normalizedPath)) {
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      }
      plugin.smartSync?.retryTransfer(normalizedPath);
    });
    dump(`File delete send`, normalizedPath);
    }, { maxRetries: 3, retryInterval: 50 });
  } finally {
    releaseDeleteTrack?.();
  }
};

/**
 * 按路径字符串发送文件删除消息（用于无法获取 TFile 对象的场景，如 rename 后旧路径已不存在）
 */
export const fileDeleteByPath = async function (filePath: string, plugin: FastSync) {
  if (plugin.smartSync?.holdRepair?.(normalizePath(filePath))) return;
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
  const normalizedPath = normalizePath(filePath);
  if (normalizedPath.toLowerCase().endsWith(".md")) return;
  if (isPathExcluded(normalizedPath, plugin)) return;
  if (shouldSkipForCloudPreview(normalizedPath, plugin)) return;
  if (plugin.lastSyncPathDeleted.has(normalizedPath)) return;
  clearDownloadCommit(plugin, normalizedPath);

  const releaseDeleteTrack = beginPendingDeleteTrack?.(plugin, normalizedPath);
  try {
    await plugin.lockManager.withLock(normalizedPath, async () => {
    const stale = () => !!plugin.syncState.conflictedPaths?.has(normalizedPath) ||
      !!plugin.app.vault.getFileByPath?.(normalizedPath) || !plugin.settings.syncEnabled || !!plugin.settings.readonlySyncEnabled;
    if (stale()) return;
    retireFileUploadSnapshot(plugin, normalizedPath);
    clearFileAckWatchdog(plugin, normalizedPath, false);
    const existsOnServer = plugin.fileHashManager.getPathHash(normalizedPath) !== null;

    if (activeUploadsMap.has(normalizedPath)) {
      cancelUpload(activeUploadsMap.get(normalizedPath)!);
      plugin.pendingUploadHashes.delete(normalizedPath);
      plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);
      if (!existsOnServer) {
        plugin.fileHashManager.removeFileHash(normalizedPath);
        return;
      }
    }

    plugin.pendingUploadHashes.delete(normalizedPath);
    plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);

    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath);
    if (!acquired) return;
    if (stale()) {
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      return;
    }

    const useCommit = useResourceCommit(plugin);
    let commitBaseHash = "";
    if (useCommit) {
      const resolved = await resolveCommitBaseHash(plugin, "file", normalizedPath, "delete", plugin.fileHashManager.getPathHash(normalizedPath));
      if (stale()) {
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        return;
      }
      if (resolved.alreadyDeleted) {
        plugin.syncOutbox?.ackDelete(normalizedPath);
        plugin.fileHashManager?.removeFileHash?.(normalizedPath);
        plugin.lastSyncMtime?.delete?.(normalizedPath);
        plugin.smartSync?.ackStructural?.(normalizedPath);
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        return;
      }
      commitBaseHash = resolved.baseHash;
    }

    const deleteToken = ++fileDeleteAckOwnerSeq;
    const clientOpId = newFileClientOpId();
    const sent = await plugin.websocket.SendMessage(
      useCommit ? "FileCommitDelete" : "FileDelete",
      useCommit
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
          },
      stale,
      () => {
        plugin.pendingFileDeleteAcks.add(normalizedPath);
        setFileDeleteOwner(plugin, normalizedPath, deleteToken, clientOpId);
      }
    );
    if (!sent) {
      if (fileDeleteAckStates.get(plugin)?.owners.get(normalizedPath) === deleteToken) {
        fileDeleteAckStates.get(plugin)?.owners.delete(normalizedPath);
        fileDeleteAckStates.get(plugin)?.opIds.delete(normalizedPath);
        plugin.pendingFileDeleteAcks.delete(normalizedPath);
      }
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      plugin.smartSync?.retryTransfer(normalizedPath);
      return;
    }
    scheduleFileOpAckWatchdog(plugin, `delete:${normalizedPath}`, () => {
      const state = fileDeleteAckStates.get(plugin);
      if (state?.owners.get(normalizedPath) !== deleteToken ||
          !plugin.pendingFileDeleteAcks.has(normalizedPath)) return;
      dump(`[LiveAckWatchdog] FileDeleteAck timeout for ${normalizedPath}; releasing slot`);
      state.owners.delete(normalizedPath);
      state.opIds.delete(normalizedPath);
      plugin.pendingFileDeleteAcks.delete(normalizedPath);
      clearFileOpAckWatchdog(plugin, `delete:${normalizedPath}`);
      notifyPendingDeleteSettled?.(plugin, normalizedPath);
      plugin.fileHashManager?.removeFileHash?.(normalizedPath);
      if (!plugin.app.vault.getFileByPath?.(normalizedPath)) {
        plugin.smartSync?.ackStructural?.(normalizedPath);
      }
      if (canReleaseFileDeleteSlot(plugin, normalizedPath)) {
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      }
      plugin.smartSync?.retryTransfer(normalizedPath);
    });
    dump(`File delete by path send`, normalizedPath);
    }, { maxRetries: 3, retryInterval: 50 });
  } finally {
    releaseDeleteTrack?.();
  }
};

/**
 * 文件重命名事件处理
 */
export const fileRename = async function (file: TAbstractFile, oldfile: string, plugin: FastSync, eventEnter: boolean = false) {
  if (plugin.smartSync?.holdRepair?.(normalizePath(file.path)) || plugin.smartSync?.holdRepair?.(normalizePath(oldfile))) return;
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
  const normalizedNewPath = normalizePath(file.path);
  const normalizedOldPath = normalizePath(oldfile);
  if (normalizedNewPath.toLowerCase().endsWith(".md")) return;
  if (plugin.isIgnoredFile(normalizedNewPath) && eventEnter) return;
  const newExcluded = isPathExcluded(normalizedNewPath, plugin);
  const oldExcluded = isPathExcluded(normalizedOldPath, plugin);

  if (newExcluded && !oldExcluded) {
    clearDownloadCommit(plugin, normalizedOldPath);
    void fileDeleteByPath(normalizedOldPath, plugin);
    return;
  }
  if (!newExcluded && oldExcluded) {
    void fileModify(file, plugin, true);
    return;
  }
  if (newExcluded && oldExcluded) {
    return;
  }

  if (!(file instanceof TFile)) return;

  if (plugin.lastSyncPathRenamed.has(normalizedNewPath)) {
    dump(`File rename intercepted: ${normalizedNewPath}`);
    return;
  }

  if (plugin.syncOutbox && useResourceCommit(plugin)) {
    plugin.syncOutbox.move(normalizedOldPath, normalizedNewPath);
    // A live upload owns the old path until its receipt, timeout or disconnect.
    if (activeUploadsMap.has(normalizedOldPath) || plugin.syncState.pendingFileSendSnapshots.has(normalizedOldPath) ||
        plugin.pendingFileRenames.some(entry => entry.newPath === normalizedOldPath)) return;
  }
  const pendingEntry = captureRename(plugin, file, normalizedOldPath, normalizedNewPath);
  const run = async () => {
    if (plugin.syncState.conflictedPaths?.has(normalizedOldPath) || plugin.syncState.conflictedPaths?.has(normalizedNewPath)) return;
    if (!pendingEntry.current() || plugin.pendingFileRenames.some(item => item.newPath === normalizedNewPath)) return;
    dump(`File rename`, normalizedOldPath, normalizedNewPath);

    if (activeUploadsMap.has(normalizedOldPath)) {
      const oldExistsOnServer = plugin.fileHashManager.getPathHash(normalizedOldPath) !== null;
      cancelUpload(activeUploadsMap.get(normalizedOldPath)!);
      dump(`Upload cancelled due to file rename: ${normalizedOldPath}`);
      if (oldExistsOnServer) {
        // 旧路径已在服务端存在：删除旧路径并重新上传新路径，防止服务端保留僵尸旧文件
        void fileDeleteByPath(normalizedOldPath, plugin);
      } else {
        plugin.fileHashManager.removeFileHash(normalizedOldPath);
      }
      void fileModify(file, plugin);
      return;
    }

    // PR #315 (beef4a1): migrate pending download commit marker to new path without hashing truncated bytes.
    const movedPendingCommit = moveDownloadCommit(plugin, normalizedOldPath, normalizedNewPath);

    // Preserve the binary limit for an untracked source. A structural ACK
    // cannot establish that the remote has a copy of a skipped upload.
    if (!movedPendingCommit && isLargeBinarySyncRisk(file.stat.size, plugin) &&
        plugin.fileHashManager.getPathHash(normalizedOldPath) === null &&
        plugin.fileHashManager.getValidHash(normalizedNewPath, file.stat.mtime, file.stat.size) === null) return;

    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedNewPath, true, 0, "file");
    if (!acquired) return;

    const clientOpId = newFileClientOpId();
    const useCommit = useResourceCommit(plugin);
    let renamePayload: Record<string, unknown>;
    if (useCommit) {
      const resolved = await resolveCommitBaseHash(plugin, "file", normalizedOldPath, "rename", plugin.fileHashManager.getPathHash(normalizedOldPath));
      if (!pendingEntry.current() || !!plugin.syncState.conflictedPaths?.has(normalizedOldPath) || !!plugin.syncState.conflictedPaths?.has(normalizedNewPath)) {
        plugin.concurrencyLimiter.releaseSlot(normalizedNewPath, "file");
        return;
      }
      // If the old path does not exist on the server at all (e.g. moved before initial upload settled),
      // FileCommitRename cannot accept baseHash="absent"; upload the attachment directly at its new path.
      if (resolved.head && !resolved.head.exists && !resolved.head.deleted) {
        if (!plugin.app.vault.getFileByPath?.(normalizedOldPath)) {
          plugin.fileHashManager?.removeFileHash?.(normalizedOldPath);
          plugin.smartSync?.ackStructural?.(normalizedOldPath);
        }
        plugin.concurrencyLimiter.releaseSlot(normalizedNewPath, "file");
        plugin.syncOutbox?.ackMove(normalizedOldPath, normalizedNewPath);
        void fileModify(file, plugin, false);
        return;
      }
      const targetBaseHash = resolveRenameTargetBaseHash(plugin, "file", normalizedNewPath);
      renamePayload = {
        vault: plugin.settings.vault,
        oldPath: normalizedOldPath,
        path: normalizedNewPath,
        baseHash: resolved.baseHash,
        ...(targetBaseHash ? { targetBaseHash } : {}),
        clientOpId,
      };
    } else {
      renamePayload = {
        vault: plugin.settings.vault,
        oldPath: normalizedOldPath,
        oldPathHash: hashContent(normalizedOldPath),
        path: normalizedNewPath,
        pathHash: hashContent(normalizedNewPath),
        clientOpId,
      };
    }
    (pendingEntry as PendingFileRename).clientOpId = clientOpId;
    if (useCommit) plugin.syncOutbox?.sending(normalizedOldPath, normalizedNewPath);
    plugin.pendingFileRenames.push(pendingEntry);

    const sent = await plugin.websocket.SendMessage(useCommit ? "FileCommitRename" : "FileRename", renamePayload, () => !pendingEntry.current() ||
      !!plugin.syncState.conflictedPaths?.has(normalizedOldPath) || !!plugin.syncState.conflictedPaths?.has(normalizedNewPath));
    if (!sent) {
      const idx = plugin.pendingFileRenames.indexOf(pendingEntry);
      if (idx !== -1) plugin.pendingFileRenames.splice(idx, 1);
      plugin.concurrencyLimiter.releaseSlot(normalizedNewPath, "file");
    } else {
      scheduleFileOpAckWatchdog(plugin, `rename:${normalizedNewPath}`, () => {
        const idx = plugin.pendingFileRenames.indexOf(pendingEntry);
        if (idx === -1) return;
        dump(`[LiveAckWatchdog] FileRenameAck timeout for ${normalizedNewPath}; releasing slot`);
        plugin.pendingFileRenames.splice(idx, 1);
        plugin.concurrencyLimiter.releaseSlot(normalizedNewPath, "file");
        plugin.smartSync?.retryTransfer(normalizedNewPath);
      });
    }
  };
  if (plugin.lockManager.withRenameLocks) await plugin.lockManager.withRenameLocks(normalizedOldPath, normalizedNewPath, run);
  else await plugin.lockManager.withLock(normalizedNewPath, run);
};


/**
 * 接收服务端文件上传指令 (FileUpload)
 */
export const receiveFileUpload = async function (data: FileUploadMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const normalizedPath = normalizePath(data.path);
  const directionalUpload = !!plugin.syncState.direction;
  const incomingContext = data.context;
  const isSyncRoundUpload =
    data.pageIndex !== undefined ||
    (plugin.syncState.activeSyncContext !== null && incomingContext === plugin.syncState.activeSyncContext);

  const previous = plugin.syncState.pendingFileSendSnapshots.get(normalizedPath);
  if (previous?.sessionId === data.sessionId && data.sessionId) return;
  if (isSyncRoundUpload && previous) {
    if (previous.context === incomingContext) return;
    // A concurrent live upload owns this path. Do not let its ACK complete this page.
    plugin.smartSync?.retryTransfer(normalizedPath);
    plugin.fileSyncTasks.failed++;
    plugin.recordSyncCompleted('file', data.pageIndex, data.context ?? "");
    return;
  }
  clearFileAckWatchdog(plugin, normalizedPath, false);
  const uploadHandle: UploadHandle = {
    cancelled: false, session: data.sessionId, chunk: data.chunkSize || 1024 * 1024, confirmed: 0,
    liveContextless: !isSyncRoundUpload && !incomingContext,
  };
  const completeSyncPush = (failed = false) => {
    if (uploadHandle.cancelled && activeUploadsMap.get(normalizedPath) !== uploadHandle) return;
    plugin.syncState.pendingFileSendSnapshots.delete(normalizedPath);
    plugin.concurrencyLimiter.releaseSlot(normalizedPath);
    plugin.syncState.pendingFilePushPaths.delete(normalizedPath);
    const pageIndex = data.pageIndex ?? plugin.syncState.pendingFilePushPageIndex.get(normalizedPath);
    plugin.syncState.pendingFilePushPageIndex.delete(normalizedPath);
    if (failed) plugin.smartSync?.retryTransfer(normalizedPath);
    if (isSyncRoundUpload) {
      if (failed) plugin.fileSyncTasks.failed++;
      plugin.recordSyncCompleted('file', pageIndex);
    }
  };

  if (plugin.settings.readonlySyncEnabled || plugin.syncState.conflictedPaths?.has(normalizedPath) || (!previous?.repairUpload && plugin.smartSync?.holdRepair?.(normalizedPath))) {
    dump(`Read-only mode: Intercepted file upload request for ${normalizedPath}`);
    completeSyncPush(false);
    return;
  }
  if (isPathExcluded(normalizedPath, plugin)) {
    completeSyncPush(false);
    return;
  }
  if (hasPendingDownloadCommit(plugin, normalizedPath)) {
    dump(`Skip file upload: previous download write was interrupted: ${normalizedPath}`);
    completeSyncPush(false);
    return;
  }
  if (skipNotePathAttachmentMessage(plugin, "FileUpload", [data.path], undefined, undefined, true)) {
    completeSyncPush(false);
    return;
  }
  dump(`Receive file need upload (queued): `, normalizedPath, data.sessionId);

  const file = plugin.app.vault.getFileByPath(normalizedPath);
  if (!file) {
    dump(`File not found for upload: ${normalizedPath}`);
    completeSyncPush(false);
    return;
  }
  if (isLargeBinarySyncRisk(file.stat.size, plugin)) {
    dump(`Skip file upload for large attachment (${describeBinarySyncLimit(plugin)} limit): ${normalizedPath}`, file.stat.size);
    notifyLargeFileSkipped(plugin, normalizedPath, file.stat.size, `Fast Note Sync skipped large file upload: ${normalizedPath}`);
    completeSyncPush(false);
    return;
  }

  // 上传时绑定原始目标，延时清理不能跨库或跨文件版本。
  // Bind deferred cleanup to the original destination and file version.
  const { vault, api, apiToken } = plugin.settings;
  const mayClean = !directionalUpload && plugin.settings.cloudPreviewAutoDeleteLocal &&
    shouldSkipForCloudPreview(normalizedPath, plugin);
  const scope = mayClean ? plugin.localStorageManager.getMetadata("conflictScopeTime") : undefined;

  // 在所有早期返回守卫之后再登记 sessionId 映射，避免泄漏无效条目
  sessionIdToPathMap.set(data.sessionId, normalizedPath);

  if (isSyncRoundUpload) {
    plugin.syncState.pendingFilePushPaths.add(normalizedPath);
    if (data.pageIndex !== undefined) {
      plugin.syncState.pendingFilePushPageIndex.set(normalizedPath, data.pageIndex);
    }
  }

  const chunkSize = data.chunkSize || 1024 * 1024;
  let actualTotalChunks = file.stat.size === 0 ? 1 : Math.ceil(file.stat.size / chunkSize);
  plugin.totalChunksToUpload += actualTotalChunks;

  const runUpload = async () => {
    activeUploadsMap.set(normalizedPath, uploadHandle);

    const vaultName = plugin.app.vault.getName();
    const checkpointKey = `fns-${vaultName}-uploadSession-${data.pathHash}`;

    try {
      const fileDecay = getFileDecayCount(plugin, normalizedPath);
      const basePriority = file.stat.size >= LARGE_TRANSFER ? -20 : 10;
      const uploadPriority = Math.max(-60, basePriority - fileDecay * 10);
      const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath, false, uploadPriority, "default", true);
      if (!acquired) {
        plugin.totalChunksToUpload = Math.max(0, plugin.totalChunksToUpload - actualTotalChunks);
        plugin.syncState.pendingFilePushPaths.delete(normalizedPath);
        plugin.syncState.pendingFilePushPageIndex.delete(normalizedPath);
        dump(`File upload aborted (concurrency slot cancelled): ${normalizedPath}`);
        return;
      }

      if (uploadHandle.cancelled || isPluginUnloading) {
        try { plugin.app.saveLocalStorage(checkpointKey, null); } catch { /* ignore */ }
        plugin.totalChunksToUpload = Math.max(0, plugin.totalChunksToUpload - actualTotalChunks);
        completeSyncPush(false);
        return;
      }

      if (plugin.syncState.conflictedPaths?.has(normalizedPath) || plugin.app.vault.getFileByPath(normalizedPath) !== file) {
        plugin.totalChunksToUpload = Math.max(0, plugin.totalChunksToUpload - actualTotalChunks);
        completeSyncPush(true);
        return;
      }
      // 延迟到任务排到时才读取文件内容，减少内存积压
      const readMtime = file.stat.mtime;
      let content: ArrayBuffer | null = null;
      try {
        logMemorySnapshot(`before upload read ${normalizedPath}`);
        content = await plugin.app.vault.readBinary(file);
      } catch (e) {
        dump(`Failed to read file for upload: ${normalizedPath}`, e);
      }
      if (!content) {
        plugin.totalChunksToUpload = Math.max(0, plugin.totalChunksToUpload - actualTotalChunks);
        completeSyncPush(true);
        return;
      }

      if (uploadHandle.cancelled || isPluginUnloading) {
        content = null;
        try { plugin.app.saveLocalStorage(checkpointKey, null); } catch { /* ignore */ }
        plugin.totalChunksToUpload = Math.max(0, plugin.totalChunksToUpload - actualTotalChunks);
        completeSyncPush(false);
        return;
      }

      // 根据实际读到的字节数重算分片总数并修正进度分母差值
      const realTotalChunks = content.byteLength === 0 ? 1 : Math.ceil(content.byteLength / chunkSize);
      if (realTotalChunks !== actualTotalChunks) {
        plugin.totalChunksToUpload = Math.max(0, plugin.totalChunksToUpload + (realTotalChunks - actualTotalChunks));
        actualTotalChunks = realTotalChunks;
      }

      // 直接基于已读入内存的 content 计算哈希，避免二次读盘
      const declared = previous ? undefined : plugin.syncState.declaredFileSnapshots.get(normalizedPath);
      const contentHash = await hashArrayBuffer(content, previous?.hash ?? declared?.contentHash);
      const digest = await attachmentDigest(content);
      if (uploadHandle.cancelled || isPluginUnloading) {
        completeSyncPush(false);
        return;
      }
      // Never stream new bytes into a session negotiated for a different file.
      if ((previous?.retryManifest && previous.retryManifest !== await formatAttachmentManifestAsync(content)) ||
          (previous && (previous.size !== content.byteLength || previous.hash !== contentHash)) ||
          (declared && (declared.size !== content.byteLength || declared.contentHash !== contentHash))) {
        plugin.totalChunksToUpload = Math.max(0, plugin.totalChunksToUpload - actualTotalChunks);
        plugin.app.saveLocalStorage(checkpointKey, null);
        // Invalidate the stale local cache without changing the last acknowledged hash.
        plugin.fileHashManager.setLocalHashCache(normalizedPath, contentHash, -1, content.byteLength);
        completeSyncPush(true);
        if (!isSyncRoundUpload && !directionalUpload && !plugin.settings.manualSyncEnabled &&
            plugin.websocket.isAuth && file.path === normalizedPath) {
          void fileModify(file, plugin, true).catch(error => dumpError("Upload recheck failed", error));
        }
        return;
      }
      logMemorySnapshot(`after upload hash ${normalizedPath}`);

      // 将 hash 暂存到 pending map，等待服务端 FileUploadAck 后再写入 syncHashMap；
      // 此处仅更新本地哈希缓存（setLocalHashCache），绝不提前污染同步基准表（syncHashMap）
      const sent = {
        hash: contentHash, mtime: readMtime, size: content.byteLength,
        context: incomingContext, dirty: previous?.dirty, sessionId: data.sessionId, retryManifest: previous?.retryManifest,
        ...(previous?.clientOpId ? { clientOpId: previous.clientOpId } : {}),
      };
      if (digest) uploadDigests.set(sent, digest);
      plugin.syncState.pendingFileSendSnapshots.set(normalizedPath, sent);
      plugin.pendingUploadHashes.set(normalizedPath, contentHash);
      plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);
      plugin.fileHashManager.setLocalHashCache(normalizedPath, contentHash, readMtime, content.byteLength);

      // 断点续传：从 localStorage 读取上次中断的 checkpoint
      let startChunkIndex = 0;
      try {
        const cpRaw = plugin.app.loadLocalStorage(checkpointKey) as string | undefined;
        if (cpRaw) {
          const cp = JSON.parse(cpRaw) as { confirmed?: boolean; chunkSize?: number; sessionId?: string; lastChunkIndex?: number; contentHash?: string; digest?: string };
          if (cp.confirmed === true && cp.chunkSize === chunkSize && cp.sessionId === data.sessionId &&
            cp.contentHash === contentHash &&
            (content.byteLength <= COMPLETE_SAMPLE_LIMIT || (digest && cp.digest === digest)) &&
            typeof cp.lastChunkIndex === 'number' && Number.isSafeInteger(cp.lastChunkIndex) &&
            cp.lastChunkIndex >= 0 &&
            cp.lastChunkIndex < actualTotalChunks - 1) {
            startChunkIndex = cp.lastChunkIndex + 1;
            dump(`Resume upload from chunk ${startChunkIndex}/${actualTotalChunks}: ${normalizedPath}`);
          }
        }
      } catch (e) {
        dump(`Failed to read upload checkpoint for ${normalizedPath}`, e);
      }

      if (startChunkIndex > 0) {
        plugin.uploadedChunksCount += startChunkIndex;
      }

      dump([
        {
          操作: "文件上传",
          路径: normalizedPath,
          文件大小: `${(content.byteLength / 1024 / 1024).toFixed(2)} MB`,
          分片大小: `${(chunkSize / 1024).toFixed(0)} KB`,
          分片数量: actualTotalChunks,
          SessionID: data.sessionId.substring(0, 8) + "...",
        },
      ]);

      const sleepTime = Platform.isMobile ? 10 : 2;
      const sessionIdBytes = new TextEncoder().encode(data.sessionId);

      // A local socket can drain into a proxy long before the server receives
      // the bytes. The server confirms chunk 1 and every fourth chunk thereafter.
      let pace = plugin.websocket.uploadProgressSupported && content.byteLength >= LARGE_TRANSFER;
      uploadHandle.confirmed = Math.max(uploadHandle.confirmed, startChunkIndex);
      for (let i = startChunkIndex; i < actualTotalChunks; i++) {
        if (pace && i - uploadHandle.confirmed >= 6 && !uploadHandle.cancelled && !isPluginUnloading) {
          // Progress is optional. A lost receipt must never deadlock this transfer.
          pace = await new Promise<boolean>(resolve => {
            const timer = window.setTimeout(() => {
              uploadHandle.wake = undefined;
              resolve(false);
            }, 1500);
            uploadHandle.wake = () => {
              window.clearTimeout(timer);
              uploadHandle.wake = undefined;
              resolve(true);
            };
          });
        }
        const start = i * chunkSize;
        const end = Math.min(start + chunkSize, content.byteLength);
        const length = end - start;

        const chunk = new Uint8Array(content, start, length);
        const chunkIndexBytes = new Uint8Array(4);
        const view = new DataView(chunkIndexBytes.buffer);
        view.setUint32(0, i, false);

        const frame = new Uint8Array(36 + 4 + chunk.byteLength);
        frame.set(sessionIdBytes, 0);
        frame.set(chunkIndexBytes, 36);
        frame.set(chunk, 40);

        const sendResult = await plugin.websocket.SendBinary(
          frame,
          BINARY_PREFIX_FILE_SYNC,
          () => {
            if (isPluginUnloading || uploadHandle.cancelled) {
              dump(`Upload aborted for ${normalizedPath} (cancelled before send)`);
              return true;
            }
            return false;
          },
          () => {
            plugin.uploadedChunksCount++;
            plugin.progressTracker.touchActivity();
            const currentProgress = Math.floor(((i + 1) / actualTotalChunks) * 100);
            const isLastChunk = (i + 1) === actualTotalChunks;

            // Only SyncUploadPrefix can advance the durable checkpoint.
            SyncLogManager.getInstance().addOrUpdateLog({
              id: data.sessionId,
              type: 'send',
              action: 'FileUpload',
              path: normalizedPath,
              status: isLastChunk ? 'success' : 'pending',
              progress: currentProgress
            });
          }
        );

        // 连接断开：必须释放并发槽位，但保留断点续传 checkpoint 供重连后续传
        if (sendResult === 'closed') {
          dump(`Upload interrupted for ${normalizedPath} at chunk ${i}/${actualTotalChunks} (connection closed), will resume after reconnect`);
          plugin.concurrencyLimiter.releaseSlot(normalizedPath);
          SyncLogManager.getInstance().addOrUpdateLog({
            id: data.sessionId,
            type: 'send',
            action: 'FileUpload',
            path: normalizedPath,
            status: 'pending',
            message: '连接已断开，等待重连后续传'
          });
          return;
        }

        if (sendResult === 'cancelled' || isPluginUnloading) {
          try { plugin.app.saveLocalStorage(checkpointKey, null); } catch { /* ignore */ }
          completeSyncPush(false);
          return;
        }

        const delay = !pace && content.byteLength >= LARGE_TRANSFER && i + 1 < actualTotalChunks
          ? plugin.concurrencyLimiter.uploadDelay(length) : 0;
        await sleep(Math.max(sleepTime, delay));
      }

      // An error can arrive while the final chunk yields back to the UI.
      if (uploadHandle.cancelled) {
        completeSyncPush(false);
        return;
      }

      // 手动置空辅助 GC
      content = null;
      const pendingSnapshot = plugin.syncState.pendingFileSendSnapshots.get(normalizedPath);
      if (pendingSnapshot && !isSyncRoundUpload) {
        scheduleFileAckWatchdog(plugin, normalizedPath, pendingSnapshot);
      }

      // 上传完成后，如果开启了附件云预览 - 上传后删除，则安全删除本地附件（P0-1）
      if (mayClean) {
        const canRemove = () => !isPluginUnloading && !plugin.unloaded && !plugin.syncState.direction &&
          plugin.settings.syncEnabled && plugin.settings.cloudPreviewAutoDeleteLocal &&
          !plugin.settings.readonlySyncEnabled && shouldSkipForCloudPreview(normalizedPath, plugin) &&
          !isPathExcluded(normalizedPath, plugin) && !isLargeBinarySyncRisk(file.stat.size, plugin) &&
          plugin.settings.vault === vault && plugin.settings.api === api && plugin.settings.apiToken === apiToken &&
          file.path === normalizedPath && plugin.app.vault.getFileByPath(normalizedPath) === file &&
          file.stat.mtime === readMtime && !pendingSnapshot?.dirty &&
          scope === plugin.localStorageManager.getMetadata("conflictScopeTime");
        void (async () => {
          await sleep(2000);
          if (!canRemove()) return;
          try {
            const apiService = new HttpApiService(plugin);
            const serverInfo = await apiService.getFileInfo(normalizedPath);

            if (serverInfo) {
              await plugin.lockManager.withLock(normalizedPath, async () => {
                if (!canRemove()) return;
                if (!serverInfo.isRecycle && serverInfo.path === normalizedPath &&
                  serverInfo.contentHash === contentHash &&
                  serverInfo.size === file.stat.size &&
                  serverInfo.mtime === readMtime &&
                  (serverInfo.size > COMPLETE_SAMPLE_LIMIT
                    ? digest && await attachmentDigest(await plugin.app.vault.readBinary(file)) === digest
                    : await hashFileAsync(plugin.app, normalizedPath) === contentHash)) {
                  // 哈希读取可能让出执行权，删除前同时复核磁盘与 Vault 对象。
                  // Hashing yields. Recheck disk metadata and vault identity before deletion.
                  const stat = await plugin.app.vault.adapter.stat(normalizedPath);
                  if (stat?.type !== "file" || stat.mtime !== readMtime || stat.size !== serverInfo.size ||
                      file.stat.size !== serverInfo.size || !canRemove()) return;
                  dump(`Cloud Preview: Auto delete verified file: ${normalizedPath}`);
                  plugin.lastSyncPathDeleted.add(normalizedPath);
                  plugin.addIgnoredFile(normalizedPath);
                  const releaseDelay = Math.max(500, (plugin.settings.syncUpdateDelay || 0) + 300);
                  try {
                    await vaultDelete(plugin.app.vault, file);
                    plugin.fileHashManager.removeFileHash(normalizedPath);
                    if (plugin.pendingUploadHashes.delete(normalizedPath)) {
                      plugin.localStorageManager.savePending("pendingUploadHashes", plugin.pendingUploadHashes);
                    }
                  } finally {
                    window.setTimeout(() => {
                      plugin.removeIgnoredFile(normalizedPath);
                      plugin.lastSyncPathDeleted.delete(normalizedPath);
                    }, releaseDelay);
                  }
                } else {
                  dump(`Cloud Preview: Auto delete skip, info mismatch for ${normalizedPath}`, { server: serverInfo, local: file.stat });
                }
              });
            }
          } catch (e) {
            dump(`Cloud Preview: Auto delete failed to fetch info for ${normalizedPath}`, e);
          }
        })();
      }
    } catch (e) {
      dump(`Upload process error for ${normalizedPath}`, e);
      try { plugin.app.saveLocalStorage(checkpointKey, null); } catch { /* ignore */ }
      plugin.totalChunksToUpload = Math.max(0, plugin.totalChunksToUpload - actualTotalChunks);
      completeSyncPush(true);
    } finally {
      if (activeUploadsMap.get(normalizedPath) === uploadHandle) {
        activeUploadsMap.delete(normalizedPath);
      }
      sessionIdToPathMap.delete(data.sessionId);
    }
  };

  void runUpload();
};

function fileDeliveryGuard(plugin: FastSync, expectedContext?: string) {
  const { vault, api, apiToken } = plugin.settings;
  const socket = plugin.websocket?.ws, context = plugin.syncState?.activeSyncContext;
  const direction = plugin.syncState?.direction;
  return () => !isPluginUnloading && !plugin.unloaded && plugin.settings.syncEnabled !== false &&
    plugin.settings.vault === vault && plugin.settings.api === api && plugin.settings.apiToken === apiToken &&
    plugin.websocket?.ws === socket && (socket?.readyState === undefined || socket.readyState === 1) &&
    (!expectedContext || expectedContext === context) && context === plugin.syncState?.activeSyncContext &&
    direction === plugin.syncState?.direction;
}

function attachmentPending(plugin: FastSync, path: string) {
  return plugin.pendingUploadHashes?.has(path) || plugin.syncState?.pendingFileSendSnapshots?.has(path) ||
    plugin.syncState?.conflictedPaths?.has(path) || activeUploadsMap.has(path);
}

function attachmentLatest(plugin: FastSync, path: string, local: number, remote?: number) {
  return plugin.settings.offlineSyncStrategy === "" && !plugin.settings.readonlySyncEnabled &&
    !plugin.syncState?.direction && !plugin.websocket?.oneWayPending &&
    !attachmentPending(plugin, path) && remote !== undefined && latestTimeIsDecisive(local, remote, plugin.settings.conflictWindowSeconds);
}

async function verifyAttachmentTarget(plugin: FastSync, file: TFile, incoming?: string, incomingDigest?: string,
  replacement?: { mtime: number; bytes: ArrayBuffer }) {
  if (plugin.syncState?.direction === "pull") return;
  const path = file.path, {mtime, size} = file.stat;
  const current = fileDeliveryGuard(plugin);
  const base = plugin.fileHashManager.getPathHash(path);
  let sameIncoming = false, sameBase = false;
  if (size > COMPLETE_SAMPLE_LIMIT) {
    const confirmed = plugin.fileHashManager.getConfirmedDigest?.(path);
    if ((!confirmed && !incomingDigest) || isLargeBinarySyncRisk(size, plugin)) {
      throw new Error("无法凭采样确认大附件内容，已保留本地文件。请备份核对后选择单向推送或拉取：" + path);
    }
    const actual = await attachmentDigest(await plugin.app.vault.readBinary(file));
    sameIncoming = !!actual && actual === incomingDigest;
    sameBase = !!actual && actual === confirmed;
  } else {
    // Do not accept the legacy head + tail fallback as proof of the middle bytes.
    const local = await hashFileWithSize(plugin.app, path);
    // Android may report stat.size=0 while the real file has bytes. Use the
    // actual read size for hash comparison while keeping the metadata guard.
    const zeroStat = size === 0 && local.size > 0;
    if ((local.size === size || zeroStat) && size <= COMPLETE_SAMPLE_LIMIT) {
      sameIncoming = local.hash === incoming;
      sameBase = local.hash === base;
    }
  }
  const stable = () => current() && file === plugin.app.vault.getFileByPath(path) &&
    file.stat.mtime === mtime && file.stat.size === size &&
    plugin.fileHashManager.getPathHash(path) === base && !plugin.fileHashManager.requiresVerification?.(path);
  if (replacement && stable() && !sameIncoming && !sameBase &&
      attachmentLatest(plugin, path, mtime, replacement.mtime)) {
    // Binary files cannot be line-merged. Archive the losing bytes before either write.
    const localWins = mtime > replacement.mtime;
    const adapter = plugin.app.vault.adapter;
    const dir = getPluginDir(plugin) + "/conflict-archive";
    if (!await adapter.exists(dir)) {
      try { await adapter.mkdir(dir); }
      catch (error) { if (!await adapter.exists(dir)) throw error; }
    }
    const backup = dir + "/" + hashContent(path) + "-" + Date.now() + (localWins ? "-remote.bin" : "-local.bin");
    if (await adapter.exists(backup)) throw Error("Attachment backup already exists");
    if (localWins) await adapter.writeBinary(backup, replacement.bytes);
    else await adapter.copy(path, backup);
    const archived = await adapter.stat(backup);
    const latest = await adapter.stat(path);
    if (archived?.size !== (localWins ? replacement.bytes.byteLength : size) ||
        latest?.mtime !== mtime || latest.size !== size || !stable() ||
        !attachmentLatest(plugin, path, mtime, replacement.mtime)) throw Error("Attachment changed during backup");
    return localWins ? "local" : "remote";
  }
  if (!stable() || (!sameIncoming && (!sameBase || attachmentPending(plugin, path)))) {
    throw new Error("本地附件有未核实的变化，已保留本地文件：" + path);
  }
}

/**
 * Retire a pending FileDelete reservation only after a real FileSyncUpdate
 * supersedes it; perform the same slot/hash cleanup the ACK/watchdog would.
 * 仅当更新真正取代删除时清理删除预留，并同步释放槽位与旧哈希基线。
 */
function retirePendingFileDeleteAck(plugin: FastSync, normalizedPath: string): void {
  if (!plugin.pendingFileDeleteAcks?.has(normalizedPath)) return;
  const state = fileDeleteAckStates.get(plugin);
  const clientOpId = state?.opIds.get(normalizedPath);
  if (state) {
    state.owners.delete(normalizedPath);
    state.opIds.delete(normalizedPath);
  }
  plugin.pendingFileDeleteAcks.delete(normalizedPath);
  clearFileOpAckWatchdog(plugin, `delete:${normalizedPath}`);
  // A later FileDeleteAck for this retired attempt must be ignored, not applied
  // to any newer reservation/slot for the same path.
  markFileDeleteAckRetired(plugin, normalizedPath, clientOpId);
  plugin.fileHashManager?.removeFileHash?.(normalizedPath);
  if (!plugin.app.vault.getFileByPath?.(normalizedPath)) {
    plugin.smartSync?.ackStructural?.(normalizedPath);
  }
  if (canReleaseFileDeleteSlot(plugin, normalizedPath)) {
    plugin.concurrencyLimiter?.releaseSlot?.(normalizedPath);
  }
}

/**
 * PR #314: Notes (.md) travel on the note channel; inbound attachment messages targeting .md
 * paths must be skipped (case-insensitively) so legacy attachment records can never overwrite,
 * rename, or delete a Markdown note.
 */
const skipNotePathAttachmentMessage = (
  plugin: FastSync,
  action: string,
  paths: Array<string | undefined>,
  pageIndex?: number,
  context?: string,
  skipAccounting = false,
): boolean => {
  const notePath = paths.find(
    (p): p is string => typeof p === "string" && normalizePath(p).toLowerCase().endsWith(".md"),
  );
  if (notePath === undefined) return false;
  const normalized = normalizePath(notePath);
  dump(`Skip attachment ${action} for a note path: ${normalized}`);
  SyncLogManager.getInstance().addLog(
    "receive",
    `${action}NotePathSkipped`,
    $("ui.log.attachment_note_path_skipped"),
    "error",
    normalized,
    plugin.settings.vault,
  );
  if (!skipAccounting) {
    plugin.recordSyncCompleted("file", pageIndex, context ?? "");
  }
  return true;
};

/**
 * 接收服务端文件更新通知 (FileSyncUpdate)
 */
export const receiveFileSyncUpdate = async function (data: ReceiveFileSyncUpdateMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const normalizedPath = normalizePath(data.path);

  if (isPathExcluded(normalizedPath, plugin)) {
    plugin.recordSyncCompleted('file', data.pageIndex, data.context ?? "");
    return;
  }
  if (!plugin.syncState.direction && !plugin.syncState.singlePull && (plugin.syncOutbox?.deferPush(normalizedPath, data.revision, "file") || partialDownloadNeedsReview(plugin, normalizedPath))) {
    plugin.websocket?.confirmApplied?.(data.receipt);
    plugin.recordSyncCompleted("file", data.pageIndex, data.context ?? "");
    return;
  }
  if (skipNotePathAttachmentMessage(plugin, "FileUpdate", [data.path], data.pageIndex, data.context)) return;
  if (isLargeBinarySyncRisk(data.size, plugin)) {
    dump(`Skip file download for large attachment (${describeBinarySyncLimit(plugin)} limit): ${normalizedPath}`, data.size);
    notifyLargeFileSkipped(plugin, normalizedPath, data.size, $("ui.status.large_file_skipped", { path: normalizedPath }));
    plugin.recordSyncCompleted('file', data.pageIndex, data.context ?? "");
    return;
  }

  // Issue #266 / PR #292 / PR #298: 移除反转的 isInitSync 判断，从首次同步即按云预览策略跳过附件下载
  if (shouldSkipForCloudPreview(normalizedPath, plugin)) {
    dump(`Cloud Preview: Skipping file download: ${normalizedPath}`);
    plugin.recordSyncCompleted('file', data.pageIndex, data.context ?? "");
    return;
  }

  // Avoid downloading a large replacement we cannot safely install.
  // Check again at commit time because a local file can appear in flight.
  const replace = plugin.syncState?.singlePullGuard?.(data.context, normalizedPath, "file");
  if (!replace && plugin.fileHashManager?.requiresVerification?.(normalizedPath) &&
      plugin.app.vault.getFileByPath(normalizedPath)) {
    if (plugin.smartSync?.holdRepair?.(normalizedPath)) {
      plugin.recordSyncCompleted("file", data.pageIndex, data.context ?? "");
      return;
    }
    SyncLogManager.getInstance().addLog("receive", "FileDownloadConflict",
      "上次写入未核实，已保留本地附件。请备份并核对两端版本后重试。", "warning", normalizedPath);
    plugin.fileSyncTasks.failed++;
    plugin.fileSyncTasks.warned = (plugin.fileSyncTasks.warned ?? 0) + 1;
    plugin.smartSync?.retryTransfer(normalizedPath);
    plugin.recordSyncCompleted("file", data.pageIndex, data.context ?? "");
    return;
  }

  const current = fileDeliveryGuard(plugin, data.context);
  if (!current()) return;
  const slotKey = `download_${normalizedPath}`;
  const waiting = waitingDownloads.get(plugin) ?? new Set<{ path: string; deleted: boolean }>();
  waitingDownloads.set(plugin, waiting);
  const request = { path: normalizedPath, deleted: false };
  waiting.add(request);
  const acquired = await plugin.concurrencyLimiter.waitForDownload(slotKey, data.size >= LARGE_TRANSFER);
  if (!acquired) {
    waiting.delete(request);
    dump(`File download aborted (concurrency slot cancelled): ${normalizedPath}`);
    return;
  }

  try {
    if (!current()) {
      plugin.concurrencyLimiter.releaseSlot(slotKey);
      return;
    }
    // 排队等待槽位期间用户可能开启了云预览，重新校验避免下载被跳过的附件
    if (shouldSkipForCloudPreview(normalizedPath, plugin)) {
      dump(`Cloud Preview: Skipping file download (re-check after slot): ${normalizedPath}`);
      plugin.concurrencyLimiter.releaseSlot(slotKey);
      plugin.recordSyncCompleted('file', data.pageIndex, data.context ?? "");
      return;
    }

    // 下载内存缓冲控制：等待期间若连接断开或插件卸载立即退出，避免无限空等
    while (!request.deleted && currentDownloadBufferBytes > MAX_DOWNLOAD_BUFFER_BYTES) {
      if (!plugin.websocket.isConnected() || isPluginUnloading) {
        plugin.concurrencyLimiter.releaseSlot(slotKey);
        return;
      }
      await sleep(200);
    }

    if (!plugin.websocket.isConnected() || !current()) {
      plugin.concurrencyLimiter.releaseSlot(slotKey);
      return;
    }

    if (request.deleted || !plugin.settings.syncEnabled || isPathExcluded(normalizedPath, plugin)) {
      plugin.concurrencyLimiter.releaseSlot(slotKey);
      plugin.recordSyncCompleted("file", data.pageIndex, data.context ?? "");
      return;
    }

    // Verify all two-way targets. Large files are compared against the actual
    // received bytes at commit, since a matching sample cannot prove convergence.
    // Check local divergence or convergence before issuing FileChunkDownload so we
    // never waste network bandwidth or RAM downloading chunks we cannot safely install.
    // PR #315: skip local divergence rejection when recovering an interrupted download commit.
    if (!replace && plugin.syncState?.direction !== "pull" && !hasPendingDownloadCommit(plugin, normalizedPath)) {
      const existingFile = plugin.app.vault.getFileByPath(normalizedPath);
      if (existingFile instanceof TFile && existingFile.stat.size <= COMPLETE_SAMPLE_LIMIT) {
        const { mtime, size } = existingFile.stat;
        const base = plugin.fileHashManager.getPathHash(normalizedPath);
        let local: { hash: string; size: number };
        try {
          local = await hashFileWithSize(plugin.app, normalizedPath);
        } catch (e) {
          dumpError(`[FastSync] Failed to verify local attachment before download: ${normalizedPath}`, e);
          SyncLogManager.getInstance().addLog("receive", "FileDownloadConflict",
            `下载前校验本地附件失败，已保留本地文件：${formatDownloadError(e)}`, "warning", normalizedPath);
          plugin.fileSyncTasks.failed++;
          plugin.fileSyncTasks.warned = (plugin.fileSyncTasks.warned ?? 0) + 1;
          plugin.smartSync?.retryTransfer(normalizedPath);
          plugin.concurrencyLimiter.releaseSlot(slotKey);
          plugin.recordSyncCompleted("file", data.pageIndex, data.context ?? "");
          return;
        }

        if (!current() || !plugin.websocket.isConnected()) {
          plugin.concurrencyLimiter.releaseSlot(slotKey);
          return;
        }
        if (request.deleted || !plugin.settings.syncEnabled || isPathExcluded(normalizedPath, plugin)) {
          plugin.concurrencyLimiter.releaseSlot(slotKey);
          plugin.recordSyncCompleted("file", data.pageIndex, data.context ?? "");
          return;
        }

        const currentFile = plugin.app.vault.getFileByPath(normalizedPath);
        const metadataStable = currentFile === existingFile &&
          currentFile.stat.mtime === mtime && currentFile.stat.size === size;
        const zeroStatStable = metadataStable && size === 0 && local.size > 0;
        const statStable = metadataStable && (local.size === size || zeroStatStable);

        const matchesIncoming = statStable &&
          Boolean(data.contentHash) &&
          local.hash === data.contentHash &&
          (!(data.size > 0) || local.size === data.size);

        if (matchesIncoming) {
          const effectiveMtime = existingFile.stat.mtime || data.mtime || 0;
          const effectiveSize = local.size || existingFile.stat.size || data.size || 0;
          const pendingUpload = plugin.syncState?.pendingFileSendSnapshots?.get(normalizedPath);
          const hadLiveUpload = !!pendingUpload && !pendingUpload.context;
          retirePendingFileDeleteAck(plugin, normalizedPath);
          plugin.fileHashManager.setFileHash(normalizedPath, data.contentHash, effectiveMtime, effectiveSize);
          plugin.lastSyncMtime?.set(normalizedPath, effectiveMtime);
          applyOrInvalidateRevision(plugin, "file", normalizedPath, data.revision);
          if (pendingUpload) retireFileUploadSnapshot(plugin, normalizedPath);
          plugin.pendingUploadHashes?.delete(normalizedPath);
          plugin.localStorageManager?.savePending?.('pendingUploadHashes', plugin.pendingUploadHashes);
          if (hadLiveUpload) {
            // The matching server copy retires the live upload snapshot; release
            // its own concurrency slot and ACK watchdog too, never only download_*.
            const activeUpload = activeUploadsMap.get(normalizedPath);
            if (activeUpload) cancelUpload(activeUpload);
            clearFileAckWatchdog(plugin, normalizedPath, true);
            plugin.concurrencyLimiter.releaseSlot(normalizedPath);
          }
          plugin.websocket?.confirmApplied?.(data.receipt);
          dump(`[FastSync] Attachment already matches server hash, skipping download: ${normalizedPath}`);
          plugin.concurrencyLimiter.releaseSlot(slotKey);
          plugin.recordSyncCompleted('file', data.pageIndex, data.context ?? "");
          return;
        }

        const localDiverged = !statStable ||
          base === null ||
          local.hash !== base ||
          attachmentPending(plugin, normalizedPath);

        if (localDiverged && !(statStable && attachmentLatest(plugin, normalizedPath, mtime, data.mtime))) {
          dump(`[FastSync] Skip attachment download, local unsynced edit detected: ${normalizedPath}`);
          applyOrInvalidateRevision(plugin, "file", normalizedPath, data.revision);
          SyncLogManager.getInstance().addLog("receive", "FileDownloadConflict",
            `本地附件有未核实的变化，跳过下载并保留本地文件：${normalizedPath}`, "warning", normalizedPath);
          plugin.fileSyncTasks.failed++;
          plugin.fileSyncTasks.warned = (plugin.fileSyncTasks.warned ?? 0) + 1;
          plugin.smartSync?.retryTransfer(normalizedPath);
          plugin.concurrencyLimiter.releaseSlot(slotKey);
          plugin.recordSyncCompleted('file', data.pageIndex, data.context ?? "");
          return;
        }
      }
    }

    dump(`Receive file sync update(download): `, normalizedPath);
    const localSnapshot = captureLocalFileSnapshot(plugin, normalizedPath);
    const tempKey = `temp_${normalizedPath}`;
    const tempSession: FileDownloadSession = {
      receipt: data.receipt,
      path: normalizedPath,
      contentHash: data.contentHash,
      ctime: data.ctime,
      mtime: data.mtime,
      lastTime: data.lastTime,
      revision: data.revision,
      sessionId: "",
      totalChunks: 0,
      size: data.size,
      pageIndex: data.pageIndex,
      context: data.context,
      initialSlotKey: slotKey,
      ...createDownloadStorage(plugin, `init_${data.pathHash}`, data.size),
    };
    sessionRuntimeMap.set(tempSession, {
      lastActivityAt: Date.now(),
      completing: false,
      localSnapshot,
    });
    plugin.fileDownloadSessions.set(tempKey, tempSession);
    ensureLiveDownloadStallWatchdog(plugin);
    plugin.smartSync?.checkpointDownloads();
    plugin.progressTracker.touchActivity();

    const requestData = {
      vault: plugin.settings.vault,
      path: normalizedPath,
      pathHash: data.pathHash,
    };
    plugin.totalFilesToDownload++;
    const sent = await plugin.websocket.SendMessage("FileChunkDownload", requestData);
    if (sessionRuntimeMap.get(tempSession)?.revoked) return;
    if (!sent) {
      plugin.fileDownloadSessions.delete(tempKey);
      stopLiveDownloadStallWatchdogIfEmpty(plugin);
      plugin.totalFilesToDownload = Math.max(0, plugin.totalFilesToDownload - 1);
      plugin.concurrencyLimiter.releaseSlot(slotKey);
      plugin.smartSync?.retryTransfer(normalizedPath);
      plugin.fileSyncTasks.failed++;
      plugin.recordSyncCompleted('file', data.pageIndex, data.context ?? "");
      return;
    }
    // The download actually supersedes a pending delete reservation.
    retirePendingFileDeleteAck(plugin, normalizedPath);
  } catch (e) {
    if (request.deleted) return;
    plugin.smartSync?.retryTransfer(normalizedPath);
    plugin.fileDownloadSessions.delete(`temp_${normalizedPath}`);
    stopLiveDownloadStallWatchdogIfEmpty(plugin);
    plugin.concurrencyLimiter.releaseSlot(slotKey);
    throw e;
  } finally {
    waiting.delete(request);
  }
};

// 编码变体删除前的服务端规范路径查询超时时间（毫秒） / Timeout (ms) for canonical path lookup before a variant delete
const VARIANT_DELETE_LOOKUP_TIMEOUT_MS = 5000;
type VariantDeleteVerdict = "delete" | "keep" | "fail_closed";

// /file/info includes tombstones without a deletion flag. Only an exhaustive
// search of the non-recycled list can establish absence on legacy servers.
// 旧版详情接口不区分墓碑。仅在完整核对非回收站列表后才允许删除。
async function legacyVariantDelete(plugin: FastSync, path: string, signal?: AbortSignal): Promise<VariantDeleteVerdict> {
  const api = plugin.api ?? new HttpApiService(plugin);
  const current = fileDeliveryGuard(plugin);
  const seen = new Set<string>();
  let expected: number | undefined;
  let pageSize = 50;
  for (let page = 1; page <= 100; page++) {
    if (signal?.aborted || !current()) return "fail_closed";
    const { list, pager } = await api.getFileList(page, pageSize, false, path, signal);
    if (signal?.aborted || !current() || !pager || pager.page !== page ||
        !Number.isSafeInteger(pager.pageSize) || pager.pageSize < 1 || pager.pageSize > pageSize ||
        (page > 1 && pager.pageSize !== pageSize) ||
        !Number.isSafeInteger(pager.totalRows) || pager.totalRows < 0 ||
        (expected !== undefined && pager.totalRows !== expected)) return "fail_closed";
    expected = pager.totalRows;
    pageSize = pager.pageSize;
    if (pager.totalPages !== undefined && pager.totalPages !== Math.ceil(expected / pageSize)) return "fail_closed";
    // Go may encode its empty slice as null. A missing list is never proof of absence.
    if (list === null && expected === 0) return "delete";
    if (!Array.isArray(list) || list.length !== Math.min(pageSize, expected - seen.size)) return "fail_closed";
    for (const item of list) {
      if (!item || typeof item.path !== "string" || !item.path || seen.has(item.path)) return "fail_closed";
      if (item.path === path) return "keep";
      seen.add(item.path);
    }
    if (seen.size === expected) return "delete";
  }
  return "fail_closed";
}

export async function verifyAttachmentDeleteRetry(plugin: FastSync, file: TFile) {
  if (plugin.fileHashManager.requiresVerification?.(file.path)) throw Error($("ui.recovery.deleteProtected"));
  await verifyAttachmentTarget(plugin, file);
}

export async function checkCanonicalAttachment(plugin: FastSync, path: string): Promise<VariantDeleteVerdict> {
  return verifyVariantDelete(plugin, path, path, true);
}

const verifyVariantDelete = async (
  plugin: FastSync,
  rawPath: string,
  normalizedPath: string,
  recheck = false,
): Promise<VariantDeleteVerdict> => {
  if (!recheck && (rawPath === normalizedPath || rawPath.normalize("NFC") === rawPath)) {
    return "delete";
  }

  if (supportsResourceHeads(plugin)) {
    const variantPath = rawPath.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
    try {
      const heads = await hydrateResourceHeads(
        plugin,
        "file",
        recheck ? [normalizedPath] : [normalizedPath, variantPath],
        VARIANT_DELETE_LOOKUP_TIMEOUT_MS,
      );
      const canonicalHead = heads.get(normalizedPath);
      if (!canonicalHead) {
        dump(`[VariantDelete] ResourceHeads lookup returned no canonical entry (fail-closed): ${normalizedPath}`);
        return "fail_closed";
      }
      if (canonicalHead.exists && !canonicalHead.deleted) {
        return "keep";
      }
      return "delete";
    } catch (e) {
      dumpError(`[VariantDelete] ResourceHeads lookup failed (fail-closed): ${normalizedPath}`, e);
      return "fail_closed";
    }
  }

  const controller = typeof AbortController !== "undefined" ? new AbortController() : undefined;
  const timeoutId = controller
    ? window.setTimeout(() => controller.abort(), VARIANT_DELETE_LOOKUP_TIMEOUT_MS)
    : undefined;
  try {
    return await legacyVariantDelete(plugin, normalizedPath, controller?.signal);
  } catch (e) {
    dump("[VariantDelete] Incomplete live file list, preserving local file: " + normalizedPath, e);
    return "fail_closed";
  } finally {
    if (timeoutId !== undefined) window.clearTimeout(timeoutId);
  }
};

/**
 * 接收服务端文件删除通知
 * PR #292 / #298: 不因云预览跳过服务端删除，确保本地仍存在的附件能正确响应远端删除
 */
export const receiveFileSyncDelete = async function (data: ReceivePathMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const normalizedPath = normalizePath(data.path);

  if (isPathExcluded(normalizedPath, plugin)) {
    plugin.recordSyncCompleted('file', data.pageIndex, data.context ?? "");
    return;
  }
  if (skipNotePathAttachmentMessage(plugin, "FileDelete", [data.path], data.pageIndex, data.context)) return;

  const current = fileDeliveryGuard(plugin, data.context);
  if (!current()) return;
  dump(`Receive file delete: `, normalizedPath);

  // PR #316 + #315: NFD/NFC variant delete check outside the path lock before revoking active downloads or deleting.
  const hasLocalOrActiveDownload =
    plugin.app.vault.getFileByPath(normalizedPath) instanceof TFile ||
    hasPendingDownloadCommit(plugin, normalizedPath) ||
    Array.from(plugin.fileDownloadSessions.values()).some((s) => s.path === normalizedPath);
  if (hasLocalOrActiveDownload && data.path !== normalizedPath && data.path.normalize("NFC") !== data.path) {
    const verdict = await verifyVariantDelete(plugin, data.path, normalizedPath);
    if (!current()) return;
    if (verdict === "keep") {
      SyncLogManager.getInstance().addLog(
        "receive",
        "FileDeleteVariantSkipped",
        $("ui.log.file_delete_variant_skipped"),
        "success",
        normalizedPath,
        plugin.settings.vault,
      );
      if (!data.context && !plugin.syncState.activeSyncContext && data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))) {
        plugin.localStorageManager.setMetadata("lastFileSyncTime", data.lastTime);
      }
      plugin.recordSyncCompleted("file", data.pageIndex, data.context ?? "");
      return;
    }
    if (verdict === "fail_closed") {
      SyncLogManager.getInstance().addLog(
        "receive",
        "FileDeleteVariantCheckFailed",
        $("ui.log.file_delete_variant_check_failed"),
        "error",
        normalizedPath,
        plugin.settings.vault,
      );
      plugin.smartSync?.retryTransfer?.(normalizedPath);
      plugin.fileSyncTasks.failed++;
      plugin.recordSyncCompleted("file", data.pageIndex, data.context ?? "");
      return;
    }
  }

  for (const request of waitingDownloads.get(plugin) ?? []) {
    if (request.path === normalizedPath) request.deleted = true;
  }
  // Revoke synchronously, before waiting on disk or the path lock. Never sweep a later recreation.
  const cancelled: Promise<void>[] = [];
  for (const [key, session] of plugin.fileDownloadSessions) {
    if (session.path !== normalizedPath) continue;
    plugin.fileDownloadSessions.delete(key);
    const rt = sessionRuntimeMap.get(session);
    forgetDownload(plugin, session.sessionId);
    if (rt?.revoked) continue;
    if (rt) { rt.revoked = true; rt.completing = true; }
    cancelled.push(cleanupFileDownloadSession(plugin, session).finally(() =>
      plugin.concurrencyLimiter.releaseSlot(session.initialSlotKey || `download_${normalizedPath}`)));
  }
  if (cancelled.length) plugin.smartSync?.checkpointDownloads();
  stopLiveDownloadStallWatchdogIfEmpty(plugin);

  await plugin.lockManager.withLock(normalizedPath, async () => {
    if (!current()) return;
    const file = plugin.app.vault.getFileByPath(normalizedPath);
    if (file instanceof TFile) {
      if (blockAliasedRemoteMutation(plugin, file, data.path, "FileDelete")) return;
      const hadPendingDownload = hasPendingDownloadCommit(plugin, normalizedPath);
      if (!hadPendingDownload && plugin.fileHashManager?.requiresVerification?.(normalizedPath)) {
        if (plugin.smartSync?.holdRepair?.(normalizedPath)) return;
        throw new Error("附件尚未核对，已阻止远端删除：" + normalizedPath);
      }
      if (!hadPendingDownload) {
        await verifyAttachmentTarget(plugin, file);
      }
      if (!current()) return;
      plugin.addIgnoredFile(normalizedPath);
      plugin.lastSyncPathDeleted.add(normalizedPath);
      try {
        await trashVaultItem(plugin.app, file);
        if (typeof plugin.app.vault.adapter?.exists === "function" && await plugin.app.vault.adapter.exists(normalizedPath)) {
          throw new Error("Attachment still exists after trash");
        }
        if (!current()) return;
        if (data.context && data.context === plugin.syncState.activeSyncContext && plugin.syncState.appliedFile) {
          plugin.syncState.appliedFile.delete++;
        }
        const deleteClient = (data as ReceivePathMessage & { clientName?: string }).clientName;
        SyncLogManager.getInstance().addLog("receive", "FileSyncDelete", undefined, "success", normalizedPath, plugin.settings.vault, {
          skipPersist: true,
          ...(deleteClient ? { clientName: deleteClient } : {}),
        });
        clearDownloadCommit(plugin, normalizedPath);
        recordTombstoneOrInvalidate(plugin, "file", normalizedPath, data.lastTime);
        plugin.fileHashManager.removeFileHash(normalizedPath);
        plugin.lastSyncMtime.delete(normalizedPath);
        plugin.smartSync?.ackStructural?.(normalizedPath);
      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedPath);
          plugin.lastSyncPathDeleted.delete(normalizedPath);
        }, 500);
      }
    } else {
      if (data.context && data.context === plugin.syncState.activeSyncContext && !plugin.app.vault.getAbstractFileByPath?.(normalizedPath)) {
        plugin.syncState.alreadyAbsentDeletes = (plugin.syncState.alreadyAbsentDeletes ?? 0) + 1;
      }
      clearDownloadCommit(plugin, normalizedPath);
      recordTombstoneOrInvalidate(plugin, "file", normalizedPath, data.lastTime);
      plugin.fileHashManager.removeFileHash(normalizedPath);
      plugin.lastSyncMtime.delete(normalizedPath);
      plugin.smartSync?.ackStructural?.(normalizedPath);
    }
  }, { maxRetries: 5, retryInterval: 100 }).catch(e => {
    if (!current()) return;
    dumpError(`[FastSync] Failed to receiveFileSyncDelete: ${normalizedPath}`, e);
    // Only a failed local application of a remote delete may be retried locally.
    // A server rejection (e.g. 459) can have the same action and direction.
    const code = (e as {code?: unknown})?.code;
    const reason = e instanceof Error ? e.message : String(e);
    const message = typeof code === "string" && !reason.includes(code) ? code + " · " + reason : reason;
    SyncLogManager.getInstance().addLog('receive', 'FileDelete', message, 'error', normalizedPath, plugin.settings.vault, {cause:"local_delete"});
    notifySyncFailureOnce?.(plugin, data.path, message);
    plugin.smartSync?.retryTransfer(normalizedPath);
    plugin.fileSyncTasks.failed++;
  });

  await Promise.all(cancelled);
  if (current()) plugin.recordSyncCompleted('file', data.pageIndex, data.context ?? "");
};

/**
 * 接收服务端文件元数据(mtime)更新通知
 * PR #292 / #298: 不因云预览跳过 mtime 更新，确保本地已存在附件能正确同步时间戳
 */
export const receiveFileSyncMtime = async function (data: ReceiveMtimeMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const normalizedPath = normalizePath(data.path);
  const current = fileDeliveryGuard(plugin, data.context);
  if (!current()) return;
  if (!isPathExcluded(normalizedPath, plugin) && skipNotePathAttachmentMessage(plugin, "FileMtime", [data.path], data.pageIndex, data.context)) {
    return;
  }

  const state = plugin.syncState;
  const path = normalizedPath;
  const paged = !!data.context || data.pageIndex !== undefined;
  const snapshot = state.pendingFileSendSnapshots.get(path);
  const pushing = state.pendingFilePushPaths.has(path) || state.pendingFilePushPageIndex.has(path);
  // Inventory timestamps are not ACKs for a simultaneous live edit.
  const owns = !!snapshot && (snapshot.context
    ? snapshot.context === (data.context || state.activeSyncContext) && pushing
    : !paged && !snapshot.sessionId);
  try {
    if (!current() || (snapshot && !owns) || isPathExcluded(path, plugin) || plugin.smartSync?.holdRepair?.(path)) return;
    await plugin.lockManager.withLock(path, async () => {
      const file = plugin.app.vault.getFileByPath(path);
      if (!file || !current() || state.conflictedPaths.has(path) || hasPendingDownloadCommit(plugin, path)) return;
      // PR #315 (6a72538): On mobile, modifyBinary for >= 5 MiB truncates then appends; skip full-file mtime rewrite.
      if (isLargeBinarySyncRisk(file.stat.size, plugin) || (Platform.isMobile && file.stat.size >= STREAM_COMMIT_MIN_BYTES)) {
        dump(`Skip binary mtime rewrite for large attachment: ${path}`, file.stat.size);
        plugin.lastSyncMtime.set(path, data.mtime);
        return;
      }
      const {mtime, size} = file.stat;
      const baseline = plugin.fileHashManager.getPathHash(path);
      const pending = plugin.pendingUploadHashes.get(path);
      const expected = snapshot?.hash ?? baseline;
      const stable = () => current() && state.pendingFileSendSnapshots.get(path) === snapshot &&
        pending === plugin.pendingUploadHashes.get(path) && baseline === plugin.fileHashManager.getPathHash(path) &&
        !state.conflictedPaths.has(path) && !plugin.fileHashManager.requiresVerification?.(path) &&
        plugin.app.vault.getFileByPath(path) === file && file.stat.mtime === mtime && file.stat.size === size &&
        (!snapshot || (!snapshot.dirty && snapshot.mtime === mtime && (!size || snapshot.size === size)));
      if (!expected || !stable() || (pending !== undefined && (!snapshot || pending !== expected))) {
        if (current()) plugin.smartSync?.retryTransfer(path);
        return;
      }
      const content = await plugin.app.vault.readBinary(file);
      const digest = content.byteLength > COMPLETE_SAMPLE_LIMIT ? await attachmentDigest(content) : undefined;
      const confirmed = (snapshot && uploadDigests.get(snapshot)) ??
        (expected === baseline ? plugin.fileHashManager.getConfirmedDigest?.(path) : undefined);
      if ((content.byteLength > COMPLETE_SAMPLE_LIMIT && (!digest || digest !== confirmed)) ||
          await hashArrayBuffer(content, expected) !== expected || !stable()) {
        if (current()) plugin.smartSync?.retryTransfer(path);
        return;
      }
      plugin.addIgnoredFile(path);
      try {
        await plugin.app.vault.modifyBinary(file, content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) });
        if (!current() || state.pendingFileSendSnapshots.get(path) !== snapshot || snapshot?.dirty ||
            state.conflictedPaths.has(path) || file.path !== path || file.stat.size !== content.byteLength) return;
        plugin.lastSyncMtime.set(path, data.mtime);
        plugin.fileHashManager.setFileHash(path, expected, data.mtime, content.byteLength, digest);
        applyOrInvalidateRevision(plugin, "file", path, data.revision);
        if (owns && plugin.pendingUploadHashes.get(path) === expected) {
          plugin.pendingUploadHashes.delete(path);
          plugin.localStorageManager.savePending("pendingUploadHashes", plugin.pendingUploadHashes);
        }
        plugin.smartSync?.ackStructural?.(path);
      } finally {
        window.setTimeout(() => plugin.removeIgnoredFile(path), 500);
      }
    }, {maxRetries:5,retryInterval:100});
  } catch (e) {
    if (!current()) return;
    dumpError("[FastSync] Failed to receiveFileSyncMtime", e);
    if (!checkAndNotifyCaseConflict(e, path, plugin, "FileMtime")) {
      const message = e instanceof Error ? e.message : String(e);
      SyncLogManager.getInstance().addLog("receive", "FileMtime", message, "error", path);
      notifySyncFailureOnce?.(plugin, data.path, message);
    }
    plugin.smartSync?.retryTransfer(path);
    if (paged || pushing) plugin.fileSyncTasks.failed++;
  } finally {
    if (current()) {
      const owner = owns && state.pendingFileSendSnapshots.get(path) === snapshot;
      if (owner) {
        state.pendingFileSendSnapshots.delete(path);
        clearFileAckWatchdog(plugin, path, true);
        plugin.concurrencyLimiter.releaseSlot(path);
      }
      const index = state.pendingFilePushPageIndex.get(path);
      if (owner && pushing) {
        state.pendingFilePushPaths.delete(path);
        state.pendingFilePushPageIndex.delete(path);
      }
      if (paged || (owner && pushing)) plugin.recordSyncCompleted("file", data.pageIndex ?? index, data.context ?? "");
    }
  }
};

/**
 * 接收服务端分片下载响应 (FileSyncChunkDownload)
 */
export const receiveFileSyncChunkDownload = async function (data: FileSyncChunkDownloadMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  if (!/^[a-zA-Z0-9_-]{36}$/.test(data.sessionId)) return;
  if (plugin.fileDownloadSessions.has(data.sessionId) || revokedDownloads.get(plugin)?.has(data.sessionId)) return;
  if (data.window && (!Number.isSafeInteger(data.chunkSize) || data.chunkSize < 65536 ||
      data.chunkSize > 4194304 || !Number.isSafeInteger(data.size) || data.size <= 0 ||
      data.totalChunks !== Math.ceil(data.size / data.chunkSize))) {
    plugin.websocket.requestChunk(data.sessionId,-1);
    return;
  }
  const normalizedPath = normalizePath(data.path);
  // 防御性校验：即使服务端直接下发分片下载，也绝不接收已排除路径
  // Defense-in-depth: never accept chunk downloads for excluded paths even if initiated directly by the server
  if (isPathExcluded(normalizedPath, plugin)) {
    if (data.window) plugin.websocket.requestChunk(data.sessionId,-1);
    const pending = plugin.fileDownloadSessions.get(`temp_${normalizedPath}`);
    if (pending) {
      await cleanupFileDownloadSession(plugin,pending);
      plugin.concurrencyLimiter.releaseSlot(pending.initialSlotKey || `download_${normalizedPath}`);
    }
    dump(`File chunk download ignored (excluded): ${normalizedPath}`);
    return;
  }
  if (normalizedPath.toLowerCase().endsWith(".md")) {
    if (data.window) plugin.websocket.requestChunk(data.sessionId, -1);
    const pending = plugin.fileDownloadSessions.get(`temp_${normalizedPath}`);
    if (pending) {
      await cleanupFileDownloadSession(plugin, pending);
      plugin.concurrencyLimiter.releaseSlot(pending.initialSlotKey || `download_${normalizedPath}`);
    }
    skipNotePathAttachmentMessage(plugin, "FileChunkDownload", [data.path], undefined, undefined, true);
    return;
  }

  dump(`Receive file chunk download: `, normalizedPath, data.sessionId, `totalChunks: ${data.totalChunks}`);

  dump(
    "文件下载",
    {
      路径: normalizedPath,
      文件大小: `${(data.size / 1024 / 1024).toFixed(2)} MB`,
      分片大小: `${(data.chunkSize / 1024).toFixed(0)} KB`,
      分片数量: data.totalChunks,
      SessionID: data.sessionId.substring(0, 8) + "...",
    }
  );

  const tempKey = `temp_${normalizedPath}`;
  const tempSession = plugin.fileDownloadSessions.get(tempKey) ?? plugin.fileDownloadSessions.get(`temp_${data.path}`) ??
    Array.from(plugin.fileDownloadSessions.values()).find(s => !s.sessionId && s.path === normalizedPath);
  const prevRt = tempSession ? sessionRuntimeMap.get(tempSession) : undefined;

  // Both legacy and windowed metadata answer FileChunkDownload. A late response
  // must not create a new session after cancellation or deletion.
  if (!tempSession) {
    forgetDownload(plugin, data.sessionId);
    if (data.window) plugin.websocket.requestChunk(data.sessionId, -1);
    return;
  }
  if (data.window && (isLargeBinarySyncRisk(data.size,plugin) ||
      shouldSkipForCloudPreview(normalizedPath,plugin))) {
    plugin.websocket.requestChunk(data.sessionId,-1);
    await failFileDownloadSession(plugin,tempSession,"Attachment no longer eligible for transfer");
    return;
  }
  // 保留已被 receiveFileSyncRename 重定向后的 tempSession.path，避免被旧 path 覆写
  const targetPath = tempSession.path || normalizedPath;
  if (plugin.syncState?.singlePull?.beforeWrite && tempSession.context &&
      (!plugin.syncState.singlePullGuard(tempSession.context, targetPath, "file") ||
       (data.contentHash && data.contentHash !== tempSession.contentHash) || data.size !== tempSession.size)) {
    if (data.window) plugin.websocket.requestChunk(data.sessionId, -1);
    await failFileDownloadSession(plugin, tempSession, $("ui.single.changed"));
    return;
  }
  const session: FileDownloadSession = {
    path: targetPath,
    receipt: targetPath === normalizedPath && data.contentHash === tempSession.contentHash ? tempSession.receipt : undefined,
    contentHash: data.contentHash ?? tempSession.contentHash,
    ctime: data.ctime,
    mtime: data.mtime,
    lastTime: tempSession.lastTime,
    revision: tempSession.revision,
    sessionId: data.sessionId,
    totalChunks: data.totalChunks,
    size: data.size,
    pageIndex: tempSession.pageIndex,
    context: tempSession.context,
    initialSlotKey: tempSession.initialSlotKey,
    ...createDownloadStorage(plugin, data.sessionId, data.size),
  };
  plugin.fileDownloadSessions.set(data.sessionId, session);
  for (const [key, pending] of plugin.fileDownloadSessions) {
    if (pending === tempSession) plugin.fileDownloadSessions.delete(key);
  }
  ensureLiveDownloadStallWatchdog(plugin);

  sessionRuntimeMap.set(session, {
    lastActivityAt: Date.now(),
    completing: false,
    localSnapshot: prevRt?.localSnapshot ?? captureLocalFileSnapshot(plugin, targetPath),
  });
  plugin.progressTracker.touchActivity();

  const rt = sessionRuntimeMap.get(session)!;
  if (data.window && !session.tempDir) {
    delete session.chunks;
    session.tempDir = getTempChunksDir(plugin, session.sessionId);
    session.downloadedChunks = new Set();
  }
  if (session.tempDir && plugin.settings.privateChunks) rt.cipher = new PrivateChunks();
  let reuse = false;
  if (data.window && session.tempDir && !rt.cipher && !plugin.syncState.direction) {
    try {
      const cache = await resumeDirectory(plugin,session,getTempChunksDir(plugin),data.chunkSize);
      if (cache) {
        session.tempDir = cache.target;
        reuse = cache.reused;
        rt.resume = true;
      }
    } catch (e) { dump("Chunk cache unavailable",e); }
  }
  if (plugin.fileDownloadSessions.get(data.sessionId) !== session) return;
  if (data.totalChunks > 0 && session.tempDir) {
    const baseDir = getTempChunksDir(plugin);
    try {
      if (!(await plugin.app.vault.adapter.exists(baseDir))) {
        await plugin.app.vault.adapter.mkdir(baseDir);
      }
      if (!(await plugin.app.vault.adapter.exists(session.tempDir))) {
        await plugin.app.vault.adapter.mkdir(session.tempDir);
      }
    } catch (e) {
      if (!(await plugin.app.vault.adapter.exists(session.tempDir))) {
        dumpError(`Temp dir creation failed for session ${session.sessionId}, will retry on first chunk`, e);
      }
    }
  }

  if (plugin.fileDownloadSessions.get(data.sessionId) !== session) return;
  if (!plugin.isSyncing) {
    plugin.totalChunksToDownload += data.totalChunks;
  }

  const isTotalChunksZero = data.totalChunks === 0;
  SyncLogManager.getInstance().addOrUpdateLog({
    id: data.sessionId,
    type: 'receive',
    action: 'FileDownload',
    path: normalizedPath,
    status: 'pending',
    progress: isTotalChunksZero ? 100 : 0
  });

  if (data.window && plugin.fileDownloadSessions.get(data.sessionId) === session) {
    const current = () => plugin.fileDownloadSessions.get(data.sessionId) === session && !rt.completing;
    rt.window = new DownloadWindow(data.size, data.chunkSize, Platform.isMobile,
      async index => {
        if (!reuse || !session.tempDir || !current()) return;
        const path = normalizePath(session.tempDir + "/" + index + ".bin");
        const info = await plugin.app.vault.adapter.stat(path);
        if (info && info.size <= data.chunkSize) return plugin.app.vault.adapter.readBinary(path);
      },
      (index, digest) => current() && plugin.websocket.requestChunk(session.sessionId,index,digest),
      e => { void failWindowDownload(plugin,session.sessionId,formatDownloadError(e)); },
      () => activeDocument.hidden || !!plugin.smartSync?.editing() || plugin.syncState.pendingNoteSendSnapshots.size > 0,
      () => plugin.fileDownloadSessions.size);
    void rt.window.pump();
  }
  if (data.totalChunks === 0) {
    const finalSession = plugin.fileDownloadSessions.get(data.sessionId);
    if (finalSession) {
      const rt = sessionRuntimeMap.get(finalSession);
      if (rt && !rt.completing) {
        rt.completing = true;
        await handleFileChunkDownloadComplete(finalSession, plugin);
      }
    }
  }
};

/**
 * 接收文件同步结束通知
 */
export const receiveFileSyncEnd = async function (data: unknown, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  dump(`Receive file sync end:`, data);

  const syncData = data as SyncEndData;
  plugin.fileSyncTasks.needUpload = syncData.needUploadCount || 0;
  plugin.fileSyncTasks.needModify = syncData.needModifyCount || 0;
  plugin.fileSyncTasks.needSyncMtime = syncData.needSyncMtimeCount || 0;
  plugin.fileSyncTasks.needDelete = syncData.needDeleteCount || 0;

  plugin.syncTypeCompleteCount++;
};

/**
 * 检查并上传附件 (用于开启云预览后的首次同步后)
 */
export const checkAndUploadAttachments = async function (plugin: FastSync) {
  if (!plugin.settings.cloudPreviewEnabled || plugin.settings.readonlySyncEnabled) return;

  const apiService = new HttpApiService(plugin);
  const files = plugin.app.vault.getFiles();

  dump(`Cloud Preview: Start checking ${files.length} files for server status...`);

  let checkedCount = 0;
  let uploadCount = 0;

  for (const file of files) {
    if (isPluginUnloading) break;
    if (file.extension.toLowerCase() === "md") continue;
    if (isPathExcluded(file.path, plugin)) continue;

    checkedCount++;
    try {
      const res = await apiService.getFileInfo(file.path);

      if (!res) {
        dump(`Cloud Preview: File missing on server, starting upload: ${file.path}`);
        if (await fileModify(file, plugin, false, "force")) uploadCount++;
      }
    } catch (e) {
      dump(`Cloud Preview: Failed to check file status for ${file.path}`, e);
    }

    if (checkedCount % 10 === 0) {
      await sleep(50);
    }
  }

  dump(`Cloud Preview: Check complete. Total attachment files: ${checkedCount}, Uploaded: ${uploadCount}`);
};

/**
 * 处理接收到的二进制文件分片（按 sessionId 串行化处理，避免并发竞态与重复组装）
 */
export const handleFileChunkDownload = async function (buf: ArrayBuffer | Blob, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false || isPluginUnloading) return;

  const binaryData = buf instanceof Blob ? await buf.arrayBuffer() : buf;
  if (binaryData.byteLength < 40 || isPluginUnloading) {
    dump(`File chunk download dropped: invalid payload length ${binaryData.byteLength}`);
    return;
  }

  const sessionIdBytes = new Uint8Array(binaryData, 0, 36);
  const sessionId = new TextDecoder().decode(sessionIdBytes);
  if (revokedDownloads.get(plugin)?.has(sessionId)) return;
  const chunkIndexBytes = new Uint8Array(binaryData, 36, 4);
  const view = new DataView(chunkIndexBytes.buffer, chunkIndexBytes.byteOffset, 4);
  const chunkIndex = view.getUint32(0, false);
  const chunkData = binaryData.slice(40);

  const prev = chunkProcessingChains.get(sessionId) ?? Promise.resolve();
  const next = prev.then(async () => {
    await processDownloadedChunk(sessionId, chunkIndex, chunkData, plugin);
  }).catch((e) => {
    dumpError(`Unexpected error in chunk chain for session ${sessionId}:`, e);
  }).finally(() => {
    if (chunkProcessingChains.get(sessionId) === next) {
      chunkProcessingChains.delete(sessionId);
    }
  });
  chunkProcessingChains.set(sessionId, next);
  await next;
};

async function processDownloadedChunk(sessionId: string, chunkIndex: number, chunkData: ArrayBuffer, plugin: FastSync): Promise<void> {
  if (plugin.settings.syncEnabled == false || isPluginUnloading) return;

  const session = plugin.fileDownloadSessions.get(sessionId);
  if (!session) {
    if (revokedDownloads.get(plugin)?.has(sessionId)) return;
    const message = `File download chunk dropped: session not found (${sessionId}), chunk ${chunkIndex}`;
    dumpError(message);
    SyncLogManager.getInstance().addOrUpdateLog({
      id: sessionId,
      type: 'receive',
      action: 'FileDownload',
      status: 'error',
      progress: 0,
      message
    });
    return;
  }

  const rt = sessionRuntimeMap.get(session);
  if (rt?.completing) {
    dump(`File chunk ${chunkIndex} ignored for completing session ${sessionId}`);
    return;
  }
  // 重发分片不得覆盖已提交的数据或延长停滞时间。
  // A replay must neither overwrite a committed chunk nor renew the stall deadline.
  if (session.downloadedChunks?.has(chunkIndex) || session.chunks?.has(chunkIndex)) return;

  try {
    if (chunkIndex >= session.totalChunks) {
      if (rt) rt.completing = true;
      await failFileDownloadSession(plugin, session, `Invalid chunk index ${chunkIndex}, total chunks ${session.totalChunks}`);
      return;
    }

    const start = performance.now();
    const reused = !!rt?.window && !chunkData.byteLength;
    if (rt?.window) chunkData = rt.window.resolve(chunkIndex,chunkData);
    let isNewChunk = false;

    if (session.tempDir) {
      try {
        if (!(await plugin.app.vault.adapter.exists(session.tempDir))) {
          const baseDir = getTempChunksDir(plugin);
          try {
            if (!(await plugin.app.vault.adapter.exists(baseDir))) {
              await plugin.app.vault.adapter.mkdir(baseDir);
            }
            await plugin.app.vault.adapter.mkdir(session.tempDir);
          } catch (mkdirErr) {
            if (!(await plugin.app.vault.adapter.exists(session.tempDir))) {
              throw mkdirErr;
            }
          }
        }
        const chunkPath = normalizePath(`${session.tempDir}/${chunkIndex}.bin`);
        isNewChunk = !session.downloadedChunks?.has(chunkIndex);
        if (!reused) {
          const bytes = rt?.cipher ? await rt.cipher.seal(chunkIndex,chunkData) : chunkData;
          if (plugin.fileDownloadSessions.get(sessionId) !== session) return;
          await plugin.app.vault.adapter.writeBinary(chunkPath, bytes);
        }
        session.downloadedChunks?.add(chunkIndex);
      } catch (e) {
        if (!rt?.cipher && !rt?.window && session.size <= MAX_DOWNLOAD_BUFFER_BYTES) {
          dumpError(`File chunk temp write failed, fallback to memory: ${session.path} chunk ${chunkIndex}`, e);
          isNewChunk = await fallbackFileDownloadSessionToMemory(plugin, session, chunkIndex, chunkData);
        } else {
          if (rt) rt.completing = true;
          await failFileDownloadSession(plugin, session, `Failed to write temp chunk ${chunkIndex}: ${formatDownloadError(e)}`);
          return;
        }
      }
    } else {
      isNewChunk = storeMemoryChunk(session, chunkIndex, chunkData);
    }

    if (plugin.fileDownloadSessions.get(sessionId) !== session) return;
    rt?.window?.committed(chunkIndex,performance.now()-start,reused);
    if (isNewChunk) {
      if (rt) rt.lastActivityAt = Date.now();
      plugin.progressTracker.touchActivity();
      plugin.downloadedChunksCount++;
    }

    const completedCount = getCompletedDownloadChunks(session);
    SyncLogManager.getInstance().addOrUpdateLog({
      id: sessionId,
      type: 'receive',
      action: 'FileDownload',
      path: session.path,
      status: 'pending',
      progress: session.totalChunks === 0 ? 100 : Math.floor((completedCount / session.totalChunks) * 100)
    });

    if (completedCount === session.totalChunks) {
      if (rt) {
        if (rt.completing) return;
        rt.completing = true;
      }
      await handleFileChunkDownloadComplete(session, plugin);
    }
  } catch (e) {
    if (rt?.revoked) return;
    if (rt) rt.completing = true;
    await failFileDownloadSession(plugin, session, `Failed to receive chunk ${chunkIndex}: ${formatDownloadError(e)}`);
  }
}

/**
 * 接收服务端文件重命名通知
 */
export const receiveFileSyncRename = async function (data: { oldPath: string; path: string; mtime?: number; ctime?: number; contentHash?: string; lastTime?: number; revision?: string; size?: number; pathHash?: string; pageIndex?: number; context?: string }, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const normalizedOldPath = normalizePath(data.oldPath);
  const normalizedNewPath = normalizePath(data.path);

  if (isPathExcluded(normalizedNewPath, plugin) || isPathExcluded(normalizedOldPath, plugin)) {
    clearDownloadCommit(plugin, normalizedOldPath);
    plugin.recordSyncCompleted('file', data.pageIndex, data.context ?? "");
    return;
  }
  if (skipNotePathAttachmentMessage(plugin, "FileRename", [data.oldPath, data.path], data.pageIndex, data.context)) return;

  const commitPatch: Partial<DownloadCommitMeta> = {
    ...(data.size !== undefined && { size: data.size }),
    ...(data.mtime !== undefined && { mtime: data.mtime }),
    ...(data.ctime !== undefined && { ctime: data.ctime }),
    ...(data.contentHash && { contentHash: data.contentHash }),
  };

  if ((plugin.app.vault.getFileByPath(normalizedOldPath) && plugin.smartSync?.holdRepair?.(normalizedOldPath)) ||
      (plugin.app.vault.getFileByPath(normalizedNewPath) && plugin.smartSync?.holdRepair?.(normalizedNewPath))) {
    plugin.recordSyncCompleted("file", data.pageIndex, data.context ?? "");
    return;
  }
  if (normalizedOldPath === normalizedNewPath) {
    dump(`Receive file rename skipped (same path): ${normalizedNewPath}`);
    plugin.recordSyncCompleted('file', data.pageIndex, data.context ?? "");
    return;
  }

  const current = fileDeliveryGuard(plugin, data.context);
  if (!current()) return;
  dump(`Receive file rename:`, normalizedOldPath, "->", normalizedNewPath);

  let downloadingSession: FileDownloadSession | undefined;
  for (const sess of plugin.fileDownloadSessions.values()) {
    if (normalizePath(sess.path) === normalizedOldPath) {
      downloadingSession = sess;
      break;
    }
  }

  if (downloadingSession && assemblies.has(downloadingSession)) {
    await assemblies.get(downloadingSession);
    if (!current()) return;
    downloadingSession = undefined;
  }
  if (downloadingSession) {
    dump(`Redirecting active file download session: ${downloadingSession.path} -> ${normalizedNewPath}`);
    moveDownloadCommit(plugin, normalizedOldPath, normalizedNewPath, commitPatch);
    downloadingSession.path = normalizedNewPath;
    downloadingSession.revision = data.revision;
    recordTombstoneOrInvalidate(plugin, "file", normalizedOldPath, data.lastTime);
    if (data.contentHash) {
      downloadingSession.contentHash = data.contentHash;
    }
    const rt = sessionRuntimeMap.get(downloadingSession);
    if (rt) {
      rt.localSnapshot = captureLocalFileSnapshot(plugin, normalizedNewPath);
    }
    plugin.recordSyncCompleted('file', data.pageIndex, data.context ?? "");
    return;
  }

  const runRename = async () => {
    if (!current()) return;
    const file = plugin.app.vault.getFileByPath(normalizedOldPath);
    if (file instanceof TFile) {
      if (blockAliasedRemoteMutation(plugin, file, data.oldPath, "FileRename")) return;
      if (blockAliasedRemoteMutation(plugin, plugin.app.vault.getFileByPath(normalizedNewPath), data.path, "FileRename")) return;
      if (plugin.syncState.conflictedPaths.has(normalizedOldPath) ||
          plugin.syncState.conflictedPaths.has(normalizedNewPath)) {
        throw new Error(`附件存在未解决冲突，已保留原路径并跳过重命名：${normalizedOldPath} -> ${normalizedNewPath}`);
      }
      if (plugin.syncState.pendingFileSendSnapshots.has(normalizedOldPath) ||
          plugin.syncState.pendingFileSendSnapshots.has(normalizedNewPath) ||
          activeUploadsMap.has(normalizedOldPath) ||
          activeUploadsMap.has(normalizedNewPath)) {
        throw new Error(`附件正在上传中，已保留原路径并跳过重命名：${normalizedOldPath} -> ${normalizedNewPath}`);
      }

      const oldHasPendingDownload = hasPendingDownloadCommit(plugin, normalizedOldPath);
      const oldHasPending = oldHasPendingDownload || plugin.pendingUploadHashes.has(normalizedOldPath) ||
        Boolean(plugin.fileHashManager?.requiresVerification?.(normalizedOldPath));
      const oldPendingHash = plugin.pendingUploadHashes.get(normalizedOldPath);
      const oldLastSyncMtime = plugin.lastSyncMtime.get(normalizedOldPath);
      const isLargeSource = isLargeBinarySyncRisk(file.stat.size, plugin);
      const sourceMtime = file.stat.mtime;
      const sourceSize = file.stat.size;
      let sourceLocalHash: string | null = null;
      const confirmed = plugin.fileHashManager.getConfirmedDigest?.(normalizedOldPath);
      if (!isLargeSource && !oldHasPendingDownload) {
        if (sourceSize > COMPLETE_SAMPLE_LIMIT) {
          if (confirmed && confirmed === await attachmentDigest(await plugin.app.vault.readBinary(file))) {
            sourceLocalHash = plugin.fileHashManager.getPathHash(normalizedOldPath);
          }
        } else {
          sourceLocalHash = await hashFileAsync(plugin.app, normalizedOldPath);
        }
        if (!current()) return;
        if (plugin.app.vault.getFileByPath(normalizedOldPath) !== file ||
            file.stat.mtime !== sourceMtime ||
            file.stat.size !== sourceSize) {
          throw new Error(`重命名核对期间附件发生变化，已保留原路径：${normalizedOldPath}`);
        }
      }
      const sourceMatchesRemote = Boolean(
        !isLargeSource &&
        data.contentHash &&
        sourceLocalHash === data.contentHash &&
        !oldHasPending
      );

      plugin.addIgnoredFile(normalizedNewPath);
      plugin.addIgnoredFile(normalizedOldPath);
      plugin.lastSyncPathRenamed.add(normalizedNewPath);

      try {
        const targetFile = plugin.app.vault.getFileByPath(normalizedNewPath);
        if (targetFile && targetFile !== file) {
          if (plugin.fileHashManager?.requiresVerification?.(normalizedNewPath)) {
            throw new Error("目标附件尚未核对，已阻止重命名覆盖：" + normalizedNewPath);
          }
          await verifyAttachmentTarget(plugin, targetFile);
          if (!current()) return;
          if (plugin.app.vault.getFileByPath(normalizedOldPath) !== file ||
              file.stat.mtime !== sourceMtime || file.stat.size !== sourceSize) {
            throw new Error("附件源文件发生变化，已保留重命名目标：" + normalizedNewPath);
          }
          await trashVaultItem(plugin.app, targetFile);
        }

        await ensureParentFolder(plugin, normalizedNewPath);
        if (!current()) return;
        if (plugin.app.vault.getFileByPath(normalizedOldPath) !== file ||
            file.stat.mtime !== sourceMtime ||
            file.stat.size !== sourceSize) {
          throw new Error(`重命名核对期间附件发生变化，已保留原路径：${normalizedOldPath}`);
        }
        await plugin.app.vault.rename(file, normalizedNewPath);
        // PR #315 (beef4a1): migrate pending download commit marker from oldPath; otherwise clear any stale marker at newPath.
        const hadPendingOld = moveDownloadCommit(plugin, normalizedOldPath, normalizedNewPath, commitPatch);
        if (!hadPendingOld) {
          clearDownloadCommit(plugin, normalizedNewPath);
        }

        // 禁止为了修改时间戳而读取并重写二进制附件内容，防止覆盖并发写入。
        const renamedFile = plugin.app.vault.getFileByPath(normalizedNewPath);
        plugin.fileHashManager.removeFileHash(normalizedOldPath);
        dropPendingFileDeleteReservation(plugin, normalizedOldPath, { markRetired: true, releaseSlot: true });
        plugin.lastSyncMtime.delete(normalizedOldPath);

        if (!hadPendingOld && sourceMatchesRemote && data.contentHash) {
          plugin.pendingUploadHashes.delete(normalizedOldPath);
          plugin.pendingUploadHashes.delete(normalizedNewPath);
          plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);
          const nextMtime = renamedFile instanceof TFile ? renamedFile.stat.mtime : 0;
          const nextSize = renamedFile instanceof TFile ? renamedFile.stat.size : 0;
          plugin.fileHashManager.setFileHash(normalizedNewPath, data.contentHash, nextMtime, nextSize, confirmed);
          moveCachedRevision(plugin, "file", normalizedOldPath, normalizedNewPath, data.revision, data.lastTime);
          if (nextMtime > 0) plugin.lastSyncMtime.set(normalizedNewPath, nextMtime);
          plugin.smartSync?.ackStructural?.(normalizedOldPath, normalizedNewPath);
        } else {
          // 未经核实（如大文件、残缺中断下载或本地有未上传改动）绝不将远端哈希写入本地哈希缓存，并迁移待同步记录
          plugin.fileHashManager.removeFileHash(normalizedNewPath);
          moveCachedRevision(plugin, "file", normalizedOldPath, normalizedNewPath, undefined, data.lastTime);
          plugin.pendingUploadHashes.delete(normalizedOldPath);
          if (!hadPendingOld) {
            const pendingToMigrate = oldPendingHash ?? sourceLocalHash;
            if (pendingToMigrate) {
              plugin.pendingUploadHashes.set(normalizedNewPath, pendingToMigrate);
            }
            if (oldLastSyncMtime !== undefined) {
              plugin.lastSyncMtime.set(normalizedNewPath, oldLastSyncMtime);
            }
            plugin.smartSync?.retryTransfer(normalizedNewPath);
          } else {
            plugin.pendingUploadHashes.delete(normalizedNewPath);
          }
          plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);
        }

      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedNewPath);
          plugin.removeIgnoredFile(normalizedOldPath);
          plugin.lastSyncPathRenamed.delete(normalizedNewPath);
        }, 500);
      }
    } else {
      // 找不到旧文件...
      const targetFile = plugin.app.vault.getFileByPath(normalizedNewPath);
      if (targetFile instanceof TFile) {
        const sizeMatch = data.size === undefined || targetFile.stat.size === data.size;
        if (sizeMatch && targetFile.stat.size <= COMPLETE_SAMPLE_LIMIT) {
          if (isLargeBinarySyncRisk(targetFile.stat.size, plugin)) {
            dump(`Skip rename target hash for large attachment (${describeBinarySyncLimit(plugin)} limit): ${normalizedNewPath}`, targetFile.stat.size);
            return;
          }
          const tMtime = targetFile.stat.mtime;
          const tSize = targetFile.stat.size;
          const localContentHash = await hashFileAsync(plugin.app, targetFile.path);
          if (!current()) return;
          if (plugin.app.vault.getFileByPath(normalizedNewPath) !== targetFile ||
              targetFile.stat.mtime !== tMtime ||
              targetFile.stat.size !== tSize) {
            throw new Error(`重命名目标附件核对期间发生变化：${normalizedNewPath}`);
          }
          if (data.contentHash && localContentHash === data.contentHash) {
            dump(`Target attachment already exists and matches hash, skipping rename: ${normalizedNewPath}`);
            clearDownloadCommit(plugin, normalizedOldPath);
            clearDownloadCommit(plugin, normalizedNewPath);
            plugin.fileHashManager.removeFileHash(normalizedOldPath);
            plugin.fileHashManager.setFileHash(normalizedNewPath, data.contentHash, targetFile.stat.mtime, targetFile.stat.size);
            moveCachedRevision(plugin, "file", normalizedOldPath, normalizedNewPath, data.revision, data.lastTime);
            plugin.smartSync?.ackStructural?.(normalizedOldPath, normalizedNewPath);
            return;
          }
        }
      }

      // P0-4: 请求 FileRePush 时绝不提前写入 setFileHash，等实际下载落盘后再写入
      dump(`Local attachment not found for rename, requesting RePush: ${normalizedOldPath} -> ${normalizedNewPath}`);
      clearDownloadCommit(plugin, normalizedOldPath);
      plugin.fileHashManager.removeFileHash(normalizedOldPath);
      moveCachedRevision(plugin, "file", normalizedOldPath, normalizedNewPath, undefined, data.lastTime);
      const rePushData = {
        vault: plugin.settings.vault,
        path: normalizedNewPath,
        pathHash: data.pathHash || hashContent(normalizedNewPath),
      };
      void plugin.websocket.SendMessage("FileRePush", rePushData);
    }
  };
  const lockPromise = typeof plugin.lockManager.withRenameLocks === "function"
    ? plugin.lockManager.withRenameLocks(normalizedOldPath, normalizedNewPath, runRename)
    : (() => {
        const [first, second] = [normalizedOldPath, normalizedNewPath].sort();
        return plugin.lockManager.withLock(first, () => first === second ? runRename() : plugin.lockManager.withLock(second, runRename), { maxRetries: 10, retryInterval: 100 });
      })();
  await lockPromise.catch(e => {
    dumpError(`[FastSync] Failed to receiveFileSyncRename: ${normalizedOldPath} -> ${normalizedNewPath}`, e);
    if (!checkAndNotifyCaseConflict(e, normalizedNewPath, plugin, 'FileRename')) {
      const message = e instanceof Error ? e.message : String(e);
      SyncLogManager.getInstance().addLog('receive', 'FileRename', message, 'error', normalizedNewPath);
      notifySyncFailureOnce?.(plugin, data.path, message);
    }
    plugin.smartSync?.retryTransfer(normalizedOldPath);
    plugin.smartSync?.retryTransfer(normalizedNewPath);
    plugin.fileSyncTasks.failed++;
  });

  // P0-3: 锁外单一完成计数调用点（锁内分支不再重复调用）
  plugin.recordSyncCompleted('file', data.pageIndex, data.context ?? "");
};

/**
 * 完成文件下载
 */
// Vault.createBinary/modifyBinary require a complete ArrayBuffer. Admit one
// large assembly at a time without serializing notes or small attachments.
let assemblyTail = Promise.resolve();
const assemblies = new WeakMap<FileDownloadSession, Promise<void>>();
function handleFileChunkDownloadComplete(session: FileDownloadSession, plugin: FastSync) {
  const pending = assembleInOrder(session, plugin);
  assemblies.set(session, pending);
  return pending;
}
const assembleInOrder = async function (session: FileDownloadSession, plugin: FastSync) {
  if (session.size < LARGE_TRANSFER) return assembleDownload(session,plugin);
  const task = assemblyTail.then(() => {
    if (plugin.fileDownloadSessions.get(session.sessionId) === session) return assembleDownload(session,plugin);
  });
  assemblyTail = task.catch(() => {});
  return task;
};

const readDownloadChunk = async (
  plugin: FastSync,
  session: FileDownloadSession,
  rt: DownloadSessionRuntime | undefined,
  index: number,
  consumeMemory = false,
): Promise<ArrayBuffer | undefined> => {
  if (session.tempDir) {
    const chunkPath = normalizePath(`${session.tempDir}/${index}.bin`);
    if (await plugin.app.vault.adapter.exists(chunkPath)) {
      let chunk = await plugin.app.vault.adapter.readBinary(chunkPath);
      if (rt?.cipher) chunk = await rt.cipher.open(index, chunk);
      return chunk;
    }
    return undefined;
  }
  const chunk = session.chunks?.get(index);
  if (chunk && consumeMemory) {
    session.chunks?.delete(index);
    currentDownloadBufferBytes = Math.max(0, currentDownloadBufferBytes - chunk.byteLength);
  }
  return chunk;
};

// PR #315: Confirm every chunk is present and plaintext total matches session.size before touching disk.
const checkDownloadChunks = async (
  plugin: FastSync,
  session: FileDownloadSession,
  rt: DownloadSessionRuntime | undefined,
): Promise<string | null> => {
  let total = 0;
  const overhead = rt?.cipher ? PRIVATE_CHUNK_OVERHEAD_BYTES : 0;
  for (let i = 0; i < session.totalChunks; i++) {
    let size: number | undefined;
    if (session.tempDir) {
      const stat = await plugin.app.vault.adapter.stat(normalizePath(`${session.tempDir}/${i}.bin`));
      if (stat?.type === "file") {
        if (stat.size < overhead) return `Corrupted downloaded chunk ${i}`;
        size = stat.size - overhead;
      }
    } else {
      size = session.chunks?.get(i)?.byteLength;
    }
    if (size === undefined) return `Missing downloaded chunk ${i}`;
    total += size;
  }
  if (total !== session.size) return `Downloaded file size mismatch: got ${total}, expected ${session.size}`;
  return null;
};

const assembleDownload = async function (session: FileDownloadSession, plugin: FastSync) {
  const slotKey = session.initialSlotKey || `download_${session.path}`;
  const rt = sessionRuntimeMap.get(session);
  const current = fileDeliveryGuard(plugin, session.context);
  const commit = { marked: false };
  let slotReleased = false;
  let commitTargetPath = normalizePath(session.path);
  try {
    // 落盘前再次校验排除规则（规则可能在下载过程中被修改）
    // Re-check exclusion rules before writing to disk (rules may change during download)
    if (isPathExcluded(normalizePath(session.path), plugin)) {
      dump(`Skip assembling downloaded attachment (excluded): ${session.path}`);
      await cleanupFileDownloadSession(plugin, session);
      return;
    }
    if (isLargeBinarySyncRisk(session.size, plugin)) {
      dump(`Skip assembling large downloaded attachment (${describeBinarySyncLimit(plugin)} limit): ${session.path}`, session.size);
      await cleanupFileDownloadSession(plugin, session);
      return;
    }

    // PR #315: >= 5 MiB streams chunk-by-chunk via Vault.appendBinary (1-chunk peak RAM);
    // smaller files or Obsidian versions without appendBinary assemble in memory as before.
    const vaultWithAppend = plugin.app.vault as unknown as {
      appendBinary?: (file: TFile, data: ArrayBuffer, options?: { ctime?: number; mtime?: number }) => Promise<void>;
    };
    const streamCommit =
      session.totalChunks > 1 &&
      session.size >= STREAM_COMMIT_MIN_BYTES &&
      typeof vaultWithAppend.appendBinary === "function";

    let finalBytes: Uint8Array | null = null;
    let actualHash: string | undefined;
    let digest: string | undefined;

    if (streamCommit) {
      const chunkError = await checkDownloadChunks(plugin, session, rt);
      if (chunkError) {
        await failFileDownloadSession(plugin, session, chunkError, false);
        return;
      }
    } else {
      // 逐片读入后立即写入目标缓冲区并释放分片引用，实时扣减 currentDownloadBufferBytes 避免 2x 峰值
      let completeFile = new Uint8Array(Math.max(0, session.size));
      let offset = 0;
      for (let i = 0; i < session.totalChunks; i++) {
        if (rt?.revoked) return;
        const chunk = await readDownloadChunk(plugin, session, rt, i, true);
        if (!chunk) {
          await failFileDownloadSession(plugin, session, `Missing downloaded chunk ${i}`, false);
          return;
        }

        // PR #289: 服务端元信息中的 size 可能过期，当实际字节超出预分配空间时动态扩容，随后用内容哈希校验完整性
        if (offset + chunk.byteLength > completeFile.byteLength) {
          const grown = new Uint8Array(offset + chunk.byteLength);
          grown.set(completeFile.subarray(0, offset), 0);
          completeFile = grown;
        }
        completeFile.set(new Uint8Array(chunk), offset);
        offset += chunk.byteLength;
      }

      finalBytes = offset === completeFile.byteLength ? completeFile : completeFile.slice(0, offset);
      actualHash = await hashArrayBuffer(finalBytes.buffer as ArrayBuffer, offset === session.size ? session.contentHash : undefined);

      // 校验下载字节完整性：如有服务端 contentHash 则强制比对；若 size 不一致仅当实际字节哈希与服务端 contentHash 匹配时放行（PR #289）
      if (session.contentHash && actualHash !== session.contentHash) {
        await failFileDownloadSession(
          plugin,
          session,
          `Downloaded file hash mismatch: got ${actualHash}, expected ${session.contentHash} (bytes=${offset}, expectedSize=${session.size})`,
          false
        );
        return;
      }
      if (offset !== session.size) {
        if (session.contentHash && actualHash === session.contentHash) {
          dump(`[FastSync] Accepting downloaded file with stale server size metadata (got ${offset}, expected ${session.size}, hash verified): ${session.path}`);
        } else {
          await failFileDownloadSession(plugin, session, `Downloaded file size mismatch: got ${offset}, expected ${session.size}`, false);
          return;
        }
      }

      digest = await attachmentDigest(finalBytes.buffer as ArrayBuffer);
    }

    const normalizedPath = normalizePath(session.path);
    commitTargetPath = normalizedPath;
    const commitScope = {
      vault: plugin.settings.vault,
      api: plugin.settings.api,
      apiToken: plugin.settings.apiToken,
    };
    const sameCommitScope = () =>
      !isPluginUnloading && !plugin.unloaded && plugin.settings.syncEnabled !== false &&
      plugin.settings.vault === commitScope.vault &&
      plugin.settings.api === commitScope.api &&
      plugin.settings.apiToken === commitScope.apiToken &&
      !isPathExcluded(normalizedPath, plugin);
    const canContinueLocalCommit = () => !rt?.revoked && sameCommitScope();
    const canCommit = () => current() && plugin.websocket.isConnected() &&
      plugin.fileDownloadSessions.get(session.sessionId) === session &&
      normalizePath(session.path) === normalizedPath && !isPathExcluded(normalizedPath, plugin) &&
      (!finalBytes || !session.contentHash || session.contentHash === actualHash);
    let commitAborted = false;
    let uploadWinner: TFile | undefined;

    await plugin.lockManager.withLock(normalizedPath, async () => {
      // PR #295: 落盘前确认同步仍启用且未断连/卸载
      if (!canCommit()) {
        dump(`[FastSync] Abort download commit (sync disabled/disconnected/unloading): ${normalizedPath}`);
        commitAborted = true;
        return;
      }

      const file = plugin.app.vault.getFileByPath(normalizedPath);
      const recoveringPendingCommit = hasPendingDownloadCommit(plugin, normalizedPath);
      const snapshot = rt?.localSnapshot;
      if (snapshot && !recoveringPendingCommit) {
        const localChangedDuringDownload = snapshot.existed
          ? (!(file instanceof TFile) || file.stat.mtime !== snapshot.mtime || file.stat.size !== snapshot.size)
          : (file !== null);
        if (localChangedDuringDownload) {
          dump(`[FastSync] Abort download commit, local file changed during download: ${normalizedPath}`);
          SyncLogManager.getInstance().addLog('receive', 'FileDownloadConflict', `本地文件在下载期间发生变更，跳过覆盖: ${normalizedPath}`, 'warning', normalizedPath);
          commitAborted = true;
          return;
        }
      }

      const replace = plugin.syncState?.singlePullGuard?.(session.context, normalizedPath, "file");
      if (replace) {
        if (!session.contentHash) throw Error($("ui.single.invalid"));
        await replace();
        if (!canCommit()) { commitAborted = true; return; }
      } else if (file && !recoveringPendingCommit) {
        if (plugin.fileHashManager?.requiresVerification?.(normalizedPath)) {
          throw new Error("附件尚未核对，已保留本地版本：" + normalizedPath);
        }
        const winner = finalBytes
          ? await verifyAttachmentTarget(
              plugin,
              file,
              file.stat.size === finalBytes.byteLength ? actualHash : undefined,
              digest,
              { mtime: session.mtime, bytes: finalBytes.buffer as ArrayBuffer },
            )
          : await verifyAttachmentTarget(
              plugin,
              file,
              file.stat.size === session.size ? session.contentHash : undefined,
            );
        if (winner === "local" && canCommit()) {
          applyOrInvalidateRevision(plugin, "file", normalizedPath, session.revision);
          uploadWinner = file;
          return;
        }
        if (!canCommit()) {
          commitAborted = true;
          return;
        }
      }

      const timeOptions = { ...(session.ctime > 0 && { ctime: session.ctime }), ...(session.mtime > 0 && { mtime: session.mtime }) };
      const shouldTrackCommit = streamCommit || session.size >= STREAM_COMMIT_MIN_BYTES;
      plugin.addIgnoredFile(normalizedPath);
      if (rt) rt.committing = true;
      try {
        if (shouldTrackCommit) {
          // PR #315 + vNext crash-recovery contract: persist pending marker AND invalidate
          // cached vNext Revision + fileHashManager BEFORE writing chunk 0.
          const previous = readDownloadCommit(plugin, normalizedPath);
          markDownloadCommit(plugin, normalizedPath, {
            ...(previous && sameDownloadVersion(previous, session) &&
              { attempts: previous.attempts, lastAttemptAt: previous.lastAttemptAt }),
            size: session.size,
            mtime: session.mtime,
            ctime: session.ctime,
            contentHash: session.contentHash || undefined,
            revision: session.revision,
            startedAt: Date.now(),
          });
          commit.marked = true;
          deleteCachedRevision(plugin, "file", normalizedPath);
          plugin.fileHashManager.removeFileHash(normalizedPath);
        }

        if (finalBytes) {
          if (file) {
            await plugin.app.vault.modifyBinary(file, finalBytes.buffer as ArrayBuffer, timeOptions);
          } else {
            await ensureParentFolder(plugin, normalizedPath);
            if (!canCommit() || plugin.app.vault.getFileByPath(normalizedPath)) {
              if (commit.marked) {
                clearDownloadCommit(plugin, normalizedPath);
                commit.marked = false;
              }
              commitAborted = true;
              return;
            }
            await plugin.app.vault.createBinary(normalizedPath, finalBytes.buffer as ArrayBuffer, timeOptions);
          }
        } else {
          // Hash the incoming plaintext, not a subsequent read of a possibly
          // edited local file. Keep memory bounded even on mobile.
          const streamedHash = session.size > COMPLETE_SAMPLE_LIMIT
            ? (await import("@noble/hashes/sha2.js")).sha256.create() : undefined;
          const first = await readDownloadChunk(plugin, session, rt, 0, true);
          if (!first) throw new Error("Missing downloaded chunk 0");
          streamedHash?.update(new Uint8Array(first));
          let targetFile = plugin.app.vault.getFileByPath(normalizedPath);
          if (targetFile) {
            await plugin.app.vault.modifyBinary(targetFile, first);
          } else {
            await ensureParentFolder(plugin, normalizedPath);
            if (!canCommit() || plugin.app.vault.getFileByPath(normalizedPath)) {
              if (commit.marked) {
                clearDownloadCommit(plugin, normalizedPath);
                commit.marked = false;
              }
              commitAborted = true;
              return;
            }
            await plugin.app.vault.createBinary(normalizedPath, first);
            targetFile = plugin.app.vault.getFileByPath(normalizedPath);
            if (!targetFile) throw new Error(`Created file not found: ${normalizedPath}`);
          }
          const interrupted = async (chunk: ArrayBuffer) => {
            commitAborted = true;
            // Android can finish an already-dispatched append at the old path
            // after the vault moved the file. Only trash our exact orphan chunk.
            if (!plugin.syncOutbox?.movingFile(normalizedPath, targetFile.path)) return;
            await sleep(100);
            const vault = plugin.app.vault;
            const orphan = vault.getFileByPath(normalizedPath);
            if (!orphan || orphan === targetFile || orphan.stat.size !== chunk.byteLength) return;
            const mtime = orphan.stat.mtime;
            const written = new Uint8Array(await vault.readBinary(orphan));
            const expected = new Uint8Array(chunk);
            if (written.length !== expected.length || !written.every((byte, i) => byte === expected[i])) return;
            if (!sameCommitScope() || !plugin.syncOutbox.movingFile(normalizedPath, targetFile.path) ||
                vault.getFileByPath(normalizedPath) !== orphan || orphan.stat.mtime !== mtime ||
                orphan.stat.size !== chunk.byteLength || vault.getFileByPath(targetFile.path) !== targetFile) return;
            await trashVaultItem(plugin.app, orphan);
            plugin.syncOutbox.wake();
          };
          for (let i = 1; i < session.totalChunks; i++) {
            if (!canContinueLocalCommit()) {
              throw new Error(`Download commit interrupted at chunk ${i}: ${normalizedPath}`);
            }
            const chunk = await readDownloadChunk(plugin, session, rt, i, true);
            if (!chunk) throw new Error(`Missing downloaded chunk ${i}`);
            // A user can rename a still-streaming file between chunk reads.
            // Never follow the mutable TFile into their new destination.
            if (targetFile.path !== normalizedPath || plugin.app.vault.getFileByPath(normalizedPath) !== targetFile) {
              commitAborted = true;
              return;
            }
            streamedHash?.update(new Uint8Array(chunk));
            await vaultWithAppend.appendBinary!(targetFile, chunk, i === session.totalChunks - 1 ? timeOptions : undefined);
            if (targetFile.path !== normalizedPath) { await interrupted(chunk); return; }
          }
          if (targetFile.path !== normalizedPath) { commitAborted = true; return; }
          const written = await plugin.app.vault.adapter.stat(normalizedPath);
          if (!written || written.size !== session.size) {
            throw new Error(`Written file size mismatch: got ${written?.size}, expected ${session.size}`);
          }
          if (targetFile.path !== normalizedPath || plugin.app.vault.getFileByPath(normalizedPath) !== targetFile) {
            commitAborted = true;
            return;
          }
          if (streamedHash) digest = Array.from(streamedHash.digest(), b => b.toString(16).padStart(2, "0")).join("");
        }

        if (replace && streamCommit && (await hashFileAsync(plugin.app, normalizedPath, session.contentHash) !== session.contentHash || !canContinueLocalCommit())) {
          throw Error($("ui.single.invalid"));
        }
        if (!canContinueLocalCommit()) {
          commitAborted = true;
          return;
        }
        const contentHash = finalBytes
          ? (session.contentHash || actualHash || "")
          : (session.contentHash || await hashFileAsync(plugin.app, normalizedPath));
        const writtenFile = plugin.app.vault.getFileByPath(normalizedPath);
        const effectiveMtime = session.mtime || (writtenFile instanceof TFile ? writtenFile.stat.mtime : 0);
        const effectiveSize = writtenFile instanceof TFile && writtenFile.stat.size > 0
          ? writtenFile.stat.size
          : (finalBytes ? finalBytes.byteLength : session.size);
        plugin.fileHashManager.setFileHash(normalizedPath, contentHash, effectiveMtime, effectiveSize, digest);
        plugin.lastSyncMtime.set(normalizedPath, effectiveMtime);
        applyOrInvalidateRevision(plugin, "file", normalizedPath, session.revision);
        if (commit.marked || recoveringPendingCommit) {
          clearDownloadCommit(plugin, normalizedPath);
          commit.marked = false;
        }
        retireFileUploadSnapshot(plugin, normalizedPath);
        plugin.pendingUploadHashes.delete(normalizedPath);
        plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);
        if (session.contentHash === contentHash) plugin.websocket?.confirmApplied?.(session.receipt);
        dump(`Download complete and hash updated for: ${normalizedPath}`, contentHash);
      } finally {
        if (rt) rt.committing = false;
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedPath);
        }, 500);
      }
    }, { maxRetries: 5, retryInterval: 100 });

    if (rt?.revoked) return;
    releaseSessionMemory(session);
    plugin.fileDownloadSessions.delete(session.sessionId);
    stopLiveDownloadStallWatchdogIfEmpty(plugin);
    plugin.smartSync?.checkpointDownloads();
    rt?.window?.stop();
    if (session.tempDir) await removeChunks(plugin,session).catch(e => dumpError("Download cache cleanup",e));
    SyncLogManager.getInstance().addOrUpdateLog({
      id:session.sessionId, type:"receive", action:"FileDownload", path:session.path,
      status:commitAborted ? "cancelled" : "success", progress:100
    });
    if (uploadWinner) {
      // Release the download lock before entering the upload queue for the same path.
      plugin.concurrencyLimiter.releaseSlot(slotKey);
      slotReleased = true;
      if (current() && !await fileModify(uploadWinner, plugin, false, "force")) {
        plugin.smartSync?.retryTransfer(normalizedPath);
        if (session.context) plugin.fileSyncTasks.failed++;
      }
    } else if (!commitAborted) {
      plugin.downloadedFilesCount++;
      if (session.context && session.context === plugin.syncState.activeSyncContext && plugin.syncState.appliedFile) {
        plugin.syncState.appliedFile.modify++;
      }
    } else if (session.context && session.context === plugin.syncState.activeSyncContext) {
      plugin.smartSync?.retryTransfer(session.path);
      plugin.fileSyncTasks.failed++;
    }
    // P0-3: 不再重复调用 progressTracker.recordDownloadComplete('file')，recordSyncCompleted 已通过 Proxy 推进进度
    plugin.recordSyncCompleted('file', session.pageIndex, session.context ?? "");
  } catch (e) {
    if (rt?.revoked) return;
    dumpError(`Error completing file download for ${session.path}`, e);
    // PR #315: If write failed before leaving any local file at target, drop the marker;
    // otherwise preserve the marker (with Revision & hash cleared) so upload stays blocked until recovery.
    if (commit.marked && !plugin.app.vault.getFileByPath(commitTargetPath)) {
      clearDownloadCommit(plugin, commitTargetPath);
    }
    if (!checkAndNotifyCaseConflict(e, session.path, plugin, 'FileDownload')) {
      const message = `Failed to complete download: ${formatDownloadError(e)}`;
      SyncLogManager.getInstance().addOrUpdateLog({
        id: session.sessionId,
        type: 'receive',
        action: 'FileDownload',
        path: session.path,
        status: 'error',
        progress: session.totalChunks === 0 ? 0 : Math.floor((getCompletedDownloadChunks(session) / session.totalChunks) * 100),
        message
      });
      notifySyncFailureOnce?.(plugin, session.path, message);
    }
    await cleanupFileDownloadSession(plugin, session, true);
  } finally {
    if (!rt?.revoked && !rt?.slotCleared && !slotReleased) plugin.concurrencyLimiter.releaseSlot(slotKey);
  }
};

/**
 * PR #315 (+ 908e789 + f3963af): 重新下载上次写盘被打断的附件（同步一轮结束后调用）。
 * 注意：按 908e789，只读模式也应恢复被打断的下载（只拉不推），确保只读设备不会永久保留残缺文件。
 */
export const recoverInterruptedDownloads = async function (plugin: FastSync, onlyPath?: string): Promise<number> {
  if (plugin.settings.syncEnabled == false) return 0;
  const commits = getDownloadCommits(plugin);
  if (commits.size === 0) return 0;
  let requested = 0;
  for (const path of Array.from(commits.keys())) {
    if ((onlyPath && path !== onlyPath) || plugin.syncOutbox?.protected(path) || partialDownloadNeedsReview(plugin, path)) continue;
    if (isPluginUnloading || plugin.unloaded || !plugin.settings.syncEnabled) break;
    if (isPathExcluded(path, plugin)) continue;
    if (Array.from(plugin.fileDownloadSessions.values()).some(s => normalizePath(s.path) === path)) continue;
    const meta = readDownloadCommit(plugin, path);
    if (!meta) {
      clearDownloadCommit(plugin, path);
      continue;
    }
    try {
      const stat = await plugin.app.vault.adapter.stat(path);
      if (stat?.type === "file" && stat.size === meta.size && meta.contentHash) {
        const localHash = await hashFileAsync(plugin.app, path);
        if (localHash === meta.contentHash) {
          plugin.fileHashManager.setFileHash(path, localHash, stat.mtime, stat.size);
          plugin.lastSyncMtime.set(path, stat.mtime);
          deleteCachedRevision(plugin, "file", path);
          clearDownloadCommit(plugin, path);
          dump(`Interrupted download was complete after all: ${path}`);
          continue;
        }
      }
    } catch (e) {
      dumpError(`Failed to check interrupted download: ${path}`, e);
    }

    const now = Date.now();
    const prevAttempts = meta.attempts || 0;
    const attemptsExpired = prevAttempts >= MAX_DOWNLOAD_RECOVERY_ATTEMPTS
      && meta.lastAttemptAt !== undefined
      && (now - meta.lastAttemptAt) >= DOWNLOAD_RECOVERY_COOLDOWN_MS;
    const attempts = (attemptsExpired ? 0 : prevAttempts) + 1;
    if (attempts > MAX_DOWNLOAD_RECOVERY_ATTEMPTS) {
      if (attempts === MAX_DOWNLOAD_RECOVERY_ATTEMPTS + 1) {
        markDownloadCommit(plugin, path, { ...meta, attempts, lastAttemptAt: meta.lastAttemptAt ?? now });
        SyncLogManager.getInstance().addLog(
          "receive",
          "FileDownloadRecover",
          $("ui.log.download_recover_exhausted", { count: String(MAX_DOWNLOAD_RECOVERY_ATTEMPTS) }),
          "error",
          path,
          plugin.settings.vault,
        );
      } else if (meta.lastAttemptAt === undefined) {
        markDownloadCommit(plugin, path, { ...meta, lastAttemptAt: now });
      }
      continue;
    }
    markDownloadCommit(plugin, path, { ...meta, attempts, lastAttemptAt: now });
    SyncLogManager.getInstance().addLog(
      "receive",
      "FileDownloadRecover",
      $("ui.log.download_recover_retry"),
      "success",
      path,
      plugin.settings.vault,
    );
    requested++;
    await receiveFileSyncUpdate({
      vault: plugin.settings.vault,
      path,
      pathHash: hashContent(path),
      contentHash: meta.contentHash || "",
      size: meta.size,
      mtime: meta.mtime,
      ctime: meta.ctime,
      lastTime: 0,
    }, plugin);
  }
  return requested;
};

// 收到 FileRenameAck / FileCommitRenameAck，vNext 下直接按 clientOpId 关联；旧服务端兼容 path/FIFO 回退
export const receiveFileRenameAck = function (data: { lastTime?: number; path?: string; clientOpId?: string; revision?: string }, plugin: FastSync) {
  const normalizedPath = data.path ? normalizePath(data.path) : "";
  const clientOpId = hasFileClientOpId(data.clientOpId) ? data.clientOpId : "";
  const directOpCorrelation = supportsClientOpId(plugin);
  let pending: ReturnType<typeof captureRename> | undefined;

  if (directOpCorrelation || clientOpId) {
    if (!clientOpId) {
      dump(`FileRenameAck ignored (missing clientOpId on vNext server): ${normalizedPath}`);
      return;
    }
    let idx = -1;
    if (normalizedPath) {
      idx = plugin.pendingFileRenames.findIndex(item =>
        normalizePath(item.newPath) === normalizedPath && (item as PendingFileRename).clientOpId === clientOpId);
    }
    if (idx === -1) {
      idx = plugin.pendingFileRenames.findIndex(item => (item as PendingFileRename).clientOpId === clientOpId);
    }
    if (idx === -1) {
      dump(`FileRenameAck ignored (unknown/stale clientOpId): ${clientOpId}`);
      return;
    }
    pending = plugin.pendingFileRenames.splice(idx, 1)[0];
  } else {
    if (normalizedPath) {
      const idx = plugin.pendingFileRenames.findIndex(item => normalizePath(item.newPath) === normalizedPath);
      if (idx !== -1) {
        pending = plugin.pendingFileRenames.splice(idx, 1)[0];
      }
    }
    if (!normalizedPath) {
      pending = plugin.pendingFileRenames.shift();
    }
  }

  if (pending) {
    const pendingCommitAtNew = hasPendingDownloadCommit(plugin, pending.newPath);
    plugin.syncOutbox?.ackMove(pending.oldPath, pending.newPath, plugin.fileHashManager.getPathHash(pending.oldPath), pendingCommitAtNew ? undefined : data.revision);
    moveCachedRevision(plugin, "file", pending.oldPath, pending.newPath, pendingCommitAtNew ? undefined : data.revision, useResourceCommit(plugin) ? data.lastTime : undefined);
    clearFileOpAckWatchdog(plugin, `rename:${normalizePath(pending.newPath)}`);
    if (pendingCommitAtNew) {
      plugin.fileHashManager.removeFileHash(pending.oldPath);
    } else {
      pending.acknowledge();
    }
    plugin.concurrencyLimiter.releaseSlot(pending.newPath, "file");
  }
};

export function confirmUploadPrefix(plugin: FastSync, data: Record<string, unknown>) {
  const {session,path,pathHash,next,chunk} = data;
  if (typeof path !== "string" || typeof pathHash !== "string" || typeof session !== "string" ||
      typeof next !== "number" || !Number.isSafeInteger(next) || next < 1 ||
      typeof chunk !== "number" || !Number.isSafeInteger(chunk) || chunk <= 0) return;
  const snapshot = plugin.syncState.pendingFileSendSnapshots.get(normalizePath(path));
  if (!snapshot || snapshot.sessionId !== session || next >= Math.ceil(snapshot.size/chunk)) return;
  const upload = activeUploadsMap.get(normalizePath(path));
  if (upload && upload.session === session && upload.chunk === chunk && next > upload.confirmed) {
    upload.confirmed = next;
    upload.wake?.();
  }
  const key = `fns-${plugin.app.vault.getName()}-uploadSession-${pathHash}`;
  try {
    const saved: unknown = plugin.app.loadLocalStorage(key);
    if (typeof saved === "string") {
      const parsed: unknown = JSON.parse(saved);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const previous = parsed as Record<string, unknown>;
        if (previous.confirmed && previous.sessionId === session &&
            typeof previous.lastChunkIndex === "number" && previous.lastChunkIndex >= next - 1) return;
      }
    }
    plugin.app.saveLocalStorage(key, JSON.stringify({ confirmed:true, chunkSize:chunk, sessionId:session,
      lastChunkIndex:next-1, contentHash:snapshot.hash, digest:uploadDigests.get(snapshot), timestamp:Date.now() }));
  } catch (e) { dumpError("Could not save confirmed upload checkpoint", e); }
}

// 收到 FileUploadAck / FileCommitAck，将 pending hash 转移到正式 hashManager 并记录权威 revision
export const receiveFileUploadAck = function (data: { lastTime?: number; path?: string; pathHash?: string; clientOpId?: string; revision?: string }, plugin: FastSync) {
  let normalizedPath = data.path ? normalizePath(data.path) : "";
  const clientOpId = hasFileClientOpId(data.clientOpId) ? data.clientOpId : "";
  const directOpCorrelation = supportsClientOpId(plugin);
  if (directOpCorrelation) {
    // vNext fast path: correlate directly via clientOpId; skip retired-ACK tombstones and path-only guessing.
    if (!clientOpId) {
      // Server-initiated FileSync upload sessions carry no clientOpId; accept only when
      // the pending snapshot at this path is also a sync-round upload without clientOpId.
      const syncRoundSnap = normalizedPath ? plugin.syncState.pendingFileSendSnapshots.get(normalizedPath) : undefined;
      if (!syncRoundSnap || syncRoundSnap.clientOpId) {
        dump(`FileUploadAck ignored (missing clientOpId on vNext server): ${normalizedPath}`);
        return;
      }
    } else {
      let snapshot = normalizedPath ? plugin.syncState.pendingFileSendSnapshots.get(normalizedPath) : undefined;
      if (!snapshot || snapshot.clientOpId !== clientOpId) {
        snapshot = undefined;
        let matchedPath = "";
        for (const [candidatePath, candidate] of plugin.syncState.pendingFileSendSnapshots) {
          if (candidate.clientOpId === clientOpId) {
            matchedPath = candidatePath;
            snapshot = candidate;
            break;
          }
        }
        if (!snapshot) {
          dump(`FileUploadAck ignored (unknown/stale clientOpId): ${clientOpId}`);
          return;
        }
        normalizedPath = matchedPath;
      }
    }
  } else if (clientOpId) {
    let snapshot = normalizedPath ? plugin.syncState.pendingFileSendSnapshots.get(normalizedPath) : undefined;
    if (!snapshot || snapshot.clientOpId !== clientOpId) {
      snapshot = undefined;
      let matchedPath = "";
      for (const [candidatePath, candidate] of plugin.syncState.pendingFileSendSnapshots) {
        if (candidate.clientOpId === clientOpId) {
          matchedPath = candidatePath;
          snapshot = candidate;
          break;
        }
      }
      if (!snapshot) {
        let retired = normalizedPath ? consumeRetiredFileUploadAckByOpId(plugin, normalizedPath, clientOpId) : false;
        if (!retired) {
          const retiredState = fileUploadAckStates.get(plugin);
          if (retiredState) {
            for (const candidatePath of Array.from(retiredState.keys())) {
              if (candidatePath === normalizedPath) continue;
              if (consumeRetiredFileUploadAckByOpId(plugin, candidatePath, clientOpId)) {
                retired = true;
                break;
              }
            }
          }
        }
        dump(`FileUploadAck ignored (${retired ? "retired" : "unknown"} clientOpId): ${clientOpId}`);
        return;
      }
      normalizedPath = matchedPath;
    }
  } else if (normalizedPath && consumeRetiredFileUploadAck(plugin, normalizedPath)) {
    dump(`FileUploadAck ignored (retired upload): ${normalizedPath}`);
    return;
  }
  if (normalizedPath) {
    applyOrInvalidateRevision(plugin, "file", normalizedPath, data.revision);
    clearFileAckWatchdog(plugin, normalizedPath, true);
  }
  if (normalizedPath) {
    const snapshot = plugin.syncState.pendingFileSendSnapshots.get(normalizedPath);
    plugin.syncState.pendingFileSendSnapshots.delete(normalizedPath);
    if (snapshot) {
      const stat = snapshot.retryManifest && plugin.app.vault.getFileByPath(normalizedPath)?.stat;
      const confirmed = stat && !snapshot.dirty && stat.size === snapshot.size && stat.mtime === snapshot.mtime;
      plugin.syncOutbox?.ackEdit(normalizedPath, snapshot.hash, confirmed ? snapshot.retryManifest : undefined);
    }
    if (plugin.pendingUploadHashes.has(normalizedPath)) {
      const file = plugin.app.vault.getFileByPath(normalizedPath);
      if (snapshot) {
        if (!file && shouldSkipForCloudPreview(normalizedPath, plugin)) {
          plugin.fileHashManager.removeFileHash(normalizedPath);
          plugin.smartSync?.ackStructural?.(normalizedPath);
        } else {
          const statSize = file?.stat?.size ?? 0;
          const changed = snapshot.dirty || snapshot.mtime !== file?.stat?.mtime || (statSize > 0 && snapshot.size !== statSize);
          plugin.fileHashManager.setFileHash(normalizedPath, snapshot.hash, changed ? -1 : snapshot.mtime, snapshot.size, uploadDigests.get(snapshot));
          if (snapshot.retryManifest) plugin.smartSync?.recheckRepair?.();
          if (changed && file instanceof TFile) void fileModify(file, plugin, false);
          else if (!changed) plugin.smartSync?.ackStructural?.(normalizedPath);
        }
      }
      plugin.pendingUploadHashes.delete(normalizedPath);
      plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);
    }
  }
  if (data.pathHash) {
    const vaultName = plugin.app.vault.getName();
    try { plugin.app.saveLocalStorage(`fns-${vaultName}-uploadSession-${data.pathHash}`, null); } catch { /* ignore */ }
  }
  if (normalizedPath) {
    plugin.concurrencyLimiter.releaseSlot(normalizedPath);
  }
  const wasSyncPush = normalizedPath
    ? (plugin.syncState.pendingFilePushPaths.delete(normalizedPath) || plugin.syncState.pendingFilePushPageIndex.has(normalizedPath))
    : false;
  const pushPageIndex = normalizedPath ? plugin.syncState.pendingFilePushPageIndex.get(normalizedPath) : undefined;
  if (normalizedPath) plugin.syncState.pendingFilePushPageIndex.delete(normalizedPath);
  if (wasSyncPush) {
    if (plugin.syncState.appliedFile) plugin.syncState.appliedFile.upload++;
    plugin.recordSyncCompleted('file', pushPageIndex);
  }
};

// 收到 FileDeleteAck / FileCommitDeleteAck，vNext 下直接按 clientOpId 关联并记录墓碑 revision
export const receiveFileDeleteAck = function (data: { lastTime?: number; path?: string; clientOpId?: string; revision?: string }, plugin: FastSync) {
  let normalizedPath = data.path ? normalizePath(data.path) : "";
  const clientOpId = hasFileClientOpId(data.clientOpId) ? data.clientOpId : "";
  const state = fileDeleteAckStates.get(plugin);
  const directOpCorrelation = supportsClientOpId(plugin);
  if (directOpCorrelation) {
    if (!clientOpId) {
      dump(`FileDeleteAck ignored (missing clientOpId on vNext server): ${normalizedPath}`);
      return;
    }
    let matchedPath = "";
    if (state && normalizedPath && state.opIds.get(normalizedPath) === clientOpId) matchedPath = normalizedPath;
    if (!matchedPath && state) {
      for (const [candidatePath, candidateOpId] of state.opIds) {
        if (candidateOpId === clientOpId) {
          matchedPath = candidatePath;
          break;
        }
      }
    }
    if (!matchedPath) {
      dump(`FileDeleteAck ignored (unknown/stale clientOpId): ${clientOpId}`);
      return;
    }
    normalizedPath = matchedPath;
  } else if (clientOpId) {
    let matchedPath = "";
    if (state && normalizedPath && state.opIds.get(normalizedPath) === clientOpId) matchedPath = normalizedPath;
    if (!matchedPath && state) {
      for (const [candidatePath, candidateOpId] of state.opIds) {
        if (candidateOpId === clientOpId) {
          matchedPath = candidatePath;
          break;
        }
      }
    }
    if (!matchedPath) {
      let retired = normalizedPath ? consumeRetiredFileDeleteAckByOpId(plugin, normalizedPath, clientOpId) : false;
      if (!retired && state) {
        for (const candidatePath of Array.from(state.retiredAcks.keys())) {
          if (candidatePath === normalizedPath) continue;
          if (consumeRetiredFileDeleteAckByOpId(plugin, candidatePath, clientOpId)) {
            retired = true;
            break;
          }
        }
      }
      dump(`FileDeleteAck ignored (${retired ? "retired" : "unknown"} clientOpId): ${clientOpId}`);
      return;
    }
    normalizedPath = matchedPath;
  }
  if (!normalizedPath) return;
  if (data.revision) {
    applyOrInvalidateRevision(plugin, "file", normalizedPath, data.revision);
  } else {
    recordTombstoneOrInvalidate(plugin, "file", normalizedPath, data.lastTime);
  }
  const hasPending = plugin.pendingFileDeleteAcks?.has?.(normalizedPath) === true;
  if (hasPending) plugin.syncOutbox?.ackDelete(normalizedPath);
  const owner = state?.owners.get(normalizedPath);
  if (!state || owner === undefined) {
    // An ACK for a retired delete must be consumed without touching newer state.
    if (!clientOpId && consumeRetiredFileDeleteAck(plugin, normalizedPath)) return;
    if (!hasPending) return;
    // Legacy/manual reservation without a token: preserve existing cleanup behavior.
    clearFileOpAckWatchdog(plugin, `delete:${normalizedPath}`);
    state?.opIds.delete(normalizedPath);
    plugin.fileHashManager.removeFileHash(normalizedPath);
    plugin.pendingFileDeleteAcks.delete(normalizedPath);
    notifyPendingDeleteSettled?.(plugin, normalizedPath);
    if (!plugin.app.vault.getFileByPath?.(normalizedPath)) {
      plugin.smartSync?.ackStructural?.(normalizedPath);
    }
    if (canReleaseFileDeleteSlot(plugin, normalizedPath)) {
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
    }
    return;
  }
  state.owners.delete(normalizedPath);
  state.opIds.delete(normalizedPath);
  clearFileOpAckWatchdog(plugin, `delete:${normalizedPath}`);
  if (!hasPending) return;
  plugin.fileHashManager.removeFileHash(normalizedPath);
  plugin.pendingFileDeleteAcks.delete(normalizedPath);
  notifyPendingDeleteSettled?.(plugin, normalizedPath);
  if (!plugin.app.vault.getFileByPath?.(normalizedPath)) {
    plugin.smartSync?.ackStructural?.(normalizedPath);
  }
  if (canReleaseFileDeleteSlot(plugin, normalizedPath)) {
    plugin.concurrencyLimiter.releaseSlot(normalizedPath);
  }
};

/**
 * 判断带 clientOpId 的错误 ACK 是否属于当前待确认文件操作。
 * Legacy errors (no clientOpId) pass through; matching opIds clear the
 * matching watchdog/ownership; stale/unknown opIds must not touch new state.
 */
export function acceptFileClientOpError(plugin: FastSync, action: string, path: string, clientOpId?: string | null): boolean {
  if (!clientOpId) return true;
  const normalizedPath = path ? normalizePath(path) : "";
  if (action.includes("Rename")) {
    let idx = -1;
    if (normalizedPath) {
      idx = plugin.pendingFileRenames.findIndex(item =>
        normalizePath(item.newPath) === normalizedPath && (item as PendingFileRename).clientOpId === clientOpId);
    }
    if (idx === -1) idx = plugin.pendingFileRenames.findIndex(item => (item as PendingFileRename).clientOpId === clientOpId);
    if (idx === -1) return false;
    const pending = plugin.pendingFileRenames.splice(idx, 1)[0];
    clearFileOpAckWatchdog(plugin, `rename:${normalizePath(pending.newPath)}`);
    if (normalizedPath && normalizePath(pending.newPath) !== normalizedPath) {
      plugin.concurrencyLimiter?.releaseSlot?.(pending.newPath, "file");
    }
    return true;
  }
  if (action.includes("Delete")) {
    const state = fileDeleteAckStates.get(plugin);
    if (!state) return false;
    let matchedPath = "";
    if (normalizedPath && state.opIds.get(normalizedPath) === clientOpId) matchedPath = normalizedPath;
    if (!matchedPath) {
      for (const [candidatePath, candidateOpId] of state.opIds) {
        if (candidateOpId === clientOpId) {
          matchedPath = candidatePath;
          break;
        }
      }
    }
    if (!matchedPath) return false;
    state.owners.delete(matchedPath);
    state.opIds.delete(matchedPath);
    clearFileOpAckWatchdog(plugin, `delete:${matchedPath}`);
    if (matchedPath !== normalizedPath) {
      plugin.pendingFileDeleteAcks?.delete?.(matchedPath);
      plugin.concurrencyLimiter?.releaseSlot?.(matchedPath);
    }
    return true;
  }
  const snapshots = plugin.syncState?.pendingFileSendSnapshots;
  if (!snapshots) return false;
  let matchedPath = "";
  if (normalizedPath && snapshots.get(normalizedPath)?.clientOpId === clientOpId) matchedPath = normalizedPath;
  if (!matchedPath) {
    for (const [candidatePath, candidate] of snapshots) {
      if (candidate.clientOpId === clientOpId) {
        matchedPath = candidatePath;
        break;
      }
    }
  }
  if (!matchedPath) return false;
  clearFileAckWatchdog(plugin, matchedPath, true);
  if (matchedPath !== normalizedPath) {
    snapshots.delete(matchedPath);
    plugin.pendingUploadHashes?.delete?.(matchedPath);
    plugin.concurrencyLimiter?.releaseSlot?.(matchedPath);
  }
  return true;
}

/**
 * 收到服务端 463 错误（上传附件会话不存在），避免活跃上传与 463 重复完成计数
 */
export const receiveFileUploadSessionNotFound = function (sessionId: string, plugin: FastSync) {
  // Once transmission finishes only the ACK snapshot remains. A late 463 must
  // release that exact upload, never a newer session for the same path.
  const path = sessionIdToPathMap.get(sessionId) ??
    Array.from(plugin.syncState.pendingFileSendSnapshots).find(([, snapshot]) => snapshot.sessionId === sessionId)?.[0];
  if (!path) return;
  sessionIdToPathMap.delete(sessionId);
  const pending = plugin.syncState.pendingFileSendSnapshots.get(path);
  if (pending?.sessionId && pending.sessionId !== sessionId) return;
  plugin.smartSync?.retryTransfer(path);
  plugin.syncState.pendingFileSendSnapshots.delete(path);

  const isSyncPush = plugin.syncState.pendingFilePushPaths.has(path) || plugin.syncState.pendingFilePushPageIndex.has(path);
  const active = activeUploadsMap.get(path);
  if (active) {
    // 仅标记取消：由 receiveFileUpload 的取消分支统一清理 checkpoint、释放槽位并按归属记录一次 completed
    cancelUpload(active);
    if (isSyncPush) {
      plugin.fileSyncTasks.failed++;
    }
    dump(`FileUploadSessionNotFound: Marked active upload cancelled for path: ${path} (${sessionId})`);
  } else {
    plugin.concurrencyLimiter.releaseSlot(path);
    const pageIndex = plugin.syncState.pendingFilePushPageIndex.get(path);
    plugin.syncState.pendingFilePushPaths.delete(path);
    plugin.syncState.pendingFilePushPageIndex.delete(path);
    if (isSyncPush) {
      plugin.fileSyncTasks.failed++;
      plugin.recordSyncCompleted('file', pageIndex);
    }
    dump(`FileUploadSessionNotFound: Cleaned inactive state for path: ${path} (${sessionId})`);
  }
};
