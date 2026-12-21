import { normalizePath, type TFile } from "obsidian";
import type FastSync from "../../main";
import { conflictDirectory, conflictScope, conflictBackupStem, hashContent, hashContentAsync } from "../utils/helpers";
import { SyncLogManager } from "../sync/sync_log_manager";
import { scheduleNoteAckWatchdog } from "../sync/operator_note";

export interface ConflictData {
  scope: number;
  path: string;
  file: TFile;
  localContent: string;
  serverContent: string;
  baseContent: string;
  serverHash: string;
}

export type ConflictResolveOutcome = "sent" | "offline" | "locked";
export type ConflictBatchMode = "local" | "remote" | "larger" | "smaller";

interface SyncLogItem {
  vault?: string;
  path?: string;
  action?: string;
  message?: string;
}

/** Load local/remote/base content and server hash for a conflicted note. */
export async function loadConflictData(plugin: FastSync, path: string): Promise<ConflictData | null> {
  const normalizedPath = normalizePath(path);
  const scope = conflictScope(plugin);
  const file = plugin.app.vault.getFileByPath(normalizedPath);
  if (!file) return null;

  const adapter = plugin.app.vault.adapter;
  const stem = conflictBackupStem(normalizedPath);
  const conflictDir = conflictDirectory(plugin);
  const baseBackupPath = `${conflictDir}/${stem}.base.md`;
  const remoteBackupPath = `${conflictDir}/${stem}.remote.md`;
  const metaBackupPath = `${conflictDir}/${stem}.meta.json`;

  let baseContent: string | undefined;
  let serverContent: string | undefined;
  let serverHash = "";
  if (await adapter.exists(baseBackupPath)) {
    baseContent = await adapter.read(baseBackupPath);
  }
  if (await adapter.exists(remoteBackupPath)) {
    serverContent = await adapter.read(remoteBackupPath);
  }
  if (await adapter.exists(metaBackupPath)) {
    try {
      const metaRaw = await adapter.read(metaBackupPath);
      const meta = JSON.parse(metaRaw) as Record<string, unknown>;
      if (typeof meta.serverHash === "string") {
        serverHash = meta.serverHash;
      } else if (typeof meta.serverHash === "number") {
        serverHash = String(meta.serverHash);
      }
    } catch {
      // Ignore corrupt meta JSON and fall back to SyncLogManager
    }
  }

  const localContent = await plugin.app.vault.read(file);

  const logs = SyncLogManager.getInstance().getLogs();
  const targetLog = (logs as SyncLogItem[]).find(
    (log) => (!log.vault || log.vault === plugin.settings.vault) && log.path && normalizePath(log.path) === normalizedPath && log.action === "NoteManualMergeConflict"
  );
  if (targetLog && targetLog.message) {
    try {
      const conflictData = JSON.parse(targetLog.message) as Record<string, unknown>;
      if ((conflictData.scope ?? 0) !== scope) throw new Error("Different remote");
      if (!serverHash) {
        if (typeof conflictData.serverHash === "string") {
          serverHash = conflictData.serverHash;
        } else if (typeof conflictData.serverHash === "number") {
          serverHash = String(conflictData.serverHash);
        }
      }
      if (serverContent === undefined && typeof conflictData.serverContent === "string") {
        serverContent = conflictData.serverContent;
      }
      if (baseContent === undefined && typeof conflictData.baseContent === "string") {
        baseContent = conflictData.baseContent;
      }
    } catch {
      // Ignore JSON parse error
    }
  }

  // Missing backup data must never be treated as an intentionally empty note.
  if (serverContent === undefined || !serverHash || await hashContentAsync(serverContent) !== serverHash) {
    throw new Error("Missing or inconsistent conflict snapshot: " + normalizedPath);
  }
  if (scope !== conflictScope(plugin)) throw new Error("Remote changed");
  return { scope, path: normalizedPath, file, localContent, serverContent, baseContent: baseContent ?? "", serverHash };
}

/** Pick the final content for a conflicted note according to the batch scheme. */
export function pickConflictContent(mode: ConflictBatchMode, data: ConflictData): string {
  if (mode === "local") return data.localContent;
  if (mode === "remote") return data.serverContent;
  const byteLength = (value: string) => new TextEncoder().encode(value).length;
  const localSize = byteLength(data.localContent);
  const remoteSize = byteLength(data.serverContent);
  if (localSize === remoteSize) return data.localContent;
  if (mode === "larger") return localSize > remoteSize ? data.localContent : data.serverContent;
  return localSize < remoteSize ? data.localContent : data.serverContent;
}

