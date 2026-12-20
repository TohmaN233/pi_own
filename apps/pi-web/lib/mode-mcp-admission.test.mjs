import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const { installModeMcpAdmission } = await createJiti(import.meta.url).import("./mode-mcp-admission.ts");
const { createPiWebBuiltinExtensions } = await createJiti(import.meta.url).import("./builtin-extensions.ts");
const { AgentSessionWrapper } = await createJiti(import.meta.url).import("./rpc-manager-base.ts");
const tempRoot = await mkdtemp(join(tmpdir(), "pi-web-mode-admission-"));
test.after(async () => {
  const absolute = resolve(tempRoot);
  if (!absolute.startsWith(`${resolve(tmpdir())}${sep}`)) throw new Error("Mode admission test directory escaped its temporary root");
  await rm(absolute, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
});

function gatedHost() {
  const gate = Promise.withResolvers();
  const calls = [];
  return {
    calls,
    release: gate.resolve,
    fail: gate.reject,
    cancelCount: 0,
    async prepareForPrompt(signal, options) {
      calls.push(options);
      await new Promise((resolveGate, rejectGate) => {
        const aborted = () => { signal.removeEventListener("abort", aborted); rejectGate(signal.reason); };
        if (signal.aborted) return aborted();
        signal.addEventListener("abort", aborted, { once: true });
        gate.promise.then(
          () => { signal.removeEventListener("abort", aborted); resolveGate(); },
          (error) => { signal.removeEventListener("abort", aborted); rejectGate(error); },
        );
      });
    },
    cancelPendingModeReadiness() { this.cancelCount += 1; },
  };
}

async function makeSession(t) {
  const provider = fauxProvider({ models: [{ id: "mode-admission" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(tempRoot, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(provider.provider);
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd: tempRoot,
    agentDir: tempRoot,
    settingsManager,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [(pi) => pi.registerCommand("mcp", { handler: async () => {} })],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: tempRoot,
    agentDir: tempRoot,
    modelRuntime,
    model: provider.getModel("mode-admission"),
    settingsManager,
    sessionManager: SessionManager.inMemory(tempRoot),
    resourceLoader,
  });
  await session.bindExtensions({ mode: "rpc" });
  t.after(() => session.dispose());
  return { session, provider };
}

test("direct SDK prompts wait for the selected mode service before inference", async (t) => {
  const { session, provider } = await makeSession(t);
  const host = gatedHost();
  const uninstall = installModeMcpAdmission(session, host);
  t.after(uninstall);
  provider.setResponses([fauxAssistantMessage([fauxText("ready")])]);
  const running = session.prompt("hello");
  await delay(20);
  assert.equal(host.calls.length, 1);
  assert.equal(provider.state.callCount, 0);
  host.release();
  await running;
  assert.equal(provider.state.callCount, 1);
});

test("extension sendUserMessage does not treat an unexpanded slash as an extension command", async (t) => {
  const { session, provider } = await makeSession(t);
  const host = gatedHost();
  const uninstall = installModeMcpAdmission(session, host);
  t.after(uninstall);
  provider.setResponses([fauxAssistantMessage([fauxText("ready")])]);
  const running = session.sendUserMessage("/mcp");
  await delay(20);
  assert.deepEqual(host.calls, [{ wait: true }]);
  assert.equal(provider.state.callCount, 0);
  host.release();
  await running;
  assert.equal(provider.state.callCount, 1);
});

test("custom messages that start a turn wait, while passive custom messages remain available", async (t) => {
  const { session, provider } = await makeSession(t);
  const host = gatedHost();
  const uninstall = installModeMcpAdmission(session, host);
  t.after(uninstall);
  const message = { customType: "mode-test", content: "hello", display: true };
  await session.sendCustomMessage(message, { triggerTurn: false });
  assert.equal(host.calls.length, 0);
  provider.setResponses([fauxAssistantMessage([fauxText("ready")])]);
  const running = session.sendCustomMessage(message, { triggerTurn: true });
  await delay(20);
  assert.deepEqual(host.calls, [{ wait: true }]);
  assert.equal(provider.state.callCount, 0);
  host.release();
  await running;
  assert.equal(provider.state.callCount, 1);
});

test("Stop rejects a pending direct prompt without sending it to the model", async (t) => {
  const { session, provider } = await makeSession(t);
  const host = gatedHost();
  const uninstall = installModeMcpAdmission(session, host);
  t.after(uninstall);
  const running = session.prompt("must not run");
  const rejected = assert.rejects(running, { name: "AbortError" });
  await delay(20);
  await session.abort();
  await rejected;
  assert.equal(provider.state.callCount, 0);
  assert.equal(host.cancelCount, 1);
});

test("a readiness error remains visible and no direct prompt reaches the model", async (t) => {
  const { session, provider } = await makeSession(t);
  const host = gatedHost();
  const uninstall = installModeMcpAdmission(session, host);
  t.after(uninstall);
  const running = session.prompt("must not run");
  const rejected = assert.rejects(running, /game service unavailable/);
  await delay(20);
  host.fail(new Error("game service unavailable"));
  await rejected;
  assert.equal(provider.state.callCount, 0);
});

test("extension commands that cannot start a model run remain callable without waiting", async (t) => {
  const { session, provider } = await makeSession(t);
  const host = gatedHost();
  const uninstall = installModeMcpAdmission(session, host);
  t.after(uninstall);
  await session.prompt("/mcp");
  assert.equal(host.calls.length, 0);
  assert.equal(provider.state.callCount, 0);
});

test("Stop cancels an extension-initiated prompt waiting on a real mode MCP connection", async (t) => {
  const listGate = Promise.withResolvers();
  let listCount = 0;
  const server = createServer(async (request, response) => {
    if (request.method !== "POST") { response.writeHead(405).end(); return; }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (message.id === undefined) { response.writeHead(202).end(); return; }
    let result = {};
    if (message.method === "initialize") {
      result = { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "mode-test", version: "1" } };
    } else if (message.method === "tools/list") {
      listCount += 1;
      await listGate.promise;
      result = { tools: [{ name: "game_probe", inputSchema: { type: "object" } }] };
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  await new Promise((resolveServer) => server.listen(0, "127.0.0.1", resolveServer));
  const { extensions, mcpHost } = await createPiWebBuiltinExtensions({
    agentDir: tempRoot,
    mcpHost: { promptWaitMs: 5_000 },
    modeServers: [{ name: "game", config: { url: `http://127.0.0.1:${server.address().port}/mcp`, exposure: "direct" } }],
  });
  assert.ok(mcpHost);
  const provider = fauxProvider({ models: [{ id: "mode-admission-real" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(tempRoot, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(provider.provider);
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd: tempRoot, agentDir: tempRoot, settingsManager, extensionFactories: extensions,
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: tempRoot, agentDir: tempRoot, modelRuntime, model: provider.getModel("mode-admission-real"),
    settingsManager, sessionManager: SessionManager.inMemory(tempRoot), resourceLoader,
  });
  const uninstall = installModeMcpAdmission(session, mcpHost);
  const wrapper = new AgentSessionWrapper(session, { mcpHost });
  t.after(async () => {
    listGate.resolve();
    await wrapper.shutdown();
    uninstall();
    server.closeAllConnections();
    await new Promise((resolveServer) => server.close(resolveServer));
  });
  wrapper.start();
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  const running = session.sendUserMessage("extension turn");
  const rejected = assert.rejects(running, /cancel|abort|stop/i);
  for (let attempt = 0; attempt < 100 && listCount === 0; attempt += 1) await delay(20);
  assert.equal(listCount, 1, "MCP tool discovery should be waiting");
  assert.equal(provider.state.callCount, 0);
  await wrapper.send({ type: "abort" });
  await rejected;
  assert.equal(provider.state.callCount, 0);
});
