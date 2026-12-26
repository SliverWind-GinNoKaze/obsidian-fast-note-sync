import { waveModules } from "./wave-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createHash } from "node:crypto";
import ts from "typescript";

const noop = () => {};
const tick = () => new Promise((resolve) => setImmediate(resolve));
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
// #8: WebSocketClient 6s CONNECTING handshake timeout + network notice
// =========================================================================

test("#8 WebSocketClient defaults to 6s connect timeout, aborts hung CONNECTING socket, notifies once, and reconnects", async () => {
  const WS_CONSTANTS = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 };
  const notices = [];
  const reconnectTimers = [];
  const createdSockets = [];
  let nextTimerId = 1;
  const activeTimeouts = new Map();

  const windowObj = {
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      if (ms >= 1000) {
        reconnectTimers.push({ id, ms, fn, cleared: false });
        return id;
      }
      const handle = setTimeout(() => {
        activeTimeouts.delete(id);
        fn();
      }, ms);
      activeTimeouts.set(id, handle);
      return id;
    },
    clearTimeout(id) {
      const handle = activeTimeouts.get(id);
      if (handle) {
        clearTimeout(handle);
        activeTimeouts.delete(id);
      }
      const entry = reconnectTimers.find((t) => t.id === id);
      if (entry) entry.cleared = true;
    },
  };

  class FakeWebSocket {
    static CONNECTING = WS_CONSTANTS.CONNECTING;
    static OPEN = WS_CONSTANTS.OPEN;
    static CLOSING = WS_CONSTANTS.CLOSING;
    static CLOSED = WS_CONSTANTS.CLOSED;

    constructor(url) {
      this.url = url;
      this.readyState = WS_CONSTANTS.CONNECTING;
      this.bufferedAmount = 0;
      this.closeCalls = [];
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      createdSockets.push(this);
    }

    send() {}
    close(code, reason) {
      this.closeCalls.push({ code, reason });
      this.readyState = WS_CONSTANTS.CLOSED;
    }
  }

  const module = { exports: {} };
  runInNewContext(transpile("lib/sync/websocket_client.ts"), {
    module,
    exports: module.exports,
    WebSocket: FakeWebSocket,
    window: windowObj,
    performance,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    Blob,
    Date,
    require(id) {
      if (id === "obsidian") {
        return { moment: () => ({ format: () => "2026-12-21 00:00:00.000" }) };
      }
      if (id === "../utils/helpers") {
        return {
          dump: noop,
          dumpError: noop,
          isWsUrl: (u) => typeof u === "string" && (u.startsWith("ws://") || u.startsWith("wss://")),
          showSyncNotice: (msg, duration, opts) => notices.push({ msg, duration, opts }),
        };
      }
      throw new Error(`Unexpected require: ${id}`);
    },
  });

  const { WebSocketClient } = module.exports;
  const plugin = {
    settings: { vault: "test-vault" },
    app: {
      loadLocalStorage: () => "0",
      saveLocalStorage: noop,
      vault: { getName: () => "test-vault" },
    },
  };

  const statusHistory = [];
  const client = new WebSocketClient(plugin, {
    getWsUrl: () => "wss://sync.example.com/api/user/sync",
  });
  assert.equal(client.connectTimeoutMs, 6000, "default connect timeout should be 6000ms");

  // Use short timeout for fast deterministic test
  client.connectTimeoutMs = 40;
  client.addStatusListener((s) => statusHistory.push(s));

  await client.register();
  assert.equal(createdSockets.length, 1);
  const firstWs = createdSockets[0];
  assert.equal(firstWs.readyState, FakeWebSocket.CONNECTING);

  await new Promise((r) => setTimeout(r, 80));

  assert.equal(firstWs.closeCalls.length, 1, "hung socket must be closed after connectTimeoutMs");
  assert.equal(client.ws, null, "client.ws must be cleared after handshake timeout");
  assert.equal(client.isOpen, false);
  assert.equal(notices.length, 1, "should show network timeout warning notice");
  assert.match(notices[0].msg, /超时/);
  assert.equal(notices[0].opts?.tone, "warning");
  assert.ok(reconnectTimers.some((t) => !t.cleared), "should schedule reconnect after handshake timeout");

  // Second consecutive timeout should NOT spam duplicate notice
  await client.register();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(createdSockets.length, 2);
  assert.equal(notices.length, 1, "consecutive timeout notice must be deduplicated");

  // Healthy onopen cancels connectTimeoutTimer and resets notice deduplication
  await client.register();
  const thirdWs = createdSockets[2];
  thirdWs.readyState = FakeWebSocket.OPEN;
  thirdWs.onopen({});
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(thirdWs.closeCalls.length, 0, "healthy opened socket must not be closed by connect timer");
  assert.equal(client.isOpen, true);

  // Subsequent timeout after a healthy open should notify again
  client.unRegister(false);
  await client.register();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(notices.length, 2, "notice flag must reset after a successful open/unRegister");

  client.unRegister(true);
});

