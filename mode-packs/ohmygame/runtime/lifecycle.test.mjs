import assert from "node:assert/strict";
import test from "node:test";
import { createWorkerLifecycle } from "./lifecycle.mjs";

test("historical interrupted turns allow startup mode switching while new missing checkpoints still block it", async () => {
  const branch = [{ type: "custom", customType: "ohmygame-checkpoint", id: "old", data: { version: 1, commit: "a".repeat(40) } }];
  const session = () => ({ sessionManager: { getBranch: () => branch }, dispose: async () => {} });
  class Manager {
    constructor(_events, options) { this.options = options; }
    async open(project, conversation) { this.session = await this.options.createSession(project, conversation); }
    async release() { await this.session.dispose(); }
  }
  const lifecycle = createWorkerLifecycle();
  const manager = lifecycle.createAgentManager(Manager, {}, { createSession: async () => session() });
  const project = { id: "project" }, original = { summary: { id: "original" } };
  const bind = (conversation) => [{ projectId: project.id, conversationId: conversation.summary.id }];
  await manager.open(project, original);
  const receipt = await lifecycle.prepare(bind(original));
  await lifecycle.commit(bind(original), receipt.receipt);
  assert.equal(branch.length, 1, "closing must not synthesize a final checkpoint for an old turn");

  const recent = { summary: { id: "recent" } };
  await manager.open(project, recent);
  branch.push({ type: "custom", customType: "ohmygame-checkpoint", id: "fresh", data: { version: 1, commit: "b".repeat(40) } });
  await manager.open(project, recent);
  await assert.rejects(lifecycle.prepare(bind(recent)), /final checkpoint is unconfirmed for fresh$/u);
});

test("a swallowed upstream disposal failure can be retried without clearing durability failures", async () => {
  let disposals = 0;
  const session = { sessionManager: { getBranch: () => [] }, abort: async () => {},
    async dispose() { if (++disposals === 1) throw new Error("transient capability cleanup"); } };
  class Manager {
    constructor(_events, options) { this.options = options; }
    async open(project, conversation) { this.session = await this.options.createSession(project, conversation); }
    async release() { const previous = this.session; this.session = undefined; try { await previous?.dispose(); } catch {} }
  }
  const lifecycle = createWorkerLifecycle();
  const manager = lifecycle.createAgentManager(Manager, {}, { createSession: async () => session });
  const project = { id: "project" }, conversation = { summary: { id: "conversation" } };
  const binding = [{ projectId: project.id, conversationId: conversation.summary.id }];
  await manager.open(project, conversation);
  const first = await lifecycle.prepare(binding);
  await assert.rejects(lifecycle.commit(binding, first.receipt), /disposal is unconfirmed/u);
  const retry = await lifecycle.prepare(binding);
  assert.notEqual(retry.receipt, first.receipt);
  assert.equal(disposals, 2);
  await lifecycle.commit(binding, retry.receipt);
});

test("a failed durable checkpoint remains fenced after cleanup retries", async () => {
  const session = { sessionManager: { getBranch: () => [] }, abort: async () => {}, dispose: async () => {} };
  class Manager {
    constructor(_events, options) { this.options = options; }
    async open(project, conversation) { await this.options.createSession(project, conversation); }
    async writeCheckpoint() { await this.options.checkpoints.save(); }
  }
  const lifecycle = createWorkerLifecycle();
  const manager = lifecycle.createAgentManager(Manager, {}, { createSession: async () => session,
    checkpoints: { save: async () => { throw new Error("checkpoint disk failure"); } } });
  const project = { id: "project" }, conversation = { summary: { id: "conversation" } };
  const binding = [{ projectId: project.id, conversationId: conversation.summary.id }];
  await manager.open(project, conversation);
  await assert.rejects(manager.writeCheckpoint(project, conversation), /checkpoint disk failure/u);
  await assert.rejects(lifecycle.prepare(binding), /turn durability could not be confirmed/u);
  await assert.rejects(lifecycle.prepare(binding), /turn durability could not be confirmed/u);
});
