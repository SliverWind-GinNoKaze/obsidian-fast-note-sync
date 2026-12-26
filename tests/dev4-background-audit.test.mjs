import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");
const noop = () => {};

class TFile {
  constructor(p, size = 1, mtime = 1) {
    this.path = p;
    this.extension = p.split(".").pop() ?? "";
    this.stat = { mtime, size };
  }
}

class TFolder {
  constructor(p) {
    this.path = p;
  }
}

function transpile(relPath) {
  const sourcePath = path.join(root, relPath);
  const source = readFileSync(sourcePath, "utf8");
  return ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
    fileName: sourcePath,
  }).outputText;
}

function loadModule(relPath, requireStub, extraGlobals = {}) {
  const mod = { exports: {} };
  vm.runInNewContext(transpile(relPath), {
    require: requireStub,
    module: mod,
    exports: mod.exports,
    console,
    window: { setTimeout, clearTimeout, setInterval: () => 2 },
    setTimeout,
    clearTimeout,
    ...extraGlobals,
  });
  return mod.exports;
}

function createSmartSyncHarness({
  store = new Map(),
  verified = true,
  overrides = {},
  initialClock = 1_000_000,
  frameDelayMs = 16,
} = {}) {
  const exports = {};
  const events = {};
  const calls = [];
  const document = { hidden: false };
  let clock = initialClock;
  let nextFrameDelay = frameDelayMs;

  const windowObj = {
    setTimeout: (fn, ms) => {
      if (ms === 16) {
        queueMicrotask(() => {
          clock += nextFrameDelay;
          fn();
        });
      }
      return 1;
    },
    clearTimeout: noop,
    setInterval: () => 2,
  };

  vm.runInNewContext(transpile("src/lib/sync/smart_sync.ts"), {
    exports,
    window: windowObj,
    document,
    activeDocument: document,
    Date: { now: () => clock },
    require: () => ({
      TFile,
      TFolder,
      dumpError: noop,
      hashContent: String,
      hashContentAsync: async (text) => text,
      hashFileWithSize: async (_app, p) => ({ hash: p, size: 1 }),
      isFolderSyncPathExcluded: () => false,
      isPathExcluded: () => false,
      isLargeBinarySyncRisk: () => false,
    }),
  });

  const file = new TFile("x.md");
  const on = (e, fn) => { events[e] = fn; };
  const plugin = {
    app: {
      vault: {
        configDir: ".obsidian",
        on,
        getFileByPath: (p) => (p === file.path ? file : null),
        getAbstractFileByPath: (p) => (p === file.path ? file : null),
        getAllLoadedFiles: () => [file],
        read: async () => "h",
      },
      workspace: { on },
      loadLocalStorage: (key) => store.get(key),
      saveLocalStorage: (key, value) => store.set(key, value),
    },
    settings: {
      api: "https://example.com",
      apiToken: "tok",
      smartSync: true,
      backgroundAudit: true,
      changeSequence: false,
      vault: "v",
      syncEnabled: true,
      configSyncEnabled: true,
      noteSyncLimit: 20,
      ...overrides,
    },
    localStorageManager: { getMetadata: () => verified },
    registerInterval: noop,
    registerEvent: noop,
    websocket: { isAuth: true, isRegister: true },
    fileHashManager: {
      isReady: () => true,
      getValidHash: () => "h",
      getPathHash: () => "h",
      getAllPaths: () => [file.path],
      repairCount: () => 0,
      repairDelay: () => 60_000,
      wasRepairPaused: () => false,
      clearRepairCache: noop,
    },
    folderSnapshotManager: { isReady: () => true, getAllPaths: () => [] },
    configManager: {
      clearAuditSnapshot: noop,
    },
    fileDownloadSessions: new Map(),
    pendingNoteModifies: new Map(),
    pendingUploadHashes: new Map(),
    pendingNoteDeleteAcks: new Set(),
    pendingFileDeleteAcks: new Set(),
    pendingConfigModifies: new Map(),
    pendingConfigDeleteAcks: new Set(),
    syncState: { pendingFileSendSnapshots: new Map(), conflictedPaths: new Set() },
  };

  const s = new exports.SmartSync(plugin, (full) => calls.push(full));
  s.start();

  function warm() {
    assert.equal(s.begin("cold", true, true, false), null);
    assert.equal(s.configCandidates("cold", true), null);
    s.finish("cold", true);
  }

  return {
    s,
    plugin,
    events,
    calls,
    document,
    file,
    warm,
    store,
    getClock: () => clock,
    setClock: (v) => { clock = v; },
    setFrameDelay: (ms) => { nextFrameDelay = ms; },
    idle: async (ms = 0) => {
      clock += ms;
      await s.idle();
    },
  };
}

