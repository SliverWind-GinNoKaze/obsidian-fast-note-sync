import { waveModules } from "./wave-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createHash } from "node:crypto";
import ts from "typescript";
import { vnextProtocol } from "./vnext-protocol-loader.mjs";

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

class FakeTFile {
  constructor(path, mtime = 100, size = 10) {
    this.path = path;
    this.extension = path.includes(".") ? path.split(".").pop() : "";
    this.stat = { mtime, size, ctime: mtime };
  }
}

class FakeTFolder {
  constructor(path) {
    this.path = path;
  }
}

function makeLockManager() {
  const lockCalls = [];
  return {
    lockCalls,
    withRenameLocks: async (src, dst, fn) => {
      lockCalls.push([src, dst].sort());
      return fn();
    },
    withLock: async (_key, fn) => fn(),
  };
}

function loadOperatorNote() {
  const module = { exports: {} };
  runInNewContext(transpile("lib/sync/operator_note.ts"), {
    module,
    exports: module.exports,
    window: { setTimeout: () => 1, clearTimeout: noop },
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
          getSafeCtime: (s) => s.ctime,
          vaultDelete: async (vault, file) => vault.delete(file),
          checkAndNotifyCaseConflict: () => false,
          conflictDirectory: () => "_conflicts",
          ensureConflictDirectory: async () => {},
          conflictBackupStem: () => "stem",
          ensureParentFolder: async () => {},
          showSyncNotice: noop,
        };
      }
      if (id === "./sync_log_manager") {
        return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop, resolveFailures: noop }) } };
      }
      if (id === "../../i18n/lang") return { $: (k) => k };
      if (Object.hasOwn(waveModules, id)) return waveModules[id];
      throw new Error(`Unexpected require in operator_note: ${id}`);
    },
  });
  return module.exports;
}

function loadOperatorFile() {
  const module = { exports: {} };
  runInNewContext(transpile("lib/sync/operator_file.ts"), {
    module,
    exports: module.exports,
    window: { setTimeout: () => 1, clearTimeout: noop, setInterval: () => 1, clearInterval: noop },
    Date,
    require(id) {
      if (id === "./download_window") {
        return { DownloadWindow: class {}, PrivateChunks: class {}, cacheLife: noop, cacheName: () => "", resumeDirectory: () => "" };
      }
      if (id === "obsidian") {
        return {
          TFile: FakeTFile,
          TAbstractFile: FakeTFile,
          Platform: { isMobile: false, isDesktop: true },
          normalizePath: (p) => String(p).replace(/\\/g, "/").replace(/^\/+/, ""),
        };
      }
      if (id === "../utils/types") return {};
      if (id === "../utils/helpers") {
        return {
          hashContent: (s) => sha(s),
          hashArrayBuffer: async (buf) => sha(Buffer.from(buf).toString("utf8")),
          getPluginDir: () => ".obsidian/plugins/fast-note-sync-rev",
          dump: noop,
          dumpError: noop,
          sleep: async () => {},
          isPathExcluded: () => false,
          getSafeCtime: (s) => s.ctime,
          isLargeBinarySyncRisk: () => false,
          describeBinarySyncLimit: () => "50MB",
          showSyncNotice: noop,
          checkAndNotifyCaseConflict: () => false,
          logMemorySnapshot: noop,
          hashFileAsync: async (_app, p) => _app.vault.hashOf(p),
          hashFileWithSize: async (_app, p) => ({ hash: _app.vault.hashOf(p), size: _app.vault.getFileByPath(p)?.stat.size ?? 0 }),
          vaultDelete: async (vault, file) => vault.delete(file),
          ensureParentFolder: async () => {},
        };
      }
      if (id === "../storage/file_cloud_preview") return { FileCloudPreview: { isRestrictedType: () => false } };
      if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop, resolveFailures: noop }) } };
      if (id === "../api/http_api_service") return { HttpApiService: class {} };
      if (id === "../../i18n/lang") return { $: (k) => k };
      if (Object.hasOwn(waveModules, id)) return waveModules[id];
      throw new Error(`Unexpected require in operator_file: ${id}`);
    },
  });
  return module.exports;
}

