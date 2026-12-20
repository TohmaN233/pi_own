import test from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

test("Windows short junction preserves module paths and authenticates the physical package Worker", { skip: process.platform !== "win32", timeout: 15_000 }, async () => {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "omg-view-"));
  const physical = path.join(root, "a".repeat(60), "b".repeat(60));
  const runtimeRoot = path.join(physical, "module-runtime");
  const logical = path.join(root, "view");
  const original = fileURLToPath(new URL("../", import.meta.url));
  async function copyModules(from, to) {
    await mkdir(to, { recursive: true });
    for (const entry of await readdir(from, { withFileTypes: true })) {
      if (entry.isDirectory()) await copyModules(path.join(from, entry.name), path.join(to, entry.name));
      else if (entry.isFile() && entry.name.endsWith(".mjs") && !entry.name.endsWith(".test.mjs")) await copyFile(path.join(from, entry.name), path.join(to, entry.name));
    }
  }
  try {
    for (const name of ["runtime", "sync-bridge", "capabilities", "desktop", "desktop-bridge"]) await copyModules(path.join(original, name), path.join(runtimeRoot, name));
    const daemon = path.join(runtimeRoot, "upstream/dist/daemon");
    await mkdir(path.join(daemon, "deep"), { recursive: true });
    const dependency = `${"d".repeat(100)}.mjs`;
    await writeFile(path.join(daemon, "deep", dependency), 'export default "verified-short-import";export const resolved=import.meta.url;');
    await writeFile(path.join(daemon, "app.mjs"), `export {default,resolved} from './deep/${dependency}';`);
    await symlink(physical, logical, "junction");
    assert.ok(path.join(daemon, "deep", dependency).length > 260);
    const { createOhMyGameDaemonService } = await import(pathToFileURL(path.join(runtimeRoot, "runtime/daemon-service.mjs")).href);
    const options = { sourceRoot: path.join(logical, "module-runtime/upstream"), dataDirectory: path.join(root, "data"), requireWorkerIntegrity: true,
      workerEntrypoint: new URL("data:text/javascript,void%200"),
      workerBootstrapData: { portableIntegrity: { descriptor: { packageRoot: logical, packageContentHash: `sha256:${"a".repeat(64)}` }, entry: path.join(logical, "module-runtime/runtime/daemon-worker.mjs") } } };
    assert.throws(() => createOhMyGameDaemonService(options), /exact Worker package identity/u);
    const service = createOhMyGameDaemonService({ ...options, preservePackageSymlinks: true });
    await service.close();
    const target = pathToFileURL(path.join(logical, "module-runtime/upstream/dist/daemon/app.mjs")).href;
    async function probe(execArgv) {
      const code = `import {parentPort} from 'node:worker_threads';try{const value=await import(${JSON.stringify(target)});parentPort.postMessage({ok:true,value:value.default,resolved:value.resolved});}catch(error){parentPort.postMessage({ok:false,error:error.message});}`;
      const worker = new Worker(new URL(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`), { execArgv });
      const exited = once(worker, "exit");
      try { const [result] = await once(worker, "message"); await exited; return result; }
      finally { if (worker.threadId !== -1) await worker.terminate(); }
    }
    const normal = await probe([]);
    if (normal.ok) assert.equal(normal.resolved, pathToFileURL(path.join(daemon, "deep", dependency)).href);
    assert.deepEqual(await probe(["--preserve-symlinks"]), { ok: true, value: "verified-short-import", resolved: pathToFileURL(path.join(logical, "module-runtime/upstream/dist/daemon/deep", dependency)).href });
  } finally {
    const target = await realpath(root);
    assert.equal(path.dirname(target).toLowerCase(), (await realpath(os.tmpdir())).toLowerCase());
    assert.ok(path.basename(target).startsWith("omg-view-"));
    // Remove only our verified junction first; recursive cleanup cannot follow
    // it into another package, and the physical target is inside this root.
    try { await rm(logical); } catch (error) { if (error.code !== "ENOENT") throw error; }
    await rm(target, { recursive: true, force: true });
  }
});
