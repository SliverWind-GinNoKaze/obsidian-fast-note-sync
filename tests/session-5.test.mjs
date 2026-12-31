import { waveModules } from "./wave-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const noop = () => {};
const stat = { type: "file", size: 1, mtime: 123, ctime: 100 };
class TFile { constructor(path) { this.path = path; this.stat = stat; } }
const notices = [];
const mocks = {
  obsidian: { TFile, normalizePath: p => p },
  "../../i18n/lang": { $: k => k },
  ...waveModules,
  "../utils/helpers": {
    COMPLETE_SAMPLE_LIMIT: 15 * 1024 * 1024,
    dump: noop, dumpError: console.error, hashContent: String, hashContentAsync: String, hashFileWithSize: async () => ({ hash: "a", size: 1 }),
    getSafeCtime: s => s.ctime, isExternalDocumentPath: () => false, isPathExcluded: () => false, isLargeBinarySyncRisk: () => false,
    isPathInConfigSyncDirs: p => p.startsWith(".obsidian/"),
    configIsPathExcluded: () => false, isInWhitelist: () => true,
    readFileSnapshot: async () => ({ ...stat, text: "a", hash: "a" }),
    showSyncNotice: (message, ms, opts) => notices.push(opts.tone),
  },
};
function load(name) {
  const source = readFileSync(new URL("../src/lib/sync/" + name + ".ts", import.meta.url), "utf8");
  const out = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  runInNewContext(out.outputText, {
    exports, require: id => mocks[id] ?? {}, window: { setTimeout: () => 1, clearTimeout: noop },
  }, {filename: name});
  return mocks["./" + name] = exports;
}
const { SyncState } = load("sync_state");
const { SyncLogManager } = load("sync_log_manager");
for (const name of ["operator_file", "operator_note", "operator_config", "websocket_action"]) load(name);
const { retrySingleFile } = load("operator");

for (const [path, action, ack] of [
  ["note.md", "NoteModify", "NoteModifyAck"],
  ["photo.jpg", "FileUploadCheck", "FileUploadAck"],
  [".obsidian/app.json", "SettingModify", "SettingModifyAck"],
]) {
  test("manual retry waits for " + ack + " before resolving failed logs", async () => {
    const state = new SyncState();
    const f = new TFile(path);
    let admit = false, sent = false;
    const attempts = [];
    const plugin = Object.assign(state, {
      syncState: state, settings: { vault: "sandbox", syncEnabled: true, configSyncEnabled: true },
      app: { vault: { getAbstractFileByPath: () => f, getFileByPath: () => f, read: async () => "a",
        adapter: { exists: async () => true, stat: async () => stat } } },
      lockManager: { withLock: (_, task) => task() },
      concurrencyLimiter: { waitForSlot: async () => admit, releaseSlot: noop },
      fileHashManager: { getPathHash: () => null, getValidHashEntry: () => ({hash: "a", size: 1}) },
      localStorageManager: { savePending: noop, syncPathPrefix: "__virtual__/" },
      getClientName: () => "sandbox", addIgnoredConfigFile: noop, removeIgnoredConfigFile: noop,
      websocket: { isAuth: true, isConnected: () => true, ws: {readyState: 1},
        SendMessage: async a => { attempts.push(a); return sent; } },
    });
    const logs = SyncLogManager.getInstance();
    logs.init(plugin);
    const entry = { path, type: "receive", vault: "sandbox" };
    const add = row => logs.addOrUpdateLog({...entry, ...row}, {skipPersist: true});
    add({id: path, action: "TransferRetry", status: "error", type: "info"});
    const resolved = () => !!logs.getLogs().find(row => row.id === path).resolvedAt;

    assert.equal(await retrySingleFile(plugin, path), false);
    assert.equal(notices.at(-1), "warning");
    assert.deepEqual(attempts, []);
    admit = true;
    assert.equal(await retrySingleFile(plugin, path), false);
    assert.deepEqual(attempts, [action]);
    assert.equal(resolved(), false);
    sent = true;
    assert.equal(await retrySingleFile(plugin, path), true);
    assert.equal(notices.at(-1), "info");
    assert.equal(resolved(), false);
    add({id: "error-" + path, action: ack, status: "error"});
    add({id: "other-" + path, action: ack, status: "success", vault: "other"});
    assert.equal(resolved(), false);
    add({id: "ok-" + path, action: ack, status: "success"});
    assert.equal(resolved(), true);
    logs.dispose();
  });
}

