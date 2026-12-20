import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

test("each mode keeps its own selection when startup changes from all to one mode", { concurrency: false }, async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-mode-selection-parity-"));
  const cwd = join(root, "project"), skills = join(root, "skills");
  mkdirSync(cwd); cpSync(new URL("../../../skills/", import.meta.url), skills, { recursive: true });
  const env = { PI_SKILLS_DIR: skills, PI_CODING_AGENT_DIR: join(root, "agent"),
    PI_MODE_PACK_STORE_PATH: join(root, "mode-packs.json"), PI_LEARNING_HARNESS_DIR: join(root, "harness") };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const previousStartup = globalThis.__piStartupConfig; Object.assign(process.env, env);
  t.after(() => { for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value;
    globalThis.__piStartupConfig = previousStartup; rmSync(root, { recursive: true, force: true }); });
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  const { parseStartupConfig } = await jiti.import("./startup-config.ts");
  const { ModePackStore } = await jiti.import("./mode-pack-store.ts");
  const { reviseModePackSettings } = await jiti.import("../../../packages/profile-resource-host/src/index.ts");
  const { resolveSavedModeSettings } = await jiti.import("./rpc-manager.ts");
  const { modeWorkflowScope, writeModeWorkflowSettings } = await jiti.import("./mode-workflow-settings.ts");
  const store = new ModePackStore(), selection = snapshot => snapshot.resources
    .filter(resource => resource.enabled && ["skill", "extension"].includes(resource.kind))
    .map(({ kind, id }) => `${kind}:${id}`).sort();
  globalThis.__piStartupConfig = parseStartupConfig("all");
  const modes = [
    ["general", "general"], ["course-builder", "course-builder"], ["creative", "creative"],
    ["study-research.study", "study-research"], ["study-research.research", "study-research"],
  ];
  const original = new Map();
  for (const [id] of modes) original.set(id, await store.resolve(id, cwd));
  assert.notDeepEqual(selection(original.get("course-builder").snapshot), selection(original.get("creative").snapshot));
  assert.notDeepEqual(selection(original.get("study-research.study").snapshot), selection(original.get("course-builder").snapshot));
  const course = original.get("course-builder");
  const chosen = reviseModePackSettings(course.snapshot, { skills: [{ id: "local.skill.pi.subagents", enabled: true },
    { id: "local.skill.paper.learning", enabled: true },
    { id: "pi-caw", enabled: false }], tools: ["read", "codemode"] }, course.inventory.catalog);
  for (const [id, startup] of modes) {
    globalThis.__piStartupConfig = parseStartupConfig(startup);
    const single = await store.resolve(id, cwd);
    assert.deepEqual(selection(single.snapshot), selection(original.get(id).snapshot), `${id}: default selections match`);
    assert.deepEqual(single.snapshot.tools, original.get(id).snapshot.tools, `${id}: default tools match`);
  }
  globalThis.__piStartupConfig = parseStartupConfig("course-builder");
  const singleSaved = await resolveSavedModeSettings(chosen, undefined, cwd);
  globalThis.__piStartupConfig = parseStartupConfig("all");
  const allSaved = await resolveSavedModeSettings(chosen, undefined, cwd);
  assert.deepEqual(selection(singleSaved.snapshot), selection(allSaved.snapshot));
  assert.ok(selection(singleSaved.snapshot).includes("skill:local.skill.pi.subagents"));
  assert.ok(selection(singleSaved.snapshot).includes("skill:local.skill.paper.learning"));
  assert.ok(!selection(singleSaved.snapshot).includes("skill:pi-caw"), "an explicit off switch must not be auto-enabled");
  assert.deepEqual(singleSaved.snapshot.tools, ["codemode", "read"]);
  writeModeWorkflowSettings("same-session", chosen, [{ id: "course-production", enabled: false }], 0);
  const allWorkflows = modeWorkflowScope("same-session", chosen);
  globalThis.__piStartupConfig = parseStartupConfig("course-builder");
  assert.deepEqual(modeWorkflowScope("same-session", chosen), allWorkflows);
  assert.ok(!allWorkflows.enabled_workflow_ids.includes("course-production"), "explicit Workflow choices remain off");
});

