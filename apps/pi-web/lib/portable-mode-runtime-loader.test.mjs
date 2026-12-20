import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { Script } from "node:vm";
import test from "node:test";
import ts from "typescript";

const code = ts.transpileModule(readFileSync(new URL("./portable-mode-runtime-loader.ts", import.meta.url), "utf8").replaceAll("import.meta.url", JSON.stringify(import.meta.url)), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function harness(routeNames, handlers) {
  const manifest = { format: "pi-own-portable-runtime/v1", moduleId: "game", entry: "index.mjs", routes: routeNames, extensionEntries: {}, hostCapabilities: [], platformImports: [], files: [] };
  const files = [{ path: "runtime/runtime-manifest.json", bytes: 1, contentHash: "hash" }, { path: "runtime/index.mjs", bytes: 1, contentHash: "hash" }];
  const assets = ["harness", "route-validation"].map((kind) => ({ kind, id: "game", version: "1.0.0", entry: "runtime/index.mjs", files: files.map((file) => file.path) }));
  const archive = { definition: { modePackId: "game" }, packageContentHash: "package-1", moduleId: "game", resources: [], runtimeAssets: assets, files };
  const dependencies = {
    "./startup-mode-admission": { assertStartupModeSelection() {} },
    "node:path": path,
    "node:fs": { readFileSync() { return JSON.stringify(manifest); } },
    "jiti/static": { createJiti() { return { options: { transform: () => ({ code: "" }) }, async import() { return { routes: handlers, extensions: {} }; } }; } },
    "@earendil-works/pi-coding-agent": {},
    "@earendil-works/pi-ai": {},
    "./portable-mode-pack-registry": { portableModePackageDirectory: () => path.resolve("fixture-game"), readPortableModePackageManifest: () => archive,
      portableModePackageIntegrityDescriptor: () => ({}), lookupPortableModeIntegrityFile() {} },
    "./portable-mode-file-integrity.mjs": { createPortableModeFileIntegrity: () => ({
      readVerifiedFile: () => Buffer.from(JSON.stringify(manifest)), install: () => ({ deregister() {} }), verifySource() {}, stats: () => ({}),
    }) },
  };
  const exports = {};
  new Script(code).runInNewContext({ exports, require(name) { assert.ok(name in dependencies, name); return dependencies[name]; }, console, performance, process });
  return { load: (options) => exports.loadPortableModeRuntime(archive, options),
    validateImport: () => exports.validatePortableRuntimeManifestAtImport(archive), manifest, archive };
}

test("verified runtime routes admit PUT/PATCH/DELETE-only handlers", async () => {
  for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
    const handler = () => new Response(null);
    const runtime = await harness(["gateway/*"], { "gateway/*": { [method]: handler } }).load();
    assert.equal(runtime.routes["gateway/*"][method], handler);
  }
});

test("runtime manifests reject unsupported handlers and malformed wildcard declarations", async () => {
  await assert.rejects(harness(["gateway/*"], { "gateway/*": { HEAD: () => new Response(null) } }).load(), /no supported handler/u);
  for (const name of ["*", "gateway*", "gateway/*/suffix", "gateway/**", "gateway//x", "gateway/./x", "gateway/../x", "gateway/%2f", "gateway/%252f", "gateway\\x", "gateway:"]) {
    await assert.rejects(harness([name], { [name]: { GET: () => new Response(null) } }).load(), /Invalid portable runtime manifest/u, name);
  }
  await assert.rejects(harness(["gateway/*"], { "undeclared/*": { GET: () => new Response(null) } }).load(), /differ from its manifest/u);
});

test("concurrent loads retain their exact external authorization authority", async () => {
  const fixture = harness(["gateway/*"], { "gateway/*": { GET: () => new Response(null) } });
  const authorizeExternal = () => null;
  const [first, second] = await Promise.all([fixture.load({ authorizeExternal }), fixture.load({ authorizeExternal })]);
  assert.strictEqual(first, second);
  await assert.rejects(fixture.load({ authorizeExternal: () => null }), /external authorization changed/u);
});

test("full cross-manifest validation occurs at import, not in the runtime loader", async () => {
  const fixture = harness(["gateway/*"], { "gateway/*": { GET: () => new Response(null) } });
  fixture.manifest.files.push({ path: "unused.mjs", bytes: 1, contentHash: "wrong" });
  fixture.archive.files.push({ path: "runtime/unused.mjs", bytes: 1, contentHash: "expected" });
  assert.throws(() => fixture.validateImport(), /runtime file differs/u);
  fixture.archive.files.map = () => { throw new Error("runtime loader must not repeat full cross-manifest validation"); };
  await fixture.load();
});
