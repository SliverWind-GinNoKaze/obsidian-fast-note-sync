import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { helpers, loadModule, makePlugin, moduleStubs, noop, op, opConfig, TFile } from "./simulation-fixture.mjs";

const { SmartSync } = loadModule("src/lib/sync/smart_sync.ts", id => moduleStubs[id] ?? {});
const { SyncState } = loadModule("src/lib/sync/sync_state.ts", id => moduleStubs[id] ?? {});

// ---------------------------------------------------------------------------
// SmartSync harness for change-sequence and config-only round tests
// ---------------------------------------------------------------------------
const smartSource = readFileSync(new URL("../src/lib/sync/smart_sync.ts", import.meta.url), "utf8");
const smartCode = ts.transpileModule(smartSource, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020
}}).outputText;

function smartHarness(store = new Map(), overrides = {}) {
  class TFileStub {
    constructor(path) {
      this.path = path;
      this.extension = path.split(".").pop();
      this.stat = { mtime: 1, size: 1 };
    }
  }
  const exports = {}, events = {}, calls = [], document = { hidden: false };
  let clock = 0;
  const window = { setTimeout: (fn, ms) => { if (ms === 16) queueMicrotask(fn); return 1; }, clearTimeout: noop, setInterval: () => 2 };
  runInNewContext(smartCode, { exports, window, document, activeDocument: document, Date: { now: () => clock },
    require: () => ({ TFile: TFileStub, dumpError: noop, hashContent: String, hashContentAsync: async text => text,
      isPathExcluded: () => false, isLargeBinarySyncRisk: () => false }) });
  const file = new TFileStub("x.md");
  const on = (e, fn) => { events[e] = fn; };
  const plugin = {
    app: {
      vault: { on, getFileByPath: path => path === file.path ? file : null, getAllLoadedFiles: () => [file] },
      workspace: { on }, loadLocalStorage: key => store.get(key),
      saveLocalStorage: (key, value) => store.set(key, value)
    },
    settings: { smartSync: true, backgroundAudit: true, changeSequence: false, vault: "v", syncEnabled: true,
      configSyncEnabled: false, ...overrides },
    localStorageManager: { getMetadata: () => true, syncPathPrefix: "_localStorage/" },
    registerInterval: noop, registerEvent: noop, websocket: { isAuth: true, isRegister: true },
    fileHashManager: { isReady: () => true, getValidHash: () => "h", getPathHash: () => "h", getAllPaths: () => [file.path] },
    folderSnapshotManager: { isReady: () => true },
    configManager: { clearAuditSnapshot: noop },
    fileDownloadSessions: new Map(), isSyncing: false,
    pendingNoteModifies: new Map(), pendingUploadHashes: new Map(), pendingNoteDeleteAcks: new Set(),
    pendingFileDeleteAcks: new Set(), pendingConfigDeleteAcks: new Set(), pendingConfigModifies: new Map(),
    syncState: { direction: undefined, pendingFileSendSnapshots: new Map(), conflictedPaths: new Set() }
  };
  const s = new exports.SmartSync(plugin, full => calls.push(full));
  s.start();
  return { s, plugin, events, calls, document, file, store,
    idle: async (ms = 310000) => { clock += ms; await s.idle(); } };
}

test("config-only change-sequence round settles setting head and rewind without idle repair loops", async () => {
  const { s, plugin, calls, idle } = smartHarness(new Map(), { configSyncEnabled: true });
  plugin.settings.changeSequence = true;
  s.connect(noop);
  s.observe({ epoch: "a", seq: 1 });
  assert.equal(s.begin("base", false, true, false, true), null);
  assert.equal(s.configCandidates("base", false), null);
  s.finish("base", { vault: true, config: true });
  assert.equal(s.watchCursor().after, 1);

  s.observe({ epoch: "a", seq: 2, changes: [{ seq: 2, kind: "setting", stamp: 55 }] });
  assert.equal(s.begin("cfg", true, false, false, true), null);
  assert.equal(s.cursor("cfg", "setting", 100), 54, "config-only round must apply the setting rewind floor");
  assert.equal(s.configCandidates("cfg", true), null, "a rewound config round must use inventory");
  s.finish("cfg", { vault: false, config: true });
  assert.equal(s.watchCursor().after, 2, "a config-only round may commit a config-only head");

  // Rewind floor is cleared once the observed head is committed.
  assert.deepEqual([...(s.begin("after", true, true, false) ?? [])], []);
  assert.equal(s.cursor("after", "setting", 100), 100);
  s.finish("after", { vault: true, config: true });

  plugin.settings.backgroundAudit = false;
  calls.length = 0;
  await idle();
  await idle();
  assert.deepEqual(calls, [], "settled config head must not keep repairing or reconciling");
});

