import { DownloadWindow, PrivateChunks, cacheLife, cacheName, resumeDirectory } from "./download_window";
import { TFile, TAbstractFile, normalizePath, Platform } from "obsidian";

import { ReceiveFileSyncUpdateMessage, FileUploadMessage, FileSyncChunkDownloadMessage, FileDownloadSession, ReceiveMtimeMessage, ReceivePathMessage, SyncEndData } from "../utils/types";
import { hashContent, hashArrayBuffer, getPluginDir, dump, dumpError, sleep, isPathExcluded, getSafeCtime, isLargeBinarySyncRisk, describeBinarySyncLimit, showSyncNotice, checkAndNotifyCaseConflict, logMemorySnapshot, hashFileAsync, hashFileWithSize, vaultDelete, ensureParentFolder } from "../utils/helpers";
import { FileCloudPreview } from "../storage/file_cloud_preview";
import { SyncLogManager } from "./sync_log_manager";
import { HttpApiService } from "../api/http_api_service";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";


// 下载内存缓冲控制 (20MB 阈值防止 OOM)
let currentDownloadBufferBytes = 0;
const LARGE_TRANSFER = 8 * 1024 * 1024;
const MAX_DOWNLOAD_BUFFER_BYTES = 20 * 1024 * 1024;

// 上传中的文件追踪，用于删除/重命名/463 时取消上传
interface UploadHandle {
  cancelled: boolean;
  session: string;
  chunk: number;
  confirmed: number;
  wake?: () => void;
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
  revoked?: boolean;
  localSnapshot: { existed: boolean; mtime: number; size: number };
}
// A delete can arrive before a queued download has a session ID.
const waitingDownloads = new WeakMap<FastSync, Set<{ path: string; deleted: boolean }>>();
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

function shouldSkipForCloudPreview(path: string, plugin: FastSync): boolean {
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
  if (!rt || rt.completing) return;
  rt.completing = true;
  await failFileDownloadSession(plugin,session,message);
}

const cleanupFileDownloadSession = async (plugin: FastSync, session: FileDownloadSession, failed = false) => {
  stopWindow(plugin,session);
  releaseSessionMemory(session);
  if (session.sessionId) {
    plugin.fileDownloadSessions.delete(session.sessionId);
  }
  for (const key of [`temp_${session.path}`, `temp_${normalizePath(session.path)}`]) {
    if (plugin.fileDownloadSessions.get(key) === session) plugin.fileDownloadSessions.delete(key);
  }
  stopLiveDownloadStallWatchdogIfEmpty(plugin);
  if (session.tempDir && session.sessionId && !(failed && sessionRuntimeMap.get(session)?.resume)) {
    try {
      await removeChunks(plugin, session);
    } catch (e) {
      dump(`Failed to clear temp chunks dir for ${session.sessionId}:`, e);
    }
  }
  if (failed) { plugin.smartSync?.retryTransfer(session.path); plugin.fileSyncTasks.failed++; }
  plugin.recordSyncCompleted('file', session.pageIndex, session.context ?? "");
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
  for (const [, session] of Array.from(plugin.fileDownloadSessions.entries())) {
    const rt = sessionRuntimeMap.get(session);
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
  }
  const hadDownloads = plugin.fileDownloadSessions.size > 0;
  plugin.fileDownloadSessions.clear();
  stopLiveDownloadStallWatchdog();
  if (hadDownloads) plugin.smartSync?.checkpointDownloads();
  currentDownloadBufferBytes = 0;
  chunkProcessingChains.clear();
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
  session.chunks = new Map<number, ArrayBuffer>();

  if (oldTempDir) {
    for (const index of downloadedChunks) {
      const chunkPath = normalizePath(`${oldTempDir}/${index}.bin`);
      if (await plugin.app.vault.adapter.exists(chunkPath)) {
        const chunk = await plugin.app.vault.adapter.readBinary(chunkPath);
        storeMemoryChunk(session, index, chunk);
      }
    }
  }

  const wasNewChunk = storeMemoryChunk(session, chunkIndex, chunkData);
  session.tempDir = undefined;
  session.downloadedChunks = undefined;
  if (oldTempDir && session.sessionId) await clearTempChunksDir(plugin, session.sessionId);
  return wasNewChunk;
};

/**
 * 清理所有残留的临时目录
 */
export const clearAllTempChunks = async (plugin: FastSync) => {
  const path = getTempChunksDir(plugin);
  if (await plugin.app.vault.adapter.exists(path)) {
    const adapter = plugin.app.vault.adapter;
    for (const dir of (await adapter.list(path)).folders) {
      const match = cacheName.exec(dir.slice(path.length + 1));
      const age = match ? Date.now() - Number(match[1]) : Infinity;
      if (!plugin.settings.privateChunks && age >= 0 && age < cacheLife) continue;
      if (![...plugin.fileDownloadSessions.values()].some(s => s.tempDir === dir)) await adapter.rmdir(dir,true);
    }
  }
  if (!(await plugin.app.vault.adapter.exists(path))) {
    await plugin.app.vault.adapter.mkdir(path);
  }
};

