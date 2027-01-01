import { waveModules } from "./wave-fixture.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const receivedLogs = [];
const cancelledConfigWrites = [];
const clearedFolderDeletes = [];
const root = path.resolve(import.meta.dirname, "..");
const sourcePath = path.join(root, "src", "lib", "sync", "websocket_manager.ts");
const source = fs.readFileSync(sourcePath, "utf8");

const transpiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
  fileName: sourcePath,
}).outputText;

const module = { exports: {} };
const handlers = new Map();
const rounds = [];
const requireStub = (id) => {
  if (Object.hasOwn(waveModules, id)) return waveModules[id];
  switch (id) {
    case "obsidian":
      return {
        moment: Object.assign(() => ({ format: () => "" }), { locale: () => "zh-cn" }),
        Platform: {},
        normalizePath: (p) => p,
      };
    case "../utils/helpers":
      return {
        dump: () => undefined,
        isPathExcluded: () => false,
        isFolderSyncPathExcluded: () => false,
        configIsPathExcluded: () => false,
        addRandomParam: (value) => value,
        showSyncNotice: () => undefined,
        safeStringify: (v) => String(v),
        getPluginDir: () => ".obsidian/plugins/fast-note-sync",
        hashContent: (s) => s,
      };
    case "./operator_file":
      return {
        handleFileChunkDownload: () => undefined,
        BINARY_PREFIX_FILE_SYNC: "00",
        clearUploadQueue: () => undefined,
        clearAllFileAckWatchdogs: () => undefined,
        receiveFileUploadSessionNotFound: () => undefined,
        resetFileDownloadSessions: () => undefined,
      };
    case "./operator_note":
      return {
        clearAllNoteAckWatchdogs: () => undefined,
      };
    case "./operator_config":
      return {
        cancelConfigWrite: (plugin, path) => cancelledConfigWrites.push(path),
        clearAllConfigAckWatchdogs: () => undefined,
      };
    case "./operator_folder":
      return {
        clearPendingFolderRenames: () => undefined,
        clearPendingFolderRenamePath: () => undefined,
        clearPendingFolderDeletePath: (_plugin, path) => clearedFolderDeletes.push(path),
      };
    case "../../pb/protobuf_mapper":
      return {
        enSendDTOToProtobuf: () => null,
        deReceivePacket: () => null,
      };
    case "./operator":
      return {
        receiveOperators: handlers,
        handleSync: (plugin, incremental, mode, direction) => {
          rounds.push([incremental, mode, direction]);
          plugin.syncState.activeSyncContext = "one-shot";
          plugin.syncState.direction = direction;
        },
        startupSync: () => rounds.push("quick"),
        startupInventorySync: () => rounds.push("inventory"),
        startupFullSync: () => rounds.push("full"),
        settleAllBatchSendSessionsOnClose: () => undefined,
      };
    case "./sync_log_manager":
      return { SyncLogManager: { getInstance: () => ({ logReceivedMessage: (...args) => receivedLogs.push(args), logSentMessage: () => undefined }) } };
    case "./websocket_action":
      return {
        ClientReceiveAuth: "Authorization",
        NoteReceiveModify: "NoteModify",
        NoteReceiveDelete: "NoteDelete",
        NoteReceiveRename: "NoteRename",
        FileReceiveUploadCheck: "FileUploadCheck",
        FileReceiveDelete: "FileDelete",
        FileReceiveRename: "FileRename",
        FolderReceiveModify: "FolderModify",
        FolderReceiveDelete: "FolderDelete",
        FolderReceiveRename: "FolderRename",
        SettingReceiveModify: "SettingModify",
        SettingReceiveDelete: "SettingDelete",
      };
    case "./websocket_client":
      return { WebSocketClient: class { registerBinaryHandler() {} notifyActivity() {} } };
    case "../utils/types":
      return { CLIENT_TYPE: "ObsidianPlugin" };
    case "../../i18n/lang":
      return { $: (key) => key };
    case "../../views/version-blocked-modal": return { VersionBlockedModal: class { open() {} } };
    default:
      throw new Error(`Unexpected require: ${id}`);
  }
};