test("config-only round does not commit past unscanned vault changes", async () => {
  const { s, plugin, calls, idle } = smartHarness(new Map(), { configSyncEnabled: true });
  plugin.settings.changeSequence = true;
  plugin.settings.backgroundAudit = false;
  s.connect(noop);
  s.observe({ epoch: "a", seq: 1 });
  assert.equal(s.begin("base", false, true, false, true), null);
  assert.equal(s.configCandidates("base", false), null);
  s.finish("base", { vault: true, config: true });
  assert.equal(s.watchCursor().after, 1);

  s.observe({ epoch: "a", seq: 3, changes: [
    { seq: 2, kind: "note", stamp: 44 },
    { seq: 3, kind: "setting", stamp: 55 },
  ] });
  assert.equal(s.begin("cfg", true, false, false, true), null);
  assert.equal(s.cursor("cfg", "setting", 100), 54);
  s.finish("cfg", { vault: false, config: true });
  assert.equal(s.watchCursor().after, 1, "unscanned vault change must keep the head cursor behind");

  await idle();
  assert.deepEqual(calls, [false], "idle must repair the uncovered vault change exactly once");
  assert.equal(s.begin("auto", true, true, false, true), null);
  s.finish("auto", { vault: true, config: true });
  assert.equal(s.watchCursor().after, 3);
  const before = calls.length;
  await idle();
  assert.equal(calls.length, before);
});

// ---------------------------------------------------------------------------
// Mirror rounds flush deferred config writes only after direction clears
// ---------------------------------------------------------------------------
test("mirror round completion and cancellation flush queued config changes after direction clears", async () => {
  for (const mode of ["complete", "cancel"]) {
    const p = makePlugin([], { syncEnabled: true, configSyncEnabled: true, smartSync: true });
    p.settings.vault = "v";
    p.websocket.isAuth = true;
    p.websocket.isConnected = () => true;
    p.websocket.ws = { readyState: 1, bufferedAmount: 0 };
    p.isSyncing = true;
    p.syncState.activeSyncContext = "mirror-ctx";
    p.syncState.direction = "pull";
    p.syncState.mirror = {
      allowed: new Set(), changes: new Map(), revisions: {},
      finish: async () => ({ note: 0, file: 0, folder: 0 }),
    };
    let pendingConfig = true;
    const flushes = [];
    let sentConfig = 0;
    p.configManager = {
      flushPendingChanges: async () => {
        // Mirrors ConfigManager.flushPendingChanges: cannot send during the round.
        if (p.isSyncing || p.syncState.direction) return;
        flushes.push({ isSyncing: p.isSyncing, direction: p.syncState.direction });
        if (pendingConfig) { pendingConfig = false; sentConfig++; }
      },
      clearPendingChanges: noop,
    };
    const tracker = p.progressTracker;
    tracker.isTypeFullyDone = () => true;
    tracker.getActiveTypes = () => ["note", "folder"];
    tracker.getOverallPct = () => 100;
    tracker.hasIncompleteDownload = () => false;
    tracker.getLastActivityTime = () => Date.now();
    tracker.getPhase = () => "download";
    tracker.forceComplete = noop;
    tracker.resetSyncEndWait = noop;
    tracker.getSyncEndWait = () => undefined;

    // A config write during the mirror round is queued, not sent.
    await p.configManager.flushPendingChanges();
    assert.equal(sentConfig, 0, "config must not be sent during the mirror round");

    if (mode === "complete") {
      await op.checkSyncCompletion(p, undefined, Date.now(), "mirror-ctx");
      assert.equal(p.syncState.activeSyncContext, null);
      assert.equal(p.syncState.direction, undefined);
    } else {
      op.cancelSync(p, false, true, "cancel");
    }
    assert.equal(p.isSyncing, false);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sentConfig, 1, `mirror ${mode} must flush deferred config changes`);
    assert.ok(flushes.every(f => f.isSyncing === false && f.direction === undefined));
  }
});

