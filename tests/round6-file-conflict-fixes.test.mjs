import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { TFile, helpers, loadModule, moduleStubs, makePlugin, noop } from "./simulation-fixture.mjs";

const tick = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms));

const { ConcurrencyLimiter } = loadModule("src/lib/sync/concurrency_limiter.ts", id => moduleStubs[id] ?? {});
const workingHelpers = {
  ...helpers,
  vaultDelete: async (vault, file) => vault.delete(file),
};
const opNote = loadModule("src/lib/sync/operator_note.ts", id =>
  id === "../utils/helpers" ? workingHelpers : moduleStubs[id] ?? {});
const opFile = loadModule("src/lib/sync/operator_file.ts", id =>
  id === "../utils/helpers" ? { ...helpers, vaultDelete: async (vault, file) => vault.delete(file) } : moduleStubs[id] ?? {});
const conflictRes = loadModule("src/lib/ui/conflict_resolution.ts", id => {
  if (id === "../utils/helpers") return workingHelpers;
  if (id === "../sync/operator_note") return opNote;
  return moduleStubs[id] ?? {};
});

function makeEnv(t, entries = [], opts = {}) {
  const files = new Map(entries.map(([path, content, mtime]) =>
    [path, new TFile(path, content, mtime ?? 10)]));
  const backups = new Map();
  const hashes = new Map(Object.entries(opts.hashes ?? {}));
  const sent = [];
  const released = [];
  const retries = [];
  const storage = new Map();
  const metadata = new Map([["conflictScopeTime", opts.scope ?? 42]]);
  const conflictedPaths = new Set(opts.conflicted ?? []);
  let persistedConflicts = new Set(opts.conflicted ?? []);
  const lastSyncMtime = new Map(Object.entries(opts.lastSyncMtime ?? {}));
  const lastSyncPathDeleted = new Set();
  const lastSyncPathRenamed = new Set();
  const pendingNoteModifies = opts.pendingNoteModifies ?? new Map();
  const pendingNoteDeleteAcks = new Set();
  const pendingFileDeleteAcks = new Set();
  const pendingUploadHashes = new Map();
  const pendingNoteSendSnapshots = opts.pendingNoteSendSnapshots ?? new Map();
  const pendingFileSendSnapshots = opts.pendingFileSendSnapshots ?? new Map();
  const ignored = new Set();

  const vault = {
    configDir: ".obsidian",
    getName: () => opts.vault ?? "v1",
    getFileByPath: path => files.get(path) ?? null,
    getAbstractFileByPath: path => files.get(path) ?? null,
    getFiles: () => [...files.values()],
    getAllLoadedFiles: () => [...files.values()],
    read: async file => files.get(file.path)?.content ?? file.content,
    readBinary: async file => new TextEncoder().encode(files.get(file.path)?.content ?? file.content).buffer,
    modify: async (file, content) => {
      file.content = content;
      file.stat.size = content.length;
      file.stat.mtime = (file.stat.mtime || 0) + 1;
    },
    delete: async file => { files.delete(file.path); },
    rename: async (file, next) => {
      files.delete(file.path);
      file.path = next;
      files.set(next, file);
    },
    create: async (path, content) => {
      const file = new TFile(path, content, 100);
      files.set(path, file);
      return file;
    },
    adapter: {
      exists: async path => backups.has(path),
      read: async path => backups.get(path),
      write: async (path, text) => { backups.set(path, text); },
      mkdir: async () => {},
      remove: async path => { backups.delete(path); },
      list: async dir => ({
        files: [...backups.keys()].filter(key => key.startsWith(dir + "/") && !key.slice(dir.length + 1).includes("/")),
        folders: [],
      }),
      rmdir: async () => {},
      stat: async path => files.get(path) ? { ...files.get(path).stat, type: "file" } : null,
      readBinary: async path => {
        const file = files.get(path);
        if (!file) throw new Error("missing " + path);
        return new TextEncoder().encode(file.content).buffer;
      },
    },
  };

  const syncState = {
    direction: undefined,
    activeSyncContext: null,
    conflictedPaths,
    newConflictedPathsThisRound: new Set(),
    pendingNoteSendSnapshots,
    pendingFileSendSnapshots,
    pendingNotePushPaths: new Set(),
    pendingNotePushPageIndex: new Map(),
    pendingFilePushPaths: new Set(),
    pendingFilePushPageIndex: new Map(),
    declaredFileSnapshots: new Map(),
    dropConflict(path, persist, refresh) {
      const had = conflictedPaths.delete(path);
      if (had) { persist(); refresh(); }
      return had;
    },
  };

  const plugin = {
    unloaded: false,
    liveAckTimeoutMs: opts.liveAckTimeoutMs ?? 100000,
    settings: {
      syncEnabled: true,
      readonlySyncEnabled: false,
      vault: opts.vault ?? "v1",
      api: "http://sim.invalid",
      apiToken: "tok",
      syncExcludeFolders: "",
      syncExcludeExtensions: "",
      syncExcludeWhitelist: "",
      offlineSyncStrategy: "",
      noteSyncLimit: 20,
      attachmentSyncLimit: 20,
      conflictWindowSeconds: 30,
      cloudPreviewEnabled: false,
      cloudPreviewTypeRestricted: false,
      binarySyncLimitEnabled: false,
      concurrencyControlEnabled: true,
      maxConcurrentUploads: 1,
    },
    manifest: { id: "fast-note-sync", dir: ".obsidian/plugins/fast-note-sync" },
    app: {
      vault,
      loadLocalStorage: key => (storage.has(key) ? storage.get(key) : null),
      saveLocalStorage: (key, value) => {
        if (value === null || value === undefined) storage.delete(key);
        else storage.set(key, value);
      },
    },
    syncState,
    localStorageManager: {
      getMetadata: key => metadata.get(key) ?? 0,
      setMetadata: (key, value) => metadata.set(key, value),
      savePending: noop,
      clearPending: noop,
      setConflictedPaths: paths => { persistedConflicts = new Set(paths); },
      getConflictedPaths: () => new Set(persistedConflicts),
    },
    fileHashManager: {
      getPathHash: path => hashes.get(path) ?? null,
      setFileHash: (path, hash) => { hashes.set(path, hash); },
      removeFileHash: path => { hashes.delete(path); },
      requiresVerification: () => false,
      getValidHash: () => null,
      getValidEntry: () => null,
      getValidHashEntry: () => null,
      getConfirmedDigest: () => undefined,
      getAllPaths: () => [...hashes.keys()],
      setLocalHashCache: noop,
    },
    lastSyncMtime,
    lastSyncPathDeleted,
    lastSyncPathRenamed,
    pendingNoteModifies,
    pendingNoteDeleteAcks,
    pendingFileDeleteAcks,
    pendingUploadHashes,
    noteSyncTasks: { failed: 0 },
    fileSyncTasks: { failed: 0 },
    smartSync: {
      holdRepair: () => false,
      retryTransfer: path => retries.push(path),
      ackStructural: noop,
      checkpointDownloads: noop,
    },
    statusBarManager: { updateConflictBadge: noop },
    addIgnoredFile: path => ignored.add(path),
    removeIgnoredFile: path => ignored.delete(path),
    isIgnoredFile: path => ignored.has(path),
    lockManager: {
      withLock: async (_key, fn) => fn(),
      withRenameLocks: async (_a, _b, fn) => fn(),
    },
    concurrencyLimiter: {
      waitForSlot: async () => true,
      waitForDownload: async () => true,
      releaseSlot: key => released.push(key),
      clear: noop,
    },
    websocket: {
      ws: { readyState: 1 },
      isAuth: true,
      isConnected: () => true,
      confirmApplied: noop,
      SendMessage: async (action, data, before, after) => {
        if (before && before()) return false;
        sent.push({ action, data });
        after?.();
        return true;
      },
    },
    progressTracker: { touchActivity: noop },
    fileDownloadSessions: new Map(),
    totalFilesToDownload: 0,
    downloadedFilesCount: 0,
    totalChunksToDownload: 0,
    downloadedChunksCount: 0,
    totalChunksToUpload: 0,
    uploadedChunksCount: 0,
    recordSyncCompleted: noop,
  };
  if (opts.realLimiter) plugin.concurrencyLimiter = new ConcurrencyLimiter(plugin);
  t.after(() => {
    opNote.clearAllNoteAckWatchdogs?.(plugin);
    opFile.clearAllFileAckWatchdogs?.(plugin);
  });
  return {
    plugin, files, backups, hashes, sent, released, retries, storage, metadata,
    conflictedPaths, lastSyncMtime, pendingNoteModifies, pendingNoteDeleteAcks,
    pendingFileDeleteAcks, pendingUploadHashes, pendingNoteSendSnapshots, pendingFileSendSnapshots,
  };
}

