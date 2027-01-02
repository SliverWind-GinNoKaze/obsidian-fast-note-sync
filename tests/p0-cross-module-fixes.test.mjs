import assert from "node:assert/strict";
import { test } from "node:test";
import { helpers, loadModule, makePlugin, moduleStubs, noop, op, TFile, TFolder } from "./simulation-fixture.mjs";

const { ConcurrencyLimiter } = loadModule("src/lib/sync/concurrency_limiter.ts", id => moduleStubs[id] ?? {});
const { SmartSync } = loadModule("src/lib/sync/smart_sync.ts", id => moduleStubs[id] ?? {});
const { FileHashManager } = loadModule("src/lib/storage/file_hash_manager.ts", id => moduleStubs[id] ?? {});
const { EventManager } = loadModule("src/lib/utils/events_manager.ts", id => ({
  ...moduleStubs[id],
  ...(id === "./helpers" ? helpers : {}),
}));
const { prepareMirror } = loadModule("src/lib/sync/mirror.ts", id => moduleStubs[id] ?? {});
const opNote = loadModule("src/lib/sync/operator_note.ts", id => moduleStubs[id] ?? {});
const opFile = loadModule("src/lib/sync/operator_file.ts", id => moduleStubs[id] ?? {});
const conflictRes = loadModule("src/lib/ui/conflict_resolution.ts", id => ({
  ...moduleStubs[id],
  ...(id === "../sync/operator_note" ? opNote : {}),
}));

function attachHashManager(p) {
  p.fileHashManager = new FileHashManager(p);
  p.fileHashManager.isReady = () => true;
  p.fileHashManager.flush = noop;
  return p.fileHashManager;
}

test("P0-1: handleSync releases ConcurrencyLimiter slots when clearing live pending rename/delete ACK tables", async t => {
  const p = makePlugin([], {
    syncEnabled: true,
    configSyncEnabled: true,
    concurrencyControlEnabled: true,
    maxConcurrentUploads: 1,
  });
  t.after(() => p.progressTracker.dispose());
  p.concurrencyLimiter = new ConcurrencyLimiter(p);
  p.websocket.ws = { readyState: 1, bufferedAmount: 0 };
  p.websocket.isConnected = () => true;
  p.websocket.isAuth = true;

  assert.equal(await p.concurrencyLimiter.waitForSlot("renamed.md", false, 0, "note"), true);
  p.pendingNoteRenames.set("renamed.md", { oldPath: "old.md", newPath: "renamed.md", acknowledge: noop });
  assert.equal(p.concurrencyLimiter.activeKeys.size, 1);

  await op.handleSync(p, true);
  assert.equal(p.pendingNoteRenames.size, 0);
  assert.equal(p.concurrencyLimiter.activeKeys.size, 0, "slot held by cleared rename must be released");

  // Also test pendingConfigDeleteAcks slot release
  assert.equal(await p.concurrencyLimiter.waitForSlot(".obsidian/app.json"), true);
  p.pendingConfigDeleteAcks.add(".obsidian/app.json");
  p.syncState.activeSyncContext = null;
  p.isSyncing = false;
  await op.handleSync(p, true);
  assert.equal(p.pendingConfigDeleteAcks.size, 0);
  assert.equal(p.concurrencyLimiter.activeKeys.size, 0, "slot held by cleared config delete ACK must be released");
});

