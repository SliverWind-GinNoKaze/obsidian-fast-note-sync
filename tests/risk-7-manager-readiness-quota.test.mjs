import { waveModules } from "./wave-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { vnextProtocol } from "./vnext-protocol-loader.mjs";

const root = path.resolve(import.meta.dirname, "..");

function transpile(relPath) {
  const sourcePath = path.join(root, relPath);
  const source = fs.readFileSync(sourcePath, "utf8");
  return ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
    fileName: sourcePath,
  }).outputText;
}

function loadWebSocketEnv() {
  const rounds = [];
  const notices = [];
  const dumps = [];
  const timers = [];

  const windowObj = {
    setTimeout(fn, ms) {
      if (ms === 100) {
        const entry = { fn, ms, cleared: false };
        timers.push(entry);
        return entry;
      }
      return setTimeout(fn, ms);
    },
    clearTimeout(handle) {
      if (handle && typeof handle === "object") {
        handle.cleared = true;
        return;
      }
      clearTimeout(handle);
    },
  };

  const requireStub = (id) => {
    switch (id) {
      case "obsidian":
        return {
          moment: Object.assign(() => ({ format: () => "" }), { locale: () => "zh-cn" }),
          Platform: {},
          normalizePath: (p) => p,
        };
      case "../utils/helpers":
        return {
          dump: (...args) => dumps.push(args.map(String).join(" ")),
          addRandomParam: (value) => value,
          showSyncNotice: (msg, duration, opts) => notices.push({ msg, duration, opts }),
          safeStringify: (v) => String(v),
          getPluginDir: () => ".obsidian/plugins/fast-note-sync",
          hashContent: (s) => s,
        };
      case "./operator_file":
        return {
          handleFileChunkDownload: () => undefined,
          BINARY_PREFIX_FILE_SYNC: "00",
          clearUploadQueue: () => undefined,
          clearAllFileAckWatchdogs: () => undefined,
          receiveFileUploadSessionNotFound: () => undefined,
          resetFileDownloadSessions: () => undefined,
        };
      case "./operator_note":
        return {
          clearAllNoteAckWatchdogs: () => undefined,
        };
      case "./operator_config":
        return {
          clearAllConfigAckWatchdogs: () => undefined,
        };
      case "./operator_folder":
        return {
          clearPendingFolderRenames: () => undefined,
          clearPendingFolderRenamePath: () => undefined,
        };
      case "../../pb/protobuf_mapper":
        return {
          enSendDTOToProtobuf: () => null,
          deReceivePacket: () => null,
        };
      case "./operator":
        return {
          receiveOperators: new Map(),
          handleSync: () => rounds.push("handleSync"),
          startupSync: () => rounds.push("quick"),
          startupInventorySync: () => rounds.push("inventory"),
          startupFullSync: () => rounds.push("full"),
          settleAllBatchSendSessionsOnClose: () => undefined,
        };
      case "./sync_log_manager":
        return {
          SyncLogManager: {
            getInstance: () => ({
              logReceivedMessage: () => undefined,
              logSentMessage: () => undefined,
              addLog: () => undefined,
            }),
          },
        };
      case "./websocket_action":
        return {
          ClientReceiveAuth: "Authorization",
          ClientReceiveInfo: "ClientInfo",
          NoteReceiveModify: "NoteModify",
          NoteReceiveDelete: "NoteDelete",
          NoteReceiveRename: "NoteRename",
          FileReceiveUploadCheck: "FileUploadCheck",
          FileReceiveDelete: "FileDelete",
          FileReceiveRename: "FileRename",
          FolderReceiveModify: "FolderModify",
          FolderReceiveDelete: "FolderDelete",
          FolderReceiveRename: "FolderRename",
          SettingReceiveModify: "SettingModify",
          SettingReceiveDelete: "SettingDelete",
        };
      case "./websocket_client":
        return {
          WebSocketClient: class {
            registerBinaryHandler() {}
            notifyActivity() {}
          },
        };
      case "../utils/types":
        return { CLIENT_TYPE: "ObsidianPlugin" };
      case "../../i18n/lang":
        return { $: (key) => key };
      case "../../views/version-blocked-modal": return { VersionBlockedModal: class { open() {} } };
      case "./empty_note_probe":
        return waveModules[id];
      case "./vnext_protocol":
        return vnextProtocol;
      default:
        throw new Error(`Unexpected require in websocket_manager: ${id}`);
    }
  };

  const stateMod = { exports: {} };
  vm.runInNewContext(transpile("src/lib/sync/sync_state.ts"), {
    require: requireStub,
    module: stateMod,
    exports: stateMod.exports,
  });

  const wsMod = { exports: {} };
  vm.runInNewContext(transpile("src/lib/sync/websocket_manager.ts"), {
    require: requireStub,
    module: wsMod,
    exports: wsMod.exports,
    console,
    TextDecoder,
    window: windowObj,
    setTimeout,
    clearTimeout,
  });

  const flushWaitTick = async () => {
    // Allow microtasks to queue the next 100ms poll timer
    await Promise.resolve();
    await Promise.resolve();
    const next = timers.shift();
    assert.ok(next, "expected a scheduled 100ms readiness poll timer");
    if (!next.cleared) next.fn();
    await Promise.resolve();
    await Promise.resolve();
  };

  return {
    WebSocketManager: wsMod.exports.WebSocketManager,
    SyncState: stateMod.exports.SyncState,
    rounds,
    notices,
    dumps,
    timers,
    flushWaitTick,
  };
}

