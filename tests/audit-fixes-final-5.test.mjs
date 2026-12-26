import { waveModules } from "./wave-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { vnextProtocol } from "./vnext-protocol-loader.mjs";
import { createHash } from "node:crypto";
import ts from "typescript";

const noop = () => {};
const testDocument = { visibilityState: "visible", addEventListener: noop, removeEventListener: noop };
const sha = (s) => createHash("sha256").update(String(s)).digest("hex");

function transpile(relPath) {
  const src = readFileSync(new URL("../src/" + relPath, import.meta.url), "utf8");
  return ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
}

// =========================================================================
// #1: configReload protects dynamic plugin.manifest.id ("fast-note-sync-rev")
// =========================================================================

test("#1 configReload never disables self (fast-note-sync-rev) and sorts self last on main.js update", async () => {
  const scheduled = [];
  const windowObj = {
    setTimeout(fn, ms) {
      const id = scheduled.length + 1;
      scheduled.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const item = scheduled.find((s) => s.id === id);
      if (item) item.cleared = true;
    },
  };

  const module = { exports: {} };
  runInNewContext(transpile("lib/sync/operator_config.ts"), {
    module,
    exports: module.exports,
    window: windowObj,
    Date,
    require(id) {
      if (id === "obsidian") {
        return { normalizePath: (p) => String(p).replace(/\\/g, "/").replace(/^\/+/, "") };
      }
      if (id === "../utils/helpers") {
        return {
          getConfigSyncCustomDirs: () => [],
          hashContent: (s) => sha(s),
          dump: noop,
          dumpError: noop,
          configIsPathExcluded: () => false,
          isPathInConfigSyncDirs: () => true,
          showSyncNotice: noop,
          isInWhitelist: () => false,
          readFileSnapshot: async () => null,
          checkAndNotifyCaseConflict: async () => false,
          parseRules: () => [],
          isPathMatch: () => false,
          isSyncRulesFilePath: () => false,
          isSyncRulesAncestor: () => false,
        };
      }
      if (id === "./sync_log_manager") {
        return { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: noop, addLog: noop, resolveFailures: noop }) } };
      }
      if (id === "../utils/types") return {};
      if (id === "../../i18n/lang") return { $: (k) => k };
      if (id === "./vnext_protocol") return vnextProtocol;
      if (id === "../../views/version-blocked-modal") return { VersionBlockedModal: class { open() {} } };
      throw new Error(`Unexpected require in operator_config: ${id}`);
    },
  });

  const { configReload, cleanupConfigReloadTimer } = module.exports;
  const actions = [];
  let unregistered = 0;

  const plugin = {
    unloaded: false,
    isSyncing: false,
    configSyncEnd: true,
    configSyncTasks: { needModify: 0, needSyncMtime: 0, needDelete: 0, completed: 0 },
    manifest: { id: "fast-note-sync-rev", version: "3.2.12" },
    settings: {
      configSyncEnabled: true,
      api: "https://sync.example.com",
      apiToken: "tok",
      vault: "v1",
    },
    configManager: {
      enabledPlugins: new Set(["fast-note-sync-rev", "other-plugin", "removed-plugin"]),
    },
    websocket: {
      unRegister: () => {
        unregistered++;
        actions.push("unRegister");
      },
    },
    addIgnoredConfigFile: noop,
    removeIgnoredConfigFile: noop,
    app: {
      vault: {
        configDir: ".obsidian",
        adapter: { read: async (p) => p.endsWith("community-plugins.json") ? JSON.stringify(["other-plugin"]) : "" },
        getConfig: () => null,
        setConfig: noop,
      },
      plugins: {
        enabledPlugins: new Set(["fast-note-sync-rev", "other-plugin", "removed-plugin"]),
        disablePlugin: async (id) => { actions.push(`disable:${id}`); },
        enablePlugin: async (id) => { actions.push(`enable:${id}`); },
      },
    },
  };

  // Remote community-plugins.json omits fast-note-sync-rev and removed-plugin,
  // and both fast-note-sync-rev/main.js & other-plugin/main.js updated.
  await configReload(".obsidian/community-plugins.json", plugin, false, JSON.stringify(["other-plugin"]));
  await configReload(".obsidian/plugins/fast-note-sync-rev/main.js", plugin, false, "// new self");
  await configReload(".obsidian/plugins/other-plugin/main.js", plugin, false, "// new other");

  // Run the debounced reload timer and let async checkAndReload() settle
  const activeTimer = scheduled.filter((t) => !t.cleared).pop();
  assert.ok(activeTimer, "reload timer must be scheduled");
  activeTimer.fn();
  await new Promise((r) => setTimeout(r, 30));

  assert.ok(actions.includes("disable:removed-plugin"), "removed third-party plugin should be disabled");
  // Self must NOT be disabled by community-plugins.json removal, only reloaded LAST after unRegister()
  const selfDisableIdx = actions.indexOf("disable:fast-note-sync-rev");
  const otherEnableIdx = actions.indexOf("enable:other-plugin");
  const unregIdx = actions.indexOf("unRegister");
  assert.ok(unregIdx > otherEnableIdx, "self must unRegister and reload AFTER other plugins");
  assert.equal(selfDisableIdx, unregIdx + 1, "self disable should only happen as part of self reload after unRegister");
  assert.equal(unregistered, 1);

  cleanupConfigReloadTimer();
});

