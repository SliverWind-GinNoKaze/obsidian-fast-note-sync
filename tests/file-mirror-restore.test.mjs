import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// 冒烟测试：移动端 localStorage 被清除后，FileHashManager 应从文件镜像恢复而非全量重建
// Smoke test: after mobile localStorage eviction, FileHashManager restores from the file mirror
// instead of rebuilding (and re-notifying) from scratch.

const root = path.resolve(import.meta.dirname, "..");

function transpile(relPath) {
  const sourcePath = path.join(root, relPath);
  const source = fs.readFileSync(sourcePath, "utf8");
  return ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
    fileName: sourcePath,
  }).outputText;
}

function loadModule(relPath, requireStub, extraGlobals = {}) {
  const module = { exports: {} };
  vm.runInNewContext(transpile(relPath), {
    require: requireStub,
    module,
    exports: module.exports,
    console,
    window: { setTimeout, clearTimeout },
    setTimeout,
    clearTimeout,
    ...extraGlobals,
  });
  return module.exports;
}

// --- 载入 helpers.ts（提供 LocalStateFileMirror / debounce 等） ---
const helpersRequireStub = (id) => {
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
      return { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: () => undefined }) } };
    case "../helpers_obsidian_bypass":
      return {
        nativeFetch: () => undefined,
        vaultDelete: () => undefined,
        dump: () => undefined,
        dumpError: () => undefined,
        setLogEnabled: () => undefined,
        logLevel: () => undefined,
      };
    default:
      throw new Error(`Unexpected require in helpers: ${id}`);
  }
};
const helpers = loadModule("src/lib/utils/helpers.ts", helpersRequireStub, {
  activeDocument: undefined,
  crypto: { getRandomValues: (a) => a },
});

// --- 载入 file_hash_manager.ts ---
const fhmRequireStub = (id) => {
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
};
const { FileHashManager } = loadModule("src/lib/storage/file_hash_manager.ts", fhmRequireStub);

