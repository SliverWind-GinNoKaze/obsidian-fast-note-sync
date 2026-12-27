// Targeted verification for Sync Log "Add to sync rules" 2-step flow,
// rule-conversion pipeline, real helpers.ts matchers, persistence & badge clearing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const noop = () => {};

function normalizePath(p) {
  return String(p || "").replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
}

function transpile(relPath) {
  const src = readFileSync(new URL("../src/" + relPath, import.meta.url), "utf8");
  return ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: relPath,
  }).outputText;
}

function loadTs(relPath, requireStub, extraGlobals = {}) {
  const module = { exports: {} };
  runInNewContext(
    transpile(relPath),
    {
      module,
      exports: module.exports,
      require: requireStub,
      console,
      Number,
      String,
      Boolean,
      Object,
      Array,
      JSON,
      Date,
      Map,
      Set,
      RegExp,
      Promise,
      Uint8Array,
      ArrayBuffer,
      TextEncoder,
      TextDecoder,
      window: { setTimeout, clearTimeout },
      setTimeout,
      clearTimeout,
      ...extraGlobals,
    },
    { filename: relPath },
  );
  return module.exports;
}

class FakeTFolder {
  constructor(path) { this.path = path; }
}

const realSyncLogMod = loadTs("lib/sync/sync_log_manager.ts", (id) => {
  switch (id) {
    case "obsidian":
      return { moment: Object.assign(() => ({ format: () => "2026-12-25 00:00:00" }), { locale: () => "en" }) };
    case "../utils/redact_log": return { redactDiagnosticText: text => text };
    case "../utils/helpers":
      return { dumpError: noop };
    case "../../i18n/lang":
      return { $: (k) => k, logMessageLabel: (k) => k };
    case "./sync_diagnostics":
      return { mirrorSyncLog: noop };
    default:
      throw new Error(`Unexpected require in sync_log_manager.ts: ${id}`);
  }
});

const realHelpers = loadTs("lib/utils/helpers.ts", (id) => {
  switch (id) {
    case "obsidian":
      return {
        normalizePath,
        Notice: class {},
        TFile: class {},
        TFolder: FakeTFolder,
        Platform: { isMobile: false, isDesktop: true },
        moment: Object.assign(() => ({ format: () => "2026-12-25 00:00:00" }), { locale: () => "en" }),
      };
    case "pinyin-pro":
      return { pinyin: (s) => s };
    case "../sync/sync_log_manager":
      return realSyncLogMod;
    case "../helpers_obsidian_bypass":
      return { nativeFetch: noop, vaultDelete: noop, dump: noop, dumpError: noop, setLogEnabled: noop, logLevel: "info" };
    case "../../i18n/lang":
      return { $: (k) => k, getLocale: () => "en" };
    default:
      throw new Error(`Unexpected require in helpers.ts: ${id}`);
  }
});

const realSyncRulesFile = loadTs("lib/settings/sync_rules_file.ts", (id) => {
  switch (id) {
    case "../utils/helpers":
      return realHelpers;
    default:
      throw new Error(`Unexpected require in sync_rules_file.ts: ${id}`);
  }
});

const logRuleActions = loadTs("lib/settings/log_rule_actions.ts", (id) => {
  switch (id) {
    case "../utils/helpers":
      return realHelpers;
    case "../sync/sync_log_manager":
      return realSyncLogMod;
    default:
      throw new Error(`Unexpected require in log_rule_actions.ts: ${id}`);
  }
});

function createMatcherPlugin(settingsOverrides = {}) {
  return {
    manifest: { id: "fast-note-sync-rev" },
    app: { vault: { configDir: ".obsidian" } },
    localStorageManager: { syncPathPrefix: "_localStorage/" },
    settings: {
      syncListMode: "blacklist",
      syncExcludeFolders: "",
      syncExcludeExtensions: "",
      syncExcludeWhitelist: "",
      configSyncOtherDirs: "",
      ...settingsOverrides,
    },
  };
}

// =============================================================================
// 1. Rule type ordering & scope ladder generation
// =============================================================================

