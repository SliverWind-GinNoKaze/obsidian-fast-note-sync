// Targeted unit tests for Client Wave 1 (PR #314, #291+88818f9, #316 vNext layered,
// #286+watchRename guard, 147d413+#285 paged fallback/stalled auto-restart, #326 vNext 1-RTT
// empty-note auto-fill + legacy probe, #324, #329, #341, #331, and 5-locale i18n parity).
// Run with: node --test tests/upstream-wave1.test.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { proto } from "../src/pb/v1/sync.js";
import { vnextProtocol } from "./vnext-protocol-loader.mjs";

const noop = () => {};

function nodeSha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

function normalizePath(p) {
  return String(p || "")
    .replace(/\\/g, "/")
    .replace(/\u00a0|\u202f/g, " ")
    .normalize("NFC")
    .replace(/\/+/g, "/")
    .replace(/^\/+|\/+$/g, "");
}

function transpile(relPath) {
  const src = readFileSync(new URL("../src/" + relPath, import.meta.url), "utf8");
  return ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: relPath,
  }).outputText;
}

class FakeTFile {
  constructor(path, content = "", mtime = 1000, ctime = 900) {
    this.path = normalizePath(path);
    this.name = this.path.split("/").pop() || "";
    this.extension = this.name.includes(".") ? this.name.split(".").pop() : "";
    this.content = content;
    const size = typeof content === "string"
      ? Buffer.byteLength(content, "utf8")
      : (content instanceof Uint8Array ? content.byteLength : content.byteLength);
    this.stat = { mtime, ctime, size };
  }
}

class FakeTFolder {
  constructor(path, children = []) {
    this.path = normalizePath(path);
    this.children = children;
  }
}

function loadTs(relPath, requireStub, extraGlobals = {}) {
  const module = { exports: {} };
  runInNewContext(
    transpile(relPath),
    {
      module,
      exports: module.exports,
      require: requireStub,
      console,
      Number,
      String,
      Boolean,
      Object,
      Array,
      JSON,
      Date,
      Map,
      Set,
      WeakMap,
      WeakSet,
      Promise,
      Error,
      TypeError,
      RegExp,
      URLSearchParams,
      AbortController,
      Uint8Array,
      ArrayBuffer,
      TextEncoder,
      TextDecoder,
      Math,
      window: { setTimeout, clearTimeout, setInterval, clearInterval },
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      ...extraGlobals,
    },
    { filename: relPath },
  );
  return module.exports;
}

const wsAction = loadTs("lib/sync/websocket_action.ts", () => ({}));
const { SyncState } = loadTs("lib/sync/sync_state.ts", (id) => {
  if (id === "obsidian") return { normalizePath };
  if (id === "./vnext_protocol") return vnextProtocol;
  return {};
});
const { SyncProgressTracker } = loadTs("lib/sync/sync_progress_tracker.ts", (id) => {
  if (id === "../utils/helpers") return { dump: noop };
  if (id === "../../i18n/lang") return { $: (k) => k };
  return {};
});

function createLogRecorder() {
  const logs = [];
  const resolved = [];
  return {
    logs,
    resolved,
    SyncLogManager: {
      getInstance: () => ({
        addLog: (...args) => logs.push(args),
        addOrUpdateLog: (entry) => logs.push(entry),
        logSentMessage: noop,
        logReceivedMessage: noop,
        resolveFailures: (...args) => resolved.push(args),
      }),
    },
  };
}

// ─── 1. PR #314: Inbound attachment handlers skip .md/.MD paths ──────────────
test("Wave1 #314: inbound attachment handlers skip .md/.MD paths and account page completion", async () => {
  const rec = createLogRecorder();
  const guardMod = loadTs("lib/sync/remote_path_guard.ts", (id) => {
    if (id === "obsidian") return { TFolder: FakeTFolder, normalizePath };
    if (id === "../../i18n/lang") return { $: (k) => k };
    if (id === "./sync_log_manager") return { SyncLogManager: rec.SyncLogManager };
    return {};
  });
  const opFile = loadTs("lib/sync/operator_file.ts", (id) => {
    if (id === "obsidian") return { TFile: FakeTFile, TAbstractFile: Object, normalizePath, Platform: { isMobile: false } };
    if (id === "./remote_path_guard") return guardMod;
    if (id === "./download_window") return { DownloadWindow: class {}, PrivateChunks: class {}, cacheLife: 60000, cacheName: /^c-(\d+)$/, resumeDirectory: () => "" };
    if (id === "../utils/helpers") return {
      dump: noop, dumpError: noop, sleep: async () => {}, isPathExcluded: () => false,
      hashContent: (s) => "h:" + s, getPluginDir: () => ".obsidian/plugins/fast-note-sync-rev",
      vaultDelete: async (v, f) => v.delete(f),
      trashVaultItem: async (app, f) => app.fileManager.trashFile(f),
      isLargeBinarySyncRisk: () => false, describeBinarySyncLimit: () => "100MB",
      showSyncNotice: noop, checkAndNotifyCaseConflict: () => false, logMemorySnapshot: noop,
      ensureParentFolder: async () => {}, generateClientOpId: () => "op-1",
    };
    if (id === "../storage/file_cloud_preview") return { FileCloudPreview: { isRestrictedType: () => false } };
    if (id === "./sync_log_manager") return { SyncLogManager: rec.SyncLogManager };
    if (id === "../api/http_api_service") return { HttpApiService: class {} };
    if (id === "./vnext_protocol") return vnextProtocol;
    if (id === "../../i18n/lang") return { $: (k) => k };
    return {};
  });

  const note = new FakeTFile("Notes/daily.md", "keep me");
  const noteUpper = new FakeTFile("Notes/UPPER.MD", "keep upper");
  const files = new Map([[note.path, note], [noteUpper.path, noteUpper]]);
  const trashed = [];
  const renamed = [];
  const completed = [];
  const chunkCancels = [];
  const releasedSlots = [];
  const syncState = new SyncState();
  syncState.activeSyncContext = "ctx-314";

  const plugin = {
    settings: { syncEnabled: true, vault: "v1", cloudPreviewEnabled: false, readonlySyncEnabled: false },
    syncState,
    app: {
      vault: {
        getFileByPath: (p) => files.get(p) ?? null,
        rename: async (f, np) => renamed.push([f.path, np]),
        adapter: {},
      },
      fileManager: { trashFile: async (f) => trashed.push(f.path) },
    },
    lockManager: { withLock: async (_p, fn) => fn() },
    concurrencyLimiter: {
      waitForDownload: async () => true,
      waitForSlot: async () => true,
      releaseSlot: (k) => releasedSlots.push(k),
    },
    fileDownloadSessions: new Map(),
    fileHashManager: { removeFileHash: noop, getPathHash: () => "base" },
    pendingUploadHashes: new Map(),
    lastSyncMtime: new Map(),
    lastSyncPathDeleted: new Set(),
    lastSyncPathRenamed: new Set(),
    fileSyncTasks: { failed: 0, completed: 0 },
    totalChunksToUpload: 0,
    websocket: { requestChunk: (sid, idx) => chunkCancels.push([sid, idx]), SendMessage: async () => true },
    addIgnoredFile: noop,
    removeIgnoredFile: noop,
    recordSyncCompleted: (type, pageIndex, ctx) => completed.push({ type, pageIndex, ctx }),
  };

  await opFile.receiveFileSyncUpdate({ path: "Notes/daily.md", size: 10, pageIndex: 0, context: "ctx-314" }, plugin);
  await opFile.receiveFileSyncDelete({ path: "Notes/UPPER.MD", pageIndex: 1, context: "ctx-314" }, plugin);
  await opFile.receiveFileSyncMtime({ path: "Notes/daily.md", mtime: 2000, ctime: 900, pageIndex: 2, context: "ctx-314" }, plugin);
  await opFile.receiveFileSyncRename({ oldPath: "Notes/daily.md", path: "Assets/pic.png", pageIndex: 3, context: "ctx-314" }, plugin);
  await opFile.receiveFileSyncRename({ oldPath: "Assets/pic.png", path: "Notes/target.MD", pageIndex: 4, context: "ctx-314" }, plugin);
  await opFile.receiveFileUpload({ path: "Notes/daily.md", sessionId: "s".repeat(36), chunkSize: 1024, pageIndex: 5, context: "ctx-314" }, plugin);
  await opFile.receiveFileSyncChunkDownload({
    path: "Notes/daily.md",
    sessionId: "a".repeat(36),
    chunkSize: 65536,
    size: 65536,
    totalChunks: 1,
    window: true,
  }, plugin);

  assert.deepEqual(trashed, [], "no note trashed by inbound attachment messages");
  assert.deepEqual(renamed, [], "no note renamed by inbound attachment messages");
  assert.equal(completed.length, 6, "all 6 paged inbound attachment messages accounted");
  assert.deepEqual(chunkCancels, [["a".repeat(36), -1]], "windowed chunk download for .md cancelled immediately");
  const actions = rec.logs.map((l) => l[1]);
  assert(actions.includes("FileUpdateNotePathSkipped"));
  assert(actions.includes("FileDeleteNotePathSkipped"));
  assert(actions.includes("FileMtimeNotePathSkipped"));
  assert(actions.includes("FileRenameNotePathSkipped"));
  assert(actions.includes("FileUploadNotePathSkipped"));
  assert(actions.includes("FileChunkDownloadNotePathSkipped"));
});

