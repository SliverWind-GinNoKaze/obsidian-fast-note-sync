import assert from "node:assert/strict";
import { build } from "esbuild";

const { outputFiles } = await build({ entryPoints: ["src/lib/ui/log_rows.ts"], bundle: true, write: false, format: "esm" });
const { logRows } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const start = { id:"1", timestamp:1, vault:"A", path:"doc.json", clientName:"Debian Linux",
    type:"send", action:"FileUpload", status:"success", progress:100 };
const ack = { id:"2", timestamp:2, vault:"A", path:"doc.json", type:"receive", action:"FileUploadAck", status:"success" };
const raw = [ack, start];
assert.deepEqual(logRows(raw, false), [{...ack, id:"1", timestamp:1, clientName:"Debian Linux"}]);
assert.equal(logRows(raw,true), raw);
assert.equal(logRows([{...ack,vault:"B"},start],false).length,2);
assert.equal(logRows([{...ack,path:"other.json"},start],false).length,2);
assert.equal(logRows([{...ack,status:"error"},start],false)[0].status,"error");
assert.equal(logRows([ack,{...start,status:"error"}],false).length,2);
assert.deepEqual(logRows([{...ack,id:"4"},{...start,id:"3"},ack,start],false).map(r=>r.id),["3","1"]);
assert.equal(logRows([{...ack,action:"NoteModifyAck"},{...start,action:"NoteModify"}],false).length,1);
assert.equal(logRows([{...ack,action:"NoteModifyAck"},{...start,action:"NoteModify",type:"receive"}],false).length,2);
assert.equal(logRows([{...start,status:"pending",progress:45}],false)[0].progress,45);
console.log("Log row checks passed");

const {groupAutomatic, pinRealtimeGroup, REALTIME_ONLINE_GROUP_ID} = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const auto = {...start,automatic:true};
const error = {...auto,id:"err",status:"error"};
const manual = {...start,id:"manual",automatic:false};
const rows = groupAutomatic([auto,error,{...auto,id:"b"},manual,{...auto,id:"c"}]);
assert.deepEqual(rows.map(r=>r.entries?.length??r.id),[2,"err","manual",1]);
assert.equal(logRows([{...start,action:"SettingSyncModify"}],false).length,0);
assert.equal(logRows([{...error,action:"SettingSyncModify"}],false).length,1);

// pinRealtimeGroup merges online status into top automatic group, or prepends a pinned empty block
assert.deepEqual(pinRealtimeGroup(rows, false), rows);
const pinnedAuto = pinRealtimeGroup(rows, true);
assert.equal(pinnedAuto.length, rows.length);
assert.equal(pinnedAuto[0].realtimeOnline, true);
assert.equal(pinnedAuto[0].entries?.length, 2);
assert.equal(pinnedAuto[1].realtimeOnline, undefined);

const pinnedWhenManualTop = pinRealtimeGroup([manual], true);
assert.equal(pinnedWhenManualTop.length, 2);
assert.equal(pinnedWhenManualTop[0].id, REALTIME_ONLINE_GROUP_ID);
assert.equal(pinnedWhenManualTop[0].realtimeOnline, true);
assert.deepEqual(pinnedWhenManualTop[0].entries, []);
assert.equal(pinnedWhenManualTop[1].id, "manual");

const pinnedWhenEmpty = pinRealtimeGroup([], true);
assert.equal(pinnedWhenEmpty.length, 1);
assert.equal(pinnedWhenEmpty[0].id, REALTIME_ONLINE_GROUP_ID);
assert.equal(pinnedWhenEmpty[0].realtimeOnline, true);
assert.deepEqual(pinnedWhenEmpty[0].entries, []);
