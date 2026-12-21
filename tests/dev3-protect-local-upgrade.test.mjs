// Run with: node tests/dev3-protect-local-upgrade.test.mjs
// Verifies Deviation 3 fixes:
// 1. Legacy 3.2.x upgraded ConfigHashManager baseline migration & protection under protectLocal()
// 2. Pre-download attachment conflict protection & convergence in receiveFileSyncUpdate()
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const noop = () => {};

class TFile {
  constructor(path, content = "", mtime = 100) {
    this.path = path;
    this.name = path.split("/").pop();
    this.extension = this.name.includes(".") ? this.name.split(".").pop() : "";
    this.content = content;
    const byteLength = typeof content === "string" ? Buffer.byteLength(content) : content.byteLength;
    this.stat = { mtime, ctime: mtime, size: byteLength };
  }
}

function createLoader() {
  const notices = [];
  const logs = [];
  const stubs = {
    obsidian: {
      TFile,
      TAbstractFile: class {},
      normalizePath: s => String(s).replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, ""),
      Platform: { isMobile: false },
    },
    "../../i18n/lang": { $: (key, params) => params ? `${key}:${JSON.stringify(params)}` : key },
    "../helpers_obsidian_bypass": { dump: noop, dumpError: noop },
    "./sync_log_manager": {
      SyncLogManager: {
        getInstance: () => ({
          addLog: (...args) => logs.push(args),
          addOrUpdateLog: (...args) => logs.push(args),
        }),
      },
    },
    "../storage/file_cloud_preview": { FileCloudPreview: { isRestrictedType: () => false } },
    "../api/http_api_service": { HttpApiService: class {} },
    "./download_window": {
      DownloadWindow: class {},
      PrivateChunks: class {},
      cacheLife: 0,
      cacheName: () => "",
      resumeDirectory: () => "",
    },
  };

  function loadTs(relPath) {
    const exports = {};
    const source = fs.readFileSync(new URL("../src/lib/" + relPath + ".ts", import.meta.url), "utf8");
    const compiled = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    vm.runInNewContext(compiled, {
      exports,
      require: id => stubs[id] ?? {},
      window: { setTimeout, clearTimeout, clearInterval },
      console,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      ArrayBuffer,
      Buffer,
      performance,
    });
    return exports;
  }

  const realHelpers = loadTs("utils/helpers");
  const helpers = {
    ...realHelpers,
    dump: noop,
    dumpError: noop,
    showSyncNotice: (...args) => {
      notices.push(args);
      return { setMessage: noop, hide: noop };
    },
    isPathInConfigSyncDirs: () => true,
    configIsPathExcluded: () => false,
    isPathExcluded: () => false,
    isInWhitelist: () => false,
    isSyncRulesFilePath: () => false,
    isSyncRulesAncestor: () => false,
    checkAndNotifyCaseConflict: () => false,
    isLargeBinarySyncRisk: () => false,
    describeBinarySyncLimit: () => "20MB",
    logMemorySnapshot: noop,
    getPluginDir: () => ".obsidian/plugins/fast-note-sync",
    ensureParentFolder: async () => {},
    vaultDelete: async () => {},
    readFileSnapshot: async (app, path, options = {}) => {
      const stat = await app.vault.adapter.stat(path);
      if (!stat) return null;
      const text = await app.vault.adapter.read(path);
      return {
        hash: realHelpers.hashContent(text),
        size: Buffer.byteLength(text),
        mtime: stat.mtime,
        ctime: stat.ctime ?? stat.mtime,
        ...(options.includeContent ? { text } : {}),
      };
    },
    hashFileWithSize: async (app, path) => {
      const stat = await app.vault.adapter.stat(path);
      if (!stat) return { hash: "0", size: 0 };
      const buf = await app.vault.adapter.readBinary(path);
      const bytes = new Uint8Array(buf);
      const text = new TextDecoder().decode(bytes);
      return { hash: realHelpers.hashContent(text), size: bytes.byteLength };
    },
    hashFileAsync: async (app, path) => (await helpers.hashFileWithSize(app, path)).hash,
  };

  stubs["../utils/helpers"] = helpers;
  stubs["../sync/operator_config"] = { configAllPaths: async () => [] };

  const configHashMod = loadTs("storage/config_hash_manager");
  const operatorConfigMod = loadTs("sync/operator_config");
  const operatorFileMod = loadTs("sync/operator_file");

  return {
    helpers,
    notices,
    logs,
    ConfigHashManager: configHashMod.ConfigHashManager,
    operatorConfig: operatorConfigMod,
    operatorFile: operatorFileMod,
  };
}

