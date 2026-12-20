import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

test("concurrent restores of one dormant Course session join the same activation", { timeout: 90000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-course-concurrent-"));
  const cwd = join(root, "project"); mkdirSync(cwd);
  const env = { PI_LEARNING_HARNESS_DIR: join(root, "harness"), PI_CODING_AGENT_DIR: join(root, "agent"), PI_MODE_PACK_STORE_PATH: join(root, "modes.json"), ANTHROPIC_API_KEY: "offline-fixture" };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("A workspace restore must not call a model"); };
  t.after(async () => {
    for (const wrapper of globalThis.__piSessions?.values() ?? []) await wrapper.shutdown();
    globalThis.__piLearningHarness?.close(); globalThis.__piLearningHarness = undefined;
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(root, { recursive: true, force: true });
  });
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");
  const { getCourseBuilderHost } = await jiti.import("./course-builder-service.ts");
  const { createDefaultCourseBuilderProject } = await jiti.import("./course-builder-defaults.ts");
  const { cacheSessionPath } = await jiti.import("./session-reader.ts");
  const { POST } = await jiti.import("../app/api/course-builder/session/route.ts");
  const manager = SessionManager.create(cwd), sid = manager.getSessionId(), file = manager.getSessionFile();
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, `${JSON.stringify(manager.getHeader())}\n`); cacheSessionPath(sid, file);
  const host = getCourseBuilderHost(), project = host.createProject(createDefaultCourseBuilderProject());
  host.bindSession(sid, project.projectId);
  const request = () => new Request("http://127.0.0.1:30141/api/course-builder/session", {
    method: "POST", headers: { host: "127.0.0.1:30141", "content-type": "application/json" }, body: JSON.stringify({ sourceSessionId: sid }),
  });
  const responses = await Promise.all(Array.from({ length: 3 }, () => POST(request())));
  const bodies = await Promise.all(responses.map(async response => ({ status: response.status, value: await response.json() })));
  for (const result of bodies) { assert.equal(result.status, 200, JSON.stringify(result.value)); assert.equal(result.value.verified, true); }
  assert.equal(new Set(bodies.map(result => result.value.resourceSnapshotId)).size, 1);
});
