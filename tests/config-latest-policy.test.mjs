import {test} from "node:test";
import assert from "node:assert/strict";
import {helpers, loadModule, makePlugin, moduleStubs, opConfig} from "./simulation-fixture.mjs";

const {LocalStorageManager} = loadModule("src/lib/storage/local_storage_manager.ts", id => moduleStubs[id] ?? {});
const path = ".obsidian/app.json";
const virtual = "_localStorage/pdfjs.history";
const local = '{"a":1}', remote = '{"a":2}';
const bytes = s => new TextEncoder().encode(s).buffer;
function setup(t, settings = {}) {
  const p = makePlugin([], {configSyncEnabled:true, pdfSyncEnabled:true, ...settings});
  p.localStorageManager = new LocalStorageManager(p);
  p.websocket.ws = {readyState:1};
  const disk = new Map([[path, local]]), conflicts = new Map(), queued = [];
  Object.assign(p.app.vault.adapter, {
    exists: async x => x === ".obsidian" || disk.has(x),
    mkdir: async x => disk.set(x,null),
    stat: async x => disk.has(x) ? {type:"file", mtime:100, ctime:1, size:disk.get(x).length} : null,
    readBinary: async x => bytes(disk.get(x)), read: async x => disk.get(x),
    write: async (x,v) => disk.set(x,v),
  });
  p.smartSync = {configChanged:x=>queued.push(x),retryTransfer:x=>assert.fail(x)};
  p.configConflictManager = {
    isBlocked:x=>conflicts.has(x),
    has:x=>conflicts.has(x),getLoaded:x=>conflicts.get(x),drop:async x=>conflicts.delete(x),
    recordConflict:async r=>conflicts.set(r.path,r),
  };
  const receive = (x,content=remote,mtime=40200,hash=helpers.hashContent(content)) =>
    opConfig.receiveConfigSyncModify({path:x,content,mtime,ctime:1,contentHash:hash},p);
  t.after(()=>{opConfig.clearAllConfigAckWatchdogs(p);opConfig.cleanupConfigReloadTimer();p.progressTracker.dispose();});
  return {p,disk,conflicts,queued,receive};
}

test("latest supersedes stale pending for current local version and honours config override",async t=>{
  for(const [global,override,manual] of [["","",false],["manualMerge","latest",false],["","manualMerge",true]]){
    const {p,disk,conflicts,receive} = setup(t,{offlineSyncStrategy:global,configSyncStrategy:override});
    p.pendingConfigModifies.set(path,helpers.hashContent(local));
    await receive(path);
    assert.equal(conflicts.has(path),manual);
    assert.equal(disk.get(path),manual?local:remote);
    assert.equal(p.pendingConfigModifies.has(path),manual);
    if(!manual) assert.ok([...disk].some(([k,v])=>k.includes("/conflict-archive/")&&JSON.parse(v).content===local));
  }
});

test("virtual config can converge old conflicts by timestamp or exact equality, never by an invented time",async t=>{
  for(const mode of ["local","remote","unknown","same"]){
    const {p,conflicts,queued,receive} = setup(t);
    p.store.set("pdfjs.history",local);
    conflicts.set(virtual,{localContent:local});
    const stamp=mode==="unknown"?0:p.localStorageManager.getStorageSnapshot(virtual).mtime;
    await receive(virtual,mode==="same"?local:remote,stamp+(mode==="local"?-40000:40000));
    assert.equal(conflicts.has(virtual),mode==="unknown",mode);
    assert.equal(p.store.get("pdfjs.history"),mode==="remote"?remote:local);
    assert.deepEqual(queued,mode==="local"?[virtual]:[]);
    assert.deepEqual(p.sent.map(m=>m.data.content),mode==="local"?[local]:[]);
  }
});

test("manual JSON merge uploads all bytes even with matching sampled hashes and waits for ACK",async t=>{
  const {p,disk} = setup(t);
  const left='{"v":"'+"x".repeat(6*1024*1024), right="y".repeat(14*1024*1024)+'"}';
  const merged=left+"1"+right;
  const hash=await helpers.hashArrayBuffer(bytes(left+"0"+right));
  p.configHashManager.getConfirmedHash=()=>hash;
  p.configHashManager.getPathHash=()=>hash;
  let ack;
  p.configConflictManager.handleModifyAck=(x,h)=>ack=[x,h];
  disk.set(path,merged);
  assert.equal(await opConfig.configModify(path,p,false,undefined,text=>text===merged),true);
  assert.equal(p.sent[0].data.contentHash,hash);
  assert.ok(p.sent[0].data.content===merged);
  assert.equal(ack,undefined);
  await opConfig.receiveConfigModifyAck({path},p);
  assert.deepEqual(ack,[path,hash]);
});

test("config latest window is inclusive, configurable, and never blocks identical content",async t=>{
  for (const [seconds,gap,review] of [[30,29999,true],[30,30000,true],[30,30001,false],[0,1,false],[0,0,true],[1,1000,true]]) {
    const {disk,conflicts,receive}=setup(t,{conflictWindowSeconds:seconds});
    await receive(path,remote,100+gap);
    assert.equal(conflicts.has(path),review);
    assert.equal(disk.get(path),review?local:remote);
    await receive(path,disk.get(path),100);
    assert.equal(conflicts.size,0);
  }
});

test("manual round queues a newer local winner for the guarded end-of-round upload",async t=>{
  const {p,conflicts,disk}=setup(t,{manualSyncEnabled:true});
  p.syncState.activeSyncContext="round";
  const stat=p.app.vault.adapter.stat;
  p.app.vault.adapter.stat=async x=>({...await stat(x),mtime:100000});
  await opConfig.receiveConfigSyncModify({path,content:remote,contentHash:helpers.hashContent(remote),mtime:100,context:"round"},p);
  assert.equal(conflicts.size,0);
  assert.equal(disk.get(path),local);
  assert.equal(p.syncState.pendingSampledConfigChanges.get(path),100000);
});

test("queued manual decisions block latest on config files and virtual keys",async t=>{
  for(const key of [path,virtual]) {
    const {p,disk,conflicts,receive} = setup(t);
    p.store.set("pdfjs.history",local);
    conflicts.set(key,{localContent:local});
    p.conflictChoices = {has:x=>x===key};
    await receive(key,remote,Date.now()+40000);
    assert.equal(disk.get(path),local);
    assert.equal(p.store.get("pdfjs.history"),local);
    assert.ok(conflicts.has(key));
    assert.equal(p.sent.length,0);
  }
});
