// Comprehensive test suite for vNext (3.10.0) client protocol upgrade & 3.9.0 backward compatibility.
// Run with: node tests/vnext-protocol.test.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { proto } from "../src/pb/v1/sync.js";
import { loadVNextProtocol, vnextProtocol } from "./vnext-protocol-loader.mjs";

const noop = () => {};

test("vNext extracts a client only from the authoritative conflict snapshot", () => {
  const parse = clientName => vnextProtocol.parseConflictPayload({
    clientName: "requester", conflict: { path: "x.md", clientName },
  }).conflict.clientName;
  assert.equal(parse(" Tablet "), "Tablet");
  assert.equal(parse(), undefined);
  assert.equal(parse(" "), undefined);
  assert.equal(parse(42), undefined);
});

function nodeSha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

// Reuse immutable JavaScript only. Each device still gets its own VM,
// module exports, timers and protocol state.
const compiled = new Map();
function transpile(relPath) {
  if (compiled.has(relPath)) return compiled.get(relPath);
  const src = readFileSync(new URL("../src/" + relPath, import.meta.url), "utf8");
  const js = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: relPath,
  }).outputText;
  compiled.set(relPath, js);
  return js;
}

function normalizePath(p) {
  return String(p || "").replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
}

class FakeTFile {
  constructor(path, content = "", mtime = 1000, ctime = 900) {
    this.path = normalizePath(path);
    this.name = this.path.split("/").pop() || "";
    this.extension = this.name.includes(".") ? this.name.split(".").pop() : "";
    this.content = content;
    const size = typeof content === "string"
      ? Buffer.byteLength(content, "utf8")
      : (content instanceof Uint8Array ? content.byteLength : content.byteLength);
    this.stat = { mtime, ctime, size };
  }
}

class FakeTFolder {
  constructor(path) {
    this.path = normalizePath(path);
    this.children = [];
  }
}

function loadTs(relPath, requireStub, extraGlobals = {}) {
  const module = { exports: {} };
  runInNewContext(
    transpile(relPath),
    {
      module,
      exports: module.exports,
      require: id => id === "./upgrade_download"
        ? loadTs("lib/utils/upgrade_download.ts", requireStub, extraGlobals)
        : requireStub(id),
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
      Promise,
      Uint8Array,
      ArrayBuffer,
      TextEncoder,
      TextDecoder,
      Blob,
      performance,
      crypto: globalThis.crypto,
      window: { setTimeout, clearTimeout, setInterval, clearInterval },
      setTimeout,
      clearTimeout,
      ...extraGlobals,
    },
    { filename: relPath },
  );
  return module.exports;
}

const wsAction = loadTs("lib/sync/websocket_action.ts", (id) => {
  throw new Error(`Unexpected require in websocket_action: ${id}`);
});

const pbMapper = loadTs("pb/protobuf_mapper.ts", (id) => {
  if (id === "../lib/sync/websocket_action") return wsAction;
  if (id === "./v1/sync") return { proto };
  throw new Error(`Unexpected require in protobuf_mapper: ${id}`);
});

const { SyncState } = loadTs("lib/sync/sync_state.ts", (id) => {
  if (id === "obsidian") return { normalizePath };
  throw new Error(`Unexpected require in sync_state: ${id}`);
});

const realHelpers = loadTs("lib/utils/helpers.ts", (id) => {
  if (id === "obsidian") {
    return {
      TFile: FakeTFile,
      TFolder: FakeTFolder,
      TAbstractFile: FakeTFile,
      normalizePath,
      Platform: { isMobile: false, isDesktop: true },
      Notice: class {},
      moment: Object.assign(() => ({ format: () => "2026-12-25 00:00:00" }), { locale: () => "en" }),
    };
  }
  if (id === "../helpers_obsidian_bypass") return { dump: noop, dumpError: noop };
  if (id === "../../i18n/lang") return { $: (k) => k };
  return {};
});

function makeVNextCapabilities(overrides = {}) {
  return {
    version: "3.10.0",
    protocolVersion: 3,
    clientOpId: true,
    conflictSnapshot: true,
    resourceHeads: true,
    commitProtocol: {
      enabled: true,
      version: 1,
      note: true,
      resource: true,
      requireNoteCommit: false,
      requireResourceCommit: false,
      tombstoneRevision: true,
      revisionFormat: "sha256:v1",
    },
    ...overrides,
  };
}

// =========================================================================
// 1. Canonical SHA-256, Revision, Attachment Manifest & Tombstone Helpers
// =========================================================================

test("vNext SHA-256, computeRevision, formatAttachmentManifest, and tombstoneRevision match server spec", async () => {
  const vectors = [
    "",
    "a",
    "abc",
    "x".repeat(55),
    "x".repeat(56),
    "x".repeat(64),
    "x".repeat(128),
    "中文内容 🚀 line1\r\nline2\n",
  ];
  for (const text of vectors) {
    const expected = nodeSha256Hex(Buffer.from(text, "utf8"));
    assert.equal(vnextProtocol.sha256Hex(text), expected, `sync sha256 mismatch for len=${text.length}`);
    assert.equal(await vnextProtocol.sha256HexAsync(text), expected, `async sha256 mismatch for len=${text.length}`);
  }

  // Large payload (>= 64 KiB exercises WebCrypto async fast path too)
  const bigBytes = new Uint8Array(70_000);
  for (let i = 0; i < bigBytes.length; i++) bigBytes[i] = (i * 31) & 0xff;
  const expectedBig = nodeSha256Hex(bigBytes);
  assert.equal(vnextProtocol.sha256Hex(bigBytes), expectedBig);
  assert.equal(await vnextProtocol.sha256HexAsync(bigBytes), expectedBig);

  // Note canonical revision: "sha256:" + sha256("<lastTime>:<mtime>:" + utf8Bytes)
  const noteRev = vnextProtocol.computeRevision(1735100000123, 1735100000000, "hello 世界");
  const expectedNoteRev = "sha256:" + nodeSha256Hex(Buffer.from("1735100000123:1735100000000:hello 世界", "utf8"));
  assert.equal(noteRev, expectedNoteRev);
  assert.equal(await vnextProtocol.computeRevisionAsync(1735100000123, 1735100000000, "hello 世界"), expectedNoteRev);
  assert.equal(vnextProtocol.isLiveRevision(noteRev), true);
  assert.equal(vnextProtocol.isTombstoneRevision(noteRev), false);

  // Binary attachment canonical revision + manifest "<size>:<sha256>"
  const bin = new Uint8Array([0, 1, 2, 255, 128, 42]);
  const binPrefix = Buffer.from("100:200:", "utf8");
  const expectedBinRev = "sha256:" + nodeSha256Hex(Buffer.concat([binPrefix, Buffer.from(bin)]));
  assert.equal(vnextProtocol.computeRevision(100, 200, bin), expectedBinRev);
  assert.equal(vnextProtocol.formatAttachmentManifest(bin), `6:${nodeSha256Hex(bin)}`);
  assert.equal(await vnextProtocol.formatAttachmentManifestAsync(bin), `6:${nodeSha256Hex(bin)}`);

  // Folder canonical revision uses empty bytes ""
  const folderRev = vnextProtocol.computeRevision(500, 400, "");
  assert.equal(folderRev, "sha256:" + nodeSha256Hex(Buffer.from("500:400:", "utf8")));

  // Tombstone revision
  const tomb = vnextProtocol.tombstoneRevision(1735100000999);
  assert.equal(tomb, "deleted:1735100000999");
  assert.equal(vnextProtocol.isTombstoneRevision(tomb), true);
  assert.equal(vnextProtocol.isLiveRevision(tomb), false);
  assert.equal(vnextProtocol.isValidRevisionToken(tomb), true);
  assert.equal(vnextProtocol.isValidRevisionToken("absent"), true);
  assert.equal(vnextProtocol.isValidRevisionToken(noteRev), true);
  assert.equal(vnextProtocol.isValidRevisionToken("garbage"), false);
});

// =========================================================================
// 2. Protobuf Roundtrip for All 11 *Commit* Actions + Deterministic JSON Errors
// =========================================================================

test("Protobuf roundtrip for all 11 *Commit* requests, all 11 *Commit*Ack responses, and deterministic JSON error payloads", () => {
  // 2a. Four content/create commits via NoteModifyOrCreateRequest
  const contentCommits = [
    wsAction.NoteCommit,
    wsAction.SettingCommit,
    wsAction.FileCommit,
    wsAction.FolderCommit,
  ];
  for (const action of contentCommits) {
    const payload = {
      vault: "main",
      path: "dir/item.md",
      pathHash: "ph-1",
      content: action === wsAction.FileCommit ? "12:" + "a".repeat(64) : "body",
      contentHash: "ch-1",
      baseHash: "sha256:" + "b".repeat(64),
      ctime: 1000,
      mtime: 2000,
      clientOpId: `op-${action}`,
      context: "ctx-1",
    };
    const wire = pbMapper.enSendDTOToProtobuf(action, payload);
    const outer = proto.v1.WSMessage.decode(wire);
    assert.equal(outer.type, action);
    const inner = proto.v1.NoteModifyOrCreateRequest.toObject(
      proto.v1.NoteModifyOrCreateRequest.decode(outer.data),
      { defaults: true, longs: Number },
    );
    assert.equal(inner.vault, "main");
    assert.equal(inner.path, "dir/item.md");
    assert.equal(inner.baseHash, payload.baseHash);
    assert.equal(inner.clientOpId, payload.clientOpId);
    assert.equal(inner.content, payload.content);
    assert.equal(inner.mtime, 2000);
    assert.equal(inner.ctime, 1000);
  }

  // 2b. Seven structural commits via StructureCommitRequest (including targetBaseHash)
  const structuralCommits = [
    wsAction.NoteCommitDelete,
    wsAction.NoteCommitRename,
    wsAction.SettingCommitDelete,
    wsAction.FileCommitDelete,
    wsAction.FileCommitRename,
    wsAction.FolderCommitDelete,
    wsAction.FolderCommitRename,
  ];
  for (const action of structuralCommits) {
    const isRename = action.includes("Rename");
    const payload = {
      vault: "main",
      path: "dst/item.md",
      oldPath: isRename ? "src/item.md" : "",
      baseHash: "sha256:" + "c".repeat(64),
      targetBaseHash: isRename ? "deleted:1735100000123" : "",
      clientOpId: `op-${action}`,
      context: "ctx-struct",
    };
    const wire = pbMapper.enSendDTOToProtobuf(action, payload);
    const outer = proto.v1.WSMessage.decode(wire);
    assert.equal(outer.type, action);
    const inner = proto.v1.StructureCommitRequest.toObject(
      proto.v1.StructureCommitRequest.decode(outer.data),
      { defaults: true, longs: Number },
    );
    assert.equal(inner.vault, "main");
    assert.equal(inner.path, "dst/item.md");
    assert.equal(inner.oldPath, payload.oldPath);
    assert.equal(inner.baseHash, payload.baseHash);
    assert.equal(inner.targetBaseHash, payload.targetBaseHash);
    assert.equal(inner.clientOpId, payload.clientOpId);
  }

  // 2c. All 11 *Commit*Ack responses preserve revision & clientOpId
  const ackCases = [
    [wsAction.NoteCommitAck, proto.v1.NoteModifyAckMessage, { lastTime: 101, path: "a.md", pathHash: "p1", clientOpId: "op-1", revision: "sha256:" + "1".repeat(64) }],
    [wsAction.NoteCommitDeleteAck, proto.v1.NoteDeleteAckMessage, { lastTime: 102, path: "a.md", pathHash: "p1", clientOpId: "op-2", revision: "deleted:102" }],
    [wsAction.NoteCommitRenameAck, proto.v1.NoteRenameAckMessage, { lastTime: 103, path: "b.md", pathHash: "p2", clientOpId: "op-3", revision: "sha256:" + "2".repeat(64) }],
    [wsAction.SettingCommitAck, proto.v1.SettingModifyAckMessage, { lastTime: 104, path: ".obsidian/app.json", pathHash: "p3", clientOpId: "op-4", revision: "sha256:" + "3".repeat(64) }],
    [wsAction.SettingCommitDeleteAck, proto.v1.SettingDeleteAckMessage, { lastTime: 105, path: ".obsidian/app.json", pathHash: "p3", clientOpId: "op-5", revision: "deleted:105" }],
    [wsAction.FileCommitAck, proto.v1.FileUploadAckMessage, { lastTime: 106, path: "img.png", pathHash: "p4", clientOpId: "op-6", revision: "sha256:" + "4".repeat(64) }],
    [wsAction.FileCommitDeleteAck, proto.v1.FileDeleteAckMessage, { lastTime: 107, path: "img.png", pathHash: "p4", clientOpId: "op-7", revision: "deleted:107" }],
    [wsAction.FileCommitRenameAck, proto.v1.FileRenameAckMessage, { lastTime: 108, path: "img2.png", pathHash: "p5", clientOpId: "op-8", revision: "sha256:" + "5".repeat(64) }],
    [wsAction.FolderCommitAck, proto.v1.FolderModifyAckMessage, { lastTime: 109, path: "dir", pathHash: "p6", clientOpId: "op-9", revision: "sha256:" + "6".repeat(64) }],
    [wsAction.FolderCommitDeleteAck, proto.v1.FolderDeleteAckMessage, { lastTime: 110, path: "dir", pathHash: "p6", clientOpId: "op-10", revision: "deleted:110" }],
    [wsAction.FolderCommitRenameAck, proto.v1.FolderRenameAckMessage, { lastTime: 111, path: "dir2", pathHash: "p7", clientOpId: "op-11", revision: "sha256:" + "7".repeat(64) }],
  ];
  for (const [action, MsgType, fields] of ackCases) {
    const innerBytes = MsgType.encode(MsgType.create(fields)).finish();
    const respBytes = proto.v1.WSResponse.encode(proto.v1.WSResponse.create({
      code: 200,
      status: true,
      message: "ok",
      data: innerBytes,
      vault: "main",
    })).finish();
    const packet = proto.v1.WSMessage.encode(proto.v1.WSMessage.create({
      type: action,
      data: respBytes,
    })).finish();
    const decoded = pbMapper.deReceivePacket(packet);
    assert.equal(decoded.action, action);
    assert.equal(decoded.status, true);
    assert.equal(decoded.code, 200);
    assert.equal(decoded.data.revision, fields.revision, `revision lost on ${action}`);
    assert.equal(decoded.data.clientOpId, fields.clientOpId, `clientOpId lost on ${action}`);
    assert.equal(decoded.data.lastTime, fields.lastTime, `lastTime lost on ${action}`);
    assert.equal(decoded.data.path, fields.path, `path lost on ${action}`);
  }

  // 2d. Deterministic JSON decode for ConflictSnapshot & VersionGateError over Protobuf when status === false & data[0] === 0x7b
  // Notably: JSON object bytes can sometimes decode as accidental wire-format garbage in Protobuf if not checked first!
  const conflictPayload = {
    path: "notes/foo.md",
    clientOpId: "op-conflict",
    reason: "REVISION_CHANGED",
    conflict: {
      cause: "modified",
      kind: "note",
      path: "notes/foo.md",
      exists: true,
      deleted: false,
      revision: "sha256:" + "e".repeat(64),
      lastTime: 1735100000123,
      mtime: 1735100000000,
      content: "remote text",
      contentHash: "h-remote",
      contentOmitted: false,
    },
  };
  const conflictPacket = proto.v1.WSMessage.encode(proto.v1.WSMessage.create({
    type: wsAction.NoteCommitAck,
    data: proto.v1.WSResponse.encode(proto.v1.WSResponse.create({
      code: 441,
      status: false,
      message: "Conflict",
      details: "REVISION_CHANGED",
      vault: "main",
      data: new TextEncoder().encode(JSON.stringify(conflictPayload)),
    })).finish(),
  })).finish();
  const decodedConflict = pbMapper.deReceivePacket(conflictPacket);
  assert.equal(decodedConflict.action, wsAction.NoteCommitAck);
  assert.equal(decodedConflict.code, 441);
  assert.equal(decodedConflict.status, false);
  assert.equal(decodedConflict.details, "REVISION_CHANGED");
  assert.deepEqual(decodedConflict.data, conflictPayload);

  const versionGatePayload = {
    reason: "CLIENT_VERSION_TOO_OLD",
    upgradeRequired: true,
    minClientVersion: "3.10.0",
    minProtocolVersion: 3,
    clientVersion: "3.9.0",
    serverVersion: "3.10.0",
  };
  const versionGatePacket = proto.v1.WSMessage.encode(proto.v1.WSMessage.create({
    type: wsAction.ClientInfo,
    data: proto.v1.WSResponse.encode(proto.v1.WSResponse.create({
      code: 316,
      status: false,
      message: "Client version too old",
      details: "CLIENT_VERSION_TOO_OLD",
      data: new TextEncoder().encode(JSON.stringify(versionGatePayload)),
    })).finish(),
  })).finish();
  const decodedGate = pbMapper.deReceivePacket(versionGatePacket);
  assert.equal(decodedGate.action, wsAction.ClientInfo);
  assert.equal(decodedGate.code, 316);
  assert.equal(decodedGate.status, false);
  assert.deepEqual(decodedGate.data, versionGatePayload);
});

// =========================================================================
// Helper harness for WebSocketManager / WebSocketClient / Operators
// =========================================================================

function createFullHarness(options = {}) {
  const notices = [];
  const logs = [];
  const sent = [];
  const createdSockets = [];
  const storage = new Map();
  const diskFiles = new Map();
  const configFiles = new Map();
  const folderEntries = new Map();
  const retryCalls = [];
  const ackedStructural = [];
  let statusBarText = "";
  let cancelSyncCalls = 0;
  let startHandleCalls = 0;
  const handlers = new Map();

  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.OPEN;
      this.binaryType = "";
      this.bufferedAmount = 0;
      this.sent = [];
      this.closedWith = null;
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      createdSockets.push(this);
    }
    send(data) {
      this.sent.push(data);
    }
    close(code, reason) {
      this.closedWith = { code, reason };
      this.readyState = FakeWebSocket.CLOSED;
    }
  }

  let nextTimerId = 1;
  const timers = new Map();
  const shortHandles = new Map();
  const windowObj = {
    setTimeout(fn, ms = 0) {
      const id = nextTimerId++;
      if (ms <= 50) {
        const handle = setTimeout(() => {
          shortHandles.delete(id);
          fn();
        }, ms);
        shortHandles.set(id, handle);
        return id;
      }
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      const handle = shortHandles.get(id);
      if (handle) {
        clearTimeout(handle);
        shortHandles.delete(id);
      }
      timers.delete(id);
    },
    setInterval(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { fn, ms, interval: true });
      return id;
    },
    clearInterval(id) {
      timers.delete(id);
    },
    sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop },
  };

  const helpersStub = {
    ...realHelpers,
    dump: noop,
    dumpError: options.dumpError ?? noop,
    addRandomParam: (url) => url,
    showSyncNotice: (msg, duration, opts) => notices.push({ msg, duration, opts }),
    safeStringify: (v) => JSON.stringify(v),
    isWsUrl: (u) => typeof u === "string" && (u.startsWith("ws://") || u.startsWith("wss://")),
    getPluginDir: () => ".obsidian/plugins/fast-note-sync",
    conflictDirectory: () => ".obsidian/plugins/fast-note-sync/conflict-notes",
    conflictScope: () => "scope-1",
    ensureConflictDirectory: async () => {},
    conflictBackupStem: (p) => normalizePath(p).replace(/\//g, "_"),
    isPathExcluded: () => false,
    isFolderSyncPathExcluded: () => false,
    configIsPathExcluded: () => false,
    isPathInConfigSyncDirs: (p) => p.startsWith(".obsidian/") || p.startsWith("__virtual__/"),
    isInWhitelist: () => false,
    isSyncRulesFilePath: () => false,
    isSyncRulesAncestor: () => false,
    getConfigSyncCustomDirs: () => [],
    checkAndNotifyCaseConflict: () => false,
    isLargeBinarySyncRisk: () => false,
    describeBinarySyncLimit: () => "50MB",
    getSafeCtime: (s) => s?.ctime || 1000,
    ensureParentFolder: async () => {},
    waitForFolderEmpty: async () => true,
    vaultDelete: async (vault, file) => vault.delete(file),
    trashVaultItem: async (app, file) => app.fileManager?.trashFile ? app.fileManager.trashFile(file) : app.vault.delete(file),
    adapterRemove: async (adapter, p) => adapter.remove(p),
    logMemorySnapshot: noop,
    sleep: async () => {},
    yieldToMain: async () => {},
    readFileSnapshot: async (app, p, opts = {}) => {
      const entry = configFiles.get(p);
      if (!entry) return null;
      return {
        hash: realHelpers.hashContent(entry.content),
        size: Buffer.byteLength(entry.content, "utf8"),
        mtime: entry.mtime,
        ctime: entry.ctime,
        ...(opts.includeContent ? { text: entry.content } : {}),
      };
    },
    hashFileAsync: async (_app, p) => {
      const f = diskFiles.get(normalizePath(p));
      return f ? realHelpers.hashContent(typeof f.content === "string" ? f.content : Buffer.from(f.content).toString("latin1")) : "";
    },
    hashFileWithSize: async (_app, p) => {
      const f = diskFiles.get(normalizePath(p));
      if (!f) return null;
      return {
        hash: realHelpers.hashContent(typeof f.content === "string" ? f.content : Buffer.from(f.content).toString("latin1")),
        size: f.stat.size,
      };
    },
  };

  const syncLogStub = {
    SyncLogManager: {
      getInstance: () => ({
        addLog: (...args) => logs.push({ kind: "addLog", args }),
        addOrUpdateLog: (...args) => logs.push({ kind: "addOrUpdateLog", args }),
        resolveFailures: (...args) => logs.push({ kind: "resolveFailures", args }),
        logReceivedMessage: (...args) => logs.push({ kind: "received", args }),
        logSentMessage: (...args) => logs.push({ kind: "sent", args }),
      }),
    },
  };

  const openedVersionModals = [];
  const obsidianStub = {
    TFile: FakeTFile,
    TFolder: FakeTFolder,
    TAbstractFile: FakeTFile,
    normalizePath,
    setIcon: noop,
    Platform: { isMobile: !!options.mobileDB, isDesktop: !options.mobileDB, isDesktopApp: !options.mobileDB },
    moment: Object.assign(() => ({ format: () => "2026-12-25 00:00:00" }), { locale: () => "en" }),
  };

  // Keep shared revision / request state, but drive ACK deadlines with this harness's clock.
  const { noteAcks, noteOpAcks, fileAcks, fileOpAcks, configAcks } = loadVNextProtocol(windowObj);
  const protocol = { ...vnextProtocol, noteAcks, noteOpAcks, fileAcks, fileOpAcks, configAcks };
  const commonReq = (extra = {}) => (id) => {
    if (id in extra) return extra[id];
    switch (id) {
      case "obsidian": return obsidianStub;
      case "../utils/helpers": return helpersStub;
      case "./sync_log_manager":
      case "../sync/sync_log_manager": return syncLogStub;
      case "./websocket_action": return wsAction;
      case "../../views/version-blocked-modal": return {
        VersionBlockedModal: class {
          constructor(_app, _plugin, blocked) { this.blocked = blocked; }
          open() { openedVersionModals.push(this.blocked); }
        },
      };
      case "./vnext_protocol": return protocol;
      case "../../i18n/lang": return { $: (k, p) => p ? `${k}:${JSON.stringify(p)}` : k, logMessageLabel: (k) => k };
      case "../utils/types": return { CLIENT_TYPE: "ObsidianPlugin" };
      case "../../pb/protobuf_mapper": return pbMapper;
      case "../storage/file_cloud_preview": return { FileCloudPreview: { isRestrictedType: () => false } };
      case "../api/http_api_service": return { HttpApiService: class {} };
      case "./download_window": return { DownloadWindow: class {}, PrivateChunks: class {}, cacheLife: 0, cacheName: () => "", resumeDirectory: () => "" };
      case "./remote_path_guard": return remotePathGuardMod;
      case "./empty_note_probe": return emptyNoteProbeMod;
      default:
        throw new Error(`Unexpected require: ${id}`);
    }
  };

  const remotePathGuardMod = loadTs("lib/sync/remote_path_guard.ts", commonReq(), { window: windowObj });
  const emptyNoteProbeMod = loadTs("lib/sync/empty_note_probe.ts", commonReq(), { window: windowObj });
  const wsClientMod = loadTs("lib/sync/websocket_client.ts", commonReq(), {
    WebSocket: FakeWebSocket,
    window: windowObj,
  });
  const opNote = loadTs("lib/sync/operator_note.ts", commonReq(), { window: windowObj });
  const opConfig = loadTs("lib/sync/operator_config.ts", commonReq(), { window: windowObj });
  const opFile = loadTs("lib/sync/operator_file.ts", commonReq(), { window: windowObj });
  const opFolder = loadTs("lib/sync/operator_folder.ts", commonReq(), { window: windowObj });
  const conflictRes = loadTs("lib/ui/conflict_resolution.ts", commonReq({
    "../sync/operator_note": { ...opNote, scheduleNoteAckWatchdog: noop },
  }), { window: windowObj });
  const statusBarMod = loadTs("lib/ui/status_bar_manager.ts", commonReq({
    "./progress_ring": { createProgressRing: el => el.createDiv() },
    "./status_bar_icons": { renderStatusBarIcon: noop, isStatusBarIconEnabled: () => true, STATUS_BAR_ICONS: {} },
    "../../views/log-modal": { LogModal: class {} },
    "../../views/conflict-modal": { ConflictModal: class {} },
    "../../views/conflict-list-modal": { ConflictListModal: class {} },
    "../../views/config-conflict-modal": { ConfigConflictModal: class {} },
  }), { window: windowObj });

  const wsManagerMod = loadTs("lib/sync/websocket_manager.ts", commonReq({
    "./websocket_client": wsClientMod,
    "./operator_note": opNote,
    "./operator_config": opConfig,
    "./operator_file": opFile,
    "./operator_folder": opFolder,
    "./operator": {
      receiveOperators: handlers,
      cancelSync: (plugin) => {
        cancelSyncCalls++;
        plugin.isSyncing = false;
        plugin.syncState.activeSyncContext = null;
      },
      handleSync: noop,
      startupSync: noop,
      startupFullSync: noop,
      startupInventorySync: noop,
      settleAllBatchSendSessionsOnClose: noop,
      resetStalledSyncState: noop,
    },
  }), {
    WebSocket: FakeWebSocket,
    window: windowObj,
  });

  const operatorMod = loadTs("lib/sync/operator.ts", commonReq({
    "./mirror": loadTs("lib/sync/mirror.ts", commonReq({
      "./operator_note": opNote,
      "./operator_file": opFile,
      "./operator_folder": opFolder,
    }), { window: windowObj }),
    "../../views/confirm-modal": { ConfirmModal: class {} },
    "./sync_progress_tracker": { SyncType: {} },
    "./operator_note": opNote,
    "./operator_config": opConfig,
    "./operator_file": opFile,
    "./operator_folder": opFolder,
    "./websocket_action": wsAction,
  }), {
    WebSocket: FakeWebSocket,
    window: windowObj,
  });

  const state = new SyncState();
  const metadata = new Map([
    ["lastNoteSyncTime", 123456],
    ["lastFileSyncTime", 234567],
    ["lastConfigSyncTime", 345678],
    ["lastFolderSyncTime", 456789],
  ]);
  const noteHashes = new Map();
  const configHashes = new Map();
  const configConfirmed = new Set();
  const folderMtimes = new Map();
  const adapterFiles = new Map();

  const plugin = Object.assign(state, {
    unloaded: false,
    syncState: state,
    manifest: { id: "fast-note-sync-rev", version: options.manifestVersion ?? "3.3.0" },
    runWsApi: "wss://sync.example.com",
    runApi: "https://sync.example.com",
    settings: {
      api: "https://sync.example.com",
      apiToken: "tok-1",
      vault: "main",
      syncEnabled: true,
      configSyncEnabled: true,
      protobufEnabled: true,
      readonlySyncEnabled: false,
      offlineDeleteSyncEnabled: true,
      offlineSyncStrategy: "manualMerge",
      ...options.settings,
    },
    getClientName: () => "TestDevice",
    updateStatusBar: (text) => { statusBarText = text; },
    statusBarManager: { updateConflictBadge: noop },
    menuManager: { ribbonIconStatus: true },
    app: {
      workspace: { getActiveFile: () => null },
      loadLocalStorage: (k) => storage.get(k) ?? null,
      saveLocalStorage: (k, v) => {
        if (v === null) storage.delete(k);
        else storage.set(k, v);
      },
      vault: {
        configDir: ".obsidian",
        getName: () => "main",
        getFileByPath: (p) => diskFiles.get(normalizePath(p)) ?? null,
        getAbstractFileByPath: (p) => diskFiles.get(normalizePath(p)) ?? folderEntries.get(normalizePath(p)) ?? null,
        getAllLoadedFiles: () => [...diskFiles.values(), ...folderEntries.values()],
        read: async (f) => {
          const entry = diskFiles.get(normalizePath(f.path));
          if (!entry) throw new Error("ENOENT");
          return String(entry.content);
        },
        readBinary: async (f) => {
          const entry = diskFiles.get(normalizePath(f.path));
          if (!entry) throw new Error("ENOENT");
          if (entry.content instanceof Uint8Array) {
            return entry.content.buffer.slice(entry.content.byteOffset, entry.content.byteOffset + entry.content.byteLength);
          }
          const enc = new TextEncoder().encode(String(entry.content));
          return enc.buffer;
        },
        modify: async (f, body) => {
          const entry = diskFiles.get(normalizePath(f.path));
          if (entry) {
            entry.content = body;
            entry.stat.size = Buffer.byteLength(body, "utf8");
          }
        },
        delete: async (f) => {
          diskFiles.delete(normalizePath(f.path));
          folderEntries.delete(normalizePath(f.path));
        },
        adapter: {
          exists: async (p) => configFiles.has(p) || adapterFiles.has(p),
          stat: async (p) => {
            const c = configFiles.get(p);
            if (c) return { type: "file", mtime: c.mtime, ctime: c.ctime, size: Buffer.byteLength(c.content, "utf8") };
            const f = diskFiles.get(normalizePath(p));
            if (f) return { type: "file", ...f.stat };
            return null;
          },
          read: async (p) => {
            if (configFiles.has(p)) return configFiles.get(p).content;
            if (adapterFiles.has(p)) return adapterFiles.get(p);
            throw new Error("ENOENT");
          },
          write: async (p, text) => { adapterFiles.set(p, text); },
          mkdir: async () => {},
          remove: async (p) => { configFiles.delete(p); adapterFiles.delete(p); },
          list: async () => ({ files: [], folders: [] }),
        },
      },
    },
    fileHashManager: {
      isReady: () => true,
      getPathHash: (p) => noteHashes.get(normalizePath(p)) ?? null,
      getSyncHash: (p) => noteHashes.get(normalizePath(p)) ?? null,
      getValidHash: (p) => noteHashes.get(normalizePath(p)) ?? null,
      getValidHashEntry: (p) => {
        const h = noteHashes.get(normalizePath(p));
        const f = diskFiles.get(normalizePath(p));
        return h ? { hash: h, size: f?.stat.size ?? 0, mtime: f?.stat.mtime ?? 0 } : null;
      },
      getAllPaths: () => [...noteHashes.keys()],
      setFileHash: (p, h) => noteHashes.set(normalizePath(p), h),
      removeFileHash: (p) => noteHashes.delete(normalizePath(p)),
      updatePath: (oldP, newP) => {
        const h = noteHashes.get(normalizePath(oldP));
        noteHashes.delete(normalizePath(oldP));
        if (h) noteHashes.set(normalizePath(newP), h);
      },
    },
    configHashManager: {
      isReady: () => true,
      getPathHash: (p) => configHashes.get(p) ?? null,
      setFileHash: (p, h) => configHashes.set(p, h),
      confirm: (p, h) => configConfirmed.add(`${p}:${h}`),
      removeFileHash: (p) => configHashes.delete(p),
      getAllPaths: () => [...configHashes.keys()],
    },
    folderSnapshotManager: {
      isReady: () => true,
      getAllPaths: () => [...folderMtimes.keys()],
      getMtime: (p) => folderMtimes.get(normalizePath(p)) ?? null,
      setFolderMtime: (p, t) => folderMtimes.set(normalizePath(p), t),
      setFolderMtimes: (m) => { for (const [k, v] of m) folderMtimes.set(normalizePath(k), v); },
      removeFolder: (p) => folderMtimes.delete(normalizePath(p)),
    },
    localStorageManager: {
      syncPathPrefix: "__virtual__/",
      getMetadata: (k) => metadata.get(k) ?? 0,
      setMetadata: (k, v) => metadata.set(k, v),
      savePending: noop,
      setConflictedPaths: noop,
      getStorageSnapshot: () => null,
    },
    lockManager: {
      withLock: async (_k, fn) => fn(),
      withRenameLocks: async (_a, _b, fn) => fn(),
    },
    concurrencyLimiter: {
      waitForSlot: async () => true,
      releaseSlot: noop,
      clear: noop,
      uploadDelay: () => 0,
    },
    progressTracker: new Proxy({
      getPhase: () => "idle",
      getLastActivityTime: () => Date.now(),
    }, {
      get: (target, prop) => (prop in target ? target[prop] : noop),
    }),
    smartSync: new Proxy({
      retryTransfer: (...args) => retryCalls.push(args),
      ackStructural: (p) => ackedStructural.push(p),
      protectLocal: () => false,
      requiresFullScan: () => false,
      begin: () => null,
      cursor: (_ctx, _kind, v) => v,
      configCandidates: () => null,
      holdRepair: () => false,
      recovering: () => false,
    }, {
      get: (target, prop) => (prop in target ? target[prop] : noop),
    }),
    resetSyncTasks: () => state.resetSession(),
    syncPageStateMap: new Map(),
    isIgnoredFile: () => false,
    addIgnoredFile: noop,
    removeIgnoredFile: noop,
    addIgnoredConfigFile: noop,
    removeIgnoredConfigFile: noop,
    recordSyncCompleted: noop,
    configManager: {
      flushPendingChanges: async () => {},
    },
    configConflictManager: {
      recorded: [],
      has: () => false,
      isBlocked: () => false,
      drop: async () => {},
      recordConflict: async (c) => { plugin.configConflictManager.recorded.push(c); },
    },
  });

  if (options.mobileDB) {
    plugin.app.appId = "mobile-test";
    windowObj.Capacitor = { isNativePlatform: () => true };
    windowObj.indexedDB = options.mobileDB;
    windowObj.require = options.mobileRequire;
  }
  if (options.profile) {
    const require = createRequire(import.meta.url);
    plugin.app.appId = options.appId;
    windowObj.require = id => id === "electron"
      ? { remote: { app: { getPath: () => options.profile } } } : require(id);
  }
  if (options.outbox) {
    const { SyncOutbox } = loadTs("lib/sync/sync_outbox.ts", commonReq({ "./operator_note": opNote, "./operator_file": opFile, "./operator_folder": opFolder }), { window: windowObj });
    plugin.syncOutbox = new SyncOutbox(plugin);
  }
  const wsManager = new wsManagerMod.WebSocketManager(plugin);
  wsManager.StartHandle = async () => { startHandleCalls++; };
  wsManager.SendMessage = async (action, data, before, after) => {
    before?.();
    sent.push({ action, data });
    after?.();
    return true;
  };
  wsManager.SendBinary = async (prefix, data) => {
    sent.push({ action: "BINARY", prefix, size: data.byteLength });
    return true;
  };
  plugin.websocket = wsManager;

  // Bind receiveOperators from real operatorMod into wsManager handler map
  for (const [k, v] of operatorMod.receiveOperators.entries()) {
    handlers.set(k, v);
  }

  return {
    plugin,
    state,
    wsManager,
    wsClientMod,
    opNote,
    opConfig,
    opFile,
    opFolder,
    operatorMod,
    singleFile: (accept = () => true) => loadTs("lib/sync/single_file.ts", commonReq({
      "./operator": operatorMod, "./operator_file": opFile, "./operator_note": opNote, "./operator_config": opConfig,
      "../../views/confirm-modal": { ConfirmModal: class {
        constructor(_, title, detail, yes, label, cancel, warning, no) {
          this.open = () => accept(title, detail) ? yes() : no();
        }
      } },
    })),
    conflictRes,
    statusBarMod,
    notices,
    logs,
    sent,
    createdSockets,
    storage,
    diskFiles,
    configFiles,
    folderEntries,
    adapterFiles,
    metadata,
    noteHashes,
    configHashes,
    configConfirmed,
    folderMtimes,
    retryCalls,
    ackedStructural,
    timers,
    openedVersionModals,
    getStatusBar: () => statusBarText,
    getCancelSyncCalls: () => cancelSyncCalls,
    getStartHandleCalls: () => startHandleCalls,
  };
}

// =========================================================================
// 3. Handshake (pv=3), Capability Negotiation & Reset on Close
// =========================================================================

