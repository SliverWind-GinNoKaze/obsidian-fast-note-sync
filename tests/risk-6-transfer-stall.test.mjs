import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createHash, webcrypto } from "node:crypto";
import ts from "typescript";

const testDocument = { hidden: false };
const noop = () => {};
const sha = (bytes) => createHash("sha256").update(new Uint8Array(bytes)).digest("hex");
const tick = () => new Promise((resolve) => setImmediate(resolve));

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
// 1. WebSocketClient: waitForBufferDrain & SendBinary stall protection
// =========================================================================

function createWsClientHarness() {
  const WS_CONSTANTS = {
    CONNECTING: 0,
    OPEN: 1,
    CLOSING: 2,
    CLOSED: 3,
  };

  const reconnectTimers = [];
  const dumpLogs = [];
  const dumpErrors = [];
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

    constructor(bufferedAmount = 0) {
      this.readyState = WS_CONSTANTS.OPEN;
      this.bufferedAmount = bufferedAmount;
      this.sent = [];
      this.closeCalls = [];
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
    }

    send(payload) {
      this.sent.push(payload);
    }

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
        return { moment: () => ({ format: () => "2026-01-01 00:00:00.000" }) };
      }
      if (id === "../utils/helpers") {
        return {
          dump: (...a) => dumpLogs.push(a),
          dumpError: (...a) => dumpErrors.push(a),
          isWsUrl: (u) => typeof u === "string" && (u.startsWith("ws://") || u.startsWith("wss://")),
          showSyncNotice: noop,
        };
      }
      throw new Error(`Unexpected require in websocket_client: ${id}`);
    },
  });

  const plugin = {
    app: {
      vault: { getName: () => "TestVault" },
      loadLocalStorage: () => null,
      saveLocalStorage: noop,
    },
  };

  const closeEvents = [];
  const statusEvents = [];
  const client = new module.exports.WebSocketClient(plugin, {
    getWsUrl: () => "wss://sync.example.com/ws",
    onClose: (_c, code, reason) => closeEvents.push({ code, reason }),
  });
  client.addStatusListener((s) => statusEvents.push(s));

  return {
    client,
    FakeWebSocket,
    closeEvents,
    statusEvents,
    reconnectTimers,
    dumpErrors,
    cleanup() {
      for (const handle of activeTimeouts.values()) clearTimeout(handle);
      activeTimeouts.clear();
    },
  };
}

test("waitForBufferDrain times out and aborts SendMessage when bufferedAmount stays stuck above maxBufferSize", async () => {
  const h = createWsClientHarness();
  try {
    const ws = new h.FakeWebSocket(6 * 1024 * 1024); // 6MB > 5MB threshold
    h.client.ws = ws;
    h.client.isOpen = true;
    h.client.isAuth = true;
    h.client.isRegister = true;
    h.client.bufferDrainStallTimeoutMs = 60;

    let afterCalled = false;
    const sent = await h.client.SendMessage("FileUploadCheck", { path: "big.bin" }, undefined, () => {
      afterCalled = true;
    });

    assert.equal(sent, false, "SendMessage must abort and return false on stalled buffer");
    assert.equal(afterCalled, false, "after callback must not run when SendMessage aborts");
    assert.equal(ws.sent.length, 0, "ws.send must not be called on stalled socket");
    assert.equal(ws.closeCalls.length, 1, "stalled socket must be force-closed");
    assert.equal(h.client.ws, null, "client.ws must be cleared after force-close");
    assert.equal(h.client.isOpen, false, "client.isOpen must be reset to false");
    assert.equal(h.client.isAuth, false, "client.isAuth must be reset to false");
    assert.deepEqual(h.closeEvents, [{ code: 1006, reason: "BufferDrainStall" }]);
    assert.equal(h.reconnectTimers.length, 1, "reconnect timer must be scheduled when isRegister is true");
    assert.ok(h.dumpErrors.length >= 1, "stall must be logged");
  } finally {
    h.cleanup();
  }
});

