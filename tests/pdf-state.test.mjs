import assert from "node:assert/strict";
import { test } from "node:test";
import { helpers, loadModule, makePlugin, moduleStubs, noop, op, opConfig } from "./simulation-fixture.mjs";

const { LocalStorageManager } = loadModule("src/lib/storage/local_storage_manager.ts", id => moduleStubs[id] ?? {});
const { SmartSync } = loadModule("src/lib/sync/smart_sync.ts", id => moduleStubs[id] ?? {});
const key = "pdfjs.history";
const path = "_localStorage/" + key;
const upload = op.receiveOperators.get("SettingSyncNeedUpload");
const tick = () => new Promise(resolve => setImmediate(resolve));

function setup(t, settings = {}) {
  const p = makePlugin([], {configSyncEnabled: true, pdfSyncEnabled: true, ...settings});
  p.localStorageManager = new LocalStorageManager(p);
  p.websocket.ws = {readyState: 1};
  p.websocket.isConnected = () => true;
  p.app.vault.adapter.exists = async dir => dir === ".obsidian";
  p.store.set(key, "page 1");
  p.completed = [];
  p.recordSyncCompleted = (...args) => p.completed.push(args);
  t.after(() => {
    opConfig.clearAllConfigAckWatchdogs(p);
    p.smartSync?.stop();
    p.progressTracker.dispose();
  });
  return p;
}

for (const offlineDeleteSyncEnabled of [false, true]) {
  test("queued PDF edits remain present on indexed sync, offline deletion " + offlineDeleteSyncEnabled, async t => {
    const p = setup(t, {smartSync: true, backgroundAudit: true, offlineDeleteSyncEnabled});
    p.registerEvent = p.registerInterval = p.app.vault.on = noop;
    p.localStorageManager.getMetadata = field => field === "isInitSync" ? true : 100;
    const smart = p.smartSync = new SmartSync(p, noop);
    smart.start();
    smart.connect();
    smart.begin("base", true, true, false);
    smart.configCandidates("base", true);
    smart.finish("base", true);
    p.isFirstSync = true;
    await p.localStorageManager.checkChanges();
    await tick();
    p.store.set(key, "page 2");
    await p.localStorageManager.checkChanges();
    await tick();
    await opConfig.receiveConfigModifyAck({path}, p);
    await tick();
    await opConfig.receiveConfigModifyAck({path}, p);
    assert.deepEqual(p.sent.filter(m => m.action === "SettingModify").map(m => m.data.content), ["page 1", "page 2"]);
    assert.equal(p.configHashManager.getPathHash(path), helpers.hashContent("page 2"));
    p.configHashManager.wasConfirmed = (file, hash) => p.configHashManager.getPathHash(file) === hash;
    const probes = [];
    p.app.vault.adapter.exists = async file => { probes.push(file); return false; };
    await op.handleSync(p, true, "auto", undefined, false, false);
    const inventory = p.sent.find(m => m.action === "SettingSync").data;
    assert.equal(p.lastConfigScanStats.indexed, true);
    assert.ok(!probes.includes(path));
    assert.equal(inventory.settings.length, 0);
    assert.ok(!inventory.delSettings?.length && !inventory.missingSettings?.length);
    assert.ok(!p.pendingDeleteConfigPaths.has(path));
  });
}

test("manual PDF inventory sends metadata only, requested content completes on ACK", async t => {
  const p = setup(t, {manualSyncEnabled: true});
  await p.localStorageManager.getStorageConfigs();
  p.store.set(key, "page 9");
  await op.handleSync(p, true);
  const item = p.sent.find(m => m.action === "SettingSync").data.settings[0];
  assert.equal(item.path, path);
  assert.ok(!("content" in item) && !("text" in item));
  const context = p.activeSyncContext;
  await upload({path, context, pageIndex: 3}, p);
  const sent = p.sent.find(m => m.action === "SettingModify").data;
  assert.equal(sent.content, "page 9");
  assert.equal(sent.contentHash, item.contentHash);
  assert.equal(sent.mtime, item.mtime);
  assert.ok(p.pendingConfigPushPaths.has(path));
  assert.equal(p.completed.length, 0);
  await opConfig.receiveConfigModifyAck({path}, p);
  assert.deepEqual(p.completed, [["setting", 3, context]]);
  assert.equal(p.configSyncTasks.failed, 0);
  assert.ok(!p.pendingConfigPushPaths.has(path) && !p.pendingConfigModifies.has(path));
});

test("missing or unsent PDF uploads fail instead of acknowledging content", async t => {
  for (const missing of [false, true]) {
    const p = setup(t);
    if (missing) p.store.delete(key);
    else p.websocket.SendMessage = async () => false;
    await upload({path, pageIndex: 0}, p);
    assert.equal(p.completed.length, 1);
    assert.equal(p.configSyncTasks.failed, 1);
    assert.equal(p.configHashManager.getPathHash(path), null);
    assert.ok(!p.pendingConfigPushPaths.has(path));
  }
});

test("PDF upload respects enabled keys, read-only mode and the allowlist", async t => {
  const p = setup(t);
  p.store.set("secret", "private");
  const reads = [];
  p.app.loadLocalStorage = key => { reads.push(key); return p.store.get(key) ?? null; };
  await upload({path: "_localStorage/secret"}, p);
  p.settings.pdfSyncEnabled = false;
  await upload({path}, p);
  p.settings.pdfSyncEnabled = true;
  p.settings.readonlySyncEnabled = true;
  await upload({path}, p);
  assert.deepEqual(reads, []);
  assert.deepEqual(p.sent, []);
});

test("virtual config updates require verified localStorage persistence", async t => {
  const p = setup(t);
  p.app.saveLocalStorage = () => { throw Error("quota"); };
  assert.equal(await p.localStorageManager.handleReceivedUpdate(path, "page 2"), false);
  assert.equal(p.localStorageManager.getItemValue(key), "page 1");
  assert.equal(p.localStorageManager.handleReceivedDelete(path), false);
  assert.equal(p.localStorageManager.getItemValue(key), "page 1");
  // Even a non-throwing but ineffective saver must be rejected by readback.
  p.app.saveLocalStorage = () => {};
  assert.equal(await p.localStorageManager.handleReceivedUpdate(path, "page 2"), false);
  assert.equal(p.localStorageManager.handleReceivedDelete(path), false);
  p.app.saveLocalStorage = (k, v) => { if (v === null) p.store.delete(k); else p.store.set(k, v); };
  assert.equal(await p.localStorageManager.handleReceivedUpdate(path, "page 2"), true);
  assert.equal(p.localStorageManager.getItemValue(key), "page 2");
  assert.equal(p.localStorageManager.handleReceivedDelete(path), true);
  assert.equal(p.localStorageManager.getItemValue(key), null);
});
