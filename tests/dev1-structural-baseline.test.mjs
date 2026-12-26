import { waveModules } from "./wave-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { vnextProtocol } from "./vnext-protocol-loader.mjs";

const noop = () => {};

class TAbstractFile {
  constructor(path) {
    this.path = normalizePath(path);
  }
}

class TFile extends TAbstractFile {
  constructor(path, mtime = 1, size = 1) {
    super(path);
    this.extension = this.path.split(".").pop() || "";
    this.stat = { mtime, size, ctime: mtime };
  }
}

class TFolder extends TAbstractFile {
  constructor(path) {
    super(path);
    this.children = [];
  }
}

function normalizePath(p) {
  return String(p || "").replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
}

function transpile(relPath) {
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8");
  return ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
}

const helpersCode = transpile("../src/lib/utils/helpers.ts");
const smartSyncCode = transpile("../src/lib/sync/smart_sync.ts");
const opNoteCode = transpile("../src/lib/sync/operator_note.ts");
const opFileCode = transpile("../src/lib/sync/operator_file.ts");
const opFolderCode = transpile("../src/lib/sync/operator_folder.ts");

function loadModules(overrides = {}) {
  const obsidian = { TFile, TFolder, TAbstractFile, normalizePath, Platform: { isMobile: false } };
  const helpers = {
    dump: noop,
    dumpError: noop,
    hashContent: String,
    hashContentAsync: async text => String(text),
    hashArrayBuffer: async () => "h",
    hashFileAsync: async () => "h",
    hashFileWithSize: async () => ({ hash: "h", size: 1 }),
    getPluginDir: () => ".obsidian/plugins/fast-note-sync",
    sleep: async () => {},
    isPathExcluded: overrides.isPathExcluded ?? (() => false),
    isFolderSyncPathExcluded: overrides.isFolderSyncPathExcluded ?? (() => false),
    isLargeBinarySyncRisk: () => false,
    describeBinarySyncLimit: () => "50MB",
    getSafeCtime: stat => stat?.ctime || 1,
    vaultDelete: async (vault, file) => vault.delete(file),
    trashVaultItem: async (app, file) => app.vault.delete(file),
    ensureParentFolder: async () => {},
    waitForFolderEmpty: async () => true,
    checkAndNotifyCaseConflict: () => false,
    showSyncNotice: noop,
    logMemorySnapshot: noop,
    conflictDirectory: () => ".fns-conflicts",
    ensureConflictDirectory: async () => {},
    conflictBackupStem: p => p,
  };
  const syncLog = { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop }) } };
  const lang = { $: k => k };

  const makeRequire = () => (id) => {
    if (id === "obsidian") return obsidian;
    if (id.includes("helpers")) return helpers;
    if (id.includes("sync_log_manager")) return syncLog;
    if (id.includes("i18n/lang")) return lang;
    if (id.includes("download_window")) return { cacheLife: 0, cacheName: /^$/, resumeDirectory: () => "" };
    if (id.includes("file_cloud_preview")) return { FileCloudPreview: { isRestrictedType: () => false } };
    if (id.includes("http_api_service")) return { HttpApiService: class {} };
    if (Object.hasOwn(waveModules, id)) return waveModules[id];
    if (id.includes("vnext_protocol")) return vnextProtocol;
    return {};
  };

  let clock = 100_000;
  const document = { hidden: false };
  const timers = new Map();
  let nextTimerId = 1;
  const windowObj = {
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      if (ms === 16) queueMicrotask(fn);
      else timers.set(id, fn);
      return id;
    },
    clearTimeout: id => { timers.delete(id); },
    setInterval: () => nextTimerId++,
  };
  const flushTimers = () => {
    for (const [id, fn] of Array.from(timers.entries())) {
      timers.delete(id);
      fn();
    }
  };

  const runModule = (code) => {
    const exports = {};
    runInNewContext(code, {
      exports,
      window: windowObj,
      document,
      activeDocument: document,
      Date: { now: () => clock },
      require: makeRequire(),
    });
    return exports;
  };

  helpers.captureRename = runModule(helpersCode).captureRename;
  const smartMod = runModule(smartSyncCode);
  const noteMod = runModule(opNoteCode);
  const fileMod = runModule(opFileCode);
  const folderMod = runModule(opFolderCode);
  return {
    SmartSync: smartMod.SmartSync,
    noteMod,
    fileMod,
    folderMod,
    document,
    flushTimers,
    advanceClock: (ms) => { clock += ms; },
  };
}

