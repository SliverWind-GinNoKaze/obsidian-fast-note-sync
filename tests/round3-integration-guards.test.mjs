import test from "node:test";
import assert from "node:assert/strict";
import { helpers, loadModule, makePlugin, moduleStubs, noop, TFile } from "./simulation-fixture.mjs";

const opNote = loadModule("src/lib/sync/operator_note.ts", id => moduleStubs[id] ?? {});
const fileApi = loadModule("src/lib/sync/operator_file.ts", id => moduleStubs[id] ?? {});
const conflictRes = loadModule("src/lib/ui/conflict_resolution.ts", id => {
  if (id === "../utils/helpers") return { ...helpers, vaultDelete: async (vault, file) => vault.delete(file) };
  if (id === "../sync/operator_note") return { scheduleNoteAckWatchdog: noop };
  return moduleStubs[id] ?? {};
});
const { SmartSync } = loadModule("src/lib/sync/smart_sync.ts", id => moduleStubs[id] ?? {});
const tick = () => new Promise(resolve => setTimeout(resolve, 10));

function conflictPlugin(t, files, hashes) {
  const p = makePlugin(files, { syncEnabled: true });
  p.lockManager = {
    withLock: async (_key, fn) => fn(),
    withRenameLocks: async (_a, _b, fn) => fn(),
  };
  p.websocket.isAuth = true;
  p.websocket.isConnected = () => true;
  p.websocket.SendMessage = async (action, data) => {
    p.sent.push({ action, data });
    return true;
  };
  p.localStorageManager = {
    ...p.localStorageManager,
    savePending: noop,
    setConflictedPaths: noop,
    getMetadata: () => 0,
    setMetadata: noop,
    clearPending: noop,
  };
  p.statusBarManager = { updateConflictBadge: noop };
  p.smartSync = { ackStructural: noop, retryTransfer: noop, holdRepair: () => false, protectLocal: () => false };
  p.lastSyncMtime = new Map();
  p.lastSyncPathDeleted = new Set();
  p.lastSyncPathRenamed = new Set();
  p.pendingNoteDeleteAcks = new Set();
  p.pendingNoteModifies = new Map();
  p.syncState.pendingNoteSendSnapshots = new Map();
  p.syncState.conflictedPaths = new Set();
  p.syncState.newConflictedPathsThisRound = new Set();
  p.addIgnoredFile = noop;
  p.removeIgnoredFile = noop;
  p.isIgnoredFile = () => false;
  p.fileHashManager = {
    ...p.fileHashManager,
    getPathHash: path => hashes.get(path) ?? null,
    setFileHash: (path, hash) => hashes.set(path, hash),
    removeFileHash: path => hashes.delete(path),
    removeFileHashes: noop,
    flush: noop,
    requiresVerification: () => false,
  };
  p.concurrencyLimiter = {
    waitForSlot: async () => true,
    releaseSlot: noop,
    clear: noop,
  };
  const disk = new Map();
  p.app.vault.adapter = {
    exists: async path => disk.has(path),
    read: async path => disk.get(path),
    write: async (path, text) => { disk.set(path, text); },
    mkdir: async () => {},
    remove: async path => { disk.delete(path); },
    list: async dir => ({
      files: [...disk.keys()].filter(path => path.startsWith(dir + "/") && !path.slice(dir.length + 1).includes("/")),
      folders: [],
    }),
    rmdir: async () => {},
    stat: async () => null,
  };
  p.app.vault.read = async f => f.content;
  p.app.vault.modify = async (f, text) => { f.content = text; f.stat.size = text.length; f.stat.mtime = Date.now(); };
  p.app.vault.delete = async f => {
    const index = files.indexOf(f);
    if (index !== -1) files.splice(index, 1);
  };
  t.after(() => p.progressTracker.dispose());
  return { p, disk };
}

test("config-only SmartSync round settles config baseline and dirty paths", async t => {
  const p = makePlugin([], { syncEnabled: true, configSyncEnabled: true, smartSync: true, backgroundAudit: true });
  p.registerEvent = p.registerInterval = p.app.vault.on = noop;
  p.metadata.set("isInitSync", true);
  const s = p.smartSync = new SmartSync(p, noop);
  s.start();
  s.connect();
  t.after(() => { s.stop(); p.progressTracker.dispose(); });

  s.configChanged(".obsidian/app.json");
  assert.equal(s.begin("cfg", false, false, false, true), null);
  assert.equal(s.configCandidates("cfg", false), null);
  s.finish("cfg", { vault: false, config: true });
  assert.equal(s.hasConfigBaseline(), true, "config baseline must be established without vault round scope");

  assert.equal(s.begin("cfg2", true, false, false, true), null);
  const settled = s.configCandidates("cfg2", true);
  assert.ok(Array.isArray(settled) && settled.length === 0, "dirty config path must be cleared after settlement");
  s.finish("cfg2", { vault: false, config: true });
});

