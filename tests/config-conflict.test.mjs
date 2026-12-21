import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const noop = () => {};

function loadManager() {
  const calls = { notices: [], logs: [], modified: [], reloads: [], releases: [] };
  const disk = new Map();
  const dirs = new Set([".obsidian", ".obsidian/plugins", ".obsidian/plugins/fast-note-sync"]);
  const conflictPaths = new Set();
  const metadata = new Map();
  const virtual = new Map();
  const stubs = {
    obsidian: {
      normalizePath: s => String(s).replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, ""),
    },
    "../../i18n/lang": { $: (key, params) => params ? `${key}:${JSON.stringify(params)}` : key },
    "../utils/helpers": {
      conflictBackupStem: path => path.replace(/\.md$/, "").replace(/[/\\]/g, "_") + "_" + hash(path),
      conflictScope: plugin => Number(plugin.localStorageManager.getMetadata("conflictScopeTime")) || 0,
      dump: noop,
      dumpError: noop,
      getPluginDir: () => ".obsidian/plugins/fast-note-sync",
      hashContent: hash,
      showSyncNotice: (...args) => { calls.notices.push(args); return { setMessage: noop, hide: noop }; },
    },
    "./sync_log_manager": {
      SyncLogManager: {
        getInstance: () => ({
          addLog: (...args) => calls.logs.push(args),
          resolveFailures: (...args) => calls.logs.push(["resolved", ...args]),
        }),
      },
    },
    "./operator_config": {
      configModify: async (...args) => {
        calls.modified.push(args);
        return true;
      },
      configReload: async (...args) => { calls.reloads.push(args); },
      releaseIgnoredConfigFileDelayed: (...args) => { calls.releases.push(args); },
    },
  };

  function hash(content) {
    let h = 0;
    for (let i = 0; i < content.length; i++) {
      h = ((h << 5) - h + content.charCodeAt(i)) | 0;
    }
    return String(h);
  }

  const adapter = {
    exists: async p => dirs.has(p) || disk.has(p),
    read: async p => {
      if (!disk.has(p)) throw new Error("ENOENT: " + p);
      return disk.get(p);
    },
    write: async (p, content) => {
      disk.set(p, content);
    },
    remove: async p => {
      disk.delete(p);
    },
    mkdir: async p => {
      dirs.add(p);
    },
    list: async dir => {
      const files = [...disk.keys()].filter(p => p.startsWith(dir + "/") && !p.slice(dir.length + 1).includes("/"));
      return { files, folders: [] };
    },
    rmdir: async dir => {
      dirs.delete(dir);
    },
  };

  let badgeUpdates = 0;
  const plugin = {
    unloaded: false,
    manifest: { id: "fast-note-sync" },
    settings: {
      configSyncEnabled: true,
      readonlySyncEnabled: false,
      vault: "vault-a",
    },
    app: {
      vault: { configDir: ".obsidian", adapter },
      loadLocalStorage: key => metadata.get(key) ?? null,
      saveLocalStorage: (key, value) => {
        if (value === null || value === undefined) metadata.delete(key);
        else metadata.set(key, value);
      },
    },
    localStorageManager: {
      syncPathPrefix: "_localStorage/",
      getMetadata: key => metadata.get(key) ?? 0,
      getConflictedConfigPaths: () => new Set(conflictPaths),
      setConflictedConfigPaths: paths => {
        conflictPaths.clear();
        for (const p of paths) conflictPaths.add(p);
      },
      pathToKey: path => path.startsWith("_localStorage/") ? path.slice("_localStorage/".length) : null,
      getItemValue: key => virtual.has(key) ? virtual.get(key) : null,
      handleReceivedUpdate: async (path, content) => {
        const key = path.slice("_localStorage/".length);
        virtual.set(key, content);
        return true;
      },
      savePending: noop,
    },
    syncState: {
      direction: null,
      newConflictedPathsThisRound: new Set(),
    },
    statusBarManager: {
      updateConflictBadge: () => { badgeUpdates++; },
    },
    smartSync: {
      resetPathRetry: noop,
    },
    lockManager: {
      withLock: async (_key, task) => task(),
    },
    websocket: {
      isAuth: true,
      isConnected: () => true,
    },
    configHashManager: {
      isReady: () => true,
      removeFileHash: noop,
      setFileHash: noop,
      confirm: noop,
      getPathHash: () => null,
    },
    configManager: {
      updateFileState: noop,
      removeFileState: noop,
    },
    lastSyncMtime: new Map(),
    lastSyncPathDeleted: new Set(),
    pendingConfigModifies: new Map(),
    pendingConfigDeleteAcks: new Set(),
    ignoredConfigFiles: new Set(),
    addIgnoredConfigFile(p) { this.ignoredConfigFiles.add(p); },
    removeIgnoredConfigFile(p) { this.ignoredConfigFiles.delete(p); },
  };

  const source = fs.readFileSync(new URL("../src/lib/sync/config_conflict_manager.ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, {
    exports,
    require: id => stubs[id] ?? {},
    window: { setTimeout: () => 0, clearTimeout: noop },
    console,
    TextEncoder,
    Uint8Array,
    Promise,
    Date,
    Map,
    Set,
    JSON,
    Error,
  });

  const manager = new exports.ConfigConflictManager(plugin);
  return {
    manager,
    plugin,
    disk,
    conflictPaths,
    metadata,
    virtual,
    calls,
    hash,
    getBadgeUpdates: () => badgeUpdates,
    exports,
  };
}

