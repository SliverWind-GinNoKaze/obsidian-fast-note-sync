import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { test } from "node:test";
import { TFile, TFolder, helpers, loadModule, makePlugin, moduleStubs, noop } from "./simulation-fixture.mjs";

const opNote = loadModule("src/lib/sync/operator_note.ts", id => moduleStubs[id] ?? {});
const opFile = loadModule("src/lib/sync/operator_file.ts", id => moduleStubs[id] ?? {});
const opConfig = loadModule("src/lib/sync/operator_config.ts", id => moduleStubs[id] ?? {});
const opFolder = loadModule("src/lib/sync/operator_folder.ts", id => moduleStubs[id] ?? {});
const { ConcurrencyLimiter } = loadModule("src/lib/sync/concurrency_limiter.ts", id => moduleStubs[id] ?? {});
const { SyncState } = loadModule("src/lib/sync/sync_state.ts", id => moduleStubs[id] ?? {});

const CONFIG_PATH = ".obsidian/app.json";
const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, timeoutMs = 300) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await tick(2);
  }
  return predicate();
}

function baseRuntime(t, files = [], opts = {}) {
  const p = makePlugin(files, {
    syncEnabled: true,
    configSyncEnabled: false,
    concurrencyControlEnabled: true,
    maxConcurrentUploads: 8,
    ...opts.settings,
  });
  p.settings.vault = opts.vault ?? "v";
  p.settings.api = "http://sim.invalid";
  p.settings.apiToken = "tok";
  p.websocket.ws = { readyState: 1 };
  p.websocket.isAuth = true;
  p.websocket.isConnected = () => true;
  p.liveAckTimeoutMs = opts.timeout ?? 30000;
  p.concurrencyLimiter = new ConcurrencyLimiter(p);
  p.lockManager = {
    withLock: async (_key, fn) => fn(),
    withRenameLocks: async (_a, _b, fn) => fn(),
  };
  p.smartSync = {
    holdRepair: () => false,
    retryTransfer: (...args) => retries.push(args),
    ackStructural: (...args) => structural.push(args),
    configChanged: noop,
    hasStructuralChange: () => false,
  };
  p.localStorageManager.savePending = noop;
  p.localStorageManager.clearPending = noop;
  p.localStorageManager.clearSyncTime = noop;
  p.addIgnoredConfigFile = path => p.syncState.ignoredConfigFiles.add(path);
  p.removeIgnoredConfigFile = path => p.syncState.ignoredConfigFiles.delete(path);
  p.app.vault.adapter.stat = async filePath => {
    const file = p.app.vault.getFileByPath(filePath);
    return file ? { ...file.stat, type: "file" } : null;
  };
  p.app.vault.adapter.exists = async filePath => !!p.app.vault.getAbstractFileByPath?.(filePath);
  p.app.vault.adapter.list = async () => ({ files: [], folders: [] });
  p.app.vault.adapter.readBinary = async filePath => {
    const file = p.app.vault.getFileByPath(filePath);
    if (!file) throw new Error("missing " + filePath);
    return new TextEncoder().encode(file.content ?? "").buffer;
  };
  p.app.vault.readBinary = async file => new TextEncoder().encode(file.content ?? "").buffer;
  p.app.vault.delete = async file => {
    const index = files.indexOf(file);
    if (index !== -1) files.splice(index, 1);
  };
  const retries = [];
  const structural = [];
  const hashes = new Map(Object.entries(opts.hashes ?? {}));
  p.fileHashManager = {
    isReady: () => true,
    getAllPaths: () => [...hashes.keys()],
    getPathHash: filePath => hashes.get(filePath) ?? null,
    getValidHash: () => null,
    getValidHashEntry: () => null,
    getConfirmedDigest: () => undefined,
    requiresVerification: () => false,
    awaitingRepair: () => false,
    setFileHash: (filePath, hash) => { hashes.set(filePath, hash); },
    setLocalHashCache: noop,
    removeFileHash: filePath => { hashes.delete(filePath); },
    removeFileHashes: paths => { for (const filePath of paths) hashes.delete(filePath); },
    bulkSetFromScanned: noop,
    flush: noop,
  };
  p.configConflictManager = {
    has: () => false,
    isBlocked: () => false,
    isResolving: () => false,
    cancelResolution: noop,
    handleModifyAck: noop,
  };
  p.configHashManager = hashMapManager();
  if (opts.configure) opts.configure(p);
  t.after(() => {
    opNote.clearAllNoteAckWatchdogs?.(p);
    opFile.clearAllFileAckWatchdogs?.(p);
    opConfig.clearAllConfigAckWatchdogs?.(p);
    p.progressTracker.dispose();
  });
  return { p, files, hashes, retries, structural };
}

function hashMapManager() {
  const map = new Map();
  const manager = {
    map,
    isReady: () => true,
    getPathHash: filePath => map.get(filePath)?.hash ?? null,
    getValidHash: (filePath, mtime, size) => {
      const entry = map.get(filePath);
      return entry && entry.mtime === mtime && (entry.size === size || (size === 0 && entry.size > 0)) ? entry.hash : null;
    },
    getValidHashEntry: (filePath, mtime, size) => {
      const entry = map.get(filePath);
      return entry && entry.mtime === mtime && (entry.size === size || (size === 0 && entry.size > 0)) ? entry : null;
    },
    setFileHash: (filePath, hash, mtime = 0, size = 0) => {
      map.set(filePath, { ...(map.get(filePath) ?? {}), hash, mtime, size });
    },
    confirm: (filePath, hash, digest) => {
      if (map.get(filePath)?.hash === hash) map.set(filePath, { ...map.get(filePath), confirmed: true, digest });
    },
    getConfirmedHash: filePath => map.get(filePath)?.confirmed ? map.get(filePath).hash : undefined,
    wasConfirmed: (filePath, hash) => map.get(filePath)?.confirmed === true && map.get(filePath)?.hash === hash,
    removeFileHash: filePath => { map.delete(filePath); },
    removeFileHashes: paths => { for (const filePath of paths) map.delete(filePath); },
    getAllPaths: () => [...map.keys()],
    bulkSetFromScanned: entries => { for (const [filePath, entry] of entries) map.set(filePath, entry); },
    flush: noop,
  };
  return manager;
}

