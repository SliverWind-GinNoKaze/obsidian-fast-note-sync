import assert from "node:assert/strict";
import { test } from "node:test";
import { TFile, TFolder, loadModule, moduleStubs, helpers, logEntries, makePlugin, noop } from "./simulation-fixture.mjs";

const mirror = loadModule("src/lib/sync/mirror.ts", id => moduleStubs[id] ?? {});
const op = loadModule("src/lib/sync/operator.ts", id => id === "./mirror" ? mirror : moduleStubs[id] ?? {});
const bytes = value => new TextEncoder().encode(value).buffer;
const tracker = "ActivityTracker/changes";
const path = tracker + "/entry.json";

function setup(t, extra = []) {
  logEntries.length = 0;
  const note = new TFile("ordinary.md", "local");
  const files = [note, ...extra];
  const p = makePlugin(files);
  t.after(() => p.progressTracker.dispose());
  const vault = p.app.vault;
  vault.getAllLoadedFiles = () => [...files];
  const remote = [{kind:"note", path:note.path, size:6, revision:15, contentHash:helpers.hashContent("remote")}];
  p.api = { mirrorInventory: async kind => remote.filter(r => r.kind === kind).map(x => ({...x})) };
  const trashed = [];
  Object.assign(vault.adapter, {
    exists: async key => !!vault.getAbstractFileByPath(key),
    stat: async key => ({type:"file", ...vault.getFileByPath(key).stat}),
    readBinary: async key => bytes(vault.getFileByPath(key).content),
    trashLocal: async key => { trashed.push(key); files.splice(files.findIndex(f => f.path === key), 1); },
  });
  p.fileHashManager.removeFileHash = noop;
  const start = async (incremental = false) => {
    await op.handleSync(p, incremental, "note", "pull");
    assert.ok(p.mirror, JSON.stringify(logEntries.slice(-2)));
    assert.ok(p.sent.some(m => m.action === "NoteSync"));
    assert.ok(p.mirror.changes.has(note.path));
    assert.ok(p.mirror.allowed.has(note.path));
    note.content = "remote";
    note.stat.size = note.content.length;
    return p.mirror;
  };
  return {p, start, files, remote, vault, trashed};
}

test("Android zero stat, 1661 readable bytes and 4ms stale mtime converge without caching stale metadata", async t => {
  const f = new TFile(path, "x".repeat(1661), 10);
  f.stat.size = 0;
  const {p,start,remote,vault} = setup(t,[f]);
  vault.adapter.stat = async () => ({type:"file",size:0,mtime:14});
  remote.push({kind:"file",path,revision:14,contentHash:await helpers.hashArrayBuffer(bytes(f.content)),size:1661});
  const cached = [];
  p.fileHashManager.bulkSetFromScanned = m => cached.push(...m.keys());
  const plan = await start();
  assert.equal(plan.deferred.size,0);
  assert.equal(plan.changes.has(path),false);
  assert.equal(cached.includes(path),false);
  assert.equal(p.sent.find(m=>m.action==="FileSync").data.files[0].size,1661);
  await plan.finish();
});

for (const incremental of [false,true]) {
  test("pull continues past new tracker JSON, protects its parent and never advances two-way cursors " + incremental, async t => {
    const {p,start,files,vault,trashed,remote} = setup(t,[new TFolder(tracker)]);
    const read = vault.read;
    vault.read = async f => {
      vault.read = read;
      files.push(new TFile(path, "changed"));
      return read(f);
    };
    remote.push({kind:"file",path,revision:50,size:10,contentHash:"server"});
    const plan = await start(incremental);
    assert.deepEqual([...plan.deferred],[path]);
    assert.equal(plan.allowed.has(path),false);
    assert.equal(plan.changes.has(path),false);
    const payload = p.sent.find(m=>m.action==="FileSync").data;
    assert.ok(!JSON.stringify(payload).includes(path));
    p.websocket.ws = { readyState:1, bufferedAmount:0 };
    Object.assign(p.progressTracker,{
      isTypeFullyDone:()=>true, getActiveTypes:()=>["note","file","folder"], getOverallPct:()=>100,
      hasIncompleteDownload:()=>false,getLastActivityTime:()=>Date.now(),getPhase:()=>"download",
      forceComplete:noop,resetSyncEndWait:noop,getSyncEndWait:()=>undefined,
    });
    await op.checkSyncCompletion(p,undefined,Date.now(),p.activeSyncContext);
    assert.equal(p.isSyncing,false);
    assert.deepEqual(trashed,[]);
    const summary = logEntries.find(l=>l.action==="SyncSummary")?.entry;
    assert.ok(summary,JSON.stringify(logEntries.slice(-2)));
    assert.equal(JSON.parse(summary.message).failed,0);
    assert.equal(JSON.parse(summary.message).deferred,1);
    assert.equal(p.metadata.get("lastFileSyncTime"),0);
    assert.equal(p.metadata.has("lastSyncSuccessTime"),false);
  });
}

