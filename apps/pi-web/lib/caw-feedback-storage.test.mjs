import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createEventBus, SessionManager } from "@earendil-works/pi-coding-agent";
import { cawFeedbackStorageEvents } from "./caw-feedback-storage.ts";

test("CAW's transcript subscriber receives compact feedback and Host subscribers retain node details", t => {
  const root = mkdtempSync(join(tmpdir(), "pi-caw-feedback-storage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const session = SessionManager.open(join(root, "session.jsonl"), root, root);
  session.appendMessage({ role: "user", content: "run", timestamp: 1 });
  session.appendMessage({ role: "assistant", content: [], timestamp: 2 });
  const events = createEventBus();
  const raw = [];
  events.on("pi-caw:run-feedback", value => { raw.push(value); });
  const compact = cawFeedbackStorageEvents(events);
  const channel = "pi-caw:run-feedback";
  const summary = { run_id: "run", workflow_name: "Build", active_nodes: ["Compile"], completed: 0, total: 1, files: [], status: "running" };
  let previous;
  const unsubscribe = compact.on(channel, value => {
    if (JSON.stringify(value) === JSON.stringify(previous)) return;
    session.appendCustomMessageEntry("pi-caw:status", "Build", true, value);
    previous = value;
  });
  compact.emit(channel, { ...summary, nodes: [{ activity: "x".repeat(100_000) }] });
  compact.emit(channel, { ...summary, nodes: [{ activity: "y".repeat(100_000) }] });
  compact.emit(channel, { ...summary, status: "succeeded", files: ["C:/work/result.pdf"], nodes: [] });
  unsubscribe();
  assert.equal(raw.length, 3);
  assert.equal(raw[0].nodes[0].activity.length, 100_000);
  const history = readFileSync(session.getSessionFile(), "utf8");
  assert.ok(Buffer.byteLength(history) < 2_000);
  const statuses = history.trimEnd().split("\n").map(JSON.parse).filter(entry => entry.customType === "pi-caw:status");
  assert.deepEqual(statuses.map(entry => entry.details.status), ["running", "succeeded"]);
  assert.deepEqual(statuses[1].details.files, ["C:/work/result.pdf"]);
});
