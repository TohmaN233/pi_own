import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { MessageChannel, Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { createJiti } from "jiti";
import test from "node:test";
import { createSynchronousRpcServer } from "../sync-bridge/sync-rpc.mjs";

test("verified in-memory Worker bootstrap lazily queries Host metadata before executing dependencies", { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-own-worker-integrity-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  let worker, server;
  t.after(async () => {
    if (worker) await worker.terminate();
    server?.close();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    const local = relative(resolve(tmpdir()), resolve(root));
    assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
    rmSync(root, { recursive: true, force: true });
  });
  const registry = await createJiti(import.meta.url, { tsconfigPaths: true }).import("../../../apps/pi-web/lib/portable-mode-pack-registry.ts");
  const packageContentHash = `sha256:${"c".repeat(64)}`;
  const directory = registry.portableModePackageDirectory(packageContentHash);
  mkdirSync(directory, { recursive: true });
  const preload = join(directory, "preload.mjs");
  await build({ entryPoints: [fileURLToPath(new URL("./worker-integrity-preload.mjs", import.meta.url))],
    outfile: preload, bundle: true, platform: "node", format: "esm", target: "node24", logLevel: "silent" });
  const sources = {
    "preload.mjs": readFileSync(preload),
    "worker.mjs": 'import {parentPort} from "node:worker_threads";import value from "./dep.cjs";const api=globalThis.__PI_OWN_PORTABLE_INTEGRITY__;if(!Object.isFrozen(api)||Object.getOwnPropertyDescriptor(globalThis,"__PI_OWN_PORTABLE_INTEGRITY__").writable)throw Error("mutable integrity API");for(const path of ["../escape","C:/escape","/escape","bad\\\\path"]){try{api.readVerifiedFile(path);throw Error("escaped verified read");}catch(error){if(!error.message.includes("package-relative"))throw error;}}parentPort.postMessage({type:"ready",value});parentPort.on("message",async(message)=>{try{if(message.type==="read-index")api.readVerifiedFile("index.json");else await import("./later.mjs");parentPort.postMessage({type:"loaded"});}catch(error){parentPort.postMessage({type:"rejected",message:error.message});}});',
    "dep.cjs": 'module.exports = require("./value.json").value;',
    "value.json": '{"value":7}',
    "later.mjs": "export const value = 1;",
    "unused.mjs": "export const value = 1;",
    "index.json": '{"plugins":[]}',
  };
  const archive = { packageContentHash, files: Object.entries(sources).map(([path, source]) => ({ path, bytes: Buffer.byteLength(source),
    contentHash: `sha256:${createHash("sha256").update(source).digest("hex")}` })) };
  for (const [path, source] of Object.entries(sources)) writeFileSync(join(directory, path), source);
  writeFileSync(join(directory, "unused.mjs"), "corrupt and unused");
  writeFileSync(join(directory, "later.mjs"), "export const value = 2;");
  writeFileSync(join(directory, "index.json"), '{"plugins":[1]}');
  const bootstrap = registry.portableModeWorkerBootstrap(archive, "preload.mjs", "worker.mjs");
  assert.equal(bootstrap.workerEntrypoint.protocol, "data:");
  assert.equal("files" in bootstrap.workerBootstrapData.portableIntegrity.descriptor, false);
  const queried = [];
  const { port1, port2 } = new MessageChannel();
  server = createSynchronousRpcServer(port1, (method, args) => {
    assert.equal(method, "integrity.lookup");
    queried.push(args[0].path);
    return registry.lookupPortableModeIntegrityFile(archive, args[0]);
  });
  worker = new Worker(bootstrap.workerEntrypoint, { workerData: { ...bootstrap.workerBootstrapData, syncPort: port2 }, transferList: [port2] });
  const [ready] = await once(worker, "message");
  assert.deepEqual(ready, { type: "ready", value: 7 });
  assert.deepEqual(queried.sort(), ["dep.cjs", "value.json", "worker.mjs"]);
  const response = once(worker, "message");
  worker.postMessage({ type: "load-later" });
  const [rejected] = await response;
  assert.equal(rejected.type, "rejected");
  assert.match(rejected.message, /tampered/u);
  const indexResponse = once(worker, "message");
  worker.postMessage({ type: "read-index" });
  const [indexRejected] = await indexResponse;
  assert.equal(indexRejected.type, "rejected");
  assert.match(indexRejected.message, /tampered/u);
  assert.ok(!queried.includes("unused.mjs"));
  assert.throws(() => registry.lookupPortableModeIntegrityFile(archive, { packageContentHash, path: "../escape" }), /invalid/u);
  assert.throws(() => registry.lookupPortableModeIntegrityFile(archive, { packageContentHash: `sha256:${"d".repeat(64)}`, path: "worker.mjs" }), /invalid/u);
  writeFileSync(preload, "tampered");
  assert.throws(() => registry.portableModeWorkerBootstrap(archive, "preload.mjs", "worker.mjs"), /tampered/u);
});
