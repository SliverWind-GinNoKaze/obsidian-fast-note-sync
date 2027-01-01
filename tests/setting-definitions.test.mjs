import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

function createMockEl(initialClass = "") {
  const classes = new Set(initialClass ? initialClass.split(/\s+/).filter(Boolean) : []);
  const el = {
    dataset: {},
    children: [],
    style: {},
    hidden: false,
    classList: {
      contains: (c) => classes.has(c),
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
    },
    addClass: (...cs) => cs.forEach((c) => classes.add(c)),
    removeClass: (...cs) => cs.forEach((c) => classes.delete(c)),
    toggleClass: (c, force) => {
      if (force) classes.add(c);
      else classes.delete(c);
    },
    hasAttribute: () => false,
    setAttribute: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    createDiv: (opts = "") => {
      const cls = typeof opts === "string" ? opts : opts?.cls || "";
      const child = createMockEl(cls);
      el.children.push(child);
      return child;
    },
    createSpan: (opts = "") => {
      const cls = typeof opts === "string" ? opts : opts?.cls || "";
      const child = createMockEl(cls);
      el.children.push(child);
      return child;
    },
    createEl: (tag, opts = {}) => {
      const child = createMockEl(opts?.cls || "");
      child.tag = tag;
      el.children.push(child);
      return child;
    },
    setText: (text) => {
      el.textContent = text;
    },
    empty: () => {
      el.children = [];
    },
    hide: () => {
      el.hidden = true;
    },
    show: () => {
      el.hidden = false;
    },
    isShown: () => !el.hidden,
    addEventListener: () => {},
    removeEventListener: () => {},
    scrollIntoViewCalls: [],
    scrollIntoView(arg) {
      this.scrollIntoViewCalls.push(arg);
    },
  };
  return el;
}