test("SmartSync idle falls back to reconciliation for config edits deferred by a round", async () => {
  const { s, plugin, calls, idle } = smartHarness(new Map(), { configSyncEnabled: true });
  plugin.settings.backgroundAudit = true;
  plugin.isSyncing = true;
  plugin.syncState.direction = "pull";
  s.configChanged(".obsidian/app.json");
  plugin.isSyncing = false;
  plugin.syncState.direction = undefined;
  await idle();
  assert.deepEqual(calls, [false]);
});

// ---------------------------------------------------------------------------
// Config delete errors stay in config domain and delete watchdog is ownership-guarded
// ---------------------------------------------------------------------------
const wsLogs = [];
const clearedDeleteAcks = [];
const conflictDirCalls = [];
const wsStubs = {
  ...moduleStubs,
  obsidian: {
    ...moduleStubs.obsidian,
    moment: Object.assign(() => ({ format: () => "" }), { locale: noop }),
  },
  "../utils/helpers": {
    ...helpers,
    showSyncNotice: noop,
    dump: noop,
    dumpError: noop,
    safeStringify: value => JSON.stringify(value),
    conflictDirectory: () => ".obsidian/plugins/fast-note-sync/conflict-notes",
    conflictBackupStem: path => path,
    ensureConflictDirectory: async () => { conflictDirCalls.push("ensure"); },
    checkAndNotifyCaseConflict: () => false,
    configIsPathExcluded: () => false,
    isPathExcluded: () => false,
    isFolderSyncPathExcluded: () => false,
  },
  "../../i18n/lang": { $: key => key, logMessageLabel: key => key },
  "./operator_config": { ...opConfig, clearConfigDeleteAck: (plugin, path) => clearedDeleteAcks.push(path) },
  "./operator": {
    cancelSync: noop, consumeQueuedManualSync: noop, handleSync: noop, receiveOperators: new Map(),
    startupSync: noop, startupFullSync: noop, startupInventorySync: noop, settleAllBatchSendSessionsOnClose: noop,
  },
  "../pb/protobuf_mapper": { enSendDTOToProtobuf: () => null, deReceivePacket: () => null },
  "../utils/types": { CLIENT_TYPE: "ObsidianPlugin" },
  "./websocket_client": { WebSocketClient: class { registerBinaryHandler() {} } },
  "./sync_log_manager": { SyncLogManager: { getInstance: () => ({
    addLog: (...args) => wsLogs.push(args), addOrUpdateLog: noop, logReceivedMessage: noop, logSentMessage: noop,
  }) } },
};
const { WebSocketManager } = loadModule("src/lib/sync/websocket_manager.ts", id => wsStubs[id] ?? {});

function configErrorFixture(path) {
  const syncState = new SyncState();
  syncState.activeSyncContext = "round";
  const released = [], retried = [], settled = [], saved = [];
  const pendingModifies = new Map([[path, "pending-hash"]]);
  const plugin = Object.assign(syncState, {
    settings: { vault: "v", offlineSyncStrategy: "manualMerge", configSyncEnabled: true },
    pendingConfigModifies: pendingModifies,
    syncState,
    localStorageManager: {
      syncPathPrefix: "_localStorage/",
      savePending: (...args) => saved.push(args),
    },
    smartSync: { retryTransfer: (...args) => retried.push(args) },
    concurrencyLimiter: { releaseSlot: key => released.push(key) },
    recordSyncCompleted: (...args) => settled.push(args),
    app: { vault: { adapter: {
      exists: async () => true,
      read: async () => "base",
      write: async () => { conflictDirCalls.push("write"); },
      mkdir: async () => {},
      list: async () => ({ files: [], folders: [] }),
    } } },
  });
  plugin.pendingConfigModifies = pendingModifies;
  plugin.pendingConfigDeleteAcks.add(path);
  syncState.pendingNoteSendSnapshots.set(path, { hash: "live", mtime: 1, size: 1 });
  const ws = new WebSocketManager(plugin);
  ws.isAuth = true;
  return { plugin, ws, released, retried, settled, saved, pendingModifies };
}

