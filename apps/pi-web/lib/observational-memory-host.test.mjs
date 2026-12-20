import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { semanticEntries, observationCoverageComplete, observationalMemoryApi } = await createJiti(import.meta.url).import("./observational-memory-host.ts");
const { createHostPluginLoader } = await createJiti(import.meta.url).import("./host-plugin-loader.ts");

test("the memory plugin leaves compaction timing to the active session while retaining observation and summary hooks", async () => {
  const { default: observationalMemory } = await createHostPluginLoader().import("../node_modules/pi-observational-memory/src/index.ts");
  const events = new Map();
  const pi = { on: (name, handler) => { const listeners = events.get(name) ?? []; listeners.push(handler); events.set(name, listeners); return () => {}; },
    registerCommand() {}, registerTool() {} };
  observationalMemory(observationalMemoryApi(pi));
  assert.equal(events.has("agent_settled"), false, "the plugin must not start a second idle-only compactor");
  assert.ok(events.has("agent_start"));
  assert.ok(events.has("turn_end"));
  assert.ok(events.has("session_before_compact"), "the actual memory plugin still supplies compaction summaries");
});

test("the real memory status command reports the host's 80% threshold rather than the retired 81k trigger", async () => {
  const { default: observationalMemory } = await createHostPluginLoader().import("../node_modules/pi-observational-memory/src/index.ts");
  const commands = new Map();
  const pi = { on: () => () => {}, registerCommand: (name, command) => commands.set(name, command), registerTool() {} };
  observationalMemory(observationalMemoryApi(pi));
  let notice;
  await commands.get("om:status").handler("", {
    cwd: process.cwd(), sessionManager: { getBranch: () => [] }, model: { contextWindow: 500_000 },
    getContextUsage: () => ({ tokens: 120_000, contextWindow: 500_000, percent: 24 }),
    ui: { notify: (message) => { notice = message; } },
  });
  assert.match(notice, /400,000/);
  assert.match(notice, /80%/);
  assert.doesNotMatch(notice, /81,000/);
});

test("observation receives user and assistant meaning without tool calls, tool output, thinking, or workflow status", () => {
  const entries = [
    { id: "1", type: "message", message: { role: "user", content: [{ type: "text", text: "Keep the original goal" }] } },
    { id: "2", type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "SECRET_THINKING" }, { type: "toolCall", name: "SECRET_TOOL", arguments: { input: "SECRET_ARGUMENT" } }, { type: "text", text: "Completed the review" }] } },
    { id: "3", type: "message", message: { role: "toolResult", content: [{ type: "text", text: "SECRET_RESULT" }] } },
    { id: "4", type: "custom_message", customType: "pi-caw:status", content: "STATUS_NOISE" },
  ];
  const rendered = JSON.stringify(semanticEntries(entries));
  assert.match(rendered, /Keep the original goal/); assert.match(rendered, /Completed the review/);
  for (const sentinel of ["SECRET_THINKING", "SECRET_TOOL", "SECRET_ARGUMENT", "SECRET_RESULT", "STATUS_NOISE"]) assert.ok(!rendered.includes(sentinel));
  assert.equal(entries[1].message.content.length, 3, "the original transcript must remain intact");
});

test("course workflow instructions are not mistaken for conversation or an uncovered user goal", () => {
  const entries = [
    { id: "goal", type: "message", message: { role: "user", content: "Keep the original lesson" } },
    { id: "instructions", type: "custom_message", customType: "course-workflow-instructions", content: "RUNTIME_INSTRUCTIONS_REPEATED_ON_EACH_TURN" },
    { id: "result", type: "custom_message", customType: "course-workflow-result", content: "Run failed and needs recovery" },
    { id: "cut", type: "message", message: { role: "user", content: "Continue" } },
    { id: "obs", type: "custom", customType: "om.observations.recorded", data: { coversUpToId: "result", observations: [{ id: "aabbccddeeff", content: "The run failed", timestamp: "now", relevance: "high", sourceEntryIds: ["goal", "result"], tokenCount: 2 }] } },
  ];
  const projected = JSON.stringify(semanticEntries(entries));
  assert.ok(!projected.includes("RUNTIME_INSTRUCTIONS_REPEATED_ON_EACH_TURN"));
  assert.match(projected, /Keep the original lesson/);
  assert.match(projected, /Run failed and needs recovery/);
  assert.equal(entries[1].content, "RUNTIME_INSTRUCTIONS_REPEATED_ON_EACH_TURN", "the saved history remains intact");
  entries[4].data.coversUpToId = "goal";
  entries.splice(2, 1); // Only the mechanical instruction remains between the observation and the cut.
  assert.equal(observationCoverageComplete(entries, "cut"), true);
});

