import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, openSync, promises as fsPromises, readFile, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { disposePortableNpmRuntimeIntegrity, isPortableNpmRuntimePath, portableNpmRuntimeIntegrityStats, validatePortableNpmRuntimeIndex, verifyPortableNpmRuntimeFile, verifyPortableNpmRuntimeSource } from "./portable-npm-runtime-integrity.mjs";
import { withPortableNpmInternalIO } from "./portable-npm-runtime-io.mjs";
import { createPortableNpmRuntimeNodeInvocation } from "./portable-npm-runtime-node-bootstrap.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const installer = await jiti.import("./portable-mode-package-install.ts");
const registry = await jiti.import("./portable-mode-pack-registry.ts");
const { packPortableOfflineRuntime } = await jiti.import("./portable-mode-offline-runtime.ts");
const { createPortableModePackage } = await jiti.import("../../../packages/mode-pack-host/src/portable-mode-package.ts");
const { storedPackage } = await jiti.import("../../../packages/mode-pack-host/test/portable-mode-package-fixture.mjs");
const installerUrl = new URL("./portable-mode-package-install.ts", import.meta.url).href;
const protectedJitiUrl = new URL("./portable-npm-runtime-jiti.mjs", import.meta.url).href;
const integrityUrl = new URL("./portable-npm-runtime-integrity.mjs", import.meta.url).href;
const jitiUrl = import.meta.resolve("jiti");
const dependencies = [{ package: "fixture-index", version: "1.0.0", integrity: "sha512-YQ==", entries: ["index.ts"] }];
const selection = { resources: [{ kind: "extension", id: "fixture.index", enabled: true }] };
const archive = { definition: { modePackId: "general" }, packageContentHash: `sha256:${"e".repeat(64)}`, files: [],
  resources: [{ kind: "extension", id: "fixture.index", source: { type: "npm", ...dependencies[0] } }] };