test("ConfigConflictManager records, persists, restores and drops config conflicts", async () => {
  const env = loadManager();
  const { manager, plugin, disk, calls, hash } = env;
  await plugin.app.vault.adapter.write(".obsidian/app.json", '{"theme":"light"}');

  const isNew = await manager.recordConflict({
    path: ".obsidian/app.json",
    localContent: '{"theme":"light"}',
    remoteContent: '{"theme":"dark"}',
    remoteHash: hash('{"theme":"dark"}'),
    remoteMtime: 200,
    remoteCtime: 100,
  });
  assert.equal(isNew, true);
  assert.equal(manager.getCount(), 1);
  assert.equal(manager.has(".obsidian/app.json"), true);
  assert.equal(plugin.syncState.newConflictedPathsThisRound.has(".obsidian/app.json"), true);
  assert.equal(calls.notices.length, 1);
  assert.ok(plugin.localStorageManager.getConflictedConfigPaths().has(".obsidian/app.json"));
  assert.ok([...disk.keys()].some(k => k.endsWith(".json") && k.includes("conflict-configs")));

  // Same snapshot update is a no-op and does not duplicate the notice.
  const again = await manager.recordConflict({
    path: ".obsidian/app.json",
    localContent: '{"theme":"light"}',
    remoteContent: '{"theme":"dark"}',
    remoteHash: hash('{"theme":"dark"}'),
    remoteMtime: 200,
    remoteCtime: 100,
  });
  assert.equal(again, false);
  assert.equal(calls.notices.length, 1);

  // Remote update refreshes snapshot without re-notifying.
  const remoteUpdated = await manager.recordConflict({
    path: ".obsidian/app.json",
    localContent: '{"theme":"light"}',
    remoteContent: '{"theme":"sepia"}',
    remoteHash: hash('{"theme":"sepia"}'),
    remoteMtime: 300,
  });
  assert.equal(remoteUpdated, false);
  assert.equal(manager.getLoaded(".obsidian/app.json").remoteContent, '{"theme":"sepia"}');
  assert.equal(calls.notices.length, 1);

  const restored = new env.exports.ConfigConflictManager(plugin);
  await restored.initialize();
  assert.equal(restored.getCount(), 1);
  assert.equal(restored.getLoaded(".obsidian/app.json").remoteContent, '{"theme":"sepia"}');

  await manager.drop(".obsidian/app.json", true);
  assert.equal(manager.getCount(), 0);
  assert.equal(plugin.localStorageManager.getConflictedConfigPaths().size, 0);
  assert.ok(calls.logs.some(args => args[3] === "success"));
});

