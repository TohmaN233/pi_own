import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, rmdir, stat, utimes, writeFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { attachHostCapabilities, attachWorkerCapabilities } from "../../../mode-packs/ohmygame/capabilities/runtime-capabilities.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { registerOhMyGameCapabilities, getOhMyGameCapabilities, unregisterOhMyGameCapabilities, ohMyGameModeServers } = await jiti.import("./ohmygame-capabilities.ts");
const { wrapOhMyGameMcpTransport } = await jiti.import("./ohmygame-capabilities-mcp.ts");

async function setup(t, { selected = true, failSnapshot = false, disabled = [], upstream = false, withSkill = false, persistent = false } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "ohmygame-capabilities-"));
  const file = join(cwd, "game.txt");
  await writeFile(file, "before");
  const calls = [];
  let authorized = true;
  const faux = fauxProvider({ models: [{ id: "game-bridge-faux" }, { id: "game-bridge-other" }] });
  let sessionManager = persistent ? SessionManager.create(cwd, join(cwd, "sessions")) : SessionManager.inMemory(cwd);
  const id = sessionManager.getSessionId();
  const binding = {
    sessionId: id, workspacePath: cwd,
    snapshot: { profileId: "game", role: "general", mode: "general", instructions: [], tools: [], resources: [{ kind: "extension", id: "ohmygame.project-capabilities", enabled: selected }], packageContentHash: "sha256:game-package", contentHash: "sha256:snapshot" },
    descriptor: { version: 1, id: "cap-1", workspacePath: cwd,
      tools: [{ name: "game_write", label: "game write", description: "writes game file", parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false } }],
      skills: [], instructions: ["This session is the current game project."], mcp: { mcpServers: {} } },
    disabledToolNames: () => disabled, allowedPluginRoots: () => [],
    assertCurrent() { if (!authorized) throw new Error("lease revoked"); },
    client: {
      async execute(_id, name, callId, params, _signal, onUpdate) {
        calls.push(["execute", name, callId, params]);
        onUpdate?.({ content: [{ type: "text", text: "writing" }], details: { progress: 1 } });
        await writeFile(file, params.value);
        return { content: [{ type: "text", text: "written" }], details: { saved: true } };
      },
      async snapshot() { calls.push(["snapshot", await readFile(file, "utf8")]); if (failSnapshot) throw new Error("snapshot disk failure"); return "a".repeat(40); },
      async turnNotice() {},
      async guardMcp() {}, async filterMcpTools(_id, _server, names) { return names; }, async release() {},
    },
  };
  let skillFile;
  if (withSkill) {
    const plugin = join(cwd, "authorized-plugin");
    await mkdir(plugin);
    skillFile = join(plugin, "SKILL.md");
    await writeFile(skillFile, "---\nname: game-project\ndescription: Work on this game project\n---\nUse the selected game tools.\n");
    binding.descriptor.skills = [{ path: skillFile }];
    binding.allowedPluginRoots = () => [plugin];
  }
  let checkpointStore;
  let project;
  if (upstream) {
    const source = new URL("../runtime/ohmygame-source/f353687d74adb31044cbeaae5d7a16615be24253/dist/daemon/", import.meta.url);
    const { createAgentTools } = await import(new URL("agent-tools.js", source));
    const { CheckpointStore } = await import(new URL("checkpoints.js", source));
    const { createNodeCodebase, createPlayableStarterCodebase } = await import(new URL("playable-codebase.js", source));
    const { readWorkspaceNotice } = await import(new URL("workspace-notice.js", source));
    const workspacePath = join(cwd, "workspace");
    await mkdir(workspacePath);
    project = { id: "test-project", name: "Game", type: "interactive-story", workspacePath, storagePath: join(cwd, "storage") };
    await mkdir(project.storagePath);
    await createNodeCodebase(workspacePath, createPlayableStarterCodebase("Game", { width: 1280, height: 720 }));
    checkpointStore = new CheckpointStore();
    const tools = createAgentTools(project, {}, {}).filter((tool) => ["update_plan", "playable_add_node"].includes(tool.name));
    const host = new EventEmitter(); const worker = new EventEmitter();
    for (const [a, b] of [[host, worker], [worker, host]]) {
      a.connected = true;
      a.send = (message, done) => { queueMicrotask(() => b.emit("message", structuredClone(message))); done?.(); };
    }
    const service = attachWorkerCapabilities(worker);
    binding.descriptor = await service.register({ workspacePath, tools, resolvePluginSkills: async () => [], mcpConfig: { mcpServers: {} }, guardMcp: async () => undefined, guardTool: async () => {},
      snapshotBeforeMessage: () => checkpointStore.snapshot(project), turnNotice: () => readWorkspaceNotice(project) });
    binding.workspacePath = workspacePath;
    binding.client = attachHostCapabilities(host, { validate: binding.assertCurrent });
    t.after(async () => { binding.client.close(); await service.close(); });
  }
  t.after(async () => {
    unregisterOhMyGameCapabilities(id);
    const local = relative(resolve(tmpdir()), resolve(cwd));
    assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
    await rm(cwd, { recursive: true, force: true });
  });
  const capabilities = await registerOhMyGameCapabilities(binding);
  const settingsManager = SettingsManager.inMemory({ packages: [] });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: capabilities.extensionFactories, additionalSkillPaths: capabilities.skillPaths });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const modelRuntime = await ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const sessions = [];
  const openSession = async () => {
    const { session } = await createAgentSession({ cwd, agentDir: cwd, modelRuntime, model: faux.getModel("game-bridge-faux"), resourceLoader, settingsManager, sessionManager, noTools: "builtin" });
    capabilities.installGuard(session);
    await session.bindExtensions({ mode: "rpc" });
    capabilities.verifyLoaded(session);
    sessions.push(session);
    return session;
  };
  const session = await openSession();
  t.after(() => { for (const item of sessions) item.dispose(); });
  return { binding, session, calls, faux, file, capabilities, checkpointStore, project, skillFile, async reopen() {
    sessions.at(-1).dispose();
    if (persistent) sessionManager = SessionManager.open(sessionManager.getSessionFile());
    await resourceLoader.reload();
    return openSession();
  }, revoke() { authorized = false; } };
}

