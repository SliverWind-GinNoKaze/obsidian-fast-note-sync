// Run with: node --test tests/round6-hash-events-fixes.test.mjs
// Round 6 回归测试：FileHashManager.clearAll 清理隔离状态；deferred rename 源路径重建后补发目标事件。
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");
const noop = () => {};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function loadModule(relPath, requireStub, extraGlobals = {}) {
  const sourcePath = path.join(root, relPath);
  const source = fs.readFileSync(sourcePath, "utf8");
  const module = { exports: {} };
  vm.runInNewContext(
    ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
      fileName: sourcePath,
    }).outputText,
    {
      module,
      exports: module.exports,
      require: requireStub,
      console,
      window: {
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        addEventListener: noop,
        removeEventListener: noop,
      },
      setTimeout,
      clearTimeout,
      ...extraGlobals,
    },
  );
  return module.exports;
}

// ---------------------------------------------------------------------------
// 1) FileHashManager.clearAll() 隔离/修复状态与持久化分片头
// ---------------------------------------------------------------------------
const helpers = loadModule(
  "src/lib/utils/helpers.ts",
  (id) => {
    switch (id) {
      case "obsidian":
        return {
          Notice: class { setMessage() {} hide() {} },
          normalizePath: (p) => p,
          TFolder: class {},
          Platform: { isMobile: false },
          App: class {},
        };
      case "../../i18n/lang":
        return { $: (key) => key };
      case "../../main":
        return {};
      case "../sync/sync_log_manager":
        return { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: noop }) } };
      case "../helpers_obsidian_bypass":
        return {
          nativeFetch: () => undefined,
          vaultDelete: () => undefined,
          dump: noop,
          dumpError: noop,
          setLogEnabled: noop,
          logLevel: noop,
        };
      default:
        throw new Error(`Unexpected require in helpers: ${id}`);
    }
  },
  { activeDocument: undefined, crypto: { getRandomValues: (a) => a } },
);

const { FileHashManager } = loadModule("src/lib/storage/file_hash_manager.ts", (id) => {
  switch (id) {
    case "obsidian":
      return { Platform: { isAndroidApp: false } };
    case "../utils/helpers":
      return helpers;
    case "../../main":
      return {};
    default:
      throw new Error(`Unexpected require in file_hash_manager: ${id}`);
  }
});

function makeFakePlugin(localStorageMap, fileMap) {
  return {
    manifest: { id: "fast-note-sync", dir: ".obsidian/plugins/fast-note-sync" },
    settings: {},
    app: {
      loadLocalStorage: (key) => (localStorageMap.has(key) ? localStorageMap.get(key) : null),
      saveLocalStorage: (key, value) => {
        if (value === null || value === undefined) localStorageMap.delete(key);
        else localStorageMap.set(key, value);
      },
      vault: {
        configDir: ".obsidian",
        getName: () => "TestVault",
        getFiles: () => [],
        adapter: {
          list: async () => ({ files: [...fileMap.keys()], folders: [] }),
          exists: async (p) => fileMap.has(p),
          read: async (p) => {
            if (!fileMap.has(p)) throw new Error("ENOENT: " + p);
            return fileMap.get(p);
          },
          write: async (p, data) => {
            fileMap.set(p, data);
          },
        },
      },
    },
  };
}

const fnv = (data) => {
  let h = 2166136261;
  for (let i = 0; i < data.length; i++) h = Math.imul(h ^ data.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16);
};
const signShard = (id, revision, mode, rows) => {
  const payload = `${id}:${revision}:${mode}:${JSON.stringify(rows)}`;
  return `v2:${fnv(payload)}:${payload}`;
};
const parseShard = (raw) => {
  const match = /^v2:([0-9a-f]+):(\d+):(\d+):([012]):(.*)$/s.exec(raw);
  assert.ok(match, "shard must keep v2 envelope");
  const [, checksum, id, revision, mode, rows] = match;
  assert.equal(checksum, fnv(raw.slice(4 + checksum.length)), "shard checksum must stay valid");
  return { id: Number(id), revision: Number(revision), mode: Number(mode), rows: JSON.parse(rows) };
};