test("30s startup quiet period blocks premature routine audit and clean restart preserves lastAudit/configVerifiedAt", async () => {
  const store = new Map();
  const a = createSmartSyncHarness({ store, initialClock: 1_000_000 });
  a.warm();
  a.s.stop();

  const savedKey = [...store.keys()][0];
  const saved = JSON.parse(store.get(savedKey));
  assert.equal(saved.running, false);
  assert.equal(saved.interrupted, false);
  assert.equal(saved.lastAudit, 1_000_000);
  assert.equal(saved.configVerifiedAt, 1_000_000);

  // Restart 10 minutes later: clean restart should NOT force auditDue or configsDue.
  const b = createSmartSyncHarness({ store, initialClock: 1_000_000 + 10 * 60_000 });
  let vaultWalks = 0;
  let configAudits = 0;
  let contentReads = 0;
  b.plugin.app.vault.getAllLoadedFiles = () => { vaultWalks++; return [b.file]; };
  b.plugin.app.vault.read = async () => { contentReads++; return "h"; };
  b.plugin.configManager = {
    clearAuditSnapshot: noop,
    auditInventory: async () => { configAudits++; return { changed: [], missing: false, complete: true }; },
  };

  assert.equal(b.s.auditStatus().pending, false);

  // Within the 30s startup quiet period (e.g. 20s after start), routine verifyContent/audits are blocked.
  await b.idle(20_000);
  assert.equal(vaultWalks, 0);
  assert.equal(configAudits, 0);
  assert.equal(contentReads, 0);

  // Past 30s quiet period (e.g. +15s = 35s after start), clean restart still does NOT run vault/config audit
  // because 6h interval has not elapsed; only verifyContent can rotate.
  await b.idle(15_000);
  assert.equal(vaultWalks, 0);
  assert.equal(configAudits, 0);
  assert.equal(contentReads, 1);

  // Brief disconnect/reconnect must NOT unconditionally force auditDue/configsDue or wipe configVerifiedAt.
  b.s.disconnect();
  b.s.connect();
  assert.equal(b.s.auditStatus().pending, false);
  await b.idle(60_000);
  assert.equal(vaultWalks, 0);
  assert.equal(configAudits, 0);

  // Once 6 hours since the persisted lastAudit/configVerifiedAt elapse, both routine audits run.
  await b.idle(6 * 3600_000);
  assert.equal(vaultWalks, 1);
  assert.equal(configAudits, 1);
});

test("abnormal exit (running: true) schedules immediate background audit after 30s startup quiet period", async () => {
  const store = new Map();
  const a = createSmartSyncHarness({ store, initialClock: 2_000_000 });
  a.warm();
  // Do NOT call a.s.stop() -> simulates crash / abnormal exit (running: true in localStorage).
  const savedKey = [...store.keys()][0];
  assert.equal(JSON.parse(store.get(savedKey)).running, true);

  const b = createSmartSyncHarness({ store, initialClock: 2_000_000 + 60_000 });
  let vaultWalks = 0;
  let configAudits = 0;
  b.plugin.app.vault.getAllLoadedFiles = () => { vaultWalks++; return [b.file]; };
  b.plugin.configManager = {
    clearAuditSnapshot: noop,
    auditInventory: async () => { configAudits++; return { changed: [], missing: false, complete: true }; },
  };

  assert.equal(b.s.auditStatus().pending, true);

  // Still respects 30s startup quiet period!
  await b.idle(20_000);
  assert.equal(vaultWalks, 0);
  assert.equal(configAudits, 0);

  // Immediately runs after 30s quiet period without waiting 6 hours.
  await b.idle(15_000);
  assert.equal(vaultWalks, 1);
  assert.equal(configAudits, 1);
  assert.equal(b.s.auditStatus().pending, false);
});