test("selected game resource registers in real Pi 1.5 and checkpoints the actual pre-write file", async (t) => {
  const { session, calls, faux, file } = await setup(t);
  const events = [];
  session.subscribe((event) => events.push(event));
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("game_write", { value: "after" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("done")]),
  ]);
  await session.prompt("update the game");
  assert.equal(await readFile(file, "utf8"), "after");
  assert.deepEqual(calls[0], ["snapshot", "before"]);
  assert.equal(calls[1][1], "game_write");
  assert.ok(events.some((event) => event.type === "tool_execution_update"));
  const entries = session.sessionManager.getBranch();
  const checkpoint = entries.findIndex((entry) => entry.type === "custom" && entry.customType === "ohmygame-checkpoint");
  const user = entries.findIndex((entry) => entry.type === "message" && entry.message.role === "user");
  assert.ok(checkpoint >= 0 && checkpoint < user);
  assert.equal(entries[checkpoint].data.commit, "a".repeat(40));
});

test("an in-flight checkpoint finishes during owner drain while new provider and tool work is fenced", async (t) => {
  const { binding, session } = await setup(t);
  let closing = false, permits = 0, continueSnapshot, enteredSnapshot;
  const entered = new Promise((resolve) => { enteredSnapshot = resolve; });
  const barrier = new Promise((resolve) => { continueSnapshot = resolve; });
  binding.assertCurrent = () => { if (closing) throw new Error("owner closing"); };
  binding.assertExecution = () => { if (closing) throw new Error("owner closing"); };
  binding.acquireFinalization = () => { permits++; return () => { permits--; }; };
  binding.assertFinalization = () => { if (permits !== 1) throw new Error("checkpoint finalization has no bound permit"); };
  binding.client.snapshot = async () => { enteredSnapshot(); await barrier; return "a".repeat(40); };
  const running = session.prompt("checkpoint before the owner closes");
  await entered;
  assert.equal(permits, 1);
  closing = true;
  continueSnapshot();
  await assert.rejects(running, /owner closing/u);
  assert.equal(permits, 0);
  assert.ok(session.sessionManager.getEntries().some((entry) => entry.type === "custom" && entry.customType === "ohmygame-checkpoint" && entry.data.commit === "a".repeat(40)));
  await assert.rejects(session.prompt("new work after closing"), /owner closing/u);
});

