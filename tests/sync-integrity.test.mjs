import { waveModules } from "./wave-fixture.mjs";
// Run with node --test tests/sync-integrity.test.mjs. No vault or live service.
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const noop = () => {};
const stubs = {
  obsidian: { TFile: class {}, normalizePath: s => s, Platform: {} },
  "../../i18n/lang": { $: key => key, logMessageLabel: text => text },
  "../helpers_obsidian_bypass": { dump: noop, dumpError: noop },
  "./operator_file": { failStalledFileDownloadSessions: noop, resetFileDownloadSessions: noop },
  "./websocket_client": { WebSocketClient: class { registerBinaryHandler() {} } },
  ...waveModules,
};
const log = { getLogs: () => [], addLog: noop, addOrUpdateLog: noop, logReceivedMessage: noop };
stubs["./sync_log_manager"] = stubs["../sync/sync_log_manager"] = {SyncLogManager: { getInstance: () => log }};
stubs["../sync/operator_note"] = { scheduleNoteAckWatchdog: noop };
function load(name) {
  const exports = {};
  const source = fs.readFileSync(new URL("../src/lib/" + name + ".ts", import.meta.url), "utf8");
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022},
  }).outputText, {
    exports, require: id => stubs[id] ?? {}, window: {setTimeout,clearTimeout,clearInterval}, console,
  });
  return exports;
}
const helpers = stubs["../utils/helpers"] = {...load("utils/helpers"), generateUUID: () => "ctx", showSyncNotice: noop};
stubs["./websocket_action"] = load("sync/websocket_action");
const {handleSync,checkSyncCompletion} = stubs["./operator"] = load("sync/operator");
const {SyncProgressTracker} = load("sync/sync_progress_tracker");
const {SyncState} = load("sync/sync_state");
stubs["./operator_config"] = load("sync/operator_config");
stubs["../sync/operator_note"] = { ...load("sync/operator_note"), scheduleNoteAckWatchdog: noop };
const {WebSocketManager} = load("sync/websocket_manager");
const {loadConflictData,resolveConflictWithContent} = load("ui/conflict_resolution");

function pluginFor(t) {
  const syncState = new SyncState();
  const progressTracker = new SyncProgressTracker();
  t.after(() => progressTracker.dispose());
  const fields = new Map([["lastNoteSyncTime",100]]);
  const plugin = {
    syncState, progressTracker, fields, settings:{vault:"v",syncEnabled:true}, manifest:{id:"test"},
    app:{vault:{configDir:".obsidian"}}, menuManager:{ribbonIconStatus:false}, websocket:{isRegister:false},
    fileDownloadSessions:new Map(), syncPageStateMap:new Map(), concurrencyLimiter:{clear:noop},
    resetSyncTasks:noop, statusBarManager:{updateConflictBadge:noop}, configManager:{flushPendingChanges:async()=>{}},
    updateStatusBar(text) {this.status=text;},
    localStorageManager:{getMetadata:k=>fields.get(k),setMetadata:(k,v)=>fields.set(k,v)},
    pendingNoteModifies:new Map([["pending.md","123"]]),
  };
  for (const key of ["noteSyncTasks","fileSyncTasks","folderSyncTasks","configSyncTasks",
    "pendingDeleteNotePaths","pendingDeleteFilePaths","pendingDeleteFolderPaths","pendingDeleteConfigPaths",
    "pendingNoteDeleteAcks","pendingFileDeleteAcks","pendingConfigDeleteAcks"]) plugin[key] = syncState[key] ?? new Set();
  return plugin;
}

