import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const noop = () => {};

class TFile {
  constructor(path) {
    this.path = path;
    this.extension = path.split(".").pop();
    this.stat = { mtime: 1, size: 1 };
  }
}

const source = readFileSync(new URL("../src/lib/sync/smart_sync.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
  },
}).outputText;

function harness(store = new Map(), verified = true, overrides = {}) {
  const exports = {};
  const events = {};
  const calls = [];
  const document = { hidden: false };
  let clock = 100_000;
  const window = {
    setTimeout: (fn, ms) => {
      if (ms === 16) queueMicrotask(fn);
      return 1;
    },
    clearTimeout: noop,
    setInterval: () => 2,
  };
  runInNewContext(code, {
    exports,
    window,
    document,
    activeDocument: document,
    Date: { now: () => clock },
    require: () => ({
      TFile,
      dumpError: noop,
      hashContent: String,
      hashContentAsync: async text => text,
      isPathExcluded: () => false,
      isLargeBinarySyncRisk: () => false,
    }),
  });

  const files = new Map([["held.md", new TFile("held.md")], ["other.md", new TFile("other.md")]]);
  const on = (e, fn) => { events[e] = fn; };
  let awaitingSet = new Set();
  const plugin = {
    app: {
      vault: {
        on,
        getFileByPath: path => files.get(path) ?? null,
        getAllLoadedFiles: () => [...files.values()],
        read: async () => "h",
      },
      workspace: { on },
      loadLocalStorage: key => store.get(key),
      saveLocalStorage: (key, value) => store.set(key, value),
    },
    settings: {
      smartSync: true,
      backgroundAudit: true,
      changeSequence: false,
      vault: "v",
      syncEnabled: true,
      configSyncEnabled: false,
      ...overrides,
    },
    localStorageManager: { getMetadata: () => verified },
    registerInterval: noop,
    registerEvent: noop,
    websocket: { isAuth: true, isRegister: true },
    fileHashManager: {
      isReady: () => true,
      getValidHash: () => "h",
      getPathHash: () => "h",
      getAllPaths: () => [...files.keys()],
      awaitingRepair: path => awaitingSet.has(path),
      repairCount: () => awaitingSet.size,
      repairPartitions: async () => false,
      repairDelay: () => 60_000,
    },
    folderSnapshotManager: { isReady: () => true },
    fileDownloadSessions: new Map(),
    pendingNoteModifies: new Map(),
    pendingUploadHashes: new Map(),
    pendingNoteDeleteAcks: new Set(),
    pendingFileDeleteAcks: new Set(),
    syncState: { pendingFileSendSnapshots: new Map(), conflictedPaths: new Set() },
  };

  const s = new exports.SmartSync(plugin, full => calls.push(full));
  s.start();

  function warm() {
    assert.equal(s.begin("cold", true, true, false), null);
    s.finish("cold", true);
  }

  return {
    s,
    plugin,
    files,
    calls,
    store,
    awaitingSet,
    warm,
    advance: ms => { clock += ms; },
    idle: async (ms = 1_000_000) => {
      clock += ms;
      await s.idle();
    },
    savedState: () => {
      const key = [...store.keys()][0];
      return key ? JSON.parse(store.get(key)) : null;
    },
  };
}

test("manual retry clears every marker for just the requested path", () => {
  const h = harness();
  h.warm();
  const path = ".obsidian/app.json";
  h.s.retryTransfer(path, true);
  h.s.recovery.announced.add(path);
  h.s.retryTransfer("other.md");
  h.s.resetPathRetry(path);
  for (const entries of [h.s.recovery.budgets, h.s.recovery.announced, h.s.recovery.retries, h.s.recovery.configRetries]) {
    assert.equal(entries.has(path), false);
  }
  assert.equal(h.s.recovering("other.md"), true);
});

test("Risk #5: held/awaitingRepair path does not burn retry budget, wake idle loops, or emit TransferRetry", async () => {
  const h = harness();
  h.warm();

  h.awaitingSet.add("held.md");
  h.s.retryTransfer("held.md");
  assert.equal(h.s.holdRepair("held.md"), true);

  // Idle ticks must not wake sync rounds for a held/awaitingRepair retry path.
  for (let i = 0; i < 4; i++) {
    await h.idle(1_000_000);
  }
  assert.deepEqual(h.calls, []);
  assert.equal(h.s.needsInventory(), false);

  // Repeated sync rounds (e.g. triggered by other activity) must not burn held.md's retry budget
  // and must not schedule held.md as a wasted candidate.
  for (let i = 0; i < 8; i++) {
    h.advance(1_000_000);
    const candidates = h.s.begin(`round-${i}`, true, true, false);
    assert.deepEqual([...candidates], []);
    h.s.finish(`round-${i}`, true);
    assert.deepEqual([...h.s.pausedTransfers()], []);
  }

  const budget = h.s.recovery.budgets.get("held.md");
  assert.equal(budget?.attempts ?? 0, 0, "held path retry attempts must remain 0");
  assert.equal(h.s.recovering("held.md"), true, "retry record must remain preserved until repair completes");
  assert.equal(h.s.heldDomain("note"), true);
});

