import { waveModules } from "./wave-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { vnextProtocol } from "./vnext-protocol-loader.mjs";

const root = path.resolve(import.meta.dirname, "..");

function transpile(relPath) {
  const sourcePath = path.join(root, relPath);
  const source = fs.readFileSync(sourcePath, "utf8");
  return ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: sourcePath,
  }).outputText;
}

function createHarness() {
  let now = 1_000_000;
  let nextTimerId = 1;
  const timeouts = new Map();
  const intervals = new Map();
  const windowListeners = new Map();
  const documentListeners = new Map();
  const createdSockets = [];
  const platform = { isMobile: false, isDesktop: true };

  class FakeDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(now);
      else super(...args);
    }
    static now() {
      return now;
    }
  }

  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.OPEN;
      this.binaryType = "";
      this.bufferedAmount = 0;
      this.sent = [];
      this.closedWith = null;
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      createdSockets.push(this);
    }

    send(data) {
      this.sent.push(data);
    }

    close(code, reason) {
      this.closedWith = { code, reason };
      this.readyState = FakeWebSocket.CLOSED;
    }

    triggerOpen() {
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.({});
    }

    triggerMessage(data) {
      this.onmessage?.({ data });
    }
  }

  const windowObj = {
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timeouts.delete(id);
    },
    setInterval(fn, ms) {
      const id = nextTimerId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn);
    },
    sessionStorage: {
      setItem() {},
      removeItem() {},
      getItem() { return null; },
    },
  };

  const documentObj = {
    visibilityState: "visible",
    addEventListener(type, fn) {
      if (!documentListeners.has(type)) documentListeners.set(type, new Set());
      documentListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      documentListeners.get(type)?.delete(fn);
    },
  };

  const sandboxBase = {
    console,
    Date: FakeDate,
    WebSocket: FakeWebSocket,
    window: windowObj,
    document: documentObj,
    activeDocument: documentObj,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    Blob,
    performance,
  };

  function loadTs(relPath, requireStub) {
    const module = { exports: {} };
    vm.runInNewContext(
      transpile(relPath),
      {
        ...sandboxBase,
        require: requireStub,
        module,
        exports: module.exports,
      },
      { filename: path.join(root, relPath) },
    );
    return module.exports;
  }

  const noop = () => undefined;

  const { WebSocketClient } = loadTs("src/lib/sync/websocket_client.ts", (id) => {
    if (id === "obsidian") {
      return { moment: Object.assign(() => ({ format: () => "" }), { locale: () => "en" }) };
    }
    if (id === "../utils/helpers") {
      return {
        dump: noop,
        dumpError: noop,
        isWsUrl: (u) => typeof u === "string" && (u.startsWith("ws://") || u.startsWith("wss://")),
        showSyncNotice: noop,
      };
    }
    throw new Error(`Unexpected require in websocket_client: ${id}`);
  });

  const { SyncState } = loadTs("src/lib/sync/sync_state.ts", (id) => {
    if (id === "obsidian") return { normalizePath: (p) => p };
    throw new Error(`Unexpected require in sync_state: ${id}`);
  });

  const { WebSocketManager } = loadTs("src/lib/sync/websocket_manager.ts", (id) => {
    switch (id) {
      case "obsidian":
        return {
          moment: Object.assign(() => ({ format: () => "" }), { locale: () => "en" }),
          Platform: platform,
          normalizePath: (p) => p,
        };
      case "./operator_file":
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
      case "./operator_note":
        return {
          clearAllNoteAckWatchdogs: noop,
        };
      case "./operator_config":
        return {
          clearAllConfigAckWatchdogs: noop,
        };
      case "./operator_folder":
        return {
          clearPendingFolderRenames: noop,
          clearPendingFolderRenamePath: noop,
        };
      case "../utils/helpers":
        return {
          dump: noop,
          dumpError: noop,
          addRandomParam: (v) => v,
          showSyncNotice: noop,
          safeStringify: (v) => String(v),
          conflictDirectory: () => "",
          conflictScope: () => "",
          ensureConflictDirectory: async () => undefined,
          conflictBackupStem: () => "",
          isPathExcluded: () => false,
          isFolderSyncPathExcluded: () => false,
          configIsPathExcluded: () => false,
        };
      case "../../pb/protobuf_mapper":
        return { enSendDTOToProtobuf: () => new Uint8Array(), deReceivePacket: () => ({ action: "" }) };
      case "./operator":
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
      case "./sync_log_manager":
        return {
          SyncLogManager: {
            getInstance: () => ({ logReceivedMessage: noop, logSentMessage: noop, addLog: noop }),
          },
        };
      case "./websocket_action":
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
      case "./websocket_client":
        return { WebSocketClient };
      case "../utils/types":
        return { CLIENT_TYPE: "ObsidianPlugin" };
      case "../../i18n/lang":
        return { $: (k) => k, logMessageLabel: (k) => k };
      case "../../views/version-blocked-modal": return { VersionBlockedModal: class { open() {} } };
      case "./empty_note_probe":
        return waveModules[id];
      case "./vnext_protocol":
        return vnextProtocol;
      default:
        throw new Error(`Unexpected require in websocket_manager: ${id}`);
    }
  });

  const { EventManager } = loadTs("src/lib/utils/events_manager.ts", (id) => {
    switch (id) {
      case "obsidian":
        return {
          TAbstractFile: class {},
          Platform: platform,
          TFile: class {},
          TFolder: class {},
          Menu: class {},
          MenuItem: class {},
          normalizePath: (p) => p,
        };
      case "../sync/operator_note":
        return { noteModify: noop, noteDelete: noop, noteRename: noop, noteDeleteByPath: noop };
      case "../sync/operator_file":
        return { fileModify: noop, fileDelete: noop, fileRename: noop, fileDeleteByPath: noop };
      case "../sync/operator_folder":
        return { folderModify: noop, folderDelete: noop, folderRename: noop };
      case "../../views/note-history/history-modal":
        return { NoteHistoryModal: class {} };
      case "./helpers":
        return {
          dump: noop,
          configIsPathExcluded: () => false,
          getConfigSyncCustomDirs: () => [],
          isPathInConfigSyncDirs: () => false,
        };
      case "../sync/operator_config":
        return { configShouldSyncFile: () => false };
      case "../../views/share-modal":
        return { ShareModal: class {} };
      case "../../i18n/lang":
        return { $: (k) => k };
      default:
        throw new Error(`Unexpected require in events_manager: ${id}`);
    }
  });

  const cleanups = [];
  const plugin = {
    app: {
      vault: {
        getName: () => "TestVault",
        on: () => ({}),
        adapter: {},
      },
      workspace: {
        on: () => ({}),
      },
      loadLocalStorage: () => "0",
      saveLocalStorage: noop,
    },
    manifest: { version: "3.2.12" },
    runWsApi: "wss://sync.example.com",
    runApi: "https://sync.example.com",
    getClientName: () => "TestClient",
    settings: {
      syncEnabled: true,
      api: "https://sync.example.com",
      apiToken: "token-123",
      vault: "TestVault",
      autoPauseMinimized: false,
      mobileBlurPauseEnabled: false,
      fastMobileResume: false,
      configSyncEnabled: false,
      protobufEnabled: false,
    },
    syncState: new SyncState(),
    syncPageStateMap: new Map(),
    concurrencyLimiter: { clear: noop },
    progressTracker: { forceComplete: noop },
    fileHashManager: { isReady: () => true },
    isSyncing: false,
    isSyncRequesting: false,
    register(fn) {
      cleanups.push(fn);
    },
    registerEvent: noop,
  };

  const wsManager = new WebSocketManager(plugin);
  plugin.websocket = wsManager;
  const eventManager = new EventManager(plugin);
  eventManager.registerEvents();

  return {
    plugin,
    wsManager,
    eventManager,
    platform,
    documentObj,
    createdSockets,
    timeouts,
    intervals,
    FakeWebSocket,
    advanceTime(ms) {
      now += ms;
    },
    getNow() {
      return now;
    },
    dispatchWindow(type) {
      for (const fn of [...(windowListeners.get(type) ?? [])]) fn();
    },
    dispatchDocument(type) {
      for (const fn of [...(documentListeners.get(type) ?? [])]) fn();
    },
    flushTimeouts() {
      const batch = [...timeouts.entries()];
      timeouts.clear();
      for (const [, { fn }] of batch) fn();
    },
    tickIntervals() {
      for (const [, { fn }] of [...intervals.entries()]) fn();
    },
    async flushMicrotasks() {
      await new Promise((resolve) => setImmediate(resolve));
    },
    runCleanups() {
      for (const fn of cleanups) fn();
    },
  };
}

