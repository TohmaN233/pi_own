import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

test("Assignment production starts with old tasks even when history maintenance is blocked", async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-course-maintenance-"));
  const cwd = join(root, "course"); mkdirSync(cwd);
  const env = { PI_LEARNING_HARNESS_DIR: join(root, "harness"), PI_CODING_AGENT_DIR: join(root, "agent") };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    globalThis.__piLearningHarness?.close(); globalThis.__piLearningHarness = undefined;
    for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value;
    rmSync(root, { recursive: true, force: true });
  });
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");
  const { cacheSessionPath } = await jiti.import("./session-reader.ts");
  const { getCourseBuilderHost } = await jiti.import("./course-builder-service.ts");
  const { createDefaultCourseBuilderProject } = await jiti.import("./course-builder-defaults.ts");
  const { registerCourseWorkflowControl, prepareCourseWorkflowTask, startCourseWorkflowTask, listCourseWorkflowTasks, cleanupCourseWorkflowTasks } = await jiti.import("./course-workflow-tasks.ts");
  const session = SessionManager.create(cwd), sid = session.getSessionId(), file = session.getSessionFile();
  mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, `${JSON.stringify(session.getHeader())}\n`); cacheSessionPath(sid, file);
  const host = getCourseBuilderHost(), project = host.createProject(createDefaultCourseBuilderProject()); host.bindSession(sid, project.projectId);
  const assignment = host.createAssignment(sid, { title: "Assignment", brief: "Prepare questions" });
  host.saveAssignmentDraft(sid, assignment.assignmentId, { overview: "Plan", tasks: ["Question"], deliverables: ["PDF"], rubric: ["Reasoning"], solutionNotes: ["Solution"], materialIds: [] }, assignment.revision);
  const runs = new Map(); let cleanupCalls = 0;
  const release = registerCourseWorkflowControl(sid, async (operation, args) => {
    if (operation === "cleanup_run_history") { cleanupCalls++; throw Object.assign(new Error("Existing history maintenance ownership requires exact inspection"), { code: "HISTORY_OWNER_PENDING" }); }
    if (operation === "list") return [{ id: "course-production", status: "ready", enabled: true, revision_hash: "a".repeat(64), validation: { valid: true } }];
    if (operation === "run") { const state = { run_id: args.run_id, workflow_id: args.workflow_id, main_actor: sid, inputs: args.inputs, permissions: { workspace: args.workspace }, status: "running", nodes: {} }; runs.set(args.run_id, state); return state; }
    if (operation === "get") return runs.get(args.run_id);
    throw new Error(`Unexpected operation ${operation}`);
  });
  t.after(release);
  const input = { productAction: "course-assignment-artifacts", target: { assignmentId: assignment.assignmentId }, task: "Generate student TeX and teacher solution", materialIds: [] };
  const first = await prepareCourseWorkflowTask(sid, input); await startCourseWorkflowTask(sid, first.taskId);
  const second = await prepareCourseWorkflowTask(sid, input); const started = await startCourseWorkflowTask(sid, second.taskId);
  assert.equal(started.started, true); assert.equal(runs.size, 2);
  assert.equal((await listCourseWorkflowTasks(sid)).workflow.ready, true);
  assert.equal(cleanupCalls, 0, "listing and starting must not run maintenance");
  await assert.rejects(cleanupCourseWorkflowTasks(sid), { code: "HISTORY_OWNER_PENDING" });
  assert.equal(cleanupCalls, 1, "explicit cleanup must still expose the maintenance failure");
});