test("Risk #5: awaitingRepair path not yet in held is also shielded from idle wakeups, budget burn, and pausedTransfers", async () => {
  const h = harness();
  h.warm();

  // Simulate a path that already accumulated 6 attempts before entering awaitingRepair.
  h.s.retryTransfer("held.md");
  for (let i = 0; i < 6; i++) {
    h.advance(1_000_000);
    h.s.begin(`pre-${i}`, true, true, false);
    h.s.finish(`pre-${i}`, false);
  }
  assert.equal(h.s.recovery.budgets.get("held.md")?.attempts, 6);

  // Now the shard enters awaitingRepair before pausedTransfers() is read.
  h.awaitingSet.add("held.md");
  assert.deepEqual([...h.s.pausedTransfers()], [], "awaitingRepair path must not emit TransferRetry");
  assert.equal(h.s.needsInventory(), false);

  // Idle must not wake sync for it while awaitingRepair is true.
  await h.idle(1_000_000);
  assert.deepEqual(h.calls, []);

  // A sync round for another file automatically pins held.md into held and does not schedule it.
  const candidates = h.s.begin("while-repairing", true, true, false);
  assert.deepEqual([...candidates], []);
  h.s.finish("while-repairing", true);
  assert.equal(h.s.heldDomain("note"), true);
  assert.deepEqual([...h.s.pausedTransfers()], []);
});

test("Risk #5: once repair completes, resumeRepaired resets retry budget and path syncs cleanly", async () => {
  const h = harness();
  h.warm();

  // Give held.md a stale exhausted budget + hold it for repair.
  h.s.retryTransfer("held.md");
  h.s.recovery.budgets.set("held.md", { attempts: 6, next: 9_999_999_999 });
  h.s.recovery.announced.add("held.md");
  h.awaitingSet.add("held.md");
  assert.equal(h.s.holdRepair("held.md"), true);

  assert.deepEqual([...h.s.pausedTransfers()], []);
  await h.idle(1_000_000);
  assert.deepEqual(h.calls, []);

  // Repair completes!
  h.awaitingSet.clear();
  await h.idle(1_000_000);

  // Idle immediately wakes reconciliation, clears hold, and resets budget + announced.
  assert.deepEqual(h.calls, [false]);
  assert.equal(h.s.heldDomain("note"), false);
  assert.equal(h.s.recovery.budgets.has("held.md"), false, "budget must be reset on resumeRepaired");
  assert.equal(h.s.recovery.announced.has("held.md"), false, "announced flag must be reset on resumeRepaired");

  // Next round schedules held.md with a clean fresh retry budget (attempts = 1) and settles on success.
  const candidates = h.s.begin("post-repair", true, true, false);
  assert.deepEqual([...candidates], [h.files.get("held.md")]);
  assert.equal(h.s.recovery.budgets.get("held.md")?.attempts, 1, "post-repair attempt should start fresh at 1");
  h.s.finish("post-repair", true);

  assert.equal(h.s.recovering("held.md"), false);
  assert.equal(h.s.recovery.budgets.has("held.md"), false);
  assert.deepEqual([...h.s.pausedTransfers()], []);
  assert.equal(h.savedState()?.replayAfterRepair, false);
});

test("Risk #5: vault shard awaitingRepair does not block unrelated config retry paths", async () => {
  const h = harness(new Map(), true, { configSyncEnabled: true });
  h.s.begin("cold", true, true, false);
  h.s.configCandidates("cold", true);
  h.s.finish("cold", true);

  // Simulate bucket hash collision where fileHashManager.awaitingRepair returns true for a config path.
  h.awaitingSet.add(".obsidian/app.json");
  h.s.retryTransfer(".obsidian/app.json", true);

  assert.equal(h.s.needsInventory(), true);
  await h.idle(1_000_000);
  assert.deepEqual(h.calls, [false]);
  h.s.begin("cfg-retry", true, true, false);
  assert.deepEqual([...h.s.configCandidates("cfg-retry", true)], [".obsidian/app.json"]);
  h.s.finish("cfg-retry", true);
  assert.equal(h.s.recovering(".obsidian/app.json"), false);
});