vm.runInNewContext(transpiled, {
  require: requireStub,
  module,
  exports: module.exports,
  console,
  TextDecoder,
  window: { setTimeout, clearTimeout, sessionStorage: { removeItem() {} } },
  setTimeout,
  clearTimeout,
}, { filename: sourcePath });

const { formatAuthorizationError } = module.exports;

assert.equal(typeof formatAuthorizationError, "function");

const missingMessage = formatAuthorizationError({ code: 308 });
assert.match(missingMessage, /Code=308/);
assert.match(missingMessage, /Session expired or token has been revoked/);
assert.match(missingMessage, /Please re-import the API configuration/);
assert.doesNotMatch(missingMessage, /undefined/);

const rotated = formatAuthorizationError({ code: 308, details: ["Token has been rotated"] });
assert.match(rotated, /Details=Token has been rotated/);
assert.match(rotated, /Please re-import the API configuration/);

const scopeRestricted = formatAuthorizationError({ code: 315, message: undefined, details: "Permission denied: Handshake" });
assert.match(scopeRestricted, /Authorization token scope is restricted/);
assert.match(scopeRestricted, /Details=Permission denied: Handshake/);
assert.doesNotMatch(scopeRestricted, /Please re-import/);
assert.doesNotMatch(scopeRestricted, /undefined/);

// Exercise the same dispatcher as a paginated wire response. Skipped work must
// advance the page watermark, but broadcasts and stale rounds must not.
const stateModule = { exports: {} };
vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(root, "src/lib/sync/sync_state.ts"), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText,
  { require: requireStub, module: stateModule, exports: stateModule.exports });
const state = new stateModule.exports.SyncState();
const completed = [];
const applied = [];
const manager = new module.exports.WebSocketManager({
  syncState: state, settings: { vault: "preview" },
  recordSyncCompleted: (type, page) => completed.push([type, page]),
});
function dispatch(action, context = "round", pageIndex = 2) {
  handlers.set(action, () => applied.push(action));
  manager.handleStructuredMessage(action, { code: 200, data: {}, context, pageIndex });
}
state.activeSyncContext = "round";
state.direction = "pull";
for (const action of ["NoteSyncNeedPush", "FileUpload", "FolderSyncDelete", "FileSyncDelete"]) dispatch(action);
assert.deepEqual(completed, [["note", 1], ["file", 1], ["folder", 1], ["file", 1]]);
assert.equal(manager.Send("NoteModify", {}), false);
assert.equal(await manager.SendMessage("FolderModify", {}), false);
assert.equal(await manager.SendBinary(new Uint8Array(), "00"), "cancelled");
dispatch("NoteSyncModify");
dispatch("FileSyncUpdate");
state.direction = "push";
for (const action of ["NoteSyncModify", "FileSyncUpdate", "NoteSyncMtime", "FolderSyncModify"]) dispatch(action);
dispatch("NoteSyncDelete", "", 0);
dispatch("FileSyncUpdate", "old");
assert.equal(completed.length, 8);
dispatch("NoteSyncNeedPush");
dispatch("FileUpload");
dispatch("FileUploadAck");
dispatch("NoteSyncEnd");
assert.deepEqual(applied, ["NoteSyncModify", "FileSyncUpdate", "NoteSyncNeedPush", "FileUpload", "FileUploadAck", "NoteSyncEnd"]);
state.activeSyncContext = null;
assert.equal(state.direction, undefined);
dispatch("NoteSyncModify", "", 0);
assert.equal(applied.at(-1), "NoteSyncModify");
state.activeSyncContext = "new";
state.direction = "pull";
state.activeSyncContext = "superseding";
assert.equal(state.direction, undefined);

// Discard stale or cross-vault errors before touching the failure log.
receivedLogs.length = 0;
manager.handleStructuredMessage("NoteSync", {code:500,context:"old"});
manager.handleStructuredMessage("NoteSync", {code:500,context:"superseding",vault:"other"});
assert.equal(receivedLogs.length,0);
manager.handleStructuredMessage("NoteSyncModify", {code:200,context:"superseding",vault:"preview"});
assert.equal(receivedLogs.length,1);
manager.handleStructuredMessage("Authorization", {code:308});
assert.equal(receivedLogs.at(-1)[1].code,308);

