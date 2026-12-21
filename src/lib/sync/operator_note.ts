import { TFile, TAbstractFile, normalizePath } from "obsidian";

import { ReceiveMessage, ReceiveMtimeMessage, ReceivePathMessage, SyncEndData } from "../utils/types";
import { hashContent, hashContentAsync, dump, dumpError, isPathExcluded, getSafeCtime, vaultDelete, checkAndNotifyCaseConflict, conflictDirectory, ensureConflictDirectory, conflictBackupStem, ensureParentFolder, showSyncNotice } from "../utils/helpers";
import { SyncLogManager } from "./sync_log_manager";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";

// Classify before async reads so disk latency cannot disguise an import burst.
// A short gap restores interactive admission even if earlier sends still await ACKs.
const bursts = new WeakMap<FastSync, {last: number; count: number}>();
const autoMergeRequested = new WeakMap<FastSync, Map<string, number>>();
const LIVE_NOTE_ACK_TIMEOUT_MS = 30000;
const noteAckTimers = new WeakMap<FastSync, Map<string, number>>();
const noteAckDecay = new WeakMap<FastSync, Map<string, number>>();
const noteOpAckTimers = new WeakMap<FastSync, Map<string, number>>();

function clearNoteOpAckWatchdog(plugin: FastSync, key: string): void {
  const timers = noteOpAckTimers.get(plugin);
  const timer = timers?.get(key);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    timers?.delete(key);
  }
}

function scheduleNoteOpAckWatchdog(plugin: FastSync, key: string, onTimeout: () => void): void {
  clearNoteOpAckWatchdog(plugin, key);
  let timers = noteOpAckTimers.get(plugin);
  if (!timers) {
    timers = new Map<string, number>();
    noteOpAckTimers.set(plugin, timers);
  }
  const timer = window.setTimeout(() => {
    noteOpAckTimers.get(plugin)?.delete(key);
    if (plugin.unloaded) return;
    onTimeout();
  }, getNoteAckTimeoutMs(plugin));
  timers.set(key, timer);
}

function getNoteAckTimeoutMs(plugin: FastSync): number {
  const custom = (plugin as FastSync & { liveAckTimeoutMs?: number }).liveAckTimeoutMs;
  return typeof custom === "number" && custom > 0 ? custom : LIVE_NOTE_ACK_TIMEOUT_MS;
}

function getNoteDecayCount(plugin: FastSync, path: string): number {
  return noteAckDecay.get(plugin)?.get(path) ?? 0;
}

function clearNoteAckWatchdog(plugin: FastSync, path: string, resetDecay = false): void {
  const timers = noteAckTimers.get(plugin);
  const timer = timers?.get(path);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    timers?.delete(path);
  }
  if (resetDecay) {
    noteAckDecay.get(plugin)?.delete(path);
  }
}

export function clearAllNoteAckWatchdogs(plugin: FastSync): void {
  const timers = noteAckTimers.get(plugin);
  if (timers) {
    for (const timer of timers.values()) window.clearTimeout(timer);
    timers.clear();
  }
  const opTimers = noteOpAckTimers.get(plugin);
  if (opTimers) {
    for (const timer of opTimers.values()) window.clearTimeout(timer);
    opTimers.clear();
  }
  noteAckDecay.get(plugin)?.clear();
}

export function scheduleNoteAckWatchdog(
  plugin: FastSync,
  normalizedPath: string,
  snapshot: { hash: string; mtime: number; size: number; dirty?: boolean }
): void {
  clearNoteAckWatchdog(plugin, normalizedPath, false);
  let timers = noteAckTimers.get(plugin);
  if (!timers) {
    timers = new Map<string, number>();
    noteAckTimers.set(plugin, timers);
  }
  const timer = window.setTimeout(() => {
    noteAckTimers.get(plugin)?.delete(normalizedPath);
    if (plugin.unloaded) return;
    if (plugin.syncState.pendingNoteSendSnapshots.get(normalizedPath) !== snapshot) return;
    plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
    plugin.concurrencyLimiter.releaseSlot(normalizedPath);
    let decays = noteAckDecay.get(plugin);
    if (!decays) {
      decays = new Map<string, number>();
      noteAckDecay.set(plugin, decays);
    }
    const nextDecay = (decays.get(normalizedPath) ?? 0) + 1;
    decays.set(normalizedPath, nextDecay);
    dump(`[LiveAckWatchdog] NoteModifyAck timeout (${nextDecay}x) for ${normalizedPath}; releasing slot & decaying priority`);
    plugin.smartSync?.retryTransfer(normalizedPath);
    if (snapshot.dirty && plugin.websocket?.isAuth) {
      const latest = plugin.app.vault.getFileByPath(normalizedPath);
      if (latest instanceof TFile) {
        window.setTimeout(() => {
          if (!plugin.unloaded && plugin.websocket?.isAuth) {
            void noteModify(latest, plugin, false);
          }
        }, Math.min(5000, 500 * nextDecay));
      }
    }
  }, getNoteAckTimeoutMs(plugin));
  timers.set(normalizedPath, timer);
}

function notePriority(plugin: FastSync, path: string): { priority: number; bulk: boolean } {
  const decay = getNoteDecayCount(plugin, path);
  let base: number;
  if (plugin.app.workspace?.getActiveFile?.()?.path === path) {
    base = 30;
  } else {
    const now = Date.now();
    const burst = bursts.get(plugin);
    const count = burst && now >= burst.last && now - burst.last < 100 ? burst.count + 1 : 1;
    bursts.set(plugin, {last: now, count});
    base = count > 8 ? 5 : 20;
  }
  // 随 ACK 超时次数递增持续降低优先级并降级为 bulk，防止慢/异常文件阻塞其他正常文件同步
  const priority = Math.max(-30, base - decay * 10);
  return { priority, bulk: priority <= 5 || decay > 0 };
}

/**
 * 笔记修改事件处理
 */
