import { test } from "node:test";
import assert from "node:assert/strict";
import { planMerge } from "../src/lib/ui/merge_draft.ts";

const pick = (...sides) => new Map(sides.map((set, index) => [index, new Set(set)]));
const both = ["local", "remote"];

test("three-way drafts combine adjacent independent edits and preserve exact local bytes until selected", () => {
  const local = "title\r\nleft\r\nb\r\nend";
  const remote = "title\r\na\r\nright\r\nend";
  const plan = planMerge("title\r\na\r\nb\r\nend", local, remote);
  assert.deepEqual(plan.changes.map(c => [c.localLine, c.remoteLine, c.localChanged, c.remoteChanged]), [
    [2, 2, true, false], [3, 3, false, true],
  ]);
  assert.deepEqual(plan.render(), { content: "title\r\nleft\r\nright\r\nend", reviewCount: 0 });
  assert.equal(plan.render(new Map()).content, local);
  assert.equal(plan.render(pick(["local"])).content, local);
  assert.equal(plan.render(pick([], ["remote"])).content, plan.render().content);
  assert.equal(plan.render(pick(["remote"], ["remote"])).content, remote);
});

test("a concurrent replacement includes each changed line once and identifies the overlap", () => {
  const plan = planMerge("a\nold\nz", "a\nlocal\nshared\nz", "a\nremote\nshared\nz");
  assert.equal(plan.changes.length, 1);
  assert.equal(plan.changes[0].review, true);
  assert.deepEqual(plan.render(), { content: "a\nlocal\nremote\nshared\nz", reviewCount: 1 });
  assert.deepEqual(plan.render(pick(both)), plan.render());
  assert.deepEqual(plan.render(pick(["remote"])), { content: "a\nremote\nshared\nz", reviewCount: 0 });
  assert.equal(plan.render(pick(["local"])).content, "a\nlocal\nshared\nz");
});

test("a unilateral deletion stays deleted, while deletion versus edit retains the edit for review", () => {
  const plan = planMerge("a\nb\nc", "a\nb\nc", "a\nc");
  assert.equal(plan.changes[0].remote, "");
  assert.equal(plan.render().content, "a\nc");
  assert.equal(plan.render(new Map()).content, "a\nb\nc");
  assert.equal(plan.render(pick(["remote"])).content, "a\nc");
  const overlap = planMerge("a\nb\nc", "a\nc", "a\nchanged\nc");
  assert.deepEqual(overlap.render(), { content: "a\nchanged\nc", reviewCount: 1 });
  assert.equal(overlap.render(pick(["local"])).content, "a\nc");
  assert.equal(planMerge("note", "", "").render().content, "");
});

test("without a baseline, retain both versions, existing repetitions and intentional blanks", () => {
  const plan = planMerge("", "start\nlocal\n\nend", "start\nremote\n\nend");
  assert.deepEqual(plan.render(), { content: "start\nlocal\nremote\n\nend", reviewCount: 1 });
  assert.equal(planMerge("", "A\nA\nB", "A\nB").render().content, "A\nA\nB");
  assert.equal(planMerge("", "A\nB", "B\nA").render().content, "A\nB");
  assert.deepEqual(planMerge("", "", "🌱").render(), { content: "🌱", reviewCount: 0 });
});

test("shared insertions alongside an adjacent replacement are emitted only once", () => {
  const base = "P\nQ\n";
  const local = "P\nshared\nQ\n";
  for (const remote of ["P\nshared\nnew\n", "new\nshared\nQ\n"]) {
    for (const [a, b] of [[local, remote], [remote, local]]) {
      const plan = planMerge(base, a, b);
      assert.deepEqual(plan.render(), { content: remote, reviewCount: 0 });
      assert.equal(plan.render(new Map()).content, a);
    }
  }
});

test("mixed line endings, identical edits and empty notes round-trip without loss", () => {
  const samples = ["", "A", "A\r", "\r\n", "A\r\nB\n\rC", "same\nsame\n", "🌱🍉\n\n", "\n\nA\n"];
  for (const base of samples) {
    for (const a of samples) {
      const identical = planMerge(base, a, a);
      assert.equal(identical.changes.length, 0);
      assert.equal(identical.render().content, a);
      if (base) {
        assert.equal(planMerge(base, base, a).render().content, a);
        assert.equal(planMerge(base, a, base).render().content, a);
      }
      for (const b of samples) {
        const plan = planMerge(base, a, b);
        assert.equal(plan.render(new Map()).content, a);
        assert.equal(plan.render(pick(...plan.changes.map(() => ["remote"]))).content, b);
        assert.deepEqual(plan.render(pick(...plan.changes.map(() => both))), plan.render());
      }
    }
  }
});
