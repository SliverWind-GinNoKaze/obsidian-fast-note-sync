import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const noop = () => {};
class TFolder { children = []; }
class TFile {
  constructor(path) {
    this.path = path;
    this.extension = path.split(".").pop();
    this.stat = { mtime: 1, size: 1 };
  }
}
const source = readFileSync(new URL("../src/lib/sync/smart_sync.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020
}}).outputText;

function harness(store = new Map(), verified = false, overrides = {}) {
  const exports = {}, events = {}, calls = [], document = { hidden: false };
  let clock = 0;
  const window = { setTimeout: (fn,ms) => { if(ms===16) queueMicrotask(fn); return 1; }, clearTimeout: noop, setInterval: () => 2 };
  runInNewContext(code, { exports, window, document, activeDocument: document, Date: { now: () => clock },
    require: () => ({ TFile, TFolder, normalizePath: String, dumpError: noop, hashContent: String, hashContentAsync: async text => text,
      isPathExcluded: () => false, isLargeBinarySyncRisk: () => false }) });
  const file = new TFile("x.md");
  const on = (e, fn) => { events[e] = fn; };
  const plugin = {
    app: {
      vault: { on, getFileByPath: path => path === file.path ? file : null, getAllLoadedFiles: () => [file] },
      workspace: { on }, loadLocalStorage: key => store.get(key),
      saveLocalStorage: (key, value) => store.set(key, value)
    },
    settings: { smartSync: true, backgroundAudit: true, changeSequence: false, vault: "v", syncEnabled: true, ...overrides },
    localStorageManager: { getMetadata: () => verified },
    registerInterval: noop, registerEvent: noop, websocket: {isAuth: true, isRegister: true},
    fileHashManager: { isReady: () => true, getValidHash: () => "h", getPathHash: () => "h", getAllPaths: () => [file.path] },
    folderSnapshotManager: { isReady: () => true }, fileDownloadSessions: new Map(),
    pendingNoteModifies: new Map(), pendingUploadHashes: new Map(), pendingNoteDeleteAcks: new Set(),
    pendingFileDeleteAcks: new Set(), syncState: { pendingFileSendSnapshots: new Map(), conflictedPaths: new Set() }
  };
  const s = new exports.SmartSync(plugin, full => calls.push(full));
  s.start();
  function warm() {
    assert.equal(s.begin("cold", true, true, false), null);
    s.finish("cold", true);
  }
  return { s, plugin, events, calls, document, file, warm, store,
    idle: async (ms = 310000) => { clock += ms; await s.idle(); } };
}

test("only dirty files enter a warm quick scan, including edits during the previous scan", () => {
  const { s, events, file, warm } = harness();
  warm();
  assert.equal(s.begin("a", true, true, false).length, 0);
  events.modify(file);
  assert.equal(s.finish("a", true), true);
  assert.equal(s.begin("b", true, true, false)[0], file);
  events.modify(file);
  s.finish("b", true);
  assert.equal(s.begin("c", true, true, false)[0], file);
  s.finish("c", true);
  assert.equal(s.begin("d", true, true, false).length, 0);
});

test("restart persists the dirty hint but never trusts it for a partial inventory", () => {
  const h = harness();
  h.warm();
  h.events.modify(h.file);
  h.s.stop();
  const { s } = harness(h.store);
  assert.equal(s.begin("r", true, true, false), null);
  assert.equal(s.dirty("r", "x.md"), true);
  s.finish("r", false);
  assert.equal(s.begin("retry", true, true, false), null);
  assert.ok(s.dirty("retry", "x.md"));
});

test("structural changes, disconnects, pending uploads, exclusions and retries require inventory", () => {
  for (const change of [h => h.events.rename(h.file), h => h.events.delete(h.file),
    h => h.events.create({path:"folder"}), h => h.s.disconnect(), h => h.s.invalidate(),
    h => h.plugin.pendingUploadHashes.set("p",1), h => h.plugin.settings.vault = "other",
    h => h.plugin.settings.smartSync = false, h => h.events.modify(new TFile("missing"))]) {
    const h = harness();
    h.warm();
    change(h);
    assert.equal(h.s.begin("next", true, true, false), null);
  }
  const h = harness();
  h.warm();
  assert.equal(h.s.begin("next", true, true, true), null);
});