test("P0-2: handleSync catch clears pending snapshots, push sets, delete sets, and SmartSync round", async t => {
  const files = [new TFile("a.md", "hello", 10)];
  const p = makePlugin(files, { syncEnabled: true, configSyncEnabled: true, smartSync: true });
  p.registerEvent = p.registerInterval = p.app.vault.on = noop;
  const smart = p.smartSync = new SmartSync(p, noop);
  smart.start();
  t.after(() => {
    smart.stop();
    p.progressTracker.dispose();
  });

  p.websocket.ws = { readyState: 1, bufferedAmount: 0 };
  p.websocket.isConnected = () => true;
  p.websocket.isAuth = true;
  p.websocket.SendMessage = async action => {
    if (action === "NoteSync") {
      // Simulate mid-round in-flight upload snapshot + delete tracking.
      // Round-owned snapshots carry the active sync context; context-less
      // snapshots belong to live in-flight uploads and must survive cleanup.
      const ctx = p.syncState.activeSyncContext;
      p.syncState.pendingNoteSendSnapshots.set("a.md", { hash: "h1", mtime: 10, size: 5, context: ctx });
      p.syncState.pendingFileSendSnapshots.set("b.png", { hash: "h2", mtime: 10, size: 5, context: ctx });
      p.syncState.pendingNoteSendSnapshots.set("live.md", { hash: "hl", mtime: 10, size: 5 });
      p.syncState.pendingFileSendSnapshots.set("live.bin", { hash: "hf", mtime: 10, size: 5 });
      p.syncState.pendingNotePushPaths.set("a.md", undefined);
      p.syncState.pendingFilePushPaths.set("b.png", undefined);
      p.pendingDeleteNotePaths.add("old.md");
      throw new Error("Simulated batch send failure");
    }
    return true;
  };

  await op.handleSync(p, true);
  assert.equal(p.isSyncing, false);
  assert.equal(p.syncState.activeSyncContext, null);
  assert.equal(p.syncState.pendingNoteSendSnapshots.has("a.md"), false);
  assert.equal(p.syncState.pendingFileSendSnapshots.has("b.png"), false);
  assert.equal(p.syncState.pendingNoteSendSnapshots.has("live.md"), true);
  assert.equal(p.syncState.pendingFileSendSnapshots.has("live.bin"), true);
  assert.equal(p.syncState.pendingNotePushPaths.size, 0);
  assert.equal(p.syncState.pendingFilePushPaths.size, 0);
  assert.equal(p.pendingDeleteNotePaths.size, 0);
  assert.equal(smart.round, undefined, "SmartSync round must be aborted on handleSync catch");
});

test("P0-3: receiveNoteSyncDelete and receiveNoteSyncRename persist loadable conflict snapshots", async t => {
  const files = [
    new TFile("del.md", "local unsynced delete content", 20),
    new TFile("src.md", "incoming renamed content", 25),
    new TFile("dst.md", "local unsynced target content", 30),
  ];
  const disk = new Map();
  const p = makePlugin(files, { syncEnabled: true });
  t.after(() => p.progressTracker.dispose());
  attachHashManager(p);
  p.app.vault.adapter = {
    exists: async path => disk.has(path),
    read: async path => disk.get(path),
    write: async (path, content) => { disk.set(path, content); },
    mkdir: async () => {},
  };
  p.fileHashManager.setFileHash("del.md", helpers.hashContent("old server"), 10, 10);
  p.fileHashManager.setFileHash("src.md", helpers.hashContent("incoming renamed content"), 25, 24);
  p.fileHashManager.setFileHash("dst.md", helpers.hashContent("old target"), 10, 10);
  p.lockManager = {
    withLock: async (_path, fn) => fn(),
    withRenameLocks: async (_a, _b, fn) => fn(),
  };

  // 1) Delete conflict writes empty remote snapshot + valid hash
  await opNote.receiveNoteSyncDelete({ path: "del.md", pathHash: helpers.hashContent("del.md"), mtime: 50, clientName: " Tablet " }, p);
  assert.equal(p.syncState.conflictedPaths.has("del.md"), true);
  const delConflict = await conflictRes.loadConflictData(p, "del.md");
  assert.ok(delConflict, "delete conflict must be loadable by ConflictResolveModal");
  assert.equal(delConflict.remoteClientName, "Tablet");
  assert.equal(delConflict.localContent, "local unsynced delete content");
  assert.equal(delConflict.serverContent, "");
  assert.equal(delConflict.serverHash, await helpers.hashContentAsync(""));

  // 2) Rename conflict writes incoming source content snapshot + valid hash
  await opNote.receiveNoteSyncRename({ oldPath: "src.md", path: "dst.md", mtime: 60 }, p);
  assert.equal(p.syncState.conflictedPaths.has("dst.md"), true);
  const renConflict = await conflictRes.loadConflictData(p, "dst.md");
  assert.ok(renConflict, "rename conflict must be loadable by ConflictResolveModal");
  assert.equal(renConflict.localContent, "local unsynced target content");
  assert.equal(renConflict.remoteClientName, undefined);
  assert.equal(renConflict.serverContent, "incoming renamed content");
  assert.equal(renConflict.serverHash, await helpers.hashContentAsync("incoming renamed content"));
});