function configRuntime(t, opts = {}) {
  const env = baseRuntime(t, [], {
    ...opts,
    settings: { syncEnabled: false, configSyncEnabled: true, ...(opts.settings ?? {}) },
  });
  const { p } = env;
  const disk = new Map();
  Object.assign(p.app.vault.adapter, {
    exists: async filePath => filePath === ".obsidian" || disk.has(filePath),
    mkdir: async filePath => { if (!disk.has(filePath)) disk.set(filePath, null); },
    stat: async filePath => disk.has(filePath) && disk.get(filePath) !== null
      ? { type: "file", mtime: 100, ctime: 1, size: new TextEncoder().encode(disk.get(filePath)).byteLength }
      : null,
    readBinary: async filePath => {
      if (!disk.has(filePath) || disk.get(filePath) === null) throw new Error("missing " + filePath);
      return new TextEncoder().encode(disk.get(filePath)).buffer.slice(0);
    },
    read: async filePath => disk.get(filePath),
    write: async (filePath, value) => disk.set(filePath, value),
  });
  p.lastSyncPathDeleted = p.lastSyncPathDeleted ?? new Set();
  p.configManager = {
    flushPendingChanges: async () => {},
    updateFileState: noop,
    scheduleDeferredPath: noop,
    removeFileState: noop,
  };
  p.ignoredConfigFiles = p.ignoredConfigFiles ?? new Set();
  p.addIgnoredConfigFile = filePath => p.ignoredConfigFiles.add(filePath);
  p.removeIgnoredConfigFile = filePath => p.ignoredConfigFiles.delete(filePath);
  return { ...env, disk };
}
function serveConfig(env, content, filePath = CONFIG_PATH) {
  if (content === null) env.disk.delete(filePath);
  else env.disk.set(filePath, content);
  return helpers.hashContent(content ?? "");
}

// ---------------------------------------------------------------------------
// 1) Requests carry non-empty, unique clientOpIds across note/file/config/folder
// ---------------------------------------------------------------------------
test("all ACK-producing requests carry distinct non-empty clientOpId", async t => {
  const ids = [];
  const capture = (p, action) => {
    const message = p.sent.find(item => item.action === action);
    assert.ok(message, `missing ${action} request`);
    assert.equal(typeof message.data.clientOpId, "string", `${action} clientOpId type`);
    assert.ok(message.data.clientOpId.length > 0, `${action} clientOpId non-empty`);
    ids.push(message.data.clientOpId);
  };

  // NoteModify / NoteDelete / NoteRename
  {
    const file = new TFile("mod.md", "hello", 10);
    const { p } = baseRuntime(t, [file], { hashes: { "mod.md": "base" } });
    assert.equal(await opNote.noteModify(file, p, false), true);
    capture(p, "NoteModify");
  }
  {
    const { p } = baseRuntime(t, [], { hashes: { "del.md": "base" } });
    await opNote.noteDelete(new TFile("del.md", "gone", 10), p, false);
    capture(p, "NoteDelete");
  }
  {
    const file = new TFile("new.md", "hello", 10);
    const { p } = baseRuntime(t, [file], { hashes: { "old.md": "base" } });
    await opNote.noteRename(file, "old.md", p, false);
    capture(p, "NoteRename");
  }

  // FileUploadCheck / FileDelete / FileRename
  {
    const file = new TFile("mod.bin", "abcdef", 10);
    const { p } = baseRuntime(t, [file], { hashes: { "mod.bin": "base" } });
    assert.equal(await opFile.fileModify(file, p, false), true);
    capture(p, "FileUploadCheck");
  }
  {
    const { p } = baseRuntime(t, [], { hashes: { "del.bin": "base" } });
    await opFile.fileDelete(new TFile("del.bin", "gone", 10), p, false);
    capture(p, "FileDelete");
  }
  {
    const file = new TFile("new.bin", "abc", 10);
    const { p } = baseRuntime(t, [file], { hashes: { "old.bin": "base" } });
    await opFile.fileRename(file, "old.bin", p, false);
    capture(p, "FileRename");
  }

  // SettingModify / SettingDelete
  {
    const env = configRuntime(t);
    serveConfig(env, "config-one");
    assert.equal(await opConfig.configModify(CONFIG_PATH, env.p, false, "config-one"), true);
    capture(env.p, "SettingModify");
  }
  {
    const env = configRuntime(t);
    serveConfig(env, null);
    await opConfig.configDelete(CONFIG_PATH, env.p, true);
    capture(env.p, "SettingDelete");
  }

  // FolderModify / FolderDelete / FolderRename
  {
    const { p } = baseRuntime(t, [new TFolder("dir")]);
    await opFolder.folderModify(new TFolder("dir"), p);
    await tick();
    capture(p, "FolderModify");
  }
  {
    const { p } = baseRuntime(t, []);
    await opFolder.folderDelete(new TFolder("gone"), p);
    capture(p, "FolderDelete");
  }
  {
    const { p } = baseRuntime(t, [new TFolder("to")]);
    await opFolder.folderRename(new TFolder("to"), "from", p);
    capture(p, "FolderRename");
  }

  assert.equal(ids.length, 11);
  assert.equal(new Set(ids).size, ids.length, "every operation must use a unique clientOpId");
});

// ---------------------------------------------------------------------------
// 2) Matching opId ACKs confirm state / release slots / advance baselines
// ---------------------------------------------------------------------------
test("matching clientOpId ACK confirms note modify, delete and rename", async t => {
  {
    const file = new TFile("match.md", "v1", 10);
    const env = baseRuntime(t, [file], { hashes: { "match.md": "base" } });
    const { p } = env;
    await opNote.noteModify(file, p, false);
    const sent = p.sent.find(item => item.action === "NoteModify");
    const opId = sent.data.clientOpId;
    assert.equal(p.syncState.pendingNoteSendSnapshots.has("match.md"), true);
    assert.equal(p.concurrencyLimiter.activeKeys.has("match.md"), true);
    opNote.receiveNoteModifyAck({ path: "match.md", clientOpId: opId }, p);
    assert.equal(p.syncState.pendingNoteSendSnapshots.has("match.md"), false);
    assert.equal(p.pendingNoteModifies.has("match.md"), false);
    assert.equal(env.hashes.get("match.md"), sent.data.contentHash);
    assert.equal(p.concurrencyLimiter.activeKeys.has("match.md"), false);
  }
  {
    const env = baseRuntime(t, [], { hashes: { "del.md": "old" } });
    const { p } = env;
    await opNote.noteDelete(new TFile("del.md", "gone", 10), p, false);
    const opId = p.sent.find(item => item.action === "NoteDelete").data.clientOpId;
    assert.equal(p.pendingNoteDeleteAcks.has("del.md"), true);
    assert.equal(p.concurrencyLimiter.activeKeys.has("del.md"), true);
    opNote.receiveNoteDeleteAck({ path: "del.md", clientOpId: opId }, p);
    assert.equal(p.pendingNoteDeleteAcks.has("del.md"), false);
    assert.equal(env.hashes.has("del.md"), false);
    assert.equal(p.concurrencyLimiter.activeKeys.has("del.md"), false);
  }
  {
    const file = new TFile("new.md", "hello", 10);
    const env = baseRuntime(t, [file], { hashes: { "old.md": "base" } });
    const { p } = env;
    await opNote.noteRename(file, "old.md", p, false);
    const opId = p.sent.find(item => item.action === "NoteRename").data.clientOpId;
    assert.equal(p.pendingNoteRenames.has("new.md"), true);
    assert.equal(p.concurrencyLimiter.activeKeys.has("new.md"), true);
    opNote.receiveNoteRenameAck({ path: "new.md", clientOpId: opId }, p);
    assert.equal(p.pendingNoteRenames.has("new.md"), false);
    assert.equal(env.hashes.get("new.md"), "base");
    assert.equal(p.concurrencyLimiter.activeKeys.has("new.md"), false);
  }
});

