import test from "node:test";
import assert from "node:assert/strict";
import {helpers, loadModule, makePlugin, moduleStubs, noop, TFile} from "./simulation-fixture.mjs";

const testDocument = {hidden:false};
const load = name => loadModule("src/lib/"+name+".ts", id=>moduleStubs[id]??{}, {document: testDocument, activeDocument: testDocument});
const note = load("sync/operator_note");
const {SmartSync} = load("sync/smart_sync");
const {LocalStorageManager} = load("storage/local_storage_manager");
function setup(t,settings={}) {
  const f=new TFile("a.md","local",100);
  const p=makePlugin([f],{smartSync:true,...settings});
  const completed=[],released=[],saved=[],wake=[];
  p.fileHashManager.setFileHash=(...x)=>saved.push(x);
  p.app.vault.modify=async(file,text)=>{file.content=text};
  p.recordSyncCompleted=(...x)=>completed.push(x);
  p.concurrencyLimiter.releaseSlot=x=>released.push(x);
  p.registerEvent=p.registerInterval=p.app.vault.on=noop;
  p.localStorageManager=new LocalStorageManager(p);
  const sync=p.smartSync=new SmartSync(p,()=>wake.push(1));
  sync.start();
  sync.connect();
  t.after(()=>{sync.stop();p.progressTracker.dispose()});
  return {p,f,sync,completed,released,saved,wake};
}

test("paged mtime never releases or accepts a concurrent live edit",async t=>{
  const {p,f,completed,released,saved}=setup(t);
  let accepted=false;
  const owner={...f.stat,hash:helpers.hashContent(f.content),onAccepted:()=>{accepted=true}};
  p.pendingNoteSendSnapshots.set(f.path,owner);
  p.activeSyncContext="round";
  await note.receiveNoteSyncMtime({path:f.path,context:"round",pageIndex:0,mtime:200},p);
  assert.equal(p.pendingNoteSendSnapshots.get(f.path),owner);
  assert.equal(accepted,false);
  assert.equal(released.length+saved.length,0);
  assert.equal(completed.length,1);
  await note.receiveNoteSyncMtime({path:f.path,mtime:200},p);
  assert.equal(accepted,true);
  assert.equal(released.length,1);
  assert.equal(saved.length,1);
  assert.equal(completed.length,1);
});
test("NeedPush respects conflict before and after slot admission",async t=>{
  for (const early of [true,false]) {
    const {p,f,completed,released}=setup(t);
    if(early)p.conflictedPaths.add(f.path);
    p.concurrencyLimiter.waitForSlot=async()=>{p.conflictedPaths.add(f.path);return true};
    await note.receiveNoteUpload({path:f.path},p);
    assert.equal(p.sent.length,0);
    assert.equal(completed.length,1);
    assert.equal(released.length,early?0:1);
  }
});
test("manual sync requests three-way merge against confirmed base and waits for ACK",async t=>{
  const {p,f,completed}=setup(t,{manualSyncEnabled:true,offlineSyncStrategy:"ignoreTimeMerge"});
  p.activeSyncContext="round";
  p.fileHashManager.getPathHash=()=>"base";
  await note.receiveNoteSyncModify({path:f.path,context:"round",pageIndex:3,content:"other",mtime:300},p);
  assert.equal(p.sent[0].data.baseHash,"base");
  assert.equal(p.sent[0].data.content,"local");
  assert.equal(completed.length,0);
  note.receiveNoteModifyAck({path:f.path},p);
  assert.equal(completed.length,1);
});
test("ignored writes do not displace a rename journal or force an audit",t=>{
  const {p,sync}=setup(t);
  sync.noteStructural("old.md","a.md");
  sync.invalidate();
  p.isIgnoredFile=()=>true;
  for(let i=0;i<4100;i++)sync.changed(new TFile(i+".md"));
  assert.equal(sync.paths.size,0);
  assert.ok(sync.structuralPaths.has("old.md"));
});
test("idle merge survives restart, PDF removal is visible without scanning disk",async t=>{
  const {p,f,sync}=setup(t,{configSyncEnabled:true,pdfSyncEnabled:true});
  p.isSyncing=true;
  sync.requestMerge(f.path);
  sync.stop();
  p.isSyncing=false;
  let wakes=0;
  const resumed=p.smartSync=new SmartSync(p,()=>wakes++);
  resumed.start();
  t.after(()=>resumed.stop());
  await resumed.idle();
  assert.equal(wakes,1);
  const path="_localStorage/pdfjs.history";
  p.configHashManager.setFileHash(path,"saved");
  await resumed.idle();
  assert.equal(wakes,2);
  resumed.begin("base",true,true,false);
  resumed.configCandidates("base",false);
  resumed.finish("base",true);
  resumed.begin("next",true,true,false);
  assert.ok(resumed.configCandidates("next",true).includes(path));
});
