import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");

const sourcePath = path.join(root, "src/lib/sync/vnext_protocol.ts");
const source = fs.readFileSync(sourcePath, "utf8");
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  fileName: sourcePath,
}).outputText;

export function loadVNextProtocol(clock = { setTimeout, clearTimeout }) {
  const mod = { exports: {} };
  vm.runInNewContext(
    js,
    {
      require: (id) => {
        throw new Error(`Unexpected require in vnext_protocol.ts: ${id}`);
      },
      module: mod,
      exports: mod.exports,
      console,
      crypto: globalThis.crypto,
      window: clock,
      setTimeout,
      clearTimeout,
      TextEncoder,
      TextDecoder,
      ArrayBuffer,
      Uint8Array,
      Uint32Array,
      DataView,
    },
    { filename: sourcePath }
  );
  return mod.exports;
}

export const vnextProtocol = loadVNextProtocol();