test("waitForBufferDrain resets stall timer on progress and sends normally once drained", async () => {
  const h = createWsClientHarness();
  try {
    const ws = new h.FakeWebSocket(6 * 1024 * 1024);
    h.client.ws = ws;
    h.client.isOpen = true;
    h.client.isAuth = true;
    h.client.isRegister = true;
    h.client.bufferDrainStallTimeoutMs = 90;

    // Gradually drain below 5MB over ~120ms (> stallTimeoutMs=90ms total, but <90ms between drops)
    const steps = [5.8 * 1024 * 1024, 5.5 * 1024 * 1024, 5.2 * 1024 * 1024, 4.5 * 1024 * 1024];
    let idx = 0;
    const drainInterval = setInterval(() => {
      if (idx < steps.length) {
        ws.bufferedAmount = steps[idx++];
      } else {
        clearInterval(drainInterval);
      }
    }, 30);

    let afterCalled = false;
    const sent = await h.client.SendMessage("FileUploadCheck", { path: "ok.bin" }, undefined, () => {
      afterCalled = true;
    });
    clearInterval(drainInterval);

    assert.equal(sent, true, "SendMessage must succeed when bufferedAmount makes drain progress");
    assert.equal(afterCalled, true);
    assert.equal(ws.sent.length, 1);
    assert.equal(ws.closeCalls.length, 0, "socket must NOT be closed while draining");
    assert.equal(h.closeEvents.length, 0);
    assert.equal(h.reconnectTimers.length, 0);
  } finally {
    h.cleanup();
  }
});