test("onOnline force-reconnects even when ws.readyState === OPEN, while respecting paused state", async () => {
  const h = createHarness();
  await h.wsManager.register();
  assert.equal(h.createdSockets.length, 1);
  const firstSocket = h.createdSockets[0];
  firstSocket.triggerOpen();
  firstSocket.triggerMessage('Authorization|{"code":200,"data":{}}');
  await h.flushMicrotasks();
  assert.equal(firstSocket.readyState, h.FakeWebSocket.OPEN);
  assert.equal(h.wsManager.isConnected(), true);

  // Network switch / online restored while OS still reports TCP socket OPEN (half-open zombie)
  h.dispatchWindow("online");
  await h.flushMicrotasks();
  assert.equal(firstSocket.closedWith?.code, 1000);
  assert.equal(h.createdSockets.length, 2, "onOnline must tear down half-open OPEN socket and create a new socket");
  const secondSocket = h.createdSockets[1];
  secondSocket.triggerOpen();
  assert.equal(h.wsManager.isConnected(), true);

  // Paused session (isRegister === false) must NOT be resurrected by onOnline
  h.wsManager.pause();
  assert.equal(h.wsManager.isRegister, false);
  h.dispatchWindow("online");
  await h.flushMicrotasks();
  assert.equal(h.createdSockets.length, 2, "paused session must not reconnect on online event");

  h.eventManager.stop();
});

