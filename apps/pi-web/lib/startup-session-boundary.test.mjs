import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { createJiti } from "jiti";
import { SessionManager } from "@earendil-works/pi-coding-agent";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const harnessServer = await jiti.import("./harness-server.ts");
const rpc = await jiti.import("./rpc-manager.ts");
const projects = await jiti.import("./project-workspaces-service.ts");
const { parseStartupConfig } = await jiti.import("./startup-config.ts");
const { LearningHarness } = await jiti.import("../../../packages/learning-harness/src/index.ts");
const { RUNTIME_JOURNAL_CUSTOM_TYPE } = await jiti.import("../../../packages/pi-runtime-host/src/index.ts");
const { resolveSessionPath } = await jiti.import("./session-reader.ts");
const missingCwd = await jiti.import("./missing-cwd.ts");
const agentClient = await jiti.import("./agent-client.ts");
const sessionLiveness = await jiti.import("./session-liveness.ts");
const streamClient = await jiti.import("./stream-client.ts");

function route(path, dependencies) {
  const target = { exports: {} };
  const code = ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  vm.runInNewContext(code, { module: target, exports: target.exports, Request, Response, URL, ReadableStream, TextEncoder, console,
    require: (name) => {
      if (name === "next/server") return { NextResponse: { json: Response.json } };
      if (name.includes("harness-server")) return harnessServer;
      if (name.includes("session-reader")) return { resolveSessionPath: dependencies.resolveSessionPath ?? (async (id) => `${id}.jsonl`) };
      if (name.includes("rpc-manager")) return dependencies;
      if (name.includes("agent-event-stream")) return { createAgentEventStream: (_req, _id, session) => new ReadableStream({ async start(controller) { try { await session; controller.enqueue(new TextEncoder().encode("data: ready\n\n")); controller.close(); } catch (error) { controller.error(error); } } }) };
      if (name.includes("missing-cwd")) return missingCwd;
      if (name.includes("agent-client")) return agentClient;
      if (name.includes("session-liveness")) return sessionLiveness;
      if (name.includes("stream-client")) return streamClient;
      throw new Error(`Unexpected route import ${name}`);
    },
  });
  return target.exports;
}

function setup(t, modules) {
  const root = mkdtempSync(join(tmpdir(), "pi-startup-boundary-"));
  const previous = { config: globalThis.__piStartupConfig, harness: globalThis.__piLearningHarness, agent: process.env.PI_CODING_AGENT_DIR, fetch: globalThis.fetch };
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  globalThis.__piStartupConfig = parseStartupConfig(modules);
  globalThis.__piLearningHarness = new Proxy({}, { get() { throw new Error("Unexpected Harness domain access"); } });
  globalThis.fetch = async () => { throw new Error("Unexpected network/model call"); };
  t.after(async () => { for (const session of globalThis.__piSessions?.values() ?? []) { if (session.cwd === root) await session.shutdown(); } globalThis.__piStartupConfig = previous.config; globalThis.__piLearningHarness = previous.harness; globalThis.fetch = previous.fetch; if (previous.agent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous.agent; rmSync(root, { recursive: true, force: true }); });
  return root;
}

test("ordinary live and dormant prompt, state, set-tools and SSE routes work with Study disabled without Harness access", async (t) => {
  setup(t, "general,creative,coding");
  for (const mode of ["general", "creative", "coding"]) for (const live of [true, false]) {
    const manager = { getSessionId: () => mode, getBranch: () => [{ type: "message", id: "message" }] };
    let sends = 0;
    const wrapper = { inner: { sessionManager: manager }, isAlive: () => true, send: async () => { sends++; return {}; } };
    const dependencies = { getRpcSession: () => live ? wrapper : undefined, startRpcSession: async () => ({ session: wrapper }), setRpcSessionTools: async () => ({ session: wrapper, sessionId: mode, recreated: false }) };
    const commands = route("../app/api/agent/[id]/route.ts", dependencies);
    for (const type of ["prompt", "set_tools"]) {
      const response = await commands.POST(new Request("http://localhost/api/agent/id", { method: "POST", body: JSON.stringify({ type }) }), { params: Promise.resolve({ id: mode }) });
      assert.equal(response.status, 200, `${mode} ${live} ${type}: ${await response.text()}`);
    }
    if (live) assert.equal((await commands.GET(new Request("http://localhost"), { params: Promise.resolve({ id: mode }) })).status, 200);
    const events = route("../app/api/agent/[id]/events/route.ts", dependencies);
    const response = await events.GET(new Request("http://localhost/api/agent/id/events"), { params: Promise.resolve({ id: mode }) });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /ready/);
    assert.ok(sends >= 1);
  }
});

