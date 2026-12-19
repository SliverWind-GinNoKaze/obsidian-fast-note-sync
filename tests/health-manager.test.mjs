import { resources } from "./resource-harness.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const notices = [];
const modules = {
  "./resource_advice":resources(),
  "../../main": {},
  "../../i18n/lang": { $: key => key },
  "../utils/helpers": {
    showSyncNotice: (message, duration, options) => { notices.push({ message, duration, options }); return { setMessage() {}, hide() {} }; },
    dumpError: () => {},
  },
};
const source = fs.readFileSync(new URL("../src/lib/sync/health_manager.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const exports = {};
vm.runInNewContext(outputText, {
  exports,
  console,
  require: id => modules[id] ?? {},
  setTimeout, clearTimeout, AbortController,
}, { filename: "health_manager.ts" });
const { HealthManager } = exports;

function setup(storage, getHealth) {
  const events = [];
  const plugin = {
    runApi: "https://sync.example.com",
    settings: { api: "https://sync.example.com", apiToken: "token", vault: "vault" },
    app: {
      loadLocalStorage: key => storage.has(key) ? storage.get(key) : null,
      saveLocalStorage: (key, value) => storage.set(key, String(value)),
      workspace: { trigger: (...args) => events.push(args) },
    },
    api: { getServerHealth: getHealth },
  };
  return { manager: new HealthManager(plugin), plugin, events };
}

const event = (id, type = "unclean_shutdown") => ({
  id, type, severity: "warning", createdAt: "2026-12-17T10:00:00Z",
  message: "Service exited without a clean shutdown",
  details: { pid: "42", version: "3.7.192" },
});
const health = (events, status = events.length ? "risk" : "healthy") => ({
  status: "healthy", version: "3.7.192", uptime: 10, database: "connected",
  integrity: { status, available: true, runningSince: "2026-12-17T10:01:00Z", events },
});

// Healthy server: no notice, row state healthy.
{
  const storage = new Map();
  const { manager } = setup(storage, async () => health([]));
  assert.equal(manager.getSnapshot().state, "checking");
  await manager.refresh(true);
  const snap = manager.getSnapshot();
  assert.equal(snap.state, "healthy");
  assert.equal(snap.events.length, 0);
  assert.equal(notices.length, 0);
}

// Unclean event: risk, unread, notice only once even across refreshes and instances.
{
  const storage = new Map();
  const incoming = [event("e1")];
  let { manager } = setup(storage, async () => health(incoming));
  await manager.refresh(true);
  let snap = manager.getSnapshot();
  assert.equal(snap.state, "risk");
  assert.equal(snap.unreadEvents.length, 1);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].options.icon, "shield-alert");
  await manager.refresh(true);
  assert.equal(notices.length, 1, "same event must not notify again");
  manager.markAllRead();
  assert.equal(manager.getSnapshot().unreadEvents.length, 0);
  assert.equal(manager.getSnapshot().state, "risk", "viewed risk event still shows risk");

  // A second device/instance sharing persisted read+notified ids sees no unread/no duplicate notice.
  ({ manager } = setup(storage, async () => health(incoming)));
  await manager.refresh(true);
  assert.equal(manager.getSnapshot().unreadEvents.length, 0);
  assert.equal(notices.length, 1);
}

// New event after the first one gets one new notice.
{
  const storage = new Map();
  const incoming = [event("e1")];
  const { manager } = setup(storage, async () => health(incoming));
  await manager.refresh(true);
  assert.equal(notices.length, 2, "previous test already emitted one notice"); // sanity check global counter
  manager.markAllRead();
  incoming.push(event("e2", "clock_rollback"));
  await manager.refresh(true);
  assert.equal(manager.getSnapshot().unreadEvents.length, 1);
  assert.equal(notices.length, 3);
  manager.markAllRead();
  assert.equal(manager.getSnapshot().unreadEvents.length, 0);
}

// Older server without integrity section and fetch failures are unavailable, never throwing.
{
  const storage = new Map();
  const { manager } = setup(storage, async () => ({ status: "healthy", version: "3.7.0", uptime: 1, database: "connected" }));
  await manager.refresh(true);
  assert.equal(manager.getSnapshot().state, "unavailable");
  assert.equal(manager.getSnapshot().events.length, 0);
}
{
  const storage = new Map();
  const { manager } = setup(storage, async () => null);
  await manager.refresh(true);
  assert.equal(manager.getSnapshot().state, "unavailable");
}

console.log("Health manager state, dedupe, and read persistence passed");

{
  const {resourceAdvice} = resources();
  assert.equal(resourceAdvice(),null);
  assert.equal(resourceAdvice({cpuLimited:"false"}),null);
  assert.match(resources({hardwareConcurrency:2}).resourceAdvice().text,/this device/);
  assert.match(resources({deviceMemory:2}).resourceAdvice().text,/this device/);
  assert.match(resourceAdvice({},true).text,/network/);
  const storage = new Map();
  const before = notices.length;
  const get = async()=>({resourceHints:{cpuLimited:true,memoryLimited:true}});
  const {manager} = setup(storage,get);
  await manager.refresh(true);
  await manager.refresh(true);
  await setup(storage,get).manager.refresh(true);
  assert.equal(notices.length,before+1);
  assert.match(notices.at(-1).message,/server CPU.*server memory/);
  const imported=setup(new Map(),get);
  imported.plugin.importedConnection={};
  await imported.manager.refresh(true);
  assert.equal(notices.length,before+1);
}