export const noteModify = async function (file: TAbstractFile, plugin: FastSync, eventEnter: boolean = false) {
  if (plugin.smartSync?.holdRepair?.(normalizePath(file.path))) return;
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
  if (!(file instanceof TFile)) return;
  const normalizedPath = normalizePath(file.path);
  if (!normalizedPath.toLowerCase().endsWith(".md")) return;
  if (eventEnter && plugin.isIgnoredFile(normalizedPath)) return;
  if (isPathExcluded(normalizedPath, plugin)) return;

  // Issue #276: 处于未解决冲突状态的笔记禁止自动上传，避免静默覆盖其他设备
  if (plugin.syncState.conflictedPaths.has(normalizedPath)) {
    dump(`Note modify skipped (pending conflict resolution): ${normalizedPath}`);
    return;
  }

  const { priority, bulk } = notePriority(plugin, normalizedPath);
  const sentToSocket = await plugin.lockManager.withLock(normalizedPath, async () => {
    const latestFile = plugin.app.vault.getFileByPath(normalizedPath);
    if (!(latestFile instanceof TFile)) return;
    if (plugin.syncState.conflictedPaths.has(normalizedPath)) return;

    if (latestFile.stat.size > (plugin.settings.noteSyncLimit ?? 20) * 1048576) return;
    // The wire ACK identifies a path, not a version. Keep exactly one version in flight.
    const inFlight = plugin.syncState.pendingNoteSendSnapshots.get(normalizedPath);
    if (inFlight) {
      inFlight.dirty = true;
      return;
    }

    // Admit before reading so a directory import cannot start hundreds of
    // concurrent reads. Only an accepted send transfers ownership to its ACK.
    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath, false, priority, "default", bulk);
    if (!acquired) return;
    let ownedByAck = false;
    try {
      if (plugin.app.vault.getFileByPath(normalizedPath) !== latestFile ||
          plugin.syncState.conflictedPaths.has(normalizedPath) ||
          latestFile.stat.size > (plugin.settings.noteSyncLimit ?? 20) * 1048576) return;
      const baseHash = plugin.fileHashManager.getPathHash(normalizedPath);
      const lastSyncMtime = plugin.lastSyncMtime.get(normalizedPath);

      let sendMtime = latestFile.stat.mtime;
      let sendSize = latestFile.stat.size;

      // 实时修改推送始终读取最新内容并直接计算内容哈希，避免同毫秒同字节长度改动（如切换复选框 - [ ] -> - [x] 或快速连续写入）
      // 命中 (mtime, size) 缓存导致发送新内容却携带旧哈希
      let content = await plugin.app.vault.read(latestFile);
      if (latestFile.stat.mtime !== sendMtime || latestFile.stat.size !== sendSize) {
        sendMtime = latestFile.stat.mtime;
        sendSize = latestFile.stat.size;
        content = await plugin.app.vault.read(latestFile);
      }
      const contentHash = await hashContentAsync(content);
      const finalMtime = sendMtime;
      const finalSize = sendSize;
      if (finalSize > (plugin.settings.noteSyncLimit ?? 20) * 1048576) return;

      if (contentHash === baseHash && (lastSyncMtime !== undefined && lastSyncMtime === finalMtime)) {
        dump(`Note modify intercepted (content hash & mtime match): ${normalizedPath}`);
        return;
      }

      const data = {
        vault: plugin.settings.vault,
        ctime: getSafeCtime(latestFile.stat),
        mtime: finalMtime,
        path: normalizedPath,
        pathHash: hashContent(normalizedPath),
        content: content,
        contentHash: contentHash,
        // 始终传递 baseHash 信息，如果不可用则标记 baseHashMissing
        ...(baseHash !== null ? { baseHash } : { baseHashMissing: true }),
      };

      const earlier = plugin.syncState.pendingNoteSendSnapshots.get(normalizedPath);
      if (earlier) {
        earlier.dirty = true;
        ownedByAck = true;
        return;
      }
      if (contentHash !== baseHash) {
        // 新建操作覆盖删除意图，清除 pending 防止晚到的 Ack 错误删除新文件 hash
        plugin.pendingNoteDeleteAcks.delete(normalizedPath);
        plugin.pendingNoteModifies.set(normalizedPath, contentHash);
        plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
      }
      const sentSnapshot = {
        hash: contentHash,
        mtime: finalMtime,
        size: finalSize,
      };
      plugin.syncState.pendingNoteSendSnapshots.set(normalizedPath, sentSnapshot);

      let sent;
      try {
        sent = await plugin.websocket.SendMessage("NoteModify", data);
      } catch (error) {
        plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
        throw error;
      }
      if (!sent) {
        plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
        dump(`Note modify send failed (not connected/cancelled): ${normalizedPath}`);
        return;
      }
      dump(`Note modify send`, data.path, data.contentHash, data.mtime, data.pathHash);
      scheduleNoteAckWatchdog(plugin, normalizedPath, sentSnapshot);
      ownedByAck = true;
      return true;
    } finally {
      if (!ownedByAck) plugin.concurrencyLimiter.releaseSlot(normalizedPath);
    }
  }, { maxRetries: 5, retryInterval: 50 });
  return sentToSocket === true;
};

/**
 * 笔记删除事件处理
 */
export const noteDelete = async function (file: TAbstractFile, plugin: FastSync, eventEnter: boolean = false) {
  if (plugin.smartSync?.holdRepair?.(normalizePath(file.path))) return;
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
  if (!(file instanceof TFile)) return;
  const normalizedPath = normalizePath(file.path);
  if (!normalizedPath.toLowerCase().endsWith(".md")) return;
  if (eventEnter && plugin.isIgnoredFile(normalizedPath)) return;
  if (isPathExcluded(normalizedPath, plugin)) return;

  // --- 新增：删除拦截 ---
  if (plugin.lastSyncPathDeleted.has(normalizedPath)) {
    dump(`Note delete intercepted: ${normalizedPath}`);
    return;
  }

  await plugin.lockManager.withLock(normalizedPath, async () => {
    // 清理可能存在的待确认上传记录，避免 pending map 内存泄漏
    plugin.pendingNoteModifies.delete(normalizedPath);
    plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
    clearNoteAckWatchdog(plugin, normalizedPath, false);
    plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);

    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath, false, 20);
    if (!acquired) return;

    const data = {
      vault: plugin.settings.vault,
      path: normalizedPath,
      pathHash: hashContent(normalizedPath),
    };
    const sent = await plugin.websocket.SendMessage("NoteDelete", data, undefined, () => {
      // 消息真正写入 TCP 缓冲区后加入 pending set，等待 NoteDeleteAck 再删 hash
      plugin.pendingNoteDeleteAcks.add(normalizedPath);
    });
    if (!sent) {
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      return;
    }
    scheduleNoteOpAckWatchdog(plugin, `delete:${normalizedPath}`, () => {
      if (!plugin.pendingNoteDeleteAcks.has(normalizedPath)) return;
      dump(`[LiveAckWatchdog] NoteDeleteAck timeout for ${normalizedPath}; releasing slot`);
      plugin.pendingNoteDeleteAcks.delete(normalizedPath);
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      plugin.smartSync?.retryTransfer(normalizedPath);
    });
    dump(`Note delete send`, normalizedPath);
  }, { maxRetries: 3, retryInterval: 50 });
};

/**
 * 按路径字符串发送笔记删除消息（用于无法获取 TFile 对象的场景，如 rename 后旧路径已不存在）
 * Send note delete message by path string (for scenarios where TFile object is unavailable, e.g., old path after rename)
 */
export const noteDeleteByPath = async function (filePath: string, plugin: FastSync) {
  if (plugin.smartSync?.holdRepair?.(normalizePath(filePath))) return;
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
  const normalizedPath = normalizePath(filePath);
  if (!normalizedPath.toLowerCase().endsWith(".md")) return;
  if (isPathExcluded(normalizedPath, plugin)) return;
  if (plugin.lastSyncPathDeleted.has(normalizedPath)) return;

  await plugin.lockManager.withLock(normalizedPath, async () => {
    // 清理可能存在的待确认上传记录，避免 pending map 内存泄漏
    plugin.pendingNoteModifies.delete(normalizedPath);
    plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
    clearNoteAckWatchdog(plugin, normalizedPath, false);
    plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);

    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath, false, 20);
    if (!acquired) return;

    const sent = await plugin.websocket.SendMessage("NoteDelete", {
      vault: plugin.settings.vault,
      path: normalizedPath,
      pathHash: hashContent(normalizedPath),
    }, undefined, () => {
      plugin.pendingNoteDeleteAcks.add(normalizedPath);
    });
    if (!sent) {
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      return;
    }
    scheduleNoteOpAckWatchdog(plugin, `delete:${normalizedPath}`, () => {
      if (!plugin.pendingNoteDeleteAcks.has(normalizedPath)) return;
      dump(`[LiveAckWatchdog] NoteDeleteAck timeout for ${normalizedPath}; releasing slot`);
      plugin.pendingNoteDeleteAcks.delete(normalizedPath);
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      plugin.smartSync?.retryTransfer(normalizedPath);
    });
    dump(`Note delete by path send`, normalizedPath);
  }, { maxRetries: 3, retryInterval: 50 });
};

/**
 * 笔记重命名事件处理
 */
