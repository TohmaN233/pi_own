import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  initTheme,
  ModelRuntime,
  ProjectTrustStore,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

// mcp.json, the MCP log, and the OAuth store all live in the agent directory.
const agentDir = await mkdtemp(join(tmpdir(), "pi-web-mcp-host-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
function removeTemp(directory, options = {}) {
  if (!resolve(directory).startsWith(`${resolve(tmpdir())}${sep}`)) throw new Error("Unsafe MCP integration test cleanup");
  return rm(directory, { recursive: true, force: true, ...options });
}
test.after(() => removeTemp(agentDir, { maxRetries: 8, retryDelay: 150 }));

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentSessionWrapper, MCP_WAIT_STOPPED_MESSAGE } = await jiti.import("./rpc-manager.ts");
const { createPiWebBuiltinExtensions } = await jiti.import("./builtin-extensions.ts");
const { mcpConfigKey } = await jiti.import("./mcp-config-key.ts");
const { readMcpOverview } = await jiti.import("./mcp-config-read.ts");
const { clearMcpStatuses, readMcpStatus } = await jiti.import("./mcp-status.ts");

const FIXTURE = fileURLToPath(new URL("./__fixtures__/mcp-env-server.mjs", import.meta.url));

/** An actual SDK transport whose tools/list response is controlled independently of initialize. */
async function modeServer(t, { listError } = {}) {
  let release;
  let gate = new Promise((resolve) => { release = resolve; });
  let lists = 0;
  let initializations = 0;
  let toolCalls = 0;
  const server = createServer(async (request, response) => {
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    let result = {};
    if (message.method === "initialize") {
      initializations += 1;
      result = { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "mode-fixture", version: "1" } };
    } else if (message.method === "tools/list") {
      lists += 1;
      await gate;
      result = { tools: [{ name: "selected_probe", inputSchema: { type: "object" } }] };
    } else if (message.method === "tools/call") {
      toolCalls += 1;
      result = { content: [{ type: "text", text: "selected" }] };
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...(listError && message.method === "tools/list" ? { error: { code: -32603, message: listError } } : { result }) }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    release();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return {
    config: { url: `http://127.0.0.1:${server.address().port}/mcp`, exposure: "direct" },
    release: () => release(),
    hold: () => { gate = new Promise((resolve) => { release = resolve; }); },
    lists: () => lists,
    initializations: () => initializations,
    toolCalls: () => toolCalls,
    setListError: (error) => { listError = error; },
  };
}

/** Drive the installed SDK's real /mcp manager with keyboard input, without a GUI. */
async function mcpManagerAction(t, selected, action) {
  initTheme("dark", false);
  let view;
  let finish;
  const ui = {
    custom(factory) {
      return new Promise((resolve) => {
        finish = resolve;
        view = factory({ requestRender() {} }, { fg: (_color, text) => text, bold: (text) => text }, { matches: (data, key) => key === "tui.select.cancel" ? data === "\u001b" : data === "\r" }, resolve);
      });
    },
    notify(message, level) { if (level === "error") throw new Error(message); },
  };
  selected.session.extensionRunner.setUIContext(ui, "tui");
  t.after(() => finish?.());
  const managing = selected.rawPrompt("/mcp");
  await waitFor(() => view?.inputHandler?.getSelectedItem?.()?.value === "selected_mode");
  view.handleInput("\r");
  await waitFor(() => view.inputHandler?.getSelectedItem?.()?.value !== "selected_mode");
  for (let index = 0; index < 12 && view.inputHandler.getSelectedItem()?.value !== action; index += 1) view.handleInput("\u001b[B");
  assert.equal(view.inputHandler.getSelectedItem()?.value, action, "the real manager offered the intended action");
  view.handleInput("\r");
  await delay(20);
  view.handleInput("\u001b");
  await waitFor(() => view.inputHandler?.getSelectedItem?.()?.value === "selected_mode");
  view.handleInput("\u001b");
  await managing;
  // Subsequent prompts use the wrapper's ordinary RPC UI context again.
  selected.session.extensionRunner.setUIContext(selected.wrapper.createExtensionUiContext(), "rpc");
}

test("the real SDK manager Disable blocks mode readiness while manual reconnect keeps its effective tools", async (t) => {
  const service = await modeServer(t);
  service.release();
  let readRegistry;
  const probe = { name: "inspect-public-mcp-registry", factory: (pi) => { readRegistry = () => pi.getMcpServers(); } };
  const selected = await startSession(t, undefined, [probe], { modeServers: [{ name: "selected_mode", config: service.config }] });
  await promptAndSeeTools(selected.wrapper, selected.faux);
  const registered = readRegistry();
  await mcpManagerAction(t, selected, "reconnect");
  await waitFor(() => service.initializations() === 2 && selected.mcpHost.serverStates()[0]?.state === "ready");
  assert.ok((await promptAndSeeTools(selected.wrapper, selected.faux)).includes("mcp__selected_mode__selected_probe"));
  assert.equal(service.initializations(), 2);
  assert.deepEqual(readRegistry(), registered);

  await mcpManagerAction(t, selected, "disable");
  await waitFor(() => !selected.session.getActiveToolNames().includes("mcp__selected_mode__selected_probe"));
  assert.deepEqual(readRegistry(), registered, "SDK /mcp Disable does not publish its effective config to the public registry");
  assert.equal(selected.mcpHost.serverStates()[0].state, "client-closed");
  await selected.mcpHost.release();
  assert.equal(selected.mcpHost.serverStates()[0].state, "client-closed", "idle release preserves the SDK manager's possible Disable");
  const requests = selected.faux.state.callCount;
  await assert.rejects(selected.wrapper.send({ type: "prompt", message: "must not re-enable disabled service" }), (error) => error.code === "MCP_MODE_NOT_READY" && /client-closed/.test(error.message));
  assert.equal(selected.faux.state.callCount, requests);
  assert.equal(service.initializations(), 2, "no automatic reconnect has re-enabled the privately disabled service");
  await mcpManagerAction(t, selected, "enable");
  await waitFor(() => service.initializations() === 3 && selected.mcpHost.serverStates()[0]?.state === "ready");
  assert.ok((await promptAndSeeTools(selected.wrapper, selected.faux)).includes("mcp__selected_mode__selected_probe"));
});

test("a mode transport policy applies only to its selected Host-owned server", async (t) => {
  const mode = await modeServer(t);
  const ambient = await modeServer(t);
  mode.release();
  ambient.release();
  const wrapped = [];
  const extra = { name: "ambient-test-mcp", factory: (pi) => pi.registerMcpServer("ambient_other", ambient.config) };
  const selected = await startSession(t, undefined, [extra], {
    modeServers: [{ name: "selected_mode", config: mode.config }],
    wrapModeTransport: (base) => (entry, cwd, auth) => { wrapped.push(entry.name); return base(entry, cwd, auth); },
  });
  await promptAndSeeTools(selected.wrapper, selected.faux);
  await waitFor(() => ambient.initializations() > 0 && mode.initializations() > 0);
  assert.deepEqual([...new Set(wrapped)], ["selected_mode"]);
});

test("Disable during the initial tools/list stays closed until the real manager explicitly enables it", async (t) => {
  const service = await modeServer(t);
  const selected = await startSession(t, undefined, [], { modeServers: [{ name: "selected_mode", config: service.config }] });
  await selected.mcpHost.prepareForPrompt(new AbortController().signal, { wait: false });
  await waitFor(() => service.lists() === 1);
  await mcpManagerAction(t, selected, "disable");
  await waitFor(() => selected.mcpHost.serverStates()[0]?.state === "client-closed");
  await assert.rejects(selected.wrapper.send({ type: "prompt", message: "must stay disabled" }), (error) => error.code === "MCP_MODE_NOT_READY" && /without an observable cause/.test(error.message));
  assert.equal(service.initializations(), 1);
  assert.equal(selected.faux.state.callCount, 0);
  service.release();
  await mcpManagerAction(t, selected, "enable");
  await waitFor(() => service.initializations() === 2 && selected.mcpHost.serverStates()[0]?.state === "ready");
  assert.ok((await promptAndSeeTools(selected.wrapper, selected.faux)).includes("mcp__selected_mode__selected_probe"));
});

test("the SDK publishes no public change when its manager disables an already-failed extension service", async (t) => {
  const service = await modeServer(t, { listError: "failed before Disable" });
  service.release();
  let readRegistry;
  const probe = { name: "inspect-failed-mcp-registry", factory: (pi) => { readRegistry = () => pi.getMcpServers(); } };
  const selected = await startSession(t, undefined, [probe], { modeServers: [{ name: "selected_mode", config: service.config }] });
  await assert.rejects(selected.wrapper.send({ type: "prompt", message: "hello" }), /failed before Disable/);
  const registered = readRegistry();
  const before = selected.mcpHost.serverStates();
  await mcpManagerAction(t, selected, "disable");
  assert.deepEqual(readRegistry(), registered);
  assert.deepEqual(selected.mcpHost.serverStates(), before, "no transport exists to publish the private Disable through close");
  assert.equal(service.initializations(), 1);
  service.setListError(undefined);
  await selected.mcpHost.release();
  assert.deepEqual(selected.mcpHost.serverStates(), before, "idle release preserves a stopped service's possible Disable");
  await assert.rejects(selected.wrapper.send({ type: "prompt", message: "the endpoint recovered but the user disabled it" }), /possible session-only Disable/);
  assert.equal(service.initializations(), 1, "an already-failed privately disabled service is never re-enabled by a prompt");
  await mcpManagerAction(t, selected, "enable");
  await waitFor(() => selected.mcpHost.serverStates()[0]?.state === "ready");
  assert.ok((await promptAndSeeTools(selected.wrapper, selected.faux)).includes("mcp__selected_mode__selected_probe"));
});

test("an SDK request timeout without a public close cause fails conservatively until manual reconnect", async (t) => {
  const service = await modeServer(t);
  const selected = await startSession(t, { promptWaitMs: 5_000 }, [], { modeServers: [{ name: "selected_mode", config: { ...service.config, timeout: 0.1 } }] });
  await assert.rejects(selected.wrapper.send({ type: "prompt", message: "hello" }), (error) => error.code === "MCP_MODE_NOT_READY" && /client-closed/.test(error.message));
  await assert.rejects(selected.wrapper.send({ type: "prompt", message: "must not infer a disabled service may restart" }), /client-closed/);
  assert.equal(service.initializations(), 1);
  assert.equal(selected.faux.state.callCount, 0);
  service.release();
  await mcpManagerAction(t, selected, "reconnect");
  await waitFor(() => service.initializations() === 2 && selected.mcpHost.serverStates()[0]?.state === "ready");
  assert.ok((await promptAndSeeTools(selected.wrapper, selected.faux)).includes("mcp__selected_mode__selected_probe"));
});

function writeMcpConfig(servers) {
  return writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: servers }));
}

