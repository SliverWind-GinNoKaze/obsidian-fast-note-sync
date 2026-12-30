// Run with: node --test tests/risk-4-sync-event-defer.test.mjs
// Regression tests for Risk #4: Live vault events racing active isSyncing round.
import { waveModules } from "./wave-fixture.mjs";
import { vnextProtocol } from "./vnext-protocol-loader.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const noop = () => {};
const testDocument = { addEventListener: noop, removeEventListener: noop, visibilityState: "visible" };

class TFile {
  constructor(filePath, content = "", mtime = 100) {
    this.path = filePath;
    this.name = filePath.split("/").pop();
    this.extension = this.name.includes(".") ? this.name.split(".").pop() : "";
    this.content = content;
    this.stat = { mtime, ctime: mtime, size: Buffer.byteLength(String(content)) };
  }
}

class TFolder {
  constructor(folderPath) {
    this.path = folderPath;
  }
}

function normalizePath(value) {
  return String(value).replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
}

function loadTsModule(relPath, customStubs = {}) {
  const fullPath = path.resolve(process.cwd(), relPath);
  const src = fs.readFileSync(fullPath, "utf8");
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: fullPath,
  });
  const mod = { exports: {} };
  const stubs = {
    ...waveModules,
    "./vnext_protocol": vnextProtocol,
    obsidian: {
      TFile,
      TFolder,
      TAbstractFile: class {},
      normalizePath,
      Platform: { isMobile: false },
    },
    "../../i18n/lang": { $: (k) => k },
    "./sync_log_manager": {
      SyncLogManager: {
        getInstance: () => ({
          addLog: noop,
          addOrUpdateLog: noop,
          resolveFailures: noop,
        }),
      },
    },
    ...customStubs,
  };
  const customRequire = (spec) => {
    if (Object.prototype.hasOwnProperty.call(stubs, spec)) return stubs[spec];
    throw new Error(`Unstubbed require(${spec}) from ${relPath}`);
  };
  const windowObj = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (id) => clearInterval(id),
    addEventListener: noop,
    removeEventListener: noop,
  };
  vm.runInNewContext(
    outputText,
    {
      exports: mod.exports,
      module: mod,
      require: customRequire,
      console,
      window: windowObj,
      document: testDocument, activeDocument: testDocument,
      WebSocket: { OPEN: 1 },
      performance,
      TextEncoder,
    },
    { filename: fullPath },
  );
  return mod.exports;
}

function createHarness() {
  const calls = {
    noteModify: [],
    fileModify: [],
    noteDelete: [],
    fileDelete: [],
    noteRename: [],
    fileRename: [],
    folderModify: [],
    folderDelete: [],
    folderRename: [],
  };

  const { EventManager } = loadTsModule("src/lib/utils/events_manager.ts", {
    "./helpers": {
      dump: noop,
      dumpError: noop,
      configIsPathExcluded: () => false,
      getConfigSyncCustomDirs: () => [],
      isPathInConfigSyncDirs: () => false,
    },
    "../sync/operator_note": {
      noteModify: async (file) => { calls.noteModify.push(file.path); },
      noteDelete: async (file) => { calls.noteDelete.push(file.path); },
      noteRename: async (file, oldPath) => { calls.noteRename.push({ from: oldPath, to: file.path }); },
      noteDeleteByPath: async (filePath) => { calls.noteDelete.push(filePath); },
    },
    "../sync/operator_file": {
      fileModify: async (file) => { calls.fileModify.push(file.path); },
      fileDelete: async (file) => { calls.fileDelete.push(file.path); },
      fileRename: async (file, oldPath) => { calls.fileRename.push({ from: oldPath, to: file.path }); },
      fileDeleteByPath: async (filePath) => { calls.fileDelete.push(filePath); },
    },
    "../sync/operator_folder": {
      folderModify: async (folder) => { calls.folderModify.push(folder.path); },
      folderDelete: async (folder) => { calls.folderDelete.push(folder.path); },
      folderRename: async (folder, oldPath) => { calls.folderRename.push({ from: oldPath, to: folder.path }); },
    },
    "../sync/operator_config": {
      configShouldSyncFile: () => true,
    },
    "../../views/note-history/history-modal": { NoteHistoryModal: class {} },
    "../../views/share-modal": { ShareModal: class {} },
  });

  const vaultFiles = new Map();
  const ignored = new Set();
  const lastSyncPathDeleted = new Set();
  const lastSyncPathRenamed = new Set();

  const plugin = {
    isSyncing: false,
    settings: {
      syncEnabled: true,
      readonlySyncEnabled: false,
      manualSyncEnabled: false,
      offlineDeleteSyncEnabled: true,
      syncUpdateDelay: 0,
      configSyncEnabled: true,
    },
    websocket: { isAuth: true, oneWayPending: false },
    syncState: { direction: undefined },
    app: {
      vault: {
        configDir: ".obsidian",
        getAbstractFileByPath: (p) => vaultFiles.get(p) ?? null,
      },
    },
    isIgnoredFile: (p) => ignored.has(normalizePath(p)),
    lastSyncPathDeleted,
    lastSyncPathRenamed,
  };

  const em = new EventManager(plugin);
  return { em, plugin, calls, vaultFiles, ignored, lastSyncPathDeleted, lastSyncPathRenamed };
}

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