for (const action of ["SettingDelete", "SettingDeleteAck"]) {
  test(`${action} 530 stays in config domain and never creates note conflicts`, () => {
    const path = ".obsidian/app.json";
    clearedDeleteAcks.length = 0;
    conflictDirCalls.length = 0;
    const ctx = configErrorFixture(path);
    ctx.plugin.syncState.pendingConfigDeleteAcks.add(".obsidian/keep.json");
    ctx.ws.handleStructuredMessage(action, {
      code: 530, vault: "v",
      data: { path, serverContent: "remote", serverHash: "hash", serverMtime: 123 },
    });
    assert.equal(ctx.plugin.pendingConfigDeleteAcks.has(path), false);
    assert.equal(ctx.plugin.pendingConfigDeleteAcks.has(".obsidian/keep.json"), true);
    assert.ok(clearedDeleteAcks.includes(path));
    assert.deepEqual(ctx.retried, [[path, true]], "delete conflict must request config retry");
    assert.deepEqual(ctx.released, [path], "config delete slot must be released once");
    assert.equal(ctx.plugin.syncState.conflictedPaths.size, 0, "must not add a note/config conflict path");
    assert.equal(ctx.plugin.syncState.newConflictedPathsThisRound.size, 0);
    assert.equal(ctx.plugin.syncState.pendingNoteSendSnapshots.has(path), true, "must not touch note snapshots");
    assert.equal(ctx.plugin.noteSyncTasks.failed, 0);
    assert.equal(ctx.plugin.configSyncTasks.failed, 0);
    assert.equal(ctx.pendingModifies.get(path), "pending-hash", "delete conflict must not drop pending modify hash");
    assert.equal(conflictDirCalls.length, 0, "no conflict-notes backup may be written");
    assert.equal(ctx.settled.length, 0);
  });
}

test("non-conflict SettingDelete errors retry as config without touching note state", () => {
  const path = ".obsidian/app.json";
  clearedDeleteAcks.length = 0;
  conflictDirCalls.length = 0;
  const ctx = configErrorFixture(path);
  ctx.ws.handleStructuredMessage("SettingDelete", { code: 500, vault: "v", data: { path } });
  assert.equal(ctx.plugin.pendingConfigDeleteAcks.has(path), false);
  assert.deepEqual(ctx.retried, [[path, true, undefined]]);
  assert.deepEqual(ctx.released, [path]);
  assert.equal(ctx.plugin.syncState.pendingNoteSendSnapshots.has(path), true);
  assert.equal(ctx.plugin.noteSyncTasks.failed, 0);
  assert.equal(ctx.plugin.configSyncTasks.failed, 0);
});

