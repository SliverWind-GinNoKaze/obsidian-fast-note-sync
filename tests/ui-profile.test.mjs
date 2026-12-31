import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import vm from "node:vm";

const mod = {exports:{}};
const source = buildSync({entryPoints:["src/lib/settings/ui_profile.ts"], bundle:true, write:false,
  format:"cjs", external:["obsidian","../../i18n/lang"]}).outputFiles[0].text;
vm.runInNewContext(source,{module:mod,require:()=>({})});
const {UiProfile,encodeUi,decodeUi}=mod.exports;
const defaults = () => ({
  isShowNotice:true,showShareIcon:true,showUpgradeBadge:false,dashboardOnStartup:false,
  floatingStatus:true,floatingShowMetrics:true,floatingShowStats:true,floatingShowSummary:true,
  floatingShowCumulative:true,showSyncIndicator:false,desktopStatusIconPosition:"hidden",
  mobileStatusDotPosition:"menu-bar", mobileToastTop:110,showConcurrencyIndicator:true,
  statusBarIcons:{syncStatus:true,history:true,share:true,log:true,recycleBin:true,conflict:true,concurrency:true},
  floatingButtons:{sync:true,modes:true,pauseResume:true,test:true,conflicts:true,settings:true,log:true,failures:true},
  apiToken:"private", api:"private", syncEnabled:true, floatingAction:"sync",
});
function device() {
  const settings=defaults(), ui=new UiProfile();
  const disk={raw:null,writes:0,exists:async()=>disk.raw!==null,read:async()=>disk.raw,
    write:async(_,raw)=>{disk.raw=raw; disk.writes++}};
  const load=(initial=false)=>ui.load(disk,"profile",settings,initial);
  const save=value=>ui.save(disk,"profile",settings,()=>{},value);
  return {settings,ui,disk,load,save};
}
test("new device does not seed a profile, applies incoming settings, uploads edits and restores local on disable",async()=>{
  const a=device(), b=device();
  a.settings.mobileStatusDotPosition="bottom-left";
  await a.save(true);
  await b.load(true);
  await b.save();
  assert.equal(b.disk.writes,0);
  b.disk.raw=a.disk.raw;
  await b.load();
  assert.equal(b.settings.mobileStatusDotPosition,"bottom-left");
  await b.save();
  assert.equal(b.disk.writes,0);
  b.settings.statusBarIcons.log=false;
  await b.save();
  assert.equal(b.ui.localSettings.statusBarIcons.log,true);
  a.disk.raw=b.disk.raw;
  await a.load();
  assert.equal(a.settings.statusBarIcons.log,false);
  await a.save(false);
  assert.equal(a.settings.statusBarIcons.log,true);
  b.disk.raw=a.disk.raw;
  await b.load();
  assert.equal(b.settings.mobileStatusDotPosition,"menu-bar");
  assert.equal(b.ui.enabled,false);
});
test("restart loads an existing profile and stale writes cannot replace incoming configuration",async()=>{
  const a=device();
  a.disk.raw=encodeUi({...defaults(),mobileToastTop:50});
  await a.load(true);
  assert.equal(a.settings.mobileToastTop,50);
  a.settings.mobileToastTop=60;
  a.disk.raw=encodeUi({...defaults(),mobileToastTop:70});
  await assert.rejects(a.save());
  await a.load();
  assert.equal(a.settings.mobileToastTop,70);
  a.disk.raw=null;
  await a.load();
  assert.equal(a.settings.mobileToastTop,110);
});
test("clipboard excludes secrets and actions, ignores unexpected keys and rejects invalid data",()=>{
  const text=encodeUi(defaults());
  assert.doesNotMatch(text,/private|apiToken|syncEnabled|floatingAction/);
  const obj=JSON.parse(text);
  Object.assign(obj.profile,{apiToken:"evil",syncEnabled:false,floatingAction:"pushFull"});
  obj.profile.floatingButtons.api="evil";
  assert.equal(encodeUi(decodeUi(JSON.stringify(obj))),text);
  obj.profile.desktopStatusIconPosition="menu-bar";
  assert.throws(()=>decodeUi(JSON.stringify(obj)));
  assert.throws(()=>decodeUi("{}"));
});
