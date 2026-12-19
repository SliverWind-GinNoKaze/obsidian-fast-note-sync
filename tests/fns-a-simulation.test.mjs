// Simulated integration checks for FNS decision A set (D1-A..D6-A) and Codex 3.2.5 scenarios.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { test } from "node:test";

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

const logEntries = [];
const logManager = {
  addLog: (...args) => logEntries.push({ kind: "log", args, action: args[1] }),
  addOrUpdateLog: (entry) => logEntries.push({ kind: "update", entry, action: entry?.action }),
  logReceivedMessage: noop,
  logSentMessage: noop,
  getLogs: () => [],
};
const SyncLogManagerStub = { SyncLogManager: { getInstance: () => logManager } };

const bypassStub = {
  nativeFetch: async () => { throw new Error("network disabled in simulation"); },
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
  obsidian: helperStubs.obsidian,
  "../../i18n/lang": helperStubs["../../i18n/lang"],
  "../../main": {},
  "../utils/helpers": helpers,
  "./sync_log_manager": SyncLogManagerStub,
  "../sync/sync_log_manager": SyncLogManagerStub,
  "./operator_file": new Proxy({ isPluginUnloading: false, resetFileDownloadSessions: noop, failStalledFileDownloadSessions: noop, failWindowDownload: noop }, { get: (target, key) => key in target ? target[key] : noop }),
  "./operator_note": new Proxy({}, { get: () => noop }),
  "./operator_folder": null,
  "./operator_config": null,
  "./mirror": { prepareMirror: async () => ({ allowed: new Set(), changes: new Map(), revisions: {}, finish: async () => ({ note: 0, file: 0, folder: 0 }) }) },
  "./download_window": new Proxy({}, { get: () => noop }),
  "../storage/file_cloud_preview": { FileCloudPreview: { isRestrictedType: () => false } },
  "../../views/confirm-modal": { ConfirmModal: class { open() {} } },
  "../api/http_api_service": { HttpApiService: new Proxy({}, { get: () => noop }) },
  "./websocket_client": { WebSocketClient: class { registerBinaryHandler() {} } },
  "./websocket_action": loadModule("src/lib/sync/websocket_action.ts", (id) => moduleStubs[id] ?? {}, {}),
};
const opConfig = moduleStubs["./operator_config"] = loadModule("src/lib/sync/operator_config.ts", (id) => moduleStubs[id] ?? {}, {});
moduleStubs["./operator_folder"] = loadModule("src/lib/sync/operator_folder.ts", (id) => moduleStubs[id] ?? {}, {});
const op = loadModule("src/lib/sync/operator.ts", (id) => moduleStubs[id] ?? {}, {});
const { SyncState } = loadModule("src/lib/sync/sync_state.ts", (id) => moduleStubs[id] ?? {}, {});
const { SyncProgressTracker } = loadModule("src/lib/sync/sync_progress_tracker.ts", (id) => moduleStubs[id] ?? {}, {});
const syncRulesFile = loadModule("src/lib/settings/sync_rules_file.ts", (id) => id === "../utils/helpers" ? helpers : {}, {});