// Only an error for the current upload may retire its path-only ACK reservation.
{
  const syncState = new stateModule.exports.SyncState();
  syncState.activeSyncContext = "current";
  const released = [], settled = [];
  const ws = new module.exports.WebSocketManager({
    syncState, settings: { vault: "v" }, configSyncTasks: { failed: 0 },
    concurrencyLimiter: { releaseSlot: key => released.push(key) },
    recordSyncCompleted: (type, index) => settled.push([type, index]),
  });
  const key = ".obsidian/app.json";
  const failure = { code: 500, context: "current", vault: "v", data: { path: key } };
  ws.handleStructuredMessage("SettingModifyAck", { ...failure, context: "old" });
  ws.handleStructuredMessage("SettingModify", { ...failure, vault: "other" });
  assert.deepEqual(released, []);
  ws.handleStructuredMessage("SettingDeleteAck", failure);
  assert.deepEqual(cancelledConfigWrites, []);
  syncState.pendingConfigPushPaths.add(key);
  syncState.pendingConfigPushPageIndex.set(key, 3);
  ws.handleStructuredMessage("SettingModifyAck", failure);
  ws.handleStructuredMessage("SettingModify", { ...failure, code: 530 });
  assert.deepEqual(cancelledConfigWrites, [key, key]);
  assert.deepEqual(released, [key, key, key]);
  assert.deepEqual(settled, [["setting", 3]]);
}

// Repeated success frames on one socket must not reconnect the watchers.
{
  const ws = new module.exports.WebSocketManager({syncState: new stateModule.exports.SyncState(),
    settings:{vault:"v"}, localStorageManager:{getMetadata:() => "",setMetadata:() => {}}});
  let starts = 0;
  ws.client.notifyStatusChange = () => {};
  ws.sendClientInfo = () => {};
  ws.StartHandle = () => starts++;
  const auth = () => ws.handleStructuredMessage("Authorization",{code:200,data:{}});
  auth(); auth();
  assert.equal(starts,1);
  ws.client.isAuth = false; // new socket
  auth();
  assert.equal(starts,2);
}

// A reconnect preserves the selected scan depth, even in manual mode.
for (const [pending, manualSyncEnabled, expected] of [
  [null, false, ["quick"]], [null, true, []],
  ["quick", true, ["quick"]], ["inventory", true, ["inventory"]], ["full", true, ["full"]],
]) {
  const syncState = new stateModule.exports.SyncState();
  syncState.pendingSyncType = pending;
  const ws = new module.exports.WebSocketManager({
    syncState, fileHashManager: { isReady: () => true },
    settings: { manualSyncEnabled, api: "http://localhost", apiToken: "test", vault: "test", syncEnabled: true },
  });
  Object.assign(ws.client, { isRegister: true, isAuth: true, isConnected: () => true });
  await ws.StartHandle();
  assert.deepEqual(rounds.splice(0), expected);
  assert.equal(syncState.pendingSyncType, null);
}

// Paused sessions must not run default startup sync before or after either direction.
for (const direction of ["pull", "push"]) {
  const syncState = new stateModule.exports.SyncState();
  const ws = new module.exports.WebSocketManager({
    syncState, fileHashManager: { isReady: () => true },
    settings: { api: "http://localhost", apiToken: "test", vault: "test", syncEnabled: true },
  });
  const client = ws.client;
  Object.assign(client, {
    isRegister: false,
    register() { this.isRegister = true; },
    unRegister(stop) { assert.equal(stop, true); this.isRegister = this.isAuth = false; },
    isConnected() { return this.isRegister; },
    triggerReconnect() { throw new Error("unexpected auto reconnect"); },
  });
  syncState.pendingSyncType = "full";
  await ws.runOneWay(direction);
  assert.equal(ws.oneWayPending, true);
  assert.equal(syncState.pendingSyncType, null);
  client.isAuth = true;
  await ws.StartHandle();
  assert.deepEqual(rounds.splice(0), [[false, "note", direction]]);
  assert.equal(ws.isRegister, true);
  syncState.activeSyncContext = null;
  assert.equal(ws.oneWayPending, false);
  assert.equal(ws.isRegister, false);
  ws.triggerReconnect();
}

