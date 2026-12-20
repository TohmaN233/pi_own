import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { once } from "node:events";
import { MessageChannel, Worker } from "node:worker_threads";
import { createOhMyGameDaemonService } from "./daemon-service.mjs";
import { createSynchronousRpcServer } from "../sync-bridge/sync-rpc.mjs";

test("failed Worker scheduler acknowledgment rolls back enabled state and explicit retry is shared", { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(path.join(await realpath(os.tmpdir()), "ohmygame-background-start-"));
  const sourceRoot = path.join(directory, "source");
  await mkdir(path.join(sourceRoot, "dist/daemon"), { recursive: true });
  await writeFile(path.join(sourceRoot, "package.json"), '{"type":"module"}');
  await writeFile(path.join(sourceRoot, "dist/daemon/app.js"), `import http from 'node:http';
import {HostScheduledMessages} from ${JSON.stringify(new URL("./background-scheduler.mjs", import.meta.url).href)};
export function createApp(options) {
 let fail=true;
 const original=globalThis.__PI_OWN_OHMYGAME_BACKGROUND__;
 globalThis.__PI_OWN_OHMYGAME_BACKGROUND__={...original,async request(operation,args){if(operation==='due'&&fail){fail=false;throw new Error('injected scheduler startup failure');}return original.request(operation,args);}};
 const scheduler=new HostScheduledMessages(options.dataDirectory,async()=>undefined,()=>{});
 const server=http.createServer((_request,response)=>response.end('ok'));
 return {server,addHook(){},listen({host,port}){return new Promise(resolve=>server.listen(port,host,resolve));},async close(){await scheduler.close();await new Promise(resolve=>server.close(resolve));}};
}`);
  const service = createOhMyGameDaemonService({ sourceRoot, dataDirectory: path.join(directory, "data"), logger: () => {},
    authorizeBackgroundJob() { throw new Error("Fixture has no jobs"); }, runBackgroundInput() { throw new Error("Fixture has no input"); }, recoverBackgroundInput() { throw new Error("Fixture has no recovery"); } });
  try {
    await assert.rejects(service.startBackgroundScheduler(), /explicitly selected/u);
    const lease = await service.acquire({ modeId: "ohmygame", sessionId: "owner" });
    await assert.rejects(service.startBackgroundScheduler(), /injected scheduler startup failure/u);
    assert.equal(service.status().background.enabled, false);
    const one = service.startBackgroundScheduler();
    const two = service.startBackgroundScheduler();
    assert.equal(one, two);
    assert.deepEqual(await one, { started: true });
    assert.equal(service.status().background.enabled, true);
    assert.deepEqual(await service.stopBackgroundScheduler(), { stopped: true, drainedBindings: [] });
    assert.equal(service.status().background.enabled, false);
    assert.deepEqual(await service.startBackgroundScheduler(), { started: true });
    await lease.release();
    assert.equal(service.status().background.enabled, false);
  } finally {
    await service.close();
    const target = await realpath(directory);
    assert.equal(path.dirname(target).toLowerCase(), (await realpath(os.tmpdir())).toLowerCase());
    assert.ok(path.basename(target).startsWith("ohmygame-background-start-"));
    await rm(target, { recursive: true, force: true });
  }
});

test("a delayed Host job poll leaves the Worker HTTP listener usable", { timeout: 15_000 }, async () => {
  const directory = await mkdtemp(path.join(await realpath(os.tmpdir()), "ohmygame-background-async-"));
  const sourceRoot = path.join(directory, "source");
  await mkdir(path.join(sourceRoot, "dist/daemon"), { recursive: true });
  await writeFile(path.join(sourceRoot, "package.json"), '{"type":"module"}');
  await writeFile(path.join(sourceRoot, "dist/daemon/app.js"), `import http from 'node:http';
import {HostScheduledMessages} from ${JSON.stringify(new URL("./background-scheduler.mjs", import.meta.url).href)};
export function createApp(options) {
  const scheduler = new HostScheduledMessages(options.dataDirectory, async () => undefined, () => {});
  const server = http.createServer((_request, response) => response.end('ok'));
  return {server,addHook(){},listen({host,port}){return new Promise(resolve=>server.listen(port,host,resolve));},
    async close(){await scheduler.close();await new Promise(resolve=>server.close(resolve));}};
}`);
  const { port1, port2 } = new MessageChannel();
  let observePoll, releasePoll;
  const observed = new Promise((resolve) => { observePoll = resolve; });
  const held = new Promise((resolve) => { releasePoll = resolve; });
  async function poll(operation) {
    assert.equal(operation, "due");
    observePoll();
    await held;
    return [];
  }
  // The old Worker used this synchronous port even for the timer-driven check.
  const sync = createSynchronousRpcServer(port1, (method, [payload]) => {
    assert.equal(method, "background");
    return poll(payload.operation);
  });
  const child = new Worker(new URL("./daemon-worker.mjs", import.meta.url), {
    workerData: { syncPort: port2 }, transferList: [port2],
  });
  const exited = once(child, "exit");
  const message = (type) => new Promise((resolve, reject) => {
    const onError = (error) => { child.off("message", onMessage); reject(error); };
    const onMessage = (value) => {
      if (value.type !== type) return;
      child.off("message", onMessage);
      child.off("error", onError);
      resolve(value);
    };
    child.on("message", onMessage);
    child.once("error", onError);
  });
  child.on("message", (value) => {
    if (value.type === "background-request") {
      void poll(value.operation).then((result) => child.postMessage({ type: "background-result", requestId: value.requestId, value: result }));
    }
  });
  try {
    const ready = message("ready");
    child.postMessage({ type: "start", sourceRoot, dataDirectory: path.join(directory, "data"), token: "fixture" });
    const { port } = await ready;
    const started = message("background-response");
    child.postMessage({ type: "background-start", requestId: "fixture-scheduler" });
    await observed;
    const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
    assert.equal(await response.text(), "ok");
    releasePoll();
    assert.deepEqual((await started).value, { started: true });
  } finally {
    releasePoll();
    child.postMessage({ type: "shutdown", reason: "fixture-complete" });
    await exited;
    sync.close();
    const target = await realpath(directory);
    assert.equal(path.dirname(target).toLowerCase(), (await realpath(os.tmpdir())).toLowerCase());
    assert.ok(path.basename(target).startsWith("ohmygame-background-async-"));
    await rm(target, { recursive: true, force: true });
  }
});