test("watchModify and watchDelete defer and coalesce per path during isSyncing, then flush when sync finishes", async () => {
  const { em, plugin, calls, vaultFiles, ignored, lastSyncPathDeleted } = createHarness();
  const noteA = new TFile("a.md", "v1");
  const noteB = new TFile("b.md", "gone");
  const noteC = new TFile("c.md", "deleted");
  const binD = new TFile("d.png", "bytes");
  const ignoredNote = new TFile("downloaded.md", "remote");
  const ignoredDelete = new TFile("remote-del.md", "remote");
  vaultFiles.set(noteA.path, noteA);
  vaultFiles.set(binD.path, binD);
  vaultFiles.set(ignoredNote.path, ignoredNote);
  ignored.add(ignoredNote.path);
  lastSyncPathDeleted.add(ignoredDelete.path);

  plugin.isSyncing = true;

  // Repeated edits to same path coalesce into a single deferred modify.
  em.watchModify(noteA);
  em.watchModify(noteA);
  em.watchModify(noteA);
  // Modify for a file that disappears before flush must be skipped on flush.
  em.watchModify(noteB);
  // Modify then delete on same path coalesces to delete.
  em.watchModify(noteC);
  em.watchDelete(noteC);
  // Binary attachment modify also defers.
  em.watchModify(binD);
  // Sync-originated echoes must NOT be deferred.
  em.watchModify(ignoredNote);
  em.watchDelete(ignoredDelete);

  await flushMicrotasks();
  assert.deepEqual(calls.noteModify, [], "watchModify must not run while isSyncing=true");
  assert.deepEqual(calls.fileModify, [], "binary watchModify must not run while isSyncing=true");
  assert.deepEqual(calls.noteDelete, [], "watchDelete must not run while isSyncing=true");

  // Guard checks: flush while blocked must NOT drop queued events.
  em.flushDeferredVaultEvents();
  assert.deepEqual(calls.noteModify, []);

  plugin.isSyncing = false;
  plugin.websocket.isAuth = false;
  em.flushDeferredVaultEvents();
  assert.deepEqual(calls.noteModify, []);

  plugin.websocket.isAuth = true;
  plugin.settings.manualSyncEnabled = true;
  em.flushDeferredVaultEvents();
  assert.deepEqual(calls.noteModify, []);

  plugin.settings.manualSyncEnabled = false;
  plugin.settings.readonlySyncEnabled = true;
  em.flushDeferredVaultEvents();
  assert.deepEqual(calls.noteModify, []);

  // Sync-originated ignores cleared after round; echoes still must not have been queued.
  ignored.clear();
  lastSyncPathDeleted.clear();

  plugin.settings.readonlySyncEnabled = false;
  em.flushDeferredVaultEvents();
  await flushMicrotasks();

  assert.deepEqual(calls.noteModify, ["a.md"], "coalesced modify runs once and missing b.md is skipped");
  assert.deepEqual(calls.fileModify, ["d.png"], "deferred binary modify runs on flush");
  assert.deepEqual(calls.noteDelete, ["c.md"], "modify+delete coalesced to delete and ignored delete did not queue");
});