test("a late old-conversation cleanup cannot remove a replacement capability binding", async (t) => {
  const { binding } = await setup(t);
  const replacement = await registerOhMyGameCapabilities({ ...binding, descriptor: { ...binding.descriptor, id: "replacement-capability" } });
  unregisterOhMyGameCapabilities(binding.sessionId, binding.descriptor.id);
  assert.equal(getOhMyGameCapabilities(binding.sessionId, binding.workspacePath, binding.snapshot), replacement);
  unregisterOhMyGameCapabilities(binding.sessionId, "replacement-capability");
  assert.equal(getOhMyGameCapabilities(binding.sessionId, binding.workspacePath, binding.snapshot), undefined);
});

test("unselected resources, Host-disabled tools and revoked leases preserve permissions", async (t) => {
  const unselected = await setup(t, { selected: false });
  assert.deepEqual(unselected.capabilities.toolNames, []);
  assert.deepEqual(unselected.capabilities.skillPaths, []);
  assert.deepEqual(unselected.capabilities.modeServers, []);
  assert.deepEqual(unselected.capabilities.extensionFactories.map((item) => item.name), ["ohmygame.checkpoints"]);
  unselected.faux.setResponses([fauxAssistantMessage([fauxText("done")])]);
  await unselected.session.prompt("keep optional tools off");
  assert.ok(unselected.session.sessionManager.getBranch().some((entry) => entry.type === "custom" && entry.customType === "ohmygame-checkpoint" && entry.data.commit));
  assert.equal(unselected.session.getAllTools().some((tool) => tool.name === "game_write"), false);
  const result = await setup(t, { disabled: ["game_write"] });
  assert.deepEqual(result.capabilities.toolNames, []);
  assert.equal(result.session.getAllTools().some((tool) => tool.name === "game_write"), false);
  result.revoke();
  await assert.rejects(result.session.prompt("should fail"), /lease revoked/);
});

test("checkpoint failures retain no-checkpoint sentinel and stop before tools/provider", async (t) => {
  const { session, calls, faux, file } = await setup(t, { failSnapshot: true });
  // Editing an earlier user message can leave its checkpoint as the leaf.
  // The replacement message must never inherit that valid previous snapshot.
  session.sessionManager.appendCustomEntry("ohmygame-checkpoint", { version: 1, commit: "b".repeat(40) });
  faux.setResponses([fauxAssistantMessage([fauxToolCall("game_write", { value: "after" })], { stopReason: "toolUse" })]);
  await assert.rejects(session.prompt("update the game"), /snapshot disk failure/);
  assert.equal(await readFile(file, "utf8"), "before");
  assert.equal(calls.filter(([kind]) => kind === "execute").length, 0);
  const markers = session.sessionManager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === "ohmygame-checkpoint");
  assert.equal(markers.length, 2);
  assert.deepEqual(markers.at(-1)?.data, { version: 1 });
});

