import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");
const sourcePath = path.join(root, "src", "lib", "settings", "vault_name.ts");
const source = fs.readFileSync(sourcePath, "utf8");
const transpiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;

const module = { exports: {} };

vm.runInNewContext(
  transpiled,
  {
    module,
    exports: module.exports,
    require: (id) => {
      throw new Error(`Unexpected import: ${id}`);
    },
  },
  { filename: sourcePath },
);

const { updateVaultName } = module.exports;
assert.equal(typeof updateVaultName, "function");

let clearCount = 0;
let saveCount = 0;
const plugin = {
  settings: { vault: "Original" },
  wsSettingChange: false,
  localStorageManager: {
    clearSyncTime() {
      clearCount += 1;
    },
  },
  async saveAndReloadServices() {
    saveCount += 1;
  },
};

await updateVaultName(plugin, "New Vault");

assert.equal(plugin.settings.vault, "New Vault");
assert.equal(plugin.wsSettingChange, true);
assert.equal(clearCount, 1);
assert.equal(saveCount, 1);

// Test that calling it with the same value does not trigger reload/clear
await updateVaultName(plugin, "New Vault");

assert.equal(clearCount, 1);
assert.equal(saveCount, 1);
// Destination changes through account, host and clipboard use the same reset.
{
  const events = [];
  const meta = { lastSyncSuccessTime: 100 };
  const switched = {
    ...plugin,
    syncState: { conflictedPaths: new Set(["old.md"]), newConflictedPathsThisRound: new Set(["old.md"]) },
    websocket: { unRegister: () => events.push("disconnect") },
    eventManager: { clearPendingEvents: () => events.push("events") },
    configManager: { clearPendingChanges: () => events.push("pending-config") },
    fileHashManager: { clearAll: () => events.push("files") },
    configHashManager: { clearAll: () => events.push("configs") },
    folderSnapshotManager: { clearAll: () => events.push("folders") },
    localStorageManager: {
      getMetadata: key => meta[key],
      setMetadata: (key, value) => meta[key] = value,
      clearSyncTime: () => events.push("timestamps"),
      clearPending: field => events.push(field),
    },
    pendingDeleteNotePaths: new Set(["old.md"]),
    pendingUploadHashes: new Map([["old.bin", "hash"]]),
  };
  module.exports.resetRemoteSyncState(switched);
  assert.equal(switched.syncState.conflictedPaths.size, 0);
  assert.equal(switched.syncState.newConflictedPathsThisRound.size, 0);
  assert.equal(meta.lastSyncSuccessTime, 0);
  assert.ok(meta.conflictScopeTime > 0);
  assert.equal(switched.pendingDeleteNotePaths.size, 0);
  assert.equal(switched.pendingUploadHashes.size, 0);
  assert.deepEqual(events, ["disconnect", "events", "pending-config", "files", "configs", "folders", "timestamps",
    "pendingNoteModifies", "pendingUploadHashes", "pendingConfigModifies", "pendingDownloadCommits"]);
  const before = meta.conflictScopeTime;
  module.exports.resetRemoteSyncState(switched);
  assert.ok(meta.conflictScopeTime > before);
}