test("matching clientOpId ACK confirms file upload/download, delete and rename", async t => {
  {
    const file = new TFile("match.bin", "abc", 10);
    const env = baseRuntime(t, [file], { hashes: { "match.bin": "base" } });
    const { p } = env;
    assert.equal(await opFile.fileModify(file, p, false), true);
    const sent = p.sent.find(item => item.action === "FileUploadCheck");
    opFile.receiveFileUploadAck({ path: "match.bin", pathHash: sent.data.pathHash, clientOpId: sent.data.clientOpId }, p);
    assert.equal(p.syncState.pendingFileSendSnapshots.has("match.bin"), false);
    assert.equal(p.pendingUploadHashes.has("match.bin"), false);
    assert.equal(env.hashes.get("match.bin"), sent.data.contentHash);
    assert.equal(p.concurrencyLimiter.activeKeys.has("match.bin"), false);
  }
  {
    const env = baseRuntime(t, [], { hashes: { "del.bin": "old" } });
    const { p } = env;
    await opFile.fileDelete(new TFile("del.bin", "gone", 10), p, false);
    const opId = p.sent.find(item => item.action === "FileDelete").data.clientOpId;
    assert.equal(p.pendingFileDeleteAcks.has("del.bin"), true);
    assert.equal(p.concurrencyLimiter.activeKeys.has("del.bin"), true);
    opFile.receiveFileDeleteAck({ path: "del.bin", clientOpId: opId }, p);
    assert.equal(p.pendingFileDeleteAcks.has("del.bin"), false);
    assert.equal(env.hashes.has("del.bin"), false);
    assert.equal(p.concurrencyLimiter.activeKeys.has("del.bin"), false);
  }
  {
    const file = new TFile("new.bin", "abc", 10);
    const env = baseRuntime(t, [file], { hashes: { "old.bin": "base" } });
    const { p } = env;
    await opFile.fileRename(file, "old.bin", p, false);
    const opId = p.sent.find(item => item.action === "FileRename").data.clientOpId;
    assert.equal(p.pendingFileRenames.length, 1);
    assert.equal(p.concurrencyLimiter.activeKeys.has("new.bin"), true);
    opFile.receiveFileRenameAck({ path: "new.bin", clientOpId: opId }, p);
    assert.equal(p.pendingFileRenames.length, 0);
    assert.equal(env.hashes.get("new.bin"), "base");
    assert.equal(p.concurrencyLimiter.activeKeys.has("new.bin"), false);
  }
});

test("matching clientOpId ACK confirms config modify/delete and folder ops", async t => {
  {
    const env = configRuntime(t);
    const { p } = env;
    serveConfig(env, "config-content");
    assert.equal(await opConfig.configModify(CONFIG_PATH, p, false, "config-content"), true);
    const sent = p.sent.find(item => item.action === "SettingModify");
    assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), true);
    await opConfig.receiveConfigModifyAck({ path: CONFIG_PATH, clientOpId: sent.data.clientOpId }, p);
    assert.equal(p.pendingConfigModifies.has(CONFIG_PATH), false);
    assert.equal(p.configHashManager.getPathHash(CONFIG_PATH), sent.data.contentHash);
    assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), false);
  }
  {
    const env = configRuntime(t);
    const { p } = env;
    serveConfig(env, null);
    p.configHashManager.setFileHash(CONFIG_PATH, "remote-hash", 100, 10);
    await opConfig.configDelete(CONFIG_PATH, p, true);
    const sent = p.sent.find(item => item.action === "SettingDelete");
    assert.equal(p.pendingConfigDeleteAcks.has(CONFIG_PATH), true);
    assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), true);
    opConfig.receiveConfigDeleteAck({ path: CONFIG_PATH, clientOpId: sent.data.clientOpId }, p);
    assert.equal(p.pendingConfigDeleteAcks.has(CONFIG_PATH), false);
    assert.equal(p.configHashManager.getPathHash(CONFIG_PATH), null);
    assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), false);
  }
  {
    const { p, structural } = baseRuntime(t, [new TFolder("dir")]);
    await opFolder.folderModify(new TFolder("dir"), p);
    const opId = p.sent.find(item => item.action === "FolderModify").data.clientOpId;
    opFolder.receiveFolderModifyAck({ path: "dir", clientOpId: opId }, p);
    assert.equal(structural.some(args => args[0] === "dir"), true, "folder modify ACK acknowledges structure");
  }
  {
    const { p } = baseRuntime(t, [new TFolder("to")]);
    p.folderSnapshotManager.setFolderMtime("from", 7);
    await opFolder.folderRename(new TFolder("to"), "from", p);
    const opId = p.sent.find(item => item.action === "FolderRename").data.clientOpId;
    opFolder.receiveFolderRenameAck({ path: "to", clientOpId: opId }, p);
    assert.equal(p.folderSnapshotManager.getMtime("from"), null);
    assert.equal(p.folderSnapshotManager.getMtime("to"), Number.MAX_SAFE_INTEGER);
  }
  {
    const { p } = baseRuntime(t, []);
    p.folderSnapshotManager.setFolderMtime("gone", 5);
    await opFolder.folderDelete(new TFolder("gone"), p);
    const opId = p.sent.find(item => item.action === "FolderDelete").data.clientOpId;
    opFolder.receiveFolderDeleteAck({ path: "gone", clientOpId: opId }, p);
    assert.equal(p.folderSnapshotManager.getMtime("gone"), null);
  }
});