function loadOperatorFolder() {
  const module = { exports: {} };
  runInNewContext(transpile("lib/sync/operator_folder.ts"), {
    module,
    exports: module.exports,
    window: { setTimeout: () => 1, clearTimeout: noop },
    Date,
    require(id) {
      if (id === "obsidian") {
        return {
          TFolder: FakeTFolder,
          normalizePath: (p) => String(p).replace(/\\/g, "/").replace(/^\/+/, ""),
        };
      }
      if (id === "../utils/types") return {};
      if (id === "../utils/helpers") {
        return {
          hashContent: (s) => sha(s),
          dump: noop,
          dumpError: noop,
          isFolderSyncPathExcluded: () => false,
          waitForFolderEmpty: async (_p, plugin) => plugin.__folderEmpty,
          vaultDelete: async (vault, item) => vault.delete(item),
          checkAndNotifyCaseConflict: () => false,
          ensureParentFolder: async () => {},
        };
      }
      if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: noop }) } };
      if (Object.hasOwn(waveModules, id)) return waveModules[id];
      throw new Error(`Unexpected require in operator_folder: ${id}`);
    },
  });
  return module.exports;
}

// =========================================================================
// #1 & #2: Note remote rename migrates unsynced edits, never caches fake hash,
//          never rewrites content for mtime, and blocks conflicted/uploading
// =========================================================================

