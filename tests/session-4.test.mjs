import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const noop = () => {};
let now = 10_000_000_000;
function load(name, mocks = {}) {
  const source = readFileSync(new URL("../src/lib/sync/" + name + ".ts", import.meta.url), "utf8");
  const exports = {};
  runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, {
    exports, Date: { now: () => now }, WebSocket: { OPEN: 1 },
    window: { setTimeout: () => 1, clearTimeout: noop, clearInterval: noop },
    require: id => mocks[id] ?? {
      dump: noop, $: key => key, failStalledFileDownloadSessions: noop,
      resetFileDownloadSessions: noop, SyncLogManager: { getInstance: () => ({ addLog: noop }) },
    },
  });
  return exports;
}

const { SyncState } = load("sync_state");
const { SyncProgressTracker } = load("sync_progress_tracker");
function round() {
  const prompts = [];
  class ConfirmModal {
    constructor(_a, _t, _m, accept, _yes, _no, _warning, cancel) {
      this.accept = accept;
      this.cancel = cancel;
    }
    open() { prompts.push(this); }
    close() { this.closed = true; this.cancel(); }
  }
  const op = load("operator", {
    "../../views/confirm-modal": { ConfirmModal },
    "./websocket_action": { NoteSyncEnd: "NoteSyncEnd", FileSyncEnd: "FileSyncEnd" },
  });
  const state = new SyncState();
  state.activeSyncContext = "A";
  const tracker = new SyncProgressTracker();
  tracker.reset(["note", "file", "setting"]);
  tracker.finishSearch();
  let resets = 0;
  const reset = tracker.resetSyncEndWait?.bind(tracker);
  tracker.resetSyncEndWait = () => { resets++; reset?.(); };
  const p = Object.assign(state, {
    syncState: state, progressTracker: tracker, settings: { syncEnabled: true, configSyncEnabled: true },
    localStorageManager: { getMetadata: () => 1 },
    websocket: { ws: { readyState: 1, bufferedAmount: 0 }, forceReconnectStalledSync: () => assert.fail("unexpected reconnect") },
    updateStatusBar: noop, syncTypeCompleteCount: 0,
  });
  const start = now;
  const tick = () => op.checkSyncCompletion(p, undefined, start, state.activeSyncContext);
  const end = kind => op.receiveOperators.get(kind + "SyncEnd")({
    context: state.activeSyncContext, needUploadCount: 1,
  }, p);
  return { state, tracker, prompts, tick, end, resets: () => resets };
}

test("serialized offline confirmations pause both deadlines until the last decision", async () => {
  const h = round();
  await h.tick();
  const note = h.end("Note"), file = h.end("File");
  await h.end("Note");
  await Promise.resolve();
  assert.equal(h.prompts.length, 1);
  now += 310_000;
  await h.tick();
  h.prompts[0].cancel();
  await note;
  assert.equal(h.prompts.length, 2);
  assert.equal(h.resets(), 0);
  now += 310_000;
  await h.tick();
  h.prompts[1].cancel();
  await file;
  assert.equal(h.resets(), 1);
  assert.equal(h.tracker.getLastActivityTime(), now);
  assert.equal(h.state.offlineGuard, undefined);
  await h.tick();
});

test("replacing a round dismisses its prompt and invalidates queued and late decisions", async () => {
  const h = round();
  const old = [h.end("Note"), h.end("File")];
  await Promise.resolve();
  h.state.activeSyncContext = null;
  assert.equal(h.prompts[0].closed, true);
  h.state.activeSyncContext = "B";
  const fresh = h.end("Note");
  await Promise.resolve();
  assert.equal(h.prompts.length, 2);
  h.prompts[0].accept();
  await Promise.all(old);
  assert.equal(h.prompts.length, 2);
  assert.equal(h.resets(), 0);
  assert.equal(h.state.syncTypeCompleteCount, 0);
  assert.ok(h.state.offlineGuard);
  h.prompts[1].cancel();
  await fresh;
  assert.equal(h.resets(), 1);
  assert.equal(h.state.syncTypeCompleteCount, 1);
});
