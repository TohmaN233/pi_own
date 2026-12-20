import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { estimateTokens } from "@earendil-works/pi-coding-agent";

const { projectCawSnapshotMessages, readCawSnapshotChunk } = await createJiti(import.meta.url).import("./caw-snapshot-context.ts");

test("eleven large run snapshots in one tool batch are bounded in model context and stay recoverable", () => {
  const snapshots = Array.from({ length: 11 }, (_, index) => ({
    role: "toolResult", toolName: "caw", toolCallId: `call-${index}`, isError: false,
    details: { kind: "pi-caw", action: "run_snapshot" },
    content: [{ type: "text", text: JSON.stringify({ state: { run_id: `run-${index}`, status: "failed", nodes: {
      activity: { status: "failed", error: { code: "FAILURE", message: "preserve the failure" }, output: { report: "X".repeat(210_000) } },
    } }, next: { run_id: `run-${index}`, status: "failed", sequence: 7, parent_block: null, ready: ["activity"], approvals: [], integration_gates: [] },
    events: [{ sequence: 1, kind: "node_failed" }] }) }],
  }));
  const original = snapshots[0].content[0].text;
  const projected = projectCawSnapshotMessages(snapshots);
  assert.ok(projected.reduce((sum, message) => sum + estimateTokens(message), 0) < 50_000, "parallel snapshots must not consume the context window");
  assert.match(projected[0].content[0].text, /run-0/);
  assert.match(projected[0].content[0].text, /FAILURE/);
  assert.match(projected[0].content[0].text, /call-0/);
  assert.deepEqual(JSON.parse(projected[0].content[0].text).next.ready, ["activity"], "live control state must not be discarded");
  assert.equal(snapshots[0].content[0].text, original, "session evidence must remain unchanged");
});

test("pages an exact selected subtree from the same session without changing the saved snapshot", () => {
  const original = JSON.stringify({ state: { nodes: { "page/a": { output: "甲".repeat(15_000) } } } });
  const result = { role: "toolResult", toolName: "caw", toolCallId: "snapshot-1", isError: false,
    details: { kind: "pi-caw", action: "run_snapshot" }, content: [{ type: "text", text: original }] };
  const branch = [{ type: "message", message: result }];
  let offset = 0, pieces = "", count = 0;
  while (offset !== null) {
    const page = readCawSnapshotChunk(branch, "snapshot-1", "/state/nodes/page~1a/output", offset);
    assert.ok(page.chunk.length <= 6000); pieces += page.chunk; offset = page.next_offset; count++;
  }
  assert.ok(count > 1); assert.equal(JSON.parse(pieces), "甲".repeat(15_000));
  assert.equal(result.content[0].text, original);
  assert.throws(() => readCawSnapshotChunk(branch, "wrong-call", "", 0), /No matching/);
  assert.throws(() => readCawSnapshotChunk(branch, "snapshot-1", "/state/missing", 0), /does not exist/);
  assert.throws(() => readCawSnapshotChunk(branch, "snapshot-1", "/state/~2", 0), /Invalid JSON Pointer/);
});

test("leaves small snapshots, other tools, and errors unchanged", () => {
  const messages = [
    { role: "toolResult", toolName: "caw", toolCallId: "small", isError: false, details: { action: "run_snapshot" }, content: [{ type: "text", text: "{}" }] },
    { role: "toolResult", toolName: "other", toolCallId: "other", isError: false, content: [{ type: "text", text: "X".repeat(20_000) }] },
    { role: "toolResult", toolName: "caw", toolCallId: "error", isError: true, details: { action: "run_snapshot" }, content: [{ type: "text", text: "failure" }] },
  ];
  const projected = projectCawSnapshotMessages(messages);
  for (let i = 0; i < messages.length; i++) assert.strictEqual(projected[i], messages[i]);
});