// =========================================================================
// #9: Live ACK watchdog + progressive priority decay (operator_note.ts)
// =========================================================================

test("#9 noteModify ACK timeout releases slot, decays priority progressively into bulk, and resets on healthy ACK", async () => {
  class FakeTFile {
    constructor(path, mtime, size) {
      this.path = path;
      this.extension = path.includes(".") ? path.split(".").pop() : "";
      this.stat = { mtime, size, ctime: mtime };
    }
  }

  let nextTimerId = 1;
  const activeTimeouts = new Map();
  const windowObj = {
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      const handle = setTimeout(() => {
        activeTimeouts.delete(id);
        fn();
      }, ms);
      activeTimeouts.set(id, handle);
      return id;
    },
    clearTimeout(id) {
      const handle = activeTimeouts.get(id);
      if (handle) {
        clearTimeout(handle);
        activeTimeouts.delete(id);
      }
    },
  };

  const module = { exports: {} };
  runInNewContext(transpile("lib/sync/operator_note.ts"), {
    module,
    exports: module.exports,
    window: windowObj,
    Date,
    require(id) {
      if (id === "obsidian") {
        return {
          TFile: FakeTFile,
          TAbstractFile: FakeTFile,
          normalizePath: (p) => String(p).replace(/\\/g, "/").replace(/^\/+/, ""),
        };
      }
      if (id === "../utils/helpers") {
        return {
          hashContent: (s) => sha(s),
          hashContentAsync: async (s) => sha(s),
          dump: noop,
          dumpError: noop,
          isPathExcluded: () => false,
          getSafeCtime: (stat) => stat.ctime,
          vaultDelete: async () => {},
          checkAndNotifyCaseConflict: async () => false,
          conflictDirectory: () => "_conflicts",
          ensureConflictDirectory: async () => {},
          conflictBackupStem: () => "backup",
          ensureParentFolder: async () => {},
          showSyncNotice: noop,
        };
      }
      if (id === "./sync_log_manager") {
        return {
          SyncLogManager: {
            getInstance: () => ({
              addOrUpdateLog: noop,
              resolveFailures: noop,
            }),
          },
        };
      }
      if (id === "../../i18n/lang") {
        return { $: (k) => k };
      }
      if (Object.hasOwn(waveModules, id)) return waveModules[id];
      throw new Error(`Unexpected require in operator_note: ${id}`);
    },
  });

  const { noteModify, receiveNoteModifyAck, clearAllNoteAckWatchdogs } = module.exports;
  const slotCalls = [];
  const releasedSlots = [];
  const retriedPaths = [];
  const noteFile = new FakeTFile("Notes/stuck.md", 1000, 12);
  let noteBody = "hello world!";

  const plugin = {
    unloaded: false,
    liveAckTimeoutMs: 35,
    settings: {
      syncEnabled: true,
      readonlySyncEnabled: false,
      vault: "test-vault",
      noteSyncLimit: 20,
    },
    app: {
      workspace: { getActiveFile: () => null },
      vault: {
        getFileByPath: (p) => (p === noteFile.path ? noteFile : null),
        read: async () => noteBody,
      },
    },
    syncState: {
      conflictedPaths: new Set(),
      pendingNoteSendSnapshots: new Map(),
      pendingNotePushPaths: new Set(),
      pendingNotePushPageIndex: new Map(),
      noteSyncEnd: true,
    },
    pendingNoteModifies: new Map(),
    pendingNoteDeleteAcks: new Set(),
    lastSyncMtime: new Map(),
    isIgnoredFile: () => false,
    lockManager: {
      withLock: async (_path, fn) => fn(),
    },
    concurrencyLimiter: {
      waitForSlot: async (path, _isHigh, priority, _type, bulk) => {
        slotCalls.push({ path, priority, bulk });
        return true;
      },
      releaseSlot: (path) => releasedSlots.push(path),
    },
    fileHashManager: {
      getPathHash: () => "old-hash",
      setFileHash: noop,
      markDirty: noop,
    },
    localStorageManager: {
      savePending: noop,
    },
    smartSync: {
      holdRepair: () => false,
      retryTransfer: (p) => retriedPaths.push(p),
      sent: noop,
    },
    websocket: {
      isAuth: true,
      SendMessage: async () => true,
    },
    recordSyncCompleted: noop,
  };

  // Attempt 1 (decay 0): priority 20, bulk false -> ACK never arrives
  await noteModify(noteFile, plugin, false);
  assert.equal(slotCalls.length, 1);
  assert.equal(slotCalls[0].priority, 20);
  assert.equal(slotCalls[0].bulk, false);
  assert.equal(plugin.syncState.pendingNoteSendSnapshots.has(noteFile.path), true);

  await new Promise((r) => setTimeout(r, 70));
  assert.equal(plugin.syncState.pendingNoteSendSnapshots.has(noteFile.path), false, "watchdog must clear wedged snapshot");
  assert.deepEqual(releasedSlots, [noteFile.path], "watchdog must release concurrency slot");
  assert.deepEqual(retriedPaths, [noteFile.path], "watchdog must enqueue retryTransfer");

  // Attempt 2 (decay 1): priority drops to 10, bulk becomes true
  await noteModify(noteFile, plugin, false);
  assert.equal(slotCalls[1].priority, 10, "priority should decay by 10 after 1st timeout");
  assert.equal(slotCalls[1].bulk, true, "decayed transfer must drop to bulk lane");

  await new Promise((r) => setTimeout(r, 70));

  // Attempt 3 (decay 2): priority drops to 0, bulk stays true
  await noteModify(noteFile, plugin, false);
  assert.equal(slotCalls[2].priority, 0, "priority should continue decaying after 2nd timeout");
  assert.equal(slotCalls[2].bulk, true);

  // Now simulate healthy ACK before timeout
  const sentSnapshot = plugin.syncState.pendingNoteSendSnapshots.get(noteFile.path);
  assert.ok(sentSnapshot);
  receiveNoteModifyAck({ path: noteFile.path, mtime: noteFile.stat.mtime, contentHash: sentSnapshot.hash }, plugin);

  // Next edit should have reset decay back to 0 (priority 20, bulk false)
  noteFile.stat.mtime = 2000;
  noteBody = "updated after recovery";
  await noteModify(noteFile, plugin, false);
  assert.equal(slotCalls[3].priority, 20, "healthy ACK must reset decay back to base priority");
  assert.equal(slotCalls[3].bulk, false, "healthy ACK must restore interactive priority");

  // clearAllNoteAckWatchdogs should cancel pending timers without firing
  clearAllNoteAckWatchdogs(plugin);
  assert.equal(activeTimeouts.size, 0, "clearAllNoteAckWatchdogs must clear all pending timers");
});

