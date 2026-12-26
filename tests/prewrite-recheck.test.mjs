import { waveModules } from "./wave-fixture.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { vnextProtocol } from "./vnext-protocol-loader.mjs";

const noop = () => {};
class TFolder {
  children = [];
  constructor(path) { this.path = path; }
}
function operator(name) {
  const exports = {};
  const helpers = {
    dump: noop, dumpError: noop, checkAndNotifyCaseConflict: () => false,
    isFolderSyncPathExcluded: () => false, isPathInConfigSyncDirs: () => true,
    configIsPathExcluded: () => false, isInWhitelist: () => true,
    hashContent: text => text, isSyncRulesFilePath: () => false,
    waitForFolderEmpty: async (path, plugin) => { plugin.wait(path); return true; },
    ensureParentFolder: async plugin => plugin.ensure(),
    trashVaultItem: (app, item, force) => app.vault.delete(item, force),
    adapterRemove: (adapter, path) => adapter.remove(path),
    readFileSnapshot: (app, path) => app.vault.adapter.snapshot(path),
  };
  const imports = {
    ...waveModules,
    obsidian: { TFolder, normalizePath: path => path },
    "../utils/helpers": helpers,
    "./sync_log_manager": { SyncLogManager: { getInstance: () => ({ addLog: noop }) } },
    "./vnext_protocol": vnextProtocol,
  };
  const code = readFileSync(new URL("../src/lib/sync/operator_" + name + ".ts", import.meta.url), "utf8");
  runInNewContext(ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports, require: id => imports[id] ?? {}, window: { setTimeout: () => 1, clearTimeout: noop } });
  return exports;
}

const { receiveFolderSyncDelete, receiveFolderSyncRename } = operator("folder");
function folderFixture() {
  const entries = new Map(["old", "target"].map(p => [p, new TFolder(p)]));
  const calls = [];
  const plugin = {
    settings: { syncEnabled: true }, syncState: { activeSyncContext: "one" },
    wait: noop, ensure: noop, lock: noop,
    lockManager: { withLock: async (_, run) => { plugin.lock(); await run(); } },
    app: { vault: {
      getAbstractFileByPath: path => entries.get(path) ?? null,
      delete: async (item, force) => { calls.push(["delete", force]); entries.delete(item.path); },
      rename: async () => calls.push("rename"),
    } },
    lastSyncPathRenamed: new Set(), lastSyncPathDeleted: new Set(),
    folderSyncTasks: { failed: 0 }, addIgnoredFile: noop, removeIgnoredFile: noop,
    recordSyncCompleted: () => calls.push("complete"),
    folderSnapshotManager: { removeFolder: noop, setFolderMtime: noop },
    smartSync: { ackStructural: () => calls.push("ack"), retryTransfer: noop },
  };
  return { plugin, entries, calls };
}
const message = { oldPath: "old", path: "target", context: "one" };
for (const [name, apply] of [["delete", receiveFolderSyncDelete], ["rename", receiveFolderSyncRename]]) {
  test("folder " + name + " preserves new occupants during lock or empty wait", async () => {
    for (const change of ["lock", "replace", "child", "cancel", "switch"]) {
      const { plugin, entries, calls } = folderFixture();
      const retries = [];
      plugin.smartSync.retryTransfer = path => retries.push(path);
      const replace = () => entries.set("target", new TFolder("target"));
      if (change === "lock") plugin.lock = replace;
      if (change === "replace") plugin.wait = replace;
      if (change === "child") plugin.wait = path => entries.get(path).children.push({});
      if (change === "cancel") plugin.wait = () => { plugin.syncState.activeSyncContext = "two"; };
      if (change === "switch") plugin.wait = () => { plugin.settings.vault = "other"; };
      await apply(message, plugin);
      const stale = change === "cancel" || change === "switch";
      assert.deepEqual(calls, stale ? [] : ["complete"], change);
      assert.equal(plugin.folderSyncTasks.failed, stale ? 0 : 1, change);
      assert.deepEqual(retries, stale ? [] : name === "delete" ? ["target"] : ["old", "target"], change);
    }
  });
  test("folder " + name + " removes an unchanged empty folder without force", async () => {
    const { plugin, calls } = folderFixture();
    await apply(message, plugin);
    assert.deepEqual(calls, [["delete", false], ...(name === "rename" ? ["rename"] : []), "ack", "complete"]);
  });
}

test("folder delete acknowledges disappearance during the empty wait without deleting twice", async () => {
  const { plugin, entries, calls } = folderFixture();
  plugin.wait = path => entries.delete(path);
  plugin.folderSnapshotManager.removeFolder = path => calls.push(["forget", path]);
  plugin.smartSync.retryTransfer = path => calls.push(["retry", path]);
  await receiveFolderSyncDelete(message, plugin);
  assert.deepEqual(calls, [["forget", "target"], "ack", "complete"]);
  assert.equal(plugin.folderSyncTasks.failed, 0);
});

test("folder rename rechecks both paths after parent creation", async () => {
  for (const path of ["old", "target"]) {
    const { plugin, entries, calls } = folderFixture();
    entries.delete("target");
    plugin.ensure = () => entries.set(path, new TFolder(path));
    await receiveFolderSyncRename(message, plugin);
    assert.deepEqual(calls, ["complete"]);
    assert.equal(plugin.folderSyncTasks.failed, 1);
  }
});

const { receiveConfigSyncModify, receiveConfigSyncDelete } = operator("config");
const path = ".obsidian/test.css";
for (const [name, apply] of [["modify", receiveConfigSyncModify], ["delete", receiveConfigSyncDelete]]) {
  test("config " + name + " preserves an edit made while reading the confirmed version", async () => {
    const calls = [];
    let version = 1;
    const adapter = {
      exists: async () => true,
      stat: async () => ({ type: "file", size: 4, mtime: version, ctime: 1 }),
      snapshot: async () => {
        const original = await adapter.stat();
        version++;
        return { ...original, text: "base", hash: "base" };
      },
      write: async () => calls.push("write"), remove: async () => calls.push("remove"),
    };
    const plugin = {
      settings: { configSyncEnabled: true }, syncState: {}, configSyncTasks: { failed: 0 },
      app: { vault: { adapter } }, pendingConfigModifies: new Map(), pendingConfigDeleteAcks: new Set(),
      localStorageManager: { syncPathPrefix: "_localStorage/", savePending: noop },
      configHashManager: { getPathHash: () => "base", getConfirmedHash: () => "base", isReady: () => false },
      smartSync: { retryTransfer: () => calls.push("retry") },
      addIgnoredConfigFile: noop, removeIgnoredConfigFile: noop, lastSyncPathDeleted: new Set(),
      concurrencyLimiter: { releaseSlot: noop }, recordSyncCompleted: () => calls.push("complete"),
    };
    await apply({ path, content: "peer", contentHash: "peer", mtime: 5 }, plugin);
    assert.equal(version, 2);
    assert.deepEqual(calls, ["retry", "complete"]);
    assert.equal(plugin.configSyncTasks.failed, 1);
  });
}
