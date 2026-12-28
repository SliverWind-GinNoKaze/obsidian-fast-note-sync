// Regression tests for reporting only applied remote sync deletions (#361 port with vault/clientName preserved).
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
  constructor(path) {
    this.path = path;
    this.stat = { size: 10, mtime: 1000, ctime: 1000 };
    this.extension = "md";
  }
}

const syncLogMod = loadTs("lib/sync/sync_log_manager.ts", (id) => {
  switch (id) {
    case "obsidian":
      return { moment: Object.assign(() => ({ format: () => "2026-12-27 00:00:00" }), { locale: () => "en" }) };
    case "../utils/redact_log": return { redactDiagnosticText: (t) => t };
    case "../utils/helpers": return { dumpError: noop };
    case "../../i18n/lang": return { $: (k) => k, logMessageLabel: (k) => k };
    case "./sync_diagnostics": return { mirrorSyncLog: noop };
    default:
      throw new Error(`Unexpected require in sync_log_manager.ts: ${id}`);
  }
});

test("SyncLogManager suppresses receipt-time *SyncDelete success logs while preserving error responses", () => {
  const mgr = syncLogMod.SyncLogManager.getInstance();
  mgr.clearLogs();

  for (const action of ["NoteSyncDelete", "FileSyncDelete", "FolderSyncDelete", "SettingSyncDelete"]) {
    mgr.logReceivedMessage(action, { path: "a.md", vault: "V1", clientName: "Linux" }, "full");
    mgr.logReceivedMessage(action, { code: 200, path: "a.md", vault: "V1", clientName: "Linux" }, "full");
  }
  assert.equal(mgr.getLogs().length, 0, "receipt of delete tombstones must not create success logs");

  mgr.logReceivedMessage("NoteSyncDelete", { code: 500, path: "broken.md", vault: "V1", message: "server error" }, "full");
  mgr.logReceivedMessage("FileSyncDelete", { status: false, path: "bad.png", vault: "V1", message: "denied" }, "full");
  const logs = mgr.getLogs();
  assert.equal(logs.length, 2, "failed delete responses must still be logged");
  assert.equal(logs[0].status, "error");
  assert.equal(logs[1].status, "error");
});