function makePlugin(files, settings = {}) {
  const syncState = new SyncState();
  const tracker = new SyncProgressTracker();
  const metadata = new Map([
    ["lastNoteSyncTime", 0], ["lastFileSyncTime", 0],
    ["lastConfigSyncTime", 0], ["lastFolderSyncTime", 0],
  ]);
  const store = new Map();
  const sent = [];
  const snapshotMap = new Map();
  const folderSnapshotManager = {
    snapshotMap,
    isReady: () => true,
    getMtime: (p) => (snapshotMap.has(p) ? snapshotMap.get(p) : null),
    setFolderMtimes: (paths, mtime) => { for (const p of paths) snapshotMap.set(p, mtime); },
    setFolderMtime: (p, mtime) => snapshotMap.set(p, mtime),
    getAllPaths: () => [...snapshotMap.keys()],
    removeFolder: (p) => snapshotMap.delete(p),
    removeFolders: (paths) => { for (const p of paths) snapshotMap.delete(p); },
    flush: noop,
    reconcileWithVault: noop,
  };
  const configHashes = new Map();
  const configHashManager = {
    isReady: () => true,
    getValidHash: (p, mtime, size) => {
      const e = configHashes.get(p);
      return e && e.mtime === mtime && (e.size === size || (size === 0 && e.size > 0)) ? e.hash : null;
    },
    getValidHashEntry: (p, mtime, size) => {
      const e = configHashes.get(p);
      return e && e.mtime === mtime && (e.size === size || (size === 0 && e.size > 0)) ? e : null;
    },
    getPathHash: (p) => configHashes.get(p)?.hash ?? null,
    getAllPaths: () => [...configHashes.keys()],
    setFileHash: (p, hash, mtime = 0, size = 0) => configHashes.set(p, { hash, mtime, size }),
    confirm: noop,
    wasConfirmed: () => false,
    removeFileHash: (p) => configHashes.delete(p),
    removeFileHashes: (paths) => { for (const p of paths) configHashes.delete(p); },
    bulkSetFromScanned: (m) => { for (const [p, e] of m) configHashes.set(p, e); },
    flush: noop,
  };
  const adapter = {
    stat: async () => null,
    exists: async () => false,
    list: async () => ({ files: [], folders: [] }),
    read: async () => { throw new Error("missing file"); },
    readBinary: async () => { throw new Error("missing file"); },
  };
  const vault = {
    configDir: ".obsidian",
    adapter,
    getName: () => "sim-vault",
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
      configSyncEnabled: false,
      readonlySyncEnabled: false,
      manualSyncEnabled: false,
      vault: "sim-vault",
      api: "http://sim.invalid",
      apiToken: "sim-token",
      syncExcludeFolders: "",
      syncExcludeWhitelist: "",
      syncExcludeExtensions: "",
      configSyncOtherDirs: "",
      offlineDeleteSyncEnabled: false,
      offlineSyncStrategy: "",
      smartSync: false,
      changeSequence: false,
      cloudPreviewEnabled: false,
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
      workspace: { getActiveFile: () => null, on: () => ({}) },
      loadLocalStorage: (key) => (store.has(key) ? store.get(key) : null),
      saveLocalStorage: (key, value) => { if (value === null || value === undefined) store.delete(key); else store.set(key, value); },
    },
    folderSnapshotManager,
    fileHashManager: {
      isReady: () => true, getAllPaths: () => [], getValidHash: () => null, getValidHashEntry: () => null,
      getPathHash: () => null, bulkSetFromScanned: noop, flush: noop, setLocalHashCache: noop,
      removeFileHashes: noop, getAllPaths: () => [], getPathHash: () => null,
    },
    configHashManager,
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
      isAuth: true, isRegister: true, ws: null, oneWayPending: false,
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
    concurrencyLimiter: { clear: noop, releaseSlot: noop, waitForSlot: async () => true },
    lockManager: { withLock: async (_key, fn) => fn() },
    statusBarManager: { updateConflictBadge: noop },
    configManager: { flushPendingChanges: async () => {}, updateFileState: noop },
    eventManager: { flushAuthRetries: noop },
    syncPageStateMap: new Map(),
    fileDownloadSessions: new Map(),
    sent,
    metadata,
    store,
    resetSyncTasks: () => syncState.resetSession(),
    recordSyncCompleted: noop,
    updateStatusBar: (text) => { plugin.status = text; },
    isIgnoredFile: () => false,
    addIgnoredFile: noop,
    removeIgnoredFile: noop,
    addIgnoredConfigFile: noop,
    removeIgnoredConfigFile: noop,
    handleSyncPending: null,
    tracker,
  });
  plugin.pendingNoteModifies = syncState.pendingNoteModifies;
  plugin.pendingUploadHashes = syncState.pendingUploadHashes;
  plugin.pendingConfigModifies = syncState.pendingConfigModifies;
  plugin.pendingConfigDeleteAcks = syncState.pendingConfigDeleteAcks;
  plugin.pendingDeleteNotePaths = syncState.pendingDeleteNotePaths;
  plugin.pendingDeleteFilePaths = syncState.pendingDeleteFilePaths;
  plugin.pendingDeleteFolderPaths = syncState.pendingDeleteFolderPaths;
  plugin.pendingDeleteConfigPaths = syncState.pendingDeleteConfigPaths;
  plugin.pendingNoteDeleteAcks = syncState.pendingNoteDeleteAcks;
  return plugin;
}

