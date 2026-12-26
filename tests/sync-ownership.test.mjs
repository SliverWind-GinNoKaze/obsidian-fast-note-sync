import { waveModules } from "./wave-fixture.mjs";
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
  ...waveModules,
  "./sync_log_manager": { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: noop, addLog: noop }) } },
  "../utils/helpers": {
    dump: noop, dumpError: noop, logMemorySnapshot: noop, showSyncNotice: noop,
    getPluginDir: () => ".plugin", conflictDirectory: () => ".plugin/conflict-notes", conflictBackupStem: path => path.replace(/[\/]/g, "_"), ensureConflictDirectory: noop, getConfigSyncCustomDirs: () => [], generateUUID: () => "round",
    isPathExcluded: () => false, isFolderSyncPathExcluded: () => false, getSafeCtime: s => s.ctime,
    isLargeBinarySyncRisk: (size, p) => p.settings.binarySyncLimitEnabled !== false && size > (p.settings.attachmentSyncLimit ?? 50) * 1048576,
    hashContent: hashes, hashContentAsync: async text => hashes(text),
    hashFileAsync: async (app, path) => hashes(app.vault.getFileByPath(path).content),
    hashFileWithSize: async (app, path) => { const content = app.vault.getFileByPath(path).content; return { hash: hashes(content), size: content.length }; },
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
    exports, console, performance, TextEncoder, require: id => modules[id] ?? {},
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
const { hashQueue, fullContentDigest, COMPLETE_SAMPLE_LIMIT, trashVaultItem } = load("lib/utils/helpers");
Object.assign(modules["../utils/helpers"], { hashQueue, fullContentDigest, COMPLETE_SAMPLE_LIMIT, trashVaultItem });
const op = load("lib/sync/operator");

function setup(files = [], settings = {}) {
  const state = new SyncState();
  const meta = { lastFileSyncTime: 1, lastNoteSyncTime: 1 };
  const sent = [];
  const p = Object.assign(state, {
    syncState: state, sent, meta, settings: { syncEnabled: true, vault: "test", concurrencyControlEnabled: true, ...settings },
    app: { vault: {
      adapter: { exists: async () => false, stat: async path => { const f = files.find(f => f.path === path); return f ? {type:"file",...f.stat} : null; }, write: async () => {}, mkdir: async () => {}, read: async () => null }, configDir: ".obsidian",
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

// A burst must leave room for the editor without changing same-path ownership.
{
  const files = Array.from({length: 12}, (_, i) => new TFile(i + ".md"));
  const p = setup(files);
  p.app.workspace = {getActiveFile: () => files.at(-1)};
  const requests = [];
  p.concurrencyLimiter.waitForSlot = async (...args) => {requests.push(args);return false;};
  await Promise.all(files.map(f => note.noteModify(f,p,true)));
  assert.equal(requests.find(r=>r[0]==="10.md")[4], true);
  assert.equal(requests.find(r=>r[0]==="11.md")[2], 30);
  assert.equal(requests.find(r=>r[0]==="0.md")[2], 20);
}

// TFile is stale during external writes. Never send a check pairing a newer
// hash with the size of an empty placeholder or an intermediate version.
{
  const f = new TFile("growing.bin", "");
  const p = setup([f]);
  let reads = 0;
  p.app.vault.adapter.stat = async () => {
    f.content = ++reads === 1 ? "a" : "bbbb";
    return {type:"file",size:f.content.length,mtime:f.content.length,ctime:1};
  };
  await file.fileModify(f,p,true);
  assert.equal(reads,4);
  assert.equal(p.sent.length,1);
  assert.equal(p.sent[0].data.size,4);
  assert.equal(p.sent[0].data.contentHash,"hash-b");
}
{
  const f = new TFile("unstable.bin");
  const p = setup([f]);
  let reads = 0;
  p.app.vault.adapter.stat = async () => ({type:"file",size:++reads,mtime:1,ctime:1});
  const retries = [];
  p.smartSync = {retryTransfer:path=>retries.push(path)};
  await file.fileModify(f,p,true);
  assert.deepEqual(retries,[f.path]);
  assert.equal(p.sent.length,0);
  assert.equal(p.concurrencyLimiter.activeKeys.size,0);
}

// A failed read or send cannot leak an early reservation or leave a false ACK owner.
for (const phase of ["read","send"]) {
  const f = new TFile("failure.md");
  const p = setup([f]);
  const fail = async () => { throw Error("interrupted"); };
  if (phase === "read") p.app.vault.read = fail;
  else p.websocket.SendMessage = fail;
  await assert.rejects(note.noteModify(f,p,true),/interrupted/);
  assert.equal(p.concurrencyLimiter.activeKeys.size,0);
  assert.equal(p.pendingNoteSendSnapshots.size,0);
}

// Waiting notes read the latest bytes, and a removed path does not consume a slot.
for (const removed of [true,false]) {
  const f = new TFile("queued.md");
  const files = [f];
  const p = setup(files,{maxConcurrentUploads:1});
  await p.concurrencyLimiter.waitForSlot("busy");
  let reads = 0;
  p.app.vault.read = async file => {reads++;return file.content;};
  const task = note.noteModify(f,p,true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(reads,0);
  if (removed) files.pop();
  else f.content = "b";
  p.concurrencyLimiter.releaseSlot("busy");
  await task;
  if (removed) assert.equal(p.concurrencyLimiter.activeKeys.size,0);
  else assert.equal(p.sent[0].data.content,"b");
}

// Six unconfirmed chunks fill the window. Only this session may release it.
{
  const f = new TFile("window.bin");
  const chunk = 1024 * 1024;
  f.stat.size = 8 * chunk;
  const p = setup([f]);
  modules["../utils/helpers"].hashArrayBuffer = async () => "binary-hash";
  p.app.vault.getName = () => "test";
  p.app.vault.readBinary = async () => new ArrayBuffer(f.stat.size);
  p.app.loadLocalStorage = p.app.saveLocalStorage = noop;
  p.websocket.uploadProgressSupported = true;
  let sends = 0;
  p.websocket.SendBinary = async () => { sends++; return "sent"; };
  await file.receiveFileUpload({path:f.path,pathHash:"k",sessionId:"session",chunkSize:chunk},p);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(sends,6);
  const confirm = session => file.confirmUploadPrefix(p,{session,path:f.path,pathHash:"k",chunk,next:4});
  confirm("obsolete");
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(sends,6);
  confirm("session");
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(sends,8);
}

// Indexed startup must not trust stale size/mtime when an incoming
// operation can replace or delete the only local copy.
{
  const files=["note.md","delete.md","file.bin","safe.md"].map(path=>new TFile(path,path==="safe.md"?"a":"b"));
  const p=setup(files);
  p.smartSync={protectLocal:()=>true,retryTransfer:noop};
  p.localStorageManager.setConflictedPaths=noop;
  p.statusBarManager={updateConflictBadge:noop};
  const writes=[];
  p.app.fileManager = { trashFile: async f => writes.push(f.path) };
  p.app.vault.modify=async f=>writes.push(f.path);
  for (const f of files) p.fileHashManager.setFileHash(f.path,"hash-a",10,1);
  await note.receiveNoteSyncModify({path:"note.md",content:"c",contentHash:"hash-c"},p);
  await note.receiveNoteSyncDelete({path:"delete.md"},p);
  await file.receiveFileSyncDelete({path:"file.bin"},p);
  assert.deepEqual(writes,[]);
  assert.ok(p.conflictedPaths.has("note.md") && p.conflictedPaths.has("delete.md"));
  assert.equal(p.fileSyncTasks.failed,1);
  p.smartSync.holdRepair=()=>true;
  await note.receiveNoteSyncDelete({path:"safe.md"},p);
  assert.equal(p.conflictedPaths.has("safe.md"),false);
  assert.equal(p.noteSyncTasks.failed,0);
  assert.deepEqual(writes,[]);
  p.smartSync.holdRepair=()=>false;
  await note.receiveNoteSyncDelete({path:"safe.md"},p);
  assert.deepEqual(writes,["safe.md"]);
}