test("chained watchRename during isSyncing collapses A->B->C to A->C and skips simultaneous modify", async () => {
  const { em, plugin, calls, vaultFiles } = createHarness();
  const fileB = new TFile("b.md", "content");
  const fileC = new TFile("c.md", "content");
  const fileX = new TFile("x.md", "content");
  const fileY = new TFile("y.md", "content");
  vaultFiles.set("c.md", fileC);
  vaultFiles.set("x.md", fileX);

  plugin.isSyncing = true;

  // A -> B followed by accompanying modify on B, then B -> C.
  em.watchRename(fileB, "a.md");
  em.watchModify(fileB);
  em.watchRename(fileC, "b.md");
  em.watchModify(fileC);

  // X -> Y -> X cancels out cleanly.
  em.watchRename(fileY, "x.md");
  em.watchRename(fileX, "y.md");

  await flushMicrotasks();
  assert.deepEqual(calls.noteRename, []);
  assert.deepEqual(calls.noteModify, []);

  plugin.isSyncing = false;
  em.flushDeferredVaultEvents();
  await flushMicrotasks();

  assert.deepEqual(calls.noteRename, [{ from: "a.md", to: "c.md" }]);
  assert.deepEqual(calls.noteModify, []);
});

test("live events execute immediately when isSyncing=false with zero regression", async () => {
  const { em, plugin, calls, vaultFiles } = createHarness();
  const note = new TFile("live.md", "hello");
  const deleted = new TFile("live-del.md", "bye");
  const renamed = new TFile("live-new.md", "moved");
  vaultFiles.set(note.path, note);
  vaultFiles.set(renamed.path, renamed);

  plugin.isSyncing = false;

  em.watchModify(note);
  em.watchDelete(deleted);
  em.watchRename(renamed, "live-old.md");
  await flushMicrotasks();

  assert.deepEqual(calls.noteModify, ["live.md"]);
  assert.deepEqual(calls.noteDelete, ["live-del.md"]);
  assert.deepEqual(calls.noteRename, [{ from: "live-old.md", to: "live-new.md" }]);
});

test("clearPendingEvents clears deferred vault events cleanly", async () => {
  const { em, plugin, calls, vaultFiles } = createHarness();
  const note = new TFile("queued.md", "data");
  vaultFiles.set(note.path, note);

  plugin.isSyncing = true;
  em.watchModify(note);
  em.watchDelete(new TFile("queued-del.md", "data"));

  em.clearPendingEvents();
  plugin.isSyncing = false;
  em.flushDeferredVaultEvents();
  await flushMicrotasks();

  assert.deepEqual(calls.noteModify, []);
  assert.deepEqual(calls.noteDelete, []);
});

