import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { MessageChannel, Worker } from "node:worker_threads";
import { createSynchronousRpcServer } from "./sync-rpc.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const { SessionManager } = await import(pathToFileURL(join(here, "../../../apps/pi-web/node_modules/@earendil-works/pi-coding-agent/dist/index.js")).href);

async function runWorker(caseName, invoke, timeoutMs = 5_000) {
  const { port1, port2 } = new MessageChannel();
  const server = createSynchronousRpcServer(port1, invoke);
  const worker = new Worker(new URL("./test-worker.mjs", import.meta.url), {
    workerData: { port: port2, case: caseName, timeoutMs }, transferList: [port2],
  });
  try {
    const result = await new Promise((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) => { if (code !== 0) reject(new Error(`Broker test worker exited: ${code}`)); });
    });
    if (result.fatal) throw new Error(result.fatal);
    return result;
  } finally {
    server.close();
    await worker.terminate();
  }
}

test("a blocked worker uses the real Host SDK session manager as its only writer", async () => {
  const manager = SessionManager.inMemory(process.cwd());
  const allowed = new Set(["appendCustomEntry", "getBranch", "buildSessionContext", "branch"]);
  const calls = [];
  const result = await runWorker("session", (method, args) => {
    calls.push(method);
    if (method === "large") return "x".repeat(1024 * 1024 + 17);
    if (!allowed.has(method)) throw new Error(`Forbidden session operation: ${method}`);
    return manager[method](...args);
  });
  assert.equal(result.bigLength, 1024 * 1024 + 17);
  assert.match(result.denied, /Forbidden session operation/);
  assert.equal(result.branch.at(-1).id, result.first);
  assert.equal(result.branch.at(-1).customType, "ohmygame-plan");
  assert.deepEqual(result.branch, result.rewound);
  assert.equal(manager.getBranch().at(-1).id, result.first);
  assert.equal(manager.getEntry(result.second).customType, "ohmygame-checkpoint");
  assert.equal(calls.filter((item) => item === "appendCustomEntry").length, 2);
});

test("a timed-out mutation fences the worker rather than replaying an uncertain write", async () => {
  let calls = 0;
  const result = await runWorker("timeout", async () => {
    calls++;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }, 25);
  assert.match(result.error, /outcome is unconfirmed/);
  assert.equal(result.fenced, true);
  assert.match(result.next, /fenced/);
  assert.equal(calls, 1);
});
