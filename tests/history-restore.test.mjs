import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

function compile(name) {
    const source = readFileSync(new URL("../src/views/note-history/" + name, import.meta.url), "utf8");
    return ts.transpileModule(source, {
        fileName: name,
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
    }).outputText;
}
const historyHelpers = {};
runInNewContext(compile("../../lib/ui/history_text.ts"), { exports: historyHelpers });
const outputText = compile("history-view.tsx");
const detailText = compile("history-detail.tsx");

const rows = [
    { id: 381, version: 7, clientName: "Laptop", createdAt: "2026-12-21T10:00:00Z", content: "first" },
    { id: 227, version: 3, clientName: "Phone", createdAt: "2026-12-20T12:00:00Z", content: "second" },
];

async function mount(kind, details = rows) {
    const filePath = kind === "note" ? "Daily.md" : ".obsidian/app.json";
    const state = { restores: [], notices: [], lists: [], reads: [], closed: 0, success: true };
    const file = { path: filePath, stat: { mtime: 1250 } };
    const vault = {
        getFileByPath: () => kind === "note" ? file : null,
        read: async target => { state.reads.push(["vault", target.path]); return "current note"; },
        adapter: {
            read: async path => { state.reads.push(["adapter", path]); return "current config"; },
            stat: async () => ({ mtime: 2500 }),
        },
    };
    const plugin = { getClientName: () => "This device", app: { vault }, settings: { api: "mock", vault: "test", apiToken: "mock" } };
    // Only provide the expected list/detail APIs. Record both restore APIs to catch misrouting.
    const resource = kind === "note" ? "Note" : "Setting";
    const service = {
        async ["get" + resource + "HistoryList"](path, page) {
            state.lists.push([path, page]);
            return { list: rows, totalRows: rows.length };
        },
        async ["get" + resource + "HistoryDetail"](id) { return details.find(row => row.id === id); },
        async restoreNoteVersion(id) { state.restores.push(["note", id]); return state.success; },
        async restoreSettingVersion(id) { state.restores.push(["setting", id]); return state.success; },
    };
    // Props stay fixed. Preserve state and refs between manual renders and run mount effects once.
    const slots = [], effects = [];
    let cursor = 0, mounted = false;
    const react = {
        createElement: (tag, props, ...children) => ({ tag, ...props, children: children.flat() }),
        useState(initial) {
            const index = cursor++;
            if (!mounted) slots[index] = initial;
            return [slots[index], value => { slots[index] = value; }];
        },
        useRef: current => slots[cursor++] ??= { current },
        useMemo: factory => slots[cursor++] ??= factory(),
        useCallback: fn => fn,
        useEffect: effect => { if (!mounted) effects.push(effect); },
    };
    const modules = {
        react,
        "../../lib/ui/history_text": historyHelpers,
        "../../lib/api/http_api_service": { HttpApiService: class { constructor() { return service; } } },
        "../../i18n/lang": { $: key => key },
        "../../lib/utils/helpers": { showSyncNotice: key => state.notices.push(key), dumpError() {} },
        "./history-detail": {}, "./lucide-icon": {},
        "../conflict-resolve-modal": { ConflictResolveModal: {
            openHistory: (_, left, right, options) => { state.dialog = { left, right, ...options }; },
        } },
        "../confirm-modal": { ConfirmModal: class {
            constructor(_, title, message, confirm, _yes, _no, _warning, cancel) {
                this.open = () => {
                    state.prompt = {
                        title, message,
                        confirm: () => { state.prompt = null; confirm(); },
                        cancel: () => { state.prompt = null; cancel?.(); },
                    };
                };
            }
        } },
    };
    runInNewContext(detailText, {
        exports: modules["./history-detail"],
        require: name => modules[name],
        navigator: { clipboard: { writeText: async text => { state.copied = text; } } },
        window: { setTimeout() {} },
    });
    const exports = {};
    runInNewContext(outputText, { exports, AbortController, require: name => modules[name] });
    function buttons() {
        cursor = 0;
        const tree = exports.HistoryView({ plugin, filePath, kind });
        function collect(node) {
            if (!node?.children) return [];
            if (node.tag === modules["./history-detail"].HistoryDetail) return collect(node.tag(node));
            if (node.tag === "input") return [node];
            return node.tag === "button" ? [node] : node.children.flatMap(collect);
        }
        return collect(tree);
    }
    const find = key => buttons().filter(button => button.children.includes("ui.history." + key));
    buttons();
    mounted = true;
    effects.forEach(effect => effect());
    await flush();
    find("compare")[0].onClick();
    assert.equal(find("compare")[0].disabled, true);
    return {
        state, plugin, filePath, find,
        copyOriginal: async () => {
            find("view")[0].onClick();
            await flush();
            const toggles = buttons().filter(node => node.tag === "input");
            toggles[1].onChange({ target: { checked: true } });
            find("copy")[0].onClick();
            await flush();
            return state.copied;
        },
        compare: async current => {
            (current ? find("current")[0] : find("compare")[1]).onClick();
            await flush();
            assert.equal(state.dialog?.path, filePath);
            return state.dialog;
        },
        use: side => side.restore(() => { state.closed++; }),
    };
}