// ─── 2. PR #291 (9037a37 + 88818f9): Path alias guard with canonical iOS NFD/NBSP support ───
test("Wave1 #291+88818f9: blockAliasedRemoteMutation allows NFD/NBSP canonical equivalents and blocks real aliases & nested folder aliases", () => {
  const rec = createLogRecorder();
  const guard = loadTs("lib/sync/remote_path_guard.ts", (id) => {
    if (id === "obsidian") return { TFolder: FakeTFolder, normalizePath };
    if (id === "../../i18n/lang") return { $: (k) => k };
    if (id === "./sync_log_manager") return { SyncLogManager: rec.SyncLogManager };
    return {};
  });

  const nfcPath = "notes/ガイド.md";
  const nfdPath = nfcPath.normalize("NFD");
  const nbspPath = "notes/A\u00a0B.md";
  const normalSpace = "notes/A B.md";

  const makePlugin = (realPaths) => ({
    settings: { vault: "v1" },
    app: { vault: { adapter: { getRealPath: (p) => realPaths.get(p) ?? p } } },
  });

  // iOS NFD spelling on disk matches canonical NFC path -> ALLOWED (88818f9)
  const nfcFile = new FakeTFile(nfcPath);
  assert.equal(
    guard.blockAliasedRemoteMutation(makePlugin(new Map([[nfcPath, nfdPath]])), nfcFile, nfdPath, "NoteDelete"),
    false,
  );
  // NBSP spelling matches ASCII space canonical path -> ALLOWED (88818f9)
  const spaceFile = new FakeTFile(normalSpace);
  assert.equal(
    guard.blockAliasedRemoteMutation(makePlugin(new Map([[normalSpace, nbspPath]])), spaceFile, nbspPath, "NoteDelete"),
    false,
  );
  assert.equal(rec.logs.length, 0);

  // Real symlink / case alias pointing elsewhere -> BLOCKED
  assert.equal(
    guard.blockAliasedRemoteMutation(
      makePlugin(new Map([[nfcPath, "elsewhere/real.md"]])),
      nfcFile,
      nfcPath,
      "NoteDelete",
    ),
    true,
  );
  assert.equal(rec.logs[0][1], "NoteDeletePathAliasBlocked");
  assert.equal(rec.logs[0][2], "ui.log.path_alias_blocked");

  // Nested aliased descendant inside TFolder -> BLOCKED
  const child = new FakeTFile("dir/sub/link.png");
  const sub = new FakeTFolder("dir/sub", [child]);
  const root = new FakeTFolder("dir", [sub]);
  assert.equal(
    guard.blockAliasedRemoteMutation(
      makePlugin(new Map([["dir/sub/link.png", "outside/secret.png"]])),
      root,
      "dir",
      "FolderDelete",
    ),
    true,
  );
  assert.equal(rec.logs[1][1], "FolderDeletePathAliasBlocked");
});

// ─── 3. PR #316 (Altered vNext layered): ResourceHeads + HTTP fail-closed variant delete guard ───
test("Wave1 #316: vNext ResourceHeads variant delete preserves alive, deletes absent/deleted, and fails closed on timeout", async () => {
  const rec = createLogRecorder();
  const nfc = "資料/ガイド.pdf";
  const nfd = nfc.normalize("NFD");

  const guardMod = loadTs("lib/sync/remote_path_guard.ts", (id) => {
    if (id === "obsidian") return { TFolder: FakeTFolder, normalizePath };
    if (id === "../../i18n/lang") return { $: (k) => k };
    if (id === "./sync_log_manager") return { SyncLogManager: rec.SyncLogManager };
    return {};
  });

  let nextHeadsResult = new Map();
  const hydrateCalls = [];
  const opFile = loadTs("lib/sync/operator_file.ts", (id) => {
    if (id === "obsidian") return { TFile: FakeTFile, TAbstractFile: Object, normalizePath, Platform: { isMobile: false } };
    if (id === "./remote_path_guard") return guardMod;
    if (id === "./download_window") return { DownloadWindow: class {}, PrivateChunks: class {}, cacheLife: 60000, cacheName: /^c-(\d+)$/, resumeDirectory: () => "" };
    if (id === "../utils/helpers") return {
      dump: noop, dumpError: noop, sleep: async () => {}, isPathExcluded: () => false,
      hashContent: (s) => "h:" + s, getPluginDir: () => ".obsidian/plugins/fast-note-sync-rev",
      vaultDelete: async (v, f) => v.delete(f),
      trashVaultItem: async (app, f) => app.fileManager.trashFile(f),
      isLargeBinarySyncRisk: () => false, describeBinarySyncLimit: () => "100MB",
      showSyncNotice: noop, checkAndNotifyCaseConflict: () => false, logMemorySnapshot: noop,
      ensureParentFolder: async () => {}, generateClientOpId: () => "op-1",
      COMPLETE_SAMPLE_LIMIT: 1024 * 1024, hashFileAsync: async () => "base", hashFileWithSize: async () => ({ hash: "base", size: 9 }),
    };
    if (id === "../storage/file_cloud_preview") return { FileCloudPreview: { isRestrictedType: () => false } };
    if (id === "./sync_log_manager") return { SyncLogManager: rec.SyncLogManager };
    if (id === "../api/http_api_service") return { HttpApiService: class {} };
    if (id === "./vnext_protocol") return {
      ...vnextProtocol,
      supportsResourceHeads: () => true,
      hydrateResourceHeads: async (_p, kind, paths, timeoutMs) => {
        hydrateCalls.push({ kind, paths, timeoutMs });
        return nextHeadsResult;
      },
    };
    if (id === "../../i18n/lang") return { $: (k) => k };
    return {};
  });

  const makePlugin = () => {
    const file = new FakeTFile(nfc, "pdf-bytes");
    const files = new Map([[nfc, file]]);
    const trashed = [];
    const retried = [];
    let isLocked = false;
    let lockedDuringHydrate = false;
    const syncState = new SyncState();
    const meta = new Map([["lastFileSyncTime", 100]]);
    return {
      trashed,
      retried,
      get lockedDuringHydrate() { return lockedDuringHydrate; },
      plugin: {
        settings: { syncEnabled: true, vault: "v1", cloudPreviewEnabled: false },
        syncState,
        app: {
          vault: {
            getFileByPath: (p) => files.get(p) ?? null,
            adapter: { stat: async () => ({ type: "file", mtime: 1000, size: 9 }) },
          },
          fileManager: { trashFile: async (f) => { trashed.push(f.path); files.delete(f.path); } },
        },
        lockManager: {
          withLock: async (_p, fn) => {
            isLocked = true;
            try { return await fn(); } finally { isLocked = false; }
          },
        },
        fileDownloadSessions: new Map(),
        fileHashManager: { removeFileHash: noop, getPathHash: () => "base", requiresVerification: () => false },
        localStorageManager: { getMetadata: (k) => meta.get(k) ?? 0, setMetadata: (k, v) => meta.set(k, v) },
        lastSyncMtime: new Map([[nfc, 1000]]),
        lastSyncPathDeleted: new Set(),
        fileSyncTasks: { failed: 0, completed: 0 },
        smartSync: { retryTransfer: (p) => retried.push(p), ackStructural: noop },
        addIgnoredFile: noop,
        removeIgnoredFile: noop,
        recordSyncCompleted: noop,
        get isLocked() { return isLocked; },
      },
    };
  };

  // Case A: canonical exists && !deleted -> KEEP local file, advance live lastFileSyncTime, zero failure
  nextHeadsResult = new Map([[nfc, { path: nfc, exists: true, deleted: false, revision: "rev:1" }]]);
  let fx = makePlugin();
  await opFile.receiveFileSyncDelete({ path: nfd, lastTime: 500 }, fx.plugin);
  assert.deepEqual(fx.trashed, [], "alive canonical preserves local file");
  assert.equal(fx.plugin.fileSyncTasks.failed, 0);
  assert.equal(fx.plugin.localStorageManager.getMetadata("lastFileSyncTime"), 500);
  assert.deepEqual([...hydrateCalls[0].paths], [nfc, nfd], "queries both canonical NFC and NFD variant");

  // Case B: empty Map (timeout / disconnected) -> FAIL-CLOSED preserve + mark retry/failed + do NOT advance watermark
  nextHeadsResult = new Map();
  fx = makePlugin();
  await opFile.receiveFileSyncDelete({ path: nfd, lastTime: 600 }, fx.plugin);
  assert.deepEqual(fx.trashed, [], "fail-closed on timeout preserves local file");
  assert.equal(fx.plugin.fileSyncTasks.failed, 1);
  assert.deepEqual(fx.retried, [nfc]);
  assert.equal(fx.plugin.localStorageManager.getMetadata("lastFileSyncTime"), 100, "watermark not advanced on fail-closed");

  // Case C: explicit deleted=true -> ALLOW delete via trashFile
  nextHeadsResult = new Map([[nfc, { path: nfc, exists: false, deleted: true, revision: "deleted:700" }]]);
  fx = makePlugin();
  await opFile.receiveFileSyncDelete({ path: nfd, lastTime: 700 }, fx.plugin);
  assert.deepEqual(fx.trashed, [nfc], "confirmed deleted canonical allows trashing local file");
  assert.equal(fx.plugin.fileSyncTasks.failed, 0);
});