test("cleanup preserves unresolved backups, including nested names and intentionally empty remote notes", async t => {
  const p=pluginFor(t);
  const dir=".obsidian/plugins/test/conflict-notes";
  const files=new Map([[dir+"/orphan_123.base.md","stale"],[dir+"/README.md","keep"]]);
  p.app.vault.adapter={exists:async k=>k===dir||files.has(k),list:async()=>({files:[...files.keys()]}),
    remove:async k=>files.delete(k),read:async k=>files.get(k)};
  p.app.vault.getFileByPath=path=>({path});
  p.app.vault.read=async()=>"local";
  for (const path of ["a.md","项目/多层/📘.md"]) {
    p.syncState.conflictedPaths.add(path);
    const prefix=dir+"/"+path.slice(0,-3).replaceAll("/","_")+"_"+helpers.hashContent(path);
    files.set(prefix+".base.md","base");
    files.set(prefix+".remote.md","");
    files.set(prefix+".meta.json",JSON.stringify({serverHash:"0"}));
  }
  await handleSync(p);
  assert.equal(files.size,7);
  assert.ok(files.has(dir+"/README.md"));
  for (const path of p.syncState.conflictedPaths) {
    const data=await loadConflictData(p,path);
    assert.equal(data.serverContent,"");
    assert.equal(data.baseContent,"base");
    const remote=dir+"/"+helpers.conflictBackupStem(path)+".remote.md";
    files.set(remote,"changed");
    await assert.rejects(loadConflictData(p,path), /inconsistent/);
    files.delete(remote);
    await assert.rejects(loadConflictData(p,path), /Missing/);
  }
});

for (const scenario of ["short","complete","cancelled","write-failed"]) {
  test("checkpoint on "+scenario+" round",async t=>{
    const p=pluginFor(t);
    p.syncState.activeSyncContext="ctx";
    p.syncState.pendingSyncEndTimestamps.note=200;
    p.syncState.offlineGuardSkippedThisRound=scenario==="cancelled";
    if (scenario==="write-failed") p.noteSyncTasks.failed++;
    p.progressTracker.reset(["note"]);
    p.progressTracker.setDownloadTotal("note",1);
    p.progressTracker.recordUploadComplete("note");
    p.progressTracker.recordPageProgress("note",0,scenario==="short"?0:1,true);
    if (scenario!=="short") p.progressTracker.recordCompleted("note",0);
    await checkSyncCompletion(p,undefined,Date.now(),"ctx");
    assert.equal(p.syncState.activeSyncContext,null);
    assert.equal(p.fields.get("lastNoteSyncTime"),scenario==="complete"?200:100);
    assert.equal(p.fields.has("lastSyncSuccessTime"),scenario==="complete");
    assert.equal(p.status,scenario==="complete"?"ui.status.completed":scenario==="cancelled"?"ui.status.cancelled":"ui.status.completed_with_failures");
  });
}

test("a scoped server error stops only its own round and keeps unsent edits",t=>{
  const p=pluginFor(t);
  const ws=new WebSocketManager(p);
  p.syncState.activeSyncContext="round";
  p.isSyncing=true;
  const error={code:439,status:false,context:"round",vault:"v"};
  ws.handleStructuredMessage("NoteSync",{...error,context:"old"});
  ws.handleStructuredMessage("NoteSync",{...error,vault:"another"});
  assert.equal(p.syncState.activeSyncContext,"round");
  ws.handleStructuredMessage("NoteSync",error);
  assert.equal(p.syncState.activeSyncContext,null);
  assert.equal(p.isSyncing,false);
  assert.equal(p.status,"ui.status.failed");
  assert.equal(p.fields.get("lastNoteSyncTime"),100);
  assert.equal(p.pendingNoteModifies.get("pending.md"),"123");
});

test("same vault name on a different account cannot reuse old conflict logs or backup paths", async t => {
  const p=pluginFor(t);
  const oldDir=helpers.conflictDirectory(p);
  p.fields.set("conflictScopeTime",1234);
  const newDir=helpers.conflictDirectory(p);
  assert.equal(newDir,oldDir+"/1234");
  assert.equal(helpers.configIsPathExcluded(newDir+"/example.remote.md",p),true);
  const dirs=new Set();
  p.app.vault.adapter={exists:async path=>dirs.has(path),mkdir:async path=>dirs.add(path)};
  await helpers.ensureConflictDirectory(p,newDir);
  assert.deepEqual([...dirs],[oldDir,newDir]);
  p.app.vault.getFileByPath=path=>({path});
  p.app.vault.read=async()=>"local";
  const payload={serverContent:"old",serverHash:helpers.hashContent("old")};
  log.getLogs=()=>[{action:"NoteManualMergeConflict",vault:"v",path:"x.md",message:JSON.stringify(payload)}];
  t.after(()=>{log.getLogs=()=>[];});
  await assert.rejects(loadConflictData(p,"x.md"),/Missing/);
  payload.scope=1234;
  payload.remoteClientName="Laptop";
  const data=await loadConflictData(p,"x.md");
  assert.equal(data.serverContent,"old");
  assert.equal(data.remoteClientName,"Laptop");

  // A stale log for this path must not label an independent snapshot.
  const prefix=newDir+"/"+helpers.conflictBackupStem("x.md");
  const files=new Map([[prefix+".remote.md","current"],[prefix+".meta.json",JSON.stringify({
    serverHash:helpers.hashContent("current"), path:"x.md",
  })]]);
  p.app.vault.adapter={exists:async path=>files.has(path),read:async path=>files.get(path)};
  assert.equal((await loadConflictData(p,"x.md")).remoteClientName,undefined);
});

