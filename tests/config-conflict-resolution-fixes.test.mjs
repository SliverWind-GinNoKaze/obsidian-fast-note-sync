import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const noop = () => {};

function compileTs(relPath, sandbox) {
  const source = fs.readFileSync(new URL(relPath, import.meta.url), "utf8");
  const out = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(out, {
    exports,
    module: { exports },
    console,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    DataView,
    Promise,
    Date,
    Map,
    Set,
    WeakMap,
    WeakSet,
    JSON,
    Error,
    Math,
    Number,
    String,
    Object,
    Array,
    RegExp,
    crypto: globalThis.crypto,
    window: { setTimeout, clearTimeout },
    ...sandbox,
  });
  return exports;
}

const helpers = compileTs("../src/lib/utils/helpers.ts", {
  require: () => ({}),
});

test("ConfigConflictManager matches vNext UTF-16 SettingCommitAck wireHash on non-ASCII configs and defers configReload", async () => {
  const disk = new Map();
  const dirs = new Set([".obsidian", ".obsidian/plugins", ".obsidian/plugins/fast-note-sync"]);
  const order = [];
  const conflictPaths = new Set();
  const removedHashes = [];
  const metadata = new Map();

  const stubs = {
    obsidian: {
      normalizePath: s => String(s).replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, ""),
    },
    "../../i18n/lang": { $: k => k },
    "../utils/helpers": {
      conflictBackupStem: p => p.replace(/\.md$/, "").replace(/[/\\]/g, "_") + "_" + helpers.hashContent(p),
      conflictScope: () => 0,
      dump: noop,
      dumpError: noop,
      getPluginDir: () => ".obsidian/plugins/fast-note-sync",
      isPathInConfigSyncDirs: p => p.startsWith(".obsidian/"),
      hashContent: helpers.hashContent,
      hashArrayBuffer: helpers.hashArrayBuffer,
      fullContentDigest: helpers.fullContentDigest,
      isSyncRulesFilePath: () => false,
      showSyncNotice: () => ({ setMessage: noop, hide: noop }),
    },
    "./sync_log_manager": {
      SyncLogManager: {
        getInstance: () => ({ addLog: noop, resolveFailures: noop }),
      },
    },
    "./operator_config": {
      configModify: async (path, _plugin, _enter, _content, guard, resolveMeta) => {
        order.push(["configModify", path, resolveMeta]);
        assert.equal(guard(disk.get(path)), true);
        return true;
      },
      configReload: async (path) => {
        order.push(["configReload", path]);
      },
      releaseIgnoredConfigFileDelayed: noop,
    },
  };

  const adapter = {
    exists: async p => dirs.has(p) || disk.has(p),
    read: async p => disk.get(p),
    write: async (p, c) => { disk.set(p, c); },
    remove: async p => { disk.delete(p); },
    mkdir: async p => { dirs.add(p); },
    list: async () => ({ files: [], folders: [] }),
    rmdir: async p => { dirs.delete(p); },
  };

  const plugin = {
    unloaded: false,
    settings: { configSyncEnabled: true, readonlySyncEnabled: false, vault: "v", api: "https://a", apiToken: "t" },
    app: { vault: { configDir: ".obsidian", adapter } },
    localStorageManager: {
      syncPathPrefix: "_localStorage/",
      getMetadata: k => metadata.get(k) ?? 0,
      getConflictedConfigPaths: () => new Set(conflictPaths),
      setConflictedConfigPaths: s => { conflictPaths.clear(); for (const x of s) conflictPaths.add(x); },
      savePending: noop,
    },
    syncState: { direction: null, newConflictedPathsThisRound: new Set() },
    statusBarManager: { updateConflictBadge: noop },
    smartSync: { resetPathRetry: noop },
    lockManager: { withLock: async (_k, fn) => fn() },
    websocket: { isAuth: true, isConnected: () => true, ws: { readyState: 1 } },
    configHashManager: {
      isReady: () => true,
      removeFileHash: p => removedHashes.push(p),
      setFileHash: noop,
      confirm: noop,
    },
    configManager: { updateFileState: noop, removeFileState: noop },
    lastSyncMtime: new Map(),
    lastSyncPathDeleted: new Set(),
    pendingConfigModifies: new Map(),
    pendingConfigDeleteAcks: new Set(),
    ignoredConfigFiles: new Set(),
    addIgnoredConfigFile(p) { this.ignoredConfigFiles.add(p); },
    removeIgnoredConfigFile(p) { this.ignoredConfigFiles.delete(p); },
  };

  const { ConfigConflictManager } = compileTs("../src/lib/sync/config_conflict_manager.ts", {
    require: id => stubs[id] ?? {},
  });
  const manager = new ConfigConflictManager(plugin);
  plugin.configConflictManager = manager;

  const path = ".obsidian/plugins/demo/nested/data.json";
  const local = '{"标题":"本地配置"}';
  const remote = '{"标题":"远端配置"}';
  const merged = '{"标题":"合并后的中文配置"}';
  const remoteRev = "sha256:" + "a".repeat(64);
  disk.set(path, local);

  await manager.recordConflict({
    path,
    localContent: local,
    remoteContent: remote,
    remoteHash: helpers.hashContent(remote),
    remoteRevision: remoteRev,
    remoteMtime: 1000,
  });
  const displayed = manager.getLoaded(path);
  assert.equal(displayed.remoteRevision, remoteRev);

  // Metadata-only refresh (e.g. clientName/remoteMtime updated with identical content) must not falsely lock displayed dialog.
  await manager.recordConflict({
    path,
    localContent: local,
    remoteContent: remote,
    remoteHash: helpers.hashContent(remote),
    remoteRevision: remoteRev,
    remoteMtime: 1200,
    remoteClientName: "Desktop",
  });

  const outcome = await manager.resolve(path, merged, "content", displayed);
  assert.equal(outcome, "sent");
  // Baseline hash must NOT be wiped prematurely before ACK.
  assert.deepEqual(removedHashes, []);
  // configModify must run BEFORE configReload, and receive remoteRevision in resolveMeta.
  assert.equal(order[0][0], "configModify");
  assert.equal(order[0][2]?.remoteRevision, remoteRev);
  assert.equal(order[1][0], "configReload");

  // vNext SettingCommitAck sends UTF-16 hashContent(merged), which differs from UTF-8 hashArrayBuffer(merged)!
  const utf16Hash = helpers.hashContent(merged);
  const utf8Hash = await helpers.hashArrayBuffer(new TextEncoder().encode(merged).buffer);
  assert.notEqual(utf16Hash, utf8Hash);

  manager.handleModifyAck(path, utf16Hash);
  await new Promise(r => setImmediate(r));
  assert.equal(manager.has(path), false, "non-ASCII config conflict must clear on UTF-16 SettingCommitAck");
  assert.equal(manager.isResolving(path), false);
});