function loadFileHashEnv() {
  const notices = [];
  const dumps = [];

  const helpersRequireStub = (id) => {
    switch (id) {
      case "obsidian":
        return {
          Notice: class {
            setMessage() {}
            hide() {}
          },
          normalizePath: (p) => p,
          TFolder: class {},
          Platform: { isMobile: false },
          App: class {},
        };
      case "../../i18n/lang":
        return { $: (key) => key };
      case "../../main":
        return {};
      case "../sync/sync_log_manager":
        return { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: () => undefined }) } };
      case "../helpers_obsidian_bypass":
        return {
          nativeFetch: () => undefined,
          vaultDelete: () => undefined,
          dump: (...args) => dumps.push(args.map(String).join(" ")),
          dumpError: (...args) => dumps.push(args.map(String).join(" ")),
          setLogEnabled: () => undefined,
          logLevel: () => undefined,
        };
      default:
        throw new Error(`Unexpected require in helpers: ${id}`);
    }
  };

  const helpersMod = { exports: {} };
  vm.runInNewContext(transpile("src/lib/utils/helpers.ts"), {
    require: helpersRequireStub,
    module: helpersMod,
    exports: helpersMod.exports,
    console,
    window: { setTimeout, clearTimeout },
    setTimeout,
    clearTimeout,
    activeDocument: undefined,
    crypto: { getRandomValues: (a) => a },
  });

  const helpers = {
    ...helpersMod.exports,
    dump: (...args) => dumps.push(args.map(String).join(" ")),
    showSyncNotice: (msg, duration, opts) => {
      notices.push({ msg, duration, opts });
      return { setMessage() {}, hide() {} };
    },
  };

  const fhmMod = { exports: {} };
  vm.runInNewContext(transpile("src/lib/storage/file_hash_manager.ts"), {
    require: (id) => {
      if (id === "obsidian") return { Platform: { isAndroidApp: false } };
      if (id === "../utils/helpers") return helpers;
      if (id === "../../main") return {};
      throw new Error(`Unexpected require in file_hash_manager: ${id}`);
    },
    module: fhmMod,
    exports: fhmMod.exports,
    console,
    window: { setTimeout, clearTimeout },
    setTimeout,
    clearTimeout,
  });

  return {
    FileHashManager: fhmMod.exports.FileHashManager,
    isQuotaExceededError: fhmMod.exports.isQuotaExceededError,
    notices,
    dumps,
  };
}

function makeFakePlugin(localStorageMap, fileMap) {
  return {
    manifest: { id: "fast-note-sync", dir: ".obsidian/plugins/fast-note-sync" },
    settings: {},
    app: {
      loadLocalStorage: (key) => (localStorageMap.has(key) ? localStorageMap.get(key) : null),
      saveLocalStorage: (key, value) => {
        if (value === null || value === undefined) localStorageMap.delete(key);
        else localStorageMap.set(key, value);
      },
      vault: {
        configDir: ".obsidian",
        getName: () => "TestVault",
        getFiles: () => [],
        adapter: {
          list: async () => ({ files: [...fileMap.keys()], folders: [] }),
          exists: async (p) => fileMap.has(p),
          read: async (p) => {
            if (!fileMap.has(p)) throw new Error("ENOENT: " + p);
            return fileMap.get(p);
          },
          write: async (p, data) => {
            fileMap.set(p, data);
          },
        },
      },
    },
  };
}

