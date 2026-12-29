import {test} from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";
import fs from "node:fs";
import vm from "node:vm";

function fixture() {
    const timers = new Map();
    const exports = {};
    const source = fs.readFileSync("src/lib/ui/status_bar_manager.ts","utf8");
    const {outputText} = ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}});
    vm.runInNewContext(outputText, {exports,require: () => ({
        setIcon: (el,id) => el.icon=id, isStatusBarIconEnabled: s=>s.enabled,
        $: key=>key, getLocale: ()=>"en",
    }),window:{
        setTimeout(cb,ms){timers.set(cb,ms);return cb},
        clearTimeout(id){timers.delete(id)}
    }});
    function el(){
        const attrs=new Map(), classes=new Set();
        return {dataset:{},createSpan:el,createDiv:el,addEventListener(){},empty(){},remove(){},setText(){},setCssProps(){},
            addClass:key=>classes.add(key),removeClass:key=>classes.delete(key),hasClass:key=>classes.has(key),
            toggleClass:(key,on)=>on?classes.add(key):classes.delete(key),
            setAttribute:(k,v)=>attrs.set(k,v),getAttribute:k=>attrs.get(k),hasAttribute:k=>attrs.has(k),removeAttribute:k=>attrs.delete(k)};
    }
    const item=el(), settings={enabled:true};
    const bar=new exports.StatusBarManager({settings,addStatusBarItem:()=>item});
    bar.init();
    return {item,bar,settings,timers};
}

test("completion stays visible for five seconds, then restores the current connection",()=>{
    const {item,bar,timers,settings}=fixture();
    assert.equal(bar.connectionIcon.icon,"wifi-off");
    bar.setConnected(true);
    assert.equal(bar.connectionIcon.icon,"wifi-sync");
    bar.render(36,"","hash");
    assert.equal(bar.mobileVisual().icon,"ring");
    assert.equal(bar.mobileVisual().pct,36);
    bar.render(100,"","idle");
    bar.showCompleted();
    assert.equal(bar.mobileVisual().icon,"circle-check");
    assert.deepEqual([...timers.values()],[5000]);
    settings.enabled=false;
    bar.refreshVisibility();
    [...timers.keys()][0]();
    assert.equal(item.dataset.state,"connected");
    assert.equal(bar.mobileVisual().icon,"wifi-sync");
    assert.ok(item.hasClass("fns-hidden"));
    settings.enabled=true;
    bar.refreshVisibility();
    assert.ok(!item.hasClass("fns-hidden"));
});

test("progress, warning, failure, disconnect and unload supersede completion",()=>{
    const {bar,timers,item}=fixture();
    bar.setConnected(true);
    for(const [run,icon] of [
        [()=>bar.update("",1,4),"ring"],
        [()=>bar.update("ui.status.warning"),"triangle-alert"],
        [()=>bar.showFailed(),"circle-alert"],
        [()=>bar.setConnected(false),"wifi-off"]
    ]){
        bar.showCompleted();
        assert.equal(timers.size,1);
        run();
        assert.equal(timers.size,0);
        assert.equal(bar.mobileVisual().icon,icon);
    }
    bar.render(100,"","idle");
    assert.equal(item.dataset.state,"disconnected");
    bar.setConnected(true);
    bar.showCompleted();
    bar.unload();
    assert.equal(timers.size,0);
});

test("both mobile corners follow the same progress, warnings and connection state",()=>{
    const {bar}=fixture();
    const source=fs.readFileSync("src/lib/ui/menu_manager.ts","utf8");
    const exports={};
    vm.runInNewContext(ts.transpileModule(source,{compilerOptions:{
        module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022
    }}).outputText,{exports,require:()=>({Platform:{isMobile:true},setIcon:(el,id)=>el.icon=id})});
    const menu=Object.create(exports.MenuManager.prototype);
    const el={
        dataset:{},className:"",children:[],
        addClass(name){this.className+=" "+name},
        hasClass(name){return this.className.split(" ").includes(name)},
        empty(){this.children=[];this.icon=null},
        createSpan(name){this.children.push(name);return this},
        setCssProps(props){this.pct=props["--fns-ring-value"]},
        setAttribute(){},removeAttribute(){}
    };
    menu.getMainDocument=()=>({body:{querySelector:()=>el,querySelectorAll:()=>[el]}});
    menu.cleanupMobileHeaderIcons=()=>{};
    menu.statusBarManager=bar;
    menu.plugin={settings:{}};
    bar.plugin.menuManager=menu;
    for(const pos of ["top-left","top-right"]){
        menu.plugin.settings.mobileStatusDotPosition=pos;
        menu.updateMobileStatusDot(false);
        assert.ok(el.hasClass(pos==="top-left"?"pos-tl":"pos-tr"));
        assert.equal(el.icon,"wifi-off");
        bar.setConnected(true);
        assert.equal(el.icon,"wifi-sync");
        bar.update("",1,4);
        assert.ok(el.children.includes("fns-progress-ring"));
        assert.equal(el.pct,"25");
        bar.update("ui.status.warning");
        assert.equal(el.icon,"triangle-alert");
        bar.showFailed();
        assert.equal(el.icon,"circle-alert");
        bar.setConnected(false);
        assert.equal(el.icon,"wifi-off");
    }
});