test("1. Rule types always put Exclude first and build accurate scope ladders across deep CJK, .obsidian, root, folder, and virtual paths", () => {
  assert.deepEqual(Array.from(logRuleActions.LOG_RULE_TYPE_ORDER), [
    "exclude",
    "whitelist",
    "extension",
    "configDir",
  ]);

  // 1a. Deep CJK + special chars file path
  const deepPath = "30-笔记/计算机/C语言/assets/存储（内存）/img (1).png";
  const deepTarget = logRuleActions.inspectLogRuleTarget(deepPath, { category: "attachment" });
  assert.ok(deepTarget);
  assert.equal(deepTarget.isFolder, false);
  assert.equal(deepTarget.isVirtual, false);
  assert.equal(deepTarget.extension, ".png");

  const deepTypes = logRuleActions.buildLogRuleTypeOptions(deepTarget);
  assert.deepEqual(Array.from(deepTypes, (t) => t.type), ["exclude", "whitelist", "extension", "configDir"]);
  assert.equal(deepTypes[0].type, "exclude", "First option MUST be Exclude");
  assert.ok(deepTypes.every((t) => t.enabled));

  const excludeScopes = deepTypes[0].scopes;
  assert.deepEqual(Array.from(excludeScopes, (s) => ({ kind: s.kind, targetPath: s.targetPath })), [
    { kind: "file", targetPath: "30-笔记/计算机/C语言/assets/存储（内存）/img (1).png" },
    { kind: "folder", targetPath: "30-笔记/计算机/C语言/assets/存储（内存）" },
    { kind: "folder", targetPath: "30-笔记/计算机/C语言/assets" },
    { kind: "folder", targetPath: "30-笔记/计算机/C语言" },
    { kind: "folder", targetPath: "30-笔记/计算机" },
    { kind: "folder", targetPath: "30-笔记" },
  ]);

  // Extension scope
  assert.deepEqual(Array.from(deepTypes[2].scopes, (s) => s.pattern), [".png"]);

  // Custom config dir scopes (directories only, no file)
  assert.deepEqual(Array.from(deepTypes[3].scopes, (s) => s.pattern), [
    "30-笔记/计算机/C语言/assets/存储（内存）",
    "30-笔记/计算机/C语言/assets",
    "30-笔记/计算机/C语言",
    "30-笔记/计算机",
    "30-笔记",
  ]);

  // 1b. Config file inside .obsidian
  const cfgTarget = logRuleActions.inspectLogRuleTarget(".obsidian/plugins/better-plugins-manager/data.json", {
    category: "config",
    configDir: ".obsidian",
  });
  const cfgTypes = logRuleActions.buildLogRuleTypeOptions(cfgTarget);
  assert.deepEqual(Array.from(cfgTypes[0].scopes, (s) => s.targetPath), [
    ".obsidian/plugins/better-plugins-manager/data.json",
    ".obsidian/plugins/better-plugins-manager",
    ".obsidian/plugins",
    ".obsidian",
  ]);
  assert.equal(cfgTypes[2].enabled, true);
  assert.equal(cfgTypes[2].scopes[0].pattern, ".json");
  assert.equal(cfgTypes[3].enabled, false, "configSyncOtherDirs must be disabled for paths inside .obsidian");

  // 1c. Root-level file
  const rootTarget = logRuleActions.inspectLogRuleTarget("README.md", { category: "note" });
  const rootTypes = logRuleActions.buildLogRuleTypeOptions(rootTarget);
  assert.deepEqual(Array.from(rootTypes[0].scopes, (s) => s.targetPath), ["README.md"]);
  assert.equal(rootTypes[2].scopes[0].pattern, ".md");
  assert.equal(rootTypes[3].enabled, false, "root file has no parent directories for configDir");

  // 1d. Folder log entry (no concrete file level, extension disabled)
  const dirTarget = logRuleActions.inspectLogRuleTarget("30-笔记/计算机/C语言", { category: "folder" });
  const dirTypes = logRuleActions.buildLogRuleTypeOptions(dirTarget);
  assert.deepEqual(Array.from(dirTypes[0].scopes, (s) => ({ kind: s.kind, targetPath: s.targetPath })), [
    { kind: "folder", targetPath: "30-笔记/计算机/C语言" },
    { kind: "folder", targetPath: "30-笔记/计算机" },
    { kind: "folder", targetPath: "30-笔记" },
  ]);
  assert.equal(dirTypes[2].enabled, false, "folder log has no extension");
  assert.equal(dirTypes[3].enabled, true);

  // 1e. Dotfile without extension (.gitignore)
  const dotTarget = logRuleActions.inspectLogRuleTarget(".obsidian/plugins/demo/.gitignore", { category: "config" });
  assert.equal(dotTarget.extension, null, "leading-dot filename must not be treated as extension");
  assert.equal(logRuleActions.buildLogRuleTypeOptions(dotTarget)[2].enabled, false);

  // 1f. Virtual localStorage paths (_localStorage/ and __fns_ls__/)
  for (const virtPath of ["_localStorage/webviewer-bookmarks", "__fns_ls__/theme.dark"]) {
    const virtTarget = logRuleActions.inspectLogRuleTarget(virtPath, { category: "config", virtualPrefix: "_localStorage/" });
    assert.ok(virtTarget);
    assert.equal(virtTarget.isVirtual, true);
    const virtTypes = logRuleActions.buildLogRuleTypeOptions(virtTarget);
    assert.equal(virtTypes[0].enabled, true, "exclude enabled for virtual item");
    assert.equal(virtTypes[0].scopes[0].kind, "virtual");
    assert.equal(virtTypes[1].enabled, true, "whitelist enabled for virtual item");
    assert.equal(virtTypes[2].enabled, false, "extension disabled for virtual item");
    assert.equal(virtTypes[3].enabled, false, "configDir disabled for virtual item");
  }
});