// ---------------------------------------------------------------------------
// 1) Note delete reservations / in-flight uploads release their slot correctly
// ---------------------------------------------------------------------------

test("1a: remote create supersedes pending NoteDelete and releases its slot without stale ACK damage", async t => {
  const path = "created.md";
  const remoteContent = "remote content";
  const env = makeEnv(t, [], { realLimiter: true, hashes: { [path]: "old-hash" } });
  const { plugin } = env;

  await opNote.noteDelete(new TFile(path, "bye", 10), plugin, false);
  assert.equal(plugin.pendingNoteDeleteAcks.has(path), true);
  assert.equal(plugin.concurrencyLimiter.activeKeys.has(path), true, "delete owns the only slot");

  await opNote.receiveNoteSyncModify({
    path, content: remoteContent, contentHash: helpers.hashContent(remoteContent), mtime: 50, ctime: 1,
  }, plugin);
  assert.equal(env.files.has(path), true);
  assert.equal(plugin.pendingNoteDeleteAcks.has(path), false);
  assert.equal(plugin.concurrencyLimiter.activeKeys.size, 0, "superseded delete must not leak its slot");
  assert.equal(env.hashes.get(path), helpers.hashContent(remoteContent));

  // The old NoteDeleteAck is consumed by the retirement tombstone and must not remove the new baseline.
  opNote.receiveNoteDeleteAck({ path }, plugin);
  assert.equal(env.hashes.get(path), helpers.hashContent(remoteContent));
  assert.equal(plugin.concurrencyLimiter.activeKeys.size, 0);
});

