import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { makePlugin, op, TFile, TFolder } from "./simulation-fixture.mjs";

function send(p, paths, offline = true) {
  const list = (name, prefix) => p.settings.offlineDeleteSyncEnabled === offline && prefix === "del" ||
    !p.settings.offlineDeleteSyncEnabled && prefix === "missing" ? paths.map(path => ({ path: path + name })) : [];
  const batch = (key, suffix) => ({
    context: "round", [key.toLowerCase()]: [],
    ["del" + key]: list(suffix, "del"), ["missing" + key]: list(suffix, "missing"),
  });
  return op.handleRequestSend(p, "auto", batch("Notes", ".md"), batch("Files", ".bin"),
    batch("Configs", ".json"), batch("Folders", ""));
}

for (const window of [0, 2]) for (const offline of [false, true]) {
  test(`recheck restored paths per batch (window=${window}, offline=${offline})`, async t => {
    const files = [];
    const p = makePlugin(files, { configSyncEnabled: true, offlineDeleteSyncEnabled: offline });
    t.after(() => p.progressTracker.dispose());
    p.activeSyncContext = "round";
    p.pipelineWindowUp = window;
    p.syncUpChunkNum = 1;
    p.localStorageManager.pathToKey = () => null;
    let restoredConfig = false;
    p.app.vault.adapter.exists = async path => restoredConfig && path === "back.json";
    p.websocket = new EventEmitter();
    p.websocket.SendMessage = async (action, data) => {
      p.sent.push({ action, data });
      if (data.batchIndex === 0) {
        if (action === "NoteSync") files.push(new TFile("back.md"));
        if (action === "FileSync") files.push(new TFile("back.bin"));
        if (action === "FolderSync") files.push(new TFolder("back"));
        if (action === "SettingSync") restoredConfig = true;
      }
      p.websocket.emit(action + "BatchAck", data);
      return true;
    };
    await send(p, ["gone", "back"]);
    assert.equal(p.sent.length, 8);
    for (const { action, data } of p.sent) {
      const kind = action.slice(0, -4);
      const field = (offline ? "del" : "missing") + kind + "s";
      assert.equal(data[field]?.length ?? 0, data.batchIndex === 0 ? 1 : 0, action);
      const pending = p["pendingDelete" + (kind === "Setting" ? "Config" : kind) + "Paths"];
      assert.equal(pending.size, offline ? 1 : 0);
      if (offline) assert.match([...pending][0], /^gone/);
    }
  });
}

for (const reason of ["error", "cancel", "disk"]) {
  test(`no delete after ${reason} during the final presence check`, async t => {
    const p = makePlugin([], { offlineDeleteSyncEnabled: true });
    t.after(() => p.progressTracker.dispose());
    p.activeSyncContext = "round";
    p.app.vault.adapter.exists = async () => {
      if (reason === "error") throw new Error("unreadable");
      if (reason === "cancel") p.activeSyncContext = "other";
      return reason === "disk";
    };
    if (reason === "disk") await send(p, ["back"]);
    else await assert.rejects(send(p, ["back"]), /unreadable|superseded/);
    for (const { data } of p.sent) {
      assert.equal((data.delFiles ?? data.delFolders ?? data.delNotes)?.length, 0);
    }
    assert.equal(p.pendingDeleteNotePaths.size + p.pendingDeleteFilePaths.size + p.pendingDeleteFolderPaths.size, 0);
  });
}
