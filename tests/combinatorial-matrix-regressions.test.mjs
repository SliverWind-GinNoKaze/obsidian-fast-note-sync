// Run with: node --test tests/combinatorial-matrix-regressions.test.mjs
// Regression tests for mechanism bugs uncovered during Combinatorial Matrix verification:
// 1. M4: offlineDeleteSyncEnabled=false must not queue auth-retry noteDelete while offline.
// 2. M9: receiveNoteSyncModify under ignoreTimeMerge/newTimeMerge must defer to smartSync.requestMerge()
//        instead of immediately locking into manual conflictedPaths (which bypassed server 3-way merge
//        when changeSequence=true replayed NoteSyncModify before NoteSync).
import { waveModules } from "./wave-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const noop = () => {};
if (!globalThis.window) globalThis.window = globalThis;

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

function hashContent(content) {
  let hash = 0;
  for (let i = 0; i < content.length; i++) {
    const ch = content.charCodeAt(i);
    hash = (hash << 5) - hash + ch;
    hash = hash & hash;
  }
  return hash.toString();
}

function loadTsModule(relPath, customStubs = {}) {
  const fullPath = path.resolve(process.cwd(), relPath);
  const src = fs.readFileSync(fullPath, "utf8");
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
    fileName: fullPath,
  });
  const mod = { exports: {} };
  const stubs = {
    obsidian: {
      TFile,
      TFolder,
      TAbstractFile: class {},
      normalizePath: (s) => String(s).replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, ""),
      Platform: { isMobile: false },
    },
    "../../i18n/lang": { $: (k) => k },
    "../helpers_obsidian_bypass": { dump: noop, dumpError: noop },
    "./sync_log_manager": {
      SyncLogManager: {
        getInstance: () => ({
          addLog: noop,
          addOrUpdateLog: noop,
          resolveFailures: noop,
        }),
      },
    },
    ...waveModules,
    ...customStubs,
  };
  const customRequire = (spec) => {
    if (Object.prototype.hasOwnProperty.call(stubs, spec)) return stubs[spec];
    throw new Error(`Unstubbed require(${spec}) from ${relPath}`);
  };
  const fn = vm.runInThisContext(`(function(exports, require, module, __filename, __dirname) { ${outputText}\n})`, {
    filename: fullPath,
  });
  fn(mod.exports, customRequire, mod, fullPath, path.dirname(fullPath));
  return mod.exports;
}

test("M4: offline delete with offlineDeleteSyncEnabled=false must NOT queue auth-retry noteDelete", async () => {
  const deletedOnServer = [];
  const { EventManager } = loadTsModule("src/lib/utils/events_manager.ts", {
    "./helpers": {
      dump: noop,
      dumpError: noop,
      configIsPathExcluded: () => false,
      getConfigSyncCustomDirs: () => [],
      isPathInConfigSyncDirs: () => false,
    },
    "../sync/operator_note": {
      noteModify: noop,
      noteDelete: async (file) => { deletedOnServer.push(file.path); },
      noteRename: noop,
      noteDeleteByPath: noop,
    },
    "../sync/operator_file": {
      fileModify: noop,
      fileDelete: noop,
      fileRename: noop,
      fileDeleteByPath: noop,
    },
    "../sync/operator_folder": {
      folderModify: noop,
      folderDelete: noop,
      folderRename: noop,
    },
    "../sync/operator_config": {
      configShouldSyncFile: () => true,
    },
    "../../views/note-history/history-modal": { NoteHistoryModal: class {} },
    "../../views/share-modal": { ShareModal: class {} },
  });

  const makePlugin = (offlineDeleteSyncEnabled) => ({
    settings: {
      syncEnabled: true,
      readonlySyncEnabled: false,
      manualSyncEnabled: false,
      offlineDeleteSyncEnabled,
      configSyncEnabled: true,
      syncExcludeFolders: [],
    },
    websocket: { isAuth: false },
    syncState: { isSyncing: false, conflictedPaths: new Set() },
    app: { vault: { configDir: ".obsidian", getAbstractFileByPath: () => null } },
    isIgnoredFile: () => false,
    smartSync: { noteStructuralDelete: noop, noteDelete: noop },
    fileHashManager: { deleteFileHash: noop },
    localStorageManager: { savePending: noop },
    pendingNoteModifies: new Set(),
    pendingFileModifies: new Set(),
  });

  // Case 1: offlineDeleteSyncEnabled = false -> must NOT queue authRetry
  const pFalse = makePlugin(false);
  const emFalse = new EventManager(pFalse);
  await emFalse.watchDelete(new TFile("m4-protected.md", "hello"));
  pFalse.websocket.isAuth = true;
  emFalse.flushAuthRetries();
  assert.deepEqual(deletedOnServer, [], "offline delete must not be replayed to server when offlineDeleteSyncEnabled=false");

  // Case 2: offlineDeleteSyncEnabled = true -> MUST queue authRetry and replay on auth
  const pTrue = makePlugin(true);
  const emTrue = new EventManager(pTrue);
  await emTrue.watchDelete(new TFile("m4-allowed.md", "hello"));
  pTrue.websocket.isAuth = true;
  emTrue.flushAuthRetries();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(deletedOnServer, ["m4-allowed.md"], "offline delete should replay on auth when offlineDeleteSyncEnabled=true");
});

