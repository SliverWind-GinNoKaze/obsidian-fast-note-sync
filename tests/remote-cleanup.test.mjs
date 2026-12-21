import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";
import ts from "typescript";

class TFile { constructor(path) {this.path = path;} }
const mocks = {
  obsidian:{TFile, normalizePath:x=>x},
  "../utils/helpers":{isPathExcluded:path=>path==="excluded.md",isPathInConfigSyncDirs:()=>false,isLargeBinarySyncRisk:()=>false},
  "../storage/file_cloud_preview":{FileCloudPreview:{isRestrictedType:()=>true}}
};
function load(name) {
  const source=readFileSync(new URL("../src/lib/sync/"+name+".ts",import.meta.url),"utf8");
  const exports={};
  runInNewContext(ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,
    {exports,require:id=>mocks[id]??{}});
  return exports;
}
const {SyncState}=load("sync_state"), {RemoteCleanup}=load("remote_cleanup");
function fixture(){
  const local=new Set(["excluded.md","local.md"]), calls=[];
  const files=["a.md","b.md","local.md","excluded.md","conflict.md","upload.md",".hidden.md","cloud.jpg"].map(path=>({
    path,kind:path.endsWith(".md")?"note":"file",size:10,revision:10,contentHash:"hash"}));
  const state=new SyncState();
  state.conflictedPaths.add("conflict.md");
  state.pendingNoteModifies.set("upload.md","pending");
  const p=Object.assign(state,{syncState:state,settings:{vault:"test",apiToken:"test",cloudPreviewEnabled:true},
    websocket:{isAuth:true},lockManager:{withLock:(_,fn)=>fn()},
    app:{vault:{getAbstractFileByPath:path=>local.has(path)?new TFile(path):null,adapter:{exists:async path=>local.has(path)}}},
    api:{mirrorInventory:async kind=>files.filter(x=>x.kind===kind),removeMirrorItem:async x=>calls.push(x.path)}});
  return {p,local,files,calls,plan:new RemoteCleanup(p,()=>true)};
}
test("preview protects local, pending, conflicted and preview files, only chosen paths are removed once",async()=>{
  const {plan,calls}=fixture();
  const rows=await plan.scan();
  assert.deepEqual(Array.from(rows,r=>r.path),["a.md","b.md","excluded.md"]);
  assert.equal(rows[2].excluded,true);
  assert.equal(calls.length,0);
  await plan.remove([rows[2],rows[2]]);
  await plan.remove([rows[1]]);
  assert.deepEqual(calls,["excluded.md"]);
});
test("new local copy, changed remote revision and unreviewed paths stay untouched",async()=>{
  const {plan,local,files,calls}=fixture();
  const rows=await plan.scan();
  local.add("a.md"); files[1].revision++;
  await plan.remove([{...rows[2]}]);
  await plan.remove(rows.slice(0,2));
  assert.deepEqual(calls,[]);
});
for(const invalidate of [p=>p.settings.apiToken="changed",p=>p.settings.readonlySyncEnabled=true,p=>p.isSyncing=true]){
  test("scope or permission change stops remaining requests "+invalidate,async()=>{
    const {p,plan,calls}=fixture();
    p.api.removeMirrorItem=async item=>{calls.push(item.path);invalidate(p)};
    assert.equal((await plan.remove(await plan.scan())).deleted,1);
    assert.deepEqual(calls,["a.md"]);
  });
}
test("stop on failed delete and report only confirmed progress",async()=>{
  const {p,plan}=fixture();
  let attempts=0;
  p.api.removeMirrorItem=async()=>{if(++attempts===2)throw Error("revision changed")};
  assert.equal((await plan.remove(await plan.scan())).deleted,1);
  assert.equal(attempts,2);
});