test("1b: converging in-flight note upload clears snapshot/watchdog, releases slot and ignores its late ACK", async t => {
  const path = "converge.md";
  const content = "same content";
  const env = makeEnv(t, [[path, content, 10]], { realLimiter: true, hashes: { [path]: "base-old" } });
  const { plugin } = env;
  const file = env.files.get(path);

  await opNote.noteModify(file, plugin, false);
  assert.equal(env.pendingNoteSendSnapshots.has(path), true);
  assert.equal(plugin.concurrencyLimiter.activeKeys.has(path), true);

  await opNote.receiveNoteSyncModify({
    path, content, contentHash: helpers.hashContent(content), mtime: 20, ctime: 1,
  }, plugin);
  assert.equal(env.pendingNoteSendSnapshots.has(path), false);
  assert.equal(env.pendingNoteModifies.has(path), false);
  assert.equal(plugin.concurrencyLimiter.activeKeys.size, 0, "converged upload must release its slot");

  // A newer operation takes the same slot; the old upload ACK must not release it.
  assert.equal(await plugin.concurrencyLimiter.waitForSlot(path), true);
  opNote.receiveNoteModifyAck({ path }, plugin);
  assert.equal(plugin.concurrencyLimiter.activeKeys.has(path), true, "late ACK must not release a new holder");
  plugin.concurrencyLimiter.releaseSlot(path);
});