test("a stale completion or a delete during inventory cannot establish trust", () => {
  const { s, events, file } = harness();
  s.begin("a", true, true, false);
  s.begin("b", true, true, false);
  s.finish("a", true);
  events.delete(file);
  s.finish("b", true);
  assert.equal(s.begin("c", true, true, false), null);
});

test("idle audit respects explicit opt-out, visibility, transfers, manual mode and one-way sync", async () => {
  const { plugin, calls, document, idle } = harness();
  plugin.fileHashManager.getValidHash = () => null;
  for (const [obj, key, value] of [[plugin.settings,"backgroundAudit",false],[document,"hidden",true],
    [plugin.settings,"manualSyncEnabled",true],[plugin.websocket,"isAuth",false],
    [plugin.websocket,"oneWayPending",true],[plugin.syncState,"direction","pull"],[plugin,"isSyncing",true]]) {
    const old = obj[key]; obj[key] = value; await idle(); obj[key] = old;
    assert.deepEqual(calls, []);
  }
  plugin.fileDownloadSessions.set("x",1);
  await idle();
  assert.deepEqual(calls, []);
  plugin.fileDownloadSessions.clear();
  await idle();
  assert.deepEqual(calls, [false]);
});

test("only a successful matching round consumes its starting head, restart requires full inventory", async () => {
  const { s, calls, plugin, idle } = harness();
  plugin.settings.changeSequence = true;
  s.connect(noop);
  s.observe({epoch:"a",seq:1});
  s.begin("1", true, true, false);
  s.observe({epoch:"a",seq:2});
  s.finish("1", true);
  await idle();
  s.begin("2", true, true, false);
  s.finish("2", false);
  await idle();
  s.begin("3", true, true, false);
  s.finish("3", true);
  await idle();
  assert.deepEqual(calls,[false,false]);
  s.observe({epoch:"b",seq:0});
  assert.deepEqual(calls,[false,false,true]); // reply repairs immediately
  s.begin("4", false, true, false);
  s.finish("4",true);
  await idle();
  assert.deepEqual(calls,[false,false,true]);
  s.begin("5",false,true,false);
  s.finish("5",true);
  await idle();
  assert.equal(calls.length,3);
});

test("legacy server and disabled sequence do not start remote probes", async () => {
  const {s,plugin,calls,idle} = harness();
  s.connect(() => assert.fail("probe"));
  await idle();
  plugin.settings.changeSequence = true;
  s.connect();
  s.observe({epoch:"fake",seq:10});
  await idle();
  assert.deepEqual(calls,[]);
});

test("a partial list cannot declare any other note, file or folder deleted or missing", async () => {
  const op = readFileSync(new URL("../src/lib/sync/operator.ts", import.meta.url), "utf8");
  const block = op.slice(op.indexOf("let trackedProcessed = 0;"), op.indexOf("if (trackedProcessed > 0)"));
  assert.ok(block.includes("missingFolders.push"));
  for (const allowed of [false, true]) {
    for (const partial of [false, true]) {
      const del = [], missing = [];
      const list = [];
      const env = { list, indexedFiles: partial ? list : null, canSendDeletions: () => allowed, isLoadLastTime: true,
        plugin: { fileHashManager: {getAllPaths: () => ["a.md","a.jpg"]},
          folderSnapshotManager: {isReady: () => true, getAllPaths: () => ["folder"]} },
        isPathExcluded: () => false, isFolderSyncPathExcluded: () => false, hashContent: String, hashContentAsync: async text => text,
        pendingFolderRenameAffects: () => false, pendingFolderDeleteAffects: () => false,
        hasPendingDownloadCommit: () => false, isPendingRenameConflictSource: () => false,
        missingFolders:missing, missingNotes:missing, missingFiles:missing, delFolders:del, delNotes:del, delFiles:del };
      await runInNewContext("(async () => {" + block + "})()",env);
      assert.equal(del.length,!partial && allowed ? 3 : 0);
      assert.equal(missing.length,!partial && !allowed ? 3 : 0);
    }
  }
});

