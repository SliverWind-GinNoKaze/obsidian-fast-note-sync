import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { vnextProtocol } from "./vnext-protocol-loader.mjs";

const noop = () => {};
let id = 0;
const modules = {
  "./vnext_protocol": vnextProtocol,
  obsidian: {normalizePath: p => p},
  "./operator_file": { resetFileDownloadSessions: noop },
  "../utils/helpers": { dump: noop, generateUUID: () => "round-" + ++id, conflictDirectory: () => ".conflict" },
  "../../i18n/lang": { $: key => key },
  "./sync_log_manager": { SyncLogManager: { getInstance: () => ({ addLog: noop }) } },
};
function load(name) {
  const src = readFileSync(new URL("../src/lib/sync/" + name + ".ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const exports = {};
  runInNewContext(outputText, { exports, require: key => modules[key] ?? {}, window: { clearInterval: noop } });
  return exports;
}
const { SyncState } = load("sync_state");
const { handleSync, cancelSync } = load("operator");

for (const pausedAt of ["exists", "list", "remove"]) {
  test("cancel during " + pausedAt + " cannot resume cleanup or replace a new round", async () => {
    const state = new SyncState();
    const blocked = Promise.withResolvers();
    const started = Promise.withResolvers();
    const calls = [];
    const adapter = {};
    for (const [method, result] of Object.entries({
      exists: true, list: { files: ["a_1.base.md", "b_2.remote.md"] }, remove: undefined
    })) {
      adapter[method] = async () => {
        calls.push(method);
        if (method === pausedAt) {
          started.resolve();
          await blocked.promise;
        }
        return result;
      };
    }
    let resets = 0;
    const plugin = Object.assign(state, {
      syncState: state, app: {vault: {adapter}}, settings: {},
      progressTracker: {forceComplete: noop, reset: noop},
      resetSyncTasks: () => { resets++; state.resetSession(); },
      websocket: { isAuth: true, isConnected: () => true },
      concurrencyLimiter: {clear: noop}, syncPageStateMap: new Map(), updateStatusBar: noop,
    });
    const old = handleSync(plugin);
    await started.promise;
    assert.ok(state.activeSyncContext);
    cancelSync(plugin, true, true);
    const count = calls.length;
    const nextGate = Promise.withResolvers();
    adapter.exists = () => nextGate.promise;
    const next = handleSync(plugin);
    const owner = state.activeSyncContext;
    assert.ok(owner);
    state.newConflictedPathsThisRound.add("new.md");
    state.progressCheckIntervalId = 293;
    blocked.resolve();
    await old;
    assert.equal(calls.length, count);
    assert.equal(state.activeSyncContext, owner);
    assert.equal(state.isSyncing, true);
    assert.equal(state.progressCheckIntervalId, 293);
    assert.ok(state.newConflictedPathsThisRound.has("new.md"));
    assert.equal(resets, 1);
    nextGate.resolve(false);
    await next;
    assert.equal(resets, 2);
    assert.equal(state.activeSyncContext, null);
    assert.equal(state.isSyncing, false);
  });
}
