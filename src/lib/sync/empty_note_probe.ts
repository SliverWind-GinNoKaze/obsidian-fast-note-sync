import { normalizePath } from "obsidian";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { dump, hashContent } from "../utils/helpers";
import { SyncLogManager } from "./sync_log_manager";
import { useNoteCommit } from "./vnext_protocol";

interface EmptyNoteProbeEntry {
  startedAt: number;
}

const EMPTY_NOTE_PROBE_TTL_MS = 60_000;

// In-flight legacy NoteRePush probes for 0-byte unsynced notes (pre-vNext servers only).
const emptyNoteProbing = new WeakMap<FastSync, Map<string, EmptyNoteProbeEntry>>();
// One-shot verdicts confirming the server genuinely lacks the note on pre-vNext servers.
const emptyNoteConfirmedAbsent = new WeakMap<FastSync, Set<string>>();
// Approved silent auto-fill requests (vNext >256 KiB contentOmitted fallback via NoteRePush).
const emptyNoteAutoFill = new WeakMap<FastSync, Map<string, number>>();

function emptyNoteProbeMap(plugin: FastSync): Map<string, EmptyNoteProbeEntry> {
  let map = emptyNoteProbing.get(plugin);
  if (!map) {
    map = new Map();
    emptyNoteProbing.set(plugin, map);
  }
  return map;
}

function emptyNoteConfirmedAbsentSet(plugin: FastSync): Set<string> {
  let set = emptyNoteConfirmedAbsent.get(plugin);
  if (!set) {
    set = new Set();
    emptyNoteConfirmedAbsent.set(plugin, set);
  }
  return set;
}

function emptyNoteAutoFillMap(plugin: FastSync): Map<string, number> {
  let map = emptyNoteAutoFill.get(plugin);
  if (!map) {
    map = new Map();
    emptyNoteAutoFill.set(plugin, map);
  }
  return map;
}

function probeKey(path: string): string {
  return normalizePath(path);
}

/**
 * Legacy-server (#326) empty-note guard: when connected to a pre-vNext server that does NOT
 * support NoteCommit, a never-synced 0-byte note probes the server via NoteRePush before
 * uploading so an auto-created empty daily note never overwrites existing remote content.
 * On vNext 3.10.0 servers (supportsCommitProtocol(plugin, "note")), NoteCommit(baseHash:"absent")
 * handles this natively in 1 RTT without emitting a NoteRePush probe.
 */
export function probeEmptyNoteInsteadOfUpload(
  plugin: FastSync,
  path: string,
  content: string,
  baseHash: string | null,
): boolean {
  if (useNoteCommit(plugin)) return false;
  const key = probeKey(path);
  if (content.trim().length !== 0) {
    // Note is now non-empty; clear any stale confirmed-absent marker (f34626a).
    emptyNoteConfirmedAbsentSet(plugin).delete(key);
    return false;
  }
  if (baseHash !== null) return false;
  if (plugin.syncState.conflictedPaths.has(path) || plugin.syncState.conflictedPaths.has(key)) return false;

  const confirmedAbsent = emptyNoteConfirmedAbsentSet(plugin);
  if (confirmedAbsent.has(key)) {
    confirmedAbsent.delete(key);
    return false;
  }

  const probing = emptyNoteProbeMap(plugin);
  const inFlight = probing.get(key);
  if (inFlight && Date.now() - inFlight.startedAt < EMPTY_NOTE_PROBE_TTL_MS) return true;

  const entry: EmptyNoteProbeEntry = { startedAt: Date.now() };
  probing.set(key, entry);
  dump(`Empty unsynced note on legacy server, probing via NoteRePush instead of uploading: ${path}`);
  SyncLogManager.getInstance().addLog(
    "send",
    "NoteEmptyProbe",
    $("ui.log.empty_note_probe"),
    "cancelled",
    key,
    plugin.settings.vault,
  );

  let sent = false;
  const release = (): void => {
    if (probing.get(key) === entry) probing.delete(key);
  };
  void Promise.resolve(
    plugin.websocket.SendMessage(
      "NoteRePush",
      {
        vault: plugin.settings.vault,
        path: key,
        pathHash: hashContent(key),
      },
      undefined,
      () => {
        sent = true;
      },
    ),
  ).then(
    () => {
      if (!sent) release();
    },
    () => release(),
  );
  return true;
}

export function consumeEmptyNoteProbe(plugin: FastSync, path: string): boolean {
  const key = probeKey(path);
  const map = emptyNoteProbing.get(plugin);
  if (!map) return false;
  return map.delete(key);
}

export function isEmptyNoteProbePending(plugin: FastSync, path: string): boolean {
  const map = emptyNoteProbing.get(plugin);
  if (!map) return false;
  const key = probeKey(path);
  const entry = map.get(key);
  if (!entry) return false;
  if (Date.now() - entry.startedAt >= EMPTY_NOTE_PROBE_TTL_MS) {
    map.delete(key);
    return false;
  }
  return true;
}

export function markEmptyNoteConfirmedAbsent(plugin: FastSync, path: string): void {
  emptyNoteConfirmedAbsentSet(plugin).add(probeKey(path));
}

export function clearEmptyNoteConfirmedAbsent(plugin: FastSync, path: string): void {
  emptyNoteConfirmedAbsent.get(plugin)?.delete(probeKey(path));
}

export function releaseEmptyNoteProbe(plugin: FastSync, path: string): void {
  emptyNoteProbing.get(plugin)?.delete(probeKey(path));
  emptyNoteAutoFill.get(plugin)?.delete(probeKey(path));
}

/**
 * Mark a path for silent empty-note fill after vNext NoteCommit(baseHash:"absent", content:"")
 * received already_exists with contentOmitted=true and issued NoteRePush.
 */
export function markEmptyNoteAutoFill(plugin: FastSync, path: string): void {
  emptyNoteAutoFillMap(plugin).set(probeKey(path), Date.now());
}

export function consumeEmptyNoteAutoFill(plugin: FastSync, path: string): boolean {
  const map = emptyNoteAutoFill.get(plugin);
  if (!map) return false;
  const key = probeKey(path);
  const startedAt = map.get(key);
  if (startedAt === undefined) return false;
  map.delete(key);
  return Date.now() - startedAt < EMPTY_NOTE_PROBE_TTL_MS;
}

export function clearEmptyNoteProbes(plugin: FastSync): void {
  emptyNoteProbing.get(plugin)?.clear();
  emptyNoteConfirmedAbsent.get(plugin)?.clear();
  emptyNoteAutoFill.get(plugin)?.clear();
}