test("#1/#2 receiveNoteSyncRename preserves unsynced edits across rename+delete, skips mtime rewrite, and blocks conflicts/uploads", async () => {
  const { receiveNoteSyncRename, receiveNoteSyncDelete } = loadOperatorNote();
  const files = new Map();
  const contents = new Map();
  const hashes = new Map();
  const syncHashes = new Map();
  let modifyCalls = 0;

  const noteA = new FakeTFile("A.md", 100, 12);
  files.set("A.md", noteA);
  contents.set("A.md", "unsynced local edit");
  hashes.set("A.md", sha("old remote body"));
  syncHashes.set("A.md", sha("old remote body"));

  const retried = [];
  const lockManager = makeLockManager();
  const plugin = {
    unloaded: false,
    settings: { syncEnabled: true, offlineSyncStrategy: "manualMerge", vault: "v1" },
    syncState: {
      activeSyncContext: "ctx-1",
      conflictedPaths: new Set(),
      newConflictedPathsThisRound: new Set(),
      pendingNoteSendSnapshots: new Map(),
    },
    pendingNoteModifies: new Map(),
    pendingNoteDeleteAcks: new Set(),
    lastSyncMtime: new Map(),
    lastSyncPathRenamed: new Set(),
    lastSyncPathDeleted: new Set(),
    noteSyncTasks: { failed: 0 },
    lockManager,
    addIgnoredFile: noop,
    removeIgnoredFile: noop,
    recordSyncCompleted: noop,
    statusBarManager: { updateConflictBadge: noop },
    localStorageManager: { savePending: noop, setConflictedPaths: noop },
    fileHashManager: {
      getPathHash: (p) => syncHashes.get(p) ?? null,
      getValidHash: () => null,
      setFileHash: (p, h) => { hashes.set(p, h); syncHashes.set(p, h); },
      removeFileHash: (p) => { hashes.delete(p); syncHashes.delete(p); },
      requiresVerification: () => false,
    },
    smartSync: {
      holdRepair: () => false,
      protectLocal: () => false,
      ackStructural: noop,
      retryTransfer: (p) => retried.push(p),
    },
    websocket: { ws: { readyState: 1 }, SendMessage: async () => true },
    app: {
      vault: {
        adapter: (() => {
          const backups = new Map();
          return {
            exists: async (p) => backups.has(p),
            read: async (p) => backups.get(p),
            write: async (p, text) => { backups.set(p, text); },
            mkdir: async () => {},
          };
        })(),
        getFileByPath: (p) => files.get(p) ?? null,
        read: async (f) => contents.get(f.path),
        modify: async (f, text) => { modifyCalls++; contents.set(f.path, text); },
        rename: async (f, next) => {
          const body = contents.get(f.path);
          files.delete(f.path);
          contents.delete(f.path);
          f.path = next;
          files.set(next, f);
          contents.set(next, body);
        },
        delete: async (f) => {
          files.delete(f.path);
          contents.delete(f.path);
        },
      },
    },
  };

  // Remote renames A.md -> B.md with OLD remote hash while local A.md has unsynced edits
  await receiveNoteSyncRename({
    oldPath: "A.md",
    path: "B.md",
    contentHash: sha("old remote body"),
    mtime: 999,
  }, plugin);

  assert.equal(modifyCalls, 0, "rename must NEVER read+rewrite content just to touch mtime");
  assert.equal(files.has("B.md"), true);
  assert.equal(contents.get("B.md"), "unsynced local edit");
  assert.equal(syncHashes.has("B.md"), false, "unverified remote hash must NOT be cached as local hash on B.md");
  assert.equal(plugin.pendingNoteModifies.get("B.md"), sha("unsynced local edit"), "unsynced edit must migrate to B.md");
  assert.deepEqual(lockManager.lockCalls[0], ["A.md", "B.md"], "rename must lock both paths in sorted order");

  // Follow-up remote delete of B.md MUST protect local file!
  await receiveNoteSyncDelete({ path: "B.md" }, plugin);
  assert.equal(files.has("B.md"), true, "B.md with unsynced local edit must NOT be deleted after remote rename");
  assert.equal(plugin.syncState.conflictedPaths.has("B.md"), true, "B.md should enter conflict protection");

  // Attempting to rename a conflicted note must fail loudly & keep original path
  plugin.noteSyncTasks.failed = 0;
  await receiveNoteSyncRename({ oldPath: "B.md", path: "C.md", contentHash: sha("old remote body") }, plugin);
  assert.equal(files.has("B.md"), true, "conflicted note must stay at original path");
  assert.equal(files.has("C.md"), false);
  assert.equal(plugin.noteSyncTasks.failed, 1);

  // Attempting to rename a note that is actively uploading must fail loudly & keep original path
  plugin.syncState.conflictedPaths.clear();
  plugin.syncState.pendingNoteSendSnapshots.set("B.md", { hash: "h", mtime: 100, size: 12 });
  plugin.noteSyncTasks.failed = 0;
  await receiveNoteSyncRename({ oldPath: "B.md", path: "D.md", contentHash: sha("old remote body") }, plugin);
  assert.equal(files.has("B.md"), true);
  assert.equal(files.has("D.md"), false);
  assert.equal(plugin.noteSyncTasks.failed, 1);
});

test("#2 receiveNoteSyncMtime aborts rewrite if note changed during read", async () => {
  const { receiveNoteSyncMtime } = loadOperatorNote();
  const file = new FakeTFile("race.md", 100, 6);
  let body = "before";
  let modifyCalls = 0;
  const retried = [];

  const plugin = {
    settings: { syncEnabled: true },
    syncState: { activeSyncContext: "ctx", conflictedPaths: new Set(), pendingNoteSendSnapshots: new Map(), pendingNotePushPaths: new Set(), pendingNotePushPageIndex: new Map() },
    pendingNoteModifies: new Map(),
    lastSyncMtime: new Map(),
    noteSyncTasks: { failed: 0 },
    lockManager: makeLockManager(),
    concurrencyLimiter: { releaseSlot: noop },
    addIgnoredFile: noop,
    removeIgnoredFile: noop,
    recordSyncCompleted: noop,
    fileHashManager: { getPathHash: () => null, setFileHash: noop },
    smartSync: { holdRepair: () => false, retryTransfer: (p) => retried.push(p), ackStructural: noop },
    app: {
      vault: {
        getFileByPath: (p) => (p === "race.md" ? file : null),
        read: async () => {
          // Concurrent user edit happens mid-read!
          file.stat.mtime = 200;
          file.stat.size = 5;
          body = "after";
          return "before";
        },
        modify: async (_f, text) => { modifyCalls++; body = text; },
      },
    },
  };

  await receiveNoteSyncMtime({ path: "race.md", mtime: 150, ctime: 100 }, plugin);
  assert.equal(modifyCalls, 0, "mtime rewrite must abort when file changed during read");
  assert.equal(body, "after", "concurrent user edit must not be clobbered");
  assert.deepEqual(retried, ["race.md"]);
});