for (const mode of ["read failure","changed bytes","changed mtime","transient error"]) {
  test("pull isolates unstable attachments and retries one transient failure: " + mode, async t => {
    const f = new TFile(path,"123",10);
    f.stat.size = 0;
    const {start,remote,vault,trashed} = setup(t,[f]);
    let reads = 0;
    vault.adapter.stat = async () => ({type:"file",size:0,mtime:mode==="changed mtime" && reads>1 ? 15 : 14});
    vault.adapter.readBinary = async () => {
      reads++;
      if (mode==="read failure" || (mode==="transient error" && reads===1)) throw Error("busy");
      return bytes(mode==="changed bytes" && reads>1 ? "456" : "123");
    };
    remote.push({kind:"file",path,revision:14,contentHash:await helpers.hashArrayBuffer(bytes("123")),size:3});
    const plan = await start();
    assert.equal(plan.deferred.has(path),mode!=="transient error");
    assert.equal(plan.allowed.has(path),mode==="transient error");
    if (mode==="read failure") assert.equal(reads,2);
    await plan.finish();
    assert.deepEqual(trashed,[]);
  });
}

test("late local-only files and their parent survive cleanup, changed notes keep conflicts", async t => {
  const f = new TFile("edit.md","abc");
  const {p,start,files,vault,remote,trashed} = setup(t,[f,new TFolder(tracker)]);
  p.conflictedPaths.add(f.path);
  remote.push({kind:"note",path:f.path,revision:9,contentHash:"old",size:3});
  vault.read = async file => {
    if (file===f) file.stat.mtime++;
    return file.content;
  };
  const plan = await start();
  files.push(new TFile(path,"fresh"));
  assert.equal(plan.allowed.has(f.path),false);
  await plan.finish();
  assert.ok(plan.deferred.has(path));
  assert.ok(p.conflictedPaths.has(f.path));
  assert.deepEqual(trashed,[]);
});

test("ordinary incremental scan includes stable Android bytes at disk mtime, normal attachments read once", async t => {
  const android = new TFile(path,"x".repeat(1661),10);
  android.stat.size=0;
  const normal = new TFile("ordinary.json","unchanged");
  const {p,vault} = setup(t,[android,normal]);
  const reads = new Map();
  vault.adapter.stat = async key => ({type:"file",...vault.getFileByPath(key).stat,mtime:key===path?14:10});
  vault.adapter.readBinary = async key => {
    reads.set(key,(reads.get(key)??0)+1);
    return bytes(vault.getFileByPath(key).content);
  };
  await op.handleSync(p,true,"auto",undefined,false,false);
  const items = p.sent.find(m=>m.action==="FileSync").data.files;
  const entry = items.find(f=>f.path===path);
  assert.equal(entry.size,1661);
  assert.equal(entry.mtime,14);
  assert.equal(reads.get(path),2);
  assert.equal(reads.get(normal.path),1);
  assert.equal(p.fileSyncTasks.failed,0);
});

test("stable zero-stat file modified after planning is not trashed with stale metadata", async t => {
  const f = new TFile(path,"before",10);
  f.stat.size = 0;
  const {start,trashed,vault} = setup(t,[f]);
  vault.adapter.stat = async () => ({type:"file",size:0,mtime:14});
  const plan = await start();
  assert.equal(plan.deferred.size,0);
  f.content = "after!";
  await plan.finish();
  assert.ok(plan.deferred.has(path));
  assert.deepEqual(trashed,[]);
});

