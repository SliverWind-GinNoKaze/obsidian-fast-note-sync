import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, webcrypto } from "node:crypto";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { vnextProtocol } from "./vnext-protocol-loader.mjs";

const noop = () => {};
class TFile {
  constructor(path, body) {
    this.path = path;
    this.body = body;
    this.stat = { mtime: 10, size: body.byteLength ?? body.length };
  }
}
const modules = {
  obsidian: { TFile, TFolder: class {}, Notice: class {}, normalizePath: path => path, Platform: { isMobile: false } },
  "../helpers_obsidian_bypass": {
    dump: noop,
    dumpError: noop,
    vaultDelete: vault => vault.delete(),
    adapterRemove: (adapter, p) => adapter.remove(p),
  },
  "./sync_log_manager": { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop }) } },
  "./vnext_protocol": vnextProtocol,
  "../../i18n/lang": { $: noop }
};
function load(name) {
  const exports = {};
  const src = readFileSync(new URL("../src/lib/" + name + ".ts", import.meta.url), "utf8");
  runInNewContext(ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText, { exports, require: id => modules[id] ?? {}, window: { setTimeout, clearTimeout },
    crypto: webcrypto, TextEncoder, TextDecoder, Blob, Uint8Array, ArrayBuffer, console, performance });
  return exports;
}
const helpers = modules["../utils/helpers"] = {
  ...load("utils/helpers"), isPathExcluded: () => false, logMemorySnapshot: noop, sleep: noop,
  debounce: () => noop, LocalStateFileMirror: class {}, checkAndNotifyCaseConflict: () => false,
  vaultDelete: vault => vault.delete(),
  trashVaultItem: async (app, file) => app.fileManager?.trashFile ? app.fileManager.trashFile(file) : app.vault.delete(file),
  adapterRemove: (adapter, p) => adapter.remove(p),
  showSyncNotice: noop, conflictDirectory: () => "backup",
  ensureConflictDirectory: noop, conflictBackupStem: path => path
};
modules["./remote_path_guard"] = load("sync/remote_path_guard");
modules["./empty_note_probe"] = load("sync/empty_note_probe");
const { SyncState } = load("sync/sync_state");
const { FileHashManager } = load("storage/file_hash_manager");
const { noteRename, receiveNoteRenameAck, receiveNoteSyncModify, receiveNoteSyncDelete } = load("sync/operator_note");
const { fileRename, receiveFileRenameAck, handleFileChunkDownload, receiveFileSyncDelete, receiveFileUpload, receiveFileUploadAck } = load("sync/operator_file");
function fixture(body) {
  const path = typeof body === "string" ? "test.md" : "test.bin";
  const file = new TFile(path, body), effects = [], reads = [];
  const vault = {
    getFileByPath: p => p === path ? file : null, getName: () => "test",
    read: async () => { reads.push(path); return file.body; },
    readBinary: async () => { reads.push(path); return file.body; },
    delete: () => effects.push("delete"), modify: () => effects.push("modify")
  };
  vault.adapter = { readBinary: vault.readBinary, stat: () => file.stat, write: noop, exists: () => false };
  const state = new SyncState();
  const plugin = Object.assign(state, {
    syncState: state, activeSyncContext: "a", settings: { syncEnabled: true, offlineSyncStrategy: "newTime" },
    app: { vault, loadLocalStorage: noop, saveLocalStorage: noop }, fileDownloadSessions: new Map(),
    websocket: { ws: { readyState: 1 }, isConnected: () => true },
    localStorageManager: { savePending: noop, setConflictedPaths: noop }, statusBarManager: { updateConflictBadge: noop },
    smartSync: { checkpointDownloads: noop, protectLocal: () => false, retryTransfer: noop },
    lockManager: { withLock: async (_, fn) => fn() },
    concurrencyLimiter: { waitForSlot: () => true, releaseSlot: noop, uploadDelay: () => 0 },
    progressTracker: { touchActivity: noop }, recordSyncCompleted: noop, addIgnoredFile: noop, removeIgnoredFile: noop
  });
  plugin.fileHashManager = new FileHashManager(plugin);
  return { plugin, file, effects, reads, data: { path, context: "a", pageIndex: 0, content: "new", contentHash: helpers.hashContent("new") } };
}

for (const [action, receive] of [["modify", receiveNoteSyncModify], ["delete", receiveNoteSyncDelete]]) {
  test("two-way note " + action + " reads actual bytes even with matching size, time and cached hash", async () => {
    for (const body of ["old", "own"]) {
      const { plugin, data, effects, reads } = fixture(body);
      plugin.fileHashManager.setFileHash(data.path, helpers.hashContent("old"), 10, 3);
      await receive(data, plugin);
      assert.deepEqual(reads, [data.path]);
      assert.deepEqual(effects, body === "old" ? [action] : []);
      assert.equal(plugin.conflictedPaths.has(data.path), body !== "old");
      assert.equal(plugin.noteSyncTasks.failed, 0);
    }
  });
}

test("two-way attachment delete rejects changed bytes, queued uploads and stale sockets", async () => {
  for (const mode of ["changed", "pending", "socket", "clean", "pull"]) {
    const { plugin, data, effects } = fixture(Uint8Array.of(1).buffer);
    plugin.fileHashManager.setFileHash(data.path, mode === "changed" || mode === "pull" ? "2" : "1", 10, 1);
    if (mode === "pending") plugin.pendingFileSendSnapshots.set(data.path, {});
    if (mode === "socket") plugin.lockManager.withLock = async (_, fn) => { plugin.websocket.ws = {}; await fn(); };
    if (mode === "pull") plugin.direction = "pull";
    await receiveFileSyncDelete(data, plugin);
    assert.deepEqual(effects, ["clean", "pull"].includes(mode) ? ["delete"] : [], mode);
  }
});

