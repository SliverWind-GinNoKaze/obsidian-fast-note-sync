import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { helpers, loadModule, makePlugin, moduleStubs, noop, op, opConfig } from "./simulation-fixture.mjs";

const { ConfigManager } = loadModule("src/lib/sync/config_manager.ts", id => moduleStubs[id] ?? {});
const { ConfigHashManager } = loadModule("src/lib/storage/config_hash_manager.ts", id => moduleStubs[id] ?? {});

const tick = () => new Promise(resolve => setImmediate(resolve));

function createFakeClock() {
  let now = 2_000_000;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout: (fn, ms = 0) => {
      const id = nextId++;
      timers.set(id, { id, fn, runAt: now + Math.max(0, Number(ms) || 0) });
      return id;
    },
    clearTimeout: id => { timers.delete(id); },
    async advanceBy(ms) {
      const target = now + ms;
      while (true) {
        let next = null;
        for (const t of timers.values()) {
          if (t.runAt <= target && (!next || t.runAt < next.runAt || (t.runAt === next.runAt && t.id < next.id))) {
            next = t;
          }
        }
        if (!next) break;
        timers.delete(next.id);
        now = next.runAt;
        next.fn();
        await tick();
      }
      now = target;
    },
  };
}

test("#2 large 20 MiB CSS modified at 6 MiB is uploaded even without baseline digest (legacy cache)", async t => {
  const MiB = 1024 * 1024;
  const path = ".obsidian/snippets/local-font-loader.css";
  const bytes = new Uint8Array(20 * MiB).fill(65);
  const sample = await helpers.hashArrayBuffer(bytes.buffer);
  const p = makePlugin([], { configSyncEnabled: true, manualSyncEnabled: true });
  p.configHashManager = new ConfigHashManager(p);
  p.configHashManager.isReady = () => true;
  p.configHashManager.setFileHash(path, sample, 100, bytes.byteLength);
  p.configHashManager.confirm(path, sample); // legacy confirm without digest
  assert.equal(p.configHashManager.getConfirmedDigest(path), undefined);

  // Edit 1 byte outside sampled slices with bumped mtime
  bytes[6 * MiB] = 66;
  const stat = { type: "file", mtime: 200, ctime: 100, size: bytes.byteLength };
  p.app.vault.adapter.exists = async target => target === ".obsidian" || target === ".obsidian/snippets" || target === path;
  p.app.vault.adapter.list = async dir => {
    if (dir === ".obsidian") return { files: [], folders: [".obsidian/snippets"] };
    if (dir === ".obsidian/snippets") return { files: [path], folders: [] };
    return { files: [], folders: [] };
  };
  p.app.vault.adapter.write = async () => {};
  p.app.vault.adapter.remove = async () => {};
  p.app.vault.adapter.stat = async target => target === path ? stat : null;
  p.app.vault.adapter.readBinary = async target => {
    assert.equal(target, path);
    return bytes.buffer;
  };
  p.app.vault.adapter.read = async target => {
    assert.equal(target, path);
    return new TextDecoder().decode(bytes);
  };
  p.websocket.ws = { readyState: 1, bufferedAmount: 0 };
  p.websocket.isConnected = () => true;
  p.websocket.isAuth = true;
  t.after(() => {
    opConfig.clearAllConfigAckWatchdogs(p);
    p.progressTracker.dispose();
  });

  await op.handleSync(p, true);
  const context = p.activeSyncContext;
  assert.ok(p.syncState.pendingSampledConfigChanges.has(path), "legacy sampled config must enter fallback upload queue");

  // Simulate server comparing only sample hash and returning empty SyncEnd for all types
  p.noteSyncEnd = true;
  p.fileSyncEnd = true;
  p.folderSyncEnd = true;
  p.configSyncEnd = true;
  p.syncState.pendingSyncEndTimestamps.setting = Date.now();
  for (const type of ["note", "file", "folder", "setting"]) {
    p.progressTracker.recordSyncEndPage?.(type, 0, true, 0);
    p.progressTracker.setUploadComplete?.(type, true);
    const prog = p.progressTracker.progressMap?.get(type);
    if (prog) {
      prog.uploadComplete = true;
      prog.allPagesReceived = true;
    }
  }
  await op.checkSyncCompletion(p, undefined, context);
  const uploads = p.sent.filter(m => m.action === "SettingModify" && m.data.path === path);
  assert.equal(uploads.length, 1, "should upload mutated 20 MiB CSS even when server ignores sample match");
  await opConfig.receiveConfigModifyAck({ path }, p);
  assert.equal(
    p.configHashManager.getConfirmedDigest(path),
    createHash("sha256").update(bytes).digest("hex"),
    "ACK should populate confirmedDigest for future scans"
  );
  p.configHashManager.flush();
});

