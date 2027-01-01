// Run with: node --test tests/risk-3-config-echo.test.mjs
// Verifies Risk #3: Config Write & Reload Delayed Ignored-File Release (Echo / Multi-Device Ping-Pong Prevention)
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { loadVNextProtocol } from "./vnext-protocol-loader.mjs";

const noop = () => {};

function createFakeClock() {
  let now = 1_000_000;
  let nextId = 1;
  const timers = new Map();
  const clearedIds = [];

  const clock = {
    now: () => now,
    setTimeout: (fn, ms = 0) => {
      const id = nextId++;
      timers.set(id, { id, fn, runAt: now + Math.max(0, Number(ms) || 0), delay: Number(ms) || 0 });
      return id;
    },
    clearTimeout: (id) => {
      if (timers.delete(id)) {
        clearedIds.push(id);
      }
    },
    activeCount: () => timers.size,
    getClearedCount: () => clearedIds.length,
    async advanceBy(ms) {
      const target = now + ms;
      while (true) {
        let next = null;
        for (const t of timers.values()) {
          if (t.runAt <= target && (!next || t.runAt < next.runAt || (t.runAt === next.runAt && t.id < next.id))) {
            next = t;
          }
        }
        if (!next) break;
        timers.delete(next.id);
        now = next.runAt;
        next.fn();
        // Drain all microtasks scheduled by async timer callbacks (e.g., checkAndReload)
        await new Promise(resolve => setImmediate(resolve));
      }
      now = target;
    },
  };
  return clock;
}

