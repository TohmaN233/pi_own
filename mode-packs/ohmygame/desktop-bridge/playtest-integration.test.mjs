import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { workerChannel } from "../runtime/worker-channel.mjs";
import { forwardOhMyGameRequest } from "../runtime/gateway.mjs";
import { launchElectronPlaytestHelper } from "../desktop/electron-helper-client.mjs";
import { attachHostPlaytest, attachWorkerPlaytest, electronExecutablePath } from "./playtest-ipc.mjs";

async function environment(t, { startHelper, acceptUpload = true } = {}) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "pi-own-gameuse-integration-"));
  t.after(async () => {
    const relative = path.relative(os.tmpdir(), temporary);
    if (!relative.startsWith("pi-own-gameuse-integration-") || relative.includes(path.sep) || path.isAbsolute(relative)) throw new Error("Unsafe integration test cleanup");
    await rm(temporary, { recursive: true, force: true });
  });
  const calls = [], token = "private-test-token";
  const project = { id: "project-1", workspacePath: path.join(temporary, "project"), preview: { status: "ready", url: "http://127.0.0.1:45555/" } };
  const daemon = createServer(async (request, response) => {
    try {
      calls.push({ path: request.url, authorization: request.headers.authorization, owner: request.headers["x-pi-own-ohmygame-session"] });
      if (request.headers.authorization !== `Bearer ${token}`) { response.writeHead(401).end("{}"); return; }
      if (request.method === "GET" && request.url === "/projects/project-1") {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(project));
      } else if (request.method === "POST" && request.url.startsWith("/library/assets/upload?")) {
        const chunks = []; for await (const chunk of request) chunks.push(chunk);
        calls.at(-1).body = Buffer.concat(chunks).toString();
        response.writeHead(acceptUpload ? 201 : 500, { "content-type": "application/json" }).end(JSON.stringify(acceptUpload ? { id: "library-asset" } : { error: "disk full" }));
      } else response.writeHead(404, { "content-type": "application/json" }).end("{}");
    } catch (error) { response.writeHead(500).end(JSON.stringify({ error: error.message })); }
  });
  await new Promise((resolve, reject) => { daemon.once("error", reject); daemon.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise((resolve, reject) => daemon.close((error) => error ? reject(error) : resolve())));
  const port = daemon.address().port;
  const channels = new MessageChannel();
  t.after(() => { channels.port1.close(); channels.port2.close(); });
  const parent = workerChannel(channels.port1), child = workerChannel(channels.port2);
  const binding = { sessionId: "owner-1", projectId: "project-1", conversationId: "conversation-1" };
  let allowed = true, draining = false;
  const resolveBinding = (projectId, conversationId) => projectId === binding.projectId && conversationId === binding.conversationId ? binding : undefined;
  const helperFixture = fileURLToPath(new URL("../desktop/fake-electron.fixture.mjs", import.meta.url));
  const defaultHelper = (callbacks) => launchElectronPlaytestHelper({
    executable: process.execPath, sourceRoot: process.cwd(), frontendRoot: process.cwd(), temporaryRoot: temporary,
    environment: { PATH: path.dirname(process.execPath), SystemRoot: process.env.SystemRoot ?? "" },
    ...callbacks, spawn(executable, _arguments, options) { return spawn(executable, [helperFixture], options); },
  });
  const host = attachHostPlaytest(parent, {
    resolveBinding, isBindingDraining: () => draining, authorizeBinding: () => allowed,
    resolvePluginProject(folder) {
      if (folder !== project.workspacePath) throw new Error("No Host project for this plugin");
      return { sessionId: binding.sessionId, projectId: project.id };
    },
    authorizeDesktopProject: (sessionId, projectId) => allowed && sessionId === binding.sessionId && projectId === project.id,
    assertProject: (_scope, value) => { if (value.workspacePath !== project.workspacePath) throw new Error("Project workspace changed"); },
    gateway: (scope, request, rawPath) => forwardOhMyGameRequest(request, rawPath, { port, token, hostSessionId: scope.ownerSessionId, queryIsOriginal: true }),
    startHelper: startHelper ?? defaultHelper,
    logger: () => {}, onDisconnect: () => {},
  });
  const worker = attachWorkerPlaytest(child);
  return { worker, host, binding, calls, project, deny() { allowed = false; }, drain() { draining = true; } };
}

test("worker game-use session drains through Host, real child IPC and private Library gateway", async (t) => {
  const env = await environment(t);
  const driver = env.worker.createOwnedPlaytestDriver("project-1", "project-1:conversation-1");
  assert.equal(driver.available, true);
  assert.strictEqual(driver, env.worker.createOwnedPlaytestDriver("project-1", "project-1:conversation-1"));
  const result = await driver.request({ operation: "open", target: { runtime: "web", url: "http://127.0.0.1:45555/play" } });
  assert.equal(result.snapshot.sessionId, "game-1");
  await driver.request({ operation: "recordStart", sessionId: "game-1" });
  env.drain();
  await env.host.releaseBinding(env.binding);
  const uploaded = env.calls.find((call) => call.path.startsWith("/library/assets/upload?"));
  assert.equal(uploaded.body, "video");
  assert.equal(uploaded.authorization, "Bearer private-test-token");
  assert.equal(uploaded.owner, "owner-1");
  assert.deepEqual(env.host.status(), []);
  await env.host.close();
  env.worker.close();
});

