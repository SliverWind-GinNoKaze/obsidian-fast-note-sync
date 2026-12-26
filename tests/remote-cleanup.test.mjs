import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";
import ts from "typescript";
import { vnextProtocol } from "./vnext-protocol-loader.mjs";

class TFile { constructor(path) {this.path = path;} }
const noop=()=>{};
const mocks = {
  obsidian:{TFile, normalizePath:x=>x},
  "../utils/helpers":{isPathExcluded:path=>path==="excluded.md",isPathInConfigSyncDirs:()=>false,isLargeBinarySyncRisk:()=>false,
    isFolderSyncPathExcluded:()=>false,dump:noop,dumpError:noop,hashContent:String},
  "../storage/file_cloud_preview":{FileCloudPreview:{isRestrictedType:()=>true}},
  "./vnext_protocol":vnextProtocol
};
function load(name) {
  const source=readFileSync(new URL("../src/lib/sync/"+name+".ts",import.meta.url),"utf8");
  const exports={};
  runInNewContext(ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,
    {exports,require:id=>mocks[id]??{},window:{setInterval:noop,setTimeout:noop,clearTimeout:noop}});
  return exports;
}
const folders=mocks["./operator_folder"]=load("operator_folder");
const {SmartSync}=load("smart_sync"), {SyncState}=load("sync_state"), {RemoteCleanup}=load("remote_cleanup");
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

function movingFolder() {
  const env=fixture();
  const {p,local,files}=env;
  p.settings.cloudPreviewEnabled=false;
  local.add("new");
  local.add("new/keep.md");
  files.splice(0,files.length,...["old/keep.md","new/nested/image.png","older/keep.md","newer/free.md"]
    .map(path=>({...files[0],kind:path.endsWith(".md")?"note":"file",path})));
  Object.assign(p,{addIgnoredFile:noop,removeIgnoredFile:noop,lastSyncPathRenamed:new Set(),
    folderSnapshotManager:{removeFolder:noop,setFolderMtime:noop}});
  p.websocket.SendMessage=async(action,_,before,after)=>{
    assert.equal(action,"FolderRename");
    after();
    return true;
  };
  return env;
}

test("folder rename before deletion protects both trees only and is released on ACK",async()=>{
  const {p,plan,calls}=movingFolder();
  const chosen=await plan.scan();
  assert.equal(chosen.length,4);
  await folders.folderRename({path:"new"},"old",p);
  assert.deepEqual(Array.from(await plan.scan(),x=>x.path),["newer/free.md","older/keep.md"]);
  folders.receiveFolderRenameAck({path:"new"},p);
  const rows=await plan.scan();
  assert.equal(rows.length,4);
  p.app.vault.adapter.exists=async path=>{
    if(path==="new/nested/image.png")await folders.folderRename({path:"new"},"old",p);
    return false;
  };
  await plan.remove(rows);
  assert.deepEqual(calls,["newer/free.md","older/keep.md"]);
});

for(const smartSync of [true,false]){
  test("delayed and offline folder renames stay protected across reconnect, smartSync="+smartSync,async()=>{
    const {p,plan,calls}=movingFolder();
    p.settings.smartSync=smartSync;
    const handlers={},storage=new Map();
    p.app.vault.on=(event,fn)=>{handlers[event]=fn};
    p.app.workspace={on:noop};
    p.app.loadLocalStorage=k=>storage.get(k);
    p.app.saveLocalStorage=(k,v)=>storage.set(k,v);
    p.registerEvent=p.registerInterval=noop;
    p.smartSync=new SmartSync(p,noop);
    p.smartSync.start();
    const rows=await plan.scan();
    handlers.rename({path:"new"},"old");
    handlers.modify(new TFile("other.md"));
    assert.equal((await new RemoteCleanup(p,()=>true).scan()).length,2);
    await folders.folderRename({path:"new"},"old",p);
    p.smartSync.disconnect();
    folders.clearPendingFolderRenames(p);
    p.websocket.ws={};
    await plan.remove(rows);
    assert.deepEqual(calls,[]);
    p.smartSync.stop();
    p.smartSync=new SmartSync(p,noop);
    p.smartSync.start();
    const next=new RemoteCleanup(p,()=>true);
    assert.deepEqual(Array.from(await next.scan(),x=>x.path),["newer/free.md","older/keep.md"]);
    p.smartSync.ackStructural("new","old");
    assert.equal((await next.scan()).length,4);
  });
}

test("private conflict records stay local under explicit whitelists and renamed plugin directories",()=>{
  const {configIsPathExcluded}=load("../utils/helpers");
  const dir=".custom/plugins/renamed";
  const p={manifest:{id:"test",dir:"/home/user/"+dir},app:{vault:{configDir:".custom"}},settings:{}};
  for(const mode of ["blacklist","whitelist"]){
    p.settings={syncListMode:mode,syncExcludeWhitelist:".*"};
    for(const name of ["conflict-notes","conflict-configs","conflict-archive"]){
      const path=dir+"/"+name;
      assert.equal(configIsPathExcluded(path,p),true);
      assert.equal(configIsPathExcluded(path+"/123/item.json",p),true);
      assert.equal(configIsPathExcluded(path+"-public/item.json",p),false);
    }
  }
});
