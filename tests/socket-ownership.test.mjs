import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../src/lib/sync/websocket_client.ts", import.meta.url), "utf8");
const js = ts.transpile(source, {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022});
const quiet = () => {};
const tick = () => new Promise(resolve => setImmediate(resolve));

function harness() {
  const timers = new Map();
  const host = {setTimeout(fn) { timers.set(fn, fn); return fn; }, clearTimeout(id) { timers.delete(id); }};
  class Socket {
    static OPEN = 1;
    static CLOSED = 3;
    readyState = 1;
    bufferedAmount = 0;
    frames = [];
    send(value) { this.frames.push(value); }
    close() { this.readyState = 3; }
  }
  const mod = {};
  new Function("exports", "require", "WebSocket", "window", js)(mod, () => ({
    dump: quiet, dumpError: quiet, isWsUrl: () => true, moment: () => ({format: quiet}),
  }), Socket, host);
  const client = new mod.WebSocketClient({
    app: {vault: {getName: () => "one"}, loadLocalStorage: () => "0", saveLocalStorage: quiet},
  }, {getWsUrl: () => "ws://local.invalid"});
  const resume = () => { for (const fn of [...timers.keys()]) { timers.delete(fn); fn(); } };
  return {client, Socket, resume};
}

test("queued text and binary frames cannot move to a replacement connection", async () => {
  const {client, Socket, resume} = harness();
  const old = client.ws = new Socket();
  old.bufferedAmount = 8 * 1024 * 1024;
  let confirmed = 0;
  const after = () => confirmed++;
  const text = client.SendMessage("NoteModify", {vault:"one"}, undefined, after);
  const binary = client.SendBinary(new Uint8Array([1]), "00", undefined, after);
  await tick();
  client.ws = new Socket();
  resume();
  await text;
  assert.equal(await binary, "closed");
  assert.equal(confirmed, 0);
  assert.equal(client.ws.frames.length, 0);
  assert.equal(old.frames.length, 0);
  await client.SendMessage("NoteModify", {vault:"two"}, undefined, after);
  assert.equal(await client.SendBinary(new Uint8Array([2]), "00", undefined, after), "sent");
  assert.equal(confirmed, 2);
});

test("unregister during buffer drain drops pending sends without rejecting", async () => {
  const {client, Socket, resume} = harness();
  client.ws = new Socket();
  client.ws.bufferedAmount = 8 * 1024 * 1024;
  const text = client.SendMessage("NoteModify", {}, undefined, assert.fail);
  const binary = client.SendBinary(new Uint8Array([1]), "00", undefined, assert.fail);
  await tick();
  client.unRegister(true);
  resume();
  const [, result] = await Promise.all([text, binary]);
  assert.equal(result, "closed");
});

test("an upload cancelled during backpressure cannot send the pending chunk", async () => {
  const {client, Socket, resume} = harness();
  client.ws = new Socket();
  client.ws.bufferedAmount = 8 * 1024 * 1024;
  let cancelled = false;
  const binary = client.SendBinary(new Uint8Array([1]), "00", () => cancelled);
  await tick();
  cancelled = true;
  client.ws.bufferedAmount = 0;
  resume();
  assert.equal(await binary, "cancelled");
  assert.equal(client.ws.frames.length, 0);
});

test("a Blob completing after reconnect cannot reach the new vault", async () => {
  const {client} = harness();
  const received = [];
  client.registerBinaryHandler("01", data => received.push([...new Uint8Array(data)]));
  await client.register();
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const blob = new Blob();
  blob.arrayBuffer = () => pending;
  client.ws.onmessage({data: blob});
  await tick();
  client.unRegister(true);
  await client.register();
  client.ws.onmessage({data: new Uint8Array([48,49,2]).buffer});
  release(new Uint8Array([48,49,1]).buffer);
  await tick();
  assert.deepEqual(received, [[2]]);
});
