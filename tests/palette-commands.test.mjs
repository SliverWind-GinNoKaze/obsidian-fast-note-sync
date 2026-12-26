import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import ts from "typescript";

function load(name, dependencies) {
  const source = readFileSync(new URL(`../src/lib/ui/${name}.ts`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  vm.runInNewContext(outputText, { exports, require: id => dependencies[id] ?? {} });
  return exports;
}

function fixture() {
  const events = [];
  const commands = new Map();
  const modal = id => class {
    constructor(app, plugin, path) { this.path = path; }
    open() { events.push([id, this.path]); }
  };
  const dependencies = {
    "../../i18n/lang": { $: key => key },
    "../../views/note-history/history-modal": { NoteHistoryModal: modal("history") },
    "../../views/share-modal": { ShareModal: modal("share") },
    "../../views/conflict-list-modal": { ConflictListModal: modal("conflicts") },
    "../sync/operator": { cancelSync: () => events.push("stop") },
    "../utils/helpers": { showSyncNotice() {} },
  };
  dependencies["./floating_actions"] = load("floating_actions", dependencies);
  const plugin = {
    app: { workspace: { getActiveFile: () => null, getLeavesOfType: () => [] } },
    menuManager: { oneWay: (...args) => events.push(args) },
    websocket: {
      isRegister: true, oneWayPending: false,
      pause() { this.isRegister = false; events.push("pause"); },
      resume() { this.isRegister = true; events.push("resume"); },
    },
    settings: { syncEnabled: true },
    syncState: {},
    activateLogView: failures => events.push(["logs", failures]),
    addCommand(command) {
      assert.ok(!commands.has(command.id));
      commands.set(command.id, command);
    },
  };
  load("commands", dependencies).registerPaletteCommands(plugin);
  return { plugin, commands, events, run: (id, checking = false) => commands.get(id).checkCallback(checking) };
}

test("palette discovery is side-effect free and uses the existing failure and conflict views", () => {
  const { commands, events, run } = fixture();
  assert.equal(commands.size, 18);
  for (const command of commands.values()) command.checkCallback?.(true);
  assert.deepEqual(events, []);
  run("open-conflicts");
  run("view-sync-failures");
  assert.deepEqual(events, [["conflicts", undefined], ["logs", true]]);
});

test("one-way commands preserve confirmation, direction and busy/readonly guards", () => {
  const { plugin, run, events } = fixture();
  for (const direction of ["pull", "push"]) {
    for (const mode of ["incremental", "full"]) {
      assert.ok(run(`${direction}-${mode}`));
      assert.deepEqual(events.pop(), [direction, mode === "incremental"]);
    }
  }
  plugin.settings.readonlySyncEnabled = true;
  assert.equal(run("push-full"), false);
  assert.equal(run("pull-full", true), true);
  plugin.settings.syncEnabled = false;
  assert.equal(run("pull-incremental"), false);
  plugin.settings.syncEnabled = true;
  plugin.websocket.oneWayPending = true;
  assert.equal(run("pull-full"), false);
  plugin.websocket.oneWayPending = false;
  plugin.syncState.activeSyncContext = {};
  assert.equal(run("pull-full"), false);
  assert.deepEqual(events, []);
});

test("history and share re-check the active Markdown file when executed", () => {
  const { plugin, run, events } = fixture();
  const workspace = plugin.app.workspace;
  assert.equal(run("open-note-history"), false);
  workspace.getActiveFile = () => ({ path: "first.md", extension: "md" });
  assert.ok(run("open-note-history", true));
  workspace.getActiveFile = () => ({ path: "drawing.png", extension: "png" });
  assert.equal(run("open-note-history"), false);
  assert.equal(run("share-note"), false);
  workspace.getActiveFile = () => ({ path: "second.md", extension: "md" });
  run("open-note-history");
  run("share-note");
  assert.deepEqual(events, [["history", "second.md"], ["share", "second.md"]]);
});

test("pause, resume, and stop follow the current sync state", () => {
  const { plugin, run, events } = fixture();
  assert.equal(run("stop-sync"), false);
  assert.equal(run("resume-sync"), false);
  run("pause-sync");
  assert.equal(run("pause-sync"), false);
  plugin.websocket.oneWayPending = true;
  assert.equal(run("resume-sync"), false);
  run("stop-sync");
  plugin.websocket.oneWayPending = false;
  run("resume-sync");
  assert.deepEqual(events, ["stop", "pause", "stop", "resume"]);
});