test("pv=3 WebSocket URL, Authorization capability parsing, legacy 3.9.0 defaults, and capability reset on close", async () => {
  const h = createFullHarness();

  // Verify WS URL uses pv=3 & pb=1 / pb=0
  await h.wsManager.register();
  assert.equal(h.createdSockets.length, 1);
  assert.match(h.createdSockets[0].url, /&protocol=protobuf&pv=3&pb=1$/);

  h.wsManager.unRegister(false);
  h.plugin.settings.protobufEnabled = false;
  await h.wsManager.register();
  assert.match(h.createdSockets[1].url, /&protocol=protobuf&pv=3&pb=0$/);

  // Simulate vNext 3.10.0 Authorization ACK
  h.wsManager.client.isAuth = false;
  h.wsManager.handleStructuredMessage("Authorization", {
    code: 200,
    vault: "main",
    data: makeVNextCapabilities({
      commitProtocol: {
        enabled: true,
        version: 1,
        note: true,
        resource: true,
        requireNoteCommit: true,
        requireResourceCommit: false,
        tombstoneRevision: true,
      },
    }),
  });
  assert.equal(h.wsManager.isAuth, true);
  assert.equal(h.state.serverProtocolVersion, 3);
  assert.equal(h.state.serverSupportsClientOpId, true);
  assert.equal(h.state.serverSupportsConflictSnapshot, true);
  assert.equal(h.state.serverSupportsResourceHeads, true);
  assert.equal(h.state.serverCommitProtocol?.enabled, true);
  assert.equal(h.state.serverCommitProtocol?.requireNoteCommit, true);
  assert.equal(h.state.serverCommitProtocol?.requireResourceCommit, false);
  assert.equal(h.state.serverCommitProtocol?.tombstoneRevision, true);
  assert.equal(h.getStartHandleCalls(), 1);

  // Set versionBlocked before close, then trigger socket close:
  // capabilities MUST reset, while versionBlocked MUST survive close!
  h.state.versionBlocked = { reason: "CLIENT_VERSION_TOO_OLD", minClientVersion: "3.10.0", upgradeRequired: true };
  const activeWs = h.wsManager.client.ws;
  activeWs.onclose?.({ code: 1006, reason: "" });

  assert.equal(h.state.serverProtocolVersion, 0);
  assert.equal(h.state.serverSupportsClientOpId, false);
  assert.equal(h.state.serverSupportsConflictSnapshot, false);
  assert.equal(h.state.serverSupportsResourceHeads, false);
  assert.equal(h.state.serverCommitProtocol, null);
  assert.deepEqual(h.state.versionBlocked, {
    reason: "CLIENT_VERSION_TOO_OLD",
    minClientVersion: "3.10.0",
    upgradeRequired: true,
  });

  // Legacy 3.9.0 Authorization ACK (no vNext fields) leaves capabilities disabled cleanly
  h.wsManager.client.isAuth = false;
  h.wsManager.handleStructuredMessage("Authorization", {
    code: 200,
    vault: "main",
    data: { version: "3.9.0", syncWindow: true },
  });
  assert.equal(h.state.serverProtocolVersion, 0);
  assert.equal(h.state.serverSupportsClientOpId, false);
  assert.equal(h.state.serverSupportsResourceHeads, false);
  assert.equal(h.state.serverCommitProtocol, null);
  assert.equal(h.state.versionBlocked, null, "successful auth clears previous versionBlocked");
});

// =========================================================================
// 4. Safe Version Gate Blocked State (code 316, close 4426 / ClientVersionTooOld)
// =========================================================================

test("Safe Version Gate Blocked State stops reconnects without touching watermarks or local files", async () => {
  const h = createFullHarness();
  const note = new FakeTFile("important.md", "precious local content", 2000);
  h.diskFiles.set("important.md", note);
  h.state.pendingNoteModifies.set("important.md", "unsent-hash");
  h.state.activeSyncContext = "active-round-1";
  h.plugin.isSyncing = true;

  await h.wsManager.register();
  const ws = h.wsManager.client.ws;
  h.wsManager.client.isOpen = true;
  h.wsManager.client.isRegister = true;

  // Receive code 316 on Authorization
  h.wsManager.handleStructuredMessage("Authorization", {
    code: 316,
    status: false,
    message: "Client version too old",
    details: "CLIENT_VERSION_TOO_OLD",
    data: {
      reason: "CLIENT_VERSION_TOO_OLD",
      upgradeRequired: true,
      minClientVersion: "3.10.0",
      minProtocolVersion: 3,
      serverVersion: "3.10.0",
    },
  });

  assert.equal(h.state.versionBlocked?.reason, "CLIENT_VERSION_TOO_OLD");
  assert.equal(h.state.versionBlocked?.minClientVersion, "3.10.0");
  assert.equal(h.state.versionBlocked?.minProtocolVersion, 3);
  assert.equal(h.wsManager.isRegister, false, "auto-reconnect must be halted");
  assert.equal(h.getCancelSyncCalls(), 1, "active sync must be cancelled safely");
  assert.equal(h.getStatusBar(), "ui.status.version_blocked");
  assert.equal(h.notices.length, 1, "upgrade notice shown once");
  assert.match(h.notices[0].msg, /ui\.status\.version_blocked_notice/);
  assert.equal(h.notices[0].opts?.tone, "error");

  // Watermarks, local files, and pending queues MUST be completely untouched
  assert.equal(h.metadata.get("lastNoteSyncTime"), 123456);
  assert.equal(h.metadata.get("lastFileSyncTime"), 234567);
  assert.equal(h.metadata.get("lastConfigSyncTime"), 345678);
  assert.equal(h.metadata.get("lastFolderSyncTime"), 456789);
  assert.equal(h.diskFiles.get("important.md")?.content, "precious local content");
  assert.equal(h.state.pendingNoteModifies.get("important.md"), "unsent-hash");

  // Subsequent close frame 4426 / ClientVersionTooOld must NOT spam duplicate notices or schedule reconnect
  const timerCountBeforeClose = h.timers.size;
  ws.onclose?.({ code: 4426, reason: "ClientVersionTooOld" });
  assert.equal(h.notices.length, 1, "must not duplicate upgrade notice on follow-up close 4426");
  assert.equal(h.timers.size, timerCountBeforeClose, "must not schedule reconnect timer on close 4426");
  assert.equal(h.state.versionBlocked?.minClientVersion, "3.10.0");

  // StatusBarManager classifies ui.status.version_blocked as 'failed'
  const sb = new h.statusBarMod.StatusBarManager(h.plugin);
  assert.equal(sb.classifyTerminalText("ui.status.version_blocked"), "failed");

  // Also test WebSocketClient directly rejecting reconnect on close code 4426 alone (even empty reason)
  const h2 = createFullHarness();
  await h2.wsManager.register();
  h2.wsManager.client.isRegister = true;
  h2.wsManager.client.ws.onclose?.({ code: 4426, reason: "" });
  assert.equal(h2.timers.size, 0, "close code 4426 must clear connect timer and schedule zero reconnect timers");
  assert.equal(h2.wsManager.isRegister, false, "close code 4426 must disable auto-reconnect");
  assert.equal(h2.state.versionBlocked?.reason, "CLIENT_VERSION_TOO_OLD");

  // Code 316 on ClientInfo or regular error frame also triggers safe blocked state
  const h3 = createFullHarness();
  await h3.wsManager.register();
  h3.wsManager.client.isAuth = true;
  h3.wsManager.handleStructuredMessage("ClientInfo", {
    code: 316,
    status: false,
    details: "CLIENT_VERSION_TOO_OLD",
    data: { reason: "CLIENT_VERSION_TOO_OLD", minClientVersion: "3.11.0" },
  });
  assert.equal(h3.state.versionBlocked?.minClientVersion, "3.11.0");
  assert.equal(h3.wsManager.isRegister, false);

  // Manual register() clears versionBlocked so user can retry after upgrading / changing server
  await h3.wsManager.register();
  assert.equal(h3.state.versionBlocked, null);
});

// =========================================================================
// 5. Direct clientOpId Correlation Fast Path (vNext) vs Legacy 3.9.0 Fallback
// =========================================================================

test("Direct clientOpId fast path skips FIFO/path guessing on vNext server while preserving legacy 3.9.0 fallback", async () => {
  // --- Part A: vNext server (serverSupportsClientOpId = true) ---
  const h = createFullHarness();
  await h.wsManager.register();
  h.wsManager.client.isAuth = true;
  h.wsManager.client.isOpen = true;
  h.state.serverProtocolVersion = 3;
  h.state.serverSupportsClientOpId = true;

  // Note: send NoteModify, verify mismatched or missing clientOpId ACK is ignored; matching clientOpId settles
  const note = new FakeTFile("notes/a.md", "v1 body", 2000);
  h.diskFiles.set("notes/a.md", note);
  await h.opNote.noteModify(note, h.plugin);
  const sentNote = h.sent.find((m) => m.action === "NoteModify");
  assert.ok(sentNote?.data?.clientOpId, "noteModify should include clientOpId");

  // Missing clientOpId on vNext server MUST NOT settle
  h.opNote.receiveNoteModifyAck({ path: "notes/a.md", lastTime: 3000 }, h.plugin);
  assert.equal(h.state.pendingNoteSendSnapshots.has("notes/a.md"), true, "missing clientOpId must be ignored on vNext");

  // Wrong clientOpId MUST NOT settle
  h.opNote.receiveNoteModifyAck({ path: "notes/a.md", lastTime: 3000, clientOpId: "wrong-op" }, h.plugin);
  assert.equal(h.state.pendingNoteSendSnapshots.has("notes/a.md"), true, "wrong clientOpId must be ignored on vNext");

  // Matching clientOpId settles cleanly
  h.opNote.receiveNoteModifyAck({ path: "notes/a.md", lastTime: 3000, clientOpId: sentNote.data.clientOpId }, h.plugin);
  assert.equal(h.state.pendingNoteSendSnapshots.has("notes/a.md"), false, "matching clientOpId settles noteModify");

  // Folder delete: verify missing/wrong clientOpId does NOT pop FIFO queue on vNext
  const folder = new FakeTFolder("proj");
  await h.opFolder.folderDelete(folder, h.plugin);
  const sentFolderDel = h.sent.find((m) => m.action === "FolderDelete");
  assert.ok(sentFolderDel?.data?.clientOpId);
  h.opFolder.receiveFolderDeleteAck({ path: "proj" }, h.plugin); // missing clientOpId
  assert.equal(h.ackedStructural.includes("proj"), false, "missing clientOpId must not FIFO-settle folder delete on vNext");
  h.opFolder.receiveFolderDeleteAck({ path: "proj", clientOpId: sentFolderDel.data.clientOpId, lastTime: 5000 }, h.plugin);
  assert.equal(h.ackedStructural.includes("proj"), true, "matching clientOpId settles folder delete");

  // File delete: verify missing/wrong clientOpId does NOT settle on vNext
  const binFile = new FakeTFile("assets/pic.bin", new Uint8Array([1, 2, 3]), 2000);
  await h.opFile.fileDelete(binFile, h.plugin);
  const sentFileDel = h.sent.find((m) => m.action === "FileDelete");
  assert.ok(sentFileDel?.data?.clientOpId);
  h.opFile.receiveFileDeleteAck({ path: "assets/pic.bin" }, h.plugin);
  assert.equal(h.state.pendingFileDeleteAcks.has("assets/pic.bin"), true, "missing clientOpId must be ignored on vNext file delete");
  h.opFile.receiveFileDeleteAck({ path: "assets/pic.bin", clientOpId: sentFileDel.data.clientOpId, lastTime: 6000 }, h.plugin);
  assert.equal(h.state.pendingFileDeleteAcks.has("assets/pic.bin"), false);

  // Config modify: verify missing/wrong clientOpId does NOT settle on vNext
  h.configFiles.set(".obsidian/app.json", { content: '{"a":1}', mtime: 2000, ctime: 1000 });
  await h.opConfig.configModify(".obsidian/app.json", h.plugin);
  const sentCfg = h.sent.find((m) => m.action === "SettingModify");
  assert.ok(sentCfg?.data?.clientOpId);
  h.opConfig.receiveConfigModifyAck({ path: ".obsidian/app.json", lastTime: 7000 }, h.plugin);
  assert.equal(h.configConfirmed.size, 0, "missing clientOpId must be ignored on vNext config modify");
  h.opConfig.receiveConfigModifyAck({ path: ".obsidian/app.json", lastTime: 7000, clientOpId: sentCfg.data.clientOpId }, h.plugin);
  assert.equal(h.configConfirmed.size, 1, "matching clientOpId settles config modify");

  // --- Part B: Legacy 3.9.0 server (serverSupportsClientOpId = false) ---
  const legacy = createFullHarness();
  await legacy.wsManager.register();
  legacy.state.serverSupportsClientOpId = false;
  legacy.wsManager.client.isAuth = true;
  legacy.wsManager.client.isOpen = true;

  const legacyNote = new FakeTFile("legacy.md", "body", 2000);
  legacy.diskFiles.set("legacy.md", legacyNote);
  await legacy.opNote.noteModify(legacyNote, legacy.plugin);
  // Legacy server ACK omits clientOpId — must still settle cleanly!
  legacy.opNote.receiveNoteModifyAck({ path: "legacy.md", lastTime: 3000 }, legacy.plugin);
  assert.equal(legacy.state.pendingNoteSendSnapshots.has("legacy.md"), false, "legacy 3.9.0 ACK without clientOpId must still settle");

  const legacyFolder = new FakeTFolder("old-dir");
  await legacy.opFolder.folderDelete(legacyFolder, legacy.plugin);
  legacy.opFolder.receiveFolderDeleteAck({ path: "old-dir", lastTime: 4000 }, legacy.plugin);
  assert.equal(legacy.ackedStructural.includes("old-dir"), true, "legacy 3.9.0 folder FIFO fallback still works");
});

// =========================================================================
// 6. Conditional *Commit* Actions, Revision Caching, Tombstone Recreation & targetBaseHash
// =========================================================================

test("Conditional *Commit* actions across all 4 domains track revisions, recreate tombstones, and send targetBaseHash", async () => {
  const h = createFullHarness();
  await h.wsManager.register();
  h.wsManager.client.isOpen = true;
  h.wsManager.handleStructuredMessage("Authorization", {
    code: 200,
    vault: "main",
    data: makeVNextCapabilities(),
  });

  // --- 6a. Note: create -> update -> delete -> recreate tombstone -> rename onto tombstone ---
  const n1 = new FakeTFile("notes/doc.md", "v1", 2000, 1000);
  h.diskFiles.set("notes/doc.md", n1);
  await h.opNote.noteModify(n1, h.plugin);
  const noteCreate = h.sent.at(-1);
  assert.equal(noteCreate.action, wsAction.NoteCommit);
  assert.equal(noteCreate.data.baseHash, "absent");
  assert.equal("baseHashMissing" in noteCreate.data, false, "NoteCommit forbids baseHashMissing");
  assert.equal("createOnly" in noteCreate.data, false, "NoteCommit forbids createOnly");
  assert.equal("isConflictResolved" in noteCreate.data, false, "NoteCommit forbids isConflictResolved");

  const rev1 = vnextProtocol.computeRevision(3000, 2000, "v1");
  h.wsManager.handleStructuredMessage(wsAction.NoteCommitAck, {
    code: 200,
    status: true,
    vault: "main",
    data: { path: "notes/doc.md", lastTime: 3000, clientOpId: noteCreate.data.clientOpId, revision: rev1 },
  });
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "note", "notes/doc.md"), rev1);

  // Update uses cached rev1 directly without ResourceHeads
  n1.content = "v2";
  n1.stat.mtime = 3500;
  await h.opNote.noteModify(n1, h.plugin);
  const noteUpdate = h.sent.at(-1);
  assert.equal(noteUpdate.action, wsAction.NoteCommit);
  assert.equal(noteUpdate.data.baseHash, rev1);
  const rev2 = vnextProtocol.computeRevision(4000, 3500, "v2");
  h.wsManager.handleStructuredMessage(wsAction.NoteCommitAck, {
    code: 200,
    status: true,
    vault: "main",
    data: { path: "notes/doc.md", lastTime: 4000, clientOpId: noteUpdate.data.clientOpId, revision: rev2 },
  });

  // Delete sends NoteCommitDelete and caches tombstone deleted:5000
  h.diskFiles.delete("notes/doc.md");
  await h.opNote.noteDelete(n1, h.plugin);
  const noteDel = h.sent.at(-1);
  assert.equal(noteDel.action, wsAction.NoteCommitDelete);
  assert.equal(noteDel.data.baseHash, rev2);
  h.wsManager.handleStructuredMessage(wsAction.NoteCommitDeleteAck, {
    code: 200,
    status: true,
    vault: "main",
    data: { path: "notes/doc.md", lastTime: 5000, clientOpId: noteDel.data.clientOpId, revision: "deleted:5000" },
  });
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "note", "notes/doc.md"), "deleted:5000");

  // Recreating at the same path sends baseHash = "deleted:5000"
  const n1Reborn = new FakeTFile("notes/doc.md", "reborn", 6000, 6000);
  h.diskFiles.set("notes/doc.md", n1Reborn);
  await h.opNote.noteModify(n1Reborn, h.plugin);
  const noteRecreate = h.sent.at(-1);
  assert.equal(noteRecreate.action, wsAction.NoteCommit);
  assert.equal(noteRecreate.data.baseHash, "deleted:5000");
  const rev3 = vnextProtocol.computeRevision(6100, 6000, "reborn");
  h.wsManager.handleStructuredMessage(wsAction.NoteCommitAck, {
    code: 200,
    status: true,
    vault: "main",
    data: { path: "notes/doc.md", lastTime: 6100, clientOpId: noteRecreate.data.clientOpId, revision: rev3 },
  });

  // Rename onto an acknowledged tombstone target sends targetBaseHash = "deleted:7777"
  vnextProtocol.recordTombstoneRevision(h.plugin, "note", "notes/reused.md", 7777);
  const nRenamed = new FakeTFile("notes/reused.md", "reborn", 6000, 6000);
  h.diskFiles.delete("notes/doc.md");
  h.diskFiles.set("notes/reused.md", nRenamed);
  await h.opNote.noteRename(nRenamed, "notes/doc.md", h.plugin);
  const noteRen = h.sent.at(-1);
  assert.equal(noteRen.action, wsAction.NoteCommitRename);
  assert.equal(noteRen.data.oldPath, "notes/doc.md");
  assert.equal(noteRen.data.path, "notes/reused.md");
  assert.equal(noteRen.data.baseHash, rev3);
  assert.equal(noteRen.data.targetBaseHash, "deleted:7777");
  const rev4 = vnextProtocol.computeRevision(8000, 6000, "reborn");
  h.wsManager.handleStructuredMessage(wsAction.NoteCommitRenameAck, {
    code: 200,
    status: true,
    vault: "main",
    data: { path: "notes/reused.md", lastTime: 8000, clientOpId: noteRen.data.clientOpId, revision: rev4 },
  });
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "note", "notes/reused.md"), rev4);

  // --- 6b. Setting: SettingCommit (UTF-16 EncodeHash32 contentHash) & SettingCommitDelete ---
  h.configFiles.set(".obsidian/hotkeys.json", { content: '{"key":"中文"}', mtime: 2100, ctime: 2000 });
  await h.opConfig.configModify(".obsidian/hotkeys.json", h.plugin);
  const cfgCommit = h.sent.at(-1);
  assert.equal(cfgCommit.action, wsAction.SettingCommit);
  assert.equal(cfgCommit.data.baseHash, "absent");
  assert.equal(cfgCommit.data.contentHash, realHelpers.hashContent('{"key":"中文"}'));
  const cfgRev = vnextProtocol.computeRevision(2200, 2100, '{"key":"中文"}');
  h.wsManager.handleStructuredMessage(wsAction.SettingCommitAck, {
    code: 200,
    status: true,
    vault: "main",
    data: { path: ".obsidian/hotkeys.json", lastTime: 2200, clientOpId: cfgCommit.data.clientOpId, revision: cfgRev },
  });
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "setting", ".obsidian/hotkeys.json"), cfgRev);

  h.configFiles.delete(".obsidian/hotkeys.json");
  await h.opConfig.configDelete(".obsidian/hotkeys.json", h.plugin);
  const cfgDel = h.sent.at(-1);
  assert.equal(cfgDel.action, wsAction.SettingCommitDelete);
  assert.equal(cfgDel.data.baseHash, cfgRev);
  h.wsManager.handleStructuredMessage(wsAction.SettingCommitDeleteAck, {
    code: 200,
    status: true,
    vault: "main",
    data: { path: ".obsidian/hotkeys.json", lastTime: 2300, clientOpId: cfgDel.data.clientOpId, revision: "deleted:2300" },
  });
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "setting", ".obsidian/hotkeys.json"), "deleted:2300");

  // --- 6c. File: FileCommit manifest + FileCommitDelete + FileCommitRename ---
  const imgBytes = new Uint8Array([10, 20, 30, 40, 50]);
  const imgFile = new FakeTFile("assets/logo.png", imgBytes, 3000, 2500);
  h.diskFiles.set("assets/logo.png", imgFile);
  await h.opFile.fileModify(imgFile, h.plugin);
  const fileCommit = h.sent.at(-1);
  assert.equal(fileCommit.action, wsAction.FileCommit);
  assert.equal(fileCommit.data.baseHash, "absent");
  assert.equal(fileCommit.data.content, `5:${nodeSha256Hex(imgBytes)}`);
  assert.ok(fileCommit.data.clientOpId);
  const fileRev = vnextProtocol.computeRevision(3100, 3000, imgBytes);
  h.wsManager.handleStructuredMessage(wsAction.FileCommitAck, {
    code: 200,
    status: true,
    vault: "main",
    data: { path: "assets/logo.png", lastTime: 3100, clientOpId: fileCommit.data.clientOpId, revision: fileRev },
  });
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "file", "assets/logo.png"), fileRev);

  vnextProtocol.recordTombstoneRevision(h.plugin, "file", "assets/logo2.png", 9001);
  const imgRenamed = new FakeTFile("assets/logo2.png", imgBytes, 3000, 2500);
  h.diskFiles.delete("assets/logo.png");
  h.diskFiles.set("assets/logo2.png", imgRenamed);
  await h.opFile.fileRename(imgRenamed, "assets/logo.png", h.plugin);
  const fileRen = h.sent.at(-1);
  assert.equal(fileRen.action, wsAction.FileCommitRename);
  assert.equal(fileRen.data.baseHash, fileRev);
  assert.equal(fileRen.data.targetBaseHash, "deleted:9001");

  // --- 6d. Folder: FolderCommit (absent / deleted only) + FolderCommitDelete + FolderCommitRename ---
  const dir = new FakeTFolder("Archive");
  h.folderEntries.set("Archive", dir);
  await h.opFolder.folderModify(dir, h.plugin);
  const folderCommit = h.sent.at(-1);
  assert.equal(folderCommit.action, wsAction.FolderCommit);
  assert.equal(folderCommit.data.baseHash, "absent");
  assert.equal(folderCommit.data.content, "");
  assert.equal(folderCommit.data.contentHash, "");
  assert.ok(folderCommit.data.ctime > 0 && folderCommit.data.mtime > 0);
  const folderRev = vnextProtocol.computeRevision(4100, 4000, "");
  h.wsManager.handleStructuredMessage(wsAction.FolderCommitAck, {
    code: 200,
    status: true,
    vault: "main",
    data: { path: "Archive", lastTime: 4100, clientOpId: folderCommit.data.clientOpId, revision: folderRev },
  });
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "folder", "Archive"), folderRev);

  // Calling folderModify again on already-live cached folder is a clean no-op (no invalid FolderCommit with sha256 baseHash!)
  const sentBeforeRedundantFolder = h.sent.length;
  await h.opFolder.folderModify(dir, h.plugin);
  assert.equal(h.sent.length, sentBeforeRedundantFolder, "FolderCommit must not re-send with live sha256 baseHash");

  h.folderEntries.delete("Archive");
  await h.opFolder.folderDelete(dir, h.plugin);
  const folderDel = h.sent.at(-1);
  assert.equal(folderDel.action, wsAction.FolderCommitDelete);
  assert.equal(folderDel.data.baseHash, folderRev);
});

// =========================================================================
// 7. Lazy ResourceHeads Hydration, Deduplication & Divergent / Tombstone Safety
// =========================================================================

test("Lazy ResourceHeads deduplicates concurrent queries, bypasses activeSyncContext, and prevents silent overwrite/resurrection", async () => {
  const h = createFullHarness();
  await h.wsManager.register();
  h.wsManager.client.isOpen = true;
  h.wsManager.handleStructuredMessage("Authorization", {
    code: 200,
    vault: "main",
    data: makeVNextCapabilities(),
  });
  // Set an activeSyncContext to prove ResourceHeadsAck with custom context "rh-..." bypasses filtering!
  h.state.activeSyncContext = "unrelated-sync-round";

  const resourceHeadRequests = [];
  h.wsManager.SendMessage = async (action, data) => {
    h.sent.push({ action, data });
    if (action === wsAction.ResourceHeads) {
      resourceHeadRequests.push(data);
      const reqCtx = data.context;
      queueMicrotask(() => {
        h.wsManager.handleStructuredMessage(wsAction.ResourceHeadsAck, {
          code: 200,
          status: true,
          vault: "main",
          context: reqCtx,
          data: {
            items: [
              { path: "same.md", exists: true, deleted: false, revision: "sha256:" + "1".repeat(64), contentHash: "h-known" },
              { path: "diverged.md", exists: true, deleted: false, revision: "sha256:" + "2".repeat(64), contentHash: "h-remote-newer" },
              { path: "unseen-deleted.md", exists: false, deleted: true, revision: "deleted:9999", lastTime: 9999 },
            ],
          },
        });
      });
    }
    return true;
  };

  // Concurrent requests for the exact same uncached path deduplicate into ONE ResourceHeads RPC
  const [r1, r2] = await Promise.all([
    vnextProtocol.hydrateResourceHeads(h.plugin, "note", ["same.md", "diverged.md", "unseen-deleted.md"]),
    vnextProtocol.hydrateResourceHeads(h.plugin, "note", ["same.md"]),
  ]);
  assert.equal(resourceHeadRequests.length, 1, "concurrent ResourceHeads for overlapping paths must deduplicate");
  assert.equal(r1.get("same.md")?.revision, "sha256:" + "1".repeat(64));
  assert.equal(r2.get("same.md")?.revision, "sha256:" + "1".repeat(64));

  // Matching knownBaseHash adopts server revision
  const matchedBase = await vnextProtocol.resolveCommitBaseHash(h.plugin, "note", "same.md", "modify", "h-known");
  assert.equal(matchedBase.baseHash, "sha256:" + "1".repeat(64));

  // Diverged remote contentHash MUST NOT be blindly adopted on modify or delete
  const divergedModifyBase = await vnextProtocol.resolveCommitBaseHash(h.plugin, "note", "diverged.md", "modify", "h-old-local");
  assert.equal(divergedModifyBase.baseHash, "absent", "diverged remote note must not blindly adopt server revision");

  const divergedDeleteBase = await vnextProtocol.resolveCommitBaseHash(h.plugin, "note", "diverged.md", "delete", "h-old-local");
  assert.equal(divergedDeleteBase.baseHash, vnextProtocol.STALE_BASE_REVISION, "diverged delete must force structured REVISION_CHANGED");

  // Unacknowledged remote tombstone MUST NOT be silently adopted for modify/create (prevents silent resurrection!)
  const unseenDeletedBase = await vnextProtocol.resolveCommitBaseHash(h.plugin, "note", "unseen-deleted.md", "modify", "h-old-local");
  assert.equal(unseenDeletedBase.baseHash, "absent", "unacknowledged tombstone must not be silently adopted on modify");

  const unseenDeletedRenameBase = await vnextProtocol.resolveCommitBaseHash(h.plugin, "note", "unseen-deleted.md", "rename", "h-old-local");
  assert.equal(unseenDeletedRenameBase.baseHash, vnextProtocol.STALE_BASE_REVISION, "unacknowledged tombstone must not be silently adopted on rename");
});

// =========================================================================
// 8. Structured REVISION_CHANGED (ConflictSnapshot) & OP_ID_REUSED Handling
// =========================================================================

test("REVISION_CHANGED silent auto-converge (Note/Setting/File), divergent conflict handoff, delete convergence, tombstone safety, and OP_ID_REUSED", async () => {
  const h = createFullHarness();
  await h.wsManager.register();
  h.wsManager.client.isOpen = true;
  h.wsManager.handleStructuredMessage("Authorization", {
    code: 200,
    vault: "main",
    data: makeVNextCapabilities(),
  });

  // --- 8a. Note identical inline content -> silent auto-converge ---
  const identicalNote = new FakeTFile("notes/same.md", "identical body", 2000, 1000);
  h.diskFiles.set("notes/same.md", identicalNote);
  h.state.pendingNoteModifies.set("notes/same.md", "pending");
  await h.opNote.noteModify(identicalNote, h.plugin);
  const sameOpId = h.sent.at(-1).data.clientOpId;
  h.state.conflictedPaths.add("notes/same.md");
  const sameServerRev = "sha256:" + "a".repeat(64);

  h.wsManager.handleStructuredMessage(wsAction.NoteCommitAck, {
    code: 441,
    status: false,
    vault: "main",
    details: "REVISION_CHANGED",
    data: {
      path: "notes/same.md",
      clientOpId: sameOpId,
      reason: "REVISION_CHANGED",
      conflict: {
        cause: "modified",
        kind: "note",
        path: "notes/same.md",
        exists: true,
        deleted: false,
        revision: sameServerRev,
        lastTime: 5000,
        mtime: 4900,
        content: "identical body",
        contentHash: realHelpers.hashContent("identical body"),
        contentOmitted: false,
      },
    },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "note", "notes/same.md"), sameServerRev);
  assert.equal(h.state.pendingNoteModifies.has("notes/same.md"), false);
  assert.equal(h.state.conflictedPaths.has("notes/same.md"), false, "identical content auto-converges and drops conflict");
  assert.equal(h.notices.length, 0, "silent auto-converge shows zero user notices");

  // --- 8b. Setting identical inline content -> silent auto-converge ---
  h.configFiles.set(".obsidian/appearance.json", { content: '{"theme":"dark"}', mtime: 2100, ctime: 2000 });
  h.state.pendingConfigModifies.set(".obsidian/appearance.json", "pending");
  await h.opConfig.configModify(".obsidian/appearance.json", h.plugin);
  const cfgSameOpId = h.sent.at(-1).data.clientOpId;
  const cfgServerRev = "sha256:" + "b".repeat(64);

  h.wsManager.handleStructuredMessage(wsAction.SettingCommitAck, {
    code: 441,
    status: false,
    vault: "main",
    details: "REVISION_CHANGED",
    data: {
      path: ".obsidian/appearance.json",
      clientOpId: cfgSameOpId,
      reason: "REVISION_CHANGED",
      conflict: {
        cause: "already_exists",
        kind: "setting",
        path: ".obsidian/appearance.json",
        exists: true,
        deleted: false,
        revision: cfgServerRev,
        lastTime: 6000,
        mtime: 5900,
        content: '{"theme":"dark"}',
        contentHash: realHelpers.hashContent('{"theme":"dark"}'),
        contentOmitted: false,
      },
    },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "setting", ".obsidian/appearance.json"), cfgServerRev);
  assert.equal(h.state.pendingConfigModifies.has(".obsidian/appearance.json"), false);
  assert.equal(h.plugin.configConflictManager.recorded.length, 0);
  assert.equal(h.notices.length, 0);

  // --- 8c. File identical contentHash + size -> synchronous silent auto-converge ---
  const binBytes = new Uint8Array([7, 8, 9, 10]);
  const sameFile = new FakeTFile("assets/same.bin", binBytes, 3000, 2000);
  h.diskFiles.set("assets/same.bin", sameFile);
  h.state.pendingUploadHashes.set("assets/same.bin", "pending");
  await h.opFile.fileModify(sameFile, h.plugin);
  const fileSameSend = h.sent.at(-1);
  const fileServerRev = "sha256:" + "c".repeat(64);
  h.wsManager.handleStructuredMessage(wsAction.FileCommitAck, {
    code: 441,
    status: false,
    vault: "main",
    details: "REVISION_CHANGED",
    data: {
      path: "assets/same.bin",
      clientOpId: fileSameSend.data.clientOpId,
      reason: "REVISION_CHANGED",
      conflict: {
        cause: "modified",
        kind: "file",
        path: "assets/same.bin",
        exists: true,
        deleted: false,
        revision: fileServerRev,
        lastTime: 7000,
        mtime: 6900,
        size: 4,
        contentHash: fileSameSend.data.contentHash,
        contentOmitted: true,
      },
    },
  });
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "file", "assets/same.bin"), fileServerRev);
  assert.equal(h.state.pendingUploadHashes.has("assets/same.bin"), false);
  assert.equal(h.notices.length, 0, "identical attachment auto-converges silently");

  // --- 8d. Note divergent conflict -> hands off with authoritative serverRevision, resolves via NoteCommit ---
  const divNote = new FakeTFile("notes/div.md", "local divergent edit", 4000, 1000);
  h.diskFiles.set("notes/div.md", divNote);
  await h.opNote.noteModify(divNote, h.plugin);
  const divOpId = h.sent.at(-1).data.clientOpId;
  const divServerRev = "sha256:" + "d".repeat(64);
  const sentBeforeDiv = h.sent.length;

  h.wsManager.handleStructuredMessage(wsAction.NoteCommitAck, {
    code: 441,
    status: false,
    vault: "main",
    details: "REVISION_CHANGED",
    data: {
      path: "notes/div.md",
      clientOpId: divOpId,
      reason: "REVISION_CHANGED",
      conflict: {
        cause: "modified",
        kind: "note",
        path: "notes/div.md",
        exists: true,
        deleted: false,
        revision: divServerRev,
        lastTime: 8000,
        mtime: 7900,
        content: "remote divergent edit",
        contentHash: realHelpers.hashContent("remote divergent edit"),
        contentOmitted: false,
      },
    },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(h.state.conflictedPaths.has("notes/div.md"), true, "divergent note enters conflict resolution");
  assert.equal(h.sent.length, sentBeforeDiv, "must NOT auto-retry with same clientOpId on divergent conflict");
  assert.equal(h.retryCalls.length, 0, "must NOT schedule smartSync retry on REVISION_CHANGED");

  // Resolve conflict using resolveConflictWithContent: must send NoteCommit with baseHash = serverRevision (no isConflictResolved)
  const resolvedResult = await h.conflictRes.resolveConflictWithContent(
    h.plugin,
    {
      path: "notes/div.md",
      file: divNote,
      scope: "scope-1",
      localContent: "local divergent edit",
      serverContent: "remote divergent edit",
      serverHash: realHelpers.hashContent("remote divergent edit"),
      serverRevision: divServerRev,
    },
    "merged final body",
  );
  assert.equal(resolvedResult, "sent");
  const resolveSend = h.sent.at(-1);
  assert.equal(resolveSend.action, wsAction.NoteCommit);
  assert.equal(resolveSend.data.baseHash, divServerRev);
  assert.equal("isConflictResolved" in resolveSend.data, false, "NoteCommit resolution must not send legacy isConflictResolved");
  assert.notEqual(resolveSend.data.clientOpId, divOpId, "conflict resolution must use a fresh clientOpId");

  // --- 8e. Delete against not_found & already-deleted converges cleanly without error ---
  const delNote = new FakeTFile("notes/gone.md", "x", 1000);
  vnextProtocol.setCachedRevision(h.plugin, "note", "notes/gone.md", "sha256:" + "9".repeat(64));
  h.noteHashes.set("notes/gone.md", "h-x");
  await h.opNote.noteDelete(delNote, h.plugin);
  const delOpId = h.sent.at(-1).data.clientOpId;
  const noticesBeforeDel = h.notices.length;
  h.wsManager.handleStructuredMessage(wsAction.NoteCommitDeleteAck, {
    code: 441,
    status: false,
    vault: "main",
    details: "REVISION_CHANGED",
    data: {
      path: "notes/gone.md",
      clientOpId: delOpId,
      reason: "REVISION_CHANGED",
      conflict: {
        cause: "not_found",
        kind: "note",
        path: "notes/gone.md",
        exists: false,
        deleted: false,
        revision: "absent",
      },
    },
  });
  assert.equal(h.notices.length, noticesBeforeDel, "delete not_found converges cleanly without error notice");
  assert.equal(h.noteHashes.has("notes/gone.md"), false);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "note", "notes/gone.md"), undefined, "absent revision evicts stale cache entry");

  // Delete against an already-deleted remote tombstone also converges cleanly without false conflict notice
  const delNote2 = new FakeTFile("notes/already-deleted.md", "y", 1000);
  vnextProtocol.setCachedRevision(h.plugin, "note", "notes/already-deleted.md", "sha256:" + "8".repeat(64));
  h.noteHashes.set("notes/already-deleted.md", "h-y");
  await h.opNote.noteDelete(delNote2, h.plugin);
  const delOpId2 = h.sent.at(-1).data.clientOpId;
  h.wsManager.handleStructuredMessage(wsAction.NoteCommitDeleteAck, {
    code: 441,
    status: false,
    vault: "main",
    details: "REVISION_CHANGED",
    data: {
      path: "notes/already-deleted.md",
      clientOpId: delOpId2,
      reason: "REVISION_CHANGED",
      conflict: {
        cause: "deleted",
        kind: "note",
        path: "notes/already-deleted.md",
        exists: false,
        deleted: true,
        revision: "deleted:777888",
        lastTime: 777888,
      },
    },
  });
  assert.equal(h.notices.length, noticesBeforeDel, "concurrent double-delete converges silently without warning");
  assert.equal(h.noteHashes.has("notes/already-deleted.md"), false);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "note", "notes/already-deleted.md"), "deleted:777888");

  // --- 8f. Modify against deleted tombstone records deleted:<ts> and blocks silent resurrection ---
  const tombNote = new FakeTFile("notes/tomb.md", "edited offline", 2000);
  h.diskFiles.set("notes/tomb.md", tombNote);
  h.state.pendingNoteModifies.set("notes/tomb.md", "pending");
  await h.opNote.noteModify(tombNote, h.plugin);
  const tombOpId = h.sent.at(-1).data.clientOpId;
  const sentBeforeTomb = h.sent.length;
  h.wsManager.handleStructuredMessage(wsAction.NoteCommitAck, {
    code: 441,
    status: false,
    vault: "main",
    details: "REVISION_CHANGED",
    data: {
      path: "notes/tomb.md",
      clientOpId: tombOpId,
      reason: "REVISION_CHANGED",
      conflict: {
        cause: "deleted",
        kind: "note",
        path: "notes/tomb.md",
        exists: false,
        deleted: true,
        revision: "deleted:987654",
        lastTime: 987654,
      },
    },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "note", "notes/tomb.md"), "deleted:987654");
  assert.equal(h.sent.length, sentBeforeTomb, "must not silently resurrect tombstoned note");
  assert.equal(h.retryCalls.length, 0, "must not retry tombstoned note");
  assert.equal(h.state.pendingNoteModifies.has("notes/tomb.md"), false);

  // --- 8g. OP_ID_REUSED stops retrying immediately and cleans up state ---
  const reusedNote = new FakeTFile("notes/reused.md", "new text", 2000);
  h.diskFiles.set("notes/reused.md", reusedNote);
  await h.opNote.noteModify(reusedNote, h.plugin);
  const reusedOpId = h.sent.at(-1).data.clientOpId;
  h.wsManager.handleStructuredMessage(wsAction.NoteCommitAck, {
    code: 400,
    status: false,
    vault: "main",
    details: "OP_ID_REUSED",
    data: { path: "notes/reused.md", clientOpId: reusedOpId, reason: "OP_ID_REUSED" },
  });
  assert.equal(h.state.pendingNoteSendSnapshots.has("notes/reused.md"), false, "OP_ID_REUSED cleans up pending snapshot");
  assert.equal(h.retryCalls.length, 0, "OP_ID_REUSED must never schedule retry");
  assert.ok(h.logs.some((l) => l.kind === "addLog" && l.args[2] === "ui.log.conflict.op_id_reused"));
  assert.equal(h.logs.some((l) => l.kind === "addLog" && String(l.args[2]).includes("Operation ID reused")), false);
});