function createConfigEnv(env, opts = {}) {
  const disk = new Map();
  const localStore = new Map();
  const virtualStore = new Map();
  const metadata = new Map([["lastConfigSyncTime", opts.lastConfigSyncTime ?? 0]]);
  const persistedPending = new Map(opts.persistedPending ?? []);
  const receipts = [];
  const retries = [];
  let completed = 0;

  for (const [p, entry] of Object.entries(opts.diskFiles ?? {})) {
    disk.set(p, {
      content: entry.content,
      mtime: entry.mtime ?? 100,
      ctime: entry.ctime ?? 100,
      size: entry.size ?? Buffer.byteLength(entry.content),
    });
  }
  for (const [k, v] of Object.entries(opts.virtualItems ?? {})) {
    virtualStore.set(k, v);
  }
  for (const [k, v] of Object.entries(opts.localStorage ?? {})) {
    localStore.set(k, v);
  }

  const mirrorFiles = new Map(Object.entries(opts.mirrorFiles ?? {}));

  const adapter = {
    exists: async p => p === ".obsidian" || disk.has(p) || mirrorFiles.has(p),
    stat: async p => {
      const item = disk.get(p);
      return item ? { mtime: item.mtime, ctime: item.ctime, size: item.size } : null;
    },
    read: async p => {
      if (disk.has(p)) return disk.get(p).content;
      if (mirrorFiles.has(p)) return mirrorFiles.get(p);
      throw new Error("ENOENT: " + p);
    },
    write: async (p, content, stat) => {
      if (p.endsWith("configHashMap.json")) {
        mirrorFiles.set(p, content);
        return;
      }
      const mtime = stat?.mtime || 200;
      disk.set(p, {
        content,
        mtime,
        ctime: stat?.ctime || mtime,
        size: Buffer.byteLength(content),
      });
    },
    remove: async p => {
      disk.delete(p);
    },
    mkdir: async () => {},
  };

  const plugin = {
    unloaded: false,
    isSyncing: false,
    settings: {
      api: "https://sync.example.test",
      apiToken: "secret-token-value",
      vault: "main-vault",
      syncEnabled: true,
      configSyncEnabled: true,
      readonlySyncEnabled: false,
    },
    manifest: { id: "fast-note-sync" },
    app: {
      vault: {
        configDir: ".obsidian",
        getName: () => "LocalVault",
        adapter,
      },
      loadLocalStorage: key => localStore.get(key) ?? null,
      saveLocalStorage: (key, value) => {
        if (value === null || value === undefined) localStore.delete(key);
        else localStore.set(key, value);
      },
    },
    localStorageManager: {
      syncPathPrefix: "_localStorage/",
      getMetadata: k => metadata.get(k) ?? 0,
      setMetadata: (k, v) => metadata.set(k, v),
      getKeys: () => [...virtualStore.keys(), "theme"],
      pathToKey: path => path.startsWith("_localStorage/") ? path.slice("_localStorage/".length) : null,
      getItemValue: key => virtualStore.has(key) ? virtualStore.get(key) : null,
      getStorageConfigs: async () => [...virtualStore.entries()].map(([k, v]) => ({
        path: `_localStorage/${k}`,
        contentHash: env.helpers.hashContent(v),
      })),
      handleReceivedUpdate: async (path, content) => {
        const key = path.slice("_localStorage/".length);
        const prev = virtualStore.get(key);
        if (prev === content) return false;
        virtualStore.set(key, content);
        return true;
      },
      loadPending: field => field === "pendingConfigModifies" ? new Map(persistedPending) : new Map(),
      savePending: (field, map) => {
        if (field === "pendingConfigModifies") {
          persistedPending.clear();
          for (const [k, v] of map) persistedPending.set(k, v);
        }
      },
    },
    ignoredConfigFiles: new Set(),
    addIgnoredConfigFile(p) { this.ignoredConfigFiles.add(p); },
    removeIgnoredConfigFile(p) { this.ignoredConfigFiles.delete(p); },
    pendingConfigModifies: new Map(),
    pendingConfigDeleteAcks: new Set(),
    lastSyncMtime: new Map(),
    lastSyncPathDeleted: new Set(),
    concurrencyLimiter: { releaseSlot: noop },
    configSyncTasks: { failed: 0, completed: 0, needModify: 0, needSyncMtime: 0, needDelete: 0 },
    syncState: {
      direction: null,
      activeSyncContext: "ctx-1",
      appliedConfig: { modify: 0, delete: 0, upload: 0 },
      pendingConfigComparisons: new Map(),
      pendingConfigPushPaths: new Set(),
      pendingConfigPushPageIndex: new Map(),
    },
    websocket: {
      ws: { readyState: 1 },
      confirmApplied: r => receipts.push(r),
    },
    smartSync: {
      protectLocal: () => true,
      retryTransfer: (path, isConfig) => retries.push({ path, isConfig }),
    },
    recordSyncCompleted: () => { completed++; },
  };

  plugin.configHashManager = new env.ConfigHashManager(plugin);
  return {
    plugin,
    disk,
    localStore,
    virtualStore,
    metadata,
    persistedPending,
    receipts,
    retries,
    getCompleted: () => completed,
  };
}