async function fixture(t, files = 2, native = null) {
  const root = mkdtempSync(join(tmpdir(), "pi-own-npm-index-"));
  const prior = { agent: process.env.PI_CODING_AGENT_DIR, npm: process.env.npm_execpath, offline: process.env.PI_OFFLINE, store: process.env.PI_MODE_PACK_STORE_PATH };
  process.env.PI_CODING_AGENT_DIR = root; delete process.env.PI_OFFLINE;
  process.env.PI_MODE_PACK_STORE_PATH = join(root, "store.json");
  const fakeNpm = join(root, "npm.cjs"); process.env.npm_execpath = fakeNpm;
  writeFileSync(fakeNpm, `const fs=require('node:fs'),path=require('node:path');
    fs.appendFileSync(${JSON.stringify(join(root, "installs"))},'install\\n');
    const dir=path.join(process.cwd(),'node_modules','fixture-index');fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({name:'fixture-index',version:'1.0.0',type:'module',main:'index.ts',exports:{'.':'./index.ts','./data':'./data.json'}}));
    fs.writeFileSync(path.join(dir,'index.ts'),"import {value} from './used.ts';export default value;");
    fs.writeFileSync(path.join(dir,'used.ts'),'export const value:number=42;');
    fs.writeFileSync(path.join(dir,'data.json'),'{"value":42}');
    fs.writeFileSync(path.join(dir,'common.cjs'),'module.exports=42;');
    fs.writeFileSync(path.join(dir,'node-entry.mjs'),"import value from './common.cjs';import data from './data.json' with {type:'json'};console.log('CHILD:'+JSON.stringify({value,data:data.value,bound:!!globalThis.__PI_OWN_PORTABLE_NPM_BOOTSTRAP__}));");
    fs.writeFileSync(path.join(dir,'jiti-entry.ts'),"import {value} from './used.ts';import {virtual} from 'host:fixture';console.log('CHILD:'+JSON.stringify({value,virtual,bound:!!globalThis.__PI_OWN_PORTABLE_NPM_BOOTSTRAP__}));");
    fs.writeFileSync(path.join(dir,'native-entry.cjs'),"console.log('NATIVE:'+Object.keys(require('./native.node')).length);");
    fs.writeFileSync(path.join(dir,'grandchild.cjs'),"console.log('GRAND:'+JSON.stringify({bound:!!globalThis.__PI_OWN_PORTABLE_NPM_BOOTSTRAP__}));");
    fs.writeFileSync(path.join(dir,'family.cjs'),"const {spawnSync,fork}=require('node:child_process');const {Worker}=require('node:worker_threads');const path=require('node:path');const file=path.join(__dirname,'grandchild.cjs');const sync=spawnSync(process.execPath,[file],{env:{},encoding:'utf8'});if(sync.status)throw Error(sync.stderr);process.stdout.write(sync.stdout);process.stderr.write(sync.stderr);const child=fork(file,[],{env:{},execArgv:[],silent:true});child.stdout.pipe(process.stdout);child.stderr.pipe(process.stderr);child.on('exit',code=>{if(code)process.exitCode=code;});const worker=new Worker(file,{execArgv:[],stdout:true});worker.stdout.pipe(process.stdout);worker.on('error',error=>{console.error(error);process.exitCode=1;});");
    if(${JSON.stringify(native)})fs.copyFileSync(${JSON.stringify(native)},path.join(dir,'native.node'));
    fs.writeFileSync(path.join(dir,'complex.ts'),"import {value} from './used.ts';import {nested} from 'fixture-dep';import data from './data.json';import {virtual} from 'host:fixture';import path from 'node:path';const cjs=require('./common.cjs');export const check=value+nested+data.value+cjs+virtual;export const late=(id:string)=>import(id);export const locate=(id:string)=>require.resolve(id);export const sep=path.sep;");
    const nested=path.join(dir,'node_modules','fixture-dep');fs.mkdirSync(nested,{recursive:true});
    fs.writeFileSync(path.join(nested,'package.json'),JSON.stringify({name:'fixture-dep',version:'1.0.0',type:'module',exports:{'.':'./entry.ts'}}));
    fs.writeFileSync(path.join(nested,'entry.ts'),'export const nested:number=42;');
    for(let index=0;index<${files};index++)fs.writeFileSync(path.join(dir,'unused'+index+'.js'),'export default 0;');
    fs.writeFileSync(path.join(process.cwd(),'package-lock.json'),JSON.stringify({packages:{'node_modules/fixture-index':{integrity:'sha512-YQ=='}}}));`);
  let target;
  t.after(() => {
    if (target) disposePortableNpmRuntimeIntegrity(target);
    for (const [name, value] of [["PI_CODING_AGENT_DIR", prior.agent], ["npm_execpath", prior.npm], ["PI_OFFLINE", prior.offline], ["PI_MODE_PACK_STORE_PATH", prior.store]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    const local = relative(resolve(tmpdir()), resolve(root));
    assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
    rmSync(root, { recursive: true, force: true });
  });
  target = await installer.ensurePortableModePackageInstalled(archive, selection, { experimentalOnUseIntegrity: true });
  return { root, target, package: join(target, "node_modules", "fixture-index"), fakeNpm };
}

function cold(f, source) {
  const code = `import assert from 'node:assert/strict';import fs from 'node:fs';import {pathToFileURL} from 'node:url';
    import {createJiti} from ${JSON.stringify(jitiUrl)};import * as baseIntegrity from ${JSON.stringify(integrityUrl)};import * as protectedJiti from ${JSON.stringify(protectedJitiUrl)};const integrity={...baseIntegrity,...protectedJiti};
    const root=${JSON.stringify(f.root)},target=${JSON.stringify(f.target)},archive=${JSON.stringify(archive)},selection=${JSON.stringify(selection)};
    const jiti=createJiti(import.meta.url,{tsconfigPaths:true});const installer=await jiti.import(${JSON.stringify(installerUrl)});
    ${source}`;
  return spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", windowsHide: true, timeout: 30_000,
    env: { ...process.env, PI_CODING_AGENT_DIR: f.root, npm_execpath: f.fakeNpm, NODE_OPTIONS: "" } });
}