test("a saved Course session loads the same selected Skills and plugins after single-mode restart", { concurrency: false, timeout: 90000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-mode-runtime-parity-"));
  const cwd = join(root, "project"), skills = join(root, "skills"), agent = join(root, "agent");
  mkdirSync(cwd); mkdirSync(agent); cpSync(new URL("../../../skills/", import.meta.url), skills, { recursive: true });
  writeFileSync(join(agent, "host-plugins.json"), JSON.stringify({ "pi-caw": true, "pi-subagents": true, "pi-context-usage": false }));
  const env = { PI_SKILLS_DIR: skills, PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"),
    PI_MODE_PACK_STORE_PATH: join(root, "mode-packs.json"), PI_LEARNING_HARNESS_DIR: join(root, "harness"),
    ANTHROPIC_API_KEY: "offline-mode-parity", PI_OFFLINE: "1" };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const previousStartup = globalThis.__piStartupConfig; Object.assign(process.env, env);
  t.after(async () => {
    for (const wrapper of globalThis.__piSessions?.values() ?? []) await wrapper.shutdown();
    globalThis.__piLearningHarness?.close(); globalThis.__piLearningHarness = undefined;
    for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value;
    globalThis.__piStartupConfig = previousStartup; rmSync(root, { recursive: true, force: true });
  });
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  const { parseStartupConfig } = await jiti.import("./startup-config.ts");
  const { ModePackStore } = await jiti.import("./mode-pack-store.ts");
  const { reviseModePackSettings } = await jiti.import("../../../packages/profile-resource-host/src/index.ts");
  const rpc = await jiti.import("./rpc-manager.ts"), { resolveSessionPath } = await jiti.import("./session-reader.ts");
  const { getSessionModeSettings } = await jiti.import("./mode-settings-service.ts");
  globalThis.__piStartupConfig = parseStartupConfig("all");
  const initial = await new ModePackStore().resolve("course-builder", cwd);
  const selected = reviseModePackSettings(initial.snapshot, { skills: [
    { id: "local.skill.pi.subagents", enabled: true }, { id: "local.skill.paper.learning", enabled: true },
  ] }, initial.inventory.catalog);
  const id = rpc.createPersistedGenericSession(cwd, "Parity test", selected), path = await resolveSessionPath(id);
  const first = await rpc.startRpcSession(id, path, undefined), all = await getSessionModeSettings(id);
  const loadedExtensions = first.session.inner.resourceLoader.getExtensions();
  assert.deepEqual(loadedExtensions.errors, [], "baseline plugins must load without errors");
  assert.ok(loadedExtensions.extensions.some(extension => extension.path === "<inline:pi-web-memory>" && extension.tools.has("memory_write")), "long-term memory tools must be registered");
  assert.ok(loadedExtensions.extensions.some(extension => extension.path === "<inline:pi-web-observational-memory>" && extension.tools.has("recall")), "observation recall must be registered");
  const caw = loadedExtensions.extensions.find(extension => extension.path === "<inline:pi-web-caw>");
  const snapshot = { role: "toolResult", toolName: "caw", toolCallId: "saved-snapshot", isError: false,
    details: { kind: "pi-caw", action: "run_snapshot" }, content: [{ type: "text", text: JSON.stringify({ state: { run_id: "run-test", status: "failed", nodes: { frame: { status: "failed", output: "X".repeat(50_000) } } } }) }] };
  const messages = await first.session.inner.extensionRunner.emitContext([snapshot]);
  assert.ok(messages[0].content[0].text.length < 5_000, "loaded CAW context hooks must bound model input");
  assert.equal(snapshot.content[0].text.length > 50_000, true, "the saved result stays intact");
  const page = await caw.tools.get("caw").definition.execute("detail-call", { action: "run_snapshot", args: {
    snapshot_call_id: "saved-snapshot", snapshot_path: "/state/nodes/frame/status", snapshot_offset: 0,
  } }, undefined, undefined, { sessionManager: { getBranch: () => [{ type: "message", message: snapshot }] } });
  assert.equal(JSON.parse(JSON.parse(page.content[0].text).chunk), "failed", "the loaded CAW tool can retrieve the exact saved value");
  const state = result => result.skills.filter(skill => skill.enabled).map(skill => ({ id: skill.id, loaded: skill.loaded })).sort((a,b) => a.id.localeCompare(b.id));
  assert.ok(all.verified); assert.ok(state(all).every(item => item.loaded));
  for (const id of ["pi-caw", "local.skill.pi.subagents", "local.skill.paper.learning"]) assert.ok(state(all).some(item => item.id === id));
  const toolNames = session => session.inner.getAllTools().map(tool => tool.name).filter(name => ["caw", "subagents_enable", "subagent"].includes(name)).sort();
  const allTools = toolNames(first.session); assert.ok(allTools.includes("caw") && allTools.includes("subagent"));
  await first.session.shutdown(); globalThis.__piStartupConfig = parseStartupConfig("course-builder");
  const resumed = await rpc.startRpcSession(id, path, undefined), single = await getSessionModeSettings(id);
  assert.ok(single.verified); assert.deepEqual(state(single), state(all)); assert.deepEqual(single.tools, all.tools);
  assert.deepEqual(toolNames(resumed.session), allTools);
  await resumed.session.shutdown();
});