test("1c: dropping a delete reservation never releases a slot held by a new upload snapshot", async t => {
  const path = "reuse.md";
  const env = makeEnv(t, [], { realLimiter: true, hashes: { [path]: "old" } });
  const { plugin } = env;
  await opNote.noteDelete(new TFile(path, "bye", 10), plugin, false);
  assert.equal(plugin.pendingNoteDeleteAcks.has(path), true);
  assert.equal(plugin.concurrencyLimiter.activeKeys.has(path), true);

  // New upload owns the reused slot and pending marker.
  env.pendingNoteSendSnapshots.set(path, { hash: "new", mtime: 20, size: 3 });
  env.pendingNoteModifies.set(path, "new");
  opNote.clearPendingNoteDeleteAck(plugin, path);
  assert.equal(plugin.pendingNoteDeleteAcks.has(path), false);
  assert.equal(plugin.concurrencyLimiter.activeKeys.has(path), true, "new upload slot must survive");
});

// ---------------------------------------------------------------------------
// 2) Conflict modal single-line application stays ordered and empty-safe
// ---------------------------------------------------------------------------

const modalSource = readFileSync(new URL("../src/views/conflict-resolve-modal.ts", import.meta.url), "utf8");
const { outputText: modalOutput } = ts.transpileModule(
  modalSource.slice(modalSource.indexOf("export function computeDiffLines")),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
);
const { computeDiffLines, applyDiffLineToContent } =
  new Function("window", "exports", modalOutput + "\nreturn exports;")(globalThis, {});

test("2a: applying multiple remote-added lines in sequence keeps order at each base boundary", () => {
  const base = "A\nB\nC";
  const local = base;
  const remote = "A\nX\nY\nB\nZ\nC";
  const localDiff = computeDiffLines(base, local);
  const remoteDiff = computeDiffLines(base, remote);
  let merged = local;
  for (const text of ["X", "Y", "Z"]) {
    const line = remoteDiff.find(item => item.type === "add" && item.text === text);
    assert.ok(line, `remote add ${text} must exist`);
    merged = applyDiffLineToContent(merged, line, "remote", localDiff);
  }
  assert.equal(merged, remote);
});

test("2b: applying lines to an empty file produces no phantom leading/trailing blank lines", () => {
  const localDiff = computeDiffLines("", "");
  const remoteDiff = computeDiffLines("", "A\nB");
  let merged = "";
  for (const text of ["A", "B"]) {
    const line = remoteDiff.find(item => item.type === "add" && item.text === text);
    assert.ok(line);
    merged = applyDiffLineToContent(merged, line, "remote", localDiff);
    assert.equal(merged.includes("\n\n"), false);
  }
  assert.equal(merged, "A\nB");
});

test("2c: local line application stays aligned after remote lines were inserted", () => {
  const base = "A\nB\nC";
  const local = "A\nB\nL1\nL2\nC";
  const remote = "A\nB\nR\nC";
  const localDiff = computeDiffLines(base, local);
  const remoteDiff = computeDiffLines(base, remote);
  let merged = remote;
  for (const text of ["L1", "L2"]) {
    const line = localDiff.find(item => item.type === "add" && item.text === text);
    assert.ok(line);
    merged = applyDiffLineToContent(merged, line, "local", localDiff);
  }
  assert.equal(merged, "A\nB\nL1\nL2\nR\nC");
});

// ---------------------------------------------------------------------------
// 3) Diverged rename conflict does not fabricate remote content/serverHash
// ---------------------------------------------------------------------------

