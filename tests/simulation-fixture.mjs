import { waveModules } from "./wave-fixture.mjs";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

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
    crypto: globalThis.crypto,
    WebSocket: { OPEN: 1 },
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
  vaultDelete: async (vault, file, force) => vault.delete(file, force),
  adapterRemove: async (adapter, path) => adapter.remove(path),
  dump: noop, dumpError: noop, setLogEnabled: noop, logLevel: () => "off",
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
});

const moduleStubs = {
  ...waveModules,
  obsidian: helperStubs.obsidian,
  "../../i18n/lang": helperStubs["../../i18n/lang"],
  "../../main": {},
  "../utils/helpers": helpers,
  "./sync_log_manager": SyncLogManagerStub,
  "../sync/sync_log_manager": SyncLogManagerStub,
  "./operator_file": new Proxy({ recoverInterruptedDownloads: async () => {}, isPluginUnloading: false, resetFileDownloadSessions: noop, failStalledFileDownloadSessions: noop, failWindowDownload: noop }, { get: (target, key) => key in target ? target[key] : noop }),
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
moduleStubs["../sync/vnext_protocol"] = moduleStubs["./vnext_protocol"];
const opConfig = moduleStubs["./operator_config"] = loadModule("src/lib/sync/operator_config.ts", (id) => moduleStubs[id] ?? {}, {});
moduleStubs["../sync/operator_config"] = opConfig;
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
      removeFileHashes: noop,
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

export { TFile, TFolder, loadModule, moduleStubs, helpers, noop, normalizePath, op, opConfig, logEntries, makePlugin, SyncProgressTracker, syncRulesFile };
