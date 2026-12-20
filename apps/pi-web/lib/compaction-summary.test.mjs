import assert from "node:assert/strict";
import test from "node:test";
import { parseCompactionSummary } from "./compaction-summary.ts";

test("separates pi file metadata tags from the visible compaction summary", () => {
  const parsed = parseCompactionSummary(`## Goal
Keep the important user intent.

<read-files>
/tmp/a.ts
/tmp/b.ts
</read-files>

<modified-files>
/tmp/changed.ts
</modified-files>`);

  assert.equal(parsed.body, "## Goal\nKeep the important user intent.");
  assert.deepEqual(parsed.readFiles, ["/tmp/a.ts", "/tmp/b.ts"]);
  assert.deepEqual(parsed.modifiedFiles, ["/tmp/changed.ts"]);
});

test("a legacy checkpoint and its observation checkpoint do not duplicate file rows", () => {
  const parsed = parseCompactionSummary(`## Goal\nKeep working.\n\n<read-files>\nG:/project/input.ts\n</read-files>\n\n<modified-files>\nG:/project/output.ts\n</modified-files>\n\n<read-files>\nG:/project/input.ts\nG:/project/other.ts\n</read-files>\n\n<modified-files>\nG:/project/output.ts\n</modified-files>`);
  assert.deepEqual(parsed.readFiles, ["G:/project/input.ts", "G:/project/other.ts"]);
  assert.deepEqual(parsed.modifiedFiles, ["G:/project/output.ts"]);
});

test("leaves normal summaries unchanged", () => {
  const summary = "## Goal\nNo file metadata here.";

  assert.deepEqual(parseCompactionSummary(summary), {
    body: summary,
    readFiles: [],
    modifiedFiles: [],
  });
});

test("keeps file-like tags that are part of the summary body", () => {
  const summary = `## Critical Context
The user asked what this compact metadata means: <read-files>example</read-files>.

More summary text after the mention.`;

  assert.deepEqual(parseCompactionSummary(summary), {
    body: summary,
    readFiles: [],
    modifiedFiles: [],
  });
});