test("clearAll clears quarantine/lost-membership/repair state and rewrites clean shard headers", async () => {
  const ls = new Map();
  const disk = new Map();
  const p = makeFakePlugin(ls, disk);
  let mgr = new FileHashManager(p);
  await mgr.initialize();

  const names = Array.from({ length: 1200 }, (_, i) => `${i}.md`);
  for (const name of names) mgr.setFileHash(name, "base", 1, 1);
  mgr.flush();
  await sleep(20);

  const target = "1.md";
  const targetId = mgr.bucket(target);
  const otherTarget = names.find((name) => mgr.bucket(name) !== targetId);
  const otherId = mgr.bucket(otherTarget);
  assert.notEqual(targetId, otherId);

  // 确保两个分片已写入（写分片需要一次 touch/落盘）
  mgr.setLocalHashCache(target, "cache", 2, 2);
  mgr.setLocalHashCache(otherTarget, "cache", 2, 2);
  mgr.flush();
  await sleep(30);

  const keyFor = (id) => `fns-hash-part-v1-${id}`;
  const mirrorFor = (id) => `.obsidian/plugins/fast-note-sync/hash-part-${id}.json`;

  // 把 target 所在分片改成 guarded，且 target 缺失 sync base；另一分片改成 incomplete（丢失成员）
  for (const [id, damagedPath, mode] of [[targetId, target, 1], [otherId, otherTarget, 2]]) {
    const raw = ls.get(keyFor(id));
    assert.ok(raw, `shard ${id} exists`);
    const parsed = parseShard(raw);
    const rows = parsed.rows.map((row) => (row[0] === damagedPath ? [row[0], row[1], null] : row));
    const signed = signShard(id, parsed.revision, mode, rows);
    ls.set(keyFor(id), signed);
    disk.set(mirrorFor(id), signed);
  }

  mgr = new FileHashManager(makeFakePlugin(ls, disk));
  await mgr.initialize();
  assert.equal(mgr.quarantined.has(targetId), true);
  assert.equal(mgr.lostMembership.has(otherId), true);
  assert.equal(mgr.awaitingRepair(target), true);
  assert.equal(mgr.awaitingRepair(otherTarget), true);

  // 模拟修复失败（连续 3 次 block 后 repairFailures 达到阈值）与用户手动放行、存储失败标记
  const noteFile = { path: target, extension: "md", stat: { mtime: 1, size: 9 } };
  const failures = [];
  Object.assign(mgr.plugin.app.vault, {
    getFiles: () => [noteFile],
    getFileByPath: (p) => (p === target ? noteFile : null),
    getAbstractFileByPath: (p) => (p === target ? noteFile : null),
    read: async () => "local!!",
  });
  mgr.plugin.syncState = { conflictedPaths: new Set() };
  mgr.plugin.reportRepairFailure = (paths) => failures.push(...paths);
  mgr.plugin.api = {
    mirrorInventory: async (kind) =>
      kind === "note" ? [{ path: target, contentHash: helpers.hashContent("remote"), size: 9 }] : [],
  };
  const oldNotice = helpers.showSyncNotice;
  helpers.showSyncNotice = noop;
  try {
    for (let i = 0; i < 3; i++) {
      await mgr.repairPartitions(() => true, async () => false);
    }
    assert.equal(mgr.repairDelay(), 900000, "three blocked attempts should back off");
    assert.ok(mgr.repairFailures.has(targetId));
    mgr.releaseRepairHold(target);
    assert.equal(mgr.awaitingRepair(target), false, "manual bypass releases this path");
    mgr.storageFailures.add(keyFor(targetId));
    mgr.storageChecks = 3;
    assert.ok(mgr.repairCount() > 0);
  } finally {
    helpers.showSyncNotice = oldNotice;
  }

  // 完整重置
  mgr.clearAll();
  assert.equal(mgr.hashMap.size, 0);
  assert.equal(mgr.syncHashMap.size, 0);
  assert.equal(mgr.quarantined.size, 0, "quarantine must be cleared");
  assert.equal(mgr.lostMembership.size, 0, "lost membership must be cleared");
  assert.equal(mgr.repairFailures.size, 0, "repair failures must be cleared");
  assert.equal(mgr.manualRepairBypass.size, 0, "manual bypass must be cleared");
  assert.equal(mgr.storageFailures.size, 0, "storage failures must be cleared");
  assert.equal(mgr.repairCount(), 0);
  assert.equal(mgr.repairDelay(), 60000, "repair backoff must reset");
  assert.equal(mgr.awaitingRepair(target), false);
  assert.equal(mgr.awaitingRepair(otherTarget), false);
  assert.equal(mgr.recoveryPulls().length, 0);

  // 所有分片头都应写成 clean（mode 0）且行为空
  assert.equal(mgr.partIds.size, 64, "all shards are rewritten on full reset");
  for (const id of mgr.partIds) {
    assert.equal(parseShard(ls.get(keyFor(id))).mode, 0, `shard ${id} ls header clean`);
  }
  assert.equal(parseShard(ls.get(keyFor(targetId))).rows.length, 0);
  assert.equal(parseShard(ls.get(keyFor(otherId))).rows.length, 0);
  assert.equal(JSON.parse(ls.get("fns-fileHashMap")).constructor, Object);
  assert.deepEqual(JSON.parse(JSON.parse(ls.get("fns-fileHashMap")).rows), {});
  assert.deepEqual(JSON.parse(JSON.parse(ls.get("fns-syncHashMap")).rows), {});

  await sleep(30);
  for (const id of [targetId, otherId]) {
    const mirrored = disk.get(mirrorFor(id));
    assert.ok(mirrored, `mirror for shard ${id} should be rewritten`);
    assert.equal(parseShard(mirrored).mode, 0, `shard ${id} mirror header clean`);
  }

  // 重启后不应复原隔离；后续扫描/修复可正常推进
  const restored = new FileHashManager(makeFakePlugin(ls, disk));
  await restored.initialize();
  assert.equal(restored.quarantined.size, 0);
  assert.equal(restored.lostMembership.size, 0);
  assert.equal(restored.awaitingRepair(target), false);
  assert.equal(restored.awaitingRepair(otherTarget), false);
  assert.equal(restored.getAllPaths().length, 0);
  assert.equal(await restored.repairPartitions(() => true, async () => false), false);

  restored.bulkSetFromScanned(new Map([[target, { hash: "new-local", mtime: 5, size: 9 }]]));
  restored.setFileHash(target, "new-local", 5, 9);
  restored.flush();
  await sleep(20);
  assert.equal(restored.getPathHash(target), "new-local");
  assert.equal(restored.awaitingRepair(target), false);
  assert.equal(parseShard(ls.get(keyFor(targetId))).mode, 0);

  const again = new FileHashManager(makeFakePlugin(ls, disk));
  await again.initialize();
  assert.equal(again.getPathHash(target), "new-local");
  assert.equal(again.awaitingRepair(target), false);
});