test("a file created while fetching the remote inventory cannot be overwritten", async t => {
  const {p,files,remote,start} = setup(t);
  const inventory = p.api.mirrorInventory;
  p.api.mirrorInventory = async kind => {
    if (kind==="file" && files.length===1) files.push(new TFile(path,"local"));
    return inventory(kind);
  };
  remote.push({kind:"file",path,revision:50,size:10,contentHash:"server"});
  const plan = await start();
  assert.equal(plan.allowed.has(path),false);
  assert.equal(plan.changes.has(path),false);
  assert.deepEqual([...plan.deferred],[path]);
  await plan.finish();
});

test("push still stops before any packet when a file cannot be scanned", async t => {
  const {p} = setup(t,[new TFile(path)]);
  p.app.vault.adapter.readBinary = async () => { throw Error("busy"); };
  await op.handleSync(p,false,"note","push");
  assert.equal(p.sent.length,0);
  assert.ok(logEntries.some(l=>l.action==="SyncFailed"));
});

test("deferred full-pull paths reject unsolicited updates and chunks without double-counting", async t => {
  const {p,start,vault,remote} = setup(t,[new TFile(path)]);
  vault.adapter.readBinary = async () => { throw Error("busy"); };
  remote.push({kind:"file",path,revision:15,size:10,contentHash:"server"});
  await start();
  const applied = [], completed = [], cancelled = [];
  const receiveOperators = new Map(["FileSyncUpdate","FileSyncChunkDownload","NoteSyncModify"].map(action=>[action,d=>applied.push(d.path)]));
  const {WebSocketManager} = loadModule("src/lib/sync/websocket_manager.ts", id =>
    id==="./operator" ? {receiveOperators} : moduleStubs[id]??{});
  const ws = Object.create(WebSocketManager.prototype);
  ws.plugin=p;
  ws.client={notifyActivity:noop};
  ws.requestChunk=(session,index)=>cancelled.push(index);
  p.recordSyncCompleted=kind=>completed.push(kind);
  const send=(action,key)=>ws.handleStructuredMessage(action,{
    code:200,context:p.activeSyncContext,vault:p.settings.vault,
    data:{path:key,window:true,sessionId:"11111111-1111-1111-1111-111111111111"},
  });
  send("FileSyncUpdate",path);
  send("FileSyncChunkDownload",path);
  send("NoteSyncModify","ordinary.md");
  assert.deepEqual(applied,["ordinary.md"]);
  assert.deepEqual(completed,["file"]);
  assert.deepEqual(cancelled,[-1]);
});

test("full pull reuses scanned hashes instead of reading unchanged files twice", async t => {
  const stable = new TFile("stable.json", "same", 10);
  const { p, start, remote, vault } = setup(t, [stable]);
  remote.push({ kind: "file", path: stable.path, revision: 10, size: stable.stat.size, contentHash: await helpers.hashArrayBuffer(bytes(stable.content)) });
  let reads = 0;
  vault.adapter.stat = async key => {
    const f = vault.getFileByPath(key);
    return { type: "file", ...f.stat };
  };
  vault.adapter.readBinary = async key => {
    reads++;
    return bytes(vault.getFileByPath(key).content);
  };
  const plan = await start();
  const afterScan = reads;
  assert.equal(afterScan, 1, "stable attachment is hashed once during scan");
  await plan.finish();
  assert.equal(reads, afterScan, "finish must not re-read an unchanged file that matched its scanned hash");
});

