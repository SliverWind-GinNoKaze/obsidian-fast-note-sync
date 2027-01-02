import assert from "node:assert/strict";
import { test } from "node:test";
import { helpers, loadModule, makePlugin, moduleStubs, noop, op, opConfig, TFile } from "./simulation-fixture.mjs";

const { ConcurrencyLimiter } = loadModule("src/lib/sync/concurrency_limiter.ts", id => moduleStubs[id] ?? {});
const CONFIG_PATH = ".obsidian/app.json";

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

// ---------------------------------------------------------------------------
// 1) Read-only local config edits are not peer-confirmed or checkpointed
// ---------------------------------------------------------------------------
test("read-only local config edit refused at NeedUpload stays unconfirmed and does not advance lastConfigSyncTime; later writable sync uploads", async t => {
  const p = makePlugin([], {
    syncEnabled: false,
    configSyncEnabled: true,
    readonlySyncEnabled: true,
  });
  t.after(() => {
    opConfig.clearAllConfigAckWatchdogs?.(p);
    p.progressTracker.dispose();
  });
  p.settings.api = "https://sync.example.test";
  p.settings.apiToken = "token";
  p.settings.vault = "vault";
  p.websocket.ws = { readyState: 1, bufferedAmount: 0 };
  p.websocket.isAuth = true;
  p.websocket.isConnected = () => true;
  p.configConflictManager = {
    has: () => false, isBlocked: () => false, isResolving: () => false, cancelResolution: noop,
  };
  p.configHashManager = hashManagerStub();

  const localContent = "local-readonly-edit";
  const localHash = helpers.hashContent(localContent);
  const metadataBefore = Number(p.metadata.get("lastConfigSyncTime") ?? 0);
  assert.equal(metadataBefore, 0);

  // Inventory comparison for a local read-only edit (no pending upload marker).
  p.syncState.activeSyncContext = "ctx-ro";
  p.pendingConfigModifies.clear();
  p.syncState.pendingConfigComparisons.set(CONFIG_PATH, localHash);

  // Server says the local version is newer and must be uploaded; read-only refuses.
  await opConfig.receiveConfigUpload({ path: CONFIG_PATH, pageIndex: 0, context: "ctx-ro" }, p);
  assert.equal(p.sent.some(message => message.action === "SettingModify"), false,
    "read-only mode must not upload the config");

  // Keep the comparison entry as the round's SyncEnd settlement sees it, then finish the round.
  p.syncState.pendingConfigComparisons.set(CONFIG_PATH, localHash);
  p.configSyncEnd = true;
  p.configSyncTasks.failed = 0;
  p.syncState.pendingSyncEndTimestamps.setting = 200;
  op.settleConfigComparisons(p);
  assert.equal(p.configHashManager.confirmed.length, 0,
    "refused read-only local edit must not become a confirmed baseline");
  assert.equal(p.configHashManager.storedHash, null,
    "read-only mode must not cache the local edit as a synced baseline");

  p.progressTracker.reset(["setting"]);
  p.progressTracker.setDownloadTotal("setting", 1);
  p.progressTracker.recordUploadComplete("setting", 0);
  p.progressTracker.recordPageProgress("setting", 0, 1, true);
  p.progressTracker.recordCompleted("setting", 0);
  await op.checkSyncCompletion(p, undefined, Date.now(), "ctx-ro");
  assert.equal(Number(p.metadata.get("lastConfigSyncTime") ?? 0), 0,
    "refused read-only edit must not advance lastConfigSyncTime");

  // A later writable round must still detect and upload the local change.
  p.settings.readonlySyncEnabled = false;
  p.syncState.activeSyncContext = "ctx-rw";
  const localBytes = new TextEncoder().encode(localContent);
  p.app.vault.adapter.exists = async path => path === CONFIG_PATH;
  p.app.vault.adapter.stat = async path => path === CONFIG_PATH
    ? { type: "file", mtime: 300, ctime: 300, size: localBytes.byteLength } : null;
  p.app.vault.adapter.readBinary = async path => {
    if (path !== CONFIG_PATH) throw new Error("missing " + path);
    return localBytes.buffer.slice(0);
  };
  p.sent.length = 0;
  await opConfig.receiveConfigUpload({ path: CONFIG_PATH, pageIndex: 0, context: "ctx-rw" }, p);
  const upload = p.sent.find(message => message.action === "SettingModify");
  assert.ok(upload, "subsequent writable sync must upload the previously refused config");
  assert.equal(upload.data.path, CONFIG_PATH);
  assert.equal(upload.data.content, localContent);
});