test("legacy 3.2.x upgraded configHashMap receives SettingSyncModify (disk + virtual) and SettingSyncDelete cleanly under protectLocal()", async () => {
  const env = createLoader();
  const { hashContent } = env.helpers;
  const appOld = '{"vimMode":false}';
  const appNew = '{"vimMode":true}';
  const delOld = '{"hotkeys":[]}';
  const virtualOld = "light";
  const virtualNew = "dark";

  const legacyPayload = JSON.stringify({
    schema: 2,
    entries: {
      ".obsidian/app.json": { hash: hashContent(appOld), mtime: 100, size: Buffer.byteLength(appOld) },
      ".obsidian/hotkeys.json": { hash: hashContent(delOld), mtime: 100, size: Buffer.byteLength(delOld) },
      "_localStorage/theme": { hash: hashContent(virtualOld), mtime: 0, size: 0 },
    },
  });

  const ctx = createConfigEnv(env, {
    lastConfigSyncTime: 1700000000000,
    localStorage: { "fns-configHashMap": legacyPayload },
    diskFiles: {
      ".obsidian/app.json": { content: appOld, mtime: 100 },
      ".obsidian/hotkeys.json": { content: delOld, mtime: 100 },
    },
    virtualItems: { theme: virtualOld },
  });

  await ctx.plugin.configHashManager.initialize();

  // Conservative invariant: omitConfirmedConfig() via wasConfirmed() stays false for legacy entries,
  // while hasConfirmedBaseline() recognizes the persisted synced baseline for the current peer.
  assert.equal(ctx.plugin.configHashManager.wasConfirmed(".obsidian/app.json", hashContent(appOld)), false);
  assert.equal(ctx.plugin.configHashManager.hasConfirmedBaseline(".obsidian/app.json", hashContent(appOld)), true);
  assert.equal(ctx.plugin.configHashManager.hasConfirmedBaseline("_localStorage/theme", hashContent(virtualOld)), true);

  // Migrated storage stamps confirmationTracked and never leaks raw apiToken.
  const migratedRaw = ctx.localStore.get("fns-configHashMap");
  assert.ok(migratedRaw);
  assert.equal(migratedRaw.includes(ctx.plugin.settings.apiToken), false);
  assert.equal(JSON.parse(migratedRaw).confirmationTracked, true);

  // Switching peer invalidates legacy baseline just like confirmedBy.
  const prevVault = ctx.plugin.settings.vault;
  ctx.plugin.settings.vault = "other-vault";
  assert.equal(ctx.plugin.configHashManager.hasConfirmedBaseline(".obsidian/app.json", hashContent(appOld)), false);
  ctx.plugin.settings.vault = prevVault;

  // 1) Remote SettingSyncModify on unchanged disk config applies cleanly.
  await env.operatorConfig.receiveConfigSyncModify({
    path: ".obsidian/app.json",
    content: appNew,
    contentHash: hashContent(appNew),
    mtime: 200,
    ctime: 100,
    receipt: "r-app",
    context: "ctx-1",
  }, ctx.plugin);

  assert.equal(ctx.disk.get(".obsidian/app.json")?.content, appNew);
  assert.equal(ctx.plugin.configHashManager.wasConfirmed(".obsidian/app.json", hashContent(appNew)), true);
  assert.equal(ctx.plugin.configSyncTasks.failed, 0);
  assert.deepEqual(ctx.retries, []);
  assert.deepEqual(ctx.receipts, ["r-app"]);
  assert.equal(env.notices.length, 0);

  // 2) Remote SettingSyncModify on unchanged virtual localStorage key applies cleanly.
  await env.operatorConfig.receiveConfigSyncModify({
    path: "_localStorage/theme",
    content: virtualNew,
    contentHash: hashContent(virtualNew),
    mtime: 210,
    ctime: 100,
    context: "ctx-1",
  }, ctx.plugin);

  assert.equal(ctx.virtualStore.get("theme"), virtualNew);
  assert.equal(ctx.plugin.configHashManager.wasConfirmed("_localStorage/theme", hashContent(virtualNew)), true);
  assert.equal(ctx.plugin.configSyncTasks.failed, 0);
  assert.deepEqual(ctx.retries, []);
  assert.equal(env.notices.length, 0);

  // 3) Remote SettingSyncDelete on unchanged disk config deletes cleanly.
  await env.operatorConfig.receiveConfigSyncDelete({
    path: ".obsidian/hotkeys.json",
    context: "ctx-1",
  }, ctx.plugin);

  assert.equal(ctx.disk.has(".obsidian/hotkeys.json"), false);
  assert.equal(ctx.plugin.configHashManager.getPathHash(".obsidian/hotkeys.json"), null);
  assert.equal(ctx.plugin.configSyncTasks.failed, 0);
  assert.deepEqual(ctx.retries, []);
  assert.equal(env.notices.length, 0);

  // 4) Mobile mirror restore path (localStorage cleared, legacy configHashMap.json restored with lastConfigSyncTime > 0)
  const mirrorCtx = createConfigEnv(env, {
    lastConfigSyncTime: 1700000000000,
    mirrorFiles: { ".obsidian/plugins/fast-note-sync/configHashMap.json": legacyPayload },
    diskFiles: { ".obsidian/app.json": { content: appOld, mtime: 100 } },
  });
  await mirrorCtx.plugin.configHashManager.initialize();
  assert.equal(mirrorCtx.plugin.configHashManager.hasConfirmedBaseline(".obsidian/app.json", hashContent(appOld)), true);
  assert.equal(mirrorCtx.plugin.configHashManager.wasConfirmed(".obsidian/app.json", hashContent(appOld)), false);

  env.operatorConfig.cleanupConfigReloadTimer();
});