test("matching FileSyncUpdate retires live upload snapshot and releases its upload slot", async t => {
  const path = "assets/two.bin";
  const f = new TFile(path, "abc", 300);
  const p = makePlugin([f]);
  t.after(() => p.progressTracker.dispose());
  p.websocket.isConnected = () => true;
  p.websocket.ws = { readyState: 1 };
  p.concurrencyLimiter.waitForDownload = async () => true;
  p.app.vault.adapter.stat = async () => ({ type: "file", mtime: 300, size: 3 });
  p.app.vault.adapter.readBinary = async () => new TextEncoder().encode("abc").buffer;
  p.fileHashManager.setFileHash = noop;
  p.fileHashManager.removeFileHash = noop;
  p.fileHashManager.requiresVerification = () => false;
  const hash = await helpers.hashFileAsync(p.app, path);
  p.fileHashManager.getPathHash = () => null;
  p.pendingUploadHashes.set(path, hash);
  p.syncState.pendingFileSendSnapshots.set(path, { hash, mtime: 300, size: 3 });
  const released = [];
  p.concurrencyLimiter.releaseSlot = key => released.push(key);

  await fileApi.receiveFileSyncUpdate({ path, size: 3, contentHash: hash, mtime: 300 }, p);
  assert.equal(p.pendingUploadHashes.has(path), false);
  assert.equal(p.syncState.pendingFileSendSnapshots.has(path), false);
  assert.ok(released.includes(path), "live upload slot must be released");
  assert.ok(released.includes("download_" + path), "download slot must still be released");
});

test("note delete conflict resolves as deletion instead of empty NoteModify", async t => {
  const file = new TFile("del.md", "local unsaved content", 20);
  const files = [file];
  const hashes = new Map([["del.md", helpers.hashContent("old server")]]);
  const { p } = conflictPlugin(t, files, hashes);
  await opNote.receiveNoteSyncDelete({ path: "del.md", mtime: 50 }, p);
  assert.equal(p.syncState.conflictedPaths.has("del.md"), true);
  const data = await conflictRes.loadConflictData(p, "del.md");
  assert.equal(data.remoteDeleted, true);
  p.sent.length = 0;
  assert.equal(await conflictRes.resolveConflictWithContent(p, data, "", { intent: "remote" }), "sent");
  assert.equal(p.app.vault.getFileByPath("del.md"), null);
  assert.equal(p.syncState.conflictedPaths.has("del.md"), false);
  assert.equal(p.sent.some(message => message.action === "NoteModify"), false);
});

test("note rename conflict resolution removes the stale source path after ACK", async t => {
  const src = new TFile("src.md", "incoming renamed content", 25);
  const dst = new TFile("dst.md", "local unsynced target content", 30);
  const files = [src, dst];
  const hashes = new Map([
    ["src.md", helpers.hashContent("incoming renamed content")],
    ["dst.md", helpers.hashContent("old target")],
  ]);
  const { p } = conflictPlugin(t, files, hashes);
  await opNote.receiveNoteSyncRename({
    oldPath: "src.md",
    path: "dst.md",
    contentHash: helpers.hashContent("incoming renamed content"),
    mtime: 60,
  }, p);
  assert.equal(p.syncState.conflictedPaths.has("dst.md"), true);
  const data = await conflictRes.loadConflictData(p, "dst.md");
  assert.equal(data.oldPath, "src.md");
  assert.equal(await conflictRes.resolveConflictWithContent(p, data, data.localContent), "sent");
  assert.equal(p.sent.some(message => message.action === "NoteModify"), true);
  opNote.receiveNoteModifyAck({ path: "dst.md" }, p);
  await tick();
  assert.equal(p.app.vault.getFileByPath("src.md"), null, "stale source path must be removed after ACK");
  assert.equal(p.syncState.conflictedPaths.has("dst.md"), false);
});
