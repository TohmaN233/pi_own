import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { createJiti } from "jiti";
import test from "node:test";
import ts from "typescript";

test("registration probe scopes incoming and shared candidates only during factory evaluation", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-own-registration-candidates-"));
  const previous = { agent: process.env.PI_CODING_AGENT_DIR, store: process.env.PI_MODE_PACK_STORE_PATH };
  process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
  process.env.PI_MODE_PACK_STORE_PATH = path.join(root, "store.json");
  mkdirSync(process.env.PI_CODING_AGENT_DIR);
  t.after(() => {
    for (const [key, value] of [["PI_CODING_AGENT_DIR", previous.agent], ["PI_MODE_PACK_STORE_PATH", previous.store]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    const local = path.relative(path.resolve(tmpdir()), path.resolve(root));
    assert.ok(local && !path.isAbsolute(local) && local !== ".." && !local.startsWith(`..${path.sep}`));
    rmSync(root, { recursive: true, force: true });
  });
  const registry = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./portable-mode-pack-registry.ts");
  const incoming = { packageContentHash: `sha256:${"a".repeat(64)}`, definition: { modePackId: "custom.incoming", tools: [] },
    resources: [{ kind: "extension", id: "incoming", source: { type: "bundled", path: "incoming.mjs" } }] };
  const shared = { packageContentHash: `sha256:${"b".repeat(64)}`, definition: { modePackId: "custom.shared", tools: [] },
    resources: [{ kind: "extension", id: "shared", source: { type: "bundled", path: "shared.mjs" } }] };
  assert.equal(registry.readPortableModePackageManifest(incoming.packageContentHash), null);
  const directory = registry.portableModePackageDirectory(incoming.packageContentHash);
  const manifests = new Map([incoming, shared].map((archive) => [path.join(registry.portableModePackageDirectory(archive.packageContentHash), "manifest.json"), JSON.stringify(archive)]));
  let output = "", evaluated = false;
  const dependencies = {
    "node:fs": { readFileSync(file) { assert.ok(manifests.has(file)); return manifests.get(file); } }, "node:path": path,
    "@earendil-works/pi-coding-agent": { createEventBus: () => ({}) },
    "../../../packages/mode-pack-host/src/portable-mode-package.ts": { parsePortableModePackage: (value) => value },
    "./portable-mode-package-install": { portablePackageRuntimeDirectory: () => root },
    "./portable-mode-pack-registry": registry,
    "./mode-public-registration": { qualifyModePublicRegistrations: () => [] },
    "./mode-extension-loader": { async loadModeExtensions(paths, _cwd, _bus, _runtime, archive, _scope, additional) {
      assert.strictEqual(registry.readPortableModePackageManifest(archive.packageContentHash), archive);
      assert.strictEqual(registry.readPortableModePackageManifest(additional[0].packageContentHash), additional[0]);
      assert.deepEqual(paths, [path.join(registry.portableModePackageDirectory(shared.packageContentHash), "shared.mjs")]);
      evaluated = true;
      return { extensions: [{ path: paths[0], tools: new Map(), commands: new Map(), flags: new Map(), shortcuts: new Map() }], errors: [] };
    } },
  };
  const source = ts.transpileModule(readFileSync(new URL("./portable-registration-probe.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const run = new Function("require", "exports", "process", `return (async()=>{${source}\n})();`);
  await run((name) => { assert.ok(name in dependencies, name); return dependencies[name]; }, {}, {
    argv: [process.execPath, "probe", directory, root, "probe.scope", JSON.stringify({ "extension:incoming": { packageContentHash: shared.packageContentHash, resourceId: "shared" } })],
    stdout: { write(value) { output += value; } },
  });
  assert.equal(evaluated, true);
  assert.match(output, /^PI_OWN_REGISTRATION_PROBE:/u);
  assert.equal(registry.readPortableModePackageManifest(incoming.packageContentHash), null);
  assert.equal(registry.readPortableModePackageManifest(shared.packageContentHash), null);
});
