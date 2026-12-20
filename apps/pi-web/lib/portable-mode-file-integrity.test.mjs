import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createJiti } from "jiti/static";
import { createPortableModeFileIntegrity } from "./portable-mode-file-integrity.mjs";

const hash = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const moduleUrl = new URL("./portable-mode-file-integrity.mjs", import.meta.url).href;
function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), "pi-own-file-integrity-"));
  const records = new Map();
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
    records.set(path, { path, bytes: Buffer.byteLength(source), contentHash: hash(source) });
  }
  const descriptor = { packageRoot: root, packageContentHash: `sha256:${"a".repeat(64)}` };
  const integrity = createPortableModeFileIntegrity(descriptor, (path) => records.get(path));
  t.after(() => {
    const local = relative(resolve(tmpdir()), resolve(root));
    assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
    rmSync(root, { recursive: true, force: true });
  });
  return { root, descriptor, records, integrity };
}

test("real ESM, CJS and JSON loads are checked on demand and unused bytes stay unread", async (t) => {
  const { root, integrity } = fixture(t, {
    "entry.mjs": 'import value from "./dep.cjs"; export { value }; export const late = (name) => import(new URL(name, import.meta.url));',
    "dep.cjs": 'module.exports = require("./value.json").value;',
    "value.json": '{"value":7}',
    "late.mjs": "export const value = 1;",
    "unused.mjs": "export const never = 1;",
  });
  writeFileSync(join(root, "unused.mjs"), "corrupt and unused");
  const hooks = integrity.install();
  t.after(() => hooks.deregister());
  const entry = await import(pathToFileURL(join(root, "entry.mjs")).href);
  assert.equal(entry.value, 7);
  assert.deepEqual(integrity.stats().files, ["dep.cjs", "entry.mjs", "value.json"]);
  writeFileSync(join(root, "late.mjs"), "export const value = 2;");
  await assert.rejects(entry.late("./late.mjs"), /tampered/u);
  writeFileSync(join(root, "late.mjs"), "export const value = 1;");
  assert.equal((await entry.late("./late.mjs?repaired")).value, 1);
  assert.equal(integrity.stats().cachedRecords, 4);
  assert.throws(() => integrity.verifyFile(join(root, "unused.mjs")), /tampered/u);
});

test("native Node addon bytes are checked before dlopen", { skip: process.platform !== "win32" }, (t) => {
  let native;
  try { native = createRequire(import.meta.url).resolve("@napi-rs/canvas-win32-x64-msvc"); }
  catch (error) {
    if (error.code !== "MODULE_NOT_FOUND") throw error;
    if (process.env.PI_OWN_REQUIRE_NATIVE_INTEGRITY_TEST === "1") {
      assert.fail("Prepare Pi Web's pinned @napi-rs/canvas Windows dependency before mandatory native integrity verification");
    }
    return t.skip("Pi Web's optional @napi-rs/canvas Windows dependency is absent; set PI_OWN_REQUIRE_NATIVE_INTEGRITY_TEST=1 to require it");
  }
  assert.ok(existsSync(native), "The resolved pinned native addon must be present");
  const { root, descriptor } = fixture(t, {});
  const target = join(root, "native.node");
  copyFileSync(native, target);
  const bytes = readFileSync(target);
  const record = { path: "native.node", bytes: bytes.length, contentHash: hash(bytes) };
  const code = `import {createRequire} from 'node:module'; import {createPortableModeFileIntegrity} from ${JSON.stringify(moduleUrl)};
    const guard=createPortableModeFileIntegrity(${JSON.stringify(descriptor)},()=>(${JSON.stringify(record)}));
    const hooks=guard.install();try { const addon=createRequire(${JSON.stringify(pathToFileURL(join(root, "test.cjs")).href)})('./native.node'); console.log(JSON.stringify({exports:Object.keys(addon).length,stats:guard.stats()})); }
    catch(error){console.error(error.message);process.exitCode=1;}finally{hooks.deregister();}`;
  const valid = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", windowsHide: true });
  assert.equal(valid.status, 0, valid.stderr);
  assert.ok(JSON.parse(valid.stdout).exports > 0);
  bytes[0] ^= 1;
  writeFileSync(target, bytes);
  const modified = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", windowsHide: true });
  assert.equal(modified.status, 1);
  assert.match(modified.stderr, /tampered/u);
});

