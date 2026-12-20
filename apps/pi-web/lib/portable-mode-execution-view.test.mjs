import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import ts from "typescript";

const source = ts.transpileModule(readFileSync(new URL("./portable-mode-execution-view.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "pi-own-execution-view-"));
  const hash = `sha256:${"b".repeat(64)}`;
  let authorized = true;
  const exports = {};
  new Function("require", "exports", source)((name) => {
    if (name === "./portable-mode-pack-registry") return {
      readPortableModePackageManifest(value) { return authorized && value === hash ? { packageContentHash: hash } : null; },
      portableModePackageDirectory(value) { assert.equal(value, hash); return root; },
    };
    return { "node:fs": fs, "node:path": path, "node:os": { tmpdir } }[name];
  }, exports);
  t.after(() => {
    const local = path.relative(path.resolve(tmpdir()), path.resolve(root));
    assert.ok(local && !path.isAbsolute(local) && local !== ".." && !local.startsWith(`..${path.sep}`));
    rmSync(root, { recursive: true, force: true });
  });
  return { root, hash, create: exports.createPortableModeExecutionView, revoke() { authorized = false; } };
}

test("execution views bind registered hash/root, remain exclusive, and close without deleting package files", (t) => {
  const f = fixture(t);
  writeFileSync(path.join(f.root, "kept.txt"), "package contents");
  assert.throws(() => f.create(`sha256:${"c".repeat(64)}`), /unregistered/u);
  const first = f.create(f.hash), second = f.create(f.hash);
  assert.ok(Object.isFrozen(first));
  assert.equal(first.physicalPackageRoot, realpathSync(f.root));
  assert.equal(realpathSync(first.packageRoot), realpathSync(f.root));
  assert.equal(first.preserveSymlinks, process.platform === "win32");
  if (process.platform === "win32") assert.notEqual(first.packageRoot, second.packageRoot);
  first.assertCurrent(); second.assertCurrent();
  f.revoke();
  assert.throws(() => first.assertCurrent(), /authority changed/u);
  first.close(); first.close(); second.close();
  assert.throws(() => first.assertCurrent(), /closed/u);
  assert.equal(readFileSync(path.join(f.root, "kept.txt"), "utf8"), "package contents");
  if (process.platform === "win32") assert.equal(existsSync(path.dirname(first.packageRoot)), false);
});

test("Windows cleanup rejects replaced links and unknown contents, with no recursive removal", { skip: process.platform !== "win32" }, (t) => {
  const f = fixture(t), view = f.create(f.hash);
  const other = path.join(f.root, "other"); mkdirSync(other);
  const savedLink = path.join(path.dirname(view.packageRoot), "saved");
  renameSync(view.packageRoot, savedLink); symlinkSync(other, view.packageRoot, "junction");
  assert.throws(() => view.assertCurrent(), /junction changed/u);
  assert.throws(() => view.close(), /junction changed/u);
  assert.ok(lstatSync(view.packageRoot).isSymbolicLink());
  unlinkSync(view.packageRoot); renameSync(savedLink, view.packageRoot);
  view.assertCurrent();
  const stray = path.join(path.dirname(view.packageRoot), "unknown.txt");
  writeFileSync(stray, "preserve this unknown file");
  assert.throws(() => view.close(), /ENOTEMPTY/u);
  assert.equal(readFileSync(stray, "utf8"), "preserve this unknown file");
  assert.equal(existsSync(f.root), true);
  unlinkSync(stray); view.close();
});

test("Windows short package scope resolves imports beyond MAX_PATH when preserve-symlinks is enabled", { skip: process.platform !== "win32" }, (t) => {
  const f = fixture(t), view = f.create(f.hash);
  try {
    const suffix = path.join("node_modules", "scope-package");
    const fill = 260 - path.join(f.root, suffix, "package.json").length - 1;
    assert.ok(fill > 0 && fill < 240);
    const scope = path.join(f.root, "x".repeat(fill), suffix);
    mkdirSync(scope, { recursive: true });
    writeFileSync(path.join(scope, "package.json"), JSON.stringify({ type: "module", imports: { "#leaf": "./leaf.mjs" } }));
    writeFileSync(path.join(scope, "leaf.mjs"), "export default 42;");
    writeFileSync(path.join(scope, "index.mjs"), "import value from '#leaf';export default value;");
    assert.equal(path.join(scope, "package.json").length, 260);
    // Put the scope behind a second package-root view, rather than shortening only the entry file.
    const shortScope = path.join(view.packageRoot, path.relative(f.root, scope));
    const script = "import {pathToFileURL} from 'node:url';console.log((await import(pathToFileURL(process.argv[1]).href)).default)";
    const options = { encoding: "utf8", windowsHide: true, env: { ...process.env, NODE_OPTIONS: "" } };
    const long = spawnSync(process.execPath, ["--input-type=module", "-e", script, path.join(scope, "index.mjs")], options);
    assert.notEqual(long.status, 0); assert.match(long.stderr, /ERR_PACKAGE_IMPORT_NOT_DEFINED/u);
    const ordinary = spawnSync(process.execPath, ["--input-type=module", "-e", script, path.join(shortScope, "index.mjs")], options);
    assert.notEqual(ordinary.status, 0); assert.match(ordinary.stderr, /ERR_PACKAGE_IMPORT_NOT_DEFINED/u);
    const namespace = spawnSync(process.execPath, ["--input-type=module", "-e", "await import(process.argv[1])", path.toNamespacedPath(path.join(scope, "index.mjs"))], options);
    assert.notEqual(namespace.status, 0); assert.match(namespace.stderr, /ERR_INVALID_MODULE_SPECIFIER/u);
    const short = spawnSync(process.execPath, ["--preserve-symlinks", "--input-type=module", "-e", script, path.join(shortScope, "index.mjs")], options);
    assert.equal(short.status, 0, short.stderr); assert.equal(short.stdout.trim(), "42");
    const shortPhysicalScope = path.join(f.root, "short-copy");
    cpSync(scope, shortPhysicalScope, { recursive: true, errorOnExist: true, force: false });
    for (const name of ["package.json", "index.mjs", "leaf.mjs"]) assert.deepEqual(readFileSync(path.join(shortPhysicalScope, name)), readFileSync(path.join(scope, name)));
    const physical = spawnSync(process.execPath, ["--input-type=module", "-e", script, path.join(shortPhysicalScope, "index.mjs")], options);
    assert.equal(physical.status, 0, physical.stderr); assert.equal(physical.stdout.trim(), "42");
  } finally { view.close(); }
});

test("process exit synchronously removes only its junction and empty private directory", { skip: process.platform !== "win32" }, (t) => {
  const f = fixture(t);
  writeFileSync(path.join(f.root, "kept.txt"), "keep");
  const childSource = `const fs=require('node:fs'),exports={};
    new Function('require','exports',${JSON.stringify(source)})(name=>name==='./portable-mode-pack-registry'?{
      readPortableModePackageManifest:()=>({packageContentHash:${JSON.stringify(f.hash)}}),
      portableModePackageDirectory:()=>${JSON.stringify(f.root)}
    }:require(name),exports);
    const view=exports.createPortableModeExecutionView(${JSON.stringify(f.hash)});
    console.log(JSON.stringify({root:view.packageRoot}));`;
  const result = spawnSync(process.execPath, ["-e", childSource], { encoding: "utf8", windowsHide: true, env: { ...process.env, NODE_OPTIONS: "" } });
  assert.equal(result.status, 0, result.stderr);
  const view = JSON.parse(result.stdout);
  assert.equal(existsSync(path.dirname(view.root)), false);
  assert.equal(readFileSync(path.join(f.root, "kept.txt"), "utf8"), "keep");
});
