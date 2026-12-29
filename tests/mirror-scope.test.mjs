import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

class TFile {
  constructor(path) {
    this.path = path;
    this.extension = "md";
    this.stat = { mtime: 10, size: 1 };
  }
}
class TFolder {}
const modules = {
  obsidian: { TFile, TFolder, normalizePath: p => p },
  "./sync_log_manager": { SyncLogManager: { getInstance: () => ({ addLog() {} }) } },
};
function load(file) {
  const source = fs.readFileSync(new URL("../src/lib/" + file + ".ts", import.meta.url), "utf8");
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports, require: id => modules[id] ?? {} });
  return exports;
}
const helpers = modules["../utils/helpers"] = load("utils/helpers");
const { prepareMirror } = load("sync/mirror");

function fixture() {
  const file = new TFile("keep.md");
  const local = new Map([[file.path, file]]);
  const remote = new Map(["keep.md","private.md","outside.pdf","extra"].map(path => [path, {
    path, kind: path.endsWith(".md") ? "note" : path === "extra" ? "folder" : "file",
    revision: 1, size: 1, contentHash: helpers.hashContent("x"),
  }]));
  const p = {
    app: { vault: { configDir: ".obsidian", adapter: { exists: async path => local.has(path) },
      getFileByPath: path => local.get(path), getAllLoadedFiles: () => [...local.values()], read: async () => "x" } },
    settings: { vault: "test", syncEnabled: true },
    api: { mirrorInventory: async kind => [...remote.values()].filter(item => item.kind === kind),
      removeMirrorItem: async item => remote.delete(item.path) },
    syncState: { activeSyncContext: "ctx", conflictedPaths: new Set() },
    fileHashManager: { removeFileHash() {} },
  };
  const scanned = [{ path: file.path, contentHash: helpers.hashContent("x"), ...file.stat }];
  return { p, file, local, remote, plan: (direction = "push") => prepareMirror(p, "ctx", direction, scanned) };
}

for (const rule of ["keep.md", "^keep\\.md$"]) {
  test("whitelist " + rule + " never authorizes unrelated files or empty folders", async () => {
    const { p, remote, local, plan } = fixture();
    Object.assign(p.settings, { syncListMode: "whitelist", syncExcludeWhitelist: rule });
    local.set("secret.md", new TFile("secret.md"));
    for (const direction of ["push", "pull"]) {
      const mirror = await plan(direction);
      assert.deepEqual([...mirror.allowed], ["keep.md"]);
      assert.equal(mirror.changes.size, 0);
      await mirror.finish();
      assert.equal(remote.size, 4);
      assert.ok(local.has("secret.md"));
    }
  });
}

test("excluded descendants protect a remote parent while other extras are deleted", async () => {
  const { p, remote, plan } = fixture();
  p.settings.syncExcludeExtensions = "pdf";
  remote.set("extra/skip.pdf", { ...remote.get("outside.pdf"), path: "extra/skip.pdf" });
  const removed = await (await plan()).finish();
  assert.equal(removed.note, 1);
  assert.equal(removed.folder, 0);
  assert.ok(remote.has("extra"));
  assert.ok(remote.has("extra/skip.pdf"));
});

test("editing after scanning aborts before mirror cleanup or conflict resolution", async () => {
  for (const change of ["mtime","size","removed"]) {
    const { p, local, remote, file, plan } = fixture();
    p.syncState.conflictedPaths.add(file.path);
    if (change === "removed") local.delete(file.path);
    else file.stat[change]++;
    await assert.rejects(plan(), /changed after scan/);
    assert.equal(remote.size, 4);
    assert.ok(p.syncState.conflictedPaths.has(file.path));
  }
});

test("one-way pull preserves local case-only variant on case-insensitive FS", async () => {
  const localFile = new TFile("Note.md");
  const local = new Map([["Note.md", localFile]]);
  const disk = new Map([["note.md", localFile]]);
  const trashed = [];
  const remote = new Map([["note.md", {
    path: "note.md", kind: "note", revision: 2, size: 1, contentHash: helpers.hashContent("x"),
  }]]);
  const p = {
    app: {
      vault: {
        configDir: ".obsidian",
        adapter: {
          exists: async path => disk.has(path.toLowerCase()),
          trashLocal: async path => { trashed.push(path); disk.delete(path.toLowerCase()); local.delete(path); },
        },
        getFileByPath: path => local.get(path) ?? null,
        getAbstractFileByPath: path => local.get(path) ?? null,
        getAllLoadedFiles: () => [...local.values()],
        read: async () => "x",
      },
    },
    settings: { vault: "test", syncEnabled: true },
    api: {
      mirrorInventory: async kind => [...remote.values()].filter(item => item.kind === kind),
      removeMirrorItem: async () => undefined,
    },
    syncState: { activeSyncContext: "ctx", conflictedPaths: new Set(), pullChanges: new Set() },
    fileHashManager: { removeFileHash() {} },
  };
  const scanned = [{ path: "Note.md", contentHash: helpers.hashContent("x"), ...localFile.stat }];
  const mirror = await prepareMirror(p, "ctx", "pull", scanned);
  assert.ok(mirror.deferred.has("note.md"));
  assert.ok(mirror.deferred.has("Note.md"));
  await mirror.finish();
  assert.deepEqual(trashed, []);
  assert.ok(disk.has("note.md"));
});
