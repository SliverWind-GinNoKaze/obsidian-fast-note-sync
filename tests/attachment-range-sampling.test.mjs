import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

let fetchImpl;
const source = fs.readFileSync(new URL("../src/lib/utils/helpers.ts", import.meta.url), "utf8");
const exports = {};
vm.runInNewContext(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText, {
  exports, AbortController, activeDocument: undefined, crypto: { getRandomValues: a => a },
  window: { setTimeout, clearTimeout },
  require: id => id.endsWith("helpers_obsidian_bypass")
    ? { nativeFetch: (...args) => fetchImpl(...args), dump() {} }
    : id === "obsidian" ? { Platform: {}, normalizePath: p => p } : {},
});

const MiB = 1024 * 1024;
async function sample(size, mode, expectedRequests, expectedFallbacks) {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 997) bytes[i] = i % 251;
  const expected = await exports.hashArrayBuffer(bytes.buffer);
  let requests = 0, fallbacks = 0;
  const adapter = {
    stat: async () => ({ size }),
    getResourcePath: p => p,
    readBinary: async () => { fallbacks++; return bytes.buffer; },
  };
  fetchImpl = async (_, { headers }) => {
    requests++;
    if (mode === "range" || (mode === "mixed" && requests === 1)) {
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(headers.Range).map(Number);
      return new Response(bytes.subarray(start, end + 1), {
        status: 206, headers: { "Content-Range": "bytes " + start + "-" + end + "/" + size },
      });
    }
    let cursor = 0;
    const limit = mode === "short" ? size - 1 : size;
    return {
      status: 200,
      arrayBuffer: () => assert.fail("must not buffer a full 200 reply"),
      body: mode === "noBody" ? null : new ReadableStream({
        pull(controller) {
          if (cursor >= limit) return controller.close();
          const end = Math.min(limit, cursor + 391237);
          controller.enqueue(bytes.subarray(cursor, end));
          cursor = end;
        },
      }),
    };
  };
  const result = await exports.hashFileWithSize({ vault: { adapter } }, "sample.bin");
  assert.equal(result.hash, expected, mode);
  assert.equal(result.size, size);
  assert.equal(requests, expectedRequests, mode);
  assert.equal(fallbacks, expectedFallbacks, mode);
}

await sample(11 * MiB + 7, "overlapping", 1, 0);
await sample(19 * MiB + 3, "gaps", 1, 0);
await sample(11 * MiB + 7, "mixed", 2, 0);
await sample(11 * MiB + 7, "range", 3, 0);
await sample(11 * MiB + 7, "short", 1, 1);
await sample(11 * MiB + 7, "noBody", 1, 1);
console.log("PASS: streamed and partial reads match wire samples, with adapter fallback");