test("a manual resolution is guarded and stays recoverable until the server acknowledges it", async t => {
  const p=pluginFor(t);
  const path="edit.md";
  const file={path,stat:{mtime:1,ctime:1,size:5}};
  const data={path,file,scope:0,serverHash:"123",localContent:"local"};
  p.syncState.conflictedPaths.add(path);
  p.app.vault.getFileByPath=()=>file;
  p.app.vault.adapter={exists:async()=>false};
  let disk="local";
  p.app.vault.read=async()=>disk;
  p.app.vault.modify=async(_,body)=>{disk=body;};
  p.lockManager={withLock:(_,fn)=>fn()};
  p.fileHashManager={setFileHash:noop};
  p.localStorageManager.savePending=p.localStorageManager.setConflictedPaths=noop;
  p.addIgnoredFile=p.removeIgnoredFile=noop;
  p.concurrencyLimiter={waitForSlot:async()=>true,releaseSlot:noop};
  p.websocket={isAuth:true,SendMessage:async()=>true};
  p.settings.readonlySyncEnabled=true;
  assert.equal(await resolveConflictWithContent(p,data,"merge"),"locked");
  p.settings.readonlySyncEnabled=false;
  assert.equal(await resolveConflictWithContent(p,{...data,scope:80},"merge"),"locked");
  assert.equal(await resolveConflictWithContent(p,{...data,localContent:"stale"},"merge"),"locked");
  assert.equal(disk,"local");
  assert.equal(await resolveConflictWithContent(p,data,"merge"),"sent");
  assert.equal(disk,"merge");
  assert.ok(p.syncState.conflictedPaths.has(path));
  assert.equal(await resolveConflictWithContent(p,data,"later"),"locked");
  load("sync/operator_note").receiveNoteModifyAck({path},p);
  assert.equal(p.syncState.conflictedPaths.has(path),false);
  assert.equal(p.pendingNoteModifies.has(path),false);
});

test("configuration extensions respect case, whitelist and private backup exclusions",t=>{
  const p=pluginFor(t);
  p.settings.syncExcludeExtensions="jsonl";
  assert.equal(helpers.configIsPathExcluded(".obsidian/plugins/sample/events.JSONL",p),true);
  p.settings.syncExcludeWhitelist=".obsidian/plugins/sample/events.JSONL";
  assert.equal(helpers.configIsPathExcluded(".obsidian/plugins/sample/events.JSONL",p),false);
  assert.equal(helpers.configIsPathExcluded(helpers.getPluginDir(p)+"/data.json.bak-20261219",p),true);
});

test("305 replies survive protocol suppression and a later successful session",()=>{
  const logs=load("sync/sync_log_manager").SyncLogManager.getInstance();
  logs.logReceivedMessage("FileUploadCheck",{code:305,data:{sessionId:"same",path:"example.bin"}},"incremental");
  logs.logReceivedMessage("FileUploadAck",{code:200,data:{sessionId:"same",path:"example.bin"}},"incremental");
  logs.logReceivedMessage("SettingSyncPage",{code:200,message:"HTTP 305"},"incremental");
  logs.logReceivedMessage("SettingSyncPage",{code:200},"incremental");
  logs.addLog("info","ConfigScan","HTTP/1.1 305");
  logs.addLog("info","ConfigScan","305 items");
  const entries=logs.getLogs();
  assert.equal(entries.filter(x=>x.status==="error").length,3);
  assert.equal(entries.filter(x=>x.status==="success").length,2);
  logs.dispose();
});

