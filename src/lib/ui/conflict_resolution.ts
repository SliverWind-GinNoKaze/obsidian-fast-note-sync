import { normalizePath, TFile } from "obsidian";
import type FastSync from "../../main";
import { conflictDirectory, conflictScope, conflictBackupStem, hashContent, hashContentAsync, isExternalDocumentPath, readVaultNoteText, trashVaultItem, generateClientOpId } from "../utils/helpers";
import { SyncLogManager } from "../sync/sync_log_manager";
import { scheduleNoteAckWatchdog, noteDeleteByPath, clearRenameConflictSource, clearRenameConflictSourceByNewPath, clearPendingNoteDeleteAck, resolveConflictCommitAction } from "../sync/operator_note";

let localConflictClientOpSeq = 0;
function newConflictClientOpId(): string {
  if (typeof generateClientOpId === "function") return generateClientOpId();
  return `conflict-op-${Date.now().toString(36)}-${++localConflictClientOpSeq}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface ConflictData {
  scope: number;
  path: string;
  file: TFile;
  localContent: string;
  serverContent: string;
  baseContent: string;
  serverHash: string;
  serverRevision?: string;
  remoteMtime?: number;
  remoteClientName?: string;
  remoteDeleted?: boolean;
  oldPath?: string;
  /** True when only a hash is known for the renamed remote note; serverContent is not real content. */
  remoteUnavailable?: boolean;
  /** True when local file is non-empty on disk (size > 0) but unreadable or returned empty text. */
  localUnreadable?: boolean;
  localSize?: number;
  /** True when remote file is non-empty (non-empty hash / unavailable snapshot) but unreadable. */
  remoteUnreadable?: boolean;
  /** Preserved local source copy for a diverged rename conflict. */
  localSourceContent?: string;
}

export type ConflictResolveOutcome = "sent" | "offline" | "locked";
export type ConflictBatchMode = "local" | "remote" | "larger" | "smaller";
export type ConflictResolveIntent = "local" | "remote" | "merged";

export interface ConflictResolveOptions {
  onResolved?: () => void;
  current?: () => boolean;
  /** Explicit side/user intent; deletion of a remoteDeleted conflict requires "remote". */
  intent?: ConflictResolveIntent;
  /** Explicit "accept remote delete" action from the conflict modal. */
  acceptRemoteDelete?: boolean;
}

interface SyncLogItem {
  vault?: string;
  path?: string;
  action?: string;
  message?: string;
}

/** Load local/remote/base content and server hash for a conflicted note. */
export async function loadConflictData(plugin: FastSync, path: string): Promise<ConflictData | null> {
  const isExternal = (p: string) => typeof isExternalDocumentPath === "function" && isExternalDocumentPath(p);
  if (isExternal(path)) return null;
  const normalizedPath = normalizePath(path);
  if (isExternal(normalizedPath)) return null;
  const scope = conflictScope(plugin);
  const file = plugin.app.vault.getFileByPath(normalizedPath);
  if (!file) return null;

  const adapter = plugin.app.vault.adapter;
  const stem = conflictBackupStem(normalizedPath);
  const conflictDir = conflictDirectory(plugin);
  const baseBackupPath = `${conflictDir}/${stem}.base.md`;
  const remoteBackupPath = `${conflictDir}/${stem}.remote.md`;
  const metaBackupPath = `${conflictDir}/${stem}.meta.json`;
  const sourceBackupPath = `${conflictDir}/${stem}.source.md`;

  let baseContent: string | undefined;
  let serverContent: string | undefined;
  let serverHash = "";
  let serverRevision = "";
  let remoteMtime = 0;
  let remoteClientName: string | undefined;
  let remoteDeleted = false;
  let oldPath = "";
  let remoteUnavailable = false;
  let localSourceContent: string | undefined;
  if (await adapter.exists(baseBackupPath)) {
    baseContent = await adapter.read(baseBackupPath);
  }
  if (await adapter.exists(remoteBackupPath)) {
    serverContent = await adapter.read(remoteBackupPath);
  }
  if (await adapter.exists(sourceBackupPath)) {
    try { localSourceContent = await adapter.read(sourceBackupPath); } catch { /* ignore */ }
  }
  if (await adapter.exists(metaBackupPath)) {
    try {
      const metaRaw = await adapter.read(metaBackupPath);
      const meta = JSON.parse(metaRaw) as Record<string, unknown>;
      if (typeof meta.remoteMtime === "number" && meta.remoteMtime > 0) remoteMtime = meta.remoteMtime;
      if (meta.remoteDeleted === true) remoteDeleted = true;
      if (meta.remoteContentUnavailable === true) remoteUnavailable = true;
      if (typeof meta.oldPath === "string" && meta.oldPath) oldPath = normalizePath(meta.oldPath);
      if (typeof meta.serverHash === "string") {
        serverHash = meta.serverHash;
      } else if (typeof meta.serverHash === "number") {
        serverHash = String(meta.serverHash);
      }
      if (serverHash && meta.path === normalizedPath && typeof meta.remoteClientName === "string") {
        remoteClientName = meta.remoteClientName.trim() || undefined;
      }
      if (typeof meta.serverRevision === "string" && meta.serverRevision) {
        serverRevision = meta.serverRevision;
      }
    } catch {
      // Ignore corrupt meta JSON and fall back to SyncLogManager
    }
  }

  let localContent = "";
  let localUnreadable = false;
  const localSize = typeof file.stat?.size === "number" ? file.stat.size : 0;
  try {
    localContent = typeof readVaultNoteText === "function"
      ? await readVaultNoteText(plugin.app, file)
      : await plugin.app.vault.read(file);
  } catch {
    if (localSize > 0) {
      localUnreadable = true;
      localContent = "";
    } else {
      throw new Error("Failed to read local conflict file: " + normalizedPath);
    }
  }

  const logs = SyncLogManager.getInstance().getLogs();
  const targetLog = (logs as SyncLogItem[]).find(
    (log) => (!log.vault || log.vault === plugin.settings.vault) && log.path && normalizePath(log.path) === normalizedPath && log.action === "NoteManualMergeConflict"
  );
  if (targetLog && targetLog.message) {
    try {
      const conflictData = JSON.parse(targetLog.message) as Record<string, unknown>;
      if ((conflictData.scope ?? 0) !== scope) throw new Error("Different remote");
      // Only use a log origin when recovering the snapshot itself from that same log.
      if (!serverHash && serverContent === undefined && typeof conflictData.serverContent === "string" &&
          typeof conflictData.remoteClientName === "string") {
        remoteClientName = conflictData.remoteClientName.trim() || undefined;
      }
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
      if (conflictData.remoteDeleted === true) remoteDeleted = true;
      if (!serverRevision && typeof conflictData.serverRevision === "string") serverRevision = conflictData.serverRevision;
      if (!oldPath && typeof conflictData.oldPath === "string") oldPath = normalizePath(conflictData.oldPath);
    } catch {
      // Ignore JSON parse error
    }
  }

  // A valid remote backup (including one recovered from logs) clears the marker.
  if (remoteUnavailable) {
    if (serverContent !== undefined && serverHash && await hashContentAsync(serverContent) === serverHash) {
      remoteUnavailable = false;
    }
  }
  if (remoteUnavailable) {
    // The renamed source diverged locally and the protocol message carried no
    // content. Keep the snapshot resolvable without pretending serverContent is real.
    serverContent = "";
  } else if (serverContent === undefined || !serverHash || await hashContentAsync(serverContent) !== serverHash) {
    // Missing backup data must never be treated as an intentionally empty note.
    throw new Error("Missing or inconsistent conflict snapshot: " + normalizedPath);
  }
  const emptyContentHash = await hashContentAsync("");
  const remoteUnreadable = Boolean(
    remoteUnavailable ||
    (!remoteDeleted && serverContent === "" && serverHash && serverHash !== emptyContentHash)
  );
  if (scope !== conflictScope(plugin)) throw new Error("Remote changed");
  return {
    scope, path: normalizedPath, file, localContent, serverContent, baseContent: baseContent ?? "",
    serverHash, ...(serverRevision ? { serverRevision } : {}), remoteMtime, remoteDeleted, oldPath: oldPath || undefined,
    remoteClientName: remoteUnavailable ? undefined : remoteClientName,
    remoteUnavailable: remoteUnavailable || undefined,
    localUnreadable: localUnreadable || undefined,
    localSize: localUnreadable ? localSize : undefined,
    remoteUnreadable: remoteUnreadable || undefined,
    localSourceContent,
  };
}

/** Pick both the final content and explicit side for a conflicted note. */
export function pickConflictChoice(mode: ConflictBatchMode, data: ConflictData): { content: string; intent: "local" | "remote" } {
  if (mode === "local") return { content: data.localContent, intent: "local" };
  if (mode === "remote") return { content: data.serverContent, intent: "remote" };
  const byteLength = (value: string) => new TextEncoder().encode(value).length;
  const localSize = byteLength(data.localContent);
  const remoteSize = byteLength(data.serverContent);
  if (localSize === remoteSize) return { content: data.localContent, intent: "local" };
  if (mode === "larger") return localSize > remoteSize
    ? { content: data.localContent, intent: "local" }
    : { content: data.serverContent, intent: "remote" };
  return localSize < remoteSize
    ? { content: data.localContent, intent: "local" }
    : { content: data.serverContent, intent: "remote" };
}

/** Pick the final content for a conflicted note according to the batch scheme. */
export function pickConflictContent(mode: ConflictBatchMode, data: ConflictData): string {
  return pickConflictChoice(mode, data).content;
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
    const sourceBackupPath = `${conflictDir}/${stem}.source.md`;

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
    if (await adapter.exists(sourceBackupPath)) {
      deletePromises.push(adapter.remove(sourceBackupPath));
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
const stagedNotes = new WeakMap<TFile, { scope: number; path: string; serverHash: string; content: string }>();

async function deleteServerRenameGhost(plugin: FastSync, normalized: string, scope: number): Promise<void> {
  if (!normalized || conflictScope(plugin) !== scope) return;
  if (plugin.app.vault.getFileByPath(normalized)) return;
  if (plugin.pendingNoteDeleteAcks?.has(normalized)) return;
  if (typeof noteDeleteByPath !== "function") return;
  // The local suppression flag may still be inside its 500ms cleanup window;
  // resolution has completed, so allow the explicit server delete through.
  plugin.lastSyncPathDeleted?.delete?.(normalized);
  try {
    await noteDeleteByPath(normalized, plugin);
  } catch (e) {
    console.error("Failed to delete stale rename source on server:", normalized, e);
  }
}

async function cleanupRenameSource(plugin: FastSync, oldPath: string, expectedContent: string, scope: number): Promise<void> {
  const normalized = normalizePath(oldPath);
  if (!normalized || conflictScope(plugin) !== scope) return;
  if (typeof clearRenameConflictSource === "function") clearRenameConflictSource(plugin, normalized);
  const source = plugin.app.vault.getFileByPath(normalized);
  if (!(source instanceof TFile) || source.path !== normalized) {
    plugin.pendingNoteModifies.delete(normalized);
    plugin.localStorageManager.savePending("pendingNoteModifies", plugin.pendingNoteModifies);
    plugin.syncState.pendingNoteSendSnapshots?.delete(normalized);
    plugin.fileHashManager.removeFileHash(normalized);
    plugin.lastSyncMtime.delete(normalized);
    plugin.smartSync?.ackStructural?.(normalized);
    // The local source was already quarantined; remove any server-side ghost explicitly.
    await deleteServerRenameGhost(plugin, normalized, scope);
    return;
  }
  let content: string;
  try {
    content = await plugin.app.vault.read(source);
  } catch {
    return;
  }
  // Preserve a user-edited/newly-created source file; only remove the stale rename copy.
  if (content !== expectedContent) return;
  if (conflictScope(plugin) !== scope || plugin.app.vault.getFileByPath(normalized) !== source) return;
  plugin.addIgnoredFile(normalized);
  plugin.lastSyncPathDeleted.add(normalized);
  try {
    await trashVaultItem(plugin.app, source);
    plugin.pendingNoteModifies.delete(normalized);
    plugin.localStorageManager.savePending("pendingNoteModifies", plugin.pendingNoteModifies);
    plugin.syncState.pendingNoteSendSnapshots?.delete(normalized);
    plugin.fileHashManager.removeFileHash(normalized);
    plugin.lastSyncMtime.delete(normalized);
    plugin.smartSync?.ackStructural?.(normalized);
  } catch (e) {
    console.error("Failed to clean up renamed conflict source:", oldPath, e);
  } finally {
    window.setTimeout(() => {
      plugin.removeIgnoredFile(normalized);
      plugin.lastSyncPathDeleted.delete(normalized);
      void deleteServerRenameGhost(plugin, normalized, scope);
    }, 500);
  }
}

export async function resolveConflictWithContent(
  plugin: FastSync,
  data: ConflictData,
  finalContent: string,
  options: ConflictResolveOptions = {}
): Promise<ConflictResolveOutcome> {
  const contentHash = await hashContentAsync(finalContent);
  const filePath = data.file.path;
  const canResolve = () => (options.current?.() ?? true) && plugin.settings.syncEnabled && !plugin.settings.readonlySyncEnabled &&
    !plugin.syncState.direction && conflictScope(plugin) === data.scope &&
    plugin.syncState.conflictedPaths.has(filePath) && data.path === filePath && data.file.path === filePath &&
    !plugin.syncState.pendingNoteSendSnapshots.has(filePath);
  if (!canResolve()) return "locked";
  if (!plugin.websocket.isAuth) return "offline";
  // Remote content is unknown for a diverged rename conflict; never resolve by
  // uploading the placeholder as if it were the server version.
  if (data.remoteUnavailable && (options.intent === "remote" || options.acceptRemoteDelete)) return "locked";

  const lockResult = await plugin.lockManager.withLock<ConflictResolveOutcome>(
    filePath,
    async () => {
      if (!canResolve()) return "locked";
      if (!await plugin.concurrencyLimiter.waitForSlot(filePath)) return "offline";
      let sent = false;
      let ignored = false;
      try {
        const currentDisk = await plugin.app.vault.read(data.file);
        const staged = stagedNotes.get(data.file);
        const retry = staged?.scope === data.scope && staged.path === filePath &&
          staged.serverHash === data.serverHash && staged.content === currentDisk;
        if ((!retry && currentDisk !== data.localContent && currentDisk !== finalContent) || !canResolve()) return "locked";
        if (!plugin.websocket.isAuth) return "offline";
        plugin.addIgnoredFile(filePath);
        ignored = true;
        const acceptRemoteDelete = data.remoteDeleted === true &&
          (options.acceptRemoteDelete === true || options.intent === "remote");
        if (acceptRemoteDelete) {
          // Remote deleted this note while local had unsaved edits. Only an
          // explicit remote/delete choice may delete locally; a local/merged
          // resolution (even when both sides are empty) must upload NoteModify
          // instead of silently deleting the note.
          plugin.lastSyncPathDeleted.add(filePath);
          try {
            await trashVaultItem(plugin.app, data.file);
            plugin.pendingNoteModifies.delete(filePath);
            plugin.localStorageManager.savePending("pendingNoteModifies", plugin.pendingNoteModifies);
            clearPendingNoteDeleteAck?.(plugin, filePath);
            plugin.pendingNoteDeleteAcks.delete(filePath);
            plugin.syncState.pendingNoteSendSnapshots.delete(filePath);
            plugin.fileHashManager.removeFileHash(filePath);
            plugin.lastSyncMtime.delete(filePath);
            plugin.smartSync?.ackStructural?.(filePath);
            stagedNotes.delete(data.file);
            plugin.syncState.dropConflict(filePath,
              () => plugin.localStorageManager.setConflictedPaths(plugin.syncState.conflictedPaths),
              () => plugin.statusBarManager?.updateConflictBadge());
            clearRenameConflictSourceByNewPath?.(plugin, filePath);
            SyncLogManager.getInstance().resolveFailures?.(["NoteManualMergeConflict","NoteModifyConflict","NoteDeleteConflict","NoteRenameConflict","NoteCommit","NoteCommitAck","NoteCommitRename","NoteCommitRenameAck"],filePath);
            void cleanupConflictBackups(plugin, filePath);
            options.onResolved?.();
            return "sent";
          } finally {
            window.setTimeout(() => plugin.lastSyncPathDeleted.delete(filePath), 500);
          }
        }
        if (currentDisk !== finalContent) {
          await plugin.app.vault.modify(data.file, finalContent);
          stagedNotes.set(data.file, { scope: data.scope, path: filePath, serverHash: data.serverHash, content: finalContent });
        }

        if (!canResolve()) return "locked";
        const clientOpId = newConflictClientOpId();
        const commitTarget = typeof resolveConflictCommitAction === "function"
          ? await resolveConflictCommitAction(plugin, filePath, data.serverRevision, data.serverHash)
          : { action: "NoteModify" as const };
        if (!canResolve() || await plugin.app.vault.read(data.file) !== finalContent || !canResolve()) return "locked";
        const useCommit = commitTarget.action === "NoteCommit" && !!commitTarget.baseHash;
        const payload = useCommit
          ? {
              vault: plugin.settings.vault,
              path: filePath,
              pathHash: hashContent(filePath),
              baseHash: commitTarget.baseHash,
              content: finalContent,
              contentHash,
              ctime: data.file.stat.ctime > 0 ? data.file.stat.ctime : (data.file.stat.mtime || Date.now()),
              mtime: data.file.stat.mtime > 0 ? data.file.stat.mtime : Date.now(),
              clientOpId,
            }
          : {
              vault: plugin.settings.vault,
              path: filePath,
              pathHash: hashContent(filePath),
              baseHash: data.serverHash,
              content: finalContent,
              contentHash,
              ctime: data.file.stat.ctime,
              mtime: data.file.stat.mtime,
              isConflictResolved: true,
              clientOpId,
            };

        plugin.pendingNoteModifies.set(filePath, contentHash);
        plugin.localStorageManager.savePending("pendingNoteModifies", plugin.pendingNoteModifies);

        // Keep all conflict data until this version is acknowledged.
        const sentSnapshot = {
          hash: contentHash, mtime: data.file.stat.mtime, size: data.file.stat.size, clientOpId,
          onAccepted: () => {
            if (data.scope !== conflictScope(plugin)) return;
            stagedNotes.delete(data.file);
            plugin.syncState.dropConflict(filePath,
              () => plugin.localStorageManager.setConflictedPaths(plugin.syncState.conflictedPaths),
              () => plugin.statusBarManager?.updateConflictBadge());
            SyncLogManager.getInstance().resolveFailures?.(["NoteManualMergeConflict","NoteModifyConflict","NoteDeleteConflict","NoteRenameConflict","NoteCommit","NoteCommitAck","NoteCommitRename","NoteCommitRenameAck"],filePath);
            void cleanupConflictBackups(plugin, filePath);
            options.onResolved?.();
            if (data.oldPath && data.oldPath !== filePath) {
              if (data.remoteUnavailable) {
                // The local source holds the user's diverged edits: lift suppression
                // but keep the file itself intact.
                clearRenameConflictSource?.(plugin, normalizePath(data.oldPath));
                plugin.smartSync?.retryTransfer?.(normalizePath(data.oldPath));
              } else {
                void cleanupRenameSource(plugin, data.oldPath, data.serverContent, data.scope);
              }
            }
          },
        };
        plugin.syncState.pendingNoteSendSnapshots.set(filePath, sentSnapshot);
        sent = await plugin.websocket.SendMessage(useCommit ? "NoteCommit" : "NoteModify", payload);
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
