import { waveModules } from "./wave-fixture.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");

function normalizePath(p) {
  const parts = String(p).replace(/\\/g, "/").split("/");
  const out = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

function loadModule(relPath, requireStub) {
  const sourcePath = path.join(root, relPath);
  const source = fs.readFileSync(sourcePath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  const windowObj = { setTimeout, clearTimeout };
  vm.runInNewContext(
    transpiled,
    {
      require: requireStub,
      module,
      exports: module.exports,
      console,
      window: windowObj,
      setTimeout,
      clearTimeout,
      Date,
      Math,
    },
    { filename: sourcePath },
  );
  return module.exports;
}

// ---------------------------------------------------------------------------
// 1. Portable filename validation helpers / 跨平台文件名校验辅助函数
// ---------------------------------------------------------------------------
const helpers = loadModule("src/lib/utils/helpers.ts", (id) => {
  switch (id) {
    case "obsidian":
      return {
        setIcon: () => undefined,
        Notice: class { setMessage() {} hide() {} },
        normalizePath,
        TFolder: class {},
        Platform: { isWin: false, isAndroidApp: false, isMobile: false },
        App: class {},
      };
    case "../../i18n/lang":
      return { $: (key) => key, logMessageLabel: key => key };
    case "../../main":
      return {};
    case "../sync/sync_log_manager":
      return { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: () => undefined }) } };
    case "../helpers_obsidian_bypass":
      return {
        nativeFetch: () => undefined,
        vaultDelete: () => undefined,
        dump: () => undefined,
        dumpError: () => undefined,
        setLogEnabled: () => undefined,
        logLevel: () => undefined,
      };
    default:
      throw new Error(`Unexpected require in helpers: ${id}`);
  }
});

assert.equal(helpers.getPathBaseName("folder/sub/note.md"), "note.md");
assert.equal(helpers.getPathBaseName("folder\\sub\\note.md"), "note.md");
assert.equal(helpers.getPathBaseName("bad:name.md"), "bad:name.md");

assert.equal(helpers.needsPortableFileNameFix("folder/normal.md"), false);
assert.equal(helpers.needsPortableFileNameFix("folder/bad:name.md"), true);
assert.equal(helpers.needsPortableFileNameFix('folder/bad"name.md'), true);
assert.equal(helpers.needsPortableFileNameFix("folder/trailing."), true);
assert.equal(helpers.needsPortableFileNameFix("folder/trailing "), true);
assert.equal(helpers.needsPortableFileNameFix("folder/slash/ok.md"), false);

// ---------------------------------------------------------------------------
// 2. SyncLogManager.replaceLogPath / 日志路径迁移
// ---------------------------------------------------------------------------
const logManagerModule = loadModule("src/lib/sync/sync_log_manager.ts", (id) => {
  if (Object.hasOwn(waveModules, id)) return waveModules[id];
  switch (id) {
    case "obsidian":
      return { moment: () => ({ format: () => "2026-01-01 00:00:00" }) };
    case "../../main":
      return {};
    case "../utils/redact_log": return { redactDiagnosticText: text => text };
    case "../utils/helpers":
      return { dumpError: () => undefined };
    case "../../i18n/lang":
      return { $: (key) => key, logMessageLabel: key => key };
    default:
      throw new Error(`Unexpected require in sync_log_manager: ${id}`);
  }
});

const { SyncLogManager } = logManagerModule;
const manager = SyncLogManager.getInstance();
manager.addLog("receive", "FileSyncRename", undefined, "success", "folder/old:name.md");
manager.addLog("receive", "NoteSyncModify", undefined, "success", "folder/unrelated.md");