// =========================================================================
// 9. Strict Mode (requireNoteCommit / requireResourceCommit)
// =========================================================================

test("Strict commit mode sends direction='pull' and omits del* without enabling client-side mirror mode", async () => {
  const h = createFullHarness();
  await h.wsManager.register();
  h.wsManager.client.isOpen = true;
  h.wsManager.handleStructuredMessage("Authorization", {
    code: 200,
    vault: "main",
    data: makeVNextCapabilities({
      commitProtocol: {
        enabled: true,
        version: 1,
        note: true,
        resource: true,
        requireNoteCommit: true,
        requireResourceCommit: true,
        tombstoneRevision: true,
      },
    }),
  });

  // Seed stale local hashes so legacy mode would have emitted delNotes / delFiles / delFolders / delSettings
  h.noteHashes.set("removed.md", "h-old");
  h.noteHashes.set("removed.png", "h-old-bin");
  h.folderMtimes.set("removed-dir", 1000);
  h.configHashes.set(".obsidian/removed.json", "h-old-cfg");

  await h.operatorMod.handleSync(h.plugin, true);
  assert.equal(h.state.direction, undefined, "strict commit mode must NOT enable client-side mirror mode");

  const byAction = Object.fromEntries(h.sent.map((m) => [m.action, m.data]));
  assert.equal(byAction.NoteSync?.direction, "pull");
  assert.equal(byAction.NoteSync?.delNotes, undefined);
  assert.equal(byAction.FileSync?.direction, "pull");
  assert.equal(byAction.FileSync?.delFiles, undefined);
  assert.equal(byAction.FolderSync?.direction, "pull");
  assert.equal(byAction.FolderSync?.delFolders, undefined);
  assert.equal(byAction.SettingSync?.delSettings, undefined);

  // retrySingleFile (missing local file -> requestSinglePull) also carries direction: "pull" in strict commit mode
  h.state.activeSyncContext = null;
  h.plugin.isSyncing = false;
  h.sent.length = 0;
  await h.operatorMod.retrySingleFile(h.plugin, "single.md");
  assert.equal(h.sent[0]?.action, "NoteSync");
  assert.equal(h.sent[0]?.data?.direction, "pull");

  // Verify non-strict server still sends legacy del* normally (100% 3.9.0 compatible)
  const legacy = createFullHarness();
  await legacy.wsManager.register();
  legacy.wsManager.client.isAuth = true;
  legacy.wsManager.client.isOpen = true;
  legacy.noteHashes.set("removed.md", "h-old");
  legacy.noteHashes.set("removed.png", "h-old-bin");
  legacy.folderMtimes.set("removed-dir", 1000);
  await legacy.operatorMod.handleSync(legacy.plugin, true);
  const legacyByAction = Object.fromEntries(legacy.sent.map((m) => [m.action, m.data]));
  assert.equal(legacyByAction.NoteSync?.direction, undefined);
  assert.equal(legacyByAction.NoteSync?.delNotes?.[0]?.path, "removed.md");
  assert.equal(legacyByAction.FileSync?.direction, undefined);
  assert.equal(legacyByAction.FileSync?.delFiles?.[0]?.path, "removed.png");
  assert.equal(legacyByAction.FolderSync?.direction, undefined);
  assert.equal(legacyByAction.FolderSync?.delFolders?.[0]?.path, "removed-dir");
});

// =========================================================================
// 10. Client-side Server >= 3.10.0 Mandatory Upgrade Gate
// =========================================================================

test("Client-side server >= 3.10.0 detection blocks pre-3.3.0 plugins and opens VersionBlockedModal before sync", async () => {
  // Pure unit checks for checkServerVersionRequirement
  const b1 = vnextProtocol.checkServerVersionRequirement("3.10.0", "3.2.18", {});
  assert.equal(b1?.reason, "SERVER_REQUIRES_VNEXT_CLIENT");
  assert.equal(b1?.minClientVersion, "3.3.0");
  assert.equal(b1?.serverVersion, "3.10.0");

  const b2 = vnextProtocol.checkServerVersionRequirement("v3.10.2", "3.2.19", {});
  assert.equal(b2?.reason, "SERVER_REQUIRES_VNEXT_CLIENT");

  assert.equal(vnextProtocol.checkServerVersionRequirement("3.10.0", "3.3.0", {}), null, "3.3.0 allowed on 3.10.0");
  assert.equal(vnextProtocol.checkServerVersionRequirement("3.9.0", "3.2.18", {}), null, "3.2.18 allowed on 3.9.0");
  assert.equal(vnextProtocol.checkServerVersionRequirement("3.9.0", "3.3.0", {}), null, "3.3.0 allowed on 3.9.0");

  const b3 = vnextProtocol.checkServerVersionRequirement("3.11.0", "3.3.0", { minClientVersion: "3.4.0" });
  assert.equal(b3?.reason, "CLIENT_VERSION_TOO_OLD");
  assert.equal(b3?.minClientVersion, "3.4.0");

  const b4 = vnextProtocol.checkServerVersionRequirement("3.11.0", "3.3.0", { minProtocolVersion: 4 });
  assert.equal(b4?.reason, "PROTOCOL_VERSION_TOO_OLD");
  assert.equal(b4?.minProtocolVersion, 4);

  // Live Authorization flow on a pre-3.3.0 client connecting to a 3.10.0 hybrid server (no server-side 316)
  const oldClient = createFullHarness({ manifestVersion: "3.2.19" });
  await oldClient.wsManager.register();
  oldClient.wsManager.client.isOpen = true;
  oldClient.wsManager.client.isRegister = true;
  oldClient.wsManager.handleStructuredMessage("Authorization", {
    code: 200,
    vault: "main",
    data: makeVNextCapabilities({ version: "3.10.0" }),
  });

  assert.equal(oldClient.wsManager.client.isAuth, false, "must NOT mark isAuth when blocked by 3.10 gate");
  assert.equal(oldClient.getStartHandleCalls(), 0, "must NOT start sync when blocked by 3.10 gate");
  assert.equal(oldClient.wsManager.isRegister, false, "must stop auto-reconnect");
  assert.equal(oldClient.state.versionBlocked?.reason, "SERVER_REQUIRES_VNEXT_CLIENT");
  assert.equal(oldClient.state.versionBlocked?.minClientVersion, "3.3.0");
  assert.equal(oldClient.openedVersionModals.length, 1, "must open VersionBlockedModal once");
  assert.equal(oldClient.openedVersionModals[0]?.serverVersion, "3.10.0");

  // 3.3.0 client connecting to 3.10.0 succeeds cleanly and opens zero upgrade modals
  const vnextClient = createFullHarness({ manifestVersion: "3.3.0" });
  await vnextClient.wsManager.register();
  vnextClient.wsManager.client.isOpen = true;
  vnextClient.wsManager.handleStructuredMessage("Authorization", {
    code: 200,
    vault: "main",
    data: makeVNextCapabilities({ version: "3.10.0" }),
  });
  assert.equal(vnextClient.wsManager.client.isAuth, true);
  assert.equal(vnextClient.getStartHandleCalls(), 1);
  assert.equal(vnextClient.state.versionBlocked, null);
  assert.equal(vnextClient.openedVersionModals.length, 0);
});

// =========================================================================
// 11. VersionBlockedModal In-Place Upgrade, Release Link & StatusBar Click
// =========================================================================

test("VersionBlockedModal renders clickable release link, falls back to /api/version on GitHub 403, and StatusBar reopens modal", async () => {
  const requests = [];
  const openedUrls = [];
  const notices = [];
  let upgradeArgs = null;

  const makeEl = (tag, opts = {}) => {
    const el = {
      tag,
      text: opts.text ?? "",
      href: opts.href ?? "",
      cls: opts.cls ?? "",
      attr: opts.attr ?? {},
      children: [],
      listeners: new Map(),
      classes: new Set((opts.cls ?? "").split(/\s+/).filter(Boolean)),
      dataset: {},
      setText(t) { this.text = t; this.textContent = t; },
      empty() { this.children.length = 0; },
      createEl(childTag, childOpts) {
        const c = makeEl(childTag, childOpts);
        this.children.push(c);
        return c;
      },
      createSpan(arg) {
        const c = makeEl("span", typeof arg === "string" ? { cls: arg } : (arg || {}));
        this.children.push(c);
        return c;
      },
      createDiv(arg) {
        const c = makeEl("div", typeof arg === "string" ? { cls: arg } : (arg || {}));
        this.children.push(c);
        return c;
      },
      addClass(c) { for (const k of c.split(/\s+/).filter(Boolean)) this.classes.add(k); },
      removeClass(c) { for (const k of c.split(/\s+/).filter(Boolean)) this.classes.delete(k); },
      hasClass(c) { return this.classes.has(c); },
      toggleClass(c, on) { if (on) this.classes.add(c); else this.classes.delete(c); },
      setAttribute(k, v) { this.attr[k] = v; },
      getAttribute(k) { return this.attr[k] ?? null; },
      hasAttribute(k) { return k in this.attr; },
      removeAttribute(k) { delete this.attr[k]; },
      setCssProps: noop,
      addEventListener(ev, fn) { this.listeners.set(ev, fn); },
      remove: noop,
    };
    return el;
  };

  const buttons = [];
  class FakeModal {
    constructor(app) {
      this.app = app;
      this.titleEl = makeEl("div");
      this.contentEl = makeEl("div");
      this.closed = false;
    }
    open() { this.onOpen(); }
    close() { this.closed = true; this.onClose(); }
    onOpen() {}
    onClose() {}
  }
  class FakeSetting {
    constructor(parent) { this.parent = parent; }
    addButton(cb) {
      const btn = {
        text: "",
        cta: false,
        onClickFn: null,
        buttonEl: { disabled: false },
        setButtonText(t) { this.text = t; return this; },
        setCta() { this.cta = true; return this; },
        onClick(fn) { this.onClickFn = fn; return this; },
      };
      cb(btn);
      buttons.push(btn);
      return this;
    }
  }

  const versionMgrMod = loadTs("lib/utils/version_manager.ts", (id) => {
    switch (id) {
      case "obsidian":
        return {
          normalizePath,
          requestUrl: async (opts) => {
            requests.push(opts.url);
            if (opts.url.includes("api.github.com")) {
              return { status: 403, json: { message: "API rate limit exceeded" } };
            }
            if (opts.url.endsWith("/api/version")) {
              return { status: 200, json: { status: true, data: { pluginVersionNewName: "3.3.0" } } };
            }
            return { status: 404, json: {} };
          },
        };
      case "fflate": return { unzipSync: () => ({}) };
      case "./helpers":
        return {
          dump: noop,
          getPluginDir: () => ".obsidian/plugins/fast-note-sync-rev",
          isVersionNew: realHelpers.isVersionNew,
          showSyncNotice: (m, _d, o) => notices.push({ m, o }),
        };
      case "../../i18n/lang": return { $: (k, p) => p ? `${k}:${JSON.stringify(p)}` : k, getLocale: () => "zh-CN" };
      default: throw new Error(`Unexpected require in version_manager: ${id}`);
    }
  });

  const modalMod = loadTs("views/version-blocked-modal.ts", (id) => {
    switch (id) {
      case "./upgrade-progress": return loadTs("views/upgrade-progress.ts", () => ({}));
      case "obsidian": return { Modal: FakeModal, Setting: FakeSetting };
      case "../i18n/lang": return { $: (k, p) => p ? `${k}:${JSON.stringify(p)}` : k };
      case "../lib/utils/helpers":
        return {
          dumpError: noop,
          isVersionNew: realHelpers.isVersionNew,
          showSyncNotice: (m, _d, o) => notices.push({ m, o }),
        };
      default: throw new Error(`Unexpected require in version-blocked-modal: ${id}`);
    }
  }, {
    window: { open: (u) => openedUrls.push(u), setTimeout, clearTimeout },
    AbortController,
  });

  const fakeMeta = new Map();
  const fakePlugin = {
    manifest: { id: "fast-note-sync-rev", version: "3.2.19" },
    settings: { api: "https://sync.example.com", updateSource: "altered" },
    localStorageManager: {
      getMetadata: (k) => fakeMeta.get(k) ?? "",
      setMetadata: (k, v) => fakeMeta.set(k, v),
    },
    menuManager: { refreshUpgradeBadge: noop },
    syncState: { versionBlocked: null },
  };
  const vm = new versionMgrMod.VersionManager(fakePlugin);
  vm.upgradePlugin = async (onProgress, signal, tagOverride) => {
    upgradeArgs = { signal, tagOverride };
    onProgress("downloading");
  };
  fakePlugin.versionManager = vm;

  const blocked = { reason: "SERVER_REQUIRES_VNEXT_CLIENT", minClientVersion: "3.3.0", minProtocolVersion: 3, serverVersion: "3.10.0", upgradeRequired: true };
  const modal = new modalMod.VersionBlockedModal({}, fakePlugin, blocked);
  modal.open();

  // Verify clickable release link is rendered directly inside modal body
  const allLinks = modal.contentEl.children.flatMap((c) => c.children).filter((c) => c.tag === "a");
  assert.equal(allLinks.length, 1, "modal must render clickable release link");
  assert.equal(allLinks[0].href, "https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases");

  // Click open-releases button
  const releaseBtn = buttons.find((b) => b.text === "ui.version_blocked.open_releases");
  assert.ok(releaseBtn);
  releaseBtn.onClickFn();
  assert.equal(openedUrls[0], "https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases");

  // Click CTA in-place upgrade button -> GitHub 403 falls back cleanly to /api/version -> upgrades to 3.3.0
  const upgradeBtn = buttons.find((b) => b.cta);
  assert.ok(upgradeBtn);
  upgradeBtn.onClickFn();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(requests.some((u) => u.includes("api.github.com/repos/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases/latest")));
  assert.ok(requests.some((u) => u === "https://sync.example.com/api/version"));
  assert.equal(upgradeArgs?.tagOverride, "3.3.0");
  assert.ok(upgradeArgs?.signal instanceof AbortSignal);
  assert.equal(modal.closed, true, "modal closes after successful in-place upgrade");

  // Verify StatusBarManager reopens VersionBlockedModal when clicked in blocked state
  const h = createFullHarness({ manifestVersion: "3.2.19" });
  const sbItem = makeEl("div");
  let logOpens = 0;
  h.plugin.addStatusBarItem = () => sbItem;
  h.plugin.activateLogView = async () => { logOpens++; };
  const sb = new h.statusBarMod.StatusBarManager(h.plugin);
  sb.init();
  h.state.versionBlocked = blocked;
  sb.update("ui.status.version_blocked");
  assert.equal(sbItem.getAttribute("title"), "ui.version_blocked.title");
  sbItem.listeners.get("click")?.();
  assert.equal(h.openedVersionModals.length, 1, "clicking blocked status bar reopens VersionBlockedModal");
  assert.equal(logOpens, 0, "must not open log view when versionBlocked is active");
  h.state.versionBlocked = null;
  sbItem.listeners.get("click")?.();
  assert.equal(logOpens, 1, "clicking unblocked status bar opens log view normally");
});

// =========================================================================
// 12. receiveFileUploadAck Sync-Round Compatibility on vNext Servers
// =========================================================================

test("receiveFileUploadAck accepts server-initiated FileSync upload ACKs without clientOpId while enforcing clientOpId on FileCommit", async () => {
  const h = createFullHarness({ manifestVersion: "3.3.0" });
  h.state.serverProtocolVersion = 3;
  h.state.serverSupportsClientOpId = true;

  // Case A: Server-initiated FileSync upload (snapshot has no clientOpId) -> ACK without clientOpId MUST succeed!
  const file = new FakeTFile("assets/sync-round.png", new Uint8Array([1, 2, 3, 4]), 5000);
  h.diskFiles.set("assets/sync-round.png", file);
  h.state.pendingFileSendSnapshots.set("assets/sync-round.png", {
    hash: "h-sync-1",
    mtime: 5000,
    size: 4,
    context: "sync-ctx-1",
  });
  h.state.pendingUploadHashes.set("assets/sync-round.png", "h-sync-1");
  h.state.pendingFilePushPaths.set("assets/sync-round.png", undefined);

  const syncRev = vnextProtocol.computeRevision(6000, 5000, new Uint8Array([1, 2, 3, 4]));
  h.opFile.receiveFileUploadAck({ path: "assets/sync-round.png", lastTime: 6000, revision: syncRev }, h.plugin);
  assert.equal(h.state.pendingFileSendSnapshots.has("assets/sync-round.png"), false, "sync-round FileUploadAck must settle");
  assert.equal(h.noteHashes.get("assets/sync-round.png"), "h-sync-1");
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "file", "assets/sync-round.png"), syncRev);

  // Case B: Client-initiated FileCommit (snapshot carries clientOpId) -> ACK missing clientOpId MUST be ignored!
  const file2 = new FakeTFile("assets/commit.png", new Uint8Array([5, 6, 7]), 7000);
  h.diskFiles.set("assets/commit.png", file2);
  h.state.pendingFileSendSnapshots.set("assets/commit.png", {
    hash: "h-commit-1",
    mtime: 7000,
    size: 3,
    clientOpId: "file-op-99",
  });
  h.state.pendingUploadHashes.set("assets/commit.png", "h-commit-1");

  h.opFile.receiveFileUploadAck({ path: "assets/commit.png", lastTime: 8000 }, h.plugin);
  assert.equal(h.state.pendingFileSendSnapshots.has("assets/commit.png"), true, "missing clientOpId must NOT settle client-initiated FileCommit");

  const commitRev = vnextProtocol.computeRevision(8000, 7000, new Uint8Array([5, 6, 7]));
  h.opFile.receiveFileUploadAck({ path: "assets/commit.png", lastTime: 8000, clientOpId: "file-op-99", revision: commitRev }, h.plugin);
  assert.equal(h.state.pendingFileSendSnapshots.has("assets/commit.png"), false, "matching clientOpId settles FileCommitAck");
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "file", "assets/commit.png"), commitRev);
});

// =========================================================================
// 13. Nested FolderCommit Top-Down Ordering, Batch Order & Silent parent_missing Auto-Heal
// =========================================================================

test("Nested folderModify commits missing ancestors top-down, keeps cached fast path zero-overhead, and sorts batch FolderSync top-down", async () => {
  const h = createFullHarness({ manifestVersion: "3.3.0" });
  await h.wsManager.register();
  h.wsManager.client.isOpen = true;
  h.wsManager.handleStructuredMessage("Authorization", {
    code: 200,
    vault: "main",
    data: makeVNextCapabilities(),
  });

  const serverFolders = new Set();
  const folderCommits = [];
  let revSeq = 1000;
  h.wsManager.SendMessage = async (action, data, before, after) => {
    before?.();
    h.sent.push({ action, data });
    after?.();
    if (action === wsAction.FolderCommit) {
      folderCommits.push(data.path);
      const parts = data.path.split("/");
      const parent = parts.length > 1 ? parts.slice(0, -1).join("/") : "";
      queueMicrotask(() => {
        if (parent && !serverFolders.has(parent)) {
          h.wsManager.handleStructuredMessage(wsAction.FolderCommitAck, {
            code: 441,
            status: false,
            vault: "main",
            details: "REVISION_CHANGED",
            data: {
              path: data.path,
              clientOpId: data.clientOpId,
              reason: "REVISION_CHANGED",
              conflict: {
                cause: "parent_missing",
                kind: "folder",
                path: parent,
                exists: false,
                deleted: false,
                revision: "absent",
              },
            },
          });
          return;
        }
        serverFolders.add(data.path);
        const ts = ++revSeq;
        h.wsManager.handleStructuredMessage(wsAction.FolderCommitAck, {
          code: 200,
          status: true,
          vault: "main",
          data: {
            path: data.path,
            lastTime: ts,
            clientOpId: data.clientOpId,
            revision: vnextProtocol.computeRevision(ts, ts, ""),
          },
        });
      });
    }
    return true;
  };

  // (a) Brand-new 3-level nested folder: Projects/Alpha/Sub -> commits Projects, then Projects/Alpha, then Projects/Alpha/Sub
  const fProjects = new FakeTFolder("Projects");
  const fAlpha = new FakeTFolder("Projects/Alpha");
  const fSub = new FakeTFolder("Projects/Alpha/Sub");
  h.folderEntries.set("Projects", fProjects);
  h.folderEntries.set("Projects/Alpha", fAlpha);
  h.folderEntries.set("Projects/Alpha/Sub", fSub);

  await h.opFolder.folderModify(fSub, h.plugin);
  await new Promise((r) => setTimeout(r, 15));

  assert.deepEqual(folderCommits, ["Projects", "Projects/Alpha", "Projects/Alpha/Sub"]);
  assert.equal(vnextProtocol.isLiveRevision(vnextProtocol.getCachedRevision(h.plugin, "folder", "Projects")), true);
  assert.equal(vnextProtocol.isLiveRevision(vnextProtocol.getCachedRevision(h.plugin, "folder", "Projects/Alpha")), true);
  assert.equal(vnextProtocol.isLiveRevision(vnextProtocol.getCachedRevision(h.plugin, "folder", "Projects/Alpha/Sub")), true);
  assert.equal(h.logs.filter((l) => l.kind === "addLog" && l.args[3] === "error").length, 0);
  assert.equal(h.notices.length, 0);

  // (b) Fast path: sibling under already-live cached ancestors sends ONLY the child FolderCommit (0 ancestor RPCs)
  folderCommits.length = 0;
  const fSub2 = new FakeTFolder("Projects/Alpha/Sub2");
  h.folderEntries.set("Projects/Alpha/Sub2", fSub2);
  await h.opFolder.folderModify(fSub2, h.plugin);
  await new Promise((r) => setTimeout(r, 15));

  assert.deepEqual(folderCommits, ["Projects/Alpha/Sub2"], "cached live ancestors must take zero-overhead fast path");
  assert.equal(vnextProtocol.isLiveRevision(vnextProtocol.getCachedRevision(h.plugin, "folder", "Projects/Alpha/Sub2")), true);

  // (c) Batch FolderSync orders folders top-down by depth even when input list is reversed/shuffled
  h.state.activeSyncContext = "ctx-order";
  const batchSent = [];
  h.wsManager.SendMessage = async (action, data, before, after) => {
    before?.();
    batchSent.push({ action, data });
    after?.();
    return true;
  };
  await h.operatorMod.handleRequestSend(
    h.plugin,
    "note",
    { context: "ctx-order", lastTime: 0, notes: [], delNotes: [], missingNotes: [] },
    { context: "ctx-order", lastTime: 0, files: [], delFiles: [], missingFiles: [] },
    { context: "ctx-order", lastTime: 0, configs: [], delConfigs: [], missingConfigs: [] },
    {
      context: "ctx-order",
      lastTime: 0,
      folders: [
        { path: "Deep/B/C", pathHash: "h3" },
        { path: "Zeta/Child", pathHash: "h5" },
        { path: "Deep/B", pathHash: "h2" },
        { path: "Zeta", pathHash: "h4" },
        { path: "Deep", pathHash: "h1" },
      ],
      delFolders: [],
      missingFolders: [],
    },
  );
  const folderSyncMsg = batchSent.find((m) => m.action === "FolderSync");
  assert.ok(folderSyncMsg, "FolderSync batch message sent");
  assert.deepEqual(
    Array.from(folderSyncMsg.data.folders, (f) => f.path),
    ["Deep", "Zeta", "Deep/B", "Zeta/Child", "Deep/B/C"],
    "FolderSync batch upload must order parents strictly before descendants",
  );
});

test("FolderCommitAck parent_missing silently auto-heals missing parent and bounds retries to max 2 attempts", async () => {
  const h = createFullHarness({ manifestVersion: "3.3.0" });
  await h.wsManager.register();
  h.wsManager.client.isOpen = true;
  h.wsManager.handleStructuredMessage("Authorization", {
    code: 200,
    vault: "main",
    data: makeVNextCapabilities(),
  });

  // --- Case A: Stale local cache causes child FolderCommit to hit parent_missing -> silent auto-heal succeeds ---
  const fTree = new FakeTFolder("Tree");
  const fBranch = new FakeTFolder("Tree/Branch");
  const fLeaf = new FakeTFolder("Tree/Branch/Leaf");
  h.folderEntries.set("Tree", fTree);
  h.folderEntries.set("Tree/Branch", fBranch);
  h.folderEntries.set("Tree/Branch/Leaf", fLeaf);

  // Local client thinks Tree & Tree/Branch are live, but server is missing Tree/Branch!
  vnextProtocol.setCachedRevision(h.plugin, "folder", "Tree", vnextProtocol.computeRevision(100, 100, ""));
  vnextProtocol.setCachedRevision(h.plugin, "folder", "Tree/Branch", vnextProtocol.computeRevision(101, 101, ""));

  const serverFolders = new Set(["Tree"]);
  const commits = [];
  let seq = 2000;
  h.wsManager.SendMessage = async (action, data, before, after) => {
    before?.();
    h.sent.push({ action, data });
    after?.();
    if (action === wsAction.FolderCommit) {
      commits.push({ path: data.path, clientOpId: data.clientOpId, baseHash: data.baseHash });
      const parts = data.path.split("/");
      const parent = parts.length > 1 ? parts.slice(0, -1).join("/") : "";
      queueMicrotask(() => {
        if (parent && !serverFolders.has(parent)) {
          h.wsManager.handleStructuredMessage(wsAction.FolderCommitAck, {
            code: 441,
            status: false,
            vault: "main",
            details: "REVISION_CHANGED",
            data: {
              path: data.path,
              clientOpId: data.clientOpId,
              reason: "REVISION_CHANGED",
              conflict: {
                cause: "parent_missing",
                kind: "folder",
                path: parent,
                exists: false,
                deleted: false,
                revision: "absent",
              },
            },
          });
          return;
        }
        serverFolders.add(data.path);
        const ts = ++seq;
        h.wsManager.handleStructuredMessage(wsAction.FolderCommitAck, {
          code: 200,
          status: true,
          vault: "main",
          data: {
            path: data.path,
            lastTime: ts,
            clientOpId: data.clientOpId,
            revision: vnextProtocol.computeRevision(ts, ts, ""),
          },
        });
      });
    }
    return true;
  };

  h.logs.length = 0;
  await h.opFolder.folderModify(fLeaf, h.plugin);
  await new Promise((r) => setTimeout(r, 25));

  assert.deepEqual(
    commits.map((c) => c.path),
    ["Tree/Branch/Leaf", "Tree/Branch", "Tree/Branch/Leaf"],
    "child hits parent_missing, auto-heal commits missing parent, then retries child",
  );
  assert.notEqual(commits[0].clientOpId, commits[2].clientOpId, "retried child commit must use fresh clientOpId");
  assert.equal(serverFolders.has("Tree/Branch"), true);
  assert.equal(serverFolders.has("Tree/Branch/Leaf"), true);
  assert.equal(vnextProtocol.isLiveRevision(vnextProtocol.getCachedRevision(h.plugin, "folder", "Tree/Branch/Leaf")), true);
  assert.equal(h.logs.filter((l) => l.kind === "addLog" && l.args[3] === "error").length, 0, "silent auto-heal must log zero errors");
  assert.equal(
    h.logs.filter((l) => l.kind === "received" && l.args[0] === wsAction.FolderCommitAck && l.args[1]?.code === 441).length,
    0,
    "transient parent_missing must not pollute logReceivedMessage with a scary 441 error",
  );
  assert.equal(h.notices.length, 0, "silent auto-heal must show zero notices");

  // --- Case B: Persistent parent_missing stops cleanly after max 2 auto-heal attempts (no infinite loop) ---
  const fLoopParent = new FakeTFolder("Loop");
  const fLoopChild = new FakeTFolder("Loop/Child");
  h.folderEntries.set("Loop", fLoopParent);
  h.folderEntries.set("Loop/Child", fLoopChild);
  vnextProtocol.setCachedRevision(h.plugin, "folder", "Loop", vnextProtocol.computeRevision(300, 300, ""));

  const loopCommits = [];
  h.wsManager.SendMessage = async (action, data, before, after) => {
    before?.();
    after?.();
    if (action === wsAction.FolderCommit) {
      loopCommits.push(data.path);
      queueMicrotask(() => {
        if (data.path === "Loop") {
          const ts = ++seq;
          h.wsManager.handleStructuredMessage(wsAction.FolderCommitAck, {
            code: 200,
            status: true,
            vault: "main",
            data: { path: "Loop", lastTime: ts, clientOpId: data.clientOpId, revision: vnextProtocol.computeRevision(ts, ts, "") },
          });
        } else {
          // Server persistently rejects Loop/Child with parent_missing
          h.wsManager.handleStructuredMessage(wsAction.FolderCommitAck, {
            code: 441,
            status: false,
            vault: "main",
            details: "REVISION_CHANGED",
            data: {
              path: "Loop/Child",
              clientOpId: data.clientOpId,
              reason: "REVISION_CHANGED",
              conflict: {
                cause: "parent_missing",
                kind: "folder",
                path: "Loop",
                exists: false,
                deleted: false,
                revision: "absent",
              },
            },
          });
        }
      });
    }
    return true;
  };

  h.logs.length = 0;
  await h.opFolder.folderModify(fLoopChild, h.plugin);
  await new Promise((r) => setTimeout(r, 40));

  const childAttempts = loopCommits.filter((p) => p === "Loop/Child").length;
  const parentHealCommits = loopCommits.filter((p) => p === "Loop").length;
  assert.equal(childAttempts, 3, "bounded retry: 1 initial attempt + max 2 auto-heal retries");
  assert.equal(parentHealCommits, 2, "auto-heal commits missing parent at most 2 times");
  const finalErrorLogs = h.logs.filter((l) => l.kind === "addLog" && l.args[3] === "error");
  assert.equal(finalErrorLogs.length, 1, "logs single localized error only after retries are exhausted");
  assert.equal(finalErrorLogs[0].args[2], "ui.log.conflict.parent_missing");
});

test("Nested folder delete waits for descendant note/file/subfolder deletes and commits strictly bottom-up with zero errors", async () => {
  const h = createFullHarness({ manifestVersion: "3.3.0" });
  await h.wsManager.register();
  h.wsManager.client.isOpen = true;
  h.wsManager.handleStructuredMessage("Authorization", {
    code: 200,
    vault: "main",
    data: makeVNextCapabilities(),
  });

  // Seed live server state for a realistic nested docs tree (e.g. docs/ch1/edit.assets/*.png + edit.md)
  const serverNotes = new Set(["docs/ch1/edit.md"]);
  const serverFiles = new Set(["docs/ch1/edit.assets/1.png", "docs/ch1/edit.assets/2.png"]);
  const serverFolders = new Set(["docs", "docs/ch1", "docs/ch1/edit.assets"]);

  for (const p of serverNotes) {
    vnextProtocol.setCachedRevision(h.plugin, "note", p, vnextProtocol.computeRevision(100, 100, "md"));
  }
  for (const p of serverFiles) {
    vnextProtocol.setCachedRevision(h.plugin, "file", p, vnextProtocol.computeRevision(100, 100, new Uint8Array([1])));
  }
  for (const p of serverFolders) {
    vnextProtocol.setCachedRevision(h.plugin, "folder", p, vnextProtocol.computeRevision(100, 100, ""));
  }

  const wireOrder = [];
  let seq = 2000;
  h.wsManager.SendMessage = async (action, data, _obsolete, beforeSend) => {
    beforeSend?.();
    wireOrder.push(`${action}:${data.path}`);
    // Simulate realistic async server latency (file/note deletes take slightly longer than folder deletes)
    const latencyMs = action === "FolderCommitDelete" ? 5 : 25;
    setTimeout(() => {
      const ts = ++seq;
      if (action === "NoteCommitDelete") {
        serverNotes.delete(data.path);
        h.wsManager.handleStructuredMessage(wsAction.NoteCommitDeleteAck, {
          code: 200,
          status: true,
          vault: "main",
          data: { path: data.path, lastTime: ts, clientOpId: data.clientOpId, revision: vnextProtocol.tombstoneRevision(ts) },
        });
      } else if (action === "FileCommitDelete") {
        serverFiles.delete(data.path);
        h.wsManager.handleStructuredMessage(wsAction.FileCommitDeleteAck, {
          code: 200,
          status: true,
          vault: "main",
          data: { path: data.path, lastTime: ts, clientOpId: data.clientOpId, revision: vnextProtocol.tombstoneRevision(ts) },
        });
      } else if (action === "FolderCommitDelete") {
        const prefix = data.path + "/";
        const hasChild =
          Array.from(serverNotes).some((p) => p.startsWith(prefix)) ||
          Array.from(serverFiles).some((p) => p.startsWith(prefix)) ||
          Array.from(serverFolders).some((p) => p.startsWith(prefix));
        if (hasChild) {
          h.wsManager.handleStructuredMessage(wsAction.FolderCommitDeleteAck, {
            code: 441,
            status: false,
            vault: "main",
            details: "REVISION_CHANGED",
            data: {
              path: data.path,
              clientOpId: data.clientOpId,
              reason: "REVISION_CHANGED",
              conflict: {
                cause: "folder_not_empty",
                kind: "folder",
                path: data.path,
                exists: true,
                deleted: false,
                revision: vnextProtocol.computeRevision(100, 100, ""),
              },
            },
          });
        } else {
          serverFolders.delete(data.path);
          h.wsManager.handleStructuredMessage(wsAction.FolderCommitDeleteAck, {
            code: 200,
            status: true,
            vault: "main",
            data: { path: data.path, lastTime: ts, clientOpId: data.clientOpId, revision: vnextProtocol.tombstoneRevision(ts) },
          });
        }
      }
    }, latencyMs);
    return true;
  };

  // Hold EventManager-like burst leases first (simulating Obsidian emitting all delete events in one burst)
  const leases = [
    vnextProtocol.beginPendingDeleteTrack(h.plugin, "docs"),
    vnextProtocol.beginPendingDeleteTrack(h.plugin, "docs/ch1"),
    vnextProtocol.beginPendingDeleteTrack(h.plugin, "docs/ch1/edit.assets"),
    vnextProtocol.beginPendingDeleteTrack(h.plugin, "docs/ch1/edit.assets/1.png"),
    vnextProtocol.beginPendingDeleteTrack(h.plugin, "docs/ch1/edit.assets/2.png"),
    vnextProtocol.beginPendingDeleteTrack(h.plugin, "docs/ch1/edit.md"),
  ];

  // Fire folder deletes BEFORE file/note deletes (worst-case parent-first order)
  const ops = [
    h.opFolder.folderDelete(new FakeTFolder("docs"), h.plugin).finally(leases[0]),
    h.opFolder.folderDelete(new FakeTFolder("docs/ch1"), h.plugin).finally(leases[1]),
    h.opFolder.folderDelete(new FakeTFolder("docs/ch1/edit.assets"), h.plugin).finally(leases[2]),
    h.opFile.fileDelete(new FakeTFile("docs/ch1/edit.assets/1.png", new Uint8Array([1])), h.plugin).finally(leases[3]),
    h.opFile.fileDelete(new FakeTFile("docs/ch1/edit.assets/2.png", new Uint8Array([2])), h.plugin).finally(leases[4]),
    h.opNote.noteDelete(new FakeTFile("docs/ch1/edit.md", "md"), h.plugin).finally(leases[5]),
  ];
  await Promise.all(ops);
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(serverNotes.size, 0, "all nested notes must be deleted on server");
  assert.equal(serverFiles.size, 0, "all nested files must be deleted on server");
  assert.equal(serverFolders.size, 0, "all nested folders must be deleted on server");

  const idxPng1 = wireOrder.indexOf("FileCommitDelete:docs/ch1/edit.assets/1.png");
  const idxPng2 = wireOrder.indexOf("FileCommitDelete:docs/ch1/edit.assets/2.png");
  const idxMd = wireOrder.indexOf("NoteCommitDelete:docs/ch1/edit.md");
  const idxAssets = wireOrder.indexOf("FolderCommitDelete:docs/ch1/edit.assets");
  const idxCh1 = wireOrder.indexOf("FolderCommitDelete:docs/ch1");
  const idxDocs = wireOrder.indexOf("FolderCommitDelete:docs");

  assert.ok(idxPng1 >= 0 && idxPng2 >= 0 && idxMd >= 0, "all descendant deletes sent");
  assert.ok(idxPng1 < idxAssets && idxPng2 < idxAssets, "both asset files delete before edit.assets folder");
  assert.ok(idxAssets < idxCh1 && idxMd < idxCh1, "edit.assets and edit.md delete before ch1 folder");
  assert.ok(idxCh1 < idxDocs, "ch1 deletes before root docs folder");

  const errorLogs = h.logs.filter((l) => l.kind === "addLog" && l.args[3] === "error");
  assert.equal(errorLogs.length, 0, "zero error logs on clean nested folder deletion");
});

