import { test } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import ts from "typescript";

class EditorView {
  constructor(text) {
    this.state = { doc: text };
  }
}

function compile(file, overrides = {}) {
  const source = readFileSync(new URL("../src/views/" + file + ".ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const moment = Object.assign(() => ({ format: format => format }), { locale: () => "zh-cn" });
  const modules = {
    obsidian: { moment, Modal: class {} },
    "../i18n/lang": { $: key => key },
    "@codemirror/state": { StateEffect: { define() {} }, StateField: { define() {} } },
    "@codemirror/view": { EditorView },
    ...overrides,
  };
  const exports = {};
  runInNewContext(outputText, { exports, AbortController, window: { requestAnimationFrame() {} }, NodeFilter: { SHOW_TEXT: 4 }, require: name => modules[name] ?? {} });
  return exports;
}

const { historyRows, formatComparisonTime, selectedBlockText } = compile("conflict-resolve-modal");
const { findMatches } = compile("comparison-find");

test("historical diffs align both sides and retain their independent line numbers", () => {
  const { left, right, hunks } = historyRows("A\nB\nC\nD", "new\nA\nB\nx\ny\nD");
  assert.equal(left.length, right.length);
  assert.equal(hunks.length, 2);
  assert.equal(hunks[1].localDiffIdx, 3);
  assert.equal(hunks[1].remoteDiffIdx, 3);
  assert.equal(left[3].text, "C");
  assert.equal(left[3].type, "delete");
  assert.equal(right[3].text, "x");
  assert.equal(right[3].type, "add");
  assert.equal(left[4].lineNumber, undefined);
  assert.equal(left[5].lineNumber, 4);
  assert.equal(right[5].lineNumber, 6);
  assert.equal(historyRows("a\nb", "a").hunks[0].remoteLine, 1);
  assert.equal(historyRows("a", "a").hunks.length, 0);
});

test("comparison stamps change units and drop milliseconds", () => {
  const time = Date.UTC(2026, 6, 1);
  for (const [minutes, expected] of [[0,"ui.compare.now"], [1,"1分钟前"], [60,"1小时前"], [1440,"1天前"], [43200,"1个月前"]]) {
    const value = formatComparisonTime(time, time + minutes * 60000);
    assert.equal(value.replaceAll(" ", ""), expected + "[YYYY-MM-DDHH:mm:ss]");
  }
  assert.equal(formatComparisonTime(0), "ui.compare.unknown");
});

test("find includes offscreen editor contents, skips line numbers and treats punctuation literally", () => {
  const query = "a.[?]";
  const editor = new EditorView("🌱\n" + "x".repeat(9999) + query);
  const node = { nodeValue: "A.[?] a.[?]" };
  const pane = { ownerDocument: { createTreeWalker: () => {
    const values = [{ nodeValue: query, parentElement: { closest: () => true } }, node];
    return { nextNode: () => values.shift() };
  } } };
  const hits = findMatches([pane, null, editor], query);
  assert.equal(hits.length, 3);
  assert.equal(hits[0].source, node);
  assert.equal(hits[1].from, 6);
  assert.equal(hits[2].source, editor);
  assert.equal(hits[2].from, 10002);
  assert.equal(findMatches([pane, editor], "").length, 0);
});

test("history mode never acquires an active conflict lock, exposes only real revisions and omits the editor and footer", async () => {
  class Element {
    children = [];
    handlers = {};
    constructor({ cls, text } = {}) { this.cls = cls; this.text = text; }
    addClass() {}
    toggleClass() {}
    setAttribute() {}
    setText(text) { this.text = text; }
    empty() { this.children.length = 0; }
    createEl(_tag, opts) {
      const el = new Element(opts);
      this.children.push(el);
      return el;
    }
    createSpan(opts) { return this.createEl("span", opts); }
    createDiv(opts) { return this.createEl("div", opts); }
    addEventListener(name, handler) { this.handlers[name] = handler; }
    *walk() {
      yield this;
      for (const child of this.children) yield* child.walk();
    }
  }
  class Modal {
    containerEl = new Element();
    modalEl = new Element();
    contentEl = new Element();
    titleEl = new Element();
    open() { Modal.current = this; this.opened = this.onOpen(); }
    close() { this.onClose(); this.closed = true; }
  }
  const { ConflictResolveModal } = compile("conflict-resolve-modal", {
    obsidian: {
      Modal, Platform: { isMobile: true }, setIcon() {},
      moment: { locale: () => "en" }, Component: class { load() {} unload() {} },
    },
    "../i18n/lang": { $: (key, args) => key === "ui.compare.use" ? "Use " + args.version : key },
  });
  let selected;
  const path = "example.md";
  ConflictResolveModal.activePaths.add(path);
  ConflictResolveModal.openHistory({ app: {} }, "A", "B", {
    path,
    local: { label: "v4", clientName: "Desktop", restore: close => { selected = close; } },
    remote: { label: "Current" },
  });
  const modal = Modal.current;
  await modal.opened;
  const all = [...modal.contentEl.walk()];
  const devices = all.filter(el => el.cls === "conflict-origin");
  assert.equal(devices.length, 1);
  assert.equal(devices[0].children.at(-1).text, "Desktop");
  assert.equal(all.filter(el => el.cls === "conflict-time").length, 2);
  const actions = all.filter(el => el.cls === "conflict-use-btn");
  assert.equal(actions.length, 1);
  assert.ok(actions[0].children.some(el => el.text === "Use v4"));
  assert.equal(all.filter(el => el.cls?.includes("conflict-diff-col")).length, 2);
  assert.ok(!all.some(el => el.cls === "conflict-resolve-actions" || el.cls === "line-apply-btn"));
  actions[0].handlers.click();
  assert.equal(modal.closed, undefined);
  selected();
  assert.equal(modal.closed, true);
  assert.equal(ConflictResolveModal.activePaths.has(path), true);
  ConflictResolveModal.openHistory({ app: {} }, "a", "a", {
    path: "free.md", local: { label: "v1" }, remote: { label: "v2" },
  });
  await Modal.current.opened;
  assert.equal(ConflictResolveModal.activePaths.has("free.md"), false);
});

test("section merge maps visual newlines, insertions and deletions to raw source text", () => {
  const value = "a\r\nZ\n🙂b";
  assert.equal(selectedBlockText(value, "axb", 0, 10), value);
  assert.equal(selectedBlockText(value, "axb", 1, 5), "\r\nZ");
  assert.equal(selectedBlockText("ab", "axb", 1, 2), "");
  assert.equal(selectedBlockText("ab", "axb", 2, 3), "b");
  assert.equal(selectedBlockText("a↵b", "axxb", 1, 2), "↵");
});

test("merge selection starts disabled, activates on a same-pane selection and replaces the editor selection", () => {
  const { ConflictResolveModal } = compile("conflict-resolve-modal", {
    obsidian: { Modal: class {}, setIcon() {} },
  });
  let range, change, intent, inserted;
  const button = {
    createSpan() { return {}; },
    listeners: {},
    addEventListener(event, handler) { this.listeners[event] = handler; },
    setAttribute() {},
  };
  const preview = { contains: node => node === preview };
  const doc = {
    defaultView: { innerWidth: 1366 },
    getSelection: () => range && ({ rangeCount: 1, getRangeAt: () => range, toString: () => "8 点" }),
  };
  const group = { ownerDocument: doc, createEl: () => button };
  const modal = {
    selective: true,
    renderComponent: { registerDomEvent: (_doc, _name, fn) => { change = fn; } },
    mergedEditorView: {
      state: { replaceSelection: value => ({ changes: { from: 4, to: 7, insert: value } }) },
      dispatch: spec => { inserted = spec.changes; },
      focus() {},
    },
    setIntent: value => { intent = value; },
    triggerFlashEffect() {},
  };
  ConflictResolveModal.prototype.addSelectionAction.call(modal, group, "remote", { contains: () => false }, preview);
  assert.equal(button.disabled, true);
  range = { commonAncestorContainer: {} };
  change();
  assert.equal(button.disabled, true);
  range = { commonAncestorContainer: preview };
  change();
  assert.equal(button.disabled, false);
  button.listeners.click();
  assert.deepEqual(inserted, { from: 4, to: 7, insert: "8 点" });
  assert.equal(intent, "merged");
});