export const noteRename = async function (file: TAbstractFile, oldfile: string, plugin: FastSync, eventEnter: boolean = false) {
  if (plugin.smartSync?.holdRepair?.(normalizePath(file.path)) || plugin.smartSync?.holdRepair?.(normalizePath(oldfile))) return;
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
  if (!(file instanceof TFile)) return;
  const normalizedNewPath = normalizePath(file.path);
  const normalizedOldPath = normalizePath(oldfile);
  if (!normalizedNewPath.toLowerCase().endsWith(".md")) return;
  if (eventEnter && plugin.isIgnoredFile(normalizedNewPath)) return;
  const newExcluded = isPathExcluded(normalizedNewPath, plugin);
  const oldExcluded = isPathExcluded(normalizedOldPath, plugin);

  // Cross-exclusion-boundary rename handling
  // 跨排除边界重命名处理
  if (newExcluded && !oldExcluded) {
    // Moving from normal folder to excluded folder: delete old path on server
    void noteDeleteByPath(normalizedOldPath, plugin);
    return;
  }
  if (!newExcluded && oldExcluded) {
    // Moving from excluded folder to normal folder: create new note on server
    void noteModify(file, plugin, true);
    return;
  }
  if (newExcluded && oldExcluded) {
    return;
  }

  // --- 新增：重命名拦截 ---
  if (plugin.lastSyncPathRenamed.has(normalizedNewPath)) {
    dump(`Note rename intercepted: ${normalizedNewPath}`);
    return;
  }

  // 重命名涉及两个路径，我们锁定新路径，旧路径由调用方或原子性保证
  await plugin.lockManager.withLock(normalizedNewPath, async () => {
    let contentHash = plugin.fileHashManager.getPathHash(normalizedOldPath);
    if (contentHash == null) {
      const content: string = await plugin.app.vault.read(file);
      contentHash = await hashContentAsync(content);
    }

    const data = {
      vault: plugin.settings.vault,
      path: normalizedNewPath,
      pathHash: hashContent(normalizedNewPath),
      oldPath: normalizedOldPath,
      oldPathHash: hashContent(normalizedOldPath),
    };

    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedNewPath, true, 20, "note");
    if (!acquired) return;

    // 将重命名信息存入 Map（key 为 newPath），等待服务端 NoteRenameAck 按 path 精确匹配后再更新 hashManager
    const pendingRename = { oldPath: normalizedOldPath, newPath: normalizedNewPath, contentHash };
    plugin.pendingNoteRenames.set(normalizedNewPath, pendingRename);
    const sent = await plugin.websocket.SendMessage("NoteRename", data);
    if (!sent) {
      plugin.pendingNoteRenames.delete(normalizedNewPath);
      plugin.concurrencyLimiter.releaseSlot(normalizedNewPath, "note");
      return;
    }
    scheduleNoteOpAckWatchdog(plugin, `rename:${normalizedNewPath}`, () => {
      if (plugin.pendingNoteRenames.get(normalizedNewPath) !== pendingRename) return;
      dump(`[LiveAckWatchdog] NoteRenameAck timeout for ${normalizedNewPath}; releasing slot`);
      plugin.pendingNoteRenames.delete(normalizedNewPath);
      plugin.concurrencyLimiter.releaseSlot(normalizedNewPath, "note");
      plugin.smartSync?.retryTransfer(normalizedNewPath);
    });
    dump(`Note rename send`, data.path, data.pathHash);
  }, { maxRetries: 5, retryInterval: 50 });
};

/**
 * 接收服务端笔记修改通知
 */
function guardNote(plugin: FastSync, file: TFile) {
  const context = plugin.syncState.activeSyncContext, socket = plugin.websocket?.ws;
  const path = file.path, {mtime, size} = file.stat;
  return () => {
    if (plugin.unloaded || context !== plugin.syncState.activeSyncContext || socket !== plugin.websocket?.ws ||
        file !== plugin.app.vault.getFileByPath(path) || file.stat.mtime !== mtime || file.stat.size !== size)
      throw Error("核对期间笔记发生变化，已保留本地文件：" + path);
  };
}

// 在等待路径锁前绑定消息归属，实时广播不依赖普通同步轮次。
// Bind before queueing. Live broadcasts are socket-scoped and cannot enter a mirror.
function noteDeliveryGuard(plugin: FastSync, data: ReceiveMessage) {
  const socket = plugin.websocket?.ws;
  const paged = !!data.context || data.pageIndex !== undefined;
  const context = data.context || plugin.syncState.activeSyncContext;
  return () => !plugin.unloaded && plugin.settings.syncEnabled !== false &&
    socket === plugin.websocket?.ws && (socket?.readyState === undefined || socket.readyState === 1) &&
    (paged ? !!context && context === plugin.syncState.activeSyncContext : !plugin.syncState.direction);
}

