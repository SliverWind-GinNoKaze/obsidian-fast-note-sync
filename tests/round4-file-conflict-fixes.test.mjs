import { runInNewContext } from "node:vm";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { TFile, helpers, loadModule, moduleStubs, makePlugin, noop } from "./simulation-fixture.mjs";

const tick = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Shared note/conflict loader with a working vault.delete implementation
// ---------------------------------------------------------------------------

const workingHelpers = {
  ...helpers,
  vaultDelete: async (vault, file) => vault.delete(file),
};

const opNote = loadModule("src/lib/sync/operator_note.ts", id =>
  id === "../utils/helpers" ? workingHelpers : moduleStubs[id] ?? {});
const opFile = loadModule("src/lib/sync/operator_file.ts", id => moduleStubs[id] ?? {});
const conflictRes = loadModule("src/lib/ui/conflict_resolution.ts", id => {
  if (id === "../utils/helpers") return workingHelpers;
  if (id === "../sync/operator_note") return opNote;
  return moduleStubs[id] ?? {};
});

function makeConflictPlugin(t, entries = [], opts = {}) {
  const files = new Map(entries.map(([path, content, mtime]) =>
    [path, new TFile(path, content, mtime ?? 10)]));
  const backups = new Map();
  const hashes = new Map(Object.entries(opts.hashes ?? {}));
  const sent = [];
  const released = [];
  const metadata = new Map([["conflictScopeTime", opts.scope ?? 42]]);
  const lastSyncMtime = new Map(Object.entries(opts.lastSyncMtime ?? {}));
  const lastSyncPathDeleted = new Set();
  const pendingNoteModifies = new Map();
  const pendingNoteDeleteAcks = new Set();
  const pendingFileDeleteAcks = new Set();
  const conflictedPaths = new Set();
  const pendingNoteSendSnapshots = new Map();
  const pendingFileSendSnapshots = new Map();
  const ignored = new Set();

  const vault = {
    configDir: ".obsidian",
    getFileByPath: path => files.get(path) ?? null,
    getAbstractFileByPath: path => files.get(path) ?? null,
    getFiles: () => [...files.values()],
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
    settings: {
      syncEnabled: true,
      readonlySyncEnabled: false,
      vault: "v1",
      api: "http://sim.invalid",
      apiToken: "tok",
      syncExcludeFolders: "",
      syncExcludeExtensions: "",
      syncExcludeWhitelist: "",
      offlineSyncStrategy: "",
      noteSyncLimit: 20,
      conflictWindowSeconds: 30,
    },
    manifest: { id: "fast-note-sync", dir: ".obsidian/plugins/fast-note-sync" },
    app: { vault },
    syncState,
    localStorageManager: {
      getMetadata: key => metadata.get(key) ?? 0,
      setMetadata: (key, value) => metadata.set(key, value),
      savePending: noop,
      setConflictedPaths: noop,
      getConflictedPaths: () => [],
    },
    fileHashManager: {
      getPathHash: path => hashes.get(path) ?? null,
      setFileHash: (path, hash) => { hashes.set(path, hash); },
      removeFileHash: path => { hashes.delete(path); },
      requiresVerification: () => false,
      getValidHash: () => null,
      getConfirmedDigest: () => undefined,
    },
    lastSyncMtime,
    lastSyncPathDeleted,
    lastSyncPathRenamed: new Set(),
    pendingNoteModifies,
    pendingNoteDeleteAcks,
    pendingFileDeleteAcks,
    smartSync: {
      holdRepair: () => false,
      retryTransfer: noop,
      ackStructural: noop,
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
      releaseSlot: key => released.push(key),
      clear: noop,
    },
    websocket: {
      ws: { readyState: 1 },
      isAuth: true,
      isConnected: () => true,
      SendMessage: async (action, data, before, after) => {
        if (before && before()) return false;
        sent.push({ action, data });
        after?.();
        return true;
      },
    },
    noteSyncTasks: { failed: 0 },
    recordSyncCompleted: noop,
  };
  t.after(() => {});
  return { plugin, files, backups, hashes, sent, released, metadata, pendingNoteDeleteAcks, pendingFileDeleteAcks, lastSyncMtime };
}

// ---------------------------------------------------------------------------
// 1) Remote-delete conflict: explicit resolution intent only deletes remotely
// ---------------------------------------------------------------------------

