import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { applyHostCompactionPolicy } = await jiti.import("./compaction-policy.ts");
const { observationalMemoryApi } = await jiti.import("./observational-memory-host.ts");
const { createHostPluginLoader } = await jiti.import("./host-plugin-loader.ts");
const { default: observationalMemory } = await createHostPluginLoader().import("../node_modules/pi-observational-memory/src/index.ts");

for (const coveredByObservations of [false, true]) test(
  `installed Pi continues an active run after ${coveredByObservations ? "observational" : "semantic"} compaction`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-auto-compact-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let session;
  try {
    const faux = fauxProvider({ models: [{ id: "small-context", contextWindow: 2600, maxTokens: 100 }] });
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
    modelRuntime.registerNativeProvider(faux.provider);
    const settings = applyHostCompactionPolicy(SettingsManager.inMemory({ compaction: { enabled: true, keepRecentTokens: 1750 } }));
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager: settings,
      extensionFactories: [(pi) => observationalMemory(observationalMemoryApi(pi))],
      noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
    await loader.reload();
    let toolCalls = 0;
    const toolResult = `completed-tool-result:${"x".repeat(6800)}`;
    ({ session } = await createAgentSession({ cwd: dir, agentDir: dir, modelRuntime, model: faux.getModel(),
      sessionManager: SessionManager.inMemory(dir), settingsManager: settings, resourceLoader: loader, tools: ["work_once"],
      customTools: [{ name: "work_once", label: "Work", description: "Complete the original task once", parameters: Type.Object({}),
        execute: async () => { toolCalls++; return { content: [{ type: "text", text: toolResult }], details: {} }; } }],
    }));
    await session.bindExtensions({});
    const events = [];
    let compacting = false;
    session.subscribe((event) => {
      events.push(event);
      if (event.type === "compaction_start") compacting = true;
      if (event.type === "compaction_end") compacting = false;
    });
    let resumed = "";
    const nextResponse = (context) => {
      if (compacting) return fauxAssistantMessage("checkpoint of original goal and progress");
      resumed = JSON.stringify(context.messages);
      return fauxAssistantMessage("finished the original task");
    };
    faux.setResponses([
      fauxAssistantMessage(`old history:${"a".repeat(800)}`),
      fauxAssistantMessage(`recent history:${"b".repeat(800)}`),
      fauxAssistantMessage(fauxToolCall("work_once", {}), { stopReason: "toolUse" }),
      nextResponse, nextResponse, nextResponse,
    ]);
    await session.prompt("remember the original goal");
    await session.prompt("continue the preparation");
    if (coveredByObservations) {
      const coveredId = session.sessionManager.getLeafId();
      session.sessionManager.appendCustomEntry("om.observations.recorded", {
        coversUpToId: coveredId,
        observations: [{ id: "aabbccddeeff", content: "checkpoint of original goal and progress", timestamp: new Date().toISOString(),
          relevance: "high", sourceEntryIds: [coveredId], tokenCount: 8 }],
      });
    }
    assert.equal(events.filter((event) => event.type === "compaction_start").length, 0);
    const startCount = events.filter((event) => event.type === "agent_start").length;
    await session.prompt("finish the original task");

    assert.equal(toolCalls, 1, `a completed tool must never be replayed: ${JSON.stringify(events.filter(event => event.type === "message_end").map(event => event.message))}`);
    assert.equal(events.filter((event) => event.type === "agent_start").length, startCount + 1);
    const compacted = events.filter((event) => event.type === "compaction_end");
    assert.equal(compacted.length, 1, JSON.stringify(compacted));
    assert.equal(compacted[0].aborted, false);
    assert.equal(compacted[0].reason, "threshold");
    if (coveredByObservations) assert.equal(compacted[0].result.details.type, "om.folded");
    assert.match(resumed, /checkpoint of original goal and progress/);
    assert.match(resumed, /completed-tool-result/);
    assert.equal(session.getLastAssistantText(), "finished the original task");
  } finally {
    session?.dispose();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