test("D3 rules file payload carries an explicit schema version", () => {
  const built = syncRulesFile.buildSyncRulesFilePayload({}, []);
  assert.equal(built.version, 2);
  assert.equal(built.schemaVersion, 2);
  const legacy = syncRulesFile.parseSyncRulesFileContent(JSON.stringify({ version: 1, syncEnabled: true }));
  assert.equal(legacy.schemaVersion, 1);
  const current = syncRulesFile.parseSyncRulesFileContent(JSON.stringify(built));
  assert.equal(current.schemaVersion, 2);
});

test("D4 readFileSnapshot uses actual bytes for Android stat.size=0 and reuses validated cache", async () => {
  const text = '{"app":1}';
  const bytes = new TextEncoder().encode(text);
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  let reads = 0;
  const app = {
    vault: {
      adapter: {
        stat: async () => ({ type: "file", size: 0, mtime: 77, ctime: 0 }),
        readBinary: async () => { reads++; return buffer; },
      },
    },
  };
  const snap = await helpers.readFileSnapshot(app, ".obsidian/app.json", { includeContent: true });
  assert.equal(snap.size, bytes.byteLength);
  assert.equal(snap.text, text);
  assert.equal(snap.hash, await helpers.hashArrayBuffer(buffer));
  assert.equal(snap.mtime, 77);
  assert.equal(reads, 1);

  app.vault.adapter.stat = async () => ({ type: "file", size: 0, mtime: 77, ctime: 0 });
  app.vault.adapter.readBinary = async () => { throw new Error("cache hit should not read"); };
  const cached = await helpers.readFileSnapshot(app, ".obsidian/app.json", {
    cached: { hash: snap.hash, mtime: 77, size: bytes.byteLength },
  });
  assert.equal(cached.size, bytes.byteLength);
  assert.equal(cached.hash, snap.hash);
});

test("D1 folder sync applies server watermark and skips steady rounds until a folder is dirty/new", async () => {
  const folderA = new TFolder("FolderA");
  const folderB = new TFolder("FolderB");
  const files = [folderA, folderB];
  const plugin = makePlugin(files);
  plugin.folderSnapshotManager.snapshotMap.set("FolderA", 1);
  plugin.folderSnapshotManager.snapshotMap.set("FolderB", 1);

  await op.handleSync(plugin, true);
  const first = plugin.sent.filter((m) => m.action === "FolderSync");
  assert.equal(first.length, 1);
  assert.deepEqual(Array.from(first[0].data.folders, (f) => f.path).sort(), ["FolderA", "FolderB"]);
  assert.equal(plugin.syncState.pendingFolderSnapshotPaths.size, 2);

  const context = plugin.syncState.activeSyncContext;
  op.receiveOperators.get("FolderSyncEnd")({ context, lastTime: 5000, needUploadCount: 0, needModifyCount: 0, needSyncMtimeCount: 0, needDeleteCount: 0 }, plugin);
  plugin.progressTracker.reset([]);
  plugin.isSyncRequesting = false;
  await op.checkSyncCompletion(plugin, undefined, Date.now(), context);
  assert.equal(plugin.metadata.get("lastFolderSyncTime"), 5000);
  assert.equal(plugin.folderSnapshotManager.getMtime("FolderA"), 5000);
  assert.equal(plugin.folderSnapshotManager.getMtime("FolderB"), 5000);

  plugin.sent.length = 0;
  await op.handleSync(plugin, true);
  const steady = plugin.sent.filter((m) => m.action === "FolderSync");
  assert.equal(steady.length, 1);
  assert.equal(steady[0].data.folders.length, 0);
  const context2 = plugin.syncState.activeSyncContext;
  op.receiveOperators.get("FolderSyncEnd")({ context: context2, lastTime: 6000, needUploadCount: 0, needModifyCount: 0, needSyncMtimeCount: 0, needDeleteCount: 0 }, plugin);
  plugin.progressTracker.reset([]);
  plugin.isSyncRequesting = false;
  await op.checkSyncCompletion(plugin, undefined, Date.now(), context2);

  // Local dirty marker and a brand-new folder must both be reported.
  plugin.folderSnapshotManager.snapshotMap.set("FolderA", Number.MAX_SAFE_INTEGER);
  files.push(new TFolder("FolderC"));
  plugin.sent.length = 0;
  await op.handleSync(plugin, true);
  const changed = plugin.sent.filter((m) => m.action === "FolderSync")[0];
  assert.deepEqual(Array.from(changed.data.folders, (f) => f.path).sort(), ["FolderA", "FolderC"]);
  plugin.progressTracker.dispose();
});