function loadOperatorConfig(clock) {
  const stubs = {
    "../helpers_obsidian_bypass": { adapterRemove: (adapter, path) => adapter.remove(path) },
    obsidian: {
      normalizePath: s => String(s).replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, ""),
      Platform: { isMobile: false },
    },
    "../../i18n/lang": { $: (key) => key },
    "./sync_log_manager": {
      SyncLogManager: {
        getInstance: () => ({
          addLog: noop,
          addOrUpdateLog: noop,
        }),
      },
    },
    "./vnext_protocol": loadVNextProtocol(clock),
  };

  function loadTs(relPath) {
    const exports = {};
    const source = fs.readFileSync(new URL("../src/lib/" + relPath + ".ts", import.meta.url), "utf8");
    const compiled = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const RealDate = Date;
    class FakeDate extends RealDate {
      constructor(...args) {
        if (args.length === 0) super(clock.now());
        else super(...args);
      }
      static now() {
        return clock.now();
      }
    }
    vm.runInNewContext(compiled, {
      exports,
      require: id => stubs[id] ?? {},
      window: {
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        clearInterval: noop,
      },
      Date: FakeDate,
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
    showSyncNotice: () => ({ setMessage: noop, hide: noop }),
    isPathInConfigSyncDirs: () => true,
    configIsPathExcluded: () => false,
    isInWhitelist: () => false,
    isSyncRulesFilePath: () => false,
    isSyncRulesAncestor: () => false,
    checkAndNotifyCaseConflict: () => false,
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
  };
  stubs["../utils/helpers"] = helpers;

  const operatorConfig = loadTs("sync/operator_config");
  return { operatorConfig, helpers };
}

function createPluginHarness(helpers, opts = {}) {
  const disk = new Map();
  const hashes = new Map();
  const sentMessages = [];
  const reloadEvents = [];
  const useRefCount = opts.useRefCount ?? true;

  for (const [p, entry] of Object.entries(opts.diskFiles ?? {})) {
    disk.set(p, {
      content: entry.content,
      mtime: entry.mtime ?? 100,
      ctime: entry.ctime ?? 100,
      size: Buffer.byteLength(entry.content),
    });
    if (entry.hash) hashes.set(p, entry.hash);
  }

  const adapter = {
    exists: async p => p === ".obsidian" || disk.has(p),
    stat: async p => {
      const item = disk.get(p);
      return item ? { type: "file", mtime: item.mtime, ctime: item.ctime, size: item.size } : null;
    },
    read: async p => {
      if (!disk.has(p)) throw new Error("ENOENT: " + p);
      return disk.get(p).content;
    },
    readBinary: async p => {
      if (!disk.has(p)) throw new Error("ENOENT: " + p);
      return new TextEncoder().encode(disk.get(p).content).buffer;
    },
    write: async (p, content, stat) => {
      const mtime = stat?.mtime || 200;
      disk.set(p, {
        content,
        mtime,
        ctime: stat?.ctime || mtime,
        size: Buffer.byteLength(content),
      });
    },
    writeBinary: async (p, buffer, stat) => {
      const text = new TextDecoder().decode(new Uint8Array(buffer));
      const mtime = stat?.mtime || 200;
      disk.set(p, {
        content: text,
        mtime,
        ctime: stat?.ctime || mtime,
        size: buffer.byteLength,
      });
    },
    remove: async p => {
      disk.delete(p);
    },
    mkdir: async () => {},
  };

  const ignoredConfigFileCounts = new Map();
  const ignoredConfigFiles = new Set();

  const plugin = {
    unloaded: false,
    isSyncing: false,
    settings: {
      api: "https://sync.example.test",
      apiToken: "token-1",
      vault: "main-vault",
      configSyncEnabled: true,
      readonlySyncEnabled: false,
    },
    app: {
      vault: {
        configDir: ".obsidian",
        adapter,
        reloadConfig: async () => {
          reloadEvents.push({
            type: "reloadConfig",
            ignoredDuringReload: new Set(ignoredConfigFiles),
          });
          if (opts.onReloadConfig) await opts.onReloadConfig(plugin, disk);
        },
        getConfig: () => undefined,
        setConfig: () => {},
      },
      customCss: {
        themes: {},
        theme: "",
        setTheme: noop,
        onConfigChange: noop,
        readSnippets: async () => {
          reloadEvents.push({
            type: "readSnippets",
            ignoredDuringReload: new Set(ignoredConfigFiles),
          });
        },
      },
      plugins: {
        enabledPlugins: new Set(opts.enabledPlugins ?? []),
        disablePlugin: async (id) => {
          reloadEvents.push({
            type: "disablePlugin",
            id,
            ignoredDuringReload: new Set(ignoredConfigFiles),
          });
        },
        enablePlugin: async (id) => {
          reloadEvents.push({
            type: "enablePlugin",
            id,
            ignoredDuringReload: new Set(ignoredConfigFiles),
          });
        },
      },
    },
    localStorageManager: {
      syncPathPrefix: "_localStorage/",
      savePending: noop,
      getKeys: () => [],
      pathToKey: () => null,
    },
    configManager: {
      enabledPlugins: new Set(opts.enabledPlugins ?? []),
      updateFileState: noop,
      removeFileState: noop,
    },
    configHashManager: {
      isReady: () => true,
      getPathHash: p => hashes.get(p) ?? null,
      setFileHash: (p, h) => hashes.set(p, h),
      removeFileHash: p => hashes.delete(p),
      confirm: noop,
      wasConfirmed: () => true,
      hasConfirmedBaseline: () => true,
    },
    ignoredConfigFileCounts,
    ignoredConfigFiles,
    addIgnoredConfigFile(path) {
      if (useRefCount) {
        const count = (this.ignoredConfigFileCounts.get(path) ?? 0) + 1;
        this.ignoredConfigFileCounts.set(path, count);
      }
      this.ignoredConfigFiles.add(path);
    },
    removeIgnoredConfigFile(path) {
      if (useRefCount) {
        const current = this.ignoredConfigFileCounts.get(path) ?? 0;
        if (current <= 1) {
          this.ignoredConfigFileCounts.delete(path);
          this.ignoredConfigFiles.delete(path);
        } else {
          this.ignoredConfigFileCounts.set(path, current - 1);
        }
      } else {
        this.ignoredConfigFiles.delete(path);
      }
    },
    pendingConfigModifies: new Map(),
    pendingConfigDeleteAcks: new Set(),
    lastSyncMtime: new Map(),
    lastSyncPathDeleted: new Set(),
    concurrencyLimiter: {
      waitForSlot: async () => true,
      releaseSlot: noop,
    },
    configSyncTasks: { failed: 0, completed: 0, needModify: 0, needSyncMtime: 0, needDelete: 0 },
    syncState: {
      activeSyncContext: "ctx-1",
      appliedConfig: { modify: 0, delete: 0, upload: 0 },
      pendingConfigComparisons: new Map(),
      pendingConfigPushPaths: new Set(),
      pendingConfigPushPageIndex: new Map(),
    },
    websocket: {
      ws: { readyState: 1 },
      confirmApplied: noop,
      unRegister: noop,
      SendMessage: async (action, data) => {
        sentMessages.push({ action, data });
        return true;
      },
    },
    smartSync: {
      protectLocal: () => false,
      retryTransfer: noop,
    },
    recordSyncCompleted: noop,
  };

  return { plugin, disk, hashes, sentMessages, reloadEvents };
}

test("receiveConfigSyncModify/Mtime/Delete keep path ignored for 800ms to suppress raw event echo, then release", async () => {
  const clock = createFakeClock();
  const { operatorConfig, helpers } = loadOperatorConfig(clock);
  const path = ".obsidian/app.json";
  const initial = '{"vimMode":false}';
  const updated = '{"vimMode":true}';
  const { plugin, disk, sentMessages } = createPluginHarness(helpers, {
    diskFiles: {
      [path]: { content: initial, mtime: 100, hash: helpers.hashContent(initial) },
    },
  });

  // 1. receiveConfigSyncModify
  await operatorConfig.receiveConfigSyncModify({
    path,
    content: updated,
    contentHash: helpers.hashContent(updated),
    mtime: 200,
    ctime: 100,
  }, plugin);

  // Immediately after write finishes (0ms): MUST still be ignored!
  assert.equal(plugin.ignoredConfigFiles.has(path), true);
  assert.equal(plugin.ignoredConfigFileCounts.get(path), 1);

  // At 500ms (inside the 800ms window): still ignored, and a raw-event configModify is suppressed!
  await clock.advanceBy(500);
  assert.equal(plugin.ignoredConfigFiles.has(path), true);
  // Simulate Obsidian reformatting app.json on disk and firing raw event (eventEnter=true)
  disk.set(path, { content: '{\n  "vimMode": true\n}', mtime: 205, ctime: 100, size: Buffer.byteLength('{\n  "vimMode": true\n}') });
  await operatorConfig.configModify(path, plugin, true);
  assert.equal(sentMessages.length, 0, "echo raw event within 800ms must not upload back to server");

  // At 800ms total (+300ms): delayed write release timer fires -> removed from ignoredConfigFiles
  await clock.advanceBy(300);
  assert.equal(plugin.ignoredConfigFiles.has(path), false);
  assert.equal(plugin.ignoredConfigFileCounts.has(path), false);

  // Clean up reload timer before testing Mtime & Delete
  operatorConfig.cleanupConfigReloadTimer();

  // 2. receiveConfigSyncMtime
  await operatorConfig.receiveConfigSyncMtime({
    path,
    mtime: 300,
    ctime: 100,
  }, plugin);
  assert.equal(plugin.ignoredConfigFiles.has(path), true);
  await clock.advanceBy(799);
  assert.equal(plugin.ignoredConfigFiles.has(path), true);
  await clock.advanceBy(1);
  assert.equal(plugin.ignoredConfigFiles.has(path), false);
  assert.equal(plugin.ignoredConfigFileCounts.has(path), false);

  // 3. receiveConfigSyncDelete (sync disk back to confirmed remote version so delete actually runs)
  disk.set(path, { content: updated, mtime: 300, ctime: 100, size: Buffer.byteLength(updated) });
  await operatorConfig.receiveConfigSyncDelete({ path }, plugin);
  assert.equal(disk.has(path), false);
  assert.equal(plugin.ignoredConfigFiles.has(path), true);
  await clock.advanceBy(799);
  assert.equal(plugin.ignoredConfigFiles.has(path), true);
  await clock.advanceBy(1);
  assert.equal(plugin.ignoredConfigFiles.has(path), false);
  assert.equal(plugin.ignoredConfigFileCounts.has(path), false);

  operatorConfig.cleanupConfigReloadTimer();
});

test("overlapping writes for the same path reset the delayed release timer without premature removal or refcount leak", async () => {
  for (const useRefCount of [true, false]) {
    const clock = createFakeClock();
    const { operatorConfig, helpers } = loadOperatorConfig(clock);
    const path = ".obsidian/hotkeys.json";
    const v0 = '{"a":1}';
    const v1 = '{"a":2}';
    const v2 = '{"a":3}';
    const { plugin } = createPluginHarness(helpers, {
      useRefCount,
      diskFiles: {
        [path]: { content: v0, mtime: 100, hash: helpers.hashContent(v0) },
      },
    });

    // Write #1 finishes at t=0 -> release scheduled for t=800
    await operatorConfig.receiveConfigSyncModify({
      path,
      content: v1,
      contentHash: helpers.hashContent(v1),
      mtime: 200,
      ctime: 100,
    }, plugin);
    assert.equal(plugin.ignoredConfigFiles.has(path), true);

    // At t=500ms, Write #2 arrives for the same path -> cancels Write #1's timer, schedules new release for t=1300
    await clock.advanceBy(500);
    assert.equal(plugin.ignoredConfigFiles.has(path), true);
    await operatorConfig.receiveConfigSyncModify({
      path,
      content: v2,
      contentHash: helpers.hashContent(v2),
      mtime: 300,
      ctime: 100,
    }, plugin);
    assert.equal(plugin.ignoredConfigFiles.has(path), true);
    if (useRefCount) {
      assert.equal(plugin.ignoredConfigFileCounts.get(path), 1, "canceled timer must not leak refcount");
    }

    // Advance to t=900ms (past Write #1's original t=800ms deadline, before Write #2's t=1300ms deadline)
    await clock.advanceBy(400);
    assert.equal(plugin.ignoredConfigFiles.has(path), true, `must not prematurely remove at t=900ms (useRefCount=${useRefCount})`);

    // Cancel pending reloadTimer (scheduled for t=1500ms) only AFTER checking t=1300ms, or check before t=1500ms:
    // Advance to t=1300ms (+400ms) -> Write #2's delayed release fires cleanly!
    await clock.advanceBy(400);
    assert.equal(plugin.ignoredConfigFiles.has(path), false, `must release cleanly at t=1300ms (useRefCount=${useRefCount})`);
    if (useRefCount) {
      assert.equal(plugin.ignoredConfigFileCounts.has(path), false);
    }

    operatorConfig.cleanupConfigReloadTimer();
  }
});

test("configReload re-ignores all updated paths during reload and keeps them ignored for 1200ms afterward", async () => {
  const clock = createFakeClock();
  const { operatorConfig, helpers } = loadOperatorConfig(clock);
  const appJson = ".obsidian/app.json";
  const snippetCss = ".obsidian/snippets/custom.css";
  const pluginMain = ".obsidian/plugins/demo-plugin/main.js";
  const initialApp = '{"tabSize":2}';
  const updatedApp = '{"tabSize":4}';

  const { plugin, disk, sentMessages, reloadEvents } = createPluginHarness(helpers, {
    enabledPlugins: ["demo-plugin"],
    diskFiles: {
      [appJson]: { content: initialApp, mtime: 100, hash: helpers.hashContent(initialApp) },
    },
    onReloadConfig: async (p, d) => {
      // Simulate Obsidian reformatting app.json during reloadConfig() and emitting a raw event
      d.set(appJson, { content: '{\n  "tabSize": 4\n}\n', mtime: 500, ctime: 100, size: 19 });
      await operatorConfig.configModify(appJson, p, true);
    },
  });

  await operatorConfig.receiveConfigSyncModify({
    path: appJson,
    content: updatedApp,
    contentHash: helpers.hashContent(updatedApp),
    mtime: 200,
    ctime: 100,
  }, plugin);
  await operatorConfig.receiveConfigSyncModify({
    path: snippetCss,
    content: "body { color: red; }",
    contentHash: helpers.hashContent("body { color: red; }"),
    mtime: 200,
    ctime: 100,
  }, plugin);
  await operatorConfig.receiveConfigSyncModify({
    path: pluginMain,
    content: "module.exports = {};",
    contentHash: helpers.hashContent("module.exports = {};"),
    mtime: 200,
    ctime: 100,
  }, plugin);

  // At t=800ms, the initial write-release timers expire (before the 1000ms reloadTimer fires)
  await clock.advanceBy(800);
  assert.equal(plugin.ignoredConfigFiles.has(appJson), false);
  assert.equal(plugin.ignoredConfigFiles.has(snippetCss), false);
  assert.equal(plugin.ignoredConfigFiles.has(pluginMain), false);

  // At t=1000ms (+200ms), configReload fires -> MUST re-ignore all updated paths BEFORE reloadConfig/readSnippets/disablePlugin/enablePlugin
  await clock.advanceBy(200);
  assert.ok(reloadEvents.some(e => e.type === "reloadConfig"));
  assert.ok(reloadEvents.some(e => e.type === "readSnippets"));
  assert.ok(reloadEvents.some(e => e.type === "disablePlugin" && e.id === "demo-plugin"));
  assert.ok(reloadEvents.some(e => e.type === "enablePlugin" && e.id === "demo-plugin"));

  for (const ev of reloadEvents) {
    assert.equal(ev.ignoredDuringReload.has(appJson), true, `${ev.type} must run with app.json ignored`);
    assert.equal(ev.ignoredDuringReload.has(snippetCss), true, `${ev.type} must run with snippet ignored`);
    assert.equal(ev.ignoredDuringReload.has(pluginMain), true, `${ev.type} must run with plugin main.js ignored`);
  }
  assert.equal(sentMessages.length, 0, "rewrite during reloadConfig must not echo back");

  // At t=2199ms (+1199ms after reload): STILL ignored during the 1200ms post-reload window
  await clock.advanceBy(1199);
  assert.equal(plugin.ignoredConfigFiles.has(appJson), true);
  assert.equal(plugin.ignoredConfigFiles.has(snippetCss), true);
  assert.equal(plugin.ignoredConfigFiles.has(pluginMain), true);

  // Simulate delayed plugin rewrite at +1199ms -> still suppressed!
  disk.set(appJson, { content: '{\n  "tabSize": 4,\n  "reformatted": true\n}', mtime: 600, ctime: 100, size: 42 });
  await operatorConfig.configModify(appJson, plugin, true);
  assert.equal(sentMessages.length, 0, "delayed post-reload rewrite within 1200ms must not echo back");

  // At t=2200ms (+1ms): 1200ms post-reload release timers fire cleanly!
  await clock.advanceBy(1);
  assert.equal(plugin.ignoredConfigFiles.has(appJson), false);
  assert.equal(plugin.ignoredConfigFiles.has(snippetCss), false);
  assert.equal(plugin.ignoredConfigFiles.has(pluginMain), false);
  assert.equal(plugin.ignoredConfigFileCounts.size, 0);
});

test("cleanupConfigReloadTimer clears all pending reload and delayed-release timers cleanly", async () => {
  const clock = createFakeClock();
  const { operatorConfig, helpers } = loadOperatorConfig(clock);
  const path1 = ".obsidian/app.json";
  const path2 = ".obsidian/appearance.json";
  const { plugin, reloadEvents } = createPluginHarness(helpers);

  await operatorConfig.receiveConfigSyncModify({
    path: path1,
    content: '{"a":1}',
    contentHash: helpers.hashContent('{"a":1}'),
    mtime: 200,
    ctime: 100,
  }, plugin);
  await operatorConfig.receiveConfigSyncModify({
    path: path2,
    content: '{"cssTheme":""}',
    contentHash: helpers.hashContent('{"cssTheme":""}'),
    mtime: 200,
    ctime: 100,
  }, plugin);

  // Should have active timers: 1 reloadTimer + 2 delayed-release timers
  assert.equal(clock.activeCount(), 3);
  assert.equal(plugin.ignoredConfigFiles.size, 2);

  // Cleanup on unload must cancel every timer and release ignored tracking
  operatorConfig.cleanupConfigReloadTimer();
  assert.equal(clock.activeCount(), 0, "all pending timers must be cleared");
  assert.equal(plugin.ignoredConfigFiles.size, 0, "ignoredConfigFiles must be released on cleanup");
  assert.equal(plugin.ignoredConfigFileCounts.size, 0);

  // Advancing time well past both 800ms and 1000ms must trigger nothing
  await clock.advanceBy(5000);
  assert.equal(reloadEvents.length, 0);
  assert.equal(clock.activeCount(), 0);
});

test("local configModify releases ignoredConfigFiles synchronously so consecutive user edits are not lost", async () => {
  const clock = createFakeClock();
  const { operatorConfig, helpers } = loadOperatorConfig(clock);
  const path = ".obsidian/app.json";
  const { plugin, disk, sentMessages } = createPluginHarness(helpers, {
    diskFiles: {
      [path]: { content: '{"v":1}', mtime: 100 },
    },
  });

  await operatorConfig.configModify(path, plugin, true);
  assert.equal(sentMessages.length, 1);
  assert.equal(plugin.ignoredConfigFiles.has(path), false, "local configModify must not hold delayed ignore");

  // Accept a new edit immediately, but wait for the one path-only ACK before sending it.
  disk.set(path, { content: '{"v":2}', mtime: 101, ctime: 100, size: 7 });
  await operatorConfig.configModify(path, plugin, true);
  assert.equal(sentMessages.length, 1);
  await operatorConfig.receiveConfigModifyAck({ path }, plugin);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sentMessages.length, 2, "consecutive user edit immediately after upload must not be dropped");
  assert.equal(sentMessages.at(-1).data.content, '{"v":2}');
});