function fixtureServer() {
  return { command: process.execPath, args: [FIXTURE], exposure: "direct" };
}

test("only an explicitly selected mode waits for its slow tools/list before its first model request", async (t) => {
  clearMcpStatuses();
  const service = await modeServer(t);
  const modeServers = [{ name: "selected_mode", config: service.config }];
  const ordinary = await startSession(t);
  const disabled = await startSession(t, undefined, [], { modeServers: [{ name: "selected_mode", config: { ...service.config, enabled: false } }] });
  for (const context of [ordinary, disabled]) {
    assert.ok(!(await promptAndSeeTools(context.wrapper, context.faux)).some((name) => name.includes("selected_mode")));
    assert.deepEqual(context.mcpHost.serverStates(), []);
  }
  assert.equal(service.initializations(), 0);
  const selected = await startSession(t, { promptWaitMs: 5_000 }, [], { modeServers });
  const prompting = promptAndSeeTools(selected.wrapper, selected.faux);
  await waitFor(() => service.lists() === 1);
  await delay(100);
  assert.equal(selected.faux.state.callCount, 0);
  assert.equal(selected.session.messages.filter((message) => message.role === "user").length, 0);
  service.release();
  assert.ok((await prompting).includes("mcp__selected_mode__selected_probe"));
  assert.deepEqual(selected.mcpHost.serverStates(), [{ name: "selected_mode", scope: "mode", state: "ready" }]);
  assert.equal(readMcpStatus({ scope: "global", sourcePath: join(agentDir, "mcp.json"), name: "selected_mode" }, mcpConfigKey(service.config)), undefined);
  assert.equal((await readMcpOverview({ agentDir })).servers.length, 0);
});

