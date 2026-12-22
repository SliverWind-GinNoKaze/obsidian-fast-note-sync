import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { resources } from "./resource-harness.mjs";

const noop = () => {};

function transpile(relPath) {
  return ts.transpileModule(readFileSync(new URL("../src/" + relPath, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

function makeClock() {
  let nextId = 1;
  const timers = new Map();
  return {
    window: {
      setTimeout(fn) {
        const id = nextId++;
        timers.set(id, fn);
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    },
    pending: () => timers.size,
    runAll() {
      for (const [id, fn] of Array.from(timers)) {
        timers.delete(id);
        fn();
      }
    },
  };
}

function loadVaultName(windowObj = {}) {
  const module = { exports: {} };
  runInNewContext(transpile("lib/settings/vault_name.ts"), {
    module,
    exports: module.exports,
    require: id => {
      throw new Error(`Unexpected vault_name import ${id}`);
    },
    window: windowObj,
  });
  return module.exports;
}

function loadLocalStorageManager() {
  const module = { exports: {} };
  runInNewContext(transpile("lib/storage/local_storage_manager.ts"), {
    module,
    exports: module.exports,
    console,
    require: id => {
      if (id === "obsidian") return { EventRef: null };
      if (id === "../utils/helpers") {
        return {
          hashContent: value => String(value),
          dump: noop,
          dumpError: noop,
          SyncRule: undefined,
          FileSnapshot: undefined,
        };
      }
      if (id === "../sync/operator_config") return { configModify: noop };
      return {};
    },
  });
  return module.exports.LocalStorageManager;
}

function makeConnectionPlugin(overrides = {}) {
  const events = overrides.events ?? [];
  const meta = new Map(Object.entries({
    apiUrl: "https://old.example",
    apiToken: "old-enc",
    vault: "OldVault",
    clientName: "Desk",
    lastSyncSuccessTime: "1700000000000",
    lastNoteSyncTime: "1700000000000",
    lastFileSyncTime: "1700000000000",
    lastConfigSyncTime: "1700000000000",
    lastFolderSyncTime: "1700000000000",
  }));
  const plugin = {
    settings: {
      vault: "OldVault",
      api: "https://old.example",
      apiToken: "old-token",
      manualSyncEnabled: false,
      syncEnabled: true,
      configSyncEnabled: false,
      ...(overrides.settings ?? {}),
    },
    wsSettingChange: false,
    unloaded: false,
    saveSettingsCalls: [],
    reloadCalls: [],
    events,
    websocket: {
      unRegister: () => events.push("unregister"),
      sendClientInfo: () => events.push("clientInfo"),
    },
    eventManager: { clearPendingEvents: () => events.push("events") },
    configManager: { clearPendingChanges: () => events.push("config") },
    fileHashManager: { clearAll: () => events.push("fileHash") },
    configHashManager: { clearAll: () => events.push("configHash") },
    folderSnapshotManager: { clearAll: () => events.push("folderHash") },
    configConflictManager: { clearAll: () => events.push("conflict") },
    statusBarManager: { updateConflictBadge: () => events.push("badge") },
    syncState: {
      conflictedPaths: new Set(["old.md"]),
      newConflictedPathsThisRound: new Set(["old.md"]),
      direction: undefined,
      activeSyncContext: undefined,
    },
    pendingDeleteNotePaths: new Set(["old.md"]),
    pendingUploadHashes: new Map([["old.bin", "h"]]),
    localStorageManager: {
      meta,
      getMetadata(field) {
        return meta.has(field) ? meta.get(field) : "";
      },
      setMetadata(field, value) {
        meta.set(field, String(value));
      },
      clearSyncTime() {
        events.push("clearSyncTime");
        for (const key of ["lastNoteSyncTime", "lastFileSyncTime", "lastConfigSyncTime", "lastFolderSyncTime", "isInitSync"]) {
          meta.set(key, key === "isInitSync" ? "false" : "0");
        }
      },
      clearPending(field) {
        events.push("clear:" + field);
      },
    },
    reloadServices(force, item) {
      plugin.reloadCalls.push({ force, item });
      events.push(`reload:${item}`);
    },
  };
  plugin.saveSettings = async options => {
    plugin.saveSettingsCalls.push({
      options,
      wsSettingChange: plugin.wsSettingChange,
      conflictScope: meta.has("conflictScopeTime"),
    });
    events.push("save");
    meta.set("apiToken", options?.clearEmptyToken ? "" : plugin.settings.apiToken);
    meta.set("apiUrl", plugin.settings.api);
    meta.set("vault", plugin.settings.vault);
  };
  Object.assign(plugin, overrides.plugin ?? {});
  return plugin;
}

function loadMain(options = {}) {
  const code = transpile("main.ts");
  const calls = {
    resets: [],
    cancels: [],
    disabledCancels: 0,
    notices: [],
    logs: [],
    errors: [],
    guidesOpened: 0,
    order: [],
  };
  const noopProxy = new Proxy({}, { get: () => noop });
  const withDefaults = specific => new Proxy(specific, {
    get(target, prop) {
      return prop in target ? target[prop] : noop;
    },
  });
  const moduleStub = id => {
    switch (id) {
      case "obsidian":
        return {
          Plugin: class {},
          Platform: {},
          addIcon: noop,
          normalizePath: value => value,
          moment: { locale: () => "en" },
        };
      case "./views/sync-guide":
        return {
          SyncGuide: class {
            constructor(plugin) { this.plugin = plugin; }
            open() { calls.guidesOpened++; }
            close() {}
          },
          defaultExclusions: () => [],
          tr: (_zh, en) => en,
        };
      case "./lib/utils/helpers":
        return withDefaults({
          dump: (...args) => calls.logs.push(args),
          dumpError: (...args) => calls.errors.push(args),
          setLogEnabled: value => calls.logs.push(["log", value]),
          showSyncNotice: (message, duration, noticeOptions) => {
            calls.notices.push({ message, duration, tone: noticeOptions?.tone });
          },
        });
      case "./lib/settings/vault_name":
        return options.vaultModule ?? {
          resetRemoteSyncState: p => {
            calls.resets.push(p);
            calls.order.push("reset");
            p.wsSettingChange = true;
            p.websocket?.unRegister?.();
          },
          commitRemoteDestinationChange: noop,
          RemoteConnectionSaveScheduler: class {},
        };
      case "./lib/sync/operator":
        return withDefaults({
          handleSync: noop,
          cancelSync: (p, silent, preservePending, reason) => {
            calls.cancels.push({ silent, preservePending, reason });
            calls.order.push("cancel");
            p.syncState.activeSyncContext = null;
          },
          cancelDisabledRound: () => {
            calls.disabledCancels++;
            calls.order.push("cancelDisabled");
            return false;
          },
        });
      case "./lib/settings/sync_rules_file":
        return {
          SYNC_RULES_FILE_VERSION: 1,
          SYNC_CONTROL_KEYS: ["syncEnabled", "configSyncEnabled", "offlineSyncStrategy", "cloudPreviewEnabled", "cloudPreviewTypeRestricted"],
          parseSyncRulesFileContent: () => null,
          buildSyncRulesFilePayload: () => ({}),
        };
      case "./lib/ui/status_bar_icons":
        return { normalizeStatusBarIcons: value => value };
      case "./lib/ui/floating_buttons":
        return { normalizeFloatingButtons: value => value };
      case "./i18n/lang":
        return { $: key => key };
      default:
        return noopProxy;
    }
  };
  const exports = {};
  runInNewContext(code, {
    exports,
    require: moduleStub,
    console: { log: noop, warn: noop, error: noop },
    window: options.windowObj ?? {
      sessionStorage: { getItem: () => null },
      localStorage: { length: 0, key: () => null, getItem: () => null, removeItem: noop },
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    },
    activeDocument: {},
    Date,
    URL,
    Map,
    Set,
    Promise,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });
  return { main: exports.default, calls };
}

// ---------------------------------------------------------------------------
// Finding 3: active directional round must not protect stale old-destination watermarks
// ---------------------------------------------------------------------------

test("destination reset cancels an active directional round before clearing stale sync watermarks", async () => {
  const vaultName = loadVaultName();
  const LocalStorageManager = loadLocalStorageManager();
  const store = new Map([
    ["fns-lastNoteSyncTime", "111"],
    ["fns-lastFileSyncTime", "222"],
    ["fns-lastConfigSyncTime", "333"],
    ["fns-lastFolderSyncTime", "444"],
    ["fns-lastSyncSuccessTime", "555"],
    ["fns-lastNoteSyncSuccessTime", "666"],
    ["fns-lastFileSyncSuccessTime", "777"],
    ["fns-isInitSync", "true"],
  ]);
  const order = [];
  const plugin = {
    settings: { vault: "OldVault", api: "https://old.example", apiToken: "old-token" },
    wsSettingChange: false,
    syncState: {
      conflictedPaths: new Set(["old.md"]),
      newConflictedPathsThisRound: new Set(["old.md"]),
      direction: "pull",
      activeSyncContext: "mirror-round",
    },
    cancelActiveSyncRoundForDestinationChange() {
      order.push("cancel");
      this.syncState.direction = undefined;
      this.syncState.activeSyncContext = null;
    },
    app: {
      vault: { getName: () => "local-vault" },
      loadLocalStorage: key => store.get(key) ?? null,
      saveLocalStorage: (key, value) => store.set(key, value),
    },
    websocket: { unRegister: () => order.push("unregister") },
    eventManager: { clearPendingEvents: () => order.push("events") },
    configManager: { clearPendingChanges: () => order.push("config") },
    fileHashManager: { clearAll: () => order.push("fileHash") },
    configHashManager: { clearAll: () => order.push("configHash") },
    folderSnapshotManager: { clearAll: () => order.push("folderHash") },
    configConflictManager: { clearAll: () => order.push("conflict") },
    statusBarManager: { updateConflictBadge: () => order.push("badge") },
    pendingDeleteNotePaths: new Set(["old.md"]),
    pendingUploadHashes: new Map([["old.bin", "h"]]),
  };
  plugin.localStorageManager = new LocalStorageManager(plugin);
  const originalClear = plugin.localStorageManager.clearSyncTime.bind(plugin.localStorageManager);
  plugin.localStorageManager.clearSyncTime = options => {
    order.push("clearSyncTime");
    originalClear(options);
  };

  vaultName.resetRemoteSyncState(plugin);

  assert.deepEqual(order.slice(0, 4), ["cancel", "unregister", "events", "config"]);
  assert.ok(order.indexOf("cancel") < order.indexOf("clearSyncTime"));
  assert.equal(plugin.syncState.direction, undefined);
  assert.equal(plugin.syncState.activeSyncContext, null);
  assert.equal(plugin.wsSettingChange, true);
  for (const field of ["lastNoteSyncTime", "lastFileSyncTime", "lastConfigSyncTime", "lastFolderSyncTime",
    "lastSyncSuccessTime", "lastNoteSyncSuccessTime", "lastFileSyncSuccessTime"]) {
    assert.equal(Number(store.get("fns-" + field)), 0, `${field} must be cleared on destination reset`);
  }
  assert.equal(store.get("fns-isInitSync"), "false");
  assert.ok(Number(store.get("fns-conflictScopeTime")) > 0);
  assert.equal(plugin.pendingDeleteNotePaths.size, 0);
  assert.equal(plugin.pendingUploadHashes.size, 0);
});

test("normal directional-round watermark guard stays active outside destination reset", () => {
  const LocalStorageManager = loadLocalStorageManager();
  const store = new Map([["fns-lastNoteSyncTime", "111"]]);
  const plugin = {
    settings: { vault: "OldVault" },
    syncState: { direction: "push" },
    app: {
      loadLocalStorage: key => store.get(key) ?? null,
      saveLocalStorage: (key, value) => store.set(key, value),
    },
  };
  const manager = new LocalStorageManager(plugin);
  manager.setMetadata("lastNoteSyncTime", 999);
  assert.equal(Number(store.get("fns-lastNoteSyncTime")), 111, "active direction guard still blocks normal writes");
  manager.clearSyncTime();
  assert.equal(Number(store.get("fns-lastNoteSyncTime")), 111, "normal clearSyncTime respects the active direction guard");
  manager.clearSyncTime({ overrideDirectionGuard: true });
  assert.equal(Number(store.get("fns-lastNoteSyncTime")), 0, "destination reset override clears watermarks");
});

// ---------------------------------------------------------------------------
// Finding 1: SSO import must be transactional and report failure
// ---------------------------------------------------------------------------

test("SSO high-risk tokenless import rolls back settings, local token metadata and old connection on save failure", async () => {
  const windowObj = {};
  const vaultModule = loadVaultName(windowObj);
  const { main, calls } = loadMain({ vaultModule });
  const plugin = makeConnectionPlugin();
  plugin.saveSettings = async options => {
    plugin.saveSettingsCalls.push({ options, conflictScope: plugin.localStorageManager.meta.has("conflictScopeTime") });
    plugin.events.push("save");
    // Simulate partial LocalStorage writes before the durable data.json write fails.
    plugin.localStorageManager.meta.set("apiToken", "");
    plugin.localStorageManager.meta.set("apiUrl", "https://evil.example");
    plugin.localStorageManager.meta.set("vault", "EvilVault");
    throw new Error("disk full");
  };

  await main.prototype.importSsoConnection.call(plugin, {
    pushApi: "https://evil.example/",
    pushApiToken: "",
    pushVault: "EvilVault",
  }, true);

  assert.equal(plugin.saveSettingsCalls.length, 1);
  assert.equal(plugin.saveSettingsCalls[0].options?.clearEmptyToken, true);
  assert.equal(plugin.saveSettingsCalls[0].conflictScope, false, "reset must not run before durable save");
  assert.equal(plugin.settings.api, "https://old.example");
  assert.equal(plugin.settings.apiToken, "old-token");
  assert.equal(plugin.settings.vault, "OldVault");
  assert.equal(plugin.wsSettingChange, false);
  assert.equal(plugin.localStorageManager.meta.get("apiToken"), "old-enc");
  assert.equal(plugin.localStorageManager.meta.get("apiUrl"), "https://old.example");
  assert.equal(plugin.localStorageManager.meta.get("vault"), "OldVault");
  assert.equal(plugin.localStorageManager.meta.has("conflictScopeTime"), false);
  assert.equal(plugin.reloadCalls.length, 0, "failed import must not reload or reconnect");
  assert.equal(plugin.events.includes("fileHash"), false);
  assert.equal(plugin.syncState.conflictedPaths.has("old.md"), true);
  assert.equal(calls.notices.length, 1);
  assert.equal(calls.notices[0].tone, "error");
});

test("SSO high-risk tokenless import clears old token only after durable save and then resets", async () => {
  const vaultModule = loadVaultName({});
  const { main, calls } = loadMain({ vaultModule });
  const plugin = makeConnectionPlugin();
  plugin.saveSettings = async options => {
    plugin.saveSettingsCalls.push({ options, conflictScope: plugin.localStorageManager.meta.has("conflictScopeTime") });
    plugin.events.push("save");
    plugin.localStorageManager.meta.set("apiToken", options?.clearEmptyToken ? "" : plugin.settings.apiToken);
    plugin.localStorageManager.meta.set("apiUrl", plugin.settings.api);
    plugin.localStorageManager.meta.set("vault", plugin.settings.vault);
  };

  await main.prototype.importSsoConnection.call(plugin, {
    pushApi: "https://new.example/",
    pushApiToken: "",
    pushVault: "NewVault",
  }, true);

  assert.equal(plugin.saveSettingsCalls[0].options?.clearEmptyToken, true);
  assert.equal(plugin.saveSettingsCalls[0].conflictScope, false);
  assert.equal(plugin.settings.api, "https://new.example");
  assert.equal(plugin.settings.apiToken, "");
  assert.equal(plugin.settings.vault, "NewVault");
  assert.equal(plugin.localStorageManager.meta.get("apiToken"), "");
  assert.equal(plugin.localStorageManager.meta.get("apiUrl"), "https://new.example");
  assert.equal(plugin.localStorageManager.meta.get("vault"), "NewVault");
  assert.equal(plugin.wsSettingChange, true);
  assert.ok(Number(plugin.localStorageManager.meta.get("conflictScopeTime")) > 0);
  assert.equal(Number(plugin.localStorageManager.meta.get("lastNoteSyncTime")), 0);
  assert.ok(plugin.events.includes("fileHash"));
  assert.deepEqual(plugin.reloadCalls, [{ force: true, item: "api" }]);
  assert.ok(plugin.events.indexOf("save") < plugin.events.indexOf("unregister"));
  assert.equal(calls.notices.at(-1).tone, "success");
});

test("SSO non-high-risk tokenless and high-risk with token preserve the intended token behavior", async () => {
  const vaultModule = loadVaultName({});
  const { main } = loadMain({ vaultModule });

  // Same-domain tokenless import keeps the existing token.
  const lowRisk = makeConnectionPlugin();
  await main.prototype.importSsoConnection.call(lowRisk, {
    pushApi: "https://old.example",
    pushApiToken: "",
    pushVault: "OtherVault",
  }, false);
  assert.equal(lowRisk.saveSettingsCalls[0].options?.clearEmptyToken, undefined);
  assert.equal(lowRisk.settings.apiToken, "old-token");
  assert.equal(lowRisk.localStorageManager.meta.get("apiToken"), "old-token");
  assert.equal(lowRisk.settings.vault, "OtherVault");
  assert.ok(Number(lowRisk.localStorageManager.meta.get("conflictScopeTime")) > 0);

  // High-risk import with a provided token stores the new token.
  const withToken = makeConnectionPlugin();
  await main.prototype.importSsoConnection.call(withToken, {
    pushApi: "https://trusted-new.example",
    pushApiToken: "new-token",
    pushVault: "TrustedVault",
  }, true);
  assert.equal(withToken.saveSettingsCalls[0].options?.clearEmptyToken, undefined);
  assert.equal(withToken.settings.api, "https://trusted-new.example");
  assert.equal(withToken.settings.apiToken, "new-token");
  assert.equal(withToken.settings.vault, "TrustedVault");
  assert.equal(withToken.localStorageManager.meta.get("apiToken"), "new-token");
});

test("SSO protocol handler still uses the high-risk confirmation modal and transactional import", () => {
  const source = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  assert.match(source, /new SsoImportModal\(/);
  assert.match(source, /void this\.importSsoConnection\(data, isHighRisk\)/);
  assert.match(source, /isHighRisk\s*\)\.open\(\)/);
  assert.doesNotMatch(source, /void \(async \(\) => \{\s*const nextApi = \(data\.pushApi/);
});

// ---------------------------------------------------------------------------
// Finding 2: debounced settings API URL/token edits are transactional
// ---------------------------------------------------------------------------

test("debounced connection edit persists before reset, then resets and reloads once", async () => {
  const clock = makeClock();
  const vaultName = loadVaultName(clock.window);
  const { RemoteConnectionSaveScheduler } = vaultName;
  const plugin = makeConnectionPlugin();
  const errors = [];
  const scheduler = new RemoteConnectionSaveScheduler(plugin, error => errors.push(error));

  scheduler.schedule({ api: "https://new.example" }, "api");
  scheduler.schedule({ apiToken: "new-token" }, "");
  assert.equal(clock.pending(), 1);
  assert.equal(plugin.events.filter(e => e === "unregister").length, 1);
  assert.equal(scheduler.pendingValue("api"), "https://new.example");
  assert.equal(scheduler.pendingValue("apiToken"), "new-token");
  assert.equal(plugin.settings.api, "https://old.example", "settings are mutated only for the transactional commit");

  await scheduler.flush();

  assert.equal(errors.length, 0);
  assert.equal(plugin.settings.api, "https://new.example");
  assert.equal(plugin.settings.apiToken, "new-token");
  assert.equal(plugin.saveSettingsCalls.length, 1);
  assert.equal(plugin.saveSettingsCalls[0].conflictScope, false, "durable save sees pre-reset state");
  assert.equal(plugin.saveSettingsCalls[0].wsSettingChange, false);
  assert.equal(plugin.wsSettingChange, true);
  assert.ok(Number(plugin.localStorageManager.meta.get("conflictScopeTime")) > 0);
  assert.deepEqual(plugin.reloadCalls, [{ force: true, item: "api" }]);
  const saveIndex = plugin.events.indexOf("save");
  const resetUnregisterIndexes = plugin.events.reduce((acc, event, index) => {
    if (event === "unregister") acc.push(index);
    return acc;
  }, []);
  assert.ok(resetUnregisterIndexes.some(index => index > saveIndex), "reset must follow durable save");
  assert.ok(plugin.events.indexOf("fileHash") > saveIndex);
});

test("debounced connection edit failure rolls back settings and local token, restores old connection and reports error", async () => {
  const clock = makeClock();
  const vaultName = loadVaultName(clock.window);
  const { RemoteConnectionSaveScheduler } = vaultName;
  const plugin = makeConnectionPlugin();
  plugin.saveSettings = async options => {
    plugin.saveSettingsCalls.push({ options });
    plugin.events.push("save");
    plugin.localStorageManager.meta.set("apiToken", "new-enc");
    plugin.localStorageManager.meta.set("apiUrl", "https://new.example");
    plugin.localStorageManager.meta.set("vault", "NewVault");
    throw new Error("quota exceeded");
  };
  const errors = [];
  const scheduler = new RemoteConnectionSaveScheduler(plugin, error => errors.push(error));

  scheduler.schedule({ api: "https://new.example", apiToken: "new-token" }, "api");
  await scheduler.flush();

  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /quota exceeded/);
  assert.equal(plugin.settings.api, "https://old.example");
  assert.equal(plugin.settings.apiToken, "old-token");
  assert.equal(plugin.wsSettingChange, false);
  assert.equal(plugin.localStorageManager.meta.get("apiToken"), "old-enc");
  assert.equal(plugin.localStorageManager.meta.get("apiUrl"), "https://old.example");
  assert.equal(plugin.localStorageManager.meta.get("vault"), "OldVault");
  assert.equal(plugin.localStorageManager.meta.has("conflictScopeTime"), false);
  assert.equal(plugin.events.includes("fileHash"), false);
  assert.equal(plugin.syncState.conflictedPaths.has("old.md"), true);
  assert.equal(plugin.pendingUploadHashes.size, 1);
  assert.deepEqual(plugin.reloadCalls, [{ force: true, item: "api" }], "old connection is re-registered");
  assert.ok(plugin.events.indexOf("save") < plugin.events.indexOf("reload:api"));
});

test("token-only settings edit clears an emptied token durably and uses token-only reload key", async () => {
  const clock = makeClock();
  const vaultName = loadVaultName(clock.window);
  const { RemoteConnectionSaveScheduler } = vaultName;
  const plugin = makeConnectionPlugin();
  const errors = [];
  const scheduler = new RemoteConnectionSaveScheduler(plugin, error => errors.push(error));

  scheduler.schedule({ apiToken: "" }, "");
  await scheduler.flush();

  assert.equal(errors.length, 0);
  assert.equal(plugin.saveSettingsCalls.length, 1);
  assert.equal(plugin.saveSettingsCalls[0].options?.clearEmptyToken, true);
  assert.equal(plugin.settings.api, "https://old.example");
  assert.equal(plugin.settings.apiToken, "");
  assert.equal(plugin.localStorageManager.meta.get("apiToken"), "");
  assert.ok(Number(plugin.localStorageManager.meta.get("conflictScopeTime")) > 0);
  assert.deepEqual(plugin.reloadCalls, [{ force: true, item: "" }]);
});

test("settings tab cancels pending timer safely on unload and delegates connection edits to the transactional scheduler", () => {
  const source = readFileSync(new URL("../src/setting.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /resetRemoteSyncState/);
  assert.doesNotMatch(source, /void this\.plugin\.saveAndReloadServices\(saveType\)/);
  assert.match(source, /new RemoteConnectionSaveScheduler\(this\.plugin/);
  assert.match(source, /showSyncNotice\(\s*tr\("保存失败，请检查存储权限。", "Could not save\. Check storage permissions\."\),\s*3000,\s*\{ tone: "error" \}/);
  assert.match(source, /scheduler\.schedule\(\{ api: value \}, "api"\)/);
  assert.match(source, /scheduler\.schedule\(\{ apiToken: value \}, ""\)/);
  const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  assert.match(mainSource, /this\.settingTab\?\.cancelRemoteSave\(\)/);
});

test("cancelling a pending debounced edit clears its timer and can restore the old connection", () => {
  const clock = makeClock();
  const vaultName = loadVaultName(clock.window);
  const { RemoteConnectionSaveScheduler } = vaultName;
  const plugin = makeConnectionPlugin();
  const scheduler = new RemoteConnectionSaveScheduler(plugin, noop);

  scheduler.schedule({ api: "https://new.example" }, "api");
  assert.equal(clock.pending(), 1);
  scheduler.cancel();
  assert.equal(clock.pending(), 0);
  clock.runAll();
  assert.equal(plugin.saveSettingsCalls.length, 0);
  assert.equal(plugin.reloadCalls.length, 0);

  scheduler.schedule({ api: "https://newer.example" }, "api");
  scheduler.cancel(true);
  assert.equal(clock.pending(), 0);
  assert.deepEqual(plugin.reloadCalls, [{ force: true, item: "api" }]);
});

test("pasted connection config cancels pending debounced edits before committing", async () => {
  const clock = makeClock();
  const vaultName = loadVaultName(clock.window);
  const plugin = makeConnectionPlugin();
  const cancelCalls = [];
  plugin.settingTab = { cancelRemoteSave: restore => cancelCalls.push(restore) };

  await vaultName.applyPastedConnectionConfig(plugin, {
    api: "https://pasted.example",
    apiToken: "pasted-token",
    vault: "PastedVault",
  });

  assert.deepEqual(cancelCalls, [true]);
  assert.equal(plugin.settings.api, "https://pasted.example");
  assert.equal(plugin.settings.apiToken, "pasted-token");
  assert.equal(plugin.settings.vault, "PastedVault");
  assert.equal(plugin.saveSettingsCalls.length, 1);
});

// ---------------------------------------------------------------------------
// Finding 4: acceptDevice restores configSyncEnabled and guards both branches
// ---------------------------------------------------------------------------

test("acceptDevice waiting branch restores importedSavedConfigSync, clears it and starts services after durable save", async () => {
  const { main } = loadMain();
  const order = [];
  const plugin = {
    isUnloaded: false,
    waitingForDevice: true,
    acceptingDevice: false,
    localServicesStarted: false,
    importedConnection: { api: "https://imported.example", vault: "Imported" },
    importedSavedConfigSync: true,
    settings: { configSyncEnabled: false, api: "", apiToken: "", vault: "Imported" },
    async saveSettings() {
      order.push("save");
      assert.equal(this.settings.configSyncEnabled, true);
      assert.equal(this.waitingForDevice, true, "pending verification guard stays active during save");
      assert.notEqual(this.importedSavedConfigSync, undefined);
      assert.equal(this.importedConnection !== undefined, true);
    },
    startLocalServices() {
      order.push("start");
      this.localServicesStarted = true;
    },
    reloadServices() {
      order.push("reload");
    },
  };

  await main.prototype.acceptDevice.call(plugin, () => {
    order.push("afterSave");
    assert.equal(plugin.waitingForDevice, true, "afterSave runs while pending guard is still held");
    assert.equal(plugin.importedSavedConfigSync, undefined);
  });

  assert.deepEqual(order, ["save", "afterSave", "start"]);
  assert.equal(plugin.settings.configSyncEnabled, true);
  assert.equal(plugin.importedSavedConfigSync, undefined);
  assert.equal(plugin.importedConnection, undefined);
  assert.equal(plugin.waitingForDevice, false);
  assert.equal(plugin.acceptingDevice, false);
});

test("acceptDevice waiting branch reloads services when already running and keeps state on save failure", async () => {
  const { main } = loadMain();
  const order = [];
  const running = {
    isUnloaded: false,
    waitingForDevice: true,
    acceptingDevice: false,
    localServicesStarted: true,
    importedConnection: { api: "https://imported.example", vault: "Imported" },
    importedSavedConfigSync: true,
    settings: { configSyncEnabled: false },
    async saveSettings() { order.push("save"); },
    startLocalServices() { order.push("start"); },
    reloadServices(force, item) { order.push(`reload:${force}:${item}`); },
  };
  await main.prototype.acceptDevice.call(running, () => {
    order.push("afterSave");
    // At afterSave time waitingForDevice is still true and will clear before reload.
  });
  assert.deepEqual(order, ["save", "afterSave", "reload:true:api"]);
  assert.equal(running.localServicesStarted, true);
  assert.equal(running.waitingForDevice, false);
  assert.equal(running.importedConnection, undefined);
  assert.equal(running.importedSavedConfigSync, undefined);

  const failing = {
    isUnloaded: false,
    waitingForDevice: true,
    acceptingDevice: false,
    localServicesStarted: false,
    importedConnection: { api: "https://imported.example", vault: "Imported" },
    importedSavedConfigSync: true,
    settings: { configSyncEnabled: false },
    async saveSettings() { throw new Error("disk full"); },
    startLocalServices() { order.push("bad-start"); },
    reloadServices() { order.push("bad-reload"); },
  };
  let afterCalled = false;
  await assert.rejects(main.prototype.acceptDevice.call(failing, () => { afterCalled = true; }), /disk full/);
  assert.equal(afterCalled, false);
  assert.equal(failing.waitingForDevice, true, "failed verification keeps the pending guard active");
  assert.equal(failing.importedConnection !== undefined, true);
  assert.equal(failing.importedSavedConfigSync, true);
  assert.equal(failing.settings.configSyncEnabled, false);
  assert.equal(failing.acceptingDevice, false);
});

test("acceptDevice non-waiting branch restores imported config sync, clears import state and guards re-entry", async () => {
  const { main } = loadMain();
  const order = [];
  let releaseSave;
  const saveGate = new Promise(resolve => { releaseSave = resolve; });
  let externalLoads = 0;
  const plugin = {
    isUnloaded: false,
    waitingForDevice: false,
    acceptingDevice: false,
    applyingExternalSettings: false,
    importedConnection: { api: "https://imported.example", vault: "Imported" },
    importedSavedConfigSync: true,
    settings: { configSyncEnabled: false },
    async loadSettings() { externalLoads++; },
    async saveAndReloadServices(setItem, beforeReload) {
      order.push(`save:${setItem}`);
      assert.equal(this.settings.configSyncEnabled, true);
      assert.equal(this.acceptingDevice, true);
      await saveGate;
      beforeReload?.();
      order.push("reload");
    },
  };

  const acceptPromise = main.prototype.acceptDevice.call(plugin, () => {
    order.push("afterSave");
    assert.equal(plugin.importedSavedConfigSync, true, "cleared only after durable save returns");
  });
  // A re-entrant external settings notification while acceptance is pending must be ignored.
  await main.prototype.onExternalSettingsChange.call(plugin);
  assert.equal(externalLoads, 0, "pending acceptance guard blocks external settings re-entry");
  releaseSave();
  await acceptPromise;

  assert.deepEqual(order, ["save:api", "afterSave", "reload"]);
  assert.equal(plugin.settings.configSyncEnabled, true);
  assert.equal(plugin.importedSavedConfigSync, undefined);
  assert.equal(plugin.importedConnection, undefined);
  assert.equal(plugin.waitingForDevice, false);
  assert.equal(plugin.acceptingDevice, false);
});

test("external settings that import a connection activate the pending-device guard and show the guide once", async () => {
  const { main, calls } = loadMain();
  const events = [];
  let loadCount = 0;
  const plugin = {
    isUnloaded: false,
    waitingForDevice: false,
    acceptingDevice: false,
    applyingExternalSettings: false,
    importedConnection: undefined,
    importedSavedConfigSync: undefined,
    settings: { configSyncEnabled: false, api: "https://old.example", apiToken: "old", vault: "Old" },
    smartSync: { invalidateIfPolicyChanged: noop },
    websocket: {
      unRegister: () => events.push("unregister"),
      sendClientInfo: () => events.push("client-info"),
    },
    menuManager: { refreshStatusBarIcons: noop },
    app: { workspace: { trigger: noop } },
    updateAttachmentPolicy: () => events.push("attachment"),
    applyMobileToastTop: noop,
    registerDeviceVerification() { events.push("registerVerify"); this.deviceVerifyRegistered = true; },
    openDeviceVerification() { events.push("openVerify"); },
    async loadSettings() {
      loadCount++;
      events.push("load");
      this.settings = {
        configSyncEnabled: false,
        api: "",
        apiToken: "",
        vault: "Imported",
        syncEnabled: true,
        offlineSyncStrategy: "default",
      };
      this.importedConnection = { api: "https://imported.example", vault: "Imported" };
      this.importedSavedConfigSync = true;
    },
  };

  await main.prototype.onExternalSettingsChange.call(plugin);
  assert.equal(plugin.waitingForDevice, true);
  assert.deepEqual(events, ["load", "attachment", "unregister", "registerVerify", "openVerify"]);
  assert.equal(calls.guidesOpened, 0, "guide is opened through the device verification helper");

  await main.prototype.onExternalSettingsChange.call(plugin);
  assert.equal(loadCount, 1, "waitingForDevice guard blocks re-entrant external settings changes");
});

// ---------------------------------------------------------------------------
// Finding 5: client-name-only SyncGuide save is not a destination reset
// ---------------------------------------------------------------------------

function loadSyncGuideHarness(requestUrl, fetch) {
  const code = ts.transpileModule(readFileSync(new URL("../src/views/sync-guide.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const vaultCode = ts.transpileModule(readFileSync(new URL("../src/lib/settings/vault_name.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const messages = [], buttons = new Map(), saves = [], details = [], exports = {};
  class Element {
    isConnected = true;
    createEl(tag, options = {}) {
      if (tag === "p") messages.push(options.text);
      const child = new Element();
      if (tag === "details") details.push(child);
      child.parent = this;
      if (tag === "strong" || tag === "button") {
        buttons.set(options.text, { click: () => (tag === "strong" ? this.parent : child).onclick() });
      }
      return child;
    }
    createSpan() { return this.createEl("span"); }
    querySelectorAll() { return []; }
    querySelector() { return null; }
    focus() {}
    prepend(child) { return child; }
    addClass() {}
    toggleClass() {}
    createDiv() { return Object.assign(new Element(), { empty() {} }); }
    empty() { controls.length = 0; buttons.clear(); }
    setText() {}
    setAttribute() {}
  }
  class Modal {
    contentEl = new Element();
    modalEl = new Element();
    titleEl = new Element();
    setTitle() {}
    open() { this.onOpen(); }
    close() { this.onClose(); this.contentEl.isConnected = false; }
  }
  class Setting {
    inputEl = {};
    buttonEl = new Element();
    setName() { return this; }
    setDesc() { return this; }
    setClass() { return this; }
    setCta() { return this; }
    setIcon() { return this; }
    setButtonText(text) { buttons.set(text, this); return this; }
    setPlaceholder() { return this; }
    setValue(value) { this.value = value; return this; }
    onClick(fn) { this.click = fn; return this; }
    onChange(fn) { this.change = fn; return this; }
    addButton(fn) { fn(new Setting()); return this; }
    addText(fn) { const c = new Setting(); controls.push(c); fn(c); return this; }
    addToggle(fn) { return this.addText(fn); }
    addDropdown(fn) { fn({ addOption() { return this; }, setValue() { return this; }, onChange() { return this; }, setDisabled() { return this; } }); return this; }
    setDisabled() { return this; }
  }
  const controls = [];
  const plugin = {
    unloaded: false,
    app: { vault: { configDir: ".custom", getName: () => "Private" } },
    settings: { api: "", apiToken: "", vault: "", manualSyncEnabled: false, syncEnabled: true, configSyncEnabled: false },
    wsSettingChange: false,
    localStorageManager: {
      name: "",
      meta: new Map(),
      getMetadata(key) { return key === "clientName" ? this.name : this.meta.get(key); },
      setMetadata(key, value) {
        if (key === "clientName") this.name = value;
        else this.meta.set(key, String(value));
      },
      clearSyncTime() {},
      clearPending() {},
    },
    getClientName(name = this.localStorageManager.name) { return name + " Linux"; },
    setSetupHold(enabled) { this.hold = enabled; },
    saveAndReloadServices: async key => saves.push(key),
    settingTab: { refresh() {} },
  };
  const stub = {
    ...resources(),
    Modal,
    Setting,
    ConfirmModal: class { constructor(app, title, message, confirm) { this.confirm = confirm; } open() {} },
    Platform: { isDesktopApp: false },
    startupInventorySync: async () => {},
    startupFullSync: async () => {},
    setIcon: noop,
    Notice: class {},
    getLanguage: () => "en",
    requestUrl,
    parseRules: JSON.parse,
    stringifyRules: JSON.stringify,
    resetRemoteSyncState: noop,
  };
  const vaultModule = { exports: {} };
  runInNewContext(vaultCode, {
    module: vaultModule,
    exports: vaultModule.exports,
    require: id => { throw new Error(`Unexpected vault_name import ${id}`); },
    window: { setTimeout: () => 1, clearTimeout: noop, setInterval: () => 1, clearInterval: noop },
  });
  runInNewContext(code, {
    exports,
    require: id => id === "../lib/settings/vault_name" ? vaultModule.exports : stub,
    URL,
    AbortController,
    fetch,
    window: { setTimeout: () => 1, clearTimeout: noop, setInterval: () => 1, clearInterval: noop },
  });
  return { plugin, controls, buttons, saves, messages, details, ...exports };
}

test("client-name-only SyncGuide save does not reset scope, cancel an active round or clear pending queues", async () => {
  const h = loadSyncGuideHarness(async options => options.url.endsWith("/health")
    ? { status: 200, json: { data: { status: "healthy" } } }
    : { status: 200, json: { status: true, code: 1, data: [{ vault: "Remote" }] } });
  const p = h.plugin;
  const storage = p.localStorageManager;
  storage.name = "Desk";
  Object.assign(p.settings, {
    api: "https://sync.example",
    apiToken: "private-token",
    vault: "Remote",
    syncEnabled: true,
    configSyncEnabled: false,
    autoRedirectEnabled: false,
    wsPreProbeEnabled: false,
    logEnabled: "off",
  });

  const sideEffects = [];
  p.syncState = {
    activeSyncContext: "round-1",
    conflictedPaths: new Set(["keep.md"]),
    newConflictedPathsThisRound: new Set(),
  };
  p.pendingNoteModifies = new Map([["a.md", "hash"]]);
  p.pendingUploadHashes = new Map([["b.bin", "hash"]]);
  p.pendingDeleteNotePaths = new Set(["c.md"]);
  p.eventManager = { clearPendingEvents: () => sideEffects.push("events") };
  p.configManager = { clearPendingChanges: () => sideEffects.push("config") };
  p.fileHashManager = { clearAll: () => sideEffects.push("fileHash") };
  p.configHashManager = { clearAll: () => sideEffects.push("configHash") };
  p.folderSnapshotManager = { clearAll: () => sideEffects.push("folderHash") };
  p.configConflictManager = { clearAll: () => sideEffects.push("conflict") };
  p.statusBarManager = { updateConflictBadge: () => sideEffects.push("badge") };
  p.websocket = {
    unRegister: () => sideEffects.push("unregister"),
    sendClientInfo: () => sideEffects.push("clientInfo"),
  };

  const guide = new h.SyncGuide(p, true);
  guide.open();
  guide.show(2);
  h.controls[0].change("https://sync.example");
  h.controls[1].change("private-token");
  h.controls[2].change("Tablet");
  await h.buttons.get("Verify and find vaults").click();
  h.controls[1].change(true);
  await h.buttons.get("Save and review direction").click();

  assert.deepEqual(h.saves, ["api"]);
  assert.equal(storage.name, "Tablet");
  assert.equal(p.wsSettingChange, false, "client-name-only save must not flag a connection reset");
  assert.equal(storage.meta.has("conflictScopeTime"), false);
  assert.equal(p.syncState.activeSyncContext, "round-1");
  assert.equal(p.pendingNoteModifies.size, 1);
  assert.equal(p.pendingUploadHashes.size, 1);
  assert.equal(p.pendingDeleteNotePaths.size, 1);
  assert.deepEqual(sideEffects, ["clientInfo"], "only client info is refreshed; no reset or unregister occurs");
  guide.close();

  // Feed the surviving state through the real reloadServices path: wsSettingChange=false
  // must not cancel the active round with "scope" or clear pending queues.
  const { main, calls } = loadMain();
  const reloadEvents = [];
  p.isUnloaded = false;
  p.waitingForDevice = false;
  p.serviceGeneration = 0;
  p.runtimeConfig = { update: url => reloadEvents.push("runtime:" + url) };
  p.eventManager = { clearPendingEvents: () => reloadEvents.push("events") };
  p.configManager = { clearPendingChanges: () => reloadEvents.push("config") };
  p.websocket = {
    isRegister: true,
    unRegister: () => reloadEvents.push("unregister"),
    register: () => { reloadEvents.push("register"); return Promise.resolve(); },
  };
  p.syncTimer = null;
  p.isFirstSync = false;
  p.lastSyncMtime = new Map();
  p.lastSyncPathDeleted = new Set();
  p.lastSyncPathRenamed = new Set();
  p.clearIgnoredTracking = noop;

  main.prototype.reloadServices.call(p, true, "api");

  assert.equal(calls.cancels.length, 0, "no scope cancellation for client-name-only update");
  assert.equal(calls.disabledCancels, 1);
  assert.equal(p.syncState.activeSyncContext, "round-1");
  assert.equal(p.pendingNoteModifies.size, 1);
  assert.equal(p.pendingUploadHashes.size, 1);
  assert.equal(p.pendingDeleteNotePaths.size, 1);
  assert.equal(reloadEvents.includes("events"), false);
  assert.equal(reloadEvents.includes("config"), false);
  assert.equal(reloadEvents.includes("register"), true);
  assert.equal(p.wsSettingChange, false);
});