test("#4 identical remote config does not enter 800ms ignore window, while real write rechecks after release", async t => {
  const clock = createFakeClock();
  const stubs = {
    ...moduleStubs,
    "../utils/helpers": { ...helpers, dump: noop, dumpError: noop, showSyncNotice: noop },
  };
  const oc = loadModule("src/lib/sync/operator_config.ts", id => stubs[id] ?? {}, {
    window: { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, clearInterval: noop },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    Date: Object.assign(class extends Date { constructor(...a) { super(...(a.length ? a : [clock.now()])); } static now() { return clock.now(); } }),
  });

  const path = ".obsidian/app.json";
  const disk = new Map([[path, { content: '{"a":1}', mtime: 100, ctime: 100, size: 7 }]]);
  const rechecked = [];
  const ignoredCounts = new Map();
  const p = makePlugin([], { configSyncEnabled: true, manualSyncEnabled: false, readonlySyncEnabled: false });
  p.websocket.isAuth = true;
  p.addIgnoredConfigFile = file => {
    ignoredCounts.set(file, (ignoredCounts.get(file) ?? 0) + 1);
    p.ignoredConfigFiles.add(file);
  };
  p.removeIgnoredConfigFile = file => {
    const next = (ignoredCounts.get(file) ?? 0) - 1;
    if (next <= 0) { ignoredCounts.delete(file); p.ignoredConfigFiles.delete(file); }
    else ignoredCounts.set(file, next);
  };
  p.configManager = {
    updateFileState: noop,
    removeFileState: noop,
    handleRawEvent: async file => { rechecked.push(file); },
  };
  p.app.vault.adapter = {
    exists: async file => file === ".obsidian" || disk.has(file),
    stat: async file => {
      const e = disk.get(file);
      return e ? { type: "file", mtime: e.mtime, ctime: e.ctime, size: e.size } : null;
    },
    read: async file => disk.get(file)?.content ?? "",
    readBinary: async file => new TextEncoder().encode(disk.get(file)?.content ?? "").buffer,
    write: async (file, content, opts = {}) => {
      disk.set(file, { content, mtime: opts.mtime ?? clock.now(), ctime: opts.ctime ?? clock.now(), size: content.length });
    },
    mkdir: async () => {},
  };
  p.configHashManager.setFileHash(path, helpers.hashContent('{"a":1}'), 100, 7);
  const confirmed = new Map();
  p.configHashManager.confirm = (key,hash) => confirmed.set(key, hash);
  p.configHashManager.getConfirmedHash = key => confirmed.get(key) ?? null;
  t.after(() => {
    oc.cleanupConfigReloadTimer();
    oc.clearAllConfigAckWatchdogs(p);
    p.progressTracker.dispose();
  });

  // Case A: identical remote content -> must NOT ignore path at all
  await oc.receiveConfigSyncModify({ path, content: '{"a":1}', contentHash: helpers.hashContent('{"a":1}'), mtime: 100, ctime: 100 }, p);
  assert.equal(p.ignoredConfigFiles.has(path), false, "identical remote config must not mute watcher for 800ms");

  // Case B: real remote write -> mutes during 800ms, then rechecks and detects edit made 70ms after write
  await oc.receiveConfigSyncModify({ path, content: '{"a":2}', contentHash: helpers.hashContent('{"a":2}'), mtime: 200, ctime: 100 }, p);
  assert.equal(p.ignoredConfigFiles.has(path), true, "actual write should enter echo-ignore window");
  await clock.advanceBy(70);
  disk.set(path, { content: '{"a":3}', mtime: 270, ctime: 100, size: 7 });
  await clock.advanceBy(750);
  await tick();
  assert.equal(p.ignoredConfigFiles.has(path), false, "ignore flag released after 800ms");
  assert.deepEqual(rechecked, [path], "edit made during 800ms window must be detected on release");
});

