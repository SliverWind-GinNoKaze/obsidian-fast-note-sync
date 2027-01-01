import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { loadModule, makePlugin, moduleStubs, op, TFile, TFolder } from "./simulation-fixture.mjs";

function send(p, paths, offline = true) {
  const list = (name, prefix) => p.settings.offlineDeleteSyncEnabled === offline && prefix === "del" ||
    !p.settings.offlineDeleteSyncEnabled && prefix === "missing" ? paths.map(path => ({ path: path + name })) : [];
  const batch = (key, suffix) => ({
    context: "round", [key.toLowerCase()]: [],
    ["del" + key]: list(suffix, "del"), ["missing" + key]: list(suffix, "missing"),
  });
  return op.handleRequestSend(p, "auto", batch("Notes", ".md"), batch("Files", ".bin"),
    batch("Configs", ".json"), batch("Folders", ""));
}

for (const window of [0, 2]) for (const offline of [false, true]) {
  test(`recheck restored paths per batch (window=${window}, offline=${offline})`, async t => {
    const files = [];
    const p = makePlugin(files, { configSyncEnabled: true, offlineDeleteSyncEnabled: offline });
    t.after(() => p.progressTracker.dispose());
    p.activeSyncContext = "round";
    p.pipelineWindowUp = window;
    p.syncUpChunkNum = 1;
    p.localStorageManager.pathToKey = () => null;
    let restoredConfig = false;
    p.app.vault.adapter.exists = async path => restoredConfig && path === "back.json";
    p.websocket = new EventEmitter();
    p.websocket.SendMessage = async (action, data) => {
      p.sent.push({ action, data });
      if (data.batchIndex === 0) {
        if (action === "NoteSync") files.push(new TFile("back.md"));
        if (action === "FileSync") files.push(new TFile("back.bin"));
        if (action === "FolderSync") files.push(new TFolder("back"));
        if (action === "SettingSync") restoredConfig = true;
      }
      p.websocket.emit(action + "BatchAck", data);
      return true;
    };
    await send(p, ["gone", "back"]);
    assert.equal(p.sent.length, 8);
    for (const { action, data } of p.sent) {
      const kind = action.slice(0, -4);
      const field = (offline ? "del" : "missing") + kind + "s";
      assert.equal(data[field]?.length ?? 0, data.batchIndex === 0 ? 1 : 0, action);
      const pending = p["pendingDelete" + (kind === "Setting" ? "Config" : kind) + "Paths"];
      assert.equal(pending.size, offline ? 1 : 0);
      if (offline) assert.match([...pending][0], /^gone/);
    }
  });
}

for (const reason of ["error", "cancel", "disk"]) {
  test(`no delete after ${reason} during the final presence check`, async t => {
    const p = makePlugin([], { offlineDeleteSyncEnabled: true });
    t.after(() => p.progressTracker.dispose());
    p.activeSyncContext = "round";
    p.app.vault.adapter.exists = async () => {
      if (reason === "error") throw new Error("unreadable");
      if (reason === "cancel") p.activeSyncContext = "other";
      return reason === "disk";
    };
    if (reason === "disk") await send(p, ["back"]);
    else await assert.rejects(send(p, ["back"]), /unreadable|superseded/);
    for (const { data } of p.sent) {
      assert.equal((data.delFiles ?? data.delFolders ?? data.delNotes)?.length, 0);
    }
    assert.equal(p.pendingDeleteNotePaths.size + p.pendingDeleteFilePaths.size + p.pendingDeleteFolderPaths.size, 0);
  });
}

function settingRound(t, window) {
  const p = makePlugin([], { configSyncEnabled: true });
  p.syncUpChunkNum = 1;
  p.activeSyncContext = "same-round";
  p.pipelineWindowUp = window;
  p.websocket = new EventEmitter();
  p.websocket.SendMessage = async (action, data) => {
    p.sent.push(data);
    return true;
  };
  t.after(() => p.progressTracker.dispose());
  return p;
}

const startSettings = (p, n = 3, operator = op) => operator.handleRequestSend(p, "config", {}, {}, {
  context: p.activeSyncContext,
  configs: Array.from({ length: n }, (_, i) => ({path: i + ".json"})),
  delConfigs: [], missingConfigs: [],
}, {});
const tick = () => new Promise(resolve => setImmediate(resolve));

