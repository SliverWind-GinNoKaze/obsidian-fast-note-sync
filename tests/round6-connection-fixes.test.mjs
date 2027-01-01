import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { loadModule, moduleStubs } from "./simulation-fixture.mjs";

const noop = () => {};

function transpile(relPath) {
  return ts.transpileModule(readFileSync(new URL("../src/" + relPath, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
}

const { SyncState } = loadModule("src/lib/sync/sync_state.ts", id => moduleStubs[id] ?? {});
const { SyncProgressTracker } = loadModule("src/lib/sync/sync_progress_tracker.ts", id => moduleStubs[id] ?? {});
const { LocalStorageManager } = loadModule(
  "src/lib/storage/local_storage_manager.ts",
  id => id === "obsidian" ? { EventRef: null } : (moduleStubs[id] ?? {}),
);
const helpers = moduleStubs["../utils/helpers"];
const wsAction = loadModule("src/lib/sync/websocket_action.ts", () => ({}));

function loadVaultName(windowObj = {}) {
  const module = { exports: {} };
  runInNewContext(transpile("lib/settings/vault_name.ts"), {
    module,
    exports: module.exports,
    require: id => { throw new Error(`Unexpected vault_name import ${id}`); },
    window: windowObj,
  });
  return module.exports;
}

function makeClock() {
  let nextId = 1;
  const timers = new Map();
  return {
    window: {
      setTimeout(fn) { const id = nextId++; timers.set(id, fn); return id; },
      clearTimeout(id) { timers.delete(id); },
    },
    pending: () => timers.size,
  };
}

function loadMain(options = {}) {
  const code = transpile("main.ts");
  const calls = { notices: [], errors: [], logs: [], savedData: [], order: [] };
  const noopProxy = new Proxy({}, { get: () => noop });
  const withDefaults = specific => new Proxy(specific, {
    get(target, prop) { return prop in target ? target[prop] : noop; },
  });
  const moduleStub = id => {
    switch (id) {
      case "obsidian":
        return { Plugin: class {}, Platform: {}, addIcon: noop, normalizePath: value => value, moment: { locale: () => "en" } };
      case "./views/sync-guide":
        return {
          SyncGuide: class { constructor(plugin) { this.plugin = plugin; } open() {} close() {} },
          defaultExclusions: () => [],
          tr: (_zh, en) => en,
        };
      case "./lib/utils/helpers":
        return withDefaults({
          dump: (...args) => calls.logs.push(args),
          dumpError: (...args) => calls.errors.push(args),
          setLogEnabled: noop,
          showSyncNotice: (message, duration, noticeOptions) => {
            calls.notices.push({ message, duration, tone: noticeOptions?.tone });
          },
          saveApiToken: (app, plugin, token) => plugin.localStorageManager.setMetadata("apiToken", token ? "enc:" + token : ""),
          saveApiUrl: (app, plugin, apiUrl) => plugin.localStorageManager.setMetadata("apiUrl", apiUrl),
          saveVault: (app, plugin, vault) => plugin.localStorageManager.setMetadata("vault", vault),
          saveAutoRedirect: (app, plugin, enabled) => plugin.localStorageManager.setMetadata("autoRedirectEnabled", enabled),
          saveWsPreProbe: (app, plugin, enabled) => plugin.localStorageManager.setMetadata("wsPreProbeEnabled", enabled),
          obfuscateToken: (app, token) => token ? "enc:" + token : "",
          getPluginDir: () => ".obsidian/plugins/fast-note-sync",
          getSyncRulesFilePath: () => ".obsidian/fns-sync-rules.json",
          parseRules: value => {
            try {
              const parsed = JSON.parse(value);
              return Array.isArray(parsed) ? parsed : [];
            } catch {
              return [];
            }
          },
          stringifyRules: value => JSON.stringify(value),
          isPathOrSubPathMatch: () => false,
          loadApiToken: async () => "",
          loadApiUrl: async () => "",
          loadVault: async () => "",
          loadAutoRedirect: async () => true,
          loadWsPreProbe: async () => true,
        });
      case "./lib/settings/vault_name":
        return options.vaultModule ?? {
          resetRemoteSyncState: p => { calls.order.push("reset"); p.wsSettingChange = true; p.websocket?.unRegister?.(); },
          commitRemoteDestinationChange: noop,
          RemoteConnectionSaveScheduler: class {},
        };
      case "./lib/sync/operator":
        return withDefaults({ handleSync: noop, cancelSync: noop, cancelDisabledRound: () => false });
      case "./lib/settings/sync_rules_file":
        return {
          SYNC_RULES_FILE_VERSION: 2,
          SYNC_CONTROL_KEYS: ["syncEnabled", "configSyncEnabled", "offlineSyncStrategy", "syncExcludeFolders"],
          parseSyncRulesFileContent: () => null,
          buildSyncRulesFilePayload: (settings, rules) => ({ version: 2, syncEnabled: settings.syncEnabled, excludeFolders: settings.syncExcludeFolders, rules }),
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

function loadWs() {
  const handlers = new Map();
  const module = { exports: {} };
  const clientInstances = [];
  const stub = id => {
    switch (id) {
      case "obsidian":
        return {
          moment: Object.assign(() => ({ format: () => "" }), { locale: () => "zh-cn" }),
          Platform: {},
          normalizePath: p => String(p).replace(/\\/g, "/"),
        };
      case "../utils/helpers":
        return {
          dump: noop,
          dumpError: noop,
          hashContentAsync: async value => String(value),
          addRandomParam: value => value,
          showSyncNotice: noop,
          safeStringify: String,
          conflictDirectory: () => "",
          conflictScope: () => "",
          ensureConflictDirectory: async () => {},
          conflictBackupStem: () => "",
          isPathExcluded: () => false,
          isFolderSyncPathExcluded: () => false,
          configIsPathExcluded: () => false,
          clearNotifiedSyncFailures: noop,
        };
      case "./operator_file":
        return {
          confirmUploadPrefix: noop,
          failWindowDownload: noop,
          handleFileChunkDownload: noop,
          BINARY_PREFIX_FILE_SYNC: "00",
          clearUploadQueue: noop,
          clearAllFileAckWatchdogs: noop,
          receiveFileUploadSessionNotFound: noop,
          resetFileDownloadSessions: noop,
        };
      case "./operator_note":
        return { clearAllNoteAckWatchdogs: noop, clearRenameConflictSourceByNewPath: noop };
      case "./empty_note_probe":
        return { clearEmptyNoteProbes: noop, releaseEmptyNoteProbe: noop, markEmptyNoteAutoFill: noop };
      case "./operator_config":
        return { cancelConfigWrite: noop, clearAllConfigAckWatchdogs: noop, clearConfigDeleteAck: noop };
      case "./operator_folder":
        return { clearPendingFolderRenames: noop, clearPendingFolderRenamePath: noop, clearPendingFolderDeletePath: noop };
      case "../../pb/protobuf_mapper":
        return { enSendDTOToProtobuf: () => null, deReceivePacket: () => null };
      case "./operator":
        return {
          cancelSync: noop,
          consumeQueuedManualSync: () => false,
          handleSync: noop,
          receiveOperators: handlers,
          startupSync: noop,
          startupFullSync: noop,
          startupInventorySync: noop,
          settleAllBatchSendSessionsOnClose: noop,
          resetStalledSyncState: noop,
        };
      case "./sync_log_manager":
        return { SyncLogManager: { getInstance: () => ({ logReceivedMessage: noop, logSentMessage: noop, addLog: noop }) } };
      case "./websocket_action":
        return wsAction;
      case "./websocket_client":
        return {
          WebSocketClient: class {
            constructor() {
              clientInstances.push(this);
              this.ws = { readyState: 1 };
              this.isOpen = true;
              this.isAuth = true;
              this.isRegister = true;
              this.useProtobuf = false;
              this.count = 0;
              this.lastReceiveAt = 0;
            }
            registerBinaryHandler() {}
            notifyActivity() {}
            notifyStatusChange() {}
            Send() { return true; }
            SendBinary() { return true; }
            register() { return Promise.resolve(); }
            unRegister() { this.isOpen = false; this.isAuth = false; }
            forceReconnect() {}
            triggerReconnect() {}
            isConnected() { return this.isOpen; }
          },
        };
      case "../utils/types":
        return { CLIENT_TYPE: "ObsidianPlugin" };
      case "../../i18n/lang":
        return { $: key => key, logMessageLabel: key => key };
      case "../../views/version-blocked-modal": return { VersionBlockedModal: class { open() {} } };
      case "./vnext_protocol":
        return moduleStubs["./vnext_protocol"];
      default:
        throw new Error(`Unexpected websocket_manager import ${id}`);
    }
  };
  runInNewContext(transpile("lib/sync/websocket_manager.ts"), {
    module,
    exports: module.exports,
    require: stub,
    console,
    window: { setTimeout, clearTimeout, setInterval: () => 1, clearInterval: noop, sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop } },
    Date,
    Map,
    Set,
    Promise,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: noop,
  }, { filename: "websocket_manager.ts" });
  return { ...module.exports, handlers, clientInstances };
}

function makeWsPlugin(options = {}) {
  const state = options.syncState ?? new SyncState();
  const plugin = {
    unloaded: false,
    settings: {
      vault: "v",
      api: "https://sync.example",
      apiToken: "token",
      syncEnabled: true,
      manualSyncEnabled: false,
      syncUpdateDelay: 0,
      maxConcurrentUploads: 1,
      concurrencyControlEnabled: false,
      ...(options.settings ?? {}),
    },
    syncState: state,
    syncPageStateMap: new Map(),
    progressTracker: { forceComplete: noop, ...(options.progressTracker ?? {}) },
    localStorageManager: {
      syncPathPrefix: "_localStorage/",
      getMetadata: () => "",
      setMetadata: noop,
      savePending: noop,
      clearPending: noop,
    },
    progressCheckIntervalId: null,
    get noteSyncTasks() { return state.noteSyncTasks; },
    get fileSyncTasks() { return state.fileSyncTasks; },
    get configSyncTasks() { return state.configSyncTasks; },
    get folderSyncTasks() { return state.folderSyncTasks; },
    ...(options.plugin ?? {}),
  };
  return plugin;
}

// ---------------------------------------------------------------------------
// 1. Imported device startup: limiter may be uninitialized; acceptDevice must retry safely
// ---------------------------------------------------------------------------

test("resetConnectionRuntimeState tolerates missing concurrencyLimiter and still clears when present", () => {
  const { WebSocketManager } = loadWs();
  const state = new SyncState();
  const plugin = makeWsPlugin({ syncState: state });
  delete plugin.concurrencyLimiter;
  const mgr = new WebSocketManager(plugin);
  assert.doesNotThrow(() => mgr.resetConnectionRuntimeState());
  let cleared = 0;
  plugin.concurrencyLimiter = { clear: () => { cleared++; } };
  mgr.resetConnectionRuntimeState();
  assert.equal(cleared, 1, "initialized limiter keeps full reset semantics");
});

test("acceptDevice preserves waiting/imported state on afterSave failure and clears on retry", async () => {
  const { main } = loadMain();
  const events = [];
  const plugin = {
    isUnloaded: false,
    waitingForDevice: true,
    acceptingDevice: false,
    localServicesStarted: false,
    importedConnection: { api: "https://imported.example", vault: "Imported" },
    importedSavedConfigSync: true,
    settings: { configSyncEnabled: false },
    async saveSettings() { events.push("save"); },
    startLocalServices() { events.push("start"); this.localServicesStarted = true; },
    reloadServices() { events.push("reload"); },
  };
  await assert.rejects(main.prototype.acceptDevice.call(plugin, () => {
    events.push("afterSave-fail");
    throw new Error("reset failed");
  }), /reset failed/);
  assert.equal(plugin.waitingForDevice, true);
  assert.deepEqual(plugin.importedConnection, { api: "https://imported.example", vault: "Imported" });
  assert.equal(plugin.importedSavedConfigSync, true);
  assert.equal(plugin.settings.configSyncEnabled, false);
  assert.equal(plugin.acceptingDevice, false);
  assert.equal(plugin.localServicesStarted, false);

  await main.prototype.acceptDevice.call(plugin, () => events.push("afterSave-ok"));
  assert.deepEqual(events, ["save", "afterSave-fail", "save", "afterSave-ok", "start"]);
  assert.equal(plugin.waitingForDevice, false);
  assert.equal(plugin.importedConnection, undefined);
  assert.equal(plugin.importedSavedConfigSync, undefined);
  assert.equal(plugin.settings.configSyncEnabled, true);
  assert.equal(plugin.localServicesStarted, true);
});

// ---------------------------------------------------------------------------
// 2. Explicit empty connection fields override stored fallback; omitted fields preserve it
// ---------------------------------------------------------------------------

test("saveSettings persistent clears api/token/vault while omitted empty fields keep storage fallback", async () => {
  const { main, calls } = loadMain();
  const meta = new Map([
    ["apiUrl", "https://old.example"],
    ["apiToken", "enc:old-token"],
    ["vault", "OldVault"],
  ]);
  const plugin = {
    uiProfile: { enabled: false, localSettings: {} },
    settings: {
      api: "", apiToken: "", vault: "",
      syncEnabled: true, configSyncEnabled: false,
      syncExcludeFolders: "[]", syncExcludeExtensions: "[]", syncExcludeWhitelist: "[]",
      cloudPreviewEnabled: false, cloudPreviewTypeRestricted: false,
      binarySyncLimitEnabled: false, attachmentSyncLimit: 0,
    },
    app: {
      vault: {
        configDir: ".obsidian",
        adapter: { exists: async () => false, read: async () => "", write: async () => {} },
      },
    },
    localStorageManager: {
      getInternalExcludes: () => [],
      setInternalExcludes: noop,
      getMetadata: key => meta.get(key) ?? "",
      setMetadata: (key, value) => meta.set(key, String(value)),
    },
    fileHashManager: { cleanupExcludedHashes: noop },
    configHashManager: { cleanupExcludedHashes: noop },
    smartSync: { invalidateIfPolicyChanged: noop },
    async saveData(data) { calls.savedData.push(data); },
  };
  plugin.updateAttachmentPolicy = main.prototype.updateAttachmentPolicy;
  plugin.writeSyncRulesFile = main.prototype.writeSyncRulesFile;
  plugin.writeLocalSettings = main.prototype.writeLocalSettings;
  plugin.persistLocalSettings = main.prototype.persistLocalSettings;
  plugin.rememberDisplay = main.prototype.rememberDisplay;
  plugin.localWrites = Promise.resolve();

  await main.prototype.saveSettings.call(plugin, {
    clearEmptyToken: true, clearEmptyApi: true, clearEmptyVault: true,
  });
  assert.equal(meta.get("apiUrl"), "");
  assert.equal(meta.get("apiToken"), "");
  assert.equal(meta.get("vault"), "");
  const cleared = calls.savedData.at(-1);
  assert.equal(cleared.api, "");
  assert.equal(cleared.apiToken, "");
  assert.equal(cleared.vault, "");
  assert.equal("syncEnabled" in cleared, false, "successful rules write still removes sync fields from data.json");

  meta.set("apiUrl", "https://old.example");
  meta.set("apiToken", "enc:old-token");
  meta.set("vault", "OldVault");
  await main.prototype.saveSettings.call(plugin);
  assert.equal(meta.get("apiUrl"), "https://old.example");
  assert.equal(meta.get("apiToken"), "enc:old-token");
  assert.equal(meta.get("vault"), "OldVault");
  const preserved = calls.savedData.at(-1);
  assert.equal(preserved.api, "https://old.example");
  assert.equal(preserved.apiToken, "enc:old-token");
  assert.equal(preserved.vault, "OldVault");
});

test("pasted connection config passes explicit clear flags for empty fields", async () => {
  const vaultName = loadVaultName();
  const options = [];
  const p = {
    settings: { api: "https://old.example", apiToken: "old-token", vault: "OldVault", manualSyncEnabled: false },
    wsSettingChange: false,
    localStorageManager: {
      getMetadata: () => "",
      setMetadata: noop,
      clearSyncTime: noop,
      clearPending: noop,
    },
    settingTab: { cancelRemoteSave: noop },
    async saveSettings(opts) { options.push(opts); },
    reloadServices: noop,
    websocket: { unRegister: noop },
    syncState: { conflictedPaths: new Set(), newConflictedPathsThisRound: new Set() },
  };
  await vaultName.applyPastedConnectionConfig(p, { api: "https://new.example", apiToken: "", vault: "" });
  assert.equal(p.settings.api, "https://new.example");
  assert.equal(p.settings.apiToken, "");
  assert.equal(p.settings.vault, "");
  assert.equal(options[0].clearEmptyToken, true);
  assert.equal(options[0].clearEmptyVault, true);
  assert.equal(options[0].clearEmptyApi, undefined);

  await vaultName.applyPastedConnectionConfig(p, { api: "", apiToken: "new-token", vault: "NewVault" });
  assert.equal(options[1].clearEmptyApi, true);
  assert.equal(options[1].clearEmptyToken, undefined);
});

test("load helpers respect an explicit empty stored connection value instead of data.json fallback", async () => {
  const store = new Map([
    ["fns-apiUrl", ""],
    ["fns-vault", ""],
    ["fns-apiToken", ""],
  ]);
  const app = {
    vault: { getName: () => "local", configDir: ".obsidian" },
    loadLocalStorage: key => store.has(key) ? store.get(key) : null,
    saveLocalStorage: (key, value) => store.set(key, String(value)),
  };
  const p = { settings: { vault: "LocalVault" }, app };
  p.localStorageManager = new LocalStorageManager(p);
  assert.equal(await helpers.loadApiUrl(app, p, "https://old.example"), "");
  assert.equal(await helpers.loadVault(app, p, "OldVault"), "");
  assert.equal(await helpers.loadApiToken(app, p, "old-token"), "");

  store.delete("fns-apiUrl");
  store.delete("fns-vault");
  store.delete("fns-apiToken");
  assert.equal(await helpers.loadApiUrl(app, p, "https://old.example"), "https://old.example");
  assert.equal(await helpers.loadVault(app, p, "OldVault"), "OldVault");
  assert.equal(await helpers.loadApiToken(app, p, "old-token"), "old-token");
});

// ---------------------------------------------------------------------------
// 3. Scheduler pending values vs settings UI
// ---------------------------------------------------------------------------

test("scheduler tracks only edited fields, clears explicit empty api, and refreshes after flush", async () => {
  const clock = makeClock();
  const { RemoteConnectionSaveScheduler } = loadVaultName(clock.window);
  const meta = new Map([
    ["apiUrl", "https://old.example"],
    ["apiToken", "enc:old-token"],
    ["vault", "OldVault"],
  ]);
  const saves = [];
  let refreshed = 0;
  const plugin = {
    settings: { api: "https://old.example", apiToken: "old-token", vault: "OldVault", manualSyncEnabled: false },
    wsSettingChange: false,
    unloaded: false,
    settingTab: { cancelRemoteSave: noop, refresh: () => { refreshed++; } },
    websocket: { unRegister: noop },
    localStorageManager: {
      getMetadata: key => meta.get(key) ?? "",
      setMetadata: (key, value) => meta.set(key, String(value)),
      clearSyncTime: noop,
      clearPending: noop,
    },
    syncState: { conflictedPaths: new Set(), newConflictedPathsThisRound: new Set() },
    async saveSettings(options) {
      saves.push(options);
      meta.set("apiUrl", plugin.settings.api);
      meta.set("apiToken", plugin.settings.apiToken ? "enc:" + plugin.settings.apiToken : "");
      meta.set("vault", plugin.settings.vault);
    },
    reloadServices: noop,
  };
  const errors = [];
  const scheduler = new RemoteConnectionSaveScheduler(plugin, error => errors.push(error));

  scheduler.schedule({ api: "" }, "api");
  assert.equal(scheduler.pendingValue("api"), "");
  assert.equal(scheduler.pendingValue("apiToken"), "old-token", "untouched field keeps current settings value");
  await scheduler.flush();
  assert.equal(errors.length, 0);
  assert.equal(plugin.settings.api, "");
  assert.equal(plugin.settings.apiToken, "old-token", "omitted token is neither cleared nor concatenated");
  assert.equal(saves[0].clearEmptyApi, true);
  assert.equal(saves[0].clearEmptyToken, undefined);
  assert.equal(meta.get("apiUrl"), "");
  assert.equal(refreshed, 1, "successful flush refreshes the settings UI");

  scheduler.schedule({ api: "https://new.example", apiToken: "new-token" }, "api");
  scheduler.cancel(true);
  assert.equal(scheduler.pendingValue("api"), "");
  assert.equal(scheduler.pendingValue("apiToken"), "old-token");
});

test("settings UI reads pending scheduler values and refresh/cancel stay consistent", () => {
  const source = readFileSync(new URL("../src/setting.tsx", import.meta.url), "utf8");
  assert.match(source, /setValue\(this\.remoteConnectionValue\("api"\)\)/);
  assert.match(source, /setValue\(this\.remoteConnectionValue\("apiToken"\)\)/);
  assert.match(source, /private remoteConnectionValue/);
  assert.match(source, /if \(scheduler\) return scheduler\.pendingValue\(field\)/);
  assert.match(source, /scheduler\.cancel\(restoreConnection\)[\s\S]*?if \(this\.isOpen && !this\.plugin\.unloaded\) this\.refresh\(\)/);
  assert.match(source, /await updateVaultName\(this\.plugin, newValue\);[\s\S]*?this\.refresh\(\);/);
});

// ---------------------------------------------------------------------------
// 4. SyncGuide destination switch forces manual mode in current runtime
// ---------------------------------------------------------------------------

function loadSyncGuideHarness(fetchImpl) {
  const code = transpile("views/sync-guide.ts");
  const vaultCode = transpile("lib/settings/vault_name.ts");
  const saves = [];
  const buttons = new Map();
  const controls = [];
  const titles = [];
  const tracks = [];
  class Element {
    isConnected = true;
    children = [];
    createEl(tag, options = {}) {
      const child = new Element();
      child.tag = tag;
      child.options = options;
      child.parent = this;
      this.children.push(child);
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
    createDiv(options = {}) {
      const child = this.createEl("div", typeof options === "string" ? {} : options);
      child.empty = () => {
        child.children.length = 0;
        if (options && options.cls === "fns-setup-track") {
          const index = tracks.indexOf(child);
          if (index >= 0) tracks.splice(index, 1);
        }
      };
      if (options && typeof options === "object" && options.cls === "fns-setup-track") tracks.push(child);
      return child;
    }
    empty() { controls.length = 0; buttons.clear(); }
    setText() {}
    setAttribute() {}
  }
  class Modal {
    contentEl = new Element();
    modalEl = new Element();
    titleEl = new Element();
    setTitle(text) { titles.push(text); }
    open() { this.onOpen(); }
    close() { this.onClose(); this.contentEl.isConnected = false; }
  }
  class Setting {
    inputEl = {};
    buttonEl = new Element();
    setHeading() { return this; }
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
    addDropdown(fn) {
      const c = new Setting(); controls.push(c);
      const dd = { addOption() { return this; }, setValue() { return this; }, onChange() { return this; }, setDisabled() { return this; } };
      fn(dd); return this;
    }
    setDisabled(value) { this.buttonEl.disabled=value; return this; }
  }
  const plugin = {
    unloaded: false,
    app: { vault: { configDir: ".custom", getName: () => "Private" } },
    settings: {
      api: "", apiToken: "", vault: "",
      manualSyncEnabled: false, syncEnabled: true, configSyncEnabled: false,
    },
    wsSettingChange: false,
    localStorageManager: {
      name: "", meta: new Map(),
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
    $: key => key,
    FLOATING_ACTIONS: [],
    isFloatingActionId: () => false,
    renderStatusBarIconToggles: noop,
    renderFloatingPanelSectionToggles: noop,
    renderFloatingButtonToggles: noop,
    bindShortcutSetting: noop,
    Modal,
    Setting,
    ConfirmModal: class { constructor(app, title, message, confirm) { this.confirm = confirm; } open() {} },
    Platform: { isDesktopApp: false },
    resourceAdvice: () => null,
    startupInventorySync: async () => {},
    startupFullSync: async () => {},
    setIcon: noop,
    Notice: class {},
    getLanguage: () => "en",
    requestUrl: fetchImpl,
    parseRules: JSON.parse,
    stringifyRules: JSON.stringify,
  };
  const vaultModule = { exports: {} };
  runInNewContext(vaultCode, {
    module: vaultModule,
    exports: vaultModule.exports,
    require: id => { throw new Error(`Unexpected vault_name import ${id}`); },
    window: { setTimeout: () => 1, clearTimeout: noop, setInterval: () => 1, clearInterval: noop },
  });
  const exports = {};
  runInNewContext(code, {
    exports,
    require: id => id === "../lib/settings/vault_name" ? vaultModule.exports : stub,
    URL,
    AbortController,
    fetch: fetchImpl,
    window: { setTimeout: () => 1, clearTimeout: noop, setInterval: () => 1, clearInterval: noop },
  });
  const click = key => buttons.get(key).click();
  return { plugin, controls, buttons, saves, titles, tracks, click, ...exports };
}

test("SyncGuide destination switch forces current runtime manual mode, client-name-only keeps it", async () => {
  const responses = async options => options.url.endsWith("/health")
    ? { status: 200, json: { data: { status: "healthy" } } }
    : { status: 200, json: { status: true, code: 1, data: [{ vault: "Remote" }] } };

  const h = loadSyncGuideHarness(responses);
  const p = h.plugin;
  Object.assign(p.settings, {
    api: "https://old.example", apiToken: "old-token", vault: "OldVault",
    manualSyncEnabled: false, syncEnabled: true,
  });
  const guide = new h.SyncGuide(p, true);
  guide.open();
  guide.show(2);
  h.controls[0].change("https://sync.example");
  h.controls[1].change("new-device-token");
  await h.click("Verify and find vaults");
  h.controls[1].change(true);
  await h.click("Next · Sync policy");
  assert.match(h.titles.at(-1), /Step 4 of 6/);
  assert.equal(p.hold, true);
  assert.equal(p.settings.manualSyncEnabled, true, "changed destination must not inherit old auto-sync mode");
  assert.equal(p.settings.api, "https://sync.example");
  assert.equal(p.settings.apiToken, "new-device-token");
  guide.close();

  const h2 = loadSyncGuideHarness(responses);
  const p2 = h2.plugin;
  p2.localStorageManager.name = "Desk";
  Object.assign(p2.settings, {
    api: "https://sync.example", apiToken: "private-token", vault: "Remote",
    manualSyncEnabled: false, syncEnabled: true,
  });
  const guide2 = new h2.SyncGuide(p2, true);
  guide2.open();
  guide2.show(2);
  h2.controls[0].change("https://sync.example");
  h2.controls[1].change("private-token");
  h2.controls[2].change("Tablet");
  await h2.click("Verify and find vaults");
  h2.controls[1].change(true);
  await h2.click("Next · Sync policy");
  assert.match(h2.titles.at(-1), /Step 4 of 6/);
  assert.equal(p2.settings.manualSyncEnabled, false, "client-name-only save must preserve manual mode");
  assert.equal(p2.hold, undefined, "client-name-only save must not set setup hold");
  guide2.close();
});

// ---------------------------------------------------------------------------
// 5. VaultNameModal catches submit rejection and reports an error
// ---------------------------------------------------------------------------

function loadSettingModule() {
  const code = ts.transpileModule(readFileSync(new URL("../src/setting.tsx", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    fileName: "setting.tsx",
  }).outputText;
  const notices = [];
  const errors = [];
  const module = { exports: {} };
  const makeEl = () => ({
    children: [],
    text: "",
    createEl(tag, options = {}) {
      const child = makeEl();
      child.tag = tag;
      child.options = options;
      this.children.push(child);
      return child;
    },
    createDiv(options = {}) { return this.createEl("div", options); },
    createSpan(options = {}) { return this.createEl("span", options); },
    empty() { this.children = []; },
    addClass() {},
    removeClass() {},
    setText(text) { this.text = text; },
    setAttribute() {},
    focus() {},
    select() {},
    addEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
  });
  class Modal {
    constructor(app) {
      this.app = app;
      this.contentEl = makeEl();
      this.titleEl = makeEl();
      this.modalEl = makeEl();
      this.closed = false;
    }
    setTitle(text) { this.titleEl.setText(text); }
    open() { this.onOpen(); }
    close() { this.closed = true; this.onClose(); }
  }
  class SettingBase {
    constructor() { this.inputEl = makeEl(); this.buttonEl = makeEl(); }
  }
  const noopChain = class {
    constructor() {}
    setName() { return this; }
    setDesc() { return this; }
    setClass() { return this; }
    setHeading() { return this; }
    setPlaceholder() { return this; }
    setValue() { return this; }
    onChange() { return this; }
    onClick() { return this; }
    addText() { return this; }
    addTextArea() { return this; }
    addToggle() { return this; }
    addDropdown() { return this; }
    addButton() { return this; }
    addExtraButton() { return this; }
    setDisabled() { return this; }
    setCta() { return this; }
    setIcon() { return this; }
  };
  const obsidian = {
    App: class {},
    PluginSettingTab: class {},
    Setting: noopChain,
    Platform: { isMobile: false },
    SearchComponent: class { constructor() { this.inputEl = makeEl(); } setPlaceholder() { return this; } setValue() { return this; } onChange() {} },
    MarkdownRenderer: class {},
    Component: class { load() {} unload() {} },
    requestUrl: async () => ({ status: 200, json: {} }),
    Modal,
    setIcon: noop,
    TextComponent: SettingBase,
    SliderComponent: SettingBase,
    Menu: class { addItem() { return this; } showAtPosition() {} },
  };
  const stub = id => {
    switch (id) {
      case "obsidian":
        return obsidian;
      case "react-dom/client":
        return { createRoot: () => ({ render() {}, unmount() {} }) };
      case "react/jsx-runtime":
        return { jsx: () => null, jsxs: () => null, Fragment: null };
      case "fflate":
        return { unzipSync: () => ({}) };
      case "./views/sync-guide":
        return { SyncGuide: class {}, IgnoreGuide: class {}, defaultExclusions: () => [], tr: (_zh, en) => en };
      case "./lib/utils/helpers":
        return {
          dump: noop, dumpError: (...args) => errors.push(args), debounce: fn => fn,
          showSyncNotice: (message, duration, options) => notices.push({ message, duration, tone: options?.tone }),
          parseRules: () => [], stringifyRules: () => "[]", getPluginDir: () => ".obsidian/plugins/fast-note-sync",
          DEFAULT_CONFLICT_WINDOW_SECONDS: 30, hashContent: String,
        };
      case "./lib/sync/operator":
        return { resetSettingSyncTime: noop, rebuildAllHashes: noop, clearAllHashes: noop };
      case "./views/settings-view":
        return { SettingsView: () => null, SupportView: () => null };
      case "./views/rule-editor-modal":
        return { RuleEditorModal: class {} };
      case "./views/path-suggest":
        return { PathSuggestOptions: {} };
      case "./views/debug-log-modal":
        return { DebugLogModal: class {} };
      case "./views/confirm-modal":
        return { ConfirmModal: class {} };
      case "./views/share-manage-modal":
        return { ShareManageModal: class {} };
      case "./lib/utils/types":
        return {};
      case "./views/rule-editor":
        return { RuleEditor: class {} };
      case "./i18n/lang":
        return { $: key => key, getLocale: () => "en" };
      case "./lib/settings/vault_name":
        return { updateVaultName: async () => {}, RemoteConnectionSaveScheduler: class {} };
      case "./lib/ui/floating_actions":
        return { FLOATING_ACTIONS: [], isFloatingActionId: () => false };
      case "./lib/ui/status_bar_icons":
        return { DEFAULT_STATUS_BAR_ICONS: {}, renderStatusBarIconToggles: noop };
      case "./lib/ui/floating_buttons":
        return { DEFAULT_FLOATING_BUTTONS: {}, renderFloatingButtonToggles: noop };
      case "./lib/settings/ui_profile":
        return {};
      case "./lib/ui/floating_panel_sections":
        return { renderFloatingPanelSectionToggles: noop };
      case "./lib/ui/shortcut_controls":
        return { attachShortcutSetting: noop, bindShortcutSetting: noop };
      case "./lib/settings/setting_declarative":
        return {
          buildRenderedSettingDef: () => ({}),
          isCustomBlockDef: () => false,
          renderDefinitionsLegacy: noop,
          renderDescWithBreaks: noop,
        };
      case "./lib/sync/sync_log_manager":
        return { SyncLogManager: { getInstance: () => ({}) } };
      case "./lib/sync/sync_diagnostics":
        return { copySyncDiagnostics: async () => true };
      case "./lib/ui/menu_toggle":
        return { MenuToggleController: class { dispose() {} } };
      case "./main":
        return {};
      default:
        throw new Error(`Unexpected setting import ${id}`);
    }
  };
  runInNewContext(code, {
    module,
    exports: module.exports,
    require: stub,
    console,
    window: { setTimeout, clearTimeout, setInterval: () => 1, clearInterval: noop, requestAnimationFrame: fn => fn() },
    document: { body: makeEl() },
    activeDocument: { body: makeEl() },
    setTimeout,
    clearTimeout,
    navigator: { clipboard: null },
    URL,
    Map,
    Set,
  }, { filename: "setting.tsx" });
  return { ...module.exports, notices, errors };
}

test("VaultNameModal catches updateVaultName rejection and keeps the modal open with an error notice", async () => {
  const settingModule = loadSettingModule();
  const app = {};
  let closed = 0;
  const modal = new settingModule.VaultNameModal(app, "OldVault", async () => { throw new Error("disk full"); });
  modal.onClose = () => { closed++; };
  modal.open();
  const input = findFirst(modal.contentEl, el => el.tag === "input");
  input.value = "NewVault";
  const confirm = findFirst(modal.contentEl, el => el.tag === "button" && el.options?.text === "ui.button.confirm");
  assert.ok(input && confirm, "modal controls rendered");
  await modal.submit();
  assert.equal(closed, 0, "failed submit must not fire onClose");
  assert.equal(modal.closed, false, "failed submit keeps the modal open");
  assert.equal(settingModule.notices.length, 1);
  assert.equal(settingModule.notices[0].tone, "error");
  assert.match(String(settingModule.notices[0].message), /storage permissions|存储权限/i);

  let succeeded = 0;
  const okModal = new settingModule.VaultNameModal(app, "OldVault", async () => { succeeded++; });
  okModal.open();
  const okInput = findFirst(okModal.contentEl, el => el.tag === "input");
  okInput.value = "NewVault";
  await okModal.submit();
  assert.equal(succeeded, 1);
  assert.equal(okModal.closed, true);
});

function findFirst(root, predicate) {
  if (!root || typeof root !== "object") return null;
  if (predicate(root)) return root;
  for (const child of root.children ?? []) {
    const found = findFirst(child, predicate);
    if (found) return found;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 6. One-way push SyncMtime confirms baseline and clears pending state
// ---------------------------------------------------------------------------

test("one-way push NoteSyncMtime/FileSyncMtime confirm hashes, mtime, pending maps and ackStructural", () => {
  const { WebSocketManager, handlers } = loadWs();
  const state = new SyncState();
  state.activeSyncContext = "round";
  state.direction = "push";
  state.pendingNotePushPaths.add("note.md");
  state.pendingNotePushPageIndex.set("note.md", 2);
  state.pendingNoteSendSnapshots.set("note.md", { hash: "note-hash", mtime: 10, size: 5 });
  state.pendingNoteModifies.set("note.md", "note-hash");
  state.pendingFilePushPaths.add("img.png");
  state.pendingFilePushPageIndex.set("img.png", 1);
  state.pendingFileSendSnapshots.set("img.png", { hash: "file-hash", mtime: 20, size: 9 });
  state.pendingUploadHashes.set("img.png", "file-hash");

  const hashes = new Map();
  const lastSyncMtime = new Map();
  const savedPending = [];
  const released = [];
  const settled = [];
  const acked = [];
  const plugin = makeWsPlugin({
    syncState: state,
    progressTracker: { claimPageItem: () => true },
    plugin: {
      concurrencyLimiter: { releaseSlot: key => released.push(key) },
      recordSyncCompleted: (type, index) => settled.push([type, index]),
      pendingNoteModifies: state.pendingNoteModifies,
      pendingUploadHashes: state.pendingUploadHashes,
      fileHashManager: { setFileHash: (path, hash, mtime, size) => hashes.set(path, { hash, mtime, size }) },
      lastSyncMtime,
      localStorageManager: {
        syncPathPrefix: "_localStorage/",
        savePending: (field, map) => savedPending.push([field, [...map.entries()]]),
      },
      smartSync: { ackStructural: path => acked.push(path) },
    },
  });
  const ws = new WebSocketManager(plugin);
  handlers.set("NoteSyncMtime", () => { throw new Error("push note mtime ACK must not be applied as download"); });
  handlers.set("FileSyncMtime", () => { throw new Error("push file mtime ACK must not be applied as download"); });

  ws.handleStructuredMessage("NoteSyncMtime", {
    code: 200, context: "round", pageIndex: 3, data: { path: "note.md", mtime: 200, size: 7 },
  });
  assert.deepEqual(hashes.get("note.md"), { hash: "note-hash", mtime: 200, size: 7 });
  assert.equal(lastSyncMtime.get("note.md"), 200);
  assert.equal(state.pendingNoteModifies.has("note.md"), false);
  assert.equal(state.pendingNoteSendSnapshots.has("note.md"), false);
  assert.equal(state.pendingNotePushPaths.has("note.md"), false);
  assert.ok(savedPending.some(([field, entries]) => field === "pendingNoteModifies" && entries.length === 0));
  assert.deepEqual(acked, ["note.md"]);

  ws.handleStructuredMessage("FileSyncMtime", {
    code: 200, context: "round", pageIndex: 2, data: { path: "img.png", mtime: 300 },
  });
  assert.deepEqual(hashes.get("img.png"), { hash: "file-hash", mtime: 300, size: 9 });
  assert.equal(lastSyncMtime.get("img.png"), 300);
  assert.equal(state.pendingUploadHashes.has("img.png"), false);
  assert.equal(state.pendingFileSendSnapshots.has("img.png"), false);
  assert.ok(savedPending.some(([field, entries]) => field === "pendingUploadHashes" && entries.length === 0));
  assert.deepEqual(acked, ["note.md", "img.png"]);
  assert.deepEqual(released, ["note.md", "img.png"], "each ACK releases its slot once");
  assert.deepEqual(settled, [["note", 2], ["file", 1]]);
});

// ---------------------------------------------------------------------------
// A. Sync rules file write failure keeps data.json fallback and reports an error
// ---------------------------------------------------------------------------

test("saveSettings preserves sync control fields in data.json and notifies when rules file write fails", async () => {
  const { main, calls } = loadMain();
  const meta = new Map();
  let writeAttempts = 0;
  const plugin = {
    uiProfile: { enabled: false, localSettings: {} },
    settings: {
      api: "https://sync.example", apiToken: "token", vault: "Vault",
      syncEnabled: true, configSyncEnabled: false, offlineSyncStrategy: "default",
      syncExcludeFolders: "[]", syncExcludeExtensions: "[]", syncExcludeWhitelist: "[]",
      cloudPreviewEnabled: false, cloudPreviewTypeRestricted: false,
      binarySyncLimitEnabled: false, attachmentSyncLimit: 0,
    },
    app: {
      vault: {
        configDir: ".obsidian",
        adapter: {
          exists: async () => true,
          read: async () => "{\"old\":true}",
          write: async () => { writeAttempts++; throw new Error("EACCES"); },
        },
      },
    },
    localStorageManager: {
      getInternalExcludes: () => [],
      setInternalExcludes: noop,
      getMetadata: key => meta.get(key) ?? "",
      setMetadata: (key, value) => meta.set(key, String(value)),
    },
    fileHashManager: { cleanupExcludedHashes: noop },
    configHashManager: { cleanupExcludedHashes: noop },
    smartSync: { invalidateIfPolicyChanged: noop },
    async saveData(data) { calls.savedData.push(data); },
  };
  plugin.updateAttachmentPolicy = main.prototype.updateAttachmentPolicy;
  plugin.writeSyncRulesFile = main.prototype.writeSyncRulesFile;
  plugin.writeLocalSettings = main.prototype.writeLocalSettings;
  plugin.persistLocalSettings = main.prototype.persistLocalSettings;
  plugin.rememberDisplay = main.prototype.rememberDisplay;
  plugin.localWrites = Promise.resolve();

  await main.prototype.saveSettings.call(plugin);
  assert.equal(writeAttempts, 1);
  assert.equal(calls.notices.length, 1);
  assert.equal(calls.notices[0].tone, "error");
  assert.match(calls.notices[0].message, /sync settings|同步设置/i);
  const saved = calls.savedData.at(-1);
  assert.equal(saved.syncEnabled, true, "sync control fields stay in data.json fallback on write failure");
  assert.equal(saved.offlineSyncStrategy, "default");
  assert.equal(saved.syncExcludeFolders, "[]");

  // Unchanged content is not an error and still removes sync fields from data.json.
  const stableContent = JSON.stringify({ version: 2, syncEnabled: true, excludeFolders: "[]", rules: [] }, null, 2) + "\n";
  plugin.app.vault.adapter.exists = async () => true;
  plugin.app.vault.adapter.read = async () => stableContent;
  plugin.app.vault.adapter.write = async () => { writeAttempts++; };
  await main.prototype.saveSettings.call(plugin);
  assert.equal(writeAttempts, 1, "unchanged rules content does not rewrite the file");
  assert.equal(calls.notices.length, 1, "unchanged content triggers no error notice");
  const cleaned = calls.savedData.at(-1);
  assert.equal("syncEnabled" in cleaned, false);
  assert.equal("offlineSyncStrategy" in cleaned, false);
});

// ---------------------------------------------------------------------------
// B. Paged folder detail error keeps page attribution and advances completion
// ---------------------------------------------------------------------------

test("paged folder detail error is attributed to its page and advances the ACK watermark", (t) => {
  const { WebSocketManager, handlers } = loadWs();
  const state = new SyncState();
  state.activeSyncContext = "round";
  state.direction = "pull";
  state.isSyncing = true;
  const tracker = new SyncProgressTracker();
  t.after(() => tracker.dispose());
  const pageAcks = [];
  tracker.onPageComplete = (type, pageIndex) => pageAcks.push([type, pageIndex]);
  tracker.reset(["folder"]);
  tracker.finishSearch();
  tracker.recordPageProgress("folder", 0, 1, false);
  tracker.recordPageProgress("folder", 1, 1, false);
  tracker.recordCompleted("folder", 0);
  pageAcks.length = 0;

  state.onCompletedChange = type => {
    const pageIndex = state.pendingCompletionPageIndex;
    state.pendingCompletionPageIndex = undefined;
    tracker.recordCompleted(type, pageIndex);
  };
  const released = [];
  const plugin = makeWsPlugin({
    syncState: state,
    progressTracker: tracker,
    plugin: {
      recordSyncCompleted(type, pageIndex, context) {
        if (context !== undefined && (!context ? pageIndex === undefined : context !== state.activeSyncContext)) return;
        state.pendingCompletionPageIndex = pageIndex;
        if (type === "folder") state.folderSyncTasks.completed++;
        else if (type === "note") state.noteSyncTasks.completed++;
        else if (type === "file") state.fileSyncTasks.completed++;
        else state.configSyncTasks.completed++;
      },
      concurrencyLimiter: { releaseSlot: key => released.push(key) },
    },
  });
  handlers.set("FolderSyncModify", () => { throw new Error("error frame must not call handler"); });
  const ws = new WebSocketManager(plugin);

  ws.handleStructuredMessage("FolderSyncModify", {
    code: 500, vault: "v", context: "round", pageIndex: 2, data: { path: "dir", mtime: 10 },
  });
  assert.equal(state.folderSyncTasks.failed, 1);
  assert.equal(state.folderSyncTasks.completed, 1, "failed page detail must count toward page completion");
  assert.deepEqual(pageAcks, [["folder", 1]], "page 1 (0-based internal) completes and sends ACK");
  assert.deepEqual(released, ["dir"]);

  // Non-page/live error must not touch paged accounting.
  const beforeCompleted = state.folderSyncTasks.completed;
  const beforeFailed = state.folderSyncTasks.failed;
  ws.handleStructuredMessage("FolderSyncModify", {
    code: 500, vault: "v", data: { path: "live-dir", mtime: 10 },
  });
  assert.equal(state.folderSyncTasks.completed, beforeCompleted);
  assert.equal(state.folderSyncTasks.failed, beforeFailed);
});

// ---------------------------------------------------------------------------
// C. Imported SyncGuide step numbering must never show negative steps
// ---------------------------------------------------------------------------

test("imported SyncGuide shows step 1 of 2 for vault selection and step 2 of 2 for review", () => {
  const h = loadSyncGuideHarness(async () => ({ status: 200, json: { data: { status: "healthy" } } }));
  h.plugin.importedConnection = { api: "https://sync.example", vault: "Imported" };
  const guide = new h.SyncGuide(h.plugin);
  guide.open();
  assert.match(h.titles.at(-1), /Before setup/);
  guide.show(6);
  assert.match(h.titles.at(-1), /Step 1 of 2/);
  assert.doesNotMatch(h.titles.at(-1), /-1/);
  assert.deepEqual(h.tracks.at(-1).children.map(c => c.options?.cls), ["is-filled", ""]);
  guide.show(3);
  assert.match(h.titles.at(-1), /Step 2 of 2/);
  assert.deepEqual(h.tracks.at(-1).children.map(c => c.options?.cls), ["is-filled", "is-filled"]);
  guide.close();
});

test("ordinary setup requires backup and never skips policy or personalization on unchanged connections", async () => {
  for (const configured of [false, true]) {
    const h = loadSyncGuideHarness(async options => options.url.endsWith("/health")
      ? { status: 200, json: { data: { status: "healthy" } } }
      : { status: 200, json: { status: true, code: 1, data: [{ vault: "Remote" }] } });
    const plugin = h.plugin;
    if (configured) Object.assign(plugin.settings, {api: "https://sync.example", apiToken: "token", vault: "Remote"});
    const guide = new h.SyncGuide(plugin);
    guide.open();
    guide.show(2);
    h.controls[0].change("https://sync.example");
    h.controls[1].change("token");
    await h.click("Verify and find vaults");
    assert.match(h.titles.at(-1), /Step 3 of 6/);
    const blocked = h.buttons.get("Confirm backup and vault first");
    assert.equal(blocked.buttonEl.disabled, true);
    assert.equal(guide.stepNextBtn.disabled, true);
    await blocked.click();
    assert.equal(h.saves.length, 0);
    h.controls[1].change(true);
    assert.equal(guide.stepNextBtn.disabled, false);
    h.controls[0].change("Other");
    assert.equal(h.controls[1].value, false);
    assert.equal(guide.stepNextBtn.disabled, true);
    h.controls[0].change("Remote");
    h.controls[1].change(true);
    assert.equal(h.buttons.get("Next · Sync policy").buttonEl.disabled, false);
    await h.click("Next · Sync policy");
    assert.match(h.titles.at(-1), /Step 4 of 6/);
    await h.click("Next · Personalization");
    assert.match(h.titles.at(-1), /Step 5 of 6/);
    guide.stepNextBtn.onclick();
    assert.match(h.titles.at(-1), /Step 6 of 6/);
    guide.stepPrevBtn.onclick();
    assert.match(h.titles.at(-1), /Step 5 of 6/);
    guide.close();
  }
});
