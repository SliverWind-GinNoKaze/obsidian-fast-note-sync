import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { TFile, helpers, loadModule, moduleStubs, makePlugin, noop } from "./simulation-fixture.mjs";

const workingHelpers = {
  ...helpers,
  vaultDelete: async (vault, file) => vault.delete(file),
};
const opNote = loadModule("src/lib/sync/operator_note.ts", id =>
  id === "../utils/helpers" ? workingHelpers : moduleStubs[id] ?? {});
const opFile = loadModule("src/lib/sync/operator_file.ts", id => moduleStubs[id] ?? {});
const mirrorMod = loadModule("src/lib/sync/mirror.ts", id => {
  if (id === "../utils/helpers") return helpers;
  if (id === "./operator_note") return opNote;
  if (id === "./sync_log_manager") return moduleStubs["./sync_log_manager"];
  if (id === "../storage/file_cloud_preview") return moduleStubs["../storage/file_cloud_preview"];
  return moduleStubs[id] ?? {};
});

const tick = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Shared env with localStorage / conflict metadata / ownership-friendly stubs
// ---------------------------------------------------------------------------

function makeEnv(t, entries = [], opts = {}) {
  const files = new Map(entries.map(([path, content, mtime]) =>
    [path, new TFile(path, content, mtime ?? 10)]));
  const backups = new Map();
  const hashes = new Map(Object.entries(opts.hashes ?? {}));
  const sent = [];
  const released = [];
  const retries = [];
  const storage = opts.storage ?? new Map();
  const metadata = new Map([["conflictScopeTime", opts.scope ?? 42]]);
  const conflictedPaths = new Set(opts.conflicted ?? []);
  let persistedConflicts = new Set(opts.persistedConflicts ?? opts.conflicted ?? []);
  const lastSyncMtime = new Map(Object.entries(opts.lastSyncMtime ?? {}));
  const lastSyncPathDeleted = new Set();
  const lastSyncPathRenamed = new Set();
  const pendingNoteModifies = new Map();
  const pendingNoteDeleteAcks = new Set();
  const pendingFileDeleteAcks = new Set();
  const pendingUploadHashes = new Map();
  const pendingNoteSendSnapshots = new Map();
  const pendingFileSendSnapshots = new Map();
  const ignored = new Set();

  const vault = {
    configDir: ".obsidian",
    getName: () => opts.vault ?? "v1",
    getFileByPath: path => files.get(path) ?? null,
    getAbstractFileByPath: path => files.get(path) ?? null,
    getFiles: () => [...files.values()],
    getAllLoadedFiles: () => [...files.values()],
    read: async file => file.content,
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
    dropConflict(path, persist, refresh) {
      const had = conflictedPaths.delete(path) || conflictedPaths.delete(path.replace(/\\/g, "/"));
      if (had) { persist(); refresh(); }
      return had;
    },
  };

  const plugin = {
    unloaded: false,
    liveAckTimeoutMs: opts.liveAckTimeoutMs ?? 20,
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
    recordSyncCompleted: noop,
  };
  t.after(() => { opNote.clearAllNoteAckWatchdogs?.(plugin); });
  return {
    plugin, files, backups, hashes, sent, released, retries, storage, metadata,
    conflictedPaths, lastSyncMtime, pendingNoteModifies, pendingNoteDeleteAcks,
    pendingFileDeleteAcks, pendingUploadHashes, pendingNoteSendSnapshots, pendingFileSendSnapshots,
  };
}

async function makeRenameConflict(t, opts = {}) {
  const incoming = "incoming renamed content";
  const env = makeEnv(t, [
    ["src.md", incoming, 25],
    ["dst.md", "local unsynced target content", 30],
  ], {
    hashes: {
      "src.md": helpers.hashContent(incoming),
      "dst.md": helpers.hashContent("old target"),
    },
    lastSyncMtime: { "src.md": 25 },
    ...opts,
  });
  await opNote.receiveNoteSyncRename({
    oldPath: "src.md",
    path: "dst.md",
    contentHash: helpers.hashContent(incoming),
    mtime: 60,
  }, env.plugin);
  assert.equal(env.plugin.syncState.conflictedPaths.has("dst.md"), true);
  return { env, incoming };
}

// ---------------------------------------------------------------------------
// 1) Stale delete ACKs must not release/consume newer reservations or slots
// ---------------------------------------------------------------------------

