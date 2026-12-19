// Run with Node >=22.13: node --test tests/scan-recovery.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

// Exercise the actual handlers without loading Obsidian or opening a connection.
function handler(file, start, end, name, env) {
  const source = readFileSync(new URL("../src/lib/sync/" + file + ".ts", import.meta.url), "utf8");
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a);
  const js = stripTypeScriptTypes(source.slice(a, b).replace("export const", "const"));
  return runInNewContext(js + "\n" + name, env);
}

function harness() {
  const store = new Map(), logs = [];
  const plugin = {
    settings: { api: "host", vault: "v", apiToken: "a" },
    syncState: { activeSyncContext: "one" },
    app: {
      loadLocalStorage: key => store.get(key),
      saveLocalStorage: (key, value) => value === null ? store.delete(key) : store.set(key, structuredClone(value))
    },
    noteSyncTasks: { failed: 0 }, fileSyncTasks: { failed: 0 },
    configSyncTasks: { failed: 0 }, folderSyncTasks: { failed: 0 }
  };
  const scan = handler("operator", "function scanRecovery(", "export const handleSync", "scanRecovery", {
    hashContent: String, isPluginUnloading: false,
    SyncLogManager: { getInstance: () => ({ addLog: (...args) => logs.push(args) }) }
  });
  return { plugin, store, logs, start: (mirror = false) => scan(plugin, plugin.syncState.activeSyncContext, mirror) };
}

test("persist misses, report once per path, retain unscanned modules, retire on rescan", () => {
  const { start, plugin, logs, store } = harness();
  const round = start();
  round.miss("note", "a.md", "timeout");
  round.miss("note", "a.md", "duplicate");
  round.miss("config", ".obsidian/app.json", "stat");
  round.finish(true, true);
  assert.equal(plugin.noteSyncTasks.failed, 1);
  assert.equal(plugin.configSyncTasks.failed, 1);
  assert.equal(logs.length, 2);
  assert.deepEqual(logs[0].slice(3), ["error", "a.md"]);
  assert.match(logs[0][2], /timeout/);
  assert.ok(start().retry("a.md"));
  start().finish(true, false);
  assert.equal(start().retry("a.md"), false);
  assert.ok(start().retry(".obsidian/app.json"));
  start().finish(false, true);
  assert.equal(store.size, 0);
});

test("superseded scans, mirrors and different endpoints cannot drain the original retry set", () => {
  const { start, plugin } = harness();
  const round = start();
  round.miss("file", "a.pdf", "read failed");
  round.finish(true, true);
  const stale = start();
  plugin.syncState.activeSyncContext = "two";
  stale.miss("file", "stale.pdf", "late failure");
  stale.finish(true, true);
  assert.equal(plugin.fileSyncTasks.failed, 1);
  const mirror = start(true);
  assert.equal(mirror.retry("a.pdf"), false);
  mirror.finish(true, true);
  for (const field of ["api", "apiToken", "vault"]) {
    const old = plugin.settings[field];
    plugin.settings[field] = "other";
    assert.equal(start().retry("a.pdf"), false);
    plugin.settings[field] = old;
  }
  assert.ok(start().retry("a.pdf"));
});

test("storage exhaustion is visible", () => {
  const { start, plugin, logs } = harness();
  plugin.app.saveLocalStorage = () => { throw Error("quota"); };
  const round = start();
  round.miss("file", "x", "read");
  round.finish(true, true);
  assert.match(logs.at(-1)[2], /quota/);
});

for (const [name, hash, content, pending, expected] of [
  ["identical replay", "h", "same", false, 0],
  ["real change", "new", "changed", false, 1],
  ["matching hash alone is insufficient", "h", "other", false, 1],
  ["unconfirmed local edit", "new", "changed", true, 0]
]) test(name, async () => {
  let writes = 0, reloads = 0, completed = 0;
  const noop = () => {};
  const receive = handler("operator_config", "export const receiveConfigSyncModify =", "export const receiveConfigUpload =", "receiveConfigSyncModify", {
    normalizePath: String, isPathInConfigSyncDirs: () => true, configIsPathExcluded: () => false,
    hashFileAsync: async () => "h", dump: noop, dumpError: noop, isSyncRulesFilePath: () => false,
    configReload: () => reloads++, showSyncNotice: noop, $: String,
    SyncLogManager: { getInstance: () => ({ addLog: noop }) }
  });
  const path = ".obsidian/app.json";
  const plugin = {
    settings: { configSyncEnabled: true }, ignoredConfigFiles: new Set(),
    addIgnoredConfigFile: noop, removeIgnoredConfigFile: noop, recordSyncCompleted: () => completed++,
    localStorageManager: { syncPathPrefix: "virtual/", savePending: noop },
    pendingConfigModifies: new Map(pending ? [[path, "unsent"]] : []), pendingConfigDeleteAcks: new Set(),
    configHashManager: { getPathHash: () => "h", isReady: () => true, setFileHash: noop },
    lastSyncMtime: new Map(), configSyncTasks: { failed: 0 },
    app: { vault: { adapter: { exists: async () => true, stat: async () => ({ mtime: 5, size: 4 }),
      read: async () => "same", write: async () => writes++ } } }
  };
  await receive({ path, contentHash: hash, content, mtime: 5 }, plugin);
  assert.equal(writes, expected);
  assert.equal(reloads, expected);
  assert.equal(completed, 1);
  assert.equal(plugin.pendingConfigModifies.has(path), pending);
});

test("large budget overflow batches logs but preserves every retry path", () => {
  const { start, logs, plugin } = harness();
  const round = start();
  for (let i = 0; i < 101; i++) round.miss("file", i + ".jpg", null, true);
  round.finish(true, false);
  assert.equal(plugin.fileSyncTasks.failed, 101);
  assert.equal(logs.length, 3);
  const next = start();
  for (let i = 0; i < 101; i++) assert.ok(next.retry(i + ".jpg"));
});

test("size exclusions are reported and make a mirror unsafe", () => {
  const { start, logs } = harness();
  const normal = start();
  normal.excluded("file", "movie", "20 MB");
  assert.equal(normal.failed.size, 0);
  assert.equal(logs[0][3], "cancelled");
  const mirror = start(true);
  mirror.excluded("file", "movie", "20 MB");
  assert.ok(mirror.failed.has("movie"));
});
