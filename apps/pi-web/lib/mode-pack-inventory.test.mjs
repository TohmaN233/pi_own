import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  collectModePackRuntimeEvidence,
  expectedModePackActiveTools,
  inspectModePackInventory,
  projectSkillEvidenceIds,
} = await jiti.import("./mode-pack-inventory.ts");
const { inspectModePackAvailability, parseModePackSettingsPatch } = await jiti.import("../../../packages/profile-resource-host/src/index.ts");

test("course-only startup exposes the same shared Skill identities as all-mode startup", { concurrency: false }, async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-own-shared-skill-parity-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousStartup = globalThis.__piStartupConfig;
  process.env.PI_CODING_AGENT_DIR = join(cwd, "agent");
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    globalThis.__piStartupConfig = previousStartup;
    rmSync(cwd, { recursive: true, force: true });
  });
  const { parseStartupConfig } = await jiti.import("./startup-config.ts");
  const sharedSkills = async (setting) => {
    globalThis.__piStartupConfig = parseStartupConfig(setting);
    const inventory = await inspectModePackInventory(cwd);
    return inventory.resources.filter((item) => item.kind === "skill" && item.source === "pi-own-mode-pack")
      .map(({ id, contentHash }) => ({ id, contentHash }));
  };
  const all = await sharedSkills("all");
  const course = await sharedSkills("course-builder");
  assert.ok(all.some(({ id }) => id === "shared.personal-skill-builder"));
  assert.deepEqual(course, all);
});

test("Code Mode inventory is installable without eagerly materializing its private package", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-own-mode-inventory-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const inventory = await inspectModePackInventory(cwd, { includeBundledCode: true });
  assert.equal(inventory.diagnostics.some((item) => item.severity === "error"), false);
  const definition = inventory.builtinPacks.coding;
  assert.equal(definition.systemPromptMode, "append", "Code is the only built-in mode that opts into Pi's coding prompt");
  assert.ok(definition.tools.includes("codemode"), "Code activates Pi's native codemode tool");
  assert.deepEqual(inspectModePackAvailability(definition, inventory.catalog).missingRequiredResources.filter((id) => id.startsWith("tool:")), [], "all declared Code tools must resolve before dependency installation");
  assert.deepEqual(parseModePackSettingsPatch({ tools: [...definition.tools] }).tools, definition.tools, "model/settings changes must retain every Code tool");
  assert.equal(definition.components.some((item) => item.id === "learning-harness"), false);
  assert.ok(definition.components.some((item) => item.id === "incremental-implementation" && item.delivery === "native-skill"));
  assert.ok(definition.components.some((item) => item.id === "grill-with-docs" && item.delivery === "native-skill"));
  assert.equal(definition.components.some((item) => item.id.startsWith("code.skill.")), false, "Skill identities stay generic and mode selection provides the namespace");
  assert.equal(definition.components.some((item) => item.id === "coding.core" || item.id === "coding" || item.id === "shared.revision-discipline"), false);
  assert.equal(inventory.catalog.get("extension", "code.extension.pi-lsp-extension")?.available, false);
  assert.equal(inventory.resources.some((resource) => resource.id === "learning-harness" || resource.id === "course-builder" || resource.id.startsWith("study.")), false, "packaged mode inventory does not read or expose unrelated mode resources");
});

// PR #3 CI exposed the AgentSessionLike boundary: sourceInfo is unknown.
test("plugin tool selection rejects malformed metadata and accepts only selected physical sources", () => {
  const selected = join(tmpdir(), "pi-own-selected-plugin.ts");
  const other = join(tmpdir(), "pi-own-other-plugin.ts");
  const metadata = [undefined, null, 17, "text", [], {}, { path: null }, { path: 17 }, { path: "" }];
  const tools = metadata.map((sourceInfo, index) => ({ name: `invalid-${index}`, sourceInfo }));
  tools.push(
    { name: "builtin-extra", sourceInfo: { path: "<builtin:extra>" } },
    { name: "unselected", sourceInfo: { path: other } },
    { name: "selected", sourceInfo: { path: selected } },
  );
  const session = {
    getAllTools: () => tools,
    getActiveToolNames: () => [],
    settingsManager: { getDefaultTools: () => undefined },
    resourceLoader: { getExtensions: () => ({ extensions: [] }) },
  };
  const plan = { toolNames: ["read"], extensionPaths: [selected] };
  assert.deepEqual(expectedModePackActiveTools(session, plan), ["read", "selected"]);
  assert.deepEqual(expectedModePackActiveTools(session, { ...plan, extensionPaths: [] }), ["read"]);
});

test("late native MCP tools retain their configured direct, deferred and hidden exposure", () => {
  const tools = new Map([
    ["mcp__fixture__direct", { definition: { exposure: "direct" } }],
    ["mcp__fixture__script", { definition: { exposure: "codemode" } }],
    ["mcp__fixture__deferred", { definition: { exposure: "deferred" } }],
    ["mcp__fixture__hidden", { definition: { exposure: "hidden" } }],
  ]);
  const extensions = [{ path: "<inline:pi-native-mcp>", tools }];
  const session = { getAllTools: () => [], getActiveToolNames: () => [], settingsManager: { getDefaultTools: () => undefined }, resourceLoader: { getExtensions: () => ({ extensions }) } };
  const plan = { toolNames: ["codemode"], extensionPaths: [] };
  assert.deepEqual(expectedModePackActiveTools(session, plan), ["codemode", "mcp__fixture__direct"]);
  tools.set("mcp__fixture__late", { definition: { exposure: "direct" } });
  assert.deepEqual(expectedModePackActiveTools(session, plan), ["codemode", "mcp__fixture__direct", "mcp__fixture__late"]);
});