test("operator checkSyncCompletion and non-silent cancelSync flush deferred vault events", async () => {
  const op = loadTsModule("src/lib/sync/operator.ts", {
    "./mirror": { prepareMirror: noop },
    "./operator_file": {
      fileModify: noop, receiveFileUpload: noop, receiveFileSyncUpdate: noop, receiveFileSyncDelete: noop,
      receiveFileSyncMtime: noop, receiveFileSyncChunkDownload: noop, receiveFileSyncEnd: noop,
      checkAndUploadAttachments: noop, receiveFileSyncRename: noop, receiveFileRenameAck: noop,
      receiveFileUploadAck: noop, receiveFileDeleteAck: noop, isPluginUnloading: false,
      resetFileDownloadSessions: noop, failStalledFileDownloadSessions: noop,
    },
    "../utils/helpers": {
      hashQueue: null, hashContent: (s) => s, hashContentAsync: async (s) => s,
      dump: noop, dumpError: noop, isPathExcluded: () => false, isFolderSyncPathExcluded: () => false,
      configIsPathExcluded: () => false, isPathInConfigSyncDirs: () => false, getConfigSyncCustomDirs: () => [],
      generateUUID: () => "ctx-1", showSyncNotice: noop, isLargeBinarySyncRisk: () => false,
      describeBinarySyncLimit: () => "", hashFileWithSize: async () => ({ hash: "", size: 0 }),
      formatFileSize: () => "", yieldToMain: async () => {}, conflictDirectory: () => "",
      conflictBackupStem: () => "", sleep: async () => {},
    },
    "./operator_config": {
      configModify: noop, receiveConfigSyncModify: noop, receiveConfigUpload: noop,
      receiveConfigSyncMtime: noop, receiveConfigSyncDelete: noop, receiveConfigSyncEnd: noop,
      configRead: noop, readStableConfigSnapshot: noop, configAllPaths: noop,
      configShouldSyncFile: () => false, receiveConfigSyncClear: noop,
      receiveConfigModifyAck: noop, receiveConfigDeleteAck: noop,
    },
    "./operator_note": {
      noteModify: noop, receiveNoteSyncModify: noop, receiveNoteUpload: noop,
      receiveNoteSyncMtime: noop, receiveNoteSyncDelete: noop, receiveNoteSyncEnd: noop,
      receiveNoteSyncRename: noop, receiveNoteModifyAck: noop, receiveNoteRenameAck: noop,
      receiveNoteDeleteAck: noop,
    },
    "../utils/types": {},
    "./operator_folder": {
      receiveFolderSyncModify: noop, receiveFolderSyncDelete: noop, receiveFolderSyncRename: noop,
      receiveFolderSyncEnd: noop, receiveFolderModifyAck: noop, receiveFolderRenameAck: noop,
      receiveFolderDeleteAck: noop,
    },
    "../storage/file_cloud_preview": { FileCloudPreview: class {} },
    "./websocket_action": {},
    "./sync_progress_tracker": {},
    "../../views/confirm-modal": { ConfirmModal: class {} },
  });

  let flushCount = 0;
  const makeOperatorPlugin = () => ({
    isSyncing: true,
    isSyncRequesting: false,
    expectedSyncCount: 1,
    manualLogRound: false,
    settings: { syncEnabled: true, configSyncEnabled: false, isShowNotice: false, cloudPreviewEnabled: false },
    websocket: { isAuth: true, isConnected: () => true, ws: { readyState: 1, bufferedAmount: 0 } },
    syncState: {
      activeSyncContext: "ctx-1",
      direction: undefined,
      currentSyncType: "incremental",
      progressCheckIntervalId: null,
      appliedNote: { upload: 0, modify: 0, delete: 0 },
      appliedFile: { upload: 0, modify: 0, delete: 0 },
      appliedConfig: { upload: 0, modify: 0, delete: 0 },
      offlineGuardSkippedThisRound: false,
      pendingSyncEndTimestamps: {},
      newConflictedPathsThisRound: new Set(),
      pendingNotePushPageIndex: new Map(),
      pendingFilePushPageIndex: new Map(),
      pendingConfigPushPageIndex: new Map(),
      pendingNotePushPaths: new Set(),
      pendingConfigPushPaths: new Set(),
      pendingNoteSendSnapshots: new Map(),
      pendingFileSendSnapshots: new Map(),
    },
    noteSyncTasks: { failed: 0 },
    fileSyncTasks: { failed: 0 },
    folderSyncTasks: { failed: 0 },
    configSyncTasks: { failed: 0 },
    fileDownloadSessions: new Map(),
    syncPageStateMap: new Map(),
    pendingFileRenames: [],
    pendingNoteRenames: new Map(),
    pendingDeleteNotePaths: new Set(),
    pendingDeleteFilePaths: new Set(),
    pendingDeleteFolderPaths: new Set(),
    pendingDeleteConfigPaths: new Set(),
    pendingNoteDeleteAcks: new Set(),
    pendingFileDeleteAcks: new Set(),
    pendingConfigDeleteAcks: new Set(),
    pendingConfigModifies: new Map(),
    pendingNoteModifies: new Map(),
    pendingUploadHashes: new Map(),
    concurrencyLimiter: { clear: noop },
    localStorageManager: { getMetadata: () => 0, setMetadata: noop, clearPending: noop },
    progressTracker: {
      getLastActivityTime: () => Date.now(),
      getPhase: () => "download",
      isTypeFullyDone: () => true,
      getOverallPct: () => 100,
      hasIncompleteDownload: () => false,
      getActiveTypes: () => ["note", "file", "folder"],
      forceComplete: noop,
    },
    statusBarManager: { updateConflictBadge: noop },
    configManager: { flushPendingChanges: async () => {} },
    eventManager: { flushDeferredVaultEvents: () => { flushCount++; } },
    resetSyncTasks: noop,
    updateStatusBar: noop,
  });

  // 1. Normal completion flushes deferred vault events after isSyncing becomes false.
  const pComplete = makeOperatorPlugin();
  await op.checkSyncCompletion(pComplete, undefined, Date.now(), "ctx-1");
  assert.equal(pComplete.isSyncing, false);
  assert.equal(flushCount, 1);

  // 2. Non-silent cancelSync while connected/authed flushes deferred vault events.
  const pCancel = makeOperatorPlugin();
  op.cancelSync(pCancel, false);
  assert.equal(pCancel.isSyncing, false);
  assert.equal(flushCount, 2);

  // 3. Silent cancelSync (e.g. unload / disconnect) does NOT flush deferred vault events.
  const pSilent = makeOperatorPlugin();
  op.cancelSync(pSilent, true);
  assert.equal(pSilent.isSyncing, false);
  assert.equal(flushCount, 2);
});