test("D2/D6 slow config directory does not block notes/files, excluded legacy paths are filtered, metrics are logged", async () => {
  const note = new TFile("note.md", "hello", 10);
  const bin = new TFile("asset.bin", "abc", 10);
  const appJson = ".obsidian/app.json";
  const legacyJson = ".obsidian/plugins/obsidian-icon-folder/.iconize/data.json";
  const legacyBpm = ".obsidian/plugins/better-plugins-manager/.bpm/state.json";
  const disk = new Map([
    [appJson, { content: '{"app":1}', mtime: 20, ctime: 20 }],
    [legacyJson, { content: '{"legacy":1}', mtime: 20, ctime: 20 }],
    [legacyBpm, { content: '{"legacyBpm":1}', mtime: 20, ctime: 20 }],
  ]);
  const vaultFiles = new Map([[note.path, note], [bin.path, bin]]);
  const plugin = makePlugin([note, bin], {
    configSyncEnabled: true,
    syncExcludeFolders: JSON.stringify([
      { pattern: "(?:.*/)?\\.iconize(?:/|$)", caseSensitive: false },
      { pattern: "(?:.*/)?\\.bpm(?:/|$)", caseSensitive: false },
    ]),
  });
  let releaseList;
  const listGate = new Promise((resolve) => { releaseList = resolve; });
  plugin.app.vault.adapter.stat = async (p) => {
    if (disk.has(p)) {
      const row = disk.get(p);
      return { type: "file", size: row.content.length, mtime: row.mtime, ctime: row.ctime };
    }
    if (p === ".obsidian") return { type: "folder", size: 0, mtime: 1, ctime: 1 };
    const f = vaultFiles.get(p);
    return f ? { type: "file", size: f.content.length, mtime: f.stat.mtime, ctime: f.stat.ctime } : null;
  };
  plugin.app.vault.adapter.exists = async (p) => p === ".obsidian" || disk.has(p);
  plugin.app.vault.adapter.list = async (p) => {
    if (p === ".obsidian") await listGate;
    return { files: [appJson, legacyJson, legacyBpm], folders: [] };
  };
  plugin.app.vault.adapter.read = async (p) => disk.get(p)?.content ?? "";
  plugin.app.vault.adapter.readBinary = async (p) => {
    const text = disk.get(p)?.content ?? vaultFiles.get(p)?.content ?? "";
    const bytes = new TextEncoder().encode(text);
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  };

  logEntries.length = 0;
  const syncPromise = op.handleSync(plugin, true);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const earlyActions = plugin.sent.map((m) => m.action);
  assert.ok(earlyActions.includes("NoteSync"), "NoteSync should be dispatched while config scan is delayed");
  assert.ok(earlyActions.includes("FileSync"), "FileSync should be dispatched while config scan is delayed");
  assert.equal(earlyActions.includes("SettingSync"), false, "config sync should wait for the slow directory");

  releaseList();
  await syncPromise;
  const settingSends = plugin.sent.filter((m) => m.action === "SettingSync");
  assert.ok(settingSends.length >= 1);
  const advertised = settingSends.flatMap((m) => Array.from(m.data.settings || []));
  assert.deepEqual(advertised.map((c) => c.path), [appJson]);
  assert.ok(advertised.every((c) => !c.path.includes(".iconize") && !c.path.includes(".bpm")));
  assert.ok(plugin.syncState.lastConfigScanStats);
  assert.equal(plugin.syncState.lastConfigScanStats.paths, 1);
  assert.equal(plugin.syncState.lastConfigScanStats.advertised, 1);
  assert.equal(plugin.syncState.lastConfigScanStats.failed, 0);
  assert.ok(logEntries.some((e) => e.action === "ConfigScanStats"));
  plugin.progressTracker.dispose();
});

