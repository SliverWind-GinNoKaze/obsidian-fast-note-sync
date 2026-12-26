import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { vnextProtocol } from "./vnext-protocol-loader.mjs";

const root = path.resolve(import.meta.dirname, "..");

function normalizePath(p) {
  const parts = String(p).replace(/\\/g, "/").split("/");
  const out = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

function loadTsModule(relPath, mocks = {}, extraGlobals = {}) {
  const fullPath = path.join(root, relPath);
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
  const windowObj = {
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const documentObj = {
    visibilityState: "visible",
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const customRequire = (id) => {
    if (id in mocks) return mocks[id];
    throw new Error(`Unexpected require in ${relPath}: ${id}`);
  };
  vm.runInNewContext(
    outputText,
    {
      require: customRequire,
      module: mod,
      exports: mod.exports,
      console,
      window: windowObj,
      document: documentObj,
      activeDocument: documentObj,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      Date,
      Map,
      Set,
      Promise,
      Array,
      Object,
      Error,
      RegExp,
      JSON,
      Math,
      ...extraGlobals,
    },
    { filename: fullPath },
  );
  return mod.exports;
}

function createHarness() {
  const excludedPaths = new Set();
  const wsSent = [];

  const obsidianMock = {
    normalizePath,
    TAbstractFile: class {},
    TFile: class {},
    TFolder: class {},
    Platform: { isMobile: false },
    Menu: class {},
    MenuItem: class {},
    EventRef: class {},
    App: class {},
  };

  const helpersMock = {
    dump: () => {},
    dumpError: () => {},
    showSyncNotice: () => {},
    hashContent: (s) => `h:${s.length}:${s}`,
    getPluginDir: () => ".obsidian/plugins/fast-note-sync",
    getConfigSyncCustomDirs: () => [],
    isSyncRulesFilePath: () => false,
    isSyncRulesAncestor: () => false,
    isInWhitelist: () => false,
    checkAndNotifyCaseConflict: () => false,
    parseRules: () => [],
    isPathMatch: () => false,
    readFileSnapshot: async () => null,
    configAddPathExcluded: (p) => {
      excludedPaths.add(normalizePath(p));
    },
    configIsPathExcluded: (p) => {
      const n = normalizePath(p);
      for (const ex of excludedPaths) {
        if (n === ex || n.startsWith(ex + "/")) return true;
      }
      return false;
    },
    isPathInConfigSyncDirs: (p, plugin) => {
      const n = normalizePath(p);
      const cfg = normalizePath(plugin.app.vault.configDir);
      return n === cfg || n.startsWith(cfg + "/");
    },
  };

  const opConfig = loadTsModule("src/lib/sync/operator_config.ts", {
    obsidian: obsidianMock,
    "../utils/helpers": helpersMock,
    "./sync_log_manager": {
      SyncLogManager: { getInstance: () => ({ addLog: () => "id", addOrUpdateLog: () => "id" }) },
    },
    "../../i18n/lang": { $: (k) => k },
    "./vnext_protocol": vnextProtocol,
  });

  const { ConfigManager } = loadTsModule("src/lib/sync/config_manager.ts", {
    obsidian: obsidianMock,
    "../utils/helpers": helpersMock,
    "./operator_config": {
      configRead: (_p, fn) => fn(),
      configRootFor: () => ".obsidian",
      verifyConfigRoot: async () => {},
      configModify: async (p) => {
        wsSent.push({ action: "SettingModify", path: p });
      },
      configDelete: async (p) => {
        wsSent.push({ action: "SettingDelete", path: p });
      },
      configAllPaths: async () => [],
      configShouldSyncFile: opConfig.configShouldSyncFile,
    },
  });

  const { EventManager } = loadTsModule("src/lib/utils/events_manager.ts", {
    obsidian: obsidianMock,
    "../sync/operator_note": {},
    "../sync/operator_file": {},
    "../sync/operator_folder": {},
    "../../views/note-history/history-modal": { NoteHistoryModal: class {} },
    "./helpers": helpersMock,
    "../sync/operator_config": { configShouldSyncFile: opConfig.configShouldSyncFile },
    "../../views/share-modal": { ShareModal: class {} },
    "../../i18n/lang": { $: (k) => k },
    "./vnext_protocol": vnextProtocol,
  });

  const rawListeners = [];
  const smartSyncCalls = [];
  const handleRawCalls = [];

  const plugin = {
    settings: {
      configSyncEnabled: true,
      manualSyncEnabled: false,
      readonlySyncEnabled: false,
      syncUpdateDelay: 0,
      vault: "test-vault",
    },
    manifest: { id: "fast-note-sync", version: "1.0.0" },
    app: {
      vault: {
        configDir: ".obsidian",
        on: (name, cb) => {
          if (name === "raw") rawListeners.push(cb);
          return { name, cb };
        },
        adapter: {
          exists: async () => false,
          stat: async () => ({ type: "file", mtime: 1000, ctime: 1000, size: 10 }),
          read: async () => "[]",
        },
      },
      workspace: {
        on: () => ({}),
      },
    },
    localStorageManager: {
      syncPathPrefix: "__ls__/",
      getKeys: () => [],
      pathToKey: () => null,
    },
    fileHashManager: {
      isReady: () => true,
    },
    configHashManager: {
      getAllPaths: () => [],
    },
    ignoredConfigFiles: new Set(),
    lastSyncPathDeleted: new Set(),
    isSyncing: false,
    unloaded: false,
    websocket: {
      isAuth: false,
      ws: { readyState: 0 },
    },
    smartSync: {
      configChanged: (p) => smartSyncCalls.push(p),
      hasConfigBaseline: () => true,
    },
    register: () => {},
    registerEvent: () => {},
  };

  const configManager = new ConfigManager(plugin);
  const origHandleRawEvent = configManager.handleRawEvent.bind(configManager);
  configManager.handleRawEvent = async (p, eventEnter) => {
    handleRawCalls.push({ path: p, eventEnter });
    return origHandleRawEvent(p, eventEnter);
  };
  plugin.configManager = configManager;

  const eventManager = new EventManager(plugin);
  eventManager.registerEvents();
  assert.equal(rawListeners.length, 1, "raw listener should be registered");

  const emitRaw = (p) => rawListeners[0](p);

  return {
    plugin,
    configManager,
    eventManager,
    emitRaw,
    smartSyncCalls,
    handleRawCalls,
    wsSent,
    excludedPaths,
  };
}

test("Risk #2: pre-auth watchRaw marks smartSync dirty and updates startup quiescence without sending live WS", async () => {
  const { plugin, configManager, eventManager, emitRaw, smartSyncCalls, handleRawCalls, wsSent } = createHarness();
  try {
    // Baseline: before any raw write, waitForStartupQuiescence returns immediately (~0ms)
    const t0 = Date.now();
    await configManager.waitForStartupQuiescence(() => true, 80, 300);
    assert.ok(Date.now() - t0 < 40, "should not wait when no raw writes have been observed");

    // Pre-auth write from a third-party plugin during startup
    assert.equal(plugin.websocket.isAuth, false);
    emitRaw(".obsidian\\plugins\\third-party\\data.json");

    // 1) smartSync must record the normalized dirty path immediately
    assert.deepEqual(smartSyncCalls, [".obsidian/plugins/third-party/data.json"]);

    // 2) waitForStartupQuiescence must observe the pre-auth write and actually wait
    const t1 = Date.now();
    await configManager.waitForStartupQuiescence(() => true, 80, 300);
    const waited = Date.now() - t1;
    assert.ok(waited >= 60, `expected quiescence wait >= 60ms after pre-auth write, got ${waited}ms`);

    // 3) No live handleRawEvent or WS message should have been scheduled/sent while unauthenticated
    await new Promise((resolve) => setTimeout(resolve, 360));
    assert.equal(handleRawCalls.length, 0, "handleRawEvent must not run pre-auth");
    assert.equal(wsSent.length, 0, "no live WS config messages may be sent pre-auth");
  } finally {
    eventManager.stop();
  }
});

test("Risk #2: manualSyncEnabled still tracks pre-auth/local writes without live push; readonlySyncEnabled tracks nothing", async () => {
  const { plugin, eventManager, emitRaw, smartSyncCalls, handleRawCalls } = createHarness();
  try {
    plugin.websocket.isAuth = true;
    plugin.websocket.ws.readyState = 1;
    plugin.settings.manualSyncEnabled = true;

    emitRaw(".obsidian/plugins/manual-test/data.json");
    assert.deepEqual(smartSyncCalls, [".obsidian/plugins/manual-test/data.json"]);

    // In readonlySyncEnabled, do NOT mark outgoing dirty or note raw write
    plugin.settings.manualSyncEnabled = false;
    plugin.settings.readonlySyncEnabled = true;
    emitRaw(".obsidian/plugins/readonly-test/data.json");
    assert.deepEqual(smartSyncCalls, [".obsidian/plugins/manual-test/data.json"]);

    await new Promise((resolve) => setTimeout(resolve, 360));
    assert.equal(handleRawCalls.length, 0, "manual/readonly modes must not schedule live handleRawEvent");
  } finally {
    eventManager.stop();
  }
});

test("Risk #2: ignored, deleted, excluded, temp, disabled, and out-of-scope paths remain ignored", async () => {
  const { plugin, configManager, eventManager, emitRaw, smartSyncCalls, handleRawCalls } = createHarness();
  try {
    plugin.ignoredConfigFiles.add(".obsidian/plugins/self-written/data.json");
    plugin.lastSyncPathDeleted.add(".obsidian/plugins/deleted-plugin/data.json");

    // Ignored (self-written) path
    emitRaw(".obsidian/plugins/self-written/data.json");
    // Recently deleted by sync
    emitRaw(".obsidian/plugins/deleted-plugin/data.json");
    // Excluded by ConfigManager constructor (plugin's own data.json and hot-reload)
    emitRaw(".obsidian/plugins/fast-note-sync/data.json");
    emitRaw(".obsidian/plugins/hot-reload/main.js");
    // Temp / lock / journal artifacts (filtered by configShouldSyncFile)
    emitRaw(".obsidian/plugins/demo/data.json.tmp");
    emitRaw(".obsidian/plugins/demo/data.json.lock");
    emitRaw(".obsidian/plugins/demo/cache.db-wal");
    emitRaw(".obsidian/plugins/demo/~$data.json");
    // Workspace root files excluded by configShouldSyncFile
    emitRaw(".obsidian/workspace.json");
    // Outside config sync dirs
    emitRaw("notes/daily.md");
    // Disabled configSyncEnabled
    plugin.settings.configSyncEnabled = false;
    emitRaw(".obsidian/plugins/disabled-test/data.json");
    plugin.settings.configSyncEnabled = true;

    // Also direct noteRawWrite checks on ignored/deleted/outside/.git
    configManager.noteRawWrite(".obsidian/plugins/self-written/data.json");
    configManager.noteRawWrite(".obsidian/plugins/deleted-plugin/data.json");
    configManager.noteRawWrite(".obsidian/.git/index");
    configManager.noteRawWrite("notes/daily.md");

    assert.equal(smartSyncCalls.length, 0, "no ignored/excluded/temp/out-of-scope path should mark smartSync dirty");
    assert.equal(handleRawCalls.length, 0, "no handleRawEvent should be called");

    // Quiescence must still return immediately since none of the above were valid third-party config writes
    const t0 = Date.now();
    await configManager.waitForStartupQuiescence(() => true, 80, 300);
    assert.ok(Date.now() - t0 < 40, "ignored/excluded/temp writes must not trigger startup quiescence wait");
  } finally {
    eventManager.stop();
  }
});

test("Risk #2: after isAuth === true, watchRaw still schedules handleRawEvent normally", async () => {
  const { plugin, eventManager, emitRaw, smartSyncCalls, handleRawCalls, wsSent } = createHarness();
  try {
    plugin.websocket.isAuth = true;
    plugin.websocket.ws.readyState = 1;

    emitRaw(".obsidian/plugins/live-plugin/data.json");
    assert.deepEqual(smartSyncCalls, [".obsidian/plugins/live-plugin/data.json"]);

    // Wait for runWithDelay(..., 300) to fire
    await new Promise((resolve) => setTimeout(resolve, 380));

    assert.equal(handleRawCalls.length, 1, "handleRawEvent should fire once after auth");
    assert.deepEqual(handleRawCalls[0], {
      path: ".obsidian/plugins/live-plugin/data.json",
      eventEnter: true,
    });
    assert.equal(wsSent.length, 1, "live configModify should execute once after auth");
    assert.deepEqual(wsSent[0], {
      action: "SettingModify",
      path: ".obsidian/plugins/live-plugin/data.json",
    });
  } finally {
    eventManager.stop();
  }
});