test("pull-time local changes are replayed after an automatic pull round", async t => {
  for (const mode of ["auto", "manual", "readonly", "paused"]) {
    const { p, start } = setup(t);
    if (mode === "manual") p.settings.manualSyncEnabled = true;
    if (mode === "readonly") p.settings.readonlySyncEnabled = true;
    const plan = await start();
    if (mode === "paused") p.websocket.oneWayPending = true;
    const retried = [];
    p.smartSync = { retryTransfer: path => retried.push(path) };
    if (p.syncState.pullChanges) p.syncState.pullChanges.add("created-during-pull.json");
    else p.syncState.pullChanges = new Set(["created-during-pull.json"]);
    Object.assign(p.progressTracker, {
      isTypeFullyDone: () => true, getActiveTypes: () => ["note", "file", "folder"], getOverallPct: () => 100,
      hasIncompleteDownload: () => false, getLastActivityTime: () => Date.now(), getPhase: () => "download",
      forceComplete: noop, resetSyncEndWait: noop, getSyncEndWait: () => undefined,
    });
    await op.checkSyncCompletion(p, undefined, Date.now(), p.activeSyncContext);
    assert.deepEqual(retried, mode === "auto" ? ["created-during-pull.json"] : [], mode);
    await plan.finish().catch(() => undefined);
  }
});

