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
    for(const name of ["NoteRenameConflict","FolderRename","FileCommitRenameAck"]) assert.equal(action(name,{}, {status:"cancelled"}),undefined);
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

import { deleteFailureHint, recoveryChoices } from "../src/lib/ui/log_recovery.ts";
const choices = (action, data={}, overrides={}) => recoveryChoices(
    {action,path:"Components/Configs/config-activities.json",status:"warning",category:"attachment",...data},
    {...state,...overrides},["pull","push"]);

test("attachment warnings start with read-only inspection and never suggest note history", () => {
    for (const action of ["FileDownloadConflict","IndexRecovery","FileCommit"]) {
        assert.deepEqual(choices(action,{cause:"attachment_changed"}),["verify","pull","push"]);
    }
    assert.deepEqual(choices("FileDownloadConflict",{}, {connected:false}),["connect","verify"]);
    const variant = "FileDeleteVariantCheckFailed";
    assert.deepEqual(choices(variant,{status:"error"}),["variant","verify","deleteLocal","scan"]);
    assert.deepEqual(choices(variant,{status:"error"},{local:false}),["variant","verify","scan"]);
    assert.deepEqual(choices(variant,{status:"error"},{connected:false}),["connect","verify","deleteLocal"]);
    for (const status of ["success","pending","cancelled",undefined]) {
        for (const name of [variant,"FileUpload","FileDownload","FolderRenameSkipped","SyncTimeout"]) {
            assert.deepEqual(choices(name,{status}),[]);
        }
    }
    assert.deepEqual(choices("FileCommit",{cause:"remote_deleted"}),["recycle","verify","scan"]);
    assert.deepEqual(choices("FileCommit",{cause:"op_id_reused"}),[]);
    assert.deepEqual(choices("FileCommit",{resolvedAt:12}),[]);
});

test("conflicts, missing file, rename, folder and objective errors have different choices", () => {
    const note = {path:"note.md", category:"note"};
    assert.deepEqual(choices("NoteModifyConflict",note,{conflict:true}),["conflict","history"]);
    assert.deepEqual(choices("NoteModifyConflict",note),["history","pull","push"]);
    assert.deepEqual(choices("ConfigModifyConflict",{}, {config:true}),["history","pull","push"]);
    assert.deepEqual(choices("FolderDelete",{category:"folder"}),["sync","inventory","deep"]);
    assert.deepEqual(choices("FileCommitRenameAck",{code:465}),["rename","verify","scan"]);
    assert.deepEqual(choices("NoteModify",{...note,code:430}),["recycle","history","scan"]);
    assert.deepEqual(choices("Authorization",{code:310}),["settings"]);
    assert.deepEqual(choices("Authorization",{code:316}),["version"]);
    assert.deepEqual(choices("SyncTimeout",{path:undefined},{connected:false}),["connect","settings"]);
    for (const action of ["ScanExcluded","FileDeleteVariantSkipped","RateLimited","FileUploadNotePathSkipped"]) {
        assert.deepEqual(choices(action),[]);
    }
    for (const code of [300,301,302,303,305,442,443,500,511]) assert.deepEqual(choices("FileUpload",{code}),[]);
    for (let code=430;code<=479;code++) {
        const folder = code>=445 && code<=451;
        const config = code>=470;
        if ([442,443,452,453,454,468,469].includes(code)) continue;
        const data = {code,...(code<445?note:{})};
        const offered = choices("Modify",data,{folder,config});
        assert.ok(offered.length > 0,String(code));
        assert.equal(new Set(offered).size,offered.length);
        if (folder) assert.ok(!offered.some(v=>["push","pull","history","verify"].includes(v)));
        if (config || code<445) assert.ok(!offered.includes("verify"));
        if (code>=455 && code<470) assert.ok(!offered.includes("history"));
    }
});