test("#1/#2 receiveFileSyncRename never rewrites binary content and migrates pendingUploadHashes on divergence", async () => {
  const { receiveFileSyncRename } = loadOperatorFile();
  const files = new Map();
  const payloads = new Map();
  const syncHashes = new Map();
  let modifyBinaryCalls = 0;

  const att = new FakeTFile("img1.png", 100, 10);
  files.set("img1.png", att);
  payloads.set("img1.png", "local-new-bytes");
  syncHashes.set("img1.png", sha("remote-old-bytes"));

  const plugin = {
    settings: { syncEnabled: true, vault: "v1" },
    syncState: { activeSyncContext: "ctx", conflictedPaths: new Set(), pendingFileSendSnapshots: new Map() },
    pendingUploadHashes: new Map(),
    pendingFileDeleteAcks: new Set(),
    lastSyncMtime: new Map(),
    lastSyncPathRenamed: new Set(),
    fileDownloadSessions: new Map(),
    fileSyncTasks: { failed: 0 },
    lockManager: makeLockManager(),
    addIgnoredFile: noop,
    removeIgnoredFile: noop,
    recordSyncCompleted: noop,
    localStorageManager: { savePending: noop },
    fileHashManager: {
      getPathHash: (p) => syncHashes.get(p) ?? null,
      getValidHash: () => null,
      setFileHash: (p, h) => syncHashes.set(p, h),
      removeFileHash: (p) => syncHashes.delete(p),
      requiresVerification: () => false,
    },
    smartSync: { holdRepair: () => false, protectLocal: () => false, ackStructural: noop, retryTransfer: noop },
    websocket: { ws: { readyState: 1 }, SendMessage: async () => true },
    app: {
      vault: {
        getFileByPath: (p) => files.get(p) ?? null,
        hashOf: (p) => sha(payloads.get(p) ?? ""),
        readBinary: async (f) => Buffer.from(payloads.get(f.path)),
        modifyBinary: async () => { modifyBinaryCalls++; },
        rename: async (f, next) => {
          const b = payloads.get(f.path);
          files.delete(f.path);
          payloads.delete(f.path);
          f.path = next;
          files.set(next, f);
          payloads.set(next, b);
        },
        delete: async (f) => { files.delete(f.path); payloads.delete(f.path); },
      },
    },
  };

  await receiveFileSyncRename({
    oldPath: "img1.png",
    path: "img2.png",
    contentHash: sha("remote-old-bytes"),
    mtime: 999,
  }, plugin);

  assert.equal(modifyBinaryCalls, 0, "attachment rename must NEVER rewrite binary content for mtime");
  assert.equal(syncHashes.has("img2.png"), false, "unverified remote attachment hash must NOT overwrite local hash");
  assert.equal(plugin.pendingUploadHashes.get("img2.png"), sha("local-new-bytes"));
});

// =========================================================================
// #3, #4, #5: Folder rename/modify conflict protections & failure accounting
// =========================================================================

