import { resources } from "./resource-harness.mjs";
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {spawnSync} from "node:child_process";
import {runInNewContext} from "node:vm";
import ts from "typescript";

const code = ts.transpileModule(readFileSync(new URL("../src/views/sync-guide.ts", import.meta.url),"utf8"),{
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
}).outputText;
const vaultCode = ts.transpileModule(readFileSync(new URL("../src/lib/settings/vault_name.ts", import.meta.url),"utf8"),{
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
}).outputText;
function harness(requestUrl, fetch, desktop) {
  const messages = [], confirmations = [], rounds = [], details = [], resets = [];
  const controls = [], buttons = new Map(), saves = [], exports = {};
  class Element {
    isConnected = true;
    createEl(tag,options={}){
      if(tag==="p") messages.push(options.text);
      const child=new Element();
      if(tag==="details") details.push(child);
      child.parent=this;
      if(tag==="strong" || tag==="button")buttons.set(options.text,{click:()=> (tag==="strong"?this.parent:child).onclick()});
      return child;
    }
    createSpan(){return this.createEl("span");}
    querySelectorAll(){return [];}
    querySelector(){return null;}
    focus(){}
    prepend(child){return child;}
    addClass(){}
    toggleClass(){}
    createDiv(){return Object.assign(new Element(),{empty(){}});}
    empty(){controls.length=0; buttons.clear();}
    setText(){}
    setAttribute(){}
  }
  class Modal {
    contentEl = new Element();
    modalEl = new Element();
    titleEl = new Element();
    setTitle(){}
    open(){this.onOpen();}
    close(){this.onClose();this.contentEl.isConnected=false;}
  }
  class Setting {
    inputEl = {};
    buttonEl = new Element();
    setName(){return this;}
    setDesc(){return this;}
    setClass(){return this;}
    setCta(){return this;}
    setIcon(){return this;}
    setButtonText(text){buttons.set(text,this);return this;}
    setPlaceholder(){return this;}
    setValue(value){this.value=value;return this;}
    onClick(fn){this.click=fn;return this;}
    onChange(fn){this.change=fn;return this;}
    addButton(fn){fn(new Setting());return this;}
    addText(fn){const c=new Setting();controls.push(c);fn(c);return this;}
    addToggle(fn){return this.addText(fn);}
    addDropdown(fn){const c=new Setting();controls.push(c);const dd={addOption(){return this;},setValue(){return this;},onChange(){return this;},setDisabled(){return this;}};fn(dd);return this;}
    setDisabled(){return this;}
  }
  const plugin = {
    app:{vault:{configDir:".custom",getName:()=>"Private"}},
    settings:{api:"",apiToken:"",syncExcludeFolders:"[]"},
    localStorageManager:{name:"",meta:new Map(),getMetadata(key){return key==="clientName"?this.name:this.meta.get(key);},setMetadata(key,value){if(key==="clientName")this.name=value;else this.meta.set(key,value);},clearSyncTime(){},clearPending(){}},
    getClientName(name=this.localStorageManager.name){return name+" Linux";},
    setSetupHold(enabled){this.hold=enabled;},
    saveAndReloadServices:async key=>saves.push(key),settingTab:{refresh(){}}
  };
  class ConfirmModal {
    constructor(app,title,message,confirm) { this.confirm=confirm; }
    open(){confirmations.push(this.confirm);}
  }
  class FileSystemAdapter { getBasePath(){return "/test/Private";} }
  if(desktop)plugin.app.vault.adapter=new FileSystemAdapter();
  const stub={...resources(),Modal,Setting,ConfirmModal,FileSystemAdapter,Platform:{isDesktopApp:!!desktop},...desktop,
    startupInventorySync:async()=>rounds.push("inventory"),
    startupFullSync:async()=>rounds.push("deep"),setIcon(){},Notice:class{},getLanguage:()=>"en",requestUrl,parseRules:JSON.parse,stringifyRules:JSON.stringify,
    resetRemoteSyncState:p=>resets.push(p)};
  const vaultModule={exports:{}};
  runInNewContext(vaultCode,{module:vaultModule,exports:vaultModule.exports,require:id=>{throw new Error(`Unexpected vault_name import ${id}`)}});
  runInNewContext(code,{exports,require:id=>id==="../lib/settings/vault_name"?vaultModule.exports:stub,URL,AbortController,fetch,
    window:{setTimeout,clearTimeout,setInterval:()=>1,clearInterval(){}}});
  const click = key=>buttons.get(key).click();
  function setup() {
    const m = new exports.SyncGuide(plugin);
    m.open();
    if(!plugin.importedConnection)click("Connect to my server");
    ["https://sync.example","private-token"].forEach((v,i)=>controls[i].change(v));
    return m;
  }
  return {plugin,click,setup,controls,saves,messages,confirmations,rounds,details,resets,...exports};
}

