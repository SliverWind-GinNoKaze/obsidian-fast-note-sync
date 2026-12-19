import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

// The vault and transport are in-memory. Exercise the real session state, locks,
// progress accounting, hashing policy, scan, request builder, and ACK handlers.
class TFile {
  constructor(path, content = "a", mtime = 10) {
    this.path = path;
    this.content = content;
    this.extension = path.split(".").pop();
    this.stat = { size: content.length, mtime, ctime: 1 };
  }
}
class TFolder {}
const noop = () => {};
const hashes = text => "hash-" + text[0];
const modules = {
  obsidian: { TFile, TFolder, Plugin: class {}, Platform: {}, normalizePath: p => p },
  "../../i18n/lang": { $: k => k },
  "./sync_log_manager": { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: noop, addLog: noop }) } },
  "../utils/helpers": {
    dump: noop, dumpError: noop, logMemorySnapshot: noop, showSyncNotice: noop,
    getPluginDir: () => ".plugin", conflictDirectory: () => ".plugin/conflict-notes", getConfigSyncCustomDirs: () => [], generateUUID: () => "round",
    isPathExcluded: () => false, isFolderSyncPathExcluded: () => false, getSafeCtime: s => s.ctime,
    isLargeBinarySyncRisk: (size, p) => p.settings.binarySyncLimitEnabled !== false && size > (p.settings.attachmentSyncLimit ?? 50) * 1048576,
    hashContent: hashes, hashContentAsync: async text => hashes(text),
    hashFileAsync: async (app, path) => hashes(app.vault.getFileByPath(path).content),
    checkAndNotifyCaseConflict: () => false, ensureParentFolder: noop, sleep: noop,
  },
};
function load(file) {
  const source = fs.readFileSync(new URL("../src/" + file + ".ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports, console, require: id => modules[id] ?? {},
    window: { setInterval: () => 1, clearInterval: noop, setTimeout: () => 1, clearTimeout: noop },
  }, { filename: file });
  return exports;
}
const { SyncState } = load("lib/sync/sync_state");
const { LockManager } = load("lib/sync/lock_manager");
const { ConcurrencyLimiter } = load("lib/sync/concurrency_limiter");
const { FileHashManager } = load("lib/storage/file_hash_manager");
const { default: FastSync } = load("main");
const note = modules["./operator_note"] = load("lib/sync/operator_note");
const file = modules["./operator_file"] = load("lib/sync/operator_file");
modules["./websocket_action"] = load("lib/sync/websocket_action");
modules["../utils/helpers"].hashQueue = load("lib/utils/helpers").hashQueue;
const op = load("lib/sync/operator");

function setup(files = [], settings = {}) {
  const state = new SyncState();
  const meta = { lastFileSyncTime: 1, lastNoteSyncTime: 1 };
  const sent = [];
  const p = Object.assign(state, {
    syncState: state, sent, meta, settings: { syncEnabled: true, vault: "test", concurrencyControlEnabled: true, ...settings },
    app: { vault: {
      adapter: { exists: async () => false }, configDir: ".obsidian",
      getFileByPath: path => files.find(f => f.path === path) ?? null,
      getAllLoadedFiles: () => files, read: async f => f.content,
    } },
    fileHashManager: Object.assign(Object.create(FileHashManager.prototype), {
      hashMap: new Map(), syncHashMap: new Map(), scheduleSave: noop, saveHashMapOnlyToStorage: noop, flush: noop,
    }),
    folderSnapshotManager: { isReady: () => true, getAllPaths: () => [], setFolderMtimes: noop },
    websocket: { isAuth: true, SendMessage: async (action, data, before, after) => {
      sent.push({ action, data });
      after?.();
      return true;
    } },
    menuManager: { ribbonIconStatus: true }, lockManager: new LockManager(),
    progressTracker: new Proxy({}, { get: () => noop }),
    localStorageManager: { getMetadata: k => meta[k] ?? 0, setMetadata: (k, v) => meta[k] = v, savePending: noop },
    resetSyncTasks: () => state.resetSession(), updateStatusBar: noop, syncPageStateMap: new Map(),
    isIgnoredFile: () => false, addIgnoredFile: noop, removeIgnoredFile: noop,
    recordSyncCompleted: FastSync.prototype.recordSyncCompleted,
  });
  p.concurrencyLimiter = new ConcurrencyLimiter(p);
  return p;
}