test("resolvers reject a package junction escaping its declared root", async (t) => {
  const { root, descriptor, records } = fixture(t, {
    "entry.mjs": 'export const load = () => import("./escape/dependency.mjs");',
    "outside/dependency.mjs": "export const value = 1;",
  });
  const packageRoot = join(root, "package");
  mkdirSync(packageRoot);
  copyFileSync(join(root, "entry.mjs"), join(packageRoot, "entry.mjs"));
  symlinkSync(join(root, "outside"), join(packageRoot, "escape"), process.platform === "win32" ? "junction" : "dir");
  records.set("escape/dependency.mjs", { ...records.get("outside/dependency.mjs"), path: "escape/dependency.mjs" });
  const integrity = createPortableModeFileIntegrity({ ...descriptor, packageRoot }, (path) => records.get(path));
  const hooks = integrity.install();
  t.after(() => hooks.deregister());
  const entry = await import(pathToFileURL(join(packageRoot, "entry.mjs")).href);
  await assert.rejects(entry.load(), /outside its package/u);
});

test("two mode hooks coexist, reuse verified source bytes and deregister independently", async (t) => {
  const source = "export const value = 1;";
  const first = fixture(t, { "entry.mjs": source });
  const second = fixture(t, { "entry.mjs": source, "later.mjs": source });
  const firstHooks = first.integrity.install();
  const secondHooks = second.integrity.install();
  t.after(() => { firstHooks.deregister(); secondHooks.deregister(); });
  const [a, b] = await Promise.all([import(pathToFileURL(join(first.root, "entry.mjs")).href), import(pathToFileURL(join(second.root, "entry.mjs")).href)]);
  assert.equal(a.value, 1);
  assert.equal(b.value, 1);
  const before = first.integrity.stats();
  first.integrity.verifyCompiledSource(join(first.root, "entry.mjs"), source);
  assert.equal(first.integrity.stats().hashOperations, before.hashOperations);
  assert.equal(first.integrity.stats().sourceReuses, before.sourceReuses + 1);
  assert.strictEqual(await import(pathToFileURL(join(first.root, "entry.mjs")).href), a);
  firstHooks.deregister();
  writeFileSync(join(second.root, "later.mjs"), "export const value = 2;");
  await assert.rejects(import(pathToFileURL(join(second.root, "later.mjs")).href), /tampered/u);
});

test("external modules require current Host authorization and exact returned source hashes", async (t) => {
  const owner = fixture(t, { "entry.mjs": "export const load = (url) => import(url);" });
  const external = fixture(t, { "plugin.mjs": "export const value = 1;", "denied.mjs": "export const value = 2;" });
  let enabled = true;
  const requests = [];
  const integrity = createPortableModeFileIntegrity(owner.descriptor, (path) => owner.records.get(path), {
    authorizeExternal(request) {
      requests.push(request);
      return enabled && request.targetPath === join(external.root, "plugin.mjs") ? external.records.get("plugin.mjs") : null;
    },
  });
  const hooks = integrity.install();
  t.after(() => hooks.deregister());
  const ownerModule = await import(pathToFileURL(join(owner.root, "entry.mjs")).href);
  const target = pathToFileURL(join(external.root, "plugin.mjs")).href;
  assert.equal((await ownerModule.load(target)).value, 1);
  await assert.rejects(ownerModule.load(pathToFileURL(join(external.root, "denied.mjs")).href), /without Host authorization/u);
  enabled = false;
  await assert.rejects(ownerModule.load(target), /without Host authorization/u);
  enabled = true;
  writeFileSync(join(external.root, "plugin.mjs"), "export const value = 2;");
  await assert.rejects(ownerModule.load(`${target}?changed`), /tampered/u);
  assert.ok(requests.every((request) => request.packageContentHash === owner.descriptor.packageContentHash));
  assert.ok(requests.some((request) => request.parentPath === join(owner.root, "entry.mjs")));
});

test("Jiti compilation and its native JSON loads both retain integrity checks", async (t) => {
  const { root, integrity } = fixture(t, {
    "entry.mjs": 'import settings from "./settings.json"; import value from "./dep.cjs"; export const result = settings.value + value;',
    "settings.json": '{"value":1}',
    "dep.cjs": "module.exports = 2;",
  });
  const nativeTransform = createJiti(import.meta.url).options.transform;
  const hooks = integrity.install();
  t.after(() => hooks.deregister());
  const makeImporter = () => createJiti(import.meta.url, { tryNative: false, fsCache: false, moduleCache: false,
    transform(options) { integrity.verifyCompiledSource(options.filename, options.source); return nativeTransform(options); } });
  writeFileSync(join(root, "settings.json"), '{"value":9}');
  await assert.rejects(makeImporter().import(join(root, "entry.mjs")), /tampered/u);
  writeFileSync(join(root, "settings.json"), '{"value":1}');
  const entry = await makeImporter().import(join(root, "entry.mjs"));
  assert.equal(entry.result, 3);
});