function makeFileDeleteEnv(t) {
  const plugin = makePlugin([], {
    syncEnabled: true,
    cloudPreviewEnabled: false,
    cloudPreviewTypeRestricted: false,
    binarySyncLimitEnabled: false,
  });
  t.after(() => plugin.progressTracker.dispose());
  const hashes = new Map();
  const released = [];
  const retries = [];
  const sent = [];
  plugin.pendingFileDeleteAcks = plugin.syncState.pendingFileDeleteAcks ?? new Set();
  plugin.pendingUploadHashes = plugin.pendingUploadHashes ?? new Map();
  plugin.lastSyncMtime = new Map();
  plugin.lastSyncPathDeleted = new Set();
  plugin.liveAckTimeoutMs = 20;
  plugin.websocket.isConnected = () => true;
  plugin.websocket.isAuth = true;
  plugin.websocket.ws = { readyState: 1 };
  plugin.websocket.SendMessage = async (action, data, before, after) => {
    if (before && before()) return false;
    sent.push({ action, data });
    after?.();
    return true;
  };
  plugin.fileHashManager.getPathHash = path => hashes.get(path) ?? null;
  plugin.fileHashManager.setFileHash = (path, hash) => { hashes.set(path, hash); };
  plugin.fileHashManager.removeFileHash = path => { hashes.delete(path); };
  plugin.fileHashManager.requiresVerification = () => false;
  plugin.smartSync = {
    holdRepair: () => false,
    retryTransfer: path => retries.push(path),
    ackStructural: noop,
    checkpointDownloads: noop,
  };
  plugin.concurrencyLimiter = {
    waitForDownload: async () => true,
    waitForSlot: async () => true,
    releaseSlot: key => released.push(key),
    clear: noop,
  };
  plugin.recordSyncCompleted = noop;
  plugin.saveSettings = async () => {};
  plugin.totalFilesToDownload = 0;
  return { plugin, hashes, released, retries, sent };
}

test("1a: late FileDeleteAck after retirement leaves newer upload slot, hash and pending marker intact", async t => {
  const { plugin, hashes, released, sent } = makeFileDeleteEnv(t);
  const path = "late.bin";
  hashes.set(path, "old-hash");
  released.length = 0;
  await opFile.fileDelete(new TFile(path, "abc", 10), plugin, false);
  assert.equal(plugin.pendingFileDeleteAcks.has(path), true);
  assert.ok(sent.some(m => m.action === "FileDelete" && m.data.path === path));

  // A real update retires the pending delete reservation and releases its slot.
  await opFile.receiveFileSyncUpdate({
    path, pathHash: "ph", size: 3, contentHash: "remote-hash", pageIndex: 1,
  }, plugin);
  assert.equal(plugin.pendingFileDeleteAcks.has(path), false);
  assert.equal(released.includes(path), true, "retiring delete releases its own slot");
  opFile.resetFileDownloadSessions(plugin, false);

  // A newer upload now owns the slot and a new hash baseline.
  released.length = 0;
  plugin.syncState.pendingFileSendSnapshots.set(path, { hash: "new-hash", mtime: 30, size: 3 });
  plugin.pendingUploadHashes.set(path, "new-hash");
  hashes.set(path, "new-hash");

  opFile.receiveFileDeleteAck({ path }, plugin);
  assert.equal(released.includes(path), false, "stale ACK must not release the newer upload slot");
  assert.equal(hashes.get(path), "new-hash", "stale ACK must not delete the newer hash baseline");
  assert.equal(plugin.pendingUploadHashes.has(path), true);
  assert.equal(plugin.syncState.pendingFileSendSnapshots.has(path), true);
});

test("1b: late FileDeleteAck after retirement cannot delete a new pending delete reservation", async t => {
  const { plugin, hashes, released } = makeFileDeleteEnv(t);
  const path = "reuse.bin";
  hashes.set(path, "old-hash");
  await opFile.fileDelete(new TFile(path, "abc", 10), plugin, false);
  await opFile.receiveFileSyncUpdate({
    path, pathHash: "ph", size: 3, contentHash: "remote-hash", pageIndex: 2,
  }, plugin);
  opFile.resetFileDownloadSessions(plugin, false);
  assert.equal(plugin.pendingFileDeleteAcks.has(path), false);

  // Simulate a brand-new reservation/marker created after retirement.
  released.length = 0;
  plugin.pendingFileDeleteAcks.add(path);
  hashes.set(path, "new-hash");
  opFile.receiveFileDeleteAck({ path }, plugin);
  assert.equal(plugin.pendingFileDeleteAcks.has(path), true, "new pending delete reservation must survive");
  assert.equal(hashes.get(path), "new-hash", "new marker hash must survive stale ACK");
  assert.equal(released.includes(path), false, "stale ACK must not release the newer delete slot");
});