// =============================================================================
// 2. End-to-end verification through REAL helpers.ts matchers
// =============================================================================

test("2. Generated rules match accurately in real helpers.ts matchers with zero sibling/regex false positives", () => {
  // 2a. Exact file rule with regex metacharacters, spaces, CJK, and dots
  const trickyFiles = [
    "a.md",
    "30-笔记/计算机/C语言/assets/存储（内存）/img (1).png",
    "notes/[draft]+1$foo^bar.md",
    ".obsidian/plugins/better-plugins-manager/data.json",
  ];

  for (const filePath of trickyFiles) {
    const target = logRuleActions.inspectLogRuleTarget(filePath, {
      category: filePath.startsWith(".obsidian/") ? "config" : "note",
    });
    const fileScope = logRuleActions.buildRuleScopeOptions(target, "exclude")[0];
    const plugin = createMatcherPlugin({
      syncExcludeFolders: realHelpers.stringifyRules([{ pattern: fileScope.pattern, caseSensitive: false }]),
    });

    if (filePath.startsWith(".obsidian/")) {
      assert.equal(realHelpers.configIsPathExcluded(filePath, plugin), true, `must exclude exact config ${filePath}`);
      assert.equal(realHelpers.configIsPathExcluded(filePath + ".bak", plugin), false, `must not match .bak sibling`);
      assert.equal(realHelpers.configIsPathExcluded(filePath.replace(".obsidian", "Xobsidian"), plugin), false, `escaped dot must not match wildcard`);
    } else {
      assert.equal(realHelpers.isPathExcluded(filePath, plugin), true, `must exclude exact file ${filePath}`);
      assert.equal(realHelpers.isPathExcluded(filePath + ".bak", plugin), false, `must not match ${filePath}.bak`);
      assert.equal(realHelpers.isPathExcluded("prefix/" + filePath, plugin), false, `must not match nested prefix`);
    }
  }

  // Specific metacharacter non-matches
  const aTarget = logRuleActions.inspectLogRuleTarget("a.md", { category: "note" });
  const aPlugin = createMatcherPlugin({
    syncExcludeFolders: realHelpers.stringifyRules([{ pattern: logRuleActions.buildRuleScopeOptions(aTarget, "exclude")[0].pattern, caseSensitive: false }]),
  });
  assert.equal(realHelpers.isPathExcluded("aXmd", aPlugin), false, "escaped dot in a.md must not match aXmd");
  assert.equal(realHelpers.isPathExcluded("ba.md", aPlugin), false, "a.md must not match ba.md");

  const imgTarget = logRuleActions.inspectLogRuleTarget("30-笔记/计算机/C语言/assets/存储（内存）/img (1).png", { category: "attachment" });
  const imgPlugin = createMatcherPlugin({
    syncExcludeFolders: realHelpers.stringifyRules([{ pattern: logRuleActions.buildRuleScopeOptions(imgTarget, "exclude")[0].pattern, caseSensitive: false }]),
  });
  assert.equal(realHelpers.isPathExcluded("30-笔记/计算机/C语言/assets/存储（内存）/img 1.png", imgPlugin), false, "escaped parens must not match unparenthesized");

  const bracketTarget = logRuleActions.inspectLogRuleTarget("notes/[draft]+1.md", { category: "note" });
  const bracketPlugin = createMatcherPlugin({
    syncExcludeFolders: realHelpers.stringifyRules([{ pattern: logRuleActions.buildRuleScopeOptions(bracketTarget, "exclude")[0].pattern, caseSensitive: false }]),
  });
  assert.equal(realHelpers.isPathExcluded("notes/[draft]+1.md", bracketPlugin), true);
  assert.equal(realHelpers.isPathExcluded("notes/dddd1.md", bracketPlugin), false, "escaped brackets/+ must not act as char class");

  // 2b. Folder scope rule: matches folder + descendants, NEVER sibling prefix (A/B vs A/BC)
  const folderTarget = logRuleActions.inspectLogRuleTarget("A/B/doc.md", { category: "note" });
  const folderScope = logRuleActions.buildRuleScopeOptions(folderTarget, "exclude")[1]; // A/B
  assert.equal(folderScope.targetPath, "A/B");
  const folderPlugin = createMatcherPlugin({
    syncExcludeFolders: realHelpers.stringifyRules([{ pattern: folderScope.pattern, caseSensitive: false }]),
  });
  assert.equal(realHelpers.isFolderSyncPathExcluded("A/B", folderPlugin), true, "folder A/B itself excluded");
  assert.equal(realHelpers.isPathExcluded("A/B/doc.md", folderPlugin), true, "direct child excluded");
  assert.equal(realHelpers.isPathExcluded("A/B/sub/deep/file.png", folderPlugin), true, "deep descendant excluded");
  assert.equal(realHelpers.isFolderSyncPathExcluded("A/BC", folderPlugin), false, "sibling folder A/BC must NOT match A/B");
  assert.equal(realHelpers.isPathExcluded("A/BC/doc.md", folderPlugin), false, "sibling file A/BC/doc.md must NOT match A/B");
  assert.equal(realHelpers.isPathExcluded("X/A/B/doc.md", folderPlugin), false, "unrelated prefix X/A/B must NOT match");

  // Folder with regex special chars + .obsidian sibling boundary
  const cfgDirTarget = logRuleActions.inspectLogRuleTarget(".obsidian/plugins/better-plugins-manager/data.json", { category: "config" });
  const cfgDirScope = logRuleActions.buildRuleScopeOptions(cfgDirTarget, "exclude")[1];
  const cfgDirPlugin = createMatcherPlugin({
    syncExcludeFolders: realHelpers.stringifyRules([{ pattern: cfgDirScope.pattern, caseSensitive: false }]),
  });
  assert.equal(realHelpers.configIsPathExcluded(".obsidian/plugins/better-plugins-manager/data.json", cfgDirPlugin), true);
  assert.equal(realHelpers.configIsPathExcluded(".obsidian/plugins/better-plugins-manager/sub/a.js", cfgDirPlugin), true);
  assert.equal(realHelpers.configIsPathExcluded(".obsidian/plugins/better-plugins-manager-2/data.json", cfgDirPlugin), false);

  // 2c. Whitelist overrides exclusion in both isPathExcluded & configIsPathExcluded
  const wlScope = logRuleActions.buildRuleScopeOptions(cfgDirTarget, "whitelist")[0]; // exact data.json
  const wlPlugin = createMatcherPlugin({
    syncExcludeFolders: realHelpers.stringifyRules([{ pattern: cfgDirScope.pattern, caseSensitive: false }]),
    syncExcludeWhitelist: realHelpers.stringifyRules([{ pattern: wlScope.pattern, caseSensitive: false }]),
  });
  assert.equal(realHelpers.isInWhitelist(".obsidian/plugins/better-plugins-manager/data.json", wlPlugin), true);
  assert.equal(realHelpers.configIsPathExcluded(".obsidian/plugins/better-plugins-manager/data.json", wlPlugin), false, "whitelist overrides folder exclude");
  assert.equal(realHelpers.configIsPathExcluded(".obsidian/plugins/better-plugins-manager/other.json", wlPlugin), true, "non-whitelisted sibling stays excluded");

  for (const file of ["sync.log", "sync.log.1"]) {
    const path = ".obsidian/plugins/fast-note-sync-rev/" + file;
    const explicit = createMatcherPlugin({ syncListMode: "whitelist", syncExcludeWhitelist: path });
    assert.equal(realHelpers.configIsPathExcluded(path, explicit), true);
    assert.equal(realHelpers.configIsPathExcluded(path, createMatcherPlugin()), true);
  }

  // 2d. Extension rule in both isPathExcluded & configIsPathExcluded
  const extTarget = logRuleActions.inspectLogRuleTarget("drawings/sketch.MINK", { category: "attachment" });
  const extScope = logRuleActions.buildRuleScopeOptions(extTarget, "extension")[0];
  assert.equal(extScope.pattern, ".mink");
  const extPlugin = createMatcherPlugin({
    syncExcludeExtensions: realHelpers.stringifyRules([{ pattern: extScope.pattern, caseSensitive: false }]),
  });
  assert.equal(realHelpers.isPathExcluded("drawings/sketch.mink", extPlugin), true);
  assert.equal(realHelpers.isPathExcluded("drawings/sketch.MINK", extPlugin), true);
  assert.equal(realHelpers.isPathExcluded("drawings/sketch.mink.bak", extPlugin), false);
  assert.equal(realHelpers.isPathExcluded("drawings/sketch.mink2", extPlugin), false);
  assert.equal(realHelpers.configIsPathExcluded(".obsidian/plugins/ink/board.mink", extPlugin), true);
  assert.equal(realHelpers.configIsPathExcluded(".obsidian/plugins/ink/board.mink.bak", extPlugin), false);

  // 2e. Custom config dir rule: literal path works in getConfigSyncCustomDirs & isPathInConfigSyncDirs
  const customTarget = logRuleActions.inspectLogRuleTarget("Projects (2026)/[Alpha]/config.json", { category: "other" });
  const customScope = logRuleActions.buildRuleScopeOptions(customTarget, "configDir")[0];
  assert.equal(customScope.pattern, "Projects (2026)/[Alpha]", "configSyncOtherDirs must store literal path without regex escaping");
  const customPlugin = createMatcherPlugin({
    configSyncOtherDirs: realHelpers.stringifyRules([{ pattern: customScope.pattern, caseSensitive: false }]),
  });
  assert.deepEqual(Array.from(realHelpers.getConfigSyncCustomDirs(customPlugin)), ["Projects (2026)/[Alpha]"]);
  assert.equal(realHelpers.isPathInConfigSyncDirs("Projects (2026)/[Alpha]/config.json", customPlugin), true);
  assert.equal(realHelpers.isPathInConfigSyncDirs("Projects (2026)/[Alpha]/sub/a.css", customPlugin), true);
  assert.equal(realHelpers.isPathInConfigSyncDirs("Projects (2026)/[Alpha]2/config.json", customPlugin), false);
});