test("#3/#4/#5 folder rename preserves local file, fails on non-empty dir, and folder modify fails on file collision", async () => {
  const { receiveFolderSyncRename, receiveFolderSyncModify } = loadOperatorFolder();
  const entries = new Map();
  const recordedMtimes = [];
  const acked = [];
  const retried = [];
  let deleted = 0;

  const plugin = {
    __folderEmpty: false,
    settings: { syncEnabled: true, vault: "v1" },
    lastSyncPathRenamed: new Set(),
    folderSyncTasks: { failed: 0 },
    lockManager: makeLockManager(),
    addIgnoredFile: noop,
    removeIgnoredFile: noop,
    recordSyncCompleted: noop,
    folderSnapshotManager: {
      removeFolder: noop,
      setFolderMtime: (p, m) => recordedMtimes.push([p, m]),
    },
    smartSync: {
      protectLocal: () => false, // Even when protectLocal is OFF, local file must survive!
      ackStructural: (a, b) => acked.push([a, b]),
      retryTransfer: (p) => retried.push(p),
    },
    app: {
      vault: {
        getAbstractFileByPath: (p) => entries.get(p) ?? null,
        getFolderByPath: (p) => (entries.get(p) instanceof FakeTFolder ? entries.get(p) : null),
        createFolder: async (p) => { entries.set(p, new FakeTFolder(p)); },
        rename: async (item, next) => { entries.delete(item.path); item.path = next; entries.set(next, item); },
        delete: async (item) => { deleted++; entries.delete(item.path); },
      },
    },
  };

  // #3: Local file "notes" exists, remote renames folder "old-dir" -> "notes"
  entries.set("old-dir", new FakeTFolder("old-dir"));
  entries.set("notes", new FakeTFile("notes", 100, 20));
  await receiveFolderSyncRename({ oldPath: "old-dir", path: "notes" }, plugin);
  assert.equal(deleted, 0, "remote folder rename must NEVER delete same-name local file even without protectLocal()");
  assert.ok(entries.get("notes") instanceof FakeTFile);
  assert.ok(entries.get("old-dir") instanceof FakeTFolder);
  assert.equal(plugin.folderSyncTasks.failed, 1, "folder rename file collision must mark failed");

  // #4: Target folder "non-empty" is non-empty -> skip AND report failed so watermark won't advance
  entries.set("non-empty", new FakeTFolder("non-empty"));
  plugin.__folderEmpty = false;
  plugin.folderSyncTasks.failed = 0;
  retried.length = 0;
  await receiveFolderSyncRename({ oldPath: "old-dir", path: "non-empty" }, plugin);
  assert.equal(deleted, 0);
  assert.equal(plugin.folderSyncTasks.failed, 1, "skipped non-empty folder rename must mark failed");
  assert.ok(retried.includes("non-empty"));

  // #5: receiveFolderSyncModify when local file occupies path -> fail, do NOT mark synced folder
  plugin.folderSyncTasks.failed = 0;
  recordedMtimes.length = 0;
  acked.length = 0;
  await receiveFolderSyncModify({ path: "notes" }, plugin);
  assert.equal(recordedMtimes.length, 0, "must NOT register file path as synced folder");
  assert.equal(acked.length, 0, "must NOT ackStructural on file/folder collision");
  assert.equal(plugin.folderSyncTasks.failed, 1, "folder create collision with file must mark failed");
});

// =========================================================================
// #6: Remote delete of virtual config (_localStorage/pdfjs.history) deletes storage value
// =========================================================================