test("Host rejects unbound or revoked owners and a preview from a different local service", async (t) => {
  let started = 0;
  const env = await environment(t, { startHelper: async () => { started++; throw new Error("must not start"); } });
  const driver = env.worker.createOwnedPlaytestDriver("project-1", "project-1:conversation-1");
  const open = (url) => ({ operation: "open", target: { runtime: "web", url } });
  await assert.rejects(driver.request(open("http://127.0.0.1:9222/")), /not the active project's preview/u);
  const other = env.worker.createOwnedPlaytestDriver("project-1", "project-1:conversation-2");
  await assert.rejects(other.request(open(env.project.preview.url)), /no active Host binding/u);
  env.deny();
  await assert.rejects(driver.request(open(env.project.preview.url)), /binding changed/u);
  assert.equal(started, 0);
  await env.host.close();
  env.worker.close();
});

test("project plugins use the owning Host lease and release only their own playtest", async (t) => {
  const env = await environment(t);
  const caller = { folder: env.project.workspacePath, plugin: "fixture/one", generation: 1 };
  const [first, repeated] = await Promise.all([env.worker.bindPlugin(caller), env.worker.bindPlugin(caller)]);
  assert.equal(first.projectId, env.project.id);
  assert.strictEqual(first.driver, repeated.driver);
  const second = await env.worker.bindPlugin({ ...caller, plugin: "fixture/two" });
  assert.notStrictEqual(first.driver, second.driver);
  await assert.rejects(env.worker.bindPlugin({ ...caller, folder: os.tmpdir() }), /No Host project/u);
  const opened = await first.driver.request({ operation: "open", target: { runtime: "web", url: env.project.preview.url } });
  await assert.rejects(second.driver.request({ operation: "inspect", sessionId: opened.snapshot.sessionId }), /belong|unknown|not found/u);
  assert.ok(env.calls.every((call) => call.owner === "owner-1"));
  env.deny();
  await env.host.releaseOwnerDesktop(env.binding.sessionId);
  await first.driver.close();
  assert.equal(first.driver.available, false);
  assert.deepEqual(env.host.status(), []);
  await assert.rejects(second.driver.request({ operation: "open", target: { runtime: "web", url: env.project.preview.url } }), /no active Host binding/u);
  await env.host.close();
  env.worker.close();
});

test("Host retirement closes an idle preview helper after its project authority is revoked", async (t) => {
  let closed = false;
  const env = await environment(t, { startHelper: async () => ({
    async request(request) {
      assert.equal(request.operation, "capturePreview");
      return { operation: "capturePreview", pngBase64: "fixture" };
    },
    async close() { closed = true; },
  }) });
  try {
    await env.host.capturePreview(env.binding.sessionId, env.project.id);
    env.deny();
    await env.host.releaseOwnerDesktop(env.binding.sessionId);
    assert.equal(closed, true);
    assert.deepEqual(env.host.status(), []);
  } finally {
    env.worker.close();
  }
});

test("draining cancels and waits for a real in-flight worker request", async (t) => {
  const events = [];
  const env = await environment(t, { startHelper: async () => ({
    request(request, signal) {
      if (request.operation === "open") return Promise.resolve({ operation: "open", snapshot: { sessionId: "game-1" } });
      if (request.operation === "close") { events.push("game-closed"); return Promise.resolve({ operation: "close" }); }
      events.push("running");
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => setTimeout(() => { events.push("cancelled"); reject(signal.reason); }, 10), { once: true }));
    },
    async close() { events.push("helper-closed"); },
  }) });
  const driver = env.worker.bind("project-1", "conversation-1");
  await driver.request({ operation: "open", target: { runtime: "web", url: env.project.preview.url } });
  const pending = driver.request({ operation: "inspect", sessionId: "game-1" });
  while (!events.length) await new Promise((resolve) => setImmediate(resolve));
  env.drain();
  const rejected = assert.rejects(pending, /draining/u);
  await env.host.releaseBinding(env.binding);
  await rejected;
  assert.deepEqual(events, ["running", "cancelled", "game-closed", "helper-closed"]);
  await env.host.close();
  env.worker.close();
});

test("an unexpected real helper exit fences its conversation and blocks automatic replacement", async (t) => {
  const env = await environment(t);
  const driver = env.worker.bind("project-1", "conversation-1");
  await driver.request({ operation: "open", target: { runtime: "web", url: env.project.preview.url } });
  await assert.rejects(driver.request({ operation: "act", sessionId: "game-1", testCrash: true }), /without a confirmed shutdown/u);
  assert.match(env.host.status()[0].error, /without a confirmed shutdown/u);
  await assert.rejects(driver.request({ operation: "inspect", sessionId: "game-1" }), /fenced/u);
  await assert.rejects(env.host.releaseBinding(env.binding), /cleanup/u);
  assert.equal(env.host.status()[0].draining, true);
  env.worker.close();
});

test("selects the pinned Electron executable for the actual platform", () => {
  const source = path.resolve("game-source");
  assert.equal(electronExecutablePath(source, "win32"), path.join(source, "node_modules", "electron", "dist", "electron.exe"));
  assert.equal(electronExecutablePath(source, "darwin"), path.join(source, "node_modules", "electron", "dist", "Electron.app", "Contents", "MacOS", "Electron"));
  assert.equal(electronExecutablePath(source, "linux"), path.join(source, "node_modules", "electron", "dist", "electron"));
  assert.throws(() => electronExecutablePath(source, "unknown"), /unsupported/u);
});