test("P0-4: Cloud preview deletes never trigger authRetry, never re-insert syncHashMap on late ACK, and never enter delFiles/missingFiles", async t => {
  const restrictedStub = moduleStubs["../storage/file_cloud_preview"].FileCloudPreview;
  const origIsRestricted = restrictedStub.isRestrictedType;
  restrictedStub.isRestrictedType = ext => ext.toLowerCase() === ".png";
  t.after(() => { restrictedStub.isRestrictedType = origIsRestricted; });

  const p = makePlugin([], {
    syncEnabled: true,
    cloudPreviewEnabled: true,
    cloudPreviewTypeRestricted: true,
    cloudPreviewAutoDeleteLocal: true,
    offlineDeleteSyncEnabled: true,
  });
  t.after(() => p.progressTracker.dispose());
  attachHashManager(p);

  // Part A: watchDelete while disconnected + ignored/lastSyncPathDeleted must NOT queue authRetry
  p.websocket.isAuth = false;
  p.isIgnoredFile = path => p.ignoredFiles.has(path);
  const ev = new EventManager(p);
  t.after(() => ev.stop());
  const img = new TFile("pic.png", "binary", 10);
  p.ignoredFiles.add("pic.png");
  p.lastSyncPathDeleted.add("pic.png");
  ev.watchDelete(img);
  assert.equal(ev.authRetryTimers.size, 0, "ignored internal delete must not queue authRetry while disconnected");

  // Part B: late FileUploadAck after cloud-preview auto-delete must NOT re-insert into fileHashManager
  p.syncState.pendingFileSendSnapshots.set("pic.png", { hash: "h-img", mtime: 10, size: 6 });
  p.pendingUploadHashes.set("pic.png", "h-img");
  opFile.receiveFileUploadAck({ path: "pic.png" }, p);
  assert.equal(p.fileHashManager.getPathHash("pic.png"), null, "late ACK for auto-deleted cloud preview file must not re-insert into syncHashMap");

  // Part C: handleSync delFiles/missingFiles must skip restricted cloud-preview types (.png) while keeping non-restricted (.zip)
  p.websocket.ws = { readyState: 1, bufferedAmount: 0 };
  p.websocket.isConnected = () => true;
  p.websocket.isAuth = true;
  p.fileHashManager.setFileHash("pic.png", "h-img", 10, 6);
  p.fileHashManager.setFileHash("archive.zip", "h-zip", 10, 6);

  await op.handleSync(p, true);
  const fileSync = p.sent.find(m => m.action === "FileSync")?.data;
  assert.ok(fileSync, "FileSync should still run for non-restricted types");
  assert.deepEqual(Array.from(fileSync.delFiles ?? [], x => x.path), ["archive.zip"], "delFiles must exclude restricted cloud preview .png");
});

test("P0-5: EventManager clears stale deferDelete on remote create and skips replaying delete if file exists; handleSync discards stale authRetries", async t => {
  const files = [];
  const p = makePlugin(files, { syncEnabled: true, offlineDeleteSyncEnabled: true });
  t.after(() => p.progressTracker.dispose());
  p.websocket.isAuth = true;
  p.isIgnoredFile = path => p.ignoredFiles.has(path);
  const ev = new EventManager(p);
  t.after(() => ev.stop());

  // 1) Delete during isSyncing is cleared when remote sync recreates file (isIgnoredFile=true)
  p.isSyncing = true;
  const f = new TFile("note.md", "v1", 10);
  ev.watchDelete(f);
  assert.equal(ev.deferredVaultEvents.has("note.md"), true);

  files.push(new TFile("note.md", "v2-remote", 20));
  p.ignoredFiles.add("note.md");
  ev.watchModify(files[0]);
  assert.equal(ev.deferredVaultEvents.has("note.md"), false, "ignored remote create/modify must cancel stale deferDelete");

  // 2) Even if deferDelete survived, flush skips when path exists locally
  p.ignoredFiles.delete("note.md");
  ev.watchDelete(f);
  assert.equal(ev.deferredVaultEvents.has("note.md"), true);
  p.isSyncing = false;
  let deleteCalled = false;
  ev.watchDelete = () => { deleteCalled = true; };
  ev.flushDeferredVaultEvents();
  assert.equal(deleteCalled, false, "deferred delete must abort when file exists in vault at flush time");

  // 3) discardAuthRetriesForSync clears queued offline auth retries instead of deferring them post-sync
  const ev2 = new EventManager(p);
  t.after(() => ev2.stop());
  p.websocket.isAuth = false;
  ev2.watchRename(new TFile("b.md", "x", 10), "a.md");
  assert.equal(ev2.authRetryTimers.size, 1);
  ev2.discardAuthRetriesForSync();
  assert.equal(ev2.authRetryTimers.size, 0);
  assert.equal(ev2.pendingRenameOrigin.size, 0);
});

