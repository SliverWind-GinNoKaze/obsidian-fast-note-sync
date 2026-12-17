// Requires a matching service checkout with cross_end_wire_test.go.
// FNS_SERVICE_DIR=/path/to/fast-note-sync-service node --test tests/cross-end-wire.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { proto } from '../src/pb/v1/sync.js';

function load(source, imports = {}) {
  const exports = {};
  const file = new URL('../src/' + source, import.meta.url);
  const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022},
  }).outputText;
  vm.runInNewContext(js, {
    exports, require: id => imports[id] || {}, Uint8Array, TextDecoder, TextEncoder, Number,
    window: {setTimeout, clearTimeout}, AbortController,
  });
  return exports;
}
const {hashContent, hashArrayBuffer, hashFileAsync} = load('lib/utils/helpers.ts', {
  '../helpers_obsidian_bypass': {dump() {}, nativeFetch: async () => ({status:200})},
});
const {enSendDTOToProtobuf, deReceivePacket} = load('pb/protobuf_mapper.ts', {
  './v1/sync': {proto}, '../lib/sync/websocket_action': load('lib/sync/websocket_action.ts'),
});
const service = process.env.FNS_SERVICE_DIR || path.resolve(import.meta.dirname, '../../fast-note-sync-service');
const base = {vault:'混合📘库', context:'mirror-v1-pull:delta:🍎'};
const item = {path:'资料/e\u0301/🚀.md', ctime:2**31, mtime:Number.MAX_SAFE_INTEGER};
item.pathHash = hashContent(item.path);
const requests = [];
for (const kind of ['Note','File','Folder']) {
  for (const direction of ['pull','push','']) {
    requests.push([kind+'Sync', {
      vault:base.vault, context:direction ? 'mirror-v1-'+direction+':delta:🍏' : '🍏',
      ...(direction ? {direction} : {}), lastTime:2**40, batchIndex:65535, totalBatches:65536,
      [kind.toLowerCase()+'s']:[], ['del'+kind+'s']:[],
      ['missing'+kind+'s']:[{path:item.path, pathHash:item.pathHash}],
    }]);
  }
}
for (const kind of ['Note','File','Folder','Setting']) {
  for (const pageIndex of [-1,0,1,2147483645]) {
    requests.push([kind+'SyncPageAck',{...base,pageIndex}]);
  }
}
for (const content of ['', '\u0000\r\n𠮷🏳️‍🌈\uFEFF', 'x'.repeat(262143)+'🚀\r\n']) {
  requests.push(['NoteModify', {...base,...item,content,contentHash:hashContent(content),
    baseHash:'-123',baseHashMissing:false,createOnly:false,isConflictResolved:true}]);
}
for (const size of [0,1,2**31-1,2**31,2**32+1,Number.MAX_SAFE_INTEGER]) {
  requests.push(['FileUploadCheck',{...base,...item,size,contentHash:'-2147483648'}]);
}

const sizes = [0, 1, 10*2**20-1, 10*2**20, 10*2**20+1, 15*2**20, 20*2**20+3];
const fixture = path.join(service,'internal/routers/websocket_router/cross_end_wire_test.go');
test('client → Go DTO → client Protobuf frames and binary sample hashes', {
  skip: !process.env.FNS_SERVICE_DIR && !fs.existsSync(fixture) && 'matching service checkout absent',
}, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-end-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const frames = requests.map(([action, data]) => Buffer.from(enSendDTOToProtobuf(action,data)).toString('base64'));
  fs.writeFileSync(path.join(dir,'client.json'), JSON.stringify({frames,sizes}));
  execFileSync('go',['test','-count=1','-run','^TestCrossEndWire$','./internal/routers/websocket_router'], {
    cwd:service, env:{...process.env,FNS_CROSS_END_FIXTURES:dir}, timeout:180000,
  });
  const result = JSON.parse(fs.readFileSync(path.join(dir,'server.json'),'utf8'));
  assert.deepEqual(result.Requests,requests.map(([,data])=>data));
  const responses = result.Frames.map(f => {
    const packet = Buffer.from(f,'base64');
    assert.equal(packet.toString('ascii',0,2),'pb');
    return deReceivePacket(packet.subarray(2));
  });
  for (const [action,request] of requests) {
    if (action.endsWith('Sync')) continue;
    const response = responses.shift();
    assert.equal(response.vault,request.vault);
    assert.equal(response.context,request.context);
    assert.equal(response.status,true);
    if (action.endsWith('PageAck')) {
      assert.equal(response.action,action.slice(0,-3));
      assert.equal(response.pageIndex,request.pageIndex+2);
      assert.equal(response.data.pageIndex,request.pageIndex+1);
      assert.equal(response.data.isLast,true);
    } else {
      const note = action === 'NoteModify';
      assert.equal(response.action,note ? 'NoteSyncModify' : 'FileSyncUpdate');
      assert.equal(response.pageIndex,note ? 1 : 2);
      for (const key of ['path','pathHash','contentHash','ctime','mtime',note ? 'content' : 'size']) {
        assert.equal(response.data[key],request[key],action+' '+key);
      }
      assert.equal(response.data.lastTime,request.mtime);
    }
  }
  assert.equal(responses.length,0);
  for (const [index,size] of sizes.entries()) {
    const bytes = new Uint8Array(size);
    for (let i=0;i<size;i++) bytes[i]=i*31 + Math.floor(i/8191) + 7;
    const adapter = {stat:async()=>({size}),readBinary:async()=>bytes.buffer,getResourcePath:()=>''};
    const expected = result.Hashes[index];
    assert.equal(await hashArrayBuffer(bytes.buffer),expected,'download bytes '+size);
    assert.equal(await hashFileAsync({vault:{adapter}},'test.bin'),expected,'scan bytes '+size);
  }
});

test('same-size legacy downloads and mirror verification accept old samples without changing new scans', async () => {
  const size = 10*2**20+1;
  const bytes = new Uint8Array(size);
  for (let i=0;i<size;i++) bytes[i]=i*31 + Math.floor(i/8191) + 7;
  const legacy = '895297408';
  const current = '-533737280';
  const copy = bytes.slice();
  assert.equal(await hashArrayBuffer(bytes.buffer,legacy),legacy);
  assert.equal(await hashArrayBuffer(bytes.buffer,'unexpected'),current);
  assert.deepEqual(bytes,copy);
  const adapter = {stat:async()=>({size}),readBinary:async()=>bytes.buffer,getResourcePath:()=>''};
  const app = {vault:{adapter}};
  assert.equal(await hashFileAsync(app,'a.bin',legacy),legacy);
  assert.equal(await hashFileAsync(app,'a.bin'),current);
  bytes[0] ^= 1;
  assert.notEqual(await hashArrayBuffer(bytes.buffer,legacy),legacy);
});

test('truncated 206 range must fall back to full read rather than hash padded samples', async () => {
  const size = 10*2**20+1;
  const bytes = new Uint8Array(size);
  bytes[size-1]=42;
  let fullReads = 0;
  const adapter = {stat:async()=>({size}), readBinary:async()=>{fullReads++;return bytes.buffer;},getResourcePath:()=>''};
  const partial = load('lib/utils/helpers.ts', {
    '../helpers_obsidian_bypass': {
      dump() {}, nativeFetch:async()=>({status:206,arrayBuffer:async()=>new ArrayBuffer(1)}),
    },
  });
  assert.equal(await partial.hashFileAsync({vault:{adapter}},'a.bin'),await hashArrayBuffer(bytes.buffer));
  assert.equal(fullReads,1);
});