function versionHarness() {
  const clock = createFakeClock();
  const { operatorConfig: api, helpers } = loadOperatorConfig(clock);
  const path = ".obsidian/app.json";
  const ctx = createPluginHarness(helpers, { diskFiles: { [path]: { content: "B", mtime: 200 } } });
  const { plugin, disk } = ctx;
  const snapshots = [], completions = [], releases = [], decisions = [], reconnects = [];
  plugin.configHashManager.setFileHash = (...args) => snapshots.push(args);
  plugin.configConflictManager = { has: () => false, isBlocked: () => false, handleModifyAck: (...args) => decisions.push(args) };
  plugin.recordSyncCompleted = (...args) => completions.push(args);
  plugin.concurrencyLimiter.releaseSlot = key => releases.push(key);
  plugin.websocket.forceReconnect = reason => reconnects.push(reason);
  const edit = (content, mtime) => disk.set(path, { content, mtime, ctime: 100, size: Buffer.byteLength(content) });
  const ack = async () => {
    await api.receiveConfigModifyAck({ path }, plugin);
    await new Promise(resolve => setImmediate(resolve));
  };
  return { ...ctx, api, clock, hash: helpers.hashContent, path, snapshots, completions, releases, decisions, reconnects, edit, ack };
}

test("a pending config snapshot owns its metadata, slot and manual acknowledgement", async () => {
  const { api, path, plugin, edit, ack, snapshots, sentMessages, releases, decisions, hash } = versionHarness();
  await api.configModify(path, plugin);
  edit("C", 201);
  await api.configModify(path, plugin);
  edit("newest", 202);
  await api.configModify(path, plugin);
  await api.receiveConfigSyncMtime({ path, mtime: 300 }, plugin);
  await api.receiveConfigDeleteAck({ path }, plugin);
  assert.equal(await api.configModify(path, plugin, false, undefined, () => true), false);
  assert.deepEqual(releases, []);
  assert.deepEqual(snapshots, []);
  assert.equal(plugin.pendingConfigModifies.get(path), hash("B"));
  await ack();
  assert.deepEqual(snapshots, [[path, hash("B"), 200, 1]]);
  assert.deepEqual(sentMessages.map(row => row.data.content), ["B", "newest"]);
  assert.deepEqual(releases, [path]);
  await ack();
  assert.deepEqual(decisions, []);
  assert.equal(await api.configModify(path, plugin, false, undefined, bytes => bytes === "newest"), true);
  await ack();
  assert.deepEqual(decisions, [[path, hash("newest")]]);
  await ack();
  assert.equal(releases.length, 3, "duplicate ACK without an owner must not release another slot");
});