test("SendBinary aborts with 'closed' and unblocks queued binary writes when socket buffer stalls", async () => {
  const h = createWsClientHarness();
  try {
    const ws = new h.FakeWebSocket(1024 * 1024); // 1MB > initial 256KB lane budget
    h.client.ws = ws;
    h.client.isOpen = true;
    h.client.isAuth = true;
    h.client.isRegister = true;
    h.client.bufferDrainStallTimeoutMs = 60;

    const payload = new Uint8Array([1, 2, 3, 4]);
    const [res1, res2] = await Promise.all([
      h.client.SendBinary(payload, "00"),
      h.client.SendBinary(payload, "00"),
    ]);

    assert.equal(res1, "closed");
    assert.equal(res2, "closed");
    assert.equal(ws.sent.length, 0);
    assert.equal(ws.closeCalls.length, 1);
    assert.equal(h.client.ws, null);
    assert.deepEqual(h.closeEvents, [{ code: 1006, reason: "BinaryBufferDrainStall" }]);
    assert.equal(h.reconnectTimers.length, 1);
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// 2. operator_file.ts: Live (non-batch) file download stall watchdog
// =========================================================================

function createOperatorFileHarness() {
  let fakeNow = 1_700_000_000_000;
  let nextIntervalId = 1;
  const intervals = new Map();
  let setIntervalCalls = 0;
  let clearIntervalCalls = 0;
  const logs = [];
  const errors = [];

  class FakeDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(fakeNow);
      else super(...args);
    }
    static now() {
      return fakeNow;
    }
  }

  const windowObj = {
    setTimeout: noop,
    clearTimeout: noop,
    setInterval(fn, ms) {
      setIntervalCalls++;
      const id = nextIntervalId++;
      intervals.set(id, { id, fn, ms });
      return id;
    },
    clearInterval(id) {
      clearIntervalCalls++;
      intervals.delete(id);
    },
  };

  const downloadWindowExports = {};
  runInNewContext(transpile("lib/sync/download_window.ts"), {
    exports: downloadWindowExports,
    setTimeout,
    crypto: webcrypto,
    TextEncoder,
    TextDecoder,
    performance,
    Blob,
    Uint8Array,
    ArrayBuffer,
    DataView,
    window: windowObj,
    document: testDocument, activeDocument: testDocument,
    require: () => ({}),
  });

  const operatorFileExports = {};
  runInNewContext(transpile("lib/sync/operator_file.ts"), {
    exports: operatorFileExports,
    Date: FakeDate,
    setTimeout,
    crypto: webcrypto,
    TextEncoder,
    TextDecoder,
    performance,
    Blob,
    Uint8Array,
    ArrayBuffer,
    DataView,
    window: windowObj,
    document: testDocument, activeDocument: testDocument,
    require: () => ({
      ...downloadWindowExports,
      normalizePath: (s) => s,
      dump: noop,
      dumpError: (...a) => errors.push(a),
      sleep: async () => {},
      getPluginDir: () => "plugin",
      isPathExcluded: () => false,
      isLargeBinarySyncRisk: () => false,
      Platform: { isMobile: false },
      TFile: class {},
      checkAndNotifyCaseConflict: () => false,
      ensureParentFolder: noop,
      fullContentDigest: noop, COMPLETE_SAMPLE_LIMIT: 15 * 1024 * 1024,
      hashArrayBuffer: sha,
      SyncLogManager: {
        getInstance: () => ({
          addOrUpdateLog: (entry) => logs.push(entry),
          addLog: (...args) => logs.push(args),
        }),
      },
    }),
  });

  const disk = new Map();
  const base = "plugin/temp-chunks";
  const rmdirCalls = [];
  const adapter = {
    list: async () => ({ folders: [...disk.keys()].filter((k) => disk.get(k) === null && k !== base) }),
    exists: async (k) => disk.has(k),
    mkdir: async (k) => disk.set(k, null),
    stat: async (k) => (disk.has(k) && disk.get(k) ? { size: disk.get(k).byteLength } : null),
    readBinary: async (k) => disk.get(k).slice(0),
    writeBinary: async (k, b) => disk.set(k, b.slice(0)),
    rmdir: async (k) => {
      rmdirCalls.push(k);
      for (const key of disk.keys()) {
        if (key === k || key.startsWith(k + "/")) disk.delete(key);
      }
    },
    rename: async (a, b) => {
      for (const [k, v] of [...disk]) {
        if (k === a || k.startsWith(a + "/")) {
          disk.delete(k);
          disk.set(b + k.slice(a.length), v);
        }
      }
    },
  };

  const releasedSlots = [];
  const writes = [];
  const plugin = {
    isSyncing: false,
    settings: { privateChunks: false, syncEnabled: true, vault: "v" },
    app: {
      vault: {
        adapter,
        getFileByPath: () => null,
        createBinary: async (_p, b) => writes.push(b),
      },
    },
    fileDownloadSessions: new Map(),
    syncState: {
      activeSyncContext: null,
      pendingNoteSendSnapshots: new Map(),
      pendingFileSendSnapshots: new Map(),
    },
    websocket: {
      isConnected: () => true,
      SendMessage: async () => true,
      requestChunk: () => true,
    },
    progressTracker: { touchActivity: noop },
    lockManager: { withLock: (_k, fn) => fn() },
    concurrencyLimiter: {
      waitForDownload: async () => true,
      releaseSlot: (k) => releasedSlots.push(k),
    },
    addIgnoredFile: noop,
    removeIgnoredFile: noop,
    fileHashManager: { setFileHash: noop },
    lastSyncMtime: new Map(),
    pendingUploadHashes: new Map(),
    pendingFileDeleteAcks: new Set(),
    localStorageManager: { savePending: noop },
    fileSyncTasks: { failed: 0 },
    recordSyncCompleted: noop,
    totalFilesToDownload: 0,
    downloadedFilesCount: 0,
    downloadedChunksCount: 0,
    totalChunksToDownload: 0,
  };

  function advanceMs(ms) {
    fakeNow += ms;
  }

  function fireAllIntervals() {
    for (const entry of [...intervals.values()]) {
      entry.fn();
    }
  }

  return {
    api: operatorFileExports,
    plugin,
    disk,
    writes,
    logs,
    errors,
    rmdirCalls,
    releasedSlots,
    intervals,
    get setIntervalCalls() { return setIntervalCalls; },
    get clearIntervalCalls() { return clearIntervalCalls; },
    advanceMs,
    fireAllIntervals,
  };
}

test("live (non-batch) file download stall watchdog fails idle session, cleans temp dir & slot, and stops timer when empty", async () => {
  const h = createOperatorFileHarness();
  const path = "live-video.mp4";
  const sessionId = "1".repeat(36);
  const chunkSize = 1024;
  const totalChunks = 2;
  const part0 = Buffer.alloc(chunkSize, 0xab);

  // Trigger a live download (plugin.isSyncing === false, no activeSyncContext, no checkSyncCompletion)
  await h.api.receiveFileSyncUpdate(
    { path, pathHash: "ph-live", size: chunkSize * totalChunks, contentHash: "expected-hash" },
    h.plugin
  );
  assert.equal(h.plugin.fileDownloadSessions.size, 1);
  assert.equal(h.intervals.size, 1, "watchdog timer must start when download session is added");
  assert.equal([...h.intervals.values()][0].ms, 15000, "watchdog interval must be 15s");

  // Transition temp session to active chunk download session; watchdog must remain a single timer
  await h.api.receiveFileSyncChunkDownload(
    { path, sessionId, chunkSize, totalChunks, size: chunkSize * totalChunks, contentHash: "expected-hash" },
    h.plugin
  );
  assert.equal(h.plugin.fileDownloadSessions.size, 1);
  assert.equal(h.setIntervalCalls, 1, "watchdog must NOT register duplicate timers");

  // Receive chunk 0 at t + 60s -> activity refreshes lastActivityAt
  h.advanceMs(60_000);
  h.fireAllIntervals();
  assert.equal(h.plugin.fileDownloadSessions.size, 1, "active session under 120s must not be failed");

  const frame0 = Buffer.alloc(40 + part0.length);
  frame0.write(sessionId);
  frame0.writeUInt32BE(0, 36);
  part0.copy(frame0, 40);
  await h.api.handleFileChunkDownload(frame0.buffer, h.plugin);
  assert.equal(h.plugin.fileDownloadSessions.size, 1);
  assert.ok(h.disk.has(`plugin/temp-chunks/${sessionId}/0.bin`), "chunk 0 should be written to temp dir");

  // Advance 100s after chunk 0 (still under 120s idle threshold)
  h.advanceMs(100_000);
  h.fireAllIntervals();
  assert.equal(h.plugin.fileDownloadSessions.size, 1, "session idle for 100s must still survive");

  // 重复分片不会延长超时。 / A duplicate frame cannot keep this download alive.
  const count = h.plugin.downloadedChunksCount;
  await h.api.handleFileChunkDownload(frame0.buffer, h.plugin);
  assert.equal(h.plugin.downloadedChunksCount, count);

  // Advance another 30s (total 130s idle > 120s) -> watchdog sweeps and cleans up
  h.advanceMs(30_000);
  h.fireAllIntervals();
  await tick();
  await tick();

  assert.equal(h.plugin.fileDownloadSessions.size, 0, "stalled live download session must be removed");
  assert.equal(h.intervals.size, 0, "watchdog timer must automatically stop once sessions empty");
  assert.equal(h.clearIntervalCalls, 1, "window.clearInterval must be called when sessions empty");
  assert.ok(
    h.releasedSlots.includes(`download_${path}`),
    "concurrencyLimiter slot must be released for stalled live download"
  );
  assert.ok(
    h.rmdirCalls.includes(`plugin/temp-chunks/${sessionId}`),
    "temp chunk directory must be removed for stalled live download"
  );
  assert.equal(h.plugin.fileSyncTasks.failed, 0, "live failures do not belong to an inventory round");
  assert.ok(
    h.logs.some((entry) => entry && entry.status === "error" && String(entry.message).includes("stalled")),
    "stall error must be recorded in SyncLogManager"
  );
});

test("watchdog stops cleanly on resetFileDownloadSessions, abortAllFileOperations, and normal completion", async () => {
  const h = createOperatorFileHarness();

  // 1. resetFileDownloadSessions clears timer
  await h.api.receiveFileSyncUpdate({ path: "a.bin", pathHash: "h1", size: 1024, contentHash: "c1" }, h.plugin);
  assert.equal(h.intervals.size, 1);
  h.api.resetFileDownloadSessions(h.plugin, false);
  assert.equal(h.intervals.size, 0, "resetFileDownloadSessions must clear watchdog timer");

  // 2. Normal completion clears timer
  const part = Buffer.from("hello-live-download");
  const digest = sha(part);
  const sessionId = "2".repeat(36);
  await h.api.receiveFileSyncUpdate({ path: "b.bin", pathHash: "h2", size: part.length, contentHash: digest }, h.plugin);
  assert.equal(h.intervals.size, 1);
  await h.api.receiveFileSyncChunkDownload(
    { path: "b.bin", sessionId, chunkSize: part.length, totalChunks: 1, size: part.length, contentHash: digest },
    h.plugin
  );
  const frame = Buffer.alloc(40 + part.length);
  frame.write(sessionId);
  frame.writeUInt32BE(0, 36);
  part.copy(frame, 40);
  await h.api.handleFileChunkDownload(frame.buffer, h.plugin);
  assert.equal(h.plugin.fileDownloadSessions.size, 0);
  assert.equal(h.intervals.size, 0, "watchdog timer must stop immediately on normal download completion");
  assert.equal(h.writes.length, 1);

  // 3. abortAllFileOperations clears timer
  await h.api.receiveFileSyncUpdate({ path: "c.bin", pathHash: "h3", size: 1024, contentHash: "c3" }, h.plugin);
  assert.equal(h.intervals.size, 1);
  h.api.abortAllFileOperations();
  assert.equal(h.intervals.size, 0, "abortAllFileOperations must clear watchdog timer");
  h.api.resetFileOperations();
});
