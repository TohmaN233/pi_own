import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { createRequire } from "node:module";
import { Script } from "node:vm";
import test from "node:test";
import ts from "typescript";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const bundle = await jiti.import("@/lib/portable-mode-bundle.ts");
const { createStoredPortableModePackage } = await jiti.import("../../../../../../packages/mode-pack-host/src/portable-mode-package.ts");
const require = createRequire(import.meta.url);
const code = ts.transpileModule(readFileSync(new URL("./route.ts", import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;

function harness(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-own-bundle-route-"));
  t.after(() => {
    const target = realpathSync(root), local = relative(realpathSync(tmpdir()), target);
    assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
    rmSync(target, { recursive: true, force: true });
  });
  const imported = [];
  const errors = [];
  const dependencies = {
    "next/server": { NextResponse: { json: (body, init) => Response.json(body, init) } },
    "@/lib/rpc-manager": { getGenericModePackStatus: async () => ({ runtime: { cwd: root } }) },
    "@/lib/portable-mode-pack-service": { importPortableModePackageFiles: async (archive, destination) => { imported.push({ archive, destination }); assert.ok(existsSync(join(destination, archive.files[0].path))); return archive.definition; } },
    "@/lib/portable-mode-bundle": bundle,
    "@/lib/portable-mode-pack-registry": { portableModeTemporaryDirectory: () => root },
    "@/lib/portable-mode-import-preflight": { PortableModeImportConflictError: class extends Error {} },
    "@/lib/request-security": { isApiRequestAllowed: () => true },
    "@/lib/session-reader": {},
  };
  const exports = {};
  new Script(code).runInNewContext({ exports, require(name) { return name.startsWith("node:") ? require(name) : dependencies[name]; }, Request, Response, URL, Buffer, process, console: { error: (...args) => errors.push(args), warn: (...args) => errors.push(args) } });
  return { root, imported, errors, post(body, headers = {}) { return exports.POST(new Request("http://host/api/mode-packs/portable?sessionId=owner", { method: "POST", body, duplex: "half", headers: { "content-type": "application/vnd.pi-own.mode-pack+tar", ...headers } })); } };
}

test("portable route uses the shared reader for real TAR bytes without trusting Content-Length", async (t) => {
  const h = harness(t);
  const bytes = Buffer.from("hello");
  const archive = createStoredPortableModePackage({ definition: { version: 1, modePackId: "custom.route-bundle", revision: 1, title: "Bundle", description: "Bundle", category: "general", role: "general", runtimeMode: "general", provider: null, model: null, thinkingLevel: "medium", externalKnowledgePolicy: "allow", courseRequired: false, tools: [], components: [], systemPrompt: "Test", instructions: [] }, resources: [], frontend: null, projectCapabilities: [], targetPlatform: { os: process.platform, arch: process.arch }, externalDependencies: [], files: [{ path: "assets/hello.txt", contentHash: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, bytes: bytes.length }] });
  const file = join(h.root, "small.tar");
  await bundle.writePortableModeBundle(archive, new Map([[archive.files[0].path, { bytes }]]), file);
  const response = await h.post(readFileSync(file), { "content-length": "1" });
  assert.equal(response.status, 201, await response.clone().text());
  assert.equal(h.imported.length, 1);
  assert.equal(h.imported[0].archive.packageContentHash, archive.packageContentHash);
  assert.equal(existsSync(h.imported[0].destination), false);
  const refused = await h.post(Buffer.alloc(0), { "content-length": String(bundle.MAX_PORTABLE_MODE_BUNDLE_TRANSFER_BYTES + 1) });
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /transfer bytes/u);
  assert.equal(h.imported.length, 1);
  assert.deepEqual(readdirSync(h.root), ["small.tar"]);
});

test("portable route propagates body stream failures and cleans its private stage", async (t) => {
  const h = harness(t);
  const input = new ReadableStream({ pull(controller) { controller.error(new Error("upload disconnected")); } });
  const response = await h.post(input);
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /upload disconnected/u);
  assert.equal(h.imported.length, 0);
  assert.deepEqual(readdirSync(h.root), []);
  assert.ok(h.errors.length);
});