// ---------------------------------------------------------------------------
// 3) Stale / retired / unknown opIds must not touch newer state
// ---------------------------------------------------------------------------
test("stale/retired/unknown NoteModifyAck cannot confirm newer snapshot, baseline or slot", async t => {
  const fileA = new TFile("cycle.md", "version A", 10);
  const env = baseRuntime(t, [fileA], { hashes: { "cycle.md": "base" } });
  const { p } = env;
  await opNote.noteModify(fileA, p, false);
  const opIdA = p.sent.find(item => item.action === "NoteModify").data.clientOpId;

  env.files.splice(env.files.indexOf(fileA), 1);
  await opNote.noteDelete(fileA, p, false);
  assert.equal(p.syncState.pendingNoteSendSnapshots.has("cycle.md"), false);

  const fileB = new TFile("cycle.md", "version B", 30);
  env.files.push(fileB);
  await opNote.noteModify(fileB, p, false);
  const sentB = p.sent.filter(item => item.action === "NoteModify").at(-1);
  const opIdB = sentB.data.clientOpId;
  const snapshotB = p.syncState.pendingNoteSendSnapshots.get("cycle.md");
  assert.ok(snapshotB);
  assert.notEqual(opIdA, opIdB);

  const baselineBefore = env.hashes.get("cycle.md");
  opNote.receiveNoteModifyAck({ path: "cycle.md", clientOpId: opIdA }, p);
  assert.equal(p.syncState.pendingNoteSendSnapshots.get("cycle.md"), snapshotB, "retired opId must not confirm new snapshot");
  assert.equal(p.pendingNoteModifies.get("cycle.md"), snapshotB.hash);
  assert.equal(env.hashes.get("cycle.md"), baselineBefore);
  assert.equal(p.concurrencyLimiter.activeKeys.has("cycle.md"), true);

  opNote.receiveNoteModifyAck({ path: "cycle.md", clientOpId: "op-unknown-xyz" }, p);
  assert.equal(p.syncState.pendingNoteSendSnapshots.get("cycle.md"), snapshotB, "unknown opId must not touch state");
  assert.equal(p.concurrencyLimiter.activeKeys.has("cycle.md"), true);

  opNote.receiveNoteModifyAck({ path: "cycle.md", clientOpId: opIdB }, p);
  assert.equal(p.syncState.pendingNoteSendSnapshots.has("cycle.md"), false);
  assert.equal(env.hashes.get("cycle.md"), snapshotB.hash);
  assert.equal(p.concurrencyLimiter.activeKeys.has("cycle.md"), false);
});

test("stale ACK does not clear the active watchdog", async t => {
  const file = new TFile("watch.md", "version A", 10);
  const env = baseRuntime(t, [file], { hashes: { "watch.md": "base" }, timeout: 25 });
  const { p } = env;
  await opNote.noteModify(file, p, false);
  const opId = p.sent.find(item => item.action === "NoteModify").data.clientOpId;
  assert.ok(opId);
  assert.equal(p.syncState.pendingNoteSendSnapshots.has("watch.md"), true);
  opNote.receiveNoteModifyAck({ path: "watch.md", clientOpId: "op-stale" }, p);
  assert.equal(p.syncState.pendingNoteSendSnapshots.has("watch.md"), true, "stale ACK must not clear snapshot");
  await until(() => !p.syncState.pendingNoteSendSnapshots.has("watch.md"), 250);
  assert.equal(p.syncState.pendingNoteSendSnapshots.has("watch.md"), false, "watchdog still fires after stale ACK");
  assert.ok(env.retries.some(args => args[0] === "watch.md"));
});

test("stale/retired/unknown FileUploadCheck & FileUploadAck cannot confirm newer upload", async t => {
  const fileA = new TFile("cycle.bin", "file A", 10);
  const env = baseRuntime(t, [fileA], { hashes: { "cycle.bin": "base" } });
  const { p } = env;
  assert.equal(await opFile.fileModify(fileA, p, false), true);
  const opIdA = p.sent.find(item => item.action === "FileUploadCheck").data.clientOpId;

  env.files.splice(env.files.indexOf(fileA), 1);
  await opFile.fileDelete(fileA, p, false);
  assert.equal(p.syncState.pendingFileSendSnapshots.has("cycle.bin"), false);

  const fileB = new TFile("cycle.bin", "file B", 30);
  env.files.push(fileB);
  assert.equal(await opFile.fileModify(fileB, p, false), true);
  const sentB = p.sent.filter(item => item.action === "FileUploadCheck").at(-1);
  const opIdB = sentB.data.clientOpId;
  const snapshotB = p.syncState.pendingFileSendSnapshots.get("cycle.bin");
  assert.ok(snapshotB);
  assert.notEqual(opIdA, opIdB);
  const baselineBefore = env.hashes.get("cycle.bin");

  opFile.receiveFileUploadAck({ path: "cycle.bin", clientOpId: opIdA }, p);
  assert.equal(p.syncState.pendingFileSendSnapshots.get("cycle.bin"), snapshotB);
  assert.equal(p.pendingUploadHashes.get("cycle.bin"), snapshotB.hash);
  assert.equal(env.hashes.get("cycle.bin"), baselineBefore);
  assert.equal(p.concurrencyLimiter.activeKeys.has("cycle.bin"), true);

  opFile.receiveFileDeleteAck({ path: "cycle.bin", clientOpId: p.sent.find(item => item.action === "FileDelete").data.clientOpId }, p);
  assert.equal(p.syncState.pendingFileSendSnapshots.get("cycle.bin"), snapshotB, "stale delete ACK must not touch new upload");
  assert.equal(p.concurrencyLimiter.activeKeys.has("cycle.bin"), true);

  opFile.receiveFileUploadAck({ path: "cycle.bin", clientOpId: "op-unknown-file" }, p);
  assert.equal(p.syncState.pendingFileSendSnapshots.get("cycle.bin"), snapshotB);

  opFile.receiveFileUploadAck({ path: "cycle.bin", clientOpId: opIdB }, p);
  assert.equal(p.syncState.pendingFileSendSnapshots.has("cycle.bin"), false);
  assert.equal(env.hashes.get("cycle.bin"), snapshotB.hash);
  assert.equal(p.concurrencyLimiter.activeKeys.has("cycle.bin"), false);
});

test("delayed FileUploadAck carries the FileUploadCheck opId and rejects stale ACKs", async t => {
  const file = new TFile("delayed.bin", "abcdef", 10);
  const env = baseRuntime(t, [file], { hashes: { "delayed.bin": "base" } });
  const { p } = env;
  p.websocket.SendBinary = async () => "sent";
  assert.equal(await opFile.fileModify(file, p, false), true);
  const check = p.sent.find(item => item.action === "FileUploadCheck");
  const opId = check.data.clientOpId;
  await opFile.receiveFileUpload({ path: "delayed.bin", sessionId: "s".repeat(36), chunkSize: 1024 * 1024 }, p);
  const uploaded = await until(() => p.syncState.pendingFileSendSnapshots.get("delayed.bin")?.sessionId === "s".repeat(36), 500);
  assert.equal(uploaded, true, "upload snapshot must be registered");
  assert.equal(p.syncState.pendingFileSendSnapshots.get("delayed.bin").clientOpId, opId, "delayed upload must retain check opId");

  opFile.receiveFileUploadAck({ path: "delayed.bin", clientOpId: "op-old-delayed" }, p);
  assert.equal(p.syncState.pendingFileSendSnapshots.has("delayed.bin"), true, "stale delayed ACK must be ignored");
  assert.equal(p.pendingUploadHashes.has("delayed.bin"), true);

  opFile.receiveFileUploadAck({ path: "delayed.bin", clientOpId: opId }, p);
  assert.equal(p.syncState.pendingFileSendSnapshots.has("delayed.bin"), false);
  assert.equal(p.pendingUploadHashes.has("delayed.bin"), false);
  assert.equal(env.hashes.get("delayed.bin"), check.data.contentHash);
  assert.equal(p.concurrencyLimiter.activeKeys.has("delayed.bin"), false);
});

