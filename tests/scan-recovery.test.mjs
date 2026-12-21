// Run with Node >=22.13: node --test tests/scan-recovery.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import ts from "typescript";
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
  ["matching hash cannot discard a pending edit with different bytes", "h", "other", true, 0],
  ["unconfirmed local edit", "new", "changed", true, 0]
]) test(name, async () => {
  let writes = 0, reloads = 0, completed = 0;
  const receipts = [];
  const noop = () => {};
  const receive = handler("operator_config", "type ConfigQueue =", "export const receiveConfigUpload =", "receiveConfigSyncModify", {
    normalizePath: String, configRead: (_path, read) => read(), configShouldSyncFile: () => true, isPathInConfigSyncDirs: () => true, configIsPathExcluded: () => false, isInWhitelist: () => false,
    hashFileAsync: async () => "h", dump: noop, dumpError: noop, isSyncRulesFilePath: () => false,
    checkAndNotifyCaseConflict: () => false,
    readFileSnapshot: async (app, _path, options = {}) => {
      const stat = await app.vault.adapter.stat(_path);
      if (!stat) return null;
      const text = options.includeContent ? await app.vault.adapter.read(_path) : undefined;
      return { hash: "h", size: stat.size, mtime: stat.mtime, ctime: stat.mtime, ...(text !== undefined ? { text } : {}) };
    },
    configReload: () => reloads++, showSyncNotice: noop, $: String,
    acquireIgnoredConfigFile: (plugin, p) => plugin.addIgnoredConfigFile(p),
    releaseIgnoredConfigFileDelayed: (plugin, p) => plugin.removeIgnoredConfigFile(p),
    SyncLogManager: { getInstance: () => ({ addLog: noop }) }
  });
  const path = ".obsidian/app.json";
  const plugin = {
    settings: { configSyncEnabled: true }, ignoredConfigFiles: new Set(),
    addIgnoredConfigFile: noop, removeIgnoredConfigFile: noop, recordSyncCompleted: () => completed++,
    localStorageManager: { syncPathPrefix: "virtual/", savePending: noop },
    websocket: { confirmApplied: value => receipts.push(value) },
    pendingConfigModifies: new Map(pending ? [[path, "unsent"]] : []), pendingConfigDeleteAcks: new Set(),
    configHashManager: { getPathHash: () => "h", isReady: () => true, setFileHash: noop },
    lastSyncMtime: new Map(), configSyncTasks: { failed: 0 },
    app: { vault: { configDir: ".obsidian", adapter: { exists: async () => true, stat: async () => ({ mtime: 5, size: 4 }),
      read: async () => "same", write: async () => writes++ } } }
  };
  await receive({ path, contentHash: hash, content, mtime: 8, receipt: "ok" }, plugin);
  assert.deepEqual(receipts, pending ? [] : ["ok"]);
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

// Run the real queued handlers with delayed disk writes and a controlled reload timer.
const src = readFileSync(
  new URL("../src/lib/sync/operator_config.ts", import.meta.url),
  "utf8",
);
const js = ts.transpileModule(src, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
  },
}).outputText;
const noop = () => {};
const stubs = {
  dumpError: console.error,
  dump: noop,
  normalizePath: (x) => x,
  isPathInConfigSyncDirs: () => true,
  configIsPathExcluded: () => false, isInWhitelist: () => false,
  isSyncRulesFilePath: () => false,
  checkAndNotifyCaseConflict: () => false,
  hashFileAsync: (app, path) => app.vault.adapter.read(path),
  readFileSnapshot: async (app, path, options = {}) => {
    const stat = await app.vault.adapter.stat(path);
    if (!stat) return null;
    const text = options.includeContent ? await app.vault.adapter.read(path) : undefined;
    return {
      hash: await stubs.hashFileAsync(app, path),
      size: text !== undefined ? text.length : stat.size,
      mtime: stat.mtime,
      ctime: stat.mtime,
      ...(text !== undefined ? { text } : {}),
    };
  },
  SyncLogManager: { getInstance: () => ({ addLog: noop }) },
};
const lib = {};
let reload;
let nextTimerId = 1;
const delayedReleases = new Map();
runInNewContext(js, {
  exports: lib,
  console,
  performance,
  window: {
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      if (ms === 1000) {
        reload = fn;
      } else if (ms === 800 || ms === 1200) {
        delayedReleases.set(id, fn);
      }
      return id;
    },
    clearTimeout: (id) => {
      delayedReleases.delete(id);
    },
  },
  require: () => stubs,
});
async function run(paths, n, action, lag = 1, invalidate) {
  const disk = new Map(),
    hashes = new Map(),
    ack = [];
  let active = 0,
    peak = 0,
    done = 0;
  const write = async (p, content, { mtime }) => {
    peak = Math.max(++active, peak);
    if (lag) await new Promise((r) => setTimeout(r, lag));
    active--;
    disk.set(p, { mtime, content, size: content.length });
  };
  const adapter = {
    exists: async (p) => p === ".obsidian" || disk.has(p),
    stat: async (p) => disk.get(p),
    write,
    writeBinary: write,
    read: async (p) => disk.get(p)?.content,
    readBinary: async (p) => disk.get(p)?.content,
    remove: async (p) => disk.delete(p),
  };
  const plugin = {
    app: {
      vault: { adapter, configDir: ".obsidian", reloadConfig: () => reloads++ },
    },
    settings: { configSyncEnabled: true },
    localStorageManager: { syncPathPrefix: "local/", savePending: noop },
    ignoredConfigFiles: new Set(),
    addIgnoredConfigFile(p) {
      this.ignoredConfigFiles.add(p);
    },
    removeIgnoredConfigFile(p) {
      this.ignoredConfigFiles.delete(p);
    },
    configHashManager: {
      isReady: () => true,
      setFileHash: (p, h) => hashes.set(p, h),
      getPathHash: (p) => hashes.get(p) ?? null,
      removeFileHash: (p) => hashes.delete(p),
    },
    pendingConfigModifies: new Map(),
    pendingConfigDeleteAcks: new Set(),
    syncState: {
      pendingConfigPushPaths: new Set(),
      pendingConfigPushPageIndex: new Map(),
      activeSyncContext: null,
    },
    lastSyncMtime: new Map(),
    lastSyncPathDeleted: new Set(),
    concurrencyLimiter: { releaseSlot: noop },
    configSyncTasks: { failed: 0 },
    websocket: { confirmApplied: (r) => ack.push(r) },
    recordSyncCompleted: () => done++,
  };
  let reloads = 0;
  const retry = [];
  plugin.smartSync = { retryTransfer: (path) => retry.push(path) };
  if (invalidate)
    adapter.stat = async () => {
      invalidate(plugin);
      return null;
    };
  const all = [];
  for (let i = 1; i <= n; i++)
    for (let j = 0; j < paths; j++) {
      const path = ".obsidian/f" + j + ".json",
        content = String(i),
        handler = lib["receiveConfigSync" + (i === n ? action : "Modify")];
      const invoke = () =>
        handler(
          {
            path,
            content,
            contentHash: content,
            mtime: i,
            receipt: i,
            pageIndex: i,
          },
          plugin,
        );
      const promise = invoke();
      all.push(promise);
    }
  await Promise.all(all);

  if (invalidate) {
    lib.cleanupConfigReloadTimer();
    delayedReleases.clear();
    assert.equal(disk.size, 0);
    assert.equal(done, 0);
    assert.equal(ack.length, 0);
    assert.equal(retry.length, plugin.settings.vault ? 0 : 2);
    return;
  }
  assert.equal(done, paths * n);
  assert.equal(plugin.configSyncTasks.failed, 0);
  assert.equal(ack.length, paths * (action === "Modify" ? n : n - 1));
  assert.equal(plugin.ignoredConfigFiles.size, paths);
  for (const [id, fn] of Array.from(delayedReleases.entries())) {
    delayedReleases.delete(id);
    fn();
  }
  assert.equal(plugin.ignoredConfigFiles.size, 0);
  if (action === "Delete") {
    assert.equal(disk.size, 0);
    reload();
    assert.equal(reloads, 0);
  } else {
    assert.equal(disk.size, paths);
    for (const x of disk.values()) {
      assert.equal(x.mtime, n);
      assert.equal(x.content, String(action === "Mtime" ? n - 1 : n));
    }
  }
  return peak;
}
for (const action of ["Modify", "Delete", "Mtime"]) {
  test(
    "queued config " + action + " survives an overlapping write",
    async () => {
      await run(1, 2, action, 10);
    },
  );
}
test("bursts on independent config paths preserve the last version and all receipts", async () => {
  assert.equal(await run(32, 10, "Modify"), 4);
});
test("queued changes never cross vault or socket boundaries", async () => {
  await run(1, 2, "Modify", 0, (p) => {
    p.settings.vault = "other";
  });
  await run(1, 2, "Modify", 0, (p) => {
    p.websocket.ws = { readyState: 1 };
  });
});