// =============================================================================
// 3. Deduplication, persistence (fns-sync-rules.json), rollback & failure badge clearing
// =============================================================================

test("3. applyLogRuleToPlugin deduplicates, persists to settings & fns-sync-rules.json, rolls back on error, and clears excluded failure badges", async () => {
  const realLogs = realSyncLogMod.SyncLogManager.getInstance();
  const savedKeys = [];
  let rulesFileJson = "";
  let settingTabRefreshes = 0;
  const triggeredEvents = [];

  const plugin = {
    manifest: { id: "fast-note-sync-rev" },
    getClientName: () => "TestDevice",
    app: {
      vault: { configDir: ".obsidian" },
      workspace: { trigger: (ev) => triggeredEvents.push(ev) },
    },
    localStorageManager: { syncPathPrefix: "_localStorage/" },
    settingTab: { refresh: () => { settingTabRefreshes++; } },
    settings: {
      api: "https://sync.example.com",
      vault: "main",
      syncEnabled: true,
      configSyncEnabled: true,
      binarySyncLimitEnabled: false,
      attachmentSyncLimit: 10,
      noteSyncLimit: 20,
      hashSyncLimitEnabled: false,
      hashSyncLimit: 100,
      pdfSyncEnabled: false,
      concurrencyControlEnabled: false,
      maxConcurrentUploads: 3,
      offlineDeleteSyncEnabled: true,
      manualSyncEnabled: false,
      readonlySyncEnabled: false,
      autoPauseMinimized: false,
      mobileBlurPauseEnabled: false,
      offlineSyncStrategy: "manualMerge",
      configSyncStrategy: "",
      conflictWindowSeconds: 10,
      syncListMode: "blacklist",
      syncUpdateDelay: 0,
      syncExcludeFolders: "",
      syncExcludeExtensions: "",
      syncExcludeWhitelist: "",
      configSyncOtherDirs: "",
    },
    async saveAndReloadServices(key) {
      savedKeys.push(key);
      // Mirror real main.ts writeSyncRulesFile payload generation
      const extRules = realHelpers.parseRules(this.settings.syncExcludeFolders);
      const payload = realSyncRulesFile.buildSyncRulesFilePayload(this.settings, extRules);
      rulesFileJson = JSON.stringify(payload, null, 2);
    },
  };

  realLogs.init(plugin);
  try {
    // Seed 3 unread failures: 2 inside excluded folder + 1 unrelated
    realLogs.addLog("receive", "FileCommitAck", "err1", "error", "30-笔记/assets/存储（内存）/img (1).png", "main");
    realLogs.addLog("send", "NoteCommit", "err2", "error", "30-笔记/assets/存储（内存）/sub/note.md", "main");
    realLogs.addLog("send", "NoteCommit", "err3", "error", "30-笔记/other/keep.md", "main");
    assert.equal(realLogs.getUnreadFailedCount(), 3);

    const target = logRuleActions.inspectLogRuleTarget("30-笔记/assets/存储（内存）/img (1).png", { category: "attachment" });
    const dirScope = logRuleActions.buildRuleScopeOptions(target, "exclude")[1]; // 30-笔记/assets/存储（内存）

    // First add -> persists + roundtrips fns-sync-rules.json + clears 2 matching unread failures
    const res1 = await logRuleActions.applyLogRuleToPlugin(plugin, "exclude", dirScope);
    assert.equal(res1.status, "added");
    assert.equal(res1.settingKey, "syncExcludeFolders");
    assert.equal(res1.resolvedFailures, 2, "must clear failures for all paths under excluded folder");
    assert.equal(realLogs.getUnreadFailedCount(), 1, "unrelated failure must stay unread");
    assert.deepEqual(savedKeys, ["syncExcludeFolders"]);
    assert.equal(settingTabRefreshes, 1);
    assert.ok(triggeredEvents.includes("fns:settings-change"));

    const parsedRulesFile = realSyncRulesFile.parseSyncRulesFileContent(rulesFileJson);
    assert.ok(parsedRulesFile);
    const persistedFolders = realHelpers.parseRules(parsedRulesFile.fields.syncExcludeFolders);
    assert.equal(persistedFolders.length, 1);
    assert.equal(persistedFolders[0].pattern, dirScope.pattern);

    // Second add of identical rule -> duplicate, NO extra save
    const resDup = await logRuleActions.applyLogRuleToPlugin(plugin, "exclude", dirScope);
    assert.equal(resDup.status, "duplicate");
    assert.equal(savedKeys.length, 1, "duplicate rule must not trigger save");

    // Extension deduplication (case- & dot-insensitive) + failure clearing
    realLogs.addLog("send", "FileCommit", "err-ext", "error", "drawings/a.MINK", "main");
    assert.equal(realLogs.getUnreadFailedCount(), 2);
    const extTarget = logRuleActions.inspectLogRuleTarget("drawings/a.MINK", { category: "attachment" });
    const extScope = logRuleActions.buildRuleScopeOptions(extTarget, "extension")[0];
    const extAdded = await logRuleActions.applyLogRuleToPlugin(plugin, "extension", extScope);
    assert.equal(extAdded.status, "added");
    assert.equal(extAdded.resolvedFailures, 1);
    assert.equal(realLogs.getUnreadFailedCount(), 1);
    // Simulate legacy rule without dot ("mink") -> still detected as duplicate
    plugin.settings.syncExcludeExtensions = realHelpers.stringifyRules([{ pattern: "mink", caseSensitive: false }]);
    const extDup = await logRuleActions.applyLogRuleToPlugin(plugin, "extension", extScope);
    assert.equal(extDup.status, "duplicate", ".mink must deduplicate against legacy 'mink'");

    // ConfigDir deduplication (trailing slash insensitive)
    plugin.settings.configSyncOtherDirs = realHelpers.stringifyRules([{ pattern: "30-笔记/custom/", caseSensitive: false }]);
    const customTarget = logRuleActions.inspectLogRuleTarget("30-笔记/custom/a.json", { category: "config" });
    const customScope = logRuleActions.buildRuleScopeOptions(customTarget, "configDir")[0];
    const customDup = await logRuleActions.applyLogRuleToPlugin(plugin, "configDir", customScope);
    assert.equal(customDup.status, "duplicate", "configDir must deduplicate ignoring trailing slash");

    // Save failure rollback
    const beforeWhitelist = plugin.settings.syncExcludeWhitelist;
    plugin.saveAndReloadServices = async () => { throw new Error("EACCES"); };
    const wlScope = logRuleActions.buildRuleScopeOptions(target, "whitelist")[0];
    await assert.rejects(() => logRuleActions.applyLogRuleToPlugin(plugin, "whitelist", wlScope), /EACCES/);
    assert.equal(plugin.settings.syncExcludeWhitelist, beforeWhitelist, "failed save must roll back in-memory setting");
  } finally {
    realLogs.dispose();
  }
});