test("receipt metadata belongs to live envelopes only and never crosses vaults or a mirror", () => {
  const src = readFileSync(new URL("../src/lib/sync/websocket_manager.ts", import.meta.url), "utf8");
  const js = ts.transpileModule(src, {compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020
  }}).outputText;
  const exports = {}, logs = [], applied = [], received = [];
  const stubs = { dump: noop, dumpError: noop, $: String,
    isPathExcluded: () => false, isFolderSyncPathExcluded: () => false, configIsPathExcluded: () => false,
    SyncLogManager: {getInstance: () => ({addLog: (...args) => logs.push(args), logReceivedMessage: noop})},
    receiveOperators:new Map([["NoteSyncModify", d => received.push(d)]]) };
  runInNewContext(js,{exports, require: () => stubs});
  const ws = Object.create(exports.WebSocketManager.prototype);
  ws.client = { isAuth:true, Send: (...args) => applied.push(args), notifyActivity: noop };
  ws.plugin = {settings:{vault:"v"},syncState:{activeSyncContext:"round"}};
  const msg = {code:200,vault:"v",data:{path:"x.md",receipt:"untrusted"},receipt:"token"};
  ws.handleStructuredMessage("NoteSyncModify",msg);
  ws.handleStructuredMessage("NoteSyncModify",{...msg,context:"round"});
  assert.equal(received[0].receipt,"token");
  assert.equal(received[1].receipt,undefined);
  ws.confirmApplied(received[0].receipt);
  ws.plugin.syncState.direction = "pull";
  ws.confirmApplied("ignored");
  assert.equal(applied.length,1);
  assert.equal(applied[0][0],"SyncApplied");
  assert.equal(applied[0][1].receipt,"token");
  ws.plugin.syncState.direction = undefined;
  ws.handleStructuredMessage("SyncApplied",{...msg,vault:"other"});
  ws.handleStructuredMessage("SyncApplied",{...msg,code:400});
  ws.handleStructuredMessage("SyncApplied",msg);
  assert.equal(logs.length,1);
  assert.equal(logs[0][1],"PeerApplied");
});

test("failed transfers survive reload, partial rounds and a second failure while recovering", () => {
  const a = harness();
  a.s.retryTransfer("a.md");
  const {s,plugin} = harness(a.store);
  assert.ok(s.needsInventory());
  assert.ok(s.recovering("a.md"));
  s.begin("partial",false,false,false);
  s.finish("partial",true);
  assert.ok(s.needsInventory());
  s.begin("inventory",false,true,false);
  s.retryTransfer("a.md");
  s.finish("inventory",true);
  assert.ok(s.needsInventory());
  s.begin("final",false,true,false);
  s.finish("final",true);
  assert.equal(s.needsInventory(),false);
  s.retryTransfer("x.json",true);
  assert.equal(s.needsInventory(),false);
  plugin.settings.configSyncEnabled=true;
  assert.ok(s.needsInventory());
  plugin.settings.vault="different";
  assert.equal(s.needsInventory(),false);
});

test("retry paths are resolved in quick rounds instead of forcing a full scan", () => {
  const { s, warm } = harness();
  warm();
  s.retryTransfer("x.md");
  assert.equal(s.requiresFullScan(), false);
  assert.equal(s.begin("q", true, true, false), null);
  assert.equal(s.dirty("q", "x.md"), true);
  s.finish("q", true);
  assert.equal(s.recovering("x.md"), false);
});

test("an interrupted download survives a hard stop, a finished download and a mirror do not", () => {
  const {s,plugin,store} = harness();
  plugin.fileDownloadSessions.set("temp", {path:"a.pdf"});
  s.checkpointDownloads();
  assert.ok(harness(store).s.recovering("a.pdf"));
  plugin.fileDownloadSessions.clear();
  s.checkpointDownloads();
  assert.equal(harness(store).s.needsInventory(),false);
  plugin.syncState.direction="pull";
  plugin.fileDownloadSessions.set("temp", {path:"b.pdf"});
  s.checkpointDownloads();
  s.retryTransfer("b.pdf");
  s.stop();
  assert.equal(harness(store).s.needsInventory(),false);
});

test("manual mode prevents retry, automatic attempts back off and stop without losing the path", async () => {
  const {s,plugin,calls,idle} = harness();
  plugin.settings.manualSyncEnabled=true;
  plugin.settings.backgroundAudit=false;
  s.retryTransfer("manual.md");
  await idle();
  assert.deepEqual(calls,[]);
  plugin.settings.manualSyncEnabled=false;
  for(let i=0;i<6;i++){
    await idle();await idle();await idle();
    assert.equal(calls.at(-1), false);
    s.begin(String(i),false,true,false);
    s.finish(String(i),false);
  }
  calls.length=0;
  await idle();await idle();await idle();
  assert.deepEqual(calls,[]);
  assert.equal(s.needsInventory(), false);
  assert.ok(s.recovering("manual.md"));
});