function harness(store = new Map(), verified = true, settingOverrides = {}, helperOverrides = {}) {
  const mods = loadModules(helperOverrides);
  const events = {};
  const calls = [];
  const files = new Map();
  const folders = new Map();
  const hashes = new Map();
  const folderSnapshots = new Map();

  const addFile = (path, mtime = 1, size = 1) => {
    const f = new TFile(path, mtime, size);
    files.set(f.path, f);
    hashes.set(f.path, "h");
    return f;
  };
  const addFolder = (path) => {
    const d = new TFolder(path);
    folders.set(d.path, d);
    folderSnapshots.set(d.path, 1);
    return d;
  };

  const initialFile = addFile("a.md");

  const vault = {
    configDir: ".obsidian",
    on: (name, fn) => {
      events[name] = fn;
      return { name, fn };
    },
    getFileByPath: p => files.get(normalizePath(p)) ?? null,
    getFolderByPath: p => folders.get(normalizePath(p)) ?? null,
    getAbstractFileByPath: p => files.get(normalizePath(p)) ?? folders.get(normalizePath(p)) ?? null,
    getAllLoadedFiles: () => [...files.values(), ...folders.values()],
    delete: async (target) => {
      const p = normalizePath(target.path);
      files.delete(p);
      folders.delete(p);
      events.delete?.(target);
    },
    createFolder: async (p) => {
      const d = new TFolder(p);
      folders.set(d.path, d);
      events.create?.(d);
    },
    rename: async (target, newPath) => {
      const oldPath = target.path;
      const np = normalizePath(newPath);
      if (target instanceof TFile) {
        files.delete(oldPath);
        target.path = np;
        files.set(np, target);
      } else {
        folders.delete(oldPath);
        target.path = np;
        folders.set(np, target);
      }
      events.rename?.(target, oldPath);
    },
    read: async () => "h",
  };

  const ignoredFiles = new Set();
  const plugin = {
    app: {
      vault,
      workspace: { on: (name, fn) => { events[name] = fn; return { name, fn }; } },
      loadLocalStorage: key => store.get(key),
      saveLocalStorage: (key, value) => store.set(key, value),
    },
    settings: {
      smartSync: true,
      backgroundAudit: true,
      changeSequence: false,
      vault: "v",
      api: "https://api.example.com",
      apiToken: "tok",
      syncEnabled: true,
      configSyncEnabled: true,
      manualSyncEnabled: false,
      readonlySyncEnabled: false,
      cloudPreviewEnabled: false,
      offlineDeleteSyncEnabled: false,
      binarySyncLimitEnabled: false,
      attachmentSyncLimit: 50,
      noteSyncLimit: 20,
      syncExcludeFolders: "",
      syncExcludeExtensions: "",
      syncExcludeWhitelist: "",
      configSyncOtherDirs: "",
      ...settingOverrides,
    },
    localStorageManager: {
      getMetadata: (k) => (k === "isInitSync" ? verified : 0),
      savePending: noop,
      setConflictedPaths: noop,
    },
    registerInterval: noop,
    registerEvent: noop,
    websocket: {
      isAuth: true,
      isRegister: true,
      SendMessage: async (_action, _data, _before, after) => {
        after?.();
        return true;
      },
    },
    lockManager: { withLock: async (_key, fn) => fn() },
    concurrencyLimiter: {
      waitForSlot: async () => true,
      releaseSlot: noop,
    },
    fileHashManager: {
      isReady: () => true,
      getValidHash: p => (hashes.has(p) ? hashes.get(p) : null),
      getPathHash: p => (hashes.has(p) ? hashes.get(p) : null),
      getAllPaths: () => [...hashes.keys()],
      setFileHash: (p, h) => hashes.set(normalizePath(p), h),
      removeFileHash: p => hashes.delete(normalizePath(p)),
      awaitingRepair: () => false,
      requiresVerification: () => false,
      repairCount: () => 0,
    },
    folderSnapshotManager: {
      isReady: () => true,
      getMtime: p => (folderSnapshots.has(p) ? folderSnapshots.get(p) : null),
      getAllPaths: () => [...folderSnapshots.keys()],
      setFolderMtime: (p, m) => folderSnapshots.set(normalizePath(p), m),
      removeFolder: p => folderSnapshots.delete(normalizePath(p)),
    },
    fileDownloadSessions: new Map(),
    pendingNoteModifies: new Map(),
    pendingUploadHashes: new Map(),
    pendingNoteDeleteAcks: new Set(),
    pendingFileDeleteAcks: new Set(),
    pendingNoteRenames: new Map(),
    pendingFileRenames: [],
    lastSyncMtime: new Map(),
    lastSyncPathDeleted: new Set(),
    lastSyncPathRenamed: new Set(),
    noteSyncTasks: { failed: 0 },
    fileSyncTasks: { failed: 0 },
    folderSyncTasks: { failed: 0 },
    addIgnoredFile: p => ignoredFiles.add(normalizePath(p)),
    removeIgnoredFile: p => ignoredFiles.delete(normalizePath(p)),
    isIgnoredFile: p => ignoredFiles.has(normalizePath(p)),
    recordSyncCompleted: noop,
    syncState: {
      pendingFileSendSnapshots: new Map(),
      pendingNoteSendSnapshots: new Map(),
      pendingNotePushPaths: new Set(),
      pendingNotePushPageIndex: new Map(),
      pendingFilePushPaths: new Set(),
      pendingFilePushPageIndex: new Map(),
      conflictedPaths: new Set(),
      newConflictedPathsThisRound: new Set(),
    },
  };

  const s = new mods.SmartSync(plugin, full => calls.push(full));
  plugin.smartSync = s;
  s.start();

  const warmBoth = () => {
    assert.equal(s.begin("cold", true, true, false), null);
    assert.equal(s.configCandidates("cold", true), null);
    s.finish("cold", true);
    assert.equal(s.hasConfigBaseline(), true);
  };

  return {
    ...mods,
    s,
    plugin,
    events,
    calls,
    files,
    folders,
    hashes,
    folderSnapshots,
    store,
    initialFile,
    addFile,
    addFolder,
    warmBoth,
    idle: async (ms = 310_000) => {
      mods.advanceClock(ms);
      await s.idle();
    },
  };
}

