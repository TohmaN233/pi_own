import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { courseWorkspaceErrorMessage, courseWorkspaceErrorLog } = await createJiti(import.meta.url).import("./course-workspace-errors.ts");

test("workspace failures retain their action and Error message in serialized browser logs", () => {
  const failure = new Error("A Mode Pack activation is already in progress");
  assert.equal(JSON.stringify({ error: failure }), '{"error":{}}', "the previous logging shape loses the reason");
  const log = courseWorkspaceErrorLog("restore-runtime", "session-1", failure);
  assert.match(JSON.stringify(log), /restore-runtime/);
  assert.match(JSON.stringify(log), /activation is already in progress/);
  assert.equal(courseWorkspaceErrorMessage({ message: "Network unavailable", code: "NETWORK" }), "Network unavailable");
});