for (const path of ["cached.md", ".obsidian/app.json"]) {
  test("unchanged local retry verifies remote bytes without uploading: " + path, async () => {
    const config = path.endsWith(".json");
    const protocol = mocks["./vnext_protocol"];
    const bytes = new TextEncoder().encode("a").buffer;
    let head = {path, exists:true, deleted:false, lastTime:42, mtime:123, revision:protocol.computeRevision(42,123,"b")};
    let checks = 0, writes = 0;
    mocks["./vnext_protocol"] = {...protocol, supportsResourceHeads: () => true,
      hydrateResourceHeads: async () => { checks++; return new Map([[path, head]]); }};
    const op = load("operator");
    const state = new SyncState(), file = new TFile(path);
    const plugin = Object.assign(state, {
      syncState:state, settings:{vault:"sandbox",syncEnabled:true,configSyncEnabled:true},
      app:{vault:{getAbstractFileByPath:()=>file,getFileByPath:()=>file,read:async()=>"a",
        adapter:{exists:async()=>true,stat:async()=>stat,readBinary:async()=>bytes}}},
      lockManager:{withLock:(_,task)=>task()},
      concurrencyLimiter:{waitForSlot:async()=>true,releaseSlot:noop},
      fileHashManager:{getPathHash:()=>"a"},configHashManager:{getPathHash:()=>"a",getConfirmedHash:()=>"a"},
      localStorageManager:{savePending:noop,syncPathPrefix:"__virtual__/"},
      getClientName:()=>"sandbox",websocket:{isAuth:true,isConnected:()=>true,ws:{readyState:1},
        SendMessage:async()=>{writes++;return true;}},
    });
    plugin.lastSyncMtime.set(path,123);
    const logs = SyncLogManager.getInstance();
    logs.init(plugin);
    logs.addOrUpdateLog({id:path,type:"send",path,action:config?"ConfigModify":"NoteModify",status:"warning"},{skipPersist:true});
    const retry = () => op.retrySingleFile(plugin,path,config?"config":"note");
    try {
      assert.equal(await retry(),false);
      assert.equal(checks,1);
      assert.ok(!logs.getLogs().find(log=>log.id === path).resolvedAt);
      head = {...head, revision:protocol.computeRevision(42,123,"a")};
      assert.equal(await retry(),true);
      assert.equal(checks,2);
      assert.equal(writes,0);
      assert.ok(logs.getLogs().find(log=>log.id === path).resolvedAt);
    } finally {
      logs.dispose();
      mocks["./vnext_protocol"] = protocol;
    }
  });
}

test("ordinary sync verifies externally fixed content without clearing unrelated or newer failures", async () => {
  const protocol = mocks["./vnext_protocol"];
  const logs = new SyncLogManager();
  const state = new SyncState();
  const bytes = new TextEncoder().encode("a").buffer;
  const plugin = {
    syncState:state, settings:{vault:"sandbox",api:"local",syncEnabled:true,configSyncEnabled:true},
    app:{vault:{adapter:{stat:async()=>stat,readBinary:async()=>bytes}}},
    localStorageManager:{syncPathPrefix:"__virtual__/"},getClientName:()=>"test",
    websocket:{isAuth:true,ws:{}},
  };
  logs.init(plugin);
  const add = (path,action,status="error",id=path) =>
    logs.addOrUpdateLog({id,path,type:"receive",action,status},{skipPersist:true});
  add("fixed.md","NoteModify");
  add("different.md","NoteModify");
  add("locked.md","NoteModify");
  add("moved.md","NoteRename");
  add(".obsidian/app.json","ConfigModify","warning");
  add("photo.jpg","FileDownload");
  state.conflictedPaths.add("locked.md");
  const original = mocks["./sync_log_manager"];
  mocks["./sync_log_manager"] = {SyncLogManager:{getInstance:()=>logs}};
  mocks["./vnext_protocol"] = {...protocol,supportsResourceHeads:()=>true,
    hydrateResourceHeads:async (_,kind,paths)=>{
      if (kind === "note") add("fixed.md","NoteModify","error","newer");
      return new Map(paths.map(path=>[path,{path,exists:true,deleted:false,lastTime:42,mtime:123,
        revision:protocol.computeRevision(42,123,path==="different.md"?"b":"a")}]));
    }};
  try {
    const op=load("operator");
    await op.verifyOpenIssues(plugin,["note","file","setting"]);
    const closed=id=>!!logs.getLogs().find(log=>log.id===id).resolvedAt;
    for (const id of ["fixed.md","photo.jpg",".obsidian/app.json"]) assert.ok(closed(id),id);
    for (const id of ["different.md","moved.md","locked.md","newer"]) assert.ok(!closed(id),id);
  } finally {
    logs.dispose();
    mocks["./sync_log_manager"]=original;
    mocks["./vnext_protocol"]=protocol;
  }
});