test("3: diverged rename source keeps local edits and records truthful unavailable-remote metadata", async t => {
  const env = makeEnv(t, [
    ["src.md", "local source edits", 25],
    ["dst.md", "local target edits", 30],
  ], {
    hashes: {
      "src.md": helpers.hashContent("old server source"),
      "dst.md": helpers.hashContent("old target"),
    },
    lastSyncMtime: { "src.md": 20 },
  });
  const { plugin } = env;
  const remoteHash = helpers.hashContent("true remote renamed content");

  await opNote.receiveNoteSyncRename({
    oldPath: "src.md",
    path: "dst.md",
    contentHash: remoteHash,
    mtime: 60,
  }, plugin);

  assert.equal(plugin.syncState.conflictedPaths.has("dst.md"), true);
  assert.equal(env.files.has("src.md"), true, "diverged local source must not be deleted/quarantined");
  assert.equal(env.files.get("src.md").content, "local source edits");

  const metaEntry = [...env.backups.entries()].find(([key]) => key.endsWith(".meta.json"));
  assert.ok(metaEntry, "conflict metadata must exist");
  const meta = JSON.parse(metaEntry[1]);
  assert.equal(meta.serverHash, remoteHash, "serverHash must be the real remote content hash");
  assert.equal(meta.remoteContentUnavailable, true);
  assert.equal(meta.sourceDiverged, true);
  const remoteBackup = [...env.backups.entries()].find(([key]) => key.endsWith(".remote.md"));
  assert.equal(remoteBackup, undefined, "must not fabricate a .remote.md from local edits");
  const sourceBackup = [...env.backups.entries()].find(([key]) => key.endsWith(".source.md"));
  assert.ok(sourceBackup);
  assert.equal(sourceBackup[1], "local source edits");

  const data = await conflictRes.loadConflictData(plugin, "dst.md");
  assert.ok(data, "conflict must remain loadable");
  assert.equal(data.remoteUnavailable, true);
  assert.equal(data.serverHash, remoteHash);
  assert.equal(data.localContent, "local target edits");
  assert.equal(data.localSourceContent, "local source edits");

  env.sent.length = 0;
  assert.equal(await conflictRes.resolveConflictWithContent(plugin, data, "", { intent: "remote" }), "locked",
    "remote choice must not upload a placeholder when remote content is unavailable");
  assert.equal(env.sent.length, 0);

  assert.equal(await conflictRes.resolveConflictWithContent(plugin, data, data.localContent, { intent: "local" }), "sent");
  const modify = env.sent.find(message => message.action === "NoteModify");
  assert.ok(modify);
  assert.equal(modify.data.baseHash, remoteHash, "resolution must use the true remote hash as base");
  assert.equal(modify.data.content, "local target edits");
  opNote.receiveNoteModifyAck({ path: "dst.md" }, plugin);
  assert.equal(plugin.syncState.conflictedPaths.has("dst.md"), false);
  assert.equal(env.files.get("src.md").content, "local source edits", "source edits survive resolution");
});

// ---------------------------------------------------------------------------
// 4) Late NoteModifyAck / FileUploadAck must not confirm a newer upload
// ---------------------------------------------------------------------------

