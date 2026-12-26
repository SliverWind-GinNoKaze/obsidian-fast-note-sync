import { waveModules } from "./wave-fixture.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

let locale = "zh-cn";
const modules = {...waveModules,obsidian:{moment:{locale:() => locale}}, "../utils/helpers":{}};
function load(name) {
  if (modules[name]) return modules[name];
  const source = readFileSync(new URL("../"+name+".ts",import.meta.url),"utf8");
  const {outputText} = ts.transpileModule(source,{compilerOptions:{
    module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2022
  }});
  const exports = {};
  runInNewContext(outputText,{exports,require:load,window:{setTimeout,clearTimeout}});
  return modules[name] = exports;
}
const lang = modules["../../i18n/lang"] = load("src/i18n/lang");

test("scan, retry, protocol and unknown actions never expose translation keys", () => {
  for (locale of Object.keys(lang.localeMap)) {
    for (const action of ["ConfigScanStats","TransferRetry","ScanRetry","ScanExcluded","RateLimited",
      "NoteDeleteConflict","SettingSyncPageAck","SyncTimeout","SyncFailed","FutureUnknownAction"]) {
      for (const developer of [false,true]) {
        const label = lang.logActionLabel(action, developer);
        assert.ok(label && !label.includes("ui."),locale+" "+action);
        if (action !== "FutureUnknownAction") assert.notEqual(label,lang.$("ui.log.action.Other"));
      }
    }
  }
  locale = "zh-cn";
  assert.equal(lang.logActionLabel("ConfigScanStats",false),"配置检索统计");
  assert.equal(lang.logMessageLabel("ui.log.action.ConfigScanStats"),"配置检索统计");
  assert.match(lang.logMessageLabel("ui.log.error_code.305"),/305/);
  assert.match(lang.logMessageLabel("ui.log.error_code.987"),/987/);
  assert.equal(lang.logMessageLabel("notes/ui.log.test.md"),"notes/ui.log.test.md");
  assert.equal(lang.logMessageLabel('{"value":"ui.log.x"}'),'{"value":"ui.log.x"}');
});

test("server error details are translated without losing the code or the path", () => {
  locale = "zh-cn";
  const logs = load("src/lib/sync/sync_log_manager").SyncLogManager.getInstance();
  try {
    logs.logReceivedMessage("FileUploadCheck",{code:305,message:"ui.service.unknown",data:{path:"ui.log.demo.md"}},"incremental");
    const [log] = logs.getLogs();
    assert.equal(log.status,"error");
    assert.equal(log.path,"ui.log.demo.md");
    assert.match(log.message,/305/);
    assert.doesNotMatch(log.message,/ui\./);
  } finally { logs.dispose(); }
});

test("composite wire messages retain status, filenames and structured payloads", () => {
  for (locale of Object.keys(lang.localeMap)) {
    const msg = lang.logMessageLabel("[HTTP 305] ui.service.unknown · ui.log.action.ConfigScanStats：ui.log.error_code.987");
    assert.doesNotMatch(msg,/ui\./);
    assert.match(msg,/HTTP 305/);
    assert.match(msg,/987/);
    for (const body of ['file: ui.log.demo.md','notes/ui.log.demo.md','{"message": "ui.service.unknown"}']) {
      assert.equal(lang.logMessageLabel(body),body);
    }
  }
});