test("background checks rotate, skip large and in-flight files, and stop on scope change", async () => {
  const protocol = mocks["./vnext_protocol"];
  const original = mocks["./sync_log_manager"];
  const logs = new SyncLogManager();
  const state = new SyncState();
  const reads = [], requests = [];
  let switchVault = false;
  const plugin = {
    syncState: state, settings: {vault:"sandbox", api:"local", syncEnabled:true},
    fileDownloadSessions:state.fileDownloadSessions,
    app:{vault:{adapter:{
      stat:async path=>path==="big.bin" ? {...stat,size:15*1024*1024+1} : stat,
      readBinary:async path=>{reads.push(path);return new TextEncoder().encode("a").buffer;},
    }}},
    localStorageManager:{loadPending:()=>new Map([["interrupted.bin","{}"]])},
    getClientName:()=>"test", websocket:{isAuth:true,ws:{}},
  };
  logs.init(plugin);
  const add = path => logs.addOrUpdateLog({id:path,path,type:"receive",action:"FileDownload",status:"error"},{skipPersist:true});
  const closed = path => !!logs.getLogs().find(row=>row.id===path).resolvedAt;
  state.fileDownloadSessions.set("session-id",{path:"active.bin"});
  state.pendingFileDeleteAcks.add("deleting.bin");
  state.pendingFileRenames.push({oldPath:"old.bin",newPath:"new.bin"});
  const deferred = ["active.bin","interrupted.bin","big.bin","deleting.bin","old.bin","new.bin"];
  for (const path of deferred) add(path);
  for (let i=0;i<17;i++) add(i+".bin");
  mocks["./sync_log_manager"] = {SyncLogManager:{getInstance:()=>logs}};
  mocks["./vnext_protocol"] = {...protocol,supportsResourceHeads:()=>true,
    hydrateResourceHeads:async (_,kind,paths)=>{
      requests.push(...paths);
      if (switchVault) plugin.settings.vault = "other";
      return new Map(paths.map(path=>[path,{path,exists:true,lastTime:42,mtime:123,
        revision:protocol.computeRevision(42,123,"a")}]));
    }};
  try {
    const op = load("operator");
    const check = () => op.verifyOpenIssues(plugin,["file"]);
    for (let i=0;i<5;i++) {
      const before = requests.length;
      await check();
      assert.ok(requests.length-before <= 8);
    }
    for (let i=0;i<17;i++) assert.ok(closed(i+".bin"));
    for (const path of deferred) {
      assert.equal(closed(path),false,path);
      assert.ok(!reads.includes(path),path);
    }
    state.fileDownloadSessions.clear();
    await check();
    assert.ok(closed("active.bin"));
    add("old-scope.bin");
    switchVault = true;
    await check();
    assert.ok(!closed("old-scope.bin"));
    assert.ok(!reads.includes("old-scope.bin"));
  } finally {
    logs.dispose();
    mocks["./sync_log_manager"]=original;
    mocks["./vnext_protocol"]=protocol;
  }
});