// Read-only takes precedence over offline deletion. Missing entries remain recoverable.
{
  const p = setup([], { readonlySyncEnabled: true, offlineDeleteSyncEnabled: true });
  p.fileHashManager.setFileHash("old.md", "hash-a");
  p.fileHashManager.setFileHash("old.pdf", "hash-b");
  p.folderSnapshotManager.getAllPaths = () => ["old-folder"];
  await op.handleSync(p, true);
  const data = Object.fromEntries(p.sent.map(m => [m.action, m.data]));
  assert.equal(data.NoteSync.delNotes, undefined);
  assert.equal(data.FileSync.delFiles, undefined);
  assert.equal(data.FolderSync.delFolders, undefined);
  assert.equal(data.NoteSync.missingNotes[0].path, "old.md");
  assert.equal(data.FileSync.missingFiles[0].path, "old.pdf");
  assert.equal(data.FolderSync.missingFolders[0].path, "old-folder");
  p.settings.configSyncEnabled = true;
  const deletion = [{ path: "old" }];
  await op.handleRequestSend(p, "auto",
    { notes: [], delNotes: deletion, missingNotes: [] },
    { files: [], delFiles: deletion, missingFiles: [] },
    { configs: [], delConfigs: deletion, missingConfigs: [] },
    { folders: [{ path: "local-only" }], delFolders: deletion, missingFolders: [] });
  assert.equal(p.sent.at(-4).data.folders.length, 0);
  assert.equal(p.sent.at(-1).data.delSettings, undefined);
}

// Repeated edits (including equal size and mtime) cannot pass the first ACK.
for (const [path, change, ack] of [
  ["a.md", note.noteModify, note.receiveNoteModifyAck],
  ["a.bin", file.fileModify, file.receiveFileUploadAck],
]) {
  const f = new TFile(path);
  const p = setup([f]);
  await change(f, p, true);
  f.content = "b";
  await change(f, p, true);
  assert.equal(p.sent.length, 1);
  p.resetSession();
  ack({ path, lastTime: 30 }, p);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.fileHashManager.getPathHash(path), "hash-a");
  assert.equal(p.fileHashManager.getValidHash(path, 10, 1), null);
  assert.equal(p.sent.length, 2);
  assert.equal(p.sent[1].data.contentHash, "hash-b");
  assert.equal(p.sent[1].data.baseHash, "hash-a");
  ack({ path, lastTime: 40 }, p);
  assert.equal(p.fileHashManager.getValidHash(path, 10, 1), "hash-b");
  assert.equal(p.meta.lastNoteSyncTime, 1);
  assert.equal(p.meta.lastFileSyncTime, 1);
}

// A rejected final chunk can arrive after the sender has already returned.
{
  const p = setup();
  p.activeSyncContext = "round";
  p.pendingFileSendSnapshots.set("a.bin", { sessionId: "latest", hash: "h", context: "round" });
  p.pendingFilePushPaths.add("a.bin");
  p.pendingFilePushPageIndex.set("a.bin", 0);
  await p.concurrencyLimiter.waitForSlot("a.bin");
  file.receiveFileUploadSessionNotFound("older", p);
  assert.equal(p.pendingFileSendSnapshots.size, 1);
  file.receiveFileUploadSessionNotFound("latest", p);
  assert.equal(p.pendingFileSendSnapshots.size, 0);
  assert.equal(p.fileSyncTasks.failed, 1);
  assert.equal(p.fileSyncTasks.completed, 1);
  assert.equal(p.concurrencyLimiter.activeKeys.size, 0);
}

