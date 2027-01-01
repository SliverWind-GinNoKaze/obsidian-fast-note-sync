import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { vnextProtocol } from "./vnext-protocol-loader.mjs";

const code = ts.transpileModule(readFileSync(new URL("../src/lib/sync/operator_file.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const noop = () => {};
class TFile {
  path = "doc.bin";
  stat = { mtime: 1, size: 3 };
}

for (const change of ["none", "edited", "disk", "replaced", "exclude", "restrict", "disable", "vault"]) {
  test("cloud cleanup rechecks upload after hashing: " + change, async () => {
    const original = new TFile();
    let file = original;
    const disk = { type: "file", ...file.stat };
    const settings = { syncEnabled: true, cloudPreviewEnabled: true, cloudPreviewAutoDeleteLocal: true, vault: "sandbox" };
    const removals = [];
    let hashed = false;
    const modules = {
      "./vnext_protocol": vnextProtocol,
      obsidian: { TFile, normalizePath: p => p, Platform: {} },
      "../storage/file_cloud_preview": { FileCloudPreview: { isRestrictedType: () => false } },
      "../api/http_api_service": { HttpApiService: class {
        async getFileInfo() { return { path: "doc.bin", contentHash: "hash", size: 3, mtime: 1 }; }
      } },
      "../utils/helpers": {
        dump: noop, dumpError: assert.fail, sleep: noop, logMemorySnapshot: noop,
        isPathExcluded: () => !!settings.excluded, isLargeBinarySyncRisk: () => false,
        fullContentDigest: noop, COMPLETE_SAMPLE_LIMIT: 15 * 1024 * 1024,
        hashArrayBuffer: async () => "hash",
        hashFileAsync: async () => {
          hashed = true;
          if (change === "edited") file.stat.mtime++;
          if (change === "disk") disk.size++;
          if (change === "replaced") file = new TFile();
          if (change === "exclude") settings.excluded = true;
          if (change === "restrict") settings.cloudPreviewTypeRestricted = true;
          if (change === "disable") settings.syncEnabled = false;
          if (change === "vault") settings.vault = "other";
          return "hash";
        },
        vaultDelete: async (_, target) => removals.push(target),
      },
    };
    const exports = {};
    runInNewContext(code, {
      exports, require: id => modules[id] ?? {}, TextEncoder,
      window: { setTimeout: () => 1, clearTimeout: noop },
    });
    const p = {
      settings, syncState: { activeSyncContext: null, pendingFileSendSnapshots: new Map(), declaredFileSnapshots: new Map() },
      app: { vault: { getName: () => "test", getFileByPath: () => file, readBinary: async () => new ArrayBuffer(3),
        adapter: { stat: async () => disk } }, loadLocalStorage: noop, saveLocalStorage: noop },
      fileHashManager: { setLocalHashCache: noop, removeFileHash: noop },
      localStorageManager: { getMetadata: () => 1, savePending: noop },
      concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: noop },
      lockManager: { withLock: (_, fn) => fn() }, websocket: { SendBinary: async () => "sent" },
      pendingUploadHashes: new Map(), addIgnoredFile: noop, lastSyncPathDeleted: new Set(), totalChunksToUpload: 0,
    };
    await exports.receiveFileUpload({ path: file.path, pathHash: "k", sessionId: "id", chunkSize: 128 }, p);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(hashed, true);
    assert.deepEqual(removals, change === "none" ? [original] : []);
  });
}