test("online rename, delete, and folder ops + ACK preserve both vault baseline and configBaseline across restart", async () => {
  const store = new Map();
  const h = harness(store, true);
  h.warmBoth();

  // 1. Online note rename + NoteRenameAck
  const fileA = h.initialFile;
  await h.plugin.app.vault.rename(fileA, "b.md");
  await h.noteMod.noteRename(fileA, "a.md", h.plugin);
  assert.ok(h.plugin.pendingNoteRenames.has("b.md"));
  // Before ACK: vault falls back to inventory, config stays indexed
  assert.equal(h.s.hasConfigBaseline(), true);
  assert.equal(h.s.begin("before-note-rename-ack", true, true, false), null);
  assert.deepEqual([...h.s.configCandidates("before-note-rename-ack", true)], []);
  h.s.finish("before-note-rename-ack", false);

  h.noteMod.receiveNoteRenameAck({ path: "b.md", lastTime: 10 }, h.plugin);
  assert.deepEqual([...h.s.begin("after-note-rename-ack", true, true, false)], []);
  assert.deepEqual([...h.s.configCandidates("after-note-rename-ack", true)], []);
  h.s.finish("after-note-rename-ack", true);

  // 2. Online note delete + NoteDeleteAck
  h.plugin.pendingNoteDeleteAcks.add("b.md");
  await h.plugin.app.vault.delete(fileA);
  h.noteMod.receiveNoteDeleteAck({ path: "b.md", lastTime: 11 }, h.plugin);
  assert.deepEqual([...h.s.begin("after-note-delete-ack", true, true, false)], []);
  assert.deepEqual([...h.s.configCandidates("after-note-delete-ack", true)], []);
  h.s.finish("after-note-delete-ack", true);

  // 3. Online attachment rename + FileRenameAck, then delete + FileDeleteAck
  const att = h.addFile("pic.png");
  await h.plugin.app.vault.rename(att, "img.png");
  await h.fileMod.fileRename(att, "pic.png", h.plugin);
  assert.equal(h.plugin.pendingFileRenames.length, 1);
  h.fileMod.receiveFileRenameAck({ path: "img.png", lastTime: 12 }, h.plugin);
  h.plugin.pendingFileDeleteAcks.add("img.png");
  await h.plugin.app.vault.delete(att);
  h.fileMod.receiveFileDeleteAck({ path: "img.png", lastTime: 13 }, h.plugin);

  // 4. Online folder create + FolderModifyAck, rename + FolderRenameAck, delete + FolderDeleteAck
  await h.plugin.app.vault.createFolder("docs");
  h.folderMod.receiveFolderModifyAck({ path: "docs", lastTime: 14 }, h.plugin);
  const folder = h.folders.get("docs");
  await h.plugin.app.vault.rename(folder, "archive");
  await h.folderMod.folderRename(folder, "docs", h.plugin, false);
  h.folderMod.receiveFolderRenameAck({ path: "archive", lastTime: 15 }, h.plugin);
  await h.plugin.app.vault.delete(folder);
  h.folderMod.receiveFolderDeleteAck({ path: "archive", lastTime: 16 }, h.plugin);

  h.s.stop();

  // Restart: both vault and config baselines must resume indexed without enumerating the vault
  const restarted = harness(store, true);
  restarted.plugin.app.vault.getAllLoadedFiles = () => assert.fail("unexpected vault enumeration after ACKed structural ops");
  assert.equal(restarted.s.hasConfigBaseline(), true);
  assert.deepEqual([...restarted.s.begin("boot", true, true, false)], []);
  assert.deepEqual([...restarted.s.configCandidates("boot", true)], []);
  restarted.s.finish("boot", true);
});