test("visibility hidden >= 45s force-reconnects OPEN socket, while brief hidden < 45s keeps healthy connection", async () => {
  const h = createHarness();
  await h.wsManager.register();
  const firstSocket = h.createdSockets[0];
  firstSocket.triggerOpen();
  firstSocket.triggerMessage('Authorization|{"code":200,"data":{}}');
  await h.flushMicrotasks();
  assert.equal(firstSocket.readyState, h.FakeWebSocket.OPEN);
  assert.equal(h.wsManager.isConnected(), true);

  // 1. Brief hidden (20s < 45s) -> keep healthy live connection
  h.documentObj.visibilityState = "hidden";
  h.dispatchDocument("visibilitychange");
  h.advanceTime(20_000);
  h.documentObj.visibilityState = "visible";
  h.dispatchDocument("visibilitychange");
  h.flushTimeouts();
  await h.flushMicrotasks();

  assert.equal(firstSocket.closedWith, null, "brief hidden < 45s must not close healthy socket");
  assert.equal(h.createdSockets.length, 1, "brief hidden < 45s must not reconnect healthy socket");
  assert.equal(h.wsManager.isConnected(), true);

  // 2. Long hidden (45s >= 45s) with coalesced focus + visibilitychange -> force reconnect even when OPEN
  h.platform.isMobile = true;
  h.documentObj.visibilityState = "hidden";
  h.dispatchDocument("visibilitychange");
  h.advanceTime(45_000);
  h.dispatchWindow("focus");
  h.documentObj.visibilityState = "visible";
  h.dispatchDocument("visibilitychange");
  assert.equal(h.timeouts.size, 1, "focus and visibilitychange should coalesce into a single resume timer");
  h.flushTimeouts();
  await h.flushMicrotasks();

  assert.equal(firstSocket.closedWith?.code, 1000, "hidden >= 45s must tear down potentially half-open socket");
  assert.equal(h.createdSockets.length, 2, "hidden >= 45s must open a fresh socket even if previous was OPEN");

  // 3. Mobile blur >= 45s then focus also force-reconnects OPEN socket
  const secondSocket = h.createdSockets[1];
  secondSocket.triggerOpen();
  secondSocket.triggerMessage('Authorization|{"code":200,"data":{}}');
  await h.flushMicrotasks();
  h.dispatchWindow("blur");
  h.advanceTime(50_000);
  h.dispatchWindow("focus");
  h.flushTimeouts();
  await h.flushMicrotasks();
  assert.equal(secondSocket.closedWith?.code, 1000);
  assert.equal(h.createdSockets.length, 3);

  h.eventManager.stop();
});

test("sleep/wake clock-jump (> 45s) triggers force reconnect and stop() cleans up wake interval", async () => {
  const h = createHarness();
  await h.wsManager.register();
  const firstSocket = h.createdSockets[0];
  firstSocket.triggerOpen();
  assert.equal(h.intervals.size, 1, "wake detector interval should be registered");
  const [{ ms }] = [...h.intervals.values()];
  assert.equal(ms, 15_000, "wake detector should poll every 15s");

  // Normal 15s tick -> no reconnect
  h.advanceTime(15_000);
  h.tickIntervals();
  await h.flushMicrotasks();
  assert.equal(firstSocket.closedWith, null);
  assert.equal(h.createdSockets.length, 1);

  // Clock jump > 45s (e.g. laptop slept for 60s without firing visibilitychange) -> force reconnect
  h.advanceTime(60_000);
  h.tickIntervals();
  await h.flushMicrotasks();
  assert.equal(firstSocket.closedWith?.code, 1000, "clock jump > 45s must tear down half-open socket");
  assert.equal(h.createdSockets.length, 2, "clock jump > 45s must establish a new socket");

  // Subsequent normal tick after reconnect does not double-reconnect
  const secondSocket = h.createdSockets[1];
  secondSocket.triggerOpen();
  h.advanceTime(15_000);
  h.tickIntervals();
  await h.flushMicrotasks();
  assert.equal(secondSocket.closedWith, null);
  assert.equal(h.createdSockets.length, 2);

  // stop() cleans up the wake detector interval
  h.eventManager.stop();
  assert.equal(h.intervals.size, 0, "EventManager.stop() must clear the wake detector interval");
});