test("stale delete/rename ACKs do not touch newer note/file/folder/config operations", async t => {
  // Note delete: retire A, start B, stale A ignored, B confirms.
  {
    const env = baseRuntime(t, [], { hashes: { "del.md": "hash" } });
    const { p } = env;
    await opNote.noteDelete(new TFile("del.md", "a", 10), p, false);
    const opIdA = p.sent.find(item => item.action === "NoteDelete").data.clientOpId;
    opNote.clearPendingNoteDeleteAck(p, "del.md");
    await opNote.noteDelete(new TFile("del.md", "b", 10), p, false);
    const opIdB = p.sent.filter(item => item.action === "NoteDelete").at(-1).data.clientOpId;
    assert.notEqual(opIdA, opIdB);
    opNote.receiveNoteDeleteAck({ path: "del.md", clientOpId: opIdA }, p);
    assert.equal(p.pendingNoteDeleteAcks.has("del.md"), true);
    assert.equal(env.hashes.get("del.md"), "hash");
    assert.equal(p.concurrencyLimiter.activeKeys.has("del.md"), true);
    opNote.receiveNoteDeleteAck({ path: "del.md", clientOpId: "op-unknown-del" }, p);
    assert.equal(p.pendingNoteDeleteAcks.has("del.md"), true);
    opNote.receiveNoteDeleteAck({ path: "del.md", clientOpId: opIdB }, p);
    assert.equal(p.pendingNoteDeleteAcks.has("del.md"), false);
    assert.equal(env.hashes.has("del.md"), false);
    assert.equal(p.concurrencyLimiter.activeKeys.has("del.md"), false);
  }

  // Note rename: complete A, start B on same path, late A ignored.
  {
    const file = new TFile("to.md", "hello", 10);
    const env = baseRuntime(t, [file], { hashes: { "from.md": "base" } });
    const { p } = env;
    await opNote.noteRename(file, "from.md", p, false);
    const opIdA = p.sent.find(item => item.action === "NoteRename").data.clientOpId;
    opNote.receiveNoteRenameAck({ path: "to.md", clientOpId: opIdA }, p);
    await opNote.noteRename(file, "from.md", p, false);
    const opIdB = p.sent.filter(item => item.action === "NoteRename").at(-1).data.clientOpId;
    assert.equal(p.pendingNoteRenames.has("to.md"), true);
    const pendingB = p.pendingNoteRenames.get("to.md");
    opNote.receiveNoteRenameAck({ path: "to.md", clientOpId: opIdA }, p);
    assert.equal(p.pendingNoteRenames.get("to.md"), pendingB, "stale rename ACK must not consume newer rename");
    opNote.receiveNoteRenameAck({ path: "to.md", clientOpId: "op-unknown-rn" }, p);
    assert.equal(p.pendingNoteRenames.get("to.md"), pendingB);
    opNote.receiveNoteRenameAck({ path: "to.md", clientOpId: opIdB }, p);
    assert.equal(p.pendingNoteRenames.has("to.md"), false);
  }

  // File delete: stale old FileDeleteAck cannot clear a new delete reservation.
  {
    const env = baseRuntime(t, [], { hashes: { "del.bin": "hash" } });
    const { p } = env;
    await opFile.fileDelete(new TFile("del.bin", "a", 10), p, false);
    const opIdA = p.sent.find(item => item.action === "FileDelete").data.clientOpId;
    // A real remote update retires delete A into a path-less tombstone entry.
    const file = new TFile("del.bin", "a", 10);
    env.files.push(file);
    await opFile.fileModify(file, p, false);
    p.syncState.pendingFileSendSnapshots.delete("del.bin");
    p.pendingUploadHashes.delete("del.bin");
    p.concurrencyLimiter.releaseSlot("del.bin");
    // Start delete B on a clean path.
    env.files.splice(env.files.indexOf(file), 1);
    await opFile.fileDelete(file, p, false);
    const opIdB = p.sent.filter(item => item.action === "FileDelete").at(-1).data.clientOpId;
    assert.notEqual(opIdA, opIdB);
    opFile.receiveFileDeleteAck({ path: "del.bin", clientOpId: opIdA }, p);
    assert.equal(p.pendingFileDeleteAcks.has("del.bin"), true, "stale delete ACK must not clear newer delete");
    assert.equal(env.hashes.has("del.bin"), true);
    assert.equal(p.concurrencyLimiter.activeKeys.has("del.bin"), true);
    opFile.receiveFileDeleteAck({ path: "del.bin", clientOpId: opIdB }, p);
    assert.equal(p.pendingFileDeleteAcks.has("del.bin"), false);
    assert.equal(env.hashes.has("del.bin"), false);
    assert.equal(p.concurrencyLimiter.activeKeys.has("del.bin"), false);
  }

  // Config modify: stale ACK from a timed-out write cannot touch the newer write.
  {
    const env = configRuntime(t, { timeout: 20 });
    const { p } = env;
    serveConfig(env, "first");
    assert.equal(await opConfig.configModify(CONFIG_PATH, p, false, "first"), true);
    const opIdA = p.sent.find(item => item.action === "SettingModify").data.clientOpId;
    await until(() => !p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), 250);
    p.liveAckTimeoutMs = 5000;
    // A timed-out config write needs a fresh socket before resending.
    p.websocket.ws = { readyState: 1 };
    serveConfig(env, "second");
    assert.equal(await opConfig.configModify(CONFIG_PATH, p, false, "second"), true);
    const sentB = p.sent.filter(item => item.action === "SettingModify").at(-1);
    const opIdB = sentB.data.clientOpId;
    assert.notEqual(opIdA, opIdB);
    await opConfig.receiveConfigModifyAck({ path: CONFIG_PATH, clientOpId: opIdA }, p);
    assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), true, "stale config ACK must not release newer slot");
    assert.equal(p.pendingConfigModifies.get(CONFIG_PATH), sentB.data.contentHash);
    assert.equal(p.configHashManager.getPathHash(CONFIG_PATH), null);
    await opConfig.receiveConfigModifyAck({ path: CONFIG_PATH, clientOpId: opIdB }, p);
    assert.equal(p.pendingConfigModifies.has(CONFIG_PATH), false);
    assert.equal(p.configHashManager.getPathHash(CONFIG_PATH), sentB.data.contentHash);
    assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), false);
  }

  // Config delete: stale ACK cannot clear newer delete/pending hash/slot.
  {
    const env = configRuntime(t, { timeout: 20 });
    const { p } = env;
    serveConfig(env, null);
    p.configHashManager.setFileHash(CONFIG_PATH, "remote-hash", 100, 10);
    await opConfig.configDelete(CONFIG_PATH, p, true);
    const opIdA = p.sent.find(item => item.action === "SettingDelete").data.clientOpId;
    await until(() => !p.pendingConfigDeleteAcks.has(CONFIG_PATH), 250);
    p.liveAckTimeoutMs = 5000;
    p.configHashManager.setFileHash(CONFIG_PATH, "remote-hash", 100, 10);
    await opConfig.configDelete(CONFIG_PATH, p, true);
    const opIdB = p.sent.filter(item => item.action === "SettingDelete").at(-1).data.clientOpId;
    assert.notEqual(opIdA, opIdB);
    opConfig.receiveConfigDeleteAck({ path: CONFIG_PATH, clientOpId: opIdA }, p);
    assert.equal(p.pendingConfigDeleteAcks.has(CONFIG_PATH), true);
    assert.equal(p.configHashManager.getPathHash(CONFIG_PATH), "remote-hash");
    assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), true);
    opConfig.receiveConfigDeleteAck({ path: CONFIG_PATH, clientOpId: opIdB }, p);
    assert.equal(p.pendingConfigDeleteAcks.has(CONFIG_PATH), false);
    assert.equal(p.configHashManager.getPathHash(CONFIG_PATH), null);
    assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), false);
  }
});

