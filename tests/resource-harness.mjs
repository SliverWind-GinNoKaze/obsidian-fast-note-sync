import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
const source = fs.readFileSync(new URL("../src/lib/sync/resource_advice.ts", import.meta.url), "utf8");
const {outputText} = ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}});
export function resources(navigator = {}) {
  const exports = {};
  vm.runInNewContext(outputText,{exports,navigator,require:()=>({getLanguage:()=>"en"})});
  return exports;
}
