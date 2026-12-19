import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const noop = () => {};
const platform = { isMobile: false };
const sources = new Map();
function load(name, window = {}) {
  if (!sources.has(name)) {
    const src = readFileSync(new URL("../src/lib/" + name + ".ts", import.meta.url), "utf8");
    sources.set(name, ts.transpileModule(src, { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020
    }}).outputText);
  }
  const exports = {};
  runInNewContext(sources.get(name), { exports, window, WebSocket: { OPEN: 1 },
    TextEncoder, Uint8Array, performance,
    require: () => ({ dump: noop, dumpError: noop, Platform: platform })
  });
  return exports;
}
function limiter(maxConcurrentUploads = 1) {
  const { ConcurrencyLimiter } = load("sync/concurrency_limiter");
  return new ConcurrencyLimiter({ settings: { maxConcurrentUploads, concurrencyControlEnabled: true } });
}
const bulk = (q, key) => q.waitForSlot(key, false, 10, "default", true);

test("a note gets the next slot and a bulk transfer cannot starve", async () => {
  const q = limiter();
  await bulk(q, "busy");
  const upload = bulk(q, "waiting");
  const notes = Array.from({length: 9}, (_, i) => q.waitForSlot("n" + i, false, 20));
  q.releaseSlot("busy");
  for (let i = 0; i < 7; i++) {
    assert.ok(q.activeKeys.has("n" + i));
    q.releaseSlot("n" + i);
  }
  assert.ok(q.activeKeys.has("waiting"));
  assert.ok(await upload);
  q.clear();
  assert.deepEqual((await Promise.all(notes)).slice(7), [false, false]);
});

test("four slots allow three bulk transfers plus a note, including after reentry", async () => {
  const q = limiter(4);
  for (const path of ["a","b","c","a"]) assert.ok(await bulk(q, path));
  const d = bulk(q, "d");
  assert.equal(q.activeKeys.size, 3);
  assert.ok(await q.waitForSlot("edit", false, 20));
  q.releaseSlot("b");
  assert.ok(await d);
  assert.equal(q.activeKeys.size, 4);
  q.clear();
  assert.equal(q.bulkKeys.size, 0);
});

test("priority cannot reorder waiting operations on one key", async () => {
  const q = limiter();
  await q.waitForSlot("busy");
  const first = q.waitForSlot("a", true, 0, "note");
  const later = q.waitForSlot("a", false, 20);
  q.releaseSlot("busy");
  assert.ok(q.fifoQueues.note.includes("a"));
  assert.ok(await first);
  q.releaseFifoSlot("note");
  assert.ok(await later);
  q.releaseSlot("a");
  assert.equal(q.activeKeys.size, 0);
});

function clock() {
  const pending = new Map();
  let id = 0;
  return { pending, setTimeout(fn, ms) { pending.set(++id, { fn, ms }); return id; },
    clearTimeout(i) { pending.delete(i); }, tick() {
      const [key, { fn }] = pending.entries().next().value;
      pending.delete(key);
      fn();
    } };
}
function events() {
  const timer = clock();
  const { EventManager } = load("utils/events_manager", timer);
  const plugin = { settings: {}, websocket: { isAuth: true, isConnected: () => false }, syncState: {} };
  return { timer, plugin, ev: new EventManager(plugin) };
}
test("auth wakes the latest action once, stale timer callbacks cannot duplicate it", () => {
  const { ev, timer } = events();
  let count = 0;
  ev.scheduleAuthRetry("x", () => count += 10);
  ev.scheduleAuthRetry("x", () => count++);
  const stale = [...timer.pending.values()][0].fn;
  ev.flushAuthRetries();
  stale();
  assert.equal(count, 1);
  assert.equal(timer.pending.size, 0);
});
test("temporary, manual, read-only and stale remote retries do not send", () => {
  const { ev, plugin, timer } = events();
  let count = 0;
  plugin.websocket.oneWayPending = true;
  ev.scheduleAuthRetry("a", () => count++);
  ev.flushAuthRetries();
  assert.equal(timer.pending.size, 1);
  ev.clearPendingEvents();
  plugin.websocket.oneWayPending = false;
  for (const option of ["manualSyncEnabled", "readonlySyncEnabled"]) {
    plugin.settings = { [option]: true };
    ev.scheduleAuthRetry("b", () => count++);
    ev.flushAuthRetries();
  }
  assert.equal(count, 0);
  assert.equal(timer.pending.size, 0);
});
test("fast resume is mobile-only, opt-in and coalesces duplicate events", () => {
  const { ev, plugin, timer } = events();
  let count = 0;
  plugin.websocket.triggerReconnect = () => count++;
  for (const [mobile, fast, ms] of [[false,true,1000],[true,false,1000],[true,true,80]]) {
    platform.isMobile = mobile;
    plugin.settings.fastMobileResume = fast;
    ev.scheduleResumeReconnect("focus");
    ev.scheduleResumeReconnect("visibilitychange");
    assert.equal(timer.pending.size, 1);
    assert.equal([...timer.pending.values()][0].ms, ms);
    timer.tick();
  }
  assert.equal(count, 3);
  plugin.websocket.isConnected = () => true;
  ev.scheduleResumeReconnect("focus");
  timer.tick();
  assert.equal(count, 3);
});

