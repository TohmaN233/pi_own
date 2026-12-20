import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import test from "node:test";
import ts from "typescript";

function statusRoute(archive, diagnostic = null) {
  const exports = {};
  const code = ts.transpileModule(readFileSync(new URL("./route.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const snapshot = { profileId: "game", resourceSnapshotId: "snapshot-1" };
  const modules = {
    "@/lib/startup-config": { getStartupConfig: () => ({ capabilities: { learningHarness: false } }) },
    "next/server": { NextResponse: { json: (body, init) => Response.json(body, init) } },
    "@/lib/harness-server": {},
    "@/lib/rpc-manager": { getGenericModePackStatus: async () => ({
      runtime: { binding: { snapshot }, cwd: "workspace", live: true, busy: false, verified: true, activeTools: [], expectedTools: [], diagnostic, packageContentHash: "package" },
      packs: [], resources: [], diagnostics: [],
    }) },
    "@/lib/portable-mode-pack-registry": { activePortableModePackageManifestForSnapshot: () => archive },
    "../../../../../../packages/mode-pack-host/src/index.ts": { portableModuleFrontendEntry: () => "frontend/index.html" },
  };
  new Script(code).runInNewContext({ exports, require: (id) => { assert.ok(id in modules, id); return modules[id]; }, URL, Response, Error });
  return exports.GET;
}

test("status returns isolated launch only when declared by the active package", async () => {
  const request = new Request("http://localhost/api/mode-packs/status?sessionId=session-1");
  const runtimeAssets = [{ kind: "harness", id: "game" }];
  const isolated = await (await statusRoute({ frontend: { presentation: "workspace", launch: "isolated-origin" }, runtimeAssets })(request)).json();
  assert.deepEqual(isolated.frontend, { entry: "frontend/index.html", presentation: "workspace", launch: "isolated-origin" });
  assert.equal(isolated.runtimeId, "game");
  const legacy = await (await statusRoute({ frontend: {}, runtimeAssets })(request)).json();
  assert.deepEqual(legacy.frontend, { entry: "frontend/index.html", presentation: "panel" });
  const disabled = await (await statusRoute({ frontend: { launch: "isolated-origin" }, runtimeAssets }, "MODE_DISABLED_AT_STARTUP")(request)).json();
  assert.equal(disabled.frontend, null);
});