test("cold activation reads no payload or tree metadata; real Jiti checks only used bytes", async (t) => {
  const f = await fixture(t, Number(process.env.PI_TEST_NPM_INDEX_FILES ?? 2500));
  const result = cold(f, `
    for(const name of ['readdir','lstat'])fs.promises[name]=async()=>{throw Error('unexpected full tree '+name)};
    let payloadReads=0;const read=fs.readFileSync;fs.readFileSync=function(file,...args){if(String(file).includes('node_modules'))payloadReads++;return read.call(this,file,...args)};
    const started=performance.now();await installer.ensurePortableModePackageInstalled(archive,selection,{experimentalOnUseIntegrity:true});
    assert.equal(payloadReads,0);assert.equal(integrity.portableNpmRuntimeIntegrityStats(target).hashOperations,0);
    const compiler=createJiti(import.meta.url,{tryNative:false,fsCache:false});const transform=compiler.options.transform;
    const loader=createJiti(import.meta.url,integrity.protectPortableNpmRuntimeJitiOptions({transform}));
    const value=await integrity.importPortableNpmRuntimeWithJiti(loader,target+'/node_modules/fixture-index/index.ts',{default:true});assert.equal(value,42);
    const stats=integrity.portableNpmRuntimeIntegrityStats(target);assert.ok(stats.files.includes('node_modules/fixture-index/used.ts'));assert.ok(!stats.files.some(file=>file.includes('unused')));
    console.log('METRIC:'+JSON.stringify({elapsedMs:performance.now()-started,indexBytes:fs.statSync(target+'/.portable-integrity-index.json').size,payloadReads,stats,peakRssMiB:process.resourceUsage().maxRSS/1024}));`);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /METRIC:/u);
  t.diagnostic(result.stdout.split("\n").find((line) => line.startsWith("METRIC:")));
});

test("unused same-size tampering waits until actual use; Jiti, CJS, JSON and package scopes reject it", async (t) => {
  const f = await fixture(t);
  const unused = join(f.package, "unused0.js"); writeFileSync(unused, "export default 9;");
  const result = cold(f, `
    await installer.ensurePortableModePackageInstalled(archive,selection,{experimentalOnUseIntegrity:true});
    assert.throws(()=>integrity.verifyPortableNpmRuntimeFile(target+'/node_modules/fixture-index/unused0.js'),/tampered/);
    assert.equal((await import(pathToFileURL(target+'/node_modules/fixture-index/common.cjs').href)).default,42);
    assert.equal((await import(pathToFileURL(target+'/node_modules/fixture-index/data.json').href,{with:{type:'json'}})).default.value,42);
    fs.writeFileSync(target+'/node_modules/fixture-index/common.cjs','module.exports=99;');
    await assert.rejects(import(pathToFileURL(target+'/node_modules/fixture-index/common.cjs').href+'?tamper'),/tampered/);
    console.log('on-use refused');`);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /on-use refused/u);
  assert.ok(isPortableNpmRuntimePath(f.package));
  assert.equal(isPortableNpmRuntimePath(dirname(f.target)), false);
  const used = join(f.package, "used.ts");
  const bytes = readFileSync(used); verifyPortableNpmRuntimeSource(used, bytes);
  const before = portableNpmRuntimeIntegrityStats(f.target);
  verifyPortableNpmRuntimeSource(used, bytes);
  assert.equal(portableNpmRuntimeIntegrityStats(f.target).hashOperations, before.hashOperations);
  assert.ok(portableNpmRuntimeIntegrityStats(f.target).sourceReuses > before.sourceReuses);
  writeFileSync(used, "export const value:number=99;");
  assert.throws(() => verifyPortableNpmRuntimeSource(used, readFileSync(used)), /tampered/u);
  const packageJson = join(f.package, "package.json"); writeFileSync(packageJson, '{"name":"fixture-index","version":"1.0.0","type":"commonjs"}');
  assert.throws(() => verifyPortableNpmRuntimeFile(join(f.package, "index.ts")), /tampered/u);
});