test("native Connections mapping preserves switches/timeouts and refuses grant-sensitive unsupported options", () => {
  assert.deepEqual(ohMyGameModeServers({ mcpServers: { selected: { command: "local-mcp", disabled: false, requestTimeoutMs: 2500 } } }),
    [{ name: "selected", config: { command: "local-mcp", enabled: true, timeout: 2.5 } }]);
  assert.equal(ohMyGameModeServers({ mcpServers: { restricted: { url: "http://localhost/mcp", includeTools: ["safe"] } } }).length, 1);
  assert.throws(() => ohMyGameModeServers({ mcpServers: { restricted: { url: "http://localhost/mcp", approveTools: ["safe"] } } }), /unsupported.*approveTools/);
  assert.throws(() => ohMyGameModeServers({ mcpServers: { invalid: { command: 1 } } }), /Invalid/);
  assert.throws(() => ohMyGameModeServers({ mcpServers: { invalid: { url: "ftp://allowed.example/mcp", allowedOrigins: ["ftp://allowed.example"] } } }), /origin grant/);
  assert.throws(() => ohMyGameModeServers({ mcpServers: { invalid: { url: "https://allowed.example/mcp", allowedOrigins: ["https://allowed.example"], oauth: { clientId: "unauthorized" } } } }), /conflicts with oauth/);
});

test("a selected Connection cannot start with a cwd outside the authorized project or plugin roots", async (t) => {
  const { binding } = await setup(t);
  const capabilities = await registerOhMyGameCapabilities({ ...binding, descriptor: { ...binding.descriptor, id: "cwd-check",
    mcp: { mcpServers: { selected: { command: "unused" } } } } });
  const fake = { send: async () => {}, onMessage() {}, close: async () => {} };
  const create = capabilities.wrapModeTransport(() => fake);
  assert.throws(() => create({ name: "selected", config: { command: "unused", cwd: ".." } }, binding.workspacePath), /outside Host-authorized/u);
  assert.ok(create({ name: "selected", config: { command: "unused", cwd: "." } }, binding.workspacePath));
});

test("actual upstream TypeBox factories execute through transport in Pi 1.5 with restorable real snapshots", async (t) => {
  const { session, faux, project, checkpointStore } = await setup(t, { upstream: true });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("update_plan", { plan: [{ step: "Add an ending", status: "in_progress" }] })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("playable_add_node", { preset: "ending", id: "test-ending", title: "The End" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("done")]),
  ]);
  await session.prompt("add an ending");
  const graph = JSON.parse(await readFile(join(project.workspacePath, "graph.json"), "utf8"));
  assert.ok(graph.nodes.some((node) => node.id === "test-ending"));
  const entries = session.sessionManager.getBranch();
  const marker = entries.find((entry) => entry.type === "custom" && entry.customType === "ohmygame-checkpoint");
  assert.match(marker.data.commit, /^[a-f0-9]{40}$/u);
  await checkpointStore.restore(project, marker.data.commit);
  const restored = JSON.parse(await readFile(join(project.workspacePath, "graph.json"), "utf8"));
  assert.equal(restored.nodes.some((node) => node.id === "test-ending"), false);
  assert.ok(entries.some((entry) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "update_plan" && !entry.message.isError));
});

