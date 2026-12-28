// Regression tests for external document isolation (including hash cache self-healing),
// non-empty unreadable file detection, and conflict-data status flags.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const noop = () => {};

function normalizePath(p) {
  return String(p || "").replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
}

function transpile(relPath) {
  const src = readFileSync(new URL("../src/" + relPath, import.meta.url), "utf8");
  return ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: relPath,
  }).outputText;
}

function loadTs(relPath, requireStub, extraGlobals = {}) {
  const module = { exports: {} };
  runInNewContext(
    transpile(relPath),
    {
      module,
      exports: module.exports,
      require: requireStub,
      console,
      Number,
      String,
      Boolean,
      Object,
      Array,
      JSON,
      Date,
      Map,
      Set,
      RegExp,
      Promise,
      Uint8Array,
      ArrayBuffer,
      TextEncoder,
      TextDecoder,
      Math,
      Error,
      window: { setTimeout, clearTimeout },
      setTimeout,
      clearTimeout,
      ...extraGlobals,
    },
    { filename: relPath },
  );
  return module.exports;
}

class FakeTFile {
  constructor(path, size = 0, mtime = 1000) {
    this.path = path;
    this.stat = { size, mtime, ctime: mtime };
    const dot = path.lastIndexOf(".");
    this.extension = dot >= 0 ? path.slice(dot + 1) : "";
  }
}

class FakeTFolder {
  constructor(path) {
    this.path = path;
  }
}

const realHelpers = loadTs("lib/utils/helpers.ts", (id) => {
  switch (id) {
    case "obsidian":
      return {
        normalizePath,
        Notice: class {},
        TFile: FakeTFile,
        TFolder: FakeTFolder,
        Platform: { isMobile: false, isDesktop: true, isWin: false, isAndroidApp: false },
        setIcon: noop,
        moment: Object.assign(() => ({ format: () => "2026-12-27 00:00:00" }), { locale: () => "en" }),
      };
    case "../../i18n/lang":
      return {
        $: (k, params) => (params?.size ? `${k}(${params.size})` : k),
      };
    case "../sync/sync_log_manager":
      return { SyncLogManager: { getInstance: () => ({ addLog: noop, getLogs: () => [] }) } };
    case "../helpers_obsidian_bypass":
      return {
        nativeFetch: async () => ({}),
        vaultDelete: async () => {},
        adapterRemove: async () => {},
        dump: noop,
        dumpError: noop,
        setLogEnabled: noop,
        logLevel: () => 0,
      };
    default:
      throw new Error(`Unexpected require in helpers.ts: ${id}`);
  }
});

const fileHashMod = loadTs("lib/storage/file_hash_manager.ts", (id) => {
  switch (id) {
    case "obsidian":
      return { Platform: { isAndroidApp: false, isMobile: false } };
    case "../utils/helpers":
      return {
        ...realHelpers,
        debounce: (fn) => Object.assign((...args) => fn(...args), { cancel: noop }),
        LocalStateFileMirror: class {
          async read() { return null; }
          async write() {}
          scheduleWrite() {}
          async flush() {}
          async remove() {}
        },
      };
    default:
      throw new Error(`Unexpected require in file_hash_manager.ts: ${id}`);
  }
});

const localStorageMod = loadTs("lib/storage/local_storage_manager.ts", (id) => {
  switch (id) {
    case "obsidian":
      return { normalizePath };
    case "../utils/helpers":
      return realHelpers;
    case "../sync/operator_config":
      return {
        configModify: async () => {},
        configDelete: async () => {},
      };
    case "../sync/config_conflict_manager":
      return {
        markConfigConflict: noop,
      };
    default:
      throw new Error(`Unexpected require in local_storage_manager.ts: ${id}`);
  }
});