test("slow configuration reads retry once and keep the first usable result", async () => {
  const api = {};
  runInNewContext(js, {exports:api,window:{setTimeout,clearTimeout},require:()=>stubs});
  let attempts = 0, late;
  const result = await api.configRead("dir", () => ++attempts === 1
    ? new Promise(resolve=>late=resolve) : Promise.resolve("recovered"), 150);
  assert.equal(result,"recovered");
  late("obsolete");
  assert.equal(attempts,2);
  attempts=0;
  await assert.rejects(api.configRead("stuck",()=>{attempts++;return new Promise(()=>{});},90),/保留远端文件.*stuck/);
  assert.equal(attempts,2);
});

test("settings upload slots cannot block incoming metadata acknowledgements",async()=>{
  const p={settings:{configSyncEnabled:true},localStorageManager:{syncPathPrefix:"local/"},
    app:{vault:{configDir:".obsidian",adapter:{exists:async()=>false}}},
    ignoredConfigFiles:new Set(),addIgnoredConfigFile:noop,removeIgnoredConfigFile:noop,
    recordSyncCompleted:noop,concurrencyLimiter:{releaseSlot:noop},
    syncState:{pendingConfigPushPaths:new Set(),pendingConfigPushPageIndex:new Map()}};
  const api={};
  runInNewContext(js,{exports:api,window:{setTimeout,clearTimeout},require:()=>stubs});
  const blocked=[];
  const delayed = path => path.endsWith("m.json") ? null : new Promise(resolve => blocked.push(resolve));
  p.app.vault.adapter.exists = async path => path.endsWith("m.json") ? false : new Promise(resolve => blocked.push(resolve));
  p.app.vault.adapter.stat = delayed;
  p.configSyncTasks={failed:0};
  const sends=Array.from({length:5},(_,i)=>api.receiveConfigUpload({path:".obsidian/"+i+".json"},p));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(blocked.length,4);
  await api.receiveConfigSyncMtime({path:".obsidian/m.json"},p);
  blocked.splice(0).forEach(fn=>fn(false));
  await new Promise(resolve=>setImmediate(resolve));
  blocked.splice(0).forEach(fn=>fn(false));
  await Promise.all(sends);
});

test("a queued configuration delete rechecks exclusions and the target before sending", async () => {
  for (const change of ["exclude", "vault", "readonly"]) {
    const api = {};
    let excluded = false, released = 0, sent = 0;
    runInNewContext(js, {exports: api, window: {setTimeout,clearTimeout}, require: () => ({
      ...stubs, configIsPathExcluded: () => excluded, hashContent: String
    })});
    const p = {
      settings: {configSyncEnabled: true, vault: "old"},
      localStorageManager: {syncPathPrefix: "local/"},
      app: {vault: {configDir: ".obsidian"}},
      websocket: {ws:{readyState:1}, SendMessage: async () => {sent++;return true;}},
      lastSyncPathDeleted: new Set(), addIgnoredConfigFile: noop, removeIgnoredConfigFile: noop,
      concurrencyLimiter: {
        waitForSlot: async () => {
          if (change === "exclude") excluded = true;
          if (change === "vault") p.settings.vault = "new";
          if (change === "readonly") p.settings.readonlySyncEnabled = true;
          return true;
        },
        releaseSlot: () => released++
      }
    };
    await api.configDelete(".obsidian/test.json", p);
    assert.equal(sent, 0);
    assert.equal(released, 1);
  }
});
