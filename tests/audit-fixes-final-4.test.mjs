import { waveModules } from "./wave-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createHash } from "node:crypto";
import ts from "typescript";

const noop = () => {};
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
// Fix A: LocalStorageManager.checkChanges respects manual/readonly/isAuth
// =========================================================================

test("Fix A: LocalStorageManager.checkChanges skips manual/readonly/unauth without advancing lastHashes", async () => {
  const pushed = [];
  const storage = new Map([["sync-key", "v1"]]);

  const module = { exports: {} };
  runInNewContext(transpile("lib/storage/local_storage_manager.ts"), {
    module,
    exports: module.exports,
    window: { addEventListener: noop, removeEventListener: noop },
    Date,
    require(id) {
      if (id === "obsidian") return {};
      if (id === "../utils/helpers") {
        return { hashContent: (s) => sha(s), dump: noop, dumpError: noop };
      }
      if (id === "../sync/operator_config") {
        return { configModify: async (path, _p, _e, val) => { pushed.push({ path, val }); } };
      }
      throw new Error(`Unexpected require in local_storage_manager: ${id}`);
    },
  });

  const { LocalStorageManager } = module.exports;
  const plugin = {
    isSyncing: false,
    isFirstSync: true,
    settings: {
      configSyncEnabled: true,
      manualSyncEnabled: true,
      readonlySyncEnabled: false,
      vault: "v1",
      localStorageSyncKeys: "sync-key",
    },
    websocket: { isConnected: () => true, isAuth: true },
    app: {
      vault: { getName: () => "v1" },
      loadLocalStorage: (k) => storage.get(k) ?? null,
      saveLocalStorage: (k, v) => { if (v === null) storage.delete(k); else storage.set(k, v); },
    },
  };

  const lsm = new LocalStorageManager(plugin);
  lsm.getKeys = () => ["sync-key"];
  lsm.getItemValue = (k) => storage.get(k) ?? null;

  // Manual mode: must NOT push and must NOT advance lastHashes
  await lsm.checkChanges();
  assert.equal(pushed.length, 0, "manualSyncEnabled must block LocalStorageManager auto push");

  // Readonly mode: must NOT push and must NOT advance lastHashes
  plugin.settings.manualSyncEnabled = false;
  plugin.settings.readonlySyncEnabled = true;
  await lsm.checkChanges();
  assert.equal(pushed.length, 0, "readonlySyncEnabled must block LocalStorageManager auto push");

  // Unauthenticated socket: must NOT push
  plugin.settings.readonlySyncEnabled = false;
  plugin.websocket.isAuth = false;
  await lsm.checkChanges();
  assert.equal(pushed.length, 0, "unauthenticated socket must block LocalStorageManager auto push");

  // Once auth & normal mode are restored, the previously untouched change MUST be detected & pushed!
  plugin.websocket.isAuth = true;
  await lsm.checkChanges();
  assert.equal(pushed.length, 1, "previously deferred localStorage change must be detected when returning to normal mode");
  assert.equal(pushed[0].val, "v1");
});

// =========================================================================
// Fix B: retrySingleFile guards isSyncing, conflictedPaths, and readonlySyncEnabled
// =========================================================================