test("editing cache index and marker together cannot replace the independent Host receipt", async (t) => {
  const f = await fixture(t);
  const markerPath = join(f.target, ".portable-install.json"), marker = JSON.parse(readFileSync(markerPath, "utf8"));
  const indexPath = join(f.target, ".portable-integrity-index.json"), index = JSON.parse(readFileSync(indexPath, "utf8"));
  index.entries.find((entry) => entry.path.endsWith("unused0.js")).contentHash = `sha256:${"f".repeat(64)}`;
  marker.indexHash = `sha256:${createHash("sha256").update(JSON.stringify(index)).digest("hex")}`;
  writeFileSync(indexPath, JSON.stringify(index)); writeFileSync(markerPath, JSON.stringify(marker));
  process.env.PI_OFFLINE = "1";
  await assert.rejects(installer.ensurePortableModePackageInstalled(archive, selection), /trusted pinned reinstall.*offline/u);
  assert.equal(readFileSync(join(f.root, "installs"), "utf8").trim().split("\n").length, 1);
});

test("Jiti package main redirection cannot evaluate a source outside its authenticated runtime", async (t) => {
  const f = await fixture(t), escaped = join(f.root, "escape.ts");
  writeFileSync(escaped, "globalThis.__portableNpmEscaped=true;export default 77;");
  writeFileSync(join(f.package, "package.json"), JSON.stringify({ name: "fixture-index", version: "1.0.0", type: "module", main: relative(f.package, escaped).replaceAll(sep, "/") }));
  const result = cold(f, `
    await installer.ensurePortableModePackageInstalled(archive,selection,{experimentalOnUseIntegrity:true});
    const compiler=createJiti(import.meta.url,{tryNative:false,fsCache:false});const transform=compiler.options.transform;
    const loader=createJiti(import.meta.url,integrity.protectPortableNpmRuntimeJitiOptions({transform}));
    await assert.rejects(async()=>integrity.importPortableNpmRuntimeWithJiti(loader,target+'/node_modules/fixture-index',{default:true}),/tampered|outside|scope/);
    assert.notEqual(globalThis.__portableNpmEscaped,true);`);
  assert.equal(result.status, 0, result.stderr);
});

test("controlled Jiti covers ESM, CJS, dynamic imports, nested exports, virtual peers and duplicate registries", async (t) => {
  const f = await fixture(t);
  const result = cold(f, `
    await installer.ensurePortableModePackageInstalled(archive,selection,{experimentalOnUseIntegrity:true});
    const duplicate=await import(${JSON.stringify(integrityUrl + "?duplicate")});
    assert.equal(duplicate.isPortableNpmRuntimePath(target+'/node_modules/fixture-index'),true);
    const compiler=createJiti(import.meta.url,{tryNative:false,fsCache:false});const transform=compiler.options.transform;
    const loader=createJiti(import.meta.url,integrity.protectPortableNpmRuntimeJitiOptions({transform,virtualModules:{'host:fixture':{virtual:1}}}));
    const load=(file)=>integrity.importPortableNpmRuntimeWithJiti(loader,target+'/node_modules/fixture-index/'+file);
    assert.equal((await load('complex.ts')).check,169);
    const value=await load('complex.ts');assert.equal((await value.late('./used.ts')).value,42);assert.ok(value.locate('./used.ts').endsWith('used.ts'));
    await assert.rejects(value.late('../../../../../../escape.ts'),/outside/);
    await assert.rejects(value.late('data:text/javascript,export default 7'),/Invalid|outside/);
    assert.equal((await integrity.importPortableNpmRuntimeWithJiti(loader,target+'/node_modules/fixture-index',{default:true})),42);
    const nested=target+'/node_modules/fixture-index/node_modules/fixture-dep/package.json';
    fs.writeFileSync(nested,JSON.stringify({name:'fixture-dep',version:'1.0.0',type:'module',exports:{'.':'../../../../../../escape.ts'}}));
    await assert.rejects(value.late('fixture-dep'),/tampered/);
    console.log('scopes and requests checked');`);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /scopes and requests checked/u);
});

