import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import { once } from "node:events";
import { MessageChannel, Worker } from "node:worker_threads";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import { createSynchronousRpcServer } from "../../../mode-packs/ohmygame/sync-bridge/sync-rpc.mjs";

const agentDir = await mkdtemp(join(tmpdir(), "ohmygame-broker-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentSessionWrapper, withModePackSessionMetadataTransition } = await jiti.import("./rpc-manager.ts");
const { OhMyGameCodingSession, OhMyGameSessionBroker, parseOhMyGameInitialSettings } = await jiti.import("./ohmygame-session-broker.ts");
const { OhMyGameHostConversationStore } = await jiti.import("./ohmygame-session-broker-conversations.ts");
const { importOhMyGameTranscript } = await jiti.import("./ohmygame-session-broker-import.ts");
const { resolveSessionPath, cacheSessionPath } = await jiti.import("./session-reader.ts");
const { createDefaultResourceCatalog, resolveProfileSnapshot, reviseModePackSettings } = await jiti.import("../../../packages/profile-resource-host/src/index.ts");
const { createHostOhMyGameSessionBroker } = await jiti.import("./ohmygame-session-broker-host.ts");
const { MODE_PACK_BINDING_CUSTOM_TYPE, prepareModePackSessionBinding, recoverModePackBindingHistory } = await jiti.import("../../../packages/mode-pack-host/src/index.ts");

async function removeTestDirectory(directory, prefix) {
  const target = resolve(directory);
  assert.equal(dirname(target), resolve(tmpdir()), "Test cleanup must remain inside the explicit temporary test root");
  assert.ok(basename(target).startsWith(prefix), "Test cleanup requires its exact temporary directory prefix");
  await rm(target, { recursive: true, force: true });
}
test.after(() => removeTestDirectory(agentDir, "ohmygame-broker-agent-"));

async function setup(t, options = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "ohmygame-broker-cwd-"));
  const wrappers = new Map();
  const managers = new Map();
  const gate = { started: false };
  let starts = 0;
  const faux = fauxProvider({ models: [{ id: "faux-ohmygame-broker" }, { id: "faux-ohmygame-alternate" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  t.after(async () => {
    for (const wrapper of wrappers.values()) wrapper.destroy();
    await removeTestDirectory(cwd, "ohmygame-broker-cwd-");
  });
  const readManager = async (sessionId) => {
    if (managers.has(sessionId)) return managers.get(sessionId);
    const knownPath = await resolveSessionPath(sessionId);
    if (knownPath) {
      const manager = SessionManager.open(knownPath);
      managers.set(sessionId, manager);
      return manager;
    }
    const directory = join(agentDir, "sessions");
    const names = await readdir(directory);
    const name = names.find((value) => value.endsWith(`_${sessionId}.jsonl`));
    assert.ok(name, `Persisted Pi transcript ${sessionId} must exist`);
    const manager = SessionManager.open(join(directory, name));
    managers.set(sessionId, manager);
    return manager;
  };
  const startSession = async (sessionId) => {
    if (wrappers.has(sessionId)) return wrappers.get(sessionId);
    starts += 1;
    const settingsManager = SettingsManager.inMemory({ compaction: { keepRecentTokens: 1 } });
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [(pi) => {
        if (options.shutdownGate) pi.on("session_shutdown", async () => {
          await new Promise((resolve) => { gate.releaseShutdown = resolve; });
        });
        if (options.compactionGate) pi.on("session_before_compact", async (event) => {
          await new Promise((resolve) => { gate.releaseCompaction = resolve; });
          return { compaction: { summary: "summary", firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: 10 } };
        });
        pi.registerCommand("done", { handler: async () => {} });
        pi.registerTool({
          name: "wait", label: "wait", description: "waits for abort", parameters: { type: "object", properties: {} },
          async execute(_id, _parameters, signal) {
            gate.started = true;
            await new Promise((resolve) => {
              if (signal?.aborted) resolve();
              else signal?.addEventListener("abort", resolve, { once: true });
            });
            return { content: [{ type: "text", text: "stopped" }], details: undefined };
          },
        });
      }],
    });
    await resourceLoader.reload();
    const nativeManager = await readManager(sessionId);
    const savedModel = nativeManager.buildSessionContext().model;
    const nativeModel = savedModel && modelRuntime.getModel(savedModel.provider, savedModel.modelId);
    assert.ok(nativeModel, "Fixture must resume the actual persisted model");
    const { session } = await createAgentSession({
      cwd, agentDir, modelRuntime, model: nativeModel,
      sessionManager: nativeManager, settingsManager, resourceLoader,
    });
    const wrapper = new AgentSessionWrapper(session);
    wrappers.set(sessionId, wrapper);
    wrapper.start();
    wrapper.beginExtensionBinding();
    await wrapper.waitUntilReady();
    if (options.initialTools) session.setActiveToolsByName(options.initialTools);
    return wrapper;
  };
  const scope = {
    ownerSessionId: "authenticated-owner", ownerWorkspacePath: agentDir, workspacePath: cwd,
    resourceSnapshot: resolveProfileSnapshot({
      base: {
        version: 1, profileId: "game", revision: 1, role: "general", mode: "general", courseRequired: false,
        provider: faux.getModel("faux-ohmygame-broker").provider, model: "faux-ohmygame-broker", thinkingLevel: "off",
        externalKnowledgePolicy: "allow", tools: [], resources: [],
        instructions: ["Mode Pack: test-game", `Mode Pack content hash: sha256:${"c".repeat(64)}`, "Test game instructions"],
        packageContentHash: `sha256:${"a".repeat(64)}`,
      },
      courseVersionId: null, catalog: createDefaultResourceCatalog(), createdAt: "2026-11-17T00:00:00.000Z",
    }),
  };
  let authorized = true;
  let ownerState = "current";
  let ownerWitness = {};
  let creates = 0;
  const host = {
    assertScope(value) {
      assert.equal(authorized, true, "authorization expired");
      if (ownerState !== "current") throw new Error(`Owner wrapper is ${ownerState}`);
      assert.deepEqual(value, scope);
    },
    ownerWitness: () => ownerWitness,
    ownerStatus: () => ownerState,
    assertProjectWorkspace(binding) { assert.equal(binding.scope.workspacePath, cwd); assert.equal(binding.projectId, "project-1"); },
    async createPersistedSession(_scope, _name, initialSettings) {
      const settings = parseOhMyGameInitialSettings(initialSettings);
      const model = modelRuntime.getModel(settings?.provider ?? scope.resourceSnapshot.provider, settings?.model ?? scope.resourceSnapshot.model);
      if (!model) throw new Error("Initial model is unavailable in the Host registry");
      creates += 1;
      const manager = SessionManager.create(cwd, join(agentDir, "sessions"));
      manager.appendSessionInfo("New conversation");
      const initialSnapshot = settings ? reviseModePackSettings(scope.resourceSnapshot, settings, createDefaultResourceCatalog()) : scope.resourceSnapshot;
      const prepared = prepareModePackSessionBinding({ sessionId: manager.getSessionId(), targetSnapshot: initialSnapshot, history: [], idempotencyKey: "test-native-initial-binding" });
      manager.appendCustomEntry(MODE_PACK_BINDING_CUSTOM_TYPE, prepared.binding);
      manager.appendModelChange(model.provider, model.id);
      manager.appendThinkingLevelChange(settings?.thinkingLevel ?? scope.resourceSnapshot.thinkingLevel);
      await mkdir(dirname(manager.getSessionFile()), { recursive: true });
      await writeFile(manager.getSessionFile(), `${[manager.getHeader(), ...manager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n")}\n`, { flag: "wx", mode: 0o600 });
      cacheSessionPath(manager.getSessionId(), manager.getSessionFile());
      managers.set(manager.getSessionId(), SessionManager.open(manager.getSessionFile(), dirname(manager.getSessionFile()), cwd));
      return manager.getSessionId();
    },
    startSession,
    readSession: readManager,
    async closeSession(id) {
      const wrapper = wrappers.get(id);
      if (wrapper?.isRunning()) throw new Error("Wait for the agent to finish before archiving this conversation");
      if (wrapper) {
        await wrapper.shutdown({ reason: "reload" });
        wrappers.delete(id);
      }
    },
    async mutateMetadata(_binding, id, mutation, assertCurrent) {
      return withModePackSessionMetadataTransition(id, async () => {
        assertCurrent();
        const manager = await readManager(id);
        if (mutation.type === "set_session_name") manager.appendSessionInfo(mutation.name);
        else if (mutation.type === "append_custom_entry") return manager.appendCustomEntry(mutation.customType, mutation.data);
        else {
          const recovery = recoverModePackBindingHistory(manager.getEntries(), id);
          assert.ok(recovery.current);
          const patch = mutation.type === "set_model" ? { provider: mutation.provider, model: mutation.modelId } : { thinkingLevel: mutation.level };
          if (mutation.type === "set_model") assert.ok(modelRuntime.getModel(mutation.provider, mutation.modelId));
          const next = reviseModePackSettings(recovery.current.snapshot, patch, createDefaultResourceCatalog());
          const prepared = prepareModePackSessionBinding({ sessionId: id, targetSnapshot: next, history: recovery.history, inherited: recovery.inherited, idempotencyKey: randomUUID() });
          assertCurrent();
          manager.appendCustomEntry(MODE_PACK_BINDING_CUSTOM_TYPE, prepared.binding);
          manager.appendModelChange(next.provider, next.model);
          manager.appendThinkingLevelChange(next.thinkingLevel);
        }
      });
    },
    assertSession(wrapper) { assert.equal(wrappers.get(wrapper.sessionId), wrapper); },
  };
  const directory = join(cwd, ".broker");
  const broker = new OhMyGameSessionBroker(directory, host);
  const binding = { scope, projectId: "project-1", conversationId: "conversation-1" };
  return { cwd, faux, gate, broker, binding, wrappers, managers, directory, host, creates: () => creates, starts: () => starts, revoke: () => { authorized = false; },
    setOwnerState(state) { ownerState = state; },
    renewOwner() { ownerState = "current"; ownerWitness = {}; },
  };
}

async function waitFor(condition) {
  for (let i = 0; i < 300; i += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("Expected session state was not reached");
}

test("concurrent acquisition and a new broker reuse the one persisted Pi conversation identity", async (t) => {
  const setupResult = await setup(t);
  const { broker, binding, directory, host } = setupResult;
  const [first, second] = await Promise.all([broker.createSession(binding), broker.createSession(binding)]);
  assert.equal(first, second);
  assert.equal(setupResult.creates(), 1);
  const records = await readdir(directory);
  assert.equal(records.length, 1);
  const record = JSON.parse(await readFile(join(directory, records[0]), "utf8"));
  assert.equal(record.piSessionId, first.sessionId);
  assert.equal(record.ownerSessionId, binding.scope.ownerSessionId);
  await first.dispose();
  const restored = await new OhMyGameSessionBroker(directory, host).createSession(binding);
  assert.equal(restored.sessionId, first.sessionId);
  assert.equal(setupResult.creates(), 1);
  const another = await broker.createSession({ ...binding, conversationId: "conversation-2" });
  assert.notEqual(another.sessionId, first.sessionId);
  assert.equal(setupResult.creates(), 2);
  await restored.dispose();
  await another.dispose();
});

test("prompt waits through real Pi tool execution and abort settles it with SDK events", async (t) => {
  const { broker, binding, faux, gate, wrappers } = await setup(t);
  const session = await broker.createSession(binding);
  const events = [];
  session.subscribe((event) => events.push(event.type));
  faux.setResponses([fauxAssistantMessage([fauxToolCall("wait", {})], { stopReason: "toolUse" })]);
  let completed = false;
  const pending = session.prompt("wait until stopped").then(() => { completed = true; });
  await waitFor(() => gate.started);
  assert.equal(completed, false);
  const wrapperEvents = [];
  wrappers.get(session.sessionId).onEvent((event) => wrapperEvents.push(event));
  await wrappers.get(session.sessionId).send({ type: "prompt", message: "/done", requestId: "unrelated-command" });
  await waitFor(() => wrapperEvents.some((event) => event.type === "prompt_done" && event.requestId === "unrelated-command"));
  await wrappers.get(session.sessionId).send({ type: "prompt", message: "/done" });
  await waitFor(() => wrapperEvents.some((event) => event.type === "prompt_done" && !event.requestId));
  assert.equal(completed, false);
  await assert.rejects(session.prompt("concurrent"), /busy/);
  await session.abort();
  await pending;
  assert.equal(completed, true);
  assert.ok(events.includes("tool_execution_start"));
  assert.ok(events.includes("agent_settled"));
  assert.equal(events.includes("prompt_done"), false);
  await session.dispose();
});

test("handled commands complete and authoritative metadata is durable in the same Pi ledger", async (t) => {
  const { broker, binding, faux, managers } = await setup(t);
  const session = await broker.createSession(binding);
  assert.notEqual(binding.scope.ownerWorkspacePath, binding.scope.workspacePath);
  await session.prompt("/done");
  session.sessionManager.appendCustomEntry("ohmygame-plan", { mode: "planning" });
  faux.setResponses([fauxAssistantMessage([fauxText("ready")])]);
  await session.prompt("start");
  assert.ok(session.messages.some((message) => message.role === "assistant"));
  const manager = managers.get(session.sessionId);
  const entries = manager.getBranch();
  assert.ok(entries.some((entry) => entry.type === "custom" && entry.customType === "ohmygame-plan"));
  assert.match(await readFile(manager.getSessionFile(), "utf8"), /ohmygame-plan/);
  assert.throws(() => session.sessionManager.appendCustomEntry("mode-pack-binding", {}), /cannot append Host metadata/);
  assert.throws(() => session.sessionManager.appendModelChange("fake", "fake"), /authoritative Host model/);
  assert.throws(() => session.sessionManager.branch(entries[0].id), /restricted to rollback/);
  await session.dispose();
});

test("planning narrows the frozen Host ceiling and normal restores only its permitted tools", async (t) => {
  const { broker, binding, wrappers, revoke } = await setup(t, { initialTools: ["read", "write"] });
  const session = await broker.createSession(binding);
  const native = wrappers.get(session.sessionId).inner;
  assert.deepEqual(session.getAllTools(), [{ name: "read" }, { name: "write" }]);
  session.setActiveToolsByName(["read"]);
  assert.deepEqual(native.getActiveToolNames(), ["read"]);
  session.setActiveToolsByName(["read", "write", "bash"]);
  assert.deepEqual(native.getActiveToolNames(), ["read", "write"]);
  assert.equal(native.getActiveToolNames().includes("bash"), false);
  revoke();
  await assert.rejects(session.prompt("blocked"), /authorization expired/);
  assert.throws(() => session.getSkills(), /authorization expired/);
  await session.dispose();
});

test("accepted asynchronous prompt failures reject the caller", async () => {
  const events = new Set();
  const wrapper = {
    sessionId: "failure", sessionFile: undefined, isAlive: () => true, isRunning: () => false,
    inner: { sessionManager: {}, getActiveToolNames: () => [] },
    onEvent(listener) { events.add(listener); return () => events.delete(listener); },
    async send(command) {
      queueMicrotask(() => {
        for (const listener of events) listener({ type: "prompt_error", requestId: command.requestId, errorMessage: "provider failed" });
        for (const listener of events) listener({ type: "prompt_done", requestId: command.requestId });
      });
    },
  };
  const session = new OhMyGameCodingSession(wrapper, () => {});
  await assert.rejects(session.prompt("start"), /provider failed/);
  assert.equal(events.size, 1);
  await session.dispose();
  assert.equal(events.size, 0);
});

test("Host conversation store retains real multi-turn history, branches and archives across wrapper restoration", async (t) => {
  const fixture = await setup(t);
  const { broker, binding, faux, wrappers, managers, directory, host } = fixture;
  const project = { id: binding.projectId, workspacePath: binding.scope.workspacePath };
  const storeOptions = {
    broker,
    async resolveScope({ ownerSessionId, project: input }) {
      assert.equal(ownerSessionId, binding.scope.ownerSessionId);
      assert.deepEqual(input, project);
      return binding.scope;
    },
  };
  const store = new OhMyGameHostConversationStore(storeOptions);
  const invoke = (operation, ...args) => store.invoke({ sessionId: binding.scope.ownerSessionId, operation, args: [project, ...args] });
  const created = await invoke("create");
  assert.equal(fixture.starts(), 0, "Creating a default conversation must only allocate its native Pi ledger");
  const conversationBinding = { ...binding, conversationId: created.summary.id };
  const session = await broker.createSession(conversationBinding);
  assert.equal(created.summary.id, session.sessionId);
  faux.setResponses([
    fauxAssistantMessage([fauxText("first response")]),
    fauxAssistantMessage([fauxText("second response")]),
  ]);
  await session.prompt("first question");
  await session.prompt("second question");
  const branch = await invoke("manager", created, "getBranch");
  assert.equal(branch.filter((entry) => entry.type === "message" && entry.message.role === "user").length, 2);
  assert.equal(branch.filter((entry) => entry.type === "message" && entry.message.role === "assistant").length, 2);
  assert.equal((await invoke("rename", created.summary.id, "A persistent game")).title, "A persistent game");
  const firstAssistant = branch.find((entry) => entry.type === "message" && entry.message.role === "assistant");
  const fork = await invoke("branch", created, firstAssistant.id);
  assert.notEqual(fork.summary.id, created.summary.id);
  const forkBranch = await invoke("manager", fork, "getBranch");
  assert.equal(forkBranch.filter((entry) => entry.type === "message" && entry.message.role === "assistant").length, 1);
  assert.equal((await invoke("manager", created, "getBranch")).filter((entry) => entry.type === "message" && entry.message.role === "assistant").length, 2);
  await invoke("manager", created, "appendCustomEntry", "ohmygame-plan", { mode: "planning", plan: { title: "Plan" } });
  assert.equal((await invoke("planState", created)).mode, "awaiting_approval");

  await session.dispose();
  for (const wrapper of wrappers.values()) wrapper.destroy();
  wrappers.clear();
  managers.clear();
  const startsBeforeList = fixture.starts();
  const restoredBroker = new OhMyGameSessionBroker(directory, host);
  const restoredStore = new OhMyGameHostConversationStore({ ...storeOptions, broker: restoredBroker });
  const restoredInvoke = (operation, ...args) => restoredStore.invoke({ sessionId: binding.scope.ownerSessionId, operation, args: [project, ...args] });
  const summaries = await restoredInvoke("list");
  assert.equal(summaries.length, 2);
  assert.equal(fixture.starts(), startsBeforeList, "Listing old histories must not load Host wrappers, extensions or MCP");
  assert.equal(wrappers.size, 0);
  const recovered = await restoredInvoke("get", created.summary.id);
  assert.equal(recovered.summary.title, "A persistent game");
  assert.equal((await restoredInvoke("manager", recovered, "getBranch")).filter((entry) => entry.type === "message" && entry.message.role === "assistant").length, 2);
  assert.equal(fixture.starts(), startsBeforeList);
  assert.equal(await restoredInvoke("archive", created.summary.id), true);
  assert.equal((await restoredInvoke("list")).some((summary) => summary.id === created.summary.id), false);
  assert.equal((await restoredInvoke("archived")).some((summary) => summary.id === created.summary.id), true);
  assert.equal((await restoredInvoke("unarchive", created.summary.id)).id, created.summary.id);
  assert.equal(await restoredInvoke("archive", fork.summary.id), true);
  assert.equal(await restoredInvoke("deleteArchived", fork.summary.id), true);
  assert.equal((await restoredInvoke("archived")).length, 0);
  assert.equal(await restoredInvoke("get", fork.summary.id), undefined);
});

test("archiving a running conversation fails before changing its persisted visibility", async (t) => {
  const { broker, binding, faux, gate } = await setup(t);
  const project = { id: binding.projectId, workspacePath: binding.scope.workspacePath };
  const store = new OhMyGameHostConversationStore({ broker, resolveScope: async () => binding.scope });
  const invoke = (operation, ...args) => store.invoke({ sessionId: binding.scope.ownerSessionId, operation, args: [project, ...args] });
  const created = await invoke("create");
  const session = await broker.createSession({ ...binding, conversationId: created.summary.id });
  faux.setResponses([fauxAssistantMessage([fauxToolCall("wait", {})], { stopReason: "toolUse" })]);
  const pending = session.prompt("working");
  await waitFor(() => gate.started);
  await assert.rejects(invoke("archive", created.summary.id), /finish before archiving/);
  assert.equal((await invoke("list")).length, 1);
  assert.equal((await invoke("archived")).length, 0);
  await session.abort();
  await pending;
  assert.equal(await invoke("archive", created.summary.id), true);
});

test("the real worker ConversationManager synchronously reads and commits the Host Pi ledger", { timeout: 15_000 }, async (t) => {
  const { broker, binding, faux } = await setup(t);
  const project = { id: binding.projectId, workspacePath: binding.scope.workspacePath };
  const store = new OhMyGameHostConversationStore({ broker, resolveScope: async ({ ownerSessionId }) => {
    assert.equal(ownerSessionId, binding.scope.ownerSessionId);
    return binding.scope;
  } });
  const { port1, port2 } = new MessageChannel();
  const server = createSynchronousRpcServer(port1, async (method, args) => {
    assert.equal(method, "conversations");
    return store.invoke(args[0]);
  });
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { once } = require('node:events');
    const assert = require('node:assert/strict');
    (async () => {
      const { createSynchronousRpcClient } = await import(workerData.syncUrl);
      const sync = createSynchronousRpcClient(workerData.port);
      globalThis.__PI_OWN_OHMYGAME_CONVERSATIONS__ = { call(operation, ...args) {
        return sync.call('conversations', { sessionId: workerData.owner, operation, args });
      } };
      const { ConversationManager } = await import(workerData.managerUrl);
      const conversations = new ConversationManager();
      const stored = await conversations.create(workerData.project);
      assert.equal(conversations.open(workerData.project, stored).appendCustomEntry('ohmygame-plan', { mode: 'normal' }).length > 0, true);
      parentPort.postMessage({ phase: 'created', stored });
      await once(parentPort, 'message');
      const branch = (await conversations.view(workerData.project, stored)).getBranch();
      assert.equal(branch.filter(entry => entry.type === 'message' && entry.message.role === 'assistant').length, 2);
      assert.throws(() => conversations.open(workerData.project, stored).appendCustomEntry('mode-pack-binding', {}), /Host metadata/);
      const first = branch.find(entry => entry.type === 'message' && entry.message.role === 'assistant');
      const fork = await conversations.branch(workerData.project, stored, first.id);
      assert.notEqual(fork.summary.id, stored.summary.id);
      assert.equal(await conversations.archive(workerData.project, fork.summary.id), true);
      assert.equal((await conversations.archived(workerData.project)).length, 1);
      assert.equal(await conversations.deleteArchived(workerData.project, fork.summary.id), true);
      parentPort.postMessage({ phase: 'done', conversations: await conversations.list(workerData.project) });
    })().catch(error => { parentPort.postMessage({ phase: 'failed', message: error.stack }); });
  `, {
    eval: true,
    workerData: {
      port: port2, project, owner: binding.scope.ownerSessionId,
      syncUrl: new URL("../../../mode-packs/ohmygame/sync-bridge/sync-rpc.mjs", import.meta.url).href,
      managerUrl: new URL("../../../mode-packs/ohmygame/conversations/conversation-manager.mjs", import.meta.url).href,
    },
    transferList: [port2],
  });
  t.after(async () => { server.close(); await worker.terminate(); });
  const [created] = await once(worker, "message");
  assert.equal(created.phase, "created", created.message);
  const session = await broker.createSession({ ...binding, conversationId: created.stored.summary.id });
  faux.setResponses([fauxAssistantMessage([fauxText("one")]), fauxAssistantMessage([fauxText("two")])]);
  await session.prompt("first");
  await session.prompt("second");
  const finished = once(worker, "message");
  worker.postMessage("continue");
  const [result] = await finished;
  assert.equal(result.phase, "done", result.message);
  assert.equal(result.conversations.length, 1);
  assert.equal(result.conversations[0].id, created.stored.summary.id);
  await session.dispose();
});

test("a Host settings activation may replace the wrapper while preserving its Pi identity and subscriptions", async (t) => {
  const { broker, binding, faux, wrappers } = await setup(t);
  const session = await broker.createSession(binding);
  const original = wrappers.get(session.sessionId);
  const send = original.send.bind(original);
  original.send = async (command) => {
    if (command.type !== "set_model") return send(command);
    // ModePackAgentSessionWrapper activates settings by replacing its SDK wrapper.
    original.destroy();
    wrappers.delete(session.sessionId);
    return null;
  };
  const events = [];
  session.subscribe((event) => events.push(event.type));
  await session.setModel({ provider: session.model.provider, id: session.model.id });
  assert.notEqual(wrappers.get(session.sessionId), original);
  faux.setResponses([fauxAssistantMessage([fauxText("after activation")])]);
  await session.prompt("continue in the same conversation");
  assert.ok(events.includes("message_end"));
  assert.ok(session.sessionManager.getBranch().some((entry) => entry.type === "message" && entry.message.role === "assistant"));
  await session.dispose();
});

test("a revoked lease can still cancel and dispose its already-started run", async (t) => {
  const { broker, binding, faux, gate, revoke } = await setup(t);
  const session = await broker.createSession(binding);
  faux.setResponses([fauxAssistantMessage([fauxToolCall("wait", {})], { stopReason: "toolUse" })]);
  const pending = session.prompt("work until cancelled");
  await waitFor(() => gate.started);
  revoke();
  await session.abort();
  await pending;
  await session.dispose();
});

for (const recall of [false, true]) {
  test(`correlated completion survives a real compaction queue ${recall ? "recall" : "delivery"}`, async (t) => {
    const { broker, binding, faux, gate, wrappers } = await setup(t, { compactionGate: true });
    const session = await broker.createSession(binding);
    faux.setResponses([fauxAssistantMessage([fauxText("one")]), fauxAssistantMessage([fauxText("two")])]);
    await session.prompt("first");
    await session.prompt("second");
    const wrapper = wrappers.get(session.sessionId);
    const events = [];
    wrapper.onEvent((event) => events.push(event));
    const compaction = wrapper.send({ type: "compact" });
    await waitFor(() => gate.releaseCompaction);
    assert.deepEqual(await wrapper.send({ type: "prompt", message: "parked", requestId: "parked-request" }), { queued: true });
    await wrapper.send({ type: "prompt", message: "/done", requestId: "other-request" });
    await waitFor(() => events.some((event) => event.type === "prompt_done" && event.requestId === "other-request"));
    assert.equal(events.some((event) => event.type === "prompt_done" && event.requestId === "parked-request"), false);
    if (recall) await wrapper.send({ type: "clear_queue" });
    faux.setResponses([fauxAssistantMessage([fauxText("after compaction")])]);
    gate.releaseCompaction();
    await compaction;
    await waitFor(() => events.some((event) => event.type === "prompt_done" && event.requestId === "parked-request"));
    const completion = events.find((event) => event.type === "prompt_done" && event.requestId === "parked-request");
    assert.equal(completion.aborted === true, recall);
    await session.dispose();
  });
}

test("archive cleanup failures preserve visibility and deletion retries reconcile an already-removed ledger", async (t) => {
  const { broker, binding, host, faux } = await setup(t);
  const project = { id: binding.projectId, workspacePath: binding.scope.workspacePath };
  let deletionReceiptFails = true;
  const store = new OhMyGameHostConversationStore({
    broker, resolveScope: async () => binding.scope,
    onTranscriptDeleted() {
      if (deletionReceiptFails) { deletionReceiptFails = false; throw new Error("deletion receipt temporarily failed"); }
    },
  });
  const invoke = (operation, ...args) => store.invoke({ sessionId: binding.scope.ownerSessionId, operation, args: [project, ...args] });
  const created = await invoke("create");
  // Flush the SDK ledger so the deletion exercises an actual persisted file.
  const session = await broker.createSession({ ...binding, conversationId: created.summary.id });
  faux.setResponses([fauxAssistantMessage([fauxText("persisted")])]);
  await session.prompt("persist this conversation");
  assert.match(await readFile(session.authoritativeHostSession.sessionFile, "utf8"), /persisted/u);
  const close = host.closeSession;
  let closeFails = true;
  host.closeSession = async (id) => {
    if (closeFails) { closeFails = false; throw new Error("Host extension cleanup was not confirmed"); }
    return close(id);
  };
  await assert.rejects(invoke("archive", created.summary.id), /cleanup was not confirmed/);
  assert.equal((await invoke("list")).length, 1);
  assert.equal((await invoke("archived")).length, 0);
  assert.equal(await invoke("archive", created.summary.id), true);
  await assert.rejects(invoke("deleteArchived", created.summary.id), /deletion receipt temporarily failed/);
  assert.equal((await invoke("archived")).length, 1);
  await assert.rejects(invoke("unarchive", created.summary.id), /deletion is pending/);
  assert.equal(await invoke("deleteArchived", created.summary.id), true);
  assert.equal((await invoke("archived")).length, 0);
});

test("checkpoint retention and usage include every authorized owner and every historical branch", async (t) => {
  const fixture = await setup(t);
  const { broker, binding, host, directory, managers } = fixture;
  const otherScope = { ...binding.scope, ownerSessionId: "other-authenticated-owner" };
  const otherHost = { ...host, assertScope(value) { assert.deepEqual(value, otherScope); } };
  const otherBroker = new OhMyGameSessionBroker(directory, otherHost);
  const first = await broker.createPersistedConversation(binding.scope, binding.projectId);
  const second = await otherBroker.createPersistedConversation(otherScope, binding.projectId);
  const left = managers.get(first.conversationId);
  const oldLeaf = left.getLeafId();
  left.appendCustomEntry("ohmygame-checkpoint", { version: 1, commit: "1".repeat(40) });
  left.branch(oldLeaf);
  left.appendCustomEntry("ohmygame-plan", { mode: "normal" });
  managers.get(second.conversationId).appendCustomEntry("ohmygame-checkpoint", { version: 1, commit: "2".repeat(40) });
  await otherBroker.setArchived(second, true);
  const project = { id: binding.projectId, workspacePath: binding.scope.workspacePath };
  const resolveScope = async ({ ownerSessionId, readOnlyAggregate }) => {
    if (ownerSessionId === binding.scope.ownerSessionId) return binding.scope;
    assert.equal(readOnlyAggregate, true);
    assert.equal(ownerSessionId, otherScope.ownerSessionId);
    return otherScope;
  };
  // This Host facade validates each exact owner instead of choosing the current actor.
  const readHost = { ...host, assertScope(value) {
    assert.ok([binding.scope.ownerSessionId, otherScope.ownerSessionId].includes(value.ownerSessionId));
  } };
  const aggregateBroker = new OhMyGameSessionBroker(directory, readHost);
  const store = new OhMyGameHostConversationStore({ broker: aggregateBroker, resolveScope });
  const invoke = (operation) => store.invoke({ sessionId: binding.scope.ownerSessionId, operation, args: [project] });
  assert.deepEqual((await invoke("referencedSnapshots")).sort(), ["1".repeat(40), "2".repeat(40)]);
  assert.equal((await invoke("sessionFiles")).length, 2);
  assert.equal(fixture.starts(), 0);
  await assert.rejects(broker.findDurableOwner(binding.projectId), /ambiguous/);
  assert.equal((await broker.findDurableOwner(binding.projectId, second.conversationId)).ownerSessionId, otherScope.ownerSessionId);
  const denied = new OhMyGameHostConversationStore({ broker: aggregateBroker, resolveScope: async (request) => {
    if (request.ownerSessionId === otherScope.ownerSessionId) throw new Error("other owner read authorization unavailable");
    return binding.scope;
  } });
  await assert.rejects(denied.invoke({ sessionId: binding.scope.ownerSessionId, operation: "referencedSnapshots", args: [project] }), /other owner read authorization unavailable/);
});

test("historical native JSONL import preserves its original identity, all branches and source bytes", async (t) => {
  const fixture = await setup(t);
  const { broker, binding, cwd } = fixture;
  const legacyDirectory = join(cwd, "legacy-sessions");
  await mkdir(legacyDirectory);
  const legacy = SessionManager.create(cwd, legacyDirectory);
  const first = legacy.appendMessage({ role: "user", content: "legacy question", timestamp: Date.now() });
  legacy.appendMessage(fauxAssistantMessage([fauxText("legacy response")]));
  legacy.appendMessage({ role: "user", content: "second legacy question", timestamp: Date.now() });
  legacy.appendMessage(fauxAssistantMessage([fauxText("second legacy response")]));
  legacy.branch(first);
  legacy.appendCustomEntry("ohmygame-checkpoint", { version: 1, commit: "3".repeat(40) });
  legacy.appendMessage(fauxAssistantMessage([fauxText("alternate branch")]));
  const sourcePath = legacy.getSessionFile();
  const original = await readFile(sourcePath);
  const sourceEntries = legacy.getEntries();
  const options = {
    broker, scope: binding.scope, projectId: binding.projectId, sourcePath,
    authorizeSource(path) { assert.equal(path, sourcePath); },
  };
  const id = await importOhMyGameTranscript(options);
  assert.equal(id, legacy.getSessionId());
  assert.deepEqual(await readFile(sourcePath), original);
  const imported = await broker.readConversation({ ...binding, conversationId: id });
  assert.deepEqual(imported.getEntries().slice(0, sourceEntries.length), sourceEntries);
  assert.notEqual(imported.getSessionFile(), sourcePath);
  assert.equal(fixture.starts(), 0);
  assert.equal(await importOhMyGameTranscript(options), id);
  const targetBeforeConflict = await readFile(imported.getSessionFile());
  await writeFile(sourcePath, original.toString("utf8").replace("legacy question", "changed legacy question"));
  await assert.rejects(importOhMyGameTranscript(options), /receipt conflicts/);
  assert.deepEqual(await readFile(imported.getSessionFile()), targetBeforeConflict);
});

test("owner drain fences new work while the exact bound turn completes its durable finalization", async (t) => {
  const fixture = await setup(t);
  const { broker, binding, faux, gate } = fixture;
  const drains = [];
  const stop = broker.onOwnerDrain(binding.scope.ownerSessionId, (handle) => drains.push(handle));
  t.after(stop);
  const session = await broker.createSession(binding);
  faux.setResponses([fauxAssistantMessage([fauxText("normal completed turn")])]);
  await session.prompt("ordinary turn");
  assert.equal(broker.ownerDrainStatus(binding.scope.ownerSessionId).phase, "active");
  assert.equal(drains.length, 0);

  faux.setResponses([fauxAssistantMessage([fauxToolCall("wait", {})], { stopReason: "toolUse" })]);
  const pending = session.prompt("in-flight turn");
  await waitFor(() => gate.started);
  const checkpoint = session.sessionManager.appendCustomEntry("ohmygame-checkpoint", { version: 1, commit: "4".repeat(40) });
  const releaseCheckpoint = broker.acquireConversationFinalization(binding);
  fixture.setOwnerState("closing");
  assert.ok(session.messages.length > 0);
  assert.equal(drains.length, 1);
  const handle = drains[0];
  assert.equal(broker.ownerDrainStatus(binding.scope.ownerSessionId).phase, "draining");
  assert.throws(() => broker.assertConversationExecution(binding), /draining or closed/);
  await assert.rejects(session.prompt("new model work"), /draining or closed/);
  await assert.rejects(session.followUp("queued new work"), /draining or closed/);
  await assert.rejects(session.steer("new steering"), /draining or closed/);
  assert.throws(() => session.setActiveToolsByName([]), /draining or closed/);
  assert.throws(() => session.sessionManager.appendCustomEntry("ohmygame-user-prompt", {}), /draining or closed/);
  await assert.rejects(broker.createPersistedConversation(binding.scope, binding.projectId), /draining or closed/);
  assert.throws(() => broker.getBoundConversation({ ...binding, conversationId: "unbound-conversation" }, "finalize"), /exact existing/);
  const changedSnapshot = { ...binding, scope: { ...binding.scope, resourceSnapshot: { ...binding.scope.resourceSnapshot, thinkingLevel: "high" } } };
  assert.throws(() => broker.acquireConversationFinalization(changedSnapshot), /exact existing/);
  session.sessionManager.appendCustomEntry("ohmygame-turn-end", { version: 1, checkpoint, commit: "5".repeat(40), files: 0 });
  session.sessionManager.appendCustomEntry("ohmygame-plan", { mode: "normal" });
  const terminalBranch = session.terminalBranchReader();
  assert.equal(session.boundTranscriptPath(), fixture.wrappers.get(session.sessionId).sessionFile);
  assert.match(await readFile(fixture.wrappers.get(session.sessionId).sessionFile, "utf8"), /ohmygame-turn-end/);
  assert.throws(() => broker.completeOwnerDrain(handle), /bound sessions or unconfirmed/);
  await session.abort();
  await pending;
  await session.dispose();
  const terminal = terminalBranch();
  const terminalEnd = terminal.find((entry) => entry.type === "custom" && entry.customType === "ohmygame-turn-end");
  assert.equal(terminalEnd.data.checkpoint, checkpoint);
  terminalEnd.data.commit = "mutated-worker-copy";
  assert.equal(terminalBranch().find((entry) => entry.id === terminalEnd.id).data.commit, "5".repeat(40));
  assert.throws(() => session.terminalBranchReader(), /closed/);
  assert.throws(() => broker.completeOwnerDrain(handle), /unconfirmed finalization/);
  releaseCheckpoint();
  broker.completeOwnerDrain(handle);
  assert.equal(broker.ownerDrainStatus(binding.scope.ownerSessionId).phase, "closed");
  fixture.renewOwner();
  await assert.rejects(broker.createSession(binding), /draining or closed/);
  await broker.registerOwner(binding.scope);
  const restored = await broker.createSession(binding);
  assert.notEqual(broker.ownerDrainStatus(binding.scope.ownerSessionId).generation, handle.generation);
  assert.equal(restored.sessionId, session.sessionId);
  assert.throws(() => broker.completeOwnerDrain({ ...handle }), /Invalid or foreign/);
  await restored.dispose();
});

test("an abnormal owner drain retains only cleanup authority until an explicit successful retry", async (t) => {
  const fixture = await setup(t);
  const { broker, binding } = fixture;
  const session = await broker.createSession(binding);
  const handles = [];
  const stop = broker.onOwnerDrain(binding.scope.ownerSessionId, (handle) => handles.push(handle));
  t.after(stop);
  fixture.setOwnerState("missing");
  const release = broker.acquireConversationFinalization(binding);
  const handle = handles[0];
  assert.ok(handle);
  broker.failOwnerDrain(handle, new Error("Worker checkpoint acknowledgement was lost"));
  assert.equal(broker.ownerDrainStatus(binding.scope.ownerSessionId).phase, "failed");
  await assert.rejects(session.setModel({ provider: "faux", id: "faux-ohmygame-broker" }), /draining or closed/);
  session.sessionManager.appendCustomEntry("ohmygame-agent-error", { version: 1, message: "turn aborted during owner shutdown" });
  assert.throws(() => broker.completeOwnerDrain(handle), /unresolved failure/);
  await session.dispose();
  release();
  assert.throws(() => broker.completeOwnerDrain(handle), /unresolved failure/);
  broker.retryOwnerDrain(handle);
  broker.completeOwnerDrain(handle);
  assert.equal(broker.ownerDrainStatus(binding.scope.ownerSessionId).phase, "closed");
});

test("draining one owner preserves another owner's model work in the same project", async (t) => {
  const fixture = await setup(t);
  const { broker, binding, host, directory, faux } = fixture;
  const session = await broker.createSession(binding);
  const otherScope = { ...binding.scope, ownerSessionId: "independent-owner" };
  const otherWitness = {};
  const otherHost = {
    ...host,
    assertScope(scope) { assert.deepEqual(scope, otherScope); },
    ownerWitness: () => otherWitness,
    ownerStatus: () => "current",
  };
  const otherBroker = new OhMyGameSessionBroker(directory, otherHost);
  const other = await otherBroker.createSession({ ...binding, scope: otherScope, conversationId: "independent-conversation" });
  const handle = broker.beginOwnerDrain(binding.scope.ownerSessionId, "explicit-workspace-close");
  assert.throws(() => broker.assertConversationExecution(binding), /draining or closed/);
  faux.setResponses([fauxAssistantMessage([fauxText("independent owner continues")])]);
  await other.prompt("continue independent work");
  assert.equal(otherBroker.ownerDrainStatus(otherScope.ownerSessionId).phase, "active");
  assert.equal(broker.ownerDrainStatus(binding.scope.ownerSessionId).phase, "draining");
  assert.throws(() => otherBroker.completeOwnerDrain({ ...handle, ownerSessionId: otherScope.ownerSessionId }), /Invalid or foreign/);
  await session.dispose();
  broker.completeOwnerDrain(handle);
  await other.dispose();
});

test("explicit initial model and thinking settings are durable before any game wrapper or capability preparation", async (t) => {
  const fixture = await setup(t);
  const { broker, binding } = fixture;
  const ownerSnapshot = structuredClone(binding.scope.resourceSnapshot);
  const created = await broker.createPersistedConversation(binding.scope, binding.projectId, {
    provider: ownerSnapshot.provider, model: "faux-ohmygame-alternate", thinkingLevel: "high",
  });
  assert.equal(fixture.starts(), 0);
  const manager = await broker.readConversation(created);
  assert.deepEqual(manager.buildSessionContext().model, { provider: ownerSnapshot.provider, modelId: "faux-ohmygame-alternate" });
  assert.equal(manager.buildSessionContext().thinkingLevel, "high");
  const source = await readFile(manager.getSessionFile(), "utf8");
  assert.match(source, /faux-ohmygame-alternate/u);
  assert.match(source, /"thinkingLevel":"high"/u);
  assert.deepEqual(binding.scope.resourceSnapshot, ownerSnapshot);
  const creations = fixture.creates();
  await assert.rejects(broker.createPersistedConversation(binding.scope, binding.projectId, { provider: "missing", model: "missing" }), /unavailable/);
  await assert.rejects(broker.createPersistedConversation(binding.scope, binding.projectId, { tools: ["bash"] }), /only the model and thinking/);
  await assert.rejects(broker.createPersistedConversation(binding.scope, binding.projectId, { thinkingLevel: "invalid" }), /Invalid thinking/);
  assert.equal(fixture.creates(), creations);
  assert.equal(fixture.starts(), 0);
});

test("old adapter disposal reports its original descriptor and preserves a replacement capability registration", async (t) => {
  const { broker, binding, host, wrappers } = await setup(t);
  const registrations = new Map();
  const disposals = [];
  host.prepareSession = async (id, currentBinding) => {
    const nextId = currentBinding.capabilityDescriptor?.id;
    const previousId = registrations.get(id);
    registrations.set(id, nextId);
    const wrapper = wrappers.get(id);
    if (wrapper && previousId !== nextId) {
      wrapper.destroy();
      wrappers.delete(id);
    }
  };
  host.onConversationDisposed = (id, previousBinding) => {
    assert.equal(broker.ownerDrainStatus(previousBinding.scope.ownerSessionId).bindings, 0);
    const previousId = previousBinding.capabilityDescriptor?.id;
    disposals.push(previousId);
    if (registrations.get(id) === previousId) registrations.delete(id);
  };
  const firstBinding = { ...binding, capabilityDescriptor: { id: "original-capability" } };
  const first = await broker.createSession(firstBinding);
  const second = await broker.createSession({ ...binding, capabilityDescriptor: { id: "replacement-capability" } });
  assert.notEqual(first, second);
  assert.equal(registrations.get(second.sessionId), "replacement-capability");
  assert.deepEqual(disposals, ["original-capability"]);
  await first.dispose();
  assert.equal(registrations.get(second.sessionId), "replacement-capability");
  await second.dispose();
  assert.equal(registrations.size, 0);
  assert.deepEqual(disposals, ["original-capability", "replacement-capability"]);
});

test("the real Host owner closing flag fences execution before its shutdown event while bound finalization remains authorized", { timeout: 15_000 }, async (t) => {
  const ownerFixture = await setup(t, { shutdownGate: true });
  const childFixture = await setup(t);
  const ownerId = await ownerFixture.host.createPersistedSession(ownerFixture.binding.scope, "owner");
  const childId = await childFixture.host.createPersistedSession(childFixture.binding.scope, "child");
  const ownerWrapper = await ownerFixture.host.startSession(ownerId);
  ownerWrapper.modePackSnapshot = ownerFixture.binding.scope.resourceSnapshot;
  const previous = globalThis.__piSessions;
  const current = new Map(previous);
  current.set(ownerId, ownerWrapper);
  globalThis.__piSessions = current;
  cacheSessionPath(ownerId, ownerWrapper.sessionFile);
  ownerWrapper.onDestroy(() => { if (current.get(ownerId) === ownerWrapper) current.delete(ownerId); });
  t.after(() => { ownerFixture.gate.releaseShutdown?.(); globalThis.__piSessions = previous; });
  const binding = {
    scope: {
      ownerSessionId: ownerId, ownerWorkspacePath: ownerFixture.cwd, workspacePath: childFixture.cwd,
      resourceSnapshot: ownerFixture.binding.scope.resourceSnapshot,
    },
    projectId: "real-host-owner-lifecycle", conversationId: childId,
  };
  const broker = createHostOhMyGameSessionBroker({ authorizeProjectWorkspace(candidate) {
    assert.equal(candidate.projectId, binding.projectId);
    assert.equal(candidate.scope.workspacePath, childFixture.cwd);
  } });
  await broker.registerOwner(binding.scope);
  await broker.registerPersistedConversation(binding.scope, binding.projectId, childId);
  await broker.mutateConversationMetadata(binding, { type: "set_session_name", name: "Dormant metadata update" });
  const dormantEntryId = await broker.mutateConversationMetadata(binding, { type: "append_custom_entry", customType: "ohmygame-account-profile", data: { version: 1, runtime: "codex", profileId: "profile" } });
  assert.equal(childFixture.starts(), 0);
  assert.equal(current.has(childId), false);
  const dormant = await broker.readConversation(binding);
  assert.equal(dormant.getEntry(dormantEntryId).customType, "ohmygame-account-profile");
  assert.equal(dormant.getSessionName(), "Dormant metadata update");
  assert.ok(dormant.getBranch().some((entry) => entry.type === "custom" && entry.customType === "ohmygame-account-profile"));
  await assert.rejects(broker.mutateConversationMetadata(binding, { type: "append_custom_entry", customType: MODE_PACK_BINDING_CUSTOM_TYPE, data: {} }), /cannot append/);
  await assert.rejects(broker.mutateConversationMetadata(binding, { type: "append_custom_entry", customType: "pi-web-ohmygame-conversation-binding", data: {} }), /cannot append/);
  childFixture.managers.delete(childId);
  const childWrapper = await childFixture.host.startSession(childId);
  childWrapper.modePackSnapshot = ownerFixture.binding.scope.resourceSnapshot;
  current.set(childId, childWrapper);
  childWrapper.onDestroy(() => { if (current.get(childId) === childWrapper) current.delete(childId); });
  const drains = [];
  const stop = broker.onOwnerDrain(ownerId, (handle) => drains.push(handle));
  t.after(stop);
  const session = await broker.createSession(binding, { sessionId: childId });
  childWrapper.modePackSnapshot = reviseModePackSettings(childWrapper.modePackSnapshot, { thinkingLevel: "high" }, createDefaultResourceCatalog());
  assert.doesNotThrow(() => session.getAllTools(), "A genuine Host model-settings hash revision must preserve the permission pin");
  const modelOnlySnapshot = childWrapper.modePackSnapshot;
  childWrapper.modePackSnapshot = reviseModePackSettings(modelOnlySnapshot, { systemPrompt: "A different actual policy" }, createDefaultResourceCatalog());
  assert.throws(() => session.getAllTools(), /Host permissions changed/);
  childWrapper.modePackSnapshot = modelOnlySnapshot;
  childFixture.faux.setResponses([fauxAssistantMessage([fauxToolCall("wait", {})], { stopReason: "toolUse" })]);
  const pending = session.prompt("run until owner closes");
  await waitFor(() => childFixture.gate.started);
  current.delete(childId);
  let racedMetadataRan = false;
  const racedMetadata = withModePackSessionMetadataTransition(childId, async () => { racedMetadataRan = true; });
  // A real busy wrapper becomes registered while the asynchronous course check yields.
  current.set(childId, childWrapper);
  await assert.rejects(racedMetadata, /current Pi command|current Pi|finish|running/u);
  assert.equal(racedMetadataRan, false);
  const shutdown = ownerWrapper.shutdown({ reason: "reload" });
  assert.equal(ownerWrapper.isAlive(), false);
  await waitFor(() => ownerFixture.gate.releaseShutdown);
  const release = broker.acquireConversationFinalization(binding);
  assert.equal(drains.length, 1);
  assert.throws(() => broker.assertConversationExecution(binding), /draining or closed/);
  session.sessionManager.appendCustomEntry("ohmygame-turn-end", { version: 1, checkpoint: "test-checkpoint", commit: "6".repeat(40), files: 0 });
  await session.abort();
  await pending;
  await session.dispose();
  release();
  broker.completeOwnerDrain(drains[0]);
  ownerFixture.gate.releaseShutdown();
  await shutdown;
  assert.equal(broker.ownerDrainStatus(ownerId).phase, "closed");
});

test("metadata updates persist models, thinking, names and approved custom entries without preparing a capability-less wrapper", async (t) => {
  const fixture = await setup(t);
  const { broker, binding, host } = fixture;
  const created = await broker.createPersistedConversation(binding.scope, binding.projectId);
  let preparations = 0;
  host.prepareSession = async (_id, context) => {
    preparations += 1;
    if (!context.capabilityDescriptor) throw new Error("Metadata must not start a capability-less wrapper");
  };
  await broker.mutateConversationMetadata(created, { type: "set_model", provider: binding.scope.resourceSnapshot.provider, modelId: "faux-ohmygame-alternate" });
  await broker.mutateConversationMetadata(created, { type: "set_thinking_level", level: "high" });
  await broker.mutateConversationMetadata(created, { type: "set_session_name", name: "Renamed before first prompt" });
  await broker.mutateConversationMetadata(created, { type: "append_custom_entry", customType: "ohmygame-account-profile", data: { version: 1, runtime: "codex", profileId: "profile-a" } });
  await broker.mutateConversationMetadata(created, { type: "append_custom_entry", customType: "ohmygame-native-reasoning", data: { version: 1, provider: "codex", model: "test", level: "high" } });
  assert.equal(preparations, 0);
  assert.equal(fixture.starts(), 0);
  const dormant = await broker.readConversation(created);
  assert.equal(dormant.buildSessionContext().model.modelId, "faux-ohmygame-alternate");
  assert.equal(dormant.buildSessionContext().thinkingLevel, "high");
  assert.equal(dormant.getSessionName(), "Renamed before first prompt");
  assert.equal(recoverModePackBindingHistory(dormant.getEntries(), created.conversationId).current.snapshot.model, "faux-ohmygame-alternate");
  const beforeInvalidWrite = await readFile(dormant.getSessionFile());
  await assert.rejects(broker.mutateConversationMetadata(created, { type: "append_custom_entry", customType: MODE_PACK_BINDING_CUSTOM_TYPE, data: {} }), /cannot append/);
  await assert.rejects(broker.mutateConversationMetadata(created, { type: "append_custom_entry", customType: "pi-web-ohmygame-conversation-binding", data: {} }), /cannot append/);
  assert.deepEqual(await readFile(dormant.getSessionFile()), beforeInvalidWrite);
  const session = await broker.createSession({ ...created, capabilityDescriptor: { id: "real-project-context" } });
  assert.equal(await broker.createSession(created), session);
  await broker.mutateConversationMetadata(created, { type: "set_session_name", name: "Renamed through the existing writer" });
  const boundEntryId = await broker.mutateConversationMetadata(created, { type: "append_custom_entry", customType: "ohmygame-native-reasoning", data: { version: 1, provider: "codex", model: "test", level: "medium" } });
  assert.equal(session.authoritativeHostSession.inner.sessionManager.getEntry(boundEntryId).customType, "ohmygame-native-reasoning");
  assert.equal(session.authoritativeHostSession.inner.sessionManager.getSessionName(), "Renamed through the existing writer");
  assert.equal(preparations, 1);
  await session.dispose();
});

test("owner drain waits for admitted metadata work and cancels it before a post-drain commit", async (t) => {
  const { broker, binding, host } = await setup(t);
  const created = await broker.createPersistedConversation(binding.scope, binding.projectId);
  const source = await broker.readConversation(created);
  const original = await readFile(source.getSessionFile());
  let release;
  let entered;
  const enteredPromise = new Promise((resolve) => { entered = resolve; });
  host.mutateMetadata = async (_binding, _id, _mutation, assertCurrent) => {
    entered();
    await new Promise((resolve) => { release = resolve; });
    assertCurrent();
    assert.fail("A metadata write must not commit after its owner starts draining");
  };
  const metadata = broker.mutateConversationMetadata(created, { type: "set_session_name", name: "must not commit" });
  await enteredPromise;
  const handle = broker.beginOwnerDrain(binding.scope.ownerSessionId, "close-during-metadata");
  assert.equal(broker.ownerDrainStatus(binding.scope.ownerSessionId).admissions, 1);
  assert.throws(() => broker.completeOwnerDrain(handle), /admission/);
  release();
  await assert.rejects(metadata, /draining or closed/);
  assert.deepEqual(await readFile(source.getSessionFile()), original);
  broker.completeOwnerDrain(handle);
});

test("Host Store updates dormant metadata and authenticates only bound turn finalization while draining", async (t) => {
  const fixture = await setup(t);
  const { broker, binding, host, faux, gate } = fixture;
  const owner = binding.scope.ownerSessionId;
  const project = { id: binding.projectId, workspacePath: binding.scope.workspacePath };
  let preparations = 0;
  host.prepareSession = async (_id, context) => {
    preparations += 1;
    assert.ok(context.capabilityDescriptor, "Only real Worker context may prepare a session");
  };
  const store = new OhMyGameHostConversationStore({ broker, resolveScope: async ({ ownerSessionId, project: candidate }) => {
    assert.equal(ownerSessionId, owner, "Store must retain the authenticated owner");
    assert.deepEqual(candidate, project);
    host.assertScope(binding.scope);
    return binding.scope;
  } });
  const invoke = (operation, ...args) => store.invoke({ sessionId: owner, operation, args: [project, ...args] }, [owner]);
  const created = await invoke("create");
  const model = { provider: binding.scope.resourceSnapshot.provider, id: "faux-ohmygame-alternate" };
  await invoke("setModel", created, model);
  await invoke("setReasoningLevel", created, "high");
  await invoke("rename", created.summary.id, "Dormant Store metadata");
  await invoke("setNativeReasoningLevel", created, model, "medium");
  await invoke("setAccountProfile", created, "codex", "profile-a");
  const entryId = await invoke("manager", created, "appendCustomEntry", "ohmygame-plan", { mode: "normal" });
  assert.equal(typeof entryId, "string");
  const dormantBranch = await invoke("manager", created, "getBranch");
  assert.equal(dormantBranch.find((entry) => entry.id === entryId).customType, "ohmygame-plan");
  assert.deepEqual(await invoke("model", created), model);
  assert.equal(await invoke("reasoningLevel", created), "high");
  assert.equal(await invoke("nativeReasoningLevel", created, model), "medium");
  assert.equal(await invoke("accountProfileId", created, "codex"), "profile-a");
  assert.equal((await invoke("get", created.summary.id)).summary.title, "Dormant Store metadata");
  assert.equal(fixture.starts(), 0);
  assert.equal(preparations, 0);

  const conversation = { ...binding, conversationId: created.summary.id, capabilityDescriptor: { id: "bound-store-project" } };
  const session = await broker.createSession(conversation);
  faux.setResponses([fauxAssistantMessage([fauxToolCall("wait", {})], { stopReason: "toolUse" })]);
  const pending = session.prompt("finish this bound turn during owner close");
  await waitFor(() => gate.started);
  const handle = broker.beginOwnerDrain(owner, "Store lifecycle test");
  fixture.setOwnerState("closing");
  const turnEndId = await invoke("manager", created, "appendCustomEntry", "ohmygame-turn-end", { version: 1, commit: "7".repeat(40), files: 0 });
  const finalBranch = await invoke("manager", created, "getBranch");
  assert.equal(finalBranch.find((entry) => entry.id === turnEndId).customType, "ohmygame-turn-end");
  await invoke("manager", created, "buildSessionContext");
  await invoke("manager", created, "appendCustomEntry", "ohmygame-plan", { mode: "normal" });
  await assert.rejects(invoke("manager", { ...created, sessionPath: join(agentDir, "unrelated.jsonl") }, "getBranch"), /path changed/);
  await assert.rejects(store.invoke({ sessionId: owner, operation: "manager", args: [{ ...project, workspacePath: agentDir }, created, "getBranch"] }, [owner]), /workspace changed/);
  await assert.rejects(store.invoke({ sessionId: owner, operation: "manager", args: [{ ...project, id: "another-project" }, { ...created, summary: { ...created.summary, projectId: "another-project" } }, "getBranch"] }, [owner]), /previously authenticated scope/);
  await assert.rejects(store.invoke({ sessionId: "another-owner", operation: "manager", args: [project, created, "getBranch"] }, [owner]), /active authenticated Host owner/);
  await assert.rejects(invoke("rename", created.summary.id, "new work"), /closing/);
  await assert.rejects(invoke("manager", created, "appendCustomEntry", "ohmygame-user-prompt", {}), /closing/);
  await assert.rejects(invoke("create"), /closing|draining/u);
  await assert.rejects(broker.createSession({ ...conversation, conversationId: "unbound-after-close" }), /closing/);
  assert.equal(fixture.starts(), 1);
  assert.equal(preparations, 1);
  await session.abort();
  await pending;
  await session.dispose();
  broker.completeOwnerDrain(handle);
  assert.equal(broker.ownerDrainStatus(owner).phase, "closed");
});

test("project deletion fences every owner, drains exact writers and retries sealed ledger deletion without interrupting another project", async (t) => {
  const fixture = await setup(t);
  const unrelated = await setup(t);
  const { broker, binding, host, faux, gate, directory } = fixture;
  const otherScope = { ...binding.scope, ownerSessionId: "second-project-owner" };
  const originalScope = host.assertScope;
  host.assertScope = (scope) => scope.ownerSessionId === otherScope.ownerSessionId ? assert.deepEqual(scope, otherScope) : originalScope(scope);
  host.assertProjectWorkspace = (candidate) => {
    assert.equal(candidate.scope.workspacePath, fixture.cwd);
    assert.ok([binding.projectId, "project-2"].includes(candidate.projectId));
  };
  host.assertProjectSessionClosed = (id) => assert.equal(fixture.wrappers.has(id), false, "Each Host writer must finish its normal shutdown before a drain receipt");
  const one = await broker.createPersistedConversation(binding.scope, binding.projectId);
  const two = await broker.createPersistedConversation(otherScope, binding.projectId);
  const independent = await broker.createSession({ ...binding, projectId: "project-2", conversationId: "independent-project-conversation" });
  const unrelatedSession = await unrelated.broker.createSession(unrelated.binding);
  const unrelatedPath = unrelated.wrappers.get(unrelatedSession.sessionId).sessionFile;
  const unrelatedContents = await readFile(unrelatedPath);
  const session = await broker.createSession(one);
  const secondSession = await broker.createSession(two);
  const project = { id: binding.projectId, workspacePath: fixture.cwd };
  const store = new OhMyGameHostConversationStore({ broker, resolveScope: async ({ ownerSessionId }) => {
    assert.equal(ownerSessionId, binding.scope.ownerSessionId);
    return binding.scope;
  } });
  const invoke = (operation, ...args) => store.invoke({ sessionId: binding.scope.ownerSessionId, operation, args: [project, ...args] }, [binding.scope.ownerSessionId, otherScope.ownerSessionId]);
  const stored = await invoke("get", one.conversationId);
  const paths = new Map();
  for (const entry of [one, two]) paths.set(entry.conversationId, (await broker.readConversation(entry)).getSessionFile());
  faux.setResponses([fauxAssistantMessage([fauxToolCall("wait", {})], { stopReason: "toolUse" })]);
  const pending = session.prompt("project work in flight");
  await waitFor(() => gate.started);
  let fenced = 0;
  const handle = await broker.beginProjectDeletion(binding, async () => { fenced += 1; });
  assert.equal(fenced, 1);
  assert.equal((await broker.projectDeletionStatus(handle)).entries.length, 2);
  await assert.rejects(broker.beginProjectDeletion(binding, async () => {}, { keepWorkspace: true }), /different keep-files intent/u);
  await assert.rejects(broker.createPersistedConversation(otherScope, binding.projectId), /project deletion fences/);
  await assert.rejects(broker.createSession(two), /project deletion fences/);
  await assert.rejects(broker.mutateConversationMetadata(two, { type: "set_session_name", name: "denied" }), /project deletion fences/);
  await assert.rejects(session.prompt("new work"), /project deletion fences/);
  assert.throws(() => session.setActiveToolsByName([]), /project deletion fences/);
  await assert.rejects(invoke("rename", one.conversationId, "denied while deleting"), /closing|deletion fences/u);
  await assert.rejects(broker.drainProjectDeletionOwner({ ...handle }, one.scope.ownerSessionId, async () => {}), /Invalid or foreign/);
  await assert.rejects(broker.drainProjectDeletionOwner(handle, one.scope.ownerSessionId, async () => {}), /bound sessions/);
  let deletionAttempts = 0;
  let loseFirstReceipt = true;
  host.deleteProjectSession = async (candidate, record, approvedPath, sealPath, assertCurrent) => {
    assertCurrent();
    assert.equal(candidate.projectId, binding.projectId);
    const file = approvedPath ?? paths.get(record.piSessionId);
    assert.equal(file, paths.get(record.piSessionId));
    let contents;
    try { contents = await readFile(file, "utf8"); }
    catch (error) { if (error.code !== "ENOENT" || !approvedPath) throw error; }
    if (contents) {
      assert.equal(JSON.parse(contents.split("\n")[0]).id, record.piSessionId);
      await sealPath(file);
      assertCurrent();
      await unlink(file);
      deletionAttempts += 1;
      if (loseFirstReceipt) { loseFirstReceipt = false; throw new Error("lost native unlink acknowledgement"); }
    }
  };
  const resolveScope = async (record) => record.ownerSessionId === otherScope.ownerSessionId ? otherScope : binding.scope;
  await assert.rejects(broker.deleteProjectLedgers(handle, resolveScope), /fresh Host owner drain receipt/);
  const releaseFinalization = broker.acquireConversationFinalization(one);
  const releaseSecondFinalization = broker.acquireConversationFinalization(two);
  await broker.drainProjectDeletionOwner(handle, one.scope.ownerSessionId, async (records) => {
    assert.deepEqual(records.map((record) => record.piSessionId), [one.conversationId]);
    const finalEntry = await invoke("manager", stored, "appendCustomEntry", "ohmygame-turn-end", { version: 1, commit: "8".repeat(40), files: 0 });
    await invoke("manager", stored, "appendCustomEntry", "ohmygame-plan", { mode: "normal" });
    assert.equal((await invoke("manager", stored, "getBranch")).find((entry) => entry.id === finalEntry).customType, "ohmygame-turn-end");
    await session.abort();
    await pending;
    await session.dispose();
    await host.closeSession(session.sessionId);
    releaseFinalization();
  });
  await assert.rejects(broker.drainProjectDeletionOwner(handle, otherScope.ownerSessionId, async () => {
    await secondSession.dispose();
    await host.closeSession(secondSession.sessionId);
  }), /unconfirmed finalization/);
  releaseSecondFinalization();
  await broker.drainProjectDeletionOwner(handle, otherScope.ownerSessionId, async () => {});
  await assert.rejects(broker.deleteProjectLedgers(handle, async () => ({ ...binding.scope, resourceSnapshot: { ...binding.scope.resourceSnapshot, packageContentHash: "sha256:wrong-package" } })), /owner\/package authorization changed/);
  assert.equal(broker.ownerDrainStatus(binding.scope.ownerSessionId).phase, "active");
  faux.setResponses([fauxAssistantMessage([fauxText("other project continues")])]);
  await independent.prompt("keep working");
  await assert.rejects(broker.deleteProjectLedgers(handle, resolveScope), /lost native unlink acknowledgement/);
  const failed = await broker.projectDeletionStatus(handle);
  assert.match(failed.error, /lost native unlink/);
  assert.equal(failed.phase, "deleting");
  assert.ok(failed.entries[0].sessionPath);
  assert.equal(failed.entries[0].deleted, false);
  const restored = new OhMyGameSessionBroker(directory, host);
  const resumed = await restored.resumeProjectDeletion(handle.projectId, handle.deletionId, async (record) => {
    assert.equal(record.workspacePath, fixture.cwd);
    fenced += 1;
  });
  await restored.deleteProjectLedgers(resumed, resolveScope);
  assert.equal(deletionAttempts, 2);
  assert.equal((await restored.projectDeletionStatus(resumed)).phase, "ready");
  assert.deepEqual(await restored.listProjectConversationBindings(binding.projectId), []);
  for (const file of paths.values()) await assert.rejects(readFile(file), { code: "ENOENT" });
  assert.deepEqual(await readFile(unrelatedPath), unrelatedContents);
  assert.equal((await restored.listProjectConversationBindings("project-2")).length, 1);
  await assert.rejects(restored.confirmProjectDeletion(resumed, async () => { throw new Error("upstream deleted but durable response was lost"); }), /durable response was lost/);
  assert.equal((await restored.projectDeletionStatus(resumed)).phase, "project_delete_requested");
  const recovered = await restored.resumeProjectDeletion(handle.projectId, handle.deletionId, async () => {});
  await assert.rejects(restored.confirmProjectDeletion(recovered, async () => ({ confirmed: true, deletionId: "wrong", projectId: handle.projectId, workspacePath: fixture.cwd })), /matching explicit Host receipt/);
  await restored.confirmProjectDeletion(recovered, async (record) => ({ confirmed: true, deletionId: record.deletionId, projectId: record.projectId, workspacePath: record.workspacePath }));
  assert.equal((await restored.projectDeletionStatus(recovered)).phase, "deleted");
  await assert.rejects(restored.createSession(one), /project deletion fences/);
  await independent.dispose();
  await unrelatedSession.dispose();
});

test("project deletion waits for admitted native creation and historical import, including nested admission, before sealing its inventory", async (t) => {
  const fixture = await setup(t);
  const { broker, binding, host } = fixture;
  const source = SessionManager.create(fixture.cwd, join(fixture.cwd, "legacy"));
  source.appendSessionInfo("import admitted before delete");
  const sourcePath = source.getSessionFile();
  await mkdir(dirname(sourcePath), { recursive: true });
  await writeFile(sourcePath, `${[source.getHeader(), ...source.getEntries()].map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  let releaseImport;
  let enteredImport;
  const importEntered = new Promise((resolve) => { enteredImport = resolve; });
  const imported = broker.withProjectAdmission(binding.projectId, () => importOhMyGameTranscript({
    broker, scope: binding.scope, projectId: binding.projectId, sourcePath,
    async authorizeSource() {
      if (releaseImport) return;
      enteredImport();
      await new Promise((resolve) => { releaseImport = resolve; });
    },
  }));
  await importEntered;
  let releaseCreate;
  let enteredCreate;
  const createEntered = new Promise((resolve) => { enteredCreate = resolve; });
  const create = host.createPersistedSession;
  host.createPersistedSession = async (...args) => {
    enteredCreate();
    await new Promise((resolve) => { releaseCreate = resolve; });
    return create(...args);
  };
  const created = broker.createPersistedConversation(binding.scope, binding.projectId);
  await createEntered;
  let deleteReturned = false;
  const deletion = broker.beginProjectDeletion(binding, async () => {});
  deletion.then(() => { deleteReturned = true; });
  await waitFor(() => {
    try { broker.assertProjectAdmission(binding.projectId); return false; }
    catch (error) { assert.match(error.message, /project deletion fences/); return true; }
  });
  assert.equal(deleteReturned, false);
  await assert.rejects(importOhMyGameTranscript({ broker, scope: binding.scope, projectId: binding.projectId, sourcePath, authorizeSource() { assert.fail("A fenced import must fail before source authorization"); } }), /project deletion fences/);
  releaseCreate();
  releaseImport();
  const [createdBinding, importedId, handle] = await Promise.all([created, imported, deletion]);
  const status = await broker.projectDeletionStatus(handle);
  assert.deepEqual(new Set(status.entries.map((entry) => entry.binding.piSessionId)), new Set([createdBinding.conversationId, importedId]));
  assert.equal(fixture.starts(), 0);
  assert.equal(deleteReturned, true);
});

test("a restarted Host loads the durable project fence and requires fresh per-owner drain receipts", async (t) => {
  const { broker, binding, host, directory } = await setup(t);
  const created = await broker.createPersistedConversation(binding.scope, binding.projectId);
  host.assertProjectSessionClosed = () => {};
  const handle = await broker.beginProjectDeletion(binding, async () => {});
  await broker.drainProjectDeletionOwner(handle, binding.scope.ownerSessionId, async () => {});
  const originalRun = (await broker.projectDeletionStatus(handle)).ownerReceipts[0].hostRunId;
  const script = `
    import assert from 'node:assert/strict';
    import { createJiti } from 'jiti';
    const input = JSON.parse(process.argv[1]);
    const jiti = createJiti(import.meta.url, { moduleCache:false });
    const { OhMyGameSessionBroker } = await jiti.import(input.module);
    const broker = new OhMyGameSessionBroker(input.directory, {assertProjectSessionClosed() {}});
    assert.throws(() => broker.assertProjectAdmission(input.projectId), /project deletion fences/);
    const handle = await broker.resumeProjectDeletion(input.projectId, input.deletionId, async record => {
      assert.equal(record.workspacePath, input.workspacePath);
    });
    await assert.rejects(broker.deleteProjectLedgers(handle, async () => assert.fail('Stale process receipts must fail before scope resolution')), /fresh Host owner drain receipt/);
    await broker.drainProjectDeletionOwner(handle, input.owner, async records => {
      assert.deepEqual(records.map(record => record.piSessionId), [input.sessionId]);
    });
    assert.notEqual((await broker.projectDeletionStatus(handle)).ownerReceipts[0].hostRunId, input.originalRun);
    process.stdout.write('restart fence and fresh drain receipt verified');
  `;
  const result = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, JSON.stringify({
    module: resolve(import.meta.dirname, "ohmygame-session-broker.ts"),
    directory, projectId: handle.projectId, deletionId: handle.deletionId, owner: binding.scope.ownerSessionId,
    workspacePath: binding.scope.workspacePath, sessionId: created.conversationId, originalRun,
  })], { cwd: resolve(import.meta.dirname, ".."), env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, timeout: 15_000 });
  assert.match(result.stdout, /restart fence and fresh drain receipt verified/);
  host.deleteProjectSession = async () => assert.fail("A child-process receipt cannot authorize parent-process deletion");
  await assert.rejects(broker.deleteProjectLedgers(handle, async () => binding.scope), /fresh Host owner drain receipt/);
});

test("real Host project deletion verifies ledger identity and retries a lost unlink receipt under the native writer lock", async (t) => {
  const ownerFixture = await setup(t);
  const childFixture = await setup(t);
  const unrelated = await setup(t);
  const ownerId = await ownerFixture.host.createPersistedSession(ownerFixture.binding.scope, "owner");
  const ownerWrapper = await ownerFixture.host.startSession(ownerId);
  ownerWrapper.modePackSnapshot = ownerFixture.binding.scope.resourceSnapshot;
  const previous = globalThis.__piSessions;
  const current = new Map(previous);
  current.set(ownerId, ownerWrapper);
  globalThis.__piSessions = current;
  ownerWrapper.onDestroy(() => current.delete(ownerId));
  t.after(() => { globalThis.__piSessions = previous; });
  const scope = { ownerSessionId: ownerId, ownerWorkspacePath: ownerFixture.cwd, workspacePath: childFixture.cwd, resourceSnapshot: ownerFixture.binding.scope.resourceSnapshot };
  const projectId = "real-host-project-ledger-deletion";
  const broker = createHostOhMyGameSessionBroker({ authorizeProjectWorkspace(candidate) {
    assert.equal(candidate.projectId, projectId);
    assert.equal(candidate.scope.workspacePath, childFixture.cwd);
  } });
  const childId = await childFixture.host.createPersistedSession(childFixture.binding.scope, "child");
  await broker.registerPersistedConversation(scope, projectId, childId);
  const priorDeletionId = await childFixture.host.createPersistedSession(childFixture.binding.scope, "earlier archived deletion");
  const priorBinding = { scope, projectId, conversationId: priorDeletionId };
  await broker.registerPersistedConversation(scope, projectId, priorDeletionId);
  await broker.setArchived(priorBinding, true);
  const priorManager = await broker.readConversation(priorBinding);
  await broker.beginConversationDeletion(priorBinding, { sessionPath: priorManager.getSessionFile(), summary: {
    id: priorDeletionId, projectId, title: "earlier archived deletion", createdAt: priorManager.getHeader().timestamp,
    updatedAt: priorManager.getHeader().timestamp, messageCount: 0,
  } });
  await unlink(priorManager.getSessionFile());
  const manager = await broker.readConversation({ scope, projectId, conversationId: childId });
  const file = manager.getSessionFile();
  const original = await readFile(file, "utf8");
  const [headerText, ...entries] = original.trimEnd().split("\n");
  const header = JSON.parse(headerText);
  const changed = `${[JSON.stringify({ ...header, cwd: unrelated.cwd }), ...entries].join("\n")}\n`;
  await writeFile(file, changed);
  const handle = await broker.beginProjectDeletion({ scope, projectId }, async () => {});
  await broker.drainProjectDeletionOwner(handle, ownerId, async () => {});
  await assert.rejects(broker.deleteProjectLedgers(handle, async () => scope), /ID\/workspace\/package identity/);
  assert.equal((await broker.projectDeletionStatus(handle)).entries.find((entry) => entry.binding.piSessionId === childId).sessionPath, undefined);
  assert.equal(await readFile(file, "utf8"), changed);
  await writeFile(file, original);
  const nativeDelete = broker.host.deleteProjectSession;
  broker.host.deleteProjectSession = async (candidate, record, path, seal, assertCurrent) => nativeDelete(candidate, record, path, async (approved) => {
    await seal(approved);
    if (record.piSessionId === childId) await writeFile(file, changed);
  }, assertCurrent);
  await assert.rejects(broker.deleteProjectLedgers(handle, async () => scope), /changed after its deletion path was sealed/);
  assert.equal(await readFile(file, "utf8"), changed);
  await writeFile(file, original);
  // Inject loss after the production Host has unlinked the validated native file.
  let lostReceipt = false;
  broker.host.deleteProjectSession = async (...args) => {
    await nativeDelete(...args);
    if (!lostReceipt) { lostReceipt = true; throw new Error("native deletion response lost"); }
  };
  await assert.rejects(broker.deleteProjectLedgers(handle, async () => scope), /native deletion response lost/);
  await assert.rejects(readFile(file), { code: "ENOENT" });
  assert.equal((await broker.projectDeletionStatus(handle)).entries.find((entry) => entry.binding.piSessionId === childId).sessionPath, file);
  await broker.deleteProjectLedgers(handle, async () => scope);
  assert.equal((await broker.projectDeletionStatus(handle)).phase, "ready");
  assert.equal(ownerWrapper.isAlive(), true);
});

test("project deletion closes the sealed real Host writer after daemon adapter drain", async (t) => {
  const ownerFixture = await setup(t);
  const childFixture = await setup(t);
  const ownerId = await ownerFixture.host.createPersistedSession(ownerFixture.binding.scope, "owner");
  const owner = await ownerFixture.host.startSession(ownerId);
  owner.modePackSnapshot = ownerFixture.binding.scope.resourceSnapshot;
  const childId = await childFixture.host.createPersistedSession(childFixture.binding.scope, "child");
  const child = await childFixture.host.startSession(childId);
  child.modePackSnapshot = ownerFixture.binding.scope.resourceSnapshot;
  const previous = globalThis.__piSessions;
  const current = new Map(previous);
  current.set(ownerId, owner); current.set(childId, child); globalThis.__piSessions = current;
  owner.onDestroy(() => current.delete(ownerId)); child.onDestroy(() => current.delete(childId));
  t.after(async () => { if (child.isAlive()) await child.shutdown(); globalThis.__piSessions = previous; });
  const scope = { ownerSessionId: ownerId, ownerWorkspacePath: ownerFixture.cwd, workspacePath: childFixture.cwd, resourceSnapshot: ownerFixture.binding.scope.resourceSnapshot };
  const projectId = "real-host-writer-drain";
  const broker = createHostOhMyGameSessionBroker({ authorizeProjectWorkspace(candidate) {
    assert.equal(candidate.projectId, projectId); assert.equal(candidate.scope.workspacePath, childFixture.cwd);
  } });
  await broker.registerPersistedConversation(scope, projectId, childId);
  const record = (await broker.listProjectConversationBindings(projectId))[0];
  await assert.rejects(broker.host.closeProjectSession({ ...record, packageContentHash: `sha256:${"f".repeat(64)}` }), /sealed conversation identity/);
  await assert.rejects(broker.host.closeProjectSession({ ...record, phase: "bound" }), /sealed conversation identity/);
  assert.equal(child.isAlive(), true, "an unrelated writer must remain open");
  const handle = await broker.beginProjectDeletion({ scope, projectId }, async () => {});
  await assert.rejects(broker.drainProjectDeletionOwner(handle, ownerId, async () => { throw new Error("daemon drain unconfirmed"); }), /daemon drain unconfirmed/);
  assert.equal(child.isAlive(), true, "an unconfirmed daemon drain must not close the writer");
  await broker.drainProjectDeletionOwner(handle, ownerId, async () => {});
  assert.equal(child.isAlive(), false);
  assert.equal(current.has(childId), false);
  assert.equal((await broker.projectDeletionStatus(handle)).ownerReceipts.length, 1);
});

test("project deletion waits for complete Store fork and archived deletion transactions before inventory", async (t) => {
  const fixture = await setup(t);
  const { broker, binding, faux } = fixture;
  const project = { id: binding.projectId, workspacePath: fixture.cwd };
  const store = new OhMyGameHostConversationStore({ broker, resolveScope: async () => binding.scope });
  const invoke = (operation, ...args) => store.invoke({ sessionId: binding.scope.ownerSessionId, operation, args: [project, ...args] });
  const created = await invoke("create");
  const session = await broker.createSession({ ...binding, conversationId: created.summary.id });
  faux.setResponses([fauxAssistantMessage([fauxText("a response to branch")])]);
  await session.prompt("branch this completed turn");
  const assistant = (await invoke("manager", created, "getBranch")).find((entry) => entry.type === "message" && entry.message.role === "assistant");
  const wrapper = fixture.wrappers.get(session.sessionId);
  const send = wrapper.send.bind(wrapper);
  let releaseFork;
  let enteredFork;
  const forkEntered = new Promise((resolve) => { enteredFork = resolve; });
  wrapper.send = async (command) => {
    const result = await send(command);
    if (command.type === "fork_branch") {
      enteredFork();
      await new Promise((resolve) => { releaseFork = resolve; });
    }
    return result;
  };
  const fork = invoke("branch", created, assistant.id);
  await forkEntered;
  let inventoryReturned = false;
  const deletion = broker.beginProjectDeletion(binding, async () => {});
  deletion.then(() => { inventoryReturned = true; });
  await waitFor(() => broker.isProjectDeleting(binding.projectId));
  assert.equal(inventoryReturned, false);
  releaseFork();
  const [forked, handle] = await Promise.all([fork, deletion]);
  assert.deepEqual(new Set((await broker.projectDeletionStatus(handle)).entries.map((entry) => entry.binding.piSessionId)), new Set([created.summary.id, forked.summary.id]));
  await session.dispose();

  const archivedFixture = await setup(t);
  const archivedProject = { id: archivedFixture.binding.projectId, workspacePath: archivedFixture.cwd };
  let releaseForget;
  let enteredForget;
  const forgetEntered = new Promise((resolve) => { enteredForget = resolve; });
  const archivedStore = new OhMyGameHostConversationStore({ broker: archivedFixture.broker, resolveScope: async () => archivedFixture.binding.scope,
    async onTranscriptDeleted() { enteredForget(); await new Promise((resolve) => { releaseForget = resolve; }); },
  });
  const archivedInvoke = (operation, ...args) => archivedStore.invoke({ sessionId: archivedFixture.binding.scope.ownerSessionId, operation, args: [archivedProject, ...args] });
  const archived = await archivedInvoke("create");
  await archivedInvoke("archive", archived.summary.id);
  const remove = archivedInvoke("deleteArchived", archived.summary.id);
  await forgetEntered;
  let archivedInventoryReturned = false;
  const archivedDeletion = archivedFixture.broker.beginProjectDeletion(archivedFixture.binding, async () => {});
  archivedDeletion.then(() => { archivedInventoryReturned = true; });
  await waitFor(() => archivedFixture.broker.isProjectDeleting(archivedFixture.binding.projectId));
  assert.equal(archivedInventoryReturned, false);
  releaseForget();
  const [removed, archivedHandle] = await Promise.all([remove, archivedDeletion]);
  assert.equal(removed, true);
  assert.deepEqual((await archivedFixture.broker.projectDeletionStatus(archivedHandle)).entries, []);
});

test("failed daemon fencing and conflicting cross-project ledger claims retain recoverable deletion records", async (t) => {
  const fixture = await setup(t);
  const { broker, binding, host, directory } = fixture;
  const created = await broker.createPersistedConversation(binding.scope, binding.projectId);
  const file = (await broker.readConversation(created)).getSessionFile();
  const original = await readFile(file);
  await assert.rejects(broker.beginProjectDeletion(binding, async () => { throw new Error("daemon project fence acknowledgement lost"); }), /acknowledgement lost/);
  const [pending] = await broker.listProjectDeletions();
  assert.equal(pending.inventoried, false);
  assert.match(pending.error, /acknowledgement lost/);
  assert.throws(() => new OhMyGameSessionBroker(directory, host).assertProjectAdmission(binding.projectId), /project deletion fences/);
  const [record] = await broker.listProjectConversationBindings(binding.projectId);
  const conflict = { ...record, projectId: "different-project" };
  const hash = createHash("sha256").update(JSON.stringify([conflict.ownerSessionId, conflict.projectId, conflict.conversationId])).digest("hex");
  const conflictPath = join(directory, `${hash}.json`);
  await writeFile(conflictPath, JSON.stringify(conflict));
  await assert.rejects(broker.resumeProjectDeletion(binding.projectId, pending.deletionId, async () => {}), /also registered to another project/);
  assert.deepEqual(await readFile(file), original);
  assert.equal((await broker.listProjectDeletions())[0].inventoried, false);
  await unlink(conflictPath);
  const resumed = await broker.resumeProjectDeletion(binding.projectId, pending.deletionId, async () => {});
  assert.equal((await broker.projectDeletionStatus(resumed)).inventoried, true);
  assert.deepEqual(await readFile(file), original);
});