function resolveLocalFile(specifier, fromFile) {
  let base;
  if (path.isAbsolute(specifier)) {
    base = specifier;
  } else if (specifier.startsWith(".")) {
    base = path.resolve(path.dirname(fromFile), specifier);
  } else if (specifier.startsWith("src/")) {
    base = path.resolve(ROOT_DIR, specifier);
  } else {
    return null;
  }

  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.cjs`,
    `${base}.mjs`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
    path.join(base, "index.js"),
  ];
  return candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) ?? null;
}

function loadSettingsUnderLocale(localeCode, { isMobile = false, isTablet = false, feedback } = {}) {
  class MockComponent {
    loaded = false;
    load() {
      this.loaded = true;
    }
    unload() {
      this.loaded = false;
    }
  }

  class MockPluginSettingTab {
    constructor(app, plugin) {
      this.app = app;
      this.plugin = plugin;
      this.containerEl = createMockEl("vertical-tab-content");
    }
  }

  class MockSetting {
    constructor(containerEl) {
      this.settingEl = createMockEl("setting-item");
      this.infoEl = createMockEl("setting-item-info");
      this.controlEl = createMockEl("setting-item-control");
      this.nameEl = createMockEl("setting-item-name");
      this.descEl = createMockEl("setting-item-description");
      containerEl?.children?.push(this.settingEl);
    }
    setName() { return this; }
    setDesc() { return this; }
    setHeading() { return this; }
    setClass() { return this; }
    addText(cb) {
      cb?.({
        inputEl: createMockEl("input"),
        setPlaceholder() { return this; },
        setValue() { return this; },
        onChange() { return this; },
        getValue() { return ""; },
      });
      return this;
    }
    addTextArea(cb) {
      cb?.({
        inputEl: createMockEl("textarea"),
        setPlaceholder() { return this; },
        setValue() { return this; },
        onChange() { return this; },
      });
      return this;
    }
    addToggle(cb) {
      cb?.({
        setValue() { return this; },
        onChange() { return this; },
      });
      return this;
    }
    addDropdown(cb) {
      cb?.({
        addOption() { return this; },
        setValue() { return this; },
        setDisabled() { return this; },
        onChange() { return this; },
      });
      return this;
    }
    addSlider(cb) {
      cb?.({
        setLimits() { return this; },
        setValue() { return this; },
        onChange() { return this; },
        getValue() { return 20; },
      });
      return this;
    }
    addButton(cb) {
      cb?.({
        setButtonText() { return this; },
        onClick() { return this; },
        setDisabled() { return this; },
        setIcon() { return this; },
        setDestructive() { return this; },
        setWarning() { return this; },
      });
      return this;
    }
    addExtraButton(cb) {
      cb?.({
        setIcon() { return this; },
        onClick() { return this; },
      });
      return this;
    }
  }

  class MockSearchComponent {
    constructor() {
      this.inputEl = createMockEl("search-input");
    }
    setPlaceholder() { return this; }
    setValue() { return this; }
    onChange() { return this; }
  }

  const mocks = {
    obsidian: {
      App: class {},
      Component: MockComponent,
      Modal: class {},
      PluginSettingTab: MockPluginSettingTab,
      Setting: MockSetting,
      SearchComponent: MockSearchComponent,
      TextComponent: class {},
      SliderComponent: class {},
      Menu: class {
        addItem() { return this; }
        showAtPosition() {}
      },
      MarkdownRenderer: { render: () => Promise.resolve() },
      Platform: { isMobile, isTablet, isDesktopApp: !isMobile, isMacOS: false },
      setIcon: () => {},
      requestUrl: async () => ({ status: 200, arrayBuffer: new ArrayBuffer(0) }),
      moment: { locale: () => localeCode },
    },
    "react/jsx-runtime": {
      jsx: () => null,
      jsxs: () => null,
      Fragment: Symbol("Fragment"),
    },
    "react-dom/client": {
      createRoot: () => ({ render: () => {}, unmount: () => {} }),
    },
    fflate: {
      unzipSync: () => ({}),
    },
    "src/views/sync-guide": {
      SyncGuide: class { open() {} close() {} },
      IgnoreGuide: class { open() {} },
      defaultExclusions: () => [],
      tr: (zh, en) => (localeCode.startsWith("zh") ? zh : en),
    },
    "src/views/settings-view": {
      SettingsView: () => null,
      SupportView: () => null,
    },
    "src/views/share-manage-modal": { ShareManageModal: class { open() {} } },
    "src/lib/sync/sync_log_manager": { SyncLogManager: { getInstance: () => ({}) } },
    "src/views/debug-log-modal": { DebugLogModal: class { open() {} } },
    "src/views/confirm-modal": { ConfirmModal: feedback?.Modal ?? class { open() {} } },
    "src/views/rule-editor-modal": { RuleEditorModal: class { open() {} } },
    "src/views/rule-editor": { RuleEditor: class { load() {} render() {} unload() {} } },
    "src/views/path-suggest": {},
    "src/lib/settings/vault_name": {
      updateVaultName: async () => {},
      RemoteConnectionSaveScheduler: class {
        pendingValue() { return ""; }
        schedule() {}
        cancel() {}
        async flush() {}
      },
    },
    "src/lib/utils/helpers": {
      DEFAULT_CONFLICT_WINDOW_SECONDS: 30,
      debounce: (fn) => fn,
      parseRules: () => [],
      getPluginDir: () => ".custom-cfg/plugins/fast-note-sync",
      showSyncNotice: () => {},
      dump: () => {},
      dumpError: () => {},
    },
    "src/lib/utils/types": {},
    "src/lib/sync/operator": {
      resetSettingSyncTime: async () => {},
      rebuildAllHashes: async () => {},
      clearAllHashes: async () => {},
    },
    "src/lib/sync/sync_diagnostics": {
      copySyncDiagnostics: async () => true,
      buildSyncReport: feedback?.build,
    },
    "src/lib/ui/floating_actions": {
      FLOATING_ACTIONS: [{ id: "sync", labelKey: "ui.menu.default_sync" }],
      isFloatingActionId: (id) => id === "sync",
    },
    "src/lib/ui/status_bar_icons": {
      DEFAULT_STATUS_BAR_ICONS: {
        syncStatus: true,
        history: true,
        share: true,
        log: true,
        recycleBin: true,
        conflict: true,
        concurrency: true,
      },
      renderStatusBarIconToggles: () => {},
    },
    "src/lib/ui/floating_buttons": {
      DEFAULT_FLOATING_BUTTONS: {
        sync: true,
        modes: true,
        pauseResume: true,
        test: true,
        conflicts: true,
        settings: true,
        log: true,
        failures: true,
      },
      renderFloatingButtonToggles: () => {},
    },
    "src/lib/ui/floating_panel_sections": {
      renderFloatingPanelSectionToggles: () => {},
    },
    "src/lib/ui/shortcut_controls": {
      attachShortcutSetting: () => {},
      bindShortcutSetting: () => {},
    },
    "src/lib/ui/menu_toggle": {
      MenuToggleController: class {
        dispose() {}
        consumeToggleClose() { return false; }
        track() {}
      },
    },
  };

  const sandbox = {
    navigator: { clipboard: feedback?.clipboard },
    console,
    Map,
    Set,
    WeakSet,
    WeakMap,
    Symbol,
    RegExp,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    Error,
    parseInt,
    isNaN,
    Reflect,
    JSON,
    Math,
    setTimeout,
    clearTimeout,
    window: {
      open: feedback?.open,
      setTimeout,
      clearTimeout,
      matchMedia: () => ({ matches: false }),
      requestAnimationFrame: (cb) => {
        cb();
        return 1;
      },
      cancelAnimationFrame: () => {},
    },
    activeDocument: createMockEl("document"),
  };
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  const cache = new Map();

  function loadModule(absPath) {
    if (cache.has(absPath)) return cache.get(absPath).exports;
    const source = fs.readFileSync(absPath, "utf8");
    const outputText = ts.transpileModule(source, {
      fileName: absPath,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    }).outputText;

    const mod = { exports: {} };
    cache.set(absPath, mod);

    const localRequire = (specifier) => {
      const resolved = resolveLocalFile(specifier, absPath);
      if (Object.prototype.hasOwnProperty.call(mocks, specifier)) {
        return mocks[specifier];
      }
      if (resolved) {
        const relNoExt = path.relative(ROOT_DIR, resolved).replace(/\\/g, "/").replace(/\.(ts|tsx|js|cjs|mjs)$/, "");
        if (Object.prototype.hasOwnProperty.call(mocks, relNoExt)) {
          return mocks[relNoExt];
        }
        return loadModule(resolved);
      }
      throw new Error(`Unexpected import: ${specifier} (from ${absPath})`);
    };

    const wrapper = vm.runInContext(
      `(function (exports, require, module, __filename, __dirname) {\n${outputText}\n})`,
      context,
      { filename: absPath },
    );
    wrapper(mod.exports, localRequire, mod, absPath, path.dirname(absPath));
    return mod.exports;
  }

  const settingMod = loadModule(path.resolve(ROOT_DIR, "src/setting.tsx"));
  const declarativeMod = loadModule(path.resolve(ROOT_DIR, "src/lib/settings/setting_declarative.ts"));
  return { ...settingMod, ...declarativeMod };
}

function createMockPlugin(overrides = {}) {
  return {
    unloaded: false,
    uiProfile: { enabled: false },
    manifest: { version: "3.2.18", id: "fast-note-sync" },
    settings: {
      syncEnabled: true,
      configSyncEnabled: false,
      developerLogOutput: false,
      logEnabled: "off",
      api: "https://sync.example.com",
      apiToken: "token",
      vault: "MyVault",
      startupDelay: 500,
      offlineSyncStrategy: "",
      configSyncStrategy: "",
      conflictWindowSeconds: 30,
      syncListMode: "blacklist",
      syncExcludeFolders: "",
      syncExcludeExtensions: "",
      syncExcludeWhitelist: "",
      pdfSyncEnabled: true,
      cloudPreviewEnabled: false,
      cloudPreviewTypeRestricted: true,
      cloudPreviewRemoteUrl: "",
      cloudPreviewAutoDeleteLocal: false,
      cloudPreviewDynamicAttachment: false,
      offlineDeleteSyncEnabled: false,
      syncUpdateDelay: 0,
      isShowNotice: true,
      manualSyncEnabled: false,
      readonlySyncEnabled: false,
      debugRemoteUrls: "",
      showVersionInfo: false,
      configSyncOtherDirs: "",
      networkLibrary: "requestUrl",
      autoPauseMinimized: false,
      sharedPaths: [],
      showShareIcon: true,
      updateSource: "altered",
      mobileStatusDotPosition: "menu-bar",
      showUpgradeBadge: true,
      concurrencyControlEnabled: true,
      maxConcurrentUploads: 20,
      showConcurrencyIndicator: true,
      statusBarIcons: {},
      floatingButtons: {},
      dashboardOnStartup: false,
      floatingStatus: true,
      floatingCustomActionEnabled: false,
      floatingAction: "sync",
      floatingShowMetrics: true,
      floatingShowStats: true,
      floatingShowSummary: true,
      floatingShowCumulative: true,
      syncLogUnlimited: false,
      showSyncIndicator: false,
      autoRedirectEnabled: true,
      allowedRedirectDomains: "",
      wsPreProbeEnabled: true,
      mobileToastTop: 110,
      smartSync: true,
      backgroundAudit: true,
      privateChunks: false,
      changeSequence: false,
      advancedSyncSettings: false,
      fastMobileResume: false,
      mobileBlurPauseEnabled: true,
      binarySyncLimitEnabled: true,
      protobufEnabled: true,
      noteSyncLimit: 20,
      attachmentSyncLimit: 50,
      hashSyncLimitEnabled: false,
      hashSyncLimit: 50000,
      largeFileNoticeShown: [],
      ...overrides,
    },
    localStorageManager: {
      getMetadata: () => "MacBook",
      setMetadata: () => {},
      clearSyncTime: () => {},
    },
    websocket: {
      sendClientInfo: () => {},
      isConnected: () => true,
      isAuth: true,
    },
    menuManager: {
      refreshConcurrencyIndicator: () => {},
      refreshUpgradeBadge: () => {},
      updateRibbonIcon: () => {},
      setSyncStatus: () => {},
    },
    shareIndicatorManager: {
      regenerateCss: () => {},
    },
    getCommandHotkey: () => "Mod+Shift+Q",
    setCommandHotkey: async () => {},
    setDeveloperLogOutput: () => {},
    setSetupHold: () => {},
    activateLogView: async () => {},
    saveSettings: async () => {},
    saveAndReloadServices: async () => {},
  };
}

test("toPlainSearchDesc sanitizes HTML/Markdown and substitutes ${configDir}", () => {
  const { toPlainSearchDesc } = loadSettingsUnderLocale("zh-cn");
  const raw = "开启后，将同步 <b>${configDir}</b> 目录下的配置。<br />| 规则 | 说明 |\n| --- | --- |\n| `Folder1` | **精确**匹配 |";
  const cleaned = toPlainSearchDesc(raw, ".my-obsidian");
  assert.ok(cleaned.includes(".my-obsidian"), "should replace ${configDir}");
  assert.ok(!cleaned.includes("<b>") && !cleaned.includes("<br"), "should strip HTML tags");
  assert.ok(!cleaned.includes("---"), "should strip Markdown table dividers");
  assert.ok(!cleaned.includes("**") && !cleaned.includes("`"), "should strip Markdown inline markers");
  assert.ok(cleaned.includes("精确") && cleaned.includes("Folder1"), "should preserve inner text");
});

