import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { attachParentSessionBroker, createChildSessionFactory } from "./broker-ipc.mjs";
import { createRequestAdmissionAuthority } from "./request-admission.mjs";

function channels() {
  const one = new EventEmitter();
  const two = new EventEmitter();
  for (const [channel, peer] of [[one, two], [two, one]]) {
    channel.connected = true;
    channel.send = (value, callback) => queueMicrotask(() => {
      if (!channel.connected) return callback(new Error("Disconnected"));
      peer.emit("message", JSON.parse(JSON.stringify(value)));
      callback();
    });
  }
  return [one, two];
}

test("all broker entry points carry Host admission and finalization cannot start fresh work", async () => {
  const [parent, child] = channels();
  const authority = createRequestAdmissionAuthority();
  const owner = authority.registerOwner({ ownerSessionId: "one", generation: "generation", assertActive() {} });
  const identity = { sessionId: "one", projectId: "project", conversationId: "conversation" };
  const bound = authority.registerBinding(owner, { ...identity, assertFinalization() {} });
  const admitted = authority.issueRequest(owner, { permissions: ["conversations.read", "conversations.write", "conversations.finalize"], targets: [{ projectId: "project", conversationId: "conversation" }] });
  const terminal = authority.issueFinalization(admitted.ticket, bound);
  let credential = admitted.ticket;
  const seen = [];
  let mutations = 0;
  const broker = attachParentSessionBroker(parent, {
    resolveBinding: (projectId, conversationId) => projectId === identity.projectId && conversationId === identity.conversationId ? identity : undefined,
    createSession: async () => ({ messages: [], getContextUsage: () => ({ tokens: 1 }), sessionManager: { getBranch: () => [], appendCustomEntry() { mutations++; } }, subscribe: () => () => {}, prompt: async () => {}, abort: async () => {}, dispose: async () => {} }),
    authorizeOperation(message, binding, invoke) {
      seen.push(message.operation);
      const read = ["create", "dispose", "getContextUsage"].includes(message.operation);
      return authority.run(message.admission, { ownerSessionId: binding?.sessionId, projectId: binding?.projectId, conversationId: binding?.conversationId, action: read ? "conversations.read" : "conversations.write" }, (permit) => {
        if (permit.admissionKind === "finalization" && message.operation === "create") throw new Error("fresh session denied");
        return invoke();
      });
    },
  });
  try {
    const factory = createChildSessionFactory(child, { call: (method, ...args) => broker.invokeSynchronous(method, args) }, undefined, { admissionForOperation: () => credential });
    const session = await factory({ id: "project" }, { summary: { id: "conversation" } });
    await session.prompt("accepted");
    await session.getContextUsage();
    admitted.finish();
    await assert.rejects(session.sessionManager.appendCustomEntry("ohmygame-plan", {}), /valid Host/u);
    credential = terminal.ticket;
    await assert.rejects(session.prompt("replayed fresh input"), /outside/u);
    await assert.rejects(factory({ id: "project" }, { summary: { id: "conversation" } }), /fresh session denied/u);
    await session.getContextUsage();
    await session.dispose();
    assert.equal(mutations, 0);
    assert.ok(seen.includes("create") && seen.includes("prompt") && seen.includes("getContextUsage") && seen.includes("sessionManager.appendCustomEntry") && seen.includes("dispose"));
  } finally { await broker.close(); }
});