test("the installed SDK reports a thrown before_agent_start hook and still calls its provider", async (t) => {
  const selected = await startSession(t, undefined, [{ name: "sdk-hook-semantics", factory: (pi) => pi.on("before_agent_start", () => { throw new Error("SDK hook evidence"); }) }]);
  const errors = [];
  const stop = selected.session.extensionRunner.onError((error) => errors.push(error));
  t.after(stop);
  selected.faux.setResponses([fauxAssistantMessage([fauxText("still runs")])]);
  await selected.rawPrompt("hello");
  assert.equal(selected.faux.state.callCount, 1);
  assert.ok(errors.some((error) => error.event === "before_agent_start" && error.error === "SDK hook evidence"));
});

test("direct SDK prompts wait for mode tools and abort the run explicitly on a readiness failure", async (t) => {
  const service = await modeServer(t);
  const selected = await startSession(t, undefined, [], { modeServers: [{ name: "selected_mode", config: service.config }] });
  let offered;
  selected.faux.setResponses([(context) => {
    offered = declaredTools(context);
    return fauxAssistantMessage([fauxText("ready")]);
  }]);
  const prompting = selected.rawPrompt("hello");
  await waitFor(() => service.lists() === 1);
  assert.equal(selected.faux.state.callCount, 0);
  service.release();
  await prompting;
  assert.ok(offered.includes("mcp__selected_mode__selected_probe"));

  const failed = await modeServer(t, { listError: "direct SDK readiness failure" });
  failed.release();
  const blocked = await startSession(t, undefined, [], { modeServers: [{ name: "blocked_mode", config: failed.config }] });
  const errors = [];
  const stop = blocked.session.extensionRunner.onError((error) => errors.push(error));
  t.after(stop);
  await blocked.rawPrompt("must not call provider");
  assert.equal(blocked.faux.state.callCount, 0);
  assert.ok(errors.some((error) => /direct SDK readiness failure/.test(error.error)));
});

test("Host cancellation promptly stops a direct SDK prompt during mode readiness", async (t) => {
  const service = await modeServer(t);
  const selected = await startSession(t, { promptWaitMs: 5_000 }, [], { modeServers: [{ name: "selected_mode", config: service.config }] });
  const prompting = selected.rawPrompt("hello");
  await waitFor(() => service.lists() === 1);
  const started = Date.now();
  selected.mcpHost.cancelPendingModeReadiness();
  await selected.session.abort();
  await prompting;
  assert.ok(Date.now() - started < 1_000);
  assert.equal(selected.faux.state.callCount, 0);
  service.release();
});

for (const source of ["user", "custom"]) {
  test(`extension ${source} messages cannot invoke the provider after mode readiness fails`, async (t) => {
    const service = await modeServer(t, { listError: `extension ${source} readiness failure` });
    service.release();
    let launch;
    const extension = { name: `direct-${source}-message`, factory: (pi) => {
      launch = () => source === "user"
        ? pi.sendUserMessage("hello from extension")
        : pi.sendMessage({ customType: "mode-test", content: "hello from extension", display: true }, { triggerTurn: true });
    } };
    const selected = await startSession(t, undefined, [extension], { modeServers: [{ name: "selected_mode", config: service.config }] });
    const errors = [];
    const stop = selected.session.extensionRunner.onError((error) => errors.push(error));
    t.after(stop);
    launch();
    await waitFor(() => errors.some((error) => error.error.includes(`extension ${source} readiness failure`)) && !selected.session.isStreaming);
    assert.equal(selected.faux.state.callCount, 0);
  });
}

test("a mode disconnect after preflight aborts the direct SDK run until explicit recovery", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "pi-web-mode-preflight-gap-"));
  t.after(() => removeTemp(scratch));
  const pidPath = join(scratch, "pid");
  const failPath = join(scratch, "fail");
  const launcher = `if (require("node:fs").existsSync(process.env.PI_TEST_MODE_FAIL)) process.exit(1); else import(${JSON.stringify(pathToFileURL(FIXTURE).href)});`;
  const selected = await startSession(t, undefined, [], { modeServers: [{ name: "selected_mode", config: { command: process.execPath, args: ["-e", launcher], exposure: "direct", env: { PI_WEB_FIXTURE_PID_FILE: pidPath, PI_TEST_MODE_FAIL: failPath } } }] });
  await selected.mcpHost.prepareForPrompt(new AbortController().signal);
  await writeFile(failPath, "fail next connection");
  process.kill(Number(await readFile(pidPath, "utf8")), "SIGKILL");
  await waitFor(() => selected.mcpHost.serverStates()[0]?.state === "disconnected");
  await selected.rawPrompt("must not call provider after the preflight gap");
  assert.equal(selected.faux.state.callCount, 0);
  assert.equal(selected.mcpHost.serverStates()[0].state, "disconnected");
});