test("Wave1 #316: legacy HTTP fallback distinguishes action==='delete', 315 restricted, 401/5xx/timeout (fail-closed)", async () => {
  const rec = createLogRecorder();
  const nfc = "資料/ガイド.pdf";
  const nfd = nfc.normalize("NFD");

  const guardMod = loadTs("lib/sync/remote_path_guard.ts", (id) => {
    if (id === "obsidian") return { TFolder: FakeTFolder, normalizePath };
    if (id === "../../i18n/lang") return { $: (k) => k };
    if (id === "./sync_log_manager") return { SyncLogManager: rec.SyncLogManager };
    return {};
  });
  const opFile = loadTs("lib/sync/operator_file.ts", (id) => {
    if (id === "obsidian") return { TFile: FakeTFile, TAbstractFile: Object, normalizePath, Platform: { isMobile: false } };
    if (id === "./remote_path_guard") return guardMod;
    if (id === "./download_window") return { DownloadWindow: class {}, PrivateChunks: class {}, cacheLife: 60000, cacheName: /^c-(\d+)$/, resumeDirectory: () => "" };
    if (id === "../utils/helpers") return {
      dump: noop, dumpError: noop, sleep: async () => {}, isPathExcluded: () => false,
      hashContent: (s) => "h:" + s, getPluginDir: () => ".obsidian/plugins/fast-note-sync-rev",
      vaultDelete: async (v, f) => v.delete(f),
      trashVaultItem: async (app, f) => app.fileManager.trashFile(f),
      isLargeBinarySyncRisk: () => false, describeBinarySyncLimit: () => "100MB",
      showSyncNotice: noop, checkAndNotifyCaseConflict: () => false, logMemorySnapshot: noop,
      ensureParentFolder: async () => {}, generateClientOpId: () => "op-1",
      COMPLETE_SAMPLE_LIMIT: 1024 * 1024, hashFileAsync: async () => "base", hashFileWithSize: async () => ({ hash: "base", size: 9 }),
    };
    if (id === "../storage/file_cloud_preview") return { FileCloudPreview: { isRestrictedType: () => false } };
    if (id === "./sync_log_manager") return { SyncLogManager: rec.SyncLogManager };
    if (id === "../api/http_api_service") return { HttpApiService: class {} };
    if (id === "./vnext_protocol") return { ...vnextProtocol, supportsResourceHeads: () => false };
    if (id === "../../i18n/lang") return { $: (k) => k };
    return {};
  });

  async function runHttpCase(getFileInfoImpl) {
    const file = new FakeTFile(nfc, "pdf-bytes");
    const files = new Map([[nfc, file]]);
    const trashed = [];
    const retried = [];
    const syncState = new SyncState();
    const plugin = {
      settings: { syncEnabled: true, vault: "v1", cloudPreviewEnabled: false },
      syncState,
      api: { getFileInfo: getFileInfoImpl },
      app: {
        vault: {
          getFileByPath: (p) => files.get(p) ?? null,
          adapter: { stat: async () => ({ type: "file", mtime: 1000, size: 9 }) },
        },
        fileManager: { trashFile: async (f) => { trashed.push(f.path); files.delete(f.path); } },
      },
      lockManager: { withLock: async (_p, fn) => fn() },
      fileDownloadSessions: new Map(),
      fileHashManager: { removeFileHash: noop, getPathHash: () => "base", requiresVerification: () => false },
      localStorageManager: { getMetadata: () => 100, setMetadata: noop },
      lastSyncMtime: new Map([[nfc, 1000]]),
      lastSyncPathDeleted: new Set(),
      fileSyncTasks: { failed: 0, completed: 0 },
      smartSync: { retryTransfer: (p) => retried.push(p), ackStructural: noop },
      addIgnoredFile: noop,
      removeIgnoredFile: noop,
      recordSyncCompleted: noop,
    };
    await opFile.receiveFileSyncDelete({ path: nfd, lastTime: 200 }, plugin);
    return { trashed, retried, failed: plugin.fileSyncTasks.failed };
  }

  // Alive record (action !== "delete", !isRecycle) -> keep
  let res = await runHttpCase(async () => ({ path: nfc, isRecycle: false, action: "modify" }));
  assert.deepEqual(res.trashed, []);
  assert.equal(res.failed, 0);

  // Soft-deleted tombstone (code===1, action === "delete") -> allow delete
  res = await runHttpCase(async () => ({ path: nfc, isRecycle: false, action: "delete" }));
  assert.deepEqual(res.trashed, [nfc]);
  assert.equal(res.failed, 0);

  // Code 315 (WS-only token restricted) -> fail-closed preserve!
  res = await runHttpCase(async () => {
    const err = new Error("Scope restricted");
    err.status = 200;
    err.code = 315;
    throw err;
  });
  assert.deepEqual(res.trashed, [], "code 315 must NOT delete local file");
  assert.equal(res.failed, 1);
  assert.deepEqual(res.retried, [nfc]);

  // HTTP 500 -> fail-closed preserve!
  res = await runHttpCase(async () => {
    const err = new Error("Internal error");
    err.status = 500;
    throw err;
  });
  assert.deepEqual(res.trashed, [], "HTTP 500 must NOT delete local file");
  assert.equal(res.failed, 1);

  // HTTP 404 -> explicit not found -> allow delete
  res = await runHttpCase(async () => {
    const err = new Error("Not found");
    err.status = 404;
    throw err;
  });
  assert.deepEqual(res.trashed, [nfc]);
  assert.equal(res.failed, 0);

  // HTTP 200 + code 0 + details="record not found" (real 3.9.0/3.10.0 server response) -> allow delete
  res = await runHttpCase(async () => {
    const err = new Error("Request failed");
    err.status = 200;
    err.code = 0;
    err.details = "record not found";
    throw err;
  });
  assert.deepEqual(res.trashed, [nfc], "code 0 with string 'record not found' allows delete");
  assert.equal(res.failed, 0);

  // HTTP 200 + code 0 + details=["Record Not Found"] (array form) -> allow delete
  res = await runHttpCase(async () => {
    const err = new Error("Request failed");
    err.status = 200;
    err.code = 0;
    err.details = ["Record Not Found"];
    throw err;
  });
  assert.deepEqual(res.trashed, [nfc], "code 0 with array 'record not found' allows delete");
  assert.equal(res.failed, 0);

  // HTTP 200 + code 0 + generic DB error -> MUST stay fail-closed!
  res = await runHttpCase(async () => {
    const err = new Error("Request failed");
    err.status = 200;
    err.code = 0;
    err.details = "database is locked";
    throw err;
  });
  assert.deepEqual(res.trashed, [], "generic code 0 error MUST remain fail-closed");
  assert.equal(res.failed, 1);
  assert.deepEqual(res.retried, [nfc]);
});