const conflictResMod = loadTs("lib/ui/conflict_resolution.ts", (id) => {
  switch (id) {
    case "obsidian":
      return { normalizePath, TFile: FakeTFile };
    case "../utils/helpers":
      return realHelpers;
    case "../sync/sync_log_manager":
      return { SyncLogManager: { getInstance: () => ({ addLog: noop, getLogs: () => [] }) } };
    case "../sync/operator_note":
      return {
        scheduleNoteAckWatchdog: noop,
        noteDeleteByPath: async () => {},
        clearRenameConflictSource: noop,
        clearRenameConflictSourceByNewPath: noop,
        clearPendingNoteDeleteAck: noop,
        resolveConflictCommitAction: () => "modify",
      };
    default:
      throw new Error(`Unexpected require in conflict_resolution.ts: ${id}`);
  }
});

test("isExternalDocumentPath blocks external URIs/drives/traversals and allows normal vault paths", () => {
  const externalCases = [
    "file:C:/Users/luren/.dsh/AGENTS.md",
    "FILE:C:\\Users\\luren\\.dsh\\AGENTS.md",
    "file:///etc/hosts",
    "file:/home/user/doc.md",
    "C:/Users/luren/doc.md",
    "D:\\vault\\outside.md",
    "/home/user/outside.md",
    "//server/share/doc.md",
    "obsidian://open?vault=demo",
    "../outside.md",
    "notes/../../outside.md",
    "",
    "   ",
    "bad\0name.md",
  ];
  for (const p of externalCases) {
    assert.equal(realHelpers.isExternalDocumentPath(p), true, `expected external: ${JSON.stringify(p)}`);
  }

  const vaultCases = [
    "AGENTS.md",
    "Notes/Daily/2026-12-27.md",
    "Notes/a..b.md",
    ".obsidian/app.json",
    "中文目录/文档.md",
    "Notes/Note:Draft.md",
  ];
  for (const p of vaultCases) {
    assert.equal(realHelpers.isExternalDocumentPath(p), false, `expected vault path: ${JSON.stringify(p)}`);
  }
});

test("external documents stay excluded even under wildcard whitelist", () => {
  const plugin = {
    manifest: { id: "fast-note-sync" },
    app: { vault: { configDir: ".obsidian" } },
    settings: {
      syncListMode: "whitelist",
      syncExcludeWhitelist: "Notes/*\nfile:*",
      syncExcludeFolders: "",
      syncExcludeExtensions: "",
    },
  };
  const external = "file:C:/Users/luren/.dsh/AGENTS.md";
  assert.equal(realHelpers.isPathExcluded(external, plugin), true);
  assert.equal(realHelpers.isFolderSyncPathExcluded(external, plugin), true);
  assert.equal(realHelpers.configIsPathExcluded(external, plugin), true);
  assert.equal(realHelpers.isPathExcluded("Notes/OK.md", plugin), false);
});

test("FileHashManager never caches external paths and prunes contaminated persisted entries", () => {
  const store = new Map();
  const app = {
    vault: {
      configDir: ".obsidian",
      getFiles: () => [],
      adapter: { exists: async () => false, read: async () => "", write: async () => {} },
    },
    loadLocalStorage: (k) => store.get(k) ?? null,
    saveLocalStorage: (k, v) => {
      if (v === null) store.delete(k);
      else store.set(k, v);
    },
  };
  const plugin = { app, manifest: { id: "fast-note-sync" }, settings: {} };
  const fhm = new fileHashMod.FileHashManager(plugin);
  const external = "file:C:/Users/luren/.dsh/AGENTS.md";

  fhm.setFileHash(external, "abc", 1000, 128);
  fhm.setLocalHashCache(external, "abc", 1000, 128);
  fhm.setFileHashes([[external, "abc"], ["Notes/Valid.md", "h1"]], () => ({ mtime: 2000, size: 10 }));

  assert.equal(fhm.getPathHash(external), null);
  assert.equal(fhm.getValidHashEntry(external, 1000, 128), null);
  assert.equal(fhm.getAllPaths().includes(external), false);
  assert.equal(fhm.getValidHash("Notes/Valid.md", 2000, 10), "h1");

  // Simulate contaminated persisted legacy maps and verify pruning on parse
  const contaminatedSync = JSON.stringify({
    [external]: "bad-hash",
    "Notes/Keep.md": "good-hash",
  });
  assert.equal(fhm.parseAndLoadSync(contaminatedSync), true);
  assert.equal(fhm.getPathHash(external), null);
  assert.equal(fhm.getPathHash("Notes/Keep.md"), "good-hash");
  assert.deepEqual(fhm.getAllPaths(), ["Notes/Keep.md"]);

  const contaminatedHash = JSON.stringify({
    [external]: { hash: "bad-hash", mtime: 1000, size: 10 },
    "Notes/Keep.md": { hash: "good-hash", mtime: 2000, size: 20 },
  });
  const parsedHash = fhm.parseHashMapData(contaminatedHash);
  assert.ok(parsedHash);
  assert.equal(parsedHash.map.has(external), false);
  assert.equal(parsedHash.map.has("Notes/Keep.md"), true);
  assert.equal(parsedHash.needsSave, true);
});

