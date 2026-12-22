import assert from "node:assert/strict";
import { test } from "node:test";
import { helpers, loadModule, makePlugin, moduleStubs, noop, op, opConfig, TFile } from "./simulation-fixture.mjs";

const { ConcurrencyLimiter } = loadModule("src/lib/sync/concurrency_limiter.ts", id => moduleStubs[id] ?? {});
const { SmartSync } = loadModule("src/lib/sync/smart_sync.ts", id => moduleStubs[id] ?? {});
const opNote = loadModule("src/lib/sync/operator_note.ts", id => moduleStubs[id] ?? {});
const opFile = loadModule("src/lib/sync/operator_file.ts", id => moduleStubs[id] ?? {});
const CONFIG_PATH = ".obsidian/app.json";

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
const microtasks = async (times = 4) => {
  for (let i = 0; i < times; i++) await new Promise(resolve => setImmediate(resolve));
};
async function until(predicate, timeoutMs = 200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await tick(2);
  }
  return predicate();
}

function hashManagerStub(overrides = {}) {
  const confirmed = [];
  const removed = [];
  let storedHash = null;
  const manager = {
    confirmed,
    removed,
    get storedHash() { return storedHash; },
    isReady: () => true,
    getPathHash: () => storedHash,
    getValidHash: () => null,
    getValidHashEntry: () => null,
    setFileHash: (_path, hash) => { storedHash = hash; },
    confirm: (path, hash) => { confirmed.push([path, hash]); },
    wasConfirmed: () => false,
    hasConfirmedBaseline: () => false,
    getConfirmedHash: () => storedHash,
    removeFileHash: path => removed.push(path),
    removeFileHashes: paths => { for (const path of paths) removed.push(path); },
    bulkSetFromScanned: map => { for (const [, entry] of map) storedHash = entry.hash; },
    flush: noop,
    getAllPaths: () => [],
    ...overrides,
  };
  return manager;
}

function makeConfigPlugin(options = {}) {
  const files = options.files ?? [];
  const p = makePlugin(files, {
    syncEnabled: false,
    configSyncEnabled: true,
    readonlySyncEnabled: false,
    concurrencyControlEnabled: true,
    maxConcurrentUploads: options.maxConcurrent ?? 4,
  });
  p.settings.vault = "sim-vault";
  p.settings.api = "https://sync.example.test";
  p.settings.apiToken = "token";
  p.websocket.ws = { readyState: 1, bufferedAmount: 0 };
  p.websocket.isAuth = true;
  p.websocket.isConnected = () => true;
  p.concurrencyLimiter = new ConcurrencyLimiter(p);
  p.liveAckTimeoutMs = options.timeout ?? 30000;
  const retried = [];
  const deferred = [];
  const acks = [];
  p.smartSync = {
    retryTransfer: (...args) => {
      retried.push(args);
      if (options.onRetry) options.onRetry(...args);
    },
    configChanged: noop,
    abortRound: noop,
    holdRepair: () => false,
    ackStructural: noop,
    editing: () => false,
  };
  p.configConflictManager = {
    has: () => false,
    isBlocked: () => false,
    isResolving: () => false,
    cancelResolution: noop,
    handleModifyAck: (...args) => acks.push(args),
  };
  p.configHashManager = hashManagerStub(options.hashManager);
  p.lastSyncPathDeleted = new Set();
  p.lastSyncMtime = p.lastSyncMtime ?? new Map();
  p.addIgnoredConfigFile = path => p.syncState.ignoredConfigFiles.add(path);
  p.removeIgnoredConfigFile = path => p.syncState.ignoredConfigFiles.delete(path);
  p.configManager = {
    flushPendingChanges: async () => {},
    updateFileState: noop,
    scheduleDeferredPath: (...args) => deferred.push(args),
    removeFileState: noop,
  };
  const persisted = [];
  p.localStorageManager.savePending = (field, map) => persisted.push([field, new Map(map)]);
  p.localStorageManager.clearPending = field => persisted.push([field, null]);
  p.app.vault.adapter.exists = async () => false;
  p.app.vault.adapter.stat = async () => null;
  p.app.vault.adapter.readBinary = async () => new ArrayBuffer(0);
  return { p, retried, deferred, acks, persisted };
}

