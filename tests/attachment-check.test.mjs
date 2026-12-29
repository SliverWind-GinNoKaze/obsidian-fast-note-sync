import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { vnextProtocol } from "./vnext-protocol-loader.mjs";

const source = readFileSync(new URL("../src/views/attachment-check.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
});
const exports = {};
const modules = {
    obsidian: { getLanguage: () => "zh", normalizePath: path => path },
    "../i18n/lang": {},
    "../lib/sync/operator_file": { checkCanonicalAttachment: async p => p.canonical },
    "../lib/sync/vnext_protocol": {
        ...vnextProtocol,
        hydrateResourceHeads: async (p, kind, paths) => {
            assert.equal(kind, "file");
            assert.equal(paths.length, 1);
            return new Map([[paths[0], p.head]]);
        }
    },
    "../lib/utils/helpers": {
        getPluginDir: () => "plugin",
        hashContent: () => "-123",
        MAX_IN_MEMORY_FILE_SYNC_BYTES: 1024,
        isLargeBinarySyncRisk: size => size > 512,
    },
};
runInNewContext(outputText, { exports, require: id => modules[id] });
const { compareAttachment, attachmentBackups } = exports;
const path = "Components/Configs/config-activities.json";

function fixture() {
    const controller = new AbortController();
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    const stat = { type: "file", mtime: 8, size: 3 };
    const adapter = { stat: async () => stat, readBinary: async () => bytes };
    const plugin = {
        app: { vault: { adapter } },
        settings: { readonlySyncEnabled: true, vault: "main" },
        syncState: { serverSupportsResourceHeads: true },
        canonical: "keep",
        head: { path, exists: true, lastTime: 11, mtime: 22, size: 3, revision: vnextProtocol.computeRevision(11, 22, bytes) },
        api: {
            getFileInfo: async () => ({ path, size: 3, mtime: 22 }),
            readAttachmentForBackup: async () => bytes,
        },
    };
    return { plugin, adapter, controller, inspect: () => compareAttachment(plugin, path, controller.signal) };
}

test("read-only comparison uses full attachment bytes even when local mtime differs", async () => {
    const { plugin, inspect } = fixture();
    delete plugin.api;
    const match = await inspect();
    assert.equal(match.same, true);
    assert.equal(match.local.digest, match.remote.digest);
    plugin.head.revision = vnextProtocol.computeRevision(11, 22, new Uint8Array([1, 0, 3]));
    const divergent = await inspect();
    assert.equal(divergent.same, false);
    assert.notEqual(divergent.local.digest, divergent.remote.digest);
});

test("legacy checks compare actual contents only for confirmed live paths", async () => {
    const { plugin, inspect } = fixture();
    plugin.syncState.serverSupportsResourceHeads = false;
    assert.equal((await inspect()).same, true);
    plugin.api.readAttachmentForBackup = async () => new Uint8Array([0, 2, 3]).buffer;
    assert.equal((await inspect()).same, false);
    plugin.canonical = "delete";
    assert.match((await inspect()).issue, /回收站/);
    plugin.canonical = "fail_closed";
    assert.match((await inspect()).issue, /读取权限/);
});

test("unavailable, deleted and oversized attachments report why they cannot be verified", async () => {
    const { plugin, adapter, inspect } = fixture();
    let reads = 0;
    adapter.readBinary = async () => { reads++; };
    plugin.head.size = 513;
    assert.match((await inspect()).issue, /上限/);
    plugin.head.deleted = true;
    assert.match((await inspect()).issue, /回收站/);
    plugin.head = undefined;
    assert.match((await inspect()).issue, /读取权限/);
    assert.equal(reads, 0);
});

test("an edit, account change or modal closure prevents a stale verdict", async () => {
    for (const change of ["edit", "account", "close"]) {
        const { controller, plugin, adapter, inspect } = fixture();
        const read = adapter.readBinary;
        adapter.readBinary = async () => {
            if (change === "edit") adapter.stat = async () => ({ type: "file", mtime: 9, size: 3 });
            if (change === "account") plugin.settings.apiToken = "new";
            if (change === "close") controller.abort();
            return read();
        };
        const result = await inspect();
        assert.equal(result.same, undefined);
        assert.ok(result.issue);
    }
});

test("backup candidates use full filename boundaries and newest first", async () => {
    const { plugin, adapter } = fixture();
    adapter.exists = async () => true;
    adapter.list = async dir => ({
        files: ["-123-100-local.bin", "-1234-120-remote.bin", "-123-110-remote.bin", "-123-110-local.bin.bak",
            "-123-111-local.md", "x/-123-112-local.bin", "-123-x-local.bin"].map(name => dir + "/" + name)
    });
    const backups = await attachmentBackups(plugin, path);
    assert.deepEqual(Array.from(backups, row => [row.time, row.local]), [[110, false], [100, true]]);
    adapter.exists = async () => false;
    assert.equal((await attachmentBackups(plugin, path)).length, 0);
});

test("legacy metadata changes and inconsistent remote sizes do not report a match", async () => {
    const { plugin, inspect } = fixture();
    plugin.head.size = 4;
    assert.match((await inspect()).issue, /大小记录/);
    plugin.syncState.serverSupportsResourceHeads = false;
    let mtime = 20;
    plugin.api.getFileInfo = async () => ({ path, size: 3, mtime: ++mtime });
    assert.match((await inspect()).issue, /发生变化/);
});