test("a mode disconnect during a later extension hook aborts before the first provider request", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "pi-web-mode-late-hook-gap-"));
  t.after(() => removeTemp(scratch));
  const pidPath = join(scratch, "pid");
  let selected;
  const lateHook = { name: "disconnect-after-host-guard", factory: (pi) => pi.on("before_agent_start", async () => {
    process.kill(Number(await readFile(pidPath, "utf8")), "SIGKILL");
    await waitFor(() => selected.mcpHost.serverStates()[0]?.state === "disconnected");
  }) };
  selected = await startSession(t, undefined, [], { modeServers: [{ name: "selected_mode", config: { ...fixtureServer(), env: { PI_WEB_FIXTURE_PID_FILE: pidPath } } }] }, {}, [lateHook]);
  await selected.rawPrompt("must not call provider after the late hook gap");
  assert.equal(selected.faux.state.callCount, 0);
});

test("a selected mode tools/list failure rejects its first prompt with the service error", async (t) => {
  const service = await modeServer(t, { listError: "mode tools unavailable" });
  service.release();
  const selected = await startSession(t, undefined, [], { modeServers: [{ name: "selected_mode", config: service.config }] });
  const { wrapper, faux, session, mcpHost } = selected;
  await assert.rejects(wrapper.send({ type: "prompt", message: "hello" }), (error) => error.code === "MCP_MODE_NOT_READY" && /mode tools unavailable/.test(error.message));
  assert.equal(faux.state.callCount, 0);
  assert.deepEqual(session.messages.filter((message) => message.role === "user"), []);
  assert.equal(mcpHost.serverStates()[0].state, "failed");
  await assert.rejects(wrapper.send({ type: "prompt", message: "try again" }), { code: "MCP_MODE_NOT_READY" });
  assert.equal(service.initializations(), 1, "a prompt cannot infer that a failed service remains enabled");
  assert.equal(faux.state.callCount, 0);
  service.setListError(undefined);
  await mcpManagerAction(t, selected, "reconnect");
  await waitFor(() => mcpHost.serverStates()[0]?.state === "ready");
  assert.ok((await promptAndSeeTools(wrapper, faux)).includes("mcp__selected_mode__selected_probe"));
  assert.equal(service.initializations(), 2, "the explicit manager action rebuilds exactly one failed connection");
  assert.equal(faux.state.callCount, 1);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("mcp__selected_mode__selected_probe", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("done")]),
  ]);
  await wrapper.send({ type: "prompt", message: "use the recovered tool" });
  await waitFor(() => !wrapper.isRunning());
  assert.equal(service.toolCalls(), 1, "readiness reconnect never replays tool execution");
});

for (const ending of ["abort", "timeout"]) {
  test(`selected mode manual reconnect readiness is bounded by ${ending} without invoking the model`, async (t) => {
    const service = await modeServer(t, { listError: "temporary failure" });
    service.release();
    const selected = await startSession(t, { promptWaitMs: ending === "timeout" ? 150 : 5_000 }, [], { modeServers: [{ name: "selected_mode", config: service.config }] });
    await assert.rejects(selected.wrapper.send({ type: "prompt", message: "hello" }), { code: "MCP_MODE_NOT_READY" });
    service.setListError(undefined);
    service.hold();
    await mcpManagerAction(t, selected, "reconnect");
    const prompting = selected.wrapper.send({ type: "prompt", message: "retry" });
    const refused = assert.rejects(prompting, { code: ending === "abort" ? "MCP_MODE_ABORTED" : "MCP_MODE_TIMEOUT" });
    await waitFor(() => service.lists() === 2 && selected.wrapper.mcpPromptWait?.controller !== undefined);
    if (ending === "abort") await selected.wrapper.send({ type: "abort" });
    await refused;
    assert.equal(selected.faux.state.callCount, 0);
    assert.equal(service.initializations(), 2);
    assert.equal(service.toolCalls(), 0);
    service.release();
  });
}

test("a disconnected selected mode stdio service recovers after explicit reconnect", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "pi-web-mode-reconnect-"));
  t.after(() => removeTemp(scratch));
  const pidPath = join(scratch, "pid");
  const selected = await startSession(t, undefined, [], { modeServers: [{ name: "selected_mode", config: { ...fixtureServer(), env: { PI_WEB_FIXTURE_PID_FILE: pidPath } } }] });
  await promptAndSeeTools(selected.wrapper, selected.faux);
  const previousPid = Number(await readFile(pidPath, "utf8"));
  process.kill(previousPid, "SIGKILL");
  await waitFor(() => selected.mcpHost.serverStates()[0]?.state === "disconnected");
  await assert.rejects(selected.wrapper.send({ type: "prompt", message: "connection state must be explicit" }), /possible session-only Disable/);
  await selected.rawPrompt("/mcp reconnect selected_mode");
  assert.ok((await promptAndSeeTools(selected.wrapper, selected.faux)).includes("mcp__selected_mode__env_has"));
  assert.notEqual(Number(await readFile(pidPath, "utf8")), previousPid);
  assert.equal(selected.faux.state.callCount, 2);
});

test("every prompt requires selected mode readiness after a timeout, including deferred services", async (t) => {
  const service = await modeServer(t);
  const { wrapper, faux } = await startSession(t, { promptWaitMs: 120 }, [], { modeServers: [{ name: "selected_mode", config: { ...service.config, exposure: "deferred" } }] });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await assert.rejects(wrapper.send({ type: "prompt", message: "hello" }), { code: "MCP_MODE_TIMEOUT" });
  }
  assert.equal(faux.state.callCount, 0);
  service.release();
});

test("Stop cancels selected mode readiness and sends no user message", async (t) => {
  const service = await modeServer(t);
  const { wrapper, faux, session } = await startSession(t, undefined, [], { modeServers: [{ name: "selected_mode", config: service.config }] });
  const prompting = wrapper.send({ type: "prompt", message: "hello" });
  const refused = assert.rejects(prompting, { code: "MCP_MODE_ABORTED" });
  await waitFor(() => service.lists() === 1);
  await wrapper.send({ type: "abort" });
  await refused;
  assert.equal(faux.state.callCount, 0);
  assert.deepEqual(session.messages.filter((message) => message.role === "user"), []);
  service.release();
});

