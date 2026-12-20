import assert from "node:assert/strict";
import { mkdtemp, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as sdk from "@earendil-works/pi-coding-agent";
import * as piAi from "@earendil-works/pi-ai/compat";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const { createHostBaselineExtensions } = await createJiti(import.meta.url).import("./host-baseline-plugins.ts");
const { createHostPluginLoader, createPiAiPluginFacade, hostCawAiCompatEntry, hostCawMcpCompatEntry } = await createJiti(import.meta.url).import("./host-plugin-loader.ts");

test("Host plugin compilation reuse evaluates each session separately and observes source changes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-host-plugin-transform-"));
  const entry = join(dir, "fixture.ts");
  t.after(async () => { await unlink(entry); await rmdir(dir); });
  await writeFile(entry, "let count: number = 0; export default () => ++count;\n");
  const first = await createHostPluginLoader().import(entry, { default: true });
  const second = await createHostPluginLoader().import(entry, { default: true });
  assert.deepEqual([first(), first(), second()], [1, 2, 1]);
  await writeFile(entry, "let count: number = 10; export default () => ++count;\n");
  const edited = await createHostPluginLoader().import(entry, { default: true });
  assert.equal(edited(), 11);
  assert.equal(second(), 2);
});

test("the SDK's own Type API takes precedence when available", () => {
  const nativeType = { Object() {} };
  assert.equal(createPiAiPluginFacade({ Type: nativeType }).Type, nativeType);
  assert.throws(() => createPiAiPluginFacade({ Type: {} }), /TypeBox schema API is unavailable/);
});

test("CAW captures the active SDK and native MCP adapters for a detached process", async () => {
  const { resolveSdkRuntime, resolveNativeMcpModules } = await import("pi-caw/lib/sdk-runtime.mjs");
  const binding = { ai_entry: hostCawAiCompatEntry(), mcp_entry: hostCawMcpCompatEntry() };
  assert.equal(binding.ai_entry, fileURLToPath(new URL("../host-plugins/pi-caw-ai-compat.mjs", import.meta.url)));
  assert.equal(binding.mcp_entry, fileURLToPath(new URL("../host-plugins/pi-caw-mcp-compat.mjs", import.meta.url)));
  const runtime = await resolveSdkRuntime({ sdk, supportedThinking: piAi.getSupportedThinkingLevels, binding });
  const mcp = await resolveNativeMcpModules({ sdk, runtime });
  assert.equal(typeof mcp.loadMcpConfig, "function");
  assert.equal(typeof mcp.mcpNamespace, "function");
  const boot = { sdkPackageDir: sdk.getPackageDir(), sdk_version: sdk.VERSION, sdk_runtime: runtime };
  const script = `import { loadCapturedSdkRuntime, resolveNativeMcpModules } from "pi-caw/lib/sdk-runtime.mjs";
    const boot = JSON.parse(process.argv[1]);
    const { sdk, ai, runtime } = await loadCapturedSdkRuntime(boot);
    if (typeof ai.Type?.Object !== "function") throw new Error("Detached AI Type is unavailable");
    const mcp = await resolveNativeMcpModules({ sdk, runtime });
    if (typeof mcp.mcpNamespace !== "function") throw new Error("Detached native MCP is unavailable");`;
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", script, JSON.stringify(boot)], { cwd: process.cwd(), encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr || child.stdout);
});

test("the installed Host plugins all load with the upgraded Pi SDK and subagent engine", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-host-plugin-load-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const snapshot = { profileId: "course-builder", mode: "teacher-prep", role: "teacher", resources: [], tools: [] };
    const extensions = await createHostBaselineExtensions({ tools: true, modeScope: "course-builder", snapshot });
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager: SettingsManager.inMemory(),
      extensionFactories: extensions, noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true });
    await loader.reload();
    const result = loader.getExtensions();
    assert.deepEqual(result.errors, [], JSON.stringify(result.errors));
    const tools = new Set(result.extensions.flatMap((extension) => [...extension.tools.keys()]));
    for (const tool of ["subagent", "memory_write", "recall", "caw"]) assert.ok(tools.has(tool), `missing ${tool}`);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