test("P0-6: One-Way Pull mirror.finish() shields local trashLocal with ignoredFiles/lastSyncPathDeleted and removes trashed folders from folderSnapshotManager", async t => {
  const extraFile = new TFile("extra.md", "local only", 10);
  const extraFolder = new TFolder("empty-dir");
  const files = [extraFile, extraFolder];
  const existsSet = new Set(["extra.md", "empty-dir"]);
  const p = makePlugin(files, { syncEnabled: true });
  t.after(() => p.progressTracker.dispose());
  attachHashManager(p);
  p.syncState.activeSyncContext = "mirror-ctx";
  p.syncState.direction = "pull";
  p.folderSnapshotManager.setFolderMtime("empty-dir", 10);
  p.fileHashManager.setFileHash("extra.md", helpers.hashContent("local only"), 10, 10);

  const ignoredDuringTrash = [];
  const deletedFlagDuringTrash = [];
  p.addIgnoredFile = path => p.ignoredFiles.add(path);
  p.removeIgnoredFile = path => p.ignoredFiles.delete(path);
  p.app.vault.adapter = {
    exists: async path => existsSet.has(path),
    list: async () => ({ files: [], folders: [] }),
    trashLocal: async path => {
      ignoredDuringTrash.push([path, p.ignoredFiles.has(path)]);
      deletedFlagDuringTrash.push([path, p.lastSyncPathDeleted.has(path)]);
      existsSet.delete(path);
    },
  };
  p.api = {
    mirrorInventory: async () => [],
    removeMirrorItem: async () => {},
  };

  const scanned = [
    { path: "extra.md", contentHash: helpers.hashContent("local only"), mtime: 10, ctime: 1, size: 10 },
    { path: "empty-dir", pathHash: helpers.hashContent("empty-dir") },
  ];
  const mirror = await prepareMirror(p, "mirror-ctx", "pull", scanned);
  const removed = await mirror.finish();

  assert.equal(removed.note, 1);
  assert.equal(removed.folder, 1);
  assert.deepEqual(ignoredDuringTrash, [["extra.md", true], ["empty-dir", true]], "trashLocal must run under ignoredFiles");
  assert.deepEqual(deletedFlagDuringTrash, [["extra.md", true], ["empty-dir", true]], "trashLocal must run under lastSyncPathDeleted");
  assert.equal(p.fileHashManager.getPathHash("extra.md"), null);
  assert.equal(p.folderSnapshotManager.getMtime("empty-dir"), null, "trashed folder must be removed from folderSnapshotManager");
});

test("P0-3 follow-up: conflict snapshot write failure never leaves an orphan conflicted path", async t => {
  const file = new TFile("del.md", "local unsaved content", 20);
  const p = makePlugin([file], { syncEnabled: true });
  t.after(() => p.progressTracker.dispose());
  attachHashManager(p);
  const retried = [];
  p.smartSync = { retryTransfer: (path, config) => retried.push([path, !!config]), holdRepair: () => false };
  p.app.vault.adapter = {
    exists: async () => false,
    read: async () => "local unsaved content",
    write: async () => { throw new Error("disk full"); },
    mkdir: async () => {},
  };
  p.fileHashManager.setFileHash("del.md", helpers.hashContent("old server"), 10, 10);
  p.lockManager = { withLock: async (_path, fn) => fn() };
  p.fileSyncTasks = { failed: 0 };
  await opNote.receiveNoteSyncDelete({ path: "del.md", mtime: 50 }, p);
  assert.equal(p.syncState.conflictedPaths.has("del.md"), false, "must not lock note without durable backup");
  assert.ok(p.app.vault.getFileByPath("del.md"), "local file must remain untouched");
  assert.ok(retried.some(([path]) => path === "del.md"), "failed conflict backup must retry");
});