test("ordered replay rewinds only the affected types, includes timestamp ties and never advances a cursor", () => {
  const {s,plugin} = harness();
  plugin.settings.changeSequence=true;
  s.connect(noop);
  s.observe({epoch:"a",seq:1,inventory:true});
  assert.ok(s.needsInventory());
  s.begin("base",false,true,false);
  s.finish("base",true);
  s.observe({epoch:"a",seq:4,changes:[
    {seq:2,kind:"file",stamp:22},{seq:3,kind:"note",stamp:44},{seq:4,kind:"file",stamp:17}
  ]});
  assert.equal(s.needsInventory(),false);
  s.begin("delta",true,true,false);
  assert.equal(s.cursor("delta","file",80),16);
  assert.equal(s.cursor("delta","note",80),43);
  assert.equal(s.cursor("delta","folder",80),80);
  assert.equal(s.cursor("delta","note",10),10);
  s.finish("delta",false);
  assert.equal(s.watchCursor().after,1);
  s.begin("retry",true,true,false);
  s.finish("retry",true);
  assert.equal(s.watchCursor().after,4);
  s.observe({epoch:"a",seq:6,changes:[{seq:6,kind:"note",stamp:55}]});
  assert.ok(s.needsInventory());
});

test("a late disconnect cannot move an old account's interrupted paths to a new vault", () => {
  const {s,plugin,store} = harness();
  plugin.fileDownloadSessions.set("pending",{path:"private.pdf"});
  s.checkpointDownloads();
  plugin.settings.vault="other";
  s.retryTransfer("private.pdf");
  s.checkpointDownloads();
  plugin.fileDownloadSessions.clear();
  assert.equal(s.needsInventory(),false);
  assert.ok(harness(store).s.recovering("private.pdf"));
});

test("an exhausted attachment cannot starve probes, audits or a new note after restart", async () => {
  const a = harness();
  a.s.retryTransfer("stuck.pdf");
  for(let i=0;i<6;i++) {
    await a.idle(); await a.idle(); await a.idle();
    a.s.begin(String(i),false,true,false);
    a.s.finish(String(i),false);
  }
  const {s,plugin,calls,idle} = harness(a.store);
  let probes=0;
  plugin.settings.changeSequence=true;
  s.connect(()=>probes++);
  assert.deepEqual([...s.pausedTransfers()],["stuck.pdf"]);
  plugin.fileHashManager.getValidHash=()=>null;
  await idle();
  assert.deepEqual(calls,[false]);
  plugin.fileHashManager.getValidHash=()=>"h";
  s.observe({epoch:"new",seq:1,inventory:true});
  await idle(); await idle();
  assert.deepEqual(calls,[false,true]);
  assert.ok(probes>=4);
  s.retryTransfer("fresh.md");
  await idle();
  assert.deepEqual(calls,[false,true,false]);
  assert.deepEqual([...s.pausedTransfers()],[]);
  assert.ok(s.recovering("stuck.pdf"));
});

test("typing reserves the renderer briefly without treating remote vault writes as typing", async () => {
  const {s,events,file,idle} = harness();
  events.modify(file);
  assert.equal(s.editing(),false);
  events["editor-change"]();
  assert.equal(s.editing(),true);
  await idle();
  assert.equal(s.editing(),false);
});

test("config inventory expires and retains edits during a successful scan", async () => {
  const {s, plugin, idle} = harness();
  plugin.settings.configSyncEnabled = true;
  s.begin("a",false,true,false);
  assert.equal(s.configCandidates("a",false), null);
  s.configChanged(".obsidian/app.json");
  s.finish("a",true);
  s.begin("b",true,true,false);
  assert.deepEqual([...s.configCandidates("b",true)],[".obsidian/app.json"]);
  s.finish("b",true);
  s.begin("c",true,true,false);
  assert.equal(s.configCandidates("c",true).length,0);
  s.finish("c",true);
  await idle();
  s.begin("d",true,true,false);
  assert.equal(s.configCandidates("d",true),null);
});