test("stale folder opIds do not acknowledge newer folder operations", async t => {
  // Folder modify: replacing pending op makes the old ACK stale.
  {
    const { p, structural } = baseRuntime(t, [new TFolder("dir")]);
    await opFolder.folderModify(new TFolder("dir"), p);
    const opIdA = p.sent.find(item => item.action === "FolderModify").data.clientOpId;
    await opFolder.folderModify(new TFolder("dir"), p);
    const opIdB = p.sent.filter(item => item.action === "FolderModify").at(-1).data.clientOpId;
    assert.notEqual(opIdA, opIdB);
    structural.length = 0;
    opFolder.receiveFolderModifyAck({ path: "dir", clientOpId: opIdA }, p);
    assert.equal(structural.length, 0, "stale folder modify ACK must be ignored");
    opFolder.receiveFolderModifyAck({ path: "dir", clientOpId: opIdB }, p);
    assert.equal(structural.some(args => args[0] === "dir"), true);
  }
  // Folder delete: retire A then start B; stale A must not drop snapshot/pending.
  {
    const { p } = baseRuntime(t, []);
    p.folderSnapshotManager.setFolderMtime("gone", 5);
    await opFolder.folderDelete(new TFolder("gone"), p);
    const opIdA = p.sent.find(item => item.action === "FolderDelete").data.clientOpId;
    opFolder.clearPendingFolderDeletePath(p, "gone");
    await opFolder.folderDelete(new TFolder("gone"), p);
    const opIdB = p.sent.filter(item => item.action === "FolderDelete").at(-1).data.clientOpId;
    assert.equal(opFolder.pendingFolderDeleteAffects(p, "gone"), true);
    opFolder.receiveFolderDeleteAck({ path: "gone", clientOpId: opIdA }, p);
    assert.equal(p.folderSnapshotManager.getMtime("gone"), 5, "stale folder delete ACK must keep snapshot");
    assert.equal(opFolder.pendingFolderDeleteAffects(p, "gone"), true);
    opFolder.receiveFolderDeleteAck({ path: "gone", clientOpId: opIdB }, p);
    assert.equal(p.folderSnapshotManager.getMtime("gone"), null);
  }
  // Folder rename: stale ACK after new pending rename must not clear it.
  {
    const { p } = baseRuntime(t, [new TFolder("to")]);
    p.folderSnapshotManager.setFolderMtime("from", 7);
    await opFolder.folderRename(new TFolder("to"), "from", p);
    const opIdA = p.sent.find(item => item.action === "FolderRename").data.clientOpId;
    opFolder.receiveFolderRenameAck({ path: "to", clientOpId: opIdA }, p);
    p.folderSnapshotManager.setFolderMtime("from", 7);
    await opFolder.folderRename(new TFolder("to"), "from", p);
    const opIdB = p.sent.filter(item => item.action === "FolderRename").at(-1).data.clientOpId;
    assert.equal(p.folderSnapshotManager.getMtime("from"), 7);
    opFolder.receiveFolderRenameAck({ path: "to", clientOpId: opIdA }, p);
    assert.equal(p.folderSnapshotManager.getMtime("from"), 7, "stale folder rename ACK must keep pending old snapshot");
    opFolder.receiveFolderRenameAck({ path: "to", clientOpId: opIdB }, p);
    assert.equal(p.folderSnapshotManager.getMtime("from"), null);
  }
});

