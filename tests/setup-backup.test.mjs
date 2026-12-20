import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,mkdir,writeFile,readFile,readdir,rm,symlink} from "node:fs/promises";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createRequire} from "node:module";
import {runInNewContext} from "node:vm";
import ts from "typescript";

const code = ts.transpileModule(readFileSync(new URL("../src/lib/utils/setup_backup.ts",import.meta.url),"utf8"),{
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
}).outputText;
const nodeRequire = createRequire(import.meta.url);
const exports={};
runInNewContext(code,{exports,require:spec => spec === "obsidian" ? { Platform: { isDesktop: true } } : nodeRequire(spec)});
const {backupVault}=exports;

async function fixture(t){
  const folder=await mkdtemp(join(tmpdir(),"guide-backup-"));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const vault=join(folder,"本机 vault");
  await mkdir(join(vault,".custom"),{recursive:true});
  await writeFile(join(vault,".custom","settings.json"),"{}");
  await writeFile(join(vault,"test.md"),"original");
  return {folder,vault};
}
test("setup backup includes hidden directories and never overwrites a sibling",async t=>{
  const {folder,vault}=await fixture(t);
  const first=await backupVault(vault,()=>true);
  assert.equal(first,"本机 vault_backup");
  await writeFile(join(vault,"test.md"),"edited");
  const second=await backupVault(vault,()=>true);
  assert.notEqual(first,second);
  assert.equal(await readFile(join(folder,first,"test.md"),"utf8"),"original");
  assert.equal(await readFile(join(folder,second,"test.md"),"utf8"),"edited");
  assert.equal(await readFile(join(folder,second,".custom","settings.json"),"utf8"),"{}");
});
test("cancelled and linked backups fail without modifying previous copies",async t=>{
  const {folder,vault}=await fixture(t);
  await backupVault(vault,()=>true);
  const before=await readdir(folder);
  let n=0;
  await assert.rejects(backupVault(vault,()=>++n<4));
  assert.deepEqual(await readdir(folder),before);
  await symlink(folder,join(vault,"loop"),"junction");
  await assert.rejects(backupVault(vault,()=>true));
  assert.deepEqual(await readdir(folder),before);
});