test("Fix B: retrySingleFile blocks during active sync, on conflicted notes, and on readonly local uploads without fake success", async () => {
  class FakeTFile {
    constructor(path) { this.path = path; this.extension = "md"; this.stat = { mtime: 1, size: 5, ctime: 1 }; }
  }
  const notices = [];
  const resolvedLogs = [];
  const noteModifies = [];
  const sentMessages = [];

  const module = { exports: {} };
  runInNewContext(transpile("lib/sync/operator.ts"), {
    module,
    exports: module.exports,
    WebSocket: { OPEN: 1 },
    window: { setTimeout, clearTimeout, setInterval: () => 1, clearInterval: noop },
    Date,
    require(id) {
      if (id === "obsidian") {
        return {
          TFile: FakeTFile,
          TFolder: class {},
          normalizePath: (p) => String(p).replace(/\\/g, "/"),
        };
      }
      if (id === "./mirror") return { prepareMirror: async () => null };
      if (id === "../utils/helpers") {
        return {
          hashQueue: () => ({ schedule: async (_s, fn) => fn(), drain: async () => {} }),
          hashContent: (s) => sha(s),
          hashContentAsync: async (s) => sha(s),
          dump: noop,
          dumpError: noop,
          isPathExcluded: () => false,
          isFolderSyncPathExcluded: () => false,
          configIsPathExcluded: () => false,
          isPathInConfigSyncDirs: (p) => p.startsWith(".obsidian/"),
          getConfigSyncCustomDirs: () => [],
          generateUUID: () => "u1",
          showSyncNotice: (msg, _d, opts) => notices.push({ msg, opts }),
          isLargeBinarySyncRisk: () => false,
          describeBinarySyncLimit: () => "",
          hashFileWithSize: async () => ({ hash: "h", size: 1 }),
          formatFileSize: () => "1B",
          yieldToMain: async () => {},
          conflictDirectory: () => "",
          conflictBackupStem: () => "",
          sleep: async () => {},
        };
      }
      if (id === "./operator_note") return { noteModify: async (f) => { noteModifies.push(f.path); }, receiveNoteSyncModify: noop, receiveNoteUpload: noop, receiveNoteSyncMtime: noop, receiveNoteSyncDelete: noop, receiveNoteSyncEnd: noop, receiveNoteSyncRename: noop, receiveNoteModifyAck: noop, receiveNoteRenameAck: noop, receiveNoteDeleteAck: noop };
      if (id === "./operator_file") return { fileModify: noop, receiveFileUpload: noop, receiveFileSyncUpdate: noop, receiveFileSyncDelete: noop, receiveFileSyncMtime: noop, receiveFileSyncChunkDownload: noop, receiveFileSyncEnd: noop, checkAndUploadAttachments: noop, receiveFileSyncRename: noop, receiveFileRenameAck: noop, receiveFileUploadAck: noop, receiveFileDeleteAck: noop, isPluginUnloading: false, resetFileDownloadSessions: noop, failStalledFileDownloadSessions: noop };
      if (id === "./operator_config") return { configModify: noop, receiveConfigSyncModify: noop, receiveConfigUpload: noop, receiveConfigSyncMtime: noop, receiveConfigSyncDelete: noop, receiveConfigSyncEnd: noop, configRead: async (_p, fn) => fn(), readStableConfigSnapshot: noop, configAllPaths: noop, configShouldSyncFile: () => true, receiveConfigSyncClear: noop, receiveConfigModifyAck: noop, receiveConfigDeleteAck: noop };
      if (id === "./operator_folder") return { receiveFolderSyncModify: noop, receiveFolderSyncDelete: noop, receiveFolderSyncRename: noop, receiveFolderSyncEnd: noop, receiveFolderModifyAck: noop, receiveFolderRenameAck: noop, receiveFolderDeleteAck: noop };
      if (id === "../storage/file_cloud_preview") return { FileCloudPreview: { isRestrictedType: () => false } };
      if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop, resolveFailures: (_a, p) => resolvedLogs.push(p) }) } };
      if (id === "./websocket_action") return {};
      if (id === "./sync_progress_tracker") return {};
      if (id === "../../views/confirm-modal") return { ConfirmModal: class {} };
      if (id === "../utils/types") return {};
      if (id === "../../i18n/lang") return { $: (k, params) => (params ? `${k}:${JSON.stringify(params)}` : k) };
      if (Object.hasOwn(waveModules, id)) return waveModules[id];
      throw new Error(`Unexpected require in operator.ts: ${id}`);
    },
  });

  const { retrySingleFile } = module.exports;
  const note = new FakeTFile("Notes/a.md");
  const plugin = {
    isSyncing: true,
    settings: { syncEnabled: true, configSyncEnabled: true, readonlySyncEnabled: false, vault: "v1" },
    syncState: { conflictedPaths: new Set() },
    resetSyncTasks: noop, syncPageStateMap: new Map(),
    progressTracker: { reset: noop, finishSearch: noop, touchActivity: noop },
    websocket: {
      isAuth: true,
      isConnected: () => true,
      SendMessage: async (action, data) => { sentMessages.push({ action, data }); return true; },
    },
    app: {
      vault: {
        getAbstractFileByPath: (p) => (p === note.path ? note : null),
        adapter: { exists: async () => true },
      },
    },
    fileHashManager: { awaitingRepair: () => false },
    localStorageManager: { getMetadata: () => 0 },
    smartSync: { resetPathRetry: noop },
  };

  // 1. Blocked while main sync is running
  assert.equal(await retrySingleFile(plugin, "Notes/a.md", "note"), false);
  assert.equal(resolvedLogs.length, 0);
  assert.equal(notices[notices.length - 1].msg, "ui.retry.sync_in_progress");

  // 2. Blocked on unresolved conflicted note
  plugin.isSyncing = false;
  plugin.syncState.conflictedPaths.add("Notes/a.md");
  assert.equal(await retrySingleFile(plugin, "Notes/a.md", "note"), false);
  assert.equal(resolvedLogs.length, 0);
  assert.equal(notices[notices.length - 1].msg, 'ui.retry.note_has_conflict:{"name":"a.md"}');

  // 3. Blocked on readonly mode when local file exists (no fake success)
  plugin.syncState.conflictedPaths.clear();
  plugin.settings.readonlySyncEnabled = true;
  assert.equal(await retrySingleFile(plugin, "Notes/a.md", "note"), false);
  assert.equal(resolvedLogs.length, 0);
  assert.equal(noteModifies.length, 0);
  assert.equal(notices[notices.length - 1].msg, 'ui.retry.readonly_cannot_upload:{"name":"a.md"}');

  // 4. Readonly mode still ALLOWS pulling a missing local file!
  assert.equal(await retrySingleFile(plugin, "Notes/missing.md", "note"), true);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].action, "NoteSync");
});

