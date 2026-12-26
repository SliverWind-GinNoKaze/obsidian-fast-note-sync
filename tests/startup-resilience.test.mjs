import { waveModules } from "./wave-fixture.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);

if (typeof globalThis.window === "undefined") {
  globalThis.window = globalThis;
}
if (typeof globalThis.WebSocket === "undefined") {
  globalThis.WebSocket = { OPEN: 1, CLOSING: 2, CLOSED: 3 };
}

function loadTsModule(relPath, mocks = {}) {
  const fullPath = path.join(root, relPath);
  const src = fs.readFileSync(fullPath, "utf8");
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  });
  const mod = { exports: {} };
  const customRequire = (id) => {
    if (id in mocks) return mocks[id];
    if (Object.hasOwn(waveModules, id)) return waveModules[id];
    return require(id);
  };
  const fn = vm.runInThisContext(`(function(exports, require, module, __filename, __dirname){${outputText}\n})`, { filename: fullPath });
  fn(mod.exports, customRequire, mod, fullPath, path.dirname(fullPath));
  return mod.exports;
}

function createOperatorConfigModule() {
  return loadTsModule("src/lib/sync/operator_config.ts", {
    obsidian: { normalizePath: (p) => String(p).replace(/\\/g, "/") },
    "../utils/helpers": {
      getConfigSyncCustomDirs: () => [],
      hashContent: (s) => `h:${s.length}:${s}`,
      dump: () => {},
      dumpError: () => {},
      configIsPathExcluded: () => false,
      isPathInConfigSyncDirs: () => true,
      showSyncNotice: () => {},
      isInWhitelist: () => false,
      checkAndNotifyCaseConflict: () => false,
      parseRules: () => [],
      isPathMatch: () => false,
      isSyncRulesFilePath: () => false,
      isSyncRulesAncestor: () => false,
      readFileSnapshot: async (app, p, options = {}) => {
        const stat = options.stat ?? await app.vault.adapter.stat(p);
        if (!stat) return null;
        const buf = await app.vault.adapter.readBinary(p);
        const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
        return {
          hash: `h:${buf.byteLength}:${text}`,
          size: buf.byteLength,
          mtime: stat.mtime,
          ctime: stat.ctime ?? stat.mtime,
          ...(options.includeContent ? { text } : {}),
        };
      },
    },
    "./sync_log_manager": {
      SyncLogManager: { getInstance: () => ({ addLog: () => "id", addOrUpdateLog: () => "id" }) },
    },
    "../../i18n/lang": { $: (k) => k },
  });
}

test("configRead tolerates up to 3 transient FS errors during startup plugin atomic saves", async () => {
  const opConfig = createOperatorConfigModule();
  let attempts = 0;
  const val = await opConfig.configRead(".obsidian/plugins/demo/data.json", async () => {
    attempts++;
    if (attempts <= 3) throw new Error("ENOENT: transient atomic rename");
    return "stable-content";
  }, 5000);
  assert.equal(val, "stable-content");
  assert.equal(attempts, 4);
});

test("readStableConfigSnapshot retries when a third-party plugin mutates the file mid-read, and returns busy if continuously mutated", async () => {
  const opConfig = createOperatorConfigModule();

  // Case 1: plugin writes once mid-read, then settles -> succeeds cleanly
  let statCalls = 0;
  const appSettling = {
    vault: {
      adapter: {
        stat: async () => {
          statCalls++;
          // attempt 0: before=100, after=200 (mutated!); attempt 1: before=200, after=200 (stable!)
          if (statCalls === 1) return { type: "file", mtime: 100, ctime: 100, size: 5 };
          return { type: "file", mtime: 200, ctime: 100, size: 7 };
        },
        readBinary: async () => new TextEncoder().encode(statCalls <= 1 ? "hello" : "hello!!").buffer,
      },
    },
  };
  const okRes = await opConfig.readStableConfigSnapshot(appSettling, ".obsidian/plugins/demo/data.json", {
    includeContent: true,
    verifyConsistency: true,
    maxRetries: 3,
    ms: 5000,
  });
  assert.equal(okRes.status, "ok");
  assert.equal(okRes.snapshot.text, "hello!!");
  assert.equal(okRes.snapshot.mtime, 200);

  // Case 2: plugin keeps rewriting on every read -> returns { status: "busy" } instead of throwing
  let tick = 0;
  const appBusy = {
    vault: {
      adapter: {
        stat: async () => ({ type: "file", mtime: ++tick * 10, ctime: 10, size: 5 }),
        readBinary: async () => new TextEncoder().encode("12345").buffer,
      },
    },
  };
  const busyRes = await opConfig.readStableConfigSnapshot(appBusy, ".obsidian/plugins/noisy/data.json", {
    includeContent: true,
    verifyConsistency: true,
    maxRetries: 2,
    ms: 5000,
  });
  assert.equal(busyRes.status, "busy");
});

