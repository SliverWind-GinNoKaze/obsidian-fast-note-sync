import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

function transpile(relPath) {
  const src = readFileSync(new URL("../src/" + relPath, import.meta.url), "utf8");
  return ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
}

test("MenuToggleController toggles closed on second click of same trigger, reopens after outside click, and handles keyboard", () => {
  class FakeNode {
    constructor(name, children = []) {
      this.name = name;
      this.children = children;
    }
    contains(node) {
      return node === this || this.children.some((c) => c.contains(node));
    }
  }

  const captureListeners = new Map();
  let nextTimer = 1;
  const timers = new Map();
  const windowObj = {
    addEventListener(type, fn, capture) {
      if (!capture) return;
      if (!captureListeners.has(type)) captureListeners.set(type, new Set());
      captureListeners.get(type).add(fn);
    },
    removeEventListener(type, fn, capture) {
      if (!capture) return;
      captureListeners.get(type)?.delete(fn);
    },
    setTimeout(fn, ms) {
      const id = nextTimer++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  };

  const dispatchCapture = (type, target) => {
    for (const fn of Array.from(captureListeners.get(type) ?? [])) {
      fn({ target });
    }
  };

  const module = { exports: {} };
  runInNewContext(transpile("lib/ui/menu_toggle.ts"), {
    module,
    exports: module.exports,
    window: windowObj,
    Node: FakeNode,
  });

  const { MenuToggleController } = module.exports;
  const ctrl = new MenuToggleController();

  class FakeMenu {
    constructor() {
      this.hidden = false;
      this.hideCbs = [];
    }
    onHide(cb) { this.hideCbs.push(cb); }
    hide() {
      if (this.hidden) return;
      this.hidden = true;
      for (const cb of this.hideCbs) cb();
    }
  }

  const iconChild = new FakeNode("svg");
  const triggerA = new FakeNode("btnA", [iconChild]);
  const triggerB = new FakeNode("btnB");
  const outside = new FakeNode("body");

  // 1. Open on triggerA, then click triggerA (pointerdown on child icon -> click on triggerA) => closes & does NOT reopen
  assert.equal(ctrl.consumeToggleClose(triggerA), false);
  const menu1 = new FakeMenu();
  let hideCalled = 0;
  ctrl.track(menu1, triggerA, () => { hideCalled++; });
  assert.equal(ctrl.isOpen(), true);

  dispatchCapture("pointerdown", iconChild);
  assert.equal(menu1.hidden, true, "capture pointerdown on trigger must hide active menu");
  assert.equal(hideCalled, 1);
  assert.equal(ctrl.consumeToggleClose(triggerA), true, "subsequent click on same trigger must be suppressed");
  assert.equal(ctrl.consumeToggleClose(triggerA), false, "next click after closing must reopen");

  // 2. Open on triggerA, click OUTSIDE (Obsidian hides menu), then immediately click triggerA => reopens
  const menu2 = new FakeMenu();
  ctrl.track(menu2, triggerA);
  dispatchCapture("pointerdown", outside);
  menu2.hide(); // Obsidian's outside-click close
  assert.equal(ctrl.consumeToggleClose(triggerA), false, "clicking trigger after outside close must reopen immediately");

  // 3. Open on triggerA, click triggerB directly (without capture hiding) => closes A and allows B to open
  const menu3 = new FakeMenu();
  ctrl.track(menu3, triggerA);
  assert.equal(ctrl.consumeToggleClose(triggerB), false, "clicking different trigger should close old and open new");
  assert.equal(menu3.hidden, true);

  // 4. Keyboard toggle on same trigger (no pointerdown) => closes and consumes toggle
  const menu4 = new FakeMenu();
  ctrl.track(menu4, triggerA);
  assert.equal(ctrl.consumeToggleClose(triggerA), true, "keyboard toggle on open menu must close without reopening");
  assert.equal(menu4.hidden, true);

  ctrl.dispose();
  assert.equal(captureListeners.get("pointerdown")?.size ?? 0, 0, "dispose must detach capture listeners");
});

test("Compiled styles.css fixes narrow-layout wrapping for icons, floating sections, and sponsor cards with zero lint violations", () => {
  const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
  assert.equal((css.match(/!important/g) || []).length, 0, "styles.css must have zero !important");
  assert.equal((css.match(/:has\(/g) || []).length, 0, "styles.css must have zero :has()");

  assert.match(css, /\.fns-status-bar-icons-grid\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.doesNotMatch(css, /\.fns-status-bar-icons-grid\s*\{[^}]*flex-wrap:\s*nowrap/);
  assert.match(css, /\.fns-support-cards-container\s*\{[^}]*repeat\(auto-fit,\s*minmax\(min\(260px,\s*100%\),\s*1fr\)\)/);
  assert.match(css, /button:not\(\.fns-status-bar-icon-toggle,\s*\.fns-floating-section-toggle,\s*\.fns-floating-section-preview\)/);
});