function serveConfigBytes(p, content) {
  const bytes = new TextEncoder().encode(content);
  p.app.vault.adapter.exists = async path => path === CONFIG_PATH;
  p.app.vault.adapter.stat = async path => path === CONFIG_PATH
    ? { type: "file", mtime: 100, ctime: 100, size: bytes.byteLength }
    : null;
  p.app.vault.adapter.readBinary = async path => {
    if (path !== CONFIG_PATH) throw new Error("missing " + path);
    return bytes.buffer.slice(0);
  };
  return bytes;
}

// ---------------------------------------------------------------------------
// 1) releaseRound cleans queued download bookkeeping (no stuck same-path retry)
// ---------------------------------------------------------------------------
test("cancelSync cleans queued download bookkeeping so same-path retry succeeds and large quota recovers", async t => {
  const p = makePlugin([], {
    syncEnabled: true,
    configSyncEnabled: false,
    concurrencyControlEnabled: true,
    maxConcurrentUploads: 1,
  });
  t.after(() => p.progressTracker.dispose());
  p.concurrencyLimiter = new ConcurrencyLimiter(p);
  const limiter = p.concurrencyLimiter;
  p.syncState.activeSyncContext = "ctx-download";
  p.isSyncing = true;

  assert.equal(await limiter.waitForDownload("download_a.bin", true), true);
  const second = limiter.waitForDownload("download_b.bin", true);
  const third = limiter.waitForDownload("download_c.bin", true);
  await Promise.resolve();

  op.cancelSync(p, true);
  assert.equal(await second, false, "queued download must be cancelled");
  assert.equal(await third, false, "large-quota waiter must be cancelled");
  assert.equal(limiter.activeKeys.size, 0);
  assert.equal(limiter.downloads.size, 0, "cancelled downloads must not remain recorded");
  assert.equal(limiter.largeDownloads, 0, "large download count must be restored");
  assert.equal(limiter.waitingDownloads.size, 0);

  // The previously leaked key must be downloadable again immediately.
  assert.equal(await limiter.waitForDownload("download_b.bin", true), true);
  assert.equal(limiter.downloads.has("download_b.bin"), true);
  limiter.releaseSlot("download_b.bin");
  await Promise.resolve();
  assert.equal(limiter.downloads.has("download_b.bin"), false);
  assert.equal(limiter.largeDownloads, 0);

  // The full large-download quota must be usable again.
  p.settings.maxConcurrentUploads = 4;
  assert.equal(await limiter.waitForDownload("download_x.bin", true), true);
  assert.equal(await limiter.waitForDownload("download_y.bin", true), true);
  assert.equal(limiter.largeDownloads, 2);
  let zResolved = false;
  const z = limiter.waitForDownload("download_z.bin", true).then(value => {
    zResolved = true;
    return value;
  });
  await Promise.resolve();
  assert.equal(zResolved, false, "third large download must wait for quota");
  limiter.releaseSlot("download_x.bin");
  assert.equal(await z, true);
  assert.equal(limiter.largeDownloads, 2);
  limiter.clear();
});