function socket() {
  const timer = clock(), sent = [];
  const { WebSocketClient } = load("sync/websocket_client", timer);
  const client = new WebSocketClient({ app: { vault: { getName: () => "test" }, loadLocalStorage: () => "1" } }, {});
  const ws = { readyState: 1, bufferedAmount: 0, send(frame) {
    sent.push(typeof frame === "string" ? "text" : "binary");
    this.bufferedAmount += frame.byteLength || 10;
  }};
  client.ws = ws;
  return { client, timer, ws, sent };
}
const settle = () => new Promise(resolve => setImmediate(resolve));
test("concurrent chunks cannot overshoot together and a note bypasses binary backpressure", async () => {
  const { client, ws, timer, sent } = socket();
  const chunks = [1,2,3].map(() => client.SendBinary(new Uint8Array(524288), "ab"));
  await settle();
  assert.deepEqual(sent, ["binary"]);
  assert.equal(timer.pending.size, 1);
  assert.equal(await client.SendMessage("NoteModify", { path: "test.md" }), true);
  assert.deepEqual(sent, ["binary","text"]);
  while (timer.pending.size) {
    ws.bufferedAmount = 0;
    timer.tick();
    await settle();
  }
  assert.deepEqual(await Promise.all(chunks), ["sent","sent","sent"]);
});
test("disconnect invalidates old waiters without blocking a replacement socket", async () => {
  const { client, ws, timer, sent } = socket();
  ws.bufferedAmount = 1048576;
  const old = [1,2].map(() => client.SendBinary(new Uint8Array(100), "ab"));
  await settle();
  client.ws = { ...ws, bufferedAmount: 0 };
  assert.equal(await client.SendBinary(new Uint8Array(100), "ab"), "sent");
  timer.tick();
  assert.deepEqual(await Promise.all(old), ["closed","closed"]);
  assert.deepEqual(sent, ["binary"]);
});
test("cancellation and send errors both release the binary lane", async () => {
  const { client, ws, timer } = socket();
  ws.bufferedAmount = 1048576;
  let cancel = false;
  const frame = new Uint8Array(8);
  const blocked = client.SendBinary(frame, "ab", () => cancel);
  await settle();
  cancel = true;
  timer.tick();
  assert.equal(await blocked, "cancelled");
  ws.bufferedAmount = 0;
  ws.send = () => { throw Error("closed"); };
  assert.equal(await client.SendBinary(frame, "ab"), "closed");
  ws.send = noop;
  assert.equal(await client.SendBinary(frame, "ab"), "sent");
});

test("disconnect cancels all lanes including an operation behind another on the same path", async () => {
  const q = limiter();
  await bulk(q, "busy");
  const jobs = [bulk(q,"a"), q.waitForSlot("a", false, 20), bulk(q,"b")];
  q.clear();
  assert.deepEqual(await Promise.all(jobs), [false,false,false]);
  assert.ok(await bulk(q, "a"));
  q.releaseSlot("a");
  assert.equal(q.activeKeys.size, 0);
});

test("large multi-lane batches finish without stranded paths or exceeding the user limit", async () => {
  const q = limiter(8);
  let done = 0;
  const jobs = Array.from({length: 5000}, (_, i) => {
    const key = String(i);
    return (i % 11 ? bulk(q, key) : q.waitForSlot(key, false, 20)).then(acquired => {
      assert.ok(acquired);
      assert.ok(q.activeKeys.size <= 8);
      assert.ok(q.bulkKeys.size <= 7);
      done++;
      q.releaseSlot(key);
    });
  });
  await Promise.all(jobs);
  assert.equal(done, 5000);
  assert.equal(q.queue.length, 0);
  assert.equal(q.activeKeys.size, 0);
});

test("two large windows leave room for notes and small files even without ordinary limits", async () => {
  for (const enabled of [true,false]) {
    const q=limiter(20);
    q.plugin.settings.concurrencyControlEnabled=enabled;
    for (let i=0;i<2;i++) assert.ok(await q.waitForDownload("download_"+i,true));
    let admitted=false;
    const next=q.waitForDownload("download_4",true).then(ok=>admitted=ok);
    assert.ok(await q.waitForDownload("download_small",false));
    assert.ok(await q.waitForSlot("note"));
    assert.equal(admitted,false);
    q.releaseSlot("download_1");
    assert.ok(await next);
    const duplicate=q.waitForDownload("download_4",false);
    const extra=q.waitForDownload("download_5",true);
    q.clear();
    assert.equal(await duplicate,false);
    assert.equal(await extra,false);
  }
});

test("a constrained server limits bulk work while admitting ordinary edits", async () => {
  const q = limiter(20);
  q.plugin.healthManager = {cpuLimited:true};
  for (let i = 0; i < 5; i++) await bulk(q, "busy" + i);
  const pending = bulk(q, "sixth");
  assert.equal(q.bulkKeys.size, 5);
  assert.ok(await q.waitForSlot("edit", false, 30));
  assert.ok(!q.activeKeys.has("sixth"));
  q.releaseSlot("busy0");
  assert.ok(await pending);
  q.clear();
});

test("restricted-token upload pacing only applies during recent interactive work under pressure",async()=>{
  const q=limiter(20);
  q.plugin.healthManager={memoryLimited:true};
  await bulk(q,"background");
  assert.equal(q.uploadDelay(524288),0);
  await q.waitForSlot("active.md",false,30);
  assert.equal(q.uploadDelay(524288),125);
  q.plugin.healthManager.memoryLimited=false;
  assert.equal(q.uploadDelay(524288),0);
  q.plugin.healthManager.cpuLimited=true;
  q.lastInteractiveAt=performance.now()-2100;
  assert.equal(q.uploadDelay(524288),0);
});