// ---------------------------------------------------------------------------
// 2) Delete ACK/watchdog ownership versus pre-slot reserved config writes
// ---------------------------------------------------------------------------
function configSlotPlugin(options = {}) {
  const p = makePlugin([], {
    syncEnabled: false,
    configSyncEnabled: true,
    readonlySyncEnabled: false,
    concurrencyControlEnabled: true,
    maxConcurrentUploads: 1,
  });
  p.settings.vault = "vault";
  p.settings.api = "https://sync.example.test";
  p.settings.apiToken = "token";
  p.websocket.ws = { readyState: 1 };
  p.websocket.isAuth = true;
  p.websocket.isConnected = () => true;
  p.concurrencyLimiter = new ConcurrencyLimiter(p);
  p.liveAckTimeoutMs = options.timeout ?? 30000;
  p.configConflictManager = {
    has: () => false, isBlocked: () => false, isResolving: () => false, cancelResolution: noop,
  };
  const retried = [];
  p.smartSync = {
    retryTransfer: (...args) => retried.push(args),
    configChanged: noop,
    abortRound: noop,
    holdRepair: () => false,
    ackStructural: noop,
  };
  p.configHashManager = hashManagerStub();
  p.lastSyncPathDeleted = new Set();
  p.addIgnoredConfigFile = path => p.syncState.ignoredConfigFiles.add(path);
  p.removeIgnoredConfigFile = path => p.syncState.ignoredConfigFiles.delete(path);
  p.app.vault.adapter.exists = async () => false;
  p.app.vault.adapter.stat = async () => null;
  p.app.vault.adapter.readBinary = async () => new ArrayBuffer(0);
  p.websocket.SendMessage = async (action, _data, before, after) => {
    if (before?.()) return false;
    p.sent.push({ action });
    after?.();
    return true;
  };
  return { p, retried };
}

async function startDeleteInFlight(p, path) {
  await opConfig.configDelete(path, p, true);
  assert.equal(p.pendingConfigDeleteAcks.has(path), true, "delete must await its ACK");
  assert.equal(p.concurrencyLimiter.activeKeys.has(path), true, "delete must own the limiter slot");
}

function slowDiskRead(p, content) {
  let resolveStat;
  const gate = new Promise(resolve => { resolveStat = resolve; });
  const bytes = new TextEncoder().encode(content);
  const hash = helpers.hashContent(content);
  p.app.vault.adapter.exists = async path => true;
  p.app.vault.adapter.stat = () => gate;
  p.app.vault.adapter.readBinary = async () => bytes.buffer.slice(0);
  p.configHashManager.getPathHash = () => hash;
  p.configHashManager.getConfirmedHash = () => hash;
  return {
    hash,
    release: () => resolveStat({ type: "file", mtime: 100, ctime: 100, size: bytes.byteLength }),
  };
}