test("Chinese locale setting definitions cover all 7 tabs, unique IDs, Altered settings, and visibility predicates", () => {
  const { SettingTab } = loadSettingsUnderLocale("zh-cn");
  const app = { vault: { configDir: ".my-config" } };
  const plugin = createMockPlugin();
  const tab = new SettingTab(app, plugin);

  assert.equal(tab.icon, "wifi", "SettingTab sidebar icon should use plugin wifi icon");

  const defs = tab.getSettingDefinitions();
  assert.ok(defs.length > 8, "should have 1 shell header group + per-item tab groups");
  assert.equal(defs[0].id, "fns-shell-header");
  assert.equal(defs[0].items[0].searchable, false, "shell header should not be indexed in global search");

  const expectedTabs = ["GENERAL", "DISPLAY", "REMOTE", "SYNC", "SHORTCUT", "CLOUD", "DEBUG"];
  const seenTabOrder = [];
  const seenIds = new Set();
  const allSearchable = [];
  const groupsByItemId = new Map();

  for (const group of defs.slice(1)) {
    assert.equal(group.items.length, 1, `each item group ${group.id} should wrap a single item`);
    const matchedTab = expectedTabs.find((t) => group.cls.includes(`fns-declarative-tab-${t}`));
    assert.ok(matchedTab, `group ${group.id} must carry a valid tab class`);
    if (seenTabOrder.at(-1) !== matchedTab) {
      seenTabOrder.push(matchedTab);
    }

    const item = group.items[0];
    assert.ok(item.id && !seenIds.has(item.id), `item id should be non-empty and unique: ${item.id}`);
    seenIds.add(item.id);
    groupsByItemId.set(item.id, group);

    if (item.searchable !== false) {
      assert.ok(item.name && item.name.trim().length > 0, `searchable item ${item.id} must have a non-empty name`);
      if (typeof item.desc === "string") {
        assert.ok(!/<\/?[a-z]+/i.test(item.desc), `search desc of ${item.id} must not contain raw HTML`);
      }
      allSearchable.push(item);
    }
  }
  for (const id of ["display-share-profile", "display-transfer-profile", "display-desktop-status-icon-pos", "display-mobile-status-dot-pos"]) {
    assert.ok(seenIds.has(id), id);
  }
  assert.deepEqual(seenTabOrder, expectedTabs, "should expose all 7 tabs in canonical order");

  // Verify custom blocks use bare groups while standard settings use item groups
  assert.ok(groupsByItemId.get("general-startup-delay").cls.includes("fns-declarative-item-group"));
  assert.ok(groupsByItemId.get("general-support-view").cls.includes("fns-declarative-bare-group"));
  assert.ok(groupsByItemId.get("remote-setup-panel").cls.includes("fns-declarative-bare-group"));

  // Verify Altered-specific settings are all present
  const expectedAlteredIds = [
    "general-setup-recovery",
    "general-update-source",
    "display-status-bar-icons",
    "display-dashboard-on-startup",
    "display-floating-status",
    "display-floating-custom-action",
    "display-floating-action",
    "display-floating-sections",
    "display-floating-buttons",
    "sync-config-strategy",
    "sync-smart",
    "sync-advanced",
    "sync-audit",
    "sync-sequence",
    "sync-private-chunks",
    "sync-fast-resume",
    "sync-ignore-guide",
    "sync-conflict-window",
    "debug-developer-log",
    "debug-sync-log-file",
    "debug-unlimited-logs",
  ];
  for (const id of expectedAlteredIds) {
    assert.ok(groupsByItemId.has(id), `Altered setting ${id} must be included in definitions`);
  }

  // Verify Chinese locale text and ${configDir} substitution
  const startupItem = allSearchable.find((i) => i.id === "general-startup-delay");
  assert.ok(startupItem.name.includes("启动延迟"), `expected Chinese name, got: ${startupItem.name}`);
  const autoConfigItem = allSearchable.find((i) => i.id === "sync-auto-config");
  assert.ok(autoConfigItem.desc.includes(".my-config"), "should substitute vault configDir in search desc");
  const debugToolsItem = allSearchable.find((i) => i.id === "debug-tools");
  assert.ok(debugToolsItem.desc.includes("重建哈希") && debugToolsItem.desc.includes("清理同步缓存"));

  // Verify conditional visible predicates propagate to both group and item
  const cloudTypeLimitGroup = groupsByItemId.get("cloud-type-limit");
  assert.equal(cloudTypeLimitGroup.visible(), false);
  assert.equal(cloudTypeLimitGroup.items[0].visible(), false);
  plugin.settings.cloudPreviewEnabled = true;
  assert.equal(cloudTypeLimitGroup.visible(), true);
  assert.equal(cloudTypeLimitGroup.items[0].visible(), true);

  const httpWarnGroup = groupsByItemId.get("remote-http-warning");
  assert.equal(httpWarnGroup.visible(), false);
  plugin.settings.api = "http://insecure.local";
  assert.equal(httpWarnGroup.visible(), true);

  const logViewGroup = groupsByItemId.get("debug-log-view");
  assert.equal(logViewGroup.visible(), false);
  plugin.settings.logEnabled = "internal";
  assert.equal(logViewGroup.visible(), true);

  const syncAuditGroup = groupsByItemId.get("sync-audit");
  const syncHashLimitGroup = groupsByItemId.get("sync-hash-limit");
  assert.equal(syncAuditGroup.visible(), false);
  assert.equal(syncHashLimitGroup.visible(), false);
  plugin.settings.advancedSyncSettings = true;
  assert.equal(syncAuditGroup.visible(), true);
  assert.equal(syncHashLimitGroup.visible(), false);
  plugin.settings.hashSyncLimitEnabled = true;
  assert.equal(syncHashLimitGroup.visible(), true);
});