// ---------------------------------------------------------------------------
// 2) EventManager: deferred rename 后源路径重建，目标路径仍须收到事件
// ---------------------------------------------------------------------------
class TFile {
  constructor(filePath, content = "", mtime = 100) {
    this.path = filePath;
    this.name = filePath.split("/").pop();
    this.extension = this.name.includes(".") ? this.name.split(".").pop() : "";
    this.content = content;
    this.stat = { mtime, ctime: mtime, size: Buffer.byteLength(String(content)) };
  }
}
class TFolder {
  constructor(folderPath) {
    this.path = folderPath;
  }
}
function normalizePath(value) {
  return String(value).replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
}

function createEventHarness() {
  const calls = {
    noteModify: [],
    fileModify: [],
    noteDelete: [],
    fileDelete: [],
    noteRename: [],
    fileRename: [],
    folderModify: [],
    folderDelete: [],
    folderRename: [],
  };
  const { EventManager } = loadModule("src/lib/utils/events_manager.ts", (spec) => {
    switch (spec) {
      case "obsidian":
        return {
          TFile,
          TFolder,
          TAbstractFile: class {},
          normalizePath,
          Platform: { isMobile: false },
        };
      case "./helpers":
        return {
          dump: noop,
          dumpError: noop,
          configIsPathExcluded: () => false,
          getConfigSyncCustomDirs: () => [],
          isPathInConfigSyncDirs: () => false,
          isPathExcluded: () => false,
          isLargeBinarySyncRisk: () => false,
          isPathExcludedFromConfig: () => false,
        };
      case "../sync/operator_note":
        return {
          noteModify: async (file) => { calls.noteModify.push(file.path); },
          noteDelete: async (file) => { calls.noteDelete.push(file.path); },
          noteRename: async (file, oldPath) => { calls.noteRename.push({ from: oldPath, to: file.path }); },
          noteDeleteByPath: async (filePath) => { calls.noteDelete.push(filePath); },
        };
      case "../sync/operator_file":
        return {
          fileModify: async (file) => { calls.fileModify.push(file.path); },
          fileDelete: async (file) => { calls.fileDelete.push(file.path); },
          fileRename: async (file, oldPath) => { calls.fileRename.push({ from: oldPath, to: file.path }); },
          fileDeleteByPath: async (filePath) => { calls.fileDelete.push(filePath); },
        };
      case "../sync/operator_folder":
        return {
          folderModify: async (folder) => { calls.folderModify.push(folder.path); },
          folderDelete: async (folder) => { calls.folderDelete.push(folder.path); },
          folderRename: async (folder, oldPath) => { calls.folderRename.push({ from: oldPath, to: folder.path }); },
          folderDeleteByPath: async (folderPath) => { calls.folderDelete.push(folderPath); },
        };
      case "../sync/operator_config":
        return { configShouldSyncFile: () => true };
      case "../../views/note-history/history-modal":
        return { NoteHistoryModal: class {} };
      case "../../views/share-modal":
        return { ShareModal: class {} };
      case "../../i18n/lang":
        return { $: (key) => key };
      case "../sync/sync_log_manager":
        return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop, resolveFailures: noop }) } };
      default:
        throw new Error(`Unexpected require in events_manager: ${spec}`);
    }
  });

  const vaultFiles = new Map();
  const ignored = new Set();
  const lastSyncPathDeleted = new Set();
  const lastSyncPathRenamed = new Set();
  const plugin = {
    isSyncing: true,
    settings: {
      syncEnabled: true,
      readonlySyncEnabled: false,
      manualSyncEnabled: false,
      offlineDeleteSyncEnabled: true,
      syncUpdateDelay: 0,
      configSyncEnabled: true,
    },
    websocket: { isAuth: true, oneWayPending: false },
    syncState: { direction: undefined },
    app: {
      vault: {
        configDir: ".obsidian",
        getAbstractFileByPath: (p) => vaultFiles.get(p) ?? null,
      },
    },
    isIgnoredFile: (p) => ignored.has(normalizePath(p)),
    lastSyncPathDeleted,
    lastSyncPathRenamed,
  };
  const em = new EventManager(plugin);
  return { em, plugin, calls, vaultFiles, ignored, lastSyncPathDeleted, lastSyncPathRenamed };
}

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

