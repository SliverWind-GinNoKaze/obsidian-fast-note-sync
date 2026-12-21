import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const noop = () => {};
const modules = {
  obsidian: { TFile: class {}, normalizePath: s => s },
  "../../i18n/lang": { $: s => s },
  "../utils/helpers": {
    dump: noop, dumpError: noop, showSyncNotice: noop, hashContent: s => s,
    isPathInConfigSyncDirs: () => false, isPathExcluded: () => false,
    generateUUID: () => "retry",
  },
  "./operator_config": { configRead: (_path, read) => read() },
  "./operator_file": { failStalledFileDownloadSessions: noop },
  "./operator_note": { receiveNoteSyncModify(data, plugin) {
    plugin.applied.push(data.path);
    plugin.syncState.appliedNote.modify++;
    plugin.recordSyncCompleted("note", data.pageIndex);
  }},
};
function load(name) {
  const src = fs.readFileSync(new URL("../src/lib/sync/" + name + ".ts", import.meta.url), "utf8");
  const exports = {};
  vm.runInNewContext(ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText, {
    exports, require: id => modules[id] ?? {}, WebSocket: { OPEN: 1 },
    window: { setInterval: () => 1, clearInterval: noop, setTimeout: () => 2, clearTimeout: noop },
  });
  return modules["./" + name] = exports;
}

const resolved = [];
modules["./sync_log_manager"] = { SyncLogManager: { getInstance: () => ({
  logReceivedMessage: noop, logSentMessage: noop, addLog: noop,
  resolveFailures: (_actions, path) => resolved.push(path),
}) } };
load("websocket_action");
const { SyncState } = load("sync_state");
const { SyncProgressTracker } = load("sync_progress_tracker");
const op = load("operator");
const { WebSocketManager } = load("websocket_manager");

function fixture(sent = true) {
  resolved.length = 0;
  const state = new SyncState();
  const tracker = new SyncProgressTracker();
  const manager = Object.create(WebSocketManager.prototype);
  const acks = [], requests = [];
  const plugin = {
    syncState: state, websocket: manager, progressTracker: tracker,
    settings: { vault: "test", syncEnabled: true, configSyncEnabled: true },
    app: { vault: { getAbstractFileByPath: () => null, adapter: { exists: async () => false } } },
    applied: [], syncPageStateMap: new Map(), fileDownloadSessions: new Map(),
    resetSyncTasks: () => state.resetSession(), updateStatusBar: noop,
    get noteSyncTasks() { return state.noteSyncTasks; },
    get fileSyncTasks() { return state.fileSyncTasks; },
    get configSyncTasks() { return state.configSyncTasks; },
    get folderSyncTasks() { return state.folderSyncTasks; },
    localStorageManager: { getMetadata: () => 0 },
    configManager: { flushPendingChanges: async () => {} },
    recordSyncCompleted: (kind, index) => tracker.recordCompleted(kind, index),
    sendSyncPageAck: (kind, index) => acks.push([kind, index]),
  };
  state.pendingDeleteNotePaths.add("another.md");
  state.pendingNoteModifies.set("pending.md", "h");
  tracker.onPageComplete = plugin.sendSyncPageAck;
  manager.plugin = plugin;
  manager.client = {
    isAuth: true, isConnected: () => true, ws: { readyState: 1, bufferedAmount: 0 }, notifyActivity: noop,
    SendMessage: async (action, data) => { requests.push({ action, data }); return sent; }
  };
  const dispatch = (action, data, pageIndex, context = "retry") =>
    manager.handleStructuredMessage(action, { code: 200, vault: "test", data, context, pageIndex });
  return { plugin, dispatch, requests, acks, state, tracker };
}

test("Single pull uses a scoped paged session and ignores foreign items and stale ends", async () => {
  const { plugin, dispatch, requests, acks, state, tracker } = fixture();
  assert.equal(await op.retrySingleFile(plugin, "target.md"), true);
  assert.equal(requests[0].data.context, state.activeSyncContext);
  assert.equal(plugin.isSyncing, true);
  assert.deepEqual(resolved, []);
  dispatch("NoteSyncEnd", { lastTime: 123, needModifyCount: 2 });
  dispatch("NoteSyncPage", { pageIndex: 0, totalCount: 1, isLast: false });
  dispatch("NoteSyncModify", { path: "another.md" }, 1);
  assert.deepEqual(acks, [["note", -1], ["note", 0]]);
  dispatch("NoteSyncPage", { pageIndex: 1, totalCount: 1, isLast: true });
  dispatch("NoteSyncModify", { path: "target.md" }, 2);
  assert.deepEqual(plugin.applied, ["target.md"]);
  assert.equal(state.pendingSyncEndTimestamps.note, undefined);
  await op.checkSyncCompletion(plugin, 1, Date.now(), "retry");
  assert.deepEqual(resolved, ["target.md"]);
  assert.equal(state.activeSyncContext, null);
  assert.equal(state.singlePull, undefined);
  assert.equal(plugin.isSyncing, false);
  state.activeSyncContext = "new";
  tracker.reset(["note"]);
  for (const ctx of ["", "retry"]) dispatch("NoteSyncEnd", { lastTime: 999 }, 0, ctx);
  assert.equal(tracker.isTypeFullyDone("note"), false);
  assert.equal(state.pendingSyncEndTimestamps.note, undefined);
  assert.equal(state.pendingDeleteNotePaths.has("another.md"), true);
  assert.equal(state.pendingNoteModifies.get("pending.md"), "h");
});

test("Missing target or rejected transport retains the failure and releases ownership", async () => {
  for (const [category, action] of [["config", "SettingSync"], ["attachment", "FileSync"], ["note", "NoteSync"]]) {
    const { plugin, dispatch, requests, state } = fixture();
    assert.equal(await op.retrySingleFile(plugin, "missing", category), true);
    assert.equal(requests[0].action, action);
    assert.equal(requests[0].data.context, "retry");
    dispatch(action + "End", { lastTime: 23 });
    await op.checkSyncCompletion(plugin, 1, Date.now(), "retry");
    assert.equal(state.activeSyncContext, null);
    assert.deepEqual(resolved, []);
  }
  const { plugin, state } = fixture(false);
  assert.equal(await op.retrySingleFile(plugin, "missing.md"), false);
  assert.equal(state.activeSyncContext, null);
  assert.equal(plugin.isSyncing, false);
  assert.deepEqual(resolved, []);
});