test("lastReceiveAt updates on incoming text/binary frames and reconnectIfStale gates on staleness", async () => {
  const h = createHarness();
  await h.wsManager.register();
  const firstSocket = h.createdSockets[0];
  firstSocket.triggerOpen();
  assert.equal(h.wsManager.lastReceiveAt, h.getNow());

  // Incoming text message updates lastReceiveAt
  h.advanceTime(10_000);
  firstSocket.triggerMessage("NoteSyncMtime|{\"code\":200}");
  assert.equal(h.wsManager.lastReceiveAt, h.getNow());

  // Incoming binary message updates lastReceiveAt
  h.advanceTime(10_000);
  firstSocket.triggerMessage(new Uint8Array([48, 48, 1, 2]).buffer);
  assert.equal(h.wsManager.lastReceiveAt, h.getNow());

  // Within stale window (20s <= 35s) -> keeps live socket
  h.advanceTime(20_000);
  assert.equal(h.wsManager.reconnectIfStale(35_000, "test-fresh"), false);
  await h.flushMicrotasks();
  assert.equal(h.createdSockets.length, 1);

  // Beyond stale window (40s total > 35s) -> force-reconnects even though readyState === OPEN
  h.advanceTime(20_000);
  assert.equal(h.wsManager.reconnectIfStale(35_000, "test-stale"), true);
  await h.flushMicrotasks();
  assert.equal(firstSocket.closedWith?.code, 1000);
  assert.equal(h.createdSockets.length, 2);

  h.eventManager.stop();
});

test("idle pause blocks wake reconnect before the timer fires, until explicit resume", async () => {
  const h = createHarness();
  const values = new Map([["lastSyncSuccessTime", h.getNow()], ["idlePauseDays", "1"]]);
  h.plugin.localStorageManager = {
    getMetadata: key => values.get(key),
    setMetadata: (key, value) => values.set(key, String(value)),
  };
  h.wsManager.refreshIdlePause();
  await h.wsManager.register();
  const first = h.createdSockets[0];
  first.triggerOpen();
  h.advanceTime(86400000);
  h.dispatchWindow("online");
  await h.flushMicrotasks();
  assert.equal(h.createdSockets.length, 1);
  assert.equal(h.wsManager.isRegister, false);
  assert.equal(values.get("idlePauseLocked"), "1");
  await h.wsManager.resume();
  assert.equal(h.createdSockets.length, 2);
  assert.equal(h.wsManager.isRegister, true);
  h.wsManager.clearIdleTimer();
  h.eventManager.stop();
});

test("idle timer closes a running connection after a full day, never before", async () => {
  const h = createHarness();
  const values = new Map([["lastSyncSuccessTime", h.getNow()], ["idlePauseDays", "1"]]);
  h.plugin.localStorageManager = {
    getMetadata: key => values.get(key),
    setMetadata: (key, value) => values.set(key, String(value)),
  };
  h.wsManager.refreshIdlePause();
  await h.wsManager.register();
  h.advanceTime(86400000 - 1);
  assert.equal(h.wsManager.checkIdlePause(), false);
  h.advanceTime(1);
  h.flushTimeouts();
  assert.equal(h.wsManager.isRegister, false);
  assert.equal(values.get("idlePauseLocked"), "1");
  h.eventManager.stop();
});

test("idle pause defers to active transfers and restarts the deadline on success or manual resume", async () => {
  const h = createHarness();
  const day = 86400000;
  const last = h.getNow();
  const values = new Map([["lastSyncSuccessTime", last], ["idlePauseDays", "3"]]);
  h.plugin.localStorageManager = {
    getMetadata: key => values.get(key),
    setMetadata: (key, value) => values.set(key, String(value)),
  };
  h.wsManager.refreshIdlePause();
  await h.wsManager.register();
  h.advanceTime(3 * day);
  h.plugin.syncState.pendingFileSendSnapshots.set("busy.bin", {});
  h.flushTimeouts();
  assert.equal(h.wsManager.isRegister, true);
  h.plugin.syncState.pendingFileSendSnapshots.clear();
  const success = h.getNow();
  values.set("lastSyncSuccessTime", success);
  h.wsManager.refreshIdlePause();
  h.advanceTime(3 * day - 1);
  assert.equal(h.wsManager.checkIdlePause(), false);
  h.advanceTime(1);
  assert.equal(h.wsManager.checkIdlePause(), true);
  await h.wsManager.resume();
  assert.equal(h.wsManager.isRegister, true);
  assert.equal(values.get("lastSyncSuccessTime"), success);
  h.advanceTime(3 * day - 1);
  assert.equal(h.wsManager.checkIdlePause(), false);
  h.advanceTime(1);
  assert.equal(h.wsManager.checkIdlePause(), true);
  assert.equal(h.wsManager.isRegister, false);
  h.eventManager.stop();
});