test("confirmed configuration survives restart, never a content or peer change", t => {
  const p = pluginFor(t);
  Object.assign(p.settings, {api:"https://example.test",apiToken:"test-secret"});
  const {ConfigHashManager} = load("storage/config_hash_manager");
  const path = ".obsidian/app.json";
  let stored;
  p.app.saveLocalStorage = (_, value) => { stored = value; };
  const make = () => {
    const m = Object.create(ConfigHashManager.prototype);
    return Object.assign(m, {plugin:p, hashMap:new Map(), debouncedFlush:Object.assign(noop, {cancel:noop}),
      mirror:{scheduleWrite:noop,flush:noop}});
  };
  const first = make();
  first.setFileHash(path,"one",2,4);
  assert.equal(first.wasConfirmed(path,"one"),false);
  first.confirm(path,"one");
  first.bulkSetFromScanned(new Map([[path,{hash:"one",mtime:3,size:4}]]));
  assert.equal(stored.includes(p.settings.apiToken),false);
  const next = make();
  assert.equal(next.parseAndLoad(stored),true);
  assert.equal(next.wasConfirmed(path,"one"),true);
  for (const key of ["api","apiToken","vault"]) {
    const old = p.settings[key];
    p.settings[key] += "-new";
    assert.equal(next.wasConfirmed(path,"one"),false);
    p.settings[key] = old;
  }
  next.setFileHash(path,"two",4,4);
  assert.equal(next.wasConfirmed(path,"two"),false);
  next.confirm(path,"one");
  assert.equal(next.wasConfirmed(path,"two"),false);
  next.confirm(path,"two");
  next.removeFileHash(path);
  assert.equal(next.wasConfirmed(path,"two"),false);
});

test("mixed config reconciliation settles only compared and unchanged disconnected writes", t => {
  const p = pluginFor(t);
  const previous = stubs["./operator_config"];
  stubs["./operator_config"] = {configShouldSyncFile: path => path !== "ignored"};
  const {settleConfigComparisons} = load("sync/operator");
  stubs["./operator_config"] = previous;
  p.settings.configSyncEnabled = true;
  const paths = ["matched","newer","uploading","ignored","deleted","not-advertised","changed-on-disk"];
  p.pendingConfigModifies = new Map(paths.map(path => [path, "h"]));
  p.pendingConfigDeleteAcks = new Set(["deleted"]);
  const confirmed = [];
  p.configHashManager = {isReady: () => true, getPathHash: path => path === "changed-on-disk" ? "new" : "h",
    confirm: path => confirmed.push(path)};
  let saves = 0;
  p.localStorageManager.syncPathPrefix = "virtual/";
  p.localStorageManager.savePending = () => saves++;
  p.syncState.pendingConfigComparisons = new Map(p.pendingConfigModifies);
  p.syncState.pendingConfigComparisons.delete("not-advertised");
  p.syncState.pendingConfigPushPaths.set("uploading", undefined);
  p.pendingConfigModifies.set("newer","new");
  p.configSyncTasks.needUpload = 3;
  settleConfigComparisons(p);
  p.configSyncEnd = true;
  p.configSyncTasks.failed = 1;
  settleConfigComparisons(p);
  assert.equal(saves,0);
  p.configSyncTasks.failed = 0;
  settleConfigComparisons(p);
  assert.equal(saves,1);
  assert.deepEqual(confirmed,["matched"]);
  assert.deepEqual([...p.pendingConfigModifies.keys()],paths.slice(1));
});