test("M9: receiveNoteSyncModify defers to smartSync.requestMerge under ignoreTimeMerge/newTimeMerge without locking conflictedPaths", async () => {
  const writes = new Map();
  const { receiveNoteSyncModify } = loadTsModule("src/lib/sync/operator_note.ts", {
    "../utils/helpers": {
      hashContent,
      hashContentAsync: async (s) => hashContent(s),
      dump: noop,
      dumpError: noop,
      isPathExcluded: () => false,
      getSafeCtime: (f) => f.stat.ctime,
      vaultDelete: noop,
      checkAndNotifyCaseConflict: noop,
      conflictDirectory: () => ".obsidian/plugins/fast-note-sync-rev/conflicts",
      ensureConflictDirectory: noop,
      conflictBackupStem: (p) => p.replace(/\//g, "__"),
      ensureParentFolder: noop,
      showSyncNotice: noop,
    },
  });

  const makePlugin = (strategy, initialContent, baseHash) => {
    const file = new TFile("m9.md", initialContent, 200);
    const mergeRequests = [];
    const plugin = {
      settings: {
        syncEnabled: true,
        readonlySyncEnabled: false,
        offlineSyncStrategy: strategy,
        vault: "v1",
      },
      websocket: { isAuth: true },
      syncState: {
        direction: null,
        conflictedPaths: new Set(),
        newConflictedPathsThisRound: new Set(),
        pendingNoteSendSnapshots: new Map(),
        dropConflict: (p) => plugin.syncState.conflictedPaths.delete(p),
      },
      lockManager: { withLock: async (_k, fn) => fn() },
      smartSync: {
        protectLocal: () => true,
        requestMerge: (p) => mergeRequests.push(p),
        retryTransfer: noop,
      },
      fileHashManager: {
        requiresVerification: () => false,
        getValidHash: () => null,
        getPathHash: () => baseHash,
        setFileHash: noop,
      },
      lastSyncMtime: new Map([["m9.md", 100]]),
      pendingNoteModifies: new Set(),
      pendingNoteDeleteAcks: new Set(),
      localStorageManager: { savePending: noop, setConflictedPaths: noop },
      statusBarManager: { updateConflictBadge: noop },
      noteSyncTasks: { failed: 0, needModify: 0 },
      addIgnoredFile: noop,
      removeIgnoredFile: noop,
      ignoreNextModify: noop,
      recordSyncCompleted: noop,
      app: {
        vault: {
          getFileByPath: (p) => (p === "m9.md" ? file : null),
          read: async (f) => f.content,
          modify: async (f, content) => { f.content = content; },
          adapter: {
            write: async (p, c) => writes.set(p, c),
            exists: async () => false,
          },
        },
      },
    };
    return { plugin, file, mergeRequests };
  };

  const base = "line 1\nline 2\nline 3\n";
  const local = "line 1 LOCAL\nline 2\nline 3\n";
  const remote = "line 1\nline 2\nline 3 REMOTE\n";

  // 1. ignoreTimeMerge: preserves local file, calls requestMerge, does NOT add to conflictedPaths
  const c1 = makePlugin("ignoreTimeMerge", local, hashContent(base));
  await receiveNoteSyncModify({ path: "m9.md", content: remote, contentHash: hashContent(remote), mtime: 300, ctime: 100 }, c1.plugin);
  assert.equal(c1.file.content, local, "local unsynced edit must not be overwritten");
  assert.deepEqual(c1.mergeRequests, ["m9.md"], "ignoreTimeMerge must defer to smartSync.requestMerge");
  assert.equal(c1.plugin.syncState.conflictedPaths.has("m9.md"), false, "ignoreTimeMerge must not prematurely lock into conflictedPaths");

  // 2. Second bounce within 10s on same plugin falls back to conflict protection (prevents infinite loop)
  await receiveNoteSyncModify({ path: "m9.md", content: remote, contentHash: hashContent(remote), mtime: 301, ctime: 100 }, c1.plugin);
  assert.equal(c1.plugin.syncState.conflictedPaths.has("m9.md"), true, "repeated unmerged bounce must safely fall back to conflict protection");

  // 3. manualMerge: immediately locks into conflictedPaths and does NOT call requestMerge
  const c2 = makePlugin("manualMerge", local, hashContent(base));
  await receiveNoteSyncModify({ path: "m9.md", content: remote, contentHash: hashContent(remote), mtime: 300, ctime: 100 }, c2.plugin);
  assert.equal(c2.file.content, local, "manualMerge must protect local edit");
  assert.deepEqual(c2.mergeRequests, [], "manualMerge must not invoke auto-merge");
  assert.equal(c2.plugin.syncState.conflictedPaths.has("m9.md"), true, "manualMerge must record conflict");
});

test("Server outdated reminder: existing users on <3.9.0 get warned once per session and badge lights up until upgraded", () => {
  const notices = [];
  let badgeRefreshes = 0;
  const meta = new Map([["serverVersion", "3.7.255"]]);
  const isVersionNew = (cur, target) => {
    const p = (s) => String(s).replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
    const a = p(cur), b = p(target);
    for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
    return false;
  };
  const { VersionManager, MIN_COMPANION_SERVER_VERSION } = loadTsModule("src/lib/utils/version_manager.ts", {
    "./upgrade_download": {},
    fflate: { unzipSync: () => ({}) },
    "./helpers": {
      dump: noop,
      getPluginDir: () => ".obsidian/plugins/fast-note-sync-rev",
      isVersionNew,
      showSyncNotice: (msg) => notices.push(msg),
    },
    "../../i18n/lang": { $: (k) => k, getLocale: () => "zh-CN" },
  });
  const plugin = {
    manifest: { version: "3.2.8" },
    localStorageManager: {
      getMetadata: (k) => meta.get(k),
      setMetadata: (k, v) => meta.set(k, v),
    },
    menuManager: { refreshUpgradeBadge: () => { badgeRefreshes++; } },
    syncState: {},
  };
  const vmInst = new VersionManager(plugin);
  assert.equal(vmInst.isServerNew(), true, "3.7.255 must be flagged as needing upgrade");
  assert.equal(vmInst.getVersionData().server.latest, MIN_COMPANION_SERVER_VERSION);
  assert.equal(vmInst.notifyOutdatedServerIfNeeded("3.7.255"), true, "first connect must show reminder");
  assert.equal(notices.length, 1);
  assert.match(notices[0], /3\.7\.255.*3\.9\.0/);
  assert.equal(vmInst.notifyOutdatedServerIfNeeded("3.7.255"), false, "reconnect on same outdated version must not spam");
  assert.equal(notices.length, 1);
  meta.set("serverVersion", "3.9.0");
  assert.equal(vmInst.notifyOutdatedServerIfNeeded("3.9.0"), false);
  assert.equal(vmInst.isServerNew(), false, "3.9.0 clears outdated server badge");
  assert.ok(badgeRefreshes >= 2);
});