async function makeEmptyLocalDeleteConflict(t) {
  const env = makeConflictPlugin(t, [["del.md", "", 20]], {
    hashes: { "del.md": helpers.hashContent("old server") },
  });
  await opNote.receiveNoteSyncDelete({ path: "del.md", mtime: 50 }, env.plugin);
  assert.equal(env.plugin.syncState.conflictedPaths.has("del.md"), true);
  const data = await conflictRes.loadConflictData(env.plugin, "del.md");
  assert.equal(data.localContent, "");
  assert.equal(data.serverContent, "");
  assert.equal(data.remoteDeleted, true);
  return { env, data };
}

test("1: remote-delete conflict with empty local note uploads NoteModify on local intent and deletes only on explicit remote intent", async t => {
  // Local choice (even though localContent === serverContent === "") must upload, never delete.
  {
    const { env, data } = await makeEmptyLocalDeleteConflict(t);
    env.sent.length = 0;
    assert.equal(await conflictRes.resolveConflictWithContent(env.plugin, data, data.localContent, { intent: "local" }), "sent");
    assert.equal(env.files.has("del.md"), true, "local empty note must not be deleted");
    assert.equal(env.sent.some(m => m.action === "NoteModify" && m.data.path === "del.md" && m.data.content === ""), true);
    assert.equal(env.sent.some(m => m.action === "NoteDelete"), false);
    opNote.receiveNoteModifyAck({ path: "del.md" }, env.plugin);
    assert.equal(env.plugin.syncState.conflictedPaths.has("del.md"), false);
  }

  // Default call without explicit intent preserves the same non-delete behavior.
  {
    const { env, data } = await makeEmptyLocalDeleteConflict(t);
    env.sent.length = 0;
    assert.equal(await conflictRes.resolveConflictWithContent(env.plugin, data, ""), "sent");
    assert.equal(env.files.has("del.md"), true);
    assert.equal(env.sent.some(m => m.action === "NoteModify" && m.data.content === ""), true);
  }

  // Batch intent helper: local keeps the local side; remote selects delete.
  {
    const { data } = await makeEmptyLocalDeleteConflict(t);
    const localChoice = conflictRes.pickConflictChoice("local", data);
    assert.equal(localChoice.content, "");
    assert.equal(localChoice.intent, "local");
    const remoteChoice = conflictRes.pickConflictChoice("remote", data);
    assert.equal(remoteChoice.content, "");
    assert.equal(remoteChoice.intent, "remote");
    const asymmetric = { ...data, localContent: "abc", serverContent: "" };
    const largerChoice = conflictRes.pickConflictChoice("larger", asymmetric);
    assert.equal(largerChoice.content, "abc");
    assert.equal(largerChoice.intent, "local");
    const smallerChoice = conflictRes.pickConflictChoice("smaller", asymmetric);
    assert.equal(smallerChoice.content, "");
    assert.equal(smallerChoice.intent, "remote");
  }

  // Explicit remote choice deletes locally and never sends NoteModify.
  {
    const { env, data } = await makeEmptyLocalDeleteConflict(t);
    env.sent.length = 0;
    assert.equal(await conflictRes.resolveConflictWithContent(env.plugin, data, data.serverContent, { intent: "remote" }), "sent");
    assert.equal(env.files.has("del.md"), false, "explicit remote choice must delete local copy");
    assert.equal(env.sent.some(m => m.action === "NoteModify"), false);
    assert.equal(env.plugin.syncState.conflictedPaths.has("del.md"), false);
  }

  // Explicit accept-remote-delete modal action also deletes.
  {
    const { env, data } = await makeEmptyLocalDeleteConflict(t);
    env.sent.length = 0;
    assert.equal(await conflictRes.resolveConflictWithContent(env.plugin, data, data.serverContent, { acceptRemoteDelete: true }), "sent");
    assert.equal(env.files.has("del.md"), false);
    assert.equal(env.sent.some(m => m.action === "NoteModify"), false);
  }
});

// ---------------------------------------------------------------------------
// 2) Rename conflict: quarantine stale source + server ghost cleanup after ACK
// ---------------------------------------------------------------------------