test("FolderCommitDeleteAck folder_not_empty silently auto-heals when descendant deletes recently ran and bounds retries", async () => {
  const h = createFullHarness({ manifestVersion: "3.3.0" });
  await h.wsManager.register();
  h.wsManager.client.isOpen = true;
  h.wsManager.handleStructuredMessage("Authorization", {
    code: 200,
    vault: "main",
    data: makeVNextCapabilities(),
  });

  // --- Case A: Transient folder_not_empty after recent descendant delete heals silently on retry ---
  const releaseDesc = vnextProtocol.beginPendingDeleteTrack(h.plugin, "book/ch1.assets/img.png");
  releaseDesc(); // marks book and book/ch1.assets as having recent descendant delete activity

  vnextProtocol.setCachedRevision(h.plugin, "folder", "book/ch1.assets", vnextProtocol.computeRevision(300, 300, ""));
  let healCalls = 0;
  h.wsManager.SendMessage = async (action, data, _obsolete, beforeSend) => {
    beforeSend?.();
    if (action === "FolderCommitDelete" && data.path === "book/ch1.assets") {
      healCalls++;
      const attempt = healCalls;
      queueMicrotask(() => {
        if (attempt === 1) {
          h.wsManager.handleStructuredMessage(wsAction.FolderCommitDeleteAck, {
            code: 441,
            status: false,
            vault: "main",
            details: "REVISION_CHANGED",
            data: {
              path: "book/ch1.assets",
              clientOpId: data.clientOpId,
              reason: "REVISION_CHANGED",
              conflict: {
                cause: "folder_not_empty",
                kind: "folder",
                path: "book/ch1.assets",
                exists: true,
                deleted: false,
                revision: vnextProtocol.computeRevision(301, 301, ""),
              },
            },
          });
        } else {
          h.wsManager.handleStructuredMessage(wsAction.FolderCommitDeleteAck, {
            code: 200,
            status: true,
            vault: "main",
            data: {
              path: "book/ch1.assets",
              lastTime: 302,
              clientOpId: data.clientOpId,
              revision: vnextProtocol.tombstoneRevision(302),
            },
          });
        }
      });
    }
    return true;
  };

  h.logs.length = 0;
  const drainHealTimers = async () => {
    const firedMs = [];
    for (let guard = 0; guard < 10; guard++) {
      await new Promise((r) => setImmediate(r));
      const pending = [...h.timers.entries()].filter(([, t]) => !t.interval && t.ms >= 300 && t.ms <= 2000);
      if (pending.length === 0) break;
      for (const [id, entry] of pending) {
        h.timers.delete(id);
        firedMs.push(entry.ms);
        entry.fn();
      }
      await new Promise((r) => setImmediate(r));
    }
    return firedMs;
  };

  await h.opFolder.folderDelete(new FakeTFolder("book/ch1.assets"), h.plugin);
  const caseATimers = await drainHealTimers();

  assert.deepEqual(caseATimers, [300], "first silent retry uses 300ms backoff");
  assert.equal(healCalls, 2, "transient folder_not_empty retries silently and succeeds on 2nd attempt");
  assert.equal(
    h.logs.filter((l) => l.kind === "addLog" && l.args[3] === "error").length,
    0,
    "silent auto-heal must not emit any error log"
  );

  // --- Case B: Persistent remote-only file keeps returning folder_not_empty -> bounded to max 4 retries then logs once ---
  const releaseDesc2 = vnextProtocol.beginPendingDeleteTrack(h.plugin, "stuck/sub/old.md");
  releaseDesc2();
  vnextProtocol.setCachedRevision(h.plugin, "folder", "stuck/sub", vnextProtocol.computeRevision(400, 400, ""));

  let stuckCalls = 0;
  h.wsManager.SendMessage = async (action, data, _obsolete, beforeSend) => {
    beforeSend?.();
    if (action === "FolderCommitDelete" && data.path === "stuck/sub") {
      stuckCalls++;
      queueMicrotask(() => {
        h.wsManager.handleStructuredMessage(wsAction.FolderCommitDeleteAck, {
          code: 441,
          status: false,
          vault: "main",
          details: "REVISION_CHANGED",
          data: {
            path: "stuck/sub",
            clientOpId: data.clientOpId,
            reason: "REVISION_CHANGED",
            conflict: {
              cause: "folder_not_empty",
              kind: "folder",
              path: "stuck/sub",
              exists: true,
              deleted: false,
              revision: vnextProtocol.computeRevision(400 + stuckCalls, 400 + stuckCalls, ""),
            },
          },
        });
      });
    }
    return true;
  };

  h.logs.length = 0;
  await h.opFolder.folderDelete(new FakeTFolder("stuck/sub"), h.plugin);
  const caseBTimers = await drainHealTimers();

  assert.deepEqual(caseBTimers, [300, 600, 1200, 2000], "bounded retries use progressive backoff");
  assert.equal(stuckCalls, 5, "bounded retry: 1 initial attempt + max 4 silent auto-heal retries");
  const stuckErrors = h.logs.filter((l) => l.kind === "addLog" && l.args[3] === "error");
  assert.equal(stuckErrors.length, 1, "logs single localized folder_not_empty error after retries exhaust");
  assert.equal(stuckErrors[0].args[2], "ui.log.conflict.folder_not_empty");
});

test("NoteCommitRename self-heals target tombstone, retries identical-content modified source, and uploads absent source cleanly", async () => {
  const h = createFullHarness({ manifestVersion: "3.3.0" });
  await h.wsManager.register();
  h.wsManager.client.isOpen = true;
  h.wsManager.handleStructuredMessage("Authorization", {
    code: 200,
    vault: "main",
    data: makeVNextCapabilities(),
  });

  // --- Case 1: Moving onto a previously deleted path (server tombstone) silently retries with targetBaseHash ---
  const note1 = new FakeTFile("dest/moved.md", "same body", 2000);
  h.diskFiles.set("dest/moved.md", note1);
  h.plugin.fileHashManager.setFileHash("src/orig.md", realHelpers.hashContent("same body"), 2000, 9);
  const srcRev1 = vnextProtocol.computeRevision(1000, 2000, "same body");
  vnextProtocol.setCachedRevision(h.plugin, "note", "src/orig.md", srcRev1);

  const case1Payloads = [];
  h.wsManager.SendMessage = async (action, data, _obsolete, beforeSend) => {
    beforeSend?.();
    if (action === "NoteCommitRename") {
      case1Payloads.push({ ...data });
      const attempt = case1Payloads.length;
      queueMicrotask(() => {
        if (attempt === 1) {
          h.wsManager.handleStructuredMessage(wsAction.NoteCommitRenameAck, {
            code: 441,
            status: false,
            vault: "main",
            details: "REVISION_CHANGED",
            data: {
              path: "dest/moved.md",
              clientOpId: data.clientOpId,
              reason: "REVISION_CHANGED",
              conflict: {
                cause: "target_exists",
                kind: "note",
                path: "dest/moved.md",
                exists: false,
                deleted: true,
                revision: "deleted:777888",
                lastTime: 777888,
              },
            },
          });
        } else {
          const movedRev = vnextProtocol.computeRevision(777889, 2000, "same body");
          h.wsManager.handleStructuredMessage(wsAction.NoteCommitRenameAck, {
            code: 200,
            status: true,
            vault: "main",
            data: { path: "dest/moved.md", lastTime: 777889, clientOpId: data.clientOpId, revision: movedRev },
          });
        }
      });
    }
    return true;
  };

  h.logs.length = 0;
  await h.opNote.noteRename(note1, "src/orig.md", h.plugin, true);
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(case1Payloads.length, 2, "tombstone target_exists retries rename once");
  assert.equal(case1Payloads[0].targetBaseHash, undefined);
  assert.equal(case1Payloads[1].targetBaseHash, "deleted:777888");
  assert.equal(case1Payloads[1].oldPath, "src/orig.md");
  assert.equal(h.plugin.fileHashManager.getPathHash("src/orig.md"), null, "old path removed from fileHashManager after rename");
  assert.equal(h.plugin.fileHashManager.getPathHash("dest/moved.md"), realHelpers.hashContent("same body"), "new path recorded in fileHashManager");
  assert.equal(h.logs.filter((l) => l.kind === "addLog" && l.args[3] === "error").length, 0);

  // --- Case 2: Stale source revision (441 modified) with identical content retries rename instead of abandoning oldPath ---
  const note2 = new FakeTFile("folder/renamed.md", "unchanged text", 3000);
  h.diskFiles.set("folder/renamed.md", note2);
  h.plugin.fileHashManager.setFileHash("old/source.md", realHelpers.hashContent("unchanged text"), 3000, 14);
  const staleRev = vnextProtocol.computeRevision(100, 3000, "unchanged text");
  const freshRev = vnextProtocol.computeRevision(500, 3000, "unchanged text");
  vnextProtocol.setCachedRevision(h.plugin, "note", "old/source.md", staleRev);

  const case2Payloads = [];
  h.wsManager.SendMessage = async (action, data, _obsolete, beforeSend) => {
    beforeSend?.();
    if (action === "NoteCommitRename") {
      case2Payloads.push({ ...data });
      const attempt = case2Payloads.length;
      queueMicrotask(() => {
        if (attempt === 1) {
          h.wsManager.handleStructuredMessage(wsAction.NoteCommitRenameAck, {
            code: 441,
            status: false,
            vault: "main",
            details: "REVISION_CHANGED",
            data: {
              path: "folder/renamed.md",
              clientOpId: data.clientOpId,
              reason: "REVISION_CHANGED",
              conflict: {
                cause: "modified",
                kind: "note",
                path: "old/source.md",
                exists: true,
                deleted: false,
                revision: freshRev,
                lastTime: 500,
                mtime: 3000,
                content: "unchanged text",
                contentHash: realHelpers.hashContent("unchanged text"),
              },
            },
          });
        } else {
          const movedRev = vnextProtocol.computeRevision(501, 3000, "unchanged text");
          h.wsManager.handleStructuredMessage(wsAction.NoteCommitRenameAck, {
            code: 200,
            status: true,
            vault: "main",
            data: { path: "folder/renamed.md", lastTime: 501, clientOpId: data.clientOpId, revision: movedRev },
          });
        }
      });
    }
    return true;
  };

  h.logs.length = 0;
  await h.opNote.noteRename(note2, "old/source.md", h.plugin, true);
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(case2Payloads.length, 2, "stale source revision with identical content retries rename instead of false auto-converge");
  assert.equal(case2Payloads[0].baseHash, staleRev);
  assert.equal(case2Payloads[1].baseHash, freshRev);
  assert.equal(case2Payloads[1].oldPath, "old/source.md");
  assert.equal(h.plugin.fileHashManager.getPathHash("old/source.md"), null, "old path removed from fileHashManager after retry succeeds");
  assert.equal(h.plugin.fileHashManager.getPathHash("folder/renamed.md"), realHelpers.hashContent("unchanged text"));
  assert.equal(h.logs.filter((l) => l.kind === "addLog" && l.args[3] === "error").length, 0);

  // --- Case 3: Moving a note whose oldPath does not exist on server falls back to NoteCommit at newPath ---
  const note3 = new FakeTFile("fresh/moved-new.md", "brand new", 4000);
  h.diskFiles.set("fresh/moved-new.md", note3);
  const case3Actions = [];
  h.wsManager.SendMessage = async (action, data, _obsolete, beforeSend) => {
    beforeSend?.();
    case3Actions.push({ action, path: data.path, oldPath: data.oldPath, baseHash: data.baseHash });
    if (action === "ResourceHeads") {
      queueMicrotask(() => {
        vnextProtocol.handleResourceHeadsAck(h.plugin, {
          status: true,
          context: data.context,
          data: {
            kind: "note",
            items: [{ path: "fresh/never-uploaded.md", exists: false, deleted: false, revision: "absent" }],
          },
        });
      });
    } else if (action === "NoteCommit") {
      queueMicrotask(() => {
        const rev = vnextProtocol.computeRevision(900, 4000, "brand new");
        h.wsManager.handleStructuredMessage(wsAction.NoteCommitAck, {
          code: 200,
          status: true,
          vault: "main",
          data: { path: data.path, lastTime: 900, clientOpId: data.clientOpId, revision: rev },
        });
      });
    }
    return true;
  };

  await h.opNote.noteRename(note3, "fresh/never-uploaded.md", h.plugin, true);
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(case3Actions.some((a) => a.action === "NoteCommitRename"), false, "must not send NoteCommitRename with baseHash='absent'");
  assert.equal(case3Actions.some((a) => a.action === "NoteCommit" && a.path === "fresh/moved-new.md"), true, "falls back to NoteCommit upload at new path");
});

// =========================================================================
// 14. Localized Ordinary-User UX for vNext Conflict Logs & Notices (All 5 Locales)
// =========================================================================

test("vNext conflict logs emit localized i18n keys with zero raw developer jargon and resolve cleanly across all 5 locales", async () => {
  const h = createFullHarness({ manifestVersion: "3.3.0" });
  await h.wsManager.register();
  h.wsManager.client.isOpen = true;
  h.wsManager.handleStructuredMessage("Authorization", {
    code: 200,
    vault: "main",
    data: makeVNextCapabilities(),
  });

  // Trigger divergent attachment conflict
  const att = new FakeTFile("assets/photo.png", new Uint8Array([1, 2, 3]), 2000, 1000);
  h.diskFiles.set("assets/photo.png", att);
  await h.opFile.fileModify(att, h.plugin);
  const attOpId = h.sent.at(-1).data.clientOpId;
  h.wsManager.handleStructuredMessage(wsAction.FileCommitAck, {
    code: 441,
    status: false,
    vault: "main",
    details: "REVISION_CHANGED",
    data: {
      path: "assets/photo.png",
      clientOpId: attOpId,
      reason: "REVISION_CHANGED",
      conflict: {
        cause: "modified",
        kind: "file",
        path: "assets/photo.png",
        exists: true,
        deleted: false,
        revision: "sha256:" + "f".repeat(64),
        size: 99,
        contentHash: "different-hash",
        contentOmitted: true,
      },
    },
  });

  // Trigger remote tombstone conflict
  const delNote = new FakeTFile("notes/deleted-remote.md", "edited", 2000);
  h.diskFiles.set("notes/deleted-remote.md", delNote);
  await h.opNote.noteModify(delNote, h.plugin);
  const delNoteOpId = h.sent.at(-1).data.clientOpId;
  h.wsManager.handleStructuredMessage(wsAction.NoteCommitAck, {
    code: 441,
    status: false,
    vault: "main",
    details: "REVISION_CHANGED",
    data: {
      path: "notes/deleted-remote.md",
      clientOpId: delNoteOpId,
      reason: "REVISION_CHANGED",
      conflict: {
        cause: "deleted",
        kind: "note",
        path: "notes/deleted-remote.md",
        exists: false,
        deleted: true,
        revision: "deleted:555666",
        lastTime: 555666,
      },
    },
  });

  // Trigger structural conflicts: folder_not_empty, target_exists, invalid_target
  const nonEmptyDir = new FakeTFolder("NonEmpty");
  vnextProtocol.setCachedRevision(h.plugin, "folder", "NonEmpty", vnextProtocol.computeRevision(500, 500, ""));
  await h.opFolder.folderDelete(nonEmptyDir, h.plugin);
  const delDirOpId = h.sent.at(-1).data.clientOpId;
  h.wsManager.handleStructuredMessage(wsAction.FolderCommitDeleteAck, {
    code: 441,
    status: false,
    vault: "main",
    details: "REVISION_CHANGED",
    data: {
      path: "NonEmpty",
      clientOpId: delDirOpId,
      reason: "REVISION_CHANGED",
      conflict: {
        cause: "folder_not_empty",
        kind: "folder",
        path: "NonEmpty",
        exists: true,
        deleted: false,
        revision: vnextProtocol.computeRevision(501, 501, ""),
      },
    },
  });

  const renDir = new FakeTFolder("TargetTaken");
  vnextProtocol.setCachedRevision(h.plugin, "folder", "SourceDir", vnextProtocol.computeRevision(600, 600, ""));
  await h.opFolder.folderRename(renDir, "SourceDir", h.plugin);
  const renDirOpId = h.sent.at(-1).data.clientOpId;
  h.wsManager.handleStructuredMessage(wsAction.FolderCommitRenameAck, {
    code: 441,
    status: false,
    vault: "main",
    details: "REVISION_CHANGED",
    data: {
      path: "TargetTaken",
      clientOpId: renDirOpId,
      reason: "REVISION_CHANGED",
      conflict: {
        cause: "target_exists",
        kind: "folder",
        path: "TargetTaken",
        exists: true,
        deleted: false,
        revision: vnextProtocol.computeRevision(601, 601, ""),
      },
    },
  });

  // Trigger OP_ID_REUSED
  const dupNote = new FakeTFile("notes/dup.md", "body", 2000);
  h.diskFiles.set("notes/dup.md", dupNote);
  await h.opNote.noteModify(dupNote, h.plugin);
  const dupOpId = h.sent.at(-1).data.clientOpId;
  h.wsManager.handleStructuredMessage(wsAction.NoteCommitAck, {
    code: 400,
    status: false,
    vault: "main",
    details: "OP_ID_REUSED",
    data: { path: "notes/dup.md", clientOpId: dupOpId, reason: "OP_ID_REUSED" },
  });

  await new Promise((r) => setImmediate(r));

  const addLogMessages = h.logs.filter((l) => l.kind === "addLog").map((l) => String(l.args[2]));
  assert.ok(addLogMessages.includes("ui.log.conflict.attachment_changed"));
  assert.ok(addLogMessages.includes("ui.log.conflict.remote_deleted"));
  assert.ok(addLogMessages.includes("ui.log.conflict.folder_not_empty"));
  assert.ok(addLogMessages.includes("ui.log.conflict.target_exists"));
  assert.ok(addLogMessages.includes("ui.log.conflict.op_id_reused"));

  // Ensure zero raw English developer jargon ever appears in user-facing logs
  const forbiddenPatterns = [
    /Attachment revision changed/i,
    /Remote item deleted/i,
    /Commit rejected/i,
    /Operation ID reused/i,
    /OP_ID_REUSED/,
    /REVISION_CHANGED/,
    /tombstone/i,
  ];
  for (const msg of addLogMessages) {
    for (const pattern of forbiddenPatterns) {
      assert.doesNotMatch(msg, pattern, `raw developer jargon leaked in log message: ${msg}`);
    }
  }
  assert.ok(
    h.notices.some((n) => String(n.msg).startsWith("ui.status.conflict_protected_delete:")),
    "remote deleted notice uses localized ui.status.conflict_protected_delete key",
  );

  // Verify real i18n resolution across ALL 5 locales (en, zh-cn, zh-tw, ja, ko)
  let currentLocale = "en";
  const localeModules = {
    obsidian: { moment: { locale: () => currentLocale } },
  };
  const loadLangModule = (id) => {
    if (localeModules[id]) return localeModules[id];
    const rel = id.startsWith("src/") ? id.slice(4) + ".ts" : id + ".ts";
    const mod = loadTs(rel, loadLangModule);
    localeModules[id] = mod;
    return mod;
  };
  const realLang = loadLangModule("src/i18n/lang");

  const conflictLogKeys = [
    "ui.log.conflict.op_id_reused",
    "ui.log.conflict.note_modified",
    "ui.log.conflict.config_modified",
    "ui.log.conflict.attachment_changed",
    "ui.log.conflict.remote_deleted",
    "ui.log.conflict.target_exists",
    "ui.log.conflict.folder_not_empty",
    "ui.log.conflict.parent_missing",
    "ui.log.conflict.not_found",
    "ui.log.conflict.rejected",
  ];
  const statusKeys = [
    "ui.status.conflict_protected_delete",
    "ui.status.conflict_protected_modify",
    "ui.status.config_conflict_protected",
  ];

  const enStrings = new Map();
  currentLocale = "en";
  for (const key of [...conflictLogKeys, ...statusKeys]) {
    enStrings.set(key, realLang.$(key, { path: "demo.md" }));
  }

  for (const loc of ["en", "zh-cn", "zh-tw", "ja", "ko"]) {
    currentLocale = loc;
    for (const key of conflictLogKeys) {
      const viaDollar = realLang.$(key);
      const viaLogLabel = realLang.logMessageLabel(key);
      assert.ok(viaDollar && !viaDollar.includes("ui."), `${loc} ${key} via $() must resolve`);
      assert.equal(viaLogLabel, viaDollar, `${loc} ${key} via logMessageLabel() must match $()`);
      if (loc !== "en") {
        assert.notEqual(viaDollar, enStrings.get(key), `${loc} ${key} must be translated, not fallback to English`);
      }
      for (const pattern of forbiddenPatterns) {
        assert.doesNotMatch(viaDollar, pattern, `${loc} ${key} must not contain raw jargon: ${viaDollar}`);
      }
    }
    for (const key of statusKeys) {
      const resolved = realLang.$(key, { path: "demo.md" });
      assert.ok(resolved && resolved.includes("demo.md") && !resolved.includes("ui.") && !resolved.includes("${"), `${loc} ${key} must resolve cleanly`);
      if (loc !== "en") {
        assert.notEqual(resolved, enStrings.get(key), `${loc} ${key} must exist and be translated in ${loc}`);
      }
    }
    for (const commitAction of ["NoteCommitAck", "FileCommitAck", "SettingCommitAck", "FolderCommitAck"]) {
      const userLabel = realLang.logActionLabel(commitAction, false);
      assert.ok(userLabel && !userLabel.includes("ui.") && userLabel !== realLang.$("ui.log.action.Other"), `${loc} ${commitAction} must have friendly user label`);
    }
  }
});

// =========================================================================
// 15. Legacy updateSource: "cnb" / "github" Safe Upgrade Routing for Altered Plugin
// =========================================================================

test("VersionManager & VersionBlockedModal route legacy updateSource='cnb' vaults cleanly to Altered GitHub without 404ing on CNB", async () => {
  const requests = [];
  const writtenFiles = new Map();
  const reloadEvents = [];
  const notices = [];

  const versionMgrMod = loadTs("lib/utils/version_manager.ts", (id) => {
    switch (id) {
      case "obsidian":
        return {
          normalizePath,
          requestUrl: async (opts) => {
            requests.push(opts.url);
            if (opts.url === "https://api.github.com/repos/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases/latest") {
              return { status: 200, json: { tag_name: "3.3.0" } };
            }
            if (opts.url === "https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases/download/3.3.0/fast-note-sync-v3.3.0.zip") {
              return { status: 200, arrayBuffer: new Uint8Array([1, 2, 3]).buffer };
            }
            if (opts.url.includes("cnb.cool")) {
              return { status: 404, json: {} };
            }
            return { status: 404, json: {} };
          },
        };
      case "fflate":
        return {
          unzipSync: () => ({
            "manifest.json": new TextEncoder().encode('{"id":"fast-note-sync-rev","version":"3.3.0"}'),
            "main.js": new TextEncoder().encode("// upgraded"),
          }),
        };
      case "./helpers":
        return {
          dump: noop,
          getPluginDir: () => ".obsidian/plugins/fast-note-sync-rev",
          isVersionNew: realHelpers.isVersionNew,
          showSyncNotice: (m, _d, o) => notices.push({ m, o }),
        };
      case "../../i18n/lang":
        return { $: (k, p) => p ? `${k}:${JSON.stringify(p)}` : k, getLocale: () => "zh-CN" };
      default:
        throw new Error(`Unexpected require in version_manager: ${id}`);
    }
  }, {
    window: {
      setTimeout: (fn, ms = 0) => {
        if (ms >= 10000) return setTimeout(fn, ms);
        queueMicrotask(fn);
        return 0;
      },
      clearTimeout: (id) => { if (id) clearTimeout(id); },
    },
  });

  const makeEl = (tag, opts = {}) => {
    const el = {
      tag,
      text: opts.text ?? "",
      href: opts.href ?? "",
      children: [],
      setAttribute(k, v) { this[k] = v; },
      removeAttribute(k) { delete this[k]; },
      setText(t) { this.text = t; },
      empty() { this.children.length = 0; },
      createEl(childTag, childOpts) {
        const c = makeEl(childTag, childOpts);
        this.children.push(c);
        return c;
      },
    };
    return el;
  };
  const buttons = [];
  class FakeModal {
    constructor(app) {
      this.app = app;
      this.titleEl = makeEl("div");
      this.contentEl = makeEl("div");
      this.closed = false;
    }
    open() { this.onOpen(); }
    close() { this.closed = true; this.onClose(); }
    onOpen() {}
    onClose() {}
  }
  class FakeSetting {
    constructor(parent) { this.parent = parent; }
    addButton(cb) {
      const btn = {
        text: "",
        cta: false,
        onClickFn: null,
        buttonEl: { disabled: false },
        setButtonText(t) { this.text = t; return this; },
        setCta() { this.cta = true; return this; },
        onClick(fn) { this.onClickFn = fn; return this; },
      };
      cb(btn);
      buttons.push(btn);
      return this;
    }
  }
  const modalMod = loadTs("views/version-blocked-modal.ts", (id) => {
    switch (id) {
      case "./upgrade-progress": return loadTs("views/upgrade-progress.ts", () => ({}));
      case "obsidian": return { Modal: FakeModal, Setting: FakeSetting };
      case "../i18n/lang": return { $: (k, p) => p ? `${k}:${JSON.stringify(p)}` : k };
      case "../lib/utils/helpers":
        return {
          dumpError: noop,
          isVersionNew: realHelpers.isVersionNew,
          showSyncNotice: (m, _d, o) => notices.push({ m, o }),
        };
      default: throw new Error(`Unexpected require in version-blocked-modal: ${id}`);
    }
  }, {
    window: { open: noop, setTimeout, clearTimeout },
    AbortController,
  });

  const makePlugin = (manifestId, updateSource) => ({
    manifest: { id: manifestId, version: "3.2.19" },
    settings: { api: "https://sync.example.com", updateSource },
    localStorageManager: {
      getMetadata: () => "",
      setMetadata: noop,
    },
    menuManager: { refreshUpgradeBadge: noop },
    app: {
      vault: {
        adapter: {
          exists: async () => true,
          mkdir: async () => {},
          writeBinary: async (p, buf) => { writtenFiles.set(p, new Uint8Array(buf)); },
        },
      },
      plugins: {
        disablePlugin: async (id) => reloadEvents.push(`disable:${id}`),
        loadManifests: async () => reloadEvents.push("loadManifests"),
        enablePlugin: async (id) => reloadEvents.push(`enable:${id}`),
      },
    },
  });

  // Case 1: Altered plugin ("fast-note-sync-rev") with legacy persisted updateSource: "cnb"
  const revPlugin = makePlugin("fast-note-sync-rev", "cnb");
  const vm = new versionMgrMod.VersionManager(revPlugin);
  revPlugin.versionManager = vm;

  assert.equal(
    vm.getPluginReleasesUrl(),
    "https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases",
    "fast-note-sync-rev must always point to Altered GitHub releases even with legacy updateSource='cnb'",
  );

  const resolvedTag = await vm.resolveLatestPluginTag("3.3.0");
  assert.equal(resolvedTag, "3.3.0");
  assert.equal(
    requests.at(-1),
    "https://api.github.com/repos/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases/latest",
  );

  // Full VersionBlockedModal CTA flow with updateSource: "cnb" -> resolves & downloads from Altered GitHub, never hits CNB
  requests.length = 0;
  writtenFiles.clear();
  reloadEvents.length = 0;
  const blocked = {
    reason: "SERVER_REQUIRES_VNEXT_CLIENT",
    minClientVersion: "3.3.0",
    minProtocolVersion: 3,
    serverVersion: "3.10.0",
    upgradeRequired: true,
  };
  const modal = new modalMod.VersionBlockedModal(revPlugin.app, revPlugin, blocked);
  modal.open();
  const modalLinks = modal.contentEl.children.flatMap((c) => c.children).filter((c) => c.tag === "a");
  assert.equal(modalLinks[0]?.href, "https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases");

  const ctaBtn = buttons.find((b) => b.cta);
  assert.ok(ctaBtn);
  ctaBtn.onClickFn();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(modal.closed, true, "modal closes after successful in-place upgrade");
  assert.equal(requests.some((u) => u.includes("cnb.cool")), false, "fast-note-sync-rev must never hit CNB");
  assert.ok(
    requests.includes("https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases/download/3.3.0/fast-note-sync-v3.3.0.zip"),
    "must download zip from Altered GitHub repo",
  );
  assert.ok(writtenFiles.has(".obsidian/plugins/fast-note-sync-rev/main.js"));
  assert.deepEqual(reloadEvents, ["disable:fast-note-sync-rev", "loadManifests", "enable:fast-note-sync-rev"]);

  // Case 2: Non-rev manifest with updateSource: "cnb" -> direct upgradePlugin falls back from CNB 404 to Altered GitHub cleanly
  requests.length = 0;
  writtenFiles.clear();
  reloadEvents.length = 0;
  const upstreamPlugin = makePlugin("fast-note-sync", "cnb");
  const upstreamVm = new versionMgrMod.VersionManager(upstreamPlugin);
  assert.equal(upstreamVm.getPluginReleasesUrl(true), "https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases");
  await upstreamVm.upgradePlugin(noop, undefined, "3.3.0");
  assert.deepEqual(requests, [
    "https://cnb.cool/haierkeys/obsidian-fast-note-sync/-/releases/download/3.3.0/fast-note-sync-v3.3.0.zip",
    "https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases/download/3.3.0/fast-note-sync-v3.3.0.zip",
  ]);
  assert.deepEqual(reloadEvents, ["disable:fast-note-sync", "loadManifests", "enable:fast-note-sync"]);
});

// =========================================================================
// 16. Default Exclusion & Scan Pruning of Plugin Internal Dot-Subdirs, conflict-backups & BPM Device Caches
// =========================================================================