test("ConfigManager.auditInventory pauses and resumes without calling configAllPaths a second time", async () => {
  let clock = 5_000_000;
  let allPathsCalls = 0;
  const allPaths = Array.from({ length: 45 }, (_, i) => `.obsidian/file-${i}.json`);
  const statVisited = [];

  const { ConfigManager } = loadModule(
    "src/lib/sync/config_manager.ts",
    (id) => {
      switch (id) {
        case "obsidian":
          return { normalizePath: (p) => p };
        case "../utils/helpers":
          return {
            showSyncNotice: noop,
            dump: noop,
            dumpError: noop,
            configAddPathExcluded: noop,
            configIsPathExcluded: () => false,
            isPathInConfigSyncDirs: () => true,
            getConfigSyncCustomDirs: () => [],
            getPluginDir: () => ".obsidian/plugins/fast-note-sync",
            isSyncRulesFilePath: () => false,
          };
        case "./operator_config":
          return {
            configRead: async (_path, fn) => fn(),
            configRootFor: () => ".obsidian",
            verifyConfigRoot: async () => true,
            configModify: async () => undefined,
            configDelete: async () => undefined,
            configAllPaths: async () => {
              allPathsCalls++;
              return [...allPaths];
            },
            configShouldSyncFile: () => true,
          };
        default:
          throw new Error(`Unexpected require: ${id}`);
      }
    },
    { Date: { now: () => clock } },
  );

  const plugin = {
    app: {
      vault: {
        configDir: ".obsidian",
        adapter: {
          exists: async () => false,
          read: async () => "[]",
          stat: async (p) => {
            statVisited.push(p);
            return { type: "file", mtime: 100, size: 10 };
          },
        },
      },
    },
    settings: { vault: "v", configSyncEnabled: true },
    configHashManager: {
      getValidHash: () => "same-hash",
      getAllPaths: () => allPaths,
    },
    localStorageManager: { syncPathPrefix: ".obsidian/plugins/fast-note-sync/" },
    smartSync: { auditConfigChanged: noop },
    ignoredConfigFiles: new Set(),
    lastSyncPathDeleted: new Set(),
  };

  const cm = new ConfigManager(plugin);
  let offset = 0;
  let pauseCalls = 0;

  // First pass: pause after the first 20-file slice.
  const first = await cm.auditInventory(
    offset,
    () => true,
    async () => {
      pauseCalls++;
      return true;
    },
    (next) => { offset = next; },
  );
  assert.equal(first, undefined);
  assert.equal(allPathsCalls, 1);
  assert.equal(pauseCalls, 1);
  assert.equal(offset, 20);

  // Resume 30s later: must reuse cached auditSnapshotPaths without re-calling configAllPaths!
  clock += 30_000;
  const second = await cm.auditInventory(
    offset,
    () => true,
    async () => false,
    (next) => { offset = next; },
  );
  assert.equal(allPathsCalls, 1, "configAllPaths must not be called again on resume");
  assert.deepEqual({ ...second, changed: [...second.changed] }, { changed: [], missing: false, complete: true });
  assert.equal(offset, 45);
  assert.equal(statVisited.length, 45, "every file should be stat'd exactly once across pause/resume");

  // After completion, snapshot is cleared so a brand-new audit (offset = 0) enumerates fresh paths.
  const third = await cm.auditInventory(0, () => true, async () => false, noop);
  assert.equal(allPathsCalls, 2);
  assert.equal(third.complete, true);
});