test("SettingDeleteAck during a pre-slot reserved slow read releases the delete slot and never strands pending state", async t => {
  const { p } = configSlotPlugin();
  t.after(() => opConfig.clearAllConfigAckWatchdogs?.(p));
  await startDeleteInFlight(p, CONFIG_PATH);

  const read = slowDiskRead(p, "same");
  const modify = opConfig.configModify(CONFIG_PATH, p, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), true);

  opConfig.receiveConfigDeleteAck({ path: CONFIG_PATH }, p);
  assert.equal(p.pendingConfigDeleteAcks.has(CONFIG_PATH), false,
    "delete ACK must clear the pending delete marker");
  assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), false,
    "pre-slot reserved write must not keep the delete slot alive");

  read.release();
  await modify;
  assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), false,
    "early return before waitForSlot must not leak a slot");
});

test("SettingDeleteAck watchdog during a pre-slot reserved slow read clears pending delete and releases the slot", async t => {
  const { p, retried } = configSlotPlugin({ timeout: 15 });
  t.after(() => opConfig.clearAllConfigAckWatchdogs?.(p));
  await startDeleteInFlight(p, CONFIG_PATH);

  const read = slowDiskRead(p, "same");
  const modify = opConfig.configModify(CONFIG_PATH, p, true);
  await new Promise(resolve => setImmediate(resolve));

  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(p.pendingConfigDeleteAcks.has(CONFIG_PATH), false,
    "watchdog must not leave the pending delete marker stranded");
  assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), false,
    "watchdog must release the delete slot when the reserved write has not acquired it");
  assert.ok(retried.some(args => args[0] === CONFIG_PATH && args[1] === true),
    "watchdog should still schedule a delete retry");

  read.release();
  await modify;
  assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), false);
});

test("a config write that took over the delete slot owns cleanup while delete ACK/timeout cannot release it", async t => {
  const { p } = configSlotPlugin();
  t.after(() => opConfig.clearAllConfigAckWatchdogs?.(p));
  await startDeleteInFlight(p, CONFIG_PATH);

  const bytes = new TextEncoder().encode("replacement");
  p.app.vault.adapter.exists = async path => path === CONFIG_PATH;
  p.app.vault.adapter.stat = async path => path === CONFIG_PATH
    ? { type: "file", mtime: 400, ctime: 400, size: bytes.byteLength } : null;
  p.app.vault.adapter.readBinary = async () => bytes.buffer.slice(0);
  p.syncState.activeSyncContext = "ctx-takeover";
  p.websocket.SendMessage = async (action, _data, before, after) => {
    if (before?.()) return false;
    p.sent.push({ action });
    if (action === "SettingDelete") after?.();
    return true;
  };

  await opConfig.receiveConfigUpload({ path: CONFIG_PATH, pageIndex: 0, context: "ctx-takeover" }, p);
  assert.equal(p.sent.some(message => message.action === "SettingModify"), true);
  assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), true,
    "submitted upload should retain the slot it took over");
  assert.equal(p.pendingConfigDeleteAcks.has(CONFIG_PATH), true,
    "delete marker is still present until its ACK arrives");

  opConfig.receiveConfigDeleteAck({ path: CONFIG_PATH }, p);
  assert.equal(p.pendingConfigDeleteAcks.has(CONFIG_PATH), false);
  assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), true,
    "delete ACK must not release a slot now owned by the active config write");

  await opConfig.receiveConfigModifyAck({ path: CONFIG_PATH }, p);
  assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), false,
    "the write's own ACK releases the takeover slot");
});