test("new vault connects only after health check, on manual sync",async()=>{
  const h=harness(async options=>{
    if(options.url==="https://sync.example/api/vault"){
      assert.equal(options.headers.Authorization,"Bearer private-token");
      return {status:200,json:{status:true,code:1,data:null}};
    }
    assert.equal(options.url,"https://sync.example/api/health");
    assert.ok(!JSON.stringify(options).includes("private-token"));
    return {status:200,json:{data:{status:"healthy"}}};
  });
  const m=h.setup();
  await h.click("Verify and find vaults");
  assert.equal(h.saves.length,0);
  h.controls[1].change(true);
  await h.click("Save and review direction");
  assert.equal(m.direction,"push");
  assert.deepEqual(h.saves,["api"]);
  assert.equal(h.plugin.settings.manualSyncEnabled,true);
  assert.equal(h.plugin.settings.apiToken,"private-token");
  m.close();
});
test("failed checks and late success after close cannot save credentials",async()=>{
  for(const close of [true,false]){
    let resolve;
    const h=harness(()=>new Promise(r=>{resolve=r;}));
    const m=h.setup();
    const save=h.click("Verify and find vaults");
    if(close) m.close();
    resolve({status:200,json:{data:{status:close?"healthy":"unhealthy"}}});
    await save;
    assert.equal(h.saves.length,0);
    assert.equal(h.plugin.settings.apiToken,"");
  }
});
test("defaults use the vault config dir and leave hotkeys, appearance and app settings intact",()=>{
  const h=harness();
  const paths=h.defaultExclusions(".custom");
  assert.ok(paths.includes(".custom/workspace-mobile.json"));
  assert.ok(paths.includes("node_modules"));
  assert.ok(!paths.some(p=>/hotkeys|appearance|app\.json/.test(p)));
  assert.throws(()=>h.endpoint("http://sync.example",true));
  assert.throws(()=>h.endpoint("https://token@ai.example"));
  assert.equal(h.endpoint("http://127.0.0.1:9000/",true),"http://127.0.0.1:9000");
  assert.equal(spawnSync("bash",["-n"],{input:h.setupScript}).status,0);
});
test("AI is opt-in and cannot supply arbitrary paths, preview does not persist settings",async()=>{
  let requests=0, ids=["*.md"];
  const h=harness(async opts=>{
    requests++;
    assert.equal(opts.url,"https://ai.example/v1/chat/completions");
    assert.equal(opts.method,"POST");
    assert.ok(!/Private|private-token|\.custom|secret\.md/.test(JSON.stringify(opts)));
    return {status:200,json:{choices:[{message:{content:JSON.stringify(ids)}}]}};
  });
  h.plugin.settings.apiToken="private-token";
  h.plugin.settings.syncExcludeFolders='[{"pattern":"secret.md","caseSensitive":true}]';
  const modal = new h.IgnoreGuide(h.plugin);
  modal.open();
  assert.equal(requests,0);
  const fields=h.controls.slice(-3);
  const ask = async () => {
    ["https://ai.example/v1/chat/completions","model","ai-key"].forEach((v,i)=>{fields[i].inputEl.value=v;});
    await h.click("Request preview");
    assert.equal(fields[2].inputEl.value,"");
  };
  await ask();
  assert.equal(requests,1);
  assert.equal(h.saves.length,0);
  ids=["theme"];
  await ask();
  assert.equal(requests,2);
  assert.equal(h.saves.length,0);
  await h.click("Add selected rules");
  assert.deepEqual(JSON.parse(h.plugin.settings.syncExcludeFolders).map(r=>r.pattern),["secret.md",".custom/appearance.json"]);
  await assert.rejects(h.recommend("http://ai.example","key","m",true,new AbortController().signal));
  ids=["../../anything"];
  await assert.rejects(h.recommend("https://ai.example/v1/chat/completions","key","m",true,new AbortController().signal));
  // Verify aborted signal rejects immediately without sending request
  const aborted = new AbortController();
  aborted.abort();
  const beforeAbort = requests;
  await assert.rejects(h.recommend("https://ai.example/v1/chat/completions","key","m",true,aborted.signal), /aborted/);
  assert.equal(requests, beforeAbort);
});