async function learnerFixture(root) {
  globalThis.__piStartupConfig = parseStartupConfig("all");
  const id = rpc.createPersistedGenericSession(root, "Legacy learner");
  const path = await resolveSessionPath(id);
  const manager = SessionManager.open(path);
  const harness = new LearningHarness({ databasePath: ":memory:" });
  const course = await harness.publishCourseVersion("fixture", [{ name: "fixture.md", kind: "markdown", mediaType: "text/markdown", content: "A traceable learner source." }], { createdAt: "2026-10-15T00:00:00.000Z" });
  harness.openStudentSession({ sessionStore: manager, courseVersionId: course.courseVersionId, createdAt: "2026-10-15T00:00:00.000Z" });
  harness.close();
  return { id, path, manager };
}

test("Study-only outer restore classifies legacy journal before general admission and still rejects ordinary sessions", async (t) => {
  const root = setup(t, "study-research");
  const learner = await learnerFixture(root);
  globalThis.__piStartupConfig = parseStartupConfig("study-research");
  const reachedBase = new Error("Legacy reconciliation reached Base before any Agent");
  globalThis.__piLearningHarness = { reconcileRuntimeSession() { throw reachedBase; } };
  await assert.rejects(() => rpc.startRpcSession(learner.id, learner.path, root), (error) => error === reachedBase);
  globalThis.__piStartupConfig = parseStartupConfig("all");
  const ordinary = rpc.createPersistedGenericSession(root, "Ordinary");
  const ordinaryPath = await resolveSessionPath(ordinary);
  globalThis.__piStartupConfig = parseStartupConfig("study-research");
  await assert.rejects(() => rpc.startRpcSession(ordinary, ordinaryPath, root), { code: "MODE_DISABLED_AT_STARTUP", moduleId: "general" });
});

test("disabled legacy learners cannot acquire generic bindings or seed project conversations", async (t) => {
  const root = setup(t, "general");
  const learner = await learnerFixture(root);
  globalThis.__piStartupConfig = parseStartupConfig("general");
  const bytes = readFileSync(learner.path, "utf8");
  await assert.rejects(() => rpc.activateGenericModePack({ sessionId: learner.id, modePackId: "general", expectedSnapshotId: null, idempotencyKey: "boundary" }), /Course-bound sessions must switch through the Learning Harness/);
  await assert.rejects(() => projects.createConversationFromSession({ sourceSessionId: learner.id, requestId: "boundary-new" }), /学生会话|Course-bound/);
  await assert.rejects(() => projects.createProjectFolder({ id: "boundary-folder", title: "Folder", cwd: root, sourceSessionId: learner.id }), /学生会话|Course-bound/);
  assert.equal(readFileSync(learner.path, "utf8"), bytes);
});

test("ordinary inheritance avoids Harness and malformed learner journals remain visible", async (t) => {
  const root = setup(t, "general");
  const parent = { getSessionId: () => "ordinary-parent", getBranch: () => [] };
  const child = { getSessionId: () => "ordinary-child", getBranch: () => [] };
  assert.equal(harnessServer.inheritHarnessSession(parent, child), null);
  globalThis.__piStartupConfig = parseStartupConfig("all");
  const id = rpc.createPersistedGenericSession(root, "Ordinary child");
  const path = await resolveSessionPath(id);
  globalThis.__piStartupConfig = parseStartupConfig("general");
  assert.equal(harnessServer.inheritHarnessSessionFile(parent, path), null);
  const corrupt = { getSessionId: () => "corrupt", getBranch: () => [{ type: "custom", id: "bad", customType: RUNTIME_JOURNAL_CUSTOM_TYPE, data: { broken: true } }] };
  assert.throws(() => harnessServer.reconcileHarnessSession(corrupt), { code: "MODE_DISABLED_AT_STARTUP" });
  globalThis.__piStartupConfig = parseStartupConfig("study-research");
  assert.throws(() => harnessServer.reconcileHarnessSession(corrupt), /journal|version|unknown|missing|record/i);
});

test("ordinary fork and clone HTTP results preserve their child without entering learner inheritance", async (t) => {
  const root = setup(t, "general,coding");
  const parentId = rpc.createPersistedGenericSession(root, "Ordinary parent");
  const childId = rpc.createPersistedGenericSession(root, "Ordinary child");
  const parentPath = await resolveSessionPath(parentId), childPath = await resolveSessionPath(childId);
  const wrapper = { inner: { sessionManager: SessionManager.open(parentPath) }, isAlive: () => true,
    send: async () => ({ cancelled: false, newSessionId: childId }) };
  const commands = route("../app/api/agent/[id]/route.ts", { getRpcSession: () => wrapper, resolveSessionPath });
  for (const type of ["fork", "clone"]) {
    const response = await commands.POST(new Request("http://localhost/api/agent/id", { method: "POST", body: JSON.stringify({ type }) }), { params: Promise.resolve({ id: parentId }) });
    assert.equal(response.status, 200, await response.text());
    assert.equal(SessionManager.open(childPath).getSessionId(), childId);
  }
});
