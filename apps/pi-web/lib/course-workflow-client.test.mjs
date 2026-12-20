import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const { startAndRefreshCourseWorkflow } = await createJiti(import.meta.url).import("./course-workflow-client.ts");

test("a failed status refresh preserves the original start failure and never starts twice", async () => {
  let starts = 0;
  await assert.rejects(startAndRefreshCourseWorkflow(async () => { starts++; throw new Error("original start failure"); }, async () => { throw new Error("status unavailable"); }),
    error => error instanceof AggregateError && /original start failure/.test(error.message) && /status unavailable/.test(error.message));
  assert.equal(starts, 1);
});

test("a confirmed start followed by a failed read warns against duplicate execution", async () => {
  let starts = 0;
  await assert.rejects(startAndRefreshCourseWorkflow(async () => { starts++; }, async () => { throw new Error("offline"); }), /已确认.*offline.*避免重复启动/);
  assert.equal(starts, 1);
});