test("verifyContent persists contentOffset after a small (<64) batch", async () => {
  const store = new Map();
  const a = createSmartSyncHarness({ store, initialClock: 3_000_000 });
  a.warm();
  a.s.stop();

  const b = createSmartSyncHarness({ store, initialClock: 3_000_000 + 60_000 });
  const files = Array.from({ length: 20 }, (_, i) => new TFile(`note-${i}.md`, 10, 1));
  const fileMap = new Map(files.map((f) => [f.path, f]));
  b.plugin.app.vault.getFileByPath = (p) => fileMap.get(p) ?? null;
  b.plugin.app.vault.getAllLoadedFiles = () => files;
  b.plugin.app.vault.read = async () => "h";
  b.plugin.fileHashManager.getAllPaths = () => files.map((f) => f.path);

  // Advance past 30s startup quiet period; verifyContent checks 8 files (< 64) and must persist contentOffset = 8.
  await b.idle(35_000);
  const key = [...store.keys()][0];
  const saved = JSON.parse(store.get(key));
  assert.equal(saved.contentOffset, 8, "contentOffset should be persisted after an 8-file batch");

  // Clean restart restores contentOffset = 8 and continues from note-8.md.
  b.s.stop();
  const c = createSmartSyncHarness({ store, initialClock: 3_000_000 + 120_000 });
  const readPaths = [];
  c.plugin.app.vault.getFileByPath = (p) => fileMap.get(p) ?? null;
  c.plugin.app.vault.read = async (f) => { readPaths.push(f.path); return "h"; };
  c.plugin.fileHashManager.getAllPaths = () => files.map((f) => f.path);

  await c.idle(35_000);
  assert.equal(readPaths[0], "note-8.md");
  assert.equal(readPaths.length, 8);
  assert.equal(JSON.parse(store.get(key)).contentOffset, 16);
});

test("pause() tightens renderer lag threshold to 36ms and vault structural absence preserves configBaseline", async () => {
  const store = new Map();
  const a = createSmartSyncHarness({ store, initialClock: 4_000_000 });
  a.warm();
  a.s.stop();

  // Part A: 40ms frame delay (>= 36ms, < old 80ms) pauses background audit and saves offset.
  const b = createSmartSyncHarness({ store, initialClock: 4_000_000 + 6 * 3600_000 + 60_000, frameDelayMs: 40 });
  const files = Array.from({ length: 250 }, (_, i) => new TFile(`f-${i}.md`));
  b.plugin.app.vault.getAllLoadedFiles = () => files;
  b.plugin.fileHashManager.getAllPaths = () => files.map((f) => f.path);
  let visited = 0;
  b.plugin.fileHashManager.getValidHash = () => { visited++; return "h"; };

  await b.idle(35_000);
  assert.equal(visited, 100, "40ms scheduling delay should pause after first 100-item slice");
  const key = [...store.keys()][0];
  assert.equal(JSON.parse(store.get(key)).offset, 100);

  // Part B: vault-only structural absence invalidates vault without wiping configBaseline.
  const c = createSmartSyncHarness({ initialClock: 4_000_000 });
  c.warm();
  c.plugin.app.vault.getAllLoadedFiles = () => [];
  c.plugin.app.vault.getFileByPath = () => null;
  c.plugin.fileHashManager.getAllPaths = () => ["deleted-offline.md"];

  await c.idle(6 * 3600_000 + 35_000);
  assert.deepEqual(c.calls, [false]);
  // Vault must run a full inventory (begin returns null), while config stays indexed (non-null).
  assert.equal(c.s.begin("after-structural", true, true, false), null);
  assert.deepEqual([...c.s.configCandidates("after-structural", true)], []);
  assert.equal(c.s.hasConfigBaseline(), true);
});