test("NeedPush waits for live ACK and only its own ACK advances the correct page", async () => {
  const { api, path, plugin, ack, edit, sentMessages, completions } = versionHarness();
  await api.configModify(path, plugin);
  const upload = api.receiveConfigUpload({ path, pageIndex: 7, context: "ctx-1" }, plugin);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(api.hasPendingConfigUploadWait(plugin), true, "NeedPush must expose its live-write wait");
  edit("next", 201);
  assert.equal(sentMessages.length, 1);
  await ack();
  await upload;
  assert.equal(api.hasPendingConfigUploadWait(plugin), false);
  assert.deepEqual(sentMessages.map(row => row.data.content), ["B", "next"]);
  assert.equal(plugin.syncState.pendingConfigPushPaths.has(path), true);
  assert.deepEqual(completions, []);
  edit("last", 202);
  await api.configModify(path, plugin);
  await ack();
  assert.deepEqual(completions, [["setting", 7, "ctx-1"]]);
  assert.equal(sentMessages.at(-1).data.content, "last");
  await ack();
  assert.equal(completions.length, 1);
  assert.equal(plugin.syncState.appliedConfig.upload, 1);
});

test("a config ACK timeout only requires reconnect on a same-path retry with the ACK still missing", async () => {
  const { api, clock, path, plugin, ack, edit, sentMessages, completions, reconnects, snapshots } = versionHarness();
  plugin.liveAckTimeoutMs = 50;
  await api.receiveConfigUpload({ path, pageIndex: 9, context: "ctx-1" }, plugin);
  await clock.advanceBy(50);
  assert.deepEqual(completions, [["setting", 9, "ctx-1"]]);
  assert.equal(plugin.configSyncTasks.failed, 1);
  assert.equal(plugin.syncState.pendingConfigPushPaths.size, 0);
  assert.equal(reconnects.length, 0);
  await ack();
  assert.deepEqual(snapshots, []);
  edit("next", 201);
  await api.configModify(path, plugin);
  assert.equal(reconnects.length, 0);
  await clock.advanceBy(50);
  edit("last", 202);
  assert.equal(await api.configModify(path, plugin), false);
  assert.equal(reconnects.length, 1);
  assert.equal(sentMessages.length, 2);
  plugin.websocket.ws = { readyState: 1 };
  assert.equal(await api.configModify(path, plugin), true);
  await ack();
  assert.equal(snapshots.length, 1);
  assert.equal(sentMessages.at(-1).data.content, "last");
});