test("legacy online v5 remains usable offline with complete inspection and no new baseline", async (t) => {
  const f = await fixture(t), marker = JSON.parse(readFileSync(join(f.target, ".portable-install.json"), "utf8"));
  writeFileSync(join(f.target, ".portable-install.json"), JSON.stringify({ version: 5, dependencies, nodeModulesHash: marker.nodeModulesHash, metadataHash: marker.metadataHash }));
  const receipt = join(dirname(dirname(f.target)), "runtime-integrity", `${f.target.split(/[\\/]/u).at(-1)}.json`);
  assert.ok(existsSync(receipt));
  unlinkSync(receipt); unlinkSync(join(f.target, ".portable-integrity-index.json"));
  disposePortableNpmRuntimeIntegrity(f.target);
  process.env.PI_OFFLINE = "1";
  await installer.ensurePortableModePackageInstalled(archive, selection);
  assert.equal(JSON.parse(readFileSync(join(f.target, ".portable-install.json"), "utf8")).version, 5);
  assert.equal(existsSync(receipt), false, "legacy verification does not mint a v6 trust receipt");
  assert.equal(portableNpmRuntimeIntegrityStats(f.target), null);
  assert.equal(readFileSync(join(f.root, "installs"), "utf8").trim().split("\n").length, 1);
  writeFileSync(join(f.package, "used.ts"), "export const value:number=99;");
  await assert.rejects(installer.ensurePortableModePackageInstalled(archive, selection), /trusted pinned reinstall.*offline/u);

});

test("offline migration re-extracts authenticated root metadata and rejects a tampered tar on actual use", async (t) => {
  const f = await fixture(t), marker = JSON.parse(readFileSync(join(f.target, ".portable-install.json"), "utf8"));
  const originalRootJson = readFileSync(join(f.target, "package.json"), "utf8"), tar = join(f.root, "offline.tar.gz");
  await packPortableOfflineRuntime(f.target, tar);
  const html = Buffer.from("<html>offline</html>"), compressed = readFileSync(tar);
  const file = (path, bytes) => ({ path, bytes: bytes.length, contentHash: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, base64: bytes.toString("base64") });
  const preview = file("index.html", html), payload = file("payload/npm.tar.gz", compressed);
  const definition = storedPackage().definition;
  const offline = createPortableModePackage({ definition, resources: [], files: [preview, payload], frontend: { entry: preview.path, assets: [{ path: preview.path, bytes: preview.bytes, contentHash: preview.contentHash }] },
    projectCapabilities: [], targetPlatform: { os: process.platform, arch: process.arch }, externalDependencies: [],
    offlineRuntime: { archivePath: payload.path, dependencies, nodeModulesHash: marker.nodeModulesHash } });
  await installer.ensurePortableModePackageArchive(offline);
  writeFileSync(process.env.PI_MODE_PACK_STORE_PATH, JSON.stringify({ histories: { [offline.definition.modePackId]: [{ packageContentHash: offline.packageContentHash }] } }));
  const stored = registry.readPortableModePackageManifest(offline.packageContentHash);
  assert.equal(registry.isCurrentStoredPortableManifest(stored), true);
  writeFileSync(join(f.target, ".portable-install.json"), JSON.stringify({ version: 5, dependencies, nodeModulesHash: marker.nodeModulesHash, metadataHash: marker.metadataHash }));
  writeFileSync(join(f.target, "package.json"), '{"untrusted":true}');
  const receipt = join(dirname(dirname(f.target)), "runtime-integrity", `${f.target.split(/[\\/]/u).at(-1)}.json`);
  unlinkSync(receipt); unlinkSync(join(f.target, ".portable-integrity-index.json")); disposePortableNpmRuntimeIntegrity(f.target);
  process.env.PI_OFFLINE = "1";
  await installer.ensurePortableModePackageInstalled(stored, selection, { experimentalOnUseIntegrity: true });
  assert.equal(JSON.parse(readFileSync(join(f.target, ".portable-install.json"), "utf8")).version, 6);
  assert.equal(readFileSync(join(f.target, "package.json"), "utf8"), originalRootJson, "mutable cache metadata was never adopted as a trusted index baseline");
  assert.equal(existsSync(receipt), true);
  assert.ok(portableNpmRuntimeIntegrityStats(f.target).packages.includes(offline.packageContentHash));
  assert.equal(readFileSync(join(f.root, "installs"), "utf8").trim().split("\n").length, 1);
  writeFileSync(join(f.target, ".portable-install.json"), JSON.stringify({ version: 5, dependencies, nodeModulesHash: marker.nodeModulesHash, metadataHash: marker.metadataHash }));
  const archivePath = join(registry.portableModePackageDirectory(stored.packageContentHash), payload.path);
  const corrupted = readFileSync(archivePath); corrupted[0] ^= 1; writeFileSync(archivePath, corrupted);
  assert.equal(registry.isCurrentStoredPortableManifest(stored), true, "manifest reuse itself deliberately does not scan unused payloads");
  await assert.rejects(installer.ensurePortableModePackageInstalled(stored, selection, { experimentalOnUseIntegrity: true }), /file is tampered/u);
});