test("truly modified offline config (even with same mtime and size) is STILL protected under protectLocal()", async () => {
  const env = createLoader();
  const { hashContent } = env.helpers;
  const baseApp = '{"a":1}';
  const editedApp = '{"a":2}'; // same length (7 bytes) and same mtime!
  const remoteApp = '{"a":9}';
  const baseDel = '{"x":1}';
  const editedDel = '{"x":2}'; // same length and same mtime!

  const legacyPayload = JSON.stringify({
    schema: 2,
    entries: {
      ".obsidian/app.json": { hash: hashContent(baseApp), mtime: 100, size: Buffer.byteLength(baseApp) },
      ".obsidian/del.json": { hash: hashContent(baseDel), mtime: 100, size: Buffer.byteLength(baseDel) },
      "_localStorage/theme": { hash: hashContent("light"), mtime: 0, size: 0 },
    },
  });

  const ctx = createConfigEnv(env, {
    lastConfigSyncTime: 1700000000000,
    localStorage: { "fns-configHashMap": legacyPayload },
    diskFiles: {
      ".obsidian/app.json": { content: editedApp, mtime: 100 },
      ".obsidian/del.json": { content: editedDel, mtime: 100 },
    },
    virtualItems: { theme: "sepia" }, // modified offline from "light"
  });

  await ctx.plugin.configHashManager.initialize();

  await env.operatorConfig.receiveConfigSyncModify({
    path: ".obsidian/app.json",
    content: remoteApp,
    contentHash: hashContent(remoteApp),
    mtime: 200,
    ctime: 100,
    context: "ctx-1",
  }, ctx.plugin);

  assert.equal(ctx.disk.get(".obsidian/app.json")?.content, editedApp);
  assert.equal(ctx.plugin.configSyncTasks.failed, 1);
  assert.equal(env.notices.length, 1);

  await env.operatorConfig.receiveConfigSyncDelete({
    path: ".obsidian/del.json",
    context: "ctx-1",
  }, ctx.plugin);

  assert.equal(ctx.disk.get(".obsidian/del.json")?.content, editedDel);
  assert.equal(ctx.plugin.configSyncTasks.failed, 2);

  await env.operatorConfig.receiveConfigSyncModify({
    path: "_localStorage/theme",
    content: "dark",
    contentHash: hashContent("dark"),
    mtime: 200,
    ctime: 100,
    context: "ctx-1",
  }, ctx.plugin);

  assert.equal(ctx.virtualStore.get("theme"), "sepia");
  assert.equal(ctx.plugin.configSyncTasks.failed, 3);
  assert.deepEqual(
    ctx.retries.map(r => r.path),
    [".obsidian/app.json", ".obsidian/del.json", "_localStorage/theme"],
  );

  env.operatorConfig.cleanupConfigReloadTimer();
});

