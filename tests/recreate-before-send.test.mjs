import assert from "node:assert/strict";
import { createTsLoader } from "./helpers/load_ts.mjs";

const { dispatchSyncRequests } = createTsLoader({
  mocks: id => id.endsWith("/helpers") ? {dump() {}} : {},
}).load("src/lib/sync/batch_sender.ts");

const live = new Set();
const seen = [];
const plugin = {
  settings: {syncEnabled: true, offlineDeleteSyncEnabled: true, vault: "v"},
  syncState: {syncUpChunkNum: 50, pipelineWindowUp: 0, activeSyncContext: "c"},
  pendingDeleteNotePaths: new Set(), pendingDeleteFilePaths: new Set(), pendingDeleteFolderPaths: new Set(),
  localStorageManager: {savePending() {}}, folderSnapshotManager: {setFolderMtimes() {}},
  app: {vault: {getAbstractFileByPath: path => live.has(path) ? {path} : null}},
  websocket: {async SendMessage(action, data, before, after) {
    if (before?.()) return;
    // Simulate a queued WebSocket send resuming after another file appeared.
    live.add("back.md");
    if (before?.()) return;
    seen.push([action, structuredClone(data)]);
    after?.();
  }},
};
const candidate = path => ({path, pathHash: "h"});
live.add("photo.png");
live.add("folder");
await dispatchSyncRequests(plugin, {}, "note",
  {context:"c", notes:[], delNotes:[candidate("back.md"),candidate("gone.md")], missingNotes:[]},
  {context:"c", files:[], delFiles:[], missingFiles:[candidate("photo.png")]}, {},
  {context:"c", folders:[], delFolders:[candidate("folder")], missingFolders:[]});
const batch = Object.fromEntries(seen);
assert.deepEqual(batch.NoteSync.delNotes, [candidate("gone.md")]);
assert.equal(batch.FileSync.missingFiles?.length ?? 0, 0);
assert.equal(batch.FolderSync.delFolders.length, 0);
assert.deepEqual([...plugin.pendingDeleteNotePaths], ["gone.md"]);
assert.equal(plugin.pendingDeleteFolderPaths.size, 0);