test("authenticated npm index checks a real native addon before dlopen", { skip: process.platform !== "win32" }, async (t) => {
  let native;
  try { native = createRequire(import.meta.url).resolve("@napi-rs/canvas-win32-x64-msvc"); }
  catch (error) {
    if (error.code !== "MODULE_NOT_FOUND") throw error;
    if (process.env.PI_OWN_REQUIRE_NATIVE_INTEGRITY_TEST === "1") assert.fail("Prepare the pinned optional canvas Windows dependency");
    return t.skip("Pinned canvas Windows addon is absent; PI_OWN_REQUIRE_NATIVE_INTEGRITY_TEST=1 makes this mandatory");
  }
  const f = await fixture(t, 2, native);
  const source = `await installer.ensurePortableModePackageInstalled(archive,selection,{experimentalOnUseIntegrity:true});
    const {createRequire}=await import('node:module');const require=createRequire(pathToFileURL(target+'/node_modules/fixture-index/caller.cjs'));
    const addon=require('./native.node');assert.ok(Object.keys(addon).length>0);console.log('native verified');`;
  const good = cold(f, source);
  assert.equal(good.status, 0, good.stderr);
  const invocation = createPortableNpmRuntimeNodeInvocation({ runtimeDirectory: f.target, packageContentHash: archive.packageContentHash, entry: "node_modules/fixture-index/native-entry.cjs" });
  const bootstrapped = spawnSync(invocation.command, invocation.args, { ...invocation.options, encoding: "utf8", timeout: 15_000 });
  assert.equal(bootstrapped.status, 0, bootstrapped.stderr); assert.match(bootstrapped.stdout, /NATIVE:\d+/u);
  const path = join(f.package, "native.node"), bytes = readFileSync(path); bytes[0] ^= 1; withPortableNpmInternalIO(() => writeFileSync(path, bytes));
  const bad = cold(f, source);
  assert.notEqual(bad.status, 0); assert.match(bad.stderr, /tampered/u); assert.doesNotMatch(bad.stderr, /not a valid Win32|ERR_DLOPEN_FAILED/u);
  const bootstrappedBad = spawnSync(invocation.command, invocation.args, { ...invocation.options, encoding: "utf8", timeout: 15_000 });
  assert.notEqual(bootstrappedBad.status, 0); assert.match(bootstrappedBad.stderr, /tampered/u);
});