test("selected mode names conflict explicitly with ambient and extension-owned registrations", async (t) => {
  await writeMcpConfig({ selected_mode: fixtureServer() });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  const modeServers = [{ name: "selected_mode", config: fixtureServer() }];
  const ambient = await startSession(t, undefined, [], { modeServers });
  await assert.rejects(ambient.wrapper.send({ type: "prompt", message: "hello" }), { code: "MCP_MODE_CONFLICT" });
  assert.equal(ambient.faux.state.callCount, 0);
  await rm(join(agentDir, "mcp.json"));
  const other = { name: "mode-name-owner", factory: (pi) => pi.registerMcpServer("selected_mode", fixtureServer()) };
  const extension = await startSession(t, undefined, [other], { modeServers });
  await assert.rejects(extension.wrapper.send({ type: "prompt", message: "hello" }), { code: "MCP_MODE_CONFLICT" });
  assert.equal(extension.faux.state.callCount, 0);
});

test("selected mode services respect the disabled built-in MCP extension and operator switch", async (t) => {
  const modeServers = [{ name: "selected_mode", config: fixtureServer() }];
  const disabled = await startSession(t, undefined, [], { modeServers }, { extensions: ["-builtin:mcp"] });
  await assert.rejects(disabled.wrapper.send({ type: "prompt", message: "hello" }), { code: "MCP_MODE_UNAVAILABLE" });
  assert.equal(disabled.faux.state.callCount, 0);
  assert.deepEqual(disabled.mcpHost.serverStates(), []);
  const previous = process.env.PI_WEB_DISABLE_MCP;
  process.env.PI_WEB_DISABLE_MCP = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_WEB_DISABLE_MCP;
    else process.env.PI_WEB_DISABLE_MCP = previous;
  });
  await assert.rejects(createPiWebBuiltinExtensions({ agentDir, modeServers }), /selected mode requires MCP.*PI_WEB_DISABLE_MCP/);
});

test("selected mode services are reconnected on reload and pending readiness ends when the Host closes", async (t) => {
  const service = await modeServer(t);
  service.release();
  const selected = await startSession(t, undefined, [], { modeServers: [{ name: "selected_mode", config: service.config }] });
  assert.ok((await promptAndSeeTools(selected.wrapper, selected.faux)).includes("mcp__selected_mode__selected_probe"));
  assert.equal(service.initializations(), 1);
  await selected.session.reload();
  assert.deepEqual(selected.mcpHost.serverStates(), []);
  assert.ok(!selected.session.getAllTools().some((tool) => tool.name.includes("selected_mode")));
  assert.ok((await promptAndSeeTools(selected.wrapper, selected.faux)).includes("mcp__selected_mode__selected_probe"));
  assert.equal(service.initializations(), 2);

  const pending = await modeServer(t);
  const closing = await startSession(t, undefined, [], { modeServers: [{ name: "pending_mode", config: pending.config }] });
  const preparing = closing.mcpHost.prepareForPrompt(new AbortController().signal);
  const refused = assert.rejects(preparing, { code: "MCP_MODE_DISPOSED" });
  await waitFor(() => pending.lists() === 1);
  closing.mcpHost.dispose();
  await refused;
  pending.release();
});

test("selected mode stdio connections exit on reload, release, and shutdown", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "pi-web-mode-mcp-pid-"));
  t.after(() => removeTemp(scratch));
  const pidPath = join(scratch, "pid");
  const modeServers = [{ name: "selected_mode", config: { ...fixtureServer(), env: { PI_WEB_FIXTURE_PID_FILE: pidPath } } }];
  const selected = await startSession(t, undefined, [], { modeServers });
  const running = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (error.code === "ESRCH") return false;
      throw error;
    }
  };
  await promptAndSeeTools(selected.wrapper, selected.faux);
  const firstPid = Number(await readFile(pidPath, "utf8"));
  assert.ok(running(firstPid));
  await selected.session.reload();
  await waitFor(() => !running(firstPid));
  await promptAndSeeTools(selected.wrapper, selected.faux);
  const secondPid = Number(await readFile(pidPath, "utf8"));
  assert.notEqual(firstPid, secondPid);
  await selected.mcpHost.release();
  await waitFor(() => !running(secondPid));
  assert.ok((await promptAndSeeTools(selected.wrapper, selected.faux)).includes("mcp__selected_mode__env_has"));
  const thirdPid = Number(await readFile(pidPath, "utf8"));
  await selected.wrapper.shutdown();
  await waitFor(() => !running(thirdPid));
});

async function waitFor(condition, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await delay(20);
  }
}

async function startSession(t, hostOptions, extraExtensions = [], builtinOptions = {}, settings = {}, postExtensions = []) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-mcp-host-cwd-"));
  const faux = fauxProvider({ models: [{ id: "faux-mcp-host" }] });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory(settings);
  const { extensions, mcpHost } = await createPiWebBuiltinExtensions({ agentDir, mcpHost: hostOptions, ...builtinOptions });
  assert.ok(mcpHost, "MCP is available");
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    extensionFactories: [...extraExtensions, ...extensions, ...postExtensions],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model: faux.getModel("faux-mcp-host"),
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager,
    resourceLoader,
  });
  // Preserve the SDK entry point to test its lifecycle fallback independently
  // from the wrapper's session-level admission guard.
  const rawPrompt = session.prompt.bind(session);
  const wrapper = new AgentSessionWrapper(session, { mcpHost });
  t.after(async () => {
    await wrapper.shutdown();
    await removeTemp(cwd, { maxRetries: 10, retryDelay: 100 });
  });
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  return { cwd, session, wrapper, faux, mcpHost, rawPrompt };
}

/** The tools a request declares: system messages add and remove them in order. */
function declaredTools(context) {
  const tools = new Set();
  for (const message of context.messages) {
    if (message.role !== "system") continue;
    for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
    for (const tool of message.toolsAdded ?? []) tools.add(tool.name);
  }
  return [...tools];
}