test("audit resumes after input instead of starving the tail",async()=>{
  const {plugin,document,idle,calls}=harness();
  const files=Array.from({length:240},(_,i)=>new TFile(i+".md"));
  plugin.app.vault.getAllLoadedFiles=()=>files;
  plugin.fileHashManager.getAllPaths=()=>[];
  let visited=0;
  plugin.fileHashManager.getValidHash=path=>{
    if(++visited===50) document.hidden=true;
    return path==="220.md"?null:"h";
  };
  await idle();
  assert.deepEqual(calls,[]);
  document.hidden=false;
  await idle();
  assert.deepEqual(calls,[false]);
  assert.ok(visited<=222,"should resume from the next unchecked file");
});

test("abnormal exit keeps dirty paths guarded until a matching round succeeds",()=>{
  const store=new Map();
  const a=harness(store);
  a.events.modify(a.file);
  a.s.save();
  const b=harness(store);
  assert.ok(b.s.interruptedPath("x.md"));
  b.s.begin("failed",true,true,false);
  b.s.finish("failed",false);
  assert.ok(b.s.interruptedPath("x.md"));
  b.s.begin("done",true,true,false);
  b.s.finish("done",true);
  assert.equal(b.s.interruptedPath("x.md"),false);
});

test("audit resumes in the tracked list across restart, with account isolation",async()=>{
  const store=new Map();
  const a=harness(store);
  a.plugin.app.vault.getAllLoadedFiles=()=>[];
  const paths=Array.from({length:250},(_,i)=>i+".md");
  a.plugin.fileHashManager.getAllPaths=()=>paths;
  a.plugin.app.vault.getFileByPath=path=>{
    if(path==="55.md") a.document.hidden=true;
    return a.file;
  };
  await a.idle();
  const b=harness(store), checked=[];
  b.plugin.fileHashManager.getAllPaths=()=>paths;
  b.plugin.app.vault.getFileByPath=path=>{
    checked.push(path);
    return path==="211.md"?null:b.file;
  };
  await b.idle();
  assert.equal(checked[0],"100.md");
  assert.deepEqual(b.calls,[false]);
  b.plugin.settings.vault="new";
  b.s.watchCursor();
  assert.equal(b.s.auditOffset,0);
  assert.equal(b.s.auditPhase,"files");
});

test("normal close does not put cleanly flushed edits in crash recovery",()=>{
  const a=harness();
  a.events.modify(a.file);
  a.s.stop();
  const b=harness(a.store);
  assert.equal(b.s.interruptedPath("x.md"),false);
  b.s.begin("warm",true,true,false);
  assert.ok(b.s.dirty("warm","x.md"));
});

test("incompatible smart-sync state is discarded instead of inheriting dirty/retry flags",()=>{
  const store=new Map();
  const a=harness(store);
  a.events.modify(a.file);
  a.s.save();
  const key=[...store.keys()][0];
  store.set(key, JSON.stringify({
    running:true, interrupted:true, paths:["x.md"], retries:["x.md"],
    configs:["x.json"], downloads:["d.pdf"], attempts:2
  }));
  const b=harness(store);
  assert.equal(b.s.recovering("x.md"),false);
  assert.equal(b.s.needsInventory(),false);
  assert.equal(b.s.interruptedPath("x.md"),false);
  assert.equal(b.s.begin("cold",true,true,false),null);
  assert.equal(b.s.dirty("cold","x.md"),false);
  assert.equal(JSON.parse(store.get(key)).schema,2);
});

test("303 rate limits defer retries with exponential backoff and promote them after idle",async()=>{
  const {s,plugin,calls,idle,store}=harness();
  plugin.settings.backgroundAudit=false;
  s.retryTransfer("throttle.md", false, 303);
  assert.equal(s.recovering("throttle.md"),false);
  assert.equal(s.needsInventory(),false);
  const key=[...store.keys()][0];
  const first=JSON.parse(store.get(key));
  const firstAt=first.delayed.find(item=>item.path==="throttle.md").at;
  assert.ok(firstAt>0);
  s.retryTransfer("throttle.md", false, 303);
  const second=JSON.parse(store.get(key));
  const secondAt=second.delayed.find(item=>item.path==="throttle.md").at;
  assert.ok(secondAt>firstAt,"repeated 303 should extend the cooldown");
  await idle();
  assert.deepEqual(calls,[false]);
  assert.equal(s.recovering("throttle.md"),true);
  assert.equal(JSON.parse(store.get(key)).delayed.length,0);
});