// --- 假 plugin：localStorage 用 Map，vault.adapter 用 Map（内存文件系统） ---
function makeFakePlugin(localStorageMap, fileMap, { onGetFiles } = {}) {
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
        getFiles: () => {
          if (onGetFiles) onGetFiles();
          return [];
        },
        adapter: {
          list: async () => ({files:[...fileMap.keys()], folders:[]}),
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

const MIRROR_PATH = ".obsidian/plugins/fast-note-sync/fileHashMap.json";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// === 场景 A：写入哈希 → flush → localStorage 与镜像文件都有数据 ===
{
  const ls = new Map();
  const filesA = new Map();
  const plugin = makeFakePlugin(ls, filesA);
  const mgr = new FileHashManager(plugin);
  await mgr.initialize(); // 双空 → 走重建（getFiles 返回空数组，静默完成）

  mgr.setFileHash("notes/a.md", "hash-a", 111, 10);
  mgr.setFileHash("img/b.png", "hash-b", 222, 20);
  mgr.flush();
  await sleep(20); // 等 adapter.write 异步落盘

  assert.equal(ls.has("fns-fileHashMap"), true, "localStorage 应有稳定 key 数据");
  assert.equal(filesA.has(MIRROR_PATH), true, "镜像文件应已写入");
  const mirrored = JSON.parse(JSON.parse(filesA.get(MIRROR_PATH)).rows);
  assert.equal(mirrored["notes/a.md"].hash, "hash-a");
  assert.equal(mirrored["img/b.png"].hash, "hash-b");

  // === 场景 B：模拟移动端 localStorage 被系统清除 → 新实例应从镜像恢复，不重建 ===
  ls.clear();
  let rebuilt = false;
  const plugin2 = makeFakePlugin(ls, filesA, { onGetFiles: () => { rebuilt = true; } });
  const mgr2 = new FileHashManager(plugin2);
  await mgr2.initialize();

  assert.equal(rebuilt, false, "镜像命中时不应触发全量重建（不应调用 vault.getFiles）");
  assert.equal(mgr2.getPathHash("notes/a.md"), "hash-a", "应从镜像恢复哈希");
  assert.equal(mgr2.getValidHash("img/b.png", 222, 20), "hash-b", "mtime/size 应一并恢复");
  assert.equal(ls.has("fns-fileHashMap"), true, "恢复后应回写 localStorage");
}

// === 场景 C：localStorage 与镜像均无 → 走重建路径（getFiles 被调用），不报错 ===
{
  const ls = new Map();
  const files = new Map();
  let rebuilt = false;
  const plugin = makeFakePlugin(ls, files, { onGetFiles: () => { rebuilt = true; } });
  const mgr = new FileHashManager(plugin);
  await mgr.initialize();
  assert.equal(rebuilt, true, "双空时应触发重建");
  assert.equal(mgr.isReady(), true);
}

// === 场景 D：旧版绑定库名的 key 迁移到稳定 key ===
{
  const ls = new Map();
  const files = new Map();
  ls.set("fns-TestVault-fileHashMap", JSON.stringify({ "old/n.md": { hash: "h-old", mtime: 1, size: 2 } }));
  const plugin = makeFakePlugin(ls, files);
  const mgr = new FileHashManager(plugin);
  await mgr.initialize();
  assert.equal(mgr.getPathHash("old/n.md"), "h-old", "旧 key 数据应可读到");
  assert.equal(ls.has("fns-fileHashMap"), true, "旧 key 数据应迁移到稳定 key");
}



{
  const ls = new Map(), disk = new Map();
  const plugin = makeFakePlugin(ls, disk);
  let m = new FileHashManager(plugin);
  await m.initialize();
  for (let i = 0; i < 2048; i++) m.setFileHash(i + ".md", "old", 1, 1);
  m.flush();
  const original = ls.get("fns-fileHashMap");
  m.setLocalHashCache("1.md", "local", 2, 2);
  m.removeFileHash("2.md");
  m.setFileHash("3.md", "acked", 2, 2);
  m.flush();
  await sleep(30);
  assert.equal(ls.get("fns-fileHashMap"), original);
  const parts = [...ls.keys()].filter(k => k.startsWith("fns-hash-part-"));
  assert.ok(parts.length > 0 && parts.length <= 3);
  for (const evict of [false,true]) {
    if (evict) ls.clear();
    else ls.set(parts[0], "{");
    m = new FileHashManager(plugin);
    await m.initialize();
    assert.equal(m.getPathHash("1.md"), "old");
    assert.equal(m.getValidHash("1.md", 2, 2), "local");
    assert.equal(m.getPathHash("2.md"), null);
    assert.equal(m.getPathHash("3.md"), "acked");
    assert.equal(m.getAllPaths().length, 2047);
  }
}
{
  const ls = new Map([["fns-fileHashMap", JSON.stringify({"x.md":{hash:"local",mtime:1,size:2}})]]);
  const m = new FileHashManager(makeFakePlugin(ls, new Map()));
  await m.initialize();
  assert.equal(m.getPathHash("x.md"), null);
}
for (const [size, editing, expected] of [[1,false,4],[8,false,2],[20,false,1],[1,true,1]]) {
  const queue = helpers.hashQueue({smartSync:{editing:()=>editing}});
  let active = 0, peak = 0;
  for (let i=0;i<8;i++) await queue.schedule(size*1048576, async () => {
    peak = Math.max(peak, ++active);
    await sleep(1);
    active--;
  });
  await queue.drain();
  assert.equal(peak, expected);
}

{
  const ls = new Map([["fns-syncHashMap","{}"],["fns-fileHashMap","{}"]]);
  const disk = new Map([[MIRROR_PATH.replace("fileHashMap", "syncHashMap"), '{"gone.md":"stale"}']]);
  const manager = new FileHashManager(makeFakePlugin(ls,disk));
  await manager.initialize();
  assert.equal(manager.getPathHash("gone.md"),null);
}

// Fault injection: retain an old mirror, tear a valid local row or cut power
// between the first mutation and its debounced flush. Healthy shards survive.
{
  const ls = new Map(), disk = new Map();
  const p = makeFakePlugin(ls,disk);
  const m = new FileHashManager(p);
  await m.initialize();
  for(let i=0;i<2048;i++) m.setFileHash(i+".md","base",1,1);
  m.flush();
  const a="1.md", b="2.md";
  assert.notEqual(m.bucket(a),m.bucket(b));
  m.setFileHash(a,"old",2,1);
  m.setFileHash(b,"good",2,1);
  m.flush();
  await sleep(25);
  const previous = new Map(disk);
  m.setFileHash(a,"latest",3,1);
  const interrupted = new Map(ls);
  m.flush();
  await sleep(25);
  const key = "fns-hash-part-v1-"+m.bucket(a);
  const restart = async (local, files) => {
    const next = new FileHashManager(makeFakePlugin(new Map(local),new Map(files)));
    await next.initialize();
    assert.equal(next.getPathHash(b),"good");
    return next;
  };
  const torn = new Map(ls);
  torn.set(key,ls.get(key).replace("latest","broken"));
  assert.equal((await restart(torn,disk)).getPathHash(a),"latest");
  for (const local of [torn,interrupted]) {
    const next = await restart(local,previous);
    assert.equal(next.getPathHash(a),null,"never restore stale ACK");
    assert.equal(next.getValidHash(a,2,1),null);
    assert.ok(next.requiresVerification(a));
    assert.ok(!next.requiresVerification(b));
    next.setLocalHashCache(a,"scanned",4,1);
    assert.ok(next.requiresVerification(a));
    next.setFileHash(a,"verified",4,1);
    assert.ok(!next.requiresVerification(a));
    next.flush();
  }
}

// A burst of edits reserves one generation and writes one shard. Removing
// a path that was already gone must not create a phantom interrupted write.
{
  const ls = new Map(), disk = new Map(), writes = [];
  const p = makeFakePlugin(ls,disk);
  const m = new FileHashManager(p);
  await m.initialize();
  for(let i=0;i<2048;i++) m.setFileHash("note-"+i+".md","base",1,1);
  m.flush();
  const save = p.app.saveLocalStorage;
  p.app.saveLocalStorage = (key,value)=>{writes.push(key);save(key,value);};
  m.removeFileHashes(["nonexistent.md"]);
  m.flush();
  assert.equal(writes.length,0);
  for(let i=0;i<1000;i++) m.setLocalHashCache("note-5.md","edit-"+i,i+2,3);
  m.flush();
  assert.equal(writes.filter(k=>k==="fns-hash-revisions-v2").length,1);
  assert.equal(writes.filter(k=>k.startsWith("fns-hash-part-v1-")).length,1);
  assert.ok(!writes.includes("fns-fileHashMap"));
  await sleep(25);
  for(let i=0;i<3;i++){
    const next = new FileHashManager(p);
    await next.initialize();
    assert.equal(next.getPathHash("note-5.md"),"base");
    assert.equal(next.getValidHash("note-5.md",1001,3),"edit-999");
    assert.equal(next.getAllPaths().length,2048);
  }
}

// A corrupt revision list must not revive other buckets after the first
// successful repair followed by another crash.
{
  const ls = new Map(), disk = new Map();
  const p=makeFakePlugin(ls,disk);
  let m=new FileHashManager(p);
  await m.initialize();
  for(let i=0;i<1200;i++) m.setFileHash(i+".md","original",1,1);
  m.flush();
  m.setFileHash("2.md","old",2,2);
  m.flush();
  await sleep(20);
  ls.set("fns-hash-revisions-v2","[bad");
  m=new FileHashManager(p);
  await m.initialize();
  assert.equal(m.getPathHash("2.md"),null);
  m.setFileHash("1.md","new",3,3);
  m.flush();
  m=new FileHashManager(p);
  await m.initialize();
  assert.equal(m.getPathHash("1.md"),"new");
  assert.equal(m.getPathHash("2.md"),null);
  assert.ok(m.requiresVerification("2.md"));
}

// D3-A: an incompatible persisted hash schema is discarded instead of reused.
{
  const ls = new Map([
    ["fns-hash-schema", "3"],
    ["fns-fileHashMap", JSON.stringify({ "old.md": { hash: "old", mtime: 1, size: 2 } })],
    ["fns-syncHashMap", JSON.stringify({ "old.md": "old" })],
  ]);
  const m = new FileHashManager(makeFakePlugin(ls, new Map()));
  await m.initialize();
  assert.equal(m.getPathHash("old.md"), null);
  assert.equal(m.getValidHash("old.md", 1, 2), null);
  assert.equal(ls.get("fns-hash-schema"), "2");
}

// A guarded shard clears its quarantine only after every known path has a sync base.
{
  const fnv = (data) => {
    let h = 2166136261;
    for (let i = 0; i < data.length; i++) h = Math.imul(h ^ data.charCodeAt(i), 16777619);
    return (h >>> 0).toString(16);
  };
  const shardData = (id, revision, guarded, rows) => {
    const payload = `${id}:${revision}:${guarded ? 1 : 0}:${JSON.stringify(rows)}`;
    return `v2:${fnv(payload)}:${payload}`;
  };
  const ls = new Map(), disk = new Map();
  const p = makeFakePlugin(ls, disk);
  let m = new FileHashManager(p);
  await m.initialize();
  for (let i = 0; i < 1200; i++) m.setFileHash(i + ".md", "base", 1, 1);
  m.flush();
  await sleep(25);
  m.setLocalHashCache("1.md", "cache", 2, 2);
  m.flush();
  await sleep(25);
  const target = "1.md";
  const id = m.bucket(target);
  const key = "fns-hash-part-v1-" + id;
  const mirrorKey = `.obsidian/plugins/fast-note-sync/hash-part-${id}.json`;
  const raw = ls.get(key);
  const header = /^v2:[0-9a-f]+:(\d+):(\d+):([01]):/.exec(raw);
  assert.equal(Number(header[1]), id);
  const revision = Number(header[2]);
  const rows = JSON.parse(raw.slice(header[0].length));
  const guardedRows = rows.map(row => row[0] === target ? [row[0], row[1], null] : row);
  const guarded = shardData(id, revision, true, guardedRows);
  ls.set(key, guarded);
  disk.set(mirrorKey, guarded);

  m = new FileHashManager(makeFakePlugin(ls, disk));
  await m.initialize();
  assert.ok(m.quarantined.has(id));
  assert.equal(m.requiresVerification(target), true);
  assert.equal(new RegExp(`^v2:[0-9a-f]+:${id}:${revision}:([01]):`).exec(ls.get(key))[1], "1");

  m.setFileHash(target, "verified", 2, 2);
  assert.equal(m.quarantined.has(id), false);
  assert.equal(m.requiresVerification(target), false);
  m.flush();
  await sleep(25);
  assert.equal(new RegExp(`^v2:[0-9a-f]+:${id}:(\\d+):([01]):`).exec(ls.get(key))[2], "0");
  assert.equal(new RegExp(`^v2:[0-9a-f]+:${id}:\\d+:([01]):`).exec(disk.get(mirrorKey))[1], "0");
}

// Guarded shard whose paths all have sync bases is cleared during restore.
{
  const fnv = (data) => {
    let h = 2166136261;
    for (let i = 0; i < data.length; i++) h = Math.imul(h ^ data.charCodeAt(i), 16777619);
    return (h >>> 0).toString(16);
  };
  const ls = new Map(), disk = new Map();
  const p = makeFakePlugin(ls, disk);
  let m = new FileHashManager(p);
  await m.initialize();
  for (let i = 0; i < 1200; i++) m.setFileHash(i + ".md", "base", 1, 1);
  m.flush();
  await sleep(25);
  m.setLocalHashCache("1.md", "cache", 2, 2);
  m.flush();
  await sleep(25);
  const id = m.bucket("1.md");
  const key = "fns-hash-part-v1-" + id;
  const mirrorKey = `.obsidian/plugins/fast-note-sync/hash-part-${id}.json`;
  const raw = ls.get(key);
  const match = /^v2:[0-9a-f]+:\d+:(\d+):[01]:(.*)$/s.exec(raw);
  const payload = `${id}:${match[1]}:1:${match[2]}`;
  const guarded = `v2:${fnv(payload)}:${payload}`;
  ls.set(key, guarded);
  disk.set(mirrorKey, guarded);

  m = new FileHashManager(makeFakePlugin(ls, disk));
  await m.initialize();
  assert.equal(m.quarantined.has(id), false);
  assert.equal(new RegExp(`^v2:[0-9a-f]+:${id}:\\d+:([01]):`).exec(ls.get(key))[1], "0");
  assert.equal(new RegExp(`^v2:[0-9a-f]+:${id}:\\d+:([01]):`).exec(disk.get(mirrorKey))[1], "0");
}

// Both copies torn. No alarm during recovery and no trusting an entire
// partition because one member was acknowledged.
{
  const ls = new Map(), disk = new Map(), p = makeFakePlugin(ls,disk);
  let m = new FileHashManager(p);
  await m.initialize();
  const names = Array.from({length:1200},(_,i)=>i+".md");
  for(const path of names) m.setFileHash(path,"base",1,1);
  m.flush();
  await sleep(25);
  const id=m.bucket("1.md");
  const [a,b,c]=names.filter(path=>m.bucket(path)===id);
  const healthy=names.find(path=>m.bucket(path)!==id);
  const key="fns-hash-part-v1-"+id;
  const mirror=".obsidian/plugins/fast-note-sync/hash-part-"+id+".json";
  const notices=[], logs=[];
  const oldNotice=helpers.showSyncNotice;
  helpers.showSyncNotice=msg=>notices.push(msg);
  const tear=async()=>{
    ls.set(key,"torn");disk.set(mirror,"torn");
    m=new FileHashManager(p);await m.initialize();
    assert.equal(m.awaitingRepair(a),true);
    assert.equal(m.getPathHash(healthy),"base");
  };
  await tear();
  m.setFileHash(a,"ok",1,1);
  m.flush(); await sleep(25);
  m=new FileHashManager(p);await m.initialize();
  assert.equal(m.awaitingRepair(a),false);
  assert.equal(m.awaitingRepair(b),true);
  const files=[a,b,healthy].map(path=>({path,extension:"md",stat:{mtime:1,size:1}}));
  let reads=0;
  Object.assign(p.app.vault,{
    getFiles:()=>files, getFileByPath:path=>files.find(f=>f.path===path),
    getAbstractFileByPath:path=>files.find(f=>f.path===path),
    read:async f=>{reads++;assert.equal(f.path,b);return "b"}
  });
  p.syncState={conflictedPaths:new Set()};
  p.reportRepairFailure=paths=>logs.push(...paths);
  const remote=[{path:b,contentHash:helpers.hashContent("b"),size:1}];
  p.api={mirrorInventory:async kind=>kind==="note"?remote:[]};
  const run=()=>m.repairPartitions(()=>true,async()=>false);
  await m.repairPartitions(()=>false,async()=>false);
  assert.equal(reads,0);
  remote.push({path:c,contentHash:"remote",size:1});
  assert.equal(await run(),true);
  assert.equal(reads,1);
  assert.deepEqual([...m.recoveryPulls()],[c]);
  assert.equal(m.awaitingRepair(b),false);
  m.setFileHash(c,"remote",1,1);
  files.push({path:c,extension:"md",stat:{mtime:1,size:1}});
  assert.deepEqual([...m.recoveryPulls()],[]);
  await run();
  assert.equal(m.repairCount(),0);
  assert.deepEqual(notices,[]);
  await sleep(25);
  await tear();
  p.app.vault.read=async()=>"different";
  await run();await run();
  assert.deepEqual(notices,[]);
  await run();await run();
  assert.equal(notices.length,1);
  assert.deepEqual(logs.sort(),[a,b,c].sort());
  assert.equal(m.awaitingRepair(b),true);
  assert.equal(m.repairDelay(),900000);
  helpers.showSyncNotice=oldNotice;
}

// Primary quota exhaustion is recoverable when the mirror holds the
// exact same generation. No alert and no older generation on restart.
{
  const ls=new Map(),disk=new Map(),p=makeFakePlugin(ls,disk);
  const m=new FileHashManager(p);
  await m.initialize();
  for(let i=0;i<1200;i++)m.setFileHash(i+".md","base",1,1);
  m.flush();await sleep(25);
  const save=p.app.saveLocalStorage,notices=[];
  const oldNotice=helpers.showSyncNotice;
  helpers.showSyncNotice=message=>notices.push(message);
  p.app.saveLocalStorage=(key,data)=>{
    if(key.startsWith("fns-hash-part-v1-") && data) throw Error("quota");
    save(key,data);
  };
  for(let i=0;i<4;i++){
    m.setFileHash("97.md","new"+i,2+i,1);
    m.flush();
  }
  await sleep(30);
  assert.equal(m.repairCount(),1);
  await m.repairPartitions(()=>true,async()=>false);
  assert.equal(m.repairCount(),0);
  assert.deepEqual(notices,[]);
  p.app.saveLocalStorage=save;
  const restored=new FileHashManager(p);
  await restored.initialize();
  assert.equal(restored.getPathHash("97.md"),"new3");
  assert.deepEqual(notices,[]);
  helpers.showSyncNotice=oldNotice;
}

// Single-map stores: only a valid newer snapshot may override a usable copy.
// 单表存储仅允许校验通过的较新副本覆盖可用副本。
{
  const ls = new Map(), disk = new Map(), plugin = makeFakePlugin(ls, disk);
  const manager = new FileHashManager(plugin);
  await manager.initialize();
  const snapshots = [
    ["fns-fileHashMap", MIRROR_PATH],
    ["fns-syncHashMap", MIRROR_PATH.replace("fileHashMap", "syncHashMap")],
  ];
  manager.setFileHash("one.md", "old", 1, 1);
  manager.flush();
  await sleep(25);
  const oldLocal = new Map(ls), oldDisk = new Map(disk);

  // Both local writes fail. Also reject write-back during the first restart.
  // 两次本地写入均因配额失败，首次重启仍无法回写。
  const save = plugin.app.saveLocalStorage;
  const notice = helpers.showSyncNotice;
  helpers.showSyncNotice = () => {};
  plugin.app.saveLocalStorage = (key, value) => {
    if (snapshots.some(([name]) => name === key)) throw new Error("quota exceeded");
    save(key, value);
  };
  try {
    manager.setFileHash("one.md", "latest", 2, 2);
    manager.flush();
    await sleep(25);
    for (const [key, file] of snapshots) {
      assert.equal(ls.get(key), oldLocal.get(key));
      assert.ok(JSON.parse(disk.get(file)).generation > JSON.parse(ls.get(key)).generation);
    }
    const blocked = new FileHashManager(plugin);
    await blocked.initialize();
    assert.equal(blocked.getPathHash("one.md"), "latest");
    assert.equal(blocked.getValidHash("one.md", 2, 2), "latest");
  } finally {
    plugin.app.saveLocalStorage = save;
    helpers.showSyncNotice = notice;
  }

  const repaired = new FileHashManager(plugin);
  await repaired.initialize();
  for (const [key, file] of snapshots) assert.equal(ls.get(key), disk.get(file));
  const ahead = new FileHashManager(makeFakePlugin(ls, oldDisk));
  await ahead.initialize();
  assert.equal(ahead.getPathHash("one.md"), "latest");
  assert.equal(ahead.getValidHash("one.md", 2, 2), "latest");

  for (const [, file] of snapshots) {
    const broken = JSON.parse(disk.get(file));
    broken.rows = broken.rows.replace("latest", "tampered");
    disk.set(file, JSON.stringify(broken));
  }
  const intact = new FileHashManager(makeFakePlugin(oldLocal, disk));
  await intact.initialize();
  assert.equal(intact.getPathHash("one.md"), "old");
  assert.equal(intact.getValidHash("one.md", 1, 1), "old");
}
console.log("file-mirror-restore.test.mjs: all scenarios passed");