test("English locale automatically indexes English names and descriptions", () => {
  const { SettingTab } = loadSettingsUnderLocale("en");
  const tab = new SettingTab({ vault: { configDir: ".obsidian" } }, createMockPlugin());
  const defs = tab.getSettingDefinitions();
  const startupGroup = defs.find((g) => g.items?.[0]?.id === "general-startup-delay");
  assert.ok(/startup delay/i.test(startupGroup.items[0].name), `expected English name, got: ${startupGroup.items[0].name}`);
});

test("scrollIntoView switches activeTab automatically on global search jump and cleans up cleanly", () => {
  const { SettingTab } = loadSettingsUnderLocale("zh-cn");
  const tab = new SettingTab({ vault: { configDir: ".obsidian" } }, createMockPlugin());
  tab.activeTab = "GENERAL";
  tab.searchQuery = "old-query";

  const mockGroupEl = createMockEl("setting-group fns-declarative-tab-group fns-declarative-tab-DEBUG");
  const mockSettingEl = createMockEl("setting-item");
  mockSettingEl.closest = () => mockGroupEl;
  const mockSetting = { settingEl: mockSettingEl };

  const unbind = tab.bindDeclarativeRow("DEBUG", mockSetting, { listEl: mockSettingEl });
  assert.equal(mockGroupEl.dataset.tabId, "DEBUG");
  assert.equal(tab.activeTab, "GENERAL");

  mockSettingEl.scrollIntoView({ behavior: "smooth", block: "center" });
  assert.equal(tab.activeTab, "DEBUG", "scrollIntoView should automatically switch activeTab to DEBUG");
  assert.equal(tab.searchQuery, "", "scrollIntoView jump should clear local in-tab search query");
  assert.equal(mockSettingEl.scrollIntoViewCalls.length, 1, "original scrollIntoView should still execute");

  unbind();
  tab.activeTab = "GENERAL";
  mockSettingEl.scrollIntoView({ block: "nearest" });
  assert.equal(tab.activeTab, "GENERAL", "unbound row should no longer switch tab");
  assert.equal(mockSettingEl.scrollIntoViewCalls.length, 2);
});

