import { test } from "node:test";
import assert from "node:assert/strict";
import { TFile, makePlugin, helpers, loadModule, moduleStubs, noop } from "./simulation-fixture.mjs";

const protocol = moduleStubs["./vnext_protocol"];
const rev = protocol.computeRevision(40, 30, "remote");
const note = loadModule("src/lib/sync/operator_note.ts", id => moduleStubs[id] ?? {});

async function setup(t, { noDB = false, deleted = false } = {}) {
  const path = "a.md", file = new TFile(path, "local");
  const p = makePlugin([file], { configSyncEnabled: true });
  t.after(() => { p.conflictChoices.dispose(); p.progressTracker.dispose(); note.clearAllNoteAckWatchdogs(p); });
  p.app.appId = "test";
  const dbs = new Map(), notices = [], sent = p.sent;
  p.websocket.isConnected = () => p.websocket.isAuth;
  p.websocket.isAuth = false;
  const connect = () => { p.websocket.ws = {}; p.websocket.isAuth = true; };
  const disconnect = () => {
    p.websocket.ws = null;
    p.websocket.isAuth = false;
    p.conflictChoices.disconnected();
    p.syncState.pendingNoteSendSnapshots.clear();
  };
  let trashed = false;
  p.app.vault.modify = async (f, content) => { f.content = content; };
  p.localStorageManager.setConflictedPaths = noop;
  p.fileHashManager.setFileHash = noop;
  p.fileHashManager.removeFileHash = noop;
  p.syncState.conflictedPaths.add(path);
  p.syncState.serverSupportsResourceHeads = true;
  p.syncState.serverCommitProtocol = { enabled: true, note: true, resource: true };
  const data = { path, file, localContent: "local", serverContent: deleted ? "" : "remote", scope: 0,
    remoteDeleted: deleted, serverHash: helpers.hashContent(deleted ? "" : "remote"),
    serverRevision: deleted ? protocol.tombstoneRevision(40) : rev };
  const head = { path, deleted, exists: !deleted, revision: data.serverRevision, lastTime: 40, mtime: 30 };
  const api = { ...protocol, hydrateResourceHeads: async (_p, _kind, [key]) => new Map([[key, head]]) };
  const tools = { ...helpers, showSyncNotice: msg => notices.push(msg), dumpError: noop, trashVaultItem: async () => { trashed = true; } };
  const resolver = loadModule("src/lib/ui/conflict_resolution.ts", id => {
    if (id === "../utils/helpers") return tools;
    if (id === "../sync/operator_note") return note;
    return moduleStubs[id] ?? {};
  });
  const request = result => {
    const req = { result };
    queueMicrotask(() => req.onsuccess());
    return req;
  };
  const indexedDB = { open(name) {
    if (!dbs.has(name)) dbs.set(name, new Map());
    const rows = dbs.get(name);
    return request({ close: noop, transaction() {
      const tx = { objectStore: () => ({
        getAll: () => request(structuredClone([...rows.values()])),
        put: (value, key) => rows.set(key, structuredClone(value)),
        delete: key => rows.delete(key),
      }) };
      queueMicrotask(() => tx.oncomplete?.());
      return tx;
    } });
  } };
  const { ConflictChoices } = loadModule("src/lib/sync/conflict_choices.ts", id => {
    if (id === "../utils/helpers") return tools;
    if (id === "./operator_config") return { configShouldSyncFile: () => true };
    if (id === "./vnext_protocol") return api;
    if (id === "../ui/conflict_resolution") return { ...resolver, loadConflictData: async () => ({ ...data, localContent: file.content }) };
    return moduleStubs[id] ?? {};
  }, { window: { indexedDB: noDB ? undefined : indexedDB, setTimeout: () => 1, clearTimeout: noop } });
  const boot = async () => {
    p.conflictChoices?.dispose();
    p.conflictChoices = new ConflictChoices(p);
    await p.conflictChoices.initialize();
    return p.conflictChoices;
  };
  const q = await boot();
  return { p, path, data, file, q, boot, sent, notices, head, connect, disconnect, api, trashed: () => trashed };
}

test("offline merge survives restart, uses the displayed revision and clears only on matching ACK", async t => {
  const {p, q, path, file, data, sent, boot, connect} = await setup(t);
  assert.equal(await q.note(data, "merged", {intent:"merged"}), "queued");
  assert.equal(file.content, "local");
  assert.equal(sent.length, 0);
  const restored = await boot();
  assert.equal(restored.get(path).choice.content, "merged");
  connect();
  await restored.replay();
  await restored.replay();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, "NoteCommit");
  assert.equal(sent[0].data.baseHash, rev);
  assert.equal(file.content, "merged");
  assert.equal(restored.get(path).status, "sending");
  assert.ok(p.syncState.conflictedPaths.has(path));
  note.receiveNoteModifyAck({ path, clientOpId: "old" },p);
  assert.ok(restored.has(path));
  note.receiveNoteModifyAck({ path, clientOpId: sent[0].data.clientOpId },p);
  assert.equal(restored.has(path),false);
  assert.equal((await boot()).has(path),false);
});