// ─── 4. PR #286: trashVaultItem + .trash hard exclusion + watchRename oldPath echo guard ───
test("Wave1 #286: trashVaultItem prefers fileManager.trashFile, .trash is hard-excluded, and watchRename blocks trashed oldPath echo", async () => {
  const bypass = {
    nativeFetch: noop,
    vaultDelete: async (v, f) => v.delete(f),
    adapterRemove: async (a, p) => a.remove(p),
    dump: noop,
    dumpError: noop,
    setLogEnabled: noop,
    logLevel: "off",
  };
  const helpers = loadTs("lib/utils/helpers.ts", (id) => {
    if (id === "obsidian") return { setIcon: noop, Notice: class {}, normalizePath, TFolder: FakeTFolder, Platform: {}, App: class {}, PluginManifest: {} };
    if (id === "../../i18n/lang") return { $: (k) => k };
    if (id === "../sync/sync_log_manager") return { SyncLogManager: createLogRecorder().SyncLogManager };
    if (id === "../helpers_obsidian_bypass") return bypass;
    return {};
  });

  // 4a. trashVaultItem prefers app.fileManager.trashFile and falls back to vault.delete
  const calls = [];
  const f = new FakeTFile("a.md");
  await helpers.trashVaultItem(
    { fileManager: { trashFile: async (x) => calls.push(["trashFile", x.path]) }, vault: { delete: async (x) => calls.push(["delete", x.path]) } },
    f,
  );
  await helpers.trashVaultItem(
    { vault: { delete: async (x) => calls.push(["delete", x.path]) } },
    f,
  );
  assert.deepEqual(calls, [["trashFile", "a.md"], ["delete", "a.md"]]);

  // 4b. .trash hard-excluded even with explicit whitelist and whitelist mode
  const fakePlugin = {
    manifest: { id: "fast-note-sync-rev" },
    app: { vault: { configDir: ".obsidian" } },
    settings: {
      syncListMode: "whitelist",
      syncExcludeWhitelist: JSON.stringify([{ pattern: ".trash", caseSensitive: false }]),
      syncExcludeFolders: "",
      syncExcludeExtensions: "",
    },
  };
  assert.equal(helpers.isPathExcluded(".trash/deleted.md", fakePlugin), true);
  assert.equal(helpers.isFolderSyncPathExcluded(".trash", fakePlugin), true);
  assert.equal(helpers.configIsPathExcluded(".trash/deleted.md", fakePlugin), true);

  // 4c. EventManager.watchRename intercepts oldPath in ignoredFiles or lastSyncPathDeleted
  const renameEvents = [];
  const { EventManager } = loadTs("lib/utils/events_manager.ts", (id) => {
    if (id === "obsidian") return { TFile: FakeTFile, TFolder: FakeTFolder, normalizePath };
    if (id === "./helpers") return { dump: noop, isPathExcluded: () => false };
    if (id === "../sync/operator_note") return {
      noteModify: noop, noteDelete: noop, noteDeleteByPath: noop,
      noteRename: async (file, old) => renameEvents.push([old, file.path]),
    };
    if (id === "../sync/operator_file") return { fileModify: noop, fileDelete: noop, fileDeleteByPath: noop, fileRename: noop };
    if (id === "../sync/operator_folder") return { folderModify: noop, folderDelete: noop, folderDeleteByPath: noop, folderRename: noop };
    return {};
  });

  const ignored = new Set(["Notes/a.md"]);
  const deleted = new Set(["Notes/b.md"]);
  const evPlugin = {
    settings: { manualSyncEnabled: false, readonlySyncEnabled: false, syncUpdateDelay: 0 },
    websocket: { isAuth: true },
    syncState: { activeSyncContext: null },
    isSyncing: false,
    isIgnoredFile: (p) => ignored.has(normalizePath(p)),
    lastSyncPathRenamed: new Set(),
    lastSyncPathDeleted: deleted,
    registerEvent: noop,
    app: { vault: { on: noop } },
  };
  const em = new EventManager(evPlugin);
  // Echo from trashFile firing rename(Notes/a.md -> .trash/a.md) while ignoredFiles has oldPath
  em.watchRename(new FakeTFile(".trash/a.md"), "Notes/a.md");
  // Echo from trashFile firing rename(Notes/b.md -> .trash/b.md) while lastSyncPathDeleted has oldPath
  em.watchRename(new FakeTFile(".trash/b.md"), "Notes/b.md");
  // Normal user rename -> allowed
  em.watchRename(new FakeTFile("Notes/c2.md"), "Notes/c1.md");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(renameEvents, [["Notes/c1.md", "Notes/c2.md"]], "only legitimate user rename fires, trashFile echoes suppressed");
});

