import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const noop = () => {};
const day = 86400000;
let now = 200 * day;
const stubs = {
  "../utils/helpers": { dump: noop, dumpError: assert.fail },
  "../../i18n/lang": { $: key => key },
  "./operator_file": { failStalledFileDownloadSessions: noop, receiveFileSyncEnd: noop },
  "./operator_note": { receiveNoteSyncEnd: noop },
  "./sync_log_manager": { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: noop }) } },
  "../../views/confirm-modal": { ConfirmModal: class {
    constructor(app, _title, _body, _accept, _yes, _no, _warning, cancel) {
      this.open = () => { app.prompts++; cancel(); };
    }
  } },
};

function load(name) {
  const exports = {};
  const source = readFileSync(new URL("../src/lib/" + name + ".ts", import.meta.url), "utf8");
  runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, {
    exports, require: id => stubs[id] ?? {}, Date: { now: () => now },
    window: { setTimeout: () => 1, clearTimeout: noop, clearInterval: noop }, WebSocket: { OPEN: 1 },
  });
  return exports;
}

stubs["./websocket_action"] = load("sync/websocket_action");
const { SyncState } = load("sync/sync_state");
const { SyncProgressTracker } = load("sync/sync_progress_tracker");
const { LocalStorageManager } = load("storage/local_storage_manager");
const { resetRemoteSyncState } = load("settings/vault_name");
const { checkSyncCompletion, receiveOperators } = load("sync/operator");

function round(store, types) {
  const s = new SyncState();
  s.activeSyncContext = "ctx";
  const tracker = new SyncProgressTracker();
  tracker.reset(types);
  tracker.finishSearch();
  const p = Object.assign(s, {
    app: { prompts: 0, vault: { getName: () => "local" },
      loadLocalStorage: k => store.get(k) ?? null, saveLocalStorage: (k, v) => store.set(k, v) },
    syncState: s, settings: { vault: "remote", syncEnabled: true, configSyncEnabled: true },
    progressTracker: tracker, syncPageStateMap: new Map(), resetSyncTasks: () => s.resetSession(),
    statusBarManager: { updateConflictBadge: noop }, configManager: { flushPendingChanges: async () => {}, clearPendingChanges: noop },
    fileHashManager: { removeFileHashes: noop, flush: noop, clearAll: noop },
    websocket: { unRegister: noop, ws: { readyState: 1, bufferedAmount: 0 } },
    updateStatusBar: noop, sendSyncPageAck: noop,
  });
  p.localStorageManager = new LocalStorageManager(p);
  return p;
}

async function complete(store, types, failed = false) {
  const p = round(store, types);
  for (const type of types) p.progressTracker.recordUploadComplete(type);
  if (failed) p.noteSyncTasks.failed++;
  await checkSyncCompletion(p, undefined, now, "ctx");
  assert.equal(p.activeSyncContext, null);
  return p;
}

async function prompts(store, type) {
  const p = round(store, [type]);
  const action = type === "note" ? "NoteSyncEnd" : "FileSyncEnd";
  await receiveOperators.get(action)({ context: "ctx", needUploadCount: 1 }, p);
  return p.app.prompts;
}

test("config-only success preserves legacy upload guards across restarts while refreshing the dashboard", async () => {
  const store = new Map([["fns-lastSyncSuccessTime", String(now - 100 * day)]]);
  assert.equal(await prompts(store, "note"), 1);
  await complete(store, ["setting"]);
  const p = await complete(store, ["setting"]);
  assert.equal(p.localStorageManager.getMetadata("lastSyncSuccessTime"), now);
  assert.equal(await prompts(store, "note"), 1);
  assert.equal(await prompts(store, "file"), 1);
  resetRemoteSyncState(p);
  assert.equal(await prompts(store, "note"), 0);
  assert.equal(await prompts(store, "file"), 0);
});

test("a note round excluding cloud-preview attachments only advances the note guard", async () => {
  const store = new Map();
  await complete(store, ["folder", "note", "file"]);
  now += 100 * day;
  await complete(store, ["folder", "note"], true);
  assert.equal(await prompts(store, "note"), 1);
  await complete(store, ["folder", "note"]);
  assert.equal(await prompts(store, "note"), 0);
  assert.equal(await prompts(store, "file"), 1);
  await complete(store, ["folder", "note", "file"]);
  assert.equal(await prompts(store, "file"), 0);
});

test("a first config sync does not create a fictitious previous note or attachment upload", async () => {
  const store = new Map();
  await complete(store, ["setting"]);
  now += 100 * day;
  assert.equal(await prompts(store, "note"), 0);
  assert.equal(await prompts(store, "file"), 0);
});