test("native MCP transport filters discovery, blocks ungranted calls and rechecks revocation", async () => {
  const inbound = new EventEmitter();
  const sent = [];
  const transport = { async send(message) { sent.push(message); }, async start() {}, async close() {}, onMessage(listener) { inbound.on("message", listener); return () => inbound.off("message", listener); }, onError() { return () => {}; }, onClose() { return () => {}; } };
  let revoked = false;
  const client = { async guardMcp() { return revoked ? "connection disabled" : undefined; }, async filterMcpTools(_id, _server, names) { return names.filter((name) => ["safe", "read_public"].includes(name)); } };
  const wrapped = wrapOhMyGameMcpTransport(() => transport, { id: "cap", mcp: { mcpServers: { selected: { command: "unused", includeTools: ["safe"] } } } }, client, () => {}, () => {})({ name: "selected", config: { command: "unused" } }, process.cwd());
  const result = new Promise((resolve) => wrapped.onMessage(resolve));
  await wrapped.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  inbound.emit("message", { jsonrpc: "2.0", id: 1, result: { tools: [{ name: "safe" }, { name: "unsafe" }] } });
  assert.deepEqual((await result).result.tools, [{ name: "safe" }]);
  await assert.rejects(wrapped.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "unsafe" } }), /grants deny/);
  await assert.rejects(wrapped.send({ jsonrpc: "2.0", id: "resource", method: "resources/read", params: { uri: "file:///private" } }), /never admitted/);
  const resourceResult = new Promise((resolve) => wrapped.onMessage((message) => { if (message.id === "resource-list") resolve(message); }));
  await wrapped.send({ jsonrpc: "2.0", id: "resource-list", method: "resources/list" });
  inbound.emit("message", { jsonrpc: "2.0", id: "resource-list", result: { resources: [{ name: "Public", uri: "file:///public" }, { name: "Private", uri: "file:///private" }] } });
  assert.deepEqual((await resourceResult).result.resources, [{ name: "Public", uri: "file:///public" }]);
  await wrapped.send({ jsonrpc: "2.0", id: "resource-read", method: "resources/read", params: { uri: "file:///public" } });
  await assert.rejects(wrapped.send({ jsonrpc: "2.0", id: "resource-denied", method: "resources/read", params: { uri: "file:///private" } }), /grants deny/);
  await wrapped.send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "safe" } });
  assert.equal(sent.some((message) => message.id === 2), false);
  revoked = true;
  await assert.rejects(wrapped.send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "safe" } }), /connection disabled/);
});

test("literal plugin env avoids command evaluation and HTTP grants prohibit redirects and OAuth", async () => {
  const client = { async guardMcp() {}, async filterMcpTools(_id, _server, names) { return names; } };
  const literal = { name: "literal", config: { command: "unused", env: { TOKEN: "!must-never-run", RAW: "${SENSITIVE}" } } };
  const modeDataDir = resolve("isolated-ohmygame-data");
  const previousSecret = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "host-secret-must-not-leak";
  let stdio;
  try {
    stdio = wrapOhMyGameMcpTransport(() => { throw new Error("base must not evaluate literal values"); }, { id: "cap", mcp: { mcpServers: { literal: { ...literal.config, literalEnv: true } } } }, client, () => {}, () => {}, modeDataDir)(literal, process.cwd());
  } finally {
    if (previousSecret === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousSecret;
  }
  assert.equal(stdio.options.env.TOKEN, "!must-never-run");
  assert.equal(stdio.options.env.RAW, "${SENSITIVE}");
  assert.equal(stdio.options.env.OPENAI_API_KEY, undefined);
  assert.equal(stdio.options.env.HOME, join(modeDataDir, "home"));
  assert.equal(stdio.options.env.OHMYGAME_DATA_DIR, modeDataDir);
  assert.equal(stdio.options.inheritEnv, false);
  const http = wrapOhMyGameMcpTransport(() => { throw new Error("base must not evaluate plugin headers"); }, { id: "cap", mcp: { mcpServers: { restricted: { url: "https://allowed.example/mcp", allowedOrigins: ["https://allowed.example"] } } } }, client, () => {}, () => {})({ name: "restricted", config: { url: "https://allowed.example/mcp", headers: { Token: "${LITERAL}" } } }, process.cwd(), { token: async () => { throw new Error("OAuth must remain disabled"); } });
  assert.equal(http.options.authProvider, undefined);
  assert.equal(http.options.headers.Token, "${LITERAL}");
  await assert.rejects(http.options.fetch("https://other.example/mcp"), /escaped/);
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async (_url, options) => { assert.equal(options.redirect, "manual"); return new Response("ok"); };
    assert.equal((await http.options.fetch(new Request("https://allowed.example/mcp"))).status, 200);
    await assert.rejects(http.options.fetch(new Request("https://other.example/mcp")), /escaped/);
    globalThis.fetch = async () => new Response("redirect", { status: 302, headers: { location: "https://other.example/mcp" } });
    await assert.rejects(http.options.fetch("https://allowed.example/mcp"), /forbidden redirect/);
  } finally { globalThis.fetch = original; }
});