// ---------------------------------------------------------------------------
// 2) cancel/catch preserve context-less live upload handles
// ---------------------------------------------------------------------------
test("cancelSync and failed handleSync call clearUploadQueue(true) and keep live upload snapshots/slots", async t => {
  const clearCalls = [];
  const target = moduleStubs["./operator_file"];
  const previousClear = Object.prototype.hasOwnProperty.call(target, "clearUploadQueue")
    ? target.clearUploadQueue : undefined;
  target.clearUploadQueue = (...args) => clearCalls.push(args);
  t.after(() => {
    if (previousClear === undefined) delete target.clearUploadQueue;
    else target.clearUploadQueue = previousClear;
  });

  // cancelSync path
  const p = makePlugin([], {
    syncEnabled: true,
    configSyncEnabled: false,
    concurrencyControlEnabled: true,
    maxConcurrentUploads: 2,
  });
  t.after(() => p.progressTracker.dispose());
  p.concurrencyLimiter = new ConcurrencyLimiter(p);
  p.syncState.activeSyncContext = "ctx-cancel";
  p.isSyncing = true;
  assert.equal(await p.concurrencyLimiter.waitForSlot("live-note.md"), true);
  p.syncState.pendingNoteSendSnapshots.set("live-note.md", { hash: "live", mtime: 10, size: 5 });
  clearCalls.length = 0;
  op.cancelSync(p, true);
  assert.ok(clearCalls.some(args => args[0] === true), "cancelSync must preserve live upload handles");
  assert.equal(p.syncState.pendingNoteSendSnapshots.has("live-note.md"), true);
  assert.equal(p.concurrencyLimiter.activeKeys.has("live-note.md"), true);
  p.concurrencyLimiter.clear();

  // handleSync catch path
  const q = makePlugin([new TFile("a.md", "hello", 10)], {
    syncEnabled: true,
    configSyncEnabled: false,
    concurrencyControlEnabled: true,
    maxConcurrentUploads: 2,
  });
  q.registerEvent = q.registerInterval = q.app.vault.on = noop;
  t.after(() => q.progressTracker.dispose());
  q.concurrencyLimiter = new ConcurrencyLimiter(q);
  q.websocket.ws = { readyState: 1, bufferedAmount: 0 };
  q.websocket.isConnected = () => true;
  q.websocket.isAuth = true;
  assert.equal(await q.concurrencyLimiter.waitForSlot("live-file.bin"), true);
  q.syncState.pendingFileSendSnapshots.set("live-file.bin", { hash: "live", mtime: 10, size: 5 });
  q.websocket.SendMessage = async action => {
    if (action === "NoteSync") throw new Error("Simulated batch send failure");
    return true;
  };
  clearCalls.length = 0;
  await op.handleSync(q, true);
  assert.ok(clearCalls.some(args => args[0] === true), "handleSync catch must preserve live upload handles");
  assert.equal(q.syncState.pendingFileSendSnapshots.has("live-file.bin"), true);
  assert.equal(q.concurrencyLimiter.activeKeys.has("live-file.bin"), true);
  q.concurrencyLimiter.clear();
});

