import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { observationalMemoryApi } = await jiti.import("./observational-memory-host.ts");
const { createHostPluginLoader } = await jiti.import("./host-plugin-loader.ts");
const { default: observationalMemory } = await createHostPluginLoader().import("../node_modules/pi-observational-memory/src/index.ts");

test("the installed memory plugin waits for 100k context growth and keeps routine worker notices quiet", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-memory-cadence-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    await writeFile(join(dir, "settings.json"), JSON.stringify({ "observational-memory": {
      observeAfterTokens: 100_000, reflectAfterTokens: 100_000, showWorkerNotifications: false,
    } }));
    const faux = createFauxCore({ models: [{ id: "memory-test", contextWindow: 500_000, maxTokens: 100 }] });
    faux.setResponses([fauxAssistantMessage("No new observations.")]);
    const handlers = new Map();
    const pi = { on: (name, handler) => { handlers.set(name, handler); return () => {}; }, registerTool() {}, registerCommand() {}, appendEntry() {} };
    observationalMemory(observationalMemoryApi(pi));
    let tokens = 99_999;
    const notices = [];
    const ctx = { cwd: dir, hasUI: true, ui: { notify: (message, level) => notices.push({ message, level }) },
      model: faux.getModel(), modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test" }), streamSimple: faux.streamSimple },
      getContextUsage: () => ({ tokens, contextWindow: 500_000 }),
      sessionManager: { getBranch: () => [{ id: "a", type: "message", message: { role: "user", content: "A goal to remember", timestamp: Date.now() } }] },
    };
    handlers.get("agent_start")({}, ctx);
    await nextTurn();
    assert.equal(faux.state.callCount, 0, "below 100k the observer must not start");
    tokens = 100_000;
    handlers.get("turn_end")({}, ctx);
    for (let i = 0; i < 100 && faux.state.callCount === 0; i++) await nextTurn();
    assert.equal(faux.state.callCount, 1, "at 100k the observer can start");
    for (let i = 0; i < 10; i++) await nextTurn();
    assert.deepEqual(notices.filter((notice) => notice.level === "info"), []);

    const failingHandlers = new Map();
    observationalMemory(observationalMemoryApi({ ...pi, on: (name, handler) => { failingHandlers.set(name, handler); return () => {}; } }));
    const failureNotices = [];
    failingHandlers.get("turn_end")({}, { ...ctx,
      ui: { notify: (message, level) => failureNotices.push({ message, level }) },
      modelRegistry: { ...ctx.modelRegistry, getApiKeyAndHeaders: async () => ({ ok: false, error: "test authentication failure" }) },
    });
    for (let i = 0; i < 100 && failureNotices.length === 0; i++) await nextTurn();
    assert.equal(failureNotices[0]?.level, "warning", "memory-worker failures remain visible");
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