assert.equal(manager.replaceLogPath("folder/old:name.md", "folder/new-name.md"), 1);
assert.equal(manager.getLogs().find((log) => log.path === "folder/new-name.md")?.path, "folder/new-name.md");
assert.ok(manager.getLogs().some((log) => log.path === "folder/unrelated.md"));
assert.equal(manager.replaceLogPath("folder/old:name.md", "folder/new-name.md"), 0);
assert.equal(manager.replaceLogPath("folder/new-name.md", "folder/New-Name.md"), 1);
assert.equal(manager.getLogs().find((log) => log.path === "folder/New-Name.md")?.path, "folder/New-Name.md");
// Resolve only the matching unread row. A previously seen error or an
// entry in another vault cannot remove a new warning from this vault.
const fake = { settings:{vault:"a"}, getClientName:() => "test" };
manager.init(fake);
const update = (id, status, vault = "a") => manager.addOrUpdateLog({
  id, status, vault, action:"ConfigScan", type:"info"
});
update("seen","error");
manager.markFailedSeen();
update("other","error","b");
update("new","error");
update("seen","success");
assert.equal(manager.getUnreadFailedCount(),1);
update("new","success");
assert.equal(manager.getUnreadFailedCount(),0);
manager.markFailedSeen();
fake.settings.vault = "b";
assert.equal(manager.getUnreadFailedCount(),1);
manager.MAX_FAILED_LOGS = 2;
update("one","error","b");
update("two","error","b");
assert.equal(manager.getUnreadFailedCount(),2);
update("one","cancelled","b");
assert.equal(manager.getUnreadFailedCount(),1);
manager.dispose();


const history = new SyncLogManager();
const host = {settings:{vault:"Work",api:"https://work.example"},getClientName:()=>"test"};
history.init(host);
const record = (id,action,type="receive",status="error",path="a.json") =>
  history.addOrUpdateLog({id,action,type,path,status});
const row = id => history.getLogs().find(x=>x.id===id);
record("write","ConfigModify");
record("send","ConfigModify","send");
history.markFailedSeen();
assert.equal(row("write").resolvedAt,undefined);
record("sendAck","SettingModifyAck","receive","success");
assert.ok(row("send").resolvedAt);
assert.equal(row("write").resolvedAt,undefined);
record("apply","ConfigAppliedLive","receive","success");
assert.ok(row("write").resolvedAt);
record("retry","FileUploadCheck");
record("local","FileUpload","send","success");
record("wrong","FileUploadAck","receive","success","b.json");
host.settings.api="https://other.example";
record("other-server","FileUploadAck","receive","success");
host.settings.api="https://work.example";
assert.equal(history.getUnreadFailedCount(),1);
record("accepted","FileUploadAck","receive","success");
assert.equal(history.getUnreadFailedCount(),0);
assert.equal(row("retry").status,"error");
assert.ok(row("retry").resolvedAt);
record("repeat","FileUploadCheck");
assert.equal(history.getUnreadFailedCount(),1);
assert.equal(row("repeat").resolvedAt,undefined);
history.logReceivedMessage("Authorization",{code:305},"full");
history.logReceivedMessage("Authorization",{code:200},"full");
assert.equal(history.getUnreadFailedCount(),1);
record("scan","ScanRetry","info");
history.resolveFailures(["ScanRetry"],"a.json");
assert.ok(row("scan").resolvedAt);
assert.equal(history.getUnreadFailedCount(),1);
record("conflict","NoteManualMergeConflict");
record("acked","NoteModifyAck","receive","success");
assert.equal(row("conflict").resolvedAt,undefined);
history.resolveFailures(["NoteManualMergeConflict"],"a.json");
assert.ok(row("conflict").resolvedAt);
history.dispose();

const retryLog = new SyncLogManager();
retryLog.init(host);
const ids=["a","b"].map(path=>retryLog.addLog("info","ScanRetry","read failed","error",path));
retryLog.addOrUpdateLog({id:"hashing-round",type:"info",action:"VaultScanning_incremental",status:"error",failureIds:ids});
assert.equal(retryLog.scanFailuresFor("round",3),undefined);
retryLog.addOrUpdateLog({id:"summary",type:"info",action:"SyncSummary",status:"error",failureIds:retryLog.scanFailuresFor("round",2)});
retryLog.resolveFailures(["ScanRetry"],"a");
assert.equal(retryLog.getUnreadFailedCount(),3);
retryLog.resolveFailures(["ScanRetry"],"b");
assert.equal(retryLog.getUnreadFailedCount(),0);
assert.ok(retryLog.getLogs().every(row=>row.resolvedAt && row.status==="error"));
retryLog.dispose();
console.log("sync-log-rename.test.mjs: all checks passed");