test("4a: late NoteModifyAck after delete+recreate cycle cannot confirm the new note upload", async t => {
  const path = "cycle.md";
  const env = makeEnv(t, [[path, "version A", 10]], { realLimiter: true, hashes: { [path]: "base" } });
  const { plugin } = env;
  const fileA = env.files.get(path);

  await opNote.noteModify(fileA, plugin, false);
  assert.equal(env.sent.filter(m => m.action === "NoteModify").length, 1);
  assert.equal(env.pendingNoteSendSnapshots.has(path), true);

  // Local deletion retires upload A and leaves the slot with the pending delete.
  env.files.delete(path);
  await opNote.noteDelete(fileA, plugin, false);
  assert.equal(plugin.pendingNoteDeleteAcks.has(path), true);
  assert.equal(env.pendingNoteSendSnapshots.has(path), false);

  // Recreate and edit B: upload B now owns the snapshot and reused slot.
  const fileB = new TFile(path, "version B", 30);
  env.files.set(path, fileB);
  await opNote.noteModify(fileB, plugin, false);
  const snapshotB = env.pendingNoteSendSnapshots.get(path);
  assert.ok(snapshotB);
  assert.equal(snapshotB.hash, helpers.hashContent("version B"));
  assert.equal(env.pendingNoteModifies.get(path), snapshotB.hash);
  assert.equal(plugin.concurrencyLimiter.activeKeys.has(path), true);

  const baselineBefore = env.hashes.get(path);
  // Late ACK for upload A: ignored via tombstone, B stays in flight.
  opNote.receiveNoteModifyAck({ path }, plugin);
  assert.equal(env.pendingNoteSendSnapshots.get(path), snapshotB, "new snapshot must survive stale ACK");
  assert.equal(env.pendingNoteModifies.get(path), snapshotB.hash);
  assert.equal(env.hashes.get(path), baselineBefore, "stale ACK must not write B hash as confirmed");
  assert.equal(plugin.concurrencyLimiter.activeKeys.has(path), true, "stale ACK must not release B slot");

  // ACK for B still works.
  opNote.receiveNoteModifyAck({ path }, plugin);
  assert.equal(env.pendingNoteSendSnapshots.has(path), false);
  assert.equal(env.pendingNoteModifies.has(path), false);
  assert.equal(env.hashes.get(path), snapshotB.hash);
  assert.equal(plugin.concurrencyLimiter.activeKeys.has(path), false);
});

test("4b: late FileUploadAck after delete+recreate cycle cannot confirm the new file upload", async t => {
  const path = "cycle.bin";
  const env = makeEnv(t, [[path, "file A", 10]], { realLimiter: true, hashes: { [path]: "base" } });
  const { plugin } = env;
  const fileA = env.files.get(path);

  await opFile.fileModify(fileA, plugin, false);
  assert.equal(env.sent.filter(m => m.action === "FileUploadCheck").length, 1);
  assert.equal(env.pendingFileSendSnapshots.has(path), true);

  env.files.delete(path);
  await opFile.fileDelete(fileA, plugin, false);
  assert.equal(plugin.pendingFileDeleteAcks.has(path), true);
  assert.equal(env.pendingFileSendSnapshots.has(path), false);

  const fileB = new TFile(path, "file B", 30);
  env.files.set(path, fileB);
  await opFile.fileModify(fileB, plugin, false);
  const snapshotB = env.pendingFileSendSnapshots.get(path);
  assert.ok(snapshotB);
  assert.equal(snapshotB.hash, helpers.hashContent("file B"));
  assert.equal(env.pendingUploadHashes.get(path), snapshotB.hash);
  assert.equal(plugin.concurrencyLimiter.activeKeys.has(path), true);

  const baselineBefore = env.hashes.get(path);
  opFile.receiveFileUploadAck({ path }, plugin);
  assert.equal(env.pendingFileSendSnapshots.get(path), snapshotB, "new snapshot must survive stale ACK");
  assert.equal(env.pendingUploadHashes.get(path), snapshotB.hash);
  assert.equal(env.hashes.get(path), baselineBefore, "stale ACK must not write B hash as confirmed");
  assert.equal(plugin.concurrencyLimiter.activeKeys.has(path), true);

  opFile.receiveFileUploadAck({ path }, plugin);
  assert.equal(env.pendingFileSendSnapshots.has(path), false);
  assert.equal(env.pendingUploadHashes.has(path), false);
  assert.equal(env.hashes.get(path), snapshotB.hash);
  assert.equal(plugin.concurrencyLimiter.activeKeys.has(path), false);
});

// ---------------------------------------------------------------------------
// 5) Retired delete tombstones must not swallow a legitimate new delete ACK
// ---------------------------------------------------------------------------