export const receiveNoteSyncModify = async function (data: ReceiveMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const current = noteDeliveryGuard(plugin, data);
  if (!current()) return;
  const normalizedPath = normalizePath(data.path);
  if (isPathExcluded(normalizedPath, plugin)) {
    plugin.recordSyncCompleted('note', data.pageIndex, data.context ?? "");
    return;
  }
  dump(`Receive note modify:`, normalizedPath, data.contentHash, data.mtime, data.pathHash);

  try {
    await plugin.lockManager.withLock(normalizedPath, async () => {
      if (!current()) return;
      const file = plugin.app.vault.getFileByPath(normalizedPath);
      plugin.addIgnoredFile(normalizedPath);
      try {
        if (file) {
          if (plugin.smartSync?.holdRepair?.(normalizedPath)) return;
          // Compare the actual target when the inventory is partial, even
          // after restart when there is no in-memory mtime for this note.
          // Fail-safe：写盘前检查本地是否有未推送的编辑，避免服务端推送盲覆盖用户刚做的改动
          const checkTarget = guardNote(plugin, file);
          const verify = plugin.fileHashManager?.requiresVerification?.(normalizedPath);
          const hasPendingLocalEdit = plugin.pendingNoteModifies.has(normalizedPath) || verify;
          let hasDivergedSinceLastSync = false;
          let computedLocalHash: string | null = null;

          const getLocalHash = async (): Promise<string> => {
            if (computedLocalHash !== null) return computedLocalHash;
            const cached = verify || plugin.smartSync?.protectLocal?.() ? null : plugin.fileHashManager.getValidHash(normalizedPath, file.stat.mtime, file.stat.size);
            if (cached !== null) {
              computedLocalHash = cached;
              return cached;
            }
            const localContent = await plugin.app.vault.read(file);
            computedLocalHash = await hashContentAsync(localContent);
            checkTarget();
            return computedLocalHash;
          };

          if (!hasPendingLocalEdit) {
            const knownSyncMtime = plugin.lastSyncMtime.get(normalizedPath);
            const localMtimeIsNewer = knownSyncMtime !== undefined && file.stat.mtime > knownSyncMtime;
            if (plugin.smartSync?.protectLocal?.() || localMtimeIsNewer || plugin.settings.offlineSyncStrategy === "manualMerge") {
              const knownBaseHash = plugin.fileHashManager.getPathHash(normalizedPath);
              const localContentHash = await getLocalHash();
              if (!current()) return;
              hasDivergedSinceLastSync = localContentHash !== knownBaseHash;
            }
          }

          if (plugin.syncState.direction !== "pull" && (hasPendingLocalEdit || hasDivergedSinceLastSync || plugin.syncState.conflictedPaths.has(normalizedPath))) {
            // Issue #306: 若本地内容哈希与服务端一致，说明双方已天然收敛，无需制造误报冲突
            const localContentHash = await getLocalHash();
            if (!current()) return;
            if (data.contentHash && localContentHash === data.contentHash) {
              dump(`[FastSync] Local note already matches server hash, converging cleanly: ${normalizedPath}`);
              plugin.fileHashManager.setFileHash(normalizedPath, data.contentHash, data.mtime || file.stat.mtime, file.stat.size);
              plugin.lastSyncMtime.set(normalizedPath, data.mtime || file.stat.mtime);
              plugin.pendingNoteModifies.delete(normalizedPath);
              plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
              clearNoteAckWatchdog(plugin, normalizedPath, false);
              plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
              plugin.pendingNoteDeleteAcks.delete(normalizedPath);
              SyncLogManager.getInstance().resolveFailures?.(["NoteManualMergeConflict","NoteModifyConflict","NoteModify"],normalizedPath);
              plugin.syncState.dropConflict(
                normalizedPath,
                () => plugin.localStorageManager.setConflictedPaths(plugin.syncState.conflictedPaths),
                () => plugin.statusBarManager.updateConflictBadge()
              );
              autoMergeRequested.get(plugin)?.delete(normalizedPath);
              return;
            }

            const strategy = plugin.settings.offlineSyncStrategy;
            const autoMergeStrategy = strategy === "ignoreTimeMerge" || strategy === "newTimeMerge";
            if (autoMergeStrategy && !plugin.syncState.conflictedPaths.has(normalizedPath) && !plugin.settings.readonlySyncEnabled && plugin.websocket?.isAuth && plugin.smartSync?.requestMerge) {
              let reqMap = autoMergeRequested.get(plugin);
              if (!reqMap) {
                reqMap = new Map<string, number>();
                autoMergeRequested.set(plugin, reqMap);
              }
              const lastReq = reqMap.get(normalizedPath) || 0;
              if (Date.now() - lastReq > 10_000) {
                reqMap.set(normalizedPath, Date.now());
                dump(`[FastSync] Local edit diverged under ${strategy}; deferring overwrite to server 3-way merge: ${normalizedPath}`);
                plugin.smartSync.requestMerge(normalizedPath);
                return;
              }
            }

            dump(`[FastSync] Skip overwrite, local unsynced edit detected: ${normalizedPath}`);

            // 将服务端最新推送的内容写入/更新到远端备份文件 xxx.remote.md，并持久化 .meta.json 保存 serverHash
            try {
              const adapter = plugin.app.vault.adapter;
              const conflictDir = conflictDirectory(plugin);
              const stem = conflictBackupStem(normalizedPath);
              const baseBackupPath = `${conflictDir}/${stem}.base.md`;
              const remoteBackupPath = `${conflictDir}/${stem}.remote.md`;
              const metaBackupPath = `${conflictDir}/${stem}.meta.json`;

              await ensureConflictDirectory(plugin, conflictDir);
              if (!current()) return;

              await adapter.write(remoteBackupPath, data.content || "");
              if (!current()) return;
              await adapter.write(metaBackupPath, JSON.stringify({
                path: normalizedPath,
                serverHash: data.contentHash || "",
                updatedAt: Date.now(),
              }));

              if (current() && !(await adapter.exists(baseBackupPath))) {
                const localContent = await plugin.app.vault.read(file);
                if (!current()) return;
                await adapter.write(baseBackupPath, localContent);
              }

              dump(`[FastSync] Updated remote backup file for conflict: ${remoteBackupPath}`);
            } catch (err) {
              dumpError(`[FastSync] Failed to update remote backup file: ${normalizedPath}`, err);
            }

            if (!current()) return;
            // 保持在冲突列表中并刷新状态栏
            const wasConflicted = plugin.syncState.conflictedPaths.has(normalizedPath);
            plugin.syncState.conflictedPaths.add(normalizedPath);
            plugin.syncState.newConflictedPathsThisRound.add(normalizedPath);
            plugin.localStorageManager.setConflictedPaths(plugin.syncState.conflictedPaths);
            plugin.statusBarManager.updateConflictBadge();
            if (!wasConflicted) {
              showSyncNotice($("ui.status.conflict_protected_modify", { path: normalizedPath }), 8000, { tone: "warning" });
            }

            SyncLogManager.getInstance().addLog('receive', 'NoteModifyConflict', `本地存在未同步的改动，跳过服务端覆盖，等待下一轮同步处理冲突: ${normalizedPath}`, 'cancelled', normalizedPath);
            return;
          }

          if (!current()) return;
          checkTarget();
          await plugin.app.vault.modify(file, data.content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) });
        } else {
          await ensureParentFolder(plugin, normalizedPath);
          if (!current()) return;
          await plugin.app.vault.create(normalizedPath, data.content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) });
        }
        if (!current()) return;

        // 服务端推送笔记更新，更新哈希表(使用内容哈希)
        if (data.context && data.context === plugin.syncState.activeSyncContext && plugin.syncState.appliedNote) {
          plugin.syncState.appliedNote.modify++;
        }
        const updatedFile = plugin.app.vault.getFileByPath(normalizedPath);
        plugin.fileHashManager.setFileHash(normalizedPath, data.contentHash, data.mtime, updatedFile?.stat.size || 0);
        // 记录同步后的 mtime 用于拦截
        plugin.lastSyncMtime.set(normalizedPath, data.mtime);
        // 服务端版本已覆盖本地，清理 pending 避免增量过滤器旁路导致该笔记无限重传
        plugin.pendingNoteModifies.delete(normalizedPath);
        plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
        plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
        // 服务端推送新内容说明该路径已被创建/更新，清理可能残留的 deleteAck pending
        plugin.pendingNoteDeleteAcks.delete(normalizedPath);
        SyncLogManager.getInstance().resolveFailures?.(["NoteModify","NoteSyncModify"],normalizedPath,plugin.settings.vault,"receive");
        plugin.websocket?.confirmApplied?.(data.receipt);
      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedPath);
        }, 500);
      }
    }, { maxRetries: 5, retryInterval: 100 });
  } catch (e) {
    if (!current()) return;
    dumpError(`[FastSync] Failed to receiveNoteSyncModify: ${normalizedPath}`, e);
    if (!checkAndNotifyCaseConflict(e, normalizedPath, plugin, 'NoteModify')) {
      SyncLogManager.getInstance().addLog('receive', 'NoteModify', e instanceof Error ? e.message : String(e), 'error', normalizedPath);
    }
    plugin.smartSync?.retryTransfer(normalizedPath);
    plugin.noteSyncTasks.failed++;
  } finally {
    if (current()) plugin.recordSyncCompleted('note', data.pageIndex, data.context ?? "");
  }
};

/**
 * 接收服务端请求上传笔记
 */