// =========================================================================
// Fix C: resolveConflictWithContent arms ACK watchdog & allows retry after disconnect
// =========================================================================

test("Fix C: resolveConflictWithContent allows retry in same modal after post-write disconnect and arms ACK watchdog", async () => {
  const armedWatchdogs = [];
  const module = { exports: {} };
  runInNewContext(transpile("lib/ui/conflict_resolution.ts"), {
    module,
    exports: module.exports,
    window: { setTimeout, clearTimeout },
    require(id) {
      if (id === "obsidian") return { normalizePath: (p) => String(p).replace(/\\/g, "/") };
      if (id === "../utils/helpers") {
        return {
          conflictDirectory: () => "_conflicts",
          conflictScope: () => 42,
          conflictBackupStem: () => "stem",
          hashContent: (s) => sha(s),
          hashContentAsync: async (s) => sha(s),
        };
      }
      if (id === "../sync/sync_log_manager") return { SyncLogManager: { getInstance: () => ({ resolveFailures: noop }) } };
      if (id === "../sync/operator_note") {
        return {
          scheduleNoteAckWatchdog: (_plugin, path, snapshot) => { armedWatchdogs.push({ path, snapshot }); },
        };
      }
      throw new Error(`Unexpected require in conflict_resolution: ${id}`);
    },
  });

  const { resolveConflictWithContent } = module.exports;
  let diskContent = "local v1";
  let modifyCalls = 0;
  let sendShouldSucceed = false;

  const file = { path: "Notes/conflict.md", stat: { ctime: 1, mtime: 10, size: 8 } };
  const plugin = {
    settings: { syncEnabled: true, readonlySyncEnabled: false, vault: "v1" },
    syncState: {
      direction: undefined,
      conflictedPaths: new Set([file.path]),
      pendingNoteSendSnapshots: new Map(),
      dropConflict: noop,
    },
    pendingNoteModifies: new Map(),
    localStorageManager: { savePending: noop, setConflictedPaths: noop },
    addIgnoredFile: noop,
    removeIgnoredFile: noop,
    lockManager: { withLock: async (_p, fn) => fn() },
    concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: noop },
    websocket: {
      isAuth: true,
      SendMessage: async () => sendShouldSucceed,
    },
    app: {
      vault: {
        read: async () => diskContent,
        modify: async (_f, content) => { modifyCalls++; diskContent = content; },
      },
    },
  };

  const conflictData = {
    scope: 42,
    path: file.path,
    file,
    localContent: "local v1",
    serverContent: "server v1",
    baseContent: "base v0",
    serverHash: "srv-hash",
  };

  // Attempt 1: disk write succeeds, but SendMessage drops (offline)
  const r1 = await resolveConflictWithContent(plugin, conflictData, "merged final");
  assert.equal(r1, "offline");
  assert.equal(diskContent, "merged final");
  assert.equal(modifyCalls, 1);
  assert.equal(armedWatchdogs.length, 0);

  // Attempt 2 (same modal, after reconnect): disk already holds "merged final", MUST succeed without returning "locked"!
  sendShouldSucceed = true;
  const r2 = await resolveConflictWithContent(plugin, conflictData, "merged final");
  assert.equal(r2, "sent", "retry after post-write disconnect must succeed in same modal");
  assert.equal(modifyCalls, 1, "should skip redundant vault.modify when disk already equals finalContent");
  assert.equal(armedWatchdogs.length, 1, "successful conflict send must arm scheduleNoteAckWatchdog");
  assert.equal(armedWatchdogs[0].path, file.path);
});

