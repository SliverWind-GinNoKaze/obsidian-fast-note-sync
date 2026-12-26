import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const mod = {};
const noop = () => {};
const runtime = {
  downloadStorage: {
    getCompletedDownloadChunks: session => session.downloadedChunks.size,
    failSession: (_plugin, _session, reason) => assert.fail(reason),
  },
};
const source = readFileSync(new URL("../src/lib/sync/operator_file.ts", import.meta.url), "utf8");
new Function("exports", "require", ts.transpile(source, {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}))(mod, () => ({
  getSyncRuntime: () => runtime,
  normalizePath: path => path,
  formatDownloadError: String,
  SyncLogManager: {getInstance: () => ({addOrUpdateLog: noop})},
}));
const id = "12345678-1234-1234-1234-123456789012";
const packet = byte => {
  const frame = new Uint8Array(41);
  frame.set(new TextEncoder().encode(id));
  frame[40] = byte;
  return frame.buffer;
};
function fixture(adapter) {
  const session = {
    path: "a.pdf", sessionId: id, size: 3, totalChunks: 3,
    downloadedChunks: new Set(), tempDir: ".tmp",
  };
  const plugin = {
    settings: {syncEnabled: true}, downloadedChunksCount: 0,
    app: {vault: {adapter}}, fileDownloadSessions: new Map([[id,session]]),
  };
  return {plugin, session};
}

test("parallel or late repeats cannot replace a chunk or revive the stall deadline", async () => {
  const bytes = [];
  const {plugin, session} = fixture({
    exists: async () => true,
    writeBinary: async (_path, data) => { bytes.push(new Uint8Array(data)[0]); },
  });
  await Promise.all([1,2].map(value => mod.handleFileChunkDownload(packet(value), plugin)));
  session.lastActivityAt = 123;
  await mod.handleFileChunkDownload(packet(3), plugin);
  assert.deepEqual(bytes, [1]);
  assert.equal(plugin.downloadedChunksCount, 1);
  assert.equal(session.lastActivityAt, 123);
});

test("revoking the session during directory I/O prevents stale writes and accounting", async () => {
  const bytes = [];
  const {plugin} = fixture({
    exists: async () => { plugin.fileDownloadSessions.clear(); return true; },
    writeBinary: async (_path, data) => { bytes.push(new Uint8Array(data)[0]); },
  });
  await mod.handleFileChunkDownload(packet(1), plugin);
  assert.deepEqual(bytes, []);
  assert.equal(plugin.downloadedChunksCount, 0);
});