export const receiveNoteUpload = async function (data: ReceivePathMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const normalizedPath = normalizePath(data.path);
  if (plugin.settings.readonlySyncEnabled || plugin.smartSync?.holdRepair?.(normalizedPath)) {
    dump(`Read-only mode: Intercepted note upload request for ${normalizedPath}`);
    plugin.recordSyncCompleted('note', data.pageIndex, data.context ?? "");
    return;
  }
  if (isPathExcluded(normalizedPath, plugin)) {
    plugin.recordSyncCompleted('note', data.pageIndex, data.context ?? "");
    return;
  }
  dump(`Receive note need push:`, normalizedPath);
  if (!normalizedPath.toLowerCase().endsWith(".md")) {
    plugin.recordSyncCompleted('note', data.pageIndex, data.context ?? "");
    return;
  }
  const file = plugin.app.vault.getFileByPath(normalizedPath);
  if (!file || file.stat.size > (plugin.settings.noteSyncLimit ?? 20) * 1048576) {
    plugin.recordSyncCompleted('note', data.pageIndex, data.context ?? "");
    return;
  }

  let slotAcquired = false;
  try {
    const baseHash = plugin.fileHashManager.getPathHash(normalizedPath);
    const readMtime = file.stat.mtime;
    const readSize = file.stat.size;
    const content = await plugin.app.vault.read(file);
    const contentHash = await hashContentAsync(content);

    if (content.length === 0) {
      dump(`Empty note upload: ${normalizedPath}`);
    }

    const sendMtime = readMtime;
    const sendSize = readSize;

    const sendData = {
      vault: plugin.settings.vault,
      ctime: getSafeCtime(file.stat),
      mtime: sendMtime,
      path: normalizedPath,
      pathHash: hashContent(normalizedPath),
      content: content,
      contentHash: contentHash,
      // 始终传递 baseHash 信息，如果不可用则标记 baseHashMissing
      ...(baseHash !== null ? { baseHash } : { baseHashMissing: true }),
    };

    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath);
    if (!acquired) {
      dump(`Note upload aborted (concurrency slot cancelled): ${normalizedPath}`);
      return;
    }
    if (data.context && data.context !== plugin.syncState.activeSyncContext) {
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      return;
    }
    const inFlight = plugin.syncState.pendingNoteSendSnapshots.get(normalizedPath);
    if (inFlight) {
      // An overlapping live write already owns the ACK. Keep the page retryable.
      if (inFlight.context !== data.context || inFlight.hash !== contentHash) {
        inFlight.dirty = true;
        plugin.smartSync?.retryTransfer(normalizedPath);
        plugin.noteSyncTasks.failed++;
        plugin.recordSyncCompleted('note', data.pageIndex, data.context ?? "");
      }
      return;
    }
    slotAcquired = true;

    // 登记 NeedPush 驱动的上传状态，便于 ACK 到达时区分同步轮次与用户 live-edit
    plugin.syncState.pendingNotePushPaths.add(normalizedPath);
    if (data.pageIndex !== undefined) {
      plugin.syncState.pendingNotePushPageIndex.set(normalizedPath, data.pageIndex);
    }
    plugin.pendingNoteModifies.set(normalizedPath, contentHash);
    plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
    plugin.syncState.pendingNoteSendSnapshots.set(normalizedPath, {
      hash: contentHash,
      mtime: sendMtime,
      size: sendSize,
      context: data.context,
    });

    const pushContext = (data as ReceivePathMessage & { context?: string }).context || plugin.syncState.activeSyncContext || undefined;
    const sent = await plugin.websocket.SendMessage("NoteModify", sendData, undefined, undefined, pushContext);
    if (!sent) {
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      slotAcquired = false;
      plugin.syncState.pendingNotePushPaths.delete(normalizedPath);
      plugin.syncState.pendingNotePushPageIndex.delete(normalizedPath);
      plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
      plugin.smartSync?.retryTransfer(normalizedPath);
      plugin.noteSyncTasks.failed++;
      plugin.recordSyncCompleted('note', data.pageIndex, data.context ?? "");
      dump(`Note upload failed to send: ${normalizedPath}`);
      return;
    }
    dump(`Note modify send`, sendData.path, sendData.contentHash, sendData.mtime, sendData.pathHash);
  } catch (e) {
    dumpError(`[FastSync] Failed to receiveNoteUpload: ${normalizedPath}`, e);
    if (slotAcquired) {
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
    }
    plugin.syncState.pendingNotePushPaths.delete(normalizedPath);
    plugin.syncState.pendingNotePushPageIndex.delete(normalizedPath);
    plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
    SyncLogManager.getInstance().addLog('send', 'NoteModify', e instanceof Error ? e.message : String(e), 'error', normalizedPath);
    plugin.smartSync?.retryTransfer(normalizedPath);
    plugin.noteSyncTasks.failed++;
    plugin.recordSyncCompleted('note', data.pageIndex, data.context ?? "");
  }
};

/**
 * 接收服务端笔记元数据(mtime)更新通知
 */
export const receiveNoteSyncMtime = async function (data: ReceiveMtimeMessage & { context?: string }, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const normalizedPath = normalizePath(data.path);
  if (isPathExcluded(normalizedPath, plugin) || plugin.smartSync?.holdRepair?.(normalizedPath)) {
    plugin.concurrencyLimiter.releaseSlot(normalizedPath);
    plugin.recordSyncCompleted('note', data.pageIndex, data.context ?? "");
    return;
  }
  dump(`Receive note sync mtime:`, normalizedPath, data.mtime);

  try {
    await plugin.lockManager.withLock(normalizedPath, async () => {
      const file = plugin.app.vault.getFileByPath(normalizedPath);
      if (file) {
        const snapshot = plugin.syncState.pendingNoteSendSnapshots.get(normalizedPath);
        if (!data.context && data.pageIndex === undefined) snapshot?.onAccepted?.();
        if (snapshot && (snapshot.dirty || file.stat.mtime !== snapshot.mtime || file.stat.size !== snapshot.size)) {
          plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
          plugin.fileHashManager.setFileHash(normalizedPath, snapshot.hash, -1, snapshot.size);
          void noteModify(file, plugin, false);
          return;
        }
        const readMtime = file.stat.mtime;
        const readSize = file.stat.size;
        const content: string = await plugin.app.vault.read(file);
        const currentFile = plugin.app.vault.getFileByPath(normalizedPath);
        if (currentFile !== file || file.stat.mtime !== readMtime || file.stat.size !== readSize) {
          plugin.smartSync?.retryTransfer(normalizedPath);
          return;
        }
        plugin.addIgnoredFile(normalizedPath);
        try {
          await plugin.app.vault.modify(file, content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) });
          // 记录 mtime
          plugin.lastSyncMtime.set(normalizedPath, data.mtime);
          // 服务端走 UpdateMtime 说明内容 hash 与客户端一致，更新 hashManager 缓存的 mtime（含 pendingHash === undefined 场景）
          const pendingHash = plugin.pendingNoteModifies.get(normalizedPath);
          if (pendingHash !== undefined) {
            plugin.fileHashManager.setFileHash(normalizedPath, pendingHash, data.mtime, file.stat.size);
            plugin.pendingNoteModifies.delete(normalizedPath);
            plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
          } else {
            const existingHash = plugin.fileHashManager.getPathHash(normalizedPath);
            if (existingHash !== null) {
              plugin.fileHashManager.setFileHash(normalizedPath, existingHash, data.mtime, file.stat.size);
            }
          }
          plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
          plugin.smartSync?.ackStructural?.(normalizedPath);
        } finally {
          window.setTimeout(() => {
            plugin.removeIgnoredFile(normalizedPath);
          }, 500);
        }
      }
    }, { maxRetries: 5, retryInterval: 100 });
  } catch (e) {
    dumpError(`[FastSync] Failed to receiveNoteSyncMtime: ${normalizedPath}`, e);
    if (!checkAndNotifyCaseConflict(e, normalizedPath, plugin, 'NoteMtime')) {
      SyncLogManager.getInstance().addLog('receive', 'NoteMtime', e instanceof Error ? e.message : String(e), 'error', normalizedPath);
    }
    plugin.smartSync?.retryTransfer(normalizedPath);
    plugin.noteSyncTasks.failed++;
  } finally {
    // Issue #279 / P1-7: 服务端对 NoteModify 回复 NoteSyncMtime 时必须释放并发槽位
    plugin.concurrencyLimiter.releaseSlot(normalizedPath);
    const wasSyncPush =
      plugin.syncState.pendingNotePushPaths.delete(normalizedPath) ||
      plugin.syncState.pendingNotePushPageIndex.has(normalizedPath);
    const pushPageIndex = data.pageIndex ?? plugin.syncState.pendingNotePushPageIndex.get(normalizedPath);
    plugin.syncState.pendingNotePushPageIndex.delete(normalizedPath);

    const isSyncRoundMtime =
      data.pageIndex !== undefined ||
      wasSyncPush ||
      (plugin.syncState.activeSyncContext !== null && typeof data.context === "string" && data.context === plugin.syncState.activeSyncContext);
    if (isSyncRoundMtime) {
      plugin.recordSyncCompleted('note', pushPageIndex);
    }
  }
};