// ---------------------------------------------------------------------------
// 3) cancelSync keeps live pending markers/hashes so live ACKs can confirm
// ---------------------------------------------------------------------------
test("cancelSync preserves live config/note/file pending markers and ACKs still confirm baselines", async t => {
  const liveConfigPath = CONFIG_PATH;
  const liveNotePath = "notes/live.md";
  const liveFilePath = "assets/live.bin";
  const { p, persisted } = makeConfigPlugin({
    maxConcurrent: 8,
    files: [new TFile(liveNotePath, "hello", 10), new TFile(liveFilePath, "abc", 10)],
  });
  t.after(() => {
    opConfig.clearAllConfigAckWatchdogs?.(p);
    p.concurrencyLimiter.clear();
    p.progressTracker.dispose();
  });

  const fileHashes = new Map();
  p.fileHashManager.getPathHash = path => fileHashes.get(path) ?? null;
  p.fileHashManager.setFileHash = (path, hash) => { fileHashes.set(path, hash); };
  p.fileHashManager.removeFileHash = path => { fileHashes.delete(path); };

  const liveContent = "live config body";
  assert.equal(await opConfig.configModify(liveConfigPath, p, false, liveContent), true);
  const liveConfigHash = helpers.hashContent(liveContent);
  assert.equal(p.pendingConfigModifies.get(liveConfigPath), liveConfigHash);

  p.pendingConfigModifies.set(".obsidian/round.json", "round-config-hash");
  p.syncState.pendingNoteSendSnapshots.set(liveNotePath, { hash: "live-note-hash", mtime: 10, size: 5 });
  p.syncState.pendingNoteSendSnapshots.set("notes/round.md", { hash: "round-note", mtime: 10, size: 5, context: "ctx-cancel" });
  p.pendingNoteModifies.set(liveNotePath, "live-note-hash");
  p.pendingNoteModifies.set("notes/round.md", "round-note");
  p.syncState.pendingFileSendSnapshots.set(liveFilePath, { hash: "live-file-hash", mtime: 10, size: 3 });
  p.syncState.pendingFileSendSnapshots.set("assets/round.bin", { hash: "round-file", mtime: 10, size: 4, context: "ctx-cancel" });
  p.pendingUploadHashes.set(liveFilePath, "live-file-hash");
  p.pendingUploadHashes.set("assets/round.bin", "round-file");
  p.syncState.activeSyncContext = "ctx-cancel";
  p.isSyncing = true;
  assert.equal(await p.concurrencyLimiter.waitForSlot(liveNotePath), true);
  assert.equal(await p.concurrencyLimiter.waitForSlot(liveFilePath), true);
  assert.equal(await p.concurrencyLimiter.waitForSlot("notes/round.md"), true);

  persisted.length = 0;
  op.cancelSync(p, true);

  assert.equal(p.pendingConfigModifies.has(liveConfigPath), true, "live config pending hash must survive cancel");
  assert.equal(p.pendingConfigModifies.has(".obsidian/round.json"), false);
  assert.equal(p.pendingNoteModifies.has(liveNotePath), true, "live note pending hash must survive cancel");
  assert.equal(p.pendingNoteModifies.has("notes/round.md"), false);
  assert.equal(p.pendingUploadHashes.has(liveFilePath), true, "live file pending hash must survive cancel");
  assert.equal(p.pendingUploadHashes.has("assets/round.bin"), false);
  assert.equal(p.syncState.pendingNoteSendSnapshots.has(liveNotePath), true);
  assert.equal(p.syncState.pendingNoteSendSnapshots.has("notes/round.md"), false);
  assert.equal(p.syncState.pendingFileSendSnapshots.has(liveFilePath), true);
  assert.equal(p.syncState.pendingFileSendSnapshots.has("assets/round.bin"), false);
  assert.equal(p.concurrencyLimiter.activeKeys.has(liveConfigPath), true);
  assert.equal(p.concurrencyLimiter.activeKeys.has(liveNotePath), true);
  assert.equal(p.concurrencyLimiter.activeKeys.has(liveFilePath), true);
  assert.equal(p.concurrencyLimiter.activeKeys.has("notes/round.md"), false);

  for (const field of ["pendingConfigModifies", "pendingNoteModifies", "pendingUploadHashes"]) {
    const entry = [...persisted].reverse().find(([name]) => name === field);
    assert.ok(entry, `cancel must persist ${field}`);
    assert.ok(entry[1] instanceof Map, `${field} must be persisted via savePending`);
  }
  const savedConfig = [...persisted].reverse().find(([name]) => name === "pendingConfigModifies")[1];
  assert.equal(savedConfig.has(liveConfigPath), true);
  assert.equal(savedConfig.has(".obsidian/round.json"), false);

  // Live SettingModifyAck confirms its baseline and releases the slot.
  await opConfig.receiveConfigModifyAck({ path: liveConfigPath }, p);
  assert.equal(p.configHashManager.storedHash, liveConfigHash);
  assert.ok(p.configHashManager.confirmed.some(([path, hash]) => path === liveConfigPath && hash === liveConfigHash));
  assert.equal(p.pendingConfigModifies.has(liveConfigPath), false);
  assert.equal(p.concurrencyLimiter.activeKeys.has(liveConfigPath), false);

  // Live NoteModifyAck confirms its baseline and releases the slot.
  opNote.receiveNoteModifyAck({ path: liveNotePath }, p);
  assert.equal(fileHashes.get(liveNotePath), "live-note-hash");
  assert.equal(p.pendingNoteModifies.has(liveNotePath), false);
  assert.equal(p.syncState.pendingNoteSendSnapshots.has(liveNotePath), false);
  assert.equal(p.concurrencyLimiter.activeKeys.has(liveNotePath), false);

  // Live FileUploadAck confirms its baseline and releases the slot.
  opFile.receiveFileUploadAck({ path: liveFilePath }, p);
  assert.equal(fileHashes.get(liveFilePath), "live-file-hash");
  assert.equal(p.pendingUploadHashes.has(liveFilePath), false);
  assert.equal(p.syncState.pendingFileSendSnapshots.has(liveFilePath), false);
  assert.equal(p.concurrencyLimiter.activeKeys.has(liveFilePath), false);
});

// ---------------------------------------------------------------------------
// 4) Round-owned ConfigWrite cleanup: slot, watchdog, queued modification
// ---------------------------------------------------------------------------
test("cancelSync releases a round config write immediately so the next round on the same path does not block", async t => {
  const { p } = makeConfigPlugin({ maxConcurrent: 2 });
  t.after(() => {
    opConfig.clearAllConfigAckWatchdogs?.(p);
    p.concurrencyLimiter.clear();
    p.progressTracker.dispose();
  });
  serveConfigBytes(p, "round-one");
  p.syncState.activeSyncContext = "ctx-1";
  p.isSyncing = true;
  await opConfig.receiveConfigUpload({ path: CONFIG_PATH, pageIndex: 0, context: "ctx-1" }, p);
  assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), true);
  assert.equal(p.pendingConfigModifies.has(CONFIG_PATH), true);
  assert.equal(p.sent.filter(message => message.action === "SettingModify").length, 1);

  op.cancelSync(p, true);
  assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), false, "round config write slot must be released");
  assert.equal(p.pendingConfigModifies.has(CONFIG_PATH), false, "round pending marker must be cleared");

  p.syncState.activeSyncContext = "ctx-2";
  p.isSyncing = true;
  serveConfigBytes(p, "round-two");
  const nextUpload = opConfig.receiveConfigUpload({ path: CONFIG_PATH, pageIndex: 0, context: "ctx-2" }, p);
  await Promise.race([
    nextUpload,
    tick(250).then(() => { throw new Error("next round upload is still blocked"); }),
  ]);
  assert.equal(p.sent.filter(message => message.action === "SettingModify").length, 2,
    "next round on the same path must upload without waiting on a stale ConfigWrite");
  assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), true);
  await opConfig.receiveConfigModifyAck({ path: CONFIG_PATH }, p);
  assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), false);
});