for (const window of [0, 2]) {
  test(`window=${window}: disconnect releases only this plugin's in-flight listeners immediately`, async t => {
    const a = settingRound(t, window), b = settingRound(t, window);
    const first = startSettings(a).catch(error => error.message);
    const second = startSettings(b).catch(error => error.message);
    await tick();
    op.settleAllBatchSendSessionsOnClose(a);
    const aCount = a.websocket.listenerCount("SettingSyncBatchAck");
    const bCount = b.websocket.listenerCount("SettingSyncBatchAck");
    // Drain both even on an old build with no close hook.
    for (let i = 0; i < 3; i++) {
      for (const p of [a, b]) p.websocket.emit("SettingSyncBatchAck", { context: "same-round", batchIndex: i });
      await tick();
    }
    const results = await Promise.all([first, second]);
    assert.deepEqual([aCount, bCount], [0, 1]);
    assert.match(results[0], /aborted/);
    assert.equal(results[1], undefined);
    assert.equal(b.sent.length, 3);
    assert.equal(b.websocket.listenerCount("SettingSyncBatchAck"), 0);
  });

  test(`window=${window}: cancellation during socket buffer drain stops the actual send`, async t => {
    const p = settingRound(t, window);
    let release;
    const gate = new Promise(r => { release = r; });
    p.websocket.SendMessage = async (action, data, cancelled) => {
      await gate;
      if (cancelled?.()) return false;
      p.sent.push(data);
      p.websocket.emit(action + "BatchAck", data);
      return true;
    };
    const done = startSettings(p).catch(error => error.message);
    await tick();
    p.activeSyncContext = "other";
    op.settleAllBatchSendSessionsOnClose(p);
    release();
    await done;
    await tick();
    assert.equal(p.sent.length, 0);
    assert.equal(p.websocket.listenerCount("SettingSyncBatchAck"), 0);
  });
}

test("legacy transfer accepts only matching ACKs, final batch requires no ACK", async t => {
  const p = settingRound(t, 0);
  const done = startSettings(p);
  await tick();
  assert.equal(p.sent.length, 1);
  const ack = i => p.websocket.emit("SettingSyncBatchAck", { context: "same-round", batchIndex: i });
  p.websocket.emit("SettingSyncBatchAck", { context: "old", batchIndex: 0 });
  ack(1);
  await tick();
  assert.equal(p.sent.length, 1);
  ack(0);
  ack(0);
  await tick();
  assert.equal(p.sent.length, 2);
  ack(1);
  await done;
  assert.equal(p.sent.length, 3);
  assert.equal(p.websocket.listenerCount("SettingSyncBatchAck"), 0);
});

test("a replacement single batch promptly releases the previous round's listener", async t => {
  const p = settingRound(t, 2);
  const previous = startSettings(p).catch(error => error.message);
  await tick();
  p.activeSyncContext = "new-round";
  await startSettings(p, 1);
  const remaining = p.websocket.listenerCount("SettingSyncBatchAck");
  op.settleAllBatchSendSessionsOnClose(p);
  assert.match(await previous, /aborted/);
  assert.equal(remaining, 0);
  assert.equal(p.sent.at(-1).context, "new-round");
});

test("a late ACK cancels a draining retry, with no timer or listener left behind", async t => {
  const timers = new Map();
  const operator = loadModule("src/lib/sync/operator.ts", id => moduleStubs[id] ?? {}, {
    window: {
      setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
      clearTimeout(fn) { timers.delete(fn); },
    },
  });
  const p = settingRound(t, 2);
  let unlock;
  const gate = new Promise(resolve => { unlock = resolve; });
  p.websocket.SendMessage = async (action, data, cancelled) => {
    if (p.sent.length === 2 && data.batchIndex === 0) await gate;
    if (cancelled()) return false;
    p.sent.push(data);
    return true;
  };
  const done = startSettings(p, 3, operator);
  await tick();
  assert.deepEqual([...timers.values()], [10000, 10000]);
  const [retry] = timers.keys();
  timers.delete(retry);
  retry();
  const ack = i => p.websocket.emit("SettingSyncBatchAck", { context: p.activeSyncContext, batchIndex: i });
  ack(0);
  await tick();
  ack(2);
  ack(2);
  unlock();
  await tick();
  ack(1);
  await done;
  assert.deepEqual(p.sent.map(row => row.batchIndex), [0, 1, 2]);
  assert.equal(timers.size, 0);
  assert.equal(p.websocket.listenerCount("SettingSyncBatchAck"), 0);

  for (const window of [0, 2]) {
    const peer = settingRound(t, window);
    const timeout = startSettings(peer, 3, operator).catch(error => error.message);
    for (let i = 0; i < (window ? 4 : 1); i++) {
      await tick();
      // Expire the same batch on each attempt. Its retry is appended last.
      const timer = [...timers.keys()].at(-1);
      assert.equal(timers.get(timer), window ? 10000 : 15000);
      timers.delete(timer);
      timer();
    }
    assert.match(await timeout, window ? /after 3 retries/ : /15s/);
    assert.equal(peer.sent.length, window ? 5 : 1);
    assert.equal(peer.websocket.listenerCount("SettingSyncBatchAck"), 0);
    assert.equal(timers.size, 0);
  }
});
