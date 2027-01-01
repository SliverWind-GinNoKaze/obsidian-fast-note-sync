import { blockAliasedRemoteMutation } from "./remote_path_guard";
import {
  probeEmptyNoteInsteadOfUpload,
  consumeEmptyNoteProbe,
  isEmptyNoteProbePending,
  markEmptyNoteConfirmedAbsent,
  clearEmptyNoteConfirmedAbsent,
  consumeEmptyNoteAutoFill,
} from "./empty_note_probe";
import { TFile, TAbstractFile, normalizePath } from "obsidian";

import { ReceiveMessage, ReceiveMtimeMessage, ReceivePathMessage, SyncEndData } from "../utils/types";
import { captureRename, conflictScope, getPluginDir, latestTimeIsDecisive, hashContent, hashContentAsync, dump, dumpError, isPathExcluded, readVaultNoteText, getSafeCtime, trashVaultItem, checkAndNotifyCaseConflict, notifySyncFailureOnce, conflictDirectory, ensureConflictDirectory, conflictBackupStem, ensureParentFolder, showSyncNotice, generateClientOpId } from "../utils/helpers";

const safeReadNoteText = (app: FastSync["app"], file: TFile): Promise<string> =>
  typeof readVaultNoteText === "function" ? readVaultNoteText(app, file) : app.vault.read(file);
import { SyncLogManager } from "./sync_log_manager";
import {
  supportsClientOpId,
  useNoteCommit,
  applyOrInvalidateRevision,
  deleteCachedRevision,
  recordTombstoneOrInvalidate,
  tombstoneRevision,
  moveCachedRevision,
  resolveCommitBaseHash,
  resolveRenameTargetBaseHash,
  getCachedRevision,
  isValidRevisionToken,
  beginPendingDeleteTrack,
  notifyPendingDeleteSettled,
} from "./vnext_protocol";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";

export function invalidateNoteRevision(plugin: FastSync, path: string): void {
  deleteCachedRevision(plugin, "note", path);
}

// Classify before async reads so disk latency cannot disguise an import burst.
// A short gap restores interactive admission even if earlier sends still await ACKs.
const bursts = new WeakMap<FastSync, {last: number; count: number}>();
const autoMergeRequested = new WeakMap<FastSync, Map<string, number>>();
const LIVE_NOTE_ACK_TIMEOUT_MS = 30000;
const noteAckTimers = new WeakMap<FastSync, Map<string, number>>();
const noteAckDecay = new WeakMap<FastSync, Map<string, number>>();
const noteOpAckTimers = new WeakMap<FastSync, Map<string, number>>();

// 本地兜底（测试替身可能未提供 generateClientOpId）。 / Local fallback when a test stub omits generateClientOpId.
let localNoteClientOpSeq = 0;
function newNoteClientOpId(): string {
  if (typeof generateClientOpId === "function") return generateClientOpId();
  return `note-op-${Date.now().toString(36)}-${++localNoteClientOpSeq}-${Math.random().toString(36).slice(2, 10)}`;
}

type RetiredAckEntry = { at: number; clientOpId?: string };
type PendingNoteRename = ReturnType<typeof captureRename> & { clientOpId?: string; movingFile?: TFile };
const hasClientOpId = (value: unknown): value is string => typeof value === "string" && value.length > 0;

// Ownership tokens for NoteDelete reservations and for note uploads currently
// holding a slot. Late ACKs/watchdogs from retired deletes must not release a
// newer operation's slot or clear a newer pending delete/hash marker.
// 笔记删除操作所有权令牌：过期 ACK/看门狗不得释放新操作槽位或清理新预留。
type NoteDeleteAckState = {
  owners: Map<string, number>;
  opIds: Map<string, string>;
  retiredAcks: Map<string, RetiredAckEntry[]>;
};
const noteDeleteAckStates = new WeakMap<FastSync, NoteDeleteAckState>();
const noteModifySlotBusy = new WeakMap<FastSync, Set<string>>();
let noteDeleteAckOwnerSeq = 0;
const RETIRED_NOTE_DELETE_ACK_TTL_MS = 30000;
// Path-only NoteModifyAck cannot identify the upload generation. When an
// in-flight snapshot is discarded before its ACK (delete/converge/remote
// replace), remember that a late ACK is still owed so it cannot confirm a new
// upload that later reuses the same path.
// 协议 ACK 只有路径没有代次：丢弃未确认上传快照时记录迟到 ACK 墓碑，防止误确认同路径新上传。
const noteUploadAckStates = new WeakMap<FastSync, Map<string, RetiredAckEntry[]>>();
const RETIRED_NOTE_UPLOAD_ACK_TTL_MS = 30000;

function noteDeleteAckState(plugin: FastSync): NoteDeleteAckState {
  let state = noteDeleteAckStates.get(plugin);
  if (!state) {
    state = { owners: new Map<string, number>(), opIds: new Map<string, string>(), retiredAcks: new Map<string, RetiredAckEntry[]>() };
    noteDeleteAckStates.set(plugin, state);
  }
  return state;
}

function pruneRetiredEntries(entries: RetiredAckEntry[] | undefined, ttl: number): RetiredAckEntry[] {
  if (!entries) return [];
  const cutoff = Date.now() - ttl;
  return entries.filter(entry => entry.at >= cutoff);
}

function pruneRetiredNoteDeleteAcks(state: NoteDeleteAckState, path: string): RetiredAckEntry[] {
  const active = pruneRetiredEntries(state.retiredAcks.get(path), RETIRED_NOTE_DELETE_ACK_TTL_MS);
  if (active.length) state.retiredAcks.set(path, active);
  else state.retiredAcks.delete(path);
  return active;
}

function markNoteDeleteAckRetired(plugin: FastSync, path: string, clientOpId?: string): void {
  // vNext servers correlate ACKs directly via clientOpId; skip retired-ACK tombstone bookkeeping.
  if (supportsClientOpId(plugin)) return;
  const state = noteDeleteAckState(plugin);
  const entries = pruneRetiredNoteDeleteAcks(state, path);
  entries.push({ at: Date.now(), ...(clientOpId ? { clientOpId } : {}) });
  state.retiredAcks.set(path, entries.slice(-8));
}

function consumeRetiredNoteDeleteAck(plugin: FastSync, path: string): boolean {
  const state = noteDeleteAckStates.get(plugin);
  if (!state) return false;
  const entries = pruneRetiredNoteDeleteAcks(state, path);
  if (!entries.length) return false;
  entries.shift();
  if (entries.length) state.retiredAcks.set(path, entries);
  else state.retiredAcks.delete(path);
  return true;
}

function consumeRetiredNoteDeleteAckByOpId(plugin: FastSync, path: string, clientOpId: string): boolean {
  const state = noteDeleteAckStates.get(plugin);
  if (!state) return false;
  const entries = pruneRetiredNoteDeleteAcks(state, path);
  const index = entries.findIndex(entry => entry.clientOpId === clientOpId);
  if (index === -1) return false;
  entries.splice(index, 1);
  if (entries.length) state.retiredAcks.set(path, entries);
  else state.retiredAcks.delete(path);
  return true;
}

function pruneRetiredNoteUploadAcks(plugin: FastSync, path: string): RetiredAckEntry[] {
  let state = noteUploadAckStates.get(plugin);
  if (!state) {
    state = new Map<string, RetiredAckEntry[]>();
    noteUploadAckStates.set(plugin, state);
  }
  const active = pruneRetiredEntries(state.get(path), RETIRED_NOTE_UPLOAD_ACK_TTL_MS);
  if (active.length) state.set(path, active);
  else state.delete(path);
  return active;
}

function markNoteModifyAckRetired(plugin: FastSync, path: string, clientOpId?: string): void {
  // vNext servers correlate ACKs directly via clientOpId; skip retired-ACK tombstone bookkeeping.
  if (supportsClientOpId(plugin)) return;
  const entries = pruneRetiredNoteUploadAcks(plugin, path);
  entries.push({ at: Date.now(), ...(clientOpId ? { clientOpId } : {}) });
  noteUploadAckStates.get(plugin)?.set(path, entries.slice(-8));
}

function consumeRetiredNoteModifyAck(plugin: FastSync, path: string): boolean {
  const state = noteUploadAckStates.get(plugin);
  if (!state) return false;
  const entries = pruneRetiredNoteUploadAcks(plugin, path);
  if (!entries.length) return false;
  entries.shift();
  if (entries.length) state.set(path, entries);
  else state.delete(path);
  return true;
}

function consumeRetiredNoteModifyAckByOpId(plugin: FastSync, path: string, clientOpId: string): boolean {
  const state = noteUploadAckStates.get(plugin);
  if (!state) return false;
  const entries = pruneRetiredNoteUploadAcks(plugin, path);
  const index = entries.findIndex(entry => entry.clientOpId === clientOpId);
  if (index === -1) return false;
  entries.splice(index, 1);
  if (entries.length) state.set(path, entries);
  else state.delete(path);
  return true;
}

// Retire an in-flight note upload snapshot without waiting for its ACK.
// Returns true only when a snapshot actually existed (ownership was dropped).
function retireNoteUploadSnapshot(plugin: FastSync, path: string): boolean {
  const snapshots = plugin.syncState?.pendingNoteSendSnapshots;
  if (!snapshots?.has?.(path)) return false;
  const clientOpId = snapshots.get(path)?.clientOpId;
  snapshots.delete(path);
  clearNoteAckWatchdog(plugin, path, false);
  markNoteModifyAckRetired(plugin, path, clientOpId);
  return true;
}

// Drop both an in-flight upload snapshot and any delete reservation for the
// path, releasing the shared concurrency slot only when this cleanup owned it.
function cleanupRetiredNoteOperations(plugin: FastSync, path: string): void {
  const normalized = normalizePath(path);
  const hadUpload = retireNoteUploadSnapshot(plugin, normalized);
  const state = noteDeleteAckStates.get(plugin);
  const hadDelete = plugin.pendingNoteDeleteAcks?.has?.(normalized) === true ||
    state?.owners?.has?.(normalized) === true;
  dropPendingNoteDeleteReservation(plugin, normalized, { markRetired: true, releaseSlot: false });
  if ((hadUpload || hadDelete) && canReleaseNoteDeleteSlot(plugin, normalized)) {
    plugin.concurrencyLimiter?.releaseSlot?.(normalized);
  }
}

function canReleaseNoteDeleteSlot(plugin: FastSync, path: string): boolean {
  return !plugin.syncState?.pendingNoteSendSnapshots?.has?.(path) &&
    !plugin.pendingNoteModifies?.has?.(path) &&
    !noteModifySlotBusy.get(plugin)?.has(path);
}

function setNoteDeleteOwner(plugin: FastSync, path: string, token: number, clientOpId?: string): void {
  const state = noteDeleteAckState(plugin);
  state.owners.set(path, token);
  if (clientOpId) state.opIds.set(path, clientOpId);
  else state.opIds.delete(path);
}

function dropPendingNoteDeleteReservation(
  plugin: FastSync,
  path: string,
  options: { markRetired?: boolean; releaseSlot?: boolean } = {}
): boolean {
  const normalized = normalizePath(path);
  const state = noteDeleteAckStates.get(plugin);
  const pendingSet = plugin.pendingNoteDeleteAcks;
  const hadPending = pendingSet?.has?.(normalized) === true;
  const hadOwner = state?.owners.has(normalized) === true;
  const clientOpId = state?.opIds.get(normalized);
  if (state) {
    state.owners.delete(normalized);
    state.opIds.delete(normalized);
  }
  pendingSet?.delete?.(normalized);
  if (hadPending || hadOwner) {
    clearNoteOpAckWatchdog(plugin, `delete:${normalized}`);
    if (options.markRetired !== false) markNoteDeleteAckRetired(plugin, normalized, clientOpId);
    if (options.releaseSlot && canReleaseNoteDeleteSlot(plugin, normalized)) {
      plugin.concurrencyLimiter?.releaseSlot?.(normalized);
    }
  }
  return hadPending;
}

export function clearPendingNoteDeleteAck(plugin: FastSync, path: string): void {
  dropPendingNoteDeleteReservation(plugin, path, { markRetired: true, releaseSlot: true });
}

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
  notifyPendingDeleteSettled?.(plugin);
}