// =========================================================================
// #2: WebSocketManager Authorization handshake 6s timeout
// =========================================================================

test("#2 WebSocketManager defaults to 6s auth timeout, forceReconnects on hung auth, and clears on ClientReceiveAuth", async () => {
  const notices = [];
  const forceReconnects = [];
  let capturedClientOpts = null;

  class FakeClient {
    constructor(_plugin, opts) {
      capturedClientOpts = opts;
      this.ws = { readyState: 1 };
      this.isOpen = true;
      this.isAuth = false;
      this.isRegister = true;
      this.useProtobuf = false;
      this.count = 0;
      this.lastReceiveAt = Date.now();
    }
    registerBinaryHandler() {}
    Send() {}
    notifyActivity() {}
    forceReconnect(reason) { forceReconnects.push(reason); }
    unRegister() { this.isOpen = false; this.isAuth = false; }
  }

  let nextId = 1;
  const timers = new Map();
  const windowObj = {
    setTimeout(fn, ms) {
      const id = nextId++;
      const handle = setTimeout(() => {
        timers.delete(id);
        fn();
      }, ms);
      timers.set(id, handle);
      return id;
    },
    clearTimeout(id) {
      const handle = timers.get(id);
      if (handle) {
        clearTimeout(handle);
        timers.delete(id);
      }
    },
    clearInterval: noop,
    sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop },
  };

  const module = { exports: {} };
  runInNewContext(transpile("lib/sync/websocket_manager.ts"), {
    module,
    exports: module.exports,
    window: windowObj,
    Date,
    require(id) {
      if (id === "obsidian") {
        return {
          moment: Object.assign(() => ({ format: () => "" }), { locale: () => "zh-cn" }),
          Platform: {},
          normalizePath: (p) => String(p).replace(/\\/g, "/"),
        };
      }
      if (id === "./operator_file") {
        return {
          confirmUploadPrefix: noop,
          failWindowDownload: noop,
          handleFileChunkDownload: noop,
          BINARY_PREFIX_FILE_SYNC: "00",
          clearUploadQueue: noop,
          clearAllFileAckWatchdogs: noop,
          receiveFileUploadSessionNotFound: noop,
          resetFileDownloadSessions: noop,
        };
      }
      if (id === "./operator_note") return { clearAllNoteAckWatchdogs: noop };
      if (id === "./operator_config") return { clearAllConfigAckWatchdogs: noop };
      if (id === "./operator_folder") return { clearPendingFolderRenames: noop, clearPendingFolderRenamePath: noop };
      if (id === "../utils/helpers") {
        return {
          dump: noop,
          dumpError: noop,
          addRandomParam: (v) => v,
          showSyncNotice: (msg, dur, opts) => notices.push({ msg, dur, opts }),
          safeStringify: String,
          conflictDirectory: () => "",
          conflictScope: () => "",
          ensureConflictDirectory: async () => {},
          conflictBackupStem: () => "",
          isPathExcluded: () => false,
          isFolderSyncPathExcluded: () => false,
          configIsPathExcluded: () => false,
        };
      }
      if (id === "../../pb/protobuf_mapper") return { enSendDTOToProtobuf: () => null, deReceivePacket: () => null };
      if (id === "./operator") {
        return {
          cancelSync: noop,
          resetStalledSyncState: noop,
          handleSync: noop,
          receiveOperators: new Map(),
          startupSync: noop,
          startupFullSync: noop,
          startupInventorySync: noop,
          settleAllBatchSendSessionsOnClose: noop,
        };
      }
      if (id === "./sync_log_manager") {
        return { SyncLogManager: { getInstance: () => ({ logReceivedMessage: noop, logSentMessage: noop, addLog: noop }) } };
      }
      if (id === "./websocket_action") {
        return {
          ClientReceiveAuth: "Authorization",
          ClientReceiveInfo: "ClientInfo",
          NoteReceiveModify: "NoteModify",
          NoteReceiveDelete: "NoteDelete",
          NoteReceiveRename: "NoteRename",
          FileReceiveUploadCheck: "FileUploadCheck",
          FileReceiveDelete: "FileDelete",
          FileReceiveRename: "FileRename",
          FolderReceiveModify: "FolderModify",
          FolderReceiveDelete: "FolderDelete",
          FolderReceiveRename: "FolderRename",
          SettingReceiveModify: "SettingModify",
          SettingReceiveDelete: "SettingDelete",
        };
      }
      if (id === "./websocket_client") return { WebSocketClient: FakeClient };
      if (id === "../utils/types") return { CLIENT_TYPE: "ObsidianPlugin" };
      if (id === "../../i18n/lang") return { $: (k) => k, logMessageLabel: (k) => k };
      if (id === "./vnext_protocol") return vnextProtocol;
      if (id === "../../views/version-blocked-modal") return { VersionBlockedModal: class { open() {} } };
      if (Object.hasOwn(waveModules, id)) return waveModules[id];
      throw new Error(`Unexpected require in websocket_manager: ${id}`);
    },
  });

  const { WebSocketManager } = module.exports;
  const plugin = {
    settings: { apiToken: "tok", vault: "v1" },
    manifest: { version: "3.2.12" },
    syncState: {
      pendingFileSendSnapshots: new Map(),
      pendingNoteSendSnapshots: new Map(),
      pendingConfigPushPaths: new Set(),
      pendingNotePushPaths: new Set(),
      pendingFilePushPaths: new Set(),
      pendingNotePushPageIndex: new Map(),
      pendingFilePushPageIndex: new Map(),
      pendingConfigPushPageIndex: new Map(),
      progressCheckIntervalId: null,
    },
    syncPageStateMap: new Map(),
    concurrencyLimiter: { clear: noop },
    progressTracker: { forceComplete: noop },
    localStorageManager: { getMetadata: () => "", setMetadata: noop },
    app: { vault: { getName: () => "v1" } },
  };

  const mgr = new WebSocketManager(plugin);
  assert.equal(mgr.authTimeoutMs, 6000, "default auth timeout should be 6000ms");

  // Short timeout for test
  mgr.authTimeoutMs = 40;
  capturedClientOpts.onOpen(mgr.client);
  await new Promise((r) => setTimeout(r, 80));

  assert.deepEqual(forceReconnects, ["auth-timeout"], "hung Authorization must trigger forceReconnect('auth-timeout')");
  assert.equal(notices.length, 1);
  assert.match(notices[0].msg, /鉴权超时/);

  // Healthy ClientReceiveAuth response cancels auth timeout
  forceReconnects.length = 0;
  capturedClientOpts.onOpen(mgr.client);
  capturedClientOpts.onMessage(mgr.client, "Authorization", { code: 308, message: "expired" });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(forceReconnects.length, 0, "receiving Authorization reply must cancel auth timeout");

  mgr.unRegister(true);
});

