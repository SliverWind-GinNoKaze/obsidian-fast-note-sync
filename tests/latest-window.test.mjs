import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import ts from "typescript";
import {helpers,syncRulesFile,makePlugin,TFile,noop} from "./simulation-fixture.mjs";

test("sync control saves an explicit zero and ignores invalid thresholds",()=>{
  const {buildSyncRulesFilePayload:build,parseSyncRulesFileContent:parse}=syncRulesFile;
  const roundtrip=settings=>parse(JSON.stringify(build(settings,[]))).fields;
  assert.equal(roundtrip({}).conflictWindowSeconds,30);
  for(const n of [0,1,30,600]) {
    const fields=roundtrip({conflictWindowSeconds:n,configSyncStrategy:"latest"});
    assert.equal(fields.configSyncStrategy,"latest");
    assert.equal(fields.conflictWindowSeconds,n);
  }
  for(const n of [-1,1.1,"0",null]) assert.equal(parse(JSON.stringify({conflictWindowSeconds:n})),null);
});

const source=fs.readFileSync(new URL("../src/lib/sync/operator_file.ts",import.meta.url),"utf8");
const policy=source.slice(source.indexOf("function fileDeliveryGuard"),source.indexOf("/**",source.indexOf("async function verifyAttachmentTarget")));
const js=ts.transpile(policy,{target:ts.ScriptTarget.ES2022});
const deps={...helpers,activeUploadsMap:new Map(),isPluginUnloading:false};
const verify=new Function(...Object.keys(deps),js+";return verifyAttachmentTarget")(...Object.values(deps));

test("binary overwrite requires stable clocks, verified backup and no in-flight upload",async t=>{
  for(const [gap,expected] of [[29999,null],[30000,null],[30001,"remote"],[-30001,"local"],[40000,"busy"],[50000,"failed"]]){
    const file=new TFile("a.bin","abc",100000),p=makePlugin([file]);
    t.after(()=>p.progressTracker.dispose());
    const a=p.app.vault.adapter, bytes=new TextEncoder().encode("abc").buffer;
    let saved;
    Object.assign(a,{
      exists:async()=>false,mkdir:noop,readBinary:async()=>bytes,
      copy:async()=>{saved="abc"},writeBinary:async(_,b)=>{saved=new TextDecoder().decode(b)},
      stat:async path=>path===file.path?{...file.stat,type:"file"}:{size:expected==="failed"?0:3},
    });
    if(expected==="busy")p.pendingUploadHashes.set(file.path,"abc");
    const result=verify(p,file,"remote","digest",{mtime:100000+gap,bytes:new TextEncoder().encode("xyz").buffer});
    if(expected==="local"||expected==="remote"){
      assert.equal(await result,expected);
      assert.equal(saved,expected==="remote"?"abc":"xyz");
    }else await assert.rejects(result,/本地附件|backup/);
  }
});