// =============================================================================
// 4. AddLogRuleModal 2-step flow, concise tags + full <wbr> paths & 5-locale i18n
// =============================================================================

test("4. AddLogRuleModal runs 2-step flow with Exclude first, concise tags + full non-ellipsized paths, and complete 5-locale i18n", async () => {
  // Verify all 5 locales have every new key and English has zero Chinese leak
  let curLocale = "en";
  const langCache = { obsidian: { moment: { locale: () => curLocale } } };
  const loadLang = (id) => {
    if (langCache[id]) return langCache[id];
    const rel = id.startsWith("src/") ? id.slice(4) + ".ts" : id + ".ts";
    return (langCache[id] = loadTs(rel, loadLang));
  };
  const realLang = loadLang("src/i18n/lang");

  const requiredKeys = [
    "ui.log.action_add_rule",
    "ui.log.rule_modal_title",
    "ui.log.rule_step_type",
    "ui.log.rule_step_scope",
    "ui.log.rule_type_exclude",
    "ui.log.rule_type_exclude_desc",
    "ui.log.rule_type_whitelist",
    "ui.log.rule_type_whitelist_desc",
    "ui.log.rule_type_extension",
    "ui.log.rule_type_extension_desc",
    "ui.log.rule_type_config_dir",
    "ui.log.rule_type_config_dir_desc",
    "ui.log.rule_disabled_virtual",
    "ui.log.rule_disabled_no_ext",
    "ui.log.rule_disabled_no_custom_dir",
    "ui.log.rule_scope_file",
    "ui.log.rule_scope_virtual",
    "ui.log.rule_scope_dir",
    "ui.log.rule_scope_parent",
    "ui.log.rule_scope_top",
    "ui.log.rule_scope_ext",
    "ui.log.rule_exists_badge",
    "ui.log.rule_preview_label",
    "ui.log.rule_back",
    "ui.log.rule_confirm",
    "ui.log.rule_added",
    "ui.log.rule_already_exists",
    "ui.log.rule_save_failed",
  ];

  for (const loc of ["en", "zh-cn", "zh-tw", "ja", "ko"]) {
    curLocale = loc;
    for (const key of requiredKeys) {
      const val = realLang.$(key, { ext: ".png", type: "Exclude", target: "A/B" });
      assert.ok(val && val !== key && !val.includes("${"), `${loc} missing or uninterpolated key: ${key}`);
      if (loc === "en") {
        assert.doesNotMatch(val, /[\u4e00-\u9fff]/, `en key ${key} must not leak Chinese: ${val}`);
      }
    }
  }

  // Exercise real AddLogRuleModal DOM generation (Step 1 -> Step 2 -> Confirm)
  curLocale = "zh-cn";
  const notices = [];
  const makeEl = (tag, opts = {}) => {
    const el = {
      tag,
      cls: opts.cls ?? "",
      text: opts.text ?? "",
      attr: { ...(opts.attr || {}) },
      disabled: false,
      children: [],
      listeners: new Map(),
      classes: new Set((opts.cls ?? "").split(/\s+/).filter(Boolean)),
      addClass(c) { for (const k of c.split(/\s+/).filter(Boolean)) this.classes.add(k); },
      setText(t) { this.text = t; },
      setAttribute(k, v) { this.attr[k] = v; },
      appendText(t) { this.children.push({ tag: "#text", text: t, children: [] }); },
      empty() { this.children.length = 0; },
      createEl(childTag, childOpts) {
        const c = makeEl(childTag, childOpts);
        this.children.push(c);
        return c;
      },
      createDiv(childOpts) {
        return this.createEl("div", typeof childOpts === "string" ? { cls: childOpts } : (childOpts || {}));
      },
      createSpan(childOpts) {
        return this.createEl("span", typeof childOpts === "string" ? { cls: childOpts } : (childOpts || {}));
      },
      querySelector(selector) {
        return findAll(this, n => selector.split(".").filter(Boolean).every(c => n.classes?.has(c)))[0];
      },
      focus() { this.focused = true; },
      addEventListener(ev, fn) { this.listeners.set(ev, fn); },
    };
    return el;
  };
  const collectText = (node) => (node.text || "") + (node.children || []).map(collectText).join("");
  const findAll = (node, pred, out = []) => {
    if (pred(node)) out.push(node);
    for (const c of node.children || []) findAll(c, pred, out);
    return out;
  };

  class FakeModal {
    constructor(app) {
      this.app = app;
      this.modalEl = makeEl("div");
      this.titleEl = makeEl("div");
      this.contentEl = makeEl("div");
      this.closed = false;
    }
    open() { this.onOpen(); }
    close() { this.closed = true; this.onClose(); }
    onOpen() {}
    onClose() {}
  }

  const modalMod = loadTs("views/add-log-rule-modal.ts", (id) => {
    switch (id) {
      case "obsidian":
        return { Modal: FakeModal, setIcon: noop, TFolder: FakeTFolder };
      case "../i18n/lang":
        return realLang;
      case "../lib/utils/helpers":
        return { ...realHelpers, dumpError: noop, showSyncNotice: (m, _d, o) => notices.push({ m, o }) };
      case "../lib/settings/log_rule_actions":
        return logRuleActions;
      default:
        throw new Error(`Unexpected require in add-log-rule-modal.ts: ${id}`);
    }
  });

  const plugin = {
    manifest: { id: "fast-note-sync-rev" },
    app: {
      vault: { configDir: ".obsidian", getAbstractFileByPath: () => null },
      workspace: { trigger: noop },
    },
    localStorageManager: { syncPathPrefix: "_localStorage/" },
    settings: {
      api: "https://sync.example.com",
      vault: "main",
      syncExcludeFolders: "",
      syncExcludeWhitelist: "",
      syncExcludeExtensions: "",
      configSyncOtherDirs: "",
    },
    async saveAndReloadServices() {},
  };

  const cfgPath = ".obsidian/plugins/local-font-loader/data.json";
  let selection;
  const openPicker = () => {
    const picker = new modalMod.AddLogRuleModal(plugin, cfgPath, "config", {
      selected: selection, choose: value => { selection = value; },
    });
    picker.open();
    return picker;
  };
  const buttons = m => findAll(m.contentEl, n => n.classes?.has("fns-add-rule-scope-item"));
  const pick = openPicker();
  assert.equal(buttons(pick).length,4);
  assert.equal(findAll(pick.contentEl,n=>n.classes?.has("fns-add-rule-type-card")).length,0);
  buttons(pick)[0].listeners.get("keydown")({key:"ArrowDown", preventDefault:noop});
  assert.equal(buttons(pick)[1].focused, true);
  buttons(pick)[2].listeners.get("click")();
  findAll(pick.contentEl,n=>n.classes?.has("mod-cta"))[0].listeners.get("click")();
  assert.equal(selection.targetPath, ".obsidian/plugins");
  assert.equal(selection.kind, "folder");
  assert.equal(plugin.settings.syncExcludeFolders,"","picking a scope cannot persist a rule");
  const again = openPicker();
  assert.equal(buttons(again)[2].attr["aria-checked"],"true");
  buttons(again)[3].listeners.get("click")();
  again.close();
  assert.equal(selection.targetPath,".obsidian/plugins","cancel keeps previous choice");
  const clear = openPicker();
  findAll(clear.contentEl,n=>n.text === realLang.$("ui.compare.exclude_clear"))[0].listeners.get("click")();
  assert.equal(selection, undefined);
  assert.equal(plugin.settings.syncExcludeFolders,"");

  const deepPath = "30-笔记/计算机/C语言/assets/存储（内存）/img (1).png";
  const modal = new modalMod.AddLogRuleModal(plugin, deepPath, "attachment");
  modal.open();

  // Step 1: Exclude MUST be first card
  const typeCards = findAll(modal.contentEl, (n) => n.classes?.has("fns-add-rule-type-card"));
  assert.equal(typeCards.length, 4);
  assert.match(collectText(typeCards[0]), /排除/);

  // Click Exclude -> transitions to Step 2
  typeCards[0].listeners.get("click")();

  const scopeButtons = findAll(modal.contentEl, (n) => n.classes?.has("fns-add-rule-scope-item"));
  assert.equal(scopeButtons.length, 6, "file + 5 ancestor directories");

  // Verify concise tags + complete paths + <wbr> soft breaks for narrow mobile screens
  const tags = scopeButtons.map((b) => collectText(findAll(b, (n) => n.classes?.has("fns-add-rule-scope-tag"))[0]));
  assert.deepEqual(tags, ["仅此文件", "所在目录", "上级目录", "上级目录", "上级目录", "顶级目录"]);

  const fullPathNode = findAll(scopeButtons[0], (n) => n.classes?.has("fns-add-rule-scope-path"))[0];
  assert.equal(collectText(fullPathNode), deepPath, "scope path must render 100% of deep path with zero truncation");
  assert.equal(findAll(fullPathNode, (n) => n.tag === "wbr").length, 5, "must insert <wbr> after every '/' for mobile wrapping");

  // Select Level 2 ("30-笔记/计算机/C语言/assets") and click CTA confirm
  scopeButtons[2].listeners.get("click")();
  const ctaBtn = findAll(modal.contentEl, (n) => n.classes?.has("mod-cta"))[0];
  assert.ok(ctaBtn);
  ctaBtn.listeners.get("click")();
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(modal.closed, true, "modal closes after rule is added");
  const savedRules = realHelpers.parseRules(plugin.settings.syncExcludeFolders);
  assert.equal(savedRules.length, 1);
  assert.equal(savedRules[0].pattern, "30-笔记/计算机/C语言/assets(?:/|$)");
  assert.ok(notices.some((n) => n.o?.tone === "success" && n.m.includes("30-笔记/计算机/C语言/assets")));
});