/** Remove backup files generated for a conflicted note. */
export async function cleanupConflictBackups(plugin: FastSync, path: string): Promise<void> {
  try {
    const adapter = plugin.app.vault.adapter;
    const normalizedPath = normalizePath(path);
    const stem = conflictBackupStem(normalizedPath);
    const conflictDir = conflictDirectory(plugin);
    const baseBackupPath = `${conflictDir}/${stem}.base.md`;
    const remoteBackupPath = `${conflictDir}/${stem}.remote.md`;
    const metaBackupPath = `${conflictDir}/${stem}.meta.json`;

    const deletePromises: Promise<void>[] = [];
    if (await adapter.exists(baseBackupPath)) {
      deletePromises.push(adapter.remove(baseBackupPath));
    }
    if (await adapter.exists(remoteBackupPath)) {
      deletePromises.push(adapter.remove(remoteBackupPath));
    }
    if (await adapter.exists(metaBackupPath)) {
      deletePromises.push(adapter.remove(metaBackupPath));
    }
    await Promise.all(deletePromises);

    if (await adapter.exists(conflictDir)) {
      const files = await adapter.list(conflictDir);
      if (files && files.files.length === 0 && files.folders.length === 0) {
        try {
          await adapter.rmdir(conflictDir, false);
        } catch {
          // Ignore EBUSY/locked folder error, keeping empty folder is harmless
        }
      }
    }
  } catch (e) {
    console.error("Failed to clean up conflict-notes files on resolve:", e);
  }
}

/**
 * Resolve one conflict with explicit final content using the existing NoteModify
 * isConflictResolved protocol, then persist the conflict removal and clean backups.
 */
export async function resolveConflictWithContent(
  plugin: FastSync,
  data: ConflictData,
  finalContent: string
): Promise<ConflictResolveOutcome> {
  const contentHash = await hashContentAsync(finalContent);
  const filePath = data.file.path;
  const canResolve = () => plugin.settings.syncEnabled && !plugin.settings.readonlySyncEnabled &&
    !plugin.syncState.direction && conflictScope(plugin) === data.scope &&
    plugin.syncState.conflictedPaths.has(filePath) && data.path === filePath && data.file.path === filePath &&
    !plugin.syncState.pendingNoteSendSnapshots.has(filePath);
  if (!canResolve()) return "locked";
  if (!plugin.websocket.isAuth) return "offline";

  const lockResult = await plugin.lockManager.withLock<ConflictResolveOutcome>(
    filePath,
    async () => {
      if (!canResolve()) return "locked";
      if (!await plugin.concurrencyLimiter.waitForSlot(filePath)) return "offline";
      let sent = false;
      let ignored = false;
      try {
        const currentDisk = await plugin.app.vault.read(data.file);
        if ((currentDisk !== data.localContent && currentDisk !== finalContent) || !canResolve()) return "locked";
        if (!plugin.websocket.isAuth) return "offline";
        plugin.addIgnoredFile(filePath);
        ignored = true;
        if (currentDisk !== finalContent) {
          await plugin.app.vault.modify(data.file, finalContent);
        }

        if (!canResolve()) return "locked";
        const payload = {
          vault: plugin.settings.vault,
          path: filePath,
          pathHash: hashContent(filePath),
          baseHash: data.serverHash,
          content: finalContent,
          contentHash,
          ctime: data.file.stat.ctime,
          mtime: data.file.stat.mtime,
          isConflictResolved: true,
        };

        plugin.pendingNoteModifies.set(filePath, contentHash);
        plugin.localStorageManager.savePending("pendingNoteModifies", plugin.pendingNoteModifies);

        // Keep all conflict data until this version is acknowledged.
        const sentSnapshot = {
          hash: contentHash, mtime: data.file.stat.mtime, size: data.file.stat.size,
          onAccepted: () => {
            if (data.scope !== conflictScope(plugin)) return;
            plugin.syncState.dropConflict(filePath,
              () => plugin.localStorageManager.setConflictedPaths(plugin.syncState.conflictedPaths),
              () => plugin.statusBarManager?.updateConflictBadge());
            SyncLogManager.getInstance().resolveFailures?.(["NoteManualMergeConflict","NoteModifyConflict"],filePath);
            void cleanupConflictBackups(plugin, filePath);
          },
        };
        plugin.syncState.pendingNoteSendSnapshots.set(filePath, sentSnapshot);
        sent = await plugin.websocket.SendMessage("NoteModify", payload);
        if (sent) {
          scheduleNoteAckWatchdog(plugin, filePath, sentSnapshot);
        }
        return sent ? "sent" : "offline";
      } finally {
        if (!sent && data.scope === conflictScope(plugin)) {
          if (ignored) plugin.syncState.pendingNoteSendSnapshots.delete(filePath);
          plugin.concurrencyLimiter.releaseSlot(filePath);
        }
        if (ignored) window.setTimeout(() => plugin.removeIgnoredFile(filePath), 500);
      }
    },
    { maxRetries: 5, retryInterval: 50 }
  );

  return lockResult ?? "locked";
}
