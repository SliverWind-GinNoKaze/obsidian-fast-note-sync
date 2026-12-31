import {test} from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";
import fs from "node:fs";
import vm from "node:vm";

function fixture(translate) {
    const timers = new Map();
    const exports = {};
    const source = fs.readFileSync("src/lib/ui/status_bar_manager.ts","utf8");
    const {outputText} = ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}});
    vm.runInNewContext(outputText, {exports,require: () => ({
        createProgressRing: parent=>parent.createDiv(),
        setIcon: (el,id) => el.icon=id, isStatusBarIconEnabled: s=>s.enabled,
        $: translate ?? ((key)=>key), getLocale: ()=>"en",
    }),window:{
        setTimeout(cb,ms){timers.set(cb,ms);return cb},
        clearTimeout(id){timers.delete(id)}
    }});
    function el(cls=""){
        const attrs=new Map(), classes=new Set(typeof cls==="string"?cls.split(/\s+/).filter(Boolean):[]);
        const node={dataset:{},textContent:"",createSpan:el,createDiv:el,addEventListener(){},empty(){this.textContent=""},remove(){},
            setText(v){this.textContent=String(v??"")},setCssProps(){},
            addClass:key=>classes.add(key),removeClass:key=>classes.delete(key),hasClass:key=>classes.has(key),
            toggleClass:(key,on)=>on?classes.add(key):classes.delete(key),
            setAttribute:(k,v)=>attrs.set(k,v),getAttribute:k=>attrs.get(k),hasAttribute:k=>attrs.has(k),removeAttribute:k=>attrs.delete(k)};
        return node;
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

for (const isMobile of [true,false]) test(`${isMobile?"mobile":"desktop"} corners follow progress, warnings and connection state`,()=>{
    const {bar}=fixture();
    const source=fs.readFileSync("src/lib/ui/menu_manager.ts","utf8");
    const exports={};
    vm.runInNewContext(ts.transpileModule(source,{compilerOptions:{
        module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022
    }}).outputText,{exports,require:()=>({Platform:{isMobile},setIcon:(el,id)=>el.icon=id})});
    const menu=Object.create(exports.MenuManager.prototype);
    const el={
        dataset:{},className:"",children:[],
        addClass(name){this.className+=" "+name},
        hasClass(name){return this.className.split(" ").includes(name)},
        empty(){this.children=[];this.icon=null},
        createSpan(name){this.children.push(name);return this},
        setCssProps(props){this.pct=props["--fns-ring-value"]},
        setAttribute(){},removeAttribute(){},remove(){this.removed=true}
    };
    menu.getMainDocument=()=>({body:{createDiv:()=>el,querySelector:()=>el,querySelectorAll:()=>[el]}});
    menu.cleanupMobileHeaderIcons=()=>{};
    menu.statusBarManager=bar;
    menu.plugin={settings:{}};
    bar.plugin.menuManager=menu;
    if (!isMobile) {
        menu.plugin.settings.mobileStatusDotPosition="menu-bar";
        menu.updateDesktopStatusIcon();
        assert.equal(menu.floatingStatusEl,null);
    }
    const positions=["top-left","top-right"];
    if (!isMobile) positions.push("bottom-left","bottom-right");
    for(const pos of positions){
        if (isMobile) {
            menu.plugin.settings.mobileStatusDotPosition=pos;
            menu.updateMobileStatusDot(false);
            assert.ok(el.hasClass(pos==="top-left"?"pos-tl":"pos-tr"));
        } else {
            menu.plugin.settings.desktopStatusIconPosition=pos;
            menu.updateDesktopStatusIcon();
            assert.ok(el.hasClass("pos-"+pos));
        }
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
    if (!isMobile) {
        menu.plugin.settings.desktopStatusIconPosition="hidden";
        menu.updateDesktopStatusIcon();
        assert.ok(el.removed);
        assert.equal(menu.plugin.settings.mobileStatusDotPosition,"menu-bar");
    }
});

test("mobile menu-bar header uses SVG progress ring via addIcon on Obsidian >= 1.16 and keeps CSS ring on < 1.16",()=>{
    for(const api116 of [false,true]){
        const {bar}=fixture();
        const source=fs.readFileSync("src/lib/ui/menu_manager.ts","utf8");
        const exports={};
        const registeredIcons=new Map();
        vm.runInNewContext(ts.transpileModule(source,{compilerOptions:{
            module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022
        }}).outputText,{exports,require:()=>({
            Platform:{isMobile:true},
            requireApiVersion:(v)=>api116 && v==="1.16.0",
            addIcon:(id,svg)=>registeredIcons.set(id,svg),
            setIcon:(el,id)=>{el.icon=id;el.children.push("svg:"+id);},
            $:(k)=>k,
        })});
        const menu=Object.create(exports.MenuManager.prototype);
        const makeEl=(cls="")=>{
            const node={
                dataset:{},className:cls,children:[],
                addClass(name){this.className+=" "+name},
                hasClass(name){return this.className.split(/\s+/).includes(name)},
                toggleClass(){},
                empty(){this.children=[];this.icon=null},
                createSpan(name){this.children.push(name);return this},
                createDiv(name){const child=makeEl(name);this.children.push(name);return child},
                setCssProps(props){this.pct=props["--fns-ring-value"]},
                setAttribute(){},removeAttribute(){}
            };
            return node;
        };
        const headerBtn=makeEl("fns-status-action fns-ribbon-container");
        menu.getMainDocument=()=>({
            body:{querySelector:()=>null,querySelectorAll:()=>[]},
            querySelectorAll:(sel)=>sel===".fns-status-action"?[headerBtn]:[]
        });
        menu.statusBarManager=bar;
        menu.plugin={
            settings:{mobileStatusDotPosition:"menu-bar",showUpgradeBadge:false},
            versionManager:{hasNewVersion:()=>false},
        };
        bar.plugin.menuManager=menu;

        bar.setConnected(true);
        assert.equal(headerBtn.icon,"wifi-sync");
        assert.equal(headerBtn.children[0],"svg:wifi-sync");

        bar.update("",1,4);
        if(api116){
            assert.equal(headerBtn.icon,"fns-sync-ring-25");
            assert.equal(headerBtn.children[0],"svg:fns-sync-ring-25","firstChild must remain SVG for native chrome uie()");
            assert.ok(registeredIcons.has("fns-sync-ring-25"));
            assert.match(registeredIcons.get("fns-sync-ring-25"),/stroke-dasharray="/);
            assert.match(registeredIcons.get("fns-sync-ring-25"),/r="10\.5"/);
            bar.update("",1,2);
            assert.equal(headerBtn.icon,"fns-sync-ring-50");
            assert.equal(registeredIcons.size,2);
            // Re-updating within the same 5% bucket does not re-register or churn DOM
            const countBefore=registeredIcons.size;
            bar.render(51,"","upload");
            assert.equal(headerBtn.icon,"fns-sync-ring-50");
            assert.equal(registeredIcons.size,countBefore);
        } else {
            assert.equal(headerBtn.icon,null);
            assert.ok(headerBtn.children.includes("fns-progress-ring"));
            assert.equal(headerBtn.pct,"25");
        }

        bar.showCompleted();
        assert.equal(headerBtn.icon,"circle-check");
    }
});

test("status bar renders compact counts for warnings, failures, and both simultaneously",()=>{
    const t=(key,params)=>{
        if(key==="ui.status.completed_with_failures") return `Sync completed, ${params?.count} items failed`;
        if(key==="ui.status.completed_with_warnings") return `Sync completed with ${params?.count} warnings`;
        return key;
    };
    const {item,bar}=fixture(t);
    bar.setConnected(true);

    // Failures only: compact failure icon + count, verbose label hidden
    bar.update(t("ui.status.completed_with_failures",{count:"2"}),undefined,undefined,{failed:2,warned:0});
    assert.equal(item.dataset.state,"failed");
    assert.ok(!bar.statusBarCounts.hasClass("fns-hidden"));
    assert.ok(!bar.statusBarFailedBadge.hasClass("fns-hidden"));
    assert.equal(bar.statusBarFailedCount.textContent,"2");
    assert.ok(bar.statusBarWarnBadge.hasClass("fns-hidden"));
    assert.ok(bar.statusBarAlert.hasClass("fns-hidden"));
    assert.ok(bar.statusBarPct.hasClass("fns-hidden"));
    assert.equal(bar.statusBarPct.textContent,"");
    assert.match(item.getAttribute("title"),/2 items failed/);

    // Warnings only: compact warning icon + count
    bar.update(t("ui.status.completed_with_warnings",{count:"3"}),undefined,undefined,{failed:0,warned:3});
    assert.equal(item.dataset.state,"warning");
    assert.ok(!bar.statusBarCounts.hasClass("fns-hidden"));
    assert.ok(bar.statusBarFailedBadge.hasClass("fns-hidden"));
    assert.ok(!bar.statusBarWarnBadge.hasClass("fns-hidden"));
    assert.equal(bar.statusBarWarnCount.textContent,"3");
    assert.ok(bar.statusBarPct.hasClass("fns-hidden"));

    // Both failures and warnings simultaneously: both badges shown
    const combined=`${t("ui.status.completed_with_failures",{count:"2"})} · ${t("ui.status.completed_with_warnings",{count:"4"})}`;
    bar.update(combined,undefined,undefined,{failed:2,warned:4});
    assert.equal(item.dataset.state,"failed");
    assert.ok(!bar.statusBarCounts.hasClass("fns-hidden"));
    assert.ok(!bar.statusBarFailedBadge.hasClass("fns-hidden"));
    assert.equal(bar.statusBarFailedCount.textContent,"2");
    assert.ok(!bar.statusBarWarnBadge.hasClass("fns-hidden"));
    assert.equal(bar.statusBarWarnCount.textContent,"4");
    assert.ok(bar.statusBarPct.hasClass("fns-hidden"));
    assert.equal(item.getAttribute("aria-label"),combined);

    // String-only fallback without explicit counts also extracts compact badges
    bar.update(t("ui.status.completed_with_warnings",{count:"6"}));
    assert.equal(item.dataset.state,"warning");
    assert.ok(!bar.statusBarWarnBadge.hasClass("fns-hidden"));
    assert.equal(bar.statusBarWarnCount.textContent,"6");
    assert.ok(bar.statusBarFailedBadge.hasClass("fns-hidden"));
    assert.ok(bar.statusBarPct.hasClass("fns-hidden"));

    // Starting a new sync clears compact counts cleanly
    bar.render(20,"","upload");
    assert.ok(bar.statusBarCounts.hasClass("fns-hidden"));
    assert.ok(bar.statusBarFailedBadge.hasClass("fns-hidden"));
    assert.ok(bar.statusBarWarnBadge.hasClass("fns-hidden"));
});