test("dual-compatibility refresh(), refreshState(), isOpen guard, and legacy display() fallback", () => {
  const { SettingTab } = loadSettingsUnderLocale("zh-cn");
  const plugin = createMockPlugin();
  const tab = new SettingTab({ vault: { configDir: ".obsidian" } }, plugin);

  // Verify real legacy display() executes cleanly across all 7 tabs
  for (const tabId of ["GENERAL", "DISPLAY", "REMOTE", "SYNC", "SHORTCUT", "CLOUD", "DEBUG"]) {
    tab.activeTab = tabId;
    tab.display();
    assert.equal(tab.isOpen, true);
    assert.equal(tab.declarativeMounted, false);
    assert.ok(tab.contentEl.children.length > 0, `legacy display() should render settings for ${tabId}`);
  }

  // Closed state guard: refresh() / refreshState() should no-op when tab is closed
  let displayCalls = 0;
  tab.display = () => {
    displayCalls += 1;
  };
  tab.hide();
  assert.equal(tab.isOpen, false);
  tab.refresh();
  tab.refreshState();
  assert.equal(displayCalls, 0, "closed tab must not refresh");

  // Legacy Obsidian (< 1.13.0): open, no update() or refreshDomState()
  tab.isOpen = true;
  tab.refresh();
  tab.refreshState();
  assert.equal(displayCalls, 2, "legacy mode should fall back to display()");

  // Modern Obsidian (>= 1.13.0): declarativeMounted + update() + refreshDomState()
  let updateCalls = 0;
  let refreshDomStateCalls = 0;
  tab.update = () => {
    updateCalls += 1;
  };
  tab.refreshDomState = () => {
    refreshDomStateCalls += 1;
  };
  tab.declarativeMounted = true;
  tab.refresh();
  tab.refreshState();
  assert.equal(updateCalls, 1, "declarative refresh() should invoke update()");
  assert.equal(refreshDomStateCalls, 1, "declarative refreshState() should invoke refreshDomState()");
  assert.equal(displayCalls, 2, "declarative mode should not invoke legacy display()");
});