test("cancelled round config write clears its stale watchdog and never releases the newer slot", async t => {
  const { p, retried } = makeConfigPlugin({ maxConcurrent: 2, timeout: 30 });
  t.after(() => {
    opConfig.clearAllConfigAckWatchdogs?.(p);
    p.concurrencyLimiter.clear();
    p.progressTracker.dispose();
  });
  serveConfigBytes(p, "round-one");
  p.syncState.activeSyncContext = "ctx-1";
  p.isSyncing = true;
  await opConfig.receiveConfigUpload({ path: CONFIG_PATH, pageIndex: 0, context: "ctx-1" }, p);
  op.cancelSync(p, true);
  retried.length = 0;

  // New round uses a long watchdog; the old 30ms watchdog would fire inside this wait.
  p.liveAckTimeoutMs = 5000;
  p.syncState.activeSyncContext = "ctx-2";
  p.isSyncing = true;
  serveConfigBytes(p, "round-two");
  await Promise.race([
    opConfig.receiveConfigUpload({ path: CONFIG_PATH, pageIndex: 0, context: "ctx-2" }, p),
    tick(250).then(() => { throw new Error("next round upload is still blocked"); }),
  ]);
  assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), true);
  await tick(80);
  assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), true, "old watchdog must not release the new slot");
  assert.equal(retried.some(args => args[0] === CONFIG_PATH), false, "old watchdog must not fire after cancellation");
  await opConfig.receiveConfigModifyAck({ path: CONFIG_PATH }, p);
});

test("cancelSync replays a config modification queued behind a round-owned write", async t => {
  const { p } = makeConfigPlugin({ maxConcurrent: 2 });
  t.after(() => {
    opConfig.clearAllConfigAckWatchdogs?.(p);
    p.concurrencyLimiter.clear();
    p.progressTracker.dispose();
  });
  serveConfigBytes(p, "round-one");
  p.syncState.activeSyncContext = "ctx-1";
  p.isSyncing = true;
  await opConfig.receiveConfigUpload({ path: CONFIG_PATH, pageIndex: 0, context: "ctx-1" }, p);
  const queued = await opConfig.configModify(CONFIG_PATH, p, false, "queued-content");
  assert.equal(queued, false, "a modification during an active write is queued");
  assert.equal(p.sent.filter(message => message.action === "SettingModify").length, 1);

  op.cancelSync(p, true);
  assert.equal(await until(() => p.sent.filter(message => message.action === "SettingModify").length === 2), true,
    "queued live modification must be replayed after round cleanup");
  const uploads = p.sent.filter(message => message.action === "SettingModify");
  assert.equal(uploads[1].data.content, "queued-content");
  assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), true);
  await opConfig.receiveConfigModifyAck({ path: CONFIG_PATH }, p);
});

test("SettingModifyAck watchdog replays queued modification immediately after timeout", async t => {
  const { p, retried } = makeConfigPlugin({
    maxConcurrent: 2,
    timeout: 25,
    onRetry: (path) => {
      if (path === CONFIG_PATH) p.liveAckTimeoutMs = 5000;
    },
  });
  t.after(() => {
    opConfig.clearAllConfigAckWatchdogs?.(p);
    p.concurrencyLimiter.clear();
    p.progressTracker.dispose();
  });
  assert.equal(await opConfig.configModify(CONFIG_PATH, p, false, "first-content"), true);
  assert.equal(await opConfig.configModify(CONFIG_PATH, p, false, "second-content"), false);
  assert.equal(p.sent.filter(message => message.action === "SettingModify").length, 1);

  assert.equal(await until(() => p.sent.filter(message => message.action === "SettingModify").length === 2, 300), true,
    "watchdog timeout must replay the queued modification");
  const uploads = p.sent.filter(message => message.action === "SettingModify");
  assert.equal(uploads[1].data.content, "second-content");
  assert.ok(retried.some(args => args[0] === CONFIG_PATH));
  assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), true);
  await opConfig.receiveConfigModifyAck({ path: CONFIG_PATH }, p);
  assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), false);
});