/**
 * 接收服务端笔记删除通知
 */
export const receiveNoteSyncDelete = async function (data: ReceiveMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const current = noteDeliveryGuard(plugin, data);
  if (!current()) return;
  const normalizedPath = normalizePath(data.path);
  if (isPathExcluded(normalizedPath, plugin)) {
    plugin.recordSyncCompleted('note', data.pageIndex, data.context ?? "");
    return;
  }
  dump(`Receive note delete:`, normalizedPath, data.mtime, data.pathHash);

  try {
    await plugin.lockManager.withLock(normalizedPath, async () => {
      if (!current()) return;
      const file = plugin.app.vault.getFileByPath(normalizedPath);
      if (file instanceof TFile) {
        if (plugin.smartSync?.holdRepair?.(normalizedPath)) return;
        // Issue #306 / P1-11: 若本地存在冲突、未同步编辑，或 manualMerge 策略下本地已偏离同步基准，则保护本地文件不静默删除
        const isConflicted = plugin.syncState.conflictedPaths.has(normalizedPath);
        const hasPendingLocal = plugin.pendingNoteModifies.has(normalizedPath) ||
          plugin.fileHashManager?.requiresVerification?.(normalizedPath);
        let hasDivergedManualMerge = false;
        if (!isConflicted && !hasPendingLocal && (plugin.smartSync?.protectLocal?.() || plugin.settings.offlineSyncStrategy === "manualMerge")) {
          const knownBaseHash = plugin.fileHashManager.getPathHash(normalizedPath);
          let localHash = plugin.smartSync?.protectLocal?.() ? null : plugin.fileHashManager.getValidHash(normalizedPath, file.stat.mtime, file.stat.size);
          if (localHash === null) {
            const checkTarget = guardNote(plugin, file);
            const localContent = await plugin.app.vault.read(file);
            localHash = await hashContentAsync(localContent);
            checkTarget();
          }
          if (knownBaseHash === null || localHash !== knownBaseHash) {
            hasDivergedManualMerge = true;
          }
        }

        if (!current()) return;
        if (isConflicted || hasPendingLocal || hasDivergedManualMerge) {
          dump(`[FastSync] Protect local note from remote delete (unsynced edits/conflict): ${normalizedPath}`);
          plugin.syncState.conflictedPaths.add(normalizedPath);
          plugin.syncState.newConflictedPathsThisRound.add(normalizedPath);
          plugin.localStorageManager.setConflictedPaths(plugin.syncState.conflictedPaths);
          plugin.statusBarManager.updateConflictBadge();
          SyncLogManager.getInstance().addLog('receive', 'NoteDeleteConflict', `本地存在未同步的改动，已保护文件不被远端删除: ${normalizedPath}`, 'cancelled', normalizedPath);
          showSyncNotice($("ui.status.conflict_protected_delete", { path: normalizedPath }), 8000, { tone: "warning" });
          return;
        }

        plugin.addIgnoredFile(normalizedPath);
        // 记录待删除路径，用于拦截本地删除事件
        plugin.lastSyncPathDeleted.add(normalizedPath);
        try {
          await vaultDelete(plugin.app.vault, file);
          if (!current()) return;
          if (data.context && data.context === plugin.syncState.activeSyncContext && plugin.syncState.appliedNote) {
            plugin.syncState.appliedNote.delete++;
          }
          // 服务端推送删除，从哈希表中移除
          plugin.fileHashManager.removeFileHash(normalizedPath);
          plugin.lastSyncMtime.delete(normalizedPath);
          plugin.pendingNoteModifies.delete(normalizedPath);
          plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
          plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
          plugin.smartSync?.ackStructural?.(normalizedPath);
        } finally {
          // 延时 500ms 清理拦截集合，确保本地事件已被处理
          window.setTimeout(() => {
            plugin.removeIgnoredFile(normalizedPath);
            plugin.lastSyncPathDeleted.delete(normalizedPath);
          }, 500);
        }
      } else {
        plugin.fileHashManager.removeFileHash(normalizedPath);
        plugin.lastSyncMtime.delete(normalizedPath);
        plugin.pendingNoteModifies.delete(normalizedPath);
        plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
        plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
        plugin.smartSync?.ackStructural?.(normalizedPath);
      }
    }, { maxRetries: 5, retryInterval: 100 });
  } catch (e) {
    if (!current()) return;
    dumpError(`[FastSync] Failed to receiveNoteSyncDelete: ${normalizedPath}`, e);
    SyncLogManager.getInstance().addLog('receive', 'NoteDelete', e instanceof Error ? e.message : String(e), 'error', normalizedPath);
    plugin.smartSync?.retryTransfer(normalizedPath);
    plugin.noteSyncTasks.failed++;
  } finally {
    if (current()) plugin.recordSyncCompleted('note', data.pageIndex, data.context ?? "");
  }
};

/**
 * 接收笔记同步结束通知
 */
export const receiveNoteSyncEnd = async function (data: unknown, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  dump(`Receive note end:`, data);

  const syncData = data as SyncEndData;
  // 更新任务统计信息，用于进度条计算 (Update task stats for progress bar)
  plugin.noteSyncTasks.needUpload = syncData.needUploadCount || 0;
  plugin.noteSyncTasks.needModify = syncData.needModifyCount || 0;
  plugin.noteSyncTasks.needSyncMtime = syncData.needSyncMtimeCount || 0;
  plugin.noteSyncTasks.needDelete = syncData.needDeleteCount || 0;

  plugin.syncTypeCompleteCount++;
};

/**
 * 接收服务端笔记重命名通知
 */