export function releasePendingNoteOpSlots(plugin: FastSync): void {
  for (const pending of plugin.pendingNoteRenames.values()) {
    const key = normalizePath(pending.newPath);
    clearNoteOpAckWatchdog(plugin, `rename:${key}`);
    plugin.concurrencyLimiter?.releaseSlot?.(pending.newPath, "note");
  }
  plugin.pendingNoteRenames = new Map();
  for (const path of plugin.pendingNoteDeleteAcks) {
    const key = normalizePath(path);
    clearNoteOpAckWatchdog(plugin, `delete:${key}`);
    if (canReleaseNoteDeleteSlot(plugin, key)) {
      plugin.concurrencyLimiter?.releaseSlot?.(key);
    }
  }
  noteDeleteAckStates.delete(plugin);
  noteModifySlotBusy.delete(plugin);
  plugin.pendingNoteDeleteAcks.clear();
}

async function persistNoteConflictSnapshot(
  plugin: FastSync,
  normalizedPath: string,
  localContent: string | undefined,
  remoteContent: string | null,
  remoteHash: string,
  extraMeta: Record<string, unknown>,
  current: () => boolean
): Promise<void> {
  const adapter = plugin.app.vault.adapter;
  const conflictDir = conflictDirectory(plugin);
  const stem = conflictBackupStem(normalizedPath);
  const baseBackupPath = `${conflictDir}/${stem}.base.md`;
  const remoteBackupPath = `${conflictDir}/${stem}.remote.md`;
  const metaBackupPath = `${conflictDir}/${stem}.meta.json`;

  await ensureConflictDirectory(plugin, conflictDir);
  if (!current()) return;

  // null means the true remote version is unavailable; never fabricate it from
  // a diverged local copy (metadata records that explicitly instead).
  if (remoteContent !== null) {
    await adapter.write(remoteBackupPath, remoteContent);
    if (!current()) return;
  }
  await adapter.write(metaBackupPath, JSON.stringify({
    path: normalizedPath,
    serverHash: remoteHash,
    ...extraMeta,
    updatedAt: Date.now(),
  }));

  if (localContent !== undefined && current() && !(await adapter.exists(baseBackupPath))) {
    if (!current()) return;
    await adapter.write(baseBackupPath, localContent);
  }

  dump(remoteContent === null
    ? `[FastSync] Persisted conflict metadata with unavailable remote content: ${normalizedPath}`
    : `[FastSync] Updated remote backup file for conflict: ${remoteBackupPath}`);
}

// The destination is absent. Offer the existing explicit keep-local or
// accept-remote-delete choice, scoped only to this destination. A different
// path chosen by a peer must never be cleaned up by resolving this conflict.
export async function recordMissingRenameSource(plugin: FastSync, path: string, body: string,
    revision: string, current: () => boolean) {
  const emptyHash = await hashContentAsync("");
  if (!current()) return;
  await persistNoteConflictSnapshot(plugin, path, body, "", emptyHash,
    { reason: "rename", remoteDeleted: true, serverRevision: revision }, current);
  if (!current()) return;
  plugin.syncState.conflictedPaths.add(path);
  plugin.syncState.newConflictedPathsThisRound.add(path);
  plugin.localStorageManager.setConflictedPaths(plugin.syncState.conflictedPaths);
  plugin.syncOutbox?.conflict(path);
  plugin.statusBarManager.updateConflictBadge();
  SyncLogManager.getInstance().addLog("receive", "NoteRenameConflict",
    "原路径已在其他设备上移动或删除，已保留本地笔记：" + path, "warning", path);
  showSyncNotice($("ui.status.conflict", { path }), 8000, { tone: "warning" });
}

// Pending rename-conflict sources remain suppressed until the new path is resolved.
// The small registry is persisted (scoped by vault + conflictScope) so a restart
// keeps quarantined or user-recreated sources suppressed, while stale entries are
// self-healed whenever the target path is no longer conflicted.
// 重命名冲突未解决期间抑制旧路径上传；注册表按库与冲突作用域持久化并在目标冲突消失后自愈清理。
type RenameConflictSourceEntry = { newPath: string; scope: number; vault: string };
type RenameConflictSourceRegistry = {
  loaded: boolean;
  entries: Map<string, RenameConflictSourceEntry>;
  seenStateConflict: boolean;
};
const renameConflictSources = new WeakMap<FastSync, RenameConflictSourceRegistry>();
const RENAME_CONFLICT_SOURCES_KEY = "fns-rename-conflict-sources-v1";

function renameConflictScope(plugin: FastSync): number {
  try {
    return conflictScope(plugin);
  } catch {
    return 0;
  }
}

function renameConflictVault(plugin: FastSync): string {
  return typeof plugin.settings?.vault === "string" ? plugin.settings.vault : "";
}

function hasActiveRenameConflict(plugin: FastSync, path: string): boolean {
  const state = plugin.syncState?.conflictedPaths;
  if (state && typeof state.has === "function") {
    if (state.has(path)) return true;
    if (state.size > 0) return false;
  }
  // During startup conflictedPaths is hydrated after smartSync starts; fall back
  // to the persisted list until the in-memory set has been observed non-empty.
  const registry = renameConflictSources.get(plugin);
  if (!registry?.seenStateConflict) {
    try {
      const persisted = plugin.localStorageManager?.getConflictedPaths?.();
      if (persisted && typeof persisted.has === "function" && persisted.has(path)) return true;
    } catch {
      // Ignore unavailable storage stubs
    }
  }
  return false;
}

function getRenameConflictRegistry(plugin: FastSync): RenameConflictSourceRegistry {
  let registry = renameConflictSources.get(plugin);
  if (!registry) {
    registry = { loaded: false, entries: new Map<string, RenameConflictSourceEntry>(), seenStateConflict: false };
    renameConflictSources.set(plugin, registry);
  }
  if (!registry.loaded) {
    registry.loaded = true;
    let raw: unknown;
    try {
      const app = plugin.app as { loadLocalStorage?: (key: string) => unknown } | undefined;
      if (typeof app?.loadLocalStorage === "function") {
        raw = app.loadLocalStorage(RENAME_CONFLICT_SOURCES_KEY);
      } else {
        const storage = plugin.localStorageManager as unknown as {
          getMetadata?: (field: string) => unknown;
        } | undefined;
        if (typeof storage?.getMetadata === "function") {
          raw = storage.getMetadata(RENAME_CONFLICT_SOURCES_KEY);
        }
      }
    } catch {
      raw = undefined;
    }
    let parsed: unknown = raw;
    if (typeof raw === "string") {
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = undefined;
      }
    }
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { entries?: unknown }).entries)
        ? (parsed as { entries: unknown[] }).entries
        : [];
    for (const item of list) {
      let oldPath = "";
      let newPath = "";
      let scope: number | undefined;
      let vault: string | undefined;
      if (Array.isArray(item)) {
        const [rawOld, rawNew, rawScope, rawVault] = item as unknown[];
        if (typeof rawOld === "string") oldPath = rawOld;
        if (typeof rawNew === "string") newPath = rawNew;
        if (typeof rawScope === "number") scope = rawScope;
        if (typeof rawVault === "string") vault = rawVault;
      } else if (item && typeof item === "object") {
        const record = item as Record<string, unknown>;
        oldPath = record.oldPath as string;
        newPath = record.newPath as string;
        scope = record.scope as number;
        vault = record.vault as string;
      }
      if (typeof oldPath !== "string" || typeof newPath !== "string" || !oldPath || !newPath) continue;
      if (typeof scope !== "number" || !Number.isSafeInteger(scope) || scope < 0) continue;
      if (typeof vault !== "string") continue;
      registry.entries.set(normalizePath(oldPath), {
        newPath: normalizePath(newPath),
        scope,
        vault,
      });
    }
  }
  return registry;
}

function persistRenameConflictSources(plugin: FastSync, registry: RenameConflictSourceRegistry): void {
  try {
    const entries = Array.from(registry.entries, ([oldPath, entry]) => ({ oldPath, ...entry }));
    const payload = entries.length ? JSON.stringify({ version: 1, entries }) : null;
    const app = plugin.app as { saveLocalStorage?: (key: string, value: unknown) => void } | undefined;
    if (typeof app?.saveLocalStorage === "function") {
      app.saveLocalStorage(RENAME_CONFLICT_SOURCES_KEY, payload);
      return;
    }
    const storage = plugin.localStorageManager as unknown as {
      setMetadata?: (field: string, value: unknown) => void;
    } | undefined;
    if (typeof storage?.setMetadata === "function") {
      storage.setMetadata(RENAME_CONFLICT_SOURCES_KEY, payload ?? "");
    }
  } catch {
    // Storage failures must not break conflict handling; in-memory state remains authoritative.
  }
}

function pruneRenameConflictRegistry(plugin: FastSync, registry: RenameConflictSourceRegistry): boolean {
  const state = plugin.syncState?.conflictedPaths;
  if (state && typeof state.size === "number" && state.size > 0) registry.seenStateConflict = true;
  const scope = renameConflictScope(plugin);
  const vault = renameConflictVault(plugin);
  let changed = false;
  for (const [oldPath, entry] of Array.from(registry.entries)) {
    if (entry.vault !== vault || entry.scope !== scope ||
        !hasActiveRenameConflict(plugin, entry.newPath)) {
      registry.entries.delete(oldPath);
      changed = true;
    }
  }
  return changed;
}

export function pruneRenameConflictSources(plugin: FastSync): void {
  const registry = getRenameConflictRegistry(plugin);
  if (pruneRenameConflictRegistry(plugin, registry)) {
    persistRenameConflictSources(plugin, registry);
  }
}

export function registerRenameConflictSource(plugin: FastSync, oldPath: string, newPath: string): void {
  const registry = getRenameConflictRegistry(plugin);
  pruneRenameConflictRegistry(plugin, registry);
  registry.entries.set(normalizePath(oldPath), {
    newPath: normalizePath(newPath),
    scope: renameConflictScope(plugin),
    vault: renameConflictVault(plugin),
  });
  persistRenameConflictSources(plugin, registry);
}

export function clearRenameConflictSource(plugin: FastSync, oldPath: string): void {
  const registry = getRenameConflictRegistry(plugin);
  if (registry.entries.delete(normalizePath(oldPath))) {
    persistRenameConflictSources(plugin, registry);
  }
}

export function clearRenameConflictSourceByNewPath(plugin: FastSync, newPath: string): void {
  const registry = getRenameConflictRegistry(plugin);
  const target = normalizePath(newPath);
  let changed = false;
  for (const [oldPath, entry] of Array.from(registry.entries)) {
    if (entry.newPath === target) {
      registry.entries.delete(oldPath);
      changed = true;
    }
  }
  if (changed) persistRenameConflictSources(plugin, registry);
}

export function isPendingRenameConflictSource(plugin: FastSync, path: string): boolean {
  const registry = getRenameConflictRegistry(plugin);
  if (pruneRenameConflictRegistry(plugin, registry)) {
    persistRenameConflictSources(plugin, registry);
  }
  return registry.entries.has(normalizePath(path));
}

/**
 * Quarantine the stale source path after a durable conflict snapshot exists:
 * remove the local duplicate without losing its content (kept in .remote.md)
 * and without emitting a delete event that could race the pending resolution.
 * 冲突快照落盘后隔离旧路径本地副本，保留快照内容并避免扫描/上传复活。
 */