async function makeRenameConflict(t) {
  const incoming = "incoming renamed content";
  const env = makeConflictPlugin(t, [
    ["src.md", incoming, 25],
    ["dst.md", "local unsynced target content", 30],
  ], {
    hashes: {
      "src.md": helpers.hashContent(incoming),
      "dst.md": helpers.hashContent("old target"),
    },
    lastSyncMtime: { "src.md": 25 },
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

test("2: rename conflict quarantines stale source against pending scans/uploads and explicitly deletes server ghost after ACK", async t => {
  const { env, incoming } = await makeRenameConflict(t);
  const { plugin, files, backups, hashes, sent } = env;

  // Durable conflict snapshot stores the source content, then local stale source is quarantined.
  const remoteBackup = [...backups.entries()].find(([key]) => key.endsWith(".remote.md"));
  assert.ok(remoteBackup, "remote conflict snapshot must exist");
  assert.equal(remoteBackup[1], incoming);
  assert.equal(files.has("src.md"), false, "stale source must not remain scannable while conflict is pending");
  assert.equal(hashes.has("src.md"), false, "stale source hash baseline must be cleared");
  assert.equal(env.lastSyncMtime.has("src.md"), false);
  assert.equal(opNote.isPendingRenameConflictSource(plugin, "src.md"), true);

  // Even a recreated/legacy source path must not upload through live or NeedPush paths while pending.
  const recreated = new TFile("src.md", incoming, 25);
  files.set("src.md", recreated);
  sent.length = 0;
  await opNote.noteModify(recreated, plugin);
  await opNote.receiveNoteUpload({ path: "src.md" }, plugin);
  assert.equal(sent.some(m => m.action === "NoteModify" && m.data.path === "src.md"), false);
  files.delete("src.md");

  // Resolve and ACK newPath: stale source suppression lifts and an explicit NoteDelete cleans any server ghost.
  const data = await conflictRes.loadConflictData(plugin, "dst.md");
  assert.equal(data.oldPath, "src.md");
  sent.length = 0;
  assert.equal(await conflictRes.resolveConflictWithContent(plugin, data, data.localContent, { intent: "local" }), "sent");
  assert.equal(sent.some(m => m.action === "NoteModify" && m.data.path === "dst.md"), true);
  opNote.receiveNoteModifyAck({ path: "dst.md" }, plugin);
  await tick(30);
  assert.equal(plugin.syncState.conflictedPaths.has("dst.md"), false);
  assert.equal(sent.some(m => m.action === "NoteDelete" && m.data.path === "src.md"), true, "server ghost source must be explicitly deleted");
  assert.equal(opNote.isPendingRenameConflictSource(plugin, "src.md"), false);
  assert.equal(plugin.pendingNoteDeleteAcks.has("src.md"), true);
  opNote.receiveNoteDeleteAck({ path: "src.md" }, plugin);
  assert.equal(plugin.pendingNoteDeleteAcks.has("src.md"), false);
  assert.equal(hashes.has("src.md"), false);
});

test("2b: rename conflict cleanup preserves a user-edited/recreated source file and does not delete it on server", async t => {
  const { env } = await makeRenameConflict(t);
  const { plugin, files, sent } = env;
  const userSource = new TFile("src.md", "user edited source after conflict", 40);
  files.set("src.md", userSource);
  const data = await conflictRes.loadConflictData(plugin, "dst.md");
  sent.length = 0;
  assert.equal(await conflictRes.resolveConflictWithContent(plugin, data, data.localContent, { intent: "local" }), "sent");
  opNote.receiveNoteModifyAck({ path: "dst.md" }, plugin);
  await tick(30);
  assert.equal(files.get("src.md"), userSource, "user-edited source must be preserved");
  assert.equal(sent.some(m => m.action === "NoteDelete" && m.data.path === "src.md"), false);
  assert.equal(opNote.isPendingRenameConflictSource(plugin, "src.md"), false);
});

// ---------------------------------------------------------------------------
// 3) Block editor mixed EOL preservation
// ---------------------------------------------------------------------------

const modalSource = readFileSync(new URL("../src/views/conflict-resolve-modal.ts", import.meta.url), "utf8");
const { outputText: modalOutput } = ts.transpileModule(
  modalSource.slice(modalSource.indexOf("export function needsBlocks")),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
);
const { ConflictBlocks, restoreLineEndings } = runInNewContext(modalOutput + "\nexports;", { window: { setTimeout }, performance, exports: {} });

test("3: block editor preserves mixed CRLF/LF endings in untouched lines", async () => {
  // Direct mapping checks: untouched lines keep exact EOL while edited lines inherit their original EOL.
  const original = "a\r\nb\nc\r\nd\ne\r\nf";
  const edited = "A\nb\nc\nD\ne\nF";
  assert.equal(restoreLineEndings(original, edited), "A\r\nb\nc\r\nD\ne\r\nF");
  const inserted = "a\nX\nb\nc";
  assert.equal(restoreLineEndings("a\r\nb\nc", inserted), "a\r\nX\r\nb\nc");

  // Build a real mixed-EOL block part through ConflictBlocks and simulate CodeMirror LF normalization on edit.
  const separator = "MARKER_UNIQUE";
  const lines = [];
  for (let i = 0; i < 300; i++) {
    lines.push(`${i === 150 ? separator : `line ${i}`}${i % 2 === 0 ? "\r\n" : "\n"}`);
  }
  const local = lines.join("");
  const remote = local.replace(separator, "REMOTE_VALUE");
  const blocks = await ConflictBlocks.create(local, remote);
  assert.ok(blocks.changes.length >= 1);
  blocks.index = blocks.changes[0];
  const block = blocks.value;
  assert.ok(block.includes(separator));
  assert.ok(block.includes("\r\n") && block.includes("\n"), "test block must contain mixed EOLs");
  const editorText = block.replace(/\r\n|\r/g, "\n").replace(separator, "EDITED_VALUE");
  blocks.applyEditorValue(editorText);
  assert.equal(blocks.join(), local.replace(separator, "EDITED_VALUE"));
});

// ---------------------------------------------------------------------------
// 4) FileSyncUpdate skipped paths preserve pending delete reservations
// ---------------------------------------------------------------------------

function makeFileUpdatePlugin(t, files = []) {
  const plugin = makePlugin(files, {
    syncEnabled: true,
    cloudPreviewEnabled: false,
    cloudPreviewTypeRestricted: false,
    binarySyncLimitEnabled: false,
  });
  t.after(() => plugin.progressTracker.dispose());
  const hashes = new Map();
  const released = [];
  const completed = [];
  const retries = [];
  plugin.pendingFileDeleteAcks = plugin.syncState.pendingFileDeleteAcks ?? new Set();
  plugin.pendingUploadHashes = plugin.pendingUploadHashes ?? new Map();
  plugin.lastSyncMtime = new Map();
  plugin.lastSyncPathDeleted = new Set();
  plugin.websocket.isConnected = () => true;
  plugin.websocket.isAuth = true;
  plugin.websocket.ws = { readyState: 1 };
  plugin.fileHashManager.getPathHash = path => hashes.get(path) ?? null;
  plugin.fileHashManager.setFileHash = (path, hash) => { hashes.set(path, hash); };
  plugin.fileHashManager.removeFileHash = path => { hashes.delete(path); };
  plugin.fileHashManager.requiresVerification = () => false;
  plugin.smartSync = {
    holdRepair: () => false,
    retryTransfer: path => retries.push(path),
    ackStructural: path => retries.push("ack:" + path),
    checkpointDownloads: noop,
  };
  plugin.concurrencyLimiter = {
    waitForDownload: async () => true,
    waitForSlot: async () => true,
    releaseSlot: key => released.push(key),
    clear: noop,
  };
  plugin.recordSyncCompleted = (kind, pageIndex, context) => completed.push({ kind, pageIndex, context });
  plugin.saveSettings = async () => {};
  return { plugin, hashes, released, completed, retries };
}

test("4: skipped FileSyncUpdate preserves pending delete + progress; valid update retires reservation with slot/hash cleanup", async t => {
  const { plugin, hashes, released, completed, retries } = makeFileUpdatePlugin(t);

  plugin.settings.syncExcludeFolders = "skip";
  plugin.pendingFileDeleteAcks.add("skip/a.bin");
  hashes.set("skip/a.bin", "old-hash");
  await opFile.receiveFileSyncUpdate({ path: "skip/a.bin", pageIndex: 7, context: "" }, plugin);
  assert.equal(plugin.pendingFileDeleteAcks.has("skip/a.bin"), true, "excluded update must preserve pending delete");
  assert.equal(completed.at(-1).pageIndex, 7, "excluded skip still reports progress");

  plugin.settings.binarySyncLimitEnabled = true;
  plugin.settings.attachmentSyncLimit = 1;
  plugin.pendingFileDeleteAcks.add("big.bin");
  hashes.set("big.bin", "old-hash");
  await opFile.receiveFileSyncUpdate({ path: "big.bin", size: 2 * 1024 * 1024, pageIndex: 8 }, plugin);
  assert.equal(plugin.pendingFileDeleteAcks.has("big.bin"), true, "large-file skip must preserve pending delete");
  assert.equal(completed.at(-1).pageIndex, 8);

  plugin.settings.binarySyncLimitEnabled = false;
  plugin.settings.cloudPreviewEnabled = true;
  plugin.settings.cloudPreviewTypeRestricted = false;
  plugin.pendingFileDeleteAcks.add("cloud.bin");
  hashes.set("cloud.bin", "old-hash");
  await opFile.receiveFileSyncUpdate({ path: "cloud.bin", size: 10, pageIndex: 9 }, plugin);
  assert.equal(plugin.pendingFileDeleteAcks.has("cloud.bin"), true, "cloud-preview skip must preserve pending delete");
  assert.equal(completed.at(-1).pageIndex, 9);

  plugin.settings.cloudPreviewEnabled = false;
  const unverifiedFile = new TFile("verify.bin", "abc", 100);
  plugin.app.vault.getFileByPath = path => path === "verify.bin" ? unverifiedFile : null;
  plugin.fileHashManager.requiresVerification = path => path === "verify.bin";
  plugin.pendingFileDeleteAcks.add("verify.bin");
  hashes.set("verify.bin", "old-hash");
  await opFile.receiveFileSyncUpdate({ path: "verify.bin", size: 3, contentHash: "remote", pageIndex: 10 }, plugin);
  assert.equal(plugin.pendingFileDeleteAcks.has("verify.bin"), true, "verification skip must preserve pending delete");
  assert.equal(completed.at(-1).pageIndex, 10);
  assert.equal(retries.includes("verify.bin"), true);

  // Stale context must not mutate delete reservation either.
  plugin.pendingFileDeleteAcks.add("stale.bin");
  hashes.set("stale.bin", "old-hash");
  await opFile.receiveFileSyncUpdate({ path: "stale.bin", size: 3, context: "old-context" }, plugin);
  assert.equal(plugin.pendingFileDeleteAcks.has("stale.bin"), true);

  // A real update supersedes a delete reservation and performs the cleanup ACK/watchdog would have done.
  plugin.app.vault.getFileByPath = () => null;
  plugin.pendingFileDeleteAcks.add("valid.bin");
  hashes.set("valid.bin", "old-hash");
  plugin.sent.length = 0;
  released.length = 0;
  await opFile.receiveFileSyncUpdate({
    path: "valid.bin", pathHash: "h", size: 3, contentHash: "new-hash", pageIndex: 11,
  }, plugin);
  assert.equal(plugin.pendingFileDeleteAcks.has("valid.bin"), false, "valid update must retire pending delete");
  assert.equal(hashes.has("valid.bin"), false, "superseded delete must clear stale hash baseline");
  assert.equal(released.includes("valid.bin"), true, "superseded delete must release its reservation slot");
  assert.equal(plugin.sent.some(m => m.action === "FileChunkDownload"), true);
  opFile.resetFileDownloadSessions(plugin, false);
});

test("4b: pending delete watchdog still cleans slot after a skipped FileSyncUpdate", async t => {
  const { plugin, hashes, released, retries } = makeFileUpdatePlugin(t);
  plugin.liveAckTimeoutMs = 25;
  hashes.set("watch.bin", "old-hash");
  plugin.recordSyncCompleted = noop;
  await opFile.fileDelete(new TFile("watch.bin", "abc", 10), plugin, false);
  assert.equal(plugin.pendingFileDeleteAcks.has("watch.bin"), true);

  // Skip the update via cloud preview; reservation must survive so the watchdog can clean it.
  plugin.settings.cloudPreviewEnabled = true;
  plugin.settings.cloudPreviewTypeRestricted = false;
  await opFile.receiveFileSyncUpdate({ path: "watch.bin", size: 3, contentHash: "new" }, plugin);
  assert.equal(plugin.pendingFileDeleteAcks.has("watch.bin"), true);
  await tick(70);
  assert.equal(plugin.pendingFileDeleteAcks.has("watch.bin"), false, "watchdog must still clear preserved pending delete");
  assert.equal(released.includes("watch.bin"), true, "watchdog must release delete reservation slot");
  assert.equal(retries.includes("watch.bin"), true);
});
