import { test } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";
import { historyEntries, historyFolder } from "../src/lib/ui/history_browser.ts";
import { displayLogMessage, logRecovery } from "../src/lib/ui/log_recovery.ts";

const bundle = buildSync({entryPoints:["src/lib/ui/config_merge.ts"], bundle:true, platform:"node", format:"cjs", write:false});
const mod = {exports:{}};
runInNewContext(bundle.outputFiles[0].text, {module:mod});
const {configMergePlan} = mod.exports;

test("config merges preserve conflicting values, arrays, large integers, escaped keys and local-only properties", () => {
    const local = '{"a":{"x":1,"y":[1,2]},"id":90071992547409931,"local":true,"__proto__":{"ok":1}}';
    const remote = '{"a":{"x":2,"y":[3],"new":false},"__proto__":{"z":"新"},"a/b~":null}';
    const plan = configMergePlan(local,remote,true);
    assert.deepEqual(Array.from(plan.choices, row => row.path), ["/a/x","/a/y","/a/new","/__proto__/z","/a~1b~0"]);
    const all = plan.render();
    assert.ok(all.includes("90071992547409931"));
    assert.deepEqual(JSON.parse(all).a, {x:1,y:[1,2],new:false});
    assert.deepEqual(JSON.parse(all).__proto__, {ok:1,z:"新"});
    assert.equal(plan.render(new Set()),local);
    const selected = JSON.parse(plan.render(new Set([1,4])));
    assert.deepEqual(selected.a,{x:1,y:[3]});
    assert.equal(selected["a/b~"],null);
    assert.equal({}.z,undefined);
});

test("invalid or duplicate JSON keys never produce an automatic draft", () => {
    for (const value of ['{','{"a":1,"a":2}', '{"x": [ {"a":1,"a":2} ]}']) {
        assert.equal(configMergePlan(value,'{}',true),undefined);
    }
    const plan = configMergePlan('{"a":1}\r\n','{"b":"X \\" Y"}',true);
    assert.equal(JSON.parse(plan.render()).b,'X " Y');
    assert.ok(plan.render().endsWith("\r\n"));
});

test("directory view lists immediate children only and never caps at twelve", () => {
    const files = ["z.md","projects/work/a.md","projects/z.md","projects-old/n.md",".config/app.json", ...Array.from({length:130},(_,i)=>"projects/"+i+".md")];
    const root=historyEntries(files,"",true,".config");
    assert.deepEqual(root.map(f=>f.path),[".config","projects","projects-old","z.md"]);
    const rows=historyEntries(files,"projects",true,".config");
    assert.equal(rows.length,132);
    assert.deepEqual(rows[0], {path:"projects/work",folder:true});
    assert.equal(rows[11].path,"projects/10.md");
    assert.equal(historyEntries(files,"",false,".config").length,files.length);
});

const state = {conflict:false,folder:false,config:false,local:true,http:false,connected:true};
const action = (action, overrides={}, data={})=>logRecovery({path:"a.md",category:"note",status:"error",action,...data},{...state,...overrides});
test("error actions route to a relevant entry point and never replay protected operations", () => {
    for(const name of ["NoteDeleteConflict","NoteManualMergeConflict","NoteModifyConflict","ConfigModifyConflict"]) {
        assert.equal(action(name,{conflict:true}),"conflict");
        assert.equal(action(name,{conflict:false}),"history");
    }
    for(const name of ["NoteRenameConflict","FolderRename","FileCommitRenameAck"]) assert.equal(action(name,{}, {status:"cancelled"}),"rename");
    assert.equal(action("FileDeleteVariantCheckFailed"),"variant");
    assert.equal(action("FileDownloadConflict",{}, {path:"文件.pdf"}),"verify");
    assert.equal(action("IndexRecovery",{}, {path:"文件.pdf"}),"verify");
    assert.equal(action("ScanRetry"),"scan");
    assert.equal(action("TransferRetry"),"retry");
    assert.equal(action("NoteModify",{}, {code:441}),"history");
    assert.equal(action("Authorization",{}, {code:310}),"settings");
    assert.equal(action("SyncFailed",{connected:false},{path:undefined}),"connect");
    assert.equal(action("SyncFailed",{}, {path:undefined,failureIds:["sub"]}),undefined);
    assert.equal(action("Unknown"),undefined);
});
test("HTTP retries remain available even when a status number overlaps a business code", () => {
    for (const name of ["Authorization","FolderRename","NoteDeleteConflict","SettingModify","FileDownload","SyncFailed"]) {
        assert.equal(action(name,{http:true},{code:441}),"retry");
        assert.equal(action(name,{http:true},{path:undefined}),"retry");
        assert.equal(action(name,{http:true},{resolvedAt:1}),undefined);
    }
});
test("path deduplication keeps context and removes dangling delimiters", () => {
    for(const separator of [": ","："," · ","\n"]) assert.equal(displayLogMessage("配置冲突已解决"+separator+"foo.json","foo.json"),"配置冲突已解决");
    assert.equal(displayLogMessage("other/foo.json","foo.json"),"other/foo.json");
    assert.equal(displayLogMessage("foo.json","foo.json"),"foo.json");
});

test("437–447 choose a safe recovery when a server log omits its path", () => {
    const matrix = ["history","history","sync","sync","history","history","history","history","scan","scan","scan"];
    matrix.forEach((expected,index) => {
        const code=437+index;
        const data={code, path:undefined, category: code>=445 ? "folder" : "note"};
        assert.equal(action("NoteModify",{local:false},data),expected,String(code));
        assert.equal(action("NoteModify",{http:true},data),"retry",String(code));
    });
    assert.equal(action("NoteModify",{}, {code:438}),"rename");
    assert.equal(action("NoteModify",{conflict:true}, {code:441}),"conflict");
    assert.equal(action("FolderModify",{folder:true}, {code:446}),"rename");
    assert.equal(action("SettingModify",{config:true}, {code:473}),"history");
    assert.equal(action("FileUpload",{}, {code:455}),"recycle");
    assert.equal(action("FileUpload",{}, {code:463}),"retry");
    assert.equal(action("SyncFailed",{}, {code:492,path:undefined}),"history");
});

test("log path jumps preserve folders, use parents for files and reject traversal", () => {
    assert.equal(historyFolder(".obsidian/plugins/demo/data.json",false), ".obsidian/plugins/demo");
    assert.equal(historyFolder("Journal/Week/",true), "Journal/Week");
    assert.equal(historyFolder("Journal/Week",false), "Journal");
    assert.equal(historyFolder("note.md",false), "");
    assert.equal(historyFolder(".obsidian/../outside/file",false), "");
});