test("config and file hash cache only tolerate zero-size fallback on Android", t => {
  const p=pluginFor(t);
  const {ConfigHashManager}=load("storage/config_hash_manager");
  const {FileHashManager}=load("storage/file_hash_manager");
  let saved;
  p.app.saveLocalStorage=(_,value)=>{saved=value;};
  const m=Object.create(ConfigHashManager.prototype);
  Object.assign(m,{plugin:p,hashMap:new Map(),storageKey:"fns-configHashMap",isDirty:false,
    debouncedFlush:Object.assign(noop,{cancel:noop}),mirror:{scheduleWrite:noop,flush:noop}});
  const fm=Object.create(FileHashManager.prototype);
  Object.assign(fm,{plugin:p,hashMap:new Map([[ "note.md", { hash: "fh", mtime: 5, size: 12 } ]]),syncHashMap:new Map()});
  assert.equal(m.parseAndLoad(JSON.stringify({".obsidian/app.json":{hash:"legacy",mtime:1,size:2}})),false);
  assert.equal(m.parseAndLoad(JSON.stringify({schema:2,entries:{".obsidian/app.json":{hash:"h",mtime:5,size:12}}})),true);

  const prevAndroid = stubs.obsidian.Platform.isAndroidApp;
  t.after(() => { stubs.obsidian.Platform.isAndroidApp = prevAndroid; });

  // Non-Android (desktop/iOS): size=0 with same mtime must NOT hit stale non-empty cache
  stubs.obsidian.Platform.isAndroidApp = false;
  assert.equal(m.getValidHash(".obsidian/app.json",5,0),null);
  assert.equal(fm.getValidHash("note.md",5,0),null);
  assert.equal(fm.getValidHash("note.md",5,12),"fh");

  // Android: tolerate stat.size=0 when mtime matches and cache recorded real size > 0
  stubs.obsidian.Platform.isAndroidApp = true;
  assert.equal(m.getValidHash(".obsidian/app.json",5,0),"h");
  assert.equal(m.getValidHashEntry(".obsidian/app.json",5,0).size,12);
  assert.equal(m.getValidHash(".obsidian/app.json",6,0),null);
  assert.equal(fm.getValidHash("note.md",5,0),"fh");
  assert.equal(fm.getValidHashEntry("note.md",5,0).size,12);
  assert.equal(fm.getValidHash("note.md",6,0),null);

  m.setFileHash(".obsidian/app.json","next",6,12);
  m.saveToStorage();
  assert.match(saved,/"schema":2/);
});

test("303 path errors use deferred retry while 305/403 are not retried", t => {
  const p=pluginFor(t);
  p.settings.vault="v";
  p.concurrencyLimiter={clear:noop,releaseSlot:noop};
  p.smartSync={calls:[],retryTransfer(...args){this.calls.push(args);},noteRateLimit(){this.calls.push(["global"]);}};
  const logs=[]; const oldAdd=log.addLog; log.addLog=(...a)=>logs.push(a);
  t.after(()=>{log.addLog=oldAdd;});
  const ws=new WebSocketManager(p);
  ws.handleStructuredMessage("SettingModifyAck",{code:303,vault:"v",data:{path:".obsidian/app.json"}});
  assert.deepEqual(JSON.parse(JSON.stringify(p.smartSync.calls)),[[".obsidian/app.json",true,303]]);
  assert.ok(logs.some(a=>a[1]==="RateLimited"));
  p.smartSync.calls.length=0; logs.length=0;
  for (const code of [305,403]) {
    ws.handleStructuredMessage("SettingModifyAck",{code,vault:"v",data:{path:".obsidian/app.json"}});
  }
  assert.deepEqual(p.smartSync.calls,[]);
  ws.handleStructuredMessage("NoteSync",{code:303,vault:"v"});
  assert.deepEqual(JSON.parse(JSON.stringify(p.smartSync.calls)),[["global"]]);
});

test("old server auth response without pv2 negotiation falls back to stop-and-wait defaults", t => {
  const p=pluginFor(t);
  p.settings={vault:"v",api:"http://old.invalid",apiToken:"t",syncEnabled:true,protobufEnabled:true};
  p.manifest={id:"test",version:"3.2.5"};
  p.app.vault.configDir=".obsidian";
  p.localStorageManager={getMetadata:()=>undefined,setMetadata:noop,savePending:noop};
  p.getClientName=()=>"test";
  p.shareIndicatorManager=undefined; p.healthManager=undefined; p.versionManager=undefined;
  p.progressTracker={dispose:noop};
  const ws=new WebSocketManager(p);
  Object.assign(ws.client,{isAuth:false,useProtobuf:false,ws:{readyState:1},notifyStatusChange:noop,Send:noop});
  ws.StartHandle=async()=>{};
  ws.handleStructuredMessage("Authorization",{code:200,vault:"v",data:{version:"3.7.255",syncWindow:false,syncReceipts:false,syncSequence:false,syncReplay:false}});
  assert.equal(ws.isAuth,true);
  assert.equal(p.syncState.negotiated,false);
  assert.equal(p.syncState.pipelineWindowUp,0);
  assert.equal(p.syncState.syncUpChunkNum,100);
  assert.equal(p.syncState.syncDownChunkNum,50);
});
