import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { startRpcSession } = await jiti.import("./rpc-manager-base.ts");
const { parseStartupConfig } = await jiti.import("./startup-config.ts");

async function isolated(t, modules) {
  const directory = await mkdtemp(join(tmpdir(), "pi-web-startup-admission-"));
  const saved = {
    agent: process.env.PI_CODING_AGENT_DIR,
    harness: process.env.PI_LEARNING_HARNESS_DIR,
    config: globalThis.__piStartupConfig,
    instance: globalThis.__piLearningHarness,
  };
  process.env.PI_CODING_AGENT_DIR = join(directory, "agent");
  process.env.PI_LEARNING_HARNESS_DIR = join(directory, "harness");
  globalThis.__piStartupConfig = parseStartupConfig(modules);
  // A dependency trap proves ordinary startup does not even reconcile a domain.
  globalThis.__piLearningHarness = { reconcileRuntimeSession() { throw new Error("Unexpected domain initialization"); } };
  t.after(async () => {
    for (const session of globalThis.__piSessions?.values() ?? []) {
      if (session.cwd === directory) await session.shutdown();
    }
    globalThis.__piStartupConfig = saved.config;
    globalThis.__piLearningHarness = saved.instance;
    if (saved.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved.agent;
    if (saved.harness === undefined) delete process.env.PI_LEARNING_HARNESS_DIR;
    else process.env.PI_LEARNING_HARNESS_DIR = saved.harness;
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

test("ordinary startup leaves the learning domain untouched", async (t) => {
  const directory = await isolated(t, "general,coding");
  const { session } = await startRpcSession("startup-general", "", directory, { toolNames: [] });
  try {
    assert.equal(session.isCourseBound(), false);
    assert.deepEqual(session.inner.getActiveToolNames(), []);
  } finally { await session.shutdown(); }
});

test("disabled ordinary startup rejects before creating domain or Agent services", async (t) => {
  const directory = await isolated(t, "course-builder");
  await assert.rejects(startRpcSession("startup-disabled-general", "", directory, { toolNames: [] }), {
    code: "MODE_DISABLED_AT_STARTUP",
    moduleId: "general",
  });
});

test("disabled legacy learner startup rejects before creating domain or Agent services", async (t) => {
  const directory = await isolated(t, "general,coding");
  await assert.rejects(startRpcSession("startup-disabled-learner", "", directory, {
    toolNames: [], harnessCourseVersionId: "course-fixture",
  }), { code: "MODE_DISABLED_AT_STARTUP", moduleId: "study-research" });
});