// One-way push SyncMtime acknowledges our own upload, releasing its slot and page.
{
  const syncState = new stateModule.exports.SyncState();
  syncState.activeSyncContext = "round";
  syncState.direction = "push";
  const released = [], settled = [];
  const ws = new module.exports.WebSocketManager({
    syncState, settings: { vault: "v" },
    progressTracker: { claimPageItem: () => true },
    concurrencyLimiter: { releaseSlot: key => released.push(key) },
    recordSyncCompleted: (type, index) => settled.push([type, index]),
  });
  syncState.pendingNotePushPaths.add("a.md");
  syncState.pendingNotePushPageIndex.set("a.md", 2);
  syncState.pendingNoteSendSnapshots.set("a.md", { hash: "h" });
  handlers.set("NoteSyncMtime", () => { throw new Error("push mtime ACK must not be applied as a download"); });
  ws.handleStructuredMessage("NoteSyncMtime", { code: 200, context: "round", pageIndex: 3, data: { path: "a.md" } });
  assert.equal(syncState.pendingNotePushPaths.has("a.md"), false);
  assert.equal(syncState.pendingNotePushPageIndex.has("a.md"), false);
  assert.equal(syncState.pendingNoteSendSnapshots.has("a.md"), false);
  assert.deepEqual(released, ["a.md"]);
  assert.deepEqual(settled, [["note", 2]]);
  syncState.direction = undefined;
  syncState.activeSyncContext = null;
}

// Folder delete errors clear the pending-delete marker so the next scan can retry.
{
  const syncState = new stateModule.exports.SyncState();
  syncState.activeSyncContext = "round";
  const ws = new module.exports.WebSocketManager({
    syncState, settings: { vault: "v" }, configSyncTasks: { failed: 0 }, folderSyncTasks: { failed: 0 },
    concurrencyLimiter: { releaseSlot: () => undefined },
    recordSyncCompleted: () => undefined,
  });
  ws.handleStructuredMessage("FolderDelete", { code: 500, vault: "v", context: "round", data: { path: "old-dir" } });
  assert.ok(clearedFolderDeletes.includes("old-dir"));
}

// A live SettingModify rejected with 530 drops the phantom pending config hash and requests retry.
{
  const syncState = new stateModule.exports.SyncState();
  const pending = new Map([[".obsidian/app.json", "h"]]);
  const saved = [], retried = [];
  const ws = new module.exports.WebSocketManager({
    syncState, settings: { vault: "v" }, configSyncTasks: { failed: 0 },
    pendingConfigModifies: pending,
    localStorageManager: { syncPathPrefix: "_localStorage/", savePending: (...args) => saved.push(args) },
    smartSync: { retryTransfer: (...args) => retried.push(args) },
    concurrencyLimiter: { releaseSlot: () => undefined },
    recordSyncCompleted: () => undefined,
  });
  ws.handleStructuredMessage("SettingModify", { code: 530, vault: "v", data: { path: ".obsidian/app.json" } });
  assert.equal(pending.has(".obsidian/app.json"), false);
  assert.deepEqual(retried, [[".obsidian/app.json", true]]);
  assert.ok(saved.some(([field]) => field === "pendingConfigModifies"));
}

console.log("WebSocket authorization and one-way sync assertions passed");