async function quarantineRenameConflictSource(
  plugin: FastSync,
  oldPath: string,
  expectedContent: string,
  sourceFile: TFile,
  current: () => boolean
): Promise<boolean> {
  const normalized = normalizePath(oldPath);
  const latest = plugin.app.vault.getFileByPath(normalized);
  if (!(latest instanceof TFile) || latest !== sourceFile) return false;
  let content: string;
  try {
    content = await plugin.app.vault.read(latest);
  } catch {
    return false;
  }
  if (!current() || plugin.app.vault.getFileByPath(normalized) !== latest) return false;
  // Source changed after snapshot creation: keep the user's copy intact instead of deleting it silently.
  if (content !== expectedContent) {
    dump(`[FastSync] Preserve modified rename-conflict source: ${normalized}`);
    return false;
  }
  plugin.addIgnoredFile(normalized);
  plugin.lastSyncPathDeleted.add(normalized);
  try {
    await trashVaultItem(plugin.app, latest);
    if (plugin.app.vault.getFileByPath(normalized) === latest) return false;
    plugin.pendingNoteModifies.delete(normalized);
    plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
    cleanupRetiredNoteOperations(plugin, normalized);
    plugin.fileHashManager.removeFileHash(normalized);
    plugin.lastSyncMtime.delete(normalized);
    plugin.smartSync?.ackStructural?.(normalized);
    return true;
  } catch (e) {
    console.error("Failed to quarantine renamed conflict source:", oldPath, e);
    return false;
  } finally {
    window.setTimeout(() => {
      plugin.removeIgnoredFile(normalized);
      plugin.lastSyncPathDeleted.delete(normalized);
    }, 500);
  }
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
    plugin.syncOutbox?.wake();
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
  (timer as unknown as { unref?: () => void })?.unref?.();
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
export const noteModify = async function (file: TAbstractFile, plugin: FastSync, eventEnter: boolean = false,
    push?: {baseHash: string; current: (content: string) => boolean},
    onSkip?: (reason: "unchanged" | "busy" | "excluded") => void) {
  if (!push && plugin.smartSync?.holdRepair?.(normalizePath(file.path))) return;
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
  if (!(file instanceof TFile)) return;
  const normalizedPath = normalizePath(file.path);
  if (!normalizedPath.toLowerCase().endsWith(".md")) return;
  if (eventEnter && plugin.isIgnoredFile(normalizedPath)) return;
  if (isPathExcluded(normalizedPath, plugin)) { onSkip?.("excluded"); return; }

  // Issue #276: 处于未解决冲突状态的笔记禁止自动上传，避免静默覆盖其他设备
  if (plugin.syncState.conflictedPaths.has(normalizedPath) || isPendingRenameConflictSource(plugin, normalizedPath)) {
    dump(`Note modify skipped (pending conflict resolution): ${normalizedPath}`);
    return;
  }

  // Edits at the destination must follow the move. The rename ACK rechecks the latest bytes.
  if (!push && useNoteCommit(plugin)) {
    if (plugin.syncOutbox?.protected(normalizedPath)) return;
    if (plugin.pendingNoteRenames?.has(normalizedPath) || plugin.syncState.startingNoteMoves?.has(file)) return;
    for (const snapshot of plugin.syncState.pendingNoteSendSnapshots.values()) {
      if (snapshot.moveAfterAck?.file === file && snapshot.moveAfterAck.current()) return;
    }
  }
  const { priority, bulk } = notePriority(plugin, normalizedPath);
  const sentToSocket = await plugin.lockManager.withLock(normalizedPath, async () => {
    const latestFile = plugin.app.vault.getFileByPath(normalizedPath);
    if (!(latestFile instanceof TFile) || !latestFile.stat) return;
    if (plugin.syncState.conflictedPaths.has(normalizedPath)) return;

    if (latestFile.stat.size > (plugin.settings.noteSyncLimit ?? 20) * 1048576) return;
    // The wire ACK identifies a path, not a version. Keep exactly one version in flight.
    const inFlight = plugin.syncState.pendingNoteSendSnapshots.get(normalizedPath);
    if (inFlight) {
      inFlight.dirty = true;
      onSkip?.("busy");
      return;
    }

    // Admit before reading so a directory import cannot start hundreds of
    // concurrent reads. Only an accepted send transfers ownership to its ACK.
    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath, false, priority, "default", bulk);
    if (!acquired) {
      // Live edits have no round context: cancellation must re-queue them, not drop them.
      plugin.smartSync?.retryTransfer(normalizedPath);
      return;
    }
    let busy = noteModifySlotBusy.get(plugin);
    if (!busy) noteModifySlotBusy.set(plugin, busy = new Set<string>());
    busy.add(normalizedPath);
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
      // 命中 (mtime, size) 缓存导致发送新内容却携带旧哈希；同时阻止非空但不可读的文档误传空内容
      let content = await safeReadNoteText(plugin.app, latestFile);
      if (latestFile.stat.mtime !== sendMtime || latestFile.stat.size !== sendSize) {
        sendMtime = latestFile.stat.mtime;
        sendSize = latestFile.stat.size;
        content = await safeReadNoteText(plugin.app, latestFile);
      }
      const contentHash = await hashContentAsync(content);
      const finalMtime = sendMtime;
      const finalSize = sendSize;
      if (finalSize > (plugin.settings.noteSyncLimit ?? 20) * 1048576) return;

      if (!push && contentHash === baseHash && (lastSyncMtime !== undefined && lastSyncMtime === finalMtime)) {
        onSkip?.("unchanged");
        dump(`Note modify intercepted (content hash & mtime match): ${normalizedPath}`);
        return;
      }

      const useCommit = useNoteCommit(plugin);
      // #326 legacy-server guard: when connected to a pre-vNext server without NoteCommit,
      // probe with NoteRePush before uploading an unsynced empty note.
      if (!useCommit && probeEmptyNoteInsteadOfUpload(plugin, normalizedPath, content, baseHash)) {
        return;
      }
      if (push && (!useCommit || !push.current(content))) return;
      const commitBase = useCommit
        ? push ?? await resolveCommitBaseHash(plugin, "note", normalizedPath, "modify", baseHash)
        : null;
      const safeCtime = getSafeCtime(latestFile.stat) || Date.now();
      const safeMtime = finalMtime > 0 ? finalMtime : Date.now();

      const earlier = plugin.syncState.pendingNoteSendSnapshots.get(normalizedPath);
      if (earlier) {
        earlier.dirty = true;
        ownedByAck = true;
        return;
      }
      const clientOpId = newNoteClientOpId();
      const sendData = useCommit
        ? {
            vault: plugin.settings.vault,
            ctime: safeCtime,
            mtime: safeMtime,
            path: normalizedPath,
            pathHash: hashContent(normalizedPath),
            content: content,
            contentHash: contentHash,
            baseHash: commitBase!.baseHash,
            clientOpId,
          }
        : {
            vault: plugin.settings.vault,
            ctime: getSafeCtime(latestFile.stat),
            mtime: finalMtime,
            path: normalizedPath,
            pathHash: hashContent(normalizedPath),
            content: content,
            contentHash: contentHash,
            clientOpId,
            // 始终传递 baseHash 信息，如果不可用则标记 baseHashMissing
            ...(baseHash !== null ? { baseHash } : { baseHashMissing: true }),
          };
      if (contentHash !== baseHash) {
        // 新建操作覆盖删除意图，清除 pending 防止晚到的 Ack 错误删除新文件 hash
        dropPendingNoteDeleteReservation(plugin, normalizedPath, { markRetired: true });
        plugin.pendingNoteModifies.set(normalizedPath, contentHash);
        plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
      }
      const sentSnapshot = {
        hash: contentHash,
        mtime: finalMtime,
        size: finalSize,
        clientOpId,
        ...(useCommit && commitBase ? { commitBaseHash: commitBase.baseHash, sentEmpty: content === "" } : {}),
      };
      if (!push && useCommit) plugin.syncOutbox?.edit(normalizedPath, contentHash);
      plugin.syncState.pendingNoteSendSnapshots.set(normalizedPath, sentSnapshot);

      let sent;
      try {
        sent = await plugin.websocket.SendMessage(useCommit ? "NoteCommit" : "NoteModify", sendData);
      } catch (error) {
        plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
        throw error;
      }
      if (!sent) {
        plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
        dump(`Note modify send failed (not connected/cancelled): ${normalizedPath}`);
        return;
      }
      dump(`Note modify send`, sendData.path, sendData.contentHash, sendData.mtime, sendData.pathHash);
      scheduleNoteAckWatchdog(plugin, normalizedPath, sentSnapshot);
      ownedByAck = true;
      return true;
    } finally {
      noteModifySlotBusy.get(plugin)?.delete(normalizedPath);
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

  // 处于未解决冲突的笔记，其远端版本是冲突的另一方：本地删除不得直接删掉服务端副本
  if (plugin.syncState.conflictedPaths.has(normalizedPath)) {
    dump(`Note delete skipped (pending conflict resolution): ${normalizedPath}`);
    return;
  }

  // --- 新增：删除拦截 ---
  if (plugin.lastSyncPathDeleted.has(normalizedPath)) {
    dump(`Note delete intercepted: ${normalizedPath}`);
    return;
  }

  const releaseDeleteTrack = beginPendingDeleteTrack?.(plugin, normalizedPath);
  try {
    await plugin.lockManager.withLock(normalizedPath, async () => {
    const obsolete = () => !!plugin.app.vault.getFileByPath?.(normalizedPath) ||
      plugin.syncState.conflictedPaths.has(normalizedPath) || plugin.settings.readonlySyncEnabled || !plugin.settings.syncEnabled;
    if (obsolete()) return;
    // 清理可能存在的待确认上传记录与滞留的空白探测标记（f34626a），避免 pending map 内存泄漏
    clearEmptyNoteConfirmedAbsent(plugin, normalizedPath);
    plugin.pendingNoteModifies.delete(normalizedPath);
    retireNoteUploadSnapshot(plugin, normalizedPath);
    clearNoteAckWatchdog(plugin, normalizedPath, false);
    plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);

    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath, false, 20);
    if (!acquired) return;
    // 排队期间若同名笔记已被重建，则删除指令已过期，不得删除服务端新版本
    if (plugin.app.vault.getFileByPath?.(normalizedPath) || plugin.syncState.conflictedPaths.has(normalizedPath)) {
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      return;
    }

    const useCommit = useNoteCommit(plugin);
    let commitBaseHash = "";
    if (useCommit) {
      const resolved = await resolveCommitBaseHash(plugin, "note", normalizedPath, "delete", plugin.fileHashManager.getPathHash(normalizedPath));
      if (obsolete()) {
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

    const clientOpId = newNoteClientOpId();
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
    const deleteToken = ++noteDeleteAckOwnerSeq;
    const sent = await plugin.websocket.SendMessage(useCommit ? "NoteCommitDelete" : "NoteDelete", data, obsolete, () => {
      // 消息真正写入 TCP 缓冲区后加入 pending set，等待 NoteDeleteAck 再删 hash
      plugin.pendingNoteDeleteAcks.add(normalizedPath);
      setNoteDeleteOwner(plugin, normalizedPath, deleteToken, clientOpId);
    });
    if (!sent) {
      if (noteDeleteAckStates.get(plugin)?.owners.get(normalizedPath) === deleteToken) {
        noteDeleteAckStates.get(plugin)?.owners.delete(normalizedPath);
        noteDeleteAckStates.get(plugin)?.opIds.delete(normalizedPath);
        plugin.pendingNoteDeleteAcks.delete(normalizedPath);
      }
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      plugin.smartSync?.retryTransfer(normalizedPath);
      return;
    }
    scheduleNoteOpAckWatchdog(plugin, `delete:${normalizedPath}`, () => {
      const state = noteDeleteAckStates.get(plugin);
      if (state?.owners.get(normalizedPath) !== deleteToken ||
          !plugin.pendingNoteDeleteAcks.has(normalizedPath)) return;
      dump(`[LiveAckWatchdog] NoteDeleteAck timeout for ${normalizedPath}; releasing slot`);
      state.owners.delete(normalizedPath);
      state.opIds.delete(normalizedPath);
      plugin.pendingNoteDeleteAcks.delete(normalizedPath);
      clearNoteOpAckWatchdog(plugin, `delete:${normalizedPath}`);
      notifyPendingDeleteSettled?.(plugin, normalizedPath);
      plugin.fileHashManager?.removeFileHash?.(normalizedPath);
      if (!plugin.app.vault.getFileByPath?.(normalizedPath)) {
        plugin.smartSync?.ackStructural?.(normalizedPath);
      }
      if (canReleaseNoteDeleteSlot(plugin, normalizedPath)) {
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      }
      plugin.smartSync?.retryTransfer(normalizedPath);
    });
    dump(`Note delete send`, normalizedPath);
    }, { maxRetries: 3, retryInterval: 50 });
  } finally {
    releaseDeleteTrack?.();
  }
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
  if (plugin.syncState.conflictedPaths.has(normalizedPath)) return;

  const releaseDeleteTrack = beginPendingDeleteTrack?.(plugin, normalizedPath);
  try {
    await plugin.lockManager.withLock(normalizedPath, async () => {
    const obsolete = () => !!plugin.app.vault.getFileByPath?.(normalizedPath) ||
      plugin.syncState.conflictedPaths.has(normalizedPath) || plugin.settings.readonlySyncEnabled || !plugin.settings.syncEnabled;
    if (obsolete()) return;
    // 清理可能存在的待确认上传记录与滞留的空白探测标记（f34626a），避免 pending map 内存泄漏
    clearEmptyNoteConfirmedAbsent(plugin, normalizedPath);
    plugin.pendingNoteModifies.delete(normalizedPath);
    retireNoteUploadSnapshot(plugin, normalizedPath);
    clearNoteAckWatchdog(plugin, normalizedPath, false);
    plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);

    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath, false, 20);
    if (!acquired) return;
    if (plugin.app.vault.getFileByPath?.(normalizedPath) || plugin.syncState.conflictedPaths.has(normalizedPath)) {
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      return;
    }

    const useCommit = useNoteCommit(plugin);
    let commitBaseHash = "";
    if (useCommit) {
      const resolved = await resolveCommitBaseHash(plugin, "note", normalizedPath, "delete", plugin.fileHashManager.getPathHash(normalizedPath));
      if (obsolete()) {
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

    const deleteToken = ++noteDeleteAckOwnerSeq;
    const clientOpId = newNoteClientOpId();
    const sent = await plugin.websocket.SendMessage(
      useCommit ? "NoteCommitDelete" : "NoteDelete",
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
      obsolete,
      () => {
        plugin.pendingNoteDeleteAcks.add(normalizedPath);
        setNoteDeleteOwner(plugin, normalizedPath, deleteToken, clientOpId);
      }
    );
    if (!sent) {
      if (noteDeleteAckStates.get(plugin)?.owners.get(normalizedPath) === deleteToken) {
        noteDeleteAckStates.get(plugin)?.owners.delete(normalizedPath);
        noteDeleteAckStates.get(plugin)?.opIds.delete(normalizedPath);
        plugin.pendingNoteDeleteAcks.delete(normalizedPath);
      }
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      plugin.smartSync?.retryTransfer(normalizedPath);
      return;
    }
    scheduleNoteOpAckWatchdog(plugin, `delete:${normalizedPath}`, () => {
      const state = noteDeleteAckStates.get(plugin);
      if (state?.owners.get(normalizedPath) !== deleteToken ||
          !plugin.pendingNoteDeleteAcks.has(normalizedPath)) return;
      dump(`[LiveAckWatchdog] NoteDeleteAck timeout for ${normalizedPath}; releasing slot`);
      state.owners.delete(normalizedPath);
      state.opIds.delete(normalizedPath);
      plugin.pendingNoteDeleteAcks.delete(normalizedPath);
      clearNoteOpAckWatchdog(plugin, `delete:${normalizedPath}`);
      notifyPendingDeleteSettled?.(plugin, normalizedPath);
      plugin.fileHashManager?.removeFileHash?.(normalizedPath);
      if (!plugin.app.vault.getFileByPath?.(normalizedPath)) {
        plugin.smartSync?.ackStructural?.(normalizedPath);
      }
      if (canReleaseNoteDeleteSlot(plugin, normalizedPath)) {
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      }
      plugin.smartSync?.retryTransfer(normalizedPath);
    });
    dump(`Note delete by path send`, normalizedPath);
    }, { maxRetries: 3, retryInterval: 50 });
  } finally {
    releaseDeleteTrack?.();
  }
};

/**
 * 笔记重命名事件处理
 */
export const noteRename = async function (file: TAbstractFile, oldfile: string, plugin: FastSync,
    eventEnter: boolean = false, replacement?: TFile) {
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

  // 重命名涉及两个路径：同时按序锁定旧/新路径，避免与同旧路径的 noteModify 交错而在服务端复活旧笔记
  const blocked = () => plugin.syncState.conflictedPaths.has(normalizedOldPath) || plugin.syncState.conflictedPaths.has(normalizedNewPath);
  if (blocked()) {
    dump(`Note rename skipped (old path has unresolved conflict): ${normalizedOldPath} -> ${normalizedNewPath}`);
    plugin.smartSync?.retryTransfer(normalizedNewPath);
    return;
  }
  if (useNoteCommit(plugin)) plugin.syncOutbox?.move(normalizedOldPath, normalizedNewPath);
  const scope = captureRename(plugin, file, normalizedOldPath, normalizedNewPath);
  const snapshots = plugin.syncState.pendingNoteSendSnapshots;
  if (useNoteCommit(plugin)) {
    // A second move of the same file continues from the first confirmed destination.
    for (const move of plugin.pendingNoteRenames.values()) {
      if ((move as PendingNoteRename).movingFile === file && move.current()) return;
    }
    // A -> B -> C while A is being committed. The same TFile now points at C.
    for (const snapshot of snapshots.values()) {
      if (snapshot.moveAfterAck?.file === file && snapshot.moveAfterAck.current()) return;
    }
  }
  const runLocked = (fn: () => Promise<void>) => typeof plugin.lockManager.withRenameLocks === "function"
    ? plugin.lockManager.withRenameLocks(normalizedOldPath, normalizedNewPath, fn)
    : plugin.lockManager.withLock(normalizedNewPath, fn, { maxRetries: 5, retryInterval: 50 });
  const starting = plugin.syncState.startingNoteMoves;
  if (eventEnter && starting?.has(file)) return;
  let uploadInstead = false;
  let sentMove = false;
  const ownsStart = starting && !starting.has(file);
  if (ownsStart) starting.add(file);
  await runLocked(async () => {
    if (!scope.current() || plugin.pendingNoteRenames.has(normalizedNewPath)) return;
    // The path lock covers buffering only. Capture the baseline after the source edit settles.
    const edit = snapshots?.get(normalizedOldPath);
    if (useNoteCommit(plugin) && edit && !edit.context && edit.clientOpId) {
      edit.moveAfterAck = { file, current: scope.current };
      return;
    }
    // During a vault rename Obsidian can briefly return a placeholder with null stat.
    // Confirm absence on disk before ignoring that exact placeholder, never a recreated file.
    const sourceEntry = plugin.app.vault.getFileByPath?.(normalizedOldPath);
    let placeholder: TFile | undefined;
    if (sourceEntry && sourceEntry !== file && !sourceEntry.stat) {
      if (!plugin.app.vault.adapter?.exists || await plugin.app.vault.adapter.exists(normalizedOldPath)) return;
      placeholder = sourceEntry;
    }
    if (!file.stat || !scope.current()) return;
    const pendingRename = captureRename(plugin, file, normalizedOldPath, normalizedNewPath);
    clearEmptyNoteConfirmedAbsent(plugin, normalizedOldPath);
    clearEmptyNoteConfirmedAbsent(plugin, normalizedNewPath);
    if (blocked()) return;
    const clientOpId = newNoteClientOpId();
    const data = {
      vault: plugin.settings.vault,
      path: normalizedNewPath,
      pathHash: hashContent(normalizedNewPath),
      oldPath: normalizedOldPath,
      oldPathHash: hashContent(normalizedOldPath),
      clientOpId,
    };

    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedNewPath, true, 20, "note");
    if (!acquired) return;

    const recreated = () => {
      const entry = plugin.app.vault.getFileByPath?.(normalizedOldPath);
      // Replay may have verified an explicit recreation against the original
      // server bytes. Only that exact replacement may coexist with this move.
      if (replacement) return entry !== replacement || !replacement.stat;
      return entry && entry !== file && (entry !== placeholder || !!entry.stat);
    };
    const obsolete = () => blocked() || file.path !== normalizedNewPath || !!recreated() ||
      plugin.app.vault.getFileByPath(normalizedNewPath) !== file || !pendingRename.current() || plugin.settings.readonlySyncEnabled || !plugin.settings.syncEnabled;
    if (obsolete()) {
      plugin.concurrencyLimiter.releaseSlot(normalizedNewPath, "note");
      return;
    }

    const useCommit = useNoteCommit(plugin);
    let renamePayload: Record<string, unknown>;
    if (useCommit) {
      const resolved = await resolveCommitBaseHash(plugin, "note", normalizedOldPath, "rename", plugin.fileHashManager.getPathHash(normalizedOldPath));
      if (obsolete()) {
        plugin.concurrencyLimiter.releaseSlot(normalizedNewPath, "note");
        return;
      }
      // If the old path does not exist on the server at all (e.g. moved before initial upload settled),
      // NoteCommitRename cannot accept baseHash="absent"; upload the note directly at its new path.
      if (resolved.head && !resolved.head.exists && !resolved.head.deleted) {
        if (!plugin.app.vault.getFileByPath?.(normalizedOldPath)) {
          plugin.fileHashManager?.removeFileHash?.(normalizedOldPath);
          plugin.smartSync?.ackStructural?.(normalizedOldPath);
        }
        plugin.concurrencyLimiter.releaseSlot(normalizedNewPath, "note");
        plugin.syncOutbox?.ackMove(normalizedOldPath, normalizedNewPath);
        uploadInstead = true;
        return;
      }
      const targetBaseHash = resolveRenameTargetBaseHash(plugin, "note", normalizedNewPath);
      renamePayload = {
        vault: plugin.settings.vault,
        path: normalizedNewPath,
        oldPath: normalizedOldPath,
        baseHash: resolved.baseHash,
        ...(targetBaseHash ? { targetBaseHash } : {}),
        clientOpId,
      };
    } else {
      renamePayload = data;
    }

    (pendingRename as PendingNoteRename).clientOpId = clientOpId;
    if (useCommit) (pendingRename as PendingNoteRename).movingFile = file;
    // 将重命名信息存入 Map（key 为 newPath），等待服务端 NoteRenameAck 按 path 精确匹配后再更新 hashManager
    if (useCommit) plugin.syncOutbox?.sending(normalizedOldPath, normalizedNewPath);
    plugin.pendingNoteRenames.set(normalizedNewPath, pendingRename);
    const sent = await plugin.websocket.SendMessage(useCommit ? "NoteCommitRename" : "NoteRename", renamePayload, obsolete);
    if (!sent) {
      plugin.pendingNoteRenames.delete(normalizedNewPath);
      plugin.concurrencyLimiter.releaseSlot(normalizedNewPath, "note");
      return;
    }
    sentMove = true;
    scheduleNoteOpAckWatchdog(plugin, `rename:${normalizedNewPath}`, () => {
      if (plugin.pendingNoteRenames.get(normalizedNewPath) !== pendingRename) return;
      dump(`[LiveAckWatchdog] NoteRenameAck timeout for ${normalizedNewPath}; releasing slot`);
      plugin.pendingNoteRenames.delete(normalizedNewPath);
      plugin.concurrencyLimiter.releaseSlot(normalizedNewPath, "note");
      plugin.syncOutbox?.wake();
      plugin.smartSync?.retryTransfer(normalizedNewPath);
    });
    dump(`Note rename send`, data.path, data.pathHash);
  }).finally(() => { if (ownsStart) starting.delete(file); });
  if (!scope.current() || plugin.app.vault.getFileByPath(file.path) !== file) return;
  if (uploadInstead) {
    await noteModify(file, plugin, false);
  } else if (!sentMove && file.path !== normalizedNewPath && file.path !== normalizedOldPath && useNoteCommit(plugin)) {
    await noteRename(file, normalizedOldPath, plugin);
  }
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
function noteDeliveryGuard(plugin: FastSync, data: Pick<ReceiveMessage, 'context' | 'pageIndex'>) {
  const socket = plugin.websocket?.ws;
  const { vault, api, apiToken } = plugin.settings;
  const direction = plugin.syncState.direction;
  const paged = !!data.context || data.pageIndex !== undefined;
  const context = data.context || plugin.syncState.activeSyncContext;
  return () => !plugin.unloaded && plugin.settings.syncEnabled !== false &&
    plugin.settings.vault === vault && plugin.settings.api === api && plugin.settings.apiToken === apiToken &&
    direction === plugin.syncState.direction && socket === plugin.websocket?.ws && (socket?.readyState === undefined || socket.readyState === 1) &&
    (paged ? !!context && context === plugin.syncState.activeSyncContext : !plugin.syncState.direction);
}

// Archive before either side is replaced. A failed readback leaves both sides
// intact and falls through to the ordinary conflict resolver.
async function archiveOlderNote(plugin: FastSync, path: string, side: "local" | "remote", mtime: number, content: string) {
  const adapter = plugin.app.vault.adapter;
  const dir = getPluginDir(plugin) + "/conflict-archive";
  try {
    if (!await adapter.exists(dir)) {
      try { await adapter.mkdir(dir); }
      catch (error) { if (!await adapter.exists(dir)) throw error; }
    }
    const target = dir + "/" + conflictScope(plugin) + "-" + hashContent(path) + "-" + Date.now() + "-" + side + ".json";
    if (await adapter.exists(target)) return false;
    const archive = JSON.stringify({ path, mtime, side, content });
    await adapter.write(target, archive);
    return await adapter.read(target) === archive;
  } catch (error) {
    dumpError("Failed to archive older note", error);
    return false;
  }
}

function clearResolvedNote(plugin: FastSync, path: string) {
  plugin.syncState.dropConflict(path,
    () => plugin.localStorageManager.setConflictedPaths(plugin.syncState.conflictedPaths),
    () => plugin.statusBarManager.updateConflictBadge());
  clearRenameConflictSourceByNewPath(plugin, path);
  SyncLogManager.getInstance().resolveFailures?.(
    ["NoteManualMergeConflict", "NoteModifyConflict", "NoteDeleteConflict", "NoteModify", "NoteCommit", "NoteCommitAck"],
    path
  );
  autoMergeRequested.get(plugin)?.delete(path);
}

async function sendLatestNote(plugin: FastSync, file: TFile, content: string, hash: string, data: ReceiveMessage, valid: () => boolean) {
  const path = file.path;
  const scope = conflictScope(plugin);
  const snapshots = plugin.syncState.pendingNoteSendSnapshots;
  if (!await plugin.concurrencyLimiter.waitForSlot(path)) throw Error("Note upload cancelled");
  if (snapshots.has(path)) throw Error("Note upload already in progress");
  const context = data.context || (data.pageIndex !== undefined ? plugin.syncState.activeSyncContext ?? undefined : undefined);
  const clientOpId = newNoteClientOpId();
  const snapshot = { hash, context, mtime: file.stat.mtime, size: file.stat.size, clientOpId, onAccepted: () => {
    if (scope === conflictScope(plugin)) clearResolvedNote(plugin, path);
  }};
  let sent = false;
  try {
    if (!valid()) throw Error("Note changed before upload");
    dropPendingNoteDeleteReservation(plugin, path, { markRetired: true });
    plugin.pendingNoteModifies.set(path, hash);
    plugin.localStorageManager.savePending("pendingNoteModifies", plugin.pendingNoteModifies);
    snapshots.set(path, snapshot);
    if (context) {
      plugin.syncState.pendingNotePushPaths.add(path);
      if (data.pageIndex !== undefined) plugin.syncState.pendingNotePushPageIndex.set(path, data.pageIndex);
    }
    const useCommit = useNoteCommit(plugin);
    let commitBaseHash: string | undefined;
    if (useCommit) {
      if (isValidRevisionToken(data.revision)) {
        commitBaseHash = data.revision;
      } else {
        deleteCachedRevision(plugin, "note", path);
        commitBaseHash = (await resolveCommitBaseHash(plugin, "note", path, "modify", data.contentHash)).baseHash;
      }
      if (!valid()) throw Error("Note changed before upload");
    }
    sent = await plugin.websocket.SendMessage(useCommit ? "NoteCommit" : "NoteModify", {
      vault: plugin.settings.vault, path, pathHash: hashContent(path),
      content, contentHash: hash,
      baseHash: useCommit ? commitBaseHash : data.contentHash,
      mtime: snapshot.mtime > 0 ? snapshot.mtime : Date.now(),
      ctime: getSafeCtime(file.stat) || Date.now(),
      clientOpId,
    }, () => !valid() || snapshots.get(path) !== snapshot, undefined, context);
    if (!sent) throw Error("Latest note upload deferred");
    if (!context && snapshots.get(path) === snapshot) scheduleNoteAckWatchdog(plugin, path, snapshot);
    return !!context;
  } finally {
    if (!sent && (!snapshots.has(path) || snapshots.get(path) === snapshot)) {
      snapshots.delete(path);
      if (context) {
        plugin.syncState.pendingNotePushPaths.delete(path);
        plugin.syncState.pendingNotePushPageIndex.delete(path);
      }
      plugin.concurrencyLimiter.releaseSlot(path);
    }
  }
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
  let completionOwnedByAck = false;
  const wasEmptyProbeOrAutoFill =
    consumeEmptyNoteProbe(plugin, normalizedPath) ||
    consumeEmptyNoteAutoFill(plugin, normalizedPath);
  dump(`Receive note modify:`, normalizedPath, data.contentHash, data.mtime, data.pathHash);

  try {
    await plugin.lockManager.withLock(normalizedPath, async () => {
      if (!current()) return;
      const file = plugin.app.vault.getFileByPath(normalizedPath);
      const replace = plugin.syncState?.singlePullGuard?.(data.context, normalizedPath, "note");
      // A late delta cannot cancel a queued local move. Recheck the server via
      // conditional writes before retiring it, including when the ACK is lost.
      if (!replace && !plugin.syncState.direction && (plugin.syncOutbox?.deferPush(normalizedPath, data.revision) ||
          (!file?.stat && isPendingRenameConflictSource(plugin, normalizedPath)))) {
        plugin.websocket?.confirmApplied?.(data.receipt);
        return;
      }
      if (replace && (typeof data.content !== "string" || await hashContentAsync(data.content) !== data.contentHash)) {
        throw Error($("ui.single.invalid"));
      }
      plugin.addIgnoredFile(normalizedPath);
      try {
        if (file) {
          if (!replace && plugin.smartSync?.holdRepair?.(normalizedPath)) return;
          // A clean scan or unchanged metadata cannot rule out an edit between scans.
          const checkTarget = guardNote(plugin, file);
          const twoWay = !replace && plugin.syncState.direction !== "pull";
          const localContent = twoWay ? await safeReadNoteText(plugin.app, file) : undefined;
          const localHash = localContent === undefined ? undefined : await hashContentAsync(localContent);
          if (!current()) return;
          checkTarget();
          const hasPendingLocalEdit = plugin.pendingNoteModifies.has(normalizedPath) ||
            plugin.syncState.pendingNoteSendSnapshots.has(normalizedPath) ||
            plugin.fileHashManager?.requiresVerification?.(normalizedPath);
          const allowSilentEmptyFill =
            wasEmptyProbeOrAutoFill &&
            localContent === "" &&
            plugin.fileHashManager.getPathHash(normalizedPath) === null &&
            !hasPendingLocalEdit &&
            !plugin.syncState.conflictedPaths.has(normalizedPath);

          if (twoWay && !allowSilentEmptyFill && (hasPendingLocalEdit || plugin.syncState.conflictedPaths.has(normalizedPath) ||
              localHash !== plugin.fileHashManager.getPathHash(normalizedPath))) {
            if (!plugin.conflictChoices?.has(normalizedPath) && localHash !== undefined && (!data.contentHash || localHash === data.contentHash) && localContent === data.content) {
              dump(`[FastSync] Local note already matches server hash, converging cleanly: ${normalizedPath}`);
              plugin.fileHashManager.setFileHash(normalizedPath, localHash, file.stat.mtime, file.stat.size);
              plugin.lastSyncMtime.set(normalizedPath, data.mtime || file.stat.mtime);
              applyOrInvalidateRevision(plugin, "note", normalizedPath, data.revision);
              plugin.pendingNoteModifies.delete(normalizedPath);
              plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
              cleanupRetiredNoteOperations(plugin, normalizedPath);
              clearResolvedNote(plugin, normalizedPath);
              plugin.websocket?.confirmApplied?.(data.receipt);
              return;
            }

            const strategy = plugin.settings.offlineSyncStrategy;
            const localTime = file.stat.mtime;
            const replayedBase = !!data.contentHash && data.contentHash === plugin.fileHashManager.getPathHash(normalizedPath) &&
              !plugin.fileHashManager.requiresVerification?.(normalizedPath) && !plugin.syncState.conflictedPaths.has(normalizedPath);
            const latest = () => !plugin.conflictChoices?.has(normalizedPath) && plugin.settings.offlineSyncStrategy === "" && !plugin.syncState.direction &&
              !plugin.settings.readonlySyncEnabled && !plugin.websocket?.oneWayPending && current();
            let applyRemote = false;
            if (latest() && localContent !== undefined && localHash !== undefined &&
                typeof data.content === "string" && data.contentHash &&
                (replayedBase || latestTimeIsDecisive(localTime, data.mtime, plugin.settings.conflictWindowSeconds)) &&
                await hashContentAsync(data.content) === data.contentHash) {
              const localWins = replayedBase || localTime > data.mtime;
              const pending = plugin.syncState.pendingNoteSendSnapshots.get(normalizedPath);
              if (pending) {
                if (localWins && pending.hash === localHash) return;
                pending.dirty = true;
                throw Error("Waiting for pending note upload");
              }
              if ((!localWins || file.stat.size <= (plugin.settings.noteSyncLimit ?? 20) * 1048576) &&
                  (replayedBase || await archiveOlderNote(plugin, normalizedPath, localWins ? "remote" : "local",
                    localWins ? data.mtime : localTime, localWins ? data.content : localContent))) {
                if (!latest() || await plugin.app.vault.read(file) !== localContent || !latest() ||
                    plugin.syncState.pendingNoteSendSnapshots.has(normalizedPath)) throw Error("Note changed during archive");
                checkTarget();
                if (localWins) {
                  completionOwnedByAck = await sendLatestNote(plugin, file, localContent, localHash, data, () =>
                    latest() && file.path === normalizedPath && file.stat.mtime === localTime &&
                    plugin.app.vault.getFileByPath(normalizedPath) === file);
                  return;
                }
                applyRemote = true;
              }
            }
            if (!applyRemote) {
              const autoMergeStrategy = strategy === "ignoreTimeMerge" || strategy === "newTimeMerge";
              if (autoMergeStrategy && plugin.settings.manualSyncEnabled && data.context &&
                  !plugin.syncState.conflictedPaths.has(normalizedPath) && !plugin.settings.readonlySyncEnabled &&
                  !plugin.syncState.direction && plugin.websocket?.isAuth && file.stat.size <= (plugin.settings.noteSyncLimit ?? 20) * 1048576) {
                // Use this manual round's NeedPush channel, preserving the common base for server merge.
                await uploadLockedNote(data, plugin);
                completionOwnedByAck = true;
                return;
              }
              if (autoMergeStrategy && !plugin.settings.manualSyncEnabled && !plugin.syncState.conflictedPaths.has(normalizedPath) && !plugin.settings.readonlySyncEnabled && plugin.websocket?.isAuth && plugin.smartSync?.requestMerge) {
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
              applyOrInvalidateRevision(plugin, "note", normalizedPath, data.revision);

              await persistNoteConflictSnapshot(plugin, normalizedPath, localContent, data.content || "",
                data.contentHash || await hashContentAsync(data.content || ""),
                { remoteMtime: data.mtime || 0, remoteClientName: data.clientName, ...(data.revision ? { serverRevision: data.revision } : {}) }, current);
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

              SyncLogManager.getInstance().addLog('receive', 'NoteModifyConflict', `本地存在未同步的改动，跳过服务端覆盖，等待下一轮同步处理冲突: ${normalizedPath}`, 'warning', normalizedPath);
              return;
            }
          }

          if (replace) await replace();
          if (!current()) return;
          checkTarget();
          await plugin.app.vault.modify(file, data.content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) });
        } else {
          await ensureParentFolder(plugin, normalizedPath);
          if (replace) await replace();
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
        applyOrInvalidateRevision(plugin, "note", normalizedPath, data.revision);
        // 记录同步后的 mtime 用于拦截
        plugin.lastSyncMtime.set(normalizedPath, data.mtime);
        // 服务端版本已覆盖本地，清理 pending 避免增量过滤器旁路导致该笔记无限重传
        plugin.pendingNoteModifies.delete(normalizedPath);
        plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
        // 服务端推送新内容说明该路径已被创建/更新，清理残留的上传快照、空笔记缺失标记与 deleteAck pending 并释放其槽位
        clearEmptyNoteConfirmedAbsent(plugin, normalizedPath);
        cleanupRetiredNoteOperations(plugin, normalizedPath);
        SyncLogManager.getInstance().resolveFailures?.(["TransferRetry", "IndexRecovery", "ScanRetry"], normalizedPath);
        SyncLogManager.getInstance().resolveFailures?.(
          ["NoteMtime", "NoteModifyCheck", "NoteModify", "NoteSyncModify", "NoteCommit", "NoteCommitAck", "NoteDeleteConflict"],
          normalizedPath,
          plugin.settings.vault,
          "receive"
        );
        if (plugin.syncState.conflictedPaths.has(normalizedPath)) clearResolvedNote(plugin, normalizedPath);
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
      const message = e instanceof Error ? e.message : String(e);
      SyncLogManager.getInstance().addLog('receive', 'NoteModify', message, 'error', normalizedPath);
      notifySyncFailureOnce?.(plugin, data.path, message);
    }
    plugin.smartSync?.retryTransfer(normalizedPath);
    plugin.noteSyncTasks.failed++;
  } finally {
    if (!completionOwnedByAck && current()) plugin.recordSyncCompleted('note', data.pageIndex, data.context ?? "");
  }
};

/**
 * 接收服务端请求上传笔记
 */
export const receiveNoteUpload = async function (data: ReceivePathMessage, plugin: FastSync) {
  const path = normalizePath(data.path);
  await plugin.lockManager.withLock(path, () => uploadLockedNote(data, plugin));
};

async function uploadLockedNote(data: ReceivePathMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const normalizedPath = normalizePath(data.path);
  if (plugin.settings.readonlySyncEnabled || plugin.syncState.conflictedPaths.has(normalizedPath) ||
      isPendingRenameConflictSource(plugin, normalizedPath) || plugin.smartSync?.holdRepair?.(normalizedPath)) {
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
    const content = await safeReadNoteText(plugin.app, file);
    const contentHash = await hashContentAsync(content);

    if (content.length === 0) {
      dump(`Empty note upload: ${normalizedPath}`);
    }

    const sendMtime = readMtime;
    const sendSize = readSize;
    const clientOpId = newNoteClientOpId();
    const useCommit = useNoteCommit(plugin);
    if (!useCommit && probeEmptyNoteInsteadOfUpload(plugin, normalizedPath, content, baseHash)) {
      plugin.syncState.pendingNotePushPageIndex.delete(normalizedPath);
      plugin.recordSyncCompleted('note', data.pageIndex, data.context ?? "");
      return;
    }
    const commitBase = useCommit
      ? await resolveCommitBaseHash(plugin, "note", normalizedPath, "modify", baseHash)
      : null;

    const sendData = useCommit
      ? {
          vault: plugin.settings.vault,
          ctime: getSafeCtime(file.stat) || Date.now(),
          mtime: sendMtime > 0 ? sendMtime : Date.now(),
          path: normalizedPath,
          pathHash: hashContent(normalizedPath),
          content: content,
          contentHash: contentHash,
          baseHash: commitBase!.baseHash,
          clientOpId,
        }
      : {
          vault: plugin.settings.vault,
          ctime: getSafeCtime(file.stat),
          mtime: sendMtime,
          path: normalizedPath,
          pathHash: hashContent(normalizedPath),
          content: content,
          contentHash: contentHash,
          clientOpId,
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
    const stale = () => plugin.app.vault.getFileByPath(normalizedPath) !== file ||
      file.stat.mtime !== sendMtime || file.stat.size !== sendSize || file.path !== normalizedPath ||
      plugin.syncState.conflictedPaths.has(normalizedPath) || plugin.settings.readonlySyncEnabled ||
      !plugin.settings.syncEnabled || !!(data.context && data.context !== plugin.syncState.activeSyncContext);
    if (stale()) throw Error("Note changed while waiting to upload");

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
      clientOpId,
      ...(useCommit && commitBase ? { commitBaseHash: commitBase.baseHash, sentEmpty: content === "" } : {}),
    });

    const pushContext = (data as ReceivePathMessage & { context?: string }).context || plugin.syncState.activeSyncContext || undefined;
    const sent = await plugin.websocket.SendMessage(useCommit ? "NoteCommit" : "NoteModify", sendData, stale, undefined, pushContext);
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
      plugin.syncState.pendingNotePushPaths.delete(normalizedPath);
      plugin.syncState.pendingNotePushPageIndex.delete(normalizedPath);
      plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
    }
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
  const state = plugin.syncState;
  const snapshot = state.pendingNoteSendSnapshots.get(normalizedPath);
  const page = data.pageIndex !== undefined || !!data.context;
  const push = state.pendingNotePushPaths.has(normalizedPath);
  const pageIndex = state.pendingNotePushPageIndex.get(normalizedPath);
  const owns = !!snapshot && (page
    ? push && (!data.context || data.context === snapshot.context) &&
      (data.pageIndex === undefined || pageIndex === data.pageIndex)
    : !push && !snapshot.context);
  const current = noteDeliveryGuard(plugin, data);
  const stable = () => current() && snapshot === state.pendingNoteSendSnapshots.get(normalizedPath);
  try {
    if (!current() || (snapshot && !owns) || isPathExcluded(normalizedPath, plugin) ||
        plugin.smartSync?.holdRepair?.(normalizedPath)) return;
    await plugin.lockManager.withLock(normalizedPath, async () => {
      if (!stable()) return;
      const file = plugin.app.vault.getFileByPath(normalizedPath);
      if (!file || (state.conflictedPaths.has(normalizedPath) && !snapshot?.onAccepted)) return;
      const { mtime, size } = file.stat;
      const content = await safeReadNoteText(plugin.app, file);
      const expected = snapshot?.hash ?? plugin.fileHashManager.getPathHash(normalizedPath);
      const matches = expected != null && await hashContentAsync(content) === expected;
      if (!stable()) return;
      if (!matches || snapshot?.dirty || file !== plugin.app.vault.getFileByPath(normalizedPath) ||
          file.stat.mtime !== mtime || file.stat.size !== size ||
          (!owns && plugin.pendingNoteModifies.has(normalizedPath))) {
        if (snapshot && owns) {
          snapshot.dirty = true;
          receiveNoteModifyAck({ path: normalizedPath, ...(snapshot.clientOpId ? { clientOpId: snapshot.clientOpId } : {}) }, plugin);
        } else plugin.smartSync?.retryTransfer(normalizedPath);
        return;
      }
      plugin.addIgnoredFile(normalizedPath);
      try {
        await plugin.app.vault.modify(file, content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) });
        if (!stable()) return;
        plugin.lastSyncMtime.set(normalizedPath, data.mtime);
        plugin.fileHashManager.setFileHash(normalizedPath, expected, data.mtime, file.stat.size);
        SyncLogManager.getInstance().resolveFailures?.(["NoteMtime"], normalizedPath);
        applyOrInvalidateRevision(plugin, "note", normalizedPath, data.revision);
        if (owns) {
          snapshot.onAccepted?.();
          plugin.pendingNoteModifies.delete(normalizedPath);
          plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
        }
        plugin.smartSync?.ackStructural?.(normalizedPath);
      } finally {
        window.setTimeout(() => plugin.removeIgnoredFile(normalizedPath), 500);
      }
    }, { maxRetries: 5, retryInterval: 100 });
  } catch (e) {
    dumpError(`[FastSync] Failed to receiveNoteSyncMtime: ${normalizedPath}`, e);
    if (!checkAndNotifyCaseConflict(e, normalizedPath, plugin, 'NoteMtime')) {
      const message = e instanceof Error ? e.message : String(e);
      SyncLogManager.getInstance().addLog('receive', 'NoteMtime', message, 'error', normalizedPath);
      notifySyncFailureOnce?.(plugin, data.path, message);
    }
    plugin.smartSync?.retryTransfer(normalizedPath);
    plugin.noteSyncTasks.failed++;
  } finally {
    // Only the owner may release its slot. An unrelated page only completes itself.
    if (owns && stable()) {
      clearNoteAckWatchdog(plugin, normalizedPath, false);
      state.pendingNoteSendSnapshots.delete(normalizedPath);
      state.pendingNotePushPaths.delete(normalizedPath);
      state.pendingNotePushPageIndex.delete(normalizedPath);
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      if (push) plugin.recordSyncCompleted("note", data.pageIndex ?? pageIndex, data.context ?? "");
    } else if (!owns && page && current()) {
      plugin.recordSyncCompleted("note", data.pageIndex, data.context ?? "");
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
  let keptLocal: TFile | null = null;
  const wasEmptyNoteProbing = isEmptyNoteProbePending(plugin, normalizedPath);
  if (wasEmptyNoteProbing) {
    consumeEmptyNoteProbe(plugin, normalizedPath);
    markEmptyNoteConfirmedAbsent(plugin, normalizedPath);
  }

  try {
    await plugin.lockManager.withLock(normalizedPath, async () => {
      if (!current()) return;
      const file = plugin.app.vault.getFileByPath(normalizedPath);
      if (file instanceof TFile) {
        if (blockAliasedRemoteMutation(plugin, file, data.path, "NoteDelete")) return;
        if (plugin.syncOutbox?.deferRecreatedDelete?.(normalizedPath, data.lastTime)) return;
        if (wasEmptyNoteProbing && !plugin.settings.readonlySyncEnabled) {
          keptLocal = file;
          return;
        }
        if (plugin.smartSync?.holdRepair?.(normalizedPath)) return;
        const pending = () => plugin.syncState.conflictedPaths.has(normalizedPath) ||
          plugin.pendingNoteModifies.has(normalizedPath) || plugin.syncState.pendingNoteSendSnapshots?.has(normalizedPath) ||
          plugin.fileHashManager?.requiresVerification?.(normalizedPath);
        let diverged = false;
        let localContent: string | undefined;
        if (!pending() && plugin.syncState.direction !== "pull") {
          const checkTarget = guardNote(plugin, file);
          localContent = await safeReadNoteText(plugin.app, file);
          const hash = await hashContentAsync(localContent);
          checkTarget();
          diverged = hash !== plugin.fileHashManager.getPathHash(normalizedPath);
        }

        if (!current()) return;
        if (pending() || diverged) {
          dump(`[FastSync] Protect local note from remote delete (unsynced edits/conflict): ${normalizedPath}`);
          const tombRev = recordTombstoneOrInvalidate(plugin, "note", normalizedPath, data.lastTime);
          if (localContent === undefined) {
            try { localContent = await plugin.app.vault.read(file); } catch { /* ignore */ }
          }
          if (!current()) return;
          const emptyHash = await hashContentAsync("");
          await persistNoteConflictSnapshot(
            plugin,
            normalizedPath,
            localContent,
            "",
            emptyHash,
            { remoteMtime: data.mtime || 0, remoteClientName: data.clientName, remoteDeleted: true, reason: "delete", ...(tombRev ? { serverRevision: tombRev } : {}) },
            current
          );
          if (!current()) return;
          plugin.syncState.conflictedPaths.add(normalizedPath);
          plugin.syncState.newConflictedPathsThisRound.add(normalizedPath);
          plugin.localStorageManager.setConflictedPaths(plugin.syncState.conflictedPaths);
          plugin.statusBarManager.updateConflictBadge();
          SyncLogManager.getInstance().addLog('receive', 'NoteDeleteConflict', `本地存在未同步的改动，已保护文件不被远端删除: ${normalizedPath}`, 'warning', normalizedPath);
          showSyncNotice($("ui.status.conflict_protected_delete", { path: normalizedPath }), 8000, { tone: "warning" });
          return;
        }

        plugin.addIgnoredFile(normalizedPath);
        // 记录待删除路径，用于拦截本地删除事件
        plugin.lastSyncPathDeleted.add(normalizedPath);
        try {
          await trashVaultItem(plugin.app, file);
          if (typeof plugin.app.vault.adapter?.exists === "function" && await plugin.app.vault.adapter.exists(normalizedPath)) {
            throw new Error("Note still exists after trash");
          }
          if (!current()) return;
          if (data.context && data.context === plugin.syncState.activeSyncContext && plugin.syncState.appliedNote) {
            plugin.syncState.appliedNote.delete++;
          }
          SyncLogManager.getInstance().addLog("receive", "NoteSyncDelete", undefined, "success", normalizedPath, plugin.settings.vault, {
            skipPersist: true,
            ...(data.clientName ? { clientName: data.clientName } : {}),
          });
          // 服务端推送删除，从哈希表中移除并记录墓碑 revision
          recordTombstoneOrInvalidate(plugin, "note", normalizedPath, data.lastTime);
          plugin.fileHashManager.removeFileHash(normalizedPath);
          plugin.lastSyncMtime.delete(normalizedPath);
          plugin.pendingNoteModifies.delete(normalizedPath);
          plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
          cleanupRetiredNoteOperations(plugin, normalizedPath);
          plugin.smartSync?.ackStructural?.(normalizedPath);
        } finally {
          // 延时 500ms 清理拦截集合，确保本地事件已被处理
          window.setTimeout(() => {
            plugin.removeIgnoredFile(normalizedPath);
            plugin.lastSyncPathDeleted.delete(normalizedPath);
          }, 500);
        }
      } else {
        if (data.context && data.context === plugin.syncState.activeSyncContext && !plugin.app.vault.getAbstractFileByPath?.(normalizedPath)) {
          plugin.syncState.alreadyAbsentDeletes = (plugin.syncState.alreadyAbsentDeletes ?? 0) + 1;
        }
        recordTombstoneOrInvalidate(plugin, "note", normalizedPath, data.lastTime);
        plugin.fileHashManager.removeFileHash(normalizedPath);
        plugin.lastSyncMtime.delete(normalizedPath);
        plugin.pendingNoteModifies.delete(normalizedPath);
        plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
        cleanupRetiredNoteOperations(plugin, normalizedPath);
        plugin.smartSync?.ackStructural?.(normalizedPath);
      }
    }, { maxRetries: 5, retryInterval: 100 });
  } catch (e) {
    if (!current()) return;
    dumpError(`[FastSync] Failed to receiveNoteSyncDelete: ${normalizedPath}`, e);
    const message = e instanceof Error ? e.message : String(e);
    SyncLogManager.getInstance().addLog('receive', 'NoteDelete', message, 'error', normalizedPath);
    notifySyncFailureOnce?.(plugin, data.path, message);
    plugin.smartSync?.retryTransfer(normalizedPath);
    plugin.noteSyncTasks.failed++;
  } finally {
    if (current()) plugin.recordSyncCompleted('note', data.pageIndex, data.context ?? "");
  }
  if (keptLocal) void noteModify(keptLocal, plugin);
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
export const receiveNoteSyncRename = async function (data: { path: string, oldPath: string, contentHash: string, clientName?: string, mtime?: number, ctime?: number, lastTime?: number, revision?: string, pathHash?: string, pageIndex?: number; context?: string }, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const current = noteDeliveryGuard(plugin, data);
  if (!current()) return;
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
      if (!current()) return;
      const file = plugin.app.vault.getFileByPath(normalizedOldPath);
      if (file instanceof TFile) {
        if (blockAliasedRemoteMutation(plugin, file, data.oldPath, "NoteRename")) return;
        if (blockAliasedRemoteMutation(plugin, plugin.app.vault.getFileByPath(normalizedNewPath), data.path, "NoteRename")) return;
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
        const sourceLocalContent = await safeReadNoteText(plugin.app, file);
        const sourceLocalHash = await hashContentAsync(sourceLocalContent);
        checkSource();
        if (!current()) return;
        const sourceMatchesRemote = Boolean(
          data.contentHash &&
          sourceLocalHash === data.contentHash &&
          !oldHasPending
        );
        const sourceDivergedFromBase = oldHasPending ||
          (data.contentHash ? sourceLocalHash !== data.contentHash : (knownOldBaseHash === null || sourceLocalHash !== knownOldBaseHash));
        // Without contentHash (legacy servers) a clean source still matches its synced base.
        const sourceUsableAsRemote = sourceMatchesRemote || (!data.contentHash && !sourceDivergedFromBase);

        plugin.addIgnoredFile(normalizedNewPath);
        plugin.addIgnoredFile(normalizedOldPath);

        // 记录重命名后的新路径，用于拦截本地事件
        plugin.lastSyncPathRenamed.add(normalizedNewPath);

        try {
          const targetFile = plugin.app.vault.getFileByPath(normalizedNewPath);
          if (targetFile && targetFile !== file) {
            if (plugin.syncState.direction !== "pull") {
              const checkTarget = guardNote(plugin, targetFile);
              const targetContent = await safeReadNoteText(plugin.app, targetFile);
              const targetHash = await hashContentAsync(targetContent);
              checkTarget();
              if (!current()) return;
              if (plugin.pendingNoteModifies.has(normalizedNewPath) ||
                  plugin.syncState.pendingNoteSendSnapshots.has(normalizedNewPath) ||
                  plugin.syncState.conflictedPaths.has(normalizedNewPath) ||
                  targetHash !== plugin.fileHashManager.getPathHash(normalizedNewPath)) {
                dump(`[FastSync] Protect target note on rename (unsynced local edits): ${normalizedOldPath} -> ${normalizedNewPath}`);
                // Only a source that matches the server's contentHash (or a clean
                // legacy source with no evidence of divergence) can be stored as the
                // remote side. A diverged source is the user's local edit: preserve
                // it intact, mark remote content unavailable, and never fabricate a
                // remote snapshot or serverHash from it.
                const conflictDir = conflictDirectory(plugin);
                const stem = conflictBackupStem(normalizedNewPath);
                let incomingContent: string | null = null;
                let incomingHash = data.contentHash || "";
                const extraMeta: Record<string, unknown> = {
                  remoteMtime: data.mtime || 0,
                  remoteClientName: data.clientName,
                  reason: "rename",
                  oldPath: normalizedOldPath,
                };
                if (sourceUsableAsRemote) {
                  incomingContent = sourceLocalContent;
                  incomingHash = data.contentHash || sourceLocalHash;
                } else {
                  const sourceBackupPath = `${conflictDir}/${stem}.source.md`;
                  await ensureConflictDirectory(plugin, conflictDir);
                  if (!current()) return;
                  await plugin.app.vault.adapter.write(sourceBackupPath, sourceLocalContent);
                  if (!current()) return;
                  incomingHash = data.contentHash || knownOldBaseHash || "";
                  extraMeta.sourceDiverged = true;
                  extraMeta.remoteContentUnavailable = true;
                  extraMeta.sourceLocalHash = sourceLocalHash;
                  extraMeta.sourceLocalBackup = true;
                  if (data.contentHash) extraMeta.remoteContentHash = data.contentHash;
                }
                await persistNoteConflictSnapshot(
                  plugin,
                  normalizedNewPath,
                  targetContent,
                  incomingContent,
                  incomingHash,
                  extraMeta,
                  current
                );
                if (!current()) return;
                plugin.syncState.conflictedPaths.add(normalizedNewPath);
                plugin.syncState.newConflictedPathsThisRound.add(normalizedNewPath);
                plugin.localStorageManager.setConflictedPaths(plugin.syncState.conflictedPaths);
                plugin.statusBarManager.updateConflictBadge();
                // Snapshot is durable: suppress the source path so pending scans/uploads
                // cannot resurrect/duplicate it before resolution. Quarantine only when
                // the true remote copy (equal to source content) is safely in the snapshot.
                registerRenameConflictSource(plugin, normalizedOldPath, normalizedNewPath);
                if (incomingContent !== null) {
                  await quarantineRenameConflictSource(
                    plugin, normalizedOldPath, sourceLocalContent, file, current
                  );
                } else {
                  // Keep the diverged local source file and make sure its local edits
                  // are not uploaded while the conflict is unresolved.
                  plugin.pendingNoteModifies.set(normalizedOldPath, sourceLocalHash);
                  plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
                  plugin.smartSync?.retryTransfer(normalizedOldPath);
                }
                SyncLogManager.getInstance().addLog('receive', 'NoteRenameConflict', `目标路径存在未同步改动，跳过重命名覆盖: ${normalizedNewPath}`, 'warning', normalizedNewPath);
                plugin.smartSync?.retryTransfer(normalizedNewPath);
                plugin.noteSyncTasks.failed++;
                plugin.noteSyncTasks.warned = (plugin.noteSyncTasks.warned ?? 0) + 1;
                return;
              }
            }
            if (plugin.fileHashManager?.requiresVerification?.(normalizedNewPath)) {
              throw new Error("目标笔记尚未核对，已阻止重命名覆盖：" + normalizedNewPath);
            }
            checkSource();
            await trashVaultItem(plugin.app, targetFile);
          }

          await ensureParentFolder(plugin, normalizedNewPath);
          checkSource();
          if (!current()) return;
          await plugin.app.vault.rename(file, normalizedNewPath);

          // 禁止为了修改时间戳而读取并重写笔记内容，防止覆盖用户并发输入。
          const renamedFile = plugin.app.vault.getFileByPath(normalizedNewPath);
          plugin.fileHashManager.removeFileHash(normalizedOldPath);
          const hadOldDeleteReservation = plugin.pendingNoteDeleteAcks?.has?.(normalizedOldPath) === true ||
            noteDeleteAckStates.get(plugin)?.owners?.has(normalizedOldPath) === true;
          dropPendingNoteDeleteReservation(plugin, normalizedOldPath, { markRetired: true, releaseSlot: false });
          // Rename owns both paths under lock and rejects pending snapshots, so any
          // old delete reservation's slot must be released even if a pending marker
          // is migrated below.
          if (hadOldDeleteReservation) plugin.concurrencyLimiter?.releaseSlot?.(normalizedOldPath);
          plugin.lastSyncMtime.delete(normalizedOldPath);

          if (sourceMatchesRemote && !sourceDivergedFromBase) {
            plugin.pendingNoteModifies.delete(normalizedOldPath);
            plugin.pendingNoteModifies.delete(normalizedNewPath);
            plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
            const nextMtime = renamedFile instanceof TFile ? renamedFile.stat.mtime : (data.mtime || 0);
            const nextSize = renamedFile instanceof TFile ? renamedFile.stat.size : 0;
            plugin.fileHashManager.setFileHash(normalizedNewPath, data.contentHash, nextMtime, nextSize);
            moveCachedRevision(plugin, "note", normalizedOldPath, normalizedNewPath, data.revision, data.lastTime);
            if (nextMtime > 0) plugin.lastSyncMtime.set(normalizedNewPath, nextMtime);
            plugin.smartSync?.ackStructural?.(normalizedOldPath, normalizedNewPath);
          } else {
            // 未经内容核实或存在本地未同步改动时，严禁把远端哈希登记为本地哈希；
            // 同时迁移旧路径待同步状态到新路径，确保后续远端删除/修改仍能触发冲突保护。
            plugin.fileHashManager.removeFileHash(normalizedNewPath);
            moveCachedRevision(plugin, "note", normalizedOldPath, normalizedNewPath, undefined, data.lastTime);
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
            moveCachedRevision(plugin, "note", normalizedOldPath, normalizedNewPath, data.revision, data.lastTime);
            plugin.smartSync?.ackStructural?.(normalizedOldPath, normalizedNewPath);
            return;
          }
        }

        // P0-4: 请求 NoteRePush 时绝不提前写入 setFileHash，等服务端推送 NoteSyncModify 写盘成功后再写入
        dump(`Local file not found for rename, requesting RePush: ${normalizedOldPath} -> ${normalizedNewPath}`);
        plugin.fileHashManager.removeFileHash(normalizedOldPath);
        moveCachedRevision(plugin, "note", normalizedOldPath, normalizedNewPath, undefined, data.lastTime);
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
      const message = e instanceof Error ? e.message : String(e);
      SyncLogManager.getInstance().addLog('receive', 'NoteRename', message, 'error', normalizedNewPath);
      notifySyncFailureOnce?.(plugin, data.path, message);
    }
    plugin.smartSync?.retryTransfer(normalizedOldPath);
    plugin.smartSync?.retryTransfer(normalizedNewPath);
    plugin.noteSyncTasks.failed++;
  } finally {
    plugin.recordSyncCompleted('note', data.pageIndex, data.context ?? "");
  }
};

// 收到 NoteModifyAck / NoteCommitAck，将 pending hash 转移到正式 hashManager 并更新权威 revision
export const receiveNoteModifyAck = function (data: { lastTime?: number; path?: string; clientOpId?: string; revision?: string }, plugin: FastSync) {
  let normalizedPath = data.path ? normalizePath(data.path) : "";
  const clientOpId = hasClientOpId(data.clientOpId) ? data.clientOpId : "";
  const directOpCorrelation = supportsClientOpId(plugin);
  if (directOpCorrelation) {
    // vNext fast path: server guarantees clientOpId echo; correlate directly without retired-ACK tombstones or path-only guessing.
    if (!clientOpId) {
      dump(`NoteModifyAck ignored (missing clientOpId on vNext server): ${normalizedPath}`);
      return;
    }
    let snapshot = normalizedPath ? plugin.syncState.pendingNoteSendSnapshots.get(normalizedPath) : undefined;
    if (!snapshot || snapshot.clientOpId !== clientOpId) {
      snapshot = undefined;
      let matchedPath = "";
      for (const [candidatePath, candidate] of plugin.syncState.pendingNoteSendSnapshots) {
        if (candidate.clientOpId === clientOpId) {
          matchedPath = candidatePath;
          snapshot = candidate;
          break;
        }
      }
      if (!snapshot) {
        dump(`NoteModifyAck ignored (unknown/stale clientOpId): ${clientOpId}`);
        return;
      }
      normalizedPath = matchedPath;
    }
  } else if (clientOpId) {
    // Legacy server with partial clientOpId support
    let snapshot = normalizedPath ? plugin.syncState.pendingNoteSendSnapshots.get(normalizedPath) : undefined;
    if (!snapshot || snapshot.clientOpId !== clientOpId) {
      snapshot = undefined;
      let matchedPath = "";
      for (const [candidatePath, candidate] of plugin.syncState.pendingNoteSendSnapshots) {
        if (candidate.clientOpId === clientOpId) {
          matchedPath = candidatePath;
          snapshot = candidate;
          break;
        }
      }
      if (!snapshot) {
        let retired = normalizedPath ? consumeRetiredNoteModifyAckByOpId(plugin, normalizedPath, clientOpId) : false;
        if (!retired) {
          const retiredState = noteUploadAckStates.get(plugin);
          if (retiredState) {
            for (const candidatePath of Array.from(retiredState.keys())) {
              if (candidatePath === normalizedPath) continue;
              if (consumeRetiredNoteModifyAckByOpId(plugin, candidatePath, clientOpId)) {
                retired = true;
                break;
              }
            }
          }
        }
        dump(`NoteModifyAck ignored (${retired ? "retired" : "unknown"} clientOpId): ${clientOpId}`);
        return;
      }
      normalizedPath = matchedPath;
    }
  } else if (normalizedPath && consumeRetiredNoteModifyAck(plugin, normalizedPath)) {
    // Legacy path-only ACK consumes one retired upload tombstone without touching
    // a newer snapshot, watchdog, pending marker or slot.
    dump(`NoteModifyAck ignored (retired upload): ${normalizedPath}`);
    return;
  }
  if (normalizedPath) {
    applyOrInvalidateRevision(plugin, "note", normalizedPath, data.revision);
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
      if (!wasSyncPush) plugin.syncOutbox?.ackEdit(normalizedPath, contentHash);
      const file = plugin.app.vault.getFileByPath(normalizedPath);
      // Issue #304: 比对发送前快照与当前文件 mtime/size，防止在途期间二次编辑被 v1 的 ACK 掩盖
      const matchesSnapshot = !snapshot || (!snapshot.dirty && file?.stat && file.stat.mtime === snapshot.mtime && file.stat.size === snapshot.size);
      const move = snapshot?.moveAfterAck;
      if (move && !file?.stat && move.current() && plugin.app.vault.getFileByPath(move.file.path) === move.file) {
        // The source no longer exists locally. Its accepted bytes are the server's rename base.
        plugin.fileHashManager.setFileHash(normalizedPath, contentHash, -1, snapshot.size);
        if (plugin.pendingNoteModifies.get(normalizedPath) === contentHash) {
          plugin.pendingNoteModifies.delete(normalizedPath);
          plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
        }
        void noteRename(move.file, normalizedPath, plugin).catch(error => {
          dumpError("Failed to move note after upload receipt", error);
          plugin.smartSync?.retryTransfer(move.file.path);
        });
      } else if (matchesSnapshot) {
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
        if (file instanceof TFile && file.stat) {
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

// 收到 NoteRenameAck / NoteCommitRenameAck，vNext 下直接按 clientOpId 精确关联；旧服务端兼容 path/FIFO 回退
export const receiveNoteRenameAck = function (data: { lastTime?: number; path?: string; clientOpId?: string; revision?: string }, plugin: FastSync) {
  const normalizedPath = data.path ? normalizePath(data.path) : "";
  const clientOpId = hasClientOpId(data.clientOpId) ? data.clientOpId : "";
  const directOpCorrelation = supportsClientOpId(plugin);
  let pending: ReturnType<typeof captureRename> | undefined;
  if (directOpCorrelation || clientOpId) {
    if (!clientOpId) {
      dump(`NoteRenameAck ignored (missing clientOpId on vNext server): ${normalizedPath}`);
      return;
    }
    let matchedKey = "";
    if (normalizedPath) {
      const candidate = plugin.pendingNoteRenames.get(normalizedPath);
      if (candidate && (candidate as PendingNoteRename).clientOpId === clientOpId) {
        matchedKey = normalizedPath;
        pending = candidate;
      }
    }
    if (!pending) {
      for (const [key, candidate] of plugin.pendingNoteRenames) {
        if ((candidate as PendingNoteRename).clientOpId === clientOpId) {
          matchedKey = key;
          pending = candidate;
          break;
        }
      }
    }
    if (!pending) {
      dump(`NoteRenameAck ignored (unknown/stale clientOpId): ${clientOpId}`);
      return;
    }
    plugin.pendingNoteRenames.delete(matchedKey);
  } else if (normalizedPath) {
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
    plugin.syncOutbox?.ackMove(pending.oldPath, pending.newPath, plugin.fileHashManager.getPathHash(pending.oldPath),
      data.revision, data.lastTime ? tombstoneRevision(data.lastTime) : undefined);
    // The server retires the source and creates the target at the same timestamp.
    // A deliberate recreation must use this tombstone, never an unseen deletion.
    moveCachedRevision(plugin, "note", pending.oldPath, pending.newPath, data.revision, useNoteCommit(plugin) ? data.lastTime : undefined);
    clearNoteOpAckWatchdog(plugin, `rename:${normalizePath(pending.newPath)}`);
    const sourceHash = plugin.fileHashManager.getPathHash(pending.oldPath);
    pending.acknowledge();
    plugin.concurrencyLimiter.releaseSlot(pending.newPath, "note");
    if (useNoteCommit(plugin) && pending.current?.()) {
      const { newPath, current } = pending;
      const dest = plugin.app.vault.getFileByPath(newPath);
      const moving = (pending as PendingNoteRename).movingFile;
      if (moving && moving.path !== newPath && !dest?.stat && plugin.app.vault.getFileByPath(moving.path) === moving) {
        if (sourceHash) plugin.fileHashManager.setFileHash(newPath, sourceHash, -1, 0);
        void noteRename(moving, newPath, plugin).catch(error => dumpError("Failed to continue note move", error));
        return;
      }
      if (dest instanceof TFile && dest.stat && (!moving || dest === moving)) {
        void safeReadNoteText(plugin.app, dest).then(hashContentAsync).then(hash => {
          if (!current() || plugin.app.vault.getFileByPath(newPath) !== dest ||
              plugin.syncState.pendingNoteSendSnapshots.has(newPath)) return;
          if (hash !== plugin.fileHashManager.getPathHash(newPath)) return noteModify(dest, plugin);
          plugin.syncOutbox?.verified(newPath, hash);
        }).catch(error => dumpError("Failed to verify moved note", error));
      }
    }
  }
};

// 收到 NoteDeleteAck / NoteCommitDeleteAck，vNext 下直接按 clientOpId 关联并记录墓碑 revision
export const receiveNoteDeleteAck = function (data: { lastTime?: number; path?: string; clientOpId?: string; revision?: string }, plugin: FastSync) {
  let normalizedPath = data.path ? normalizePath(data.path) : "";
  const clientOpId = hasClientOpId(data.clientOpId) ? data.clientOpId : "";
  const state = noteDeleteAckStates.get(plugin);
  const directOpCorrelation = supportsClientOpId(plugin);
  if (directOpCorrelation) {
    if (!clientOpId) {
      dump(`NoteDeleteAck ignored (missing clientOpId on vNext server): ${normalizedPath}`);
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
      dump(`NoteDeleteAck ignored (unknown/stale clientOpId): ${clientOpId}`);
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
      let retired = normalizedPath ? consumeRetiredNoteDeleteAckByOpId(plugin, normalizedPath, clientOpId) : false;
      if (!retired && state) {
        for (const candidatePath of Array.from(state.retiredAcks.keys())) {
          if (candidatePath === normalizedPath) continue;
          if (consumeRetiredNoteDeleteAckByOpId(plugin, candidatePath, clientOpId)) {
            retired = true;
            break;
          }
        }
      }
      dump(`NoteDeleteAck ignored (${retired ? "retired" : "unknown"} clientOpId): ${clientOpId}`);
      return;
    }
    normalizedPath = matchedPath;
  }
  if (!normalizedPath) return;
  if (data.revision) {
    applyOrInvalidateRevision(plugin, "note", normalizedPath, data.revision);
  } else {
    recordTombstoneOrInvalidate(plugin, "note", normalizedPath, data.lastTime);
  }
  const hasPending = plugin.pendingNoteDeleteAcks?.has?.(normalizedPath) === true;
  if (hasPending) plugin.syncOutbox?.ackDelete(normalizedPath);
  const owner = state?.owners.get(normalizedPath);
  if (!state || owner === undefined) {
    // An ACK for a retired delete must be consumed without touching newer state.
    if (!clientOpId && consumeRetiredNoteDeleteAck(plugin, normalizedPath)) return;
    if (!hasPending) return;
    // Legacy/manual reservation without a token: preserve existing cleanup behavior.
    clearNoteOpAckWatchdog(plugin, `delete:${normalizedPath}`);
    state?.opIds.delete(normalizedPath);
    plugin.fileHashManager.removeFileHash(normalizedPath);
    plugin.pendingNoteDeleteAcks.delete(normalizedPath);
    notifyPendingDeleteSettled?.(plugin, normalizedPath);
    if (!plugin.app.vault.getFileByPath?.(normalizedPath)) {
      plugin.smartSync?.ackStructural?.(normalizedPath);
    }
    if (canReleaseNoteDeleteSlot(plugin, normalizedPath)) {
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
    }
    return;
  }
  state.owners.delete(normalizedPath);
  state.opIds.delete(normalizedPath);
  clearNoteOpAckWatchdog(plugin, `delete:${normalizedPath}`);
  if (!hasPending) return;
  plugin.fileHashManager.removeFileHash(normalizedPath);
  plugin.pendingNoteDeleteAcks.delete(normalizedPath);
  notifyPendingDeleteSettled?.(plugin, normalizedPath);
  if (!plugin.app.vault.getFileByPath?.(normalizedPath)) {
    plugin.smartSync?.ackStructural?.(normalizedPath);
  }
  if (canReleaseNoteDeleteSlot(plugin, normalizedPath)) {
    plugin.concurrencyLimiter.releaseSlot(normalizedPath);
  }
};

/**
 * Decide whether an error ACK carrying clientOpId belongs to a still-pending
 * note operation. Legacy errors (no clientOpId) always pass through. When the
 * opId matches, clear the matching watchdog/op ownership so nothing sticks;
 * stale or unknown opIds return false and must not touch newer state.
 * 判断带 clientOpId 的错误 ACK 是否属于当前待确认笔记操作；旧式无 opId 错误始终放行。
 */
export function acceptNoteClientOpError(plugin: FastSync, action: string, path: string, clientOpId?: string | null): boolean {
  if (!clientOpId) return true;
  const normalizedPath = path ? normalizePath(path) : "";
  if (action.includes("Rename")) {
    let matchedKey = "";
    let matched: ReturnType<typeof captureRename> | undefined;
    if (normalizedPath) {
      const candidate = plugin.pendingNoteRenames?.get?.(normalizedPath);
      if (candidate && (candidate as PendingNoteRename).clientOpId === clientOpId) {
        matchedKey = normalizedPath;
        matched = candidate;
      }
    }
    if (!matched) {
      for (const [key, candidate] of plugin.pendingNoteRenames ?? []) {
        if ((candidate as PendingNoteRename).clientOpId === clientOpId) {
          matchedKey = key;
          matched = candidate;
          break;
        }
      }
    }
    if (!matched) return false;
    clearNoteOpAckWatchdog(plugin, `rename:${normalizePath(matched.newPath)}`);
    plugin.pendingNoteRenames.delete(matchedKey);
    if (normalizedPath && normalizePath(matched.newPath) !== normalizedPath) {
      plugin.concurrencyLimiter?.releaseSlot?.(matched.newPath, "note");
    }
    return true;
  }
  if (action.includes("Delete")) {
    const state = noteDeleteAckStates.get(plugin);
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
    clearNoteOpAckWatchdog(plugin, `delete:${matchedPath}`);
    if (matchedPath !== normalizedPath) {
      plugin.pendingNoteDeleteAcks?.delete?.(matchedPath);
      plugin.concurrencyLimiter?.releaseSlot?.(matchedPath);
    }
    return true;
  }
  const snapshots = plugin.syncState?.pendingNoteSendSnapshots;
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
  clearNoteAckWatchdog(plugin, matchedPath, true);
  if (matchedPath !== normalizedPath) {
    snapshots.delete(matchedPath);
    plugin.pendingNoteModifies?.delete?.(matchedPath);
    plugin.concurrencyLimiter?.releaseSlot?.(matchedPath);
  }
  return true;
}

/**
 * Helper for ConflictResolution UI: decides whether to resolve via vNext NoteCommit
 * (with authoritative remote revision as baseHash, without isConflictResolved) or legacy NoteModify.
 */
export async function resolveConflictCommitAction(
  plugin: FastSync,
  filePath: string,
  knownRevision?: string,
  knownBaseHash?: string | null
): Promise<{ action: "NoteCommit" | "NoteModify"; baseHash?: string }> {
  if (!useNoteCommit(plugin)) {
    return { action: "NoteModify" };
  }
  const normalized = normalizePath(filePath);
  if (knownRevision && isValidRevisionToken(knownRevision)) {
    return { action: "NoteCommit", baseHash: knownRevision };
  }
  const cached = getCachedRevision(plugin, "note", normalized);
  if (cached && isValidRevisionToken(cached)) {
    return { action: "NoteCommit", baseHash: cached };
  }
  const resolved = await resolveCommitBaseHash(plugin, "note", normalized, "modify", knownBaseHash);
  return { action: "NoteCommit", baseHash: resolved.baseHash };
}