test("plugin tool selection uses the selected extension registration when SDK source metadata is unavailable", () => {
  const selected = join(tmpdir(), "pi-own-selected-plugin-registration.ts");
  const other = join(tmpdir(), "pi-own-other-plugin-registration.ts");
  const session = {
    getAllTools: () => [{ name: "malformed", sourceInfo: {} }],
    getActiveToolNames: () => [],
    settingsManager: { getDefaultTools: () => undefined },
    resourceLoader: {
      getExtensions: () => ({
        extensions: [
          { path: selected, tools: new Map([["selected-tool", {}]]) },
          { path: other, tools: new Map([["other-tool", {}]]) },
        ],
      }),
    },
  };
  assert.deepEqual(expectedModePackActiveTools(session, { toolNames: ["read"], extensionPaths: [selected] }), ["read", "selected-tool"]);
});


test("runtime evidence recognizes only the canonical Host MCP extension identity", () => {
  const other = join(tmpdir(), "pi-own-unselected-evidence-plugin.ts");
  const extensionPaths = ["<inline:pi-native-mcp>", "builtin:mcp"];
  const session = {
    systemPrompt: "fixture prompt",
    getActiveToolNames: () => [],
    resourceLoader: {
      getSkills: () => ({ skills: [] }),
      getExtensions: () => ({ extensions: extensionPaths.map((path) => ({ path })) }),
      getPrompts: () => ({ prompts: [] }),
      getThemes: () => ({ themes: [] }),
    },
  };
  const plan = {
    resourceIdsByPath: new Map(), resourceHashesByPath: new Map(),
    resourcePromptBlocksByKey: new Map(),
    expected: { loadedSkillIds: [], loadedPluginIds: [], loadedPromptIds: [], loadedThemeIds: [] },
  };
  assert.deepEqual(collectModePackRuntimeEvidence(session, plan).loadedPluginIds, []);
  extensionPaths.push(other, "builtin:unselected", "builtin:mcp/unselected");
  const evidence = collectModePackRuntimeEvidence(session, plan);
  assert.equal(evidence.loadedPluginIds.length, 3);
  assert.ok(evidence.loadedPluginIds.every((id) => id.startsWith("unexpected:")));
  assert.ok(evidence.loadedPluginIds.some((id) => id.endsWith("pi-own-unselected-evidence-plugin.ts")));
  assert.ok(evidence.loadedPluginIds.some((id) => id.endsWith("builtin:unselected")));
  assert.ok(evidence.loadedPluginIds.some((id) => id.endsWith("builtin:mcp/unselected")));
  // A matching string outside extension evidence is not a trusted identity.
  session.resourceLoader.getSkills = () => ({ skills: [{ filePath: "builtin:mcp" }] });
  assert.equal(collectModePackRuntimeEvidence(session, plan).loadedSkillIds.length, 1);
});

test("runtime evidence admits only exact Host-pinned project Skill files", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-own-project-skill-evidence-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const selected = join(root, "selected.md"), other = join(root, "other.md");
  writeFileSync(selected, "selected"); writeFileSync(other, "other");
  const loaded = [{ filePath: selected }, { filePath: other }];
  const session = { systemPrompt: "fixture", getActiveToolNames: () => [], resourceLoader: {
    getSkills: () => ({ skills: loaded }), getExtensions: () => ({ extensions: [] }),
    getPrompts: () => ({ prompts: [] }), getThemes: () => ({ themes: [] }),
  } };
  const plan = { resourceIdsByPath: new Map(), resourceHashesByPath: new Map(), resourcePromptBlocksByKey: new Map(),
    expected: { loadedSkillIds: [], loadedPluginIds: [], loadedPromptIds: [], loadedThemeIds: [] } };
  const pinned = [realpathSync(selected)], expected = projectSkillEvidenceIds(pinned);
  const evidence = collectModePackRuntimeEvidence(session, plan, pinned).loadedSkillIds;
  assert.ok(evidence.includes(expected[0]));
  assert.ok(evidence.some((id) => id.startsWith("unexpected:") && id.endsWith("other.md")));
  assert.equal(evidence.some((id) => id.startsWith("unexpected:") && id.endsWith("selected.md")), false);
  loaded.shift();
  assert.equal(collectModePackRuntimeEvidence(session, plan, pinned).loadedSkillIds.includes(expected[0]), false);
});

test("cached runtime evidence rechecks a selected resource after same-size changes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-own-mode-evidence-cache-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "selected.md");
  writeFileSync(file, "first");
  const normalized = process.platform === "win32" ? file.replaceAll("\\", "/").toLocaleLowerCase("en-US") : file;
  const session = { systemPrompt: "fixture", getActiveToolNames: () => [], resourceLoader: {
    getSkills: () => ({ skills: [{ filePath: file }] }), getExtensions: () => ({ extensions: [] }),
    getPrompts: () => ({ prompts: [] }), getThemes: () => ({ themes: [] }),
  } };
  const plan = { resourceIdsByPath: new Map([[normalized, "selected"]]),
    resourceHashesByPath: new Map([[normalized, createHash("sha256").update("first").digest("hex")]]), resourcePromptBlocksByKey: new Map(),
    expected: { loadedSkillIds: ["selected"], loadedPluginIds: [], loadedPromptIds: [], loadedThemeIds: [] } };
  assert.deepEqual(collectModePackRuntimeEvidence(session, plan).loadedSkillIds, ["selected"]);
  assert.deepEqual(collectModePackRuntimeEvidence(session, plan).loadedSkillIds, ["selected"]);
  writeFileSync(file, "other");
  assert.deepEqual(collectModePackRuntimeEvidence(session, plan).loadedSkillIds, []);
});