for (const reason of ["local", "remote", "old server", "readonly", "withdraw", "vault", "socket"]) {
  test("offline choice cannot overwrite after change: " + reason, async t => {
    const {p,q,path,file,data,sent,head,connect,disconnect,api} = await setup(t);
    await q.note(data, "draft", { intent: "merged" });
    connect();
    if (reason === "local") file.content = "newer";
    if (reason === "remote") head.revision = protocol.computeRevision(44, 41, "newer");
    if (reason === "old server") p.syncState.serverSupportsResourceHeads = false;
    if (reason === "readonly") p.settings.readonlySyncEnabled = true;
    if (reason === "withdraw") await q.cancel(path);
    if (reason === "vault") p.settings.vault = "another";
    if (reason === "socket") api.hydrateResourceHeads = async () => { disconnect(); return new Map([[path,head]]); };
    await q.replay();
    assert.equal(sent.length, 0);
    assert.equal(file.content, reason === "local" ? "newer" : "local");
    const trigger = {local:"verification", remote:"verification", "old server":"protocol", readonly:"eligibility"}[reason];
    if (trigger) assert.equal(q.diagnostics().reasons[trigger], 1);
    assert.equal(q.get(path)?.status, ["withdraw","vault"].includes(reason) ? undefined : reason === "socket" ? "waiting" : "review");
  });
}

test("offline remote deletion requires the original tombstone and an explicit decision", async t => {
  const { q, data, connect, trashed, sent } = await setup(t,{deleted:true});
  await q.note(data,"",{intent:"remote",acceptRemoteDelete:true});
  assert.equal(trashed(),false);
  connect();
  await q.replay();
  assert.equal(trashed(),true);
  assert.equal(sent.length,0);
});

test("offline deletion never trashes a new version at the same path", async t => {
  const { q, data, connect, trashed, head } = await setup(t,{deleted:true});
  await q.note(data,"",{intent:"remote",acceptRemoteDelete:true});
  head.revision = protocol.tombstoneRevision(100);
  connect();
  await q.replay();
  assert.equal(trashed(),false);
});

test("session-only choice survives a disconnect while sending and applies callback once", async t => {
  const { p,q,file,data,path,connect,disconnect,sent } = await setup(t,{noDB:true});
  const send = p.websocket.SendMessage;
  let accepted = 0;
  connect();
  p.websocket.SendMessage = async () => { disconnect(); return false; };
  assert.equal(await q.note(data,"merge",{intent:"merged",onResolved:()=>accepted++}),"session");
  assert.equal(file.content,"merge");
  assert.equal(accepted,0);
  p.websocket.SendMessage = send;
  connect();
  await q.replay();
  assert.equal(sent.length,1);
  note.receiveNoteModifyAck({path,clientOpId:sent[0].data.clientOpId},p);
  assert.equal(accepted,1);
});

test("offline config choice is replayed through the guarded config resolver", async t => {
  const {p,q,connect} = await setup(t);
  const record = {path:".obsidian/app.json",scope:0,localContent:"local",remoteContent:"remote",remoteRevision:rev,remoteDeleted:false};
  const calls = [];
  p.configConflictManager = {has:()=>true,wasMissing:()=>false,getLoaded:()=>record,resolve:async (...args)=>{calls.push(args);return "sent";}};
  assert.equal(await q.config(record,"merged","content"),"queued");
  assert.equal(calls.length,0);
  connect();
  await q.replay();
  assert.equal(calls.length,1);
  assert.equal(calls[0][1],"merged");
  assert.equal(calls[0][5],rev);
  calls[0][4]();
  assert.equal(q.has(record.path),false);
});

test("offline attachment choice reuses the manifest and revision checks", async t => {
  const {p,q,connect} = await setup(t);
  const item = {path:"photo.jpg",manifest:"42:abc",revision:protocol.tombstoneRevision(50)};
  const calls = [];
  p.syncOutbox = {attachmentConflicts:()=>[item], resolveAttachment:async (i,c)=>{calls.push([i,c]); return true;}};
  assert.equal(await q.attachment(item,"delete"),"queued");
  assert.equal(calls.length,0);
  connect();
  await q.replay();
  assert.equal(calls[0][0].manifest,item.manifest);
  assert.equal(calls[0][0].revision,item.revision);
  assert.equal(calls[0][1],"delete");
  assert.equal(q.has(item.path),false);
});

test("withdrawal is durable and leaves the original conflict intact", async t => {
  const { p, path, data, q, boot, connect, sent } = await setup(t);
  await q.note(data, "draft", { intent: "merged" });
  await q.cancel(path);
  const restored = await boot();
  connect();
  await restored.replay();
  assert.equal(restored.has(path), false);
  assert.ok(p.syncState.conflictedPaths.has(path));
  assert.equal(sent.length, 0);
});

test("choice diagnostics expose counts only and isolate session-only decisions by account", async t => {
  const { p, q, data, sent } = await setup(t, {noDB: true});
  await q.note(data, "private merge", {intent: "merged"});
  p.localStorageManager.getMetadata = () => { throw Error("diagnostics must not touch storage"); };
  const { reasons, ...counts } = q.diagnostics();
  assert.deepEqual(counts, {waiting: 1, sending: 0, review: 0, sessionOnly: 1, interrupted: 0});
  assert.ok(Object.values(reasons).every(n => n === 0));
  p.settings.apiToken = "different";
  assert.equal(q.diagnostics(), null);
  assert.equal(sent.length, 0);
});

test("lost confirmation followed by a changed server revision keeps the choice for review without resending", async t => {
  const { q, path, data, sent, head, connect, disconnect, boot } = await setup(t);
  await q.note(data, "merged", {intent: "merged"});
  connect();
  await q.replay();
  assert.equal(q.diagnostics().sending, 1);
  disconnect();
  assert.equal(q.diagnostics().waiting, 1);
  assert.equal(q.diagnostics().interrupted, 1);
  head.revision = protocol.computeRevision(44, 41, "merged");
  connect();
  await q.replay();
  assert.equal(sent.length, 1);
  assert.equal(q.get(path).choice.content, "merged");
  assert.equal(q.diagnostics().reasons.verification, 1);
  const restored = await boot();
  assert.equal(restored.diagnostics().interrupted, 0);
  assert.equal(restored.diagnostics().reasons.unknown, 1);
  assert.equal(restored.get(path).choice.content, "merged");
});