// =========================================================================
// #10A + #10B: Post-read mtime/size guard & queued manual sync in operator.ts
// =========================================================================

test("#10A/#10B manual sync while isSyncing queues follow-up sync, and note scan guards mid-read mtime/size changes", async () => {
  class FakeTFile {
    constructor(path, mtime, size) {
      this.path = path;
      this.extension = path.includes(".") ? path.split(".").pop() : "";
      this.stat = { mtime, size, ctime: mtime };
    }
  }

  const notices = [];
  let nextTimerId = 1;
  const activeTimeouts = new Map();
  const windowObj = {
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      const handle = setTimeout(() => {
        activeTimeouts.delete(id);
        fn();
      }, ms);
      activeTimeouts.set(id, handle);
      return id;
    },
    clearTimeout(id) {
      const handle = activeTimeouts.get(id);
      if (handle) {
        clearTimeout(handle);
        activeTimeouts.delete(id);
      }
    },
    setInterval: () => nextTimerId++,
    clearInterval: noop,
    sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop },
  };

  const sentMessages = [];
  const module = { exports: {} };
  runInNewContext(transpile("lib/sync/operator.ts"), {
    module,
    exports: module.exports,
    WebSocket: { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 },
    window: windowObj,
    Date,
    require(id) {
      if (id === "obsidian") {
        return {
          TFile: FakeTFile,
          TFolder: class FakeTFolder {},
          TAbstractFile: FakeTFile,
          Platform: { isMobile: false, isDesktop: true },
          normalizePath: (p) => String(p).replace(/\\/g, "/").replace(/^\/+/, ""),
        };
      }
      if (id === "../utils/helpers") {
        return {
          hashQueue: () => ({ schedule: async (_size, work) => work(), drain: async () => {} }),
          hashContent: (s) => sha(s),
          hashContentAsync: async (s) => sha(s),
          dump: noop,
          dumpError: noop,
          showSyncNotice: (msg, dur, opts) => notices.push({ msg, dur, opts }),
          isPathExcluded: () => false,
          isFolderSyncPathExcluded: () => false,
          configIsPathExcluded: () => false,
          isPathInConfigSyncDirs: () => false,
          getConfigSyncCustomDirs: () => [],
          generateUUID: () => "uuid-" + Math.random().toString(16).slice(2),
          hashFileWithSize: async () => ({ hash: "h", size: 1 }),
          isLargeBinarySyncRisk: () => false,
          describeBinarySyncLimit: () => "",
          formatFileSize: () => "1 B",
          yieldToMain: async () => {},
          conflictDirectory: () => "_conflicts",
          conflictBackupStem: () => "backup",
          sleep: async () => {},
        };
      }
      if (id === "./sync_log_manager") {
        return {
          SyncLogManager: {
            getInstance: () => ({
              addLog: noop,
              addOrUpdateLog: noop,
              resolveFailures: noop,
              startSyncGroup: noop,
              endSyncGroup: noop,
            }),
          },
        };
      }
      if (id === "./operator_note") {
        return {
          noteModify: async () => {},
          noteDelete: async () => {},
          noteRename: async () => {},
          receiveNoteSyncModify: async () => {},
          receiveNoteSyncDelete: async () => {},
          receiveNoteSyncMtime: async () => {},
          receiveNoteSyncNeedPush: async () => {},
          receiveNoteSyncRename: async () => {},
          receiveNoteModifyAck: noop,
          receiveNoteDeleteAck: noop,
          receiveNoteRenameAck: noop,
          handleNoteSyncEnd: async () => {},
          handleNoteSyncClear: async () => {},
        };
      }
      if (id === "./operator_file") {
        return {
          fileModify: async () => {},
          fileDelete: async () => {},
          fileRename: async () => {},
          receiveFileSyncUpdate: async () => {},
          receiveFileSyncDelete: async () => {},
          receiveFileSyncMtime: async () => {},
          receiveFileSyncChunkDownload: async () => {},
          receiveFileUpload: async () => {},
          receiveFileSyncRename: async () => {},
          receiveFileUploadAck: noop,
          receiveFileDeleteAck: noop,
          receiveFileRenameAck: noop,
          handleFileSyncEnd: async () => {},
          handleFileSyncClear: async () => {},
          scanStalledDownloads: noop,
          failStalledFileDownloadSessions: noop,
          resetFileDownloadSessions: noop,
          clearUploadQueue: noop,
          isPluginUnloading: false,
        };
      }
      if (id === "./operator_folder") {
        return {
          folderCreate: async () => {},
          folderDelete: async () => {},
          folderRename: async () => {},
          receiveFolderSyncModify: async () => {},
          receiveFolderSyncDelete: async () => {},
          receiveFolderSyncRename: async () => {},
          handleFolderSyncEnd: async () => {},
        };
      }
      if (id === "./operator_config") {
        return {
          configModify: async () => {},
          configDelete: async () => {},
          receiveConfigSyncModify: async () => {},
          receiveConfigSyncDelete: async () => {},
          receiveConfigSyncMtime: async () => {},
          receiveConfigSyncNeedUpload: async () => {},
          receiveConfigModifyAck: noop,
          receiveConfigDeleteAck: noop,
          handleConfigSyncEnd: async () => {},
          handleConfigSyncClear: async () => {},
          scanConfigFiles: async () => [],
        };
      }
      if (id === "./mirror") return { prepareMirror: async () => null };
      if (id === "../storage/file_cloud_preview") return { FileCloudPreview: { isRestrictedType: () => false } };
      if (id === "./websocket_action") return { NoteReceiveSync: "NoteSync", FileReceiveSync: "FileSync", SettingReceiveSync: "SettingSync", FolderReceiveSync: "FolderSync" };
      if (id === "./sync_progress_tracker") return {};
      if (id === "../../views/confirm-modal") return { ConfirmModal: class {} };
      if (id === "../utils/types") return {};
      if (id === "../../i18n/lang") return { $: (k) => k };
      if (id === "../../views/offline-delete-guard-modal") return { confirmOfflineDeleteGuard: async () => true };
      if (Object.hasOwn(waveModules, id)) return waveModules[id];
      throw new Error(`Unexpected require in operator.ts: ${id}`);
    },
  });

  const { handleSync, checkSyncCompletion, cancelSync } = module.exports;

  // Test #10B: Queue manual sync during active sync, then consume on completion
  const plugin = {
    unloaded: false,
    isSyncing: true,
    isSyncRequesting: false,
    settings: {
      syncEnabled: true,
      vault: "test-vault",
      noteSyncEnabled: true,
      fileSyncEnabled: false,
      configSyncEnabled: false,
      folderSyncEnabled: false,
      noteSyncLimit: 20,
      syncIncrementalMode: true,
    },
    syncState: {
      activeSyncContext: "ctx-1",
      direction: undefined,
      noteSyncEnd: true,
      fileSyncEnd: true,
      configSyncEnd: true,
      folderSyncEnd: true,
      pendingNotePushPaths: new Set(),
      pendingFilePushPaths: new Set(),
      pendingConfigPushPaths: new Set(),
      pendingNotePushPageIndex: new Map(),
      pendingFilePushPageIndex: new Map(),
      pendingConfigPushPageIndex: new Map(),
      pendingNoteSendSnapshots: new Map(),
      pendingFileSendSnapshots: new Map(),
      pendingSyncEndTimestamps: {},
      conflictedPaths: new Set(),
      pipelineWindowUp: 0,
      syncUpChunkNum: 100,
      progressCheckIntervalId: null,
      noteTotalToSync: 0,
      noteCompletedCount: 0,
      fileTotalToSync: 0,
      fileCompletedCount: 0,
      configTotalToSync: 0,
      configCompletedCount: 0,
      folderTotalToSync: 0,
      folderCompletedCount: 0,
      uploadedNotesCount: 0,
      downloadedNotesCount: 0,
      uploadedFilesCount: 0,
      downloadedFilesCount: 0,
      appliedNotes: new Set(),
      appliedFiles: new Set(),
      newConflictedPathsThisRound: new Set(),
      offlineGuardSkippedThisRound: false,
      resetForSync: noop,
      resetTasks: noop,
    },
    syncTypeCompleteCount: 1,
    expectedSyncCount: 1,
    noteSyncTasks: { total: 0, completed: 0, failed: 0 },
    fileSyncTasks: { total: 0, completed: 0, failed: 0 },
    configSyncTasks: { total: 0, completed: 0, failed: 0 },
    folderSyncTasks: { total: 0, completed: 0, failed: 0 },
    get noteSyncEnd() { return this.syncState.noteSyncEnd; },
    set noteSyncEnd(v) { this.syncState.noteSyncEnd = v; },
    get fileSyncEnd() { return this.syncState.fileSyncEnd; },
    set fileSyncEnd(v) { this.syncState.fileSyncEnd = v; },
    get configSyncEnd() { return this.syncState.configSyncEnd; },
    set configSyncEnd(v) { this.syncState.configSyncEnd = v; },
    get folderSyncEnd() { return this.syncState.folderSyncEnd; },
    set folderSyncEnd(v) { this.syncState.folderSyncEnd = v; },
    scannedNoteHashes: new Map(),
    scannedFileHashes: new Map(),
    scannedConfigHashes: new Map(),
    pendingNoteModifies: new Map(),
    pendingConfigModifies: new Map(),
    pendingUploadHashes: new Map(),
    pendingDeleteNotePaths: new Set(),
    pendingDeleteFilePaths: new Set(),
    pendingDeleteFolderPaths: new Set(),
    pendingDeleteConfigPaths: new Set(),
    pendingNoteDeleteAcks: new Set(),
    pendingFileDeleteAcks: new Set(),
    pendingConfigDeleteAcks: new Set(),
    syncPageStateMap: new Map(),
    fileDownloadSessions: new Map(),
    lastSyncMtime: new Map(),
    websocket: {
      isAuth: true,
      isOpen: true,
      isRegister: true,
      oneWayPending: false,
      ws: { bufferedAmount: 0, readyState: 1 },
      on: noop,
      off: noop,
      emit: noop,
      SendMessage: async (action, data) => {
        sentMessages.push({ action, data });
        return true;
      },
      SendBatchMessages: async (action, data) => {
        sentMessages.push({ action, data });
        return true;
      },
      sendSyncPayload: async (action, data) => {
        sentMessages.push({ action, data });
        return true;
      },
      isConnected: () => true,
    },
    menuManager: { ribbonIconStatus: true },
    app: {
      vault: {
        configDir: ".obsidian",
        adapter: { exists: async () => false, list: async () => ({ files: [], folders: [] }), remove: async () => {} },
        getFiles: () => [],
        getMarkdownFiles: () => [],
        getAllLoadedFiles: () => [],
        getFileByPath: () => null,
        getAbstractFileByPath: () => null,
        read: async () => "",
      },
      loadLocalStorage: () => null,
      saveLocalStorage: noop,
    },
    fileHashManager: {
      isReady: () => true,
      waitForReady: async () => {},
      getPathHash: () => null,
      getValidHash: () => null,
      getAllPaths: () => [],
      setFileHash: noop,
      flush: noop,
    },
    configHashManager: { isReady: () => true, waitForReady: async () => {}, getAllPaths: () => [], flush: noop },
    folderSnapshotManager: { isReady: () => true, waitForReady: async () => {}, getAllPaths: () => [], flush: noop, reconcileWithVault: noop },
    localStorageManager: {
      getMetadata: () => 0,
      setMetadata: noop,
      getLastSyncTime: () => 0,
      setLastSyncTime: noop,
      getSyncMode: () => "auto",
      savePending: noop,
    },
    configManager: {
      flushPendingChanges: async () => {},
      clearPendingChanges: noop,
    },
    eventManager: {
      flushDeferredVaultEvents: noop,
    },
    smartSync: {
      begin: noop,
      configCandidates: () => [],
      configChanged: noop,
      configDirty: () => false,
      cursor: () => 0,
      dirty: () => false,
      editing: () => false,
      finish: () => false,
      heldDomain: () => false,
      holdRepair: () => false,
      interruptedUnder: () => false,
      invalidate: noop,
      missingRetries: () => [],
      pausedTransfers: () => [],
      recovering: () => false,
      requiresFullScan: () => false,
      resetPathRetry: noop,
      retryTransfer: noop,
    },
    concurrencyLimiter: {
      clear: noop,
      getActiveCount: () => 0,
    },
    progressTracker: {
      beginSearch: noop,
      finishSearch: noop,
      forceComplete: noop,
      getActiveTypes: () => ["note"],
      getDetailText: () => "",
      getLastActivityTime: () => Date.now(),
      getOverallPct: () => 100,
      getPhase: () => "completed",
      getTypeTaskTotal: () => 0,
      hasIncompleteDownload: () => false,
      isInitialAckSent: () => true,
      isTypeFullyDone: () => true,
      onPageComplete: noop,
      recordPageProgress: noop,
      recordSearchProgress: noop,
      recordUploadComplete: noop,
      reset: noop,
      setDownloadTotal: noop,
      setInitialAckSent: noop,
      touchActivity: noop,
      tryAckEmptyPage: () => false,
    },
    statusBarManager: { update: noop, updateSyncStatus: noop, updateConflictBadge: noop },
    resetSyncTasks: noop,
    updateStatusBar: noop,
  };

  // Manual click during active sync queues follow-up and shows notice
  await handleSync(plugin, false, "auto", undefined, false, true);
  assert.equal(notices.length, 1);
  assert.match(notices[0].msg, /本轮结束后将自动执行/);

  // Completing round 1 triggers the queued manual sync after 50ms
  await checkSyncCompletion(plugin);
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(sentMessages.some((m) => m.action === "NoteSync"), "queued manual sync must execute after round completion");

  // Silent cancel clears any queued manual sync
  plugin.isSyncing = true;
  sentMessages.length = 0;
  await handleSync(plugin, false, "auto", undefined, false, true);
  cancelSync(plugin, true, true);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(sentMessages.length, 0, "silent cancel must discard queued manual sync");

  // Test #10A: Mid-read mtime mutation prevents caching stale (newHash, oldMtime) and triggers retryTransfer
  const retried = [];
  const mutatingNote = new FakeTFile("Notes/mutating.md", 1000, 10);
  plugin.isSyncing = false;
  plugin.scannedNoteHashes.clear();
  plugin.smartSync.retryTransfer = (p) => retried.push(p);
  plugin.app.vault.getFiles = () => [mutatingNote];
  plugin.app.vault.getMarkdownFiles = () => [mutatingNote];
  plugin.app.vault.getAllLoadedFiles = () => [mutatingNote];
  plugin.app.vault.getFileByPath = (p) => (p === mutatingNote.path ? mutatingNote : null);
  plugin.app.vault.getAbstractFileByPath = (p) => (p === mutatingNote.path ? mutatingNote : null);
  plugin.app.vault.read = async (f) => {
    // Simulate concurrent edit mid-read
    f.stat.mtime = 2500;
    f.stat.size = 24;
    return "fresh content mid-read!!";
  };

  await handleSync(plugin, false, "note", undefined, true, true);
  assert.equal(plugin.scannedNoteHashes.has(mutatingNote.path), false, "mid-read mutated note must not be cached with old mtime");
  assert.deepEqual(retried, [mutatingNote.path], "mid-read mutated note must schedule retryTransfer");

  cancelSync(plugin, true, true);
});