test("repairPartitions passes buckets, reuses cached remote snapshot across pause(), and does not burn repairFailures", async () => {
  let clock = 10_000_000;
  const helpers = loadModule(
    "src/lib/utils/helpers.ts",
    (id) => {
      switch (id) {
        case "obsidian":
          return {
            Notice: class { setMessage() {} hide() {} },
            normalizePath: (p) => p,
            TFolder: class {},
            Platform: { isMobile: false },
            App: class {},
          };
        case "../../i18n/lang":
          return { $: (k) => k };
        case "../../main":
          return {};
        case "../sync/sync_log_manager":
          return { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: noop }) } };
        case "../helpers_obsidian_bypass":
          return {
            nativeFetch: noop,
            vaultDelete: noop,
            dump: noop,
            dumpError: noop,
            setLogEnabled: noop,
            logLevel: noop,
          };
        default:
          throw new Error(`Unexpected require in helpers: ${id}`);
      }
    },
    {
      activeDocument: undefined,
      crypto: { getRandomValues: (arr) => arr },
      Date: { now: () => clock },
    },
  );

  const { FileHashManager } = loadModule(
    "src/lib/storage/file_hash_manager.ts",
    (id) => {
      if (id === "obsidian") return { Platform: { isAndroidApp: false } };
      if (id === "../utils/helpers") return helpers;
      if (id === "../../main") return {};
      throw new Error(`Unexpected require in file_hash_manager: ${id}`);
    },
    { Date: { now: () => clock } },
  );

  const ls = new Map();
  const disk = new Map();
  const plugin = {
    app: {
      loadLocalStorage: (k) => (ls.has(k) ? ls.get(k) : null),
      saveLocalStorage: (k, v) => { if (v === null) ls.delete(k); else ls.set(k, v); },
      vault: {
        configDir: ".obsidian",
        getName: () => "vault",
        getFiles: () => [],
        getFileByPath: () => null,
        getAbstractFileByPath: () => null,
        read: async () => "",
        adapter: {
          exists: async (p) => disk.has(p),
          read: async (p) => disk.get(p),
          write: async (p, d) => { disk.set(p, d); },
          mkdir: async () => undefined,
          list: async () => ({ files: [...disk.keys()], folders: [] }),
        },
      },
    },
    manifest: { dir: ".obsidian/plugins/fast-note-sync" },
    settings: {
      api: "https://example.com",
      apiToken: "tok",
      vault: "v",
      syncEnabled: true,
      noteSyncLimit: 20,
      cloudPreviewEnabled: false,
      binarySyncLimitEnabled: false,
      syncExcludeFolders: "",
      syncExcludeExtensions: "",
      syncExcludeWhitelist: "",
    },
    syncState: { conflictedPaths: new Set() },
  };

  let m = new FileHashManager(plugin);
  await m.initialize();
  for (let i = 0; i < 1200; i++) m.setFileHash(`n-${i}.md`, "base", 1, 1);
  m.flush();
  await new Promise((r) => setTimeout(r, 25));

  // Find a bucket with at least 3 files and tear it.
  const byBucket = new Map();
  for (let i = 0; i < 1200; i++) {
    const p = `n-${i}.md`;
    const id = m.bucket(p);
    if (!byBucket.has(id)) byBucket.set(id, []);
    byBucket.get(id).push(p);
  }
  const [targetBucket, targetPaths] = [...byBucket.entries()].find(([, arr]) => arr.length >= 3);
  const shardPaths = targetPaths.slice(0, 3);
  ls.set(`fns-hash-part-v1-${targetBucket}`, "torn");
  disk.set(`.obsidian/plugins/fast-note-sync/hash-part-${targetBucket}.json`, "torn");

  m = new FileHashManager(plugin);
  await m.initialize();
  assert.equal(m.repairCount(), 1);

  const files = shardPaths.map((p) => ({ path: p, extension: "md", stat: { mtime: 1, size: 1 } }));
  const fileByPath = new Map(files.map((f) => [f.path, f]));
  plugin.app.vault.getFiles = () => files;
  plugin.app.vault.getFileByPath = (p) => fileByPath.get(p) ?? null;
  plugin.app.vault.getAbstractFileByPath = (p) => fileByPath.get(p) ?? null;
  plugin.app.vault.read = async (f) => `body:${f.path}`;

  const remoteItems = shardPaths.map((p) => ({
    path: p,
    contentHash: helpers.hashContent(`body:${p}`),
    size: 1,
  }));
  const mirrorCalls = [];
  plugin.api = {
    mirrorInventory: async (kind, buckets) => {
      mirrorCalls.push({ kind, buckets });
      return kind === "note" ? remoteItems : [];
    },
  };

  // First call: pause after verifying the 1st file.
  let pauseChecks = 0;
  const r1 = await m.repairPartitions(
    () => true,
    async () => {
      pauseChecks++;
      return pauseChecks === 1;
    },
  );
  assert.equal(r1, false);
  assert.equal(m.wasRepairPaused(), true);
  assert.equal(mirrorCalls.length, 2, "initial pass fetches note & file inventory once");
  assert.deepEqual({ kind: mirrorCalls[0].kind, buckets: [...mirrorCalls[0].buckets] }, { kind: "note", buckets: [targetBucket] });
  assert.deepEqual({ kind: mirrorCalls[1].kind, buckets: [...mirrorCalls[1].buckets] }, { kind: "file", buckets: [targetBucket] });
  assert.equal(m.awaitingRepair(shardPaths[0]), false, "first file was verified before pause");
  assert.equal(m.awaitingRepair(shardPaths[1]), true, "remaining files still awaiting repair");

  // Second call 20s later: resumes directly from cached remote snapshot without calling mirrorInventory again!
  clock += 20_000;
  const r2 = await m.repairPartitions(() => true, async () => false);
  assert.equal(r2, false);
  assert.equal(m.wasRepairPaused(), false);
  assert.equal(mirrorCalls.length, 2, "must reuse cached remote snapshot on resume without HTTP re-fetch");
  assert.equal(m.repairCount(), 0, "all files in damaged shard repaired");
  assert.equal(m.repairDelay(), 60_000, "user-triggered pause must not burn repairFailures");

  // Also verify SmartSync.idle() paces paused repairPartitions with 20s resume delay (not 0 or 60s).
  const h = createSmartSyncHarness({ initialClock: 20_000_000 });
  let repairRuns = 0;
  h.plugin.fileHashManager.repairCount = () => 1;
  h.plugin.fileHashManager.wasRepairPaused = () => true;
  h.plugin.fileHashManager.repairPartitions = async () => { repairRuns++; return false; };
  await h.idle(20_000);
  assert.equal(repairRuns, 1);
  await h.idle(10_000);
  assert.equal(repairRuns, 1, "should wait 20s resume delay after pause");
  await h.idle(11_000);
  assert.equal(repairRuns, 2, "should resume once 20s pacing elapses");
});