test("idle pause days control validates whole days and applies changes to local metadata only", () => {
  for (const mobile of [false,true]) {
    const {SettingTab} = loadSettingsUnderLocale("zh-cn", {isMobile:mobile});
    const plugin = createMockPlugin();
    const saved = new Map();
    let refreshed = 0, change;
    plugin.localStorageManager = {
      getMetadata: key => saved.get(key),
      setMetadata: (key, value) => saved.set(key, String(value)),
    };
    plugin.websocket.refreshIdlePause = () => refreshed++;
    const tab = new SettingTab({vault:{configDir:".obsidian"}}, plugin);
    const item = tab.getSettingDefinitions().flatMap(g => g.items).find(i => i.id === "sync-idle-pause-days");
    const input = createMockEl("input");
    input.addEventListener = (name, fn) => { if (name === "change") change = fn; };
    const cleanup = item.render({
      settingEl:createMockEl("setting-item"),
      addText: cb => cb({inputEl:input,setValue: value => { input.value = value; }}),
    });
    assert.equal(input.value, "0");
    for (const [n, valid] of [[7,true],[-1,false],[1.5,false],[NaN,false],[Number.MAX_SAFE_INTEGER+1,true],[0,true]]) {
      input.valueAsNumber = n;
      input.validity = {valid};
      change();
      assert.equal(saved.get("idlePauseDays"), n === 0 ? "0" : "7");
    }
    assert.equal(refreshed, 2);
    cleanup?.();
  }
});