// =========================================================================
// #3: EventManager deferred rename+delete & A->B->A state-machine cleanup
// =========================================================================

test("#3 EventManager collapses deferred rename+delete to origin delete and clears pendingRenamePaths on A->B->A", () => {
  class FakeTFile {
    constructor(path) {
      this.path = path;
      this.extension = path.includes(".") ? path.split(".").pop() : "";
    }
  }
  class FakeTFolder {
    constructor(path) { this.path = path; }
  }

  const deletedByPath = [];
  const modifiedNotes = [];
  const renamedNotes = [];
  const vaultHandlers = new Map();

  const module = { exports: {} };
  runInNewContext(transpile("lib/utils/events_manager.ts"), {
    module,
    exports: module.exports,
    window: {
      setTimeout: (fn) => { fn(); return 1; },
      clearTimeout: noop,
      setInterval: () => 1,
      clearInterval: noop,
      addEventListener: noop,
      removeEventListener: noop,
    },
    document: testDocument, activeDocument: testDocument,
    Date,
    require(id) {
      if (id === "obsidian") {
        return {
          TAbstractFile: FakeTFile,
          TFile: FakeTFile,
          TFolder: FakeTFolder,
          Platform: { isMobile: false, isDesktop: true },
          Menu: class {},
          MenuItem: class {},
          normalizePath: (p) => String(p).replace(/\\/g, "/"),
        };
      }
      if (id === "../sync/operator_note") {
        return {
          noteModify: async (f) => { modifiedNotes.push(f.path); },
          noteDelete: async () => {},
          noteRename: async (f, old) => { renamedNotes.push([old, f.path]); },
          noteDeleteByPath: async (p) => { deletedByPath.push(p); },
        };
      }
      if (id === "../sync/operator_file") {
        return { fileModify: async () => {}, fileDelete: async () => {}, fileRename: async () => {}, fileDeleteByPath: async (p) => { deletedByPath.push(p); } };
      }
      if (id === "../sync/operator_folder") {
        return { folderModify: async () => {}, folderDelete: async () => {}, folderRename: async () => {}, folderDeleteByPath: async (p) => { deletedByPath.push(p); } };
      }
      if (id === "../../views/note-history/history-modal") return { NoteHistoryModal: class {} };
      if (id === "../../views/share-modal") return { ShareModal: class {} };
      if (id === "./helpers") {
        return { dump: noop, configIsPathExcluded: () => false, getConfigSyncCustomDirs: () => [], isPathInConfigSyncDirs: () => false };
      }
      if (id === "../sync/operator_config") return { configShouldSyncFile: () => false };
      if (id === "../../i18n/lang") return { $: (k) => k };
      throw new Error(`Unexpected require in events_manager: ${id}`);
    },
  });

  const { EventManager } = module.exports;
  const files = new Map();
  const plugin = {
    isSyncing: true,
    settings: { manualSyncEnabled: false, readonlySyncEnabled: false, syncUpdateDelay: 0, configSyncEnabled: false },
    syncState: { direction: undefined },
    websocket: { isAuth: true, oneWayPending: false },
    fileHashManager: { isReady: () => true },
    isIgnoredFile: () => false,
    lastSyncPathDeleted: new Set(),
    lastSyncPathRenamed: new Set(),
    register: noop,
    registerEvent: noop,
    app: {
      vault: {
        on: (name, cb) => { vaultHandlers.set(name, cb); return {}; },
        getAbstractFileByPath: (p) => files.get(p) ?? null,
        adapter: {},
      },
      workspace: { on: () => ({}) },
    },
  };

  const em = new EventManager(plugin);
  em.registerEvents();

  // Case 1: During sync, rename A.md -> B.md, then delete B.md
  const fileB = new FakeTFile("B.md");
  files.set("B.md", fileB);
  vaultHandlers.get("rename")(fileB, "A.md");
  files.delete("B.md");
  vaultHandlers.get("delete")(fileB);

  // Sync finishes -> flushDeferredVaultEvents must delete A.md, NOT B.md
  plugin.isSyncing = false;
  em.flushDeferredVaultEvents();
  assert.deepEqual(deletedByPath, ["A.md"], "deferred rename+delete must delete original remote path A.md");
  assert.equal(renamedNotes.length, 0);

  // Now recreate B.md and modify it — must NOT be silently swallowed by stale pendingRenamePaths!
  const recreatedB = new FakeTFile("B.md");
  files.set("B.md", recreatedB);
  vaultHandlers.get("modify")(recreatedB);
  assert.deepEqual(modifiedNotes, ["B.md"], "recreated B.md modify must not be swallowed after rename+delete");

  // Case 2: During sync, rename X.md -> Y.md -> X.md (round-trip cancel)
  modifiedNotes.length = 0;
  plugin.isSyncing = true;
  const fileY = new FakeTFile("Y.md");
  const fileX = new FakeTFile("X.md");
  files.set("Y.md", fileY);
  vaultHandlers.get("rename")(fileY, "X.md");
  files.delete("Y.md");
  files.set("X.md", fileX);
  vaultHandlers.get("rename")(fileX, "Y.md");

  plugin.isSyncing = false;
  em.flushDeferredVaultEvents();
  assert.equal(renamedNotes.length, 0, "A->B->A round-trip should cancel rename");

  // Subsequent modify to Y.md (if recreated) must NOT be blocked by leaked pendingRenamePaths
  const newY = new FakeTFile("Y.md");
  files.set("Y.md", newY);
  vaultHandlers.get("modify")(newY);
  assert.deepEqual(modifiedNotes, ["Y.md"], "Y.md must not stay permanently masked after A->B->A");
});

