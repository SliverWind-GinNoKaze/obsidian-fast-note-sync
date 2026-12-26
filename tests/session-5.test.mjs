import { waveModules } from "./wave-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const noop = () => {};
const stat = { type: "file", size: 1, mtime: 123, ctime: 100 };
class TFile { constructor(path) { this.path = path; this.stat = stat; } }
const notices = [];
const mocks = {
  obsidian: { TFile, normalizePath: p => p },
  "../../i18n/lang": { $: k => k },
  ...waveModules,
  "../utils/helpers": {
    dump: noop, dumpError: console.error, hashContent: String, hashContentAsync: String, hashFileWithSize: async () => ({ hash: "a", size: 1 }),
    getSafeCtime: s => s.ctime, isPathExcluded: () => false, isLargeBinarySyncRisk: () => false,
    isPathInConfigSyncDirs: p => p.startsWith(".obsidian/"),
    configIsPathExcluded: () => false, isInWhitelist: () => true,
    readFileSnapshot: async () => ({ ...stat, text: "a", hash: "a" }),
    showSyncNotice: (message, ms, opts) => notices.push(opts.tone),
  },
};
function load(name) {
  const source = readFileSync(new URL("../src/lib/sync/" + name + ".ts", import.meta.url), "utf8");
  const out = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  runInNewContext(out.outputText, {
    exports, require: id => mocks[id] ?? {}, window: { setTimeout: () => 1, clearTimeout: noop },
  }, {filename: name});
  return mocks["./" + name] = exports;
}
const { SyncState } = load("sync_state");
const { SyncLogManager } = load("sync_log_manager");
for (const name of ["operator_file", "operator_note", "operator_config", "websocket_action"]) load(name);
const { retrySingleFile } = load("operator");

for (const [path, action, ack] of [
  ["note.md", "NoteModify", "NoteModifyAck"],
  ["photo.jpg", "FileUploadCheck", "FileUploadAck"],
  [".obsidian/app.json", "SettingModify", "SettingModifyAck"],
]) {
  test("manual retry waits for " + ack + " before resolving failed logs", async () => {
    const state = new SyncState();
    const f = new TFile(path);
    let admit = false, sent = false;
    const attempts = [];
    const plugin = Object.assign(state, {
      syncState: state, settings: { vault: "sandbox", syncEnabled: true, configSyncEnabled: true },
      app: { vault: { getAbstractFileByPath: () => f, getFileByPath: () => f, read: async () => "a",
        adapter: { exists: async () => true, stat: async () => stat } } },
      lockManager: { withLock: (_, task) => task() },
      concurrencyLimiter: { waitForSlot: async () => admit, releaseSlot: noop },
      fileHashManager: { getPathHash: () => null, getValidHashEntry: () => ({hash: "a", size: 1}) },
      localStorageManager: { savePending: noop, syncPathPrefix: "__virtual__/" },
      getClientName: () => "sandbox", addIgnoredConfigFile: noop, removeIgnoredConfigFile: noop,
      websocket: { isAuth: true, isConnected: () => true, ws: {readyState: 1},
        SendMessage: async a => { attempts.push(a); return sent; } },
    });
    const logs = SyncLogManager.getInstance();
    logs.init(plugin);
    const entry = { path, type: "receive", vault: "sandbox" };
    const add = row => logs.addOrUpdateLog({...entry, ...row}, {skipPersist: true});
    add({id: path, action: "TransferRetry", status: "error", type: "info"});
    const resolved = () => !!logs.getLogs().find(row => row.id === path).resolvedAt;

    assert.equal(await retrySingleFile(plugin, path), false);
    assert.equal(notices.at(-1), "warning");
    assert.deepEqual(attempts, []);
    admit = true;
    assert.equal(await retrySingleFile(plugin, path), false);
    assert.deepEqual(attempts, [action]);
    assert.equal(resolved(), false);
    sent = true;
    assert.equal(await retrySingleFile(plugin, path), true);
    assert.equal(notices.at(-1), "info");
    assert.equal(resolved(), false);
    add({id: "error-" + path, action: ack, status: "error"});
    add({id: "other-" + path, action: ack, status: "success", vault: "other"});
    assert.equal(resolved(), false);
    add({id: "ok-" + path, action: ack, status: "success"});
    assert.equal(resolved(), true);
    logs.dispose();
  });
}
