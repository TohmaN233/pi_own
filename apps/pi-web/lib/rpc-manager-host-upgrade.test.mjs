import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const rpc = await jiti.import("./rpc-manager.ts");
const { registerSessionLivenessProvider } = await jiti.import("./session-liveness.ts");
const turn = () => new Promise((resolve) => setImmediate(resolve));

function setup(t, wrappers = []) {
  globalThis.__piSessions = new Map(wrappers.map((wrapper) => [wrapper.sessionId, wrapper]));
  globalThis.__piStartLocks = new Map();
  globalThis.__piModePackStartLocks = new Map();
  globalThis.__piModePackActivationLocks = new Set();
  globalThis.__piHarnessProfileTransitionLocks = new Set();
  globalThis.__piHostUpgradePending = false;
  t.after(() => {
    globalThis.__piSessions.clear();
    globalThis.__piHostUpgradePending = false;
  });
}

function fake(id, close = async () => {}) {
  return {
    sessionId: id, sessionFile: undefined, busy: false, closed: false,
    isRunning() { return this.busy; },
    isHostUpgradeBusy() { return this.busy; },
    isAlive() { return !this.closed; },
    async shutdownForHostUpgrade() {
      await close();
      this.closed = true;
      globalThis.__piSessions.delete(id);
    },
  };
}

test("upgrade awaits idle transient wrappers and fences starts until the Host restarts", async (t) => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const wrapper = fake("transient", () => held);
  setup(t, [wrapper]);
  let settled = false;
  const closing = rpc.prepareHostUpgrade().then((result) => { settled = true; return result; });
  await turn();
  assert.equal(settled, false);
  await assert.rejects(rpc.startRpcSession("late", "", "not-opened"), /Host upgrade/);
  release();
  assert.deepEqual(await closing, { closedSessionIds: ["transient"], remainingSessionCount: 0, releasedViewLeaseCount: 0 });
  await assert.rejects(rpc.startRpcSession("after-drain", "", "not-opened"), /Host upgrade/);
});

test("any active wrapper or liveness owner rejects before closing any wrapper", async (t) => {
  const idle = fake("idle");
  const active = fake("active");
  active.busy = true;
  setup(t, [idle, active]);
  await assert.rejects(rpc.prepareHostUpgrade(), (error) => error.code === "HOST_UPGRADE_BUSY");
  assert.equal(idle.closed, false);
  active.busy = false;
  const release = registerSessionLivenessProvider({ name: "fake-owner", sessionId: "active", isActive: () => true });
  t.after(release);
  await assert.rejects(rpc.prepareHostUpgrade(), (error) => error.code === "HOST_UPGRADE_BUSY");
  assert.equal(idle.closed, false);
  assert.equal(globalThis.__piHostUpgradePending, false);
});

test("Host upgrade retires an idle OhMyGame runtime before checking its conversation liveness", async (t) => {
  const conversation = fake("ohmygame-conversation");
  setup(t, [conversation]);
  const release = registerSessionLivenessProvider({ name: "ohmygame", sessionId: conversation.sessionId, isActive: () => true });
  t.after(release);
  const previous = globalThis.__piOhMyGameRuntimeHosts;
  const runtime = { retireIfIdle: async () => { release(); } };
  const runtimes = new Map([["isolated-ohmygame-data", runtime]]);
  globalThis.__piOhMyGameRuntimeHosts = runtimes;
  t.after(() => { globalThis.__piOhMyGameRuntimeHosts = previous; });

  conversation.busy = true;
  await assert.rejects(rpc.prepareHostUpgrade(), { code: "HOST_UPGRADE_BUSY" });
  assert.equal(runtimes.get("isolated-ohmygame-data"), runtime);
  assert.equal(conversation.closed, false);

  conversation.busy = false;
  assert.deepEqual(await rpc.prepareHostUpgrade(), { closedSessionIds: [conversation.sessionId], remainingSessionCount: 0, releasedViewLeaseCount: 0 });
  assert.equal(runtimes.size, 0);
});

test("a new busy owner after an awaited close is preserved and partial closure is visible", async (t) => {
  const second = fake("second");
  const first = fake("first", async () => { second.busy = true; });
  setup(t, [first, second]);
  await assert.rejects(rpc.prepareHostUpgrade(), (error) => {
    assert.equal(error.code, "HOST_UPGRADE_BUSY");
    assert.deepEqual(error.closedSessionIds, ["first"]);
    assert.equal(error.remainingSessionCount, 1);
    return true;
  });
  assert.equal(second.closed, false);
  assert.equal(globalThis.__piHostUpgradePending, false);
});