test("#6 receiveConfigSyncDelete removes virtual pdfjs.history from localStorage and respects protectLocal", async () => {
  const storage = new Map([["pdfjs.history", '{"files":["a.pdf"]}']]);
  const lsmModule = { exports: {} };
  runInNewContext(transpile("lib/storage/local_storage_manager.ts"), {
    module: lsmModule,
    exports: lsmModule.exports,
    window: { addEventListener: noop, removeEventListener: noop },
    Date,
    require(id) {
      if (id === "obsidian") return {};
      if (id === "../utils/helpers") return { hashContent: (s) => sha(s), dump: noop, dumpError: noop };
      if (id === "../sync/operator_config") return { configModify: noop };
      throw new Error(`Unexpected require in local_storage_manager: ${id}`);
    },
  });

  const cfgModule = { exports: {} };
  runInNewContext(transpile("lib/sync/operator_config.ts"), {
    module: cfgModule,
    exports: cfgModule.exports,
    window: { setTimeout: () => 1, clearTimeout: noop },
    Date,
    require(id) {
      if (id === "obsidian") return { normalizePath: (p) => String(p).replace(/\\/g, "/") };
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
          checkAndNotifyCaseConflict: () => false,
          parseRules: () => [],
          isPathMatch: () => false,
          isSyncRulesFilePath: () => false,
          isSyncRulesAncestor: () => false,
        };
      }
      if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop, resolveFailures: noop }) } };
      if (id === "../utils/types") return {};
      if (id === "../../i18n/lang") return { $: (k) => k };
      if (id === "./vnext_protocol") return vnextProtocol;
      throw new Error(`Unexpected require in operator_config: ${id}`);
    },
  });

  const { LocalStorageManager } = lsmModule.exports;
  const { receiveConfigSyncDelete } = cfgModule.exports;
  const removedHashes = [];
  let protect = false;
  let confirmedHash = sha('{"files":["a.pdf"]}');

  const plugin = {
    unloaded: false,
    settings: { configSyncEnabled: true, pdfSyncEnabled: true, api: "https://a", apiToken: "t", vault: "v1" },
    syncState: { activeSyncContext: "ctx", appliedConfig: { delete: 0 }, pendingConfigComparisons: new Map() },
    configSyncTasks: { failed: 0 },
    pendingConfigModifies: new Map(),
    ignoredConfigFiles: new Set(),
    lastSyncPathDeleted: new Set(),
    addIgnoredConfigFile: noop,
    removeIgnoredConfigFile: noop,
    recordSyncCompleted: noop,
    concurrencyLimiter: { releaseSlot: noop },
    websocket: { ws: { readyState: 1 } },
    configHashManager: {
      isReady: () => true,
      removeFileHash: (p) => removedHashes.push(p),
      hasConfirmedBaseline: (_p, h) => h === confirmedHash,
    },
    smartSync: {
      protectLocal: () => protect,
      retryTransfer: noop,
    },
    app: {
      vault: { getName: () => "v1", configDir: ".obsidian", adapter: { exists: async () => false } },
      loadLocalStorage: (k) => storage.get(k) ?? null,
      saveLocalStorage: (k, v) => { if (v === null) storage.delete(k); else storage.set(k, v); },
    },
  };
  plugin.localStorageManager = new LocalStorageManager(plugin);

  // Under protectLocal with unconfirmed local edit, virtual config must be preserved!
  protect = true;
  confirmedHash = "different-hash";
  await receiveConfigSyncDelete({ path: "_localStorage/pdfjs.history", context: "ctx" }, plugin);
  assert.equal(storage.has("pdfjs.history"), true, "unconfirmed local virtual config must be preserved under protectLocal");
  assert.equal(plugin.configSyncTasks.failed, 1);

  // Turning off protection does not turn an unconfirmed value into a safe deletion.
  protect = false;
  await receiveConfigSyncDelete({ path: "_localStorage/pdfjs.history", context: "ctx" }, plugin);
  assert.equal(storage.has("pdfjs.history"), true);
  assert.equal(plugin.configSyncTasks.failed, 2);

  // Normal remote delete removes BOTH the hash AND the actual localStorage key!
  confirmedHash = sha(storage.get("pdfjs.history"));
  plugin.configSyncTasks.failed = 0;
  await receiveConfigSyncDelete({ path: "_localStorage/pdfjs.history", context: "ctx" }, plugin);
  assert.equal(storage.has("pdfjs.history"), false, "remote delete must remove pdfjs.history from localStorage");
  assert.ok(removedHashes.includes("_localStorage/pdfjs.history"));
  assert.equal(plugin.syncState.appliedConfig.delete, 1);
});