// ---------------------------------------------------------------------------
// 3) Round cleanup preserves live upload slots while cancelling round work
// ---------------------------------------------------------------------------
test("failed handleSync cancels only round-owned limiter work and keeps live active/queued uploads", async t => {
  const p = makePlugin([new TFile("a.md", "hello", 10)], {
    syncEnabled: true,
    configSyncEnabled: false,
    concurrencyControlEnabled: true,
    maxConcurrentUploads: 2,
  });
  p.registerEvent = p.registerInterval = p.app.vault.on = noop;
  t.after(() => p.progressTracker.dispose());
  p.concurrencyLimiter = new ConcurrencyLimiter(p);
  const limiter = p.concurrencyLimiter;
  p.websocket.ws = { readyState: 1, bufferedAmount: 0 };
  p.websocket.isConnected = () => true;
  p.websocket.isAuth = true;

  assert.equal(await limiter.waitForSlot("live.md"), true);
  p.syncState.pendingNoteSendSnapshots.set("live.md", { hash: "live", mtime: 10, size: 5 });
  p.syncState.pendingNoteSendSnapshots.set("live-wait.md", { hash: "queued", mtime: 10, size: 5 });

  let queuedRound;
  let queuedLive;
  p.websocket.SendMessage = async action => {
    if (action === "NoteSync") {
      const context = p.syncState.activeSyncContext;
      p.syncState.pendingNoteSendSnapshots.set("round.md", { hash: "round", mtime: 10, size: 5, context });
      p.syncState.pendingNotePushPaths.set("round.md", undefined);
      assert.equal(await limiter.waitForSlot("round.md"), true);
      queuedRound = limiter.waitForSlot("round-queued.md");
      queuedLive = limiter.waitForSlot("live-wait.md");
      throw new Error("Simulated batch send failure");
    }
    return true;
  };

  await op.handleSync(p, true);
  assert.equal(p.isSyncing, false);
  assert.equal(p.syncState.activeSyncContext, null);
  assert.equal(limiter.activeKeys.has("live.md"), true, "live active upload slot must survive round failure");
  assert.equal(p.syncState.pendingNoteSendSnapshots.has("live.md"), true);
  assert.equal(limiter.activeKeys.has("round.md"), false, "round slot must be released");
  assert.equal(p.syncState.pendingNoteSendSnapshots.has("round.md"), false);
  assert.equal(await queuedRound, false, "queued round waiter must be cancelled");
  assert.equal(await queuedLive, true, "queued live waiter must survive and be admitted");
  assert.equal(limiter.activeKeys.has("live-wait.md"), true);
  limiter.clear();
});

test("cancelSync cancels only round-owned limiter work and preserves live upload slots/snapshots", async t => {
  const p = makePlugin([], {
    syncEnabled: true,
    configSyncEnabled: false,
    concurrencyControlEnabled: true,
    maxConcurrentUploads: 2,
  });
  t.after(() => p.progressTracker.dispose());
  p.concurrencyLimiter = new ConcurrencyLimiter(p);
  const limiter = p.concurrencyLimiter;
  p.syncState.activeSyncContext = "ctx-cancel";
  p.isSyncing = true;

  assert.equal(await limiter.waitForSlot("live.md"), true);
  p.syncState.pendingNoteSendSnapshots.set("live.md", { hash: "live", mtime: 10, size: 5 });
  p.syncState.pendingNoteSendSnapshots.set("live-wait.md", { hash: "queued", mtime: 10, size: 5 });
  assert.equal(await limiter.waitForSlot("round.md"), true);
  p.syncState.pendingNoteSendSnapshots.set("round.md", { hash: "round", mtime: 10, size: 5, context: "ctx-cancel" });
  p.syncState.pendingNotePushPaths.set("round.md", undefined);
  const queuedRound = limiter.waitForSlot("round-queued.md");
  const queuedLive = limiter.waitForSlot("live-wait.md");

  op.cancelSync(p, true, true, "cancel");
  assert.equal(p.isSyncing, false);
  assert.equal(limiter.activeKeys.has("live.md"), true, "live active upload slot must survive cancellation");
  assert.equal(p.syncState.pendingNoteSendSnapshots.has("live.md"), true);
  assert.equal(limiter.activeKeys.has("round.md"), false, "round slot must be released");
  assert.equal(p.syncState.pendingNoteSendSnapshots.has("round.md"), false);
  assert.equal(await queuedRound, false, "queued round waiter must be cancelled");
  assert.equal(await queuedLive, true, "queued live waiter must survive and be admitted");
  assert.equal(limiter.activeKeys.has("live-wait.md"), true);
  limiter.clear();
});