test("StartHandle waits for fileHashManager, folderSnapshotManager, and configHashManager (when configSyncEnabled)", async () => {
  const env = loadWebSocketEnv();
  let fileReady = false;
  let folderReady = false;
  let configReady = false;

  const syncState = new env.SyncState();
  const ws = new env.WebSocketManager({
    syncState,
    fileHashManager: { isReady: () => fileReady },
    folderSnapshotManager: { isReady: () => folderReady },
    configHashManager: { isReady: () => configReady },
    settings: {
      manualSyncEnabled: false,
      startupDelay: 0,
      syncEnabled: true,
      configSyncEnabled: true,
      api: "http://localhost",
      apiToken: "tok",
      vault: "v",
    },
  });
  Object.assign(ws.client, { isRegister: true, isAuth: true, isConnected: () => true });
  ws.hasAppliedStartupDelay = true;

  let done = false;
  const startPromise = ws.StartHandle().then(() => {
    done = true;
  });

  // 1. None ready -> must wait, startupSync must not run
  await env.flushWaitTick();
  assert.equal(done, false);
  assert.deepEqual(env.rounds, []);

  // 2. Only fileHashManager ready -> still waiting on folderSnapshotManager & configHashManager
  fileReady = true;
  await env.flushWaitTick();
  assert.equal(done, false);
  assert.deepEqual(env.rounds, []);

  // 3. fileHashManager + folderSnapshotManager ready -> still waiting on configHashManager
  folderReady = true;
  await env.flushWaitTick();
  assert.equal(done, false);
  assert.deepEqual(env.rounds, []);

  // 4. All three ready -> proceeds immediately and invokes startupSync
  configReady = true;
  await env.flushWaitTick();
  await startPromise;
  assert.equal(done, true);
  assert.deepEqual(env.rounds, ["quick"]);
});

test("StartHandle skips waiting for configHashManager when configSyncEnabled is false (0ms extra wait)", async () => {
  const env = loadWebSocketEnv();
  const syncState = new env.SyncState();
  const ws = new env.WebSocketManager({
    syncState,
    fileHashManager: { isReady: () => true },
    folderSnapshotManager: { isReady: () => true },
    configHashManager: { isReady: () => false },
    settings: {
      manualSyncEnabled: false,
      startupDelay: 0,
      syncEnabled: true,
      configSyncEnabled: false,
      api: "http://localhost",
      apiToken: "tok",
      vault: "v",
    },
  });
  Object.assign(ws.client, { isRegister: true, isAuth: true, isConnected: () => true });
  ws.hasAppliedStartupDelay = true;

  await ws.StartHandle();
  assert.equal(env.timers.length, 0, "should not schedule any readiness poll timer when required managers are ready");
  assert.deepEqual(env.rounds, ["quick"]);
});

test("StartHandle skips waiting for folderSnapshotManager when syncEnabled is false", async () => {
  const env = loadWebSocketEnv();
  const syncState = new env.SyncState();
  const ws = new env.WebSocketManager({
    syncState,
    fileHashManager: { isReady: () => true },
    folderSnapshotManager: { isReady: () => false },
    configHashManager: { isReady: () => true },
    settings: {
      manualSyncEnabled: false,
      startupDelay: 0,
      syncEnabled: false,
      configSyncEnabled: true,
      api: "http://localhost",
      apiToken: "tok",
      vault: "v",
    },
  });
  Object.assign(ws.client, { isRegister: true, isAuth: true, isConnected: () => true });
  ws.hasAppliedStartupDelay = true;

  await ws.StartHandle();
  assert.equal(env.timers.length, 0);
  assert.deepEqual(env.rounds, ["quick"]);
});

test("StartHandle cancels cleanly if connection drops while waiting for configHashManager", async () => {
  const env = loadWebSocketEnv();
  const syncState = new env.SyncState();
  const ws = new env.WebSocketManager({
    syncState,
    fileHashManager: { isReady: () => true },
    folderSnapshotManager: { isReady: () => true },
    configHashManager: { isReady: () => false },
    settings: {
      manualSyncEnabled: false,
      startupDelay: 0,
      syncEnabled: true,
      configSyncEnabled: true,
      api: "http://localhost",
      apiToken: "tok",
      vault: "v",
    },
  });
  Object.assign(ws.client, { isRegister: true, isAuth: true, isConnected: () => true });
  ws.hasAppliedStartupDelay = true;

  const startPromise = ws.StartHandle();
  await env.flushWaitTick();
  // Drop connection while still waiting on configHashManager
  ws.client.isAuth = false;
  await env.flushWaitTick();
  await startPromise;
  assert.deepEqual(env.rounds, []);
});

test("isQuotaExceededError recognizes DOMException/Error quota signatures and ignores non-quota errors", () => {
  const { isQuotaExceededError } = loadFileHashEnv();

  assert.equal(isQuotaExceededError(new DOMException("The quota has been exceeded.", "QuotaExceededError")), true);
  assert.equal(isQuotaExceededError({ name: "QuotaExceededError", message: "" }), true);
  assert.equal(isQuotaExceededError({ name: "NS_ERROR_DOM_QUOTA_REACHED", message: "" }), true);
  assert.equal(isQuotaExceededError({ code: 22, message: "storage full" }), true);
  assert.equal(isQuotaExceededError({ code: 1014, message: "storage full" }), true);
  assert.equal(
    isQuotaExceededError(new Error("Failed to execute 'setItem' on 'Storage': Setting the value exceeded the quota.")),
    true,
  );
  assert.equal(isQuotaExceededError("QUOTA exceeded"), true);

  assert.equal(isQuotaExceededError(new Error("EACCES: permission denied")), false);
  assert.equal(isQuotaExceededError({ name: "SecurityError", code: 18, message: "blocked" }), false);
  assert.equal(isQuotaExceededError(null), false);
  assert.equal(isQuotaExceededError(undefined), false);
  assert.equal(isQuotaExceededError(42), false);
});