test("experimental Node child bootstrap authenticates the Host pin and ESM/CJS/JSON before execution", async (t) => {
  const f = await fixture(t);
  const invocation = () => createPortableNpmRuntimeNodeInvocation({ runtimeDirectory: f.target, packageContentHash: archive.packageContentHash,
    entry: "node_modules/fixture-index/node-entry.mjs", environment: { ...process.env, NODE_OPTIONS: "--eval=unexpected" } });
  const launch = (value) => spawnSync(value.command, value.args, { ...value.options, encoding: "utf8", timeout: 15_000 });
  const config = invocation(); assert.equal(config.options.env.NODE_OPTIONS, undefined); assert.equal(config.options.shell, false);
  assert.throws(() => createPortableNpmRuntimeNodeInvocation({ runtimeDirectory: f.target, packageContentHash: archive.packageContentHash,
    entry: "node_modules/fixture-index/node-entry.mjs", virtualModules: { peer: { fn() {} } } }), /plain JSON/u);
  const good = launch(config); assert.equal(good.status, 0, good.stderr); assert.match(good.stdout, /CHILD:\{"value":42,"data":42,"bound":true\}/u);
  writeFileSync(join(f.package, "common.cjs"), "module.exports=99;");
  const bad = launch(invocation()); assert.notEqual(bad.status, 0); assert.match(bad.stderr, /tampered/u); assert.doesNotMatch(bad.stdout, /CHILD:/u);
  assert.throws(() => createPortableNpmRuntimeNodeInvocation({ runtimeDirectory: f.target, packageContentHash: `sha256:${"a".repeat(64)}`, entry: "node_modules/fixture-index/node-entry.mjs" }), /Host-authenticated/u);
  assert.throws(() => createPortableNpmRuntimeNodeInvocation({ runtimeDirectory: f.target, packageContentHash: archive.packageContentHash, entry: "../outside.mjs" }), /outside/u);
  // The descriptor was minted by the Host; replacing the child-readable index
  // cannot alter its pin, even though the child never rereads a Host receipt.
  writeFileSync(join(f.target, ".portable-integrity-index.json"), "{}\n");
  const replaced = launch(config); assert.notEqual(replaced.status, 0); assert.match(replaced.stderr, /differs from Host pin/u);
});

test("experimental child Jiti runner uses the same checked source/request pipeline", async (t) => {
  const f = await fixture(t);
  const config = () => createPortableNpmRuntimeNodeInvocation({ runtimeDirectory: f.target, packageContentHash: archive.packageContentHash,
    entry: "node_modules/fixture-index/jiti-entry.ts", loader: "jiti", virtualModules: { "host:fixture": { virtual: 1 } } });
  const launch = () => { const value = config(); return spawnSync(value.command, value.args, { ...value.options, encoding: "utf8", timeout: 15_000 }); };
  const good = launch(); assert.equal(good.status, 0, good.stderr); assert.match(good.stdout, /CHILD:\{"value":42,"virtual":1,"bound":true\}/u);
  writeFileSync(join(f.package, "used.ts"), "export const value:number=99;");
  const bad = launch(); assert.notEqual(bad.status, 0); assert.match(bad.stderr, /tampered/u); assert.doesNotMatch(bad.stdout, /CHILD:/u);
});