test("ConfigConflictManager creates nested parent dirs recursively when adopting remote on missing path", async () => {
  const disk = new Map();
  const dirs = new Set([".obsidian"]);
  const stubs = {
    obsidian: { normalizePath: s => String(s).replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "") },
    "../../i18n/lang": { $: k => k },
    "../utils/helpers": {
      conflictBackupStem: p => p.replace(/[/\\]/g, "_") + "_" + helpers.hashContent(p),
      conflictScope: () => 0,
      dump: noop,
      dumpError: noop,
      getPluginDir: () => ".obsidian/plugins/fast-note-sync",
      isPathInConfigSyncDirs: p => p.startsWith(".obsidian/"),
      hashContent: helpers.hashContent,
      hashArrayBuffer: helpers.hashArrayBuffer,
      fullContentDigest: helpers.fullContentDigest,
      isSyncRulesFilePath: () => false,
      showSyncNotice: () => ({ setMessage: noop, hide: noop }),
    },
    "./sync_log_manager": { SyncLogManager: { getInstance: () => ({ addLog: noop, resolveFailures: noop }) } },
    "./operator_config": { configModify: async () => true, configReload: async () => {}, releaseIgnoredConfigFileDelayed: noop },
  };
  const adapter = {
    exists: async p => dirs.has(p) || disk.has(p),
    read: async p => disk.get(p),
    write: async (p, c) => {
      const parent = p.slice(0, p.lastIndexOf("/"));
      if (parent && !dirs.has(parent)) throw new Error("ENOENT parent missing: " + parent);
      disk.set(p, c);
    },
    remove: async p => { disk.delete(p); },
    mkdir: async p => {
      const parent = p.slice(0, p.lastIndexOf("/"));
      if (parent && !dirs.has(parent)) throw new Error("ENOENT mkdir non-recursive: " + parent);
      dirs.add(p);
    },
    list: async () => ({ files: [], folders: [] }),
    rmdir: async p => { dirs.delete(p); },
  };
  const plugin = {
    unloaded: false,
    settings: { configSyncEnabled: true, readonlySyncEnabled: false, vault: "v", api: "https://a", apiToken: "t" },
    app: { vault: { configDir: ".obsidian", adapter } },
    localStorageManager: {
      syncPathPrefix: "_localStorage/",
      getMetadata: () => 0,
      getConflictedConfigPaths: () => new Set(),
      setConflictedConfigPaths: noop,
      savePending: noop,
    },
    syncState: { direction: null, newConflictedPathsThisRound: new Set() },
    statusBarManager: { updateConflictBadge: noop },
    smartSync: { resetPathRetry: noop },
    lockManager: { withLock: async (_k, fn) => fn() },
    websocket: { isAuth: true, isConnected: () => true, ws: { readyState: 1 } },
    configHashManager: { isReady: () => true, removeFileHash: noop, setFileHash: noop, confirm: noop },
    configManager: { updateFileState: noop, removeFileState: noop },
    lastSyncMtime: new Map(),
    lastSyncPathDeleted: new Set(),
    pendingConfigModifies: new Map(),
    pendingConfigDeleteAcks: new Set(),
    ignoredConfigFiles: new Set(),
    addIgnoredConfigFile(p) { this.ignoredConfigFiles.add(p); },
    removeIgnoredConfigFile(p) { this.ignoredConfigFiles.delete(p); },
  };

  const { ConfigConflictManager } = compileTs("../src/lib/sync/config_conflict_manager.ts", {
    require: id => stubs[id] ?? {},
  });
  const manager = new ConfigConflictManager(plugin);
  plugin.configConflictManager = manager;

  // Ensure plugin dir exists for writing conflict backup
  dirs.add(".obsidian/plugins");
  dirs.add(".obsidian/plugins/fast-note-sync");

  const nestedPath = ".obsidian/plugins/new-plugin/deep/sub/settings.json";
  await manager.recordConflict({ path: nestedPath, localContent: "old", remoteContent: '{"ok":true}' });
  const shown = await manager.refreshLocalSnapshot(nestedPath);
  const outcome = await manager.resolve(nestedPath, '{"ok":true}', "content", shown);
  assert.equal(outcome, "sent");
  assert.equal(disk.get(nestedPath), '{"ok":true}');
});