// Idle protection is local and sticky. Restart, ordinary reconnect and a
// connection-only setup retry must not silently grant permission to sync.
{
  const day = 86400000;
  const old = Date.now() - 8 * day;
  const values = new Map([["lastSyncSuccessTime", old]]);
  const create = () => {
    const plugin = {
      syncState: new stateModule.exports.SyncState(),
      app: { vault: { getName: () => "fixture" } },
      localStorageManager: {
        getMetadata: key => values.get(key),
        setMetadata: (key, value) => values.set(key, String(value)),
      },
    };
    const ws = new module.exports.WebSocketManager(plugin);
    ws.client.isRegister = true;
    ws.client.register = () => { ws.client.isRegister = true; };
    ws.unRegister = stop => { assert.equal(stop, true); ws.client.isRegister = false; };
    ws.refreshIdlePause();
    return { plugin, ws };
  };
  const { ws, plugin } = create();
  assert.equal(ws.isRegister, true, "disabled by default");
  values.set("idlePauseDays", "7");
  values.delete("lastSyncSuccessTime");
  ws.refreshIdlePause();
  assert.equal(ws.isRegister, true, "allow first sync");
  values.set("lastSyncSuccessTime", old);
  plugin.isSyncing = true;
  ws.refreshIdlePause();
  assert.equal(ws.isRegister, true, "do not abort in-flight work");
  plugin.isSyncing = false;
  assert.equal(ws.checkIdlePause(), true);
  assert.equal(ws.isRegister, false);
  values.set("idlePauseDays", "0");
  const restarted = create().ws;
  assert.equal(restarted.isRegister, false, "changing policy does not unlock a paused vault");
  await restarted.register();
  await restarted.resume(true);
  assert.equal(restarted.isRegister, false);
  values.set("idlePauseDays", "7");
  await restarted.resume();
  assert.equal(restarted.isRegister, true);
  assert.equal(values.get("lastSyncSuccessTime"), old);
  assert.equal(restarted.checkIdlePause(), false);
  restarted.clearIdleTimer();
  const later = create().ws;
  assert.equal(later.isRegister, true, "resume survives restart");
  values.set("idleResumeTime", old);
  values.set("lastSyncSuccessTime", Date.now());
  later.refreshIdlePause();
  assert.equal(later.isRegister, true, "success starts a fresh period");
  later.clearIdleTimer();
}

// Each error ACK owns at most one page, even if both legacy and normalized
// spellings exist. A context-less replay must not complete a second task.
for (const [kind, prefix, action] of [
  ["note", "Note", "NoteModifyAck"],
  ["file", "File", "FileUploadCheck"],
  ["setting", "Config", "SettingModifyAck"],
]) {
  const syncState = new stateModule.exports.SyncState();
  syncState.activeSyncContext = "active";
  const settled = [];
  const plugin = Object.assign(syncState, {
    syncState, settings: { vault: "v" },
    concurrencyLimiter: { releaseSlot() {} },
    recordSyncCompleted: (type, page) => settled.push([type, page]),
  });
  const ws = new module.exports.WebSocketManager(plugin);
  const paths = syncState["pending" + prefix + "PushPaths"];
  const pages = syncState["pending" + prefix + "PushPageIndex"];
  const tasks = syncState[kind === "setting" ? "configSyncTasks" : kind + "SyncTasks"];
  paths.add("a");
  paths.add("./a");
  pages.set("a", 0);
  pages.set("./a", 3);
  ws.cleanupCommitErrorState(action, "a", "./a", "active", 9, "warning");
  assert.equal(paths.size, 0);
  assert.equal(pages.size, 0);
  ws.handleStructuredMessage(action, { code: 500, data: {path: "a"} });
  assert.deepEqual(settled, [[kind, 0]]);
  assert.equal(tasks.failed, 1);
  assert.equal(tasks.warned, 1);

  paths.add("b");
  ws.handleStructuredMessage(action, {code: 500, context:"old", data:{path:"b"}});
  assert.equal(paths.has("b"), true);
  ws.handleStructuredMessage(action, {code: 500, context:"active", data:{path:"b"}});
  ws.handleStructuredMessage(action, {code: 500, context:"active", pageIndex:3, data:{path:"c"}});
  assert.deepEqual(settled, [[kind, 0], [kind, undefined], [kind, 2]]);
  assert.equal(tasks.failed, 3);
  assert.equal(tasks.warned, 1);
}
