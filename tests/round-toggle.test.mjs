import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { vnextProtocol } from "./vnext-protocol-loader.mjs";

const noop = () => {};
const modules = {
  "./vnext_protocol": vnextProtocol,
  obsidian: { Plugin: class {} },
  "../../i18n/lang": { $: key => key },
  "../utils/helpers": { dump: noop },
  "./lib/utils/helpers": { setLogEnabled: noop },
  "./operator_file": { resetFileDownloadSessions: noop, failStalledFileDownloadSessions: noop },
  "./sync_log_manager": { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: noop }) } },
};
function load(file) {
  const source = readFileSync(new URL("../src/" + file + ".ts", import.meta.url), "utf8");
  const exports = {};
  runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, {
    exports, require: id => modules[id] ?? {},
    window: { setTimeout: () => 1, clearTimeout: noop, clearInterval: noop },
    WebSocket: { OPEN: 1 },
  });
  return exports;
}
const { SyncState } = load("lib/sync/sync_state");
const { SyncProgressTracker } = load("lib/sync/sync_progress_tracker");
const op = modules["./lib/sync/operator"] = load("lib/sync/operator");
const { default: FastSync } = load("main");

function round(type) {
  const s = new SyncState();
  s.isSyncing = true;
  s.activeSyncContext = "round";
  s.pendingSyncEndTimestamps[type] = 987;
  s.pendingNoteModifies.set("local.md", "keep");
  const tracker = new SyncProgressTracker();
  tracker.reset([type]);
  tracker.finishSearch();
  tracker.setDownloadTotal(type, 2);
  tracker.recordUploadComplete(type);
  const meta = new Map();
  return Object.assign(s, {
    syncState: s, progressTracker: tracker, syncPageStateMap: new Map(),
    settings: { syncEnabled: true, configSyncEnabled: true }, websocket: { unRegister: noop },
    localStorageManager: { getMetadata: k => meta.get(k) ?? 123, setMetadata: (k,v) => meta.set(k,v) },
    meta, resetSyncTasks: () => s.resetSession(), concurrencyLimiter: { clear: noop },
    updateStatusBar: value => { s.status = value; }, statusBarManager: { updateConflictBadge: noop },
    configManager: { flushPendingChanges: async () => {} },
  });
}

for (const type of ["note", "file", "folder", "setting"]) {
  test("disabling " + type + " at 0/2 cancels without advancing timestamps", async () => {
    const p = round(type);
    await op.checkSyncCompletion(p);
    assert.equal(p.activeSyncContext, "round");
    p.settings[type === "setting" ? "configSyncEnabled" : "syncEnabled"] = false;
    await op.checkSyncCompletion(p, undefined, Date.now(), "stale");
    assert.equal(p.activeSyncContext, "round");
    await op.checkSyncCompletion(p);
    assert.equal(p.activeSyncContext, null);
    assert.equal(p.isSyncing, false);
    assert.equal(p.status, "ui.status.cancelled");
    assert.equal(p.pendingNoteModifies.get("local.md"), "keep");
    assert.equal(p.meta.size, 0);
    assert.equal(p.pendingSyncEndTimestamps[type], undefined);
  });
}

test("disabling then re-enabling before settings persist cannot revive a single pull", async () => {
  const p = round("note");
  p.singlePull = { type: "note", path: "other.md" };
  p.settings.syncEnabled = false;
  const gate = Promise.withResolvers();
  p.saveSettings = () => gate.promise;
  p.reloadServices = noop;
  const saving = FastSync.prototype.saveAndReloadServices.call(p, "syncEnabled");
  p.settings.syncEnabled = true;
  assert.equal(p.activeSyncContext, null);
  gate.resolve();
  await saving;
  assert.equal(p.singlePull, undefined);
  assert.equal(p.meta.size, 0);
});

test("rule reload aborts a mirror before the deletion phase", () => {
  const p = round("file");
  p.direction = "pull";
  p.mirror = { finish: () => assert.fail("unexpected mirror finish") };
  p.settings.syncEnabled = false;
  p.runApi = "test";
  p.settings.api = p.settings.apiToken = "test";
  FastSync.prototype.reloadServices.call(p, true, "syncEnabled");
  assert.equal(p.activeSyncContext, null);
  assert.equal(p.direction, undefined);
  assert.equal(p.meta.size, 0);
});

test("a switch outside the active scope leaves completion intact", async () => {
  const p = round("setting");
  p.settings.syncEnabled = false;
  await op.checkSyncCompletion(p);
  assert.equal(p.activeSyncContext, "round");
  p.progressTracker.recordPageProgress("setting", 0, 2, true);
  p.progressTracker.recordCompleted("setting", 0);
  p.progressTracker.recordCompleted("setting", 0);
  await op.checkSyncCompletion(p);
  assert.equal(p.meta.get("lastConfigSyncTime"), 987);
  assert.equal(p.status, "ui.status.completed");
});