test("5a: new FileDeleteAck after a retired delete reservation still cleans the new delete", async t => {
  const path = "delete-again.bin";
  const env = makeEnv(t, [], { hashes: { [path]: "old-hash" } });
  const { plugin } = env;
  const released = [];
  plugin.concurrencyLimiter = {
    waitForSlot: async () => true,
    waitForDownload: async () => true,
    releaseSlot: key => released.push(key),
    clear: noop,
  };

  await opFile.fileDelete(new TFile(path, "abc", 10), plugin, false);
  assert.equal(plugin.pendingFileDeleteAcks.has(path), true);

  // A real remote update retires delete A and writes its ACK tombstone.
  await opFile.receiveFileSyncUpdate({
    path, pathHash: "ph", size: 3, contentHash: "remote-hash", pageIndex: 1,
  }, plugin);
  assert.equal(plugin.pendingFileDeleteAcks.has(path), false);
  opFile.resetFileDownloadSessions(plugin, false);
  released.length = 0;

  // Delete B is sent before A's (lost) ACK; B's ACK must clean B instead of being discarded.
  await opFile.fileDelete(new TFile(path, "abc", 10), plugin, false);
  assert.equal(plugin.pendingFileDeleteAcks.has(path), true);
  opFile.receiveFileDeleteAck({ path }, plugin);
  assert.equal(plugin.pendingFileDeleteAcks.has(path), false, "legitimate new delete ACK must not be swallowed");
  assert.equal(env.hashes.has(path), false, "new delete ACK must clear the hash baseline");
  assert.equal(released.includes(path), true, "new delete ACK must release its slot");
});

test("5b: new NoteDeleteAck after a retired delete reservation still cleans the new delete", async t => {
  const path = "delete-again.md";
  const env = makeEnv(t, [], { realLimiter: true, hashes: { [path]: "old-hash" } });
  const { plugin } = env;

  await opNote.noteDelete(new TFile(path, "abc", 10), plugin, false);
  assert.equal(plugin.pendingNoteDeleteAcks.has(path), true);
  assert.equal(plugin.concurrencyLimiter.activeKeys.has(path), true);

  // Retire delete A (tombstone written, slot released).
  opNote.clearPendingNoteDeleteAck(plugin, path);
  assert.equal(plugin.pendingNoteDeleteAcks.has(path), false);
  assert.equal(plugin.concurrencyLimiter.activeKeys.has(path), false);

  // Delete B owns a fresh reservation and slot; its ACK must clean B.
  await opNote.noteDelete(new TFile(path, "abc", 10), plugin, false);
  assert.equal(plugin.pendingNoteDeleteAcks.has(path), true);
  assert.equal(plugin.concurrencyLimiter.activeKeys.has(path), true);
  opNote.receiveNoteDeleteAck({ path }, plugin);
  assert.equal(plugin.pendingNoteDeleteAcks.has(path), false, "legitimate new delete ACK must not be swallowed");
  assert.equal(env.hashes.has(path), false);
  assert.equal(plugin.concurrencyLimiter.activeKeys.has(path), false);

  // A later late ACK for retired delete A is still consumed harmlessly.
  opNote.receiveNoteDeleteAck({ path }, plugin);
  assert.equal(env.hashes.has(path), false);
});

// ---------------------------------------------------------------------------
// 6) Live upload retention: clearUploadQueue contract and queued live retry
// ---------------------------------------------------------------------------

