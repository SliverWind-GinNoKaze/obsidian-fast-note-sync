import { waveModules } from "./wave-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createHash, webcrypto } from "node:crypto";
import ts from "typescript";

const testDocument = {hidden:false};
const noop=()=>{};
const sha = bytes => createHash("sha256").update(new Uint8Array(bytes)).digest("hex");
const errors=[];
function load(name, stubs={}) {
  const exports={};
  const src=readFileSync(new URL("../src/lib/sync/"+name+".ts",import.meta.url),"utf8");
  const js=ts.transpileModule(src,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
  runInNewContext(js,{exports,setTimeout,crypto:webcrypto,TextEncoder,TextDecoder,performance,Blob,Uint8Array,ArrayBuffer,DataView,
    window:{setTimeout:name==="../utils/helpers"?setTimeout:noop},document: testDocument, activeDocument: testDocument,require:id=>waveModules[id] ?? stubs});
  return exports;
}
const mod = load("download_window");
const { fullContentDigest, COMPLETE_SAMPLE_LIMIT } = load("../utils/helpers");
const fileApi = (hashArrayBuffer) => load("operator_file",{...mod, fullContentDigest, COMPLETE_SAMPLE_LIMIT, normalizePath:s=>s, dump:noop,dumpError:(...a)=>errors.push(a),
  getPluginDir:()=>"plugin", isPathExcluded:()=>false,isLargeBinarySyncRisk:()=>false,
  Platform:{isMobile:true},TFile:class{},checkAndNotifyCaseConflict:()=>false,
  ensureParentFolder:noop,hashArrayBuffer,SyncLogManager:{getInstance:()=>({addOrUpdateLog:noop,addLog:noop})}});
const api=fileApi(sha);
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test("credit window grows on clean writes, shrinks on storage pressure, stops on cancellation",async()=>{
  const sent=[];
  let pressure=false;
  const w=new mod.DownloadWindow(200,1,false,async()=>undefined,i=>{sent.push(i);return true;},assert.fail,()=>pressure);
  await w.pump();
  assert.deepEqual(sent,[0,1]);
  w.resolve(1,new ArrayBuffer(1));w.committed(1,1);await tick();
  w.resolve(0,new ArrayBuffer(1));w.committed(0,1);await tick();
  assert.equal(sent.length,4);
  for (const i of [2,3,4]) { w.resolve(i,new ArrayBuffer(1)); w.committed(i,1); await tick(); }
  assert.equal(sent.length,8);
  pressure=true;
  for(const i of [5,6]){w.resolve(i,new ArrayBuffer(1));w.committed(i,180);await tick();}
  assert.equal(sent.length,8);
  assert.throws(()=>w.resolve(7,new ArrayBuffer(0)));
  w.stop();await w.pump();
  assert.equal(sent.length,8);
});

test("encrypted temporary chunks reject tampering, a swapped index and a fresh key",async()=>{
  const key=new mod.PrivateChunks();
  const original=new TextEncoder().encode("file content").buffer;
  const sealed=await key.seal(2,original);
  assert.equal(sha(await key.open(2,sealed)),sha(original));
  await assert.rejects(key.open(1,sealed));
  await assert.rejects(new mod.PrivateChunks().open(2,sealed));
  new Uint8Array(sealed)[15]^=1;
  await assert.rejects(key.open(2,sealed));
});

test("upload resume never trusts an obsolete session or regresses a confirmed prefix",()=>{
  const store=new Map();
  const p={app:{vault:{getName:()=>"v"},loadLocalStorage:k=>store.get(k),saveLocalStorage:(k,v)=>store.set(k,v)},
    syncState:{pendingFileSendSnapshots:new Map([["a",{sessionId:"ok",hash:"h",size:100}]])}};
  const save=(session,next)=>api.confirmUploadPrefix(p,{session,path:"a",pathHash:"ph",next,chunk:10});
  save("old",4);save("ok",10);
  assert.equal(store.size,0);
  save("ok",8);save("ok",4);
  const cp=JSON.parse([...store.values()][0]);
  assert.equal(cp.lastChunkIndex,7);
  assert.equal(cp.confirmed,true);
});

function fixture(privateChunks) {
  const disk=new Map(),requests=[],writes=[];
  const base="plugin/temp-chunks";
  const adapter={
    list:async()=>({folders:[...disk.keys()].filter(k=>disk.get(k)===null && k!==base)}),
    exists:async k=>disk.has(k), mkdir:async k=>disk.set(k,null),
    stat:async k=>disk.has(k)?{size:disk.get(k).byteLength}:null,
    readBinary:async k=>disk.get(k).slice(0),writeBinary:async(k,b)=>disk.set(k,b.slice(0)),
    rmdir:async k=>{for(const key of disk.keys()) if(key===k||key.startsWith(k+"/"))disk.delete(key);},
    rename:async(a,b)=>{for(const [k,v] of [...disk]) if(k===a||k.startsWith(a+"/")){disk.delete(k);disk.set(b+k.slice(a.length),v);}}
  };
  const p={
    settings:{privateChunks,syncEnabled:true,vault:"v"},app:{vault:{adapter,getFileByPath:()=>null,createBinary:async(_,b)=>writes.push(b)}},
    fileDownloadSessions:new Map(),syncState:{pendingNoteSendSnapshots:new Map(),pendingFileSendSnapshots:new Map()},
    websocket:{isConnected:()=>true,requestChunk:(id,i,hash)=>{if(i>=0)requests.push({id,i,hash});return true;}},
    progressTracker:{touchActivity:noop},lockManager:{withLock:(_,fn)=>fn()},concurrencyLimiter:{releaseSlot:noop},
    addIgnoredFile:noop,fileHashManager:{setFileHash:noop,removeFileHash:noop},lastSyncMtime:new Map(),pendingUploadHashes:new Map(),
    localStorageManager:{savePending:noop},fileSyncTasks:{failed:0},recordSyncCompleted:noop,
    downloadedFilesCount:0,downloadedChunksCount:0,totalChunksToDownload:0
  };
  const chunkSize=512*1024, size=8*1024*1024+17;
  const source=Buffer.alloc(size);
  for(let i=0;i<size;i+=chunkSize)source[i]=i/chunkSize+1;
  const hash=sha(source);
  async function start(id) {
    const path="a.pdf";
    p.fileDownloadSessions.set("temp_"+path,{path,contentHash:hash});
    await api.receiveFileSyncChunkDownload({path,sessionId:id,chunkSize,totalChunks:Math.ceil(size/chunkSize),size,window:true,contentHash:hash},p);
  }
  async function send() {
    for(let attempt=0;!requests.length && attempt<1000;attempt++)await new Promise(r=>setTimeout(r,1));
    assert.ok(requests.length,JSON.stringify(errors));
    const {id,i,hash}=requests.pop();
    const part=source.subarray(i*chunkSize,(i+1)*chunkSize);
    const match=hash===sha(part);
    const packet=Buffer.alloc(40+(match?0:part.length));
    packet.write(id);packet.writeUInt32BE(i,36);
    if(!match)part.copy(packet,40);
    await api.handleFileChunkDownload(packet.buffer,p);
    return match;
  }
  return {p,disk,requests,writes,start,send,source};
}

test("interrupt, restart and reuse only SHA-256 matched chunks, including a short final chunk",async()=>{
  const f=fixture(false);
  await f.start("a".repeat(36));
  for(let i=0;i<4;i++)await f.send();
  api.resetFileDownloadSessions(f.p);
  f.requests.length=0;
  const paths=[...f.disk.keys()].filter(k=>k.endsWith(".bin"));
  assert.equal(paths.length,4);
  new Uint8Array(f.disk.get(paths[0]))[2]^=1;
  await f.start("b".repeat(36));
  let reused=0;
  for(let i=0;i<17;i++)if(await f.send())reused++;
  assert.equal(reused,3);
  assert.equal(f.writes.length,1,JSON.stringify(errors));
  assert.equal(sha(f.writes[0]),sha(f.source));
  assert.equal(f.p.fileSyncTasks.failed,0);
  assert.equal(f.disk.size,1);
});

test("private mode writes encrypted temporary bytes and reassembles a verified file",async()=>{
  const f=fixture(true);
  await f.start("c".repeat(36));
  await f.send();
  const blob=[...f.disk.values()].find(Boolean);
  assert.equal(blob.byteLength,512*1024+28);
  for(let i=1;i<17;i++)await f.send();
  assert.equal(f.writes.length,1,JSON.stringify(errors));
  assert.equal(sha(f.writes[0]),sha(f.source));
});

test("explicit cancellation clears partial chunks and stops issuing credits",async()=>{
  const f=fixture(false);
  await f.start("d".repeat(36));
  await f.send();
  api.resetFileDownloadSessions(f.p,false);
  await tick();
  assert.equal(f.disk.size,1);
  assert.equal(f.writes.length,0);
  assert.equal(f.p.fileDownloadSessions.size,0);
});

test("legacy push still completes without requesting credits",async()=>{
  const f=fixture(false);
  const path="a.pdf",sessionId="e".repeat(36);
  const part=f.source.subarray(0,1024);
  f.p.fileDownloadSessions.set("temp_"+path,{path,contentHash:sha(part)});
  await api.receiveFileSyncChunkDownload({path,sessionId,chunkSize:1024,totalChunks:1,size:1024,contentHash:sha(part)},f.p);
  const frame=Buffer.alloc(1064);
  frame.write(sessionId);part.copy(frame,40);
  await api.handleFileChunkDownload(frame.buffer,f.p);
  assert.equal(f.requests.length,0);
  assert.equal(sha(f.writes[0]),sha(part));
});

// Node 22+ with a compiled service. Never point the test at a running server.
// FNS_LIVE_BINARY=/path/to/fast-note-sync-service node --test tests/download-window.test.mjs
if (process.env.FNS_LIVE_BINARY) {
  test("SQLite peers acknowledge writes, resume chunks and reconcile settings after restart", async () => {
    const { exerciseSync } = await import("./live-sync.mjs");
    const helpers = load("../utils/helpers", {dump:noop});
    await exerciseSync(process.env.FNS_LIVE_BINARY, helpers, fileApi(helpers.hashArrayBuffer), fixture(false));
    assert.deepEqual(errors, []);
  });
}

test("a delete revokes a partial transfer and delayed legacy metadata cannot resurrect it",async()=>{
  const f=fixture(false);
  const path="a.pdf", id="f".repeat(36);
  let done=0,released=0;
  f.p.recordSyncCompleted=()=>done++;
  f.p.concurrencyLimiter.releaseSlot=()=>released++;
  f.p.fileHashManager.removeFileHash=noop;
  await f.start(id);
  await f.send();
  await api.receiveFileSyncDelete({path},f.p);
  assert.equal(done,2);
  assert.equal(released,1);
  assert.equal(f.p.fileDownloadSessions.size,0);
  assert.equal(f.disk.size,1);
  await api.receiveFileSyncChunkDownload({path,sessionId:id,totalChunks:1,size:1024,chunkSize:1024},f.p);
  const late=Buffer.alloc(1064);
  late.write(id);
  await api.handleFileChunkDownload(late.buffer,f.p);
  assert.equal(f.p.fileDownloadSessions.size,0);
  assert.equal(f.writes.length,0);
  assert.equal(released,1);
  assert.equal(done,2);
});

test("delete while waiting for a slot cancels only the old request",async()=>{
  const {p}=fixture(false);
  const data={path:"a.pdf",size:8*1024*1024,pathHash:"h"};
  let slot, sends=0, completed=0;
  p.pendingFileDeleteAcks=new Set();
  p.fileHashManager.removeFileHash=noop;
  p.concurrencyLimiter.waitForDownload=()=>new Promise(resolve=>slot=resolve);
  p.websocket.SendMessage=async()=>{sends++;return true};
  p.recordSyncCompleted=()=>completed++;
  const stale=api.receiveFileSyncUpdate(data,p);
  await api.receiveFileSyncDelete(data,p);
  slot(true);
  await stale;
  assert.equal(completed,2);
  assert.equal(sends,0);
  p.concurrencyLimiter.waitForDownload=async()=>true;
  await api.receiveFileSyncUpdate(data,p);
  assert.equal(sends,1);
  assert.equal(p.fileDownloadSessions.size,1);
  api.resetFileDownloadSessions(p,false);
});
