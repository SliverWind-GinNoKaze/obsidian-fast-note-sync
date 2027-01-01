import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { vnextProtocol } from "./vnext-protocol-loader.mjs";

function load(path, imports) {
  const exports = {};
  const code = ts.transpileModule(readFileSync(new URL("../src/" + path + ".ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  runInNewContext(code, { exports, require: id => imports[id] ?? {} });
  return exports;
}
const icons = load("lib/ui/status_bar_icons", {});
const buttons = load("lib/ui/floating_buttons", {});
const complete = () => ({ statusBarIcons: icons.normalizeStatusBarIcons(), floatingButtons: buttons.normalizeFloatingButtons() });
const key = "test:display-review";
const data = () => ({ ...complete(), statusBarIcons: { legacy: true, history: false }, showConcurrencyIndicator: false,
  apiToken: "sensitive", custom: { untouched: true } });

function harness(initial = data()) {
  const state = { version: "4.0.0", storage: new Map(), prompts: [], raw: initial, writes: 0, notices: [] };
  const mod = load("lib/settings/display_upgrade", {
    "../ui/status_bar_icons": icons, "../ui/floating_buttons": buttons,
    "../sync/vnext_protocol": vnextProtocol, "../../views/sync-guide": { tr: zh => zh },
    "../utils/helpers": { dumpError() {}, showSyncNotice: text => state.notices.push(text) },
    "../../views/confirm-modal": { ConfirmModal: class {
      constructor(app, title, message, yes, yesLabel, noLabel, warning, no) {
        Object.assign(this, { title, message, yes, yesLabel, noLabel, warning, no });
      }
      open() { state.prompts.push(this); }
    } },
  });
  const plugin = { app: { loadLocalStorage: k => state.storage.get(k),
    saveLocalStorage: (k, v) => { if (!state.full) state.storage.set(k, v); } },
    loadData: async () => structuredClone(state.raw), register() {}, manifest: { id: "test", version: "4.0.0" } };
  state.review = () => mod.reviewDisplayUpgrade(plugin, task => state.pending = task(), async next => {
    if (state.fail) throw Error("disk");
    state.raw = structuredClone(next);
    state.writes++;
  });
  return Object.assign(state, { mod, plugin });
}

test("compatible and fresh installs, same version and downgrades never prompt or rewrite", async () => {
  for (const raw of [null, complete()]) {
    const h = harness(raw);
    await h.review();
    assert.equal(h.prompts.length + h.writes, 0);
  }
  const h = harness();
  await h.review();
  const p = h.prompts[0];
  assert.ok(p.warning && p.focusCancel);
  assert.match(p.message, /旧版.*无法恢复/);
  assert.equal(p.noLabel, "保留现状");
  p.no();
  await h.review();
  h.plugin.manifest.version = "3.3.333";
  await h.review();
  assert.equal(h.prompts.length, 1);
  assert.equal(h.writes, 0);
  h.plugin.manifest.version = "4.0.1";
  await h.review();
  assert.equal(h.prompts.length, 2);
});

test("consent updates only affected display switches, keeps legacy choice, and backs up no secrets", async () => {
  const h = harness();
  await h.review();
  assert.equal(h.writes, 0);
  h.prompts[0].yes();
  await h.pending;
  assert.equal(h.writes, 1);
  const expected = data();
  expected.statusBarIcons = { ...complete().statusBarIcons, concurrency: false, history: false };
  assert.deepEqual(h.raw, structuredClone(expected));
  const backup = h.storage.get(key + ":backup:4.0.0");
  assert.doesNotMatch(backup, /sensitive|floatingButtons/);
  assert.deepEqual(JSON.parse(backup).before.statusBarIcons, data().statusBarIcons);
  await h.review();
  assert.equal(h.prompts.length, 1);
});

test("declining cleanup survives later saves and still allows individual toggles", () => {
  const h = harness();
  const next = complete();
  next.statusBarIcons.history = false;
  next.statusBarIcons.concurrency = false;
  h.mod.keepDisplayCompatibility(h.raw, next);
  assert.deepEqual(structuredClone(next.statusBarIcons), data().statusBarIcons);
  next.statusBarIcons.history = true;
  h.mod.keepDisplayCompatibility(h.raw, next);
  assert.deepEqual(structuredClone(next.statusBarIcons), { legacy: true, history: true });
});

test("settings changed, unload, failed backup or failed save never mark cleanup complete", async () => {
  for (const scenario of ["changed", "unload", "full", "fail"]) {
    const h = harness();
    await h.review();
    if (scenario === "changed") h.raw.custom.untouched = false;
    if (scenario === "unload") h.plugin.unloaded = true;
    h[scenario] = true;
    h.prompts[0].yes();
    await h.pending.catch(() => {});
    assert.equal(h.storage.has(key), false);
    assert.equal(h.writes, 0);
  }
});