test("IPC broker binds exact identities, forwards events and disposes without another agent", async () => {
  const [parent, child] = channels();
  const binding = { sessionId: "host-session", projectId: "project", conversationId: "conversation" };
  const calls = [];
  const listeners = new Set();
  const session = {
    messages: [],
    getAllTools: () => [{ name: "selected-host-tool" }],
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async prompt(value) {
      calls.push(["prompt", value]);
      this.messages.push({ role: "user", content: value });
      for (const listener of listeners) listener({ type: "agent_start" });
    },
    async abort() { calls.push(["abort"]); },
    async dispose() { calls.push(["dispose"]); },
  };
  const broker = attachParentSessionBroker(parent, {
    resolveBinding: (projectId, conversationId) => projectId === binding.projectId && conversationId === binding.conversationId ? binding : undefined,
    async createSession(received) { calls.push(["create", received.sessionId, received.projectId, received.conversationId]); return session; },
  });
  const create = createChildSessionFactory(child);
  await assert.rejects(create({ id: "wrong" }, { summary: { id: "conversation" } }), /no active Host session binding/u);
  const proxy = await create({ id: "project" }, { summary: { id: "conversation" } });
  const events = [];
  proxy.subscribe((event) => events.push(event));
  assert.equal(proxy.sessionManager, undefined);
  assert.equal(proxy.setActiveToolsByName, undefined);
  assert.deepEqual(proxy.getAllTools(), [{ name: "selected-host-tool" }]);
  await proxy.prompt("from game workspace");
  assert.deepEqual(events, [{ type: "agent_start" }]);
  assert.deepEqual(proxy.messages, [{ role: "user", content: "from game workspace" }]);
  await broker.releaseBinding("project", "conversation");
  assert.deepEqual(calls, [["create", "host-session", "project", "conversation"], ["prompt", "from game workspace"], ["abort"], ["dispose"]]);
  await assert.rejects(proxy.prompt("after unbind"), /unavailable/u);
  await broker.close();
});

test("IPC cancellation aborts a pending Host session creation", async () => {
  const [parent, child] = channels();
  let creationStarted;
  const started = new Promise((resolve) => { creationStarted = resolve; });
  let aborts = 0;
  let disposals = 0;
  const broker = attachParentSessionBroker(parent, {
    resolveBinding: () => ({ sessionId: "host", projectId: "p", conversationId: "c" }),
    async createSession({ signal }) {
      creationStarted();
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      return { abort: async () => { aborts++; }, dispose: async () => { disposals++; } };
    },
  });
  const creating = createChildSessionFactory(child)({ id: "p" }, { summary: { id: "c" } });
  await started;
  await broker.releaseSession("host");
  await assert.rejects(creating, /binding ended during creation/u);
  assert.equal(aborts, 1);
  assert.equal(disposals, 1);
  await broker.close();
});

test("IPC disposal never reads invalidated Host session getters", async () => {
  const [parent, child] = channels();
  const binding = { sessionId: "host", projectId: "p", conversationId: "c" };
  let disposed = false;
  const session = {
    get messages() { if (disposed) throw new Error("session already disposed"); return []; },
    prompt: async () => {}, abort: async () => {},
    dispose: async () => { disposed = true; }, subscribe: () => () => {},
  };
  const broker = attachParentSessionBroker(parent, { createSession: async () => session, resolveBinding: () => binding });
  const proxy = await createChildSessionFactory(child)({ id: "p" }, { summary: { id: "c" } });
  await proxy.dispose();
  assert.equal(disposed, true);
  await broker.close();
});

