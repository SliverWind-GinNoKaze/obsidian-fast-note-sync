import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { vnextProtocol } from "./vnext-protocol-loader.mjs";

const noop = () => {};
let id = 0;
const modules = {
  "./vnext_protocol": vnextProtocol,
  obsidian: {normalizePath: p => p},
  "./operator_file": {resetFileDownloadSessions: noop},
  "../utils/helpers": {
    dump: noop, safeStringify: JSON.stringify, showSyncNotice: noop, conflictDirectory: () => ".conflicts",
    generateUUID: () => "round-" + ++id,
  },
  "../../i18n/lang": {$: key => key},
  "./sync_log_manager": {SyncLogManager: {getInstance: () => ({
    addLog: noop, addOrUpdateLog: noop, logReceivedMessage: noop,
  })}},
};
function load(name) {
  const src = readFileSync(new URL("../src/lib/sync/" + name + ".ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(src, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}});
  const exports = {};
  runInNewContext(outputText, {exports, require: key => modules[key] ?? {}, window: {clearInterval: noop}});
  modules["./" + name] = exports;
  return exports;
}
const {SyncState} = load("sync_state");
const {handleSync, cancelSync, consumeQueuedManualSync} = load("operator");
const {WebSocketManager} = load("websocket_manager");
function fixture() {
  const state = new SyncState();
  const starts = [];
  const p = Object.assign(state, {
    syncState: state, app: {vault: {adapter: {exists: async () => false}}},
    settings: {vault: "sample", api: "local", manualSyncEnabled: true, configSyncEnabled: true, syncEnabled: true},
    progressTracker: {forceComplete: noop, reset: types => {
      starts.push([Array.from(types).join(","), p.currentSyncType]);
      throw new Error("simulated scan failure");
    }},
    resetSyncTasks: () => state.resetSession(), localStorageManager: {clearPending: noop},
    websocket: {isAuth: true, isConnected: () => true, isRegister: true},
    concurrencyLimiter: {clear: noop}, syncPageStateMap: new Map(), updateStatusBar: noop,
  });
  const manager = Object.assign(Object.create(WebSocketManager.prototype), {
    plugin: p, client: p.websocket, hasAppliedStartupDelay: true, currentStartHandleId: 0,
    areStorageManagersReady: () => true,
  });
  return {p, starts, manager};
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test("scan failure starts the scoped manual request only once even if it fails too", async () => {
  const { p, starts } = fixture();
  const a = handleSync(p, true, "note");
  await handleSync(p, false, "config", undefined, true);
  await a;
  await tick();
  assert.deepEqual(starts, [["note,folder,file", "incremental"], ["setting", "full"]]);
  assert.equal(consumeQueuedManualSync(p), false);
  assert.equal(p.isSyncing, false);
});

test("a protocol error preserves the queued request and waits for auth if disconnected", async () => {
  const {p, starts, manager} = fixture();
  p.isSyncing = true;
  p.activeSyncContext = "active";
  await handleSync(p, true, "config");
  assert.equal(consumeQueuedManualSync(p), false);
  manager.handleStructuredMessage("NoteSyncPage", {context: "active", code: 500, message: "failed"});
  p.websocket.isAuth = false;
  await tick();
  assert.deepEqual(starts, []);
  p.websocket.isAuth = true;
  await manager.StartHandle();
  await tick();
  assert.deepEqual(starts, [["setting", "incremental"]]);
  assert.equal(consumeQueuedManualSync(p), false);
});

for (const reason of ["cancel", "unload", "switch"]) {
  test("discard queued work on " + reason, async () => {
    const {p, starts} = fixture();
    p.isSyncing = true;
    await handleSync(p, true, "config");
    if (reason === "cancel") cancelSync(p);
    if (reason === "unload") p.unloaded = true;
    if (reason === "switch") p.settings.vault = "other";
    p.isSyncing = false;
    assert.equal(consumeQueuedManualSync(p), false);
    p.unloaded = false;
    p.settings.vault = "sample";
    assert.equal(consumeQueuedManualSync(p), false);
    await tick();
    assert.deepEqual(starts, []);
  });
}
