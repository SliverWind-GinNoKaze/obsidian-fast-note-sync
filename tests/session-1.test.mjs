import { waveModules } from "./wave-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const noop = () => {};
const cleared = [], logs = [], notices = [];
const mocks = {
  "../utils/helpers": { dump: noop, showSyncNotice: text => notices.push(text) },
  "./sync_log_manager": { SyncLogManager: { getInstance: () => ({ addLog: (...args) => logs.push(args) }) } },
  "./operator_note": { clearAllNoteAckWatchdogs: noop },
  "./operator_config": { clearAllConfigAckWatchdogs: noop },
  "./operator_folder": { clearPendingFolderRenames: noop },
  "./operator_file": {
    clearAllFileAckWatchdogs: noop, clearUploadQueue: noop, failStalledFileDownloadSessions: noop,
    resetFileDownloadSessions: plugin => plugin.fileDownloadSessions.clear(),
  },
  "../../i18n/lang": { $: key => key },
  ...waveModules,
};
function load(name) {
  const source = readFileSync(new URL("../src/lib/sync/" + name + ".ts", import.meta.url), "utf8");
  const exports = {};
  runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, {
    exports, require: id => mocks[id] ?? {}, WebSocket: { OPEN: 1 },
    window: { clearTimeout: noop, clearInterval: id => cleared.push(id), setTimeout: () => 123 },
  });
  return mocks["./" + name] = exports;
}
const { SyncState } = load("sync_state");
const { checkSyncCompletion } = load("operator");
const { WebSocketManager } = load("websocket_manager");

for (const [direction, phase, age] of [["pull", "upload", 46_000], ["push", "download", 301_000]]) {
  test("temporary " + direction + " returns to paused state after " + phase + " timeout", async () => {
    cleared.length = logs.length = notices.length = 0;
    const state = new SyncState();
    const ws = Object.create(WebSocketManager.prototype);
    const closed = [];
    const start = Date.now() - age;
    ws.client = {
      isRegister: false, ws: { readyState: 1, bufferedAmount: 0 },
      register() { this.isRegister = true; },
      unRegister(paused) { closed.push(paused); this.isRegister = !paused; },
      triggerReconnect() { assert.fail("must remain paused"); },
    };
    const plugin = ws.plugin = Object.assign(state, {
      syncState: state, websocket: ws,
      settings: { syncEnabled: true, api: "test", apiToken: "test", vault: "test" },
      syncPageStateMap: new Map(), resetSyncTasks: () => state.resetSession(),
      progressTracker: {
        getPhase: () => phase, getLastActivityTime: () => start,
        forceComplete: success => assert.ok(!success),
      },
      concurrencyLimiter: { clear: noop },
      updateStatusBar: message => { state.status = message; },
    });
    await ws.runOneWay(direction);
    assert.equal(ws.oneWayPending, true);
    state.activeSyncContext = "mirror";
    state.direction = direction;
    state.onRoundEnd = () => ws.endTemporary();
    state.isSyncing = true;
    state.progressCheckIntervalId = 12;
    state.pendingNoteModifies.set("keep.md", "hash");
    state.pendingDeleteNotePaths.add("del.md");
    state.fileDownloadSessions.set("active", {});
    await checkSyncCompletion(plugin, 12, start, "mirror");
    assert.equal(state.activeSyncContext, null);
    assert.equal(state.direction, undefined);
    assert.equal(state.onRoundEnd, undefined);
    assert.equal(state.isSyncing, false);
    assert.equal(state.isSyncRequesting, false);
    assert.equal(state.fileDownloadSessions.size, 0);
    assert.equal(state.progressCheckIntervalId, null);
    assert.deepEqual(cleared, [12]);
    assert.equal(ws.oneWayPending, false);
    assert.equal(ws.isRegister, false);
    assert.deepEqual(closed, [true]);
    assert.equal(state.pendingNoteModifies.get("keep.md"), "hash");
    assert.equal(state.pendingDeleteNotePaths.has("del.md"), true);
    assert.match(state.status, /暂停/);
    assert.equal(notices.at(-1), state.status);
    assert.deepEqual(logs, [["info", "SyncTimeout", state.status, "error"]]);
    await ws.runOneWay(direction);
    assert.equal(ws.oneWayPending, true);
    ws.unRegister(true);
  });
}
