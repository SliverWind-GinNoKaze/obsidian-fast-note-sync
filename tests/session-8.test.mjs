import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { vnextProtocol } from "./vnext-protocol-loader.mjs";

const noop = () => {};
const modules = {
  "./vnext_protocol": vnextProtocol,
  "../utils/helpers": {
    dump: noop, dumpError: noop, getConfigSyncCustomDirs: () => [], hashContent: () => "h",
    conflictDirectory: () => ".conflicts", generateUUID: () => "round", sleep: noop,
    hashQueue: () => ({drain: noop}), yieldToMain: noop, showSyncNotice: noop,
  },
  "../../i18n/lang": { $: key => key },
  "./sync_log_manager": { SyncLogManager: { getInstance: () => ({addLog:noop,addOrUpdateLog:noop}) } },
  "./operator_file": { failStalledFileDownloadSessions: noop, resetFileDownloadSessions: noop },
  "./operator_config": { configAllPaths: async () => [] },
};
function load(name) {
  const file = new URL("../src/lib/sync/" + name + ".ts", import.meta.url);
  const exports = {};
  runInNewContext(ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: {module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
  }).outputText, {
    exports, require: id => modules[id] ?? {}, WebSocket: { OPEN: 1 },
    window: { setTimeout: fn => fn(), clearTimeout:noop, setInterval: () => 1, clearInterval: noop },
  });
  return exports;
}
const { SyncState } = load("sync_state");
const op = load("operator");
const calls = [];
modules["./operator"] = {
  ...op, handleSync: (...args) => {
    calls.push(args.slice(1));
    return op.handleSync(...args);
  },
};
const { WebSocketManager } = load("websocket_manager");

function setup(phase) {
  const state = new SyncState();
  const manager = Object.assign(Object.create(WebSocketManager.prototype), {
    currentStartHandleId: 0, hasAppliedStartupDelay: true,
    client: {ws:{readyState:1,bufferedAmount:0},isAuth:true,isConnected:()=>true,isRegister:true},
    SendMessage: async () => true,
    forceReconnectStalledSync: () => {
      state.activeSyncContext = null;
      state.isSyncing = false;
      state.resetSession();
    },
  });
  const hash = {isReady:()=>true,getAllPaths:()=>[]};
  const p = Object.assign(state, {
    syncState: state, websocket: manager,
    settings: {api:"local", vault:"vault",manualSyncEnabled:true,syncEnabled:true,configSyncEnabled:true},
    app: {vault:{adapter:{exists:async()=>false},getAllLoadedFiles:()=>[]},loadLocalStorage:noop,saveLocalStorage:noop},
    fileHashManager:hash, folderSnapshotManager:hash, configHashManager:hash,
    localStorageManager: {getMetadata:()=>1,getKeys:()=>[],getStorageConfigs:async()=>[]},
    resetSyncTasks:()=>state.resetSession(),syncPageStateMap:new Map(),updateStatusBar:noop,
    progressTracker: new Proxy({
      getPhase:()=>phase,getLastActivityTime:()=>Date.now()-301_000,
    }, {get: (t,k)=>t[k]??noop}),
    concurrencyLimiter:{ clear:noop },
  });
  manager.plugin = p;
  return p;
}

for (const [phase,quick,mode,deep] of [
  ["upload",true,"note",false],["download",false,"config",false],["upload",false,"auto",true],
]) {
  test("manual " + mode + " timeout resumes once with the original scan depth", async () => {
    calls.length = 0;
    const p = setup(phase);
    await op.handleSync(p,quick,mode,undefined,deep);
    assert.equal(p.isSyncing,true);
    await op.checkSyncCompletion(p,1,Date.now()-301_000,"round");
    assert.equal(p.isSyncing,false);
    await p.websocket.StartHandle();
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(calls,[[quick,mode,undefined,deep,true,true]]);
    assert.equal(p.isSyncing,true);
    await op.checkSyncCompletion(p,1,Date.now()-301_000,"round");
    assert.equal(p.isSyncing,false);
    await p.websocket.StartHandle();
    assert.equal(calls.length,1);
  });
}

test("manual replay cannot cross cancellation, unload, server or vault changes", async () => {
  calls.length = 0;
  for (const invalidate of [
    p=>op.cancelSync(p,true,true), p=>{p.unloaded=true;},
    p=>{p.settings.api="other";}, p=>{p.settings.vault="other";}, p=>{p.settings.apiToken="changed";},
  ]) {
    const p = setup("download");
    await op.handleSync(p,true,"note");
    await op.checkSyncCompletion(p,1,Date.now()-301_000,"round");
    assert.ok(p.pendingManualReplay);
    invalidate(p);
    await p.websocket.StartHandle();
    assert.equal(p.pendingManualReplay,undefined);
    assert.equal(calls.length,0);
  }
});

test("a queued manual request survives the original round's single replay", async () => {
  calls.length = 0;
  const p = setup("upload");
  await op.handleSync(p, true, "note");
  await op.handleSync(p, false, "config", undefined, true);
  await op.checkSyncCompletion(p, 1, Date.now() - 301_000, "round");
  await p.websocket.StartHandle();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [[true, "note", undefined, false, true, true]]);
  assert.equal(p.queuedManualSync.syncMode, "config");
  await op.checkSyncCompletion(p, 1, Date.now() - 301_000, "round");
  await p.websocket.StartHandle();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.currentManualSync.syncMode, "config");
  assert.equal(p.currentManualSync.deepScan, true);
  assert.equal(p.queuedManualSync, undefined);
  assert.equal(p.pendingManualReplay, undefined);
});