export const clearUploadQueue = () => {
  for (const upload of activeUploadsMap.values()) cancelUpload(upload);
  activeUploadsMap.clear();
  sessionIdToPathMap.clear();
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

export const BINARY_PREFIX_FILE_SYNC = "00";

/**
 * 文件（非笔记）修改事件处理
 */
export const fileModify = async function (file: TAbstractFile, plugin: FastSync, eventEnter: boolean = false) {
  if (plugin.smartSync?.holdRepair?.(normalizePath(file.path))) return;
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
  if (!(file instanceof TFile)) return;
  const normalizedPath = normalizePath(file.path);
  if (normalizedPath.toLowerCase().endsWith(".md")) return;
  if (eventEnter && plugin.isIgnoredFile(normalizedPath)) return;
  if (isPathExcluded(normalizedPath, plugin)) return;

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
    let snapshot: {mtime: number; size: number; contentHash: string} | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt || latestFile.stat.size === 0) await sleep(100);
      const before = await adapter.stat(normalizedPath);
      if (!before || before.type !== "file" || latestFile.path !== normalizedPath) return;
      const {mtime, size} = before;
      if (isLargeBinarySyncRisk(size, plugin)) {
        notifyLargeFileSkipped(plugin, normalizedPath, size, `Fast Note Sync skipped large file: ${normalizedPath}`);
        return;
      }
      const cachedEntry = plugin.fileHashManager.getValidHashEntry(normalizedPath, mtime, size);
      let contentHash: string;
      let actualSize = size;
      if (cachedEntry) {
        contentHash = cachedEntry.hash;
        actualSize = cachedEntry.size > 0 ? cachedEntry.size : size;
      } else {
        const hashed = await hashFileWithSize(plugin.app, normalizedPath);
        contentHash = hashed.hash;
        actualSize = hashed.size;
      }
      const after = await adapter.stat(normalizedPath);
      if (after?.type === "file" && after.mtime === mtime && (after.size === actualSize || after.size === 0)) {
        if (isLargeBinarySyncRisk(actualSize, plugin)) {
          notifyLargeFileSkipped(plugin, normalizedPath, actualSize, `Fast Note Sync skipped large file: ${normalizedPath}`);
          return;
        }
        snapshot = {mtime, size: actualSize, contentHash};
        break;
      }
    }
    if (!snapshot) {
      plugin.smartSync?.retryTransfer(normalizedPath);
      return;
    }
    const {mtime, size, contentHash} = snapshot;
    if (contentHash === baseHash && lastSyncMtime === mtime) return;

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

    const basePriority = size >= LARGE_TRANSFER ? -20 : 0;
    const priority = Math.max(-60, basePriority - getFileDecayCount(plugin, normalizedPath) * 10);
    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath, false, priority, "default", true);
    if (!acquired) return;

    const earlier = plugin.syncState.pendingFileSendSnapshots.get(normalizedPath);
    if (earlier) {
      earlier.dirty = true;
      return;
    }
    const checkSnapshot = {hash: contentHash, mtime, size};
    plugin.syncState.pendingFileSendSnapshots.set(normalizedPath, checkSnapshot);
    plugin.pendingFileDeleteAcks.delete(normalizedPath);
    plugin.pendingUploadHashes.set(normalizedPath, contentHash);
    plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);

    let sent = false;
    try {
      sent = await plugin.websocket.SendMessage("FileUploadCheck", data);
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

  if (plugin.lastSyncPathDeleted.has(normalizedPath)) {
    dump(`File delete intercepted: ${normalizedPath}`);
    return;
  }

  await plugin.lockManager.withLock(normalizedPath, async () => {
    plugin.syncState.pendingFileSendSnapshots.delete(normalizedPath);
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

    const data = {
      vault: plugin.settings.vault,
      path: normalizedPath,
      pathHash: hashContent(normalizedPath),
    };
    const sent = await plugin.websocket.SendMessage("FileDelete", data, undefined, () => {
      plugin.pendingFileDeleteAcks.add(normalizedPath);
    });
    if (!sent) {
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      return;
    }
    scheduleFileOpAckWatchdog(plugin, `delete:${normalizedPath}`, () => {
      if (!plugin.pendingFileDeleteAcks.has(normalizedPath)) return;
      dump(`[LiveAckWatchdog] FileDeleteAck timeout for ${normalizedPath}; releasing slot`);
      plugin.pendingFileDeleteAcks.delete(normalizedPath);
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      plugin.smartSync?.retryTransfer(normalizedPath);
    });
    dump(`File delete send`, normalizedPath);
  }, { maxRetries: 3, retryInterval: 50 });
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
  if (plugin.lastSyncPathDeleted.has(normalizedPath)) return;

  await plugin.lockManager.withLock(normalizedPath, async () => {
    plugin.syncState.pendingFileSendSnapshots.delete(normalizedPath);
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

    const sent = await plugin.websocket.SendMessage("FileDelete", {
      vault: plugin.settings.vault,
      path: normalizedPath,
      pathHash: hashContent(normalizedPath),
    }, undefined, () => {
      plugin.pendingFileDeleteAcks.add(normalizedPath);
    });
    if (!sent) {
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      return;
    }
    scheduleFileOpAckWatchdog(plugin, `delete:${normalizedPath}`, () => {
      if (!plugin.pendingFileDeleteAcks.has(normalizedPath)) return;
      dump(`[LiveAckWatchdog] FileDeleteAck timeout for ${normalizedPath}; releasing slot`);
      plugin.pendingFileDeleteAcks.delete(normalizedPath);
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      plugin.smartSync?.retryTransfer(normalizedPath);
    });
    dump(`File delete by path send`, normalizedPath);
  }, { maxRetries: 3, retryInterval: 50 });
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

  await plugin.lockManager.withLock(normalizedNewPath, async () => {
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

    let contentHash = plugin.fileHashManager.getPathHash(normalizedOldPath);
    if (contentHash == null) {
      contentHash = plugin.fileHashManager.getValidHash(normalizedNewPath, file.stat.mtime, file.stat.size);
      if (contentHash == null) {
        if (isLargeBinarySyncRisk(file.stat.size, plugin)) {
          dump(`Skip rename hash for large attachment (${describeBinarySyncLimit(plugin)} limit): ${normalizedNewPath}`, file.stat.size);
          return;
        }
        contentHash = await hashFileAsync(plugin.app, normalizedNewPath);
      }
    }

    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedNewPath, true, 0, "file");
    if (!acquired) return;

    const data = {
      vault: plugin.settings.vault,
      oldPath: normalizedOldPath,
      oldPathHash: hashContent(normalizedOldPath),
      path: normalizedNewPath,
      pathHash: hashContent(normalizedNewPath),
    };
    const pendingEntry = { oldPath: normalizedOldPath, newPath: normalizedNewPath, contentHash };
    plugin.pendingFileRenames.push(pendingEntry);

    const sent = await plugin.websocket.SendMessage("FileRename", data);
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
  }, { maxRetries: 5, retryInterval: 50 });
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
  clearFileAckWatchdog(plugin, normalizedPath, false);
  if (isSyncRoundUpload && previous) {
    if (previous.context === incomingContext) return;
    // A concurrent live upload owns this path. Do not let its ACK complete this page.
    plugin.smartSync?.retryTransfer(normalizedPath);
    plugin.fileSyncTasks.failed++;
    plugin.recordSyncCompleted('file', data.pageIndex, data.context ?? "");
    return;
  }
  const uploadHandle: UploadHandle = { cancelled: false, session: data.sessionId, chunk: data.chunkSize || 1024 * 1024, confirmed: 0 };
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

  if (plugin.settings.readonlySyncEnabled || plugin.smartSync?.holdRepair?.(normalizedPath)) {
    dump(`Read-only mode: Intercepted file upload request for ${normalizedPath}`);
    completeSyncPush(false);
    return;
  }
  if (isPathExcluded(normalizedPath, plugin)) {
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
      const contentHash = await hashArrayBuffer(content);
      if (uploadHandle.cancelled || isPluginUnloading) {
        completeSyncPush(false);
        return;
      }
      // Never stream new bytes into a session negotiated for a different file.
      const declared = previous ? undefined : plugin.syncState.declaredFileSnapshots.get(normalizedPath);
      if ((previous && (previous.size !== content.byteLength || previous.hash !== contentHash)) ||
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
      plugin.syncState.pendingFileSendSnapshots.set(normalizedPath, {
        hash: contentHash, mtime: readMtime, size: content.byteLength,
        context: incomingContext, dirty: previous?.dirty, sessionId: data.sessionId,
      });
      plugin.pendingUploadHashes.set(normalizedPath, contentHash);
      plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);
      plugin.fileHashManager.setLocalHashCache(normalizedPath, contentHash, readMtime, content.byteLength);

      // 断点续传：从 localStorage 读取上次中断的 checkpoint
      let startChunkIndex = 0;
      try {
        const cpRaw = plugin.app.loadLocalStorage(checkpointKey) as string | undefined;
        if (cpRaw) {
          const cp = JSON.parse(cpRaw) as { confirmed?: boolean; chunkSize?: number; sessionId?: string; lastChunkIndex?: number; contentHash?: string };
          if (cp.confirmed === true && cp.chunkSize === chunkSize && cp.sessionId === data.sessionId &&
            cp.contentHash === contentHash &&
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
                  await hashFileAsync(plugin.app, normalizedPath) === contentHash) {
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

/**
 * 接收服务端文件更新通知 (FileSyncUpdate)
 */
async function verifyAttachmentTarget(plugin: FastSync, file: TFile, incoming?: string) {
  if (!plugin.smartSync?.protectLocal?.()) return;
  const path = file.path, {mtime, size} = file.stat;
  const context = plugin.syncState.activeSyncContext;
  const socket = plugin.websocket?.ws;
  const base = plugin.fileHashManager.getPathHash(path);
  const local = await hashFileWithSize(plugin.app, path, base ?? undefined);
  if (plugin.unloaded || context !== plugin.syncState.activeSyncContext || plugin.websocket?.ws !== socket ||
      file !== plugin.app.vault.getFileByPath(path) || file.stat.mtime !== mtime || file.stat.size !== size ||
      (local.hash !== incoming && (base === null || local.hash !== base || plugin.pendingUploadHashes.has(path)))) {
    throw new Error("本地附件有未核实的变化，已保留本地文件：" + path);
  }
}

export const receiveFileSyncUpdate = async function (data: ReceiveFileSyncUpdateMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const normalizedPath = normalizePath(data.path);

  plugin.pendingFileDeleteAcks.delete(normalizedPath);
  if (isPathExcluded(normalizedPath, plugin)) {
    plugin.recordSyncCompleted('file', data.pageIndex, data.context ?? "");
    return;
  }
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
  if (plugin.fileHashManager?.requiresVerification?.(normalizedPath) &&
      plugin.app.vault.getFileByPath(normalizedPath)) {
    if (plugin.smartSync?.holdRepair?.(normalizedPath)) {
      plugin.recordSyncCompleted("file", data.pageIndex, data.context ?? "");
      return;
    }
    SyncLogManager.getInstance().addLog("receive", "FileDownloadConflict",
      "上次写入未核实，已保留本地附件。请备份并核对两端版本后重试。", "error", normalizedPath);
    plugin.fileSyncTasks.failed++;
    plugin.smartSync?.retryTransfer(normalizedPath);
    plugin.recordSyncCompleted("file", data.pageIndex, data.context ?? "");
    return;
  }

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

    if (!plugin.websocket.isConnected() || isPluginUnloading) {
      plugin.concurrencyLimiter.releaseSlot(slotKey);
      return;
    }

    if (request.deleted || !plugin.settings.syncEnabled || isPathExcluded(normalizedPath, plugin)) {
      plugin.concurrencyLimiter.releaseSlot(slotKey);
      plugin.recordSyncCompleted("file", data.pageIndex, data.context ?? "");
      return;
    }

    // Pre-download target verification under protectLocal():
    // Check local divergence or convergence before issuing FileChunkDownload so we
    // never waste network bandwidth or RAM downloading chunks we cannot safely install.
    if (plugin.syncState?.direction !== "pull" && plugin.smartSync?.protectLocal?.()) {
      const existingFile = plugin.app.vault.getFileByPath(normalizedPath);
      if (existingFile instanceof TFile) {
        const context = plugin.syncState?.activeSyncContext;
        const socket = plugin.websocket?.ws;
        const { mtime, size } = existingFile.stat;
        const base = plugin.fileHashManager.getPathHash(normalizedPath);
        let local: { hash: string; size: number };
        try {
          local = await hashFileWithSize(plugin.app, normalizedPath, base ?? data.contentHash ?? undefined);
        } catch (e) {
          dumpError(`[FastSync] Failed to verify local attachment before download: ${normalizedPath}`, e);
          SyncLogManager.getInstance().addLog("receive", "FileDownloadConflict",
            `下载前校验本地附件失败，已保留本地文件：${formatDownloadError(e)}`, "error", normalizedPath);
          plugin.fileSyncTasks.failed++;
          plugin.smartSync?.retryTransfer(normalizedPath);
          plugin.concurrencyLimiter.releaseSlot(slotKey);
          plugin.recordSyncCompleted("file", data.pageIndex, data.context ?? "");
          return;
        }

        if (isPluginUnloading || plugin.unloaded || !plugin.websocket.isConnected() || plugin.websocket?.ws !== socket ||
            context !== plugin.syncState?.activeSyncContext) {
          plugin.concurrencyLimiter.releaseSlot(slotKey);
          return;
        }
        if (request.deleted || !plugin.settings.syncEnabled || isPathExcluded(normalizedPath, plugin)) {
          plugin.concurrencyLimiter.releaseSlot(slotKey);
          plugin.recordSyncCompleted("file", data.pageIndex, data.context ?? "");
          return;
        }

        const currentFile = plugin.app.vault.getFileByPath(normalizedPath);
        const statStable = currentFile === existingFile &&
          currentFile.stat.mtime === mtime && currentFile.stat.size === size;

        const matchesIncoming = statStable &&
          Boolean(data.contentHash) &&
          local.hash === data.contentHash &&
          (!(data.size > 0) || local.size === data.size);

        if (matchesIncoming) {
          const effectiveMtime = existingFile.stat.mtime || data.mtime || 0;
          const effectiveSize = local.size || existingFile.stat.size || data.size || 0;
          plugin.fileHashManager.setFileHash(normalizedPath, data.contentHash, effectiveMtime, effectiveSize);
          plugin.lastSyncMtime?.set(normalizedPath, effectiveMtime);
          plugin.syncState?.pendingFileSendSnapshots?.delete(normalizedPath);
          plugin.pendingUploadHashes?.delete(normalizedPath);
          plugin.localStorageManager?.savePending?.('pendingUploadHashes', plugin.pendingUploadHashes);
          plugin.websocket?.confirmApplied?.(data.receipt);
          dump(`[FastSync] Attachment already matches server hash, skipping download: ${normalizedPath}`);
          plugin.concurrencyLimiter.releaseSlot(slotKey);
          plugin.recordSyncCompleted('file', data.pageIndex, data.context ?? "");
          return;
        }

        const localDiverged = !statStable ||
          base === null ||
          local.hash !== base ||
          Boolean(plugin.pendingUploadHashes?.has(normalizedPath));

        if (localDiverged) {
          dump(`[FastSync] Skip attachment download, local unsynced edit detected: ${normalizedPath}`);
          SyncLogManager.getInstance().addLog("receive", "FileDownloadConflict",
            `本地附件有未核实的变化，跳过下载并保留本地文件：${normalizedPath}`, "cancelled", normalizedPath);
          plugin.fileSyncTasks.failed++;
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

  dump(`Receive file delete: `, normalizedPath);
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
    const file = plugin.app.vault.getFileByPath(normalizedPath);
    if (file instanceof TFile) {
      if (plugin.fileHashManager?.requiresVerification?.(normalizedPath)) {
        if (plugin.smartSync?.holdRepair?.(normalizedPath)) return;
        throw new Error("附件尚未核对，已阻止远端删除：" + normalizedPath);
      }
      await verifyAttachmentTarget(plugin, file);
      plugin.addIgnoredFile(normalizedPath);
      plugin.lastSyncPathDeleted.add(normalizedPath);
      try {
        await vaultDelete(plugin.app.vault, file);
        if (data.context && data.context === plugin.syncState.activeSyncContext && plugin.syncState.appliedFile) {
          plugin.syncState.appliedFile.delete++;
        }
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
      plugin.fileHashManager.removeFileHash(normalizedPath);
      plugin.lastSyncMtime.delete(normalizedPath);
      plugin.smartSync?.ackStructural?.(normalizedPath);
    }
  }, { maxRetries: 5, retryInterval: 100 }).catch(e => {
    dumpError(`[FastSync] Failed to receiveFileSyncDelete: ${normalizedPath}`, e);
    SyncLogManager.getInstance().addLog('receive', 'FileDelete', e instanceof Error ? e.message : String(e), 'error', normalizedPath);
    plugin.smartSync?.retryTransfer(normalizedPath);
    plugin.fileSyncTasks.failed++;
  });

  await Promise.all(cancelled);
  plugin.recordSyncCompleted('file', data.pageIndex, data.context ?? "");
};

/**
 * 接收服务端文件元数据(mtime)更新通知
 * PR #292 / #298: 不因云预览跳过 mtime 更新，确保本地已存在附件能正确同步时间戳
 */
export const receiveFileSyncMtime = async function (data: ReceiveMtimeMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const normalizedPath = normalizePath(data.path);

  if (isPathExcluded(normalizedPath, plugin) || plugin.smartSync?.holdRepair?.(normalizedPath)) {
    plugin.concurrencyLimiter.releaseSlot(normalizedPath);
    plugin.recordSyncCompleted('file', data.pageIndex, data.context ?? "");
    return;
  }

  dump(`Receive file sync mtime: `, normalizedPath, data.mtime);

  await plugin.lockManager.withLock(normalizedPath, async () => {
    const file = plugin.app.vault.getFileByPath(normalizedPath);
    if (file) {
      if (isLargeBinarySyncRisk(file.stat.size, plugin)) {
        dump(`Skip binary mtime rewrite for large attachment (${describeBinarySyncLimit(plugin)} limit): ${normalizedPath}`, file.stat.size);
        plugin.lastSyncMtime.set(normalizedPath, data.mtime);
        return;
      }
      const snapshot = plugin.syncState.pendingFileSendSnapshots.get(normalizedPath);
      plugin.syncState.pendingFileSendSnapshots.delete(normalizedPath);
      if (snapshot && (snapshot.dirty || snapshot.mtime !== file.stat.mtime || (file.stat.size > 0 && snapshot.size !== file.stat.size))) {
        plugin.fileHashManager.setFileHash(normalizedPath, snapshot.hash, -1, snapshot.size);
        void fileModify(file, plugin, false);
        return;
      }
      const readMtime = file.stat.mtime;
      const readSize = file.stat.size;
      const content = await plugin.app.vault.readBinary(file);
      if (plugin.app.vault.getFileByPath(normalizedPath) !== file || file.stat.mtime !== readMtime || file.stat.size !== readSize) {
        plugin.smartSync?.retryTransfer(normalizedPath);
        return;
      }
      plugin.addIgnoredFile(normalizedPath);
      try {
        await plugin.app.vault.modifyBinary(file, content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) });
        plugin.lastSyncMtime.set(normalizedPath, data.mtime);
        const pendingHash = plugin.pendingUploadHashes.get(normalizedPath);
        if (pendingHash !== undefined) {
          plugin.fileHashManager.setFileHash(normalizedPath, pendingHash, data.mtime, file.stat.size);
          plugin.pendingUploadHashes.delete(normalizedPath);
          plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);
        } else {
          const existingHash = plugin.fileHashManager.getPathHash(normalizedPath);
          if (existingHash !== null) {
            plugin.fileHashManager.setFileHash(normalizedPath, existingHash, data.mtime, file.stat.size);
          }
        }
        plugin.smartSync?.ackStructural?.(normalizedPath);
      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedPath);
        }, 500);
      }
    }
  }, { maxRetries: 5, retryInterval: 100 }).catch(e => {
    dumpError(`[FastSync] Failed to receiveFileSyncMtime: ${normalizedPath}`, e);
    if (!checkAndNotifyCaseConflict(e, normalizedPath, plugin, 'FileMtime')) {
      SyncLogManager.getInstance().addLog('receive', 'FileMtime', e instanceof Error ? e.message : String(e), 'error', normalizedPath);
    }
    plugin.smartSync?.retryTransfer(normalizedPath);
    plugin.fileSyncTasks.failed++;
  });

  if (normalizedPath) plugin.concurrencyLimiter.releaseSlot(normalizedPath);
  const wasSyncPush = normalizedPath
    ? (plugin.syncState.pendingFilePushPaths.delete(normalizedPath) || plugin.syncState.pendingFilePushPageIndex.has(normalizedPath))
    : false;
  const pushPageIndex = normalizedPath ? plugin.syncState.pendingFilePushPageIndex.get(normalizedPath) : undefined;
  if (normalizedPath) plugin.syncState.pendingFilePushPageIndex.delete(normalizedPath);
  const incomingContext = data.context;
  const isSyncRoundMtime =
    data.pageIndex !== undefined ||
    wasSyncPush ||
    (plugin.syncState.activeSyncContext !== null && incomingContext === plugin.syncState.activeSyncContext);
  if (isSyncRoundMtime) {
    plugin.recordSyncCompleted('file', data.pageIndex ?? pushPageIndex);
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
  const tempSession = plugin.fileDownloadSessions.get(tempKey) ?? plugin.fileDownloadSessions.get(`temp_${data.path}`);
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
  const session: FileDownloadSession = {
    path: targetPath,
    receipt: targetPath === normalizedPath && data.contentHash === tempSession.contentHash ? tempSession.receipt : undefined,
    contentHash: data.contentHash ?? tempSession.contentHash,
    ctime: data.ctime,
    mtime: data.mtime,
    lastTime: tempSession.lastTime,
    sessionId: data.sessionId,
    totalChunks: data.totalChunks,
    size: data.size,
    pageIndex: tempSession.pageIndex,
    context: tempSession.context,
    initialSlotKey: tempSession.initialSlotKey,
    ...createDownloadStorage(plugin, data.sessionId, data.size),
  };
  plugin.fileDownloadSessions.set(data.sessionId, session);
  plugin.fileDownloadSessions.delete(tempKey);
  plugin.fileDownloadSessions.delete(`temp_${data.path}`);
  ensureLiveDownloadStallWatchdog(plugin);

  sessionRuntimeMap.set(session, {
    lastActivityAt: Date.now(),
    completing: false,
    localSnapshot: prevRt?.localSnapshot ?? captureLocalFileSnapshot(plugin, normalizedPath),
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
      () => document.hidden || !!plugin.smartSync?.editing() || plugin.syncState.pendingNoteSendSnapshots.size > 0,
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
        await fileModify(file, plugin, false);
        uploadCount++;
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
export const receiveFileSyncRename = async function (data: { oldPath: string; path: string; mtime?: number; ctime?: number; contentHash?: string; lastTime?: number; size?: number; pathHash?: string; pageIndex?: number; context?: string }, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const normalizedOldPath = normalizePath(data.oldPath);
  const normalizedNewPath = normalizePath(data.path);

  if (isPathExcluded(normalizedNewPath, plugin) || isPathExcluded(normalizedOldPath, plugin)) {
    plugin.recordSyncCompleted('file', data.pageIndex, data.context ?? "");
    return;
  }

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

  dump(`Receive file rename:`, normalizedOldPath, "->", normalizedNewPath);

  let downloadingSession: FileDownloadSession | undefined;
  for (const sess of plugin.fileDownloadSessions.values()) {
    if (normalizePath(sess.path) === normalizedOldPath) {
      downloadingSession = sess;
      break;
    }
  }

  if (downloadingSession) {
    dump(`Redirecting active file download session: ${downloadingSession.path} -> ${normalizedNewPath}`);
    downloadingSession.path = normalizedNewPath;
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
    const file = plugin.app.vault.getFileByPath(normalizedOldPath);
    if (file instanceof TFile) {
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

      const oldHasPending = plugin.pendingUploadHashes.has(normalizedOldPath) ||
        Boolean(plugin.fileHashManager?.requiresVerification?.(normalizedOldPath));
      const oldPendingHash = plugin.pendingUploadHashes.get(normalizedOldPath);
      const oldLastSyncMtime = plugin.lastSyncMtime.get(normalizedOldPath);
      const isLargeSource = isLargeBinarySyncRisk(file.stat.size, plugin);
      const sourceMtime = file.stat.mtime;
      const sourceSize = file.stat.size;
      let sourceLocalHash: string | null = null;
      if (!isLargeSource) {
        sourceLocalHash = (!oldHasPending && !plugin.smartSync?.protectLocal?.())
          ? plugin.fileHashManager.getValidHash(normalizedOldPath, sourceMtime, sourceSize)
          : null;
        if (sourceLocalHash === null) {
          sourceLocalHash = await hashFileAsync(plugin.app, normalizedOldPath);
        }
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
          await vaultDelete(plugin.app.vault, targetFile);
        }

        await ensureParentFolder(plugin, normalizedNewPath);
        if (plugin.app.vault.getFileByPath(normalizedOldPath) !== file ||
            file.stat.mtime !== sourceMtime ||
            file.stat.size !== sourceSize) {
          throw new Error(`重命名核对期间附件发生变化，已保留原路径：${normalizedOldPath}`);
        }
        await plugin.app.vault.rename(file, normalizedNewPath);

        // 禁止为了修改时间戳而读取并重写二进制附件内容，防止覆盖并发写入。
        const renamedFile = plugin.app.vault.getFileByPath(normalizedNewPath);
        plugin.fileHashManager.removeFileHash(normalizedOldPath);
        plugin.pendingFileDeleteAcks.delete(normalizedOldPath);
        plugin.lastSyncMtime.delete(normalizedOldPath);

        if (sourceMatchesRemote && data.contentHash) {
          plugin.pendingUploadHashes.delete(normalizedOldPath);
          plugin.pendingUploadHashes.delete(normalizedNewPath);
          plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);
          const nextMtime = renamedFile instanceof TFile ? renamedFile.stat.mtime : 0;
          const nextSize = renamedFile instanceof TFile ? renamedFile.stat.size : 0;
          plugin.fileHashManager.setFileHash(normalizedNewPath, data.contentHash, nextMtime, nextSize);
          if (nextMtime > 0) plugin.lastSyncMtime.set(normalizedNewPath, nextMtime);
          plugin.smartSync?.ackStructural?.(normalizedOldPath, normalizedNewPath);
        } else {
          // 未经核实（如大文件或本地有未上传改动）绝不将远端哈希写入本地哈希缓存，并迁移待同步记录
          plugin.fileHashManager.removeFileHash(normalizedNewPath);
          plugin.pendingUploadHashes.delete(normalizedOldPath);
          const pendingToMigrate = oldPendingHash ?? sourceLocalHash;
          if (pendingToMigrate) {
            plugin.pendingUploadHashes.set(normalizedNewPath, pendingToMigrate);
          }
          plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);
          if (oldLastSyncMtime !== undefined) {
            plugin.lastSyncMtime.set(normalizedNewPath, oldLastSyncMtime);
          }
          plugin.smartSync?.retryTransfer(normalizedNewPath);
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
        if (sizeMatch) {
          if (isLargeBinarySyncRisk(targetFile.stat.size, plugin)) {
            dump(`Skip rename target hash for large attachment (${describeBinarySyncLimit(plugin)} limit): ${normalizedNewPath}`, targetFile.stat.size);
            return;
          }
          const tMtime = targetFile.stat.mtime;
          const tSize = targetFile.stat.size;
          const localContentHash = await hashFileAsync(plugin.app, targetFile.path);
          if (plugin.app.vault.getFileByPath(normalizedNewPath) !== targetFile ||
              targetFile.stat.mtime !== tMtime ||
              targetFile.stat.size !== tSize) {
            throw new Error(`重命名目标附件核对期间发生变化：${normalizedNewPath}`);
          }
          if (data.contentHash && localContentHash === data.contentHash) {
            dump(`Target attachment already exists and matches hash, skipping rename: ${normalizedNewPath}`);
            plugin.fileHashManager.removeFileHash(normalizedOldPath);
            plugin.fileHashManager.setFileHash(normalizedNewPath, data.contentHash, targetFile.stat.mtime, targetFile.stat.size);
            plugin.smartSync?.ackStructural?.(normalizedOldPath, normalizedNewPath);
            return;
          }
        }
      }

      // P0-4: 请求 FileRePush 时绝不提前写入 setFileHash，等实际下载落盘后再写入
      dump(`Local attachment not found for rename, requesting RePush: ${normalizedOldPath} -> ${normalizedNewPath}`);
      plugin.fileHashManager.removeFileHash(normalizedOldPath);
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
      SyncLogManager.getInstance().addLog('receive', 'FileRename', e instanceof Error ? e.message : String(e), 'error', normalizedNewPath);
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
const handleFileChunkDownloadComplete = async function (session: FileDownloadSession, plugin: FastSync) {
  if (session.size < LARGE_TRANSFER) return assembleDownload(session,plugin);
  const task = assemblyTail.then(() => {
    if (plugin.fileDownloadSessions.get(session.sessionId) === session) return assembleDownload(session,plugin);
  });
  assemblyTail = task.catch(() => {});
  return task;
};

const assembleDownload = async function (session: FileDownloadSession, plugin: FastSync) {
  const slotKey = session.initialSlotKey || `download_${session.path}`;
  const rt = sessionRuntimeMap.get(session);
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

    // 逐片读入后立即写入目标缓冲区并释放分片引用，实时扣减 currentDownloadBufferBytes 避免 2x 峰值
    let completeFile = new Uint8Array(Math.max(0, session.size));
    let offset = 0;
    for (let i = 0; i < session.totalChunks; i++) {
      if (rt?.revoked) return;
      let chunk: ArrayBuffer | undefined;
      if (session.tempDir) {
        const chunkPath = normalizePath(`${session.tempDir}/${i}.bin`);
        if (await plugin.app.vault.adapter.exists(chunkPath)) {
          chunk = await plugin.app.vault.adapter.readBinary(chunkPath);
          if (rt?.cipher) chunk = await rt.cipher.open(i,chunk);
        }
      } else if (session.chunks) {
        chunk = session.chunks.get(i);
        if (chunk) {
          session.chunks.delete(i);
          currentDownloadBufferBytes = Math.max(0, currentDownloadBufferBytes - chunk.byteLength);
        }
      }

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

    const finalBytes = offset === completeFile.byteLength ? completeFile : completeFile.slice(0, offset);
    const actualHash = await hashArrayBuffer(finalBytes.buffer, offset === session.size ? session.contentHash : undefined);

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

    const normalizedPath = normalizePath(session.path);
    const contentHash = session.contentHash || actualHash;
    let commitAborted = false;

    await plugin.lockManager.withLock(normalizedPath, async () => {
      // PR #295: 落盘前确认同步仍启用且未断连/卸载
      if (!plugin.settings.syncEnabled || isPluginUnloading || !plugin.websocket.isConnected() || plugin.fileDownloadSessions.get(session.sessionId) !== session) {
        dump(`[FastSync] Abort download commit (sync disabled/disconnected/unloading): ${normalizedPath}`);
        commitAborted = true;
        return;
      }

      const file = plugin.app.vault.getFileByPath(normalizedPath);
      const snapshot = rt?.localSnapshot;
      if (snapshot) {
        const localChangedDuringDownload = snapshot.existed
          ? (!(file instanceof TFile) || file.stat.mtime !== snapshot.mtime || file.stat.size !== snapshot.size)
          : (file !== null);
        if (localChangedDuringDownload) {
          dump(`[FastSync] Abort download commit, local file changed during download: ${normalizedPath}`);
          SyncLogManager.getInstance().addLog('receive', 'FileDownloadConflict', `本地文件在下载期间发生变更，跳过覆盖: ${normalizedPath}`, 'cancelled', normalizedPath);
          commitAborted = true;
          return;
        }
      }

      plugin.addIgnoredFile(normalizedPath);
      try {
        if (file) {
          if (plugin.fileHashManager?.requiresVerification?.(normalizedPath)) {
            throw new Error("附件尚未核对，已保留本地版本：" + normalizedPath);
          }
          await verifyAttachmentTarget(plugin, file, session.contentHash);
          await plugin.app.vault.modifyBinary(file, finalBytes.buffer, { ...(session.ctime > 0 && { ctime: session.ctime }), ...(session.mtime > 0 && { mtime: session.mtime }) });
        } else {
          await ensureParentFolder(plugin, normalizedPath);
          await plugin.app.vault.createBinary(normalizedPath, finalBytes.buffer, { ...(session.ctime > 0 && { ctime: session.ctime }), ...(session.mtime > 0 && { mtime: session.mtime }) });
        }


        const writtenFile = plugin.app.vault.getFileByPath(normalizedPath);
        const effectiveMtime = session.mtime || (writtenFile instanceof TFile ? writtenFile.stat.mtime : 0);
        const effectiveSize = writtenFile instanceof TFile ? writtenFile.stat.size : finalBytes.byteLength;
        plugin.fileHashManager.setFileHash(normalizedPath, contentHash, effectiveMtime, effectiveSize);
        plugin.lastSyncMtime.set(normalizedPath, effectiveMtime);
        plugin.syncState.pendingFileSendSnapshots.delete(normalizedPath);
        plugin.pendingUploadHashes.delete(normalizedPath);
        plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);
        if (session.contentHash === contentHash) plugin.websocket?.confirmApplied?.(session.receipt);
        dump(`Download complete and hash updated for: ${normalizedPath}`, contentHash);
      } finally {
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
    if (!commitAborted) {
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
    if (!checkAndNotifyCaseConflict(e, session.path, plugin, 'FileDownload')) {
      SyncLogManager.getInstance().addOrUpdateLog({
        id: session.sessionId,
        type: 'receive',
        action: 'FileDownload',
        path: session.path,
        status: 'error',
        progress: session.totalChunks === 0 ? 0 : Math.floor((getCompletedDownloadChunks(session) / session.totalChunks) * 100),
        message: `Failed to complete download: ${formatDownloadError(e)}`
      });
    }
    await cleanupFileDownloadSession(plugin, session, true);
  } finally {
    if (!rt?.revoked) plugin.concurrencyLimiter.releaseSlot(slotKey);
  }
};

// 收到 FileRenameAck，优先按 data.path 精确匹配待确认条目，老服务端未下发 path 时回退 FIFO
export const receiveFileRenameAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
  const normalizedPath = data.path ? normalizePath(data.path) : "";
  let pending: { oldPath: string; newPath: string; contentHash: string } | undefined;

  if (normalizedPath) {
    const idx = plugin.pendingFileRenames.findIndex(item => normalizePath(item.newPath) === normalizedPath);
    if (idx !== -1) {
      pending = plugin.pendingFileRenames.splice(idx, 1)[0];
    }
  }
  if (!pending) {
    pending = plugin.pendingFileRenames.shift();
  }

  if (pending) {
    clearFileOpAckWatchdog(plugin, `rename:${normalizePath(pending.newPath)}`);
    const file = plugin.app.vault.getFileByPath(normalizePath(pending.newPath));
    plugin.fileHashManager.setFileHash(pending.newPath, pending.contentHash, file?.stat.mtime || 0, file?.stat.size || 0);
    plugin.fileHashManager.removeFileHash(pending.oldPath);
    plugin.smartSync?.ackStructural?.(pending.oldPath, file ? pending.newPath : undefined);
  }
  plugin.concurrencyLimiter.releaseSlot(normalizedPath || undefined, "file");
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
      lastChunkIndex:next-1, contentHash:snapshot.hash, timestamp:Date.now() }));
  } catch (e) { dumpError("Could not save confirmed upload checkpoint", e); }
}

// 收到 FileUploadAck，将 pending hash 转移到正式 hashManager
export const receiveFileUploadAck = function (data: { lastTime?: number; path?: string; pathHash?: string }, plugin: FastSync) {
  const normalizedPath = data.path ? normalizePath(data.path) : "";
  if (normalizedPath) {
    clearFileAckWatchdog(plugin, normalizedPath, true);
  }
  if (normalizedPath) {
    const snapshot = plugin.syncState.pendingFileSendSnapshots.get(normalizedPath);
    plugin.syncState.pendingFileSendSnapshots.delete(normalizedPath);
    if (plugin.pendingUploadHashes.has(normalizedPath)) {
      const file = plugin.app.vault.getFileByPath(normalizedPath);
      if (snapshot) {
        const statSize = file?.stat.size ?? 0;
        const changed = snapshot.dirty || snapshot.mtime !== file?.stat.mtime || (statSize > 0 && snapshot.size !== statSize);
        plugin.fileHashManager.setFileHash(normalizedPath, snapshot.hash, changed ? -1 : snapshot.mtime, snapshot.size);
        if (changed && file instanceof TFile) void fileModify(file, plugin, false);
        else if (!changed) plugin.smartSync?.ackStructural?.(normalizedPath);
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

// 收到 FileDeleteAck，仅当路径仍在 pending set 中时才从 hashManager 移除
export const receiveFileDeleteAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
  const normalizedPath = data.path ? normalizePath(data.path) : "";
  if (normalizedPath) {
    clearFileOpAckWatchdog(plugin, `delete:${normalizedPath}`);
  }
  if (normalizedPath && plugin.pendingFileDeleteAcks.has(normalizedPath)) {
    plugin.fileHashManager.removeFileHash(normalizedPath);
    plugin.pendingFileDeleteAcks.delete(normalizedPath);
    if (!plugin.app.vault.getFileByPath?.(normalizedPath)) {
      plugin.smartSync?.ackStructural?.(normalizedPath);
    }
  }
  if (normalizedPath) {
    plugin.concurrencyLimiter.releaseSlot(normalizedPath);
  }
};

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