test("flushDeferredVaultEvents replays file/note deletes before nested folder deletes bottom-up", async () => {
  const { em, plugin, calls } = createHarness();
  plugin.isSyncing = true;

  // Defer in worst-case parent-first order
  em.watchDelete(new TFolder("docs"));
  em.watchDelete(new TFolder("docs/ch1"));
  em.watchDelete(new TFolder("docs/ch1/edit.assets"));
  em.watchDelete(new TFile("docs/ch1/edit.assets/1.png", "bin"));
  em.watchDelete(new TFile("docs/ch1/edit.md", "md"));

  assert.deepEqual(calls.fileDelete, []);
  assert.deepEqual(calls.noteDelete, []);
  assert.deepEqual(calls.folderDelete, []);

  plugin.isSyncing = false;
  em.flushDeferredVaultEvents();
  await flushMicrotasks();

  // File & note deletes start immediately, while folder deletes wait for burst delay (120ms)
  assert.deepEqual(calls.fileDelete, ["docs/ch1/edit.assets/1.png"]);
  assert.deepEqual(calls.noteDelete, ["docs/ch1/edit.md"]);
  assert.deepEqual(calls.folderDelete, [], "folder deletes must yield head start to file/note deletes");

  await new Promise((r) => setTimeout(r, 170));
  assert.deepEqual(
    calls.folderDelete,
    ["docs/ch1/edit.assets", "docs/ch1", "docs"],
    "nested folder deletes flush strictly deepest-first (bottom-up)"
  );
});

test("EventManager exposes deferred rename origin and target so active sync does not resurrect old path", async () => {
  const { em, plugin, vaultFiles, calls } = createHarness();
  plugin.isSyncing = true;

  const moved = new TFile("folder-b/note.md", "hello");
  vaultFiles.set("folder-b/note.md", moved);
  em.watchRename(moved, "folder-a/note.md");

  assert.equal(em.hasDeferredRenameOrigin("folder-a/note.md"), true, "deferred rename origin must be shielded during active sync");
  assert.equal(em.hasDeferredRenameTarget("folder-b/note.md"), true, "deferred rename target must be shielded during active sync");
  assert.equal(em.hasDeferredRenameOrigin("other.md"), false);

  plugin.isSyncing = false;
  em.flushDeferredVaultEvents();
  await flushMicrotasks();

  assert.equal(em.hasDeferredRenameOrigin("folder-a/note.md"), false);
  assert.equal(em.hasDeferredRenameTarget("folder-b/note.md"), false);
  assert.deepEqual(calls.noteRename, [{ from: "folder-a/note.md", to: "folder-b/note.md" }]);
});