test("mobile feedback only copies the diagnostic report and opens the issue page on confirmation", async () => {
  let modal, denied = false;
  const copied = [], opened = [];
  const plugin = createMockPlugin();
  const feedback = {
    Modal: class {
      constructor(_app, _title, message, confirm) { Object.assign(this, {message, confirm}); }
      open() { modal = this; }
    },
    build: (p, prompts) => {
      assert.equal(p, plugin);
      assert.equal(prompts, true);
      return {summary: "diagnostic summary", text: "safe report"};
    },
    clipboard: {writeText: async text => {
      if (denied) throw Error("blocked");
      copied.push(text);
    }},
    open: url => opened.push(url),
  };
  const {SettingTab} = loadSettingsUnderLocale("zh-cn", {isMobile: true, feedback});
  const tab = new SettingTab({vault: {configDir: ".obsidian"}}, plugin);
  tab.getDebugInfo = () => { throw Error("must not collect full settings"); };
  const root = createMockEl();
  tab.renderDebugTools(root, true);
  const findButton = el => el.textContent === "反馈问题" ? el : el.children.map(findButton).find(Boolean);
  const button = findButton(root);
  button.onclick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(copied, ["safe report"]);
  assert.match(modal.message, /diagnostic summary.*已复制/s);
  assert.equal(opened.length, 0);
  modal.confirm();
  assert.deepEqual(opened, ["https://github.com/haierkeys/obsidian-fast-note-sync/issues"]);
  denied = true;
  button.onclick();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(modal.message, /diagnostic summary.*复制同步诊断失败/s);
  assert.doesNotMatch(modal.message, /已复制/);
  assert.equal(opened.length, 1);
});