// ---------------------------------------------------------------------------
// 5) Remote config delete must not release a local configDelete slot
// ---------------------------------------------------------------------------
test("remote SettingSyncDelete keeps a local pending configDelete slot until the local ACK/timeout", async t => {
  const { p } = makeConfigPlugin({ maxConcurrent: 2 });
  t.after(() => {
    opConfig.clearAllConfigAckWatchdogs?.(p);
    p.concurrencyLimiter.clear();
    p.progressTracker.dispose();
  });
  serveConfigBytes(p, "unused");
  p.app.vault.adapter.exists = async () => false;
  p.app.vault.adapter.stat = async () => null;

  await opConfig.configDelete(CONFIG_PATH, p, true);
  assert.equal(p.pendingConfigDeleteAcks.has(CONFIG_PATH), true);
  assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), true);

  await opConfig.receiveConfigSyncDelete({ path: CONFIG_PATH }, p);
  assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), true,
    "remote delete must not release the local pending delete slot");
  assert.equal(p.pendingConfigDeleteAcks.has(CONFIG_PATH), true);

  opConfig.receiveConfigDeleteAck({ path: CONFIG_PATH }, p);
  assert.equal(p.pendingConfigDeleteAcks.has(CONFIG_PATH), false);
  assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), false,
    "local delete ACK releases its own slot once");
});

// ---------------------------------------------------------------------------
// 6) Queued live config edits retry after slot cancellation
// ---------------------------------------------------------------------------
test("cancelSync retries a queued live configModify and leaves no stale ConfigWrite", async t => {
  const { p, retried } = makeConfigPlugin({ maxConcurrent: 1 });
  t.after(() => {
    opConfig.clearAllConfigAckWatchdogs?.(p);
    p.concurrencyLimiter.clear();
    p.progressTracker.dispose();
  });
  serveConfigBytes(p, "unused");
  assert.equal(await p.concurrencyLimiter.waitForSlot("busy"), true);
  p.syncState.activeSyncContext = "ctx-live";
  p.isSyncing = true;
  const pendingModify = opConfig.configModify(CONFIG_PATH, p, false, "live-edit");
  assert.equal(await until(() => p.concurrencyLimiter.queue.length === 1), true);

  op.cancelSync(p, true);
  await pendingModify;
  assert.ok(retried.some(args => args[0] === CONFIG_PATH && args[1] === true),
    "queued live config edit must be scheduled for retry");
  assert.equal(p.concurrencyLimiter.activeKeys.size, 0);
  assert.equal(p.pendingConfigModifies.has(CONFIG_PATH), false);

  // No stale write reservation may block a later live edit on the same path.
  assert.equal(await opConfig.configModify(CONFIG_PATH, p, false, "retry-works"), true);
  const upload = p.sent.find(message => message.action === "SettingModify");
  assert.ok(upload);
  assert.equal(upload.data.content, "retry-works");
  await opConfig.receiveConfigModifyAck({ path: CONFIG_PATH }, p);
});

test("cancelSync retries a queued live configDelete and clears ignored state", async t => {
  const { p, retried } = makeConfigPlugin({ maxConcurrent: 1 });
  t.after(() => {
    opConfig.clearAllConfigAckWatchdogs?.(p);
    p.concurrencyLimiter.clear();
    p.progressTracker.dispose();
  });
  assert.equal(await p.concurrencyLimiter.waitForSlot("busy"), true);
  p.syncState.activeSyncContext = "ctx-live";
  p.isSyncing = true;
  const pendingDelete = opConfig.configDelete(CONFIG_PATH, p, true);
  assert.equal(await until(() => p.concurrencyLimiter.queue.length === 1), true);

  op.cancelSync(p, true);
  await pendingDelete;
  assert.ok(retried.some(args => args[0] === CONFIG_PATH && args[1] === true),
    "queued live config delete must be scheduled for retry");
  assert.equal(p.concurrencyLimiter.activeKeys.size, 0);
  assert.equal(p.pendingConfigDeleteAcks.has(CONFIG_PATH), false);
  assert.equal(p.syncState.ignoredConfigFiles.has(CONFIG_PATH), false);
});