test("1c: stale delete watchdog cannot release a newer owner's slot", async t => {
  const { plugin, hashes, released } = makeFileDeleteEnv(t);
  const path = "watch-stale.bin";
  hashes.set(path, "old-hash");
  await opFile.fileDelete(new TFile(path, "abc", 10), plugin, false);
  // Simulate a newer sender taking the slot after the old reservation was superseded.
  plugin.pendingFileDeleteAcks.delete(path);
  released.length = 0;
  await tick(50);
  assert.equal(released.includes(path), false, "stale watchdog must not release a slot it no longer owns");
  opFile.clearAllFileAckWatchdogs(plugin);
});

test("1d: late NoteDeleteAck after new note upload supersedes delete preserves upload slot/hash", async t => {
  const plugin = makePlugin([], { syncEnabled: true });
  const path = "del.md";
  const hashes = new Map([[path, "old-hash"]]);
  const released = [];
  const sent = [];
  plugin.liveAckTimeoutMs = 20;
  plugin.websocket.ws = { readyState: 1 };
  plugin.websocket.isAuth = true;
  plugin.websocket.SendMessage = async (action, data, before, after) => {
    if (before && before()) return false;
    sent.push({ action, data });
    after?.();
    return true;
  };
  plugin.fileHashManager.getPathHash = p => hashes.get(p) ?? null;
  plugin.fileHashManager.setFileHash = (p, hash) => { hashes.set(p, hash); };
  plugin.fileHashManager.removeFileHash = p => { hashes.delete(p); };
  plugin.fileHashManager.requiresVerification = () => false;
  plugin.concurrencyLimiter = {
    waitForSlot: async () => true,
    releaseSlot: key => released.push(key),
    clear: noop,
  };
  plugin.pendingNoteDeleteAcks = plugin.syncState.pendingNoteDeleteAcks ?? new Set();
  plugin.pendingNoteModifies = plugin.syncState.pendingNoteModifies ?? new Map();
  if (!plugin.syncState.pendingNoteSendSnapshots) plugin.syncState.pendingNoteSendSnapshots = new Map();
  t.after(() => { opNote.clearAllNoteAckWatchdogs(plugin); plugin.progressTracker.dispose(); });

  await opNote.noteDelete(new TFile(path, "bye", 10), plugin, false);
  assert.equal(plugin.pendingNoteDeleteAcks.has(path), true);
  assert.ok(sent.some(m => m.action === "NoteDelete" && m.data.path === path));

  // The note is recreated and edited: noteModify supersedes the delete reservation
  // and reuses/owns the path slot.
  const recreated = new TFile(path, "recreated content", 20);
  plugin.app.vault.getAllLoadedFiles().push(recreated);
  released.length = 0;
  await opNote.noteModify(recreated, plugin, false);
  assert.equal(plugin.pendingNoteDeleteAcks.has(path), false);
  assert.equal(plugin.syncState.pendingNoteSendSnapshots.has(path), true, "new upload owns the slot");
  assert.equal(sent.some(m => m.action === "NoteModify" && m.data.path === path), true);
  assert.equal(released.includes(path), false, "upload must keep the reused slot");

  hashes.set(path, "new-hash");
  released.length = 0;
  opNote.receiveNoteDeleteAck({ path }, plugin);
  assert.equal(released.includes(path), false, "stale NoteDeleteAck must not release the upload slot");
  assert.equal(hashes.get(path), "new-hash", "stale NoteDeleteAck must not delete the new hash");
  assert.equal(plugin.pendingNoteModifies.has(path), true);
  assert.equal(plugin.syncState.pendingNoteSendSnapshots.has(path), true);
});

// ---------------------------------------------------------------------------
// 2/3) Rename-conflict source registry: persistence, restart, pruning/isolation
// ---------------------------------------------------------------------------

