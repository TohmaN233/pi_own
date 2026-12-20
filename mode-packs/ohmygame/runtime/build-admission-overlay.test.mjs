import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { adaptOhMyGameAdmissionAgent } from "./build-admission-overlay.mjs";
import { createOhMyGameDaemonService } from "./daemon-service.mjs";
import { stageLifecycleTestSource } from "./lifecycle-test-fixture.mjs";

const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
async function until(predicate) { for (let count = 0; count < 200; count++) { if (await predicate()) return; await new Promise((resolve) => setTimeout(resolve, 10)); } assert.fail("The admitted upstream operation did not reach its expected state"); }

test("fixed upstream queue identities survive replay, rollback, cancellation and fresh turn retries", { skip: !process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT, timeout: 60_000 }, async () => {
  const originalRoot = process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT;
  const originalAgent = await readFile(path.join(originalRoot, "dist", "daemon", "agent.js"), "utf8");
  assert.throws(() => adaptOhMyGameAdmissionAgent(originalAgent.replace("async function replayQueue(", "async function changedQueue(")), /Pinned/u);
  assert.throws(() => adaptOhMyGameAdmissionAgent(adaptOhMyGameAdmissionAgent(originalAgent)), /Pinned/u);
  const directory = await mkdtemp(path.join(tmpdir(), "pi-own-ohmygame-admission-queue-"));
  const sourceRoot = await stageLifecycleTestSource(originalRoot, path.join(directory, "source"));
  const { SessionManager } = await import(pathToFileURL(fileURLToPath(new URL("../../../apps/pi-web/node_modules/@earendil-works/pi-coding-agent/dist/index.js", import.meta.url))).href);
  const { CheckpointStore } = await import(pathToFileURL(path.join(sourceRoot, "dist", "daemon", "checkpoints.js")).href);
  const checkpoints = new CheckpointStore();
  const events = [];
  const state = { queue: [], finish: deferred(), started: deferred(), promptCalls: 0, compactCalls: 0, replayFailures: 0, disposed: false };
  const service = createOhMyGameDaemonService({ sourceRoot, dataDirectory: path.join(directory, "data"), shutdownTimeoutMs: 2000, logger: (entry) => events.push(entry),
    async createSession({ project }) {
      state.project = project;
      const manager = SessionManager.create(project.workspacePath, path.join(directory, "host-sessions"));
      const listeners = new Set();
      const emitUser = async (text) => {
        const user = { role: "user", content: text, timestamp: Date.now() };
        for (const listener of listeners) listener({ type: "message_start", message: user });
        const commit = await checkpoints.snapshot(project);
        manager.appendCustomEntry("ohmygame-checkpoint", { version: 1, commit });
        for (const listener of listeners) listener({ type: "message_end", message: user });
        manager.appendMessage(user);
      };
      state.consumeQueued = async () => { const item = state.queue.shift(); assert.ok(item); await emitUser(item.text); };
      const enqueue = async (operation, text, images, metadata) => {
        if (metadata?.ohMyGameQueueMode === "replay" && state.replayFailures) { state.replayFailures--; throw new Error("injected queue replay failure"); }
        state.queue.push({ operation, text, images, turnId: metadata?.ohMyGameTurnId });
      };
      return { emitsInitialUserMessage: true, sessionManager: manager, get messages() { return manager.buildSessionContext().messages; },
        async prompt(text) { state.promptCalls++; const finish = state.finish.promise; await emitUser(text); state.started.resolve(); await finish; },
        followUp: (text, images, metadata) => enqueue("followUp", text, images, metadata),
        steer: (text, images, metadata) => enqueue("steer", text, images, metadata),
        async clearQueue() { state.queue = []; },
        async compact() { state.compactCalls++; return {}; },
        async abort() { state.finish.resolve(); }, async dispose() { state.disposed = true; },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  });
  try {
    const lease = await service.acquire({ modeId: "ohmygame", sessionId: "queue-owner" });
    const call = (method, endpoint, payload) => lease.gateway(new Request(`http://host${endpoint}`, { method, ...(payload === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }) }), endpoint, { queryIsOriginal: true });
    const project = await (await call("POST", "/projects", { name: "Queue", type: "general" })).json();
    const conversation = await (await call("POST", `/projects/${project.id}/conversations`, {})).json();
    service.registerSessionBinding({ sessionId: "queue-owner", projectId: project.id, conversationId: conversation.id });
    const endpoint = `/projects/${project.id}/conversations/${conversation.id}`;
    const initial = await (await call("POST", `${endpoint}/turns`, { prompt: "initial accepted input" })).json();
    await state.started.promise;
    const queuedOne = await (await call("POST", `${endpoint}/turns`, { prompt: "first pending input" })).json();
    const queuedTwo = await (await call("POST", `${endpoint}/turns`, { prompt: "second pending input" })).json();
    assert.equal(queuedOne.queued, true); assert.equal(queuedTwo.queued, true);
    assert.deepEqual(state.queue.map((item) => item.turnId), [queuedOne.turnId, queuedTwo.turnId]);
    state.replayFailures = 1;
    const failed = await call("POST", `${endpoint}/queue/${queuedTwo.turnId}/steer`);
    assert.equal(failed.status, 409, await failed.clone().text());
    assert.deepEqual(state.queue.map((item) => [item.operation, item.turnId]), [["followUp", queuedOne.turnId], ["followUp", queuedTwo.turnId]], "the real upstream rollback must replay exactly the original admitted entries");
    const reordered = await call("POST", `${endpoint}/queue/${queuedTwo.turnId}/steer`);
    assert.equal(reordered.status, 204, await reordered.clone().text());
    assert.deepEqual(state.queue.map((item) => [item.operation, item.turnId]), [["steer", queuedTwo.turnId], ["followUp", queuedOne.turnId]]);
    assert.equal((await call("DELETE", `${endpoint}/queue/${queuedOne.turnId}`)).status, 204);
    assert.deepEqual(state.queue.map((item) => item.turnId), [queuedTwo.turnId]);
    await state.consumeQueued();
    await until(() => events.some((entry) => entry.event === "queued-input-consumed" && entry.turnId === queuedTwo.turnId));
    assert.equal((await call("POST", `${endpoint}/queue/${queuedTwo.turnId}/steer`)).status, 409);
    assert.equal(state.promptCalls, 1, "queue replay does not create another SDK prompt");
    const cancelled = await call("POST", `${endpoint}/turns/${queuedTwo.turnId}/cancel`);
    assert.equal(cancelled.status, 202, await cancelled.clone().text());
    await until(async () => (await (await call("GET", endpoint)).json()).agent.status === "idle");
    const compacted = await call("POST", `${endpoint}/compact`, {});
    assert.equal(compacted.status, 204, await compacted.clone().text());
    assert.equal(state.compactCalls, 1);
    state.finish = deferred(); state.started = deferred();
    const retried = await call("POST", `${endpoint}/turns`, { prompt: "fresh retry after cancellation" });
    assert.equal(retried.status, 202, await retried.clone().text());
    const retry = await retried.json();
    assert.notEqual(retry.turnId, initial.turnId);
    await state.started.promise;
    assert.equal(state.promptCalls, 2);
    await lease.release();
    assert.equal(state.disposed, true);
  } finally {
    state.finish.resolve();
    await service.close();
    if (state.project) await checkpoints.settled(state.project);
    const target = await realpath(directory);
    const relative = path.relative(await realpath(tmpdir()), target);
    assert.ok(relative && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
    assert.ok(path.basename(target).startsWith("pi-own-ohmygame-admission-queue-"));
    await rm(target, { recursive: true, force: true });
  }
});