test("configShouldSyncFile & configAllPaths exclude and prune plugin internal dot-subdirs, conflict-backups, and BPM device caches while honoring whitelist", async () => {
  const realOpConfig = loadTs("lib/sync/operator_config.ts", (id) => {
    switch (id) {
      case "obsidian":
        return { normalizePath, Platform: { isMobile: false, isDesktop: true } };
      case "../utils/helpers":
        return {
          ...realHelpers,
          dump: noop,
          dumpError: noop,
          showSyncNotice: noop,
        };
      case "./sync_log_manager":
        return { SyncLogManager: { getInstance: () => ({ addLog: noop }) } };
      case "./vnext_protocol":
        return vnextProtocol;
      case "../../i18n/lang":
        return { $: (k) => k };
      default:
        throw new Error(`Unexpected require in operator_config: ${id}`);
    }
  });

  const tree = new Map([
    [".obsidian", {
      files: [
        ".obsidian/app.json",
        ".obsidian/community-plugins.json",
        ".obsidian/workspace.json",
        ".obsidian/better-plugins-manager-device-linux.json",
        ".obsidian/better-plugins-manager-community-plugins-cache.json",
      ],
      folders: [".obsidian/plugins", ".obsidian/snippets"],
    }],
    [".obsidian/snippets", {
      files: [".obsidian/snippets/custom.css"],
      folders: [],
    }],
    [".obsidian/plugins", {
      files: [],
      folders: [
        ".obsidian/plugins/obsidian-icon-folder",
        ".obsidian/plugins/better-plugins-manager",
        ".obsidian/plugins/mobile-ink-annotation-pro-1.0.8",
        ".obsidian/plugins/primecore-search",
        ".obsidian/plugins/obsidian-livesync",
        ".obsidian/plugins/demo",
      ],
    }],
    [".obsidian/plugins/obsidian-icon-folder", {
      files: [
        ".obsidian/plugins/obsidian-icon-folder/data.json",
        ".obsidian/plugins/obsidian-icon-folder/main.js",
        ".obsidian/plugins/obsidian-icon-folder/manifest.json",
        ".obsidian/plugins/obsidian-icon-folder/styles.css",
      ],
      folders: [".obsidian/plugins/obsidian-icon-folder/.iconize"],
    }],
    [".obsidian/plugins/obsidian-icon-folder/.iconize", {
      files: [".obsidian/plugins/obsidian-icon-folder/.iconize/icon-pack.svg"],
      folders: [],
    }],
    [".obsidian/plugins/better-plugins-manager", {
      files: [".obsidian/plugins/better-plugins-manager/data.json"],
      folders: [".obsidian/plugins/better-plugins-manager/.bpm"],
    }],
    [".obsidian/plugins/better-plugins-manager/.bpm", {
      files: [
        ".obsidian/plugins/better-plugins-manager/.bpm/keep.json",
        ".obsidian/plugins/better-plugins-manager/.bpm/junk.json",
      ],
      folders: [],
    }],
    [".obsidian/plugins/mobile-ink-annotation-pro-1.0.8", {
      files: [".obsidian/plugins/mobile-ink-annotation-pro-1.0.8/data.json"],
      folders: [
        ".obsidian/plugins/mobile-ink-annotation-pro-1.0.8/.peyote-update",
        ".obsidian/plugins/mobile-ink-annotation-pro-1.0.8/.peyote-backup",
      ],
    }],
    [".obsidian/plugins/mobile-ink-annotation-pro-1.0.8/.peyote-update", {
      files: [".obsidian/plugins/mobile-ink-annotation-pro-1.0.8/.peyote-update/main.js"],
      folders: [],
    }],
    [".obsidian/plugins/mobile-ink-annotation-pro-1.0.8/.peyote-backup", {
      files: [".obsidian/plugins/mobile-ink-annotation-pro-1.0.8/.peyote-backup/main.js"],
      folders: [],
    }],
    [".obsidian/plugins/primecore-search", {
      files: [".obsidian/plugins/primecore-search/data.json"],
      folders: [".obsidian/plugins/primecore-search/.deploy-backups"],
    }],
    [".obsidian/plugins/primecore-search/.deploy-backups", {
      files: [".obsidian/plugins/primecore-search/.deploy-backups/old.js"],
      folders: [],
    }],
    [".obsidian/plugins/obsidian-livesync", {
      files: [".obsidian/plugins/obsidian-livesync/data.json"],
      folders: [".obsidian/plugins/obsidian-livesync/conflict-backups"],
    }],
    [".obsidian/plugins/obsidian-livesync/conflict-backups", {
      files: [".obsidian/plugins/obsidian-livesync/conflict-backups/2026-01-01.md"],
      folders: [],
    }],
    [".obsidian/plugins/demo", {
      files: [".obsidian/plugins/demo/data.json"],
      folders: [".obsidian/plugins/demo/subdir"],
    }],
    [".obsidian/plugins/demo/subdir", {
      files: [".obsidian/plugins/demo/subdir/config.json"],
      folders: [".obsidian/plugins/demo/subdir/.cache"],
    }],
    [".obsidian/plugins/demo/subdir/.cache", {
      files: [".obsidian/plugins/demo/subdir/.cache/index.json"],
      folders: [],
    }],
  ]);

  const listedDirs = [];
  const makeConfigPlugin = (whitelist = "") => ({
    manifest: { id: "fast-note-sync-rev" },
    settings: {
      configSyncEnabled: true,
      configSyncCustomDirs: "",
      syncExcludeFolders: "",
      syncExcludeWhitelist: whitelist,
    },
    localStorageManager: {
      syncPathPrefix: "__virtual__/",
      pathToKey: () => null,
      getKeys: () => [],
    },
    app: {
      vault: {
        configDir: ".obsidian",
        adapter: {
          exists: async (dir) => tree.has(normalizePath(dir)),
          list: async (dir) => {
            const norm = normalizePath(dir);
            listedDirs.push(norm);
            return tree.get(norm) ?? { files: [], folders: [] };
          },
        },
      },
    },
  });

  // (a) Default behavior: zero user regexes -> junk dot-subdirs, conflict-backups & BPM device caches are excluded & pruned
  const defaultPlugin = makeConfigPlugin("");
  assert.equal(realOpConfig.configShouldSyncFile(".obsidian/plugins/obsidian-icon-folder/.iconize/icon-pack.svg", defaultPlugin), false);
  assert.equal(realOpConfig.configShouldSyncFile(".obsidian/plugins/better-plugins-manager/.bpm/junk.json", defaultPlugin), false);
  assert.equal(realOpConfig.configShouldSyncFile(".obsidian/plugins/mobile-ink-annotation-pro-1.0.8/.peyote-update/main.js", defaultPlugin), false);
  assert.equal(realOpConfig.configShouldSyncFile(".obsidian/plugins/mobile-ink-annotation-pro-1.0.8/.peyote-backup/main.js", defaultPlugin), false);
  assert.equal(realOpConfig.configShouldSyncFile(".obsidian/plugins/primecore-search/.deploy-backups/old.js", defaultPlugin), false);
  assert.equal(realOpConfig.configShouldSyncFile(".obsidian/plugins/obsidian-livesync/conflict-backups/2026-01-01.md", defaultPlugin), false);
  assert.equal(realOpConfig.configShouldSyncFile(".obsidian/plugins/demo/subdir/.cache/index.json", defaultPlugin), false);
  assert.equal(realOpConfig.configShouldSyncFile(".obsidian/better-plugins-manager-device-linux.json", defaultPlugin), false);
  assert.equal(realOpConfig.configShouldSyncFile(".obsidian/better-plugins-manager-community-plugins-cache.json", defaultPlugin), false);

  // Normal plugin & vault configs remain synced
  assert.equal(realOpConfig.configShouldSyncFile(".obsidian/plugins/obsidian-icon-folder/data.json", defaultPlugin), true);
  assert.equal(realOpConfig.configShouldSyncFile(".obsidian/plugins/obsidian-icon-folder/main.js", defaultPlugin), true);
  assert.equal(realOpConfig.configShouldSyncFile(".obsidian/plugins/obsidian-icon-folder/manifest.json", defaultPlugin), true);
  assert.equal(realOpConfig.configShouldSyncFile(".obsidian/plugins/obsidian-icon-folder/styles.css", defaultPlugin), true);
  assert.equal(realOpConfig.configShouldSyncFile(".obsidian/plugins/demo/subdir/config.json", defaultPlugin), true);
  assert.equal(realOpConfig.configShouldSyncFile(".obsidian/app.json", defaultPlugin), true);
  assert.equal(realOpConfig.configShouldSyncFile(".obsidian/snippets/custom.css", defaultPlugin), true);

  listedDirs.length = 0;
  const scannedDefault = Array.from(await realOpConfig.configAllPaths([".obsidian"], defaultPlugin));
  // Pruned dirs must NEVER even be listed via adapter.list!
  for (const pruned of [
    ".obsidian/plugins/obsidian-icon-folder/.iconize",
    ".obsidian/plugins/better-plugins-manager/.bpm",
    ".obsidian/plugins/mobile-ink-annotation-pro-1.0.8/.peyote-update",
    ".obsidian/plugins/mobile-ink-annotation-pro-1.0.8/.peyote-backup",
    ".obsidian/plugins/primecore-search/.deploy-backups",
    ".obsidian/plugins/obsidian-livesync/conflict-backups",
    ".obsidian/plugins/demo/subdir/.cache",
  ]) {
    assert.equal(listedDirs.includes(pruned), false, `configAllPaths must not walk excluded folder: ${pruned}`);
  }
  assert.ok(scannedDefault.includes(".obsidian/plugins/obsidian-icon-folder/data.json"));
  assert.ok(scannedDefault.includes(".obsidian/plugins/demo/subdir/config.json"));
  assert.equal(scannedDefault.some((p) => p.includes("/.iconize/") || p.includes("/.bpm/") || p.includes("/conflict-backups/") || p.includes("better-plugins-manager-device-")), false);

  // (b) Explicit whitelist overrides default exclusions cleanly (both configShouldSyncFile and configAllPaths descent)
  const whitelistRules = JSON.stringify([
    { pattern: ".obsidian/plugins/better-plugins-manager/.bpm/keep.json", caseSensitive: false },
    { pattern: ".obsidian/better-plugins-manager-device-linux.json", caseSensitive: false },
  ]);
  const wlPlugin = makeConfigPlugin(whitelistRules);
  assert.equal(realOpConfig.configShouldSyncFile(".obsidian/plugins/better-plugins-manager/.bpm/keep.json", wlPlugin), true);
  assert.equal(realOpConfig.configShouldSyncFile(".obsidian/plugins/better-plugins-manager/.bpm/junk.json", wlPlugin), false);
  assert.equal(realOpConfig.configShouldSyncFile(".obsidian/better-plugins-manager-device-linux.json", wlPlugin), true);

  listedDirs.length = 0;
  const scannedWhitelist = Array.from(await realOpConfig.configAllPaths([".obsidian"], wlPlugin));
  assert.ok(listedDirs.includes(".obsidian/plugins/better-plugins-manager/.bpm"), "whitelist must allow descending into matching plugin dot-subdir");
  assert.ok(scannedWhitelist.includes(".obsidian/plugins/better-plugins-manager/.bpm/keep.json"));
  assert.equal(scannedWhitelist.includes(".obsidian/plugins/better-plugins-manager/.bpm/junk.json"), false);
  assert.ok(scannedWhitelist.includes(".obsidian/better-plugins-manager-device-linux.json"));
  assert.equal(scannedWhitelist.includes(".obsidian/better-plugins-manager-community-plugins-cache.json"), false);
});

// =========================================================================
// 17. Single-File Recovery (retrySingleFile / requestSinglePull) & vNext Failure Resolution
// =========================================================================

test("retrySingleFile sends strict pull for missing configs, invalidates single-path revision for ResourceHeads refresh, resolves vNext commit failures, and localizes pull notices", async () => {
  const h = createFullHarness({ manifestVersion: "3.3.0" });
  await h.wsManager.register();
  h.wsManager.client.isOpen = true;
  h.wsManager.handleStructuredMessage("Authorization", {
    code: 200,
    vault: "main",
    data: makeVNextCapabilities({
      commitProtocol: {
        enabled: true,
        version: 1,
        note: true,
        resource: true,
        requireNoteCommit: true,
        requireResourceCommit: true,
        tombstoneRevision: true,
      },
    }),
  });

  // --- (a) Missing config in strict mode sends SettingSync with direction: "pull" + localized notice ---
  h.sent.length = 0;
  h.notices.length = 0;
  const pullOk = await h.operatorMod.retrySingleFile(h.plugin, ".obsidian/missing-plugin.json", "config");
  assert.equal(pullOk, true);
  const settingPull = h.sent.find((m) => m.action === "SettingSync");
  assert.ok(settingPull, "missing config triggers SettingSync single pull");
  assert.equal(settingPull.data.direction, "pull", "SettingSync single pull must carry direction='pull' in strict resource commit mode");
  assert.equal(settingPull.data.missingSettings?.[0]?.path, ".obsidian/missing-plugin.json");
  assert.ok(
    h.notices.some((n) => n.msg === 'ui.retry.pull_requested:{"path":".obsidian/missing-plugin.json"}'),
    "single pull notice must use localized ui.retry.pull_requested key",
  );
  assert.equal(h.notices.some((n) => /已请求拉取|未能发送单文件拉取请求/.test(String(n.msg))), false);

  // Finish single pull via checkSyncCompletion and verify finishSinglePull resolves vNext *Commit* failure actions
  const pullCtx = h.state.activeSyncContext;
  h.state.appliedConfig.modify = 1;
  h.plugin.configSyncEnd = true;
  h.plugin.progressTracker.isTypeFullyDone = () => true;
  h.logs.length = 0;
  await h.operatorMod.checkSyncCompletion(h.plugin, 0, Date.now(), pullCtx);
  const pullResolveCall = h.logs.find((l) => l.kind === "resolveFailures" && l.args[1] === ".obsidian/missing-plugin.json");
  assert.ok(pullResolveCall, "finishSinglePull must call resolveFailures for the pulled path");
  const resolvedActions = pullResolveCall.args[0];
  for (const requiredAction of [
    "NoteCommit", "NoteCommitAck", "NoteCommitRename", "NoteCommitDelete", "NoteDeleteConflict",
    "SettingCommit", "SettingCommitAck", "SettingCommitDelete",
    "FileCommit", "FileCommitAck", "FileCommitRename", "FileCommitDelete",
    "FolderCommit", "FolderCommitAck", "FolderCommitRename", "FolderCommitDelete",
  ]) {
    assert.ok(resolvedActions.includes(requiredAction), `finishSinglePull resolveFailures must include ${requiredAction}`);
  }

  // When SendMessage returns false on single pull -> throws/shows localized ui.retry.pull_request_failed
  h.notices.length = 0;
  const origSend = h.wsManager.SendMessage;
  h.wsManager.SendMessage = async () => false;
  const pullFail = await h.operatorMod.retrySingleFile(h.plugin, ".obsidian/unreachable.json", "config");
  assert.equal(pullFail, false);
  assert.ok(
    h.notices.some((n) => String(n.msg).includes("ui.retry.pull_request_failed")),
    "failed single pull must use localized ui.retry.pull_request_failed key",
  );
  assert.equal(h.notices.some((n) => /未能发送单文件拉取请求/.test(String(n.msg))), false);
  h.wsManager.SendMessage = origSend;

  // --- (b) retrySingleFile on existing local note & config invalidates ONLY that single path's cached revision -> triggers fresh ResourceHeads ---
  const staleNoteRev = "sha256:" + "1".repeat(64);
  const freshNoteRev = "sha256:" + "2".repeat(64);
  const untouchedRev = "sha256:" + "9".repeat(64);
  const staleCfgRev = "sha256:" + "3".repeat(64);
  const freshCfgRev = "sha256:" + "4".repeat(64);

  const churnedNote = new FakeTFile("notes/churned.md", "updated locally", 3000, 1000);
  h.diskFiles.set("notes/churned.md", churnedNote);
  h.noteHashes.set("notes/churned.md", "old-base-note-hash");
  vnextProtocol.setCachedRevision(h.plugin, "note", "notes/churned.md", staleNoteRev);
  vnextProtocol.setCachedRevision(h.plugin, "note", "notes/other.md", untouchedRev);

  h.configFiles.set(".obsidian/plugins/demo/data.json", { content: '{"v":2}', mtime: 4000, ctime: 1000 });
  h.configHashes.set(".obsidian/plugins/demo/data.json", "old-base-cfg-hash");
  h.plugin.configHashManager.getConfirmedHash = (p) => h.configHashes.get(p) ?? null;
  vnextProtocol.setCachedRevision(h.plugin, "setting", ".obsidian/plugins/demo/data.json", staleCfgRev);

  const resourceHeadCalls = [];
  h.wsManager.SendMessage = async (action, data, before, after) => {
    before?.();
    h.sent.push({ action, data });
    after?.();
    if (action === wsAction.ResourceHeads) {
      resourceHeadCalls.push({ kind: data.kind, paths: Array.from(data.paths) });
      const reqCtx = data.context;
      queueMicrotask(() => {
        const items = data.kind === "note"
          ? [{ path: "notes/churned.md", exists: true, deleted: false, revision: freshNoteRev, contentHash: "old-base-note-hash" }]
          : [{ path: ".obsidian/plugins/demo/data.json", exists: true, deleted: false, revision: freshCfgRev, contentHash: "old-base-cfg-hash" }];
        h.wsManager.handleStructuredMessage(wsAction.ResourceHeadsAck, {
          code: 200,
          status: true,
          vault: "main",
          context: reqCtx,
          data: { items },
        });
      });
    }
    return true;
  };

  h.sent.length = 0;
  assert.equal(await h.operatorMod.retrySingleFile(h.plugin, "notes/churned.md", "note"), true);
  assert.deepEqual(resourceHeadCalls[0], { kind: "note", paths: ["notes/churned.md"] });
  const retriedNoteCommit = h.sent.find((m) => m.action === wsAction.NoteCommit && m.data.path === "notes/churned.md");
  assert.equal(retriedNoteCommit?.data?.baseHash, freshNoteRev, "retried note must re-hydrate fresh server revision via ResourceHeads");
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "note", "notes/other.md"), untouchedRev, "unrelated cached revisions must remain untouched");

  h.sent.length = 0;
  assert.equal(await h.operatorMod.retrySingleFile(h.plugin, ".obsidian/plugins/demo/data.json", "config"), true);
  assert.deepEqual(resourceHeadCalls[1], { kind: "setting", paths: [".obsidian/plugins/demo/data.json"] });
  const retriedCfgCommit = h.sent.find((m) => m.action === wsAction.SettingCommit && m.data.path === ".obsidian/plugins/demo/data.json");
  assert.equal(retriedCfgCommit?.data?.baseHash, freshCfgRev, "retried config must re-hydrate fresh server revision via ResourceHeads");

  // --- (c) Real SyncLogManager clears vNext *Commit* / NoteDeleteConflict failures on commit ACK ---
  const logMod = loadTs("lib/sync/sync_log_manager.ts", (id) => {
    switch (id) {
      case "obsidian":
        return { moment: Object.assign(() => ({ format: () => "2026-12-25 00:00:00" }), { locale: () => "en" }) };
      case "../utils/redact_log": return { redactDiagnosticText: text => text };
      case "../utils/helpers":
        return { dumpError: noop };
      case "../../i18n/lang":
        return { $: (k) => k, logMessageLabel: (k) => k };
      case "./sync_diagnostics":
        return { mirrorSyncLog: noop };
      default:
        throw new Error(`Unexpected require in sync_log_manager: ${id}`);
    }
  });
  const realLogs = logMod.SyncLogManager.getInstance();
  realLogs.init({ settings: { api: "https://sync.example.com", vault: "main" }, getClientName: () => "TestDevice" });
  try {
    realLogs.addLog("receive", "NoteCommitAck", "ui.log.conflict.rejected", "error", "notes/f1.md", "main");
    realLogs.addLog("receive", "NoteDeleteConflict", "ui.log.conflict.remote_deleted", "error", "notes/f1.md", "main");
    realLogs.addLog("receive", "SettingCommitAck", "ui.log.conflict.rejected", "error", ".obsidian/app.json", "main");
    realLogs.addLog("receive", "FileCommitAck", "ui.log.conflict.attachment_changed", "error", "assets/a.png", "main");
    realLogs.addLog("receive", "FolderCommitAck", "ui.log.conflict.parent_missing", "error", "Proj/Sub", "main");
    const warning = realLogs.addLog("receive", "FileDownloadConflict", "interrupted", "warning", "assets/a.png", "main");
    assert.equal(realLogs.canRecover(realLogs.getLogs().find(row => row.id === warning)), true);
    assert.equal(realLogs.getUnreadFailedCount(), 5);

    realLogs.logReceivedMessage("NoteCommitAck", { code: 200, status: true, vault: "main", data: { path: "notes/f1.md" } }, "incremental");
    assert.equal(realLogs.getUnreadFailedCount(), 3, "NoteCommitAck clears both NoteCommitAck and NoteDeleteConflict failures");

    realLogs.logReceivedMessage("SettingCommitAck", { code: 200, status: true, vault: "main", data: { path: ".obsidian/app.json" } }, "incremental");
    realLogs.logReceivedMessage("FileCommitAck", { code: 200, status: true, vault: "main", data: { path: "assets/a.png" } }, "incremental");
    realLogs.logReceivedMessage("FolderCommitAck", { code: 200, status: true, vault: "main", data: { path: "Proj/Sub" } }, "incremental");
    assert.ok(realLogs.getLogs().find(row => row.id === warning).resolvedAt);
    assert.equal(realLogs.getUnreadFailedCount(), 0, "all vNext commit ACKs clear their corresponding failure badges");
  } finally {
    realLogs.dispose();
  }

  // --- (d) Single-pull notice i18n keys resolve cleanly across all 5 locales with zero Chinese leak in en ---
  let curLocale = "en";
  const langCache = { obsidian: { moment: { locale: () => curLocale } } };
  const loadLang = (id) => {
    if (langCache[id]) return langCache[id];
    const rel = id.startsWith("src/") ? id.slice(4) + ".ts" : id + ".ts";
    return (langCache[id] = loadTs(rel, loadLang));
  };
  const realLang = loadLang("src/i18n/lang");
  for (const loc of ["en", "zh-cn", "zh-tw", "ja", "ko"]) {
    curLocale = loc;
    const failMsg = realLang.$("ui.retry.pull_request_failed");
    const okMsg = realLang.$("ui.retry.pull_requested", { path: "notes/a.md" });
    assert.ok(failMsg && !failMsg.includes("ui."), `${loc} ui.retry.pull_request_failed must resolve`);
    assert.ok(okMsg && okMsg.includes("notes/a.md") && !okMsg.includes("ui.") && !okMsg.includes("${"), `${loc} ui.retry.pull_requested must resolve`);
    if (loc === "en") {
      assert.doesNotMatch(failMsg, /[\u4e00-\u9fff]/, "en ui.retry.pull_request_failed must not leak Chinese");
      assert.doesNotMatch(okMsg, /[\u4e00-\u9fff]/, "en ui.retry.pull_requested must not leak Chinese");
    }
  }
});

// =============================================================================
// 18. Bug #8: Defensive stale-revision invalidation when remote SyncModify /
//     SyncUpdate / SyncMtime / SyncRename / download arrives without revision,
//     plus rename oldPath tombstone & newPath hygiene across all 4 resource kinds
// =============================================================================

test("18. Remote SyncModify/SyncUpdate/SyncMtime/SyncRename invalidate stale revisions when revision is omitted and maintain rename oldPath/newPath hygiene", async () => {
  const h = createFullHarness({ manifestVersion: "3.3.0" });
  await h.wsManager.register();
  h.wsManager.client.isOpen = true;
  h.wsManager.handleStructuredMessage("Authorization", {
    code: 200,
    vault: "main",
    data: makeVNextCapabilities({
      commitProtocol: {
        enabled: true,
        version: 1,
        note: true,
        resource: true,
        requireNoteCommit: true,
        requireResourceCommit: true,
        tombstoneRevision: true,
      },
    }),
  });

  // Wire vault helpers needed for remote apply/mtime/rename/download flows
  const vault = h.plugin.app.vault;
  vault.create = async (p, body, opts = {}) => {
    const f = new FakeTFile(p, body, opts.mtime || Date.now(), opts.ctime || Date.now());
    h.diskFiles.set(normalizePath(p), f);
    return f;
  };
  vault.createBinary = async (p, buf, opts = {}) => {
    const f = new FakeTFile(p, new Uint8Array(buf), opts.mtime || Date.now(), opts.ctime || Date.now());
    h.diskFiles.set(normalizePath(p), f);
    return f;
  };
  vault.modify = async (f, body, opts = {}) => {
    const entry = h.diskFiles.get(normalizePath(f.path));
    if (entry) {
      entry.content = body;
      entry.stat.size = Buffer.byteLength(body, "utf8");
      if (opts.mtime) entry.stat.mtime = opts.mtime;
      if (opts.ctime) entry.stat.ctime = opts.ctime;
    }
  };
  vault.modifyBinary = async (f, buf, opts = {}) => {
    const entry = h.diskFiles.get(normalizePath(f.path));
    if (entry) {
      entry.content = new Uint8Array(buf);
      entry.stat.size = entry.content.byteLength;
      if (opts.mtime) entry.stat.mtime = opts.mtime;
      if (opts.ctime) entry.stat.ctime = opts.ctime;
    }
  };
  vault.rename = async (f, nextPath) => {
    const oldNorm = normalizePath(f.path);
    const newNorm = normalizePath(nextPath);
    if (h.diskFiles.has(oldNorm)) {
      h.diskFiles.delete(oldNorm);
      f.path = newNorm;
      f.name = newNorm.split("/").pop();
      h.diskFiles.set(newNorm, f);
    } else if (h.folderEntries.has(oldNorm)) {
      h.folderEntries.delete(oldNorm);
      f.path = newNorm;
      f.name = newNorm.split("/").pop();
      h.folderEntries.set(newNorm, f);
    }
  };
  vault.createFolder = async (p) => {
    const norm = normalizePath(p);
    const dir = new FakeTFolder(norm);
    h.folderEntries.set(norm, dir);
    return dir;
  };
  vault.getFolderByPath = (p) => h.folderEntries.get(normalizePath(p)) ?? null;
  vault.adapter.write = async (p, text, opts = {}) => {
    const prev = h.configFiles.get(p);
    h.configFiles.set(p, {
      content: text,
      mtime: opts.mtime || Date.now(),
      ctime: opts.ctime || prev?.ctime || Date.now(),
    });
  };
  vault.adapter.readBinary = async (p) => {
    const entry = h.configFiles.get(p);
    if (!entry) throw new Error("ENOENT");
    const enc = new TextEncoder().encode(entry.content);
    return enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength);
  };
  vault.adapter.writeBinary = async (p, buf, opts = {}) => {
    const prev = h.configFiles.get(p);
    h.configFiles.set(p, {
      content: new TextDecoder().decode(new Uint8Array(buf)),
      mtime: opts.mtime || Date.now(),
      ctime: opts.ctime || prev?.ctime || Date.now(),
    });
  };
  h.plugin.concurrencyLimiter.waitForDownload = async () => true;
  h.plugin.configHashManager.getConfirmedHash = (p) => h.configHashes.get(p) ?? null;
  h.plugin.configHashManager.hasConfirmedBaseline = (p, hash) => h.configHashes.get(p) === hash;
  h.plugin.configManager.updateFileState = noop;
  h.plugin.configManager.removeFileState = noop;

  // Virtual localStorage backing for setting tests
  const virtualStore = new Map();
  h.plugin.localStorageManager.getKeys = () => ["theme"];
  h.plugin.localStorageManager.pathToKey = (p) => p.slice(h.plugin.localStorageManager.syncPathPrefix.length);
  h.plugin.localStorageManager.getItemValue = (k) => virtualStore.get(k) ?? null;
  h.plugin.localStorageManager.handleReceivedUpdate = async (p, val) => {
    virtualStore.set(h.plugin.localStorageManager.pathToKey(p), val);
    return true;
  };

  // --- (a) NoteSyncModify & NoteSyncMtime ---
  const noteFile = new FakeTFile("notes/alpha.md", "v1", 1000, 1000);
  h.diskFiles.set("notes/alpha.md", noteFile);
  h.noteHashes.set("notes/alpha.md", realHelpers.hashContent("v1"));
  const staleNoteRev = vnextProtocol.computeRevision(1000, 1000, "v1");
  const freshNoteRev = vnextProtocol.computeRevision(3000, 3000, "v3");
  const mtimeNoteRev = vnextProtocol.computeRevision(4000, 4000, "v3");
  vnextProtocol.setCachedRevision(h.plugin, "note", "notes/alpha.md", staleNoteRev);

  // Without revision -> invalidates stale cached revision instead of leaving staleNoteRev behind
  await h.opNote.receiveNoteSyncModify({
    path: "notes/alpha.md",
    content: "v2",
    contentHash: realHelpers.hashContent("v2"),
    mtime: 2000,
    ctime: 1000,
  }, h.plugin);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "note", "notes/alpha.md"), undefined,
    "NoteSyncModify without revision must invalidate stale cached revision");

  // Clean sequential local edit right after missing-revision SyncModify must hydrate via ResourceHeads
  // instead of sending staleNoteRev as baseHash (preventing false-positive REVISION_CHANGED conflict)
  const serverV2Rev = vnextProtocol.computeRevision(2500, 2000, "v2");
  const origWsSend = h.wsManager.SendMessage;
  const headQueries = [];
  h.wsManager.SendMessage = async (action, data, before, after) => {
    before?.();
    h.sent.push({ action, data });
    after?.();
    if (action === wsAction.ResourceHeads) {
      headQueries.push({ kind: data.kind, paths: Array.from(data.paths) });
      const reqCtx = data.context;
      queueMicrotask(() => {
        h.wsManager.handleStructuredMessage(wsAction.ResourceHeadsAck, {
          code: 200,
          status: true,
          vault: "main",
          context: reqCtx,
          data: {
            items: [{
              path: "notes/alpha.md",
              exists: true,
              deleted: false,
              revision: serverV2Rev,
              contentHash: realHelpers.hashContent("v2"),
            }],
          },
        });
      });
    }
    return true;
  };
  noteFile.content = "v2-edited";
  noteFile.stat.mtime = 2600;
  noteFile.stat.size = Buffer.byteLength("v2-edited", "utf8");
  h.sent.length = 0;
  await h.opNote.noteModify(noteFile, h.plugin, false);
  h.wsManager.SendMessage = origWsSend;
  assert.deepEqual(headQueries, [{ kind: "note", paths: ["notes/alpha.md"] }],
    "Sequential edit after missing-revision SyncModify must refresh via ResourceHeads");
  const cleanEditCommit = h.sent.find((m) => m.action === wsAction.NoteCommit && m.data.path === "notes/alpha.md");
  assert.equal(cleanEditCommit?.data?.baseHash, serverV2Rev,
    "NoteCommit must use hydrated serverV2Rev, never staleNoteRev");
  // Settle in-flight note snapshot before next SyncModify
  h.wsManager.handleStructuredMessage(wsAction.NoteCommitAck, {
    code: 200,
    status: true,
    vault: "main",
    data: {
      path: "notes/alpha.md",
      lastTime: 2700,
      clientOpId: cleanEditCommit.data.clientOpId,
      revision: vnextProtocol.computeRevision(2700, 2600, "v2-edited"),
    },
  });

  // With revision -> caches freshNoteRev as before
  await h.opNote.receiveNoteSyncModify({
    path: "notes/alpha.md",
    content: "v3",
    contentHash: realHelpers.hashContent("v3"),
    mtime: 3000,
    ctime: 1000,
    revision: freshNoteRev,
  }, h.plugin);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "note", "notes/alpha.md"), freshNoteRev,
    "NoteSyncModify with revision must update cached revision");

  // NoteSyncMtime without revision -> invalidates cached revision (canonical revision depends on mtime)
  await h.opNote.receiveNoteSyncMtime({
    path: "notes/alpha.md",
    mtime: 3500,
    ctime: 1000,
  }, h.plugin);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "note", "notes/alpha.md"), undefined,
    "NoteSyncMtime without revision must invalidate stale cached revision");

  // NoteSyncMtime with revision -> updates cached revision
  await h.opNote.receiveNoteSyncMtime({
    path: "notes/alpha.md",
    mtime: 4000,
    ctime: 1000,
    revision: mtimeNoteRev,
  }, h.plugin);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "note", "notes/alpha.md"), mtimeNoteRev);

  // --- (b) SettingSyncModify (disk + virtual) & SettingSyncMtime ---
  const cfgPath = ".obsidian/app.json";
  h.configFiles.set(cfgPath, { content: '{"v":1}', mtime: 1000, ctime: 1000 });
  h.configHashes.set(cfgPath, realHelpers.hashContent('{"v":1}'));
  const staleCfgRev = vnextProtocol.computeRevision(1000, 1000, '{"v":1}');
  const freshCfgRev = vnextProtocol.computeRevision(3000, 3000, '{"v":3}');
  vnextProtocol.setCachedRevision(h.plugin, "setting", cfgPath, staleCfgRev);

  await h.opConfig.receiveConfigSyncModify({
    path: cfgPath,
    content: '{"v":2}',
    contentHash: realHelpers.hashContent('{"v":2}'),
    mtime: 2000,
    ctime: 1000,
  }, h.plugin);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "setting", cfgPath), undefined,
    "SettingSyncModify without revision must invalidate stale cached revision");

  await h.opConfig.receiveConfigSyncModify({
    path: cfgPath,
    content: '{"v":3}',
    contentHash: realHelpers.hashContent('{"v":3}'),
    mtime: 3000,
    ctime: 1000,
    revision: freshCfgRev,
  }, h.plugin);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "setting", cfgPath), freshCfgRev,
    "SettingSyncModify with revision must update cached revision");

  await h.opConfig.receiveConfigSyncMtime({
    path: cfgPath,
    mtime: 3500,
    ctime: 1000,
  }, h.plugin);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "setting", cfgPath), undefined,
    "SettingSyncMtime without revision must invalidate stale cached revision");

  // Virtual localStorage setting update without/with revision
  const virtPath = `${h.plugin.localStorageManager.syncPathPrefix}theme`;
  virtualStore.set("theme", "light");
  h.configHashes.set(virtPath, realHelpers.hashContent("light"));
  const staleVirtRev = vnextProtocol.computeRevision(1000, 1000, "light");
  const freshVirtRev = vnextProtocol.computeRevision(3000, 3000, "system");
  vnextProtocol.setCachedRevision(h.plugin, "setting", virtPath, staleVirtRev);

  await h.opConfig.receiveConfigSyncModify({
    path: virtPath,
    content: "dark",
    contentHash: realHelpers.hashContent("dark"),
    mtime: 2000,
    ctime: 1000,
  }, h.plugin);
  assert.equal(virtualStore.get("theme"), "dark");
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "setting", virtPath), undefined,
    "Virtual SettingSyncModify without revision must invalidate stale cached revision");

  await h.opConfig.receiveConfigSyncModify({
    path: virtPath,
    content: "system",
    contentHash: realHelpers.hashContent("system"),
    mtime: 3000,
    ctime: 1000,
    revision: freshVirtRev,
  }, h.plugin);
  assert.equal(virtualStore.get("theme"), "system");
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "setting", virtPath), freshVirtRev,
    "Virtual SettingSyncModify with revision must cache fresh revision");

  // --- (c) FileSyncUpdate (converged & chunk download) & FileSyncMtime ---
  const binV1 = new Uint8Array([1, 2, 3, 4]);
  const binHash1 = realHelpers.hashContent(Buffer.from(binV1).toString("latin1"));
  const fileEntry = new FakeTFile("assets/pic.bin", binV1, 1000, 1000);
  h.diskFiles.set("assets/pic.bin", fileEntry);
  h.noteHashes.set("assets/pic.bin", binHash1);
  const staleFileRev = vnextProtocol.computeRevision(1000, 1000, binV1);
  const freshFileRev = vnextProtocol.computeRevision(2000, 1000, binV1);
  vnextProtocol.setCachedRevision(h.plugin, "file", "assets/pic.bin", staleFileRev);

  // Converged FileSyncUpdate without revision -> invalidates stale cached revision
  await h.opFile.receiveFileSyncUpdate({
    path: "assets/pic.bin",
    pathHash: realHelpers.hashContent("assets/pic.bin"),
    contentHash: binHash1,
    size: binV1.byteLength,
    mtime: 2000,
    ctime: 1000,
  }, h.plugin);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "file", "assets/pic.bin"), undefined,
    "FileSyncUpdate (converged) without revision must invalidate stale cached revision");

  // Converged FileSyncUpdate with revision -> updates cached revision
  await h.opFile.receiveFileSyncUpdate({
    path: "assets/pic.bin",
    pathHash: realHelpers.hashContent("assets/pic.bin"),
    contentHash: binHash1,
    size: binV1.byteLength,
    mtime: 2000,
    ctime: 1000,
    revision: freshFileRev,
  }, h.plugin);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "file", "assets/pic.bin"), freshFileRev,
    "FileSyncUpdate with revision must update cached revision");

  // FileSyncMtime without revision -> invalidates cached revision
  const binRealHash = await realHelpers.hashArrayBuffer(binV1.buffer);
  h.noteHashes.set("assets/pic.bin", binRealHash);
  await h.opFile.receiveFileSyncMtime({
    path: "assets/pic.bin",
    mtime: 2500,
    ctime: 1000,
  }, h.plugin);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "file", "assets/pic.bin"), undefined,
    "FileSyncMtime without revision must invalidate stale cached revision");

  // Chunk download completion (assembleDownload) without & with revision
  const dlBytes = new Uint8Array([10, 20, 30, 40, 50]);
  const dlHash = await realHelpers.hashArrayBuffer(dlBytes.buffer);
  const dlPath = "assets/dl.bin";
  vnextProtocol.setCachedRevision(h.plugin, "file", dlPath, vnextProtocol.computeRevision(1000, 1000, new Uint8Array([1])));
  await h.opFile.receiveFileSyncUpdate({
    path: dlPath,
    pathHash: realHelpers.hashContent(dlPath),
    contentHash: dlHash,
    size: dlBytes.byteLength,
    mtime: 3000,
    ctime: 1000,
  }, h.plugin);
  const sessNoRev = "11111111-1111-4111-8111-111111111111";
  await h.opFile.receiveFileSyncChunkDownload({
    path: dlPath,
    sessionId: sessNoRev,
    totalChunks: 1,
    chunkSize: dlBytes.byteLength,
    size: dlBytes.byteLength,
  }, h.plugin);
  const buildChunkFrame = (sessionId, chunkIndex, payload) => {
    const sid = Buffer.from(sessionId, "ascii");
    assert.equal(sid.byteLength, 36);
    const hdr = Buffer.alloc(40);
    sid.copy(hdr, 0);
    hdr.writeUInt32BE(chunkIndex, 36);
    const frame = Buffer.concat([hdr, Buffer.from(payload)]);
    return frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
  };
  await h.opFile.handleFileChunkDownload(buildChunkFrame(sessNoRev, 0, dlBytes), h.plugin);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "file", dlPath), undefined,
    "Chunk download completion without session.revision must invalidate stale cached revision");

  const dlBytes2 = new Uint8Array([60, 70, 80]);
  const dlHash2 = await realHelpers.hashArrayBuffer(dlBytes2.buffer);
  const dlRev2 = vnextProtocol.computeRevision(4000, 1000, dlBytes2);
  const sessWithRev = "22222222-2222-4222-8222-222222222222";
  await h.opFile.receiveFileSyncUpdate({
    path: dlPath,
    pathHash: realHelpers.hashContent(dlPath),
    contentHash: dlHash2,
    size: dlBytes2.byteLength,
    mtime: 4000,
    ctime: 1000,
    revision: dlRev2,
  }, h.plugin);
  await h.opFile.receiveFileSyncChunkDownload({
    path: dlPath,
    sessionId: sessWithRev,
    totalChunks: 1,
    chunkSize: dlBytes2.byteLength,
    size: dlBytes2.byteLength,
  }, h.plugin);
  await h.opFile.handleFileChunkDownload(buildChunkFrame(sessWithRev, 0, dlBytes2), h.plugin);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "file", dlPath), dlRev2,
    "Chunk download completion with session.revision must cache new revision");

  // --- (d) FolderSyncModify ---
  const staleDirRev = vnextProtocol.computeRevision(1000, 1000, "");
  const freshDirRev = vnextProtocol.computeRevision(2000, 2000, "");
  vnextProtocol.setCachedRevision(h.plugin, "folder", "Projects/Alpha", staleDirRev);

  await h.opFolder.receiveFolderSyncModify({
    path: "Projects/Alpha",
    pathHash: realHelpers.hashContent("Projects/Alpha"),
    mtime: 2000,
    ctime: 1000,
  }, h.plugin);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "folder", "Projects/Alpha"), undefined,
    "FolderSyncModify without revision must invalidate stale cached revision");

  await h.opFolder.receiveFolderSyncModify({
    path: "Projects/Alpha",
    pathHash: realHelpers.hashContent("Projects/Alpha"),
    mtime: 2000,
    ctime: 1000,
    revision: freshDirRev,
  }, h.plugin);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "folder", "Projects/Alpha"), freshDirRev,
    "FolderSyncModify with revision must update cached revision");

  // --- (e) SyncRename hygiene (Note, File, Folder): oldPath tombstone/invalidation & newPath update/invalidation ---
  // 1) NoteSyncRename WITH lastTime and WITH revision
  const rnNote1 = new FakeTFile("notes/old1.md", "same-body", 1000, 1000);
  const rnHash1 = realHelpers.hashContent("same-body");
  h.diskFiles.set("notes/old1.md", rnNote1);
  h.noteHashes.set("notes/old1.md", rnHash1);
  vnextProtocol.setCachedRevision(h.plugin, "note", "notes/old1.md", vnextProtocol.computeRevision(1000, 1000, "same-body"));
  const rnNewRev1 = vnextProtocol.computeRevision(5000, 1000, "same-body");
  await h.opNote.receiveNoteSyncRename({
    oldPath: "notes/old1.md",
    path: "notes/new1.md",
    contentHash: rnHash1,
    mtime: 1000,
    ctime: 1000,
    lastTime: 5000,
    revision: rnNewRev1,
  }, h.plugin);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "note", "notes/old1.md"), "deleted:5000",
    "NoteSyncRename with lastTime must record tombstone revision on oldPath");
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "note", "notes/new1.md"), rnNewRev1,
    "NoteSyncRename with revision must cache revision on newPath");

  // 2) NoteSyncRename WITH lastTime and WITHOUT revision (preexisting stale revision at newPath must be invalidated)
  const rnNote2 = new FakeTFile("notes/old2.md", "body2", 1000, 1000);
  const rnHash2 = realHelpers.hashContent("body2");
  h.diskFiles.set("notes/old2.md", rnNote2);
  h.noteHashes.set("notes/old2.md", rnHash2);
  vnextProtocol.setCachedRevision(h.plugin, "note", "notes/old2.md", vnextProtocol.computeRevision(1000, 1000, "body2"));
  vnextProtocol.setCachedRevision(h.plugin, "note", "notes/new2.md", vnextProtocol.computeRevision(900, 900, "preexisting-stale"));
  await h.opNote.receiveNoteSyncRename({
    oldPath: "notes/old2.md",
    path: "notes/new2.md",
    contentHash: rnHash2,
    mtime: 1000,
    ctime: 1000,
    lastTime: 6000,
  }, h.plugin);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "note", "notes/old2.md"), "deleted:6000");
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "note", "notes/new2.md"), undefined,
    "NoteSyncRename without revision must invalidate preexisting stale revision on newPath");

  // 3) NoteSyncRename WITHOUT lastTime and WITHOUT revision -> both oldPath and newPath invalidated
  const rnNote3 = new FakeTFile("notes/old3.md", "body3", 1000, 1000);
  const rnHash3 = realHelpers.hashContent("body3");
  h.diskFiles.set("notes/old3.md", rnNote3);
  h.noteHashes.set("notes/old3.md", rnHash3);
  vnextProtocol.setCachedRevision(h.plugin, "note", "notes/old3.md", vnextProtocol.computeRevision(1000, 1000, "body3"));
  vnextProtocol.setCachedRevision(h.plugin, "note", "notes/new3.md", vnextProtocol.computeRevision(900, 900, "stale3"));
  await h.opNote.receiveNoteSyncRename({
    oldPath: "notes/old3.md",
    path: "notes/new3.md",
    contentHash: rnHash3,
    mtime: 1000,
    ctime: 1000,
  }, h.plugin);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "note", "notes/old3.md"), undefined,
    "NoteSyncRename without lastTime must invalidate oldPath");
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "note", "notes/new3.md"), undefined,
    "NoteSyncRename without revision must invalidate newPath");

  // 4) NoteSyncRename when local source diverged -> tombstones oldPath and invalidates newPath (never adopts remote revision)
  const rnNoteDiv = new FakeTFile("notes/div-old.md", "local-unsynced-edit", 1500, 1000);
  h.diskFiles.set("notes/div-old.md", rnNoteDiv);
  h.noteHashes.set("notes/div-old.md", realHelpers.hashContent("synced-base"));
  vnextProtocol.setCachedRevision(h.plugin, "note", "notes/div-old.md", vnextProtocol.computeRevision(1000, 1000, "synced-base"));
  vnextProtocol.setCachedRevision(h.plugin, "note", "notes/div-new.md", vnextProtocol.computeRevision(900, 900, "stale-dest"));
  await h.opNote.receiveNoteSyncRename({
    oldPath: "notes/div-old.md",
    path: "notes/div-new.md",
    contentHash: realHelpers.hashContent("synced-base"),
    mtime: 1000,
    ctime: 1000,
    lastTime: 7000,
    revision: vnextProtocol.computeRevision(7000, 1000, "synced-base"),
  }, h.plugin);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "note", "notes/div-old.md"), "deleted:7000");
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "note", "notes/div-new.md"), undefined,
    "Diverged NoteSyncRename must invalidate newPath rather than caching remote revision");

  // 5) FileSyncRename with & without revision
  const rnBin = new Uint8Array([9, 8, 7]);
  const rnBinHash = realHelpers.hashContent(Buffer.from(rnBin).toString("latin1"));
  h.diskFiles.set("assets/old.bin", new FakeTFile("assets/old.bin", rnBin, 1000, 1000));
  h.noteHashes.set("assets/old.bin", rnBinHash);
  vnextProtocol.setCachedRevision(h.plugin, "file", "assets/old.bin", vnextProtocol.computeRevision(1000, 1000, rnBin));
  vnextProtocol.setCachedRevision(h.plugin, "file", "assets/new.bin", vnextProtocol.computeRevision(800, 800, new Uint8Array([0])));
  await h.opFile.receiveFileSyncRename({
    oldPath: "assets/old.bin",
    path: "assets/new.bin",
    contentHash: rnBinHash,
    mtime: 1000,
    ctime: 1000,
    lastTime: 8100,
  }, h.plugin);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "file", "assets/old.bin"), "deleted:8100",
    "FileSyncRename with lastTime must tombstone oldPath");
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "file", "assets/new.bin"), undefined,
    "FileSyncRename without revision must invalidate stale newPath revision");

  const rnBinRev2 = vnextProtocol.computeRevision(8200, 1000, rnBin);
  await h.opFile.receiveFileSyncRename({
    oldPath: "assets/new.bin",
    path: "assets/final.bin",
    contentHash: rnBinHash,
    mtime: 1000,
    ctime: 1000,
    lastTime: 8200,
    revision: rnBinRev2,
  }, h.plugin);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "file", "assets/new.bin"), "deleted:8200");
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "file", "assets/final.bin"), rnBinRev2);

  // 6) FolderSyncRename with & without revision
  h.folderEntries.set("DirOld", new FakeTFolder("DirOld"));
  vnextProtocol.setCachedRevision(h.plugin, "folder", "DirOld", vnextProtocol.computeRevision(1000, 1000, ""));
  vnextProtocol.setCachedRevision(h.plugin, "folder", "DirMid", vnextProtocol.computeRevision(900, 900, ""));
  await h.opFolder.receiveFolderSyncRename({
    oldPath: "DirOld",
    oldPathHash: realHelpers.hashContent("DirOld"),
    path: "DirMid",
    pathHash: realHelpers.hashContent("DirMid"),
    mtime: 1000,
    ctime: 1000,
    lastTime: 9100,
  }, h.plugin);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "folder", "DirOld"), "deleted:9100",
    "FolderSyncRename with lastTime must tombstone oldPath");
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "folder", "DirMid"), undefined,
    "FolderSyncRename without revision must invalidate stale newPath revision");

  const folderFinalRev = vnextProtocol.computeRevision(9200, 1000, "");
  await h.opFolder.receiveFolderSyncRename({
    oldPath: "DirMid",
    oldPathHash: realHelpers.hashContent("DirMid"),
    path: "DirFinal",
    pathHash: realHelpers.hashContent("DirFinal"),
    mtime: 1000,
    ctime: 1000,
    lastTime: 9200,
    revision: folderFinalRev,
  }, h.plugin);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "folder", "DirMid"), "deleted:9200");
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "folder", "DirFinal"), folderFinalRev);
});