test("unacked/offline delete and rename force vault inventory while keeping configBaseline indexed across restart", async () => {
  for (const kind of ["delete", "rename", "folder"]) {
    const store = new Map();
    const h = harness(store, true);
    h.warmBoth();

    if (kind === "delete") {
      await h.plugin.app.vault.delete(h.initialFile);
    } else if (kind === "rename") {
      await h.plugin.app.vault.rename(h.initialFile, "renamed.md");
    } else {
      await h.plugin.app.vault.createFolder("offline-dir");
    }
    // No ACK received before shutdown
    h.s.stop();

    const restarted = harness(store, true);
    assert.equal(restarted.s.hasConfigBaseline(), true, `${kind}: configBaseline must survive unacked vault op`);
    assert.equal(restarted.s.begin("boot", true, true, false), null, `${kind}: unacked vault op must force vault inventory`);
    assert.deepEqual([...restarted.s.configCandidates("boot", true)], [], `${kind}: config round must stay indexed`);
    restarted.s.finish("boot", true);

    // After clean vault inventory finishes, vault returns to indexed mode
    assert.deepEqual([...restarted.s.begin("steady", true, true, false)], []);
    assert.deepEqual([...restarted.s.configCandidates("steady", true)], []);
    restarted.s.finish("steady", true);
  }
});

test("rename-then-delete race does not prematurely clear deleted path on stale RenameAck", async () => {
  const h = harness(new Map(), true);
  h.warmBoth();

  const file = h.initialFile;
  await h.plugin.app.vault.rename(file, "b.md");
  await h.noteMod.noteRename(file, "a.md", h.plugin);
  assert.ok(h.plugin.pendingNoteRenames.has("b.md"));
  // User deletes b.md before NoteRenameAck arrives
  await h.plugin.app.vault.delete(file);
  h.plugin.pendingNoteDeleteAcks.add("b.md");

  h.noteMod.receiveNoteRenameAck({ path: "b.md", lastTime: 20 }, h.plugin);
  // b.md is still pending delete ACK -> vault must still require inventory, config stays indexed
  assert.equal(h.s.begin("mid", true, true, false), null);
  assert.deepEqual([...h.s.configCandidates("mid", true)], []);
  h.s.finish("mid", false);

  h.noteMod.receiveNoteDeleteAck({ path: "b.md", lastTime: 21 }, h.plugin);
  assert.deepEqual([...h.s.begin("after-delete-ack", true, true, false)], []);
  assert.deepEqual([...h.s.configCandidates("after-delete-ack", true)], []);
  h.s.finish("after-delete-ack", true);
});