export const receiveNoteSyncRename = async function (data: { path: string, oldPath: string, contentHash: string, mtime?: number, ctime?: number, lastTime?: number, pathHash?: string, pageIndex?: number; context?: string }, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const normalizedOldPath = normalizePath(data.oldPath);
  const normalizedNewPath = normalizePath(data.path);
  if (isPathExcluded(normalizedNewPath, plugin) || isPathExcluded(normalizedOldPath, plugin)) {
    plugin.recordSyncCompleted('note', data.pageIndex, data.context ?? "");
    return;
  }

  if ((plugin.app.vault.getFileByPath(normalizedOldPath) && plugin.smartSync?.holdRepair?.(normalizedOldPath)) ||
      (plugin.app.vault.getFileByPath(normalizedNewPath) && plugin.smartSync?.holdRepair?.(normalizedNewPath))) {
    plugin.recordSyncCompleted("note", data.pageIndex, data.context ?? "");
    return;
  }
  if (normalizedOldPath === normalizedNewPath) {
    dump(`Receive note rename skipped (same path): ${normalizedNewPath}`);
    plugin.recordSyncCompleted('note', data.pageIndex, data.context ?? "");
    return;
  }

  dump(`Receive note rename:`, normalizedOldPath, "->", normalizedNewPath);

  try {
    const runRename = async () => {
      const file = plugin.app.vault.getFileByPath(normalizedOldPath);
      if (file instanceof TFile) {
        if (plugin.syncState.conflictedPaths.has(normalizedOldPath) ||
            plugin.syncState.conflictedPaths.has(normalizedNewPath)) {
          throw new Error(`笔记存在未解决冲突，已保留原路径并跳过重命名：${normalizedOldPath} -> ${normalizedNewPath}`);
        }
        if (plugin.syncState.pendingNoteSendSnapshots.has(normalizedOldPath) ||
            plugin.syncState.pendingNoteSendSnapshots.has(normalizedNewPath)) {
          throw new Error(`笔记正在上传中，已保留原路径并跳过重命名：${normalizedOldPath} -> ${normalizedNewPath}`);
        }

        const oldHasPending = plugin.pendingNoteModifies.has(normalizedOldPath) ||
          Boolean(plugin.fileHashManager?.requiresVerification?.(normalizedOldPath));
        const oldPendingHash = plugin.pendingNoteModifies.get(normalizedOldPath);
        const oldLastSyncMtime = plugin.lastSyncMtime.get(normalizedOldPath);
        const checkSource = guardNote(plugin, file);
        const knownOldBaseHash = plugin.fileHashManager.getPathHash(normalizedOldPath);
        let sourceLocalHash = (!oldHasPending && !plugin.smartSync?.protectLocal?.())
          ? plugin.fileHashManager.getValidHash(normalizedOldPath, file.stat.mtime, file.stat.size)
          : null;
        if (sourceLocalHash === null) {
          const sourceContent = await plugin.app.vault.read(file);
          sourceLocalHash = await hashContentAsync(sourceContent);
          checkSource();
        }
        const sourceMatchesRemote = Boolean(
          data.contentHash &&
          sourceLocalHash === data.contentHash &&
          !oldHasPending
        );
        const sourceDivergedFromBase = oldHasPending ||
          (data.contentHash ? sourceLocalHash !== data.contentHash : (knownOldBaseHash === null || sourceLocalHash !== knownOldBaseHash));

        plugin.addIgnoredFile(normalizedNewPath);
        plugin.addIgnoredFile(normalizedOldPath);

        // 记录重命名后的新路径，用于拦截本地事件
        plugin.lastSyncPathRenamed.add(normalizedNewPath);

        try {
          const targetFile = plugin.app.vault.getFileByPath(normalizedNewPath);
          if (targetFile && targetFile !== file) {
            // manualMerge 模式下，若目标路径存在未同步的本地改动或冲突，则保护目标文件不静默覆盖
            if (plugin.smartSync?.protectLocal?.() || plugin.settings.offlineSyncStrategy === "manualMerge") {
              const targetHasPending = plugin.pendingNoteModifies.has(normalizedNewPath) || plugin.syncState.conflictedPaths.has(normalizedNewPath);
              let targetDiverged = false;
              if (!targetHasPending) {
                const knownBaseHash = plugin.fileHashManager.getPathHash(normalizedNewPath);
                let targetHash = plugin.smartSync?.protectLocal?.() ? null : plugin.fileHashManager.getValidHash(normalizedNewPath, targetFile.stat.mtime, targetFile.stat.size);
                if (targetHash === null) {
                  const checkTarget = guardNote(plugin, targetFile);
                  targetHash = await hashContentAsync(await plugin.app.vault.read(targetFile));
                  checkTarget();
                }
                if (knownBaseHash === null || targetHash !== knownBaseHash) {
                  targetDiverged = true;
                }
              }
              if (targetHasPending || targetDiverged) {
                dump(`[FastSync] Protect target note on rename (unsynced local edits): ${normalizedOldPath} -> ${normalizedNewPath}`);
                plugin.syncState.conflictedPaths.add(normalizedNewPath);
                plugin.syncState.newConflictedPathsThisRound.add(normalizedNewPath);
                plugin.localStorageManager.setConflictedPaths(plugin.syncState.conflictedPaths);
                plugin.statusBarManager.updateConflictBadge();
                SyncLogManager.getInstance().addLog('receive', 'NoteRenameConflict', `目标路径存在未同步改动，跳过重命名覆盖: ${normalizedNewPath}`, 'cancelled', normalizedNewPath);
                plugin.smartSync?.retryTransfer(normalizedNewPath);
                plugin.noteSyncTasks.failed++;
                return;
              }
            }
            if (plugin.fileHashManager?.requiresVerification?.(normalizedNewPath)) {
              throw new Error("目标笔记尚未核对，已阻止重命名覆盖：" + normalizedNewPath);
            }
            checkSource();
            await vaultDelete(plugin.app.vault, targetFile);
          }

          await ensureParentFolder(plugin, normalizedNewPath);
          checkSource();
          await plugin.app.vault.rename(file, normalizedNewPath);

          // 禁止为了修改时间戳而读取并重写笔记内容，防止覆盖用户并发输入。
          const renamedFile = plugin.app.vault.getFileByPath(normalizedNewPath);
          plugin.fileHashManager.removeFileHash(normalizedOldPath);
          plugin.pendingNoteDeleteAcks.delete(normalizedOldPath);
          plugin.lastSyncMtime.delete(normalizedOldPath);

          if (sourceMatchesRemote && !sourceDivergedFromBase) {
            plugin.pendingNoteModifies.delete(normalizedOldPath);
            plugin.pendingNoteModifies.delete(normalizedNewPath);
            plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
            const nextMtime = renamedFile instanceof TFile ? renamedFile.stat.mtime : (data.mtime || 0);
            const nextSize = renamedFile instanceof TFile ? renamedFile.stat.size : 0;
            plugin.fileHashManager.setFileHash(normalizedNewPath, data.contentHash, nextMtime, nextSize);
            if (nextMtime > 0) plugin.lastSyncMtime.set(normalizedNewPath, nextMtime);
            plugin.smartSync?.ackStructural?.(normalizedOldPath, normalizedNewPath);
          } else {
            // 未经内容核实或存在本地未同步改动时，严禁把远端哈希登记为本地哈希；
            // 同时迁移旧路径待同步状态到新路径，确保后续远端删除/修改仍能触发冲突保护。
            plugin.fileHashManager.removeFileHash(normalizedNewPath);
            plugin.pendingNoteModifies.delete(normalizedOldPath);
            const pendingToMigrate = oldPendingHash ?? sourceLocalHash;
            if (pendingToMigrate) {
              plugin.pendingNoteModifies.set(normalizedNewPath, pendingToMigrate);
            }
            plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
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
          const checkTarget = guardNote(plugin, targetFile);
          const content = await plugin.app.vault.read(targetFile);
          const localContentHash = await hashContentAsync(content);
          checkTarget();
          if (data.contentHash && localContentHash === data.contentHash) {
            dump(`Target file already exists and matches hash, skipping rename: ${normalizedNewPath}`);
            plugin.fileHashManager.removeFileHash(normalizedOldPath);
            plugin.fileHashManager.setFileHash(normalizedNewPath, data.contentHash, targetFile.stat.mtime, targetFile.stat.size);
            plugin.smartSync?.ackStructural?.(normalizedOldPath, normalizedNewPath);
            return;
          }
        }

        // P0-4: 请求 NoteRePush 时绝不提前写入 setFileHash，等服务端推送 NoteSyncModify 写盘成功后再写入
        dump(`Local file not found for rename, requesting RePush: ${normalizedOldPath} -> ${normalizedNewPath}`);
        plugin.fileHashManager.removeFileHash(normalizedOldPath);
        const rePushData = {
          vault: plugin.settings.vault,
          path: normalizedNewPath,
          pathHash: data.pathHash || hashContent(normalizedNewPath),
        };
        void plugin.websocket.SendMessage("NoteRePush", rePushData);
      }
    };
    // 固定顺序同时锁定旧路径和新路径，防止 A->B 与 B->A 并发死锁或单端状态撕裂
    if (typeof plugin.lockManager.withRenameLocks === "function") {
      await plugin.lockManager.withRenameLocks(normalizedOldPath, normalizedNewPath, runRename);
    } else {
      const [first, second] = [normalizedOldPath, normalizedNewPath].sort();
      await plugin.lockManager.withLock(first, () => first === second ? runRename() : plugin.lockManager.withLock(second, runRename), { maxRetries: 10, retryInterval: 100 });
    }
  } catch (e) {
    dumpError(`[FastSync] Failed to receiveNoteSyncRename: ${normalizedOldPath} -> ${normalizedNewPath}`, e);
    if (!checkAndNotifyCaseConflict(e, normalizedNewPath, plugin, 'NoteRename')) {
      SyncLogManager.getInstance().addLog('receive', 'NoteRename', e instanceof Error ? e.message : String(e), 'error', normalizedNewPath);
    }
    plugin.smartSync?.retryTransfer(normalizedOldPath);
    plugin.smartSync?.retryTransfer(normalizedNewPath);
    plugin.noteSyncTasks.failed++;
  } finally {
    plugin.recordSyncCompleted('note', data.pageIndex, data.context ?? "");
  }
};

// 收到 NoteModifyAck，将 pending hash 转移到正式 hashManager
export const receiveNoteModifyAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
  const normalizedPath = data.path ? normalizePath(data.path) : "";
  if (normalizedPath) {
    clearNoteAckWatchdog(plugin, normalizedPath, true);
  }

  // P2-3: 仅当本次 ACK 对应同步轮次 NeedPush 上传时才推进同步进度，避免实时编辑 ACK 污染同步计数
  const wasSyncPush = normalizedPath !== "" && (
    plugin.syncState.pendingNotePushPaths.delete(normalizedPath) ||
    plugin.syncState.pendingNotePushPageIndex.has(normalizedPath)
  );
  const pushPageIndex = normalizedPath ? plugin.syncState.pendingNotePushPageIndex.get(normalizedPath) : undefined;
  if (normalizedPath) {
    plugin.syncState.pendingNotePushPageIndex.delete(normalizedPath);
  }

  let needSameMsVerifyExpectedHash: string | null = null;
  if (normalizedPath) {
    const snapshot = plugin.syncState.pendingNoteSendSnapshots.get(normalizedPath);
    const contentHash = snapshot?.hash;
    snapshot?.onAccepted?.();
    plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);

    if (contentHash !== undefined) {
      const file = plugin.app.vault.getFileByPath(normalizedPath);
      // Issue #304: 比对发送前快照与当前文件 mtime/size，防止在途期间二次编辑被 v1 的 ACK 掩盖
      const matchesSnapshot = !snapshot || (!snapshot.dirty && file !== null && file.stat.mtime === snapshot.mtime && file.stat.size === snapshot.size);
      if (matchesSnapshot) {
        plugin.fileHashManager.setFileHash(normalizedPath, contentHash, file?.stat.mtime || 0, file?.stat.size || 0);
        plugin.pendingNoteModifies.delete(normalizedPath);
        plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
        plugin.smartSync?.ackStructural?.(normalizedPath);
        // 实时编辑在同毫秒且同字节长度下可能绕过 (mtime, size) 快照比对且被文件系统合并 modify 事件：
        // 仅对非批量同步的近期中小笔记做轻量异步内容校验，若盘面内容已变则补推最新版本
        if (!wasSyncPush && snapshot && file instanceof TFile && file.stat.size <= 256 * 1024 && Math.abs(Date.now() - snapshot.mtime) < 2000) {
          needSameMsVerifyExpectedHash = snapshot.hash;
        }
      } else {
        // 文件在上传在途期间又被编辑：将 syncHashMap 推进到 v1（作为 v2 的 baseHash），保留 v1 快照时间戳使 v2 不命中缓存，并重触发 noteModify 上传 v2
        plugin.fileHashManager.setFileHash(normalizedPath, contentHash, snapshot.dirty ? -1 : snapshot.mtime, snapshot.size);
        dump(`[FastSync] Note edited while v1 upload was in-flight, re-queueing v2 upload: ${normalizedPath}`);
        if (file instanceof TFile) {
          void noteModify(file, plugin, false);
        }
      }
    } else {
      dump(`NoteModifyAck received for non-pending path: ${normalizedPath}`);
    }
  }


  if (normalizedPath) {
    plugin.concurrencyLimiter.releaseSlot(normalizedPath);
  }

  if (wasSyncPush) {
    if (plugin.syncState.appliedNote) plugin.syncState.appliedNote.upload++;
    plugin.recordSyncCompleted('note', pushPageIndex);
  }

  if (needSameMsVerifyExpectedHash !== null) {
    const expectedHash = needSameMsVerifyExpectedHash;
    void (async () => {
      try {
        if (!plugin.websocket?.isAuth || plugin.syncState.conflictedPaths.has(normalizedPath)) return;
        const latest = plugin.app.vault.getFileByPath(normalizedPath);
        if (!(latest instanceof TFile)) return;
        const latestContent = await plugin.app.vault.read(latest);
        const latestHash = await hashContentAsync(latestContent);
        if (latestHash !== expectedHash && !plugin.pendingNoteModifies.has(normalizedPath)) {
          dump(`[FastSync] Detected same-ms same-size edit after ACK, re-queueing latest note: ${normalizedPath}`);
          void noteModify(latest, plugin, false);
        }
      } catch {
        // Ignore transient read error if file was deleted/renamed concurrently
      }
    })();
  }
};

