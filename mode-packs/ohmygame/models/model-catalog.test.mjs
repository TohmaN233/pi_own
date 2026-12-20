import assert from "node:assert/strict";
import test from "node:test";
import { createHostModelCatalog, createWorkerModelCatalog, projectModelCatalog } from "./model-catalog.mjs";

const model = (id, reasoningLevels = ["off", "medium", "xhigh", "max"]) => ({ provider: "private", id, name: id, reasoning: true, reasoningLevels, contextWindow: 8192 });
const catalog = (id) => ({ revision: "revision-1", models: [model(id)], defaultModel: { provider: "private", id }, defaultReasoningLevel: "max" });

test("metadata projection excludes transport and credential fields and retains Host reasoning levels", () => {
  const input = catalog("custom/model");
  Object.assign(input.models[0], { baseUrl: "https://secret.invalid", headers: { Authorization: "secret" }, apiKey: "secret", cost: { input: 1, output: 2 }, input: ["text", "image"] });
  input.auth = { token: "secret" };
  const result = projectModelCatalog(input);
  assert.equal(JSON.stringify(result).includes("secret"), false);
  assert.deepEqual(result.models[0].reasoningLevels, ["off", "medium", "xhigh", "max"]);
  assert.equal(result.models[0].thinkingLevelMap, undefined);
  assert.deepEqual(result.models[0].cost, { input: 1, output: 2 });
  assert.throws(() => projectModelCatalog({ ...input, models: [...input.models, ...input.models] }), /Duplicate/u);
  assert.throws(() => projectModelCatalog({ ...input, defaultModel: { provider: "private", id: "disabled" } }), /outside/u);
  assert.throws(() => projectModelCatalog({ ...input, models: [{ ...model("disabled"), disabled: true }] }), /Disabled/u);
  assert.throws(() => projectModelCatalog({ ...input, models: [{ ...model("native"), provider: "codex-cli" }] }), /Native CLI/u);
});

test("Worker lookup scopes every read to the current owner without sharing cached models", () => {
  let ownerSessionId = "one";
  const reads = [];
  const worker = createWorkerModelCatalog({ resolveScope: () => ({ ownerSessionId }), call(request) { reads.push(request.scope); return catalog(request.scope.ownerSessionId); } });
  assert.equal(worker.defaultModel().id, "one");
  assert.equal(worker.availableModel("private", "two"), undefined);
  ownerSessionId = "two";
  assert.equal(worker.catalog().models[0].id, "two");
  assert.equal(worker.availableModel("private", "one"), undefined);
  assert.deepEqual(worker.catalog().models[0].reasoningLevels, ["off", "medium", "xhigh", "max"]);
  assert.throws(() => worker.snapshot({ ownerSessionId: "one" }), /trusted request/u);
  assert.equal(reads.length, 5);
  assert.throws(() => createWorkerModelCatalog({ resolveScope: () => ({}), call: () => catalog("one") }).snapshot(), /authenticated owner/u);
  assert.throws(() => createWorkerModelCatalog({ resolveScope: () => ({ ownerSessionId: "one" }), call: async () => catalog("one") }).snapshot(), /synchronous Host/u);
});

test("Host mutations enforce owner identity, current model scope and revision before persisting", async () => {
  let current = catalog("one");
  let live = true;
  const changes = [];
  const host = createHostModelCatalog({
    resolveBinding(scope, context) {
      if (!context.activeSessionIds.includes(scope.ownerSessionId)) throw new Error("owner lease denied");
      return { ownerSessionId: scope.ownerSessionId, assertCurrent() { if (!live) throw new Error("stale owner generation"); } };
    },
    readCatalog: () => current,
    async setDefaults(binding, change, assertCurrent) {
      assertCurrent();
      changes.push({ owner: binding.ownerSessionId, ...change });
      current = { ...current, revision: "revision-2", defaultReasoningLevel: change.reasoningLevel };
    },
  });
  const context = { activeSessionIds: ["one"] };
  const scope = { ownerSessionId: "one" };
  await assert.rejects(host.invoke({ operation: "snapshot", scope: { ownerSessionId: "other" } }, context), /lease denied/u);
  const request = { operation: "setDefaults", scope, model: { provider: "private", id: "one" }, reasoningLevel: "max", expectedRevision: "revision-1" };
  await assert.rejects(host.invoke({ ...request, model: { provider: "private", id: "disabled" } }, context), /admitted catalog/u);
  await assert.rejects(host.invoke({ ...request, reasoningLevel: "low" }, context), /unavailable/u);
  await assert.rejects(host.invoke({ ...request, expectedRevision: "old" }, context), /catalog changed/u);
  assert.equal(changes.length, 0);
  assert.equal((await host.invoke(request, context)).revision, "revision-2");
  assert.equal(changes.length, 1);
  live = false;
  await assert.rejects(host.invoke({ operation: "snapshot", scope }, context), /stale owner/u);
});

test("Host rechecks owner after asynchronous catalog reads and default writes", async () => {
  let live = true;
  const binding = { ownerSessionId: "one", assertCurrent() { if (!live) throw new Error("owner replaced"); } };
  const reader = createHostModelCatalog({ resolveBinding: () => binding, readCatalog: async () => { live = false; return catalog("one"); } });
  await assert.rejects(reader.invoke({ operation: "snapshot", scope: { ownerSessionId: "one" } }), /owner replaced/u);
  live = true;
  const writer = createHostModelCatalog({ resolveBinding: () => binding, readCatalog: () => catalog("one"), setDefaults: async () => { live = false; } });
  await assert.rejects(writer.invoke({ operation: "setDefaults", scope: { ownerSessionId: "one" }, model: { provider: "private", id: "one" }, reasoningLevel: "max", expectedRevision: "revision-1" }), /owner replaced/u);
});

test("background model reads require an exact durable project and conversation owner", async () => {
  const host = createHostModelCatalog({
    resolveBinding(scope) {
      if (scope.projectId !== "project" || scope.conversationId !== "conversation") throw new Error("durable model owner is unavailable");
      if (scope.ownerSessionId && scope.ownerSessionId !== "one") throw new Error("durable owner mismatch");
      return { ownerSessionId: "one", assertCurrent() {} };
    },
    readCatalog: () => catalog("one"),
  });
  const selected = await host.invoke({ operation: "snapshot", scope: { projectId: "project", conversationId: "conversation" } });
  assert.equal(selected.defaultModel.id, "one");
  await assert.rejects(host.invoke({ operation: "snapshot", scope: { projectId: "project", conversationId: "other" } }), /unavailable/u);
  await assert.rejects(host.invoke({ operation: "snapshot", scope: { projectId: "project" } }), /durable conversation binding/u);
  await assert.rejects(host.invoke({ operation: "snapshot", scope: { ownerSessionId: "two", projectId: "project", conversationId: "conversation" } }), /mismatch/u);
});

test("default preference writes cannot report success when the effective setting is shadowed", async () => {
  const host = createHostModelCatalog({ resolveBinding: () => ({ ownerSessionId: "one", assertCurrent() {} }), readCatalog: () => catalog("one"), setDefaults: async () => {} });
  await assert.rejects(host.invoke({ operation: "setDefaults", scope: { ownerSessionId: "one" }, model: { provider: "private", id: "one" }, reasoningLevel: "xhigh", expectedRevision: "revision-1" }), /did not become effective/u);
});