test("successful startup inventory covers an overdue audit, failed inventory still repairs", async () => {
  for (const ok of [true,false]) {
    const {s,plugin,idle,calls} = harness();
    plugin.isSyncing = true;
    await idle();
    s.begin("startup",true,true,false);
    s.finish("startup",ok);
    plugin.isSyncing = false;
    plugin.fileHashManager.getValidHash = () => null;
    await idle(30000);
    assert.deepEqual(calls,ok ? [] : [false]);
    if (ok) {
      await idle();
      assert.deepEqual(calls,[false]);
    }
  }
});

test("a successful baseline survives restart and reconnect without enumerating files or config", () => {
  const store = new Map(), settings = {configSyncEnabled:true};
  const first = harness(store, true, settings);
  assert.equal(first.s.begin("first",true,true,false),null);
  assert.equal(first.s.configCandidates("first",true),null);
  first.s.finish("first", true);
  first.events.modify(first.file);
  first.s.stop();
  const h = harness(store, true, settings);
  h.plugin.app.vault.getAllLoadedFiles = () => assert.fail("unexpected inventory");
  assert.deepEqual([...h.s.begin("boot",true,true,false)], [h.file]);
  assert.deepEqual([...h.s.configCandidates("boot",true)], []);
  h.s.finish("boot",true);
  h.s.connect();
  assert.equal(h.s.begin("reconnect",true,true,false).length,0);
  assert.equal(h.s.configCandidates("reconnect",true).length,0);
  assert.equal(h.s.protectLocal(),true);
  h.s.finish("reconnect",true);
  for (const change of [{backgroundAudit:false},{syncExcludeFolders:"other"},{vault:"other"},{manualSyncEnabled:true}]) {
    const copy = harness(new Map(store),true,{...settings,...change});
    assert.equal(copy.s.begin("invalid",true,true,false),null);
    assert.equal(copy.s.configCandidates("invalid",true),null);
  }
});

test("idle inventory only wakes transfer for a discovered difference and yields to editing",async()=>{
  const a = harness(new Map(), true);
  a.warm(); a.s.stop();
  const b = harness(a.store,true);
  let walks=0;
  b.plugin.app.vault.getAllLoadedFiles=()=>{walks++;return [b.file]};
  b.plugin.app.vault.read=async()=>"h";
  // Clean restart respects the 30s startup quiet period and persisted 6h schedule.
  await b.idle(16000);
  assert.equal(walks,0);
  await b.idle(6*3600000 - 16000);
  assert.equal(walks,1);
  assert.deepEqual(b.calls,[]);
  b.s.begin("q",true,true,false); b.s.finish("q",true);
  await b.idle();
  assert.equal(walks,1);
  b.plugin.fileHashManager.getValidHash=()=>null;
  // Advance past the 6h interval while editing so the audit is overdue yet must yield.
  await b.idle(6*3600000 - 315000);
  assert.equal(walks,1);
  b.events["editor-change"]();
  await b.idle(5000);
  assert.equal(walks,1);
  assert.deepEqual(b.calls,[]);
  await b.idle(16000);
  assert.equal(walks,2);
  assert.deepEqual(b.calls,[false]);
  assert.equal(b.s.begin("fix",true,true,false)[0],b.file);
});

test("deferred paths pin just their own cursor and resume on confirmation across restart",async()=>{
  const a=harness(new Map(),true);
  a.warm();
  a.plugin.fileHashManager.awaitingRepair = path => path==="x.md";
  assert.equal(a.s.holdRepair("x.md"), true);
  assert.equal(a.s.holdRepair("ok.pdf"), false);
  a.s.stop();
  const b=harness(a.store,true);
  assert.equal(b.s.heldDomain("note"),true);
  assert.equal(b.s.heldDomain("file"),false);
  b.plugin.fileHashManager.awaitingRepair=()=>false;
  await b.idle();
  assert.deepEqual(b.calls,[false]);
  assert.equal(b.s.begin("repair",true,true,false)[0],b.file);
  assert.equal(b.s.heldDomain("note"),false);
  b.s.finish("repair",true);
  assert.equal(JSON.parse([...b.store.values()][0]).replayAfterRepair,false);
});