test("SDK event listeners see the authoritative emission ledger before later Host writes", async () => {
  const [parent, child] = channels();
  const binding = { sessionId: "host", projectId: "p", conversationId: "c" };
  const branch = [{ id: "before", type: "custom", customType: "start" }];
  let emit;
  const session = { messages: [], sessionManager: { getBranch: () => [...branch] }, prompt: async () => {}, abort: async () => {}, dispose: async () => {}, subscribe(listener) { emit = listener; return () => {}; } };
  const broker = attachParentSessionBroker(parent, { createSession: async () => session, resolveBinding: () => binding });
  const proxy = await createChildSessionFactory(child, { call: () => [...branch] })({ id: "p" }, { summary: { id: "c" } });
  let observed;
  proxy.subscribe(() => { observed = proxy.sessionManager.getBranch().at(-1).id; });
  emit({ type: "message_start", message: { role: "user", content: "test" } });
  branch.push({ id: "later", type: "custom", customType: "checkpoint" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(observed, "before");
  assert.equal(proxy.sessionManager.getBranch().at(-1).id, "later");
  await broker.close();
});

test("a rejected Host factory releases its registered worker capability context", async () => {
  const [parent, child] = channels();
  const broker = attachParentSessionBroker(parent, { createSession: async () => { throw new Error("Host scope denied"); }, resolveBinding: () => ({ sessionId: "host", projectId: "p", conversationId: "c" }) });
  const released = [];
  const create = createChildSessionFactory(child, undefined, { register: async () => ({ id: "capability" }), release: async (id) => { released.push(id); } });
  await assert.rejects(create({ id: "p" }, { summary: { id: "c" } }, {}), /Host scope denied/u);
  assert.deepEqual(released, ["capability"]);
  await broker.close();
});

test("disposal releases the worker capability and retries failed cleanup without disposing Host twice", async () => {
  const [parent, child] = channels();
  let disposals = 0, releases = 0;
  const binding = { sessionId: "host", projectId: "p", conversationId: "c" };
  const session = { messages: [], getAllTools: () => [], prompt: async () => {}, abort: async () => {},
    dispose: async () => { disposals++; }, subscribe: () => () => {} };
  const broker = attachParentSessionBroker(parent, { createSession: async () => session,
    resolveBinding: () => binding });
  const create = createChildSessionFactory(child, undefined, { register: async () => ({ id: "capability" }),
    async release(id) { assert.equal(id, "capability"); if (++releases === 1) throw new Error("cleanup failed"); } });
  const proxy = await create({ id: "p" }, { summary: { id: "c" } }, {});
  await assert.rejects(proxy.dispose(), /cleanup failed/u);
  assert.equal(disposals, 1);
  await proxy.dispose();
  assert.equal(disposals, 1);
  assert.equal(releases, 2);
  await broker.close();
});

test("a failed Host abort retains a fenced binding and a retry completes cleanup", async () => {
  const [parent, child] = channels();
  const binding = { sessionId: "host", projectId: "p", conversationId: "c" };
  let aborts = 0, disposals = 0;
  const session = { messages: [], getAllTools: () => [], prompt: async () => {},
    async abort() { if (++aborts === 1) throw new Error("abort failed"); },
    async dispose() { disposals++; }, subscribe: () => () => {} };
  const broker = attachParentSessionBroker(parent, { createSession: async () => session, resolveBinding: () => binding });
  const proxy = await createChildSessionFactory(child)({ id: "p" }, { summary: { id: "c" } });
  await assert.rejects(proxy.dispose(), /abort failed/u);
  await assert.rejects(proxy.prompt("must not run"), /binding is unavailable/u);
  assert.equal(disposals, 0);
  await proxy.dispose();
  assert.equal(aborts, 2); assert.equal(disposals, 1);
  await broker.close();
});

test("disposal returns the authorized Host ledger after the adapter itself is unavailable", async () => {
  const [parent, child] = channels();
  const binding = { sessionId: "host", projectId: "p", conversationId: "c" };
  const entries = [{ type: "custom", customType: "before" }];
  let disposed = false;
  const session = { messages: [], sessionManager: { getBranch() { if (disposed) throw new Error("adapter disposed"); return [...entries]; } },
    terminalBranchReader() { return () => structuredClone(entries); },
    prompt: async () => {}, abort: async () => {}, async dispose() { entries.push({ type: "custom", customType: "terminal" }); disposed = true; },
    subscribe: () => () => {} };
  const broker = attachParentSessionBroker(parent, { createSession: async () => session, resolveBinding: () => binding });
  const proxy = await createChildSessionFactory(child, { call: () => { throw new Error("proxy unavailable after disposal"); } })({ id: "p" }, { summary: { id: "c" } });
  const receipt = await proxy.dispose();
  assert.deepEqual(receipt.terminalBranch, entries);
  assert.equal(disposed, true);
  await broker.close();
});