test("unconfirmed configs (lastConfigSyncTime === 0, bulkSetFromScanned, or persisted pendingConfigModifies) remain strictly protected", async () => {
  const env = createLoader();
  const { hashContent } = env.helpers;
  const contentA = '{"v":1}';
  const contentRemote = '{"v":2}';

  // Case A: lastConfigSyncTime === 0 -> never promoted to legacy baseline, stays protected even after reload with lastConfigSyncTime > 0
  const unSyncedPayload = JSON.stringify({
    schema: 2,
    entries: {
      ".obsidian/app.json": { hash: hashContent(contentA), mtime: 100, size: Buffer.byteLength(contentA) },
    },
  });
  const ctxA = createConfigEnv(env, {
    lastConfigSyncTime: 0,
    localStorage: { "fns-configHashMap": unSyncedPayload },
    diskFiles: { ".obsidian/app.json": { content: contentA, mtime: 100 } },
  });
  await ctxA.plugin.configHashManager.initialize();
  assert.equal(ctxA.plugin.configHashManager.hasConfirmedBaseline(".obsidian/app.json", hashContent(contentA)), false);

  // Even after restart when lastConfigSyncTime becomes > 0, confirmationTracked:true prevents false promotion.
  ctxA.metadata.set("lastConfigSyncTime", 1700000000000);
  const reloadedA = new env.ConfigHashManager(ctxA.plugin);
  await reloadedA.initialize();
  ctxA.plugin.configHashManager = reloadedA;
  assert.equal(reloadedA.hasConfirmedBaseline(".obsidian/app.json", hashContent(contentA)), false);

  await env.operatorConfig.receiveConfigSyncModify({
    path: ".obsidian/app.json",
    content: contentRemote,
    contentHash: hashContent(contentRemote),
    mtime: 200,
    ctime: 100,
    context: "ctx-1",
  }, ctxA.plugin);
  assert.equal(ctxA.disk.get(".obsidian/app.json")?.content, contentA);
  assert.equal(ctxA.plugin.configSyncTasks.failed, 1);

  await env.operatorConfig.receiveConfigSyncDelete({
    path: ".obsidian/app.json",
    context: "ctx-1",
  }, ctxA.plugin);
  assert.equal(ctxA.disk.get(".obsidian/app.json")?.content, contentA);
  assert.equal(ctxA.plugin.configSyncTasks.failed, 2);

  // Case B: bulkSetFromScanned adds a fresh local config or updates an existing legacy entry -> unconfirmed & protected
  const ctxB = createConfigEnv(env, {
    lastConfigSyncTime: 1700000000000,
    localStorage: { "fns-configHashMap": unSyncedPayload },
    diskFiles: {
      ".obsidian/app.json": { content: '{"v":99}', mtime: 150 },
      ".obsidian/local-only.json": { content: '{"local":true}', mtime: 150 },
    },
  });
  await ctxB.plugin.configHashManager.initialize();
  assert.equal(ctxB.plugin.configHashManager.hasConfirmedBaseline(".obsidian/app.json", hashContent(contentA)), true);

  ctxB.plugin.configHashManager.bulkSetFromScanned(new Map([
    [".obsidian/app.json", { hash: hashContent('{"v":99}'), mtime: 150, size: 8 }],
    [".obsidian/local-only.json", { hash: hashContent('{"local":true}'), mtime: 150, size: 14 }],
  ]));
  assert.equal(ctxB.plugin.configHashManager.hasConfirmedBaseline(".obsidian/app.json", hashContent('{"v":99}')), false);
  assert.equal(ctxB.plugin.configHashManager.hasConfirmedBaseline(".obsidian/local-only.json", hashContent('{"local":true}')), false);

  await env.operatorConfig.receiveConfigSyncModify({
    path: ".obsidian/local-only.json",
    content: '{"local":false}',
    contentHash: hashContent('{"local":false}'),
    mtime: 200,
    ctime: 100,
    context: "ctx-1",
  }, ctxB.plugin);
  assert.equal(ctxB.disk.get(".obsidian/local-only.json")?.content, '{"local":true}');
  assert.equal(ctxB.plugin.configSyncTasks.failed, 1);

  await env.operatorConfig.receiveConfigSyncDelete({
    path: ".obsidian/app.json",
    context: "ctx-1",
  }, ctxB.plugin);
  assert.equal(ctxB.disk.get(".obsidian/app.json")?.content, '{"v":99}');
  assert.equal(ctxB.plugin.configSyncTasks.failed, 2);

  // Case C: legacy entry that has a persisted pendingConfigModifies entry is NOT promoted
  const ctxC = createConfigEnv(env, {
    lastConfigSyncTime: 1700000000000,
    localStorage: { "fns-configHashMap": unSyncedPayload },
    persistedPending: [[".obsidian/app.json", hashContent(contentA)]],
    diskFiles: { ".obsidian/app.json": { content: contentA, mtime: 100 } },
  });
  await ctxC.plugin.configHashManager.initialize();
  assert.equal(ctxC.plugin.configHashManager.hasConfirmedBaseline(".obsidian/app.json", hashContent(contentA)), false);

  // Case D: fresh buildConfigHashMap() when localStorage/mirror are absent (even with lastConfigSyncTime > 0)
  // stays strictly unconfirmed both immediately and after restart.
  const ctxD = createConfigEnv(env, {
    lastConfigSyncTime: 1700000000000,
    virtualItems: { theme: "local-theme" },
  });
  await ctxD.plugin.configHashManager.initialize();
  assert.equal(ctxD.plugin.configHashManager.hasConfirmedBaseline("_localStorage/theme", hashContent("local-theme")), false);
  const reloadedD = new env.ConfigHashManager(ctxD.plugin);
  await reloadedD.initialize();
  assert.equal(reloadedD.hasConfirmedBaseline("_localStorage/theme", hashContent("local-theme")), false);

  env.operatorConfig.cleanupConfigReloadTimer();
});

