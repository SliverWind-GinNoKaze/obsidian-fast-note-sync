// Targeted unit tests for Client Wave 2 (PR #315 streaming commit & crash recovery,
// #330 clipboard fallback & transactional apply, #334 conflict history recovery,
// #333 deduped failure notices, #335 deep log redaction & sync diagnostics, and 5-locale i18n).
// Run with: node --test tests/upstream-wave2.test.mjs
import assert from "node:assert/strict";
import { webcrypto, createHash } from "node:crypto";
import { sha256 } from "@noble/hashes/sha2.js";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { vnextProtocol } from "./vnext-protocol-loader.mjs";

const noop = () => {};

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
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
    fileName: relPath,
  }).outputText;
}

class FakeTFile {
  constructor(path, bytes = new Uint8Array(0), mtime = 1000, ctime = 900) {
    this.path = normalizePath(path);
    this.name = this.path.split("/").pop() || "";
    this.extension = this.name.includes(".") ? this.name.split(".").pop() : "";
    this.bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.stat = { mtime, ctime, size: this.bytes.byteLength };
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
      URL,
      URLSearchParams,
      AbortController,
      Uint8Array,
      ArrayBuffer,
      DataView,
      Blob,
      TextEncoder,
      TextDecoder,
      Math,
      crypto: webcrypto,
      performance,
      window: { setTimeout, clearTimeout, setInterval, clearInterval, crypto: webcrypto },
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

const { SyncState } = loadTs("lib/sync/sync_state.ts", (id) => {
  if (id === "obsidian") return { normalizePath };
  if (id === "./vnext_protocol") return vnextProtocol;
  return {};
});

function createLogRecorder() {
  const logs = [];
  return {
    logs,
    SyncLogManager: {
      getInstance: () => ({
        addLog: (...args) => logs.push(args),
        addOrUpdateLog: (entry) => logs.push(entry),
        logSentMessage: noop,
        logReceivedMessage: noop,
        resolveFailures: noop,
      }),
    },
  };
}

function loadOperatorFile({ isMobile = false, rec = createLogRecorder() } = {}) {
  const dwMod = loadTs("lib/sync/download_window.ts", () => ({}));
  const guardMod = loadTs("lib/sync/remote_path_guard.ts", (id) => {
    if (id === "obsidian") return { TFolder: FakeTFolder, normalizePath };
    if (id === "../../i18n/lang") return { $: (k) => k };
    if (id === "./sync_log_manager") return { SyncLogManager: rec.SyncLogManager };
    return {};
  });
  const opFile = loadTs("lib/sync/operator_file.ts", (id) => {
    if (id === "@noble/hashes/sha2.js") return { sha256 };
    if (id === "obsidian") return { TFile: FakeTFile, TAbstractFile: Object, normalizePath, Platform: { isMobile } };
    if (id === "./remote_path_guard") return guardMod;
    if (id === "./download_window") return dwMod;
    if (id === "../utils/helpers") return {
      attachmentVersionHash: async (_p, _path, _b, sample) => sample,
      captureRename: (_p, _f, oldPath, newPath) => ({
        oldPath,
        newPath,
        current: () => true,
        acknowledge: noop,
      }),
      COMPLETE_SAMPLE_LIMIT: 15 * 1024 * 1024,
      fullContentDigest: async () => undefined,
      hashContent: (s) => "h:" + s,
      hashArrayBuffer: async (buf) => "ab:" + buf.byteLength,
      getPluginDir: () => ".obsidian/plugins/fast-note-sync-rev",
      latestTimeIsDecisive: () => false,
      dump: noop,
      dumpError: noop,
      sleep: async () => {},
      isPathExcluded: () => false,
      getSafeCtime: (s) => s?.ctime || 1000,
      isLargeBinarySyncRisk: () => false,
      describeBinarySyncLimit: () => "100MB",
      showSyncNotice: noop,
      checkAndNotifyCaseConflict: () => false,
      notifySyncFailureOnce: noop,
      logMemorySnapshot: noop,
      hashFileAsync: async (_app, p) => "fh:" + p,
      hashFileWithSize: async (_app, p) => ({ hash: "fh:" + p, size: 10 }),
      vaultDelete: async (v, f) => v.delete(f),
      trashVaultItem: async (app, f) => app.fileManager.trashFile(f),
      ensureParentFolder: async () => {},
      generateClientOpId: () => "op-1",
    };
    if (id === "../storage/file_cloud_preview") return { FileCloudPreview: { isRestrictedType: () => false } };
    if (id === "./sync_log_manager") return { SyncLogManager: rec.SyncLogManager };
    if (id === "../api/http_api_service") return { HttpApiService: class {} };
    if (id === "./vnext_protocol") return vnextProtocol;
    if (id === "../../i18n/lang") return { $: (k, vars) => vars ? `${k}:${JSON.stringify(vars)}` : k };
    return {};
  });
  return { opFile, dwMod, rec };
}

function makeFilePlugin({ isMobile = false, readonlySyncEnabled = false, failAppendAtChunk = -1 } = {}) {
  const files = new Map();
  const tempFiles = new Map();
  const pendingStore = new Map();
  const hashMap = new Map();
  const appendCalls = [];
  const createCalls = [];
  const modifyCalls = [];
  const sentWs = [];
  const trashed = [];
  const syncState = new SyncState();

  const adapter = {
    exists: async (p) => tempFiles.has(normalizePath(p)) || files.has(normalizePath(p)),
    stat: async (p) => {
      const np = normalizePath(p);
      if (tempFiles.has(np)) return { type: "file", size: tempFiles.get(np).byteLength, mtime: 1000 };
      const f = files.get(np);
      if (f) return { type: "file", size: f.bytes.byteLength, mtime: f.stat.mtime };
      return null;
    },
    readBinary: async (p) => {
      const np = normalizePath(p);
      const bytes = tempFiles.get(np) ?? files.get(np)?.bytes;
      if (!bytes) throw new Error("ENOENT: " + np);
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
    writeBinary: async (p, buf) => {
      tempFiles.set(normalizePath(p), new Uint8Array(buf.slice(0)));
    },
    mkdir: async () => {},
    rmdir: async (dir) => {
      const prefix = normalizePath(dir) + "/";
      for (const k of Array.from(tempFiles.keys())) {
        if (k === normalizePath(dir) || k.startsWith(prefix)) tempFiles.delete(k);
      }
    },
  };

  let appendChunkIndex = 0;
  const vault = {
    getName: () => "vault-1",
    getFileByPath: (p) => files.get(normalizePath(p)) ?? null,
    getAbstractFileByPath: (p) => files.get(normalizePath(p)) ?? null,
    readBinary: async (f) => f.bytes.buffer.slice(f.bytes.byteOffset, f.bytes.byteOffset + f.bytes.byteLength),
    createBinary: async (p, buf, opts) => {
      const np = normalizePath(p);
      const copy = new Uint8Array(buf.slice(0));
      createCalls.push({ path: np, size: copy.byteLength, opts });
      const f = new FakeTFile(np, copy, opts?.mtime || 1000, opts?.ctime || 900);
      files.set(np, f);
      appendChunkIndex = 0;
      return f;
    },
    modifyBinary: async (f, buf, opts) => {
      const copy = new Uint8Array(buf.slice(0));
      modifyCalls.push({ path: f.path, size: copy.byteLength, opts });
      f.bytes = copy;
      f.stat.size = copy.byteLength;
      if (opts?.mtime) f.stat.mtime = opts.mtime;
      appendChunkIndex = 0;
    },
    appendBinary: async (f, buf, opts) => {
      appendChunkIndex++;
      const chunk = new Uint8Array(buf.slice(0));
      appendCalls.push({ path: f.path, chunkIndex: appendChunkIndex, size: chunk.byteLength, opts });
      if (failAppendAtChunk === appendChunkIndex) {
        throw new Error(`Simulated OOM/kill at chunk ${appendChunkIndex}`);
      }
      const next = new Uint8Array(f.bytes.byteLength + chunk.byteLength);
      next.set(f.bytes, 0);
      next.set(chunk, f.bytes.byteLength);
      f.bytes = next;
      f.stat.size = next.byteLength;
      if (opts?.mtime) f.stat.mtime = opts.mtime;
    },
    rename: async (f, newPath) => {
      const np = normalizePath(newPath);
      files.delete(f.path);
      f.path = np;
      files.set(np, f);
    },
    adapter,
  };

  const plugin = {
    unloaded: false,
    isSyncing: false,
    settings: {
      syncEnabled: true,
      readonlySyncEnabled,
      vault: "vault-1",
      api: "https://sync.example.com",
      apiToken: "tok",
      cloudPreviewEnabled: false,
      privateChunks: false,
    },
    syncState,
    app: {
      vault,
      fileManager: {
        trashFile: async (f) => {
          trashed.push(f.path);
          files.delete(f.path);
        },
      },
      loadLocalStorage: () => null,
      saveLocalStorage: noop,
    },
    lockManager: { withLock: async (_p, fn) => fn() },
    concurrencyLimiter: {
      waitForDownload: async () => true,
      waitForSlot: async () => true,
      releaseSlot: noop,
    },
    fileDownloadSessions: new Map(),
    fileHashManager: {
      getPathHash: (p) => hashMap.get(normalizePath(p))?.hash ?? null,
      getValidHash: () => null,
      getValidHashEntry: () => null,
      setFileHash: (p, hash, mtime, size, digest) => hashMap.set(normalizePath(p), { hash, mtime, size, digest }),
      removeFileHash: (p) => hashMap.delete(normalizePath(p)),
      requiresVerification: () => false,
    },
    localStorageManager: {
      getMetadata: () => 0,
      setMetadata: noop,
      savePending: (field, map) => pendingStore.set(field, new Map(map)),
      loadPending: (field) => new Map(pendingStore.get(field) ?? []),
      clearPending: (field) => pendingStore.delete(field),
    },
    pendingUploadHashes: new Map(),
    pendingFileDeleteAcks: new Set(),
    pendingFileRenames: [],
    lastSyncMtime: new Map(),
    lastSyncPathDeleted: new Set(),
    lastSyncPathRenamed: new Set(),
    fileSyncTasks: { failed: 0, completed: 0 },
    totalFilesToDownload: 0,
    downloadedFilesCount: 0,
    totalChunksToDownload: 0,
    downloadedChunksCount: 0,
    totalChunksToUpload: 0,
    uploadedChunksCount: 0,
    progressTracker: { touchActivity: noop },
    smartSync: { retryTransfer: noop, ackStructural: noop, checkpointDownloads: noop },
    websocket: {
      isConnected: () => true,
      isAuth: true,
      SendMessage: async (act, data) => {
        sentWs.push({ act, data });
        return true;
      },
      requestChunk: noop,
      confirmApplied: noop,
    },
    addIgnoredFile: noop,
    removeIgnoredFile: noop,
    isIgnoredFile: () => false,
    recordSyncCompleted: noop,
    _isMobile: isMobile,
  };

  return { plugin, files, tempFiles, pendingStore, hashMap, appendCalls, createCalls, modifyCalls, sentWs, trashed };
}

function makeBinaryFrame(sessionId, chunkIndex, payloadBytes) {
  const frame = new Uint8Array(40 + payloadBytes.byteLength);
  frame.set(new TextEncoder().encode(sessionId), 0);
  new DataView(frame.buffer).setUint32(36, chunkIndex, false);
  frame.set(payloadBytes, 40);
  return frame.buffer;
}

// ─── 1. PR #315: >= 5 MiB Streaming Commit + PrivateChunks + vNext Crash-Recovery Contract ───
test("Wave2 #315: >= 5 MiB download streams chunk-by-chunk (with PrivateChunks) and commits hash + vNext Revision only after all chunks succeed", async () => {
  const { opFile } = loadOperatorFile();
  const fx = makeFilePlugin();
  fx.plugin.settings.privateChunks = true; // Verify AES-GCM sealed chunks work with streaming commit!

  const path = "media/clip.bin";
  const chunkSize = 2 * 1024 * 1024; // 2 MiB x 3 = 6 MiB (>= 5 MiB STREAM_COMMIT_MIN_BYTES)
  const totalSize = 3 * chunkSize;
  const sid = "11111111-1111-4111-8111-111111111111";
  const rev = `sha256:${"b".repeat(64)}`;

  await opFile.receiveFileSyncUpdate({
    path,
    pathHash: "ph",
    contentHash: "hash-6mb",
    size: totalSize,
    mtime: 5000,
    ctime: 4000,
    lastTime: 5000,
    revision: rev,
  }, fx.plugin);

  await opFile.receiveFileSyncChunkDownload({
    path,
    sessionId: sid,
    chunkSize,
    size: totalSize,
    totalChunks: 3,
    contentHash: "hash-6mb",
    mtime: 5000,
    ctime: 4000,
    window: false,
  }, fx.plugin);

  const c0 = new Uint8Array(chunkSize).fill(0x11);
  const c1 = new Uint8Array(chunkSize).fill(0x22);
  const c2 = new Uint8Array(chunkSize).fill(0x33);

  await opFile.handleFileChunkDownload(makeBinaryFrame(sid, 0, c0), fx.plugin);
  await opFile.handleFileChunkDownload(makeBinaryFrame(sid, 1, c1), fx.plugin);
  await opFile.handleFileChunkDownload(makeBinaryFrame(sid, 2, c2), fx.plugin);

  assert.equal(fx.createCalls.length, 1, "chunk 0 created file via createBinary");
  assert.equal(fx.createCalls[0].size, chunkSize, "createBinary wrote only chunk 0 (1-chunk RAM peak)");
  assert.equal(fx.appendCalls.length, 2, "chunks 1 and 2 streamed via appendBinary");
  assert.equal(fx.appendCalls[0].opts, undefined, "intermediate chunk does not finalize mtime");
  assert.deepEqual({ ...fx.appendCalls[1].opts }, { ctime: 4000, mtime: 5000 }, "final chunk applies ctime/mtime");
  const written = fx.files.get(path);
  assert.equal(written.bytes.byteLength, totalSize);
  assert.equal(written.bytes[0], 0x11);
  assert.equal(written.bytes[chunkSize], 0x22);
  assert.equal(written.bytes[chunkSize * 2], 0x33);

  assert.equal(opFile.hasPendingDownloadCommit(fx.plugin, path), false, "marker cleared after verified write");
  assert.equal(fx.hashMap.get(path)?.hash, "hash-6mb", "fileHashManager updated after commit");
  assert.equal(vnextProtocol.getCachedRevision(fx.plugin, "file", path), rev, "vNext Revision set after commit");
});

test("Wave2 #315: mid-write crash leaves pendingDownloadCommits set, invalidates vNext Revision & syncHashMap, and blocks uploads", async () => {
  const { opFile } = loadOperatorFile();
  // Fail at chunk 2 (2nd appendBinary call) after chunk 0 & chunk 1 already wrote 4 MiB truncated data
  const fx = makeFilePlugin({ failAppendAtChunk: 2 });

  const path = "media/broken.bin";
  const chunkSize = 2 * 1024 * 1024;
  const totalSize = 3 * chunkSize;
  const sid = "22222222-2222-4222-8222-222222222222";

  // Pre-seed stale Revision & baseline hash before the interrupted commit
  vnextProtocol.setCachedRevision(fx.plugin, "file", path, "rev:stale-before-write");
  fx.hashMap.set(path, { hash: "stale-hash", mtime: 100, size: 100 });

  await opFile.receiveFileSyncUpdate({
    path,
    pathHash: "ph",
    contentHash: "hash-new",
    size: totalSize,
    mtime: 9000,
    ctime: 8000,
    lastTime: 9000,
    revision: "rev:new-complete",
  }, fx.plugin);

  await opFile.receiveFileSyncChunkDownload({
    path,
    sessionId: sid,
    chunkSize,
    size: totalSize,
    totalChunks: 3,
    contentHash: "hash-new",
    mtime: 9000,
    ctime: 8000,
    window: false,
  }, fx.plugin);

  await opFile.handleFileChunkDownload(makeBinaryFrame(sid, 0, new Uint8Array(chunkSize).fill(1)), fx.plugin);
  await opFile.handleFileChunkDownload(makeBinaryFrame(sid, 1, new Uint8Array(chunkSize).fill(2)), fx.plugin);
  await opFile.handleFileChunkDownload(makeBinaryFrame(sid, 2, new Uint8Array(chunkSize).fill(3)), fx.plugin);

  // Truncated 4 MiB file left on disk: marker MUST remain, Revision & hash MUST be invalidated (never polluted)!
  assert.equal(fx.files.get(path).bytes.byteLength, 2 * chunkSize, "truncated file left on disk");
  assert.equal(opFile.hasPendingDownloadCommit(fx.plugin, path), true, "pendingDownloadCommits preserved on mid-write failure");
  assert(fx.pendingStore.get("pendingDownloadCommits")?.has(path), "persisted to localStorage");
  assert.equal(vnextProtocol.getCachedRevision(fx.plugin, "file", path), undefined, "vNext Revision invalidated & NOT polluted with new rev");
  assert.equal(fx.hashMap.has(path), false, "syncHashMap cleared & NOT polluted with new hash");

  // Upload MUST be blocked so truncated file never overwrites server!
  const sentBefore = fx.sentWs.length;
  await opFile.fileModify(fx.files.get(path), fx.plugin, false);
  await opFile.receiveFileUpload({ path, sessionId: "33333333-3333-4333-8333-333333333333", chunkSize: 1024 }, fx.plugin);
  assert.equal(fx.sentWs.length, sentBefore, "both fileModify and receiveFileUpload blocked while pendingDownloadCommit exists");
});

test("Wave2 #315: rename migration, delete cleanup, readonly recovery (908e789), 1-day cooldown (f3963af), mobile mtime skip (6a72538), and vault reset", async () => {
  const rec = createLogRecorder();
  const { opFile } = loadOperatorFile({ isMobile: true, rec });
  const fx = makeFilePlugin({ isMobile: true, readonlySyncEnabled: true });

  const oldPath = "media/part.bin";
  const newPath = "media/moved.bin";
  const truncated = new FakeTFile(oldPath, new Uint8Array(1024).fill(9), 1000, 900);
  fx.files.set(oldPath, truncated);
  fx.pendingStore.set("pendingDownloadCommits", new Map([
    [oldPath, JSON.stringify({ size: 6 * 1024 * 1024, mtime: 5000, ctime: 4000, contentHash: "srv-hash", startedAt: Date.now() })],
  ]));

  assert.equal(opFile.hasPendingDownloadCommit(fx.plugin, oldPath), true);

  // 1. Remote rename migrates marker to newPath and does NOT bind server hash/revision to truncated file
  await opFile.receiveFileSyncRename({
    oldPath,
    path: newPath,
    size: 6 * 1024 * 1024,
    contentHash: "srv-hash",
    revision: "rev:srv",
    mtime: 5000,
    lastTime: 6000,
  }, fx.plugin);
  assert.equal(opFile.hasPendingDownloadCommit(fx.plugin, oldPath), false);
  assert.equal(opFile.hasPendingDownloadCommit(fx.plugin, newPath), true, "marker migrated on rename");
  assert.equal(fx.hashMap.has(newPath), false, "server hash NOT bound to truncated renamed file");
  assert.equal(vnextProtocol.getCachedRevision(fx.plugin, "file", newPath), undefined, "server revision NOT bound to truncated renamed file");

  // 2. Read-only mode STILL recovers interrupted downloads (908e789) up to 3 attempts, then pauses until 1-day cooldown (f3963af)
  for (let i = 1; i <= 3; i++) {
    opFile.resetFileDownloadSessions(fx.plugin, false);
    const requested = await opFile.recoverInterruptedDownloads(fx.plugin);
    assert.equal(requested, 1, `readonly recovery attempt ${i} triggers re-download`);
  }
  opFile.resetFileDownloadSessions(fx.plugin, false);
  const exhaustedReq = await opFile.recoverInterruptedDownloads(fx.plugin);
  assert.equal(exhaustedReq, 0, "4th attempt within cooldown does not re-request");
  assert(rec.logs.some((l) => Array.isArray(l) && l[1] === "FileDownloadRecover" && l[3] === "error"), "exhausted error logged");

  // Backdate lastAttemptAt beyond DOWNLOAD_RECOVERY_COOLDOWN_MS -> resumes recovery!
  const storedMap = fx.pendingStore.get("pendingDownloadCommits");
  const exhaustedMeta = JSON.parse(storedMap.get(newPath));
  exhaustedMeta.lastAttemptAt = Date.now() - opFile.DOWNLOAD_RECOVERY_COOLDOWN_MS - 1000;
  // Also reload plugin cache by clearing + repopulating via resetDownloadCommitAttempts test after testing cooldown
  const fxCooldown = makeFilePlugin({ isMobile: true, readonlySyncEnabled: true });
  fxCooldown.files.set(newPath, new FakeTFile(newPath, new Uint8Array(1024)));
  fxCooldown.pendingStore.set("pendingDownloadCommits", new Map([[newPath, JSON.stringify(exhaustedMeta)]]));
  assert.equal(await opFile.recoverInterruptedDownloads(fxCooldown.plugin), 1, "resumes recovery after 1-day cooldown");
  opFile.resetFileDownloadSessions(fxCooldown.plugin, false);

  // resetDownloadCommitAttempts resets counter while keeping marker
  opFile.resetDownloadCommitAttempts(fx.plugin);
  assert.equal(opFile.hasPendingDownloadCommit(fx.plugin, newPath), true, "marker preserved by resetDownloadCommitAttempts");
  opFile.resetFileDownloadSessions(fx.plugin, false);
  assert.equal(await opFile.recoverInterruptedDownloads(fx.plugin), 1, "recovery re-enabled after resetDownloadCommitAttempts");

  // 3. Remote delete clears pending marker and trashes truncated file
  opFile.resetFileDownloadSessions(fx.plugin, false);
  await opFile.receiveFileSyncDelete({ path: newPath, lastTime: 7000 }, fx.plugin);
  assert.equal(opFile.hasPendingDownloadCommit(fx.plugin, newPath), false, "marker cleared on remote delete");
  assert.deepEqual(fx.trashed, [newPath]);

  // 4. Mobile >= 5 MiB receiveFileSyncMtime skips full-file modifyBinary rewrite (6a72538)
  const bigPath = "media/big.bin";
  fx.files.set(bigPath, new FakeTFile(bigPath, new Uint8Array(opFile.STREAM_COMMIT_MIN_BYTES), 1000, 900));
  fx.hashMap.set(bigPath, { hash: "bh", mtime: 1000, size: opFile.STREAM_COMMIT_MIN_BYTES });
  const modifyBefore = fx.modifyCalls.length;
  await opFile.receiveFileSyncMtime({ path: bigPath, mtime: 9999, ctime: 900 }, fx.plugin);
  assert.equal(fx.modifyCalls.length, modifyBefore, "mobile >= 5 MiB mtime update skips modifyBinary rewrite");
  assert.equal(fx.plugin.lastSyncMtime.get(bigPath), 9999);

  // 5. resetRemoteSyncState clears pendingDownloadCommits via vault_name.ts
  const vaultNameMod = loadTs("lib/settings/vault_name.ts", () => ({}));
  let clearedCommitsHook = false;
  let clearedPendingField = "";
  vaultNameMod.resetRemoteSyncState({
    settings: { vault: "v2" },
    wsSettingChange: false,
    clearDownloadCommits: () => { clearedCommitsHook = true; },
    localStorageManager: {
      clearSyncTime: noop,
      clearPending: (f) => { if (f === "pendingDownloadCommits") clearedPendingField = f; },
    },
    saveAndReloadServices: async () => {},
  });
  assert.equal(clearedCommitsHook, true);
  assert.equal(clearedPendingField, "pendingDownloadCommits");
});

// ─── 2. PR #330: Clipboard import error classification + manual JSON paste + transactional apply ───
test("Wave2 #330: pasteRemoteConfigFromClipboard classifies errors and delegates persistence to transactional applyPastedConnectionConfig", async () => {
  const vaultNameMod = loadTs("lib/settings/vault_name.ts", () => ({}));
  const settingsViewMod = loadTs("views/settings-view.tsx", (id) => {
    if (id === "react" || id === "react/jsx-runtime") return { useState: noop, useEffect: noop, useRef: noop, useCallback: noop, jsx: noop, jsxs: noop, Fragment: Symbol() };
    if (id === "react-dom") return { createPortal: noop };
    if (id === "src/lib/utils/helpers_image") return { KofiImage: "", WXImage: "" };
    if (id === "src/lib/utils/helpers") return { dump: noop, showSyncNotice: noop };
    if (id === "../lib/settings/vault_name") return vaultNameMod;
    if (id === "./note-history/lucide-icon") return { LucideIcon: noop };
    if (id === "../i18n/lang") return { $: (k) => k, getLocale: () => "en" };
    return {};
  });

  // parseRemoteConfigText BOM & validation
  assert.deepEqual(
    { ...settingsViewMod.parseRemoteConfigText('\ufeff {"api":"https://a.test","apiToken":"tok-1","vault":"v1"} ') },
    { api: "https://a.test", apiToken: "tok-1", vault: "v1" },
  );
  assert.equal(settingsViewMod.parseRemoteConfigText('{"api":"","apiToken":"tok","vault":"v1"}'), null);
  assert.equal(settingsViewMod.parseRemoteConfigText('["not-object"]'), null);
  assert.equal(settingsViewMod.parseRemoteConfigText("not json"), null);

  let refreshed = 0;
  const makePlugin = (shouldFailSave = false) => ({
    settings: { api: "https://old.test", apiToken: "old-tok", vault: "old-vault" },
    wsSettingChange: false,
    settingTab: { refresh: () => { refreshed++; } },
    localStorageManager: { clearSyncTime: noop, getMetadata: () => 0, setMetadata: noop },
    saveSettings: async () => {
      if (shouldFailSave) throw new Error("Disk full");
    },
    reloadServices: noop,
  });

  // 1. Clipboard API missing -> clipboard_unavailable + allowManualInput: true
  const unavailable = await settingsViewMod.pasteRemoteConfigFromClipboard(makePlugin(), null);
  assert.equal(unavailable.status, "clipboard_unavailable");
  assert.equal(unavailable.allowManualInput, true);

  // 2. Clipboard permission denied -> clipboard_read_failed + allowManualInput: true
  const denied = await settingsViewMod.pasteRemoteConfigFromClipboard(makePlugin(), {
    readText: async () => { throw new Error("NotAllowedError"); },
  });
  assert.equal(denied.status, "clipboard_read_failed");
  assert.equal(denied.allowManualInput, true);

  // 3. Invalid JSON -> invalid_config + allowManualInput: false
  const invalid = await settingsViewMod.pasteRemoteConfigFromClipboard(makePlugin(), {
    readText: async () => "hello world",
  });
  assert.equal(invalid.status, "invalid_config");
  assert.equal(invalid.allowManualInput, false);

  // 4. Transactional rollback preserved when saveSettings throws!
  const failPlugin = makePlugin(true);
  const saveFail = await settingsViewMod.importRemoteConfigFromText(
    failPlugin,
    JSON.stringify({ api: "https://new.test", apiToken: "new-tok", vault: "new-vault" }),
  );
  assert.equal(saveFail.status, "save_failed");
  assert.equal(failPlugin.settings.api, "https://old.test", "failed persistence rolls back api");
  assert.equal(failPlugin.settings.apiToken, "old-tok", "failed persistence rolls back apiToken");
  assert.equal(failPlugin.settings.vault, "old-vault", "failed persistence rolls back vault");

  // 5. Valid manual JSON paste succeeds transactionally & refreshes settings tab
  const okPlugin = makePlugin(false);
  const ok = await settingsViewMod.importRemoteConfigFromText(
    okPlugin,
    JSON.stringify({ api: "https://new.test", apiToken: "new-tok", vault: "new-vault" }),
  );
  assert.equal(ok.status, "success");
  assert.equal(okPlugin.settings.api, "https://new.test");
  assert.equal(okPlugin.settings.apiToken, "new-tok");
  assert.equal(okPlugin.settings.vault, "new-vault");
  assert.equal(refreshed, 1);
});

// ─── 3. PR #334: Conflict list missing-local-note opens NoteHistoryModal + explicit remove button ───
test("Wave2 #334: missing local conflicted note drops conflict and opens NoteHistoryModal; removeConflictedPath removes explicitly", async () => {
  const notices = [];
  const historyOpened = [];
  const clearedRenameSources = [];
  let loadConflictImpl = async () => null;

  class FakeNoteHistoryModal {
    constructor(_app, _plugin, path) { this.path = path; }
    open() { historyOpened.push(this.path); }
  }
  class FakeConflictResolveModal {
    static activePaths = new Set();
    open() {}
  }

  const { MenuManager } = loadTs("lib/ui/menu_manager.ts", (id) => {
    if (id === "obsidian") return { Menu: class {}, MenuItem: class {}, setIcon: noop, Platform: {}, WorkspaceLeaf: class {}, normalizePath };
    if (id === "./sync_labels") return { oneWayLabel: () => "" };
    if (id === "../../views/confirm-modal") return { ConfirmModal: class {} };
    if (id === "../sync/operator") return {};
    if (id === "./menu_toggle") return { MenuToggleController: class {} };
    if (id === "../../views/note-history/history-modal") return { NoteHistoryModal: FakeNoteHistoryModal };
    if (id === "../../views/recycle-bin-modal") return { RecycleBinModal: class {} };
    if (id === "../utils/helpers") return { showSyncNotice: (msg, _d, opts) => notices.push({ msg, opts }), dumpError: noop };
    if (id === "../../views/share-modal") return { ShareModal: class {} };
    if (id === "../../views/about-modal") return { AboutModal: class {} };
    if (id === "../../views/conflict-resolve-modal") return { ConflictResolveModal: FakeConflictResolveModal };
    if (id === "../sync/config_conflict_manager") return { normalizeConfigConflictPath: (_p, path) => normalizePath(path) };
    if (id === "../../i18n/lang") return { $: (k, v) => v ? `${k}:${JSON.stringify(v)}` : k };
    if (id === "./status_bar_icons") return { isStatusBarIconEnabled: () => true };
    if (id === "./conflict_resolution") return { loadConflictData: (...args) => loadConflictImpl(...args) };
    if (id === "../sync/operator_note") return { clearRenameConflictSourceByNewPath: (_p, p) => clearedRenameSources.push(p) };
    return {};
  });

  const syncState = new SyncState();
  syncState.conflictedPaths.add("Notes/deleted-locally.md");
  syncState.conflictedPaths.add("Notes/remove-me.md");
  syncState.conflictedPaths.add("Notes/broken.md");

  let persistedPaths = null;
  let badgeUpdates = 0;
  const plugin = {
    app: {},
    syncState,
    localStorageManager: { setConflictedPaths: (s) => { persistedPaths = new Set(s); } },
    statusBarManager: { updateConflictBadge: () => { badgeUpdates++; } },
  };
  const mgr = new MenuManager(plugin);

  // 1. Missing local file -> drops stale conflict, notifies missing_local, opens NoteHistoryModal
  await mgr.openConflictResolverForPath("Notes/deleted-locally.md");
  assert.equal(syncState.conflictedPaths.has("Notes/deleted-locally.md"), false);
  assert.deepEqual(historyOpened, ["Notes/deleted-locally.md"]);
  assert(notices[0].msg.includes("ui.conflict.missing_local"));
  assert.equal(badgeUpdates, 1);

  // 2. Explicit remove button handler
  mgr.removeConflictedPath("Notes/remove-me.md");
  assert.equal(syncState.conflictedPaths.has("Notes/remove-me.md"), false);
  assert.equal(persistedPaths.has("Notes/remove-me.md"), false);
  assert(clearedRenameSources.includes("Notes/remove-me.md"));

  // 3. Load error -> notifies open_failed and releases activePaths lock
  loadConflictImpl = async () => { throw new Error("Snapshot corrupt"); };
  await mgr.openConflictResolverForPath("Notes/broken.md");
  assert(notices.at(-1).msg.includes("ui.conflict.open_failed"));
  assert.equal(FakeConflictResolveModal.activePaths.has("Notes/broken.md"), false);
});

// ─── 4. PR #333: notifySyncFailureOnce deduplicates notices per path per session ───
test("Wave2 #333: notifySyncFailureOnce notifies once per path per session and resets cleanly on disconnect", () => {
  const shown = [];
  const helpers = loadTs("lib/utils/helpers.ts", (id) => {
    if (id === "obsidian") return { setIcon: noop, Notice: class { constructor(m) { shown.push(m); } }, normalizePath, TFolder: FakeTFolder, Platform: { isMobile: false }, App: class {}, PluginManifest: {} };
    if (id === "../../i18n/lang") return { $: (k) => k };
    if (id === "../sync/sync_log_manager") return { SyncLogManager: createLogRecorder().SyncLogManager };
    if (id === "../helpers_obsidian_bypass") return { nativeFetch: noop, vaultDelete: noop, adapterRemove: noop, dump: noop, dumpError: noop, setLogEnabled: noop, logLevel: "off" };
    return {};
  });

  const pluginA = { settings: { isShowNotice: true } };
  const pluginB = { settings: { isShowNotice: true } };

  helpers.notifySyncFailureOnce(pluginA, "Notes/a.md", new Error("EACCES"));
  helpers.notifySyncFailureOnce(pluginA, "Notes//a.md", new Error("EACCES retry"));
  helpers.notifySyncFailureOnce(pluginA, "Notes/b.md", "ENOSPC");
  helpers.notifySyncFailureOnce(pluginB, "Notes/a.md", "other instance");
  assert.equal(shown.length, 3, "same normalized path deduped on pluginA; different path & pluginB notified");

  // Reset on reconnect/disconnect allows notifying once again in next session
  helpers.clearNotifiedSyncFailures(pluginA);
  helpers.notifySyncFailureOnce(pluginA, "Notes/a.md", "after reconnect");
  assert.equal(shown.length, 4, "notifies again after clearNotifiedSyncFailures");
});

// ─── 5. PR #335: Deep log redaction (redact_log.ts) + whitelisted sync diagnostics (sync_diagnostics.ts) ───
test("Wave2 #335: redact_log strips credentials, note content, binaries, vault paths, hosts, usernames, and vault names while preserving Error stack", () => {
  const redact = loadTs("lib/utils/redact_log.ts", () => ({}));
  const dbgMod = loadTs("lib/utils/debug_log_manager.ts", (id) => {
    if (id === "./redact_log") return redact;
    return {};
  });

  redact.setDiagnosticRedactionContext(() => ({
    vaultPath: "/Users/alice/Documents/Secret Vault",
    vaultName: "SecretVault",
    serverHosts: ["https://sync.private-domain.example:8443/api", "10.20.30.40"],
  }));

  try {
    const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NSJ9.signature123";
    const sampleText = [
      `GET https://user:superpass@sync.private-domain.example:8443/api/note?token=mySecretTok&vault=SecretVault`,
      `Authorization: Bearer ${jwt}`,
      `Cookie: sid=abc123; csrf=xyz`,
      `Failed at /Users/alice/Documents/Secret Vault/diary.md and /home/bob/work.md and C:\\Users\\carol\\file.txt`,
      `Host 10.20.30.40 refused vault SecretVault (keep SecretVault-notes.md)`,
      `-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----`,
    ].join("\n");

    const out = redact.redactDiagnosticText(sampleText);
    assert(!out.includes("superpass"), "URL password redacted");
    assert(!out.includes("mySecretTok"), "URL query token redacted");
    assert(!out.includes(jwt), "JWT & Bearer token redacted");
    assert(!out.includes("sid=abc123"), "Cookie header redacted");
    assert(!out.includes("sync.private-domain.example"), "server host redacted");
    assert(!out.includes("10.20.30.40"), "bare server host redacted");
    assert(!out.includes("/Users/alice/Documents/Secret Vault"), "vaultPath redacted");
    assert(!out.includes("alice") && !out.includes("bob") && !out.includes("carol"), "OS usernames redacted");
    assert(!out.includes("MIIEowIBAAKCAQEA"), "private key block redacted");
    assert(out.includes("[vault-path]/diary.md"), "vault path replaced with placeholder");
    assert(out.includes("[server]"), "server host replaced with placeholder");
    assert(out.includes("SecretVault-notes.md"), "hyphenated filename containing vaultName preserved");
    assert(out.includes("refused vault [vault]"), "standalone vaultName redacted");

    // Structured object redaction + binary + circular + Error stack preservation
    const err = new Error("Connect to https://sync.private-domain.example?apiToken=abc failed at /Users/alice/Documents/Secret Vault/a.md");
    const obj = {
      apiToken: "raw-token",
      content: "My private diary body",
      localContent: "Local secret",
      vault: "SecretVault",
      bytes: new Uint8Array([1, 2, 3, 4]),
      err,
      okCount: 42,
    };
    obj.self = obj;
    const formatted = redact.formatDiagnostic(obj);
    assert(!formatted.includes("raw-token"));
    assert(!formatted.includes("My private diary body"));
    assert(!formatted.includes("Local secret"));
    assert(formatted.includes("[redacted]"));
    assert(formatted.includes("[content omitted]"));
    assert(formatted.includes("[binary omitted]"));
    assert(formatted.includes("[circular]"));
    assert(formatted.includes("Error: Connect to https://[server]?apiToken=[redacted]"));
    assert(formatted.includes("42"));

    // DebugLogManager integrates formatDiagnostic on write & getRedactedLogs on export
    const mgr = dbgMod.DebugLogManager.getInstance();
    mgr.clearLogs();
    mgr.addLog("Auth failed", { token: "top-secret", content: "private note", vault: "SecretVault" });
    const exported = mgr.getRedactedLogs().join("\n");
    assert(!exported.includes("top-secret"));
    assert(!exported.includes("private note"));
    assert(!exported.includes("SecretVault"));
    assert(exported.includes("[redacted]"));
  } finally {
    redact.setDiagnosticRedactionContext(null);
  }
});

test("Wave2 #335: sync_diagnostics emits strictly whitelisted counts/enums and leaks zero paths, URLs, tokens, or raw errors", async () => {
  const diag = loadTs("lib/sync/sync_diagnostics.ts", (id) => {
    if (id === "../../i18n/lang") return { $: key => key };
    if (id === "obsidian") return { Platform: { isMobile: false, isLinux: true } };
    if (id === "../helpers_obsidian_bypass") return { dump: noop };
    return {};
  });
  diag.resetSyncDiagnostics();

  const fakePlugin = {
    manifest: { version: "3.3.0" },
    app: { version: "1.8.0" },
    settings: {
      api: "https://secret-host.internal",
      apiToken: "tok-super-secret",
      vault: "MyPrivateVault",
      syncEnabled: true,
      manualSyncEnabled: false,
      readonlySyncEnabled: false,
      configSyncEnabled: true,
      offlineDeleteSyncEnabled: true,
      cloudPreviewEnabled: false,
      logEnabled: "internal",
    },
    localStorageManager: {
      getMetadata: (k) => k === "isInitSync" ? true : 12345,
    },
    fileHashManager: { getStats: () => ({ totalFiles: 250 }) },
    pendingNoteModifies: new Map([["secret/path.md", "h1"]]),
    syncState: {
      conflictedPaths: new Set(["secret/conflict.md"]),
      negotiated: true,
      syncUpChunkNum: 100,
      syncDownChunkNum: 50,
      pipelineWindowUp: 4,
      pipelineWindowDown: 2,
      serverProtocolVersion: 3,
    },
  };

  diag.recordStartupState(fakePlugin);
  diag.mirrorSyncLog({
    action: "SyncSummary",
    status: "error",
    message: JSON.stringify({
      syncType: "incremental",
      hasChanges: true,
      stalled: true,
      failed: 2,
      note: { upload: 1, modify: 3, delete: 0 },
      file: { upload: 0, modify: 1, delete: 0 },
      config: { upload: 0, modify: 0, delete: 0 },
      secretExtraField: "MUST_NOT_APPEAR",
    }),
  });
  diag.mirrorSyncLog({
    action: "NoteModifyConflict",
    status: "error",
    path: "Private/Diary/2026-12-26.md",
    message: "raw token=abc123 error on https://secret-host.internal",
  });

  const text = diag.buildSyncDiagnosticsText(fakePlugin);
  assert(text.includes("Plugin: 3.3.0"));
  assert(text.includes("Obsidian: 1.8.0 (Linux)"));
  assert(text.includes('"hashEntries":250'));
  assert(text.includes('"pendingNoteModifies":1'));
  assert(text.includes('"serverProtocolVersion":3'));
  assert(text.includes('"stalled":true'));
  assert(text.includes('"category":"note","conflict":true'));

  // Zero PII / secret leaks!
  for (const forbidden of [
    "secret-host.internal",
    "tok-super-secret",
    "MyPrivateVault",
    "Private/Diary/2026-12-26.md",
    "secret/path.md",
    "secret/conflict.md",
    "MUST_NOT_APPEAR",
    "abc123",
  ]) {
    assert(!text.includes(forbidden), `diagnostics MUST NOT leak ${forbidden}`);
  }
});

// ─── 6. All 5 Locales parity + zero Chinese in en.ts ──────────────────────────
test("Wave2 i18n: all 15 new keys exist in all 5 locales and en.ts has zero Chinese", () => {
  const requiredKeys = [
    "ui.log.action.FileDownloadRecover",
    "ui.log.download_recover_retry",
    "ui.log.download_recover_exhausted",
    "setting.remote.clipboard_unavailable",
    "setting.remote.clipboard_read_failed",
    "setting.remote.invalid_config",
    "setting.remote.manual_paste_hint",
    "setting.remote.manual_paste_placeholder",
    "setting.remote.manual_paste_apply",
    "ui.conflict.missing_local",
    "ui.conflict.open_failed",
    "ui.conflict.remove_from_list",
    "setting.support.copy_diagnostics",
    "setting.support.copy_diagnostics_desc",
    "setting.support.copy_diagnostics_failed",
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

test("#344 download commits at the renamed path before or after receiving the session ID", async () => {
  const { opFile } = loadOperatorFile();
  for (const beforeReply of [true, false]) {
    const fx = makeFilePlugin();
    const sid = "32323232-2222-4222-8222-222222222222";
    const oldPath = "media/old.bin", path = "media/new.bin";
    const info = { path: oldPath, pathHash: "ph", contentHash: "ab:3", size: 3, mtime: 9000, ctime: 8000 };
    const rename = () => opFile.receiveFileSyncRename({ oldPath, path, contentHash: info.contentHash }, fx.plugin);
    await opFile.receiveFileSyncUpdate(info, fx.plugin);
    if (beforeReply) await rename();
    await opFile.receiveFileSyncChunkDownload({ ...info, sessionId: sid, chunkSize: 3, totalChunks: 1, window: false }, fx.plugin);
    if (!beforeReply) await rename();
    await opFile.handleFileChunkDownload(makeBinaryFrame(sid, 0, Uint8Array.of(7, 8, 9)), fx.plugin);
    assert.deepEqual([...fx.files.get(path).bytes], [7, 8, 9]);
    assert.equal(fx.files.has(oldPath), false);
    assert.equal(fx.hashMap.has(oldPath), false);
    assert.equal(fx.hashMap.get(path)?.hash, info.contentHash);
    assert.equal(fx.plugin.fileDownloadSessions.size, 0);
  }
});

test("#346 a second write interruption preserves the recovery budget only for the same version", async () => {
  const { opFile } = loadOperatorFile();
  const path = "media/retry.bin", chunkSize = 3 * 1024 * 1024;
  const sessionId = "44444444-2222-4222-8222-222222222222";
  const version = { size: chunkSize * 2, mtime: 8000, ctime: 7000, contentHash: "srv" };
  for (const same of [true, false]) {
    const fx = makeFilePlugin({ failAppendAtChunk: 1 });
    const previous = { ...version, attempts: 3, lastAttemptAt: Date.now(), startedAt: 30 };
    if (!same) previous.contentHash = "older";
    fx.pendingStore.set("pendingDownloadCommits", new Map([[path, JSON.stringify(previous)]]));
    await opFile.receiveFileSyncUpdate({ ...version, path, pathHash: "ph" }, fx.plugin);
    await opFile.receiveFileSyncChunkDownload({ ...version, path, sessionId, chunkSize, totalChunks: 2, window: false }, fx.plugin);
    for (let i = 0; i < 2; i++) {
      await opFile.handleFileChunkDownload(makeBinaryFrame(sessionId, i, new Uint8Array(chunkSize).fill(i + 1)), fx.plugin);
    }
    assert.equal(fx.files.get(path).bytes.byteLength, chunkSize);
    const marker = JSON.parse(fx.pendingStore.get("pendingDownloadCommits").get(path));
    assert.equal(marker.contentHash, version.contentHash);
    assert.equal(marker.attempts, same ? 3 : undefined);
    assert.equal(marker.lastAttemptAt, same ? previous.lastAttemptAt : undefined);
    assert.equal(await opFile.recoverInterruptedDownloads(fx.plugin), same ? 0 : 1);
    opFile.resetFileDownloadSessions(fx.plugin, false);
  }
});

for (const orphan of ["matching", "distinct"]) test(`streaming: local rename stops appends and checks the ${orphan} old-path file`, async () => {
  const { opFile } = loadOperatorFile();
  const fx = makeFilePlugin();
  const path = "media/partial.bin", to = "media/moved.bin", sid = "33333333-3333-4333-8333-333333333333";
  const chunkSize = 2 * 1024 * 1024, size = 3 * chunkSize;
  const revision = "sha256:" + "c".repeat(64);
  const info = { path, contentHash: "sample", size, mtime: 5000, ctime: 4000 };
  const vault = fx.plugin.app.vault, append = vault.appendBinary;
  fx.plugin.syncOutbox = { protected: () => false, deferPush: noop, movingFile: (a, b) => a === path && b === to, wake: noop };
  vault.appendBinary = async (...args) => {
    await append(...args);
    const file = fx.files.get(path);
    file.path = to;
    fx.files.delete(path);
    fx.files.set(to, file);
    opFile.movePartialDownload(fx.plugin, path, to);
    const stray = new Uint8Array(args[1].slice(0));
    if (orphan === "distinct") stray[stray.length - 1] ^= 1;
    fx.files.set(path, new FakeTFile(path, stray, 3000, 3000));
  };
  await opFile.receiveFileSyncUpdate({ ...info, pathHash: "ph", lastTime: 5000, revision }, fx.plugin);
  await opFile.receiveFileSyncChunkDownload({ ...info, sessionId: sid, chunkSize, totalChunks: 3, window: false }, fx.plugin);
  for (let i = 0; i < 3; i++) await opFile.handleFileChunkDownload(makeBinaryFrame(sid, i, new Uint8Array(chunkSize).fill(i)), fx.plugin);
  assert.equal(fx.appendCalls.length, 1);
  assert.equal(fx.files.get(to).bytes.byteLength, 2 * chunkSize);
  assert.equal(fx.files.has(path), orphan === "distinct");
  assert.equal(opFile.hasPendingDownloadCommit(fx.plugin, path), false);
  assert.equal(opFile.hasPendingDownloadCommit(fx.plugin, to), true);
  assert.equal(opFile.replacedPartialDownload(fx.plugin, to), false);
  assert.equal(opFile.partialDownloadNeedsReview(fx.plugin, to), true);
  assert.equal(await opFile.recoverInterruptedDownloads(fx.plugin, to), 0);
  assert.equal(fx.hashMap.has(path) || fx.hashMap.has(to), false);
  assert.equal(JSON.parse(fx.pendingStore.get("pendingDownloadCommits").get(to)).revision, revision);
});

test("streaming >15 MiB retains the complete plaintext digest for later safe deletion", async () => {
  const { opFile } = loadOperatorFile();
  const fx = makeFilePlugin();
  const path = "media/boundary.bin", sessionId = "11111111-1111-4111-8111-111111111112";
  const chunkSize = 5 * 1024 * 1024;
  const info = { path, size: 3 * chunkSize + 1, mtime: 5000, ctime: 4000, contentHash: "sample" };
  await opFile.receiveFileSyncUpdate({ ...info, pathHash: "ph", lastTime: 5000 }, fx.plugin);
  await opFile.receiveFileSyncChunkDownload({ ...info, sessionId, chunkSize, totalChunks: 4, window: false }, fx.plugin);
  const expected = createHash("sha256");
  for (let i = 0; i < 4; i++) {
    const bytes = new Uint8Array(i === 3 ? 1 : chunkSize).fill(11 + i);
    expected.update(bytes);
    await opFile.handleFileChunkDownload(makeBinaryFrame(sessionId, i, bytes), fx.plugin);
  }
  assert.equal(fx.appendCalls.length, 3);
  assert.equal(fx.hashMap.get(path)?.digest, expected.digest("hex"));
});

test("feedback distinguishes observed facts, user experience and unknowns without copying private log fields", async () => {
  const dict = loadTs("i18n/locales/zh-CN.ts", () => ({}));
  for (const locale of ["en", "zh-TW", "ja", "ko"]) {
    const other = loadTs(`i18n/locales/${locale}.ts`, () => ({})).default;
    const fields = text => (text.match(/\$\{\w+\}/g) ?? []).sort();
    for (const key of Object.keys(dict.default).filter(key => key.startsWith("diag."))) {
      assert.ok(other[key], `${locale} missing ${key}`);
      assert.deepEqual(fields(other[key]), fields(dict.default[key]), `${locale} placeholders for ${key}`);
    }
  }
  const lang = loadTs("i18n/lang.ts", id => id === "obsidian" ? {moment: {locale: () => "zh-cn"}} : dict);
  const diag = loadTs("lib/sync/sync_diagnostics.ts", id => {
    if (id === "obsidian") return {Platform: {isMobile: true}};
    if (id === "../../i18n/lang") return lang;
    return {dump: noop};
  }, {navigator: {clipboard: {writeText: async () => { throw Error("blocked"); }}}});
  const queue = {backend: "indexedDB", copies: 1, failures: 0, pending: 0, jobs: 2, events: []};
  const p = {
    syncOutbox: {diagnostics: () => queue},
    websocket: {isConnected: () => false},
    settings: {apiToken: "private", readonlySyncEnabled: true},
    syncState: {pendingNoteModifies: new Map([["private.md", "secret"]])},
    conflictChoices: {diagnostics: () => ({waiting: 2, sessionOnly: 1, review: 1, path: "private"})},
  };
  diag.mirrorSyncLog({action: "NoteCommitRenameAck", status: "error", type: "receive", code: 409, cause: "target_exists", message: "private"});
  diag.mirrorSyncLog({action: "NoteDeletePrivate", status: "warning", type: "private", cause: "secret", code: 123456});
  diag.mirrorSyncLog({action: "ScanRetry", status: "error", message: "private"});
  diag.mirrorSyncLog({action: "SyncSummary", status: "warning", message: JSON.stringify({warned: 3, deferred: 4, direction: "push", path: "secret"})});
  const {text, summary} = diag.buildSyncReport(p, true);
  assert.match(text, /预期的行为或体验/);
  assert.match(text, /哪里不方便/);
  assert.doesNotMatch(text, /private|secret|123456|\$\{|NoteDeletePrivate/i);
  assert.match(text, /"operation":"Rename","source":"receive","code":409,"cause":"target_exists"/);
  assert.match(text, /"direction":"push"/);
  assert.match(text, /"pending":\{"note":1/);
  assert.match(summary, /IndexedDB 写入已确认/);
  assert.match(summary, /尽快重连服务器/);
  p.conflictChoices.diagnostics = () => ({review: 1, interrupted: 1, reasons: {verification: 1, extra: "private"}});
  const interrupted = diag.buildSyncReport(p);
  assert.match(interrupted.summary, /无法说明服务器是否已处理/);
  assert.match(interrupted.summary, /未能确认原选择/);
  assert.doesNotMatch(interrupted.text, /private/);
  assert.match(summary, /仅在本次会话中保留/);
  assert.match(summary, /文件检索待重试/);
  assert.match(summary, /警告 3 项，暂缓 4 项/);
  assert.doesNotMatch(diag.buildSyncDiagnosticsText(p), /预期的行为/);
  queue.pending = 1;
  queue.copyUnconfirmed = true;
  assert.match(diag.buildSyncReport(p).summary, /尚未确认/);
  queue.failures++;
  queue.events.push({error: "QuotaExceededError"});
  const failure = diag.buildSyncReport(p).summary;
  assert.match(failure, /配额不足/);
  assert.match(failure, /完整恢复尚不确定/);
  assert.doesNotMatch(failure, /写入已确认/);
  assert.equal(await diag.copySyncDiagnostics(p), false);
  diag.resetSyncDiagnostics();
  assert.match(diag.buildSyncReport({syncOutbox: {diagnostics: () => {throw Error("private");}}}).summary, /不能据此判断队列为空/);
  assert.match(diag.buildSyncReport({syncOutbox: {diagnostics: () => ({backend: "desktop", events: []})}}).summary, /不足以判断原因/);
});
