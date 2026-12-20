import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { singleAvailableMode } = await createJiti(import.meta.url).import("./new-conversation-mode.ts");
const mode = (id, selectable = true) => ({ modePackId: id, title: id, description: "", selectable, reason: "" });

test("only a single enabled mode bypasses the mode chooser", () => {
  assert.equal(singleAvailableMode([mode("course-builder")]), "course-builder");
  assert.equal(singleAvailableMode([mode("course-builder"), mode("creative")]), null);
  assert.equal(singleAvailableMode([mode("course-builder"), mode("creative", false)]), null);
  assert.equal(singleAvailableMode([mode("course-builder", false)]), null);
  assert.equal(singleAvailableMode([]), null);
});