test("6a: clearUploadQueue(true) cancels only round uploads and preserves context-less live handles", async t => {
  const env = makeEnv(t, [
    ["live.bin", "live data", 10],
    ["round.bin", "round data", 10],
  ]);
  const { plugin } = env;
  const resolvers = new Map();
  const binarySessions = [];
  plugin.concurrencyLimiter = {
    waitForSlot: key => new Promise(resolve => resolvers.set(key, resolve)),
    waitForDownload: async () => true,
    releaseSlot: noop,
    clear: noop,
  };
  plugin.websocket.SendBinary = async (frame, _prefix, before) => {
    if (before?.()) return "cancelled";
    binarySessions.push(new TextDecoder().decode(frame.slice(0, 36)));
    return "sent";
  };
  plugin.websocket.uploadProgressSupported = false;
  plugin.websocket.isConnected = () => true;
  plugin.websocket.isAuth = true;

  const liveSession = "a".repeat(36);
  const roundSession = "b".repeat(36);
  await opFile.receiveFileUpload({
    path: "live.bin", pathHash: helpers.hashContent("live.bin"),
    ctime: 1, mtime: 10, sessionId: liveSession, chunkSize: 1024 * 1024,
  }, plugin);
  plugin.syncState.activeSyncContext = "ctx-round";
  await opFile.receiveFileUpload({
    path: "round.bin", pathHash: helpers.hashContent("round.bin"),
    ctime: 1, mtime: 10, sessionId: roundSession, chunkSize: 1024 * 1024,
    context: "ctx-round", pageIndex: 0,
  }, plugin);
  plugin.syncState.activeSyncContext = null;

  opFile.clearUploadQueue(true);
  assert.equal(resolvers.has("live.bin"), true);
  assert.equal(resolvers.has("round.bin"), true);
  resolvers.get("live.bin")(true);
  resolvers.get("round.bin")(true);
  for (let i = 0; i < 50 && !binarySessions.includes(liveSession); i++) await tick(5);
  assert.equal(binarySessions.includes(liveSession), true, "live upload must continue after round clear");
  assert.equal(binarySessions.includes(roundSession), false, "round upload must be cancelled");
  await tick(20);
});

test("6b: clearUploadQueue() without flag still cancels context-less live uploads too", async t => {
  const env = makeEnv(t, [["live-clear.bin", "live data", 10]]);
  const { plugin } = env;
  const resolvers = new Map();
  const binarySessions = [];
  plugin.concurrencyLimiter = {
    waitForSlot: key => new Promise(resolve => resolvers.set(key, resolve)),
    waitForDownload: async () => true,
    releaseSlot: noop,
    clear: noop,
  };
  plugin.websocket.SendBinary = async (frame, _prefix, before) => {
    if (before?.()) return "cancelled";
    binarySessions.push(new TextDecoder().decode(frame.slice(0, 36)));
    return "sent";
  };
  plugin.websocket.uploadProgressSupported = false;
  plugin.websocket.isConnected = () => true;
  plugin.websocket.isAuth = true;

  const session = "c".repeat(36);
  await opFile.receiveFileUpload({
    path: "live-clear.bin", pathHash: helpers.hashContent("live-clear.bin"),
    ctime: 1, mtime: 10, sessionId: session, chunkSize: 1024 * 1024,
  }, plugin);
  opFile.clearUploadQueue();
  resolvers.get("live-clear.bin")?.(true);
  await tick(30);
  assert.equal(binarySessions.includes(session), false, "default clear must cancel live uploads");
});

test("6c: queued live note/file edits are retried instead of silently dropped when waitForSlot fails", async t => {
  const notePath = "queued-note.md";
  const filePath = "queued-file.bin";
  const env = makeEnv(t, [[notePath, "note edit", 10], [filePath, "file edit", 10]]);
  const { plugin } = env;
  plugin.concurrencyLimiter = {
    waitForSlot: async () => false,
    waitForDownload: async () => true,
    releaseSlot: noop,
    clear: noop,
  };

  await opNote.noteModify(env.files.get(notePath), plugin, false);
  await opFile.fileModify(env.files.get(filePath), plugin, false);
  assert.equal(env.retries.includes(notePath), true, "cancelled queued live note edit must be retried");
  assert.equal(env.retries.includes(filePath), true, "cancelled queued live file edit must be retried");
  assert.equal(env.sent.length, 0);
  assert.equal(env.pendingNoteSendSnapshots.has(notePath), false);
  assert.equal(env.pendingFileSendSnapshots.has(filePath), false);
});