// ─── 5. 147d413 + PR #285: 0-byte protobuf SyncEnd decode + early restart on missing pages ───
test("Wave1 147d413+#285: 0-byte protobuf SyncEnd decodes to zero object and triggers bounded restart before final page", async () => {
  // 5a. Protobuf 0-byte SyncEnd decoding
  const pbMapper = loadTs("pb/protobuf_mapper.ts", (id) => {
    if (id === "./v1/sync" || id === "./v1/sync.js") return { proto };
    if (id === "../lib/sync/websocket_action") return wsAction;
    return {};
  });
  const wsRespBytes = proto.v1.WSResponse.encode(
    proto.v1.WSResponse.create({
      code: 200,
      status: true,
      vault: "v1",
      context: "ctx-zero",
      data: new Uint8Array(0),
    }),
  ).finish();
  const packetBytes = proto.v1.WSMessage.encode(
    proto.v1.WSMessage.create({
      type: wsAction.NoteSyncEnd,
      data: wsRespBytes,
    }),
  ).finish();
  const decoded = pbMapper.deReceivePacket(packetBytes);
  assert.deepEqual({ ...decoded.data }, {
    lastTime: 0,
    needUploadCount: 0,
    needModifyCount: 0,
    needSyncMtimeCount: 0,
    needDeleteCount: 0,
  });

  // 5b. Duplicate all-zero SyncEnd BEFORE final page triggers restartStalledSync without advancing watermark
  const rec = createLogRecorder();
  const scheduledTimers = [];
  const op = loadTs("lib/sync/operator.ts", (id) => {
    if (id === "obsidian") return { TFolder: FakeTFolder, TFile: FakeTFile, normalizePath };
    if (id === "./mirror") return { prepareMirror: async () => ({}) };
    if (id === "./operator_file") return {
      fileModify: noop, invalidateFileRevision: noop, receiveFileUpload: noop, receiveFileSyncUpdate: noop,
      receiveFileSyncDelete: noop, receiveFileSyncMtime: noop, receiveFileSyncChunkDownload: noop,
      receiveFileSyncEnd: noop, checkAndUploadAttachments: noop, receiveFileSyncRename: noop,
      receiveFileRenameAck: noop, receiveFileUploadAck: noop, receiveFileDeleteAck: noop,
      isPluginUnloading: false, resetFileDownloadSessions: noop, failStalledFileDownloadSessions: noop,
      clearUploadQueue: noop, releasePendingFileOpSlots: noop,
    };
    if (id === "../utils/helpers") return {
      dump: noop, dumpError: noop, isPathExcluded: () => false, isFolderSyncPathExcluded: () => false,
      configIsPathExcluded: () => false, isPathInConfigSyncDirs: () => false, getConfigSyncCustomDirs: () => [],
      generateUUID: () => "u-1", showSyncNotice: noop, yieldToMain: async () => {}, sleep: async () => {},
    };
    if (id === "./operator_config") return {
      configModify: noop, invalidateConfigRevision: noop, receiveConfigSyncModify: noop, receiveConfigUpload: noop,
      receiveConfigSyncMtime: noop, receiveConfigSyncDelete: noop, receiveConfigSyncEnd: noop,
      configAllPaths: async () => [], configShouldSyncFile: () => true, receiveConfigSyncClear: noop,
      receiveConfigModifyAck: noop, receiveConfigDeleteAck: noop, releasePendingConfigDeleteAckSlots: noop,
      hasPendingConfigUploadWait: () => false, hasRefusedConfigUpload: () => false, clearConfigUploadRefusals: noop,
      liveConfigWriteSlotPaths: () => new Set(), releaseRoundConfigWrites: noop,
    };
    if (id === "./operator_note") return {
      noteModify: noop, invalidateNoteRevision: noop, receiveNoteSyncModify: noop, receiveNoteUpload: noop,
      receiveNoteSyncMtime: noop, receiveNoteSyncDelete: noop, receiveNoteSyncEnd: noop, receiveNoteSyncRename: noop,
      receiveNoteModifyAck: noop, receiveNoteRenameAck: noop, receiveNoteDeleteAck: noop,
      releasePendingNoteOpSlots: noop, isPendingRenameConflictSource: () => false,
    };
    if (id === "./empty_note_probe") return { probeEmptyNoteInsteadOfUpload: () => false };
    if (id === "./vnext_protocol") return vnextProtocol;
    if (id === "./operator_folder") return {
      receiveFolderSyncModify: noop, receiveFolderSyncDelete: noop, receiveFolderSyncRename: noop,
      receiveFolderSyncEnd: noop, receiveFolderModifyAck: noop, receiveFolderRenameAck: noop,
      receiveFolderDeleteAck: noop, pendingFolderRenameAffects: () => false, pendingFolderDeleteAffects: () => false,
    };
    if (id === "../storage/file_cloud_preview") return { FileCloudPreview: {} };
    if (id === "./sync_log_manager") return { SyncLogManager: rec.SyncLogManager };
    if (id === "./websocket_action") return wsAction;
    if (id === "../../i18n/lang") return { $: (k) => k };
    if (id === "./sync_progress_tracker") return { SyncType: {} };
    if (id === "../../views/confirm-modal") return { ConfirmModal: class {} };
    return {};
  }, {
    window: {
      setTimeout: (fn, delay) => {
        scheduledTimers.push({ fn, delay });
        return scheduledTimers.length;
      },
      clearTimeout: noop,
      setInterval: () => 1,
      clearInterval: noop,
    },
  });

  const tracker = new SyncProgressTracker();
  tracker.reset(["note"]);
  tracker.setDownloadTotal("note", 10, 5);
  tracker.recordUploadComplete("note", 0);
  tracker.recordPageProgress("note", 0, 5, false); // final page NOT received!
  assert.equal(tracker.hasReceivedAllPages("note"), false);

  const syncState = new SyncState();
  syncState.activeSyncContext = "ctx-stall";
  syncState.receivedSyncEnds.add("note");
  syncState.pendingSyncEndTimestamps.note = 9999;

  const meta = new Map([["lastNoteSyncTime", 500], ["isInitSync", true]]);
  const statusUpdates = [];
  const pendingNotes = new Map([["local-edit.md", "hash-keep"]]);
  const plugin = {
    settings: { syncEnabled: true, vault: "v1" },
    syncState,
    noteSyncEnd: true,
    isSyncing: true,
    isSyncRequesting: false,
    syncTypeCompleteCount: 1,
    progressTracker: tracker,
    noteSyncTasks: { needUpload: 0, needModify: 10, needSyncMtime: 0, needDelete: 0, completed: 5, failed: 0 },
    fileSyncTasks: { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, completed: 0, failed: 0 },
    folderSyncTasks: { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, completed: 0, failed: 0 },
    configSyncTasks: { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, completed: 0, failed: 0 },
    pendingNoteModifies: pendingNotes,
    syncPageStateMap: new Map([["note:0", {}]]),
    fileDownloadSessions: new Map(),
    concurrencyLimiter: { activeKeys: new Set(), queue: [], releaseSlot: noop, clear: noop },
    localStorageManager: { getMetadata: (k) => meta.get(k) ?? 0, setMetadata: (k, v) => meta.set(k, v) },
    websocket: { isOpen: true, isAuth: true, oneWayPending: false },
    resetSyncTasks() { this.noteSyncTasks.completed = 0; },
    updateStatusBar: (text) => statusUpdates.push(text),
  };

  const noteEndHandler = op.receiveOperators.get(wsAction.NoteSyncEnd);
  await noteEndHandler(
    { context: "ctx-stall", lastTime: 0, needUploadCount: 0, needModifyCount: 0, needSyncMtimeCount: 0, needDeleteCount: 0 },
    plugin,
  );

  assert.equal(meta.get("lastNoteSyncTime"), 500, "watermark MUST NOT advance on fallback restart");
  assert.equal(pendingNotes.get("local-edit.md"), "hash-keep", "pending local edits preserved across stalled restart");
  assert.equal(plugin.isSyncing, false, "stalled round ended");
  assert.equal(syncState.activeSyncContext, null);
  assert.equal(statusUpdates.at(-1), "ui.status.stalled_restarting");
  assert(scheduledTimers.some((t) => t.delay === 5000), "5s restart timer scheduled");
  const summaryLog = rec.logs.find((l) => l && l.action === "SyncSummary");
  assert(summaryLog && JSON.parse(summaryLog.message).stalled === true, "stalled SyncSummary logged");

  // 5c. When allPagesReceived is true, duplicate all-zero SyncEnd is silently ignored (no restart)
  const trackerDone = new SyncProgressTracker();
  trackerDone.reset(["note"]);
  trackerDone.setDownloadTotal("note", 5, 5);
  trackerDone.recordUploadComplete("note", 0);
  trackerDone.recordPageProgress("note", 0, 5, true);
  assert.equal(trackerDone.hasReceivedAllPages("note"), true);
  syncState.activeSyncContext = "ctx-done";
  syncState.receivedSyncEnds.add("note");
  plugin.isSyncing = true;
  plugin.progressTracker = trackerDone;
  const timersBefore = scheduledTimers.length;
  await noteEndHandler(
    { context: "ctx-done", lastTime: 0, needUploadCount: 0, needModifyCount: 0, needSyncMtimeCount: 0, needDeleteCount: 0 },
    plugin,
  );
  assert.equal(scheduledTimers.length, timersBefore, "no restart when all pages already received");
  assert.equal(plugin.isSyncing, true);
});