test("LocalStorageManager strips external paths from persisted conflicted paths", () => {
  const store = new Map();
  const external = "file:C:/Users/luren/.dsh/AGENTS.md";
  store.set("fns-conflicted-paths", JSON.stringify([external, "Notes/A.md"]));
  const plugin = {
    app: {
      loadLocalStorage: (k) => store.get(k) ?? null,
      saveLocalStorage: (k, v) => {
        if (v === null) store.delete(k);
        else store.set(k, v);
      },
    },
    settings: {},
  };
  const lsm = new localStorageMod.LocalStorageManager(plugin);
  const loaded = lsm.getConflictedPaths();
  assert.deepEqual(Array.from(loaded), ["Notes/A.md"]);
  assert.deepEqual(JSON.parse(store.get("fns-conflicted-paths")), ["Notes/A.md"]);

  lsm.setConflictedPaths(new Set([external, "Notes/B.md"]));
  assert.deepEqual(JSON.parse(store.get("fns-conflicted-paths")), ["Notes/B.md"]);
});

test("readVaultNoteText guards non-empty unreadable files while permitting empty & BOM-only files", async () => {
  const makeApp = ({ read, liveSize, readBinary }) => ({
    vault: {
      read,
      readBinary,
      adapter: {
        stat: async () => (liveSize === undefined ? null : { size: liveSize, mtime: 1000, ctime: 1000 }),
      },
    },
  });

  // 1. Normal non-empty file succeeds
  const normal = new FakeTFile("Notes/Normal.md", 12);
  assert.equal(await realHelpers.readVaultNoteText(makeApp({ read: async () => "hello world!" }), normal), "hello world!");

  // 2. Genuine 0-byte empty file succeeds
  const empty = new FakeTFile("Notes/Empty.md", 0);
  assert.equal(await realHelpers.readVaultNoteText(makeApp({ read: async () => "" }), empty), "");

  // 3. Stale stat.size > 0 but live adapter.stat confirms 0 bytes succeeds
  const truncated = new FakeTFile("Notes/Truncated.md", 50);
  assert.equal(await realHelpers.readVaultNoteText(makeApp({ read: async () => "", liveSize: 0 }), truncated), "");

  // 4. UTF-8 BOM-only 3-byte file succeeds (not misclassified as unreadable)
  const bomFile = new FakeTFile("Notes/Bom.md", 3);
  const bomBuf = new Uint8Array([0xef, 0xbb, 0xbf]).buffer;
  assert.equal(
    await realHelpers.readVaultNoteText(makeApp({ read: async () => "", liveSize: 3, readBinary: async () => bomBuf }), bomFile),
    "",
  );

  // 5. Non-empty file returning "" throws UnreadableNonEmptyFileError
  const silentEmpty = new FakeTFile("Notes/Unreadable.md", 256);
  await assert.rejects(
    () => realHelpers.readVaultNoteText(makeApp({ read: async () => "", liveSize: 256 }), silentEmpty),
    (err) => err instanceof realHelpers.UnreadableNonEmptyFileError && err.size === 256,
  );

  // 6. Non-empty file throwing read error throws UnreadableNonEmptyFileError
  const locked = new FakeTFile("Notes/Locked.md", 512);
  await assert.rejects(
    () => realHelpers.readVaultNoteText(makeApp({ read: async () => { throw new Error("EACCES"); }, liveSize: 512 }), locked),
    (err) => err instanceof realHelpers.UnreadableNonEmptyFileError && err.size === 512 && err.message.includes("EACCES"),
  );
});

