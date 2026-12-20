import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { hashRawInput, hashSubmittedInput } from "../../../mode-packs/ohmygame/runtime/background-job-contract.mjs";

test("the real Host candidate loads only selected game capabilities and preserves checkpoint binding on restart", { timeout: 90_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-ohmygame-host-candidate-"));
  const cwd = join(root, "project"), agent = join(root, "agent"), skills = join(root, "skills");
  mkdirSync(cwd); mkdirSync(agent); cpSync(new URL("../../../skills/", import.meta.url), skills, { recursive: true });
  const plugin = join(root, "authorized-game-plugin"), gameSkill = join(plugin, "skills", "game-fixture");
  mkdirSync(gameSkill, { recursive: true });
  writeFileSync(join(gameSkill, "SKILL.md"), "---\nname: game-fixture\ndescription: Exercise the selected game project skill.\n---\n\nUse the game fixture.\n");
  const commonPlugins = process.env.PI_OWN_GAME_TEST_COMMON_PLUGINS === "1";
  writeFileSync(join(agent, "host-plugins.json"), JSON.stringify({ "pi-caw": commonPlugins, "pi-subagents": commonPlugins, "pi-context-usage": false }));
  const overrides = { PI_SKILLS_DIR: skills, PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"),
    PI_MODE_PACK_STORE_PATH: join(root, "mode-packs.json"), PI_LEARNING_HARNESS_DIR: join(root, "harness"),
    ANTHROPIC_API_KEY: "offline-game-fixture", PI_OFFLINE: "1" };
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  const priorStartup = globalThis.__piStartupConfig;
  Object.assign(process.env, overrides);
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  const { createPortableModePackage } = await jiti.import("../../../packages/mode-pack-host/src/index.ts");
  const { importPortableModePackage } = await jiti.import("./portable-mode-pack-service.ts");
  const { ModePackStore } = await jiti.import("./mode-pack-store.ts");
  const rpc = await jiti.import("./rpc-manager.ts");
  const { resolveSessionPath } = await jiti.import("./session-reader.ts");
  const { registerOhMyGameCapabilities, unregisterOhMyGameCapabilities } = await jiti.import("./ohmygame-capabilities.ts");
  const { parseStartupConfig } = await jiti.import("./startup-config.ts");
  const { runOhMyGameBackgroundInput } = await jiti.import("./ohmygame-background-input.ts");
  globalThis.__piStartupConfig = parseStartupConfig("all");
  let sessionId;
  t.after(async () => {
    for (const wrapper of globalThis.__piSessions?.values() ?? []) await wrapper.shutdown();
    if (sessionId) unregisterOhMyGameCapabilities(sessionId);
    globalThis.__piLearningHarness?.close(); globalThis.__piLearningHarness = undefined;
    globalThis.__piStartupConfig = priorStartup;
    for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value;
    const local = relative(resolve(tmpdir()), resolve(root));
    assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
    rmSync(root, { recursive: true, force: true });
  });
  const bytes = Buffer.from("export default function marker() {}\n");
  const file = { path: "resources/extension/ohmygame.project-capabilities/index.mjs", bytes: bytes.length,
    contentHash: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, base64: bytes.toString("base64") };
  const htmlBytes = Buffer.from("<!doctype html><title>Game fixture</title>\n");
  const html = { path: "frontend/index.html", bytes: htmlBytes.length,
    contentHash: `sha256:${createHash("sha256").update(htmlBytes).digest("hex")}`, base64: htmlBytes.toString("base64") };
  const archive = createPortableModePackage({ moduleId: "custom.ohmygame", definition: {
    version: 1, modePackId: "custom.ohmygame", revision: 1, title: "Game fixture", description: "offline Host integration",
    category: "creative", role: "general", runtimeMode: "general", provider: null, model: null,
    thinkingLevel: "medium", externalKnowledgePolicy: "allow", courseRequired: false, tools: ["read"],
    components: [{ type: "plugin", id: "ohmygame.project-capabilities", required: false, enabled: true, version: "1.0.0", contentHash: file.contentHash }],
    systemPrompt: "Game fixture.", instructions: [],
  }, resources: [{ kind: "extension", id: "ohmygame.project-capabilities", delivery: "system-instruction", contentHash: file.contentHash,
    source: { type: "bundled", path: file.path } }], files: [file, html],
    frontend: { entry: html.path, assets: [{ path: html.path, contentHash: html.contentHash, bytes: html.bytes }] }, projectCapabilities: [],
    targetPlatform: { os: process.platform, arch: process.arch }, externalDependencies: [] });
  await importPortableModePackage(archive, cwd);
  const { snapshot } = await new ModePackStore().resolve("custom.ohmygame", cwd);
  sessionId = rpc.createPersistedGenericSession(cwd, "game conversation", snapshot);
  const path = await resolveSessionPath(sessionId);
  const persisted = SessionManager.open(path, undefined);
  persisted.appendCustomEntry("pi-web-ohmygame-conversation-binding", { projectId: "game", conversationId: sessionId });
  await assert.rejects(rpc.startRpcSession(sessionId, path, undefined), /authenticated game workspace/u);
  const calls = [];
  const binding = { sessionId, workspacePath: cwd, snapshot,
    descriptor: { version: 1, id: "host-candidate", workspacePath: cwd,
      tools: [{ name: "game_write", label: "Game write", description: "Test game tool", parameters: { type: "object", properties: {}, additionalProperties: false } }],
      skills: [{ path: gameSkill }], pluginRoots: [plugin], instructions: ["Game fixture context."], mcp: { mcpServers: {} } },
    disabledToolNames: () => [], allowedPluginRoots: () => [plugin], assertCurrent() {},
    client: { async execute(_id, name) { calls.push(name); return { content: [{ type: "text", text: "ok" }] }; },
      async snapshot() { calls.push("checkpoint"); return "a".repeat(40); }, async turnNotice() {}, async guardMcp() {},
      async filterMcpTools(_id, _server, names) { return names; }, async release() {} },
  };
  await assert.rejects(registerOhMyGameCapabilities({ ...binding, allowedPluginRoots: () => [] }), /plugin root escaped/u);
  await registerOhMyGameCapabilities(binding);
  const first = await rpc.startRpcSession(sessionId, path, undefined);
  assert.ok(first.session.inner.getActiveToolNames().includes("game_write"));
  assert.ok(first.session.inner.resourceLoader.getSkills().skills.some((skill) => skill.name === "game-fixture"));
  const commonToolNames = first.session.inner.getAllTools().map((tool) => tool.name);
  assert.equal(commonToolNames.includes("subagent"), commonPlugins, "game mode must follow the Host subagent setting");
  assert.equal(commonToolNames.includes("caw"), commonPlugins, "game mode must follow the Host CAW setting");
  const originalModel = first.session.inner.model;
  assert.ok(originalModel, "the offline Host fixture needs a saved model for restart");
  const faux = fauxProvider({ models: [{ id: "game-host-faux" }] });
  first.session.inner.modelRuntime.registerNativeProvider(faux.provider);
  await first.session.inner.setModel(faux.getModel("game-host-faux"));
  faux.setResponses([fauxAssistantMessage([fauxToolCall("game_write", {})], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("done")])]);
  await first.session.inner.prompt("exercise the selected project tool");
  assert.deepEqual(calls, ["checkpoint", "game_write"]);
  const backgroundText = "exercise the durable background input barrier";
  const backgroundJob = { jobId: "fixture-job", executionId: "fixture-execution", ownerSessionId: "fixture-owner", projectId: "game", conversationId: sessionId, piSessionId: sessionId,
    turnId: "fixture-turn", prompt: backgroundText, rawInputHash: hashRawInput(backgroundText), submittedInputHash: hashSubmittedInput(backgroundText),
    submittedInput: { text: backgroundText, images: [] } };
  const stages = [];
  faux.setResponses([fauxAssistantMessage([fauxText("background done")])]);
  await runOhMyGameBackgroundInput({ binding: { sessionId: "fixture-owner", projectId: "game", conversationId: sessionId },
    session: { authoritativeHostSession: first.session }, job: backgroundJob, invoke: () => first.session.inner.prompt(backgroundText),
    async bindActualInput() { stages.push("bound"); assert.equal(faux.getPendingResponseCount(), 1); },
    async confirmAccepted(receipt) { stages.push("confirmed"); assert.equal(faux.getPendingResponseCount(), 1); assert.ok(receipt.userEntryId); },
  });
  assert.deepEqual(stages, ["bound", "confirmed"]);
  assert.equal(faux.getPendingResponseCount(), 0, "the model runs only after the Host receipt is accepted");
  await first.session.inner.setModel(originalModel);
  await first.session.send({ type: "set_thinking_level", level: "high" });
  const changed = rpc.getRpcSession(sessionId);
  assert.notEqual(changed, first.session, "the Host applies settings through its normal session replacement");
  assert.ok(changed.inner.getActiveToolNames().includes("game_write"));
  await changed.shutdown();
  globalThis.__piStartupConfig = parseStartupConfig("module:custom.ohmygame");
  const resumed = await rpc.startRpcSession(sessionId, path, undefined);
  assert.ok(resumed.session.inner.getActiveToolNames().includes("game_write"));
  assert.ok(resumed.session.inner.resourceLoader.getSkills().skills.some((skill) => skill.name === "game-fixture"));
  const resumedTools = resumed.session.inner.getAllTools().map((tool) => tool.name);
  assert.equal(resumedTools.includes("subagent"), commonPlugins, "single-mode startup keeps the Host subagent switch");
  assert.equal(resumedTools.includes("caw"), commonPlugins, "single-mode startup keeps the Host CAW switch");
  assert.ok(resumed.session.inner.sessionManager.getEntries().some((entry) => entry.type === "custom" && entry.customType === "ohmygame-checkpoint"));
  await resumed.session.shutdown();
});