// ─── 6. PR #326: vNext 1-RTT empty-note silent inline fill, >256 KiB NoteRePush, & concurrent edit conflict ───
test("Wave1 #326: vNext NoteCommit(baseHash:'absent', content:'') silently auto-fills inline, re-pushes when omitted, and conflicts if user typed", async () => {
  const rec = createLogRecorder();
  const emptyProbe = loadTs("lib/sync/empty_note_probe.ts", (id) => {
    if (id === "obsidian") return { normalizePath };
    if (id === "../../i18n/lang") return { $: (k) => k };
    if (id === "../utils/helpers") return { dump: noop, hashContent: (s) => "ph:" + s };
    if (id === "./sync_log_manager") return { SyncLogManager: rec.SyncLogManager };
    if (id === "./vnext_protocol") return vnextProtocol;
    return {};
  });

  const wsMgrMod = loadTs("lib/sync/websocket_manager.ts", (id) => {
    if (id === "obsidian") return { moment: { locale: () => "en" }, Platform: {}, normalizePath, TFolder: FakeTFolder };
    if (id === "./operator_file") return {
      confirmUploadPrefix: noop, failWindowDownload: noop, handleFileChunkDownload: noop,
      BINARY_PREFIX_FILE_SYNC: "00", clearUploadQueue: noop, clearAllFileAckWatchdogs: noop,
      receiveFileUploadSessionNotFound: noop, resetFileDownloadSessions: noop, acceptFileClientOpError: () => true,
    };
    if (id === "./operator_note") return {
      clearAllNoteAckWatchdogs: noop, clearRenameConflictSourceByNewPath: noop, acceptNoteClientOpError: () => true,
    };
    if (id === "./empty_note_probe") return emptyProbe;
    if (id === "./operator_config") return {
      cancelConfigWrite: noop, clearAllConfigAckWatchdogs: noop, clearConfigDeleteAck: noop, acceptConfigClientOpError: () => true,
    };
    if (id === "./operator_folder") return {
      clearPendingFolderRenames: noop, clearPendingFolderRenamePath: noop, clearPendingFolderDeletePath: noop,
      acceptFolderClientOpError: () => true, folderModify: noop, ensureFolderCommitted: async () => true, notifyFolderCommitSettled: noop,
    };
    if (id === "../utils/helpers") return {
      dump: noop, dumpError: noop, hashContent: (s) => "ph:" + s, hashContentAsync: async (s) => nodeSha256Hex(s),
      addRandomParam: (u) => u, showSyncNotice: noop, safeStringify: JSON.stringify,
      conflictDirectory: () => ".obsidian/plugins/fast-note-sync-rev/conflict-notes",
      conflictScope: () => "scope-1", ensureConflictDirectory: async () => {}, conflictBackupStem: () => "stem",
      isPathExcluded: () => false, isFolderSyncPathExcluded: () => false, configIsPathExcluded: () => false,
    };
    if (id === "../../pb/protobuf_mapper") return { enSendDTOToProtobuf: noop, deReceivePacket: noop };
    if (id === "./operator") return {
      cancelSync: noop, consumeQueuedManualSync: noop, handleSync: noop, receiveOperators: new Map(),
      startupSync: noop, startupFullSync: noop, startupInventorySync: noop,
      settleAllBatchSendSessionsOnClose: noop, resetStalledSyncState: noop,
    };
    if (id === "./sync_log_manager") return { SyncLogManager: rec.SyncLogManager };
    if (id === "./websocket_action") return wsAction;
    if (id === "./websocket_client") return { WebSocketClient: class { registerBinaryHandler() {} } };
    if (id === "./vnext_protocol") return vnextProtocol;
    if (id === "../utils/types") return { CLIENT_TYPE: "obsidian" };
    if (id === "../../views/version-blocked-modal") return { VersionBlockedModal: class { open() {} } };
    if (id === "../../i18n/lang") return { $: (k) => k, logMessageLabel: (k) => k };
    return {};
  });

  function makeScenario(initialContent, mtime = 1000) {
    const file = new FakeTFile("Daily/2026-12-26.md", initialContent, mtime);
    const files = new Map([[file.path, file]]);
    const syncState = new SyncState();
    syncState.serverCommitProtocol = { note: true, file: true, setting: true, folder: true };
    const sentMessages = [];
    const hashWrites = [];
    const conflictModalCalls = [];
    const plugin = {
      unloaded: false,
      settings: { syncEnabled: true, vault: "v1", api: "https://s", apiToken: "t" },
      manifest: { version: "3.3.0" },
      syncState,
      app: {
        vault: {
          getFileByPath: (p) => files.get(p) ?? null,
          read: async (f) => f.content,
          modify: async (f, content, opts) => {
            f.content = content;
            f.stat.size = Buffer.byteLength(content, "utf8");
            if (opts?.mtime) f.stat.mtime = opts.mtime;
          },
        },
        loadLocalStorage: () => null,
        saveLocalStorage: noop,
      },
      lockManager: { withLock: async (_p, fn) => fn() },
      concurrencyLimiter: { releaseSlot: noop },
      fileHashManager: { setFileHash: (...args) => hashWrites.push(args) },
      lastSyncMtime: new Map(),
      pendingNoteModifies: new Map([[file.path, nodeSha256Hex("")]]),
      pendingNoteDeleteAcks: new Set(),
      localStorageManager: { savePending: noop, setConflictedPaths: noop, getMetadata: () => 0 },
      statusBarManager: { updateConflictBadge: noop },
      smartSync: { ackStructural: noop },
      noteSyncTasks: { failed: 0, completed: 0 },
      addIgnoredFile: noop,
      removeIgnoredFile: noop,
      recordSyncCompleted: noop,
      websocket: { SendMessage: async (act, data) => { sentMessages.push({ act, data }); return true; } },
    };
    const mgr = new wsMgrMod.WebSocketManager(plugin);
    mgr.handleConflictError = async (payload) => { conflictModalCalls.push(payload); };
    return { mgr, plugin, file, sentMessages, hashWrites, conflictModalCalls };
  }

  // Subcase A: inline content (<=256 KiB) -> silent disk write, hash/mtime/revision updated, NO conflict modal, NO error log
  {
    rec.logs.length = 0;
    const sc = makeScenario("", 1000);
    const liveRev = `sha256:${"a".repeat(64)}`;
    sc.plugin.syncState.pendingNoteSendSnapshots.set(sc.file.path, {
      hash: nodeSha256Hex(""),
      mtime: 1000,
      size: 0,
      clientOpId: "op-a",
      commitBaseHash: "absent",
      sentEmpty: true,
    });
    sc.mgr.handleErrorMessage(wsAction.NoteCommitAck, {
      code: 441,
      details: "REVISION_CHANGED",
      data: {
        path: sc.file.path,
        clientOpId: "op-a",
        conflict: {
          kind: "note",
          path: sc.file.path,
          cause: "already_exists",
          exists: true,
          deleted: false,
          revision: liveRev,
          content: "# Remote Daily\nLine 1",
          contentHash: nodeSha256Hex("# Remote Daily\nLine 1"),
          contentOmitted: false,
          mtime: 2000,
          ctime: 1500,
          lastTime: 2500,
        },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sc.file.content, "# Remote Daily\nLine 1", "empty note silently auto-filled with remote content");
    assert.equal(sc.conflictModalCalls.length, 0, "NO conflict modal triggered");
    assert.equal(rec.logs.length, 0, "NO error log emitted");
    assert.equal(sc.hashWrites.length, 1, "fileHashManager updated");
    assert.equal(vnextProtocol.getCachedRevision(sc.plugin, "note", sc.file.path), liveRev);
    assert.equal(sc.plugin.pendingNoteModifies.has(sc.file.path), false);
  }

  // Subcase B: contentOmitted=true (>256 KiB) -> issues NoteRePush and marks auto-fill
  {
    rec.logs.length = 0;
    const sc = makeScenario("", 1000);
    sc.plugin.syncState.pendingNoteSendSnapshots.set(sc.file.path, {
      hash: nodeSha256Hex(""),
      mtime: 1000,
      size: 0,
      clientOpId: "op-b",
      commitBaseHash: "absent",
      sentEmpty: true,
    });
    sc.mgr.handleErrorMessage(wsAction.NoteCommitAck, {
      code: 441,
      details: "REVISION_CHANGED",
      data: {
        path: sc.file.path,
        clientOpId: "op-b",
        conflict: {
          kind: "note",
          path: sc.file.path,
          cause: "already_exists",
          exists: true,
          deleted: false,
          revision: "rev:remote-big",
          contentOmitted: true,
          mtime: 3000,
        },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sc.sentMessages.length, 1);
    assert.equal(sc.sentMessages[0].act, "NoteRePush");
    assert.equal(sc.sentMessages[0].data.path, sc.file.path);
    assert.equal(sc.conflictModalCalls.length, 0);
    assert.equal(emptyProbe.consumeEmptyNoteAutoFill(sc.plugin, sc.file.path), true);
  }

  // Subcase C: user typed during the 1 RTT -> falls through cleanly to handleConflictError (zero lost edits!)
  {
    rec.logs.length = 0;
    const sc = makeScenario("User typed while in flight!", 1005);
    sc.plugin.syncState.pendingNoteSendSnapshots.set(sc.file.path, {
      hash: nodeSha256Hex(""),
      mtime: 1000,
      size: 0,
      clientOpId: "op-c",
      commitBaseHash: "absent",
      sentEmpty: true,
    });
    sc.mgr.handleErrorMessage(wsAction.NoteCommitAck, {
      code: 441,
      details: "REVISION_CHANGED",
      data: {
        path: sc.file.path,
        clientOpId: "op-c",
        conflict: {
          kind: "note",
          path: sc.file.path,
          cause: "already_exists",
          exists: true,
          deleted: false,
          revision: "rev:remote-2",
          content: "# Remote version",
          contentHash: nodeSha256Hex("# Remote version"),
          contentOmitted: false,
          mtime: 2000,
        },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sc.file.content, "User typed while in flight!", "user edits NOT overwritten");
    assert.equal(sc.conflictModalCalls.length, 1, "seamlessly fell through to conflict merge");
  }

  // Subcase D: UTF-8 byte length fallback when stat.size is 0 after writing Chinese inline content
  {
    rec.logs.length = 0;
    const sc = makeScenario("", 1000);
    // Simulate Android/stale vault cache leaving stat.size === 0 after vault.modify
    sc.plugin.app.vault.modify = async (f, content, opts) => {
      f.content = content;
      f.stat.size = 0;
      if (opts?.mtime) f.stat.mtime = opts.mtime;
    };
    const chineseContent = "# 远端中文日记\n内容测试";
    const expectedUtf8Bytes = Buffer.byteLength(chineseContent, "utf8");
    assert.notEqual(expectedUtf8Bytes, chineseContent.length);
    sc.plugin.syncState.pendingNoteSendSnapshots.set(sc.file.path, {
      hash: nodeSha256Hex(""),
      mtime: 1000,
      size: 0,
      clientOpId: "op-d",
      commitBaseHash: "absent",
      sentEmpty: true,
    });
    sc.mgr.handleErrorMessage(wsAction.NoteCommitAck, {
      code: 441,
      details: "REVISION_CHANGED",
      data: {
        path: sc.file.path,
        clientOpId: "op-d",
        conflict: {
          kind: "note",
          path: sc.file.path,
          cause: "already_exists",
          exists: true,
          deleted: false,
          revision: "rev:zh-1",
          content: chineseContent,
          contentHash: nodeSha256Hex(chineseContent),
          contentOmitted: false,
          mtime: 2200,
        },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sc.file.content, chineseContent);
    assert.equal(sc.hashWrites.length, 1);
    assert.equal(sc.hashWrites[0][3], expectedUtf8Bytes, "records UTF-8 byte length instead of UTF-16 .length");
  }
});

// ─── 6b. PR #326 legacy-server empty-note probe + f34626a cleanup ───
test("Wave1 #326 legacy: empty_note_probe intercepts on pre-vNext servers, skips on vNext, and clears confirmed-absent on edit", async () => {
  const rec = createLogRecorder();
  const emptyProbe = loadTs("lib/sync/empty_note_probe.ts", (id) => {
    if (id === "obsidian") return { normalizePath };
    if (id === "../../i18n/lang") return { $: (k) => k };
    if (id === "../utils/helpers") return { dump: noop, hashContent: (s) => "ph:" + s };
    if (id === "./sync_log_manager") return { SyncLogManager: rec.SyncLogManager };
    if (id === "./vnext_protocol") return vnextProtocol;
    return {};
  });

  const sent = [];
  const syncState = new SyncState();
  const plugin = {
    settings: { vault: "v1" },
    syncState,
    websocket: {
      SendMessage: async (act, data, _b, after) => {
        sent.push({ act, data });
        after?.();
        return true;
      },
    },
  };

  // On vNext server (note commit enabled): NEVER probes via NoteRePush
  syncState.serverCommitProtocol = { enabled: true, note: true, resource: true };
  assert.equal(emptyProbe.probeEmptyNoteInsteadOfUpload(plugin, "Daily/today.md", "", null), false);
  assert.equal(sent.length, 0);

  // On legacy 3.9.0 server (note commit disabled): probes via NoteRePush
  syncState.serverCommitProtocol = null;
  assert.equal(emptyProbe.probeEmptyNoteInsteadOfUpload(plugin, "Daily/today.md", "", null), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].act, "NoteRePush");
  assert.equal(emptyProbe.isEmptyNoteProbePending(plugin, "Daily/today.md"), true);

  // Server responds NoteSyncDelete -> mark confirmed absent -> next upload passes once
  emptyProbe.consumeEmptyNoteProbe(plugin, "Daily/today.md");
  emptyProbe.markEmptyNoteConfirmedAbsent(plugin, "Daily/today.md");
  // f34626a: if user edits note to non-empty, stale confirmed-absent mark is cleared!
  assert.equal(emptyProbe.probeEmptyNoteInsteadOfUpload(plugin, "Daily/today.md", "hello", null), false);
  // If later cleared back to empty without baseline, it probes again instead of reusing stale confirmed-absent
  assert.equal(emptyProbe.probeEmptyNoteInsteadOfUpload(plugin, "Daily/today.md", "", null), true);
  assert.equal(sent.length, 2);
});

// ─── 7a. PR #341: ConfigHashManager.setBaselineHash + receiveConfigModifyAck ───
test("Wave1 #341: ConfigHashManager.setBaselineHash advances confirmed baseline while invalidating stat cache", () => {
  const { ConfigHashManager } = loadTs("lib/storage/config_hash_manager.ts", (id) => {
    if (id === "obsidian") return { normalizePath, Platform: {} };
    if (id === "../utils/helpers") return {
      hashContent: (s) => "h:" + s,
      hashContentAsync: async (s) => "h:" + s,
      dump: noop,
      dumpError: noop,
      configIsPathExcluded: () => false,
      getConfigSyncCustomDirs: () => [],
      showSyncNotice: noop,
      readFileSnapshot: async () => null,
      debounce: (fn) => Object.assign(() => fn(), { cancel: noop }),
      LocalStateFileMirror: class { async read() { return null; } write() {} scheduleWrite() {} flush() {} },
    };
    if (id === "../sync/operator_config") return { configAllPaths: async () => [] };
    return {};
  });

  const storage = new Map();
  const plugin = {
    settings: { api: "https://s", apiToken: "tok", vault: "v1" },
    app: {
      loadLocalStorage: (k) => storage.get(k) ?? null,
      saveLocalStorage: (k, v) => storage.set(k, v),
    },
  };
  const mgr = new ConfigHashManager(plugin);
  mgr.setFileHash(".obsidian/app.json", "hash-v0", 1000, 100);
  mgr.confirm(".obsidian/app.json", "hash-v0", "dig-v0");
  assert.equal(mgr.getConfirmedHash(".obsidian/app.json"), "hash-v0");
  assert.equal(mgr.getValidHash(".obsidian/app.json", 1000, 100), "hash-v0");

  // Local changed to v2 while v1 was in flight; v1 ACK calls setBaselineHash
  mgr.setBaselineHash(".obsidian/app.json", "hash-v1", "dig-v1");
  assert.equal(mgr.getConfirmedHash(".obsidian/app.json"), "hash-v1", "confirmed baseline advanced to v1");
  assert.equal(mgr.getPathHash(".obsidian/app.json"), "hash-v1");
  assert.equal(mgr.getConfirmedDigest(".obsidian/app.json"), "dig-v1");
  assert.equal(mgr.getValidHash(".obsidian/app.json", 1000, 100), null, "stat cache invalidated (mtime: 0)");
});

// ─── 7b. PR #329: clearAllTempChunks fault tolerance + resume cache preservation ───
test("Wave1 #329: clearAllTempChunks tolerates locked entries and mkdir error while preserving active & unexpired resume caches", async () => {
  const opFile = loadTs("lib/sync/operator_file.ts", (id) => {
    if (id === "obsidian") return { TFile: FakeTFile, TAbstractFile: Object, normalizePath, Platform: { isMobile: false } };
    if (id === "./remote_path_guard") return { blockAliasedRemoteMutation: () => false };
    if (id === "./download_window") return {
      DownloadWindow: class {},
      PrivateChunks: class {},
      cacheLife: 3600_000,
      cacheName: /^resume-(\d+)$/,
      resumeDirectory: () => "",
    };
    if (id === "../utils/helpers") return {
      dump: noop, dumpError: noop, sleep: async () => {}, isPathExcluded: () => false,
      hashContent: (s) => "h:" + s, getPluginDir: () => ".obsidian/plugins/fast-note-sync-rev",
      vaultDelete: noop, trashVaultItem: noop, isLargeBinarySyncRisk: () => false,
      describeBinarySyncLimit: () => "", showSyncNotice: noop, checkAndNotifyCaseConflict: () => false,
      logMemorySnapshot: noop, ensureParentFolder: async () => {}, generateClientOpId: () => "op",
    };
    if (id === "../storage/file_cloud_preview") return { FileCloudPreview: { isRestrictedType: () => false } };
    if (id === "./sync_log_manager") return { SyncLogManager: createLogRecorder().SyncLogManager };
    if (id === "../api/http_api_service") return { HttpApiService: class {} };
    if (id === "./vnext_protocol") return vnextProtocol;
    if (id === "../../i18n/lang") return { $: (k) => k };
    return {};
  });

  const base = ".obsidian/plugins/fast-note-sync-rev/temp-chunks";
  const freshDir = `${base}/resume-${Date.now() - 1000}`;
  const activeDir = `${base}/active-session`;
  const lockedDir = `${base}/stale-locked`;
  const cleanDir = `${base}/stale-clean`;
  const removedDirs = [];
  const removedFiles = [];

  const plugin = {
    settings: { privateChunks: false },
    fileDownloadSessions: new Map([["s1", { tempDir: activeDir }]]),
    app: {
      vault: {
        adapter: {
          exists: async () => true,
          list: async (dir) => {
            if (dir === base) return { files: [`${base}/stray.tmp`], folders: [freshDir, activeDir, lockedDir, cleanDir] };
            if (dir === lockedDir) return { files: [`${lockedDir}/bad.bin`, `${lockedDir}/ok.bin`], folders: [] };
            return { files: [], folders: [] };
          },
          remove: async (f) => {
            if (f.endsWith("bad.bin")) throw new Error("EBUSY");
            removedFiles.push(f);
          },
          rmdir: async (d) => {
            if (d === lockedDir) throw new Error("ENOTEMPTY");
            removedDirs.push(d);
          },
          mkdir: async () => { throw new Error("EACCES"); },
        },
      },
    },
  };

  await assert.doesNotReject(() => opFile.clearAllTempChunks(plugin));
  assert(removedFiles.includes(`${base}/stray.tmp`), "stray file cleaned");
  assert(removedFiles.includes(`${lockedDir}/ok.bin`), "unlocked file inside locked dir still cleaned");
  assert.deepEqual(removedDirs, [cleanDir], "stale clean dir removed; unexpired resume & active dirs preserved");
});

// ─── 7c. PR #331: Folder delete ENOENT re-checks adapter.exists & folder replacement ───
test("Wave1 #331: receiveFolderSyncDelete treats ENOENT as idempotent only when adapter.exists is false, and aborts if replaced", async () => {
  const rec = createLogRecorder();
  const guardMod = loadTs("lib/sync/remote_path_guard.ts", (id) => {
    if (id === "obsidian") return { TFolder: FakeTFolder, normalizePath };
    if (id === "../../i18n/lang") return { $: (k) => k };
    if (id === "./sync_log_manager") return { SyncLogManager: rec.SyncLogManager };
    return {};
  });
  let onWaitHook = noop;
  const opFolder = loadTs("lib/sync/operator_folder.ts", (id) => {
    if (id === "obsidian") return { TFolder: FakeTFolder, normalizePath };
    if (id === "./remote_path_guard") return guardMod;
    if (id === "../utils/helpers") return {
      hashContent: (s) => "h:" + s, dump: noop, dumpError: noop,
      isFolderSyncPathExcluded: () => false,
      waitForFolderEmpty: async () => { onWaitHook(); return true; },
      trashVaultItem: async (app, f) => app.fileManager.trashFile(f),
      checkAndNotifyCaseConflict: () => false, ensureParentFolder: async () => {},
      generateClientOpId: () => "op-f",
    };
    if (id === "./sync_log_manager") return { SyncLogManager: rec.SyncLogManager };
    if (id === "./vnext_protocol") return vnextProtocol;
    return {};
  });

  async function runFolderDelete({ stillExistsOnDisk, replaceDuringWait }) {
    const folder = new FakeTFolder("A/B");
    let current = folder;
    onWaitHook = () => {
      if (replaceDuringWait) current = new FakeTFolder("A/B");
    };
    const trashed = [];
    const acknowledged = [];
    const syncState = new SyncState();
    const plugin = {
      settings: { syncEnabled: true, vault: "v1" },
      syncState,
      app: {
        vault: {
          getAbstractFileByPath: (p) => (p === "A/B" ? current : null),
          adapter: { exists: async () => stillExistsOnDisk },
        },
        fileManager: {
          trashFile: async (f) => {
            trashed.push(f.path);
            const err = new Error("ENOENT: no such file or directory");
            err.code = "ENOENT";
            throw err;
          },
        },
      },
      lockManager: { withLock: async (_p, fn) => fn() },
      folderSnapshotManager: { removeFolder: noop },
      lastSyncPathDeleted: new Set(),
      folderSyncTasks: { failed: 0, completed: 0 },
      smartSync: { retryTransfer: noop, ackStructural: path => acknowledged.push(path) },
      addIgnoredFile: noop,
      removeIgnoredFile: noop,
      recordSyncCompleted: noop,
    };
    await opFolder.receiveFolderSyncDelete({ path: "A/B", lastTime: 100 }, plugin);
    return { failed: plugin.folderSyncTasks.failed, trashed, acknowledged };
  }

  // ENOENT + adapter.exists === false -> idempotent success
  let r = await runFolderDelete({ stillExistsOnDisk: false, replaceDuringWait: false });
  assert.equal(r.failed, 0, "truly absent folder ENOENT is idempotent success");
  assert.deepEqual(r.acknowledged, ["A/B"], "confirm the deletion only after verifying absence");

  // ENOENT + adapter.exists === true (e.g. broken trash target) -> MUST fail (rethrow), not swallow!
  r = await runFolderDelete({ stillExistsOnDisk: true, replaceDuringWait: false });
  assert.equal(r.failed, 1, "ENOENT while folder still exists on disk must fail, not be swallowed");
  assert.deepEqual(r.acknowledged, []);

  // Replaced during waitForFolderEmpty -> abort without trashing new folder!
  r = await runFolderDelete({ stillExistsOnDisk: true, replaceDuringWait: true });
  assert.deepEqual(r.trashed, [], "replaced TFolder must not be trashed");
  assert.equal(r.failed, 1, "a replacement needs a retry, not a successful deletion");
  assert.deepEqual(r.acknowledged, [], "never confirm deletion of a replacement");
});

// ─── 7d. PR #324: onExternalSettingsChange re-runs on concurrent externalSettingsDirty ───
test("Wave1 #324: onExternalSettingsChange re-runs once when another external change arrives mid-apply", async () => {
  const mainSrc = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  assert(mainSrc.includes("private externalSettingsDirty = false"), "externalSettingsDirty field exists");
  assert(mainSrc.includes("this.externalSettingsDirty = true"), "concurrent call marks dirty");
  assert(mainSrc.includes("} while (this.externalSettingsDirty)"), "do-while rerun loop present");
});

// ─── 8. All 5 Locales parity + zero Chinese in en.ts ──────────────────────────
test("Wave1 i18n: all 23 new keys exist in all 5 locales and en.ts has zero Chinese", () => {
  const requiredKeys = [
    "ui.status.stalled_restarting",
    "ui.log.summary.title_stalled_full",
    "ui.log.summary.title_stalled_inc",
    "ui.log.path_alias_blocked",
    "ui.log.action.FolderDeletePathAliasBlocked",
    "ui.log.action.FolderRenamePathAliasBlocked",
    "ui.log.action.NoteDeletePathAliasBlocked",
    "ui.log.action.NoteRenamePathAliasBlocked",
    "ui.log.action.FileDeletePathAliasBlocked",
    "ui.log.action.FileRenamePathAliasBlocked",
    "ui.log.action.FileDeleteVariantSkipped",
    "ui.log.action.FileDeleteVariantCheckFailed",
    "ui.log.file_delete_variant_skipped",
    "ui.log.file_delete_variant_check_failed",
    "ui.log.attachment_note_path_skipped",
    "ui.log.action.FileUploadNotePathSkipped",
    "ui.log.action.FileUpdateNotePathSkipped",
    "ui.log.action.FileDeleteNotePathSkipped",
    "ui.log.action.FileMtimeNotePathSkipped",
    "ui.log.action.FileRenameNotePathSkipped",
    "ui.log.action.FileChunkDownloadNotePathSkipped",
    "ui.log.action.NoteEmptyProbe",
    "ui.log.empty_note_probe",
  ];
  for (const locale of ["en", "zh-CN", "zh-TW", "ja", "ko"]) {
    const mod = loadTs(`i18n/locales/${locale}.ts`, () => ({}));
    const dict = mod.default;
    for (const key of requiredKeys) {
      assert.equal(typeof dict[key], "string", `${locale}.ts missing key ${key}`);
      assert(dict[key].length > 0, `${locale}.ts has empty key ${key}`);
      if (locale === "en") {
        assert(!/[\u4e00-\u9fff]/.test(dict[key]), `en.ts key ${key} contains Chinese: ${dict[key]}`);
      }
    }
  }
});
