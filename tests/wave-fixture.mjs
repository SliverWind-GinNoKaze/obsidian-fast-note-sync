// Load the same stateful guards for all sync operators in one test process.
// 让同一测试进程中的各同步算子共用实际的有状态守卫。
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { vnextProtocol } from "./vnext-protocol-loader.mjs";

const noop = () => {};
const dependencies = {
  obsidian: {
    Platform: { isLinux: true },
    TFolder: class {
      static [Symbol.hasInstance](entry) { return Array.isArray(entry?.children); }
    },
    normalizePath: path => path.replace(/\\/g, "/").replace(/[\u00a0\u202f]/g, " ")
      .normalize("NFC").replace(/\/+/g, "/").replace(/^\/|\/$/g, ""),
  },
  "../../i18n/lang": { $: key => key },
  "../helpers_obsidian_bypass": { dump: noop },
  "../utils/helpers": {
    dump: noop,
    hashContent(content) {
      let hash = 0;
      for (let i = 0; i < content.length; i++) hash = (31 * hash + content.charCodeAt(i)) | 0;
      return String(hash);
    },
  },
  "./sync_log_manager": { SyncLogManager: { getInstance: () => ({ addLog: noop }) } },
  "./vnext_protocol": vnextProtocol,
};

function load(name) {
  const file = new URL(`../src/lib/sync/${name}.ts`, import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: file.pathname,
  });
  const exports = {};
  runInNewContext(outputText, {
    exports,
    require(id) {
      if (!Object.hasOwn(dependencies, id)) throw new Error(`Unstubbed import ${id} in ${name}`);
      return dependencies[id];
    },
  }, { filename: file.pathname });
  return exports;
}

export const waveModules = {
  "./vnext_protocol": vnextProtocol,
  "./empty_note_probe": load("empty_note_probe"),
  "./remote_path_guard": load("remote_path_guard"),
  "./sync_diagnostics": load("sync_diagnostics"),
};