function makeLimiter(limit) {
  let active = 0;
  const queue = [];
  const limiter = {
    maxActive: 0,
    async waitForSlot() {
      if (active < limit) {
        active++;
        limiter.maxActive = Math.max(limiter.maxActive, active);
        return true;
      }
      return new Promise((resolve) => queue.push(resolve));
    },
    releaseSlot() {
      active = Math.max(0, active - 1);
      const next = queue.shift();
      if (next) {
        active++;
        limiter.maxActive = Math.max(limiter.maxActive, active);
        next(true);
      }
    },
    clear() {
      while (queue.length) queue.shift()(false);
      active = 0;
    },
  };
  return limiter;
}

for (const concurrency of [2, 20]) {
  test(`Codex scenario: 65 configs disconnect at concurrency ${concurrency}, reconnect, restart rewrite sends 0`, async () => {
    const count = 65;
    const disk = new Map();
    for (let i = 0; i < count; i++) {
      disk.set(`.obsidian/c${i}.json`, { content: JSON.stringify({ i }), mtime: 10 });
    }
    const plugin = makePlugin([], { configSyncEnabled: true });
    plugin.app.vault.adapter.stat = async (p) => {
      const row = disk.get(p);
      return row ? { type: "file", size: row.content.length, mtime: row.mtime, ctime: row.mtime } : null;
    };
    plugin.app.vault.adapter.readBinary = async (p) => {
      const row = disk.get(p);
      if (!row) throw new Error("missing file: " + p);
      const bytes = new TextEncoder().encode(row.content);
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    };
    plugin.app.vault.adapter.read = async (p) => disk.get(p)?.content ?? "";
    const limiter = makeLimiter(concurrency);
    plugin.concurrencyLimiter = limiter;
    const retries = [];
    plugin.smartSync = { retryTransfer: (...args) => retries.push(args) };
    const server = new Map();
    const state = {
      socket: { readyState: 1 },
      sentTotal: 0,
      connectedSends: 0,
      disconnectAfter: concurrency === 2 ? 7 : 25,
      ackedPaths: new Set(),
    };
    plugin.websocket.ws = state.socket;
    plugin.websocket.SendMessage = async (action, data) => {
      if (state.socket.readyState !== 1) return false;
      state.sentTotal++;
      state.connectedSends++;
      server.set(data.path, data.content);
      await Promise.resolve();
      if (state.socket.readyState !== 1) return false;
      await opConfig.receiveConfigModifyAck({ path: data.path, lastTime: Date.now() }, plugin);
      state.ackedPaths.add(data.path);
      if (state.disconnectAfter > 0 && state.connectedSends >= state.disconnectAfter) {
        state.socket.readyState = 3;
        limiter.clear();
        return false;
      }
      return true;
    };

    const paths = [...disk.keys()];
    await Promise.all(paths.map((path) => opConfig.configModify(path, plugin)));
    assert.ok(limiter.maxActive <= concurrency, `peak concurrency ${limiter.maxActive} <= ${concurrency}`);
    const ackedBefore = new Set(state.ackedPaths);

    // Reconnect and reconcile the remaining paths; acknowledged paths must not upload again.
    state.socket = { readyState: 1 };
    plugin.websocket.ws = state.socket;
    state.connectedSends = 0;
    state.disconnectAfter = 0;
    const sendsBeforeReconnect = state.sentTotal;
    await Promise.all(paths.map((path) => opConfig.configModify(path, plugin)));
    const reconnectSends = state.sentTotal - sendsBeforeReconnect;
    for (const path of ackedBefore) {
      assert.ok(state.ackedPaths.has(path));
    }
    assert.ok(reconnectSends <= count - ackedBefore.size, "acknowledged configs should not be re-uploaded");
    assert.equal(plugin.pendingConfigModifies.size, 0);
    assert.equal(server.size, count);
    for (const [path, row] of disk) {
      assert.equal(server.get(path), row.content);
    }

    // Restart-like rewrite with identical content (new mtime) must not upload.
    for (const row of disk.values()) row.mtime += 1000;
    const beforeSame = state.sentTotal;
    await Promise.all(paths.map((path) => opConfig.configModify(path, plugin)));
    assert.equal(state.sentTotal - beforeSame, 0);
    plugin.progressTracker.dispose();
  });
}