// ---------------------------------------------------------------------------
// 4) Legacy ACKs without clientOpId keep existing path/tombstone heuristics
// ---------------------------------------------------------------------------
test("legacy ACKs without clientOpId retain tombstone and path heuristics", async t => {
  // Note upload retire + recreate: first path-less ACK consumes the tombstone, second confirms B.
  {
    const fileA = new TFile("legacy.md", "A", 10);
    const env = baseRuntime(t, [fileA], { hashes: { "legacy.md": "base" } });
    const { p } = env;
    await opNote.noteModify(fileA, p, false);
    env.files.splice(env.files.indexOf(fileA), 1);
    await opNote.noteDelete(fileA, p, false);
    const fileB = new TFile("legacy.md", "B", 30);
    env.files.push(fileB);
    await opNote.noteModify(fileB, p, false);
    const snapshotB = p.syncState.pendingNoteSendSnapshots.get("legacy.md");
    const baselineBefore = env.hashes.get("legacy.md");
    opNote.receiveNoteModifyAck({ path: "legacy.md" }, p);
    assert.equal(p.syncState.pendingNoteSendSnapshots.get("legacy.md"), snapshotB);
    assert.equal(env.hashes.get("legacy.md"), baselineBefore);
    assert.equal(p.concurrencyLimiter.activeKeys.has("legacy.md"), true);
    opNote.receiveNoteModifyAck({ path: "legacy.md" }, p);
    assert.equal(p.syncState.pendingNoteSendSnapshots.has("legacy.md"), false);
    assert.equal(env.hashes.get("legacy.md"), snapshotB.hash);
    assert.equal(p.concurrencyLimiter.activeKeys.has("legacy.md"), false);
  }
  // File upload legacy path-only ACK still confirms.
  {
    const file = new TFile("legacy.bin", "abc", 10);
    const env = baseRuntime(t, [file], { hashes: { "legacy.bin": "base" } });
    const { p } = env;
    assert.equal(await opFile.fileModify(file, p, false), true);
    const sent = p.sent.find(item => item.action === "FileUploadCheck");
    opFile.receiveFileUploadAck({ path: "legacy.bin", pathHash: sent.data.pathHash }, p);
    assert.equal(p.syncState.pendingFileSendSnapshots.has("legacy.bin"), false);
    assert.equal(env.hashes.get("legacy.bin"), sent.data.contentHash);
  }
  // Config modify/delete legacy path-only ACKs still confirm.
  {
    const env = configRuntime(t);
    const { p } = env;
    serveConfig(env, "legacy-config");
    assert.equal(await opConfig.configModify(CONFIG_PATH, p, false, "legacy-config"), true);
    const sent = p.sent.find(item => item.action === "SettingModify");
    await opConfig.receiveConfigModifyAck({ path: CONFIG_PATH }, p);
    assert.equal(p.pendingConfigModifies.has(CONFIG_PATH), false);
    assert.equal(p.configHashManager.getPathHash(CONFIG_PATH), sent.data.contentHash);
    assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), false);
  }
  {
    const env = configRuntime(t);
    const { p } = env;
    serveConfig(env, null);
    p.configHashManager.setFileHash(CONFIG_PATH, "remote", 100, 5);
    await opConfig.configDelete(CONFIG_PATH, p, true);
    opConfig.receiveConfigDeleteAck({ path: CONFIG_PATH }, p);
    assert.equal(p.pendingConfigDeleteAcks.has(CONFIG_PATH), false);
    assert.equal(p.configHashManager.getPathHash(CONFIG_PATH), null);
  }
  // Folder delete legacy path and pathless ACKs still remove snapshots.
  {
    const { p } = baseRuntime(t, []);
    p.folderSnapshotManager.setFolderMtime("old-dir", 5);
    await opFolder.folderDelete(new TFolder("old-dir"), p);
    opFolder.receiveFolderDeleteAck({ path: "old-dir" }, p);
    assert.equal(p.folderSnapshotManager.getMtime("old-dir"), null);
    p.folderSnapshotManager.setFolderMtime("gone", 9);
    await opFolder.folderDeleteByPath("gone", p);
    opFolder.receiveFolderDeleteAck({}, p);
    assert.equal(p.folderSnapshotManager.getMtime("gone"), null);
  }
});

// ---------------------------------------------------------------------------
// 5) Error ACKs carrying clientOpId: matching clears, stale keeps new state
// ---------------------------------------------------------------------------
function loadWebsocketManager() {
  const sourcePath = path.resolve(import.meta.dirname, "..", "src", "lib", "sync", "websocket_manager.ts");
  const source = fs.readFileSync(sourcePath, "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  const logs = [];
  const requireStub = id => {
    switch (id) {
      case "obsidian":
        return {
          ...moduleStubs.obsidian,
          moment: Object.assign(() => ({ format: () => "" }), { locale: () => "" }),
          Platform: { isDesktop: true, isMobile: false, isPhone: false, isTablet: false },
        };
      case "../utils/helpers":
        return { ...helpers, showSyncNotice: noop, dump: noop, dumpError: noop, safeStringify: v => JSON.stringify(v), conflictDirectory: () => ".obsidian/plugins/fast-note-sync/conflict-notes", conflictBackupStem: p => p, ensureConflictDirectory: async () => {}, addRandomParam: v => v };
      case "./operator_file":
        return opFile;
      case "./operator_note":
        return opNote;
      case "./operator_config":
        return opConfig;
      case "./operator_folder":
        return opFolder;
      case "./operator":
        return {
          cancelSync: noop, consumeQueuedManualSync: noop, handleSync: noop, receiveOperators: new Map(),
          startupSync: noop, startupFullSync: noop, startupInventorySync: noop, settleAllBatchSendSessionsOnClose: noop,
        };
      case "../pb/protobuf_mapper":
        return { enSendDTOToProtobuf: () => null, deReceivePacket: () => null };
      case "../utils/types":
        return { CLIENT_TYPE: "ObsidianPlugin" };
      case "./websocket_action":
        return moduleStubs["./websocket_action"] ?? {};
      case "./websocket_client":
        return { WebSocketClient: class { registerBinaryHandler() {} notifyActivity() {} notifyStatusChange() {} } };
      case "./sync_log_manager":
        return { SyncLogManager: { getInstance: () => ({ addLog: (...args) => logs.push(args), addOrUpdateLog: noop, logReceivedMessage: noop, logSentMessage: noop }) } };
      case "../../i18n/lang":
        return { $: key => key, logMessageLabel: text => text };
      default:
        return moduleStubs[id] ?? {};
    }
  };
  vm.runInNewContext(compiled, {
    require: requireStub,
    module,
    exports: module.exports,
    console,
    TextDecoder,
    TextEncoder,
    window: { setTimeout, clearTimeout },
    setTimeout,
    clearTimeout,
  }, { filename: sourcePath });
  return { WebSocketManager: module.exports.WebSocketManager, logs };
}

test("error ACK with matching opId clears pending/slot; stale opId leaves newer state intact", async t => {
  const { WebSocketManager } = loadWebsocketManager();

  // Note modify
  {
    const file = new TFile("err.md", "content", 10);
    const { p, retries } = baseRuntime(t, [file], { hashes: { "err.md": "base" } });
    await opNote.noteModify(file, p, false);
    const opId = p.sent.find(item => item.action === "NoteModify").data.clientOpId;
    const snapshot = p.syncState.pendingNoteSendSnapshots.get("err.md");
    const ws = new WebSocketManager(p);
    ws.handleStructuredMessage("NoteModify", { code: 500, vault: "v", data: { path: "err.md", clientOpId: "op-old-error" } });
    assert.equal(p.syncState.pendingNoteSendSnapshots.get("err.md"), snapshot, "stale error must keep snapshot");
    assert.equal(p.concurrencyLimiter.activeKeys.has("err.md"), true, "stale error must keep slot");
    assert.equal(retries.length, 0, "stale error must not schedule retry");
    ws.handleStructuredMessage("NoteModify", { code: 500, vault: "v", data: { path: "err.md", clientOpId: opId } });
    assert.equal(p.syncState.pendingNoteSendSnapshots.has("err.md"), false, "matching error must clear snapshot");
    assert.equal(p.concurrencyLimiter.activeKeys.has("err.md"), false, "matching error must release slot");
  }

  // File upload
  {
    const file = new TFile("err.bin", "abc", 10);
    const { p } = baseRuntime(t, [file], { hashes: { "err.bin": "base" } });
    assert.equal(await opFile.fileModify(file, p, false), true);
    const opId = p.sent.find(item => item.action === "FileUploadCheck").data.clientOpId;
    const snapshot = p.syncState.pendingFileSendSnapshots.get("err.bin");
    const ws = new WebSocketManager(p);
    ws.handleStructuredMessage("FileUploadCheck", { code: 403, vault: "v", data: { path: "err.bin", clientOpId: "op-old-file-error" } });
    assert.equal(p.syncState.pendingFileSendSnapshots.get("err.bin"), snapshot);
    assert.equal(p.concurrencyLimiter.activeKeys.has("err.bin"), true);
    ws.handleStructuredMessage("FileUploadCheck", { code: 403, vault: "v", data: { path: "err.bin", clientOpId: opId } });
    assert.equal(p.syncState.pendingFileSendSnapshots.has("err.bin"), false);
    assert.equal(p.concurrencyLimiter.activeKeys.has("err.bin"), false);
  }

  // Config modify + delete
  {
    const env = configRuntime(t);
    const { p } = env;
    serveConfig(env, "err-config");
    assert.equal(await opConfig.configModify(CONFIG_PATH, p, false, "err-config"), true);
    const opId = p.sent.find(item => item.action === "SettingModify").data.clientOpId;
    const pendingHash = p.pendingConfigModifies.get(CONFIG_PATH);
    const ws = new WebSocketManager(p);
    ws.handleStructuredMessage("SettingModifyAck", { code: 500, vault: "v", data: { path: CONFIG_PATH, clientOpId: "op-old-config-error" } });
    assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), true, "stale config error must keep slot");
    assert.equal(p.pendingConfigModifies.get(CONFIG_PATH), pendingHash);
    ws.handleStructuredMessage("SettingModifyAck", { code: 500, vault: "v", data: { path: CONFIG_PATH, clientOpId: opId } });
    assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), false, "matching config error must release slot");
  }
  {
    const env = configRuntime(t);
    const { p } = env;
    serveConfig(env, null);
    p.configHashManager.setFileHash(CONFIG_PATH, "remote", 100, 10);
    await opConfig.configDelete(CONFIG_PATH, p, true);
    const opId = p.sent.find(item => item.action === "SettingDelete").data.clientOpId;
    const ws = new WebSocketManager(p);
    ws.handleStructuredMessage("SettingDelete", { code: 500, vault: "v", data: { path: CONFIG_PATH, clientOpId: "op-old-del-error" } });
    assert.equal(p.pendingConfigDeleteAcks.has(CONFIG_PATH), true, "stale delete error must keep pending");
    assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), true, "stale delete error must keep slot");
    assert.equal(p.configHashManager.getPathHash(CONFIG_PATH), "remote");
    ws.handleStructuredMessage("SettingDelete", { code: 500, vault: "v", data: { path: CONFIG_PATH, clientOpId: opId } });
    assert.equal(p.pendingConfigDeleteAcks.has(CONFIG_PATH), false, "matching delete error must clear pending");
    assert.equal(p.concurrencyLimiter.activeKeys.has(CONFIG_PATH), false, "matching delete error must release slot");
  }

  // Folder delete
  {
    const { p } = baseRuntime(t, []);
    p.folderSnapshotManager.setFolderMtime("err-dir", 5);
    await opFolder.folderDelete(new TFolder("err-dir"), p);
    const opId = p.sent.find(item => item.action === "FolderDelete").data.clientOpId;
    const ws = new WebSocketManager(p);
    ws.handleStructuredMessage("FolderDelete", { code: 500, vault: "v", data: { path: "err-dir", clientOpId: "op-old-dir-error" } });
    assert.equal(opFolder.pendingFolderDeleteAffects(p, "err-dir"), true, "stale folder error must keep pending");
    assert.equal(p.folderSnapshotManager.getMtime("err-dir"), 5);
    ws.handleStructuredMessage("FolderDelete", { code: 500, vault: "v", data: { path: "err-dir", clientOpId: opId } });
    assert.equal(opFolder.pendingFolderDeleteAffects(p, "err-dir"), false, "matching folder error must clear pending");
  }
});

