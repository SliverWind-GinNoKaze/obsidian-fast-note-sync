import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("../src/lib/sync/sync_log_manager.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});

function fixture(t) {
  const exports = {}, writes = [];
  const settings = { vault: "test", api: "server-a" };
  const files = new Map();
  const adapter = {
    append: async (path, lines) => { writes.push(lines); files.set(path, (files.get(path) ?? "") + lines); },
    exists: async path => files.has(path),
    stat: async path => files.has(path) ? { size: Buffer.byteLength(files.get(path)) } : null,
    read: async path => files.get(path),
    remove: async path => files.delete(path),
    rename: async (from, to) => { files.set(to, files.get(from)); files.delete(from); },
  };
  const redaction = {};
  runInNewContext(ts.transpileModule(readFileSync(new URL("../src/lib/utils/redact_log.ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, { exports: redaction });
  const mocks = {
    "../utils/redact_log": redaction,
    obsidian: { moment: () => ({ format: () => "now" }) },
    "../utils/helpers": { dumpError: assert.fail, getPluginDir: () => ".test/plugins/fns" },
  };
  runInNewContext(outputText, {
    exports, TextEncoder, require: id => mocks[id] ?? {},
    window: { setTimeout: () => 1, clearTimeout() {} },
  });
  const logs = exports.SyncLogManager.getInstance();
  const plugin = { settings, getClientName: () => "test", app: { vault: { adapter } } };
  logs.init(plugin);
  t.after(() => logs.dispose());
  return { logs, writes, settings, files, plugin };
}

for (const action of ["TransferRetry", "IndexRecovery"]) {
  test(action + " resolves only the acknowledged path in the same vault and server", t => {
    const { logs, settings } = fixture(t);
    const paths = ["one.md", "two.png", "three.md"];
    const unresolved = () => Array.from(logs.getLogs())
      .filter(row => row.action === action && !row.resolvedAt).map(row => row.path).sort();
    const ack = (name, path, vault = "test") =>
      logs.logReceivedMessage(name, { code: 200, vault, data: { path } }, "incremental");
    logs.addPathFailures(action, "retry ", paths);
    assert.equal(logs.getUnreadFailedCount(), 3);
    ack("NoteModifyAck", paths[0], "other");
    settings.api = "server-b";
    ack("NoteModifyAck", paths[0]);
    settings.api = "server-a";
    ack("NoteDeleteAck", paths[0]);
    assert.equal(logs.getUnreadFailedCount(), 3);
    ack("NoteModifyAck", paths[0]);
    assert.deepEqual(unresolved(), ["three.md", "two.png"]);
    assert.equal(logs.getUnreadFailedCount(), 2);
    ack("FileUploadAck", paths[1]);
    assert.deepEqual(unresolved(), ["three.md"]);
    assert.equal(logs.getUnreadFailedCount(), 1);
    // Same resolver used after a confirmed single-file pull.
    logs.resolveFailures(["TransferRetry", "IndexRecovery"], paths[2]);
    assert.equal(logs.getUnreadFailedCount(), 0);
    assert.deepEqual(unresolved(), []);
  });
}

test("per-path failures keep bounded writes and notify subscribers once per group", async t => {
  const { logs, writes, settings } = fixture(t);
  settings.syncLogFileEnabled = true;
  const counts = [];
  logs.subscribeUnreadFailedCount(n => counts.push(n));
  const paths = Array.from({ length: 101 }, (_, i) => "file-" + i + ".md");
  logs.addPathFailures("TransferRetry", "retry ", []);
  logs.addPathFailures("TransferRetry", "retry ", paths);
  assert.deepEqual(counts, [0, 101]);
  await logs.flushLogFile();
  assert.deepEqual(writes.map(block => block.trimEnd().split("\n").length), [50, 50, 1]);
  assert.deepEqual(Array.from(logs.getLogs(), row => row.path).reverse(), paths);
  assert.deepEqual(Array.from(writes.join("").matchAll(/\[Path: ([^\]]+)\]/g), match => match[1]), paths);
});

test("sync log files are opt-in, redact credentials and flush before opening or unloading", async t => {
  const { logs, settings, plugin, files } = fixture(t);
  logs.addLog("info", "NoDisk");
  assert.equal(await logs.readLogFile(plugin), "");
  assert.equal(files.size, 0);
  settings.syncLogFileEnabled = true;
  settings.apiToken = "bareSecret";
  logs.addLog("info", "SyncStart", "bareSecret\npassword=secret42", "success", "relative.md");
  logs.logReceivedMessage("NoteModifyAck", { code: 200, vault: "test", data: { path: "ack.md" } }, "incremental");
  const text = await logs.readLogFile(plugin);
  assert.match(text, /relative.md/);
  assert.match(text, /NoteModifyAck/);
  assert.doesNotMatch(text, /NoDisk|bareSecret|secret42/);
  assert.equal(text.trim().split("\n").length, 2);
  settings.syncLogFileEnabled = false;
  logs.addLog("info", "Disabled");
  assert.equal(await logs.readLogFile(plugin), text);
  settings.syncLogFileEnabled = true;
  logs.addLog("info", "BeforeUnload");
  logs.dispose();
  assert.match(await logs.readLogFile(plugin), /BeforeUnload/);
});

test("sync log rotation keeps two files and clearing waits for in-flight appends", async t => {
  const { logs, settings, files, plugin } = fixture(t);
  settings.syncLogFileEnabled = true;
  const path = logs.filePath(plugin);
  files.set(path, "测".repeat(349525));
  files.set(path + ".1", "older");
  logs.addLog("info", "Rotate");
  const content = await logs.readLogFile(plugin);
  assert.doesNotMatch(content, /older/);
  assert.match(content, /测.*Rotate/);
  assert.match(files.get(path), /Rotate/);
  assert.equal(files.size, 2);
  logs.addLog("info", "ClearMe");
  await logs.clearLogs();
  assert.equal(files.size, 0);
  assert.equal(await logs.readLogFile(plugin), "");
});