test("loadConflictData rejects external paths and marks non-empty unreadable sides accurately", async () => {
  const emptyHash = realHelpers.hashContent("");
  const makePlugin = (files, adapterFiles) => ({
    manifest: { id: "fast-note-sync" },
    settings: { api: "https://example.com", vault: "V1", apiToken: "tok" },
    localStorageManager: { getMetadata: () => ({}) },
    app: {
      vault: {
        configDir: ".obsidian",
        getFileByPath: (p) => files.get(p) ?? null,
        read: async (f) => f._read(),
        adapter: {
          exists: async (p) => adapterFiles.has(p),
          read: async (p) => adapterFiles.get(p),
          stat: async (p) => {
            const f = files.get(p);
            return f ? f.stat : null;
          },
        },
      },
    },
  });

  // 1. External path returns null immediately
  const extPlugin = makePlugin(new Map(), new Map());
  assert.equal(await conflictResMod.loadConflictData(extPlugin, "file:C:/Users/luren/.dsh/AGENTS.md"), null);

  // 2. Non-empty local file unreadable -> localUnreadable: true, remote readable
  const localBad = Object.assign(new FakeTFile("Notes/Broken.md", 320), {
    _read: async () => "",
  });
  const dir = realHelpers.conflictDirectory(extPlugin);
  const stem = realHelpers.conflictBackupStem("Notes/Broken.md");
  const adapterFiles = new Map([
    [`${dir}/${stem}.remote.md`, "remote valid body"],
    [`${dir}/${stem}.meta.json`, JSON.stringify({ path: "Notes/Broken.md", serverHash: realHelpers.hashContent("remote valid body") })],
  ]);
  const pluginLocalBad = makePlugin(new Map([["Notes/Broken.md", localBad]]), adapterFiles);
  const dataLocalBad = await conflictResMod.loadConflictData(pluginLocalBad, "Notes/Broken.md");
  assert.ok(dataLocalBad);
  assert.equal(dataLocalBad.localUnreadable, true);
  assert.equal(dataLocalBad.localSize, 320);
  assert.equal(Boolean(dataLocalBad.remoteUnreadable), false);
  assert.equal(dataLocalBad.serverContent, "remote valid body");

  // 3. Remote snapshot marked unavailable while serverHash != emptyHash -> remoteUnreadable: true
  const localGood = Object.assign(new FakeTFile("Notes/RemoteBad.md", 10), {
    _read: async () => "local body",
  });
  const stemR = realHelpers.conflictBackupStem("Notes/RemoteBad.md");
  const adapterRemoteBad = new Map([
    [`${dir}/${stemR}.meta.json`, JSON.stringify({ path: "Notes/RemoteBad.md", serverHash: "non-empty-remote-hash", remoteContentUnavailable: true })],
  ]);
  const pluginRemoteBad = makePlugin(new Map([["Notes/RemoteBad.md", localGood]]), adapterRemoteBad);
  const dataRemoteBad = await conflictResMod.loadConflictData(pluginRemoteBad, "Notes/RemoteBad.md");
  assert.ok(dataRemoteBad);
  assert.equal(Boolean(dataRemoteBad.localUnreadable), false);
  assert.equal(dataRemoteBad.remoteUnreadable, true);

  // 4. Remote genuinely empty (serverHash === emptyHash) -> remoteUnreadable: false
  const adapterRemoteEmpty = new Map([
    [`${dir}/${stemR}.remote.md`, ""],
    [`${dir}/${stemR}.meta.json`, JSON.stringify({ path: "Notes/RemoteBad.md", serverHash: emptyHash })],
  ]);
  const pluginRemoteEmpty = makePlugin(new Map([["Notes/RemoteBad.md", localGood]]), adapterRemoteEmpty);
  const dataRemoteEmpty = await conflictResMod.loadConflictData(pluginRemoteEmpty, "Notes/RemoteBad.md");
  assert.ok(dataRemoteEmpty);
  assert.equal(Boolean(dataRemoteEmpty.remoteUnreadable), false);
});