// =============================================================================
// 19. Bug #9: One-click in-place update reliability under GitHub API 403 rate
//     limit, direct-asset fallback (manifest.json/main.js/styles.css),
//     installed manifest.id preservation, and Zip Slip / validation safety
// =============================================================================

test("19. VersionManager & VersionBlockedModal survive GitHub API 403, fall back to direct assets, preserve manifest.id, and enforce Zip Slip & pre-write validation", async () => {
  const activeTimers = new Set();
  let timerSeq = 1;
  let requestHandler = async () => ({ status: 404, json: {} });
  let unzipHandler = () => ({});
  const notices = [];

  const versionMgrMod = loadTs("lib/utils/version_manager.ts", (id) => {
    switch (id) {
      case "obsidian":
        return {
          normalizePath,
          requestUrl: async (opts) => requestHandler(opts),
        };
      case "fflate":
        return { unzipSync: (buf) => unzipHandler(buf) };
      case "./helpers":
        return {
          dump: noop,
          getPluginDir: (p) => `.obsidian/plugins/${p.manifest.id}`,
          isVersionNew: realHelpers.isVersionNew,
          showSyncNotice: (m, _d, o) => notices.push({ m, o }),
        };
      case "../../i18n/lang":
        return { $: (k, p) => p ? `${k}:${JSON.stringify(p)}` : k, getLocale: () => "zh-CN" };
      default:
        throw new Error(`Unexpected require in version_manager: ${id}`);
    }
  }, {
    window: {
      setTimeout: (fn, ms = 0) => {
        if (ms >= 10000) {
          const handle = setTimeout(fn, ms);
          activeTimers.add(handle);
          return handle;
        }
        const id = timerSeq++;
        activeTimers.add(id);
        queueMicrotask(() => {
          if (activeTimers.delete(id)) fn();
        });
        return id;
      },
      clearTimeout: (id) => {
        activeTimers.delete(id);
        if (typeof id === "object" || typeof id === "number") clearTimeout(id);
      },
    },
  });

  const makeEl = (tag, opts = {}) => {
    const el = {
      tag,
      text: opts.text ?? "",
      href: opts.href ?? "",
      children: [],
      setAttribute(k, v) { this[k] = v; },
      removeAttribute(k) { delete this[k]; },
      setText(t) { this.text = t; },
      empty() { this.children.length = 0; },
      createEl(childTag, childOpts) {
        const c = makeEl(childTag, childOpts);
        this.children.push(c);
        return c;
      },
    };
    return el;
  };
  const buttons = [];
  class FakeModal {
    constructor(app) {
      this.app = app;
      this.titleEl = makeEl("div");
      this.contentEl = makeEl("div");
      this.closed = false;
    }
    open() { this.onOpen(); }
    close() { this.closed = true; this.onClose(); }
    onOpen() {}
    onClose() {}
  }
  class FakeSetting {
    constructor(parent) { this.parent = parent; }
    addButton(cb) {
      const btn = {
        text: "",
        cta: false,
        onClickFn: null,
        buttonEl: { disabled: false },
        setButtonText(t) { this.text = t; return this; },
        setCta() { this.cta = true; return this; },
        onClick(fn) { this.onClickFn = fn; return this; },
      };
      cb(btn);
      buttons.push(btn);
      return this;
    }
  }
  const modalMod = loadTs("views/version-blocked-modal.ts", (id) => {
    switch (id) {
      case "./upgrade-progress": return loadTs("views/upgrade-progress.ts", () => ({}));
      case "obsidian": return { Modal: FakeModal, Setting: FakeSetting };
      case "../i18n/lang": return { $: (k, p) => p ? `${k}:${JSON.stringify(p)}` : k };
      case "../lib/utils/helpers":
        return {
          dumpError: noop,
          isVersionNew: realHelpers.isVersionNew,
          showSyncNotice: (m, _d, o) => notices.push({ m, o }),
        };
      default: throw new Error(`Unexpected require in version-blocked-modal: ${id}`);
    }
  }, {
    window: { open: noop, setTimeout, clearTimeout },
    AbortController,
  });

  const makePlugin = (manifestId = "fast-note-sync-rev", updateSource = "altered") => {
    const writtenFiles = new Map();
    const reloadEvents = [];
    const plugin = {
      manifest: { id: manifestId, version: "3.2.19" },
      settings: { api: "https://sync.example.com", updateSource },
      localStorageManager: { getMetadata: () => "", setMetadata: noop },
      menuManager: { refreshUpgradeBadge: noop },
      app: {
        vault: {
          adapter: {
            exists: async () => true,
            mkdir: async () => {},
            writeBinary: async (p, buf) => { writtenFiles.set(p, new Uint8Array(buf)); },
          },
        },
        plugins: {
          disablePlugin: async (id) => reloadEvents.push(`disable:${id}`),
          loadManifests: async () => reloadEvents.push("loadManifests"),
          enablePlugin: async (id) => reloadEvents.push(`enable:${id}`),
        },
      },
    };
    const vm = new versionMgrMod.VersionManager(plugin);
    plugin.versionManager = vm;
    return { plugin, vm, writtenFiles, reloadEvents };
  };

  // --- (a) resolveLatestPluginTag: api.github.com 403 -> releases/latest redirect URL fallback ---
  {
    const { vm } = makePlugin();
    const urls = [];
    requestHandler = async (opts) => {
      urls.push(opts.url);
      if (opts.url.includes("api.github.com")) {
        return { status: 403, json: { message: "API rate limit exceeded" } };
      }
      if (opts.url === "https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases/latest") {
        return {
          status: 302,
          headers: { Location: "https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases/tag/v3.3.1" },
          text: "",
        };
      }
      return { status: 500, json: {} };
    };
    const tag = await vm.resolveLatestPluginTag("3.3.0", true);
    assert.equal(tag, "v3.3.1", "must extract tag from releases/latest redirect Location on GitHub API 403");
    assert.equal(urls.some((u) => u.endsWith("/api/version")), false, "must not need /api/version when releases/latest succeeds");
  }

  // --- (b) resolveLatestPluginTag: api.github.com 403 -> releases/latest HTML body fallback ---
  {
    const { vm } = makePlugin();
    requestHandler = async (opts) => {
      if (opts.url.includes("api.github.com")) {
        throw new Error("Request failed, status 403");
      }
      if (opts.url === "https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases/latest") {
        return {
          status: 200,
          text: '<html><head><link rel="canonical" href="https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases/tag/3.3.0"></head><body></body></html>',
        };
      }
      return { status: 500, json: {} };
    };
    const tag = await vm.resolveLatestPluginTag("3.3.0", true);
    assert.equal(tag, "3.3.0", "must extract tag from releases/latest HTML body on GitHub API 403");
  }

  // --- (c) resolveLatestPluginTag: all metadata endpoints fail -> minRequiredVersion last-resort fallback ---
  {
    const { vm } = makePlugin();
    requestHandler = async () => ({ status: 403, json: { message: "rate limited" }, text: "Forbidden" });
    const tag = await vm.resolveLatestPluginTag("3.3.0", true);
    assert.equal(tag, "3.3.0", "must fall back to minRequiredVersion when all metadata endpoints fail");
  }

  // --- (d) upgradePlugin (zip path): preserves installed manifest.id ("fast-note-sync" vs "fast-note-sync-rev") & hot-reloads ---
  {
    const { vm, writtenFiles, reloadEvents } = makePlugin("fast-note-sync", "altered");
    requestHandler = async (opts) => {
      if (opts.url.endsWith("/3.3.0/fast-note-sync-v3.3.0.zip")) {
        return { status: 200, arrayBuffer: new Uint8Array([1, 2, 3]).buffer };
      }
      return { status: 404 };
    };
    unzipHandler = () => ({
      "fast-note-sync/manifest.json": new TextEncoder().encode('{"id":"fast-note-sync-rev","version":"3.3.0","name":"Fast Note Sync"}'),
      "fast-note-sync/main.js": new TextEncoder().encode("module.exports = {};"),
    });
    await vm.upgradePlugin(noop, undefined, "3.3.0", true);
    const writtenManifestRaw = new TextDecoder().decode(writtenFiles.get(".obsidian/plugins/fast-note-sync/manifest.json"));
    const writtenManifest = JSON.parse(writtenManifestRaw);
    assert.equal(writtenManifest.id, "fast-note-sync", "zip upgrade must preserve installed manifest.id");
    assert.equal(writtenManifest.version, "3.3.0");
    assert.ok(writtenFiles.has(".obsidian/plugins/fast-note-sync/main.js"));
    assert.deepEqual(reloadEvents, ["disable:fast-note-sync", "loadManifests", "enable:fast-note-sync"]);
  }

  // --- (e) upgradePlugin (zip 404 -> direct assets fallback): manifest.json + main.js + styles.css (and optional styles.css 404) ---
  {
    const { vm, writtenFiles, reloadEvents } = makePlugin("fast-note-sync", "altered");
    const requested = [];
    requestHandler = async (opts) => {
      requested.push(opts.url);
      if (opts.url.endsWith(".zip")) return { status: 404 };
      if (opts.url === "https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases/download/3.3.0/manifest.json") {
        return { status: 200, arrayBuffer: new TextEncoder().encode('{"id":"fast-note-sync-rev","version":"3.3.0"}').buffer };
      }
      if (opts.url === "https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases/download/3.3.0/main.js") {
        return { status: 200, arrayBuffer: new TextEncoder().encode("/* v3.3.0 */").buffer };
      }
      if (opts.url === "https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases/download/3.3.0/styles.css") {
        return { status: 200, arrayBuffer: new TextEncoder().encode(".fns { color: red; }").buffer };
      }
      return { status: 404 };
    };
    await vm.upgradePlugin(noop, undefined, "3.3.0", true);
    assert.ok(requested.some((u) => u.endsWith("/3.3.0/fast-note-sync-v3.3.0.zip")));
    assert.ok(requested.some((u) => u.endsWith("/3.3.0/manifest.json")));
    assert.ok(requested.some((u) => u.endsWith("/3.3.0/main.js")));
    assert.ok(requested.some((u) => u.endsWith("/3.3.0/styles.css")));
    const parsedManifest = JSON.parse(new TextDecoder().decode(writtenFiles.get(".obsidian/plugins/fast-note-sync/manifest.json")));
    assert.equal(parsedManifest.id, "fast-note-sync", "direct-asset upgrade must preserve installed manifest.id");
    assert.equal(new TextDecoder().decode(writtenFiles.get(".obsidian/plugins/fast-note-sync/main.js")), "/* v3.3.0 */");
    assert.equal(new TextDecoder().decode(writtenFiles.get(".obsidian/plugins/fast-note-sync/styles.css")), ".fns { color: red; }");
    assert.deepEqual(reloadEvents, ["disable:fast-note-sync", "loadManifests", "enable:fast-note-sync"]);

    // Optional styles.css returning 404 must still succeed cleanly
    const second = makePlugin("fast-note-sync-rev", "altered");
    requestHandler = async (opts) => {
      if (opts.url.endsWith("/manifest.json")) {
        return { status: 200, text: '{"id":"fast-note-sync-rev","version":"3.3.0"}' };
      }
      if (opts.url.endsWith("/main.js")) {
        return { status: 200, text: "/* ok */" };
      }
      return { status: 404 };
    };
    await second.vm.upgradePlugin(noop, undefined, "3.3.0", true);
    assert.ok(second.writtenFiles.has(".obsidian/plugins/fast-note-sync-rev/manifest.json"));
    assert.ok(second.writtenFiles.has(".obsidian/plugins/fast-note-sync-rev/main.js"));
    assert.equal(second.writtenFiles.has(".obsidian/plugins/fast-note-sync-rev/styles.css"), false);
    assert.deepEqual(second.reloadEvents, ["disable:fast-note-sync-rev", "loadManifests", "enable:fast-note-sync-rev"]);
  }

  // --- (f) Pre-write validation: corrupted manifest.json or empty main.js must NOT write any file ---
  {
    const { vm, writtenFiles, reloadEvents } = makePlugin("fast-note-sync-rev", "altered");
    requestHandler = async (opts) => {
      if (opts.url.endsWith("/manifest.json")) {
        return { status: 200, text: '{"id":"fast-note-sync-rev"}' }; // missing version
      }
      if (opts.url.endsWith("/main.js")) {
        return { status: 200, text: "/* ok */" };
      }
      return { status: 404 };
    };
    await assert.rejects(() => vm.upgradePlugin(noop, undefined, "3.3.0", true), /version/i);
    assert.equal(writtenFiles.size, 0, "invalid manifest.json must not write any files");
    assert.equal(reloadEvents.length, 0);

    requestHandler = async (opts) => {
      if (opts.url.endsWith("/manifest.json")) {
        return { status: 200, text: '{"id":"fast-note-sync-rev","version":"3.3.0"}' };
      }
      if (opts.url.endsWith("/main.js")) {
        return { status: 200, arrayBuffer: new ArrayBuffer(0), text: "" };
      }
      return { status: 404 };
    };
    await assert.rejects(() => vm.upgradePlugin(noop, undefined, "3.3.0", true), /main\.js.*empty/i);
    assert.equal(writtenFiles.size, 0, "empty main.js must not write manifest.json or corrupt plugin");
    assert.equal(reloadEvents.length, 0);
  }

  // --- (g) Zip Slip rejection is still enforced immediately without writing any file or falling back ---
  {
    const { vm, writtenFiles, reloadEvents } = makePlugin("fast-note-sync-rev", "altered");
    const requested = [];
    requestHandler = async (opts) => {
      requested.push(opts.url);
      if (opts.url.endsWith(".zip")) {
        return { status: 200, arrayBuffer: new Uint8Array([1, 2, 3]).buffer };
      }
      return { status: 200, text: '{"id":"fast-note-sync-rev","version":"3.3.0"}' };
    };
    unzipHandler = () => ({
      "main.js": new TextEncoder().encode("/* ok */"),
      "../evil.js": new TextEncoder().encode("pwned"),
    });
    await assert.rejects(() => vm.upgradePlugin(noop, undefined, "3.3.0", true), /Zip Slip/i);
    assert.equal(writtenFiles.size, 0, "Zip Slip must block before writing ANY extracted file");
    assert.equal(reloadEvents.length, 0);
    assert.equal(requested.length, 1, "Zip Slip must not fall back to direct-asset downloads");
  }

  // --- (h) End-to-end VersionBlockedModal one-click CTA under API 403 + zip 404 + v-prefixed direct assets ---
  {
    buttons.length = 0;
    const { plugin, writtenFiles, reloadEvents } = makePlugin("fast-note-sync", "cnb");
    requestHandler = async (opts) => {
      if (opts.url.includes("api.github.com")) return { status: 403, json: { message: "rate limited" } };
      if (opts.url.endsWith("/releases/latest")) return { status: 503, text: "unavailable" };
      if (opts.url.endsWith("/api/version")) return { status: 200, json: { status: true, data: {} } };
      if (opts.url === "https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases/download/v3.3.0/manifest.json") {
        return { status: 200, text: '{"id":"fast-note-sync-rev","version":"3.3.0"}' };
      }
      if (opts.url === "https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases/download/v3.3.0/main.js") {
        return { status: 200, text: "// v3.3.0 bundle" };
      }
      return { status: 404 };
    };
    const blocked = {
      reason: "SERVER_REQUIRES_VNEXT_CLIENT",
      minClientVersion: "3.3.0",
      minProtocolVersion: 3,
      serverVersion: "3.10.0",
      upgradeRequired: true,
    };
    const modal = new modalMod.VersionBlockedModal(plugin.app, plugin, blocked);
    modal.open();
    const ctaBtn = buttons.find((b) => b.cta);
    assert.ok(ctaBtn);
    ctaBtn.onClickFn();
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(modal.closed, true, "VersionBlockedModal must close cleanly after end-to-end in-place upgrade");
    const savedManifest = JSON.parse(new TextDecoder().decode(writtenFiles.get(".obsidian/plugins/fast-note-sync/manifest.json")));
    assert.equal(savedManifest.id, "fast-note-sync");
    assert.equal(savedManifest.version, "3.3.0");
    assert.deepEqual(reloadEvents, ["disable:fast-note-sync", "loadManifests", "enable:fast-note-sync"]);
    assert.equal(activeTimers.size, 0, "no dangling timers left after upgrade completes");
  }
});

async function attachmentRecoveryFixture(remote = [1, 2, 3]) {
  const h = createFullHarness();
  await h.wsManager.register();
  h.wsManager.client.isOpen = true;
  h.wsManager.handleStructuredMessage("Authorization", { code: 200, vault: "main", data: makeVNextCapabilities() });
  const path = "recovery.json";
  const file = new FakeTFile(path, new Uint8Array([1, 2, 3]), 3000, 2000);
  h.diskFiles.set(path, file);
  const bytes = new Uint8Array(remote);
  const head = { path, exists: true, deleted: false, lastTime: 4000, mtime: 2000, size: bytes.length,
    contentHash: await realHelpers.hashArrayBuffer(bytes.buffer), revision: vnextProtocol.computeRevision(4000, 2000, bytes) };
  const backups = new Map();
  Object.assign(h.plugin.app.vault.adapter, {
    writeBinary: async (key, value) => backups.set(key, value.slice(0)),
    readBinary: async key => backups.get(key),
  });
  h.plugin.api = { readAttachmentForBackup: async () => bytes.buffer.slice(0) };
  h.plugin.fileHashManager.awaitingRepair = () => !h.noteHashes.has(path);
  h.plugin.smartSync = { holdRepair: () => !h.noteHashes.has(path) };
  h.sent.length = 0;
  h.wsManager.SendMessage = async (action, data) => {
    h.sent.push({ action, data });
    if (action === wsAction.ResourceHeads) queueMicrotask(() => {
      h.wsManager.handleStructuredMessage(wsAction.ResourceHeadsAck, {
        code: 200, status: true, vault: "main", context: data.context, data: { items: [head] },
      });
    });
    return true;
  };
  return { h, file, path, head, backups };
}

test("attachment recovery verifies identical full bytes without a commit and resolves the old error", async () => {
  const { h, path, head } = await attachmentRecoveryFixture();
  assert.equal(await h.operatorMod.retrySingleFile(h.plugin, path, "attachment"), true);
  assert.deepEqual(h.sent.map(m => m.action), [wsAction.ResourceHeads]);
  assert.equal(h.noteHashes.get(path), head.contentHash);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "file", path), head.revision);
  assert.ok(h.logs.some(l => l.kind === "resolveFailures" && l.args[0].includes("IndexRecovery") && l.args[1] === path));
});

test("attachment recovery cancellation, damaged backup, tombstone and local edit all fail closed", async () => {
  const { h, file, path, head, backups } = await attachmentRecoveryFixture([4, 5, 6]);
  head.contentHash = await realHelpers.hashArrayBuffer(file.content.buffer);
  const retry = decide => h.opFile.retryAttachment(file, h.plugin, decide);
  assert.equal(await retry(async () => false), "cancelled");
  assert.equal(backups.size, 0);
  const adapter = h.plugin.app.vault.adapter;
  const read = adapter.readBinary;
  adapter.readBinary = async () => new Uint8Array([7, 8, 9]).buffer;
  await assert.rejects(retry(async () => true), /backup_failed/);
  adapter.readBinary = read;
  assert.equal(await retry(async () => { file.content = new Uint8Array([3, 2, 1]); return true; }), "blocked");
  head.deleted = true;
  assert.equal(await retry(async () => true), "blocked");
  assert.ok(h.sent.every(m => m.action === wsAction.ResourceHeads));
  assert.equal(h.noteHashes.has(path), false);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "file", path), undefined);
});

test("attachment recovery archives remote bytes and binds approval to a single conditional write", async () => {
  const { h, file, path, head, backups } = await attachmentRecoveryFixture([4, 5, 6]);
  assert.equal(await h.opFile.retryAttachment(file, h.plugin, async () => true), "sent");
  assert.deepEqual([...new Uint8Array([...backups.values()][0])], [4, 5, 6]);
  const commit = h.sent.at(-1);
  assert.equal(commit.action, wsAction.FileCommit);
  assert.equal(commit.data.baseHash, head.revision);
  assert.equal(h.noteHashes.has(path), false);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "file", path), undefined);
  h.wsManager.handleStructuredMessage(wsAction.FileCommitAck, {
    code: 441, status: false, vault: "main", details: "REVISION_CHANGED",
    data: { path, clientOpId: commit.data.clientOpId, reason: "REVISION_CHANGED",
      conflict: { ...head, cause: "modified", kind: "file", revision: "sha256:" + "9".repeat(64),
        contentHash: commit.data.contentHash, contentOmitted: true } },
  });
  assert.equal(h.noteHashes.has(path), false);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "file", path), undefined);
  assert.equal(h.state.pendingFileSendSnapshots.has(path), false);
});

test("attachment recovery ignores pre-upgrade live revisions without an acknowledged base", async () => {
  const { h, path, head } = await attachmentRecoveryFixture([4, 5, 6]);
  vnextProtocol.setCachedRevision(h.plugin, "file", path, head.revision);
  const result = await vnextProtocol.resolveCommitBaseHash(h.plugin, "file", path, "modify", null);
  assert.equal(result.baseHash, "absent");
});

test("attachment recovery creates only on confirmed absence and never adopts a rejected write", async () => {
  const { h, file, path, head, backups } = await attachmentRecoveryFixture();
  Object.assign(head, { exists: false, revision: "absent" });
  assert.equal(await h.opFile.retryAttachment(file, h.plugin, async () => assert.fail()), "sent");
  assert.equal(backups.size, 0);
  const commit = h.sent.at(-1);
  assert.equal(commit.data.baseHash, "absent");
  const rejected = { ...head, exists: true, cause: "already_exists", kind: "file",
    revision: "sha256:" + "f".repeat(64), contentHash: "different", contentOmitted: true };
  const reject = clientOpId => h.wsManager.handleStructuredMessage(wsAction.FileCommitAck, {
    code: 441, status: false, vault: "main", details: "REVISION_CHANGED",
    data: { path, clientOpId, reason: "REVISION_CHANGED", conflict: rejected },
  });
  reject(commit.data.clientOpId);
  assert.equal(h.state.pendingFileSendSnapshots.has(path), false);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "file", path), undefined);
  h.plugin.smartSync.holdRepair = () => false;
  assert.equal(await h.opFile.fileModify(file, h.plugin), true);
  reject(h.sent.at(-1).data.clientOpId);
  assert.equal(vnextProtocol.getCachedRevision(h.plugin, "file", path), undefined);
  assert.equal(h.noteHashes.has(path), false);
});

async function scopedFileFixture() {
  const { h, file, path, head, backups } = await attachmentRecoveryFixture([4, 5, 6]);
  const vault = h.plugin.app.vault;
  h.plugin.configConflictManager.isResolving = () => false;
  h.plugin.concurrencyLimiter.waitForDownload = async () => true;
  h.plugin.smartSync = { holdRepair: () => true, interruptedPath: () => true, checkpointDownloads: noop, retryTransfer: noop };
  h.plugin.fileHashManager.requiresVerification = () => true;
  h.plugin.configManager.updateFileState = noop;
  vault.modifyBinary = async (entry, buf) => { entry.content = new Uint8Array(buf); };
  vault.adapter.read = async key => (h.configFiles.get(key) ?? h.diskFiles.get(key)).content;
  vault.adapter.readBinary = async key => backups.get(key) ?? (h.diskFiles.has(key)
    ? vault.readBinary(h.diskFiles.get(key)) : new TextEncoder().encode(await vault.adapter.read(key)).buffer);
  const exists = vault.adapter.exists;
  vault.adapter.exists = async key => backups.has(key) || exists(key);
  vault.adapter.remove = async key => backups.delete(key);
  vault.adapter.copy = async (key, dest) => backups.set(dest, await vault.adapter.readBinary(key));
  return {h, file, path, head, backups};
}

test("explicit pull replaces only the chosen interrupted attachment, archives the exact original and repairs the baseline", async () => {
  const {h, file, path, head, backups} = await scopedFileFixture();
  const api = h.singleFile();
  await api.syncSingleFile(h.plugin, path, "pull");
  const context = h.state.activeSyncContext;
  assert.deepEqual(h.sent.map(m => m.action), ["FileSync"]);
  assert.equal(h.sent[0].data.direction, "pull");
  assert.deepEqual(Array.from(h.sent[0].data.missingFiles, f => f.path), [path]);
  assert.equal(h.state.singlePullGuard("other", path, "file"), undefined);
  assert.equal(h.state.singlePullGuard(context, "other.bin", "file"), undefined);
  assert.equal(h.state.singlePullGuard(context, path, "note"), undefined);
  assert.equal(h.state.direction, undefined);
  assert.equal(h.noteHashes.has(path), false);
  const sessionId = "11111111-1111-4111-8111-111111111111";
  await h.opFile.receiveFileSyncUpdate({...head, context, pathHash: realHelpers.hashContent(path)}, h.plugin);
  assert.equal(h.sent.at(-1).action, "FileChunkDownload");
  await h.opFile.receiveFileSyncChunkDownload({path, sessionId, totalChunks:1, chunkSize:3, size:3}, h.plugin);
  const frame = new Uint8Array(43);
  frame.set(new TextEncoder().encode(sessionId));
  frame.set([4,5,6],40);
  await h.opFile.handleFileChunkDownload(frame.buffer, h.plugin);
  assert.deepEqual([...file.content], [4,5,6]);
  assert.deepEqual([...new Uint8Array([...backups].find(([key])=>key.endsWith("-local.bin"))[1])], [1,2,3]);
  assert.equal(h.noteHashes.get(path), head.contentHash);
  assert.equal(h.state.appliedFile.modify, 1);
  assert.equal(h.metadata.get("lastFileSyncTime"), 234567);
});

test("single pull aborts on cancellation, same-size edits or switched vault and never authorizes a later round", async () => {
  const {h, file, path} = await scopedFileFixture();
  await h.singleFile(() => false).syncSingleFile(h.plugin, path, "pull");
  assert.equal(h.sent.length, 0);
  await h.singleFile().syncSingleFile(h.plugin, path, "pull");
  const guard = h.state.singlePull.beforeWrite;
  file.content = new Uint8Array([3,2,1]);
  await assert.rejects(guard, /single.changed/);
  h.plugin.settings.vault = "other";
  await assert.rejects(guard, /single.changed/);
  h.plugin.settings.vault = "main";
  h.state.activeSyncContext = "later";
  await assert.rejects(guard, /single.changed/);
  assert.equal(h.noteHashes.has(path),false);
});

test("single-file push uses a guarded FileCommit even for interrupted paths and leaves settlement to the ACK", async () => {
  const {h, path, head, backups} = await scopedFileFixture();
  const api = h.singleFile();
  assert.deepEqual([...api.singleFileOptions(h.plugin,path)],["pull","push"]);
  h.plugin.settings.readonlySyncEnabled = true;
  assert.deepEqual([...api.singleFileOptions(h.plugin,path)],["pull"]);
  await assert.rejects(api.syncSingleFile(h.plugin,path,"push"), /unavailable/);
  h.plugin.settings.readonlySyncEnabled = false;
  assert.deepEqual([...api.singleFileOptions(h.plugin,"../secret")],[]);
  h.state.conflictedPaths.add(path);
  assert.deepEqual([...api.singleFileOptions(h.plugin,path)],[]);
  h.state.conflictedPaths.clear();
  await api.syncSingleFile(h.plugin, path, "push");
  assert.deepEqual(h.sent.map(m=>m.action),["ResourceHeads","FileCommit"]);
  assert.equal(h.sent[1].data.baseHash, head.revision);
  assert.equal(h.sent[1].data.path, path);
  assert.equal(h.noteHashes.has(path),false);
  assert.deepEqual([...new Uint8Array([...backups.values()][0])],[4,5,6]);
});

for (const setting of [false,true]) {
  const path = setting ? ".obsidian/app.json" : "note.md";
  const local = '{"a":1}', remote = '{"a":2}';
  const setup = async () => {
    const {h, head, backups} = await scopedFileFixture();
    const hashes = setting ? h.configHashes : h.noteHashes;
    head.path = path;
    head.revision = vnextProtocol.computeRevision(4000,2000,remote);
    head.contentHash = realHelpers.hashContent(remote);
    if (setting) h.configFiles.set(path,{content:local,mtime:3000,ctime:2000});
    else h.diskFiles.set(path,new FakeTFile(path,local,3000,2000));
    h.plugin.lastSyncMtime.set(path,3000);
    hashes.set(path,realHelpers.hashContent(local));
    return {h, head, hashes, backups};
  };
  test("explicit push bypasses a stale unchanged cache and pins the remote revision for "+path, async () => {
    const {h,head,hashes} = await setup();
    await h.singleFile().syncSingleFile(h.plugin,path,"push");
    assert.deepEqual(h.sent.map(m=>m.action),["ResourceHeads",setting ? "SettingCommit" : "NoteCommit"]);
    assert.equal(h.sent[1].data.baseHash,head.revision);
    assert.equal(h.sent[1].data.content,local);
    assert.equal(hashes.get(path),realHelpers.hashContent(local));
  });
  test("explicit pull backs up local content and settles the exact path for "+path, async () => {
    const {h,head,hashes,backups} = await setup();
    hashes.delete(path);
    await h.singleFile().syncSingleFile(h.plugin,path,"pull");
    const apply = setting ? h.opConfig.receiveConfigSyncModify : h.opNote.receiveNoteSyncModify;
    await apply({...head,content:remote,context:h.state.activeSyncContext},h.plugin);
    assert.equal(new TextDecoder().decode([...backups.values()][0]),local);
    assert.equal(hashes.get(path),head.contentHash);
    assert.equal((setting ? h.state.appliedConfig : h.state.appliedNote).modify,1);
  });
}

test("variant deletion only trashes the confirmed local copy without sending a remote delete", async () => {
  const {h, file, path} = await scopedFileFixture();
  const p = h.plugin;
  h.noteHashes.set(path,"old");
  h.noteHashes.set("unrelated","keep");
  p.lastSyncMtime.set(path,3000);
  let removed = false;
  p.app.vault.adapter.trashLocal = async target => {
    assert.equal(target,path);
    assert.equal(h.diskFiles.get(target),file);
    assert.equal(p.lastSyncPathDeleted.has(path),true);
    removed = h.diskFiles.delete(path);
  };
  const api = h.singleFile((title, detail) => {
    assert.match(title,/deleteLocal/);
    assert.ok(detail.includes(path));
    return true;
  });
  assert.equal(await api.trashLocalAttachment(p,path,"deleteLocal",()=>true),true);
  assert.equal(removed,true);
  assert.equal(h.noteHashes.has(path),false);
  assert.equal(h.noteHashes.get("unrelated"),"keep");
  assert.equal(p.lastSyncMtime.has(path),false);
  assert.deepEqual(h.sent,[]);
});