test("protobuf request and ACK messages round-trip clientOpId while keeping legacy empty defaults", async () => {
  const { proto } = await import("../src/pb/v1/sync.js");
  const requests = [
    ["NoteModifyOrCreateRequest", { vault: "v", path: "a.md", pathHash: "ph" }],
    ["NoteDeleteRequest", { vault: "v", path: "a.md", pathHash: "ph" }],
    ["NoteRenameRequest", { vault: "v", path: "b.md", pathHash: "phb", oldPath: "a.md", oldPathHash: "pha" }],
    ["FileUploadCheckRequest", { vault: "v", path: "a.bin", pathHash: "ph", contentHash: "ch", size: 4, ctime: 1, mtime: 2 }],
    ["FileDeleteRequest", { vault: "v", path: "a.bin", pathHash: "ph" }],
    ["FileRenameRequest", { vault: "v", path: "b.bin", pathHash: "phb", oldPath: "a.bin", oldPathHash: "pha" }],
    ["SettingModifyOrCreateRequest", { vault: "v", path: "s.json", pathHash: "ph", content: "{}", contentHash: "ch", ctime: 1, mtime: 2 }],
    ["SettingDeleteRequest", { vault: "v", path: "s.json", pathHash: "ph" }],
    ["FolderCreateRequest", { vault: "v", path: "dir", pathHash: "ph" }],
    ["FolderDeleteRequest", { vault: "v", path: "dir", pathHash: "ph" }],
    ["FolderRenameRequest", { vault: "v", path: "newdir", pathHash: "phn", oldPath: "olddir", oldPathHash: "pho" }],
  ];
  const acks = [
    ["NoteModifyAckMessage", { path: "a.md" }],
    ["NoteRenameAckMessage", { path: "b.md" }],
    ["NoteDeleteAckMessage", { path: "a.md" }],
    ["FileUploadAckMessage", { path: "a.bin" }],
    ["FileRenameAckMessage", { path: "b.bin" }],
    ["FileDeleteAckMessage", { path: "a.bin" }],
    ["SettingModifyAckMessage", { path: "s.json" }],
    ["SettingDeleteAckMessage", { path: "s.json" }],
    ["FolderModifyAckMessage", { path: "dir" }],
    ["FolderRenameAckMessage", { path: "newdir" }],
    ["FolderDeleteAckMessage", { path: "dir" }],
  ];
  for (const kind of [requests, acks]) {
    for (const [name, base] of kind) {
      const Type = proto.v1[name];
      assert.ok(Type, `missing proto type ${name}`);
      const op = `op-${name}`;
      const withOp = Type.toObject(Type.decode(Type.encode(Type.create({ ...base, clientOpId: op })).finish()), { defaults: true });
      assert.equal(withOp.clientOpId, op, `${name} must round-trip clientOpId`);
      const legacy = Type.toObject(Type.decode(Type.encode(Type.create(base)).finish()), { defaults: true });
      assert.equal(legacy.clientOpId, "", `${name} legacy payload decodes empty clientOpId`);
      assert.equal(JSON.stringify(legacy).includes("clientOpId"), true);
      assert.ok(legacy.path === base.path, `${name} legacy path preserved`);
    }
  }
});
