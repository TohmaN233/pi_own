import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

test("ordinary and Mode Pack sessions use the same isolated platform shell", { timeout: 90000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-powershell-host-"));
  const cwd = join(root, "project"), agent = join(root, "agent"), skills = join(root, "skills");
  mkdirSync(cwd); mkdirSync(agent); cpSync(new URL("../../../skills/", import.meta.url), skills, { recursive: true });
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultTools: ["read", "powershell"] }));
  const env = { PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"), PI_SKILLS_DIR: skills,
    PI_LEARNING_HARNESS_DIR: join(root, "harness"), PI_MODE_PACK_STORE_PATH: join(root, "modes.json"), PI_CAW_DIR: join(root, "caw"),
    ANTHROPIC_API_KEY: "offline-fixture", PI_WEB_PASSWORD: "fixture-password", PORT: "1234", NEXT_PRIVATE_FIXTURE: "fixture" };
  const original = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const oldStartup = globalThis.__piStartupConfig, originalFetch = globalThis.fetch;
  Object.assign(process.env, env); globalThis.fetch = async () => { throw new Error("This test must not call a model"); };
  t.after(async () => {
    for (const wrapper of globalThis.__piSessions?.values() ?? []) await wrapper.shutdown();
    globalThis.__piLearningHarness?.close(); globalThis.__piLearningHarness = undefined;
    globalThis.__piStartupConfig = oldStartup; globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  const { parseStartupConfig } = await jiti.import("./startup-config.ts");
  globalThis.__piStartupConfig = parseStartupConfig("all");
  const rpc = await jiti.import("./rpc-manager.ts");
  const ordinary = await rpc.startRpcSession("__powershell-fixture__", "", cwd, { toolNames: ["read", "powershell"] });
  await ordinary.session.waitUntilReady();
  const source = session => session.inner.getAllTools().find(tool => tool.name === "powershell")?.sourceInfo?.path;
  const expected = "<inline:pi-web-project-command-environment-powershell>";
  assert.equal(source(ordinary.session), expected);
  const mode = await rpc.createGenericModePackSession(cwd, "general", { tools: ["read", "powershell"] });
  assert.equal(source(mode.session), expected);
  globalThis.__piStartupConfig = parseStartupConfig("general");
  const singleMode = await rpc.createGenericModePackSession(cwd, "general", { tools: ["read", "powershell"] });
  assert.equal(source(singleMode.session), expected);
  const withoutShell = await rpc.createGenericModePackSession(cwd, "general", { tools: ["read"] });
  const windows = process.platform === "win32";
  const shell = windows ? "powershell" : "bash";
  const shellSource = windows ? expected : "<inline:pi-web-project-command-environment>";
  for (const session of [ordinary.session, mode.session, singleMode.session]) {
    assert.deepEqual(session.inner.getActiveToolNames().filter(name => name === "bash" || name === "powershell"), [shell]);
    const extension = session.inner.resourceLoader.getExtensions().extensions.find(item => item.path === shellSource);
    const tool = extension.tools.get(shell).definition;
    const command = windows
      ? 'if ((Test-Path Env:PI_WEB_PASSWORD) -or (Test-Path Env:PORT) -or (Test-Path Env:NEXT_PRIVATE_FIXTURE)) { "leaked" } else { "clean" }'
      : 'if [ -n "${PI_WEB_PASSWORD-}${PORT-}${NEXT_PRIVATE_FIXTURE-}" ]; then echo leaked; else echo clean; fi';
    const result = await tool.execute("probe", { command }, undefined, undefined, { cwd, sessionManager: session.inner.sessionManager });
    assert.match(result.content[0].text, /clean/u);
    assert.doesNotMatch(result.content[0].text, /leaked/u);
  }
  assert.ok(!withoutShell.session.inner.getActiveToolNames().some(name => name === "powershell" || name === "bash"),
    "the isolation extension must not turn on an unselected tool");
});

test("a user PowerShell extension keeps its own registration and unrelated errors", async () => {
  const { preferUserProjectCommandExtensions } = await createJiti(import.meta.url).import("./project-command-env.ts");
  const user = { path: "/user/powershell", tools: new Map([["powershell", {}]]) };
  const host = { path: "<inline:pi-web-project-command-environment-powershell>", tools: new Map([["powershell", {}]]) };
  const conflict = { path: host.path, error: `Tool "powershell" conflicts with ${user.path}` };
  const other = { path: host.path, error: "other error" };
  const result = preferUserProjectCommandExtensions({ extensions: [user, host], errors: [conflict, other] });
  assert.deepEqual(result.extensions, [user]);
  assert.deepEqual(result.errors, [other]);
});