test("variant deletion stops on cancellation, stale consent, changed bytes or pending transfers", async () => {
  const {h, file, path} = await scopedFileFixture();
  const p = h.plugin;
  let count = 0;
  p.app.vault.adapter.trashLocal = async () => { count++; };
  assert.equal(await h.singleFile(()=>false).trashLocalAttachment(p,path,"deleteLocal",()=>true),false);
  let valid = true;
  const stale = h.singleFile(()=>{valid=false; return true;});
  await assert.rejects(stale.trashLocalAttachment(p,path,"deleteLocal",()=>valid),/single.changed/);
  const edit = h.singleFile(()=>{file.content = new Uint8Array([3,2,1]); return true;});
  await assert.rejects(edit.trashLocalAttachment(p,path,"deleteLocal",()=>true),/single.changed/);
  p.pendingUploadHashes.set(path,"pending");
  await assert.rejects(h.singleFile().trashLocalAttachment(p,path,"deleteLocal",()=>true),/unavailable/);
  assert.equal(count,0);
  assert.deepEqual(h.sent,[]);
});

test("local deletion retry requires a confirmed cloud deletion and the original sync baseline", async () => {
  const {h,file,path,head} = await scopedFileFixture();
  const p = h.plugin;
  p.fileHashManager.requiresVerification = () => false;
  const hash = realHelpers.hashContent(Buffer.from(file.content).toString("latin1"));
  h.noteHashes.set(path,hash);
  p.app.vault.adapter.trashLocal = async key => {
    assert.equal(key,path);
    assert.ok(p.lastSyncPathDeleted.has(key));
    h.diskFiles.delete(key);
  };
  const retry = (accept) => h.singleFile(accept).trashLocalAttachment(p,path,"retryDelete",()=>true);
  assert.equal(await retry(()=>false),false);
  assert.equal(h.sent.length,0);
  await assert.rejects(retry(),/deleteRestored/);
  head.deleted = true;
  head.exists = false;
  head.revision = vnextProtocol.tombstoneRevision(head.lastTime);
  h.noteHashes.set(path,"different");
  await assert.rejects(retry(),/未核实/);
  assert.equal(h.diskFiles.get(path),file);
  h.noteHashes.set(path,hash);
  assert.equal(await retry(),true);
  assert.equal(h.diskFiles.has(path),false);
  assert.equal(h.noteHashes.has(path),false);
  assert.ok(h.sent.every(m=>m.action===wsAction.ResourceHeads));
});

test("local deletion failures preserve the system error and never overwrite the sync baseline", async () => {
  const {h,file,path} = await scopedFileFixture();
  const p = h.plugin;
  const hash = realHelpers.hashContent(Buffer.from(file.content).toString("latin1"));
  h.noteHashes.set(path,hash);
  p.fileHashManager.requiresVerification = () => false;
  p.app.fileManager = {trashFile: async () => {throw Object.assign(Error("blocked"),{code:"EACCES"});}};
  await h.opFile.receiveFileSyncDelete({path},p);
  const log=h.logs.find(l=>l.kind==="addLog" && l.args[1]==="FileDelete");
  assert.equal(log.args[6].cause,"local_delete");
  assert.match(log.args[2],/EACCES/);
  assert.equal(h.diskFiles.get(path),file);
  assert.equal(h.noteHashes.get(path),hash);
  assert.deepEqual(h.sent,[]);
});

test("live edit then move waits for its exact ACK, rebases the move and retires only the old path", async () => {
  const h = createFullHarness();
  await h.wsManager.register();
  h.wsManager.client.isOpen = true;
  h.wsManager.handleStructuredMessage("Authorization", { code: 200, vault: "main", data: makeVNextCapabilities() });
  const source = "draft/a.md", target = "done/b.md";
  const file = new FakeTFile(source, "new", 3000);
  h.diskFiles.set(source, file);
  h.plugin.fileHashManager.setFileHash(source, realHelpers.hashContent("old"), 2000, 3);
  vnextProtocol.setCachedRevision(h.plugin, "note", source, vnextProtocol.computeRevision(2001, 2000, "old"));
  await h.opNote.noteModify(file, h.plugin, true);
  const edit = h.sent.at(-1);
  assert.equal(edit.action, "NoteCommit");
  h.diskFiles.delete(source);
  file.path = target;
  h.diskFiles.set(target, file);
  const moves = () => h.sent.filter(m => m.action === "NoteCommitRename");
  await h.opNote.noteRename(file, source, h.plugin, true);
  assert.equal(moves().length, 0, "do not send the pre-edit revision");
  const revision = vnextProtocol.computeRevision(3010, 3000, "new");
  // Desktop Obsidian exposes the old path as a stat-less placeholder while delivering the ACK.
  h.diskFiles.set(source, Object.assign(new FakeTFile(source), { stat: null }));
  h.plugin.app.vault.adapter.exists = async p => p !== source;
  const ack = clientOpId => h.opNote.receiveNoteModifyAck({ path: source, clientOpId, revision }, h.plugin);
  ack("stale");
  assert.equal(moves().length, 0);
  ack(edit.data.clientOpId);
  await new Promise(r => setImmediate(r));
  assert.equal(moves().length, 1);
  assert.equal(moves()[0].data.baseHash, revision);
  assert.equal(moves()[0].data.oldPath, source);
  assert.equal(moves()[0].data.path, target);
  h.opNote.receiveNoteRenameAck({ path: target, clientOpId: moves()[0].data.clientOpId,
    revision: vnextProtocol.computeRevision(3020, 3000, "new") }, h.plugin);
  ack(edit.data.clientOpId);
  assert.equal(h.plugin.fileHashManager.getPathHash(source), null);
  assert.equal(h.plugin.fileHashManager.getPathHash(target), realHelpers.hashContent("new"));
  assert.equal(h.plugin.pendingNoteModifies.has(source), false);
  assert.equal(h.plugin.pendingNoteRenames.size, 0);
  assert.equal(moves().length, 1);
});

test("moves queued on a live create follow the same file, never a replacement or a different vault", async () => {
  for (const scenario of ["chain", "replacement", "switched"]) {
    const h = createFullHarness();
    await h.wsManager.register();
    h.wsManager.client.isOpen = true;
    h.wsManager.handleStructuredMessage("Authorization", { code: 200, vault: "main", data: makeVNextCapabilities() });
    const file = new FakeTFile("a.md", "one", 1000);
    h.diskFiles.set(file.path, file);
    await h.opNote.noteModify(file, h.plugin, true);
    const edit = h.sent.at(-1);
    const move = async target => {
      const source = file.path;
      h.diskFiles.delete(source);
      file.path = target;
      h.diskFiles.set(target, file);
      await h.opNote.noteRename(file, source, h.plugin, true);
    };
    await move("b.md");
    assert.equal(h.state.hasLiveNoteMove(), true);
    await move("c.md");
    if (scenario === "replacement") h.diskFiles.set(file.path, new FakeTFile(file.path, "another note"));
    file.content = "two";
    await h.opNote.noteModify(file, h.plugin, true);
    assert.equal(h.sent.at(-1), edit, "target must not become a separate create");
    if (scenario === "switched") h.plugin.settings.vault = "other";
    const revision = vnextProtocol.computeRevision(1010, 1000, "one");
    h.opNote.receiveNoteModifyAck({ path: "a.md", clientOpId: edit.data.clientOpId, revision }, h.plugin);
    await new Promise(r => setImmediate(r));
    const moves = h.sent.filter(m => m.action === "NoteCommitRename");
    if (scenario !== "chain") {
      assert.equal(moves.length, 0);
      continue;
    }
    assert.equal(moves.length, 1);
    assert.equal(moves[0].data.oldPath, "a.md");
    assert.equal(moves[0].data.path, "c.md");
    h.opNote.receiveNoteRenameAck({ path: "c.md", clientOpId: moves[0].data.clientOpId,
      revision: vnextProtocol.computeRevision(1020, 1000, "one") }, h.plugin);
    await new Promise(r => setImmediate(r));
    assert.equal(h.sent.at(-1).action, "NoteCommit");
    assert.equal(h.sent.at(-1).data.path, "c.md");
    assert.equal(h.sent.at(-1).data.content, "two");
    assert.equal(h.state.hasLiveNoteMove(), false);
  }
});

async function outboxHarness(previous, cloud = {}) {
  const h = createFullHarness({ outbox: true });
  if (previous) for (const [key, value] of previous.storage) h.storage.set(key, value);
  await h.wsManager.register();
  h.wsManager.client.isOpen = true;
  h.wsManager.handleStructuredMessage("Authorization", { code: 200, vault: "main", data: makeVNextCapabilities() });
  const send = h.wsManager.SendMessage;
  h.wsManager.SendMessage = async (action, data, ...args) => {
    if (action !== "ResourceHeads") return send(action, data, ...args);
    const items = data.paths.map(path => {
      const bytes = cloud[path];
      if (bytes?.revision) return { path, ...bytes };
      return bytes == null ? { path, exists: false, deleted: false, revision: "absent" } :
        { path, exists: true, deleted: false, contentHash: realHelpers.hashContent(bytes), revision: vnextProtocol.computeRevision(3010, 3000, bytes) };
    });
    queueMicrotask(() => vnextProtocol.handleResourceHeadsAck(h.plugin, { status: true, context: data.context, data: { kind: data.kind, items } }));
    return true;
  };
  h.plugin.app.vault.create = async (p, body) => h.diskFiles.set(p, new FakeTFile(p, body));
  h.queue = h.plugin.syncOutbox;
  h.outbox = () => [...h.storage].filter(([key]) => key.startsWith("fns-note-outbox-v1-")).flatMap(([, value]) => JSON.parse(value));
  return h;
}

async function queueMove(h) {
  const file = new FakeTFile("a.md", "new", 3000);
  h.diskFiles.set("a.md", file);
  h.plugin.fileHashManager.setFileHash("a.md", realHelpers.hashContent("old"), 2000, 3);
  vnextProtocol.setCachedRevision(h.plugin, "note", "a.md", vnextProtocol.computeRevision(2001, 2000, "old"));
  await h.opNote.noteModify(file, h.plugin, true);
  const edit = h.sent.at(-1);
  assert.equal(edit.action, "NoteCommit");
  h.diskFiles.delete(file.path);
  file.path = "b.md";
  h.diskFiles.set(file.path, file);
  await h.opNote.noteRename(file, "a.md", h.plugin, true);
  assert.equal(h.queue.protected("a.md"), true);
  return edit;
}

test("outbox: delayed old-path pushes do not retire the outstanding edit or recreate the source", async () => {
  const h = await outboxHarness();
  const edit = await queueMove(h);
  for (const content of ["old", "new", "another device"]) {
    h.wsManager.handleStructuredMessage("NoteSyncModify", { code: 200, status: true, vault: "main", data: {
      path: "a.md", content, contentHash: realHelpers.hashContent(content), mtime: 2000,
      revision: vnextProtocol.computeRevision(2001, 2000, content),
    } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.diskFiles.has("a.md"), false);
    assert.equal(h.state.hasLiveNoteMove(), true);
  }
  h.opNote.receiveNoteModifyAck({ path: "a.md", clientOpId: edit.data.clientOpId, revision: vnextProtocol.computeRevision(3010, 3000, "new") }, h.plugin);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.sent.at(-1).action, "NoteCommitRename");
  assert.equal(h.sent.at(-1).data.path, "b.md");
});

test("outbox: edit timeout, late ACK and restart reconcile conditional moves from server heads", async () => {
  const h = await outboxHarness(null, { "a.md": "new" });
  h.plugin.liveAckTimeoutMs = 12345;
  const edit = await queueMove(h);
  const deadlines = [...h.timers.values()].filter(t => t.ms === h.plugin.liveAckTimeoutMs);
  assert.equal(deadlines.length, 1);
  deadlines[0].fn();
  assert.equal(h.state.pendingNoteSendSnapshots.has("a.md"), false);
  h.opNote.receiveNoteModifyAck({ path: "a.md", clientOpId: edit.data.clientOpId, revision: vnextProtocol.computeRevision(3010, 3000, "new") }, h.plugin);
  assert.equal(h.outbox()[0].to, "b.md");
  await h.queue.recover();
  assert.equal(h.sent.at(-1).action, "NoteCommitRename");
  assert.equal(h.sent.at(-1).data.baseHash, vnextProtocol.computeRevision(3010, 3000, "new"));
  for (const cloud of [{ "b.md": "new" }, { "a.md": "old" }, { "a.md": "other" }]) {
    const restored = await outboxHarness(h, cloud);
    restored.diskFiles.set("b.md", new FakeTFile("b.md", "new"));
    await restored.queue.recover();
    if (cloud["b.md"]) {
      await restored.queue.recover();
      assert.deepEqual(restored.outbox(), []);
      assert.equal(restored.sent.some(m => m.action.startsWith("NoteCommit")), false);
    } else {
      const move = restored.sent.at(-1);
      assert.equal(move.action, "NoteCommitRename");
      assert.equal(move.data.baseHash, cloud["a.md"] === "other" ? vnextProtocol.STALE_BASE_REVISION : vnextProtocol.computeRevision(3010, 3000, "old"));
    }
  }
});

test("outbox: persistent edits and deletes are isolated by account and do not replay in read-only mode", async () => {
  const h = await outboxHarness();
  h.queue.edit("draft.md");
  h.plugin.fileHashManager.setFileHash("del.md", realHelpers.hashContent("previous"), 2000, 8);
  h.queue.remove("del.md");
  assert.equal(h.outbox().length, 2);
  const restored = await outboxHarness(h, { "del.md": "remote" });
  restored.diskFiles.set("draft.md", new FakeTFile("draft.md", "after reboot"));
  restored.plugin.settings.apiToken = "another";
  await restored.queue.recover();
  restored.plugin.settings.apiToken = "tok-1";
  restored.plugin.settings.readonlySyncEnabled = true;
  await restored.queue.recover();
  assert.equal(restored.sent.some(m => m.action.startsWith("NoteCommit")), false);
  restored.plugin.settings.readonlySyncEnabled = false;
  await restored.queue.recover();
  assert.equal(restored.sent.find(m => m.action === "NoteCommit").data.content, "after reboot");
  assert.equal(restored.sent.find(m => m.action === "NoteCommitDelete").data.baseHash, vnextProtocol.STALE_BASE_REVISION);
});

