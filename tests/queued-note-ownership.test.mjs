import { waveModules } from "./wave-fixture.mjs";
import { vnextProtocol } from "./vnext-protocol-loader.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const noop = () => {};
class TFile { path = "keep.md"; stat = { mtime: 1, size: 3 }; }
const helpers = {
  dump: noop, dumpError: noop, isPathExcluded: () => false, checkAndNotifyCaseConflict: () => false,
  hashContentAsync: async text => text,
  trashVaultItem: (app, file) => app.vault.delete(file),
};
const modules = {
  ...waveModules,
  "./vnext_protocol": vnextProtocol,
  obsidian: { TFile, normalizePath: path => path },
  "../utils/helpers": helpers,
  "./sync_log_manager": { SyncLogManager: { getInstance: () => ({ addLog: noop }) } },
};
function load(name) {
  const src = readFileSync(new URL("../src/lib/sync/" + name + ".ts", import.meta.url), "utf8");
  const exports = {};
  runInNewContext(ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText, { exports, require: id => modules[id] ?? {}, window: { setTimeout: noop } });
  return exports;
}
const { LockManager } = load("lock_manager");
const { SyncState } = load("sync_state");
const { receiveNoteSyncModify, receiveNoteSyncDelete } = load("operator_note");
function fixture() {
  const s = new SyncState(), file = new TFile(), events = [];
  s.activeSyncContext = "A";
  const p = Object.assign(s, {
    syncState: s, settings: {syncEnabled:true}, lockManager: new LockManager(),
    websocket: { ws: { readyState: 1 } },
    app: { vault: { getFileByPath: () => file, read: async () => 'old', modify: () => events.push("modify"), delete: () => events.push("delete") } },
    fileHashManager: { getPathHash: () => 'old', setFileHash: () => events.push("hash"), removeFileHash: () => events.push("hash") },
    localStorageManager: { savePending: noop }, addIgnoredFile: noop,
    recordSyncCompleted: () => events.push("count"),
  });
  return { p, events, data: {path:file.path, content:"new", contentHash:"hash", context:"A", pageIndex:0} };
}

for (const [action, receive] of [["modify",receiveNoteSyncModify],["delete",receiveNoteSyncDelete]]) {
  for (const mode of ["same","cancel","replace","reconnect","close","live"]) {
    test(action + " waiting for path lock: " + mode, async () => {
      const {p, events, data} = fixture();
      const gate = Promise.withResolvers();
      const first = p.lockManager.withLock(data.path, () => gate.promise);
      if (mode === "live") { delete data.context; delete data.pageIndex; }
      const delivery = receive(data, p);
      if (mode === "cancel") p.activeSyncContext = null;
      if (mode === "replace" || mode === "live") p.activeSyncContext = "B";
      if (mode === "reconnect") p.websocket.ws = { readyState: 1 };
      if (mode === "close") p.websocket.ws.readyState = 3;
      gate.resolve();
      await Promise.all([first, delivery]);
      assert.deepEqual(events, mode === "same" || mode === "live" ? [action, "hash", "count"] : []);
      assert.equal(p.noteSyncTasks.failed,0);
    });
  }
  test(action + " completing after cancellation leaves the next round alone", async () => {
    const {p, events, data} = fixture();
    p.app.vault[action] = async () => { p.activeSyncContext = "B"; p.pendingNoteModifies.set(data.path,"newer"); };
    await receive(data,p);
    assert.deepEqual(events,[]);
    assert.equal(p.pendingNoteModifies.get(data.path),"newer");
    assert.equal(p.noteSyncTasks.failed,0);
  });
}

test("a destination write cannot overtake a queued rename while its source is busy", async () => {
  const locks = new LockManager();
  const order = [];
  let unblock;
  const gate = new Promise(resolve => { unblock = resolve; });
  const edit = locks.withLock("a", async () => { await gate; order.push("edit"); });
  const move = locks.withRenameLocks("a", "b", async () => { order.push("move"); });
  const next = locks.withLock("b", async () => { order.push("target"); });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, []);
  unblock();
  await Promise.all([edit, move, next]);
  assert.deepEqual(order, ["edit", "move", "target"]);
});