test("events during a pull record path hints without uploading or deleting", async () => {
  const calls = { noteModify: [], noteDelete: [], noteRename: [], fileModify: [], fileDelete: [], fileRename: [], folderModify: [], folderDelete: [], folderRename: [] };
  const { EventManager } = loadModule("src/lib/utils/events_manager.ts", id => {
    if (id === "obsidian") return moduleStubs.obsidian;
    if (id === "../utils/helpers" || id === "./helpers") return helpers;
    if (id === "../sync/operator_note") return { noteModify: async f => calls.noteModify.push(f.path), noteDelete: async f => calls.noteDelete.push(f.path), noteRename: async (f, o) => calls.noteRename.push([o, f.path]), noteDeleteByPath: async p => calls.noteDelete.push(p) };
    if (id === "../sync/operator_file") return { fileModify: async f => calls.fileModify.push(f.path), fileDelete: async f => calls.fileDelete.push(f.path), fileRename: async (f, o) => calls.fileRename.push([o, f.path]), fileDeleteByPath: async p => calls.fileDelete.push(p) };
    if (id === "../sync/operator_folder") return { folderModify: async f => calls.folderModify.push(f.path), folderDelete: async f => calls.folderDelete.push(f.path), folderRename: async (f, o) => calls.folderRename.push([o, f.path]), folderDeleteByPath: async p => calls.folderDelete.push(p) };
    if (id === "../sync/operator_config") return { configShouldSyncFile: () => true };
    if (id === "../../views/note-history/history-modal" || id === "../../views/note-history/history-view") return { NoteHistoryModal: class {} };
    if (id === "../../views/share-modal" || id === "../../views/share-manage-modal") return { ShareModal: class {} };
    if (id === "../../i18n/lang") return { $: k => k };
    if (id === "../sync/sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop, resolveFailures: noop }) } };
    return moduleStubs[id] ?? {};
  });
  const files = new Map();
  const hints = new Set();
  const plugin = {
    isSyncing: true,
    settings: { syncEnabled: true, readonlySyncEnabled: false, manualSyncEnabled: false, offlineDeleteSyncEnabled: true, syncUpdateDelay: 0, configSyncEnabled: true, syncExcludeFolders: "", syncExcludeExtensions: "", syncExcludeWhitelist: "" },
    websocket: { isAuth: true, oneWayPending: false },
    syncState: { direction: "pull", pullChanges: hints },
    app: { vault: { configDir: ".obsidian", getAbstractFileByPath: p => files.get(p) ?? null } },
    isIgnoredFile: () => false,
    lastSyncPathDeleted: new Set(),
    lastSyncPathRenamed: new Set(),
  };
  const em = new EventManager(plugin);
  const fresh = new TFile("new.json", "x");
  const moved = new TFile("moved.json", "y");
  const deleted = new TFile("gone.json", "z");
  files.set(fresh.path, fresh);
  files.set(moved.path, moved);
  em.watchModify(fresh);
  em.watchRename(moved, "original.json");
  em.watchDelete(deleted);
  assert.deepEqual([...hints].sort(), ["gone.json", "moved.json", "new.json", "original.json"]);
  await new Promise(r => setImmediate(r));
  for (const list of Object.values(calls)) assert.deepEqual(list, [], "no live upload/delete while pull direction is active");
});

test("same-size live attachment modify bypasses stale cached hash", async t => {
  const { fileModify, clearAllFileAckWatchdogs } = loadModule("src/lib/sync/operator_file.ts", id => moduleStubs[id] ?? {});
  const f = new TFile("data.json", "aaaa", 10);
  const p = makePlugin([f]);
  p.websocket.isConnected = () => true;
  p.smartSync = { holdRepair: () => false, retryTransfer: noop };
  p.isIgnoredFile = () => false;
  p.app.vault.adapter.stat = async () => ({ type: "file", mtime: 10, ctime: 1, size: 4 });
  const payload = bytes("bbbb");
  p.app.vault.readBinary = p.app.vault.adapter.readBinary = async () => payload;
  const stale = { hash: "stale-hash", mtime: 10, size: 4 };
  p.fileHashManager.getValidHashEntry = () => stale;
  p.fileHashManager.getValidHash = () => stale.hash;
  p.fileHashManager.getPathHash = () => stale.hash;
  p.lastSyncMtime.set(f.path, 10);
  t.after(() => { clearAllFileAckWatchdogs(p); p.progressTracker.dispose(); });
  await fileModify(f, p, true);
  const sent = p.sent.find(m => m.action === "FileUploadCheck");
  assert.ok(sent, "same-size modify must still trigger an upload check");
  assert.notEqual(sent.data.contentHash, stale.hash);
  assert.equal(sent.data.contentHash, await helpers.hashArrayBuffer(payload));
});

test("remote change during pull is deferred to normal sync instead of aborting the mirror", async t => {
  const { p, start, remote, vault } = setup(t);
  const plan = await start();
  const ordinary = remote.find(r => r.path === "ordinary.md");
  ordinary.revision++;
  ordinary.contentHash = await helpers.hashArrayBuffer(bytes("remote2"));
  ordinary.size = 7;
  const removed = await plan.finish();
  assert.equal(removed.note, 0);
  assert.ok(plan.deferred.has("ordinary.md"), "remote-changed path must be protected and deferred");
  assert.ok(p.syncState.pullChanges.has("ordinary.md"), "remote-changed path must be handed to follow-up sync/conflict flow");
  assert.ok(vault.getFileByPath("ordinary.md"), "local file must be preserved");
});

test("zero-stat Android attachment is not misclassified as local divergence on remote update", async t => {
  const { receiveFileSyncUpdate, resetFileDownloadSessions } = loadModule("src/lib/sync/operator_file.ts", id => moduleStubs[id] ?? {});
  for (const mode of ["same", "newer"]) {
    const f = new TFile("zero.json", "1234", 10);
    f.stat.size = 0;
    const p = makePlugin([f]);
    const retries = [];
    p.websocket.isConnected = () => true;
    p.websocket.ws = { readyState: 1 };
    p.websocket.confirmApplied = noop;
    p.smartSync = { holdRepair: () => false, retryTransfer: path => retries.push(path), checkpointDownloads: noop };
    p.recordSyncCompleted = noop;
    p.concurrencyLimiter.waitForDownload = async () => true;
    p.app.vault.adapter.stat = async () => ({ type: "file", size: 0, mtime: 10, ctime: 1 });
    p.app.vault.adapter.readBinary = async () => bytes("1234");
    const base = await helpers.hashArrayBuffer(bytes("1234"));
    const incoming = mode === "same" ? base : await helpers.hashArrayBuffer(bytes("5678"));
    const setHashes = [];
    p.fileHashManager.getPathHash = () => base;
    p.fileHashManager.setFileHash = (...args) => setHashes.push(args);
    await receiveFileSyncUpdate({
      path: "zero.json", pathHash: helpers.hashContent("zero.json"),
      size: 4, contentHash: incoming, mtime: 20, ctime: 1,
    }, p);
    assert.equal(p.fileSyncTasks.failed, 0, mode);
    assert.equal(retries.length, 0, mode);
    if (mode === "same") {
      assert.ok(setHashes.length > 0, "matching zero-stat file should confirm its existing hash");
      assert.equal(p.sent.some(m => m.action === "FileChunkDownload"), false);
    } else {
      assert.equal(p.sent.some(m => m.action === "FileChunkDownload"), true, "unaltered zero-stat file should download the newer server bytes");
    }
    resetFileDownloadSessions(p);
    p.progressTracker.dispose();
  }
});