test("observation must reach the cut, ignoring only removed mechanical entries", () => {
  const source = [
    { id: "a", type: "message", message: { role: "user", content: "Goal" } },
    { id: "b", type: "message", message: { role: "toolResult", content: "noise" } },
    { id: "c", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Result" }] } },
    { id: "cut", type: "message", message: { role: "user", content: "Recent" } },
    { id: "obs", type: "custom", customType: "om.observations.recorded", data: { coversUpToId: "a", observations: [{ id: "aabbccddeeff", content: "Goal", timestamp: "now", relevance: "high", sourceEntryIds: ["a"], tokenCount: 1 }] } },
  ];
  assert.equal(observationCoverageComplete(source, "cut"), false);
  source[4].data.coversUpToId = "c";
  assert.equal(observationCoverageComplete(source, "cut"), true);
  source[4].data.coversUpToId = "obs";
  assert.equal(observationCoverageComplete(source, "cut"), false, "a marker beyond the cut is excluded by the plugin projection");
  assert.equal(observationCoverageComplete(source, "missing"), false);
});

test("legacy sessions fall back to semantic summary; failed summaries cannot fall through", async () => {
  let callback, prompt, notify, calledObserver = false;
  const pi = { on: (_name, handler) => { callback = handler; return () => {}; }, getThinkingLevel: () => "off" };
  observationalMemoryApi(pi).on("session_before_compact", () => { calledObserver = true; return { compaction: { summary: "unsafe" } }; });
  const model = { provider: "test", id: "test", api: "test", maxTokens: 20000 };
  const ctx = { model, hasUI: true, ui: { notify: value => { notify = value; } }, modelRegistry: {
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test" }),
    streamSimple: (_model, context) => { prompt = JSON.stringify(context); return { result: async () => ({ role: "assistant", content: [{ type: "text", text: "Concise checkpoint" }], stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }) }; },
  } };
  const event = { reason: "manual", signal: new AbortController().signal, branchEntries: [
    { type: "compaction", id: "old", summary: "Prior context", details: { readFiles: ["old.txt"], modifiedFiles: [] } },
    { type: "message", id: "cut", message: { role: "user", content: "recent" } },
  ], preparation: { firstKeptEntryId: "cut", previousSummary: "Prior context", tokensBefore: 100,
    messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "New goal" }] }, { role: "toolResult", content: [{ type: "text", text: "SECRET_OUTPUT" }] },
      { role: "custom", customType: "course-workflow-instructions", content: "RUNTIME_INSTRUCTIONS_REPEATED_ON_EACH_TURN" }],
    turnPrefixMessages: [], isSplitTurn: false, settings: { reserveTokens: 16384 }, fileOps: { read: new Set(), written: new Set(), edited: new Set() } } };
  const result = await callback(event, ctx);
  assert.equal(calledObserver, false); assert.match(prompt, /Prior context/); assert.match(prompt, /New goal/); assert.ok(!prompt.includes("SECRET_OUTPUT"));
  assert.ok(!prompt.includes("RUNTIME_INSTRUCTIONS_REPEATED_ON_EACH_TURN"));
  assert.match(result.compaction.summary, /Concise checkpoint/); assert.deepEqual(result.compaction.details.readFiles, ["old.txt"]);
  ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: false, error: "authentication failed" });
  assert.deepEqual(await callback(event, ctx), { cancel: true }); assert.match(notify, /authentication failed/);
});

test("observational checkpoints carry legacy files once without duplicating legacy metadata", async () => {
  let callback;
  const pi = { on: (_name, handler) => { callback = handler; return () => {}; } };
  observationalMemoryApi(pi).on("session_before_compact", () => ({ compaction: {
    summary: "Recent observations", firstKeptEntryId: "cut", tokensBefore: 100, details: { type: "om.folded" },
  } }));
  const legacy = "Previous goal\n\n<read-files>\nG:/project/a.ts\n</read-files>\n\n<modified-files>\nG:/project/b.ts\n</modified-files>";
  const entries = [
    { id: "old", type: "compaction", details: { semanticLegacySummary: legacy, readFiles: ["G:/project/a.ts"], modifiedFiles: ["G:/project/b.ts"] } },
    { id: "a", type: "message", message: { role: "user", content: "New goal" } },
    { id: "cut", type: "message", message: { role: "user", content: "Recent" } },
    { id: "obs", type: "custom", customType: "om.observations.recorded", data: { coversUpToId: "a", observations: [{ id: "aabbccddeeff", content: "Goal", timestamp: "now", relevance: "high", sourceEntryIds: ["a"], tokenCount: 1 }] } },
  ];
  const event = { reason: "manual", branchEntries: entries, preparation: { previousSummary: legacy, firstKeptEntryId: "cut",
    fileOps: { read: new Set(), written: new Set(), edited: new Set() } } };
  const { compaction } = await callback(event, { hasUI: false });
  assert.equal((compaction.summary.match(/<read-files>/g) ?? []).length, 1);
  assert.equal((compaction.summary.match(/<modified-files>/g) ?? []).length, 1);
  assert.equal(compaction.details.semanticLegacySummary, "Previous goal");
  assert.deepEqual(compaction.details.readFiles, ["G:/project/a.ts"]);
  assert.deepEqual(compaction.details.modifiedFiles, ["G:/project/b.ts"]);
});