test("disconnect wakes a waiting NeedPush and cancels the previous session's queued edits", async () => {
  const { api, clock, path, plugin, ack, edit, sentMessages, snapshots } = versionHarness();
  await api.configModify(path, plugin);
  edit("next", 201);
  await api.configModify(path, plugin);
  const upload = api.receiveConfigUpload({ path, pageIndex: 2, context: "ctx-1" }, plugin);
  await new Promise(resolve => setImmediate(resolve));
  plugin.websocket.ws = { readyState: 1 };
  api.clearAllConfigAckWatchdogs(plugin);
  await upload;
  await ack();
  assert.equal(sentMessages.length, 1);
  assert.deepEqual(snapshots, []);
  assert.equal(clock.activeCount(), 0);
  assert.equal(await api.configModify(path, plugin), true);
  await ack();
  assert.equal(sentMessages.at(-1).data.content, "next");
});

test("virtual config updates retain only the latest successor value until acknowledgement", async () => {
  const { api, plugin, sentMessages, snapshots, hash } = versionHarness();
  const path = "_localStorage/test.json";
  plugin.localStorageManager.pathToKey = () => "test";
  plugin.localStorageManager.getKeys = () => ["test"];
  for (const value of ["one", "two", "latest"]) {
    plugin.localStorageManager.getItemValue = () => value;
    await api.configModify(path, plugin, false, value);
  }
  assert.equal(sentMessages.length, 1);
  await api.receiveConfigModifyAck({ path }, plugin);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sentMessages.map(row => row.data.content), ["one", "latest"]);
  assert.deepEqual(snapshots, [[path, hash("one"), 1_000_000, 3]]);
});

test("delayed configuration reload does not apply stale settings over a new local save",async()=>{
  const clock=createFakeClock();
  const {operatorConfig,helpers}=loadOperatorConfig(clock);
  const {plugin,disk}=createPluginHarness(helpers);
  const path=".obsidian/app.json",applied=[],rechecked=[];
  plugin.app.vault.setConfig=(...args)=>applied.push(args);
  plugin.websocket.isAuth=true;
  plugin.configManager.handleRawEvent=async p=>rechecked.push(p);
  await operatorConfig.receiveConfigSyncModify({path,content:'{"x":1}',contentHash:helpers.hashContent('{"x":1}'),mtime:100},plugin);
  await clock.advanceBy(900);
  disk.set(path,{content:'{"x":2}',mtime:200,size:7});
  await clock.advanceBy(1300);
  assert.deepEqual(applied,[]);
  assert.deepEqual(rechecked,[path]);
  operatorConfig.cleanupConfigReloadTimer();
});