// Neither a late live broadcast nor a successful sibling can mask a failed page item.
{
  const p = setup();
  p.activeSyncContext = "round";
  p.app.vault.create = async path => { if (path === "fail.md") throw Error("Disk full"); };
  await note.receiveNoteSyncDelete({ path: "live.md", lastTime: 35 }, p);
  assert.equal(p.noteSyncTasks.completed, 0);
  for (const [path, lastTime] of [["fail.md", 11], ["success.md", 21]]) {
    await note.receiveNoteSyncModify({ path, content: "a", contentHash: "hash-a", lastTime, context: "round", pageIndex: 0 }, p);
  }
  assert.equal(p.noteSyncTasks.completed, 2);
  assert.equal(p.noteSyncTasks.failed, 1);
  assert.equal(p.meta.lastNoteSyncTime, 1);
  await op.receiveOperators.get("NoteSyncEnd")({ context: "round", lastTime: 50 }, p);
  assert.equal(p.pendingSyncEndTimestamps.note, 50);
  assert.equal(p.meta.lastNoteSyncTime, 1);
}

// Live and inventory paths agree on Markdown casing and size limits.
{
  const largeNote = new TFile("a.md", "a".repeat(1048577));
  const largeFile = new TFile("a.bin", largeNote.content);
  const upper = new TFile("UPPER.MD");
  const p = setup([largeNote, largeFile, upper], {
    binarySyncLimitEnabled: false, attachmentSyncLimit: 1, noteSyncLimit: 1,
  });
  await op.handleSync(p, false);
  const data = Object.fromEntries(p.sent.map(m => [m.action, m.data]));
  assert.equal(data.FileSync.files.length, 1);
  assert.equal(data.FileSync.files[0].path, largeFile.path);
  assert.equal(data.NoteSync.notes.length, 1);
  assert.equal(data.NoteSync.notes[0].path, upper.path);
  await note.noteModify(largeNote, p, true);
  assert.equal(p.sent.length, 3);
}

console.log("Read-only, ACK ownership, checkpoints, and scan policy passed");

// During recovery, even a stale cache with matching size and mtime must
// not let a remote update overwrite a local edit or erase a local file.
{
  const p = setup([new TFile("note.md","b"),new TFile("delete.md","b"),new TFile("asset.bin","b")]);
  p.localStorageManager.setConflictedPaths = noop;
  p.statusBarManager = {updateConflictBadge:noop};
  let writes=0;
  modules["../utils/helpers"].vaultDelete=async()=>{writes++;};
  p.app.vault.modify=async()=>{writes++;};
  p.fileHashManager.requiresVerification=()=>true;
  p.fileHashManager.setLocalHashCache("note.md","hash-a",10,1);
  await note.receiveNoteSyncModify({path:"note.md",content:"a",contentHash:"hash-a"},p);
  assert.ok(p.conflictedPaths.has("note.md"));
  await note.receiveNoteSyncDelete({path:"delete.md"},p);
  assert.ok(p.conflictedPaths.has("delete.md"));
  await file.receiveFileSyncDelete({path:"asset.bin"},p);
  assert.equal(p.fileSyncTasks.failed,1);
  assert.equal(writes,0);
}
{
  const p=setup([],{offlineDeleteSyncEnabled:true});
  p.fileHashManager.setFileHash("gone.md","hash-a");
  p.fileHashManager.requiresVerification=()=>true;
  await op.handleSync(p,true);
  const request=p.sent.find(m=>m.action==="NoteSync").data;
  assert.equal(request.delNotes?.length??0,0);
  assert.equal(request.missingNotes[0].path,"gone.md");
}

{
  const p=setup([new TFile("unverified.bin")]);
  p.fileHashManager.requiresVerification=()=>true;
  p.concurrencyLimiter.waitForDownload=async()=>assert.fail("must guard before occupying a download slot");
  await file.receiveFileSyncUpdate({path:"unverified.bin",size:4096,contentHash:"remote"},p);
  assert.equal(p.fileSyncTasks.failed,1);
  assert.equal(p.sent.length,0);
}