// =========================================================================
// #11: ConfigManager.clearPendingChanges() & onunload() cleanup wiring
// =========================================================================

test("#11 ConfigManager.clearPendingChanges clears pending timer and main.ts onunload invokes all cleanup hooks", async () => {
  let flushed = 0;
  let nextTimerId = 1;
  const activeTimeouts = new Map();
  const windowObj = {
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      const handle = setTimeout(() => {
        activeTimeouts.delete(id);
        fn();
      }, ms);
      activeTimeouts.set(id, handle);
      return id;
    },
    clearTimeout(id) {
      const handle = activeTimeouts.get(id);
      if (handle) {
        clearTimeout(handle);
        activeTimeouts.delete(id);
      }
    },
  };

  const module = { exports: {} };
  runInNewContext(transpile("lib/sync/config_manager.ts"), {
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
          showSyncNotice: noop,
          dump: noop,
          dumpError: noop,
          configIsPathExcluded: () => false,
          configAddPathExcluded: noop,
          isPathInConfigSyncDirs: () => true,
          getConfigSyncCustomDirs: () => [],
          getPluginDir: () => ".obsidian/plugins/fast-note-sync",
          isSyncRulesFilePath: () => false,
        };
      }
      if (id === "./operator_config") {
        return {
          configRead: async () => ({ content: "{}", mtime: 1 }),
          configRootFor: () => ".obsidian",
          verifyConfigRoot: async () => true,
          configModify: async () => { flushed++; },
          configDelete: async () => { flushed++; },
          configAllPaths: async () => [],
          configShouldSyncFile: () => true,
        };
      }
      throw new Error(`Unexpected require in config_manager.ts: ${id}`);
    },
  });

  const { ConfigManager } = module.exports;
  const cm = new ConfigManager({
    settings: { configSyncEnabled: true, syncEnabled: true, readonlySyncEnabled: false, manualSyncEnabled: false },
    app: {
      vault: {
        configDir: ".obsidian",
        adapter: {
          exists: async () => true,
          stat: async () => ({ type: "file", mtime: 1000, size: 12 }),
          read: async () => "[]",
        },
      },
    },
    websocket: { isAuth: true, ws: { readyState: 1 } },
    isSyncing: false,
    ignoredConfigFiles: new Set(),
    lastSyncPathDeleted: new Set(),
    isIgnoredConfigFile: () => false,
    smartSync: { configChanged: noop },
  });

  // Trigger two rapid events on same path so second one sits on hot-path debounce timer
  await cm.handleRawEvent(".obsidian/app.json", false);
  await cm.handleRawEvent(".obsidian/app.json", false);
  assert.equal(activeTimeouts.size, 1, "hot-path write should arm flushTimer");
  cm.clearPendingChanges();
  assert.equal(activeTimeouts.size, 0, "clearPendingChanges must cancel pending debounce timers");

  // Verify main.ts onunload() and websocket_manager.ts resetConnectionRuntimeState() wire all cleanups
  const mainSrc = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  assert.match(mainSrc, /this\.configManager\?\.clearPendingChanges\(\)/);
  assert.match(mainSrc, /clearAllNoteAckWatchdogs\(this\)/);
  assert.match(mainSrc, /clearAllFileAckWatchdogs\(this\)/);

  const wsMgrSrc = readFileSync(new URL("../src/lib/sync/websocket_manager.ts", import.meta.url), "utf8");
  assert.match(wsMgrSrc, /clearAllNoteAckWatchdogs\(this\.plugin\)/);
  assert.match(wsMgrSrc, /clearAllFileAckWatchdogs\(this\.plugin\)/);
});

