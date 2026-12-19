import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("../src/lib/sync/download_window.ts", import.meta.url), "utf8");
const js = ts.transpileModule(source, {
  compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}
}).outputText;

// Simulate renderer time, without depending on wall-clock timing or real disk I/O.
function harness() {
  const exports = {};
  let now = 0, timer;
  runInNewContext(js, {
    exports, performance: {now: () => now},
    setTimeout: fn => { assert.equal(timer, undefined); timer = fn; }
  });
  const state = {active: 1, pressure: false};
  function open(chunk = 512 * 1024, mobile = false) {
    const requests = [];
    const w = new exports.DownloadWindow(256 * chunk, chunk, mobile, async () => undefined,
      index => { requests.push(index); return true; },
      assert.fail, () => state.pressure, () => state.active);
    return {
      start: () => w.pump(),
      pending: () => requests.length,
      async commit(count, writeMs = 1, spacing = writeMs, cached = false) {
        for (let i = 0; i < count; i++) {
          assert.ok(requests.length > 0, "no starvation");
          now += spacing;
          w.committed(requests.shift(), writeMs, cached);
          await new Promise(resolve => setImmediate(resolve));
        }
      }
    };
  }
  return {state, open, advance(ms) { now += ms; const fire = timer; timer = undefined; fire(); }};
}

test("parallel downloads share credits and bytes, draining in-flight work before shrinking", async () => {
  const {state, open} = harness();
  const file = open();
  await file.start();
  await file.commit(5, 1, 20);
  assert.equal(file.pending(), 3);
  await file.commit(6, 1, 12);
  assert.equal(file.pending(), 4);
  await file.commit(8, 1, 8);
  assert.equal(file.pending(), 4);
  state.active = 2;
  await file.commit(4);
  assert.equal(file.pending(), 3);
  state.active = 3;
  await file.commit(4);
  assert.equal(file.pending(), 2);
  state.active = 4;
  await file.commit(4);
  assert.equal(file.pending(), 1);
  const large = open(4 * 1024 * 1024);
  await large.start();
  assert.equal(large.pending(), 1);
  const phone = open(512 * 1024, true);
  await phone.start();
  assert.equal(phone.pending(), 1);
  state.active = 1;
  await phone.commit(6);
  assert.equal(phone.pending(), 3);
});

test("moderate disk stalls retain overlap, severe stalls serialize, clean writes recover", async () => {
  const {open, advance} = harness();
  const file = open();
  await file.start();
  await file.commit(10, 40);
  assert.equal(file.pending(), 2);
  await file.commit(3, 130);
  assert.equal(file.pending(), 1);
  // Resume the renderer timer at regular intervals until the lag cooldown expires.
  for (let i = 0; i < 34; i++) {
    await file.commit(1);
    advance(30);
  }
  await file.commit(6);
  assert.ok(file.pending() >= 2);
});

test("renderer lag throttles all windows, pressure overrides it, then both recover", async () => {
  const {state, open, advance} = harness();
  const files = [open(), open()];
  state.active = files.length;
  for (const file of files) {
    await file.start();
    await file.commit(6);
    assert.equal(file.pending(), 3);
  }
  advance(80);
  for (const file of files) {
    await file.commit(8);
    assert.equal(file.pending(), 1);
  }
  state.pressure = true;
  for (const file of files) {
    await file.commit(2);
    assert.equal(file.pending(), 1);
  }
  state.pressure = false;
  for (let i = 0; i < 34; i++) {
    for (const file of files) await file.commit(1);
    advance(30);
  }
  for (const file of files) {
    await file.commit(6);
    assert.equal(file.pending(), 3);
  }
});

test("a saturated link drops the extra credit and only probes again after cooldown", async () => {
  const {open} = harness();
  const f = open();
  await f.start();
  await f.commit(5, 1, 20);
  assert.equal(f.pending(), 3);
  await f.commit(7, 1, 20);
  assert.equal(f.pending(), 2);
  await f.commit(180, 1, 20);
  assert.equal(f.pending(), 2);
  await f.commit(24, 1, 20);
  assert.equal(f.pending(), 3);
});

test("cached acknowledgements do not inflate measured throughput", async () => {
  const {open} = harness();
  const f = open();
  await f.start();
  await f.commit(32, 1, 1, true);
  assert.equal(f.pending(), 2);
  await f.commit(5, 1, 20);
  assert.equal(f.pending(), 3);
});

test("a stalled transfer recovers conservatively even when the renderer is responsive again", async () => {
  const {open, advance} = harness();
  const f = open();
  await f.start();
  await f.commit(5);
  advance(1100);
  await f.commit(3);
  assert.equal(f.pending(), 1);
  for (let i = 0; i < 34; i++) {
    advance(30);
    await f.commit(1);
  }
  await f.commit(6);
  assert.equal(f.pending(), 3);
});
