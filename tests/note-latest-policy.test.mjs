import test from "node:test";
import assert from "node:assert/strict";
import { TFile, makePlugin, helpers, loadModule, moduleStubs, noop } from "./simulation-fixture.mjs";

const note = loadModule("src/lib/sync/operator_note.ts", id => moduleStubs[id]);
function setup(time = 10, settings = {}) {
  const f = new TFile("check.md", "local", time * 10000);
  const p = makePlugin([f], settings);
  const storage = new Map(), completed = [];
  p.localStorageManager.setConflictedPaths = noop;
  p.fileHashManager.setFileHash = noop;
  p.app.vault.modify = async (file, content) => { file.content = content; };
  p.recordSyncCompleted = (...args) => completed.push(args);
  Object.assign(p.app.vault.adapter, {
    mkdir: noop, read: async path => storage.get(path),
    write: async (path, data) => storage.set(path,data),
  });
  const receive = (extra = {}) => note.receiveNoteSyncModify({
    path: f.path, content: "remote", contentHash: helpers.hashContent("remote"), mtime: 200000, ...extra,
  },p);
  return { p,f,receive,storage,completed };
}
test("latest archives local before applying newer remote",async () => {
  const {p,f,storage,receive} = setup();
  await receive();
  assert.equal(f.content,"remote");
  assert.equal(JSON.parse([...storage.values()][0]).content,"local");
  assert.equal(p.syncState.conflictedPaths.size,0);
});
test("latest in manual round sends newer local with remote base, completion belongs to ACK",async () => {
  const {p,f,storage,receive,completed} = setup(30,{manualSyncEnabled:true});
  p.syncState.activeSyncContext = "round";
  await receive({context:"round",pageIndex:1});
  assert.equal(completed.length,0);
  assert.equal(JSON.parse([...storage.values()][0]).content,"remote");
  assert.equal(p.sent[0].data.content,"local");
  assert.equal(p.sent[0].data.baseHash,helpers.hashContent("remote"));
  note.receiveNoteModifyAck({path:f.path},p);
  assert.deepEqual(completed,[["note",1]]);
  assert.equal(p.syncState.conflictedPaths.size,0);
});
test("same content without hash avoids conflict in manual merge",async () => {
  const {p,storage,receive} = setup(10,{offlineSyncStrategy:"manualMerge"});
  await receive({content:"local",contentHash:""});
  assert.equal(storage.size,0);
  assert.equal(p.syncState.conflictedPaths.size,0);
  assert.equal(p.noteSyncTasks.failed,0);
});
test("ambiguous time or failed archive keeps both copies and real remote timestamp",async () => {
  for (const t of [20,10]) {
    const {p,f,storage,receive} = setup(t);
    if (t===10) p.app.vault.adapter.read = async () => "";
    await receive();
    assert.equal(f.content,"local");
    assert.equal(p.syncState.conflictedPaths.size,1);
    const meta = [...storage].find(([k])=>k.endsWith(".meta.json"));
    assert.equal(JSON.parse(meta[1]).remoteMtime,200000);
  }
});
test("edit during backup invalidates latest decision",async () => {
  const {p,f,receive,storage} = setup();
  p.app.vault.adapter.read = async k => {f.content = "newer";return storage.get(k);};
  await receive();
  assert.equal(f.content,"newer");
  assert.equal(p.noteSyncTasks.failed,1);
  assert.equal(p.sent.length,0);
});

test("note latest honours configurable review boundary in both directions", async () => {
  for (const [seconds,gap,review] of [[30,29999,true],[30,30000,true],[30,30001,false],[0,1,false],[7,7000,true]]) {
    for (const sign of [-1,1]) {
      const {p,f,receive}=setup(10,{conflictWindowSeconds:seconds});
      await receive({mtime:100000+sign*gap});
      assert.equal(p.syncState.conflictedPaths.has(f.path),review);
      assert.equal(f.content,review||sign<0?"local":"remote");
      if (!review && sign<0) note.receiveNoteModifyAck({path:f.path},p);
      p.progressTracker.dispose();
    }
  }
});

test("replayed base is not a competing edit even inside the review window",async()=>{
  const {p,f,receive}=setup();
  p.fileHashManager.getPathHash=()=>helpers.hashContent("remote");
  await receive({mtime:f.stat.mtime+1});
  assert.equal(p.syncState.conflictedPaths.size,0);
  assert.equal(p.sent[0].data.content,"local");
  note.receiveNoteModifyAck({path:f.path},p);
  p.progressTracker.dispose();
});

test("a queued manual decision prevents latest from choosing either side", async () => {
  for (const time of [10,30]) {
    const {p,f,receive} = setup(time);
    p.syncState.conflictedPaths.add(f.path);
    p.conflictChoices = {has: path => path === f.path};
    await receive();
    assert.equal(f.content,"local");
    assert.equal(p.sent.length,0);
    assert.ok(p.syncState.conflictedPaths.has(f.path));
    assert.equal(p.noteSyncTasks.failed,0);
  }
});