test("rotating content checks catch a same-size same-time offline edit and pause during input",async()=>{
  const a=harness(new Map(),true);
  a.warm(); a.s.stop();
  const b=harness(a.store,true);
  let reads=0;
  b.plugin.app.vault.read=async()=>{if(++reads===1) b.events["editor-change"](); return "z"};
  assert.equal(b.s.begin("boot",true,true,false).length,0);
  b.s.finish("boot",true);
  assert.equal(reads,0);
  await b.idle();
  assert.equal(reads,1);
  assert.deepEqual(b.calls,[]);
  await b.idle();
  assert.equal(reads,2);
  assert.deepEqual(b.calls,[false]);
  assert.deepEqual([...b.s.begin("one",true,true,false)],[b.file]);
});

test("a single failed path does not invalidate healthy vault and config inventories",()=>{
  const h=harness(new Map(),true,{configSyncEnabled:true});
  h.s.begin("base",true,true,false);
  h.s.configCandidates("base",true);
  h.s.finish("base",true);
  h.s.retryTransfer("x.md");
  assert.deepEqual([...h.s.begin("one",true,true,false)],[h.file]);
  assert.equal(h.s.dirty("one","x.md"),true);
  assert.deepEqual([...h.s.configCandidates("one",true)],[]);
  h.s.finish("one",true);
  h.s.retryTransfer(".obsidian/app.json",true);
  assert.deepEqual([...h.s.begin("config",true,true,false)],[]);
  assert.deepEqual([...h.s.configCandidates("config",true)],[".obsidian/app.json"]);
  h.s.finish("config",true);
  h.s.retryTransfer("missing.pdf");
  assert.deepEqual([...h.s.begin("missing",true,true,false)],[]);
  assert.deepEqual([...h.s.missingRetries("missing")],["missing.pdf"]);
  h.s.finish("missing",true);
  h.events.modify(new TFile("vanished.md"));
  assert.equal(h.s.begin("vanished",true,true,false),null);
});

test("live rename supersedes older inventory at both paths and holds the checkpoint for a follow-up", () => {
  const { s, plugin } = harness();
  plugin.syncState.activeSyncContext = "r";
  s.begin("r", true, true, false);
  s.liveChange("note", "new.md", "old.md", 150);
  s.liveChange("note", "new.md", undefined, 160);
  assert.equal(s.stalePage("r", "note", "old.md", 120), true);
  assert.equal(s.stalePage("r", "note", "new.md", 150), true);
  assert.equal(s.stalePage("r", "note", "new.md", 165), false);
  assert.equal(s.stalePage("r", "note", "other.md", 120), false);
  assert.equal(s.stalePage("old", "note", "old.md", 120), false);
  assert.equal(s.checkpoint("r", "note", 200), 149);
  assert.equal(s.checkpoint("r", "file", 200), 200);
  s.finish("r", true);
  assert.equal(s.stalePage("r", "note", "old.md", 120), false);
  assert.equal(s.catchUpTimer, 1);
  s.disconnect();
  assert.equal(s.catchUpTimer, undefined);
});

test("incomplete automatic note pages retry with bounded backoff, never during manual sync", () => {
  const { s, plugin } = harness();
  const delays = [];
  s.scheduleCatchUp = ms => delays.push(ms);
  s.begin("r", true, true, false);
  s.retryIncompletePage("old");
  plugin.manualLogRound = true;
  s.retryIncompletePage("r");
  plugin.manualLogRound = false;
  for (let i = 0; i < 5; i++) s.retryIncompletePage("r");
  assert.deepEqual(delays, [750, 1500, 3000]);
  s.finish("r", true);
  s.begin("next", true, true, false);
  s.retryIncompletePage("next");
  assert.equal(delays.at(-1), 750);
});

test("remote move checks for retired parents only when the source directory became empty", () => {
  const { s, plugin, events, file } = harness();
  const parent = new TFolder();
  plugin.app.vault.getAbstractFileByPath = path => path === "old" ? parent : null;
  plugin.lastSyncPathRenamed = new Set([file.path]);
  parent.children.push(new TFile("old/keep.md"));
  events.rename(file, "old/x.md");
  assert.equal(s.catchUpTimer, undefined);
  parent.children.length = 0;
  events.rename(file, "old/x.md");
  assert.equal(s.catchUpTimer, 1);
  s.disconnect();
  plugin.settings.manualSyncEnabled = true;
  events.rename(file, "old/x.md");
  assert.equal(s.catchUpTimer, undefined);
});