// =========================================================================
// Cross-OS portable filename intersection (helpers.ts)
// =========================================================================

test("Cross-OS filename intersection rejects reserved device names & control chars and sanitizes them safely", () => {
  const module = { exports: {} };
  runInNewContext(transpile("lib/utils/helpers.ts"), {
    module,
    exports: module.exports,
    window: { setTimeout, clearTimeout },
    TextEncoder,
    Uint8Array,
    ArrayBuffer,
    Date,
    require(id) {
      if (id === "obsidian") {
        return {
          Notice: class {},
          Platform: { isMobile: false, isDesktop: true },
          TFile: class {},
          normalizePath: (p) => String(p).replace(/\\/g, "/"),
        };
      }
      if (id === "./debug_log_manager") return { DebugLogManager: { getInstance: () => ({ addLog: noop }) } };
      if (id === "../sync/sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: noop, addLog: noop }) } };
      if (id === "../helpers_obsidian_bypass") return { nativeFetch: noop, vaultDelete: noop, dump: noop, dumpError: noop, setLogEnabled: noop, logLevel: "off" };
      if (id === "../../main") return { default: class {} };
      if (id === "../storage/file_cloud_preview") return { FileCloudPreview: { isRestrictedType: () => false } };
      if (id === "./types") return {};
      if (id === "../../i18n/lang") return { $: (k) => k };
      if (id === "crypto-js/sha256" || id === "crypto-js") return { default: () => ({ toString: () => "" }) };
      throw new Error(`Unexpected require in helpers.ts: ${id}`);
    },
  });

  const {
    findPortableInvalidFileNameChars,
    isPortableFileNameValid,
    sanitizePortableFileName,
  } = module.exports;

  // Invalid across OS intersection
  for (const bad of [
    "",
    ".",
    "..",
    "CON",
    "con.md",
    "PRN.txt",
    "aux",
    "NUL.md",
    "COM1",
    "com9.json",
    "LPT1.png",
    "lpt9",
    "bad\u0000name.md",
    "bell\u0007.md",
    "ctrl\u001f.md",
    "a:b.md",
    "a?b.md",
    "trailing.",
    "trailing ",
  ]) {
    assert.equal(isPortableFileNameValid(bad), false, `Expected invalid portable filename: ${JSON.stringify(bad)}`);
  }

  // Valid cross-OS names
  for (const good of [
    "CON2.md",
    "console.md",
    "null.md",
    "COM0.md",
    "LPT0.md",
    "笔记-2026_v1 (final).md",
    "hello+world#1.md",
  ]) {
    assert.equal(isPortableFileNameValid(good), true, `Expected valid portable filename: ${JSON.stringify(good)}`);
  }

  assert.deepEqual([...findPortableInvalidFileNameChars("a:b\u0007c:d")], [":", "\u0007"]);

  assert.equal(sanitizePortableFileName("CON.md"), "_CON.md");
  assert.equal(sanitizePortableFileName("nul"), "_nul");
  assert.equal(sanitizePortableFileName("a:b\u0007c. "), "abc");
  assert.equal(isPortableFileNameValid(sanitizePortableFileName("CON.md")), true);
  assert.equal(isPortableFileNameValid(sanitizePortableFileName("COM1.txt")), true);
  assert.equal(isPortableFileNameValid(sanitizePortableFileName("bad\u0000:file?.md.")), true);
});
