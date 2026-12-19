import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {spawnSync} from "node:child_process";
import {runInNewContext} from "node:vm";
import ts from "typescript";

const code = ts.transpileModule(readFileSync(new URL("../src/views/sync-guide.ts", import.meta.url),"utf8"),{
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
}).outputText;
function harness(requestUrl, fetch) {
  const controls = [], buttons = new Map(), saves = [], exports = {};
  class Element {
    isConnected = true;
    createEl(){return new Element();}
    createDiv(){return Object.assign(new Element(),{empty(){}});}
    empty(){controls.length=0; buttons.clear();}
    setText(){}
    setAttribute(){}
  }
  class Modal {
    contentEl = new Element();
    setTitle(){}
    open(){this.onOpen();}
    close(){this.onClose();this.contentEl.isConnected=false;}
  }
  class Setting {
    inputEl = {};
    setName(){return this;}
    setDesc(){return this;}
    setCta(){return this;}
    setButtonText(text){buttons.set(text,this);return this;}
    setPlaceholder(){return this;}
    setValue(value){this.value=value;return this;}
    onClick(fn){this.click=fn;return this;}
    onChange(fn){this.change=fn;return this;}
    addButton(fn){fn(new Setting());return this;}
    addText(fn){const c=new Setting();controls.push(c);fn(c);return this;}
    addToggle(fn){return this.addText(fn);}
    setDisabled(){return this;}
  }
  const plugin = {
    app:{vault:{configDir:".custom",getName:()=>"Private"}},
    settings:{api:"",apiToken:"",syncExcludeFolders:"[]"},
    saveAndReloadServices:async key=>saves.push(key),settingTab:{refresh(){}}
  };
  const stub={Modal,Setting,Notice:class{},getLanguage:()=>"en",requestUrl,parseRules:JSON.parse,stringifyRules:JSON.stringify};
  runInNewContext(code,{exports,require:()=>stub,URL,AbortController,fetch,
    window:{setTimeout,clearTimeout,setInterval:()=>1,clearInterval(){}}});
  const click = key=>buttons.get(key).click();
  function setup() {
    const m = new exports.SyncGuide(plugin);
    m.open();
    click("Connect to my server");
    ["https://sync.example","private-token","Private",true].forEach((v,i)=>controls[i].change(v));
    return m;
  }
  return {plugin,click,setup,controls,saves,...exports};
}

test("new vault connects only after health check, on manual sync",async()=>{
  const h=harness(async options=>{
    assert.equal(options.url,"https://sync.example/api/health");
    assert.ok(!JSON.stringify(options).includes("private-token"));
    return {status:200,json:{data:{status:"healthy"}}};
  });
  const m=h.setup();
  await h.click("Check server and save");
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
    const save=h.click("Check server and save");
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
  assert.ok(!paths.some(p=>/hotkeys|appearance|app\.json/.test(p)));
  assert.throws(()=>h.endpoint("http://sync.example",true));
  assert.throws(()=>h.endpoint("https://token@ai.example"));
  assert.equal(h.endpoint("http://127.0.0.1:9000/",true),"http://127.0.0.1:9000");
  assert.equal(spawnSync("bash",["-n"],{input:h.setupScript}).status,0);
});
test("AI is opt-in and cannot supply arbitrary paths, preview does not persist settings",async()=>{
  let requests=0, ids=["*.md"];
  const h=harness(null,async (url,opts)=>{
    requests++;
    assert.equal(url,"https://ai.example/v1/chat/completions");
    assert.equal(opts.redirect,"error");
    assert.equal(opts.credentials,"omit");
    assert.ok(!/Private|private-token|\.custom|secret\.md/.test(JSON.stringify(opts)));
    return {ok:true,json:async()=>({choices:[{message:{content:JSON.stringify(ids)}}]})};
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
});