test("a Host upgrade is a reload lifecycle, not a final quit", async (t) => {
  let reason;
  const wrapper = new rpc.AgentSessionWrapper({
    sessionId: "upgrade-reload", isStreaming: false, isBashRunning: false, isCompacting: false,
    extensionRunner: { async emit(event) { reason = event.reason; if (reason !== "reload") throw new Error("Unexpected final-quit summary"); } },
    dispose() {},
  });
  wrapper.onDestroy(() => globalThis.__piSessions.delete("upgrade-reload"));
  setup(t, [wrapper]);
  await rpc.prepareHostUpgrade();
  assert.equal(reason, "reload");
});

test("shutdown rejection is visible and clears the upgrade gate", async (t) => {
  const wrapper = fake("failed", async () => { throw new Error("private cleanup diagnostic"); });
  setup(t, [wrapper]);
  await assert.rejects(rpc.prepareHostUpgrade(), (error) => {
    assert.equal(error.code, "HOST_UPGRADE_SHUTDOWN_FAILED");
    assert.equal(error.failedSessionId, "failed");
    assert.equal(error.cause.message, "private cleanup diagnostic");
    assert.deepEqual(error.closedSessionIds, []);
    assert.equal(error.remainingSessionCount, 1);
    return true;
  });
  assert.equal(wrapper.closed, false);
  assert.equal(globalThis.__piHostUpgradePending, false);
});

test("in-flight creation and profile transitions prevent upgrade admission", async (t) => {
  setup(t);
  for (const key of ["__piStartLocks", "__piModePackStartLocks", "__piModePackActivationLocks", "__piHarnessProfileTransitionLocks"]) {
    if (globalThis[key].set) globalThis[key].set("pending", Promise.resolve());
    else globalThis[key].add("pending");
    await assert.rejects(rpc.prepareHostUpgrade(), (error) => error.code === "HOST_UPGRADE_BUSY");
    globalThis[key].clear();
  }
});

test("strict wrapper shutdown keeps failed extension cleanup registered", async (t) => {
  const wrapper = new rpc.AgentSessionWrapper({
    sessionId: "strict", isStreaming: false, isBashRunning: false, isCompacting: false,
    extensionRunner: { async emit() { throw new Error("cleanup failed"); } },
    dispose() { throw new Error("must not dispose after failed cleanup"); },
  });
  wrapper.onDestroy(() => globalThis.__piSessions.delete("strict"));
  setup(t, [wrapper]);
  await assert.rejects(rpc.prepareHostUpgrade(), (error) => error.code === "HOST_UPGRADE_SHUTDOWN_FAILED");
  assert.equal(globalThis.__piSessions.get("strict"), wrapper);
  await assert.rejects(rpc.startRpcSession("strict", "", undefined), /cleanup failed/);
  await assert.rejects(wrapper.send({ type: "prompt" }), /cleanup failed/);
});

test("strict wrapper shutdown catches SDK-reported errors even when emit resolves", async (t) => {
  let onError;
  let disposed = false;
  let detached = false;
  const wrapper = new rpc.AgentSessionWrapper({
    sessionId: "sdk-error", isStreaming: false, isBashRunning: false, isCompacting: false,
    extensionRunner: {
      onError(listener) { onError = listener; return () => { detached = true; }; },
      async emit() { onError({ event: "session_shutdown", error: "SDK caught the handler failure" }); },
    },
    dispose() { disposed = true; },
  });
  setup(t, [wrapper]);
  await assert.rejects(rpc.prepareHostUpgrade(), (error) => {
    assert.equal(error.cause.message, "Extension session_shutdown cleanup failed");
    assert.match(error.cause.errors[0].message, /SDK caught/);
    return true;
  });
  assert.equal(disposed, false);
  assert.equal(detached, true);
  assert.equal(globalThis.__piSessions.get("sdk-error"), wrapper);
});

test("strict shutdown timeout retains the wrapper and cannot report successful drain", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let disposed = false;
  const wrapper = new rpc.AgentSessionWrapper({
    sessionId: "timeout", isStreaming: false, isBashRunning: false, isCompacting: false,
    extensionRunner: { emit() { return new Promise(() => {}); } },
    dispose() { disposed = true; },
  });
  setup(t, [wrapper]);
  const pending = rpc.prepareHostUpgrade();
  const rejected = assert.rejects(pending, (error) => {
    assert.match(error.cause.message, /did not complete within/);
    return true;
  });
  await turn();
  t.mock.timers.tick(5_000);
  await rejected;
  assert.equal(disposed, false);
  assert.equal(globalThis.__piSessions.get("timeout"), wrapper);
});

test("upgrade admission fences commands and Mode Pack/profile replacement", async (t) => {
  setup(t);
  globalThis.__piHostUpgradePending = true;
  const wrapper = new rpc.AgentSessionWrapper({ sessionId: "fenced" });
  await assert.rejects(wrapper.send({ type: "prompt", message: "must not run" }), /Host upgrade/);
  await assert.rejects(rpc.startRpcSession("fenced", "nonexistent.json", undefined), /Host upgrade/);
  await assert.rejects(rpc.activateGenericModePack({ sessionId: "fenced", modePackId: "fake", idempotencyKey: "fake", expectedSnapshotId: null }), /Host upgrade/);
});

