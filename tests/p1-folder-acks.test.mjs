import test from "node:test";
import assert from "node:assert/strict";
import {moduleStubs, loadModule, makePlugin, noop, TFolder} from "./simulation-fixture.mjs";

const folder = loadModule("src/lib/sync/operator_folder.ts", id => moduleStubs[id] ?? {}, {});

test("folder snapshots survive until FolderDeleteAck / FolderRenameAck", async () => {
  const p = makePlugin([], { syncEnabled: true });
  p.settings.readonlySyncEnabled = false;
  p.lockManager.withLock = async (_key, fn) => fn();
  p.folderSnapshotManager.setFolderMtime("old-dir", 5);
  await folder.folderDelete(new TFolder("old-dir"), p);
  assert.equal(p.folderSnapshotManager.getMtime("old-dir"), 5, "delete ACK must arrive before dropping the snapshot");
  folder.receiveFolderDeleteAck({ path: "old-dir" }, p);
  assert.equal(p.folderSnapshotManager.getMtime("old-dir"), null);

  p.folderSnapshotManager.setFolderMtime("from", 7);
  await folder.folderRename(new TFolder("to"), "from", p);
  assert.equal(p.folderSnapshotManager.getMtime("from"), 7, "rename ACK must arrive before dropping the old snapshot");
  folder.receiveFolderRenameAck({ path: "to" }, p);
  assert.equal(p.folderSnapshotManager.getMtime("from"), null);
  assert.equal(p.folderSnapshotManager.getMtime("to"), Number.MAX_SAFE_INTEGER);

  // Pathless legacy ACKs retire the oldest pending delete without touching unrelated snapshots.
  p.folderSnapshotManager.setFolderMtime("gone", 9);
  await folder.folderDeleteByPath("gone", p);
  assert.equal(folder.pendingFolderDeleteAffects(p, "gone"), true);
  folder.clearPendingFolderDeletePath(p, "gone");
  assert.equal(folder.pendingFolderDeleteAffects(p, "gone"), false, "explicit error/rejection must clear pending marker");
  await folder.folderDeleteByPath("gone", p);
  folder.receiveFolderDeleteAck({}, p);
  assert.equal(p.folderSnapshotManager.getMtime("gone"), null);
});