test("readFileSnapshot preserves UTF-8 BOM matching adapter.read", async () => {
  const bomText = "\uFEFF{\"中文\":1}";
  const rawBytes = new TextEncoder().encode(bomText);
  const app = {
    vault: {
      adapter: {
        stat: async () => ({ type: "file", mtime: 1000, ctime: 900, size: rawBytes.byteLength }),
        readBinary: async () => rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength),
      },
    },
  };
  const snap = await helpers.readFileSnapshot(app, ".obsidian/app.json", { includeContent: true });
  assert.equal(snap.text, bomText);
});

test("operator_config avoids false non-ASCII conflict when baseline is UTF-16 and uses remoteRevision on vNext SettingCommit", async () => {
  const sent = [];
  const recordedConflicts = [];
  const path = ".obsidian/plugins/cn-plugin/data.json";
  const initial = '{"名称":"旧中文配置"}';
  const incoming = '{"名称":"新中文配置"}';
  const disk = new Map([[path, initial]]);
  const statMap = new Map([[path, { type: "file", mtime: 1000, ctime: 900, size: new TextEncoder().encode(initial).byteLength }]]);
  const hashes = new Map([[path, { hash: helpers.hashContent(initial), confirmed: true }]]);
  const vnext = compileTs("../src/lib/sync/vnext_protocol.ts", { require: () => ({}) });

  const opConfig = compileTs("../src/lib/sync/operator_config.ts", {
    require: (id) => {
      if (id === "obsidian") return { normalizePath: s => String(s).replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "") };
      if (id === "../../i18n/lang") return { $: k => k };
      if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: noop, resolveFailures: noop }) } };
      if (id === "./vnext_protocol") return vnext;
      if (id === "../utils/helpers") {
        return {
          ...helpers,
          dump: noop,
          dumpError: noop,
          configIsPathExcluded: () => false,
          isPathInConfigSyncDirs: p => p.startsWith(".obsidian/"),
          isInWhitelist: () => false,
          isSyncRulesFilePath: () => false,
          isSyncRulesAncestor: () => false,
          showSyncNotice: noop,
          checkAndNotifyCaseConflict: () => false,
          notifySyncFailureOnce: noop,
          generateClientOpId: () => "op-test-1",
        };
      }
      return {};
    },
  });

  const adapter = {
    exists: async p => p === ".obsidian" || p === ".obsidian/plugins" || p === ".obsidian/plugins/cn-plugin" || disk.has(p),
    mkdir: async () => {},
    stat: async p => statMap.get(p) ?? null,
    read: async p => disk.get(p),
    readBinary: async p => {
      const bytes = new TextEncoder().encode(disk.get(p));
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
    write: async (p, c, opts) => {
      disk.set(p, c);
      statMap.set(p, { type: "file", mtime: opts?.mtime || 2000, ctime: opts?.ctime || 900, size: new TextEncoder().encode(c).byteLength });
    },
  };

  const plugin = {
    unloaded: false,
    settings: {
      configSyncEnabled: true,
      readonlySyncEnabled: false,
      manualSyncEnabled: false,
      offlineSyncStrategy: "manualMerge",
      configSyncStrategy: "",
      vault: "v1",
      api: "https://a",
      apiToken: "t",
    },
    app: {
      vault: { configDir: ".obsidian", adapter },
      loadLocalStorage: () => null,
      saveLocalStorage: noop,
    },
    localStorageManager: {
      syncPathPrefix: "_localStorage/",
      getMetadata: () => 0,
      savePending: noop,
    },
    syncState: {
      direction: null,
      activeSyncContext: null,
      pendingConfigPushPaths: new Set(),
      pendingConfigPushPageIndex: new Map(),
      pendingConfigComparisons: new Set(),
      pendingSampledConfigChanges: new Map(),
      serverSupportsClientOpId: true,
      serverSupportsResourceHeads: true,
      serverCommitProtocol: { enabled: true, version: 1, note: true, resource: true, requireNoteCommit: false, requireResourceCommit: false, tombstoneRevision: true },
    },
    configHashManager: {
      isReady: () => true,
      getPathHash: p => hashes.get(p)?.hash ?? null,
      getConfirmedHash: p => hashes.get(p)?.confirmed ? hashes.get(p).hash : null,
      hasConfirmedBaseline: (p, h) => hashes.get(p)?.confirmed && hashes.get(p).hash === h,
      setFileHash: (p, h) => hashes.set(p, { hash: h, confirmed: false }),
      confirm: (p, h) => hashes.set(p, { hash: h, confirmed: true }),
      removeFileHash: p => hashes.delete(p),
    },
    configConflictManager: {
      has: () => false,
      isBlocked: () => false,
      isResolving: () => false,
      getLoaded: () => null,
      recordConflict: async rec => { recordedConflicts.push(rec); return true; },
      handleModifyAck: noop,
      cancelResolution: noop,
    },
    concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: noop },
    websocket: {
      ws: { readyState: 1 },
      isAuth: true,
      isConnected: () => true,
      confirmApplied: noop,
      SendMessage: async (action, payload) => { sent.push({ action, payload }); return true; },
    },
    configSyncTasks: { failed: 0 },
    lastSyncMtime: new Map(),
    pendingConfigModifies: new Map(),
    pendingConfigDeleteAcks: new Set(),
    ignoredConfigFiles: new Set(),
    addIgnoredConfigFile(p) { this.ignoredConfigFiles.add(p); },
    removeIgnoredConfigFile(p) { this.ignoredConfigFiles.delete(p); },
    recordSyncCompleted: noop,
  };

  // 1. Receiving remote update for an untouched non-ASCII config whose baseline is UTF-16 must apply cleanly (zero false conflict!)
  const rev2 = "sha256:" + "b".repeat(64);
  await opConfig.receiveConfigSyncModify({
    path,
    content: incoming,
    contentHash: helpers.hashContent(incoming),
    mtime: 2000,
    ctime: 900,
    revision: rev2,
  }, plugin);
  assert.equal(recordedConflicts.length, 0, "untouched non-ASCII config with UTF-16 baseline must NOT false-conflict");
  assert.equal(disk.get(path), incoming);

  // 2. Manual conflict resolution passes remoteRevision as baseHash to SettingCommit even when cache/hash is absent!
  vnext.deleteCachedRevision(plugin, "setting", path);
  hashes.clear();
  const rev3 = "sha256:" + "c".repeat(64);
  const ok = await opConfig.configModify(
    path,
    plugin,
    false,
    undefined,
    (content) => content === incoming,
    { remoteRevision: rev3, remoteHash: helpers.hashContent("remote"), remoteContent: "remote", remoteDeleted: false }
  );
  assert.equal(ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, "SettingCommit");
  assert.equal(sent[0].payload.baseHash, rev3, "must send authoritative remoteRevision instead of absent");
  assert.equal(sent[0].payload.contentHash, helpers.hashContent(incoming));
});