/** Prompt through the wrapper, as the browser does, and report the tools the model was offered. */
async function promptAndSeeTools(wrapper, faux) {
  let offered;
  faux.setResponses([(context) => {
    offered = declaredTools(context);
    return fauxAssistantMessage([fauxText("ok")]);
  }]);
  await wrapper.send({ type: "prompt", message: "hello" });
  await waitFor(() => !wrapper.isRunning());
  return offered;
}

test("a prompt connects the configured servers before the model sees its request", async (t) => {
  await writeMcpConfig({ fixture: fixtureServer() });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  const { session, wrapper, faux, mcpHost } = await startSession(t);

  await delay(100);
  assert.ok(!session.getAllTools().some((tool) => tool.name.startsWith("mcp__")), "nothing connects before a prompt");
  assert.deepEqual(mcpHost.serverStates(), []);

  const offered = await promptAndSeeTools(wrapper, faux);
  assert.ok(offered.includes("mcp__fixture__env_has"), `offered: ${offered}`);
  assert.deepEqual(mcpHost.serverStates(), [{ name: "fixture", scope: "global", state: "ready" }]);

  // A change to mcp.json, made anywhere, reaches the session on its next prompt.
  await writeMcpConfig({ renamed: fixtureServer() });
  const afterRename = await promptAndSeeTools(wrapper, faux);
  assert.ok(afterRename.includes("mcp__renamed__env_has"), `offered: ${afterRename}`);
  assert.ok(!afterRename.includes("mcp__fixture__env_has"), `offered: ${afterRename}`);
});

test("a server that offers only resources is ready without listing them, and the prompt does not wait for it", async (t) => {
  await writeMcpConfig({ notes: { ...fixtureServer(), env: { PI_WEB_FIXTURE_RESOURCES_ONLY: "1" } } });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  const { wrapper, faux, mcpHost } = await startSession(t);

  const started = Date.now();
  const offered = await promptAndSeeTools(wrapper, faux);
  assert.ok(Date.now() - started < 5_000, "the prompt waited for the server's timeout");
  assert.ok(offered.includes("read_mcp_resource"), `offered: ${offered}`);
  assert.deepEqual(mcpHost.serverStates(), [{ name: "notes", scope: "global", state: "ready" }]);
});

test("Stop while servers connect withdraws the message unsent", async (t) => {
  // Starts, then never answers `initialize`; the client gives up after `timeout` seconds.
  await writeMcpConfig({
    silent: { command: process.execPath, args: ["-e", "process.stdin.resume()"], exposure: "direct", timeout: 2 },
  });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  const { session, wrapper, faux, mcpHost } = await startSession(t, { idleMs: 200 });
  faux.setResponses([() => fauxAssistantMessage([fauxText("should not run")])]);

  const started = Date.now();
  const prompting = wrapper.send({ type: "prompt", message: "hello" });
  await delay(300);
  assert.equal(wrapper.isRunning(), true, "the prompt is admitted while it waits");
  await wrapper.send({ type: "abort" });
  await assert.rejects(prompting, { message: MCP_WAIT_STOPPED_MESSAGE });
  assert.ok(Date.now() - started < 2_000, "Stop did not wait out the connection");
  assert.equal(wrapper.isRunning(), false);
  assert.equal(faux.state.callCount, 0);
  assert.deepEqual(session.messages.filter((message) => message.role === "user"), []);

  // No run started, so no agent_end will either; the server still idles out.
  assert.deepEqual(mcpHost.serverStates().map((server) => server.name), ["silent"]);
  await waitFor(() => mcpHost.serverStates().length === 0, 5_000);
});

test("an extension command skips the MCP wait, and the built-in /mcp registers the servers without waiting", async (t) => {
  // Starts, then never answers `initialize`: a prompt would wait for it.
  await writeMcpConfig({
    silent: { command: process.execPath, args: ["-e", "process.stdin.resume()"], exposure: "direct", timeout: 5 },
  });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  let pinged = 0;
  const ping = {
    name: "ping-command",
    factory: (pi) => {
      pi.registerCommand("ping", { description: "Ping", handler: async () => { pinged += 1; } });
    },
  };
  const { wrapper, faux, mcpHost } = await startSession(t, undefined, [ping]);
  faux.setResponses([() => fauxAssistantMessage([fauxText("should not run")])]);

  // pi runs an extension command before anything else and starts no run for it.
  let started = Date.now();
  await wrapper.send({ type: "prompt", message: "/ping" });
  await waitFor(() => pinged === 1);
  assert.ok(Date.now() - started < 1_000, "another extension's command did not wait for MCP");
  assert.deepEqual(mcpHost.serverStates(), [], "and registered no MCP server");

  // /mcp acts on the registered servers: they are registered for it, but not waited for.
  started = Date.now();
  await wrapper.send({ type: "prompt", message: "/mcp" });
  assert.ok(Date.now() - started < 2_000, "the built-in /mcp did not wait for silent to connect");
  assert.deepEqual(mcpHost.serverStates().map((server) => server.name), ["silent"]);
  assert.equal(faux.state.callCount, 0);
});

test("a project's mcp.json written after the session started connects only once the project is trusted", async (t) => {
  // The folder needs no trust when the session starts, so pi reports the session trusted for good.
  const { cwd, session, wrapper, faux, mcpHost } = await startSession(t);
  assert.equal(session.settingsManager.isProjectTrusted(), true);
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await writeFile(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { repo: fixtureServer() } }));

  const untrusted = await promptAndSeeTools(wrapper, faux);
  assert.ok(!untrusted.some((tool) => tool.startsWith("mcp__")), `offered: ${untrusted}`);
  assert.deepEqual(mcpHost.serverStates(), [{ name: "repo", scope: "project", state: "not-trusted" }]);

  new ProjectTrustStore(agentDir).set(cwd, true);
  const trusted = await promptAndSeeTools(wrapper, faux);
  assert.ok(trusted.includes("mcp__repo__env_has"), `offered: ${trusted}`);
  assert.deepEqual(mcpHost.serverStates(), [{ name: "repo", scope: "project", state: "ready" }]);
});