test("existing vault recommends pull and a copied token cannot authorize a new device",async()=>{
  let requests=0;
  const h=harness(async options=>{
    requests++;
    return options.url.endsWith("health")?{status:200,json:{data:{status:"healthy"}}}:
      {status:200,json:{status:true,code:1,data:[{vault:"Remote"}]}};
  });
  h.plugin.importedConnection={api:"https://sync.example",vault:"Old"};
  h.plugin.matchesImportedToken=async token=>token==="private-token";
  h.plugin.acceptDevice=async()=>h.saves.push("verified");
  const m=h.setup();
  await h.click("Verify and find vaults");
  assert.equal(requests,0);
  h.controls[1].change("new-device");
  await h.click("Verify and find vaults");
  assert.equal(h.controls[0].value,"Remote");
  await h.click("Save and review direction");
  assert.equal(h.saves.length,0);
  h.controls[1].change(true);
  await h.click("Save and review direction");
  assert.equal(m.direction,"pull");
  assert.equal(h.plugin.hold,true);
  assert.equal(h.plugin.settings.manualSyncEnabled,true);
  assert.deepEqual(h.saves,["verified"]);
  m.close();
});
test("denied or malformed listings cannot be treated as an empty server",()=>{
  const h=harness();
  for(const json of [{code:315,status:false,data:[]},{status:true,code:1,data:[{}]},{}])
    assert.throws(()=>h.readVaults({status:200,json}));
  assert.equal(h.firstDirection([{vault:"A"},{vault:"B"}],"C"),"choose");
  assert.equal(h.firstDirection([{vault:"A"},{vault:"B"}],"B"),"pull");
});

test("switching destination from a configured vault resets remote scope only after save succeeds",async()=>{
  const h=harness(async options=>options.url.endsWith("/health")
    ? {status:200,json:{data:{status:"healthy"}}}
    : {status:200,json:{status:true,code:1,data:[{vault:"Remote"}]}});
  const p=h.plugin;
  Object.assign(p.settings,{api:"https://old.example",apiToken:"old-token",vault:"OldVault",syncEnabled:true});
  const guide=new h.SyncGuide(p,true);
  guide.open();
  guide.show(2);
  h.controls[0].change("https://sync.example");
  h.controls[1].change("new-device-token");
  await h.click("Verify and find vaults");
  h.controls[1].change(true);
  await h.click("Save and review direction");
  assert.deepEqual(h.saves,["api"]);
  assert.equal(p.wsSettingChange,true);
  assert.ok(Number(p.localStorageManager.meta.get("conflictScopeTime"))>0);
  assert.equal(p.settings.api,"https://sync.example");
  assert.equal(p.settings.apiToken,"new-device-token");
  assert.equal(p.settings.vault,"Remote");
  guide.close();
});

test("deployment guide stays accessible before verification and after configuration",()=>{
  for (const mode of ["new","copied","configured","settings"]) {
    const h=harness(()=>assert.fail("deployment should not send credentials"));
    if(mode==="copied")h.plugin.importedConnection={api:"https://copied.example",vault:"Existing"};
    if(mode==="configured")Object.assign(h.plugin.settings,{api:"https://sync.example",apiToken:"secret"});
    const m=new h.SyncGuide(h.plugin,mode==="settings");
    m.open();
    if(mode!=="settings")h.click(mode==="copied"?"Deploy the service · Instructions":"Deploy the service");
    for(let step=0;step<3;step++) h.click("Next");
    assert.equal(h.details.length,3);
    assert.ok(h.details.every(d=>!d.open));
    h.click(mode==="configured"?"Back to setup":"Connect to server");
    assert.equal(h.saves.length,0);
    m.close();
  }
  const h=harness();
  assert.match(h.setupScript,/codeload.github.com\/SliverWind-GinNoKaze\/fast-note-sync-service\/tar.gz\/[a-f0-9]{40}/);
  assert.match(h.setupScript,/127\.0\.0\.1:9000:9000/);

});

test("limited server is flagged before any settings are saved",async()=>{
  const h=harness(async ({url})=>url.endsWith("/health")
    ? {status:200,json:{data:{status:"healthy",resourceHints:{memoryLimited:true}}}}
    : {status:200,json:{status:true,code:1,data:null}});
  h.setup();
  await h.click("Verify and find vaults");
  assert.ok(h.messages.some(text=>text?.includes("Limited server memory")));
  assert.equal(h.saves.length,0);
});

