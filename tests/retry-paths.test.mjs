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
  const mocks = {
    obsidian: { moment: () => ({ format: () => "now" }) },
    "../utils/helpers": { dumpError: assert.fail },
  };
  runInNewContext(outputText, {
    exports, require: id => mocks[id] ?? {},
    window: { setTimeout: () => 1, clearTimeout() {} },
  });
  const logs = exports.SyncLogManager.getInstance();
  logs.init({
    settings, getClientName: () => "test",
    app: { vault: { adapter: { append: async (_path, lines) => writes.push(lines) } } },
  });
  t.after(() => logs.dispose());
  return { logs, writes, settings };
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

test("per-path failures keep bounded writes and notify subscribers once per group", t => {
  const { logs, writes } = fixture(t);
  logs.logFilePath = "mock.log";
  const counts = [];
  logs.subscribeUnreadFailedCount(n => counts.push(n));
  const paths = Array.from({ length: 101 }, (_, i) => "file-" + i + ".md");
  logs.addPathFailures("TransferRetry", "retry ", []);
  logs.addPathFailures("TransferRetry", "retry ", paths);
  assert.deepEqual(counts, [0, 101]);
  assert.deepEqual(writes.map(block => block.trimEnd().split("\n").length), [50, 50, 1]);
  assert.deepEqual(Array.from(logs.getLogs(), row => row.path).reverse(), paths);
  assert.deepEqual(Array.from(writes.join("").matchAll(/\[Path: ([^\]]+)\]/g), match => match[1]), paths);
});