function createFileEnv(env, files = [], opts = {}) {
  const fileMap = new Map(files.map(f => [f.path, f]));
  const hashes = new Map(Object.entries(opts.baseHashes ?? {}));
  const sent = [];
  const retries = [];
  const receipts = [];
  const releasedSlots = [];
  let completed = 0;

  const adapter = {
    exists: async p => fileMap.has(p),
    stat: async p => {
      const f = fileMap.get(p);
      return f ? { mtime: f.stat.mtime, ctime: f.stat.ctime, size: f.stat.size } : null;
    },
    readBinary: async p => {
      const f = fileMap.get(p);
      if (!f) throw new Error("ENOENT: " + p);
      const buf = typeof f.content === "string" ? Buffer.from(f.content) : Buffer.from(f.content);
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };

  const plugin = {
    unloaded: false,
    settings: {
      syncEnabled: true,
      vault: "main-vault",
      cloudPreviewEnabled: false,
      cloudPreviewTypeRestricted: false,
    },
    app: {
      vault: {
        getFileByPath: p => fileMap.get(p) ?? null,
        adapter,
      },
    },
    fileHashManager: {
      getPathHash: p => hashes.get(p)?.hash ?? null,
      setFileHash: (p, hash, mtime, size) => hashes.set(p, { hash, mtime, size }),
      removeFileHash: p => hashes.delete(p),
      requiresVerification: () => false,
    },
    pendingFileDeleteAcks: new Set(),
    pendingUploadHashes: new Map(opts.pendingUploadHashes ?? []),
    lastSyncMtime: new Map(),
    fileDownloadSessions: new Map(),
    totalFilesToDownload: 0,
    fileSyncTasks: { failed: 0 },
    syncState: {
      direction: opts.direction ?? null,
      activeSyncContext: "ctx-file-1",
      pendingFileSendSnapshots: new Map(opts.pendingFileSendSnapshots ?? []),
    },
    localStorageManager: {
      savePending: noop,
    },
    progressTracker: {
      touchActivity: noop,
    },
    concurrencyLimiter: {
      waitForDownload: async () => true,
      releaseSlot: key => releasedSlots.push(key),
    },
    websocket: {
      ws: { readyState: 1 },
      isConnected: () => true,
      SendMessage: async (action, data) => {
        sent.push({ action, data });
        return true;
      },
      confirmApplied: r => receipts.push(r),
    },
    smartSync: {
      protectLocal: () => opts.protectLocal ?? true,
      retryTransfer: path => retries.push(path),
      checkpointDownloads: noop,
    },
    recordSyncCompleted: () => { completed++; },
  };

  return {
    plugin,
    hashes,
    sent,
    retries,
    receipts,
    releasedSlots,
    getCompleted: () => completed,
  };
}

test("receiveFileSyncUpdate protects local diverged attachment BEFORE sending any FileChunkDownload", async () => {
  const env = createLoader();
  const { hashContent } = env.helpers;

  // Subcase 1: local file content diverged from recorded base hash
  {
    const localFile = new TFile("assets/photo.bin", "local-modified-bytes", 150);
    const ctx = createFileEnv(env, [localFile], {
      baseHashes: { "assets/photo.bin": { hash: hashContent("original-synced-bytes"), mtime: 100, size: 21 } },
    });

    await env.operatorFile.receiveFileSyncUpdate({
      path: "assets/photo.bin",
      pathHash: hashContent("assets/photo.bin"),
      contentHash: hashContent("remote-new-bytes"),
      size: 16 * 1024 * 1024,
      mtime: 300,
      ctime: 100,
      context: "ctx-file-1",
    }, ctx.plugin);

    assert.equal(ctx.sent.length, 0, "must not send FileChunkDownload when local diverged");
    assert.equal(ctx.plugin.fileDownloadSessions.size, 0);
    assert.equal(ctx.plugin.totalFilesToDownload, 0);
    assert.equal(ctx.plugin.fileSyncTasks.failed, 1);
    assert.deepEqual(ctx.retries, ["assets/photo.bin"]);
    assert.deepEqual(ctx.releasedSlots, ["download_assets/photo.bin"]);
    assert.equal(ctx.getCompleted(), 1);
  }

  // Subcase 2: local file exists on disk with no prior base hash (base === null)
  {
    const localFile = new TFile("assets/untracked.bin", "unique-local-file", 150);
    const ctx = createFileEnv(env, [localFile]);

    await env.operatorFile.receiveFileSyncUpdate({
      path: "assets/untracked.bin",
      pathHash: hashContent("assets/untracked.bin"),
      contentHash: hashContent("remote-different-file"),
      size: 4096,
      mtime: 300,
      ctime: 100,
      context: "ctx-file-1",
    }, ctx.plugin);

    assert.equal(ctx.sent.length, 0);
    assert.equal(ctx.plugin.fileDownloadSessions.size, 0);
    assert.equal(ctx.plugin.fileSyncTasks.failed, 1);
    assert.deepEqual(ctx.retries, ["assets/untracked.bin"]);
    assert.equal(ctx.getCompleted(), 1);
  }

  // Subcase 3: local file matches base hash, but has pendingUploadHashes
  {
    const localFile = new TFile("assets/pending.bin", "same-as-base", 150);
    const ctx = createFileEnv(env, [localFile], {
      baseHashes: { "assets/pending.bin": { hash: hashContent("same-as-base"), mtime: 150, size: 12 } },
      pendingUploadHashes: [["assets/pending.bin", hashContent("pending-upload")]],
    });

    await env.operatorFile.receiveFileSyncUpdate({
      path: "assets/pending.bin",
      pathHash: hashContent("assets/pending.bin"),
      contentHash: hashContent("remote-other"),
      size: 4096,
      mtime: 300,
      ctime: 100,
      context: "ctx-file-1",
    }, ctx.plugin);

    assert.equal(ctx.sent.length, 0);
    assert.equal(ctx.plugin.fileSyncTasks.failed, 1);
    assert.deepEqual(ctx.retries, ["assets/pending.bin"]);
    assert.equal(ctx.getCompleted(), 1);
  }
});

test("receiveFileSyncUpdate converges cleanly without downloading chunks when local already matches data.contentHash", async () => {
  const env = createLoader();
  const { hashContent } = env.helpers;
  const bytes = "identical-attachment-payload";
  const localFile = new TFile("assets/same.bin", bytes, 12345);
  const ctx = createFileEnv(env, [localFile], {
    // Even if base hash is missing and pendingUploadHashes still holds the path, matching bytes converge cleanly.
    pendingUploadHashes: [["assets/same.bin", hashContent(bytes)]],
    pendingFileSendSnapshots: [["assets/same.bin", { hash: hashContent(bytes), mtime: 12345, size: bytes.length }]],
  });

  await env.operatorFile.receiveFileSyncUpdate({
    path: "assets/same.bin",
    pathHash: hashContent("assets/same.bin"),
    contentHash: hashContent(bytes),
    size: Buffer.byteLength(bytes),
    mtime: 99999,
    ctime: 100,
    receipt: "rcpt-same",
    context: "ctx-file-1",
  }, ctx.plugin);

  assert.equal(ctx.sent.length, 0, "must not send FileChunkDownload when local already matches remote");
  assert.equal(ctx.plugin.fileDownloadSessions.size, 0);
  assert.equal(ctx.plugin.totalFilesToDownload, 0);
  assert.equal(ctx.plugin.fileSyncTasks.failed, 0);
  assert.deepEqual(ctx.retries, []);
  assert.deepEqual(ctx.receipts, ["rcpt-same"]);
  assert.deepEqual(ctx.releasedSlots, ["download_assets/same.bin"]);
  assert.equal(ctx.getCompleted(), 1);
  assert.equal(ctx.plugin.pendingUploadHashes.has("assets/same.bin"), false);
  assert.equal(ctx.plugin.syncState.pendingFileSendSnapshots.has("assets/same.bin"), false);
  // Stored mtime matches disk mtime so next scan gets an immediate cache hit.
  assert.deepEqual(ctx.hashes.get("assets/same.bin"), {
    hash: hashContent(bytes),
    mtime: 12345,
    size: Buffer.byteLength(bytes),
  });
});

test("receiveFileSyncUpdate downloads normally when local matches base hash (unchanged) or during one-way pull", async () => {
  const env = createLoader();
  const { hashContent } = env.helpers;

  // Unchanged local file matching base -> proceeds to FileChunkDownload
  {
    const localFile = new TFile("assets/clean.bin", "old-synced-bytes", 100);
    const ctx = createFileEnv(env, [localFile], {
      baseHashes: { "assets/clean.bin": { hash: hashContent("old-synced-bytes"), mtime: 100, size: 16 } },
    });

    await env.operatorFile.receiveFileSyncUpdate({
      path: "assets/clean.bin",
      pathHash: hashContent("assets/clean.bin"),
      contentHash: hashContent("new-remote-bytes"),
      size: 16,
      mtime: 200,
      ctime: 100,
      context: "ctx-file-1",
    }, ctx.plugin);

    assert.equal(ctx.sent.length, 1);
    assert.equal(ctx.sent[0].action, "FileChunkDownload");
    assert.equal(ctx.plugin.fileSyncTasks.failed, 0);
    env.operatorFile.resetFileDownloadSessions(ctx.plugin, false);
  }

  // One-way pull bypasses protectLocal pre-download guard
  {
    const localFile = new TFile("assets/pull.bin", "local-edit", 100);
    const ctx = createFileEnv(env, [localFile], {
      direction: "pull",
      protectLocal: true,
    });

    await env.operatorFile.receiveFileSyncUpdate({
      path: "assets/pull.bin",
      pathHash: hashContent("assets/pull.bin"),
      contentHash: hashContent("remote-overwrite"),
      size: 16,
      mtime: 200,
      ctime: 100,
      context: "ctx-file-1",
    }, ctx.plugin);

    assert.equal(ctx.sent.length, 1);
    assert.equal(ctx.sent[0].action, "FileChunkDownload");
    env.operatorFile.resetFileDownloadSessions(ctx.plugin, false);
  }
});

test("config conflicts are routed to ConfigConflictManager instead of retry loops", async () => {
  const env = createLoader();
  const { hashContent } = env.helpers;
  const baseApp = '{"a":1}';
  const localApp = '{"a":2}';
  const remoteApp = '{"a":9}';
  const baseDel = '{"x":1}';
  const localDel = '{"x":2}';

  const legacyPayload = JSON.stringify({
    schema: 2,
    entries: {
      ".obsidian/app.json": { hash: hashContent(baseApp), mtime: 100, size: Buffer.byteLength(baseApp) },
      ".obsidian/del.json": { hash: hashContent(baseDel), mtime: 100, size: Buffer.byteLength(baseDel) },
      "_localStorage/theme": { hash: hashContent("light"), mtime: 0, size: 0 },
    },
  });
  const ctx = createConfigEnv(env, {
    lastConfigSyncTime: 1700000000000,
    localStorage: { "fns-configHashMap": legacyPayload },
    diskFiles: {
      ".obsidian/app.json": { content: localApp, mtime: 100 },
      ".obsidian/del.json": { content: localDel, mtime: 100 },
    },
    virtualItems: { theme: "sepia" },
  });
  await ctx.plugin.configHashManager.initialize();

  const records = new Map();
  const dropped = [];
  ctx.plugin.configConflictManager = {
    has: path => records.has(path),
    getLoaded: path => records.get(path) ?? null,
    recordConflict: async input => {
      const isNew = !records.has(input.path);
      records.set(input.path, input);
      return isNew;
    },
    drop: async path => { dropped.push(path); records.delete(path); },
  };

  await env.operatorConfig.receiveConfigSyncModify({
    path: ".obsidian/app.json",
    content: remoteApp,
    contentHash: hashContent(remoteApp),
    mtime: 200,
    ctime: 100,
    receipt: "r-app",
    context: "ctx-1",
  }, ctx.plugin);
  assert.equal(ctx.disk.get(".obsidian/app.json")?.content, localApp);
  assert.equal(records.get(".obsidian/app.json")?.localContent, localApp);
  assert.equal(records.get(".obsidian/app.json")?.remoteContent, remoteApp);
  assert.equal(ctx.plugin.configSyncTasks.failed, 0);
  assert.deepEqual(ctx.retries, []);

  await env.operatorConfig.receiveConfigSyncModify({
    path: "_localStorage/theme",
    content: "dark",
    contentHash: hashContent("dark"),
    mtime: 200,
    ctime: 100,
    context: "ctx-1",
  }, ctx.plugin);
  assert.equal(ctx.virtualStore.get("theme"), "sepia");
  assert.equal(records.get("_localStorage/theme")?.localContent, "sepia");
  assert.equal(ctx.plugin.configSyncTasks.failed, 0);
  assert.deepEqual(ctx.retries, []);

  await env.operatorConfig.receiveConfigSyncDelete({
    path: ".obsidian/del.json",
    context: "ctx-1",
  }, ctx.plugin);
  assert.equal(ctx.disk.get(".obsidian/del.json")?.content, localDel);
  assert.equal(records.get(".obsidian/del.json")?.remoteDeleted, true);
  assert.equal(ctx.plugin.configSyncTasks.failed, 0);
  assert.deepEqual(ctx.retries, []);

  // A later remote update that matches local converges and drops the conflict.
  await env.operatorConfig.receiveConfigSyncModify({
    path: ".obsidian/app.json",
    content: localApp,
    contentHash: hashContent(localApp),
    mtime: 300,
    ctime: 100,
    receipt: "r-converge",
    context: "ctx-1",
  }, ctx.plugin);
  assert.deepEqual(dropped, [".obsidian/app.json"]);
  assert.equal(ctx.plugin.configHashManager.getPathHash(".obsidian/app.json"), hashContent(localApp));
  assert.deepEqual(ctx.receipts.includes("r-converge"), true);

  // Upload requests are skipped while a config conflict is unresolved.
  const beforeUploads = records.size;
  await env.operatorConfig.receiveConfigUpload({ path: "_localStorage/theme", pageIndex: 0 }, ctx.plugin);
  assert.equal(records.size, beforeUploads);
  assert.equal(ctx.virtualStore.get("theme"), "sepia");

  env.operatorConfig.cleanupConfigReloadTimer();
});
