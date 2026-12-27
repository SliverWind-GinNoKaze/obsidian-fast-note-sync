import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const noop = () => {};

// Exercise the actual upload hashing path, including the 10 MiB threshold.
const helpers = {};
vm.runInNewContext(ts.transpileModule(
  fs.readFileSync(new URL("../src/lib/utils/helpers.ts", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
).outputText, { exports: helpers, require: () => ({}), window: { setTimeout }, TextEncoder, crypto:globalThis.crypto });

function loadManager() {
  const calls = { notices: [], logs: [], modified: [], reloads: [], releases: [] };
  const timers = new Map(), summaries = [];
  let sequence = 0;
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
      isPathInConfigSyncDirs: path => path.startsWith(".obsidian/") || path.startsWith("_localStorage/"),
      hashContent: hash,
      hashArrayBuffer: helpers.hashArrayBuffer,
      fullContentDigest: helpers.fullContentDigest,
      isSyncRulesFilePath: (_,p) => p === ".obsidian/fns-sync-rules.json",
      showSyncNotice: (...args) => { calls.notices.push(args); return { setMessage: text => summaries.push(text), hide: noop }; },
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
      handleReceivedDelete: path => virtual.delete(path.slice("_localStorage/".length)),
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
    window: { setTimeout: (fn, ms) => { timers.set(++sequence, { fn, ms }); return sequence; }, clearTimeout: id => timers.delete(id) },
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
  plugin.configConflictManager = manager;
  return {
    stubs,
    manager,
    plugin,
    disk,
    conflictPaths,
    metadata,
    virtual,
    calls,
    hash,
    timers, summaries,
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
  assert.equal(plugin.syncState.newConflictedPathsThisRound.has(".obsidian/app.json"), false);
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

test("config origins survive restart and belong to the current snapshot only", async () => {
  const env = loadManager();
  const { manager, plugin } = env;
  const input = { path: ".obsidian/app.json", localContent: "mine", remoteContent: "theirs", remoteMtime: 200 };
  await manager.recordConflict(input);
  assert.equal(manager.getLoaded(input.path).remoteClientName, undefined);
  await manager.recordConflict({ ...input, remoteClientName: " Tablet " });
  const restored = new env.exports.ConfigConflictManager(plugin);
  await restored.initialize();
  assert.equal(restored.getLoaded(input.path).remoteClientName, "Tablet");
  await restored.recordConflict({ ...input, remoteContent: "later", remoteMtime: 300 });
  assert.equal(restored.getLoaded(input.path).remoteClientName, undefined);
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
  const { manager, calls, hash } = env;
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

test("disk resolutions use upload byte hashes for UTF-8 and sampled files, while server copies stay local", async () => {
  const { manager, disk, calls, hash } = loadManager();
  const path = ".obsidian/snippets/local-font-loader.css";
  for (const text of ["/*同步*/", "/*" + "X".repeat(10 * 1024 * 1024 - 3) + "*/"]) {
    const bytes = new TextEncoder().encode(text);
    const wire = await helpers.hashArrayBuffer(bytes.buffer);
    assert.notEqual(wire, hash(text));
    disk.set(path, text);
    await manager.recordConflict({ path, localContent: text, remoteContent: "different" });
    assert.equal(manager.getLoaded(path).localHash, wire);
    assert.equal(await manager.resolve(path, text), "sent");
    assert.ok(manager.isResolving(path));
    assert.ok(manager.isBlocked(path));
    manager.handleModifyAck(path, wire);
    assert.equal(manager.has(path), false);
    assert.equal(manager.isResolving(path), false);
    const uploads = calls.modified.length;
    disk.set(path, "different");
    await manager.recordConflict({ path, localContent: "different", remoteContent: text, remoteHash: wire });
    assert.equal(await manager.resolve(path, text), "sent");
    assert.equal(disk.get(path), text);
    assert.equal(calls.modified.length, uploads);
    assert.equal(manager.has(path), false);
  }
});

test("pending resolution owns only the displayed snapshot; the next conflict survives an old ACK and restart", async () => {
  const { manager, plugin, disk, hash, exports } = loadManager();
  const path = ".obsidian/app.json";
  disk.set(path, "local");
  await manager.recordConflict({ path, localContent: "local", remoteContent: "old" });
  const shown = manager.getLoaded(path);
  assert.equal(await manager.resolve(path, "merged"), "sent");
  await manager.recordConflict({ path, localContent: "merged", remoteContent: "next" });
  assert.equal(await manager.resolve(path, "next"), "locked");
  manager.handleModifyAck(path, hash("merged"));
  assert.equal(manager.isResolving(path), false);
  assert.equal(manager.getLoaded(path)?.remoteContent, "next");
  assert.equal(await exports.resolveConfigConflict(plugin, path, "old", "content", shown), "locked");
  assert.equal(disk.get(path), "merged");
  const restored = new exports.ConfigConflictManager(plugin);
  await restored.initialize();
  assert.equal(restored.getLoaded(path)?.remoteContent, "next");
});

test("a stale document, record replacement or read-only toggle fences a remote deletion", async () => {
  const { manager, plugin, disk } = loadManager();
  const path = ".obsidian/app.json";
  const input = { path, localContent: "draft", remoteDeleted: true };
  disk.set(path, "new edit");
  await manager.recordConflict(input);
  assert.equal(await manager.resolve(path, "", "acceptRemoteDelete"), "locked");
  assert.equal(disk.get(path), "new edit");
  disk.set(path, "draft");
  plugin.lockManager.withLock = async (_, task) => {
    await manager.recordConflict({ ...input, remoteDeleted: false, remoteContent: "remote restored" });
    return task();
  };
  assert.equal(await manager.resolve(path, "", "acceptRemoteDelete"), "locked");
  assert.equal(manager.getLoaded(path).remoteContent, "remote restored");
  await manager.recordConflict(input);
  plugin.lockManager.withLock = (_, task) => {
    plugin.settings.readonlySyncEnabled = true;
    return task();
  };
  assert.equal(await manager.resolve(path, "", "acceptRemoteDelete"), "locked");
  assert.equal(disk.get(path), "draft");
  assert.ok(manager.has(path));
});

test("accepting a PDF history deletion removes both the virtual item and its baseline", async () => {
  const { manager, plugin, virtual } = loadManager();
  const path = "_localStorage/pdfjs.history";
  const removed = [];
  plugin.configHashManager.removeFileHash = key => removed.push(key);
  virtual.set("pdfjs.history", "history");
  await manager.recordConflict({ path, localContent: "history", remoteDeleted: true });
  assert.equal(await manager.resolve(path, "", "acceptRemoteDelete"), "sent");
  assert.equal(virtual.has("pdfjs.history"), false);
  assert.deepEqual(removed, [path]);
  assert.equal(manager.has(path), false);
});

test("a new remote snapshot cancels an unsent resolution and leaves an immediately retryable conflict", async () => {
  const { manager, disk, stubs } = loadManager();
  const path = ".obsidian/app.json";
  disk.set(path, "mine");
  await manager.recordConflict({ path, localContent: "mine", remoteContent: "cloud" });
  stubs["./operator_config"].configModify = async (_, __, ___, ____, current) => {
    assert.equal(current("changed on disk"), false);
    assert.equal(current("mine"), true);
    await manager.recordConflict({ path, localContent: "mine", remoteContent: "newer" });
    return current("mine");
  };
  assert.equal(await manager.resolve(path, "mine"), "locked");
  assert.equal(manager.isResolving(path), false);
  assert.equal(manager.getLoaded(path).remoteContent, "newer");
  assert.equal(await manager.resolve(path, "newer"), "sent");
  assert.equal(disk.get(path), "newer");
});

test("restart clears identical history only, preserving distinct edits, transient reads and pending deletes", async () => {
  const { manager, disk, plugin, exports } = loadManager();
  for (const name of ["same", "changed", "busy", "deleted"]) {
    const path = ".obsidian/" + name + ".json";
    await manager.recordConflict({ path, localContent: "old", remoteContent: name === "deleted" ? "" : "remote", remoteDeleted: name === "deleted" });
    disk.set(path, name === "same" ? "remote" : name === "deleted" ? "" : "edited");
  }
  const adapter = plugin.app.vault.adapter, read = adapter.read;
  adapter.read = path => path === ".obsidian/busy.json" ? Promise.reject(Error("busy")) : read(path);
  const restored = new exports.ConfigConflictManager(plugin);
  await restored.initialize();
  assert.deepEqual([...restored.getPaths()].sort(), [".obsidian/busy.json", ".obsidian/changed.json", ".obsidian/deleted.json"]);
  assert.equal(await restored.reconcileLocalCopy(".obsidian/busy.json"), false);
  assert.equal(await restored.reconcileLocalCopy(".obsidian/deleted.json"), false);
  disk.set(".obsidian/changed.json", "remote");
  assert.equal(await restored.reconcileLocalCopy(".obsidian/changed.json"), true);
  assert.equal(restored.getCount(), 2);
});

test("a temporarily unreadable backup stays blocked and can be reopened without losing the remote version", async () => {
  const { manager, plugin, exports, disk, conflictPaths } = loadManager();
  const path = ".obsidian/app.json";
  disk.set(path, "draft");
  await manager.recordConflict({ path, localContent: "draft", remoteContent: "saved remote" });
  const adapter = plugin.app.vault.adapter, read = adapter.read;
  adapter.read = async () => { throw Error("busy"); };
  const restored = new exports.ConfigConflictManager(plugin);
  await restored.initialize();
  assert.equal(restored.getCount(), 1);
  assert.equal(restored.isBlocked(path), true);
  assert.ok(conflictPaths.has(path));
  adapter.read = read;
  assert.equal((await restored.refreshLocalSnapshot(path)).remoteContent, "saved remote");
  assert.equal(restored.getCount(), 1);
});

test("200 backups share one warning and a bounded index, even across restart before flush", async () => {
  const {manager, plugin, calls, disk, exports, timers, summaries, getBadgeUpdates, conflictPaths} = loadManager();
  const store = plugin.localStorageManager, save = store.setConflictedConfigPaths, sizes = [];
  store.setConflictedConfigPaths = paths => { sizes.push(paths.size); save(paths); };
  for (let i = 0; i < 200; ++i) {
    const path = ".obsidian/" + i + ".json";
    disk.set(path, "mine");
    await manager.recordConflict({ path, localContent: "mine", remoteContent: "cloud" });
  }
  assert.equal(calls.notices.length, 1);
  assert.equal(plugin.syncState.newConflictedPathsThisRound.size, 0);
  assert.deepEqual(sizes, [1]);
  assert.equal(getBadgeUpdates(), 1);
  const recovered = new exports.ConfigConflictManager(plugin);
  await recovered.initialize();
  assert.equal(recovered.getCount(), 200);
  assert.equal(conflictPaths.size, 200);
  assert.equal(recovered.getLoaded(".obsidian/199.json").remoteContent, "cloud");
  for (const t of timers.values()) if (t.ms < 1000) t.fn();
  assert.equal(summaries.length, 1);
  assert.match(summaries[0], /200/);
  assert.deepEqual(sizes, [1, 200, 200]); // original, crash recovery, tail flush
  manager.dispose();
});

test("missing files stay recoverable and cannot replace a newly created file", async () => {
  const {manager, plugin, disk, exports} = loadManager();
  const path = ".obsidian/snippets/font.css";
  const local = "字".repeat(4 * 1024 * 1024);
  await manager.recordConflict({ path, localContent: local, remoteContent: "peer", remoteHash: "peer" });
  const restored = new exports.ConfigConflictManager(plugin);
  await restored.initialize();
  const shown = await restored.refreshLocalSnapshot(path);
  assert.equal(shown.localContent, local);
  disk.set(path, "new edit");
  assert.equal(await restored.resolve(path, "peer", "content", shown), "locked");
  assert.equal(disk.get(path), "new edit");
  disk.delete(path);
  assert.equal(await restored.resolve(path, "peer", "content", shown), "sent");
  assert.equal(disk.get(path), "peer");
  assert.equal(restored.getCount(), 0);
});

test("missing local and remote delete still require an explicit decision", async () => {
  const {manager, plugin, disk, exports} = loadManager();
  for (const path of [".obsidian/gone.json", "_localStorage/old"]) {
    await manager.recordConflict({ path, localContent: "old", remoteDeleted: true });
  }
  const restored = new exports.ConfigConflictManager(plugin);
  await restored.initialize();
  assert.equal(restored.getCount(), 2);
  assert.equal(await restored.resolve(".obsidian/gone.json", "", "acceptRemoteDelete"), "sent");
  assert.equal(disk.has(".obsidian/gone.json"), false);
  assert.equal(await restored.resolve("_localStorage/old", "old"), "sent");
  assert.equal(restored.getCount(), 1);
});

test("failed backup is not treated as durable, identical retry succeeds and dispose flushes the index", async () => {
  const {manager, plugin, exports, conflictPaths, timers} = loadManager();
  const input = {path: ".obsidian/error.json", localContent: "local", remoteContent: "remote"};
  const adapter = plugin.app.vault.adapter, write = adapter.write;
  adapter.write = async () => { throw Error("no space"); };
  await assert.rejects(manager.recordConflict(input), /no space/);
  assert.equal(manager.has(input.path), true);
  adapter.write = write;
  await manager.recordConflict(input);
  await manager.recordConflict({...input, path: ".obsidian/other.json"});
  manager.dispose();
  assert.equal(timers.size, 0);
  assert.equal(conflictPaths.size, 2);
  const restored = new exports.ConfigConflictManager(plugin);
  await restored.initialize();
  assert.equal(restored.getLoaded(input.path).remoteContent, "remote");
});

test("reconciliation defers an exact local copy while pending or when a deletion starts during the read", async () => {
  const {manager, plugin, disk} = loadManager();
  const path = ".obsidian/keys.json";
  disk.set(path, "remote");
  await manager.recordConflict({ path, localContent: "before", remoteContent: "remote" });
  plugin.pendingConfigModifies.set(path, "other");
  assert.equal(await manager.reconcileLocalCopy(path), false);
  plugin.pendingConfigModifies.clear();
  const adapter = plugin.app.vault.adapter, read = adapter.read;
  adapter.read = p => { plugin.pendingConfigDeleteAcks.add(p); return read(p); };
  assert.equal(await manager.reconcileLocalCopy(path), false);
  plugin.pendingConfigDeleteAcks.clear();
  adapter.read = read;
  assert.equal(await manager.reconcileLocalCopy(path), true);
});

test("switching destinations fences unflushed backups and cancels previous timers", async () => {
  const {manager, plugin, metadata, timers, conflictPaths, exports} = loadManager();
  for (const path of [".obsidian/a.json", ".obsidian/b.json"]) {
    await manager.recordConflict({path, localContent: "mine", remoteContent: "peer"});
  }
  metadata.set("conflictScopeTime", 1234);
  manager.clearAll();
  assert.equal(timers.size, 0);
  assert.equal(conflictPaths.size, 0);
  const restored = new exports.ConfigConflictManager(plugin);
  await restored.initialize();
  assert.equal(restored.getCount(), 0);
});

test("read-only allows only remote adoption and explicit remote deletion, including rules reload", async () => {
  const {manager,plugin,disk,calls}=loadManager();
  const path=".obsidian/fns-sync-rules.json";
  const local='{"manualSyncEnabled":false}', remote='{"manualSyncEnabled":true}';
  disk.set(path,local);
  const applied=[];
  plugin.reloadSyncRulesFromFile=async()=>applied.push(disk.get(path));
  plugin.settings.readonlySyncEnabled=true;
  await manager.recordConflict({path,localContent:local,remoteContent:remote});
  assert.equal(await manager.resolve(path,local),"locked");
  assert.equal(await manager.resolve(path,remote),"sent");
  assert.deepEqual(applied,[remote]);
  await manager.recordConflict({path,localContent:remote,remoteDeleted:true});
  assert.equal(await manager.resolve(path,"","acceptRemoteDelete"),"sent");
  assert.equal(disk.has(path),false);
  assert.equal(calls.modified.length,0);
});

test("resolution on a missing file can retry after failed upload and reconnect without bypassing edits",async()=>{
  const {manager,plugin,disk,stubs}=loadManager();
  const path=".obsidian/fns-sync-rules.json";
  await manager.recordConflict({path,localContent:"local",remoteContent:"peer"});
  const record=await manager.refreshLocalSnapshot(path);
  let attempts=0, reloads=0;
  plugin.reloadSyncRulesFromFile=async()=>{reloads++;};
  stubs["./operator_config"].configModify=async()=>++attempts>1;
  assert.equal(await manager.resolve(path,"merged","content",record),"locked");
  assert.equal(await manager.resolve(path,"merged","content",record),"sent");
  assert.ok(reloads);
  assert.equal(manager.isResolving(path),true);
  manager.cancelResolution();
  assert.equal(manager.isResolving(path),false);
  disk.set(path,"new edit");
  assert.equal(await manager.resolve(path,"merged","content",record),"locked");
});

test("large remote adoption records a full digest and identical restored conflicts confirm the baseline",async()=>{
  const {manager,plugin,disk,exports}=loadManager();
  const path=".obsidian/large.json", remote='{"data":"'+"x".repeat(20*1024*1024)+'"}';
  disk.set(path,"local");
  const confirmed=[];
  plugin.configHashManager.confirm=(...args)=>confirmed.push(args);
  await manager.recordConflict({path,localContent:"local",remoteContent:remote});
  assert.equal(await manager.resolve(path,remote),"sent");
  assert.ok(confirmed[0][2]);
  await manager.recordConflict({path,localContent:"local",remoteContent:remote});
  const restored=new exports.ConfigConflictManager(plugin);
  await restored.initialize();
  assert.equal(restored.getCount(),0);
  assert.equal(confirmed[1][2],confirmed[0][2]);
});

test("startup auto-resolve keeps the snapshot until config hash manager is ready", async () => {
  const env = loadManager();
  const { manager, plugin, hash } = env;
  await plugin.app.vault.adapter.write(".obsidian/app.json", "old local");
  await manager.recordConflict({
    path: ".obsidian/app.json",
    localContent: "old local",
    remoteContent: "already equal",
    remoteHash: hash("already equal"),
    remoteMtime: 200,
  });
  await plugin.app.vault.adapter.write(".obsidian/app.json", "already equal");

  const writes = [];
  plugin.configHashManager.isReady = () => false;
  plugin.configHashManager.setFileHash = (...args) => writes.push(["set", ...args]);
  plugin.configHashManager.confirm = (...args) => writes.push(["confirm", ...args]);

  const blocked = new env.exports.ConfigConflictManager(plugin);
  await blocked.initialize();
  assert.equal(blocked.getCount(), 1, "must keep the conflict when baseline cannot be confirmed");
  assert.equal(writes.length, 0);

  plugin.configHashManager.isReady = () => true;
  const ready = new env.exports.ConfigConflictManager(plugin);
  await ready.initialize();
  assert.equal(ready.getCount(), 0);
  assert.ok(writes.some(entry => entry[0] === "set" && entry[1] === ".obsidian/app.json"));
  assert.ok(writes.some(entry => entry[0] === "confirm" && entry[1] === ".obsidian/app.json"));
});

test("post-resolution exclusion waits for the exact ACK and records how the conflict ended", async () => {
  const { manager, plugin, calls, hash } = loadManager();
  const path = ".obsidian/app.json";
  const localContent = '{"one":1}', remoteContent = '{"two":2}', merged = '{"one":1,"two":2}';
  await plugin.app.vault.adapter.write(path, localContent);
  await manager.recordConflict({ path, localContent, remoteContent, remoteHash: hash(remoteContent) });
  let applications = 0;
  assert.equal(await manager.resolve(path, merged, "content", manager.getLoaded(path), () => applications++), "sent");
  manager.handleModifyAck(path, hash(localContent));
  assert.equal(applications, 0);
  manager.handleModifyAck(path, hash(merged));
  manager.handleModifyAck(path, hash(merged));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(applications, 1);
  assert.ok(calls.logs.some(args => args[2] === "ui.log.config_merged" && args[3] === "success"));
});