// The review must use the status produced by the log manager. A transfer action
// alone is not evidence of a failure, even with a session ID and a local path.
{
  const { recoveryChoices } = await import("../src/lib/ui/log_recovery.ts");
  const session = new SyncLogManager();
  session.init(host);
  const state = {connected:true,conflict:false,local:true,config:false,folder:false,http:false};
  const choices = () => recoveryChoices(session.getLogs()[0],state,["pull","push"]);
  const path = "demo.png";
  for (const action of ["FileUpload","FileDownload"]) {
    session.logReceivedMessage(action,{code:200,status:true,data:{path,sessionId:action}},"full");
    assert.equal(session.getLogs()[0].status,"pending");
    assert.deepEqual(choices(),[]);
  }
  session.addLog("receive","FileDeleteVariantSkipped",undefined,"success",path);
  assert.deepEqual(choices(),[]);
  session.addLog("receive","FolderRenameSkipped",undefined,"cancelled","Folder");
  assert.deepEqual(choices(),[]);
  session.logReceivedMessage("FileCommitAck",{code:462,status:false,data:{path}},"full");
  assert.equal(session.getLogs()[0].status,"error");
  assert.deepEqual(choices(),["verify","retry","pull","push"]);
  session.dispose();
}

{
  const batch = new SyncLogManager();
  batch.init({settings:{vault:"Work",api:"https://work.example"},getClientName:()=>"test"});
  const add = (id,action,path,code,status="error",vault="Work") =>
    batch.addOrUpdateLog({id,action,path,status,code,type:"receive",vault},{skipPersist:true});
  const closed = id => !!batch.getLogs().find(r=>r.id===id).resolvedAt;
  add("first","NoteModify","one.md",433);
  add("again","NoteModify","one.md",433);
  add("other","NoteModify","two.md",433);
  add("elsewhere","NoteModify","one.md",433,"error","Other");
  add("local","NoteModify","one.md");
  add("config","ConfigModify",".obsidian/app.json");
  add("metadata","ConfigMtime",".obsidian/app.json");
  add("round","SyncEnd",undefined,200,"success");
  assert.ok(!closed("first"));
  add("ack","NoteModifyAck","one.md",200,"success");
  assert.ok(closed("first") && closed("again"));
  for(const id of ["other","elsewhere","local","config","metadata"]) assert.ok(!closed(id),id);
  add("applied","ConfigAppliedScan",".obsidian/app.json",200,"success");
  assert.ok(closed("config") && closed("metadata"));
  assert.ok(!closed("other"));
  batch.dispose();
}

{
  const manager = new SyncLogManager();
  const plugin = {settings:{vault:"Work",api:"https://one.example"},syncState:{activeSyncContext:"A"},getClientName:()=>"local"};
  manager.init(plugin);
  const add = (id, status, action = "ConfigModify", extra = {}) =>
    manager.addOrUpdateLog({id, type:"send", path:"settings.json", action, status, ...extra}, {skipPersist:true});
  const row = id => manager.getLogs().find(log=>log.id === id);
  const counts = {config:1,note:0,attachment:0,folder:0};
  add("error","error");
  add("warning","warning");
  const ids = manager.roundIssues("A", counts, counts);
  assert.deepEqual([...ids],["error","warning"]);
  assert.equal(manager.roundIssues("B", counts, counts), undefined);
  assert.equal(manager.roundIssues("A", {...counts, config:2}, counts), undefined);
  add("summary","error","SyncSummary",{type:"info",path:undefined,failureIds:ids});
  plugin.syncState.activeSyncContext = "B";
  add("later","error");
  const verified = new Set(manager.openPathIssues().filter(log => log.issueContext === "A"));
  plugin.settings.api = "https://other.example";
  assert.equal(manager.resolveFailuresMatching((_, log) => verified.has(log)), 0);
  plugin.settings.api = "https://one.example";
  assert.equal(manager.resolveFailuresMatching((_, log) => verified.has(log) && log.status === "warning"), 1);
  assert.ok(row("warning").resolvedAt);
  assert.ok(!row("summary").resolvedAt && !row("error").resolvedAt && !row("later").resolvedAt);
  assert.equal(manager.resolveFailuresMatching((_, log) => verified.has(log)), 1);
  assert.ok(row("summary").resolvedAt);
  assert.equal(row("error").status,"error");
  assert.equal(row("warning").status,"warning");
  assert.ok(!row("later").resolvedAt);
  manager.dispose();
}