for (const kind of ["note", "setting"]) {
    test(kind + " comparison restores the selected second revision only after confirmation", async () => {
        const { compare, state, filePath, find, use } = await mount(kind);
        const { left, right, local, remote } = await compare(false);
        assert.deepEqual([left, right, local.label, remote.label], ["first", "second", "v7", "v3"]);
        assert.deepEqual([local.clientName, remote.clientName], ["Laptop", "Phone"]);
        assert.deepEqual([local.mtime, remote.mtime], rows.map(row => Date.parse(row.createdAt)));
        assert.deepEqual(state.reads, []);
        use(remote);
        assert.match(state.prompt.title, /v3$/);
        assert.ok(state.prompt.message.includes(filePath));
        assert.ok(state.prompt.message.includes(kind === "note" ? "ui.history.restore_confirm" : "ui.history.setting_restore_confirm"));
        assert.deepEqual(state.restores, []);
        assert.equal(state.closed, 0);
        state.prompt.confirm();
        await flush();
        assert.deepEqual(state.restores, [[kind, 227]]);
        assert.equal(state.closed, 1);
        assert.deepEqual(state.notices, ["ui.history.restore_success"]);
        assert.deepEqual(state.lists, [[filePath, 1], [filePath, 1]]);
        assert.equal(find("current").length, 0);
    });

    test(kind + " comparison with current keeps the revision available after cancel and failed restore", async () => {
        const { compare, state, filePath, find, use } = await mount(kind);
        const { left, right, local, remote } = await compare(true);
        assert.deepEqual([left, local.label, right, remote.label],
            ["first", "v7", kind === "note" ? "current note" : "current config", "ui.history.current"]);
        assert.equal(remote.mtime, kind === "note" ? 1250 : 2500);
        assert.equal(remote.restore, undefined);
        assert.equal(remote.clientName, "This device");
        assert.deepEqual(state.reads, [[kind === "note" ? "vault" : "adapter", filePath]]);
        use(local);
        assert.match(state.prompt.title, /v7$/);
        state.prompt.cancel();
        await flush();
        assert.deepEqual(state.restores, []);
        assert.equal(state.closed, 0);
        state.success = false;
        use(local);
        state.prompt.confirm();
        await flush();
        assert.deepEqual(state.restores, [[kind, 381]]);
        assert.equal(state.closed, 0);
        assert.equal(state.lists.length, 1);
        assert.equal(find("current").length, 1);
        assert.ok(!state.notices.includes("ui.history.restore_success"));
        state.success = true;
        use(local);
        state.prompt.confirm();
        await flush();
        assert.deepEqual(state.restores, [[kind, 381], [kind, 381]]);
        assert.equal(state.closed, 1);
    });
}