test("#5 config audit skips unresolved conflicts and completes cleanly at 32/64 boundaries", async () => {
  for (const conflictCount of [0, 31, 32, 33, 64]) {
    const paths = Array.from({ length: conflictCount }, (_, i) => `.obsidian/plugins/p${i}/data.json`);
    const conflicts = new Set(paths);
    const audited = [];
    const p = makePlugin([], { configSyncEnabled: true });
    p.configConflictManager = { has: file => conflicts.has(file) };
    p.configHashManager.getValidHash = () => null;
    p.configHashManager.getAllPaths = () => paths;
    p.smartSync = { auditConfigChanged: file => audited.push(file) };
    p.app.vault.adapter.exists = async dir => dir === ".obsidian" || dir === ".obsidian/plugins";
    p.app.vault.adapter.list = async dir => {
      if (dir === ".obsidian") return { files: [], folders: conflictCount ? [".obsidian/plugins"] : [] };
      if (dir === ".obsidian/plugins") return { files: [], folders: paths.map(f => f.split("/").slice(0, 3).join("/")) };
      return { files: paths.filter(f => f.startsWith(dir + "/")), folders: [] };
    };
    p.app.vault.adapter.stat = async file => ({ type: "file", mtime: 10, ctime: 10, size: 5 });

    const cm = new ConfigManager(p);
    let offset = 0;
    const result = await cm.auditInventory(offset, () => true, async () => false, next => { offset = next; });
    assert.equal(result.changed.length, 0, `conflictCount=${conflictCount} should report 0 changed`);
    assert.equal(audited.length, 0, `conflictCount=${conflictCount} should not call auditConfigChanged`);
    assert.equal(result.complete, true, `conflictCount=${conflictCount} should complete in one pass`);
    assert.equal(result.missing, false);
  }

  // Real 32 changed items ending at exact array boundary must return complete: true
  const paths = Array.from({ length: 32 }, (_, i) => `.obsidian/plugins/r${i}/data.json`);
  const p = makePlugin([], { configSyncEnabled: true });
  p.configConflictManager = { has: () => false };
  p.configHashManager.getValidHash = () => null;
  p.configHashManager.getAllPaths = () => paths;
  p.smartSync = { auditConfigChanged: noop };
  p.app.vault.adapter.exists = async dir => dir === ".obsidian" || dir === ".obsidian/plugins";
  p.app.vault.adapter.list = async dir => {
    if (dir === ".obsidian") return { files: [], folders: [".obsidian/plugins"] };
    if (dir === ".obsidian/plugins") return { files: [], folders: paths.map(f => f.split("/").slice(0, 3).join("/")) };
    return { files: paths.filter(f => f.startsWith(dir + "/")), folders: [] };
  };
  p.app.vault.adapter.stat = async () => ({ type: "file", mtime: 10, ctime: 10, size: 5 });

  const cm = new ConfigManager(p);
  const result = await cm.auditInventory(0, () => true, async () => false, noop);
  assert.equal(result.changed.length, 32);
  assert.equal(result.complete, true, "32nd item at end of inventory must finish with complete=true");
});

test("a busy path waits for each retry deadline while other config paths drain",async t=>{
  const clock=createFakeClock();
  const {ConfigManager: Manager}=loadModule("src/lib/sync/config_manager.ts",id=>moduleStubs[id]??{}, {window:clock});
  const p=makePlugin([],{configSyncEnabled:true});
  p.websocket.ws={readyState:1};
  const manager=new Manager(p),calls=[];
  t.after(()=>{manager.clearPendingChanges();p.progressTracker.dispose();});
  manager.markInventoryReady();
  manager.checkFileChange=async path=>{
    calls.push(path);
    if(path==="busy")manager.scheduleDeferredPath(path,1500,false,true);
  };
  manager.scheduleDeferredPath("busy",0);
  await clock.advanceBy(0);
  manager.scheduleDeferredPath("next",0);
  await clock.advanceBy(1499);
  assert.deepEqual(calls,["busy","next"]);
  await clock.advanceBy(1);
  assert.deepEqual(calls,["busy","next","busy"]);
  manager.clearPendingChanges();
  await clock.advanceBy(2000);
  assert.equal(calls.length,3);
});

test("unreadable config backup blocks deletion and marks the round failed",async t=>{
  const p=makePlugin([],{configSyncEnabled:true});
  t.after(()=>p.progressTracker.dispose());
  const queue=[];
  p.configConflictManager={has:()=>true,getLoaded:()=>null};
  p.smartSync={retryTransfer:path=>queue.push(path)};
  await opConfig.receiveConfigSyncDelete({path:".obsidian/app.json"},p);
  assert.equal(p.configSyncTasks.failed,1);
  assert.deepEqual(queue,[".obsidian/app.json"]);
});
