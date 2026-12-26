import { waveModules } from "./wave-fixture.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { test } from "node:test";

const testDocument = { hidden: false };
const root = path.resolve(import.meta.dirname, "..");
const noop = () => {};

class TFile {
  constructor(filePath, content = "a", mtime = 10) {
    this.path = filePath;
    this.content = content;
    this.extension = filePath.split(".").pop();
    this.stat = { size: content.length, mtime, ctime: 1 };
  }
}

class TFolder {
  constructor(filePath) {
    this.path = filePath;
  }
}

function normalizePath(p) {
  const parts = String(p).replace(/\\/g, "/").split("/");
  const out = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

function loadModule(relPath, requireStub, extraGlobals = {}) {
  const sourcePath = path.join(root, relPath);
  const source = fs.readFileSync(sourcePath, "utf8");
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  const windowObj = {
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: noop,
    requestIdleCallback: undefined,
  };
  vm.runInNewContext(js, {
    require: requireStub,
    module,
    exports: module.exports,
    console,
    performance,
    window: windowObj,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    ArrayBuffer,
    Uint8Array,
    DataView,
    ...extraGlobals,
  }, { filename: sourcePath });
  return module.exports;
}

const logManager = {
  addLog: noop,
  addOrUpdateLog: noop,
  logReceivedMessage: noop,
  logSentMessage: noop,
  getLogs: () => [],
};
const SyncLogManagerStub = { SyncLogManager: { getInstance: () => logManager } };
const bypassStub = {
  nativeFetch: async () => { throw new Error("network disabled in test"); },
  vaultDelete: noop, dump: noop, dumpError: noop, setLogEnabled: noop, logLevel: () => "off",
};
const helperStubs = {
  obsidian: { Notice: class { setMessage() {} hide() {} }, normalizePath, TFolder, TFile, Platform: { isMobile: false }, App: class {} },
  "../../i18n/lang": { $: (key) => key },
  "../../main": {},
  "./sync_log_manager": SyncLogManagerStub,
  "../sync/sync_log_manager": SyncLogManagerStub,
  "./helpers_obsidian_bypass": bypassStub,
  "../helpers_obsidian_bypass": bypassStub,
};
const helpers = loadModule("src/lib/utils/helpers.ts", (id) => helperStubs[id] ?? (() => { throw new Error("missing helper dep: " + id); })(), {
  activeDocument: undefined,
  crypto: { getRandomValues: (a) => a },
});

const moduleStubs = {
  ...waveModules,
  obsidian: helperStubs.obsidian,
  "../../i18n/lang": helperStubs["../../i18n/lang"],
  "../../main": {},
  "../utils/helpers": helpers,
  "./sync_log_manager": SyncLogManagerStub,
  "../sync/sync_log_manager": SyncLogManagerStub,
  "./operator_file": new Proxy({ isPluginUnloading: false, recoverInterruptedDownloads: async () => {}, resetFileDownloadSessions: noop, failStalledFileDownloadSessions: noop, failWindowDownload: noop, checkAndUploadAttachments: async () => {} }, { get: (target, key) => key in target ? target[key] : noop }),
  "./operator_note": new Proxy({}, { get: () => noop }),
  "./operator_folder": null,
  "./operator_config": null,
  "./mirror": { prepareMirror: async () => ({ allowed: new Set(), changes: new Map(), revisions: {}, finish: async () => ({ note: 0, file: 0, folder: 0 }) }) },
  "./download_window": new Proxy({}, { get: () => noop }),
  "../storage/file_cloud_preview": { FileCloudPreview: { isRestrictedType: (ext) => ext === ".pdf" } },
  "../../views/confirm-modal": { ConfirmModal: class { open() {} } },
  "../api/http_api_service": { HttpApiService: new Proxy({}, { get: () => noop }) },
  "./websocket_client": { WebSocketClient: class { registerBinaryHandler() {} } },
  "./websocket_action": loadModule("src/lib/sync/websocket_action.ts", (id) => moduleStubs[id] ?? {}, {}),
};
moduleStubs["./operator_config"] = loadModule("src/lib/sync/operator_config.ts", (id) => moduleStubs[id] ?? {}, {});
moduleStubs["./operator_folder"] = loadModule("src/lib/sync/operator_folder.ts", (id) => moduleStubs[id] ?? {}, {});
const op = loadModule("src/lib/sync/operator.ts", (id) => moduleStubs[id] ?? {}, {});
const { SmartSync } = loadModule("src/lib/sync/smart_sync.ts", (id) => moduleStubs[id] ?? {}, {
  document: testDocument, activeDocument: testDocument,
});
const { SyncState } = loadModule("src/lib/sync/sync_state.ts", (id) => moduleStubs[id] ?? {}, {});
const { SyncProgressTracker } = loadModule("src/lib/sync/sync_progress_tracker.ts", (id) => moduleStubs[id] ?? {}, {});

function makePlugin(files, settings = {}, store = new Map()) {
  const syncState = new SyncState();
  const tracker = new SyncProgressTracker();
  const metadata = new Map([
    ["lastNoteSyncTime", 50],
    ["lastFileSyncTime", 50],
    ["lastConfigSyncTime", 50],
    ["lastFolderSyncTime", 50],
    ["isInitSync", false],
  ]);
  const sent = [];
  const events = {};
  const configFiles = new Map([[".obsidian/app.json", '{"a":1}']]);
  const adapter = {
    stat: async (p) => {
      if (configFiles.has(p)) {
        const content = configFiles.get(p);
        return { type: "file", mtime: 60, ctime: 1, size: content.length };
      }
      const f = files.find((x) => x instanceof TFile && x.path === p);
      return f ? { type: "file", mtime: f.stat.mtime, ctime: f.stat.ctime, size: f.stat.size } : null;
    },
    exists: async (p) => p === ".obsidian" || configFiles.has(p) || files.some((x) => x.path === p),
    list: async (dir) => {
      if (dir === ".obsidian") return { files: [...configFiles.keys()], folders: [] };
      return { files: [], folders: [] };
    },
    read: async (p) => {
      if (configFiles.has(p)) return configFiles.get(p);
      const f = files.find((x) => x instanceof TFile && x.path === p);
      if (f) return f.content;
      throw new Error("missing file: " + p);
    },
    readBinary: async (p) => {
      const content = configFiles.has(p)
        ? configFiles.get(p)
        : files.find((x) => x instanceof TFile && x.path === p)?.content;
      if (content === undefined) throw new Error("missing binary: " + p);
      return new TextEncoder().encode(content).buffer;
    },
  };
  const vault = {
    configDir: ".obsidian",
    adapter,
    on: (ev, fn) => { events[ev] = fn; return {}; },
    getName: () => "test-vault",
    getAllLoadedFiles: () => files,
    getFileByPath: (p) => files.find((f) => f instanceof TFile && f.path === p) ?? null,
    getAbstractFileByPath: (p) => files.find((f) => f.path === p) ?? null,
    getFiles: () => files.filter((f) => f instanceof TFile),
    read: async (f) => f.content,
  };
  const plugin = Object.assign(syncState, {
    syncState,
    progressTracker: tracker,
    settings: {
      syncEnabled: true,
      configSyncEnabled: true,
      readonlySyncEnabled: false,
      manualSyncEnabled: false,
      vault: "test-vault",
      api: "http://test.invalid",
      apiToken: "test-token",
      syncExcludeFolders: "",
      syncExcludeWhitelist: "",
      syncExcludeExtensions: "",
      configSyncOtherDirs: "",
      offlineDeleteSyncEnabled: false,
      offlineSyncStrategy: "",
      smartSync: true,
      backgroundAudit: true,
      changeSequence: false,
      cloudPreviewEnabled: false,
      cloudPreviewTypeRestricted: false,
      binarySyncLimitEnabled: false,
      noteSyncLimit: 50,
      attachmentSyncLimit: 50,
      isShowNotice: false,
      protobufEnabled: true,
      ...settings,
    },
    manifest: { id: "fast-note-sync-rev", dir: ".obsidian/plugins/fast-note-sync-rev" },
    app: {
      vault,
      workspace: { getActiveFile: () => null, on: (ev, fn) => { events[ev] = fn; return {}; } },
      loadLocalStorage: (key) => (store.has(key) ? store.get(key) : null),
      saveLocalStorage: (key, value) => {
        if (value === null || value === undefined) store.delete(key);
        else store.set(key, value);
      },
    },
    registerEvent: noop,
    registerInterval: noop,
    registerDomEvent: noop,
    folderSnapshotManager: {
      isReady: () => true,
      getMtime: () => 50,
      getAllPaths: () => [],
      setFolderMtimes: noop,
      removeFolders: noop,
      flush: noop,
      reconcileWithVault: noop,
    },
    fileHashManager: {
      isReady: () => true,
      getAllPaths: () => [],
      getValidHash: () => null,
      getValidHashEntry: () => null,
      getPathHash: () => null,
      bulkSetFromScanned: noop,
      flush: noop,
      setLocalHashCache: noop,
      removeFileHashes: noop,
      awaitingRepair: () => false,
    },
    configHashManager: {
      isReady: () => true,
      getAllPaths: () => [],
      getValidHash: () => null,
      getValidHashEntry: () => null,
      getPathHash: () => null,
      setFileHash: noop,
      confirm: noop,
      wasConfirmed: () => false,
      removeFileHashes: noop,
      bulkSetFromScanned: noop,
      flush: noop,
    },
    localStorageManager: {
      syncPathPrefix: "_localStorage/",
      getMetadata: (key) => metadata.get(key) ?? 0,
      setMetadata: (key, value) => metadata.set(key, value),
      savePending: noop,
      clearPending: noop,
      getKeys: () => [],
      getStorageConfigs: async () => [],
    },
    websocket: {
      isAuth: true,
      isRegister: true,
      isConnected: () => true,
      ws: null,
      oneWayPending: false,
      SendMessage: async (action, data, before, after) => {
        if (before && before()) return false;
        sent.push({ action, data });
        after?.();
        return true;
      },
      on: noop,
      off: noop,
    },
    menuManager: { ribbonIconStatus: true },
    statusBarManager: { updateConflictBadge: noop },
    configManager: { flushPendingChanges: async () => {}, updateFileState: noop, markInventoryReady: noop },
    eventManager: { flushAuthRetries: noop },
    concurrencyLimiter: { clear: noop, releaseSlot: noop, waitForSlot: async () => true },
    syncPageStateMap: new Map(),
    fileDownloadSessions: new Map(),
    resetSyncTasks: () => syncState.resetSession(),
    recordSyncCompleted: noop,
    updateStatusBar: noop,
    sent,
    events,
    store,
    metadata,
    configFiles,
  });
  return plugin;
}

const arr = (x) => (Array.isArray(x) ? [...x] : x);

test("1. Per-domain finish(): config failure does not block vault baseline, vault failure does not block config baseline", () => {
  const a = new TFile("a.md", "hello");
  const store = new Map();
  const p = makePlugin([a], { changeSequence: true }, store);
  p.metadata.set("isInitSync", true);
  const s = new SmartSync(p, noop);
  s.start();
  s.connect(noop);
  s.observe({ epoch: "e1", seq: 10 });

  // Cold round: config fails (including retryTransfer), vault succeeds.
  assert.equal(s.begin("r1", true, true, false), null);
  assert.equal(s.configCandidates("r1", true), null);
  s.retryTransfer(".obsidian/bad.json", true);
  s.finish("r1", { vault: true, config: false });

  // Head must NOT advance since config failed.
  assert.equal(s.watchCursor().after, 0);
  // Vault baseline IS established and survives restart without full vault scan!
  s.stop();
  const p2 = makePlugin([a], { changeSequence: true }, store);
  p2.metadata.set("isInitSync", true);
  const s2 = new SmartSync(p2, noop);
  s2.start();
  assert.deepEqual(arr(s2.begin("r2", true, true, false)), []);
  // Config still needs full inventory because it failed in r1.
  assert.equal(s2.configCandidates("r2", true), null);
  s2.finish("r2", { vault: true, config: true });
  assert.equal(s2.recovering(".obsidian/bad.json"), false);

  // Now test the converse: fresh store where vault fails on cold start and config succeeds.
  const store2 = new Map();
  const p3 = makePlugin([a], { changeSequence: true }, store2);
  p3.metadata.set("isInitSync", true);
  const s3 = new SmartSync(p3, noop);
  s3.start();
  s3.connect(noop);
  s3.observe({ epoch: "e2", seq: 5 });
  assert.equal(s3.begin("c1", true, true, false), null);
  assert.equal(s3.configCandidates("c1", true), null);
  s3.retryTransfer("big.pdf", false);
  s3.finish("c1", { vault: false, config: true });

  // Head must NOT advance since vault failed.
  assert.equal(s3.watchCursor().after, 0);
  // Config baseline IS established and survives restart!
  assert.equal(s3.hasConfigBaseline(), true);
  s3.stop();
  const p4 = makePlugin([a], { changeSequence: true }, store2);
  p4.metadata.set("isInitSync", true);
  const s4 = new SmartSync(p4, noop);
  s4.start();
  s4.connect(noop);
  s4.observe({ epoch: "e2", seq: 5 });
  // Vault needs inventory (failed in c1), config resumes indexed with []!
  assert.equal(s4.begin("c2", true, true, false), null);
  assert.deepEqual(arr(s4.configCandidates("c2", true)), []);
  s4.finish("c2", { vault: true, config: true });
  assert.equal(s4.watchCursor().after, 5);
  assert.equal(s4.recovering("big.pdf"), false);
  p.progressTracker.dispose();
  p2.progressTracker.dispose();
  p3.progressTracker.dispose();
  p4.progressTracker.dispose();
});

test("2. checkSyncCompletion: 1 config failure still sets isInitSync and establishes vault baseline; 1 file failure still settles config", async () => {
  const a = new TFile("a.md", "hello");
  const p = makePlugin([a], { syncEnabled: true, configSyncEnabled: true });
  const s = p.smartSync = new SmartSync(p, noop);
  s.start();

  // Simulate cold round where vault succeeds and 1 config fails.
  const ctx = "ctx-config-fail";
  p.syncState.activeSyncContext = ctx;
  p.expectedSyncCount = 4;
  p.progressTracker.reset(["note", "file", "folder", "setting"]);
  for (const t of ["note", "file", "folder", "setting"]) {
    p.progressTracker.setDownloadTotal(t, 0);
    p.progressTracker.recordUploadComplete(t, 0);
  }
  assert.equal(s.begin(ctx, true, true, false), null);
  assert.equal(s.configCandidates(ctx, true), null);
  p.configSyncTasks.failed = 1;
  s.retryTransfer(".obsidian/broken.json", true);

  await op.checkSyncCompletion(p, undefined, Date.now(), ctx);

  // isInitSync MUST be set because enabled vault domain succeeded cleanly!
  assert.equal(p.metadata.get("isInitSync"), true);
  // Next round: vault is indexed (no full scan!), config still runs inventory.
  assert.deepEqual(arr(s.begin("after-cfg-fail", true, true, false)), []);
  assert.equal(s.configCandidates("after-cfg-fail", true), null);
  s.finish("after-cfg-fail", true);

  // Now simulate converse: cold round where 1 attachment fails and config succeeds.
  const p2 = makePlugin([a], { syncEnabled: true, configSyncEnabled: true });
  const s2 = p2.smartSync = new SmartSync(p2, noop);
  s2.start();
  const ctx2 = "ctx-file-fail";
  p2.syncState.activeSyncContext = ctx2;
  p2.expectedSyncCount = 4;
  p2.progressTracker.reset(["note", "file", "folder", "setting"]);
  for (const t of ["note", "file", "folder", "setting"]) {
    p2.progressTracker.setDownloadTotal(t, 0);
    p2.progressTracker.recordUploadComplete(t, 0);
  }
  assert.equal(s2.begin(ctx2, true, true, false), null);
  assert.equal(s2.configCandidates(ctx2, true), null);
  p2.fileSyncTasks.failed = 1;
  s2.retryTransfer("attach.png", false);

  await op.checkSyncCompletion(p2, undefined, Date.now(), ctx2);

  // Vault failed so isInitSync remains false, yet config baseline/verifiedAt WAS settled!
  assert.equal(p2.metadata.get("isInitSync"), false);
  assert.equal(s2.begin("after-file-fail", true, true, false), null);
  assert.deepEqual(arr(s2.configCandidates("after-file-fail", true)), []);
  s2.finish("after-file-fail", true);
  p.progressTracker.dispose();
  p2.progressTracker.dispose();
});

test("3. Mid-round per-file retryTransfer on resumable round does not discard unrelated completed paths", () => {
  const a = new TFile("a.md", "a");
  const b = new TFile("b.md", "b");
  const p = makePlugin([a, b], { changeSequence: true });
  p.metadata.set("isInitSync", true);
  const s = new SmartSync(p, noop);
  s.start();
  s.connect(noop);
  s.observe({ epoch: "e1", seq: 1 });
  assert.equal(s.begin("cold", true, true, false), null);
  assert.equal(s.configCandidates("cold", true), null);
  s.finish("cold", true);
  assert.equal(s.watchCursor().after, 1);

  // Mark both a.md and b.md dirty, plus a config change.
  p.events.modify(a);
  p.events.modify(b);
  s.configChanged(".obsidian/app.json");
  s.observe({ epoch: "e1", seq: 2 });

  const cands = s.begin("warm1", true, true, false);
  assert.deepEqual([...cands].map((f) => f.path).sort(), ["a.md", "b.md"]);
  assert.deepEqual(arr(s.configCandidates("warm1", true)), [".obsidian/app.json"]);

  // Mid-round: b.md hits retryTransfer (e.g., modified while hashing).
  s.retryTransfer("b.md");
  s.finish("warm1", { vault: true, config: true });

  // Head must not advance while a mid-round retry was added.
  assert.equal(s.watchCursor().after, 1);
  // a.md and .obsidian/app.json were settled! Only b.md remains for next indexed round.
  const nextCands = s.begin("warm2", true, true, false);
  assert.deepEqual([...nextCands].map((f) => f.path), ["b.md"]);
  assert.deepEqual(arr(s.configCandidates("warm2", true)), []);
  s.finish("warm2", { vault: true, config: true });
  assert.equal(s.watchCursor().after, 2);
  assert.deepEqual(arr(s.begin("warm3", true, true, false)), []);
  p.progressTracker.dispose();
});

test("4. conflictedPaths, cloudPreviewEnabled, and pending*Modifies do not force full scans", async () => {
  const noteOk = new TFile("ok.md", "ok");
  const noteConflict = new TFile("conflict.md", "c");
  const notePending = new TFile("pending.md", "p");
  const attachPending = new TFile("pic.png", "bin");
  const p = makePlugin([noteOk, noteConflict, notePending, attachPending], {
    cloudPreviewEnabled: true,
    cloudPreviewTypeRestricted: false,
    configSyncEnabled: true,
  });
  p.metadata.set("isInitSync", true);
  const s = p.smartSync = new SmartSync(p, noop);
  s.start();

  // Warm baseline first.
  assert.equal(s.begin("base", true, true, false), null);
  assert.equal(s.configCandidates("base", true), null);
  s.finish("base", true);

  // Add unresolved conflict + restored pending edits (including a virtual localStorage config key).
  p.syncState.conflictedPaths.add("conflict.md");
  p.events.modify(noteConflict);
  p.pendingNoteModifies.set("pending.md", "hash-p");
  p.pendingUploadHashes.set("pic.png", "hash-pic");
  p.pendingConfigModifies.set(".obsidian/app.json", "hash-cfg");
  p.pendingConfigModifies.set("_localStorage/theme", "hash-ls");

  // Guard against any full vault enumeration or full config listing.
  let fullVaultWalks = 0;
  let fullConfigLists = 0;
  const origLoaded = p.app.vault.getAllLoadedFiles;
  p.app.vault.getAllLoadedFiles = () => { fullVaultWalks++; return origLoaded(); };
  const origList = p.app.vault.adapter.list;
  p.app.vault.adapter.list = async (...args) => { fullConfigLists++; return origList(...args); };

  await op.handleSync(p, true, "auto", undefined, false, false);

  assert.equal(fullVaultWalks, 0, "must not enumerate entire vault under cloudPreview + conflict + pending modifies");
  assert.equal(fullConfigLists, 0, "must not list entire config dir when pendingConfigModifies has entries");

  const noteMsg = p.sent.find((m) => m.action === "NoteSync");
  assert.ok(noteMsg);
  // pending.md is included; conflict.md is excluded; ok.md was clean so not re-scanned.
  assert.deepEqual([...noteMsg.data.notes].map((n) => n.path), ["pending.md"]);

  const settingMsg = p.sent.find((m) => m.action === "SettingSync");
  assert.ok(settingMsg);
  assert.deepEqual([...settingMsg.data.settings].map((c) => c.path), [".obsidian/app.json"]);
  p.progressTracker.dispose();
});

test("5. Missing local retry (failed download) stays indexed and feeds missingNotes/missingFiles without fabricating deletions", async () => {
  const existing = new TFile("keep.md", "keep");
  const p = makePlugin([existing], {
    offlineDeleteSyncEnabled: true,
    configSyncEnabled: false,
  });
  p.metadata.set("isInitSync", true);
  p.fileHashManager.getAllPaths = () => ["keep.md", "should-not-delete.md"];
  const s = p.smartSync = new SmartSync(p, noop);
  s.start();

  // Warm baseline.
  assert.equal(s.begin("base", true, true, false), null);
  s.finish("base", true);

  // Record failed downloads that do not exist locally yet.
  s.retryTransfer("remote-only.md");
  s.retryTransfer("remote-only.pdf");

  let fullVaultWalks = 0;
  const origLoaded = p.app.vault.getAllLoadedFiles;
  p.app.vault.getAllLoadedFiles = () => { fullVaultWalks++; return origLoaded(); };

  await op.handleSync(p, true, "auto", undefined, false, false);

  assert.equal(fullVaultWalks, 0, "missing download retry must not trigger full-vault scan");

  const noteMsg = p.sent.find((m) => m.action === "NoteSync");
  const fileMsg = p.sent.find((m) => m.action === "FileSync");
  assert.ok(noteMsg && fileMsg);
  assert.deepEqual([...noteMsg.data.missingNotes].map((m) => m.path), ["remote-only.md"]);
  assert.deepEqual([...fileMsg.data.missingFiles].map((m) => m.path), ["remote-only.pdf"]);
  // NEVER fabricate deletions from a partial index even with offlineDeleteSyncEnabled=true!
  assert.deepEqual(arr(noteMsg.data.delNotes), []);
  assert.deepEqual(arr(fileMsg.data.delFiles), []);

  // Contrast: a non-retry dirty path that vanished locally MUST still fall back to verified inventory.
  s.finish(p.syncState.activeSyncContext, true);
  p.syncState.activeSyncContext = null;
  p.isSyncing = false;
  p.events.modify(new TFile("vanished-local.md"));
  assert.equal(s.begin("vanished", true, true, false), null);
  assert.deepEqual(arr(s.missingRetries("vanished")), []);
  p.progressTracker.dispose();
});

test("6. scanRecovery pending config entry does not force full vault scan (and vice versa)", async () => {
  const existing = new TFile("keep.md", "keep");
  const p = makePlugin([existing], { configSyncEnabled: true });
  p.metadata.set("isInitSync", true);
  const s = p.smartSync = new SmartSync(p, noop);
  s.start();

  // Establish baselines.
  assert.equal(s.begin("base", true, true, false), null);
  assert.equal(s.configCandidates("base", true), null);
  s.finish("base", true);

  // Seed scanRecovery storage with a single config scan failure.
  const retryKey = "fns-scan-retry-v1-" + helpers.hashContent(JSON.stringify([
    p.settings.api, p.settings.apiToken, p.settings.vault,
  ]));
  p.app.saveLocalStorage(retryKey, [[".obsidian/app.json", "config"]]);

  let fullVaultWalks = 0;
  let fullConfigLists = 0;
  const origLoaded = p.app.vault.getAllLoadedFiles;
  p.app.vault.getAllLoadedFiles = () => { fullVaultWalks++; return origLoaded(); };
  const origList = p.app.vault.adapter.list;
  p.app.vault.adapter.list = async (...args) => { fullConfigLists++; return origList(...args); };

  await op.handleSync(p, true, "auto", undefined, false, false);

  assert.equal(fullVaultWalks, 0, "config scan retry must not force full vault scan");
  assert.equal(fullConfigLists, 1, "config scan retry should still perform config scan");

  // Finish round 1 and now test the reverse: vault scan retry must not force full config scan.
  s.finish(p.syncState.activeSyncContext, true);
  p.syncState.activeSyncContext = null;
  p.isSyncing = false;
  fullVaultWalks = 0;
  fullConfigLists = 0;
  p.app.saveLocalStorage(retryKey, [["keep.md", "note"]]);

  await op.handleSync(p, true, "auto", undefined, false, false);
  assert.equal(fullVaultWalks, 1, "vault scan retry should still perform vault scan");
  assert.equal(fullConfigLists, 0, "vault scan retry must not force full config scan");
  p.progressTracker.dispose();
});

test("7. Vault structural delete invalidates only vault, preserving configBaseline; offline guard blocks both", async () => {
  const a = new TFile("a.md", "hello");
  const p = makePlugin([a], { syncEnabled: true, configSyncEnabled: true });
  p.metadata.set("isInitSync", true);
  const s = p.smartSync = new SmartSync(p, noop);
  s.start();

  // Warm both baselines.
  assert.equal(s.begin("base", true, true, false), null);
  assert.equal(s.configCandidates("base", true), null);
  s.finish("base", true);

  // Deleting a vault note invalidates vault only, NOT config!
  p.events.delete(a);
  assert.equal(s.begin("after-del", true, true, false), null);
  assert.deepEqual(arr(s.configCandidates("after-del", true)), []);
  s.finish("after-del", true);

  // Offline guard cancellation blocks settlement of both domains and does not set isInitSync.
  const p2 = makePlugin([a], { syncEnabled: true, configSyncEnabled: true });
  const s2 = p2.smartSync = new SmartSync(p2, noop);
  s2.start();
  const ctx = "ctx-offline-guard";
  p2.syncState.activeSyncContext = ctx;
  p2.syncState.offlineGuardSkippedThisRound = true;
  p2.expectedSyncCount = 4;
  p2.progressTracker.reset(["note", "file", "folder", "setting"]);
  for (const t of ["note", "file", "folder", "setting"]) {
    p2.progressTracker.setDownloadTotal(t, 0);
    p2.progressTracker.recordUploadComplete(t, 0);
  }
  assert.equal(s2.begin(ctx, true, true, false), null);
  assert.equal(s2.configCandidates(ctx, true), null);
  await op.checkSyncCompletion(p2, undefined, Date.now(), ctx);
  assert.equal(p2.metadata.get("isInitSync"), false);
  assert.equal(s2.begin("after-guard", true, true, false), null);
  assert.equal(s2.configCandidates("after-guard", true), null);
  p.progressTracker.dispose();
  p2.progressTracker.dispose();
});
