import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const noop = () => {};

function transpile(relPath) {
  return ts.transpileModule(readFileSync(new URL("../src/" + relPath, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

function loadVaultName() {
  const module = { exports: {} };
  runInNewContext(transpile("lib/settings/vault_name.ts"), {
    module,
    exports: module.exports,
    require: id => {
      throw new Error(`Unexpected vault_name import ${id}`);
    },
  });
  return module.exports;
}

const vaultName = loadVaultName();
const {
  updateVaultName,
  parseConnectionConfig,
  applyPastedConnectionConfig,
  resetRemoteSyncState,
} = vaultName;

function makeOwner(options = {}) {
  const events = options.events ?? [];
  const meta = new Map(Object.entries({
    apiUrl: options.apiUrl ?? "https://old.example",
    apiToken: options.apiToken ?? "old-enc",
    vault: options.vaultMeta ?? "OldVault",
    clientName: options.clientName ?? "Desk",
    lastSyncSuccessTime: "1700000000000",
  }));
  const holdStore = new Map();
  if (options.setupHold) holdStore.set("fns-local-setup-hold", options.setupHold);
  const p = {
    settings: {
      vault: options.vault ?? "OldVault",
      api: options.api ?? "https://old.example",
      apiToken: options.apiTokenValue ?? "old-token",
      manualSyncEnabled: false,
      syncEnabled: true,
    },
    wsSettingChange: false,
    app: {
      _store: holdStore,
      loadLocalStorage(key) { return this._store.get(key) ?? null; },
      saveLocalStorage(key, value) {
        if (value === null || value === undefined) this._store.delete(key);
        else this._store.set(key, value);
      },
    },
    websocket: { unRegister: () => events.push("disconnect") },
    eventManager: { clearPendingEvents: () => events.push("events") },
    configManager: { clearPendingChanges: () => events.push("config") },
    fileHashManager: { clearAll: () => events.push("fileHash") },
    configHashManager: { clearAll: () => events.push("configHash") },
    folderSnapshotManager: { clearAll: () => events.push("folderHash") },
    configConflictManager: { clearAll: () => events.push("configConflict") },
    statusBarManager: { updateConflictBadge: () => events.push("badge") },
    syncState: {
      conflictedPaths: new Set(["old.md"]),
      newConflictedPathsThisRound: new Set(["old.md"]),
    },
    pendingDeleteNotePaths: new Set(["old.md"]),
    pendingUploadHashes: new Map([["old.bin", "hash"]]),
    localStorageManager: {
      meta,
      getMetadata(key) { return meta.get(key) ?? ""; },
      setMetadata(key, value) { meta.set(key, String(value)); },
      clearSyncTime() { events.push("clearSyncTime"); },
      clearPending(field) { events.push("clear:" + field); },
    },
  };
  return p;
}

test("updateVaultName saves the new vault durably before resetting remote state", async () => {
  const ordered = [];
  const p = makeOwner({ events: ordered });
  p.saveSettings = async () => {
    ordered.push("save");
    p.localStorageManager.meta.set("vault", "NewVault");
    assert.equal(p.wsSettingChange, false, "reset must not run before the durable save");
    assert.equal(p.localStorageManager.meta.has("conflictScopeTime"), false);
  };
  p.reloadServices = (force, item) => ordered.push(`reload:${item}`);
  p.websocket.unRegister = () => ordered.push("disconnect");
  p.fileHashManager.clearAll = () => ordered.push("fileHash");

  await updateVaultName(p, "NewVault");

  assert.equal(p.settings.vault, "NewVault");
  assert.equal(p.localStorageManager.meta.get("vault"), "NewVault");
  assert.equal(p.wsSettingChange, true);
  const saveIdx = ordered.indexOf("save");
  const disconnectIdx = ordered.indexOf("disconnect");
  const hashIdx = ordered.indexOf("fileHash");
  assert.ok(saveIdx >= 0 && disconnectIdx > saveIdx && hashIdx > saveIdx,
    `reset must follow save: ${ordered.join(",")}`);
  assert.equal(ordered[ordered.length - 1], "reload:");
});

test("updateVaultName rolls back settings and local metadata when save fails", async () => {
  const events = [];
  const p = makeOwner({ events });
  p.saveSettings = async () => {
    events.push("save");
    p.localStorageManager.meta.set("vault", "NewVault");
    p.localStorageManager.meta.set("apiUrl", "https://new.example");
    p.localStorageManager.meta.set("apiToken", "new-enc");
    throw new Error("disk full");
  };
  p.reloadServices = () => events.push("reload");
  p.websocket.unRegister = () => events.push("disconnect");
  p.fileHashManager.clearAll = () => events.push("fileHash");
  p.localStorageManager.clearSyncTime = () => events.push("clearSyncTime");

  await assert.rejects(updateVaultName(p, "NewVault"), /disk full/);

  assert.equal(p.settings.vault, "OldVault");
  assert.equal(p.settings.api, "https://old.example");
  assert.equal(p.settings.apiToken, "old-token");
  assert.equal(p.wsSettingChange, false);
  assert.equal(p.localStorageManager.meta.get("vault"), "OldVault");
  assert.equal(p.localStorageManager.meta.get("apiUrl"), "https://old.example");
  assert.equal(p.localStorageManager.meta.get("apiToken"), "old-enc");
  assert.equal(p.localStorageManager.meta.get("lastSyncSuccessTime"), "1700000000000");
  assert.equal(p.localStorageManager.meta.has("conflictScopeTime"), false);
  assert.equal(p.syncState.conflictedPaths.has("old.md"), true);
  assert.equal(p.pendingDeleteNotePaths.has("old.md"), true);
  assert.equal(p.pendingUploadHashes.has("old.bin"), true);
  assert.deepEqual(events, ["save"], "failed save must not reset remote state or reload services");
});

test("parseConnectionConfig validates pasted connection JSON", () => {
  assert.deepEqual({ ...parseConnectionConfig('{"api":"https://a","apiToken":"t","vault":"V"}') },
    { api: "https://a", apiToken: "t", vault: "V" });
  for (const text of ["not json", "null", "[]", "{}", '{"api":"a","apiToken":"t"}',
    '{"api":1,"apiToken":"t","vault":"V"}']) {
    assert.equal(parseConnectionConfig(text), null);
  }
});

test("pasted connection failure preserves the old connection and local token", async () => {
  const events = [];
  const p = makeOwner({ events });
  p.saveSettings = async () => {
    events.push("save");
    p.localStorageManager.meta.set("apiToken", "pasted-enc");
    p.localStorageManager.meta.set("apiUrl", "https://pasted.example");
    p.localStorageManager.meta.set("vault", "PastedVault");
    throw new Error("quota exceeded");
  };
  p.reloadServices = () => events.push("reload");
  p.websocket.unRegister = () => events.push("disconnect");
  p.fileHashManager.clearAll = () => events.push("fileHash");
  p.localStorageManager.clearSyncTime = () => events.push("clearSyncTime");

  await assert.rejects(applyPastedConnectionConfig(p, {
    api: "https://pasted.example",
    apiToken: "pasted-token",
    vault: "PastedVault",
  }), /quota exceeded/);

  assert.equal(p.settings.api, "https://old.example");
  assert.equal(p.settings.apiToken, "old-token");
  assert.equal(p.settings.vault, "OldVault");
  assert.equal(p.wsSettingChange, false);
  assert.equal(p.localStorageManager.meta.get("apiToken"), "old-enc");
  assert.equal(p.localStorageManager.meta.get("apiUrl"), "https://old.example");
  assert.equal(p.localStorageManager.meta.get("vault"), "OldVault");
  assert.equal(p.localStorageManager.meta.get("lastSyncSuccessTime"), "1700000000000");
  assert.equal(p.syncState.conflictedPaths.has("old.md"), true);
  assert.deepEqual(events, ["save"], "failed paste must not reset the old remote state");
});

test("pasted connection success resets once after durable save; same connection keeps state", async () => {
  const ordered = [];
  const p = makeOwner({ events: ordered });
  p.saveSettings = async () => {
    ordered.push("save");
    p.localStorageManager.meta.set("apiToken", "pasted-enc");
    p.localStorageManager.meta.set("apiUrl", "https://pasted.example");
    p.localStorageManager.meta.set("vault", "PastedVault");
  };
  p.reloadServices = (force, item) => ordered.push(`reload:${item}`);
  p.websocket.unRegister = () => ordered.push("disconnect");
  p.fileHashManager.clearAll = () => ordered.push("fileHash");

  await applyPastedConnectionConfig(p, {
    api: "https://pasted.example",
    apiToken: "pasted-token",
    vault: "PastedVault",
  });

  assert.equal(p.settings.api, "https://pasted.example");
  assert.equal(p.settings.apiToken, "pasted-token");
  assert.equal(p.settings.vault, "PastedVault");
  assert.equal(p.wsSettingChange, true);
  assert.equal(p.localStorageManager.meta.get("apiToken"), "pasted-enc");
  const saveIdx = ordered.indexOf("save");
  assert.ok(saveIdx === 0);
  assert.ok(ordered.indexOf("disconnect") > saveIdx);
  assert.ok(ordered.indexOf("fileHash") > saveIdx);
  assert.equal(ordered[ordered.length - 1], "reload:api");

  // Pasting the same connection must not clear existing remote state.
  const sameEvents = [];
  const same = makeOwner({ events: sameEvents });
  same.saveSettings = async () => sameEvents.push("save");
  same.reloadServices = () => sameEvents.push("reload:api");
  same.websocket.unRegister = () => sameEvents.push("disconnect");
  await applyPastedConnectionConfig(same, {
    api: "https://old.example",
    apiToken: "old-token",
    vault: "OldVault",
  });
  assert.equal(same.settings.apiToken, "old-token");
  assert.equal(same.wsSettingChange, false);
  assert.equal(sameEvents.includes("disconnect"), false);
  assert.deepEqual(sameEvents, ["save", "reload:api"]);
});

test("settings view paste flow persists transactionally and reports save failures distinctly", () => {
  const source = readFileSync(new URL("../src/views/settings-view.tsx", import.meta.url), "utf8");
  assert.match(source, /applyPastedConnectionConfig\(plugin, config\)/);
  assert.doesNotMatch(source, /resetRemoteSyncState\(plugin\)/);
  assert.match(source, /catch \(err\) \{\s*dump\(err\);\s*return \{\s*status: "save_failed",\s*message: saveFailureMessage\(\),\s*allowManualInput: false,/);
  assert.match(source, /if \(result.status === "save_failed"\) \{\s*showSyncNotice\(result.message, 3000, \{ tone: "error" \}\);/);
  assert.match(source, /Could not save\. Check storage permissions\./);
});

// ---------------------------------------------------------------------------
// external data.json changes (main.ts)
// ---------------------------------------------------------------------------

function loadMain() {
  const code = transpile("main.ts");
  const calls = {
    resets: [],
    cancels: [],
    disabledCancels: 0,
    reloads: [],
    policies: 0,
    triggers: [],
    logs: [],
    unregisters: 0,
    registers: 0,
    order: [],
  };
  const noopProxy = new Proxy({}, { get: () => noop });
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
        return { SyncGuide: class { close() {} }, defaultExclusions: () => [], tr: () => "" };
      case "./lib/utils/helpers":
        return {
          dump: (...args) => calls.logs.push(args),
          dumpError: noop,
          setLogEnabled: value => calls.logs.push(["log", value]),
          ...noopProxy,
        };
      case "./lib/settings/vault_name":
        return {
          resetRemoteSyncState: p => {
            calls.resets.push(p);
            calls.order.push("reset");
            p.wsSettingChange = true;
            p.websocket?.unRegister?.();
          },
        };
      case "./lib/sync/operator":
        return {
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
          ...noopProxy,
        };
      case "./lib/settings/sync_rules_file":
        return {
          SYNC_RULES_FILE_VERSION: 1,
          SYNC_CONTROL_KEYS: ["syncEnabled", "configSyncEnabled", "offlineSyncStrategy"],
          parseSyncRulesFileContent: () => null,
          buildSyncRulesFilePayload: () => ({}),
        };
      case "./lib/ui/status_bar_icons":
        return { normalizeStatusBarIcons: value => value };
      case "./lib/ui/floating_buttons":
        return { normalizeFloatingButtons: value => value };
      default:
        return noopProxy;
    }
  };
  const exports = {};
  runInNewContext(code, {
    exports,
    require: moduleStub,
    console: { log: noop, warn: noop, error: noop },
    window: { sessionStorage: { getItem: () => null }, localStorage: { length: 0, key: () => null, getItem: () => null, removeItem: noop } },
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

function externalPlugin(initial, next, overrides = {}) {
  const events = overrides.events ?? [];
  const p = {
    settings: initial,
    importedConnection: undefined,
    waitingForDevice: false,
    applyingExternalSettings: false,
    isUnloaded: false,
    wsSettingChange: false,
    syncState: { activeSyncContext: overrides.activeSyncContext ?? null },
    smartSync: { invalidateIfPolicyChanged: () => events.push("policy") },
    websocket: {
      unRegister: () => events.push("ws-unregister"),
      sendClientInfo: () => events.push("client-info"),
    },
    menuManager: { refreshStatusBarIcons: () => events.push("icons") },
    app: { workspace: { trigger: name => events.push("trigger:" + name) } },
    updateAttachmentPolicy: () => events.push("attachment"),
    applyMobileToastTop: () => events.push("mobile"),
    loadSettings: async () => {
      events.push("load");
      p.settings = next;
    },
    reloadServices: (force, item) => events.push("reload:" + item),
    ...overrides.fields,
  };
  return p;
}

function baseSettings(overrides = {}) {
  return {
    api: "https://old.example",
    apiToken: "old-token",
    vault: "OldVault",
    syncEnabled: true,
    configSyncEnabled: false,
    offlineSyncStrategy: "default",
    cloudPreviewEnabled: false,
    cloudPreviewTypeRestricted: false,
    logEnabled: "off",
    ...overrides,
  };
}

test("external connection change cancels old round, resets remote scope once, then reloads api services", async () => {
  const { main, calls } = loadMain();
  const events = [];
  const p = externalPlugin(baseSettings(), baseSettings({
    api: "https://new.example",
    apiToken: "new-token",
    vault: "NewVault",
  }), { events, activeSyncContext: "old-round" });
  p.websocket.unRegister = () => { events.push("ws-unregister"); calls.unregisters++; };
  p.reloadServices = (force, item) => { calls.order.push(`reload:${item}`); events.push("reload:" + item); };

  await main.prototype.onExternalSettingsChange.call(p);

  assert.equal(calls.resets.length, 1);
  assert.equal(calls.resets[0], p);
  assert.equal(calls.cancels.length, 1);
  assert.deepEqual(calls.cancels[0], { silent: true, preservePending: true, reason: "scope" });
  assert.deepEqual(calls.order, ["cancel", "reset", "reload:api"]);
  assert.equal(p.wsSettingChange, true);
  assert.equal(p.syncState.activeSyncContext, null);
  assert.equal(p.applyingExternalSettings, false);
  assert.ok(events.includes("policy"));
  assert.ok(events.includes("reload:api"));
  assert.ok(events.includes("trigger:fns:settings-change"));
});

test("external non-connection changes do not reset remote state", async () => {
  const { main, calls } = loadMain();
  for (const next of [
    baseSettings({ syncEnabled: false }),
    baseSettings({ cloudPreviewEnabled: true }),
    baseSettings({ offlineSyncStrategy: "latest" }),
  ]) {
    const events = [];
    const p = externalPlugin(baseSettings(), next, { events, activeSyncContext: "active-round" });

    await main.prototype.onExternalSettingsChange.call(p);

    assert.equal(calls.resets.length, 0, "unrelated changes must not clear remote state");
    assert.equal(calls.cancels.length, 0);
    assert.equal(calls.disabledCancels, 0);
    assert.equal(p.syncState.activeSyncContext, "active-round");
    assert.ok(events.includes("policy"));
    assert.ok(events.includes("reload:configSyncEnabled"));
    assert.ok(events.includes("trigger:fns:settings-change"));
  }
});

test("repeated external settings notifications do not double-reset or re-enter", async () => {
  const { main, calls } = loadMain();
  const events = [];
  const next = baseSettings({ api: "https://new.example", apiToken: "new-token", vault: "NewVault" });
  let loadCount = 0;
  let releaseLoad;
  const gate = new Promise(resolve => { releaseLoad = resolve; });
  const p = externalPlugin(baseSettings(), next, { events });
  p.loadSettings = async () => {
    loadCount++;
    events.push("load");
    if (loadCount === 1) await gate;
    p.settings = next;
  };

  const first = main.prototype.onExternalSettingsChange.call(p);
  // Coalesce notifications while the first pass is in flight, then re-read once.
  await main.prototype.onExternalSettingsChange.call(p);
  assert.equal(loadCount, 1);
  releaseLoad();
  await first;

  assert.equal(loadCount, 2);
  assert.equal(calls.resets.length, 1);
  assert.equal(events.filter(e => e === "reload:api").length, 1);

  // A later notification with unchanged connection values must not reset again.
  await main.prototype.onExternalSettingsChange.call(p);
  assert.equal(calls.resets.length, 1);
  assert.equal(events.filter(e => e === "reload:api").length, 1);
});

test("reloadServices cancels an active old round before re-registering a reset connection", () => {
  const { main, calls } = loadMain();
  const events = [];
  const p = {
    isUnloaded: false,
    waitingForDevice: false,
    serviceGeneration: 0,
    wsSettingChange: true,
    syncState: { activeSyncContext: "old-round" },
    settings: {
      api: "https://new.example",
      apiToken: "new-token",
      syncEnabled: true,
      configSyncEnabled: false,
      autoRedirectEnabled: false,
      wsPreProbeEnabled: false,
      logEnabled: "off",
    },
    runtimeConfig: { update: url => events.push("runtime:" + url) },
    eventManager: { clearPendingEvents: () => events.push("events") },
    configManager: { clearPendingChanges: () => events.push("config") },
    websocket: {
      isRegister: true,
      unRegister: () => { events.push("unregister"); calls.unregisters++; },
      register: () => { events.push("register"); calls.registers++; return Promise.resolve(); },
    },
    syncTimer: null,
    isFirstSync: false,
    lastSyncMtime: new Map(),
    lastSyncPathDeleted: new Set(),
    lastSyncPathRenamed: new Set(),
    clearIgnoredTracking: noop,
  };

  main.prototype.reloadServices.call(p, true, "api");

  assert.equal(calls.cancels.length, 1);
  assert.deepEqual(calls.cancels[0], { silent: true, preservePending: true, reason: "scope" });
  assert.equal(p.syncState.activeSyncContext, null);
  assert.ok(events.includes("unregister"));
  assert.ok(events.includes("register"));
  assert.ok(events.indexOf("unregister") < events.indexOf("register"));
  assert.equal(calls.order[0], "cancel", "old round must be cancelled before re-registering");
  assert.equal(p.wsSettingChange, false);
});
