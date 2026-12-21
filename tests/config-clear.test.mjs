import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const noop = () => {};
const mocks = {
  "../utils/helpers": { dump: noop, showSyncNotice: noop },
  "../../i18n/lang": { $: key => key },
  "./operator_file": { failStalledFileDownloadSessions: noop },
  "./sync_log_manager": { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: noop }) } },
};
function load(name) {
  const source = readFileSync(new URL("../src/lib/sync/" + name + ".ts", import.meta.url), "utf8");
  const exports = {};
  runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, {
    exports, WebSocket: { OPEN: 1 }, require: id => mocks[id] ?? {},
    window: { setTimeout: () => 1, clearTimeout: noop, clearInterval: noop },
  }, { filename: name });
  return mocks["./" + name] = exports;
}
const { SyncState } = load("sync_state");
const { SyncProgressTracker } = load("sync_progress_tracker");
load("websocket_action");
load("operator_config");
const { receiveOperators, checkSyncCompletion } = load("operator");

function fixture() {
  const meta = new Map([["lastConfigSyncTime", 123]]);
  const state = new SyncState();
  const tracker = new SyncProgressTracker();
  const outcomes = [];
  state.onCompletedChange = type => tracker.recordCompleted(type, state.pendingCompletionPageIndex);
  const plugin = Object.assign(state, {
    syncState: state, progressTracker: tracker, syncPageStateMap: new Map(),
    settings: { configSyncEnabled: true, syncEnabled: true },
    localStorageManager: { getMetadata: key => meta.get(key), setMetadata: (key, value) => meta.set(key, value) },
    websocket: { ws: { readyState: 1, bufferedAmount: 0 } },
    configHashManager: { isReady: () => true, removeFileHashes: noop, flush: noop },
    configManager: { flushPendingChanges: async () => {} },
    smartSync: {
      finish: (_, outcome) => { outcomes.push(outcome.config); return false; },
      pausedTransfers: () => [],
    },
    statusBarManager: { updateConflictBadge: noop }, updateStatusBar: noop,
    sendSyncPageAck: noop, resetSyncTasks: () => state.resetSession(),
  });
  const begin = (context, types = ["setting"]) => {
    state.resetSession();
    state.activeSyncContext = context;
    state.isSyncing = true;
    tracker.reset(types);
    tracker.finishSearch();
  };
  const receive = (action, data) => receiveOperators.get(action)(data, plugin);
  const tick = () => checkSyncCompletion(plugin, undefined, Date.now(), state.activeSyncContext);
  return { begin, state, receive, tick, outcomes, cursor: () => meta.get("lastConfigSyncTime") };
}

for (const timing of ["before SyncEnd", "during download"]) {
  test("SettingSyncClear " + timing + " cannot finish a page or commit a stale checkpoint", async () => {
    const { begin, state, receive, tick, outcomes, cursor } = fixture();
    begin("old");
    if (timing === "before SyncEnd") await receive("SettingSyncClear", null);
    await receive("SettingSyncEnd", { context: "old", lastTime: 987, needModifyCount: 1 });
    await receive("SettingSyncPage", { context: "old", pageIndex: 0, totalCount: 1, pageSize: 50, isLast: true });
    if (timing === "during download") await receive("SettingSyncClear", null);
    await tick();
    assert.equal(state.configSyncTasks.completed, 0);
    assert.equal(state.activeSyncContext, "old");
    assert.equal(cursor(), 0);
    state.configSyncTasks.completed++;
    await tick();
    assert.equal(state.activeSyncContext, null);
    assert.equal(cursor(), 0);
    assert.deepEqual(outcomes, [false]);

    begin("new");
    await receive("SettingSyncEnd", { context: "new", lastTime: 999 });
    await tick();
    assert.equal(cursor(), 999);
    assert.deepEqual(outcomes, [false, true]);
  });
}

test("SettingSyncClear leaves an unrelated note round alone", async () => {
  const { begin, state, receive, cursor } = fixture();
  begin("notes", ["note", "folder"]);
  state.pendingSyncEndTimestamps.note = 1234;
  await receive("SettingSyncClear", null);
  assert.equal(cursor(), 0);
  assert.equal(state.activeSyncContext, "notes");
  assert.equal(state.pendingSyncEndTimestamps.note, 1234);
  assert.equal(state.pendingSyncEndTimestamps.setting, undefined);
  assert.equal(state.configSyncTasks.completed, 0);
});