// 收到 NoteRenameAck，按 data.path 精确匹配待确认条目并更新 hashManager；老服务端不下发 path 时回退 FIFO
export const receiveNoteRenameAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
  const normalizedPath = data.path ? normalizePath(data.path) : "";
  let pending: { oldPath: string; newPath: string; contentHash: string } | undefined;
  if (normalizedPath) {
    pending = plugin.pendingNoteRenames.get(normalizedPath);
    if (pending) plugin.pendingNoteRenames.delete(normalizedPath);
  } else {
    const firstKey = Array.from(plugin.pendingNoteRenames.keys())[0];
    if (firstKey !== undefined) {
      pending = plugin.pendingNoteRenames.get(firstKey);
      plugin.pendingNoteRenames.delete(firstKey);
    }
  }
  if (pending) {
    clearNoteOpAckWatchdog(plugin, `rename:${normalizePath(pending.newPath)}`);
    plugin.fileHashManager.removeFileHash(pending.oldPath);
    const file = plugin.app.vault.getFileByPath(normalizePath(pending.newPath));
    plugin.fileHashManager.setFileHash(pending.newPath, pending.contentHash, file?.stat.mtime || 0, file?.stat.size || 0);
    plugin.smartSync?.ackStructural?.(pending.oldPath, file ? pending.newPath : undefined);
  }
  plugin.concurrencyLimiter.releaseSlot(normalizedPath || undefined, "note");
};

// 收到 NoteDeleteAck，仅当路径仍在 pending set 中时才从 hashManager 移除
export const receiveNoteDeleteAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
  const normalizedPath = data.path ? normalizePath(data.path) : "";
  if (normalizedPath) {
    clearNoteOpAckWatchdog(plugin, `delete:${normalizedPath}`);
  }
  if (normalizedPath && plugin.pendingNoteDeleteAcks.has(normalizedPath)) {
    plugin.fileHashManager.removeFileHash(normalizedPath);
    plugin.pendingNoteDeleteAcks.delete(normalizedPath);
    if (!plugin.app.vault.getFileByPath?.(normalizedPath)) {
      plugin.smartSync?.ackStructural?.(normalizedPath);
    }
  }
  if (normalizedPath) {
    plugin.concurrencyLimiter.releaseSlot(normalizedPath);
  }
};