test("2: rename-conflict source suppression clears on convergence, mirror drop and scope reset", async t => {
  // Convergence drop
  {
    const { env, incoming } = await makeRenameConflict(t);
    assert.equal(opNote.isPendingRenameConflictSource(env.plugin, "src.md"), true);
    const dst = env.files.get("dst.md");
    dst.content = incoming;
    dst.stat.size = incoming.length;
    await opNote.receiveNoteSyncModify({
      path: "dst.md", content: incoming, contentHash: helpers.hashContent(incoming), mtime: 60, ctime: 1,
    }, env.plugin);
    assert.equal(env.plugin.syncState.conflictedPaths.has("dst.md"), false);
    assert.equal(opNote.isPendingRenameConflictSource(env.plugin, "src.md"), false);
    const raw = env.storage.get("fns-rename-conflict-sources-v1");
    assert.ok(!raw || !raw.includes("src.md"), "resolved target must drop persisted source entry");
  }

  // Mirror finish drop
  {
    const content = "mirror content";
    const contentHash = helpers.hashContent(content);
    const env = makeEnv(t, [["dst.md", content, 10]], { conflicted: ["dst.md"] });
    env.plugin.settings.api = "http://sim.invalid";
    env.plugin.runApi = env.plugin.settings.api;
    env.plugin.api = {
      mirrorInventory: async kind => kind === "note"
        ? [{ path: "dst.md", kind: "note", revision: 10, size: content.length, contentHash }]
        : [],
      removeMirrorItem: async () => {},
    };
    env.plugin.syncState.activeSyncContext = "ctx";
    opNote.registerRenameConflictSource(env.plugin, "src.md", "dst.md");
    assert.equal(opNote.isPendingRenameConflictSource(env.plugin, "src.md"), true);
    const scanned = [{ path: "dst.md", contentHash, mtime: 10, size: content.length }];
    const plan = await mirrorMod.prepareMirror(env.plugin, "ctx", "push", scanned);
    await plan.finish();
    assert.equal(env.plugin.syncState.conflictedPaths.has("dst.md"), false);
    assert.equal(opNote.isPendingRenameConflictSource(env.plugin, "src.md"), false);
    const raw = env.storage.get("fns-rename-conflict-sources-v1");
    assert.ok(!raw || !raw.includes("src.md"));
  }

  // Reset/scope change + persisted conflict clear
  {
    const storage = new Map();
    const env = makeEnv(t, [["dst.md", "x", 10]], { storage, conflicted: ["dst.md"], scope: 42 });
    opNote.registerRenameConflictSource(env.plugin, "src.md", "dst.md");
    assert.equal(opNote.isPendingRenameConflictSource(env.plugin, "src.md"), true);
    // Simulate resetRemoteSyncState: new conflictScopeTime and cleared conflict lists.
    env.metadata.set("conflictScopeTime", 43);
    env.plugin.syncState.conflictedPaths.clear();
    env.plugin.localStorageManager.setConflictedPaths(env.plugin.syncState.conflictedPaths);
    assert.equal(opNote.isPendingRenameConflictSource(env.plugin, "src.md"), false);
    const raw = storage.get("fns-rename-conflict-sources-v1");
    assert.ok(!raw || !raw.includes("src.md"));
  }
});

test("3: rename-conflict source suppression survives restart and stays isolated by vault/scope", async t => {
  const storage = new Map();
  const { env, incoming } = await makeRenameConflict(t, { storage, vault: "v1", scope: 42 });
  assert.equal(opNote.isPendingRenameConflictSource(env.plugin, "src.md"), true);
  assert.match(env.storage.get("fns-rename-conflict-sources-v1") ?? "", /src\.md/);

  // Restarted plugin: in-memory registry empty, conflict persists, source quarantined.
  const restarted = makeEnv(t, [["dst.md", "local unsynced target content", 30]], {
    storage, conflicted: ["dst.md"], persistedConflicts: ["dst.md"], vault: "v1", scope: 42,
  });
  assert.equal(opNote.isPendingRenameConflictSource(restarted.plugin, "src.md"), true,
    "quarantined source stays suppressed after restart");

  // A user-recreated source is also preserved/suppressed until resolution, not deleted.
  const recreated = new TFile("src.md", "user recreated source", 40);
  restarted.files.set("src.md", recreated);
  assert.equal(opNote.isPendingRenameConflictSource(restarted.plugin, "src.md"), true);

  // Convergence clears suppression after restart without deleting the user's source.
  restarted.files.get("dst.md").content = incoming;
  restarted.files.get("dst.md").stat.size = incoming.length;
  await opNote.receiveNoteSyncModify({
    path: "dst.md", content: incoming, contentHash: helpers.hashContent(incoming), mtime: 70, ctime: 1,
  }, restarted.plugin);
  assert.equal(restarted.conflictedPaths.has("dst.md"), false);
  assert.equal(opNote.isPendingRenameConflictSource(restarted.plugin, "src.md"), false);
  assert.equal(restarted.files.get("src.md"), recreated, "recreated source must be preserved");
  const rawAfter = storage.get("fns-rename-conflict-sources-v1");
  assert.ok(!rawAfter || !rawAfter.includes("src.md"));

  // A different vault sharing stale persisted data must not suppress its own src.md.
  {
    const shared = new Map();
    const oldEnv = makeEnv(t, [["dst.md", "x", 10]], { storage: shared, conflicted: ["dst.md"], vault: "v1", scope: 42 });
    opNote.registerRenameConflictSource(oldEnv.plugin, "src.md", "dst.md");
    const newVault = makeEnv(t, [["dst.md", "x", 10], ["src.md", "new vault", 10]], {
      storage: shared, conflicted: ["dst.md"], vault: "v2", scope: 42,
    });
    assert.equal(opNote.isPendingRenameConflictSource(newVault.plugin, "src.md"), false);
    // Different conflict scope on the same vault is isolated as well.
    const scopeStorage = new Map();
    const oldScope = makeEnv(t, [["dst.md", "x", 10]], { storage: scopeStorage, conflicted: ["dst.md"], vault: "v1", scope: 42 });
    opNote.registerRenameConflictSource(oldScope.plugin, "src.md", "dst.md");
    const newScope = makeEnv(t, [["dst.md", "x", 10], ["src.md", "new scope", 10]], {
      storage: scopeStorage, conflicted: ["dst.md"], vault: "v1", scope: 43,
    });
    assert.equal(opNote.isPendingRenameConflictSource(newScope.plugin, "src.md"), false);
  }
});