test("two-way setup actions require confirmation, authentication and write access",()=>{
  for(const [label,round] of [["Two-way · Strict hash","deep"],["Two-way · Cached hash","inventory"]]){
    const h=harness();
    const p=h.plugin;
    Object.assign(p.settings,{api:"https://sync.example",apiToken:"secret",vault:"Remote",syncEnabled:true});
    p.websocket={isAuth:true};
    p.syncState={};
    const m=new h.SyncGuide(p);
    m.open();
    m.show(3);
    for(const [obj,key,bad] of [[p,"isSyncing",true],[p.syncState,"activeSyncContext","busy"],
      [p.websocket,"oneWayPending",true],[p.websocket,"isAuth",false],[p.settings,"readonlySyncEnabled",true],
      [p.settings,"vault","Other"],[p.settings,"syncEnabled",false],[p.settings,"apiToken","new"]]){
      const old=obj[key];
      h.click(label);
      obj[key]=bad;
      h.confirmations.pop()();
      h.click(label);
      assert.equal(h.confirmations.length,0);
      assert.deepEqual(h.rounds,[]);
      obj[key]=old;
    }
    h.click(label);
    assert.deepEqual(h.rounds,[]);
    h.confirmations.pop()();
    assert.deepEqual(h.rounds,[round]);
    h.click(label);
    m.close();
    h.confirmations.pop()();
    assert.deepEqual(h.rounds,[round]);
  }
});

test("guide requires confirmation and never transfers after closing or vault change",async()=>{
  for(const mode of ["success","closed","changed","cancel","push","pull"]){
    const h=harness();
    const p=h.plugin;
    Object.assign(p.settings,{api:"https://sync.example",apiToken:"secret",vault:"Remote",syncEnabled:true});
    p.websocket={isAuth:true};
    p.menuManager={oneWay:(direction,incremental,before)=>h.confirmations.push(()=>before(()=>h.rounds.push(direction)))};
    const m=new h.SyncGuide(p);
    m.open();
    m.show(3);
    h.click(mode==="push"||mode==="pull"?"Compare and "+mode:"Two-way · Strict hash");
    if(mode==="cancel"){m.close();continue;}
    if(mode==="closed")m.close();
    if(mode==="changed")p.settings.vault="Other";
    h.confirmations.pop()();
    await new Promise(r=>setImmediate(r));
    assert.deepEqual(h.rounds,mode==="success"?["deep"]:["pull","push"].includes(mode)?[mode]:[]);
  }
});

test("client name stays local and is committed before connecting, rolled back on failure",async()=>{
  for(const mode of ["cancel","success","failed"]){
    const h=harness(async options=>options.url.endsWith("health")?{status:200,json:{data:{status:"healthy"}}}:{status:200,json:{status:true,code:1,data:null}});
    const storage=h.plugin.localStorageManager;
    storage.name="Desk";
    let during;
    h.plugin.saveAndReloadServices=async()=>{during=storage.name;if(mode==="failed")throw Error("disk");};
    const guide=h.setup();
    assert.equal(h.controls[2].value,"Desk");
    h.controls[2].change("  Tablet  ");
    await h.click("Verify and find vaults");
    assert.equal(storage.name,"Desk");
    if(mode!=="cancel"){
      h.controls[1].change(true);
      await h.click("Save and review direction");
      assert.equal(during,"Tablet");
    }
    guide.close();
    assert.equal(storage.name,mode==="success"?"Tablet":"Desk");
    assert.equal(h.plugin.settings.clientName,undefined);
  }
});

test("outdated server version inserts upgrade step before vault selection and re-checks cleanly",async()=>{
  let serverVersion="3.7.255";
  const h=harness(async options=>options.url.endsWith("health")
    ? {status:200,json:{data:{status:"healthy",version:serverVersion}}}
    : {status:200,json:{status:true,code:1,data:[{vault:"Main",noteCount:3,fileCount:1}]}});
  const guide=h.setup();
  await h.click("Verify and find vaults");
  assert.match(h.messages.join("\n"),/Your server is running v3\.7\.255/);
  // Re-check while still outdated stays on upgrade step
  await h.click("Re-check version");
  assert.doesNotMatch(h.messages.join("\n"),/Choose an existing vault/);
  // After upgrading server to 3.9.0, re-check advances to vault selection
  serverVersion="3.9.0";
  await h.click("Re-check version");
  assert.match(h.messages.join("\n"),/Choose an existing vault/);
  guide.close();
});