// =========================================================================
// #4: FileUploadCheck + Delete/Rename/Config ACK watchdogs
// =========================================================================

test("#4 fileModify FileUploadCheck watchdog releases slot & decays priority when server never sends FileUpload", async () => {
  class FakeTFile {
    constructor(path, mtime, size) {
      this.path = path;
      this.stat = { mtime, size, ctime: mtime };
    }
  }

  let nextId = 1;
  const activeTimers = new Map();
  const windowObj = {
    setTimeout(fn, ms) {
      const id = nextId++;
      const h = setTimeout(() => { activeTimers.delete(id); fn(); }, ms);
      activeTimers.set(id, h);
      return id;
    },
    clearTimeout(id) {
      const h = activeTimers.get(id);
      if (h) { clearTimeout(h); activeTimers.delete(id); }
    },
    setInterval: () => nextId++,
    clearInterval: noop,
  };

  const module = { exports: {} };
  runInNewContext(transpile("lib/sync/operator_file.ts"), {
    module,
    exports: module.exports,
    window: windowObj,
    Date,
    require(id) {
      if (id === "./download_window") return { DownloadWindow: class {}, PrivateChunks: class {}, cacheLife: noop, cacheName: () => "", resumeDirectory: () => "" };
      if (id === "obsidian") {
        return {
          TFile: FakeTFile,
          TAbstractFile: FakeTFile,
          Platform: { isMobile: false, isDesktop: true },
          normalizePath: (p) => String(p).replace(/\\/g, "/"),
        };
      }
      if (id === "../utils/types") return {};
      if (id === "../utils/helpers") {
        return {
          hashContent: (s) => sha(s),
          hashArrayBuffer: async () => "h",
          getPluginDir: () => ".obsidian/plugins/fast-note-sync-rev",
          dump: noop,
          dumpError: noop,
          sleep: async () => {},
          isPathExcluded: () => false,
          getSafeCtime: (s) => s.ctime,
          isLargeBinarySyncRisk: () => false,
          describeBinarySyncLimit: () => "50MB",
          showSyncNotice: noop,
          checkAndNotifyCaseConflict: async () => false,
          logMemorySnapshot: noop,
          hashFileAsync: async () => "abc",
          hashFileWithSize: async () => ({ hash: "abc", size: 128 }),
          vaultDelete: async () => {},
          ensureParentFolder: async () => {},
        };
      }
      if (id === "../storage/file_cloud_preview") return { FileCloudPreview: { isRestrictedType: () => false } };
      if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: noop, addLog: noop, resolveFailures: noop }) } };
      if (id === "../api/http_api_service") return { HttpApiService: class {} };
      if (id === "../../i18n/lang") return { $: (k) => k };
      if (id === "./vnext_protocol") return vnextProtocol;
      if (id === "../../views/version-blocked-modal") return { VersionBlockedModal: class { open() {} } };
      if (Object.hasOwn(waveModules, id)) return waveModules[id];
      throw new Error(`Unexpected require in operator_file: ${id}`);
    },
  });

  const { fileModify, fileDelete, clearAllFileAckWatchdogs } = module.exports;
  const slotCalls = [];
  const released = [];
  const retried = [];
  const file = new FakeTFile("Attachments/pic.png", 1000, 128);

  const plugin = {
    unloaded: false,
    liveAckTimeoutMs: 35,
    settings: { syncEnabled: true, readonlySyncEnabled: false, vault: "v1" },
    app: {
      vault: {
        getFileByPath: (p) => (p === file.path ? file : null),
        adapter: { stat: async () => ({ type: "file", mtime: 1000, size: 128 }) },
      },
    },
    syncState: { pendingFileSendSnapshots: new Map() },
    pendingFileDeleteAcks: new Set(),
    pendingUploadHashes: new Map(),
    lastSyncMtime: new Map(),
    lastSyncPathDeleted: new Set(),
    isIgnoredFile: () => false,
    lockManager: { withLock: async (_p, fn) => fn() },
    concurrencyLimiter: {
      waitForSlot: async (path, _fifo, priority, _group, bulk) => {
        slotCalls.push({ path, priority, bulk });
        return true;
      },
      releaseSlot: (p) => released.push(p),
    },
    fileHashManager: {
      getPathHash: () => "old-hash",
      getValidHashEntry: () => null,
      removeFileHash: noop,
    },
    localStorageManager: { savePending: noop },
    smartSync: { holdRepair: () => false, retryTransfer: (p) => retried.push(p) },
    websocket: {
      isAuth: true,
      SendMessage: async (_action, _data, _ctx, onSent) => {
        onSent?.();
        return true;
      },
    },
  };

  // FileUploadCheck sent, server never sends FileUpload -> watchdog releases slot & decays priority
  await fileModify(file, plugin, false);
  assert.equal(slotCalls[0].priority, 0);
  assert.equal(plugin.syncState.pendingFileSendSnapshots.has(file.path), true);

  await new Promise((r) => setTimeout(r, 70));
  assert.equal(plugin.syncState.pendingFileSendSnapshots.has(file.path), false, "FileUploadCheck watchdog must clear snapshot");
  assert.deepEqual(released, [file.path], "FileUploadCheck watchdog must release slot");
  assert.deepEqual(retried, [file.path], "FileUploadCheck watchdog must schedule retryTransfer");

  // Second attempt decays priority from 0 -> -10
  await fileModify(file, plugin, false);
  assert.equal(slotCalls[1].priority, -10, "FileUploadCheck retry must decay priority");
  clearAllFileAckWatchdogs(plugin);

  // FileDelete sent, server never sends FileDeleteAck -> op watchdog releases slot & clears pendingFileDeleteAcks
  released.length = 0;
  retried.length = 0;
  plugin.app.vault.getFileByPath = () => null;
  await fileDelete(file, plugin, false);
  assert.equal(plugin.pendingFileDeleteAcks.has(file.path), true);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(plugin.pendingFileDeleteAcks.has(file.path), false, "FileDeleteAck watchdog must clear pendingFileDeleteAcks");
  assert.deepEqual(released, [file.path], "FileDeleteAck watchdog must release slot");
  assert.deepEqual(retried, [file.path]);
});

// =========================================================================
// #5: main.ts reloadServices clears pending queues on connection reset
// =========================================================================

test("#5 main.ts reloadServices clears pending event/config/watchdog queues on server or vault switch", () => {
  const mainSrc = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  const resetIdx = mainSrc.indexOf("if (shouldResetConnection)");
  assert.ok(resetIdx > 0);
  const resetBlock = mainSrc.slice(resetIdx, resetIdx + 600);
  assert.match(resetBlock, /this\.eventManager\?\.clearPendingEvents\(\)/);
  assert.match(resetBlock, /this\.configManager\?\.clearPendingChanges\(\)/);
  assert.match(resetBlock, /cleanupConfigReloadTimer\(\)/);
  assert.match(resetBlock, /clearAllNoteAckWatchdogs\(this\)/);
  assert.match(resetBlock, /clearAllFileAckWatchdogs\(this\)/);
  assert.match(resetBlock, /clearAllConfigAckWatchdogs\(this\)/);
});