test("structural overflow and vault ambiguity fall back only vault without touching configBaseline", async () => {
  const store = new Map();
  const h = harness(store, true);
  h.warmBoth();

  // Trigger structural overflow (> MAX_DIRTY = 4096)
  for (let i = 0; i <= 4096; i++) {
    h.events.delete(new TFile(`bulk-${i}.md`));
  }
  // Even ACKing some entries cannot clear structuralOverflow
  h.s.ackStructural("bulk-0.md", "bulk-1.md");
  h.s.stop();

  const restarted = harness(store, true);
  assert.equal(restarted.s.hasConfigBaseline(), true);
  assert.equal(restarted.s.begin("recover", true, true, false), null);
  assert.deepEqual([...restarted.s.configCandidates("recover", true)], []);
  restarted.s.finish("recover", true);

  // Clean vault inventory clears structuralOverflow
  assert.deepEqual([...restarted.s.begin("after-recover", true, true, false)], []);
  assert.deepEqual([...restarted.s.configCandidates("after-recover", true)], []);
  restarted.s.finish("after-recover", true);

  // Idle audit detecting a missing tracked file invalidates only vault, not configBaseline
  restarted.hashes.set("ghost.md", "h");
  await restarted.idle(7 * 3600_000);
  assert.deepEqual(restarted.calls, [false]);
  assert.equal(restarted.s.hasConfigBaseline(), true);
  assert.equal(restarted.s.begin("audit-fix", true, true, false), null);
  assert.deepEqual([...restarted.s.configCandidates("audit-fix", true)], []);
  restarted.s.finish("audit-fix", true);

  // Global invalidate() still wipes both vault and config baselines
  restarted.s.invalidate();
  assert.equal(restarted.s.hasConfigBaseline(), false);
  assert.equal(restarted.s.begin("global-reset", true, true, false), null);
  assert.equal(restarted.s.configCandidates("global-reset", true), null);
});

test("excluded structural events and remote-applied sync deletes/folders do not dirty structural state", async () => {
  const h = harness(new Map(), true, {}, {
    isPathExcluded: p => p.startsWith("excluded/"),
    isFolderSyncPathExcluded: p => p.startsWith("excluded"),
  });
  h.warmBoth();

  // Excluded note delete & folder create should not disturb baselines
  h.events.delete(new TFile("excluded/tmp.md"));
  h.events.create(new TFolder("excluded/sub"));
  assert.deepEqual([...h.s.begin("after-excluded", true, true, false)], []);
  assert.deepEqual([...h.s.configCandidates("after-excluded", true)], []);
  h.s.finish("after-excluded", true);

  // Remote-applied delete and folder create should not leave unacked structural entries
  await h.noteMod.receiveNoteSyncDelete({ path: "a.md", mtime: 10 }, h.plugin);
  await h.folderMod.receiveFolderSyncModify({ path: "remote-dir", mtime: 10 }, h.plugin);
  assert.deepEqual([...h.s.begin("after-remote", true, true, false)], []);
  assert.deepEqual([...h.s.configCandidates("after-remote", true)], []);
  h.s.finish("after-remote", true);
});

test("mid-scan vault delete preserves completed config inventory while keeping vault unestablished", async () => {
  const h = harness(new Map(), true);
  assert.equal(h.s.begin("cold", true, true, false), null);
  assert.equal(h.s.configCandidates("cold", true), null);

  // Delete happens during cold inventory
  await h.plugin.app.vault.delete(h.initialFile);
  h.s.finish("cold", true);

  // Vault must run another inventory; config inventory completed cleanly and stays indexed
  assert.equal(h.s.begin("second", true, true, false), null);
  assert.deepEqual([...h.s.configCandidates("second", true)], []);
  h.s.finish("second", true);

  // Now both are established and indexed
  assert.equal(h.s.hasConfigBaseline(), true);
  assert.deepEqual([...h.s.begin("third", true, true, false)], []);
  assert.deepEqual([...h.s.configCandidates("third", true)], []);
  h.s.finish("third", true);
});