test("destination switch persists before clearing remote state and reloads once",async()=>{
  const h=harness(async options=>options.url.endsWith("/health")
    ? {status:200,json:{data:{status:"healthy"}}}
    : {status:200,json:{status:true,code:1,data:[{vault:"Remote"}]}});
  const p=h.plugin;
  Object.assign(p.settings,{api:"https://old.example",apiToken:"old-token",vault:"OldVault",syncEnabled:true});
  const storage=p.localStorageManager;
  storage.meta.set("apiToken","old-enc");
  storage.meta.set("apiUrl","https://old.example");
  storage.meta.set("vault","OldVault");
  let duringSave={};
  p.websocket={unRegister(){p.unregistered=(p.unregistered??0)+1;}};
  p.saveAndReloadServices=async key=>{
    h.saves.push(key);
    duringSave={
      conflictScope:storage.meta.has("conflictScopeTime"),
      unregistered:p.unregistered??0,
      apiToken:storage.getMetadata("apiToken"),
    };
  };
  const guide=new h.SyncGuide(p,true);
  guide.open();
  guide.show(2);
  h.controls[0].change("https://sync.example");
  h.controls[1].change("new-device-token");
  await h.click("Verify and find vaults");
  h.controls[1].change(true);
  await h.click("Save and review direction");
  assert.deepEqual(h.saves,["api"]);
  // The durable save still sees the old remote baseline; reset must happen afterwards.
  assert.equal(duringSave.conflictScope,false);
  assert.equal(duringSave.unregistered,0);
  assert.equal(duringSave.apiToken,"old-enc");
  assert.ok(Number(storage.meta.get("conflictScopeTime"))>0);
  assert.equal(p.unregistered,1);
  assert.equal(p.wsSettingChange,true);
  assert.equal(p.settings.api,"https://sync.example");
  assert.equal(p.settings.apiToken,"new-device-token");
  assert.equal(p.settings.vault,"Remote");
  assert.equal(p.hold,true);
  guide.close();
});

test("failed destination switch restores settings, client name, setup-hold and local metadata",async()=>{
  const h=harness(async options=>options.url.endsWith("/health")
    ? {status:200,json:{data:{status:"healthy"}}}
    : {status:200,json:{status:true,code:1,data:[{vault:"Remote"}]}});
  const p=h.plugin;
  const storage=p.localStorageManager;
  storage.name="Desk";
  Object.assign(p.settings,{api:"https://old.example",apiToken:"old-token",vault:"OldVault",syncEnabled:true});
  storage.meta.set("apiToken","old-enc");
  storage.meta.set("apiUrl","https://old.example");
  storage.meta.set("vault","OldVault");
  p.wsSettingChange=false;
  const holdStore=new Map();
  p.app.loadLocalStorage=key=>holdStore.has(key)?holdStore.get(key):null;
  p.app.saveLocalStorage=(key,value)=>{
    if(value===null||value===undefined)holdStore.delete(key);
    else holdStore.set(key,value);
  };
  p.setSetupHold=enabled=>{p.app.saveLocalStorage("fns-local-setup-hold",enabled?"manual":null);};
  let saveCalls=0, unregistered=0;
  p.websocket={unRegister(){unregistered++;}};
  p.saveAndReloadServices=async key=>{
    saveCalls++;
    assert.equal(key,"api");
    storage.setMetadata("apiToken","new-enc");
    storage.setMetadata("apiUrl","https://sync.example");
    storage.setMetadata("vault","Remote");
    throw Error("disk");
  };
  const guide=new h.SyncGuide(p,true);
  guide.open();
  guide.show(2);
  h.controls[0].change("https://sync.example");
  h.controls[1].change("new-device-token");
  h.controls[2].change("Tablet");
  await h.click("Verify and find vaults");
  h.controls[1].change(true);
  await h.click("Save and review direction");
  assert.equal(saveCalls,1);
  assert.equal(storage.name,"Desk");
  assert.equal(p.settings.api,"https://old.example");
  assert.equal(p.settings.apiToken,"old-token");
  assert.equal(p.settings.vault,"OldVault");
  assert.equal(p.settings.manualSyncEnabled,undefined);
  assert.equal(p.settings.syncEnabled,true);
  assert.equal(p.wsSettingChange,false);
  assert.equal(holdStore.get("fns-local-setup-hold"),undefined);
  assert.equal(storage.meta.get("apiToken"),"old-enc");
  assert.equal(storage.meta.get("apiUrl"),"https://old.example");
  assert.equal(storage.meta.get("vault"),"OldVault");
  assert.equal(storage.meta.has("conflictScopeTime"),false);
  assert.equal(unregistered,0);
  guide.close();
});