test("a pending confirmation cannot restore a revision into another vault", async () => {
    const { compare, state, plugin, use } = await mount("note");
    use((await compare(false)).local);
    plugin.settings.vault = "different";
    state.prompt.confirm();
    await flush();
    assert.deepEqual(state.restores, []);
    assert.equal(state.closed, 0);
});

const timeEdit = [
    { Type: 0, Text: "会议 " }, { Type: -1, Text: "9" },
    { Type: 1, Text: "8" }, { Type: 0, Text: " 点\r\n" },
];

test("note comparison previews the patch result, including an intentionally empty version", async () => {
    const { compare, copyOriginal } = await mount("note", [
        { ...rows[0], content: "会议 9 点\r\n", diffs: timeEdit },
        { ...rows[1], content: "deleted", diffs: [{ Type: -1, Text: "deleted" }] },
    ]);
    const { left, right } = await compare(false);
    assert.equal(left, "会议 8 点\r\n");
    assert.equal(right, "");
    assert.equal((await compare(true)).left, left);
    assert.equal(await copyOriginal(), "会议 9 点\r\n");
});

test("setting comparison uses the stored target but the before view copies the prior text", async () => {
    const { compare, copyOriginal } = await mount("setting", [
        { ...rows[0], content: "会议 8 点\r\n", diffs: timeEdit },
        { ...rows[1], content: "", diffs: [{ Type: -1, Text: "deleted" }] },
    ]);
    const { left, right } = await compare(false);
    assert.equal(left, "会议 8 点\r\n");
    assert.equal(right, "");
    assert.equal(await copyOriginal(), "会议 9 点\r\n");
});

test("empty and null diffs preserve snapshot text for unchanged notes", async () => {
    const { compare } = await mount("note", [
        { ...rows[0], diffs: [] }, { ...rows[1], diffs: null },
    ]);
    const { left, right } = await compare(false);
    assert.deepEqual([left, right], ["first", "second"]);
});

test("a malformed note patch never offers an inaccurate restore preview", async () => {
    const { state, find } = await mount("note", [{ ...rows[0], diffs: [{ Type: 2, Text: "?" }] }]);
    find("current")[0].onClick();
    await flush();
    assert.equal(state.dialog, undefined);
    assert.deepEqual(state.notices, ["ui.history.load_failed"]);
});

test("device fallback requires a matching latest snapshot, time and unchanged remote", async () => {
    const path = "Test.md";
    const plugin = { settings: { api: "mock", apiToken: "mock", vault: "mock" } };
    const row = { id: 10, version: 3, path, clientName: "Tablet", createdAt: "2026-12-21T10:00:00Z", vaultId: 1 };
    const detail = { ...row, content: "before", diffs: [{ Type: -1, Text: "before" }, { Type: 1, Text: "after" }] };
    let switchVault = false;
    const service = {
        getNoteHistoryList: () => ({ list: [row] }),
        getNoteHistoryDetail: () => {
            if (switchVault) plugin.settings.vault = "different";
            return detail;
        },
        getSettingHistoryList: () => ({ list: [row] }),
        getSettingHistoryDetail: () => detail,
    };
    const modules = {
        "../api/http_api_service": { HttpApiService: class { constructor() { return service; } } },
        "./history_text": historyHelpers,
    };
    const exports = {};
    runInNewContext(compile("../../lib/ui/conflict_origin.ts"), { exports, require: name => modules[name] });
    const verify = (kind = "note", content = "after", offset = 123, signal = new AbortController().signal) =>
        exports.verifiedConflictOrigin(plugin, path, kind, content, Date.parse(row.createdAt) + offset, signal);
    assert.equal(await verify(), "Tablet");
    assert.equal(await verify("setting", "before"), "Tablet");
    assert.equal(await verify("note", "before"), undefined);
    assert.equal(await verify("note", "after", 1000), undefined);
    assert.equal(await verify("note", "after", 0, AbortSignal.abort()), undefined);
    detail.clientName = "Other device";
    assert.equal(await verify(), undefined);
    detail.clientName = row.clientName;
    switchVault = true;
    assert.equal(await verify(), undefined);
});