function legacyWrapper(inner) {
  const wrapper = new rpc.AgentSessionWrapper(inner);
  const old = Object.create(Object.getPrototypeOf(wrapper));
  old.shutdownForHostUpgrade = undefined;
  old.isHostUpgradeBusy = undefined;
  old.shutdown = async () => { throw new Error("must not use old permissive shutdown"); };
  old.emitSessionShutdown = async () => { throw new Error("must not use old timeout emitter"); };
  old.disposeMcpHost = function () { if (!this.mcpHostDisposed) throw new Error("must not use old permissive cleanup"); };
  old.send = async () => { throw new Error("must not admit old commands"); };
  Object.setPrototypeOf(wrapper, old);
  delete wrapper.shutdownConfirmed;
  delete wrapper.shutdownCleanupIncomplete;
  return wrapper;
}

test("pre-HMR idle wrapper drains through the current strict implementation and its old send is fenced", async (t) => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let disposed = false;
  const wrapper = legacyWrapper({
    sessionId: "legacy", isStreaming: false, isBashRunning: false, isCompacting: false,
    extensionRunner: { async emit() { await held; } }, dispose() { disposed = true; },
  });
  wrapper.onDestroy(() => globalThis.__piSessions.delete("legacy"));
  setup(t, [wrapper]);
  const pending = rpc.prepareHostUpgrade();
  await turn();
  await assert.rejects(wrapper.send({ type: "prompt" }), /Host upgrade/);
  assert.equal(disposed, false);
  release();
  assert.deepEqual(await pending, { closedSessionIds: ["legacy"], remainingSessionCount: 0, releasedViewLeaseCount: 0 });
  assert.equal(disposed, true);
});

test("pre-HMR active command and already-closing legacy wrapper are preserved", async (t) => {
  const wrapper = legacyWrapper({ sessionId: "legacy-busy", isStreaming: false, isBashRunning: false, isCompacting: false });
  setup(t, [wrapper]);
  wrapper.activeMutatingCommands = 1;
  await assert.rejects(rpc.prepareHostUpgrade(), (error) => error.code === "HOST_UPGRADE_BUSY");
  wrapper.activeMutatingCommands = 0;
  wrapper.closing = true;
  wrapper.shutdownPromise = Promise.resolve();
  await assert.rejects(rpc.prepareHostUpgrade(), (error) => {
    assert.match(error.cause.message, /Legacy wrapper lacks/);
    return true;
  });
  assert.equal(globalThis.__piSessions.get("legacy-busy"), wrapper);
});

test("upgrade binding timeout fails visibly and preserves the owner", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const wrapper = legacyWrapper({ sessionId: "binding-timeout", isStreaming: false, isBashRunning: false, isCompacting: false });
  wrapper.extensionBindingPromise = new Promise(() => {});
  setup(t, [wrapper]);
  const pending = assert.rejects(rpc.prepareHostUpgrade(), (error) => {
    assert.match(error.cause.message, /binding did not finish/);
    return true;
  });
  await turn();
  t.mock.timers.tick(5_000);
  await pending;
  assert.equal(globalThis.__piSessions.get("binding-timeout"), wrapper);
  await assert.rejects(rpc.startRpcSession("binding-timeout", "", undefined), /cleanup failed/);
});

test("strict SDK dispose failure retains ownership and rejects reopening", async (t) => {
  const wrapper = new rpc.AgentSessionWrapper({
    sessionId: "dispose-failure", isStreaming: false, isBashRunning: false, isCompacting: false,
    extensionRunner: { async emit() {} },
    dispose() { throw new Error("Synthetic unfinished dispose"); },
  });
  wrapper.onDestroy(() => globalThis.__piSessions.delete("dispose-failure"));
  setup(t, [wrapper]);
  await assert.rejects(rpc.prepareHostUpgrade(), (error) => {
    assert.equal(error.code, "HOST_UPGRADE_SHUTDOWN_FAILED");
    assert.match(error.cause.message, /unfinished dispose/);
    assert.equal(error.remainingSessionCount, 1);
    return true;
  });
  assert.equal(globalThis.__piSessions.get("dispose-failure"), wrapper);
  await assert.rejects(rpc.startRpcSession("dispose-failure", "", undefined), /cleanup failed/);
  await assert.rejects(wrapper.send({ type: "prompt" }), /cleanup failed/);
  // The production deadline is unref'ed, so it cannot keep an otherwise idle test process alive.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const disposed = wrapper.waitUntilDisposed(1);
  t.mock.timers.tick(1);
  assert.equal(await disposed, false);
});