test("FileHashManager surfaces specific localStorage quota notice and IndexRecovery log after repeated QuotaExceededError", async () => {
  const { FileHashManager, notices, dumps } = loadFileHashEnv();
  const ls = new Map();
  const disk = new Map();
  const plugin = makeFakePlugin(ls, disk);

  const mgr = new FileHashManager(plugin);
  await mgr.initialize();
  // Populate >= 1024 entries to enter partitioned bucket mode
  for (let i = 0; i < 1050; i++) {
    mgr.setFileHash(`note-${i}.md`, `h-${i}`, 100, 10);
  }
  mgr.flush();
  await new Promise((r) => setTimeout(r, 25));

  notices.length = 0;
  dumps.length = 0;

  // Simulate localStorage quota exhaustion on revision persistence
  const origSave = plugin.app.saveLocalStorage;
  plugin.app.saveLocalStorage = (key, value) => {
    if (key === "fns-hash-revisions-v2" && value != null) {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    }
    origSave(key, value);
  };

  mgr.setFileHash("note-1.md", "updated-hash", 200, 12);
  mgr.flush();

  // First two repair checks stay quiet
  await mgr.repairPartitions(() => true, async () => false);
  await mgr.repairPartitions(() => true, async () => false);
  assert.equal(notices.length, 0);

  // Third consecutive failure emits the actionable localStorage quota warning & IndexRecovery log
  await mgr.repairPartitions(() => true, async () => false);
  assert.equal(notices.length, 1);
  assert.equal(
    notices[0].msg,
    "本地存储配额（localStorage）已满，可能导致同步索引写入失败；请清理其他插件的缓存或重建同步索引。",
  );
  assert.equal(notices[0].opts?.tone, "warning");
  assert.ok(
    dumps.some((line) => line.includes("IndexRecovery") && /quota/i.test(line)),
    "expected an IndexRecovery quota diagnostic log entry",
  );
});

test("FileHashManager keeps generic storage/permission notice when repeated failures are not quota errors", async () => {
  const { FileHashManager, notices } = loadFileHashEnv();
  const ls = new Map();
  const disk = new Map();
  const plugin = makeFakePlugin(ls, disk);

  const mgr = new FileHashManager(plugin);
  await mgr.initialize();
  for (let i = 0; i < 1050; i++) {
    mgr.setFileHash(`note-${i}.md`, `h-${i}`, 100, 10);
  }
  mgr.flush();
  await new Promise((r) => setTimeout(r, 25));

  notices.length = 0;

  const origSave = plugin.app.saveLocalStorage;
  plugin.app.saveLocalStorage = (key, value) => {
    if (key === "fns-hash-revisions-v2" && value != null) {
      throw new Error("EACCES: permission denied");
    }
    origSave(key, value);
  };

  mgr.setFileHash("note-2.md", "updated-hash", 200, 12);
  mgr.flush();

  await mgr.repairPartitions(() => true, async () => false);
  await mgr.repairPartitions(() => true, async () => false);
  await mgr.repairPartitions(() => true, async () => false);

  assert.equal(notices.length, 1);
  assert.equal(notices[0].msg, "多次保存同步记录失败，请检查本机存储空间和权限。");
});

test("FileHashManager non-partitioned flush surfaces specific localStorage quota notice on QuotaExceededError", async () => {
  const { FileHashManager, notices, dumps } = loadFileHashEnv();
  const ls = new Map();
  const disk = new Map();
  const plugin = makeFakePlugin(ls, disk);

  const mgr = new FileHashManager(plugin);
  await mgr.initialize();
  notices.length = 0;
  dumps.length = 0;

  plugin.app.saveLocalStorage = () => {
    throw new DOMException("Storage quota exceeded", "QuotaExceededError");
  };

  mgr.setFileHash("small.md", "h1", 100, 5);
  mgr.flush();

  assert.equal(notices.length, 1);
  assert.equal(
    notices[0].msg,
    "本地存储配额（localStorage）已满，可能导致同步索引写入失败；请清理其他插件的缓存或重建同步索引。",
  );
  assert.ok(dumps.some((line) => line.includes("IndexRecovery") && /quota/i.test(line)));
});