test("SettingDeleteAck watchdog only releases when it still owns the pending delete", async () => {
  const path = ".obsidian/app.json";
  const makeStub = () => {
    const p = makePlugin([], { configSyncEnabled: true });
    p.settings.configSyncEnabled = true;
    p.settings.vault = "v";
    p.liveAckTimeoutMs = 15;
    const released = [], retried = [];
    p.concurrencyLimiter = {
      waitForSlot: async () => true,
      releaseSlot: (...args) => released.push(args),
      clear: noop,
    };
    p.websocket.ws = { readyState: 1 };
    p.websocket.isAuth = true;
    p.configConflictManager = { has: () => false, isBlocked: () => false, isResolving: () => false, cancelResolution: noop };
    p.smartSync = { retryTransfer: (...args) => retried.push(args), configChanged: noop };
    p.lastSyncPathDeleted = new Set();
    p.ignoredConfigFiles = new Set();
    p.addIgnoredConfigFile = noop;
    p.removeIgnoredConfigFile = noop;
    p.localStorageManager = { ...p.localStorageManager, syncPathPrefix: "_localStorage/" };
    p.websocket.SendMessage = async (action, data, before, after) => {
      if (before?.()) return false;
      after?.();
      return true;
    };
    return { p, released, retried };
  };

  // Owned delete: watchdog times out and releases cleanly.
  const owned = makeStub();
  await opConfig.configDelete(path, owned.p, true);
  assert.equal(owned.p.pendingConfigDeleteAcks.has(path), true);
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.equal(owned.p.pendingConfigDeleteAcks.has(path), false);
  assert.ok(owned.released.some(args => args[0] === path));
  assert.deepEqual(owned.retried, [[path, true]]);

  // Path re-used / pending marker gone: stale watchdog must no-op.
  const reused = makeStub();
  await opConfig.configDelete(path, reused.p, true);
  assert.equal(reused.p.pendingConfigDeleteAcks.has(path), true);
  reused.p.pendingConfigDeleteAcks.delete(path); // e.g. error/ACK cleanup or newer owner
  reused.p.websocket.ws = { readyState: 1 };
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.equal(reused.released.some(args => args[0] === path), false,
    "stale delete watchdog must not release a slot it no longer owns");
  assert.deepEqual(reused.retried, []);
  opConfig.clearAllConfigAckWatchdogs(owned.p);
  opConfig.clearAllConfigAckWatchdogs(reused.p);
});

// ---------------------------------------------------------------------------
// Failed handleSync preserves live context-less upload snapshots
// ---------------------------------------------------------------------------
test("failed handleSync clears only round-owned upload snapshots and keeps live ones", async t => {
  const p = makePlugin([new TFile("a.md", "hello", 10)], { syncEnabled: true, configSyncEnabled: false, smartSync: true });
  p.registerEvent = p.registerInterval = p.app.vault.on = noop;
  const smart = p.smartSync = new SmartSync(p, noop);
  smart.start();
  t.after(() => { smart.stop(); p.progressTracker.dispose(); });
  p.websocket.ws = { readyState: 1, bufferedAmount: 0 };
  p.websocket.isConnected = () => true;
  p.websocket.isAuth = true;
  p.websocket.SendMessage = async action => {
    if (action === "NoteSync") {
      const ctx = p.syncState.activeSyncContext;
      p.syncState.pendingNoteSendSnapshots.set("round.md", { hash: "r", mtime: 10, size: 1, context: ctx });
      p.syncState.pendingFileSendSnapshots.set("round.bin", { hash: "r", mtime: 10, size: 1, context: ctx });
      p.syncState.pendingNoteSendSnapshots.set("live.md", { hash: "l", mtime: 10, size: 1 });
      p.syncState.pendingFileSendSnapshots.set("live.bin", { hash: "l", mtime: 10, size: 1 });
      p.syncState.pendingNotePushPaths.set("round.md", undefined);
      throw new Error("Simulated batch send failure");
    }
    return true;
  };

  await op.handleSync(p, true);
  assert.equal(p.isSyncing, false);
  assert.equal(p.syncState.activeSyncContext, null);
  assert.equal(p.syncState.pendingNoteSendSnapshots.has("round.md"), false);
  assert.equal(p.syncState.pendingFileSendSnapshots.has("round.bin"), false);
  assert.equal(p.syncState.pendingNoteSendSnapshots.get("live.md")?.hash, "l",
    "context-less live note snapshot must survive a failed round");
  assert.equal(p.syncState.pendingFileSendSnapshots.get("live.bin")?.hash, "l",
    "context-less live file snapshot must survive a failed round");
  assert.equal(p.syncState.pendingNotePushPaths.size, 0);
  assert.equal(smart.round, undefined);
});
