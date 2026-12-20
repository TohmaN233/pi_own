import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

test("a new conversation is created directly in the chosen enabled mode", { timeout: 90000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-new-session-mode-"));
  const cwd = join(root, "project"), skills = join(root, "skills");
  mkdirSync(cwd); cpSync(new URL("../../../skills/", import.meta.url), skills, { recursive: true });
  const env = { PI_SKILLS_DIR: skills, PI_CODING_AGENT_DIR: join(root, "agent"), PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"),
    PI_LEARNING_HARNESS_DIR: join(root, "harness"), PI_MODE_PACK_STORE_PATH: join(root, "modes.json"), ANTHROPIC_API_KEY: "offline-mode-fixture" };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const previousStartup = globalThis.__piStartupConfig; Object.assign(process.env, env);
  const originalFetch = globalThis.fetch; globalThis.fetch = async () => { throw new Error("This test must not call a model"); };
  t.after(async () => {
    for (const wrapper of globalThis.__piSessions?.values() ?? []) await wrapper.shutdown();
    globalThis.__piLearningHarness?.close(); globalThis.__piLearningHarness = undefined;
    globalThis.fetch = originalFetch; globalThis.__piStartupConfig = previousStartup;
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(root, { recursive: true, force: true });
  });
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  const { parseStartupConfig } = await jiti.import("./startup-config.ts");
  const rpc = await jiti.import("./rpc-manager.ts");
  const choices = await jiti.import("../app/api/mode-packs/choices/route.ts");
  const create = await jiti.import("../app/api/agent/new/route.ts");
  globalThis.__piStartupConfig = parseStartupConfig("general,creative");
  const list = await choices.GET(new Request(`http://127.0.0.1:30141/api/mode-packs/choices?cwd=${encodeURIComponent(cwd)}`, { headers: { host: "127.0.0.1:30141" } }));
  assert.equal(list.status, 200);
  const { modes } = await list.json();
  assert.deepEqual(modes.filter(item => item.selectable).map(item => item.modePackId).sort(), ["creative", "general"]);
  const request = new Request("http://127.0.0.1:30141/api/agent/new", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd, type: "ensure_session", modePackId: "creative" }) });
  const response = await create.POST(request), created = await response.json();
  assert.equal(response.status, 200, JSON.stringify(created));
  const status = await rpc.getGenericModePackStatus(created.sessionId);
  assert.equal(status.runtime.binding.snapshot.profileId, "creative");
  assert.equal(status.runtime.verified, true);
  const existingRuntime = rpc.getRpcSession(created.sessionId);
  assert.deepEqual(existingRuntime.inner.sessionManager.buildSessionContext().messages, []);
  const { GET: openEvents } = await jiti.import("../app/api/agent/[id]/events/route.ts");
  const { listAgentEventStreams } = await jiti.import("./agent-event-stream.ts");
  const stream = await openEvents(new Request(`http://127.0.0.1:30141/api/agent/${created.sessionId}/events`), { params: Promise.resolve({ id: created.sessionId }) });
  const reader = stream.body.getReader();
  t.after(() => reader.cancel());
  let frame = "";
  while (!frame.includes('"type":"connected"')) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    frame += Buffer.from(chunk.value).toString();
  }
  const connections = () => listAgentEventStreams().filter(item => item.sessionId === created.sessionId)
    .map(({ openedAt, connectedAt }) => ({ openedAt, connectedAt }));
  const originalStreams = connections();
  assert.equal(originalStreams.length, 1);

  const { ModePackStore } = await jiti.import("./mode-pack-store.ts");
  globalThis.__piStartupConfig = parseStartupConfig("all");
  const allCourse = (await new ModePackStore().resolve("course-builder", cwd)).snapshot;
  globalThis.__piStartupConfig = parseStartupConfig("course-builder");
  const singleList = await choices.GET(new Request(`http://127.0.0.1:30141/api/mode-packs/choices?cwd=${encodeURIComponent(cwd)}`, { headers: { host: "127.0.0.1:30141" } }));
  assert.deepEqual((await singleList.json()).modes.map(item => item.modePackId), ["course-builder"]);
  const disabled = await create.POST(new Request("http://127.0.0.1:30141/api/agent/new", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd, type: "ensure_session", modePackId: "creative" }) }));
  assert.match((await disabled.json()).error, /MODE_DISABLED_AT_STARTUP/);
  const singleRequest = new Request("http://127.0.0.1:30141/api/agent/new", { method: "POST", headers: { "content-type": "application/json", cookie: "pi-harness-course-version=old-student-course" },
    body: JSON.stringify({ cwd, type: "ensure_session", modePackId: "course-builder" }) });
  assert.equal((await create.POST(singleRequest)).status, 409, "course conversations require an explicit course");
  const implicit = new Request("http://127.0.0.1:30141/api/agent/new", { method: "POST", headers: { "content-type": "application/json", cookie: "pi-harness-course-version=old-student-course" },
    body: JSON.stringify({ cwd, type: "ensure_session" }) });
  assert.equal((await create.POST(implicit)).status, 409, "course-only startup also requires a course without a mode hint");

  const { getLearningHarness } = await jiti.import("./harness-server.ts");
  const { createDefaultCourseBuilderProject } = await jiti.import("./course-builder-defaults.ts");
  const harness = getLearningHarness();
  const course = harness.courseBuilder.createProject(createDefaultCourseBuilderProject());
  harness.projectWorkspaces.create({ id: course.projectId, title: course.title, cwd, courseProjectId: course.projectId, defaults: allCourse });
  const workspace = await jiti.import("../app/api/course-builder/route.ts");
  const url = "http://127.0.0.1:30141";
  const headers = { host: "127.0.0.1:30141", "content-type": "application/json", cookie: "pi-harness-course-version=old-student-course" };
  const listResponse = await workspace.GET(new Request(`${url}/api/course-builder?view=project-choices`, { headers }));
  assert.deepEqual(await listResponse.json(), { projects: [{ id: course.projectId, courseId: course.courseId, title: course.title, createdAt: course.createdAt }] });
  const projects = await jiti.import("../app/api/projects/route.ts");
  const createdResponse = await projects.POST(new Request(`${url}/api/projects`, { method: "POST", headers,
    body: JSON.stringify({ action: "new_conversation", projectId: course.projectId, title: "新对话", requestId: "course-picker-test" }) }));
  const singleCreated = await createdResponse.json();
  assert.equal(createdResponse.status, 200, JSON.stringify(singleCreated));
  assert.equal(singleCreated.session.id, singleCreated.sessionId, "the selected chat can open without reloading the catalogue");
  assert.equal(harness.courseBuilder.getProjectForSession(singleCreated.sessionId)?.projectId, course.projectId);
  assert.equal(rpc.getRpcSession(singleCreated.sessionId), undefined, "binding does not start the new runtime");
  assert.equal(rpc.getRpcSession(created.sessionId), existingRuntime, "creation does not replace another session's runtime");
  assert.deepEqual(connections(), originalStreams, "the other event stream stays attached");
  const projectState = await (await projects.GET(new Request(`${url}/api/projects?sessionId=${singleCreated.sessionId}`, { headers }))).json();
  assert.deepEqual(projectState.projects.map(item => item.id), [course.projectId]);
  assert.deepEqual(projectState.conversations.map(item => item.id), [singleCreated.sessionId]);

  const setupResponse = await workspace.POST(new Request(`${url}/api/course-builder`, { method: "POST", headers: { ...headers, "x-course-builder-teacher": "1" },
    body: JSON.stringify({ action: "create", project: { ...createDefaultCourseBuilderProject(), courseId: "FIXTURE-2" }, createdAt: "2026-09-06T08:00:00.000Z" }) }));
  const setup = await setupResponse.json();
  assert.equal(setupResponse.status, 200, JSON.stringify(setup));
  assert.equal(harness.courseBuilder.getProjectForSession(setup.sessionId)?.courseId, "FIXTURE-2");
  assert.equal((await rpc.getPersistedModePackSnapshot(setup.sessionId)).snapshot.profileId, "course-builder");
  const single = (await rpc.getGenericModePackStatus(singleCreated.sessionId)).runtime.binding.snapshot;
  const resources = snapshot => snapshot.resources.filter(item => item.enabled).map(item => `${item.kind}:${item.id}`).sort();
  assert.deepEqual(resources(single), resources(allCourse), "single-mode startup keeps the same enabled mode resources as all-mode startup");
  assert.deepEqual(single.tools, allCourse.tools);
  assert.equal(getLearningHarness().findCurrentSession(singleCreated.sessionId), null, "an explicitly selected generic mode ignores a stale learner cookie");
});