// =========================================================================
// Fix D: clearPendingFolderRenames clears stale renames across disconnect
// =========================================================================

test("Fix D: clearPendingFolderRenames prevents stale FIFO FolderRenameAck match after reconnect", async () => {
  const acked = [];
  const module = { exports: {} };
  runInNewContext(transpile("lib/sync/operator_folder.ts"), {
    module,
    exports: module.exports,
    window: { setTimeout, clearTimeout },
    require(id) {
      if (id === "obsidian") return { TFolder: class {}, normalizePath: (p) => String(p).replace(/\\/g, "/") };
      if (id === "../utils/types") return {};
      if (id === "../utils/helpers") {
        return { hashContent: (s) => sha(s), dump: noop, dumpError: noop, isFolderSyncPathExcluded: () => false, waitForFolderEmpty: async () => true, vaultDelete: async () => {}, checkAndNotifyCaseConflict: () => false, ensureParentFolder: async () => {} };
      }
      if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: noop }) } };
      if (Object.hasOwn(waveModules, id)) return waveModules[id];
      throw new Error(`Unexpected require in operator_folder: ${id}`);
    },
  });

  const { folderRename, receiveFolderRenameAck, clearPendingFolderRenames } = module.exports;
  const plugin = {
    settings: { syncEnabled: true, readonlySyncEnabled: false, vault: "v1" },
    lastSyncPathRenamed: new Set(),
    isIgnoredFile: () => false,
    addIgnoredFile: noop,
    removeIgnoredFile: noop,
    lockManager: { withLock: async (_p, fn) => fn() },
    folderSnapshotManager: { removeFolder: noop, setFolderMtime: noop },
    websocket: { SendMessage: async () => true },
    smartSync: { ackStructural: (oldP, newP) => acked.push([oldP, newP]) },
    app: { vault: { getAbstractFileByPath: () => ({}) } },
  };

  await folderRename({ path: "NewDir" }, "OldDir", plugin, false);
  clearPendingFolderRenames(plugin);
  // Late pathless FolderRenameAck from old server must NOT match cleared entry
  receiveFolderRenameAck({}, plugin);
  assert.equal(acked.length, 0, "cleared pendingFolderRenames must not match late pathless ACK");
});