// ---------------------------------------------------------------------------
// 4) Apply-line preserves mixed EOLs and maps remote line numbers correctly
// ---------------------------------------------------------------------------

const modalSource = readFileSync(new URL("../src/views/conflict-resolve-modal.ts", import.meta.url), "utf8");
const { outputText: modalOutput } = ts.transpileModule(
  modalSource.slice(modalSource.indexOf("export function computeDiffLines")),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
);
const {
  computeDiffLines,
  mapBaseLineToLocalInsertIndex, applyDiffLineToContent,
} = runInNewContext(modalOutput + "\nexports;", { window: { setTimeout }, performance, exports: {} });

test("4: apply-line preserves mixed CRLF/LF/lone-CR endings and remote insert position", () => {
  // Mixed EOL incl. lone CR: untouched lines keep exact endings, inserted line uses nearby EOL.
  const local = "a\r\nb\nc\rd";
  const remote = "a\r\nb\nREMOTE\nc\rd";
  const localDiff = computeDiffLines(local, local);
  const remoteDiff = computeDiffLines(local, remote);
  const add = remoteDiff.find(line => line.type === "add" && line.text === "REMOTE");
  assert.ok(add, "remote added line must be present");
  assert.equal(add.baseLineNumber, 2);
  assert.equal(applyDiffLineToContent(local, add, "remote", localDiff), "a\r\nb\nREMOTE\nc\rd");

  // Lone CR is a real line separator for diffing.
  const crDiff = computeDiffLines("x\ry", "x\rz");
  assert.ok(crDiff.some(line => line.type === "add" && line.text === "z"));
  assert.ok(crDiff.some(line => line.type === "delete" && line.text === "y"));

  // Remote insertion after base line 2 when local has two extra lines before B:
  // server lineNumber (3) would land in the wrong local position, base mapping is required.
  const base = "A\nB\nC\nD";
  const localShifted = "A\nL1\nL2\nB\nC_local\nD";
  const remoteHunk = "A\nB\nX\nC\nD";
  const shiftedLocalDiff = computeDiffLines(base, localShifted);
  const shiftedRemoteDiff = computeDiffLines(base, remoteHunk);
  const remoteAdd = shiftedRemoteDiff.find(line => line.type === "add" && line.text === "X");
  assert.ok(remoteAdd);
  assert.equal(remoteAdd.lineNumber, 3, "server line number differs from local index");
  assert.equal(remoteAdd.baseLineNumber, 2);
  assert.equal(mapBaseLineToLocalInsertIndex(2, shiftedLocalDiff), 4);
  assert.equal(
    applyDiffLineToContent(localShifted, remoteAdd, "remote", shiftedLocalDiff),
    "A\nL1\nL2\nB\nX\nC_local\nD"
  );

  // Local additions after a base line are kept before a remote insertion at that same boundary.
  const localAfterB = "A\nB\nL_after\nC";
  const remoteInsertsAfterB = "A\nB\nR_after\nC";
  const localAfterDiff = computeDiffLines("A\nB\nC", localAfterB);
  const remoteAfterDiff = computeDiffLines("A\nB\nC", remoteInsertsAfterB);
  const remoteAfterAdd = remoteAfterDiff.find(line => line.type === "add" && line.text === "R_after");
  assert.ok(remoteAfterAdd);
  assert.equal(
    applyDiffLineToContent(localAfterB, remoteAfterAdd, "remote", localAfterDiff),
    "A\nB\nL_after\nR_after\nC"
  );
});

