import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");
const sourcePath = path.join(root, "src", "lib", "api", "http_api_service.ts");
const source = fs.readFileSync(sourcePath, "utf8");

const transpiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
  fileName: sourcePath,
}).outputText;

const module = { exports: {} };
const requireStub = (id) => {
  switch (id) {
    case "obsidian":
      return { requestUrl: async () => { throw new Error("unexpected requestUrl"); } };
    case "../utils/helpers":
      return {
        hashContent: () => "hash",
        addRandomParam: (url) => url,
        showSyncNotice: () => undefined,
        dump: () => undefined,
        dumpError: () => undefined,
        nativeFetch: async () => { throw new Error("unexpected nativeFetch"); },
        isAllowedRedirect: () => true,
      };
    case "../utils/types":
      return { CLIENT_TYPE: "ObsidianPlugin" };
    case "../../i18n/lang":
      return { getLocale: () => "zh-cn" };
    default:
      throw new Error(`Unexpected require in http_api_service.ts: ${id}`);
  }
};

vm.runInNewContext(transpiled, {
  module,
  exports: module.exports,
  require: requireStub,
  URL,
  URLSearchParams,
  console,
  setTimeout,
  clearTimeout,
});

const { HttpApiService } = module.exports;

const createService = (responder) => {
  const svc = new HttpApiService({
    runApi: "https://example.com",
    settings: { api: "https://example.com", apiToken: "tok", vault: "V" },
  });
  svc.request = async (endpoint, options) => responder(endpoint, options);
  return svc;
};

// 1. checkAdminInfo reports upgradeViaWebGUIOnly when server includes it
{
  const svc = createService(() => ({
    status: 200,
    json: { code: 1, data: { isAdmin: true, upgradeViaWebGUIOnly: true } },
  }));
  const info = await svc.checkAdminInfo();
  assert.equal(info.isAdmin, true);
  assert.equal(info.upgradeViaWebGUIOnly, true);
  assert.equal(await svc.checkAdmin(), true);
}

// 2. checkAdminInfo stays backward-compatible with servers omitting upgradeViaWebGUIOnly
{
  const svc = createService(() => ({
    status: 200,
    json: { code: 1, data: { isAdmin: true } },
  }));
  const info = await svc.checkAdminInfo();
  assert.equal(info.isAdmin, true);
  assert.equal(info.upgradeViaWebGUIOnly, false);
}

// 3. adminUpgradeDetailed detects code 314 / WebGUI-only restriction and surfaces real message
{
  const svc = createService(() => ({
    status: 200,
    json: {
      code: 314,
      message: "client restricted",
      details: ["This action is restricted to webgui client only"],
    },
  }));
  const res = await svc.adminUpgradeDetailed("latest");
  assert.equal(res.ok, false);
  assert.equal(res.code, 314);
  assert.equal(res.webGuiOnly, true);
  assert.equal(res.message, "This action is restricted to webgui client only");
  assert.equal(await svc.adminUpgrade("latest"), false);
}

// 4. adminUpgradeDetailed surfaces real error details for non-WebGUI failures
{
  const svc = createService(() => ({
    status: 200,
    json: {
      code: 500,
      message: "failed",
      details: ["Upgrade is already in progress"],
    },
  }));
  const res = await svc.adminUpgradeDetailed("latest");
  assert.equal(res.ok, false);
  assert.equal(res.code, 500);
  assert.equal(res.webGuiOnly, false);
  assert.equal(res.message, "Upgrade is already in progress");
}

// 5. adminUpgradeDetailed succeeds on HTTP 200 + code 1
{
  const svc = createService(() => ({
    status: 200,
    json: { code: 1, message: "success" },
  }));
  const res = await svc.adminUpgradeDetailed("latest");
  assert.equal(res.ok, true);
}

console.log("admin-upgrade-result.test.mjs: all assertions passed");