test("only a failed local trash operation can offer retry deletion", () => {
    const local = {status:"error",type:"receive",cause:"local_delete"};
    assert.deepEqual(choices("FileDelete",local),["recycle","verify","retryDelete","scan"]);
    assert.deepEqual(choices("FileDelete",local,{connected:false}),["connect","recycle","verify","scan"]);
    for (const data of [{code:459},{cause:undefined},{type:"send"},{status:"warning"},{path:"a.md"},{resolvedAt:1}]) {
        assert.ok(!choices("FileDelete",{...local,...data}).includes("retryDelete"));
    }
    for (const flags of [{config:true},{folder:true},{local:false},{conflict:true}]) {
        assert.ok(!choices("FileDelete",local,flags).includes("retryDelete"));
    }
    for(const [reason,key] of [["EACCES","Permission"],["EPERM","Permission"],["Permission denied","Permission"],
        ["EROFS","ReadOnly"],["EBUSY","Busy"],["本地附件有未核实的变化","Protected"],["Unknown","Unknown"]]) {
        assert.equal(deleteFailureHint(reason),"ui.recovery.delete"+key);
    }
});

test("failed rounds offer inventory, deep scan and only eligible one-way modes", () => {
    const modes = overrides=>choices("SyncFailed",{status:"error",path:undefined,category:"other"},{syncEnabled:true,...overrides});
    assert.deepEqual(modes(),["settings","sync","inventory","deep","vaultPull","vaultPush"]);
    assert.deepEqual(modes({readonly:true}),["settings","sync","inventory","deep","vaultPull"]);
    assert.deepEqual(modes({syncEnabled:false}),["settings","sync","inventory","deep"]);
    assert.deepEqual(modes({connected:false}),["connect","settings"]);
});

import { folderFailureHint } from "../src/lib/ui/log_recovery.ts";
test("folder diagnostics distinguish server errors, HTTP responses and local folder checks", () => {
    const row = {category:"folder", status:"error", action:"FolderDelete"};
    assert.equal(folderFailureHint({...row, code:449}, false), "ui.recovery.folderDeleteHelp");
    assert.equal(folderFailureHint({...row, code:450}, false), "ui.recovery.folderListHelp");
    assert.equal(folderFailureHint({...row, code:449}, true), undefined);
    assert.equal(folderFailureHint(row, false), "ui.recovery.folderAccessHelp");
    assert.equal(folderFailureHint({...row, status:"success"}, false), undefined);
});

test("folder recovery is ordered by scope and never falls back to a single file action", () => {
    const modes = ["sync","inventory","deep","vaultPull","vaultPush"];
    for (const [code,action,path] of [[449,"FolderDelete","A"], [450,"FolderSync_incremental",""], [451,"FolderRename","A"]]) {
        const row = {code,category:"folder",path,status:"error"};
        const state = {folder:!!path,syncEnabled:true};
        const first = code === 451 ? ["rename"] : [];
        assert.deepEqual(choices(action,row,state),[...first,...modes]);
        assert.deepEqual(choices(action,row,{...state,readonly:true}),[...first,...modes.slice(0,-1)]);
        assert.deepEqual(choices(action,row,{...state,syncEnabled:false}),["settings"]);
        assert.ok(!choices(action,row,{...state,connected:false}).includes("vaultPull"));
    }
    assert.deepEqual(choices("ScanRetry",{status:"error"}),["verify","pull","push","scan"]);
});

test("quick sync complements single-file retries for note and configuration writes", () => {
    for (const config of [false,true]) {
        const row = {path:config?".obsidian/app.json":"note.md",category:config?"config":"note",status:"error"};
        for (const action of [config?"ConfigModify":"NoteModify",config?"ConfigMtime":"NoteMtime","TransferRetry","IndexRecovery","ScanRetry"]) {
            const result = choices(action,row,{config});
            assert.equal(result.filter(v=>v==="sync").length,1);
            assert.ok(result.indexOf("sync")>result.indexOf("push"));
            assert.ok(!choices(action,row,{config,connected:false}).includes("sync"));
            assert.ok(!choices(action,row,{config,conflict:true}).includes("sync"));
        }
    }
});