// ---------------------------------------------------------------------------
// 5) SmartSync preserves dirty markers for pending rename-conflict sources
// ---------------------------------------------------------------------------

const smartSource = readFileSync(new URL("../src/lib/sync/smart_sync.ts", import.meta.url), "utf8");
const smartCode = ts.transpileModule(smartSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

function smartHarness(pendingSources = new Set()) {
  class TFileStub {
    constructor(path) {
      this.path = path;
      this.extension = path.split(".").pop();
      this.stat = { mtime: 1, size: 1 };
    }
  }
  const exports = {}, events = {}, document = { hidden: false };
  let clock = 0;
  const window = {
    setTimeout: (fn, ms) => { if (ms === 16) queueMicrotask(fn); return 1; },
    clearTimeout: noop, setInterval: () => 2,
  };
  runInNewContext(smartCode, {
    exports, window, document, activeDocument: document, Date: { now: () => clock },
    require: () => ({
      TFile: TFileStub,
      dumpError: noop,
      hashContent: String,
      hashContentAsync: async text => text,
      isPathExcluded: () => false,
      isLargeBinarySyncRisk: () => false,
      isPendingRenameConflictSource: (_plugin, path) => pendingSources.has(path),
    }),
  });
  const file = new TFileStub("src.md");
  const on = (e, fn) => { events[e] = fn; };
  const plugin = {
    app: {
      vault: { on, getFileByPath: path => path === file.path ? file : null, getAllLoadedFiles: () => [file] },
      workspace: { on },
      loadLocalStorage: () => null,
      saveLocalStorage: noop,
    },
    settings: { smartSync: true, backgroundAudit: true, changeSequence: false, vault: "v", syncEnabled: true },
    localStorageManager: { getMetadata: () => false },
    registerInterval: noop,
    registerEvent: noop,
    websocket: { isAuth: true, isRegister: true },
    fileHashManager: { isReady: () => true, getValidHash: () => "h", getPathHash: () => "h", getAllPaths: () => [file.path] },
    folderSnapshotManager: { isReady: () => true },
    fileDownloadSessions: new Map(),
    pendingNoteModifies: new Map(),
    pendingUploadHashes: new Map(),
    pendingNoteDeleteAcks: new Set(),
    pendingFileDeleteAcks: new Set(),
    syncState: { pendingFileSendSnapshots: new Map(), conflictedPaths: new Set() },
  };
  const s = new exports.SmartSync(plugin, noop);
  s.start();
  const warm = () => {
    assert.equal(s.begin("cold", true, true, false), null);
    s.finish("cold", true);
  };
  return { s, events, file, warm };
}

test("5: SmartSync finish keeps dirty marker for pending rename source until conflict clears", () => {
  const pending = new Set();
  const { s, events, file, warm } = smartHarness(pending);
  warm();

  events.modify(file);
  pending.add("src.md");
  assert.equal(s.begin("pending", true, true, false).length, 0,
    "pending rename-conflict source is skipped by begin");
  pending.delete("src.md"); // conflict resolved mid-round: deferred marker must still survive this round
  s.finish("pending", true);

  const candidates = s.begin("after-resolve", true, true, false);
  assert.deepEqual([...candidates], [file], "dirty source becomes actionable after conflict clears");
  s.finish("after-resolve", true);
  assert.equal(s.begin("settled", true, true, false).length, 0);
  s.finish("settled", true);

  // Also preserve while the conflict remains pending at finish time.
  events.modify(file);
  pending.add("src.md");
  assert.equal(s.begin("still-pending", true, true, false).length, 0);
  s.finish("still-pending", true);
  assert.equal(s.begin("still-pending-2", true, true, false).length, 0);
  s.finish("still-pending-2", true);
  pending.delete("src.md");
  assert.deepEqual([...s.begin("cleared", true, true, false)], [file]);
  s.finish("cleared", true);
});