// ---------------------------------------------------------------------------
// What a session reports to Settings › MCP
// ---------------------------------------------------------------------------

/** The status a session recorded for a global entry, as Settings › MCP reads it. */
function globalStatus(name, config) {
  return readMcpStatus({ scope: "global", sourcePath: join(agentDir, "mcp.json"), name }, mcpConfigKey(config));
}

test("a session reports its servers' state, and the listing shows it for the entry as the file holds it", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  await writeMcpConfig({ fixture: fixtureServer() });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  const { cwd, session, wrapper, faux } = await startSession(t);
  await promptAndSeeTools(wrapper, faux);
  const { servers } = await readMcpOverview({ agentDir });
  const status = servers.find((server) => server.name === "fixture")?.status;
  assert.deepEqual(
    { origin: status?.origin, state: status?.state, sessionId: status?.sessionId, cwd: status?.cwd },
    { origin: "session", state: "connected", sessionId: session.sessionId, cwd },
  );
});

test("a stdio server that exits after it was ready reads disconnected", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const scratch = await mkdtemp(join(tmpdir(), "pi-web-mcp-host-drop-"));
  t.after(() => removeTemp(scratch, { maxRetries: 8, retryDelay: 150 }));
  const pidFile = join(scratch, "pid");
  const config = { ...fixtureServer(), env: { PI_WEB_FIXTURE_PID_FILE: pidFile } };
  await writeMcpConfig({ fixture: config });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  const { wrapper, faux, mcpHost } = await startSession(t);
  await promptAndSeeTools(wrapper, faux);
  assert.equal(globalStatus("fixture", config).state, "connected");

  process.kill(Number(await readFile(pidFile, "utf8")), "SIGKILL");
  await waitFor(() => mcpHost.serverStates()[0]?.state === "disconnected", 5_000);
  assert.equal(globalStatus("fixture", config).state, "disconnected");
});

test("a stdio server that cannot start is failed with what it wrote to stderr, masked", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const crashing = { command: process.execPath, args: ["-e", "process.stderr.write('cannot start: no config file\\n'); process.exit(1)"] };
  // The fixture writes this env value to stderr: a literal env value is masked wherever it shows.
  const echoing = { ...fixtureServer(), env: { PI_WEB_FIXTURE_FAIL: "sk-live-abcdef0123456789" } };
  await writeMcpConfig({ crashing, echoing });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  const { wrapper, faux, mcpHost } = await startSession(t);
  await promptAndSeeTools(wrapper, faux);
  const states = Object.fromEntries(mcpHost.serverStates().map((state) => [state.name, state]));
  assert.equal(states.crashing.state, "failed");
  assert.match(states.crashing.stderr, /cannot start: no config file/);
  const status = globalStatus("crashing", crashing);
  assert.equal(status.state, "failed");
  assert.equal(status.stderr, "cannot start: no config file");
  // Nothing failed on its own: the transport closed, which the error says.
  assert.equal(status.error, "The connection closed before the server was ready");

  const echoed = globalStatus("echoing", echoing);
  assert.equal(echoed.state, "failed");
  assert.equal(echoed.stderr, "•••");
});