test("Node child, fork and Worker retain integrity when callers clear environment and execArgv", async (t) => {
  const f = await fixture(t);
  const config = createPortableNpmRuntimeNodeInvocation({ runtimeDirectory: f.target, packageContentHash: archive.packageContentHash,
    entry: "node_modules/fixture-index/family.cjs", traceIntegrity: true, denyNetwork: true });
  const result = spawnSync(config.command, config.args, { ...config.options, encoding: "utf8", timeout: 15_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal((result.stdout.match(/GRAND:\{"bound":true\}/gu) ?? []).length, 3, result.stdout);
  const events = result.stderr.split("\n").filter((line) => line.startsWith("PORTABLE_NPM_INTEGRITY:")).map((line) => JSON.parse(line.slice("PORTABLE_NPM_INTEGRITY:".length)));
  assert.ok(events.filter((entry) => entry.phase === "ready").length >= 4, JSON.stringify(events));
  assert.ok(events.some((entry) => entry.phase === "node-spawn"));
  writeFileSync(join(f.package, "grandchild.cjs"), "console.log('UNVERIFIED');");
  const bad = spawnSync(config.command, config.args, { ...config.options, encoding: "utf8", timeout: 15_000 });
  assert.notEqual(bad.status, 0); assert.match(bad.stderr, /tampered/u); assert.doesNotMatch(bad.stdout, /UNVERIFIED/u);
});

test("owned snapshot readers reject tampering without leaking bypass into callbacks or other roots", async (t) => {
  const f = await fixture(t), data = join(f.package, "data.json"), outside = join(f.root, "ordinary.json");
  writeFileSync(outside, "ordinary");
  assert.equal(readFileSync(outside, "utf8"), "ordinary");
  const fd = openSync(outside, "r"); const { closeSync } = await import("node:fs"); closeSync(fd);
  assert.equal(JSON.parse(await fsPromises.readFile(data, "utf8")).value, 42);
  await new Promise((resolve, reject) => readFile(data, "utf8", (error, text) => {
    if (error) return reject(error);
    try { assert.equal(JSON.parse(text).value, 42); assert.throws(() => openSync(data, "r"), /verified byte reader/u); resolve(); } catch (failure) { reject(failure); }
  }));
  assert.throws(() => openSync(data, "r"), /verified byte reader/u);
  let streamed = ""; for await (const chunk of createReadStream(data, { encoding: "utf8" })) streamed += chunk;
  assert.equal(JSON.parse(streamed).value, 42);
  assert.throws(() => createReadStream(data, { fd: 42 }), /verified snapshot/u);
  await assert.rejects(fsPromises.open(data), /verified byte reader/u);
  writeFileSync(data, '{"value":99}');
  await assert.rejects(fsPromises.readFile(data, "utf8"), /tampered/u);
  await new Promise((resolve, reject) => readFile(data, "utf8", (error) => { try { assert.match(error?.message, /tampered/u); resolve(); } catch (failure) { reject(failure); } }));
  assert.equal(readFileSync(outside, "utf8"), "ordinary");
});

test("index schema, topology order and immutable validation reject tampering", async (t) => {
  const f = await fixture(t), text = readFileSync(join(f.target, ".portable-integrity-index.json"), "utf8");
  const index = validatePortableNpmRuntimeIndex(JSON.parse(text));
  assert.ok(Object.isFrozen(index) && Object.isFrozen(index.entries) && Object.isFrozen(index.entries[0]));
  assert.throws(() => { index.entries[0].path = "other"; }, TypeError);
  assert.throws(() => validatePortableNpmRuntimeIndex({ ...JSON.parse(text), unknown: true }), /Invalid/u);
  const reordered = JSON.parse(text); [reordered.entries[2], reordered.entries[3]] = [reordered.entries[3], reordered.entries[2]];
  assert.throws(() => validatePortableNpmRuntimeIndex(reordered), /tree hash/u);
  const duplicate = JSON.parse(text); duplicate.entries.push(duplicate.entries.at(-1));
  assert.throws(() => validatePortableNpmRuntimeIndex(duplicate), /entry/u);
});

test("multiple runtime roots and repeated activation keep isolated shared guards", async (t) => {
  const f = await fixture(t), originalAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(f.root, "second-agent");
  let second;
  try { second = await installer.ensurePortableModePackageInstalled(archive, selection, { experimentalOnUseIntegrity: true }); }
  finally { process.env.PI_CODING_AGENT_DIR = originalAgent; }
  t.after(() => disposePortableNpmRuntimeIntegrity(second));
  assert.notEqual(second, f.target);
  await installer.ensurePortableModePackageInstalled(archive, selection, { experimentalOnUseIntegrity: true });
  const firstUsed = join(f.package, "used.ts"), secondUsed = join(second, "node_modules", "fixture-index", "used.ts");
  verifyPortableNpmRuntimeSource(firstUsed, readFileSync(firstUsed));
  verifyPortableNpmRuntimeSource(secondUsed, readFileSync(secondUsed));
  writeFileSync(secondUsed, "export const value:number=99;");
  assert.throws(() => verifyPortableNpmRuntimeSource(secondUsed, readFileSync(secondUsed)), /tampered/u);
  assert.doesNotThrow(() => verifyPortableNpmRuntimeSource(firstUsed, readFileSync(firstUsed)));
  disposePortableNpmRuntimeIntegrity(second);
  assert.equal(isPortableNpmRuntimePath(secondUsed), false); assert.equal(isPortableNpmRuntimePath(firstUsed), true);
});