test("checkSyncCompletion reconnects a silent incremental inventory at 8s", async () => {
  const logs = [];
  const op = loadTsModule("src/lib/sync/operator.ts", {
    "./mirror": { prepareMirror: async () => ({}) },
    obsidian: { TFolder: class {}, TFile: class {}, normalizePath: (p) => p },
    "./operator_file": {
      isPluginUnloading: false,
      resetFileDownloadSessions: () => {},
      failStalledFileDownloadSessions: () => {},
    },
    "../utils/helpers": {
      dump: () => {},
      dumpError: () => {},
      showSyncNotice: () => {},
      hashContent: (s) => s,
    },
    "./operator_config": {},
    "./operator_note": {},
    "./operator_folder": {},
    "../storage/file_cloud_preview": { FileCloudPreview: {} },
    "./sync_log_manager": {
      SyncLogManager: { getInstance: () => ({ addLog: (...args) => logs.push(args) }) },
    },
    "./websocket_action": {},
    "../../i18n/lang": { $: (k) => k },
    "../../views/confirm-modal": { ConfirmModal: class {} },
  });

  let forcedReconnects = 0;
  let statusText = "";
  const plugin = {
    isSyncing: true,
    isSyncRequesting: false,
    settings: { syncEnabled: true, configSyncEnabled: true },
    syncState: { activeSyncContext: "ctx-stalled-50", progressCheckIntervalId: null },
    websocket: {
      ws: { readyState: 1, bufferedAmount: 0 },
      forceReconnectStalledSync: () => {
        forcedReconnects++;
        plugin.syncState.activeSyncContext = null;
        plugin.isSyncing = false;
      },
    },
    fileDownloadSessions: new Map(),
    progressTracker: {
      getLastActivityTime: () => Date.now() - 8000,
      getSyncEndWait: () => ({elapsedMs: 8000, partial: false}),
      getPhase: () => "upload",
      isTypeFullyDone: () => false,
      getOverallPct: () => 50,
      forceComplete: () => {},
    },
    updateStatusBar: (t) => { statusText = t; },
  };

  await op.checkSyncCompletion(plugin, undefined, Date.now() - 8000, "ctx-stalled-50");
  assert.equal(forcedReconnects, 1);
  assert.equal(plugin.isSyncing, false);
  assert.equal(plugin.syncState.activeSyncContext, null);
  assert.equal(logs.some((l) => l[1] === "SyncTimeout"), true);
  assert.ok(statusText.length > 0);
});

test("configShouldSyncFile ignores atomic-save temp/lock/journal artifacts", () => {
  const opConfig = createOperatorConfigModule();
  const plugin = {
    app: { vault: { configDir: ".obsidian" } },
    localStorageManager: { syncPathPrefix: "__ls__/", getKeys: () => [] },
    settings: {},
  };
  assert.equal(opConfig.configShouldSyncFile(".obsidian/plugins/demo/data.json", plugin), true);
  assert.equal(opConfig.configShouldSyncFile(".obsidian/plugins/demo/data.json.tmp", plugin), false);
  assert.equal(opConfig.configShouldSyncFile(".obsidian/plugins/demo/data.json.lock", plugin), false);
  assert.equal(opConfig.configShouldSyncFile(".obsidian/plugins/demo/cache.db-wal", plugin), false);
  assert.equal(opConfig.configShouldSyncFile(".obsidian/plugins/demo/~$data.json", plugin), false);
});

test("retrySingleFile resets retry pause, releases repair hold, and syncs only the target file", async () => {
  class FakeTFile {
    constructor(p) { this.path = p; }
  }
  const retriedFiles = [];
  const resolved = [];
  const op = loadTsModule("src/lib/sync/operator.ts", {
    "./mirror": { prepareMirror: async () => ({}) },
    obsidian: { TFolder: class {}, TFile: FakeTFile, normalizePath: (p) => p },
    "./operator_file": {
      fileModify: async (f) => { retriedFiles.push(f.path); return true; },
      isPluginUnloading: false,
      resetFileDownloadSessions: () => {},
      failStalledFileDownloadSessions: () => {},
    },
    "../utils/helpers": {
      dump: () => {},
      dumpError: () => {},
      showSyncNotice: () => {},
      hashContent: (s) => `h:${s}`,
      isPathInConfigSyncDirs: (p) => p.startsWith(".obsidian/"),
    },
    "./operator_config": { configModify: async () => {}, configRead: (_p, fn) => fn() },
    "./operator_note": { noteModify: async () => {} },
    "./operator_folder": {},
    "../storage/file_cloud_preview": { FileCloudPreview: {} },
    "./sync_log_manager": {
      SyncLogManager: {
        getInstance: () => ({
          addLog: () => {},
          resolveFailures: (actions, p) => resolved.push({ actions, path: p }),
        }),
      },
    },
    "./websocket_action": {},
    "../../i18n/lang": { $: (k) => k },
    "../../views/confirm-modal": { ConfirmModal: class {} },
  });

  let resetPath = null;
  let releasedPath = null;
  let repairCalled = 0;
  const target = "Components/History/closeReflectDiag.json";
  const plugin = {
    settings: { syncEnabled: true, configSyncEnabled: true, vault: "AstroScope" },
    websocket: { isAuth: true, isConnected: () => true, SendMessage: async () => true },
    smartSync: { resetPathRetry: (p) => { resetPath = p; } },
    fileHashManager: {
      awaitingRepair: (p) => p === target && releasedPath !== p,
      repairPartitions: async () => { repairCalled++; return false; },
      releaseRepairHold: (p) => { releasedPath = p; },
    },
    app: { vault: { getAbstractFileByPath: (p) => (p === target ? new FakeTFile(p) : null) } },
    localStorageManager: { getMetadata: () => 0 },
  };

  const ok = await op.retrySingleFile(plugin, target, "attachment");
  assert.equal(ok, true);
  assert.equal(resetPath, target);
  assert.equal(repairCalled, 1);
  assert.equal(releasedPath, target);
  assert.deepEqual(retriedFiles, [target]);
  assert.equal(resolved.length, 0, "a sent request still needs its ACK");
});