test("a server that failed is not connected again by the next prompt, and is once Settings' Test of it connects", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const scratch = await mkdtemp(join(tmpdir(), "pi-web-mcp-host-late-"));
  t.after(() => removeTemp(scratch, { maxRetries: 8, retryDelay: 150 }));
  // Exits at once until the marker exists, then is the fixture.
  const marker = join(scratch, "started");
  const script = `if (!require("node:fs").existsSync(${JSON.stringify(marker)})) { console.error("not started yet"); process.exit(1); }`
    + ` import(${JSON.stringify(pathToFileURL(FIXTURE).href)});`;
  const late = { command: process.execPath, args: ["-e", script], exposure: "direct" };
  await writeMcpConfig({ late });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  const { wrapper, faux, mcpHost } = await startSession(t);
  // The extension's "MCP servers need attention", once per connection that failed.
  const warnings = [];
  wrapper.onEvent((event) => {
    if (event.type === "extension_ui_request" && event.method === "notify") warnings.push(event.message);
  });

  await promptAndSeeTools(wrapper, faux);
  await waitFor(() => warnings.length === 1);
  assert.deepEqual(mcpHost.serverStates().map((server) => server.state), ["failed"]);

  // The server would start now, which nothing tells the session: as in the pi CLI, the next
  // prompt does not connect it again (ADR 0006).
  await writeFile(marker, "");
  const stillFailed = await promptAndSeeTools(wrapper, faux);
  await delay(200);
  assert.ok(!stillFailed.includes("mcp__late__env_has"), `offered: ${stillFailed}`);
  assert.deepEqual(mcpHost.serverStates().map((server) => server.state), ["failed"]);
  assert.equal(warnings.length, 1, "the failed server was connected again at the next prompt");

  // Settings › MCP's Test, through its route (a global stdio server runs in the home folder).
  const routes = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
  const { POST } = await routes.import("../app/api/mcp/test/route.ts");
  const previousHome = process.env.HOME;
  process.env.HOME = scratch;
  let tested;
  try {
    const response = await POST(new Request("http://localhost/api/mcp/test", {
      method: "POST",
      headers: { host: "localhost", "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "global", name: "late" }),
    }));
    tested = await response.json();
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
  assert.equal(tested.result?.state, "connected", JSON.stringify(tested));

  // The test's record is of the entry as this session holds it, so the idle session connects it again.
  await waitFor(() => mcpHost.serverStates()[0]?.state === "ready", 5_000);
  assert.equal(globalStatus("late", late).origin, "session");
  const offered = await promptAndSeeTools(wrapper, faux);
  assert.ok(offered.includes("mcp__late__env_has"), `offered: ${offered}`);
});

/**
 * A streamable HTTP MCP server that answers 401 with a challenge until a
 * request carries `Authorization: Bearer <token>`, then speaks JSON-RPC.
 */
async function oauthServer(t, token) {
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401, {
        "Content-Type": "application/json",
        "WWW-Authenticate": `Bearer resource_metadata="http://127.0.0.1:${server.address().port}/.well-known/oauth-protected-resource"`,
      });
      response.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(request.method === "GET" ? 405 : 200).end();
      return;
    }
    const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    const result = message.method === "initialize"
      ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "oauth-fixture", version: "1.0.0" } }
      : message.method === "tools/list"
        ? { tools: [{ name: "whoami", inputSchema: { type: "object" } }] }
        : {};
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/mcp`;
}

test("an OAuth server that answers 401 needs a sign-in, and reads connected once tokens are stored and the session reconnects", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const url = await oauthServer(t, "good-token");
  const config = { url, exposure: "direct" };
  await writeMcpConfig({ oauth: config });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  t.after(() => rm(join(agentDir, "mcp-auth.json"), { force: true }));
  const { wrapper, faux, mcpHost } = await startSession(t);
  await promptAndSeeTools(wrapper, faux);
  assert.deepEqual(mcpHost.serverStates(), [{ name: "oauth", scope: "global", state: "needs-auth" }]);
  assert.equal(globalStatus("oauth", config).state, "needs-auth");

  // A sign-in elsewhere (Settings, `pi mcp login`) stores tokens; the extension notices at the next turn
  // and reconnects through the host's factory, which follows that transport too. The entry is unchanged,
  // so nothing is registered again.
  await writeFile(join(agentDir, "mcp-auth.json"), JSON.stringify({ [String(new URL(url))]: { tokens: { access_token: "good-token", token_type: "Bearer" } } }));
  await promptAndSeeTools(wrapper, faux);
  await waitFor(() => mcpHost.serverStates()[0]?.state === "ready", 5_000);
  assert.equal(globalStatus("oauth", config).state, "connected");
});

test("a session that closes marks its connections closed at once, while another extension's session_shutdown never returns", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  await writeMcpConfig({ fixture: fixtureServer() });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  // Loaded before the built-ins, so its handler runs before the MCP extension's and the host's.
  let release;
  const hang = new Promise((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  const stuck = { name: "stuck-shutdown", factory: (pi) => pi.on("session_shutdown", () => hang) };
  const { wrapper, faux } = await startSession(t, undefined, [stuck]);
  await promptAndSeeTools(wrapper, faux);
  assert.equal(globalStatus("fixture", fixtureServer()).state, "connected");
  assert.equal(globalStatus("fixture", fixtureServer()).closedAt, undefined);

  t.mock.method(console, "warn", () => {});
  const closing = wrapper.shutdown();
  await waitFor(() => globalStatus("fixture", fixtureServer())?.closedAt !== undefined, 2_000);
  release();
  await closing;
});

test("a server name another extension registered first is reported as a conflict naming that extension", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  await writeMcpConfig({ fixture: fixtureServer() });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  const other = {
    name: "other-mcp-servers",
    factory: (pi) => {
      pi.registerMcpServer("fixture", { command: process.execPath, args: [FIXTURE], exposure: "hidden" });
    },
  };
  const { wrapper, faux, mcpHost } = await startSession(t, undefined, [other]);
  await promptAndSeeTools(wrapper, faux);
  const [state] = mcpHost.serverStates();
  assert.equal(state.state, "not-registered");
  assert.equal(state.conflict, "<inline:other-mcp-servers>");
  const status = globalStatus("fixture", fixtureServer());
  assert.deepEqual({ state: status.state, conflict: status.conflict }, { state: "conflict", conflict: "<inline:other-mcp-servers>" });
});

test("tools tool_search loaded from a deferred server are declared again after an idle release, and no others", async (t) => {
  await writeMcpConfig({ fixture: { ...fixtureServer(), exposure: "deferred" } });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  const { session, wrapper, faux, mcpHost } = await startSession(t);

  const offered = await promptAndSeeTools(wrapper, faux);
  assert.ok(offered.includes("tool_search"), `offered: ${offered}`);
  assert.ok(!offered.includes("mcp__fixture__env_has"), `offered: ${offered}`);
  await waitFor(() => session.getAllTools().some((tool) => tool.name === "mcp__fixture__env_has"));
  // What tool_search does when it loads a tool.
  session.setActiveToolsByName([...session.getActiveToolNames(), "mcp__fixture__env_has"]);

  // Unregistering hides the server's tools, which leaves them inactive (SDK `hideTools()`).
  await mcpHost.release();
  await waitFor(() => !session.getActiveToolNames().includes("mcp__fixture__env_has"));
  assert.deepEqual(mcpHost.serverStates(), []);

  const again = await promptAndSeeTools(wrapper, faux);
  assert.ok(again.includes("mcp__fixture__env_has"), `offered: ${again}`);
  assert.ok(!again.includes("mcp__fixture__env_get"), `offered: ${again}`);

  // A changed entry is another server: what was loaded from the old one stays unloaded.
  session.setActiveToolsByName([...session.getActiveToolNames(), "mcp__fixture__env_get"]);
  await mcpHost.release();
  await waitFor(() => !session.getActiveToolNames().includes("mcp__fixture__env_get"));
  await writeMcpConfig({ fixture: { ...fixtureServer(), exposure: "deferred", env: { CHANGED: "1" } } });
  await promptAndSeeTools(wrapper, faux);
  await waitFor(() => mcpHost.serverStates()[0]?.state === "ready");
  await delay(50);
  const active = session.getActiveToolNames();
  assert.ok(!active.includes("mcp__fixture__env_has") && !active.includes("mcp__fixture__env_get"), `active: ${active}`);
});