test("receiveNoteSyncDelete logs applied deletions with vault/clientName, tracks absent paths, and rejects silent no-op trash", async () => {
  const capturedLogs = [];
  const noteMod = loadTs("lib/sync/operator_note.ts", (id) => {
    switch (id) {
      case "obsidian":
        return { normalizePath, TFile: FakeTFile, Platform: { isMobile: false } };
      case "../utils/helpers":
        return {
          captureRename: () => ({}),
          conflictScope: () => 1,
          getPluginDir: () => ".obsidian/plugins/fns",
          latestTimeIsDecisive: () => true,
          hashContent: (s) => `h:${s}`,
          hashContentAsync: async (s) => `h:${s}`,
          dump: noop,
          dumpError: noop,
          isPathExcluded: () => false,
          readVaultNoteText: async (_app, f) => f._content ?? "body",
          getSafeCtime: (s) => s.ctime,
          trashVaultItem: async (app, f) => app.fileManager.trashFile(f),
          checkAndNotifyCaseConflict: () => false,
          notifySyncFailureOnce: noop,
          conflictDirectory: () => ".obsidian/plugins/fns/conflicts",
          ensureConflictDirectory: async () => {},
          conflictBackupStem: (p) => p,
          ensureParentFolder: async () => {},
          showSyncNotice: noop,
          generateClientOpId: () => "op-1",
        };
      case "./sync_log_manager":
        return {
          SyncLogManager: {
            getInstance: () => ({
              addLog: (...args) => capturedLogs.push(args),
              resolveFailures: noop,
            }),
          },
        };
      case "../../i18n/lang":
        return { $: (k) => k };
      case "./remote_path_guard":
        return { blockAliasedRemoteMutation: () => false };
      case "./empty_note_probe":
        return {
          isEmptyNoteProbePending: () => false,
          consumeEmptyNoteProbe: noop,
          markEmptyNoteConfirmedAbsent: noop,
          probeEmptyNoteInsteadOfUpload: () => false,
        };
      case "./vnext_protocol":
        return {
          recordTombstoneOrInvalidate: noop,
          applyOrInvalidateRevision: noop,
          resolveCommitBaseHash: async () => ({ baseHash: "" }),
          useNoteCommit: () => false,
        };
      default:
        return {};
    }
  });

  const makePlugin = ({ present = true, noOpTrash = false } = {}) => {
    const file = new FakeTFile("Notes/Gone.md");
    file._content = "same";
    const files = new Map(present ? [[file.path, file]] : []);
    const removedHashes = [];
    const syncState = {
      activeSyncContext: "ctx-1",
      direction: undefined,
      conflictedPaths: new Set(),
      newConflictedPathsThisRound: new Set(),
      pendingNoteSendSnapshots: new Map(),
      pendingNotePushPaths: new Set(),
      pendingNotePushPageIndex: new Map(),
      appliedNote: { upload: 0, modify: 0, delete: 0 },
      alreadyAbsentDeletes: 0,
    };
    return {
      removedHashes,
      plugin: {
        settings: { syncEnabled: true, vault: "MyVault", readonlySyncEnabled: false },
        syncState,
        noteSyncTasks: { failed: 0, needDelete: 0 },
        pendingNoteModifies: new Map(),
        lastSyncMtime: new Map(),
        lastSyncPathDeleted: new Set(),
        addIgnoredFile: noop,
        removeIgnoredFile: noop,
        recordSyncCompleted: noop,
        fileHashManager: {
          getPathHash: () => "h:same",
          removeFileHash: (p) => removedHashes.push(p),
        },
        localStorageManager: { savePending: noop, setConflictedPaths: noop },
        statusBarManager: { updateConflictBadge: noop },
        lockManager: { withLock: async (_p, fn) => fn() },
        app: {
          fileManager: {
            trashFile: async (f) => {
              if (!noOpTrash) files.delete(f.path);
            },
          },
          vault: {
            getFileByPath: (p) => files.get(p) ?? null,
            getAbstractFileByPath: (p) => files.get(p) ?? null,
            read: async (f) => f._content,
            adapter: { exists: async (p) => files.has(p) },
          },
        },
      },
    };
  };

  // 1. Applied local delete logs with vault & clientName and increments appliedNote.delete
  capturedLogs.length = 0;
  const applied = makePlugin({ present: true, noOpTrash: false });
  await noteMod.receiveNoteSyncDelete(
    { path: "Notes/Gone.md", context: "ctx-1", clientName: "Debian Linux", lastTime: 100 },
    applied.plugin,
  );
  assert.equal(applied.plugin.syncState.appliedNote.delete, 1);
  assert.equal(applied.plugin.syncState.alreadyAbsentDeletes, 0);
  assert.equal(applied.removedHashes.length, 1);
  assert.equal(capturedLogs.length, 1);
  assert.equal(capturedLogs[0][1], "NoteSyncDelete");
  assert.equal(capturedLogs[0][3], "success");
  assert.equal(capturedLogs[0][4], "Notes/Gone.md");
  assert.equal(capturedLogs[0][5], "MyVault");
  assert.equal(capturedLogs[0][6].clientName, "Debian Linux");

  // 2. Already absent path logs nothing and increments alreadyAbsentDeletes
  capturedLogs.length = 0;
  const absent = makePlugin({ present: false });
  await noteMod.receiveNoteSyncDelete(
    { path: "Notes/Gone.md", context: "ctx-1", clientName: "Debian Linux", lastTime: 100 },
    absent.plugin,
  );
  assert.equal(absent.plugin.syncState.appliedNote.delete, 0);
  assert.equal(absent.plugin.syncState.alreadyAbsentDeletes, 1);
  assert.equal(capturedLogs.length, 0);

  // 3. Silent no-op trashFile fails closed: preserves hash, increments failed, logs error not success
  capturedLogs.length = 0;
  const noOp = makePlugin({ present: true, noOpTrash: true });
  await noteMod.receiveNoteSyncDelete(
    { path: "Notes/Gone.md", context: "ctx-1", clientName: "Debian Linux", lastTime: 100 },
    noOp.plugin,
  );
  assert.equal(noOp.plugin.syncState.appliedNote.delete, 0);
  assert.equal(noOp.plugin.noteSyncTasks.failed, 1);
  assert.equal(noOp.removedHashes.length, 0, "failed removal must preserve sync hash");
  assert.equal(capturedLogs.some((c) => c[1] === "NoteSyncDelete" && c[3] === "success"), false);
  assert.equal(capturedLogs.some((c) => c[1] === "NoteDelete" && c[3] === "error"), true);
});