test("ConfigConflictManager resolves content upload and waits for ACK before dropping", async () => {
  const env = loadManager();
  const { manager, plugin, calls, hash } = env;
  plugin.app.vault.adapter.write(".obsidian/app.json", '{"theme":"light"}');
  await manager.recordConflict({
    path: ".obsidian/app.json",
    localContent: '{"theme":"light"}',
    remoteContent: '{"theme":"dark"}',
    remoteHash: hash('{"theme":"dark"}'),
  });

  assert.equal(manager.isBlocked(".obsidian/app.json"), true);
  const final = '{"theme":"solarized"}';
  const outcome = await manager.resolve(".obsidian/app.json", final);
  assert.equal(outcome, "sent");
  assert.equal(calls.modified.length, 1);
  assert.equal(calls.modified[0][0], ".obsidian/app.json");
  assert.equal(calls.modified[0][3], undefined);
  assert.equal(await plugin.app.vault.adapter.read(".obsidian/app.json"), final);
  assert.equal(manager.getCount(), 1, "conflict stays pinned until server ACK");

  manager.handleModifyAck(".obsidian/app.json", "wrong-hash");
  assert.equal(manager.getCount(), 1);
  manager.handleModifyAck(".obsidian/app.json", hash(final));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(manager.getCount(), 0);
  assert.equal(manager.isBlocked(".obsidian/app.json"), false);
});

test("ConfigConflictManager applies remote content and accepts remote deletes", async () => {
  const env = loadManager();
  const { manager, plugin, calls, hash, disk } = env;
  const path = ".obsidian/appearance.json";
  await plugin.app.vault.adapter.write(path, '{"theme":"light"}');
  await manager.recordConflict({
    path,
    localContent: '{"theme":"light"}',
    remoteContent: '{"theme":"dark"}',
    remoteHash: hash('{"theme":"dark"}'),
    remoteMtime: 250,
  });

  const outcome = await manager.resolve(path, '{"theme":"dark"}');
  assert.equal(outcome, "sent");
  assert.equal(calls.modified.length, 0, "taking remote must not upload");
  assert.equal(calls.reloads.length, 1);
  assert.equal(await plugin.app.vault.adapter.read(path), '{"theme":"dark"}');
  assert.equal(manager.getCount(), 0);

  const deletedPath = ".obsidian/plugins/demo/data.json";
  await plugin.app.vault.adapter.write(deletedPath, '{"x":1}');
  await manager.recordConflict({
    path: deletedPath,
    localContent: '{"x":1}',
    remoteContent: "",
    remoteHash: "",
    remoteDeleted: true,
    reason: "delete",
  });
  assert.equal(manager.getLoaded(deletedPath).remoteDeleted, true);
  const deleteOutcome = await manager.resolve(deletedPath, "", "acceptRemoteDelete");
  assert.equal(deleteOutcome, "sent");
  assert.equal(disk.has(deletedPath), false);
  assert.equal(manager.getCount(), 0);

  await plugin.app.vault.adapter.write(".obsidian/app.json", '{"a":1}');
  await manager.recordConflict({
    path: ".obsidian/app.json",
    localContent: '{"a":1}',
    remoteContent: '{"a":2}',
    remoteHash: hash('{"a":2}'),
  });
  manager.clearAll();
  assert.equal(manager.getCount(), 0);
  assert.equal(plugin.localStorageManager.getConflictedConfigPaths().size, 0);
  await new Promise(resolve => setImmediate(resolve));
});

test("ConfigConflictManager handles virtual localStorage config conflicts", async () => {
  const env = loadManager();
  const { manager, plugin, calls, hash } = env;
  const path = "_localStorage/theme";
  env.virtual.set("theme", "light");
  await manager.recordConflict({
    path,
    localContent: "light",
    remoteContent: "dark",
    remoteHash: hash("dark"),
    reason: "localStorage",
  });
  assert.equal(manager.has(path), true);

  const outcome = await manager.resolve(path, "custom-theme");
  assert.equal(outcome, "sent");
  assert.equal(env.virtual.get("theme"), "custom-theme");
  assert.equal(calls.modified[0][0], path);
  assert.equal(calls.modified[0][3], "custom-theme");
  manager.handleModifyAck(path, hash("custom-theme"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(manager.getCount(), 0);

  // Selecting the remote value applies it locally without uploading.
  env.virtual.set("theme", "local-2");
  await manager.recordConflict({
    path,
    localContent: "local-2",
    remoteContent: "remote-2",
    remoteHash: hash("remote-2"),
    reason: "localStorage",
  });
  const remoteOutcome = await manager.resolve(path, "remote-2");
  assert.equal(remoteOutcome, "sent");
  assert.equal(env.virtual.get("theme"), "remote-2");
  assert.equal(calls.modified.length, 1);
  assert.equal(manager.getCount(), 0);
});