test("MCP pagination keeps one inventory, relisting replaces it and cancelled discovery stays unpublished", async () => {
  const inbound = new EventEmitter();
  const responses = [];
  let filterDone;
  let delay = false;
  const client = { async guardMcp() {}, async filterMcpTools(_id, _server, names) {
    if (delay) await new Promise((resolve) => { filterDone = resolve; });
    return names;
  } };
  const transport = { async send() {}, async close() {}, onMessage(listener) { inbound.on("message", listener); return () => inbound.off("message", listener); } };
  const wrapped = wrapOhMyGameMcpTransport(() => transport, { id: "cap", mcp: { mcpServers: { selected: { command: "unused" } } } }, client, () => {}, () => {})({ name: "selected", config: { command: "unused" } }, process.cwd());
  wrapped.onMessage((message) => responses.push(message));
  const page = async (id, name, cursor) => {
    await wrapped.send({ jsonrpc: "2.0", id, method: "tools/list", ...(cursor ? { params: { cursor } } : {}) });
    inbound.emit("message", { jsonrpc: "2.0", id, result: { tools: [{ name }] } });
    await new Promise(setImmediate);
  };
  await page(1, "first"); await page(2, "second", "next");
  await wrapped.send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "first" } });
  await page(4, "replacement");
  await assert.rejects(wrapped.send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "first" } }), /never admitted/);
  const controller = new AbortController();
  await wrapped.send({ jsonrpc: "2.0", id: 6, method: "tools/list" }, { signal: controller.signal });
  delay = true;
  inbound.emit("message", { jsonrpc: "2.0", id: 6, result: { tools: [{ name: "cancelled" }] } });
  controller.abort(); filterDone();
  await new Promise(setImmediate);
  assert.equal(responses.some((message) => message.id === 6), false);
  await wrapped.close();
});

test("selected plugin Skills are truly loaded and content drift invalidates the old binding", async (t) => {
  const { session, capabilities, skillFile, binding } = await setup(t, { withSkill: true });
  assert.ok(session.resourceLoader.getSkills().skills.some((skill) => skill.name === "game-project"));
  capabilities.verifyLoaded(session);
  const originalRead = fs.readFileSync;
  let repeatedReads = 0;
  fs.readFileSync = function (path, ...args) {
    if (path === skillFile) repeatedReads += 1;
    return originalRead.call(this, path, ...args);
  };
  syncBuiltinESMExports();
  try {
    capabilities.assertHealthy(); capabilities.assertHealthy();
    assert.equal(repeatedReads, 0, "unchanged Skills are not re-read and rehashed on every tool check");
  } finally { fs.readFileSync = originalRead; syncBuiltinESMExports(); }
  const original = await readFile(skillFile);
  const time = await stat(skillFile);
  const modified = Buffer.from(original);
  modified[modified.length - 2] ^= 1;
  await writeFile(skillFile, modified);
  await utimes(skillFile, time.atime, time.mtime);
  assert.throws(() => capabilities.verifyLoaded(session), /Skill changed/);
  await assert.rejects(session.prompt("old snapshot must fail"), /Skill changed/);
  binding.allowedPluginRoots = () => [];
  await assert.rejects(registerOhMyGameCapabilities(binding), /escaped/);
});