test("cancelled round config upload keeps cancel semantics while context-less live upload retries", async t => {
  // Round upload with context: cancellation must not schedule a retry.
  {
    const { p, retried } = makeConfigPlugin({ maxConcurrent: 1 });
    t.after(() => {
      opConfig.clearAllConfigAckWatchdogs?.(p);
      p.concurrencyLimiter.clear();
      p.progressTracker.dispose();
    });
    serveConfigBytes(p, "round");
    assert.equal(await p.concurrencyLimiter.waitForSlot("busy"), true);
    p.syncState.activeSyncContext = "ctx-round";
    p.isSyncing = true;
    const upload = opConfig.receiveConfigUpload({ path: CONFIG_PATH, pageIndex: 0, context: "ctx-round" }, p);
    assert.equal(await until(() => p.concurrencyLimiter.queue.length === 1), true);
    // Cancel just the queued slot while the round context is still current, isolating
    // the operator_config waitForSlot branch from orderedConfigChange's stale retry.
    p.concurrencyLimiter.clear();
    await upload;
    assert.equal(retried.some(args => args[0] === CONFIG_PATH), false,
      "round upload slot cancellation must keep cancel semantics");
    assert.equal(p.pendingConfigPushPaths.has(CONFIG_PATH), false);
  }

  // Context-less live upload: cancellation retries so the edit is not lost.
  {
    const { p, retried } = makeConfigPlugin({ maxConcurrent: 1 });
    t.after(() => {
      opConfig.clearAllConfigAckWatchdogs?.(p);
      p.concurrencyLimiter.clear();
      p.progressTracker.dispose();
    });
    serveConfigBytes(p, "live");
    assert.equal(await p.concurrencyLimiter.waitForSlot("busy"), true);
    const upload = opConfig.receiveConfigUpload({ path: CONFIG_PATH }, p);
    assert.equal(await until(() => p.concurrencyLimiter.queue.length === 1), true);
    op.cancelSync(p, true);
    await upload;
    assert.ok(retried.some(args => args[0] === CONFIG_PATH && args[1] === true),
      "context-less live upload must be retried after slot cancellation");
  }
});

// ---------------------------------------------------------------------------
// 7) Inactivity timeout aborts the SmartSync round
// ---------------------------------------------------------------------------
test("no-progress sync timeout aborts the active SmartSync round exactly once", async t => {
  const p = makePlugin([], { syncEnabled: true, configSyncEnabled: false });
  t.after(() => p.progressTracker.dispose());
  p.syncState.activeSyncContext = "ctx-stall";
  p.isSyncing = true;
  p.isSyncRequesting = false;
  p.websocket.ws = { readyState: 1, bufferedAmount: 0 };
  p.websocket.isAuth = true;
  p.websocket.isConnected = () => true;
  p.settings.configSyncEnabled = false;
  p.progressTracker.getLastActivityTime = () => Date.now() - 301000;
  p.progressTracker.getPhase = () => "download";
  p.progressTracker.getActiveTypes = () => ["note", "file", "folder"];
  p.progressTracker.isTypeFullyDone = () => false;
  p.progressTracker.forceComplete = noop;
  p.progressTracker.resetSyncEndWait = noop;
  p.progressTracker.getSyncEndWait = () => undefined;
  p.progressTracker.hasIncompleteDownload = () => false;
  p.progressTracker.getOverallPct = () => 0;
  p.eventManager = { flushDeferredVaultEvents: noop };

  p.smartSync = new SmartSync(p, noop);
  p.smartSync.round = { context: "ctx-stall" };
  let abortCalls = 0;
  const originalAbort = p.smartSync.abortRound.bind(p.smartSync);
  p.smartSync.abortRound = context => {
    abortCalls++;
    originalAbort(context);
  };

  await op.checkSyncCompletion(p, 123, Date.now() - 301000, "ctx-stall");
  assert.equal(p.syncState.activeSyncContext, null);
  assert.equal(p.isSyncing, false);
  assert.equal(p.smartSync.round, undefined, "inactivity timeout must clear the SmartSync round");
  assert.equal(abortCalls, 1, "inactivity timeout must abort the round exactly once");
});