test("20 MiB attachment is protected after a 6 MiB offset edit, and deletable after a matching full ACK", {timeout: 4000}, async () => {
  const MiB = 1024 * 1024;
  const bytes = new Uint8Array(20 * MiB).fill(65);
  const { plugin, data, effects } = fixture(bytes.buffer);
  const manager = plugin.fileHashManager;
  const sample = await helpers.hashArrayBuffer(bytes.buffer);
  manager.setFileHash(data.path, sample, 10, bytes.byteLength);
  await receiveFileSyncDelete(data, plugin);
  assert.deepEqual(effects, [], "legacy sample alone is insufficient");
  const sent = Promise.withResolvers();
  plugin.websocket.SendBinary = async () => { sent.resolve(); };
  await receiveFileUpload({ ...data, sessionId: "test", chunkSize: bytes.byteLength }, plugin);
  await sent.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(manager.getConfirmedDigest(data.path), undefined);
  receiveFileUploadAck(data, plugin);
  const digest = createHash("sha256").update(bytes).digest("hex");
  assert.equal(manager.getConfirmedDigest(data.path), digest);
  manager.bulkSetFromScanned(new Map([[data.path, { hash: sample, size: bytes.byteLength, mtime: 11 }]]));
  assert.equal(manager.getConfirmedDigest(data.path), digest);
  bytes[6 * MiB] = 66;
  assert.equal(await helpers.hashArrayBuffer(bytes.buffer), sample);
  await receiveFileSyncDelete(data, plugin);
  assert.deepEqual(effects, [], "unsampled edit must survive");
  bytes[6 * MiB] = 65;
  await receiveFileSyncDelete(data, plugin);
  assert.deepEqual(effects, ["delete"]);
  assert.equal(manager.getConfirmedDigest(data.path), undefined);
});

test("legacy large download converges only on full byte equality, then protects local changes", async () => {
  const MiB = 1024 * 1024;
  const local = new Uint8Array(16 * MiB).fill(65);
  const { plugin, data, effects } = fixture(local.buffer);
  const sessionId = "a".repeat(36);
  const contentHash = await helpers.hashArrayBuffer(local.buffer);
  plugin.fileHashManager.setFileHash(data.path, contentHash, 10, local.byteLength);
  plugin.app.vault.modifyBinary = () => effects.push("write");
  plugin.websocket.confirmApplied = () => effects.push("confirmed");
  const frame = new Uint8Array(40 + local.byteLength);
  frame.set(new TextEncoder().encode(sessionId));
  frame.set(local, 40);
  const download = async () => {
    plugin.fileDownloadSessions.set(sessionId, {
      ...data, sessionId, size: local.byteLength, chunks: new Map(), totalChunks: 1, contentHash
    });
    await handleFileChunkDownload(frame.buffer, plugin);
  };
  local[5 * MiB + 1] = 66;
  await download();
  assert.deepEqual(effects, []);
  assert.equal(plugin.fileSyncTasks.failed, 1);
  local[5 * MiB + 1] = 65;
  await download();
  assert.equal(effects.at(-1), "confirmed");
  assert.equal(plugin.fileHashManager.getConfirmedDigest(data.path), createHash("sha256").update(local).digest("hex"));
  effects.length = 0;
  local[5 * MiB + 1] = 66;
  await download();
  assert.deepEqual(effects, []);
  assert.equal(plugin.fileSyncTasks.failed, 2);
});

for (const [kind, rename, ack] of [["note", noteRename, receiveNoteRenameAck], ["file", fileRename, receiveFileRenameAck]]) {
  test(kind + " rename ACK cannot consume another path, confirm a later save or erase a recreated source", async () => {
    for (const change of ["none", "edited", "recreated", "replaced"]) {
      const { plugin, file, data } = fixture(kind === "note" ? "old" : new ArrayBuffer(3));
      const old = "old-" + data.path, next = file.path;
      const hashes = plugin.fileHashManager, released = [], retry = [];
      plugin.websocket.SendMessage = async () => true;
      plugin.isIgnoredFile = () => false;
      plugin.concurrencyLimiter.releaseSlot = key => released.push(key);
      plugin.smartSync.retryTransfer = key => retry.push(key);
      hashes.setFileHash(old, "original", 10, 3);
      await rename(file, old, plugin);
      ack({ path: "stale" }, plugin);
      assert.deepEqual(released, []);
      assert.equal(hashes.getPathHash(old), "original");
      if (change === "edited") file.stat.mtime = 20;
      if (change === "recreated" || change === "replaced") {
        const key = change === "recreated" ? old : next;
        const replacement = new TFile(key, "new");
        plugin.app.vault.getFileByPath = path => path === key ? replacement : path === next ? file : null;
        hashes.setFileHash(key, "fresh", 10, 3);
      }
      ack(change === "none" ? {} : { path: next }, plugin);
      assert.deepEqual(released, [next]);
      assert.equal(hashes.getPathHash(old), change === "recreated" ? "fresh" : null);
      assert.equal(hashes.getValidHash(next, file.stat.mtime, 3), change === "none" ? "original" :
        change === "replaced" ? "fresh" : null, change);
      assert.deepEqual(retry, change === "none" ? [] : change === "recreated" ? [next, old] : [next], change);
    }
  });
}