test("deferred rename A->B with recreated A still emits B event and A modify", async () => {
  const { em, plugin, calls, vaultFiles } = createEventHarness();
  const fileB = new TFile("b.md", "moved-content");
  vaultFiles.set("b.md", fileB);

  plugin.isSyncing = true;
  // 同步期间：A.md -> B.md
  em.watchRename(fileB, "a.md");
  // 随后在原路径 A.md 重建文件并写入修改
  const newA = new TFile("a.md", "fresh-content");
  vaultFiles.set("a.md", newA);
  em.watchModify(newA);

  await flushMicrotasks();
  assert.deepEqual(calls.noteModify, [], "events stay deferred while syncing");
  assert.deepEqual(calls.noteRename, []);

  plugin.isSyncing = false;
  em.flushDeferredVaultEvents();
  await flushMicrotasks();

  assert.deepEqual(calls.noteRename, [], "must not rename over the recreated origin");
  assert.deepEqual(calls.noteDelete, [], "must not delete recreated origin");
  assert.deepEqual(
    [...calls.noteModify].sort(),
    ["a.md", "b.md"],
    "both the new origin modify and the moved target must be reported",
  );
  assert.equal(calls.noteModify.includes("b.md"), true, "B must not lose its upload event");
  assert.equal(calls.noteModify.includes("a.md"), true, "A modify must still run");
  assert.equal(em.pendingRenamePaths.size, 0);
  assert.equal(em.pendingRenameOrigin.size, 0);
});

test("deferred rename without recreated origin still emits rename, and missing target is skipped", async () => {
  const { em, plugin, calls, vaultFiles } = createEventHarness();
  const fileB = new TFile("b.md", "moved");
  vaultFiles.set("b.md", fileB);
  plugin.isSyncing = true;
  em.watchRename(fileB, "a.md");
  plugin.isSyncing = false;
  em.flushDeferredVaultEvents();
  await flushMicrotasks();
  assert.deepEqual(calls.noteRename, [{ from: "a.md", to: "b.md" }]);
  assert.deepEqual(calls.noteModify, []);

  // Origin recreated but target already deleted: no event for missing target
  const fileD = new TFile("d.md", "moved");
  vaultFiles.set("d.md", fileD);
  const newC = new TFile("c.md", "new");
  vaultFiles.set("c.md", newC);
  plugin.isSyncing = true;
  em.watchRename(fileD, "c.md");
  vaultFiles.delete("d.md");
  plugin.isSyncing = false;
  calls.noteModify.length = 0;
  em.flushDeferredVaultEvents();
  await flushMicrotasks();
  assert.deepEqual(calls.noteModify, []);
});