test("HttpApiService.mirrorInventory appends sorted deduplicated buckets query when provided", async () => {
  const { HttpApiService } = loadModule(
    "src/lib/api/http_api_service.ts",
    (id) => {
      switch (id) {
        case "obsidian":
          return { requestUrl: async () => ({ status: 200, json: {} }) };
        case "../utils/helpers":
          return {
            hashContent: String,
            addRandomParam: (u) => u,
            showSyncNotice: noop,
            dump: noop,
            dumpError: noop,
            nativeFetch: noop,
            isAllowedRedirect: () => true,
          };
        case "../utils/types":
          return { CLIENT_TYPE: "obsidian" };
        case "../../i18n/lang":
          return { getLocale: () => "en" };
        default:
          throw new Error(`Unexpected require in http_api_service: ${id}`);
      }
    },
  );

  const requested = [];
  const api = new HttpApiService({
    settings: { vault: "my vault" },
  });
  api.request = async (endpoint) => {
    requested.push(endpoint);
    return {
      status: 200,
      finalUrl: endpoint,
      json: {
        code: 200,
        data: { mirror: 1, vault: "my vault", kind: "note", items: [] },
      },
    };
  };

  await api.mirrorInventory("note");
  await api.mirrorInventory("note", []);
  await api.mirrorInventory("note", [12, 3, 12, 0]);

  assert.equal(requested[0], "/api/notes?mirror=1&vault=my%20vault");
  assert.equal(requested[1], "/api/notes?mirror=1&vault=my%20vault");
  assert.equal(requested[2], "/api/notes?mirror=1&vault=my%20vault&buckets=0,3,12");
});
