import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createExactSystemPromptExtension, EXACT_SYSTEM_PROMPT_EXTENSION_NAME } = await jiti.import("./exact-system-prompt.ts");

function loadHandlers(extension) {
  const handlers = new Map();
  const unsubscribes = [];
  extension.factory({
    on: (event, handler) => {
      handlers.set(event, handler);
      const unsubscribe = () => handlers.delete(event);
      unsubscribes.push(unsubscribe);
      return unsubscribe;
    },
  });
  return { handlers, unsubscribes };
}

test("forces the exact prompt for each run through before_agent_start", async () => {
  let prompt = "context files";
  const extension = createExactSystemPromptExtension(() => prompt);
  assert.equal(extension.name, EXACT_SYSTEM_PROMPT_EXTENSION_NAME);
  assert.equal(extension.hidden, true);

  const { handlers } = loadHandlers(extension);
  assert.deepEqual([...handlers.keys()], ["before_agent_start"]);
  const handler = handlers.get("before_agent_start");
  const event = { type: "before_agent_start", prompt: "hi", systemPrompt: "Pi sections" };

  assert.deepEqual(await handler(event, {}), { systemPrompt: "context files" });
  // Reloaded context files are picked up by the next run.
  prompt = "updated context files";
  assert.deepEqual(await handler(event, {}), { systemPrompt: "updated context files" });
});

test("leaves the prompt alone when no exact prompt is configured", async () => {
  const { handlers } = loadHandlers(createExactSystemPromptExtension(() => undefined));
  assert.equal(await handlers.get("before_agent_start")({ type: "before_agent_start", prompt: "hi" }, {}), undefined);
});

test("Pi's before_agent_start hook supplies the current exact host prompt", () => {
  const handlers = new Map();
  const promptRef = { current: () => "first prompt" };
  const extension = createExactSystemPromptExtension(promptRef);
  extension.factory({ on: (event, handler) => handlers.set(event, handler) });

  assert.equal(typeof handlers.get("before_agent_start"), "function");
  assert.deepEqual(handlers.get("before_agent_start")(), { systemPrompt: "first prompt" });

  promptRef.current = () => "updated prompt";
  assert.deepEqual(handlers.get("before_agent_start")(), { systemPrompt: "updated prompt" });
});