test("Host-authorized model/thinking changes preserve capability permission pins while resource changes fail", async (t) => {
  const { session, capabilities, binding, faux } = await setup(t);
  const model = faux.getModel("game-bridge-other");
  await session.setModel(model);
  session.setThinkingLevel("high");
  const changedSettings = { ...binding.snapshot, provider: model.provider, model: model.id, thinkingLevel: "high", resourceSnapshotId: "new-settings-snapshot", contentHash: "new-settings-hash" };
  assert.equal(getOhMyGameCapabilities(binding.sessionId, binding.workspacePath, changedSettings), capabilities);
  capabilities.verifyLoaded(session);
  assert.throws(() => getOhMyGameCapabilities(binding.sessionId, binding.workspacePath, { ...changedSettings, resources: [] }), /another Host workspace or snapshot/);
  assert.throws(() => getOhMyGameCapabilities(binding.sessionId, binding.workspacePath, { ...changedSettings, instructions: ["new authority"] }), /another Host workspace or snapshot/);
});

test("real workspace restore notice refreshes each turn and survives a persisted Host session reopen with optional tools off", async (t) => {
  const { session, project, faux, reopen, capabilities } = await setup(t, { upstream: true, selected: false, persistent: true });
  const source = new URL("../runtime/ohmygame-source/f353687d74adb31044cbeaae5d7a16615be24253/dist/daemon/workspace-notice.js", import.meta.url);
  const { writeWorkspaceNotice } = await import(source);
  const prompts = [];
  const answer = (context) => { prompts.push(getCurrentSystemPrompt(context.messages)); return fauxAssistantMessage([fauxText("done")]); };
  await writeWorkspaceNotice(project, "Restored the first workspace version.");
  faux.setResponses([answer]);
  await session.prompt("inspect restored files");
  assert.match(prompts[0], /Workspace restore notice \(inspect current files before continuing\):\nRestored the first workspace version\./u);
  assert.equal(prompts[0].includes("[workspace-version:"), false);
  await writeWorkspaceNotice(project, "Restored a newer workspace version.");
  faux.setResponses([answer]);
  await session.prompt("inspect latest files");
  assert.match(prompts[1], /Restored a newer workspace version\./u);
  assert.equal(prompts[1].includes("Restored the first workspace version."), false);
  const id = session.sessionId;
  const restored = await reopen();
  assert.equal(restored.sessionId, id);
  assert.ok(restored.messages.some((message) => message.role === "user"));
  faux.setResponses([answer]);
  await restored.prompt("continue the restored conversation");
  assert.match(prompts[2], /Restored a newer workspace version\./u);
  assert.deepEqual(capabilities.toolNames, []);
});

test("workspace notice read failure stops the real SDK before provider or tool execution and preserves the failure", async (t) => {
  const { session, project, faux, file, capabilities } = await setup(t, { upstream: true });
  const noticePath = join(project.storagePath, "workspace-restore-notice.txt");
  // A directory in place of the notice file makes the actual upstream reader fail.
  await mkdir(noticePath);
  const providerCalls = faux.state.callCount;
  faux.setResponses([fauxAssistantMessage([fauxToolCall("playable_add_node", { preset: "ending", id: "must-not-write" })], { stopReason: "toolUse" })]);
  await assert.rejects(session.prompt("must stop before using a provider"), /EISDIR|illegal operation|directory/iu);
  assert.equal(faux.state.callCount, providerCalls);
  const graph = JSON.parse(await readFile(join(project.workspacePath, "graph.json"), "utf8"));
  assert.equal(graph.nodes.some((node) => node.id === "must-not-write"), false);
  await assert.rejects(session.getToolDefinition("playable_add_node").execute("blocked", { preset: "ending", id: "still-blocked" }), /EISDIR|illegal operation|directory/iu);
  assert.throws(() => capabilities.assertHealthy(), /EISDIR|illegal operation|directory/iu);
  await rmdir(noticePath); // Non-recursive removal of this known empty test directory.
  faux.setResponses([fauxAssistantMessage([fauxText("recovered")])]);
  await session.prompt("retry after repairing the notice file");
  assert.equal(faux.state.callCount, providerCalls + 1);
});