test("outbox: a concurrent edit conflict belongs to the surviving destination", async () => {
  const h = await outboxHarness();
  const edit = await queueMove(h);
  const revision = vnextProtocol.computeRevision(3100, 3090, "remote");
  h.wsManager.handleStructuredMessage(wsAction.NoteCommitAck, {
    code: 441, status: false, vault: "main", details: "REVISION_CHANGED",
    data: { path: "a.md", clientOpId: edit.data.clientOpId, reason: "REVISION_CHANGED",
      conflict: { cause: "modified", kind: "note", path: "a.md", exists: true, deleted: false,
        revision, content: "remote", mtime: 3090, contentHash: realHelpers.hashContent("remote") } },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([...h.state.conflictedPaths], ["b.md"]);
  assert.equal(h.plugin.pendingNoteModifies.has("a.md"), false);
  assert.equal(h.opNote.isPendingRenameConflictSource(h.plugin, "a.md"), true);
  assert.equal(h.diskFiles.get("b.md").content, "new");
  assert.equal(h.diskFiles.has("a.md"), false);
  assert.equal(h.outbox().length, 0);
});

test("outbox: recreate after an accepted move uses its own source tombstone", async () => {
  const h = await outboxHarness();
  const edit = await queueMove(h);
  h.opNote.receiveNoteModifyAck({ path: "a.md", clientOpId: edit.data.clientOpId, revision: vnextProtocol.computeRevision(3010, 3000, "new") }, h.plugin);
  await new Promise(resolve => setImmediate(resolve));
  const move = h.sent.at(-1);
  h.opNote.receiveNoteRenameAck({ path: "b.md", lastTime: 3020, clientOpId: move.data.clientOpId,
    revision: vnextProtocol.computeRevision(3020, 3000, "new") }, h.plugin);
  const replacement = new FakeTFile("a.md", "replacement");
  h.diskFiles.set("a.md", replacement);
  await h.opNote.noteModify(replacement, h.plugin, true);
  assert.equal(h.sent.at(-1).data.baseHash, "deleted:3020");
  assert.equal(h.sent.at(-1).data.content, "replacement");
});

test("outbox: a lost first rename ACK resumes at the intermediate path after restart", async () => {
  const h = await outboxHarness();
  h.plugin.fileHashManager.setFileHash("one.md", realHelpers.hashContent("same"), 1, 4);
  h.queue.move("one.md", "two.md");
  h.queue.sending("one.md", "two.md");
  h.queue.move("two.md", "three.md");
  const restored = await outboxHarness(h, { "two.md": "same" });
  restored.diskFiles.set("three.md", new FakeTFile("three.md", "edited again"));
  await restored.queue.recover();
  assert.equal(restored.outbox()[0].from, "two.md");
  await restored.queue.recover();
  const sent = restored.sent.at(-1);
  assert.equal(sent.action, "NoteCommitRename");
  assert.equal(sent.data.oldPath, "two.md");
  assert.equal(sent.data.path, "three.md");
});

test("outbox: a transient read error cannot block unrelated edits or retire their queue entries", async () => {
  const h = await outboxHarness();
  for (const path of ["stalled.md", "ready.md"]) {
    h.diskFiles.set(path, new FakeTFile(path, "next"));
    h.queue.edit(path);
  }
  const vault = h.plugin.app.vault, originalRead = vault.read;
  vault.read = async file => {
    if (file.path === "stalled.md") throw Error("unavailable");
    return originalRead(file);
  };
  await h.queue.recover();
  assert.deepEqual(h.sent.filter(m => m.action === "NoteCommit").map(m => m.data.path), ["ready.md"]);
  assert.equal(h.outbox().length, 2);
});

test("outbox: recreation before a move is sent preserves the original move and queues the replacement", async () => {
  const h = await outboxHarness(null, { "before.md": "original" });
  h.plugin.fileHashManager.setFileHash("before.md", realHelpers.hashContent("original"), 1, 8);
  h.diskFiles.set("after.md", new FakeTFile("after.md", "original"));
  h.queue.move("before.md", "after.md");
  h.diskFiles.set("before.md", new FakeTFile("before.md", "different"));
  h.queue.edit("before.md");
  await h.queue.recover();
  const move = h.sent.at(-1);
  assert.equal(move.action, "NoteCommitRename");
  assert.equal(move.data.baseHash, vnextProtocol.computeRevision(3010, 3000, "original"));
  h.opNote.receiveNoteRenameAck({ path: "after.md", lastTime: 3040, clientOpId: move.data.clientOpId,
    revision: vnextProtocol.computeRevision(3040, 3000, "original") }, h.plugin);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.outbox().some(job => job.from === "before.md" && job.to === "before.md"), true);
  assert.equal(h.diskFiles.get("before.md").content, "different");
});

const binaryHead = async bytes => ({
  exists: true, deleted: false, lastTime: 5000, mtime: 4000, size: bytes.byteLength,
  contentHash: await realHelpers.hashArrayBuffer(bytes.buffer), revision: vnextProtocol.computeRevision(5000, 4000, bytes),
});

test("outbox: restore an attachment move after restart and reject a stale rename ACK", async () => {
  const bytes = new Uint8Array([1, 2, 3]), head = await binaryHead(bytes);
  const h = await outboxHarness();
  h.noteHashes.set("a.dat", head.contentHash);
  vnextProtocol.setCachedRevision(h.plugin, "file", "a.dat", head.revision);
  h.queue.move("a.dat", "b.dat");
  const r = await outboxHarness(h, { "a.dat": head });
  r.diskFiles.set("b.dat", new FakeTFile("b.dat", bytes));
  await r.queue.recover();
  const move = r.sent.at(-1);
  assert.equal(move.action, "FileCommitRename");
  assert.equal(move.data.baseHash, head.revision);
  r.opFile.receiveFileRenameAck({ path: "b.dat", clientOpId: "wrong" }, r.plugin);
  assert.equal(r.queue.protected("a.dat"), true);
  r.opFile.receiveFileRenameAck({ path: "b.dat", clientOpId: move.data.clientOpId, revision: head.revision }, r.plugin);
  assert.equal(r.queue.protected("a.dat"), false);
  assert.equal(r.outbox()[0].revision, head.revision);
  const cold = await outboxHarness(r, { "b.dat": head });
  cold.diskFiles.set("b.dat", new FakeTFile("b.dat", bytes));
  await cold.queue.recover();
  assert.deepEqual(cold.outbox(), []);
  assert.equal(cold.sent.some(m => m.action === "FileCommit"), false);
});

test("outbox: offline deletion cannot remove a remotely changed attachment", async () => {
  const original = await binaryHead(new Uint8Array([1, 2, 3]));
  const changed = await binaryHead(new Uint8Array([1, 2, 4]));
  const h = await outboxHarness();
  h.noteHashes.set("a.dat", original.contentHash);
  vnextProtocol.setCachedRevision(h.plugin, "file", "a.dat", original.revision);
  h.queue.remove("a.dat");
  for (const head of [original, changed]) {
    const r = await outboxHarness(h, { "a.dat": head });
    await r.queue.recover();
    const del = r.sent.find(m => m.action === "FileCommitDelete");
    if (head === changed) { assert.equal(del, undefined); continue; }
    assert.equal(del.data.baseHash, original.revision);
    r.opFile.receiveFileDeleteAck({ path: "a.dat", revision: "deleted:6000", clientOpId: del.data.clientOpId }, r.plugin);
    assert.deepEqual(r.outbox(), []);
  }
});

test("outbox: lost empty folder rename ACK settles on restart without repeating the move", async () => {
  const h = await outboxHarness();
  h.queue.move("docs", "moved", "folder");
  h.queue.sending("docs", "moved");
  const restored = await outboxHarness(h, { "moved": { exists: true, deleted: false, revision: vnextProtocol.computeRevision(1, 1, "") } });
  restored.folderEntries.set("moved", new FakeTFolder("moved"));
  await restored.queue.recover();
  assert.deepEqual(restored.outbox(), []);
  assert.equal(restored.sent.some(m => m.action.startsWith("FolderCommit")), false);
});

test("outbox: nested directory move persists the whole plan, protects both ends and keeps parent deletes last", async () => {
  const h = await outboxHarness();
  const root = new FakeTFolder("new"), sub = Object.assign(new FakeTFolder("new/sub"), { name: "sub" });
  root.children.push(sub);
  sub.children.push(Object.assign(new FakeTFile("new/sub/img.png"), { name: "img.png" }),
    Object.assign(new FakeTFile("new/sub/body.md"), { name: "body.md" }));
  assert.equal(h.queue.moveFolder(root, "old"), true);
  const restored = await outboxHarness(h, { old: "folder", "old/sub": "folder" });
  assert.equal(restored.queue.protected("old/sub/img.png"), true);
  assert.equal(restored.queue.protected("new/sub/body.md"), true);
  assert.equal(restored.outbox().filter(job => job.kind === "folder").length, 4);
  await restored.queue.recover();
  assert.equal(restored.sent.some(m => m.action === "FolderCommitDelete"), false);
});

test("outbox: offline moves retire old folders only after their targets exist, independent of offline deletion", async () => {
  const h = await outboxHarness();
  h.plugin.settings.offlineDeleteSyncEnabled = false;
  h.wsManager.client.isAuth = false;
  h.queue.remove("unrelated", "folder");
  const root = new FakeTFolder("mid");
  root.children.push(Object.assign(new FakeTFolder("mid/sub"), { name: "sub" }));
  h.queue.moveFolder(root, "old");
  root.path = "new";
  h.queue.moveFolder(root, "mid");
  assert.equal(h.outbox().some(x => x.from === "unrelated"), false);
  assert.equal(h.outbox().find(x => x.from === "old/sub").retireTo, "new/sub");
  assert.equal(h.outbox().some(x => x.from.startsWith("mid")), false);
  const cloud = { old: "folder", "old/sub": "folder" };
  const r = await outboxHarness(h, cloud);
  for (const path of ["new", "new/sub"]) {
    r.folderEntries.set(path, new FakeTFolder(path));
    r.queue.folderCreated(path);
  }
  await r.queue.recover();
  assert.equal(r.sent.some(m => m.action === "FolderCommitDelete"), false);
  cloud.new = cloud["new/sub"] = "folder";
  await r.queue.recover();
  assert.deepEqual(r.sent.filter(m => m.action === "FolderCommitDelete").map(m => m.data.path), ["old/sub"]);
  r.queue.keepPopulatedFolder("old/sub");
  assert.equal(r.outbox().some(x => x.from === "old" || x.from === "old/sub"), false);
});

test("outbox: a late upload does not cancel a pending delete and legacy note rows still load", async () => {
  const h = await outboxHarness();
  h.queue.edit("a.dat", "first");
  h.queue.remove("a.dat");
  h.queue.edit("a.dat", "late");
  assert.equal(h.outbox()[0].remove, true);
  const key = [...h.storage.keys()].find(k => k.startsWith("fns-note-outbox-v1-"));
  h.storage.set(key, JSON.stringify([{ from: "a.md", to: "b.md" }]));
  const restored = await outboxHarness(h);
  assert.equal(restored.queue.protected("a.md"), true);
});

test("outbox: divergent attachment replay retains local work without retrying a stale commit", async () => {
  const initial = await binaryHead(new Uint8Array([1, 2, 3]));
  const remote = await binaryHead(new Uint8Array([4, 5, 6]));
  const h = await outboxHarness();
  h.noteHashes.set("a.dat", initial.contentHash);
  vnextProtocol.setCachedRevision(h.plugin, "file", "a.dat", initial.revision);
  h.queue.edit("a.dat");
  const r = await outboxHarness(h, { "a.dat": remote });
  r.diskFiles.set("a.dat", new FakeTFile("a.dat", new Uint8Array([7, 8, 9])));
  await r.queue.recover();
  await r.queue.recover();
  assert.equal(r.sent.some(m => m.action.startsWith("FileCommit")), false);
  assert.equal(r.outbox()[0].blocked, true);
});

test("outbox: Obsidian child rename events cannot replace the parent plan with a competing empty-folder rename", async () => {
  const h = await outboxHarness();
  const root = new FakeTFolder("new");
  const leaf = Object.assign(new FakeTFolder("new/empty"), { name: "empty" });
  root.children.push(leaf);
  assert.equal(h.queue.moveFolder(root, "old"), true);
  assert.equal(h.queue.moveFolder(leaf, "old/empty"), true);
  const planned = h.outbox().find(x => x.from === "old/empty");
  assert.equal(planned.remove, true);
  assert.equal(planned.retireTo, "new/empty");
  assert.equal(h.queue.moveFolder(new FakeTFolder("solo2"), "solo"), false);
  assert.equal(h.outbox().find(x => x.from === "solo").to, "solo2");
});

test("outbox: a peer moved the source, persist a resolvable conflict without retrying the invalid rename", async () => {
  const h = await outboxHarness(null, { "old.md": { exists: false, deleted: true, revision: "deleted:1100" } });
  h.plugin.fileHashManager.setFileHash("old.md", realHelpers.hashContent("abc"), 1000, 3);
  h.diskFiles.set("mine.md", new FakeTFile("mine.md", "abc"));
  h.queue.move("old.md", "mine.md");
  await h.queue.recover();
  await h.queue.recover();
  assert.equal(h.diskFiles.get("mine.md").content, "abc");
  assert.equal(h.state.conflictedPaths.has("mine.md"), true);
  assert.deepEqual(h.outbox(), []);
  assert.equal(h.sent.some(x => x.action.startsWith("NoteCommit")), false);
  const meta = [...h.adapterFiles].find(([key]) => key.endsWith(".meta.json"));
  assert.equal(JSON.parse(meta[1]).remoteDeleted, true);
  assert.equal(JSON.parse(meta[1]).serverRevision, "absent");
});

test("desktop queue survives lost browser writes and an empty snapshot supersedes stale intents", t => {
  const profile = mkdtempSync(join(tmpdir(), "fns-outbox-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const boot = (appId = "a") => createFullHarness({ profile, appId, outbox: true });
  const h = boot();
  h.plugin.syncOutbox.move("draft.md", "mid.md");
  const stale = new Map(h.storage);
  h.plugin.syncOutbox.move("mid.md", "final.md");
  const next = boot();
  next.diskFiles.set("final.md", new FakeTFile("final.md", "saved"));
  assert.equal(next.plugin.syncOutbox.destination("draft.md"), "final.md");
  assert.equal(boot("b").plugin.syncOutbox.protected("draft.md"), false);
  next.plugin.syncOutbox.conflict("final.md");
  const settled = boot();
  for (const [k, v] of stale) settled.storage.set(k, v);
  assert.equal(settled.plugin.syncOutbox.protected("draft.md"), false);
});

test("outbox: losing the rename ACK while reusing the old path survives a paged tombstone", async () => {
  const h = await outboxHarness();
  h.plugin.fileHashManager.setFileHash("a.md", realHelpers.hashContent("first"), 1000, 5);
  h.queue.move("a.md", "b.md");
  h.diskFiles.set("a.md", new FakeTFile("a.md", "new"));
  h.queue.edit("a.md");
  h.queue.sending("a.md", "b.md");
  const cloud = {
    "a.md": { exists: false, deleted: true, lastTime: 3010, revision: "deleted:3010" },
    "b.md": { exists: true, deleted: false, lastTime: 3010, contentHash: realHelpers.hashContent("first"),
      revision: vnextProtocol.computeRevision(3010, 3000, "first") },
  };
  const r = await outboxHarness(h, cloud);
  r.diskFiles.set("a.md", new FakeTFile("a.md", "new"));
  r.diskFiles.set("b.md", new FakeTFile("b.md", "first"));
  await r.opNote.receiveNoteSyncDelete({ path: "a.md", lastTime: 3010 }, r.plugin);
  assert.equal(r.state.conflictedPaths.size, 0);
  await r.queue.recover();
  assert.equal(r.queue.deferRecreatedDelete("a.md", 3010), true);
  assert.equal(r.queue.deferRecreatedDelete("a.md", 3011), false);
  await r.queue.recover();
  const sent = r.sent.find(e => e.action === "NoteCommit" && e.data.path === "a.md");
  assert.equal(sent.data.content, "new");
  assert.equal(sent.data.baseHash, "deleted:3010");
});

test("outbox: repeated parent and child events do not duplicate chained offline moves", async () => {
  const h = await outboxHarness();
  const root = new FakeTFolder("mid");
  for (const name of ["a.md", "b.png"]) root.children.push(Object.assign(new FakeTFile("mid/" + name), { name }));
  h.queue.moveFolder(root, "old");
  h.queue.edit("mid/a.md");
  root.path = "new";
  h.queue.moveFolder(root, "mid");
  for (const name of ["a.md", "b.png"]) {
    h.queue.move("mid/" + name, "new/" + name);
    assert.deepEqual(h.outbox().filter(x => x.to === "new/" + name).map(x => x.from), ["old/" + name]);
  }
  assert.equal(h.outbox().find(x => x.from === "old/a.md").changed, true);
});

test("outbox: migrate intermediate moves only with absent origins and a verified surviving owner", async () => {
  const h = await outboxHarness();
  h.queue.edit("seed.md");
  const key = [...h.storage.keys()].find(k => k.startsWith("fns-note-outbox-v1-"));
  const revision = vnextProtocol.computeRevision(3010, 3000, "body");
  const rows = [
    { from: "mid/a.md", to: "end/a.md", blocked: true },
    { from: "mid2/a.md", to: "end/a.md", blocked: true },
    { from: "end/a.md", to: "end/a.md", changed: true, revision },
    { from: "mid/gone.md", to: "end/gone.md" },
    { from: "prior.md", to: "gone.md", sent: "in-flight" },
    { from: "real.md", to: "missing.md", base: "real" },
    { from: "from.md", to: "to.md", changed: true },
    { from: "deleted.md", to: "lost.md" },
  ];
  h.storage.set(key, JSON.stringify(rows));
  const next = await outboxHarness(h, { "end/a.md": "body",
    "deleted.md": { exists: false, deleted: true, revision: "deleted:3011", lastTime: 3011 } });
  next.diskFiles.set("end/a.md", new FakeTFile("end/a.md", "body"));
  await next.queue.recover();
  assert.deepEqual(next.outbox().map(j => j.from), ["prior.md", "real.md", "from.md", "deleted.md"]);
  assert.equal(next.sent.some(m => m.action.startsWith("NoteCommit")), false);
});

test("outbox: attachment delete decisions survive restart and reject stale data", async () => {
  const cloud = { "x.dat": { exists: false, deleted: true, revision: "deleted:3010", lastTime: 3010 } };
  const h = await outboxHarness(null, cloud);
  const file = new FakeTFile("x.dat", new Uint8Array([1, 2]));
  h.diskFiles.set(file.path, file);
  h.queue.edit(file.path);
  await h.queue.recover();
  const item = h.queue.attachmentConflicts()[0];
  assert.equal(item.revision, "deleted:3010");
  const r = await outboxHarness(h, cloud);
  r.diskFiles.set(file.path, file);
  assert.equal(r.queue.attachmentConflicts().length, 1);
  cloud[file.path].revision = "deleted:3011";
  assert.equal(await r.queue.resolveAttachment(item, "delete"), false);
  cloud[file.path].revision = item.revision;
  file.content[0] = 9;
  assert.equal(await r.queue.resolveAttachment(item, "delete"), false);
  assert.equal(r.diskFiles.has(file.path), true);
  file.content[0] = 1;
  r.plugin.settings.readonlySyncEnabled = true;
  assert.equal(await r.queue.resolveAttachment(item, "delete"), false);
  r.plugin.settings.readonlySyncEnabled = false;
  assert.equal(await r.queue.resolveAttachment(item, "delete"), true);
  assert.equal(r.diskFiles.has(file.path), false);
  assert.equal(r.outbox().length, 0);
  assert.equal(r.sent.some(m => m.action === "FileCommitDelete"), false);
});

test("outbox: keep attachment commits against the displayed deletion only", async () => {
  const h = await outboxHarness(null, { "x.dat": { exists: false, deleted: true, revision: "deleted:3010", lastTime: 3010 } });
  const file = new FakeTFile("x.dat", new Uint8Array([1, 2]));
  h.diskFiles.set(file.path, file);
  h.queue.edit(file.path);
  await h.queue.recover();
  const item = h.queue.attachmentConflicts()[0];
  assert.equal(await h.queue.resolveAttachment(item, "local"), true);
  assert.equal(h.sent.find(m => m.action === "FileCommit")?.data.baseHash, item.revision);
  const snapshot = h.state.pendingFileSendSnapshots.get("x.dat");
  assert.equal(snapshot.retryManifest, item.manifest);
  h.queue.ackEdit("x.dat", snapshot.hash, snapshot.retryManifest);
  assert.equal(h.outbox().length, 0);
});

test("outbox: desktop delta writes stay bounded and recover from a torn final operation", t => {
  const profile = mkdtempSync(join(tmpdir(), "fns-outbox-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const boot = () => createFullHarness({ profile, appId: "test", outbox: true }).plugin.syncOutbox;
  const q = boot();
  for (let i = 0; i < 500; i++) q.edit("path" + i + ".md");
  const dir = join(profile, "fast-note-sync-outbox");
  const file = join(dir, readdirSync(dir)[0]);
  assert.ok(readFileSync(file).length < 100000);
  appendFileSync(file, '["path0.md",{"from":');
  const next = boot();
  next.conflict("path1.md");
  const last = boot();
  last.protected("path1.md");
  assert.equal(last.jobs.size, 499);
  assert.equal(last.jobs.has("path0.md"), true);
  assert.equal(last.jobs.has("path1.md"), false);
});

test("outbox: mobile segmented snapshots restore and retire all entries after a restart", async () => {
  const h = await outboxHarness();
  let writes = 0;
  const save = h.plugin.app.saveLocalStorage;
  h.plugin.app.saveLocalStorage = (key, data) => { writes += data?.length ?? 0; save(key, data); };
  for (let i = 0; i < 500; i++) h.queue.edit("p" + i + ".md");
  assert.ok(writes < 1500000);
  const r = await outboxHarness(h);
  r.queue.edit("p0.md");
  assert.equal(r.queue.jobs.size, 500);
  for (let i = 0; i < 500; i++) r.queue.conflict("p" + i + ".md");
  assert.equal([...r.storage.keys()].some(k => k.startsWith("fns-note-outbox-v1-")), false);
});

async function mobileOutboxFixture({ failOpen = false } = {}) {
  const writes = [], probes = [];
  const request = result => {
    const req = { result };
    queueMicrotask(() => req.onsuccess());
    return req;
  };
  const mobileDB = { open() {
    if (failOpen) throw new Error("open failed");
    return request({ close: noop, transaction(_store, mode) {
      const tx = { objectStore: () => ({ getAll: () => request([null]), put: noop, clear: noop }) };
      if (mode === "readwrite") writes.push(tx);
      return tx;
    } });
  } };
  const mobileRequire = id => { probes.push(id); throw new Error("unavailable"); };
  const errors = [];
  const h = createFullHarness({ mobileDB, mobileRequire, outbox: true, dumpError: (...args) => errors.push(args) });
  Object.assign(h.plugin.settings, { api: "lab", apiToken: "test", vault: "v" });
  const q = h.plugin.syncOutbox;
  await q.prepareMobile();
  h.plugin.app.saveLocalStorage = () => { throw new Error("quota"); };
  return { q, writes, probes, errors, notices: h.notices };
}

test("mobile outbox skips Electron and logs a failed legacy copy after commit without hiding later aborts", async () => {
  const { q, writes, probes, errors, notices } = await mobileOutboxFixture();
  assert.deepEqual(probes, []);
  q.edit("a.md");
  writes[0].oncomplete();
  q.legacyCopy();
  assert.match(errors.at(-1)[0], /IndexedDB committed/);
  assert.equal(notices.length, 0);
  for (const path of ["b.md", "c.md"]) {
    q.edit(path);
    writes.at(-1).onabort();
  }
  assert.equal(notices.length, 1);
  assert.ok(errors.some(([msg]) => msg.includes("indexeddb-write")));
  q.edit("d.md");
  writes.at(-1).oncomplete();
  q.legacyCopy();
  assert.match(errors.at(-1)[0], /after IndexedDB failure/);
});

test("mobile outbox waits for all commits before treating a backup failure as harmless", async () => {
  const { q, writes, errors, notices } = await mobileOutboxFixture();
  q.edit("a.md");
  q.edit("b.md");
  writes[0].oncomplete();
  q.legacyCopy();
  assert.equal(notices.length, 0);
  assert.equal(errors.length, 0);
  writes[1].oncomplete();
  assert.match(errors.at(-1)[0], /IndexedDB committed/);
  assert.equal(notices.length, 0);
  q.edit("c.md");
  q.legacyCopy();
  writes[2].onabort();
  assert.equal(notices.length, 1);
  assert.ok(errors.some(([msg]) => msg.includes("indexeddb-write")));
});

test("mobile outbox warns when closing with an unconfirmed write and a failed copy", async () => {
  const { q, writes, errors, notices } = await mobileOutboxFixture();
  q.edit("a.md");
  q.legacyCopy();
  q.closeMobile();
  assert.match(errors.at(-1)[0], /legacy-copy-pending/);
  writes[0].onabort();
  assert.equal(notices.length, 1);
});

test("mobile outbox still warns on open failure and on localStorage as primary storage", async () => {
  const { q, errors, notices } = await mobileOutboxFixture({ failOpen: true });
  assert.match(errors.at(-1)[0], /indexeddb-init/);
  assert.equal(notices.length, 1);
  q.edit("a.md");
  assert.match(errors.at(-1)[0], /snapshot-write/);
  assert.equal(notices.length, 2);
});

test("mobile outbox reports synchronous write failures and ignores aborts after close", async () => {
  const { q, writes, errors, notices } = await mobileOutboxFixture();
  q.edit("a.md");
  q.mobile.db.transaction = () => { throw new Error("closed"); };
  q.edit("b.md");
  assert.ok(errors.some(([msg]) => msg.includes("indexeddb-write")));
  assert.equal(notices.length, 1);
  q.closeMobile();
  const count = errors.length;
  writes[0].onabort();
  assert.equal(errors.length, count);
});

test("mobile outbox commits deltas before browser storage flush and ignores stale copies on restart", async () => {
  const databases = new Map();
  function request(result) {
    const req = { result };
    queueMicrotask(() => req.onsuccess());
    return req;
  }
  const mobileDB = { open(name) {
    if (!databases.has(name)) databases.set(name, new Map());
    const rows = databases.get(name);
    return request({ close: noop, transaction: (table, mode, options) => {
      assert.equal(table, "operations");
      if (mode === "readwrite") assert.equal(options.durability, "strict");
      return { objectStore: () => ({
        getAll: () => request(structuredClone([...rows.values()])),
        put: (row, key) => rows.set(key, structuredClone(row)),
        clear: () => rows.clear(), delete: key => rows.delete(key),
      }) };
    } });
  } };
  const boot = async (stale = new Map()) => {
    const h = createFullHarness({ mobileDB, outbox: true });
    Object.assign(h.plugin.settings, { api: "lab", apiToken: "test", vault: "v" });
    for (const [key, value] of stale) h.storage.set(key, value);
    await h.plugin.syncOutbox.prepareMobile();
    return h;
  };
  const h = await boot(), q = h.plugin.syncOutbox;
  for (let i = 0; i < 60; i++) q.edit("item" + i + ".md");
  q.move("item0.md", "moved.md");
  q.move("x.bin", "y.bin");
  q.move("folder", "dir", "folder");
  assert.equal(q.jobs.size, 62);
  const r = (await boot()).plugin.syncOutbox;
  assert.equal(r.jobs.size, 62);
  assert.equal(r.jobs.get("item0.md").to, "moved.md");
  assert.equal(r.jobs.get("x.bin").to, "y.bin");
  assert.equal(r.jobs.get("folder").to, "dir");
  q.closeMobile();
  const stale = new Map(h.storage);
  assert.equal(JSON.parse(stale.get(q.key)).length, 62);
  for (const intent of [...r.jobs.values()]) r.conflict(intent.to);
  assert.equal((await boot(stale)).plugin.syncOutbox.jobs.size, 0);
});

test("mobile notice supports both swipe directions without dismissing on short, vertical or cancelled gestures", () => {
  const helpers = loadTs("lib/utils/helpers.ts", () => ({}), { window: { setTimeout: fn => fn() } });
  for (const [x, y, end, expected] of [[100, 2, "pointerup", true], [-100, 0, "pointerup", true],
    [8, 0, "pointerup", false], [10, 120, "pointerup", false], [100, 0, "pointercancel", false],
    [0, 0, "pointerup", false]]) {
    const events = {};
    let removed = false;
    helpers.enableToastSwipe({ offsetWidth: 228, setCssProps: noop,
      classList: { add: noop, remove: noop }, addEventListener: (k, fn) => { events[k] = fn; } },
      () => { removed = true; });
    const event = { pointerType: "touch", pointerId: 1, isPrimary: true, clientX: 0, clientY: 0, stopPropagation: noop };
    events.pointerdown(event);
    Object.assign(event, { clientX: x, clientY: y });
    events.pointermove(event);
    events[end](event);
    assert.equal(removed, expected);
    let blocked = false;
    events.click({ detail: 1, preventDefault: () => { blocked = true; }, stopImmediatePropagation: noop });
    assert.equal(blocked, Boolean(x || y));
  }
});

test("outbox: switching account, server or vault during a heads request cancels replay before commit", async () => {
  for (const key of ["apiToken", "api", "vault"]) {
    const h = await outboxHarness();
    const file = new FakeTFile("pending.md", "original");
    h.diskFiles.set(file.path, file);
    h.queue.edit(file.path);
    const previous = h.plugin.settings[key];
    const send = h.wsManager.SendMessage;
    let interrupted = false;
    h.wsManager.SendMessage = (action, ...args) => {
      const result = send(action, ...args);
      if (action === "ResourceHeads") {
        interrupted = true;
        h.plugin.settings[key] = "changed";
      }
      return result;
    };
    await h.queue.recover();
    assert.ok(interrupted);
    assert.equal(h.sent.some(m => m.action === "NoteCommit"), false);
    h.queue.protected(file.path);
    assert.equal(h.queue.jobs.size, 0);
    h.plugin.settings[key] = previous;
    h.wsManager.SendMessage = send;
    h.queue.protected(file.path);
    assert.equal(h.queue.jobs.size, 1);
    await h.queue.recover();
    assert.equal(h.sent.filter(m => m.action === "NoteCommit").length, 1);
  }
});

test("mobile diagnostics distinguish copy failures from aborts without probing or retrying storage", async () => {
  const { q, writes, notices, probes } = await mobileOutboxFixture();
  q.edit("private.md");
  q.legacyCopy();
  const snapshot = q.diagnostics();
  assert.equal(snapshot.backend, "indexedDB");
  assert.equal(snapshot.pending, 1);
  assert.equal(snapshot.copyUnconfirmed, true);
  assert.equal(snapshot.copies, 1);
  assert.equal(snapshot.failures, 0);
  snapshot.events[0].error = "private";
  writes[0].oncomplete();
  assert.equal(q.diagnostics().copyUnconfirmed, false);
  assert.equal(q.diagnostics().events[0].error, "other");
  assert.equal(notices.length, 0);
  q.edit("private2.md");
  writes[1].error = {name: "QuotaExceededError", message: "private token"};
  writes[1].onabort();
  const failed = q.diagnostics();
  assert.equal(failed.writeFailed, true);
  assert.equal(failed.failures, 1);
  assert.equal(failed.events[1].stage, "indexeddb-write");
  assert.equal(failed.events[1].error, "QuotaExceededError");
  assert.doesNotMatch(JSON.stringify(failed), /private|token|\.md|fns-note/);
  q.p.app.saveLocalStorage = () => { throw {get name() { throw Error("private"); }}; };
  for (let i = 0; i < 20; i++) q.legacyCopy();
  assert.equal(q.diagnostics().events.length, 12);
  assert.equal(q.diagnostics().copies, failed.copies + 20);
  q.p.settings.apiToken = "new";
  assert.equal(q.diagnostics().jobs, null);
  assert.equal(q.diagnostics().events.length, 0);
  assert.equal(writes.length, 2);
  assert.deepEqual(probes, []);
  assert.equal(notices.length, 1);
});

async function editBacklog(count) {
  const cloud = {}, h = await outboxHarness(undefined, cloud);
  const queries = [];
  const send = h.wsManager.SendMessage;
  h.wsManager.SendMessage = async (action, data, ...args) => {
    if (action === "ResourceHeads") queries.push({kind: data.kind, paths: [...data.paths]});
    return send(action, data, ...args);
  };
  for (let i = 0; i < count; i++) {
    const path = `queued/${i}.md`;
    cloud[path] = "same-" + i;
    h.diskFiles.set(path, new FakeTFile(path, cloud[path], 3000));
    h.queue.edit(path);
  }
  return {h, queries};
}

test("outbox: 100 confirmed edits take four bounded head queries, without resending bodies", async () => {
  const {h, queries} = await editBacklog(100);
  await h.queue.recover();
  assert.deepEqual(queries.map(q => q.paths.length), [32, 32, 32, 4]);
  assert.equal(new Set(queries.flatMap(q => q.paths)).size, 100);
  assert.equal(h.queue.jobs.size, 0);
  assert.equal(h.sent.filter(item => item.action === "NoteCommit").length, 0);
});

test("outbox: in-flight edits, changed revisions, conflicts and moves invalidate only their own prefetched heads", async () => {
  const {h} = await editBacklog(5);
  const send = h.wsManager.SendMessage;
  h.wsManager.SendMessage = async (...args) => {
    if (args[0] === "ResourceHeads") {
      h.queue.edit("queued/0.md");
      vnextProtocol.setCachedRevision(h.plugin, "note", "queued/1.md", vnextProtocol.computeRevision(9, 8, "newer"));
      h.plugin.syncState.conflictedPaths.add("queued/2.md");
      h.queue.move("queued/3.md", "new.md");
    }
    return send(...args);
  };
  await h.queue.recover();
  assert.deepEqual([...h.queue.jobs.keys()], [0,1,2,3].map(i => `queued/${i}.md`));
  assert.equal(h.queue.protected("new.md"), true);
  assert.equal(h.sent.filter(item => item.action === "NoteCommit").length, 0);
});

test("outbox: a lost socket invalidates the whole prefetch window", async () => {
  const {h, queries} = await editBacklog(40);
  const send = h.wsManager.SendMessage;
  h.wsManager.SendMessage = async (...args) => {
    if (args[0] === "ResourceHeads") h.wsManager.client.ws = {};
    return send(...args);
  };
  await h.queue.recover();
  assert.equal(queries.length, 1);
  assert.equal(h.queue.jobs.size, 40);
});

test("outbox: structural protection is indexed once per scan and follows via, retarget, ACK and scope", async () => {
  const {h} = await editBacklog(100);
  const q = h.queue;
  q.move("queued/0.md", "mid.md");
  q.sending("queued/0.md", "mid.md");
  q.move("mid.md", "end.md");
  let scans = 0;
  const original = q.jobs.values.bind(q.jobs);
  q.jobs.values = () => { scans++; return original(); };
  for (let i = 0; i < 4000; i++) assert.equal(q.protected("other/" + i), false);
  for (const p of ["queued/0.md", "mid.md", "end.md"]) assert.equal(q.protected(p), true);
  assert.equal(scans, 1);
  q.ackMove("queued/0.md", "mid.md");
  assert.equal(q.protected("queued/0.md"), false);
  assert.equal(q.protected("mid.md"), true);
  const revived = await outboxHarness(h);
  assert.equal(revived.queue.protected("end.md"), true);
  q.conflict("end.md");
  assert.equal(q.protected("mid.md"), false);
  assert.equal(q.protected("end.md"), false);
  revived.plugin.settings.vault = "other";
  assert.equal(revived.queue.protected("end.md"), false);
});

test("outbox: a rejected batch isolates invalid paths on retry", async () => {
  const {h, queries} = await editBacklog(3);
  const send = h.wsManager.SendMessage;
  h.wsManager.SendMessage = async (action, data, ...args) => {
    if (action === "ResourceHeads" && data.paths.includes("queued/1.md")) return false;
    return send(action, data, ...args);
  };
  await h.queue.recover();
  assert.equal(h.queue.jobs.size, 3);
  await h.queue.recover();
  assert.deepEqual([...h.queue.jobs.keys()], ["queued/1.md"]);
  assert.deepEqual(queries.map(q => q.paths.length), [1, 1]);
});

test("NeedPush: consume raw and normalized aliases together including page zero, without stealing another resource", () => {
  const state = new SyncState();
  const { registerSyncPush, takeSyncPush, clearSyncPushes } = vnextProtocol;
  for (const kind of ["note","file","setting"]) {
    registerSyncPush(state, kind, "a", 0);
    registerSyncPush(state, kind, "/a", 1);
  }
  for (const kind of ["note","file","setting"]) {
    const hit = takeSyncPush(state, kind, "a", "/a");
    assert.equal(hit.wasSyncPush, true);
    assert.equal(hit.pushPageIndex, 0);
    assert.equal(takeSyncPush(state, kind, "/a").wasSyncPush, false);
    assert.equal(takeSyncPush(state, kind, "a").wasSyncPush, false);
    registerSyncPush(state, kind, "b", 1);
    registerSyncPush(state, kind, "b");
    const legacy = takeSyncPush(state, kind, "b");
    assert.equal(legacy.wasSyncPush, true);
    assert.equal(legacy.pushPageIndex, undefined);
    assert.equal(takeSyncPush(state, kind, "b").wasSyncPush, false);
    registerSyncPush(state, kind, "d");
    registerSyncPush(state, kind, "/d", 0);
    assert.equal(takeSyncPush(state, kind, "d", "/d").pushPageIndex, 0);
    assert.equal(takeSyncPush(state, kind, "/d").wasSyncPush, false);
    registerSyncPush(state, kind, "c", 9);
  }
  clearSyncPushes(state);
  for (const kind of ["note","file","setting"]) assert.equal(takeSyncPush(state, kind, "c").wasSyncPush, false);
});

test("outbox: attachment and note batches stay on their own side of a rename", async () => {
  const bytes = new Uint8Array([9, 0, 1]);
  const head = await binaryHead(bytes);
  const h = await outboxHarness(undefined, { "a.dat": head, "b.dat": head, "a.md": "one", "b.md": "two" });
  const requests = [];
  const send = h.wsManager.SendMessage;
  h.wsManager.SendMessage = async (action, data, ...args) => {
    if (action === "ResourceHeads") requests.push([data.kind, ...data.paths]);
    return send(action, data, ...args);
  };
  for (const path of ["a.dat","b.dat"]) {
    h.diskFiles.set(path, new FakeTFile(path, bytes));
    h.queue.edit(path);
  }
  h.queue.move("old.md", "new.md");
  for (const [path, body] of [["a.md","one"],["b.md","two"]]) {
    h.diskFiles.set(path, new FakeTFile(path, body));
    h.queue.edit(path);
  }
  await h.queue.recover();
  assert.deepEqual(requests, [["file","a.dat","b.dat"],["note","old.md","new.md"],["note","a.md","b.md"]]);
  assert.equal(h.sent.some(m => /^(Note|File)Commit/.test(m.action)), false);
  assert.equal(h.queue.jobs.has("a.dat"), false);
  assert.equal(h.queue.jobs.has("b.dat"), false);
});

for (const count of [1, 2]) test(`outbox: same-size same-mtime edit during a local read survives recovery of ${count} paths`, async () => {
  const {h} = await editBacklog(count);
  const vault = h.plugin.app.vault;
  const read = vault.read;
  vault.read = async file => {
    const old = await read(file);
    if (file.path === "queued/0.md") {
      file.content = "edit-0";
      h.queue.edit(file.path);
    }
    return old;
  };
  await h.queue.recover();
  assert.deepEqual([...h.queue.jobs.keys()], ["queued/0.md"]);
  assert.equal(h.sent.some(m => m.action === "NoteCommit"), false);
});

test("outbox: protection follows chained moves, overlapping kinds, ACKs, scope and live capabilities", async () => {
  const h = await outboxHarness();
  const q = h.queue;
  q.edit("draft.md");
  assert.equal(q.protected("draft.md"), false);
  q.move("a.md", "mid.md");
  assert.equal(q.protected("a.md"), true);
  q.sending("a.md", "mid.md");
  q.move("mid.md", "end.md");
  for (const path of ["a.md", "mid.md", "end.md"]) assert.equal(q.protected(path), true);

  q.move("folder", "end.md", "folder");
  const caps = h.state.serverCommitProtocol;
  caps.note = false;
  assert.equal(q.protected("mid.md"), false);
  assert.equal(q.protected("end.md"), true);
  caps.resource = false;
  assert.equal(q.protected("end.md"), false);
  caps.note = true;
  assert.equal(q.protected("mid.md"), true);
  h.plugin.settings.readonlySyncEnabled = true;
  assert.equal(q.protected("mid.md"), false);
  h.plugin.settings.readonlySyncEnabled = false;
  const token = h.plugin.settings.apiToken;
  h.plugin.settings.apiToken = "another";
  q.edit("draft.md");
  assert.equal(q.protected("mid.md"), false);
  h.plugin.settings.apiToken = token;
  assert.equal(q.protected("mid.md"), true);

  q.ackMove("a.md", "mid.md");
  assert.equal(q.protected("a.md"), false);
  assert.equal(q.protected("mid.md"), true);
  q.ackMove("mid.md", "end.md");
  assert.equal(q.protected("mid.md"), false);
  assert.equal(q.protected("end.md"), false);
  caps.resource = true;
  assert.equal(q.protected("end.md"), true);
  q.conflict("folder");
  assert.equal(q.protected("end.md"), false);

  q.remove("archive", "folder");
  assert.equal(q.protected("archive"), true);
  q.edit("archive", undefined, "folder");
  assert.equal(q.protected("archive"), false);
  q.remove("archive", "folder");
  assert.equal(q.protected("archive"), true);
  h.plugin.smartSync.retryTransfer = path => assert.equal(q.protected(path), false);
  q.keepPopulatedFolder("archive/new.md");
  assert.equal(q.protected("archive"), false);
});

test("outbox: a scan and ordinary edit ACKs reuse one structural lookup", async () => {
  const { queue: q } = await outboxHarness();
  q.move("before.md", "after.md");
  for (let i = 0; i < 100; i++) q.edit(i + ".md", "sent");
  const values = q.jobs.values.bind(q.jobs);
  let traversals = 0;
  q.jobs.values = () => { traversals++; return values(); };
  for (let i = 0; i < 4000; i++) assert.equal(q.protected(i + ".md"), false);
  for (let i = 0; i < 100; i++) {
    q.ackEdit(i + ".md", "sent");
    assert.equal(q.protected("before.md"), true);
  }
  assert.equal(traversals, 1);
  q.conflict("after.md");
  assert.equal(q.protected("before.md"), false);
});

test("outbox batch: ambiguous heads remain pending after falling back to individual lookups", async () => {
  const { h } = await editBacklog(2);
  const sizes = [];
  h.wsManager.SendMessage = async (action, data) => {
    assert.equal(action, "ResourceHeads");
    sizes.push(data.paths.length);
    const items = data.paths.map(path => ({
      path, exists: false, deleted: false, ...(path === "queued/0.md" ? { revision: "" } : {}),
    }));
    vnextProtocol.handleResourceHeadsAck(h.plugin, {
      status: true, context: data.context, data: { kind: data.kind, items },
    });
    return true;
  };
  await h.queue.recover();
  await h.queue.recover();
  assert.deepEqual(sizes, [2, 1, 1]);
  assert.equal(h.queue.diagnostics().jobs, 2);
  assert.equal(h.state.pendingNoteSendSnapshots.size, 0);
});

test("outbox: replacing a file during a head lookup leaves only that edit pending", async () => {
  const {h} = await editBacklog(2);
  const send = h.wsManager.SendMessage;
  h.wsManager.SendMessage = async (...args) => {
    if (args[0] === "ResourceHeads") {
      const path = "queued/0.md";
      h.diskFiles.set(path, new FakeTFile(path, "edit-0", 3000));
    }
    return send(...args);
  };
  await h.queue.recover();
  assert.deepEqual([...h.queue.jobs.keys()], ["queued/0.md"]);
  assert.equal(h.sent.some(m => m.action === "NoteCommit"), false);
});

test("an ambiguous head cannot acknowledge a remote delete", async () => {
  const {h} = await editBacklog(1);
  const path = "queued/0.md";
  h.wsManager.SendMessage = async (action, data) => {
    assert.equal(action, "ResourceHeads");
    vnextProtocol.handleResourceHeadsAck(h.plugin, {
      status: true, context: data.context,
      data: { kind: data.kind, items: [{ path, exists: false, deleted: false, revision: "" }] },
    });
    return true;
  };
  const base = await vnextProtocol.resolveCommitBaseHash(h.plugin, "note", path, "delete");
  assert.equal(base.alreadyDeleted, undefined);
  assert.notEqual(base.baseHash, "absent");
});

test("ACK deadlines reject queued stale callbacks even if the host reuses timer IDs", () => {
  const pending = [], expired = [];
  const protocol = loadVNextProtocol({
    setTimeout(fn, delay) { pending.push({fn, delay}); return 0; },
    clearTimeout(id) { assert.equal(id, 0); },
  });
  const a = {}, b = {liveAckTimeoutMs: 1234};
  for (const name of ["noteAcks", "fileAcks", "noteOpAcks", "fileOpAcks", "configAcks"]) {
    const timer = protocol[name];
    timer.schedule(a, "x", () => assert.fail("stale timer"));
    timer.schedule(a, "x", () => expired.push(name));
    timer.schedule(b, "x", () => assert.fail("cleared timer"));
    timer.clear(b);
    assert.deepEqual(pending.map(t => t.delay), [30000, 30000, 1234]);
    for (const {fn} of pending.splice(0)) { fn(); fn(); }
    timer.schedule(a, "x", () => assert.fail("cancelled timer"));
    timer.cancel(a, "x");
    pending.pop().fn();
  }
  assert.deepEqual(expired, ["noteAcks", "fileAcks", "noteOpAcks", "fileOpAcks", "configAcks"]);
  const {noteAcks, fileAcks} = protocol;
  noteAcks.recordTimeout(a, "x");
  assert.equal(noteAcks.decay(a, "x"), 1);
  assert.equal(fileAcks.decay(a, "x"), 0);
  noteAcks.cancel(a, "x", true);
  assert.equal(noteAcks.decay(a, "x"), 0);
  noteAcks.schedule(a, "x", () => assert.fail("unloaded plugin"));
  a.unloaded = true;
  pending.pop().fn();
});

test("outbox: bulk edits and chained moves do not rescan the queue, even after restart", async () => {
  const h = await outboxHarness();
  const q = h.queue;
  for (let i = 0; i < 40; i++) q.edit(i + ".md");
  let scans = 0;
  const original = q.jobs.values.bind(q.jobs);
  q.jobs.values = () => { scans++; return original(); };
  for (let i = 40; i < 1040; i++) {
    q.edit(i + ".md");
    q.move(i + ".md", "mid/" + i + ".md");
    q.move("mid/" + i + ".md", "end/" + i + ".md");
    q.edit("end/" + i + ".md");
  }
  assert.equal(scans, 0);
  const {queue: restored} = await outboxHarness(h);
  restored.protected("end/40.md");
  for (let i = 40; i < 1040; i++) {
    assert.equal(restored.target("mid/" + i + ".md"), undefined);
    assert.equal(restored.target("end/" + i + ".md")?.from, i + ".md");
  }
  restored.ackMove("40.md", "end/40.md");
  assert.equal(restored.target("end/40.md")?.from, "end/40.md");
  restored.conflict("end/41.md");
  assert.equal(restored.target("end/41.md"), undefined);
});

test("outbox: competing move destinations keep the original job order across ACKs and scope changes", async () => {
  const {queue: q, plugin} = await outboxHarness();
  q.edit("a.md");
  q.edit("b.md");
  q.edit("shared.md");
  q.move("b.md", "shared.md");
  q.move("a.md", "shared.md");
  assert.equal(q.target("shared.md")?.from, "a.md");
  q.conflict("shared.md");
  assert.equal(q.target("shared.md")?.from, "b.md");
  q.ackMove("b.md", "shared.md");
  assert.equal(q.target("shared.md")?.from, "shared.md");
  q.move("shared.md", "new.md");
  plugin.settings.vault = "other";
  q.protected("new.md");
  assert.equal(q.target("new.md"), undefined);
});

test("ResourceHeads: old socket finishing late cannot release a replacement query", async () => {
  const h = await outboxHarness();
  const contexts = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  h.wsManager.SendMessage = async (action, data) => {
    if (action !== "ResourceHeads") return true;
    contexts.push(data.context);
    if (contexts.length > 1) return true;
    await gate;
    return false;
  };
  const query = () => vnextProtocol.hydrateResourceHeads(h.plugin, "note", ["same.md"]);
  const old = query();
  h.wsManager.resetConnectionRuntimeState();
  h.wsManager.client.ws = { readyState: 1 };
  h.wsManager.client.isOpen = true;
  h.wsManager.client.isAuth = true;
  h.state.serverSupportsResourceHeads = true;
  h.state.serverProtocolVersion = 3;
  const fresh = query();
  assert.equal((await old).size, 0, "disconnect releases the caller before the old send settles");
  release();
  await new Promise(resolve => setImmediate(resolve));
  const shared = query();
  const respond = context => vnextProtocol.handleResourceHeadsAck(h.plugin, {
    status: true, context, data: { items: [{ path: "same.md", revision: "absent" }] },
  });
  assert.equal(respond(contexts[0]), false);
  for (const ctx of contexts.slice(1)) assert.equal(respond(ctx), true);
  for (const result of await Promise.all([fresh, shared])) assert.equal(result.get("same.md").revision, "absent");
  assert.equal(contexts.length, 2);
});

test("outbox: alternating notes and files share a bounded window, preserving apply order", async () => {
  const bytes = new Uint8Array([9, 0, 1]), head = await binaryHead(bytes);
  const cloud = {}, h = await outboxHarness(undefined, cloud);
  const paths = Array.from({length: 100}, (_, i) => "item-" + i + (i % 2 ? ".dat" : ".md"));
  for (const path of paths) {
    const note = path.endsWith(".md");
    cloud[path] = note ? "content" : head;
    h.diskFiles.set(path, new FakeTFile(path, note ? "content" : bytes));
    h.queue.edit(path);
  }
  const queries = [], applied = [];
  const send = h.wsManager.SendMessage;
  h.wsManager.SendMessage = async (action, data, ...args) => {
    if (action === "ResourceHeads") {
      queries.push([data.kind, data.paths.length]);
      if (data.kind === "note") await new Promise(resolve => setImmediate(resolve));
    }
    return send(action, data, ...args);
  };
  const drop = h.queue.drop.bind(h.queue);
  h.queue.drop = path => { applied.push(path); drop(path); };
  await h.queue.recover();
  assert.deepEqual(applied, paths);
  assert.equal(h.queue.jobs.size, 0);
  assert.equal(h.sent.some(m => /^(Note|File)Commit/.test(m.action)), false);
  assert.deepEqual(queries, [16, 16, 16, 2].flatMap(n => [["note", n], ["file", n]]));
});

test("outbox: a failed mixed-window lookup does not lose a concurrent edit or stall the other kind", async () => {
  const bytes = new Uint8Array([2, 3]), head = await binaryHead(bytes);
  const h = await outboxHarness(undefined, { "a.md": "A", "b.dat": head, "c.md": "C" });
  for (const [path, body] of [["a.md", "A"], ["b.dat", bytes], ["c.md", "C"]]) {
    h.diskFiles.set(path, new FakeTFile(path, body));
    h.queue.edit(path);
  }
  const send = h.wsManager.SendMessage;
  h.wsManager.SendMessage = async (action, data, ...args) => {
    if (action === "ResourceHeads" && data.kind === "file") {
      h.queue.edit("a.md");
      return false;
    }
    return send(action, data, ...args);
  };
  await h.queue.recover();
  assert.deepEqual([...h.queue.jobs.keys()], ["a.md", "b.dat"]);
  assert.equal(h.sent.some(m => /^(Note|File)Commit/.test(m.action)), false);
});

test("ResourceHeads: timeout and synchronous send failure both release the key for retry", async () => {
  const h = await outboxHarness();
  const contexts = [], timers = [];
  const protocol = loadVNextProtocol({
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout: noop,
  });
  h.wsManager.SendMessage = (_, data) => {
    contexts.push(data.context);
    if (contexts.length === 1) return new Promise(() => {});
    if (contexts.length === 2) throw Error("socket closed");
    return true;
  };
  const query = () => protocol.hydrateResourceHeads(h.plugin, "file", ["a.dat"], 5000);
  const old = query();
  timers[0]();
  assert.equal((await old).size, 0);
  assert.equal((await query()).size, 0);
  const retry = query();
  assert.equal(contexts.length, 3);
  timers[0]();
  timers[1]();
  const ack = context => protocol.handleResourceHeadsAck(h.plugin, {
    status: true, context, data: { items: [{ path: "a.dat", revision: "absent" }] },
  });
  assert.equal(ack(contexts[0]), false);
  assert.equal(ack(contexts[1]), false);
  assert.equal(ack(contexts[2]), true);
  assert.equal((await retry).get("a.dat").revision, "absent");
});

// Opt-in microbenchmark. Excludes Obsidian I/O, network and server latency.
// FNS_SYNC_BENCH=500 node --test --test-name-pattern="sync benchmark" tests/vnext-protocol.test.mjs
if (process.env.FNS_SYNC_BENCH) test("sync benchmark: empty indexed round and live note ACK", async () => {
  const iterations = Number(process.env.FNS_SYNC_BENCH);
  assert.ok(Number.isSafeInteger(iterations) && iterations > 0);
  const h = createFullHarness({ outbox: true });
  const { plugin, wsManager, operatorMod, sent } = h;
  await wsManager.register();
  wsManager.client.isOpen = true;
  wsManager.handleStructuredMessage("Authorization", { code: 200, vault: "main", data: makeVNextCapabilities() });
  plugin.localStorageManager.getStorageConfigs = () => [];
  const types = ["note", "file", "folder", "setting"];
  Object.assign(plugin.progressTracker, {
    getActiveTypes: () => types,
    isTypeFullyDone: type => plugin[type === "setting" ? "configSyncEnd" : type + "SyncEnd"],
    getTypeTaskTotal: () => 0,
    getOverallPct: () => 100,
  });
  Object.assign(plugin.smartSync, { begin: () => [], configCandidates: () => [], finish: () => true });
  for (const manager of [plugin.fileHashManager, plugin.configHashManager, plugin.folderSnapshotManager]) {
    Object.assign(manager, { flush: noop, removeFileHashes: noop, removeFolders: noop, reconcileWithVault: noop });
  }
  async function measure(label, run, prepare = noop) {
    const times = [];
    for (let i = 0; i < iterations + 50; i++) {
      sent.length = h.logs.length = 0;
      const fixture = prepare(i);
      const start = performance.now();
      await run(i, fixture);
      if (i >= 50) times.push((performance.now() - start) * 1000);
    }
    times.sort((a,b) => a-b);
    const percentile = q => Math.round(times[Math.ceil(times.length * q) - 1] * 10) / 10;
    console.log(JSON.stringify({label, iterations, medianUs: percentile(0.5), p95Us: percentile(0.95)}));
  }
  await measure("empty", async i => {
    await operatorMod.handleSync(plugin, true);
    const context = plugin.activeSyncContext;
    assert.ok(context, JSON.stringify(h.logs).slice(-420));
    assert.deepEqual(sent.map(m => m.action).sort(), ["FileSync","FolderSync","NoteSync","SettingSync"]);
    for (const {action} of sent.slice()) {
      await operatorMod.receiveOperators.get(action + "End")({context, lastTime: 500000+i}, plugin);
    }
    await operatorMod.checkSyncCompletion(plugin, undefined, Date.now(), context);
    assert.equal(plugin.activeSyncContext, null);
    assert.equal(h.metadata.get("lastNoteSyncTime"), 500000+i);
  });
  const path = "notes/edit.md";
  await measure("live", async (_, {file, lastTime, revision}) => {
    await h.opNote.noteModify(file, plugin, true);
    assert.deepEqual(sent.map(m => m.action), ["NoteCommit"]);
    wsManager.handleStructuredMessage(wsAction.NoteCommitAck, {
      code: 200, status: true, vault: "main",
      data: { path, lastTime, clientOpId: sent[0].data.clientOpId, revision },
    });
    assert.equal(vnextProtocol.getCachedRevision(plugin, "note", path), revision);
    assert.equal(plugin.pendingNoteSendSnapshots.size, 0);
  }, i => {
    const body = "x".repeat(1024) + i, mtime = 600000 + i;
    const file = new FakeTFile(path, body, mtime);
    h.diskFiles.set(path, file);
    return { file, lastTime: mtime + 1, revision: vnextProtocol.computeRevision(mtime + 1, mtime, body) };
  });
  assert.equal(h.retryCalls.length, 0);
});

test("4.x refuses incomplete or hybrid capabilities and points at the server, not a plugin upgrade", async () => {
  const caps = makeVNextCapabilities();
  const check = data => vnextProtocol.checkServerVersionRequirement("4.0.0", "4.0.0", data)?.reason;
  assert.equal(check({}), "SERVER_COMMIT_REQUIRED");
  assert.equal(check(caps), "SERVER_COMMIT_REQUIRED");
  Object.assign(caps.commitProtocol, {requireNoteCommit: true, requireResourceCommit: true});
  assert.equal(check(caps), undefined);
  for (const key of ["resourceHeads","clientOpId"]) assert.equal(check({...caps,[key]:false}), "SERVER_COMMIT_REQUIRED");
  for (const key of ["note","resource","enabled","tombstoneRevision","requireNoteCommit","requireResourceCommit"]) {
    assert.equal(check({...caps,commitProtocol:{...caps.commitProtocol,[key]:false}}), "SERVER_COMMIT_REQUIRED");
  }
  assert.equal(check({...caps,minProtocolVersion:4}), "PROTOCOL_VERSION_TOO_OLD");
  const h = createFullHarness({manifestVersion:"4.0.0"});
  await h.wsManager.register();
  Object.assign(h.wsManager.client, {isOpen:true,isRegister:true});
  h.wsManager.handleStructuredMessage("Authorization", {code:200, vault:"main", data:makeVNextCapabilities()});
  assert.equal(h.state.versionBlocked?.reason, "SERVER_COMMIT_REQUIRED");
  assert.equal(h.openedVersionModals.length, 0);
  assert.equal(h.getStartHandleCalls(), 0);
  delete h.wsManager.SendMessage; // Exercise the real send guard instead of the captured transport.
  assert.equal(await h.wsManager.SendMessage("NoteModify", {path:"x"}), false);
});

test("only the active operation can release a waiting write, including a synchronous ACK", async () => {
  const timers = new Map();
  let clock = 0;
  const {noteAcks, fileAcks} = loadVNextProtocol({
    setTimeout: fn => { timers.set(++clock,fn); return clock; },
    clearTimeout: id => timers.delete(id),
  });
  const p = {syncState:{serverSupportsClientOpId:true}};
  const path = "note.md";
  const submit = id => noteAcks.confirm(p,path,id,async () => true);
  assert.equal(await noteAcks.confirm(p,path,"immediate",async () => {
    noteAcks.settle(p,path,"immediate",true);
    return true;
  }),true);
  const active = submit("new");
  assert.equal(await submit("overlap"),false);
  noteAcks.settle(p,path,"old",true);
  fileAcks.settle(p,path,"new",true);
  assert.equal(timers.size,1);
  const oldTimer = [...timers.values()][0];
  oldTimer();
  assert.equal(await active,false);
  const next = submit("next");
  oldTimer();
  assert.equal(timers.size,1);
  noteAcks.clear(p);
  assert.equal(await next,false);
  assert.equal(await noteAcks.confirm(p,path,"failed",async () => false),false);
  assert.equal(timers.size,0);
});
