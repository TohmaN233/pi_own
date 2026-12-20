import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { POST } = await jiti.import("./route.ts");
const { SESSION_LIVENESS_REGISTRY_KEY, acquireSessionLivenessLease, hasActiveSessionLivenessProvider, registerSessionLivenessProvider } = await jiti.import("../../../../lib/session-liveness.ts");

function request(body = '{"confirm":true}', headers = {}) {
  return new Request("http://localhost/api/agent/prepare-host-upgrade", {
    method: "POST", body, headers: { host: "localhost", "content-type": "application/json", ...headers },
  });
}

test("Host upgrade endpoint rejects nonlocal, cross-origin, non-JSON and invalid intents", async () => {
  for (const [input, status] of [
    [request(undefined, { host: "192.168.1.10" }), 403],
    [request(undefined, { origin: "https://attacker.example" }), 403],
    [request(undefined, { "content-type": "text/plain" }), 415],
    [request("{"), 400], [request('{"confirm":false}'), 400],
    [request('{"confirm":true,"extra":1}'), 400], [request(" ".repeat(1025)), 400],
  ]) assert.equal((await POST(input)).status, status);
  assert.notEqual(globalThis.__piHostUpgradePending, true);
});

test("Host upgrade endpoint awaits shutdown and returns only closure facts", async (t) => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const wrapper = {
    sessionId: "transient", isRunning: () => false, isAlive: () => true,
    async shutdownForHostUpgrade() { await held; globalThis.__piSessions.delete("transient"); this.isAlive = () => false; },
  };
  globalThis.__piSessions = new Map([["transient", wrapper]]);
  globalThis.__piHostUpgradePending = false;
  t.after(() => { globalThis.__piSessions.clear(); globalThis.__piHostUpgradePending = false; });
  let settled = false;
  const pending = POST(request()).then((response) => { settled = true; return response; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  release();
  const response = await pending;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { closedSessionIds: ["transient"], remainingSessionCount: 0, releasedViewLeaseCount: 0 });
});

test("failed Host cleanup exposes scope and preserves private diagnostics on the server", async (t) => {
  globalThis.__piSessions = new Map([["failed", {
    sessionId: "failed", isRunning: () => false,
    async shutdownForHostUpgrade() { throw new Error("credential-shaped-private-diagnostic"); },
  }]]);
  globalThis.__piHostUpgradePending = false;
  const log = t.mock.method(console, "error", () => {});
  t.after(() => { globalThis.__piSessions.clear(); globalThis.__piHostUpgradePending = false; });
  const response = await POST(request());
  assert.equal(response.status, 500);
  const body = await response.json();
  assert.equal(body.code, "HOST_UPGRADE_SHUTDOWN_FAILED");
  assert.equal(body.failedSessionId, "failed");
  assert.equal(body.remainingSessionCount, 1);
  assert.equal(JSON.stringify(body).includes("credential-shaped"), false);
  assert.equal(log.mock.callCount(), 1);
});

function busySetup(t, wrapper) {
  globalThis.__piSessions = new Map([[wrapper.sessionId, wrapper]]);
  globalThis.__piHostUpgradePending = false;
  for (const key of ["__piStartLocks", "__piStartingSessionCwds", "__piModePackStartLocks"]) globalThis[key] = new Map();
  for (const key of ["__piModePackActivationLocks", "__piHarnessProfileTransitionLocks"]) globalThis[key] = new Set();
  t.after(() => {
    globalThis.__piSessions.clear();
    globalThis.__piHostUpgradePending = false;
    for (const key of ["__piStartLocks", "__piStartingSessionCwds", "__piModePackStartLocks", "__piModePackActivationLocks", "__piHarnessProfileTransitionLocks"]) globalThis[key].clear();
  });
}

function diagnosticWrapper() {
  return {
    sessionId: "diagnostic-session", sessionFile: "", isRunning: () => false, isAlive: () => true,
    pendingPromptCount: 0, activeMutatingCommands: 0, profileTransitionLocked: false, closing: false,
    inner: {
      isStreaming: false, isBashRunning: false, isCompacting: false,
      get sessionManager() { throw new Error("must not read transcripts"); },
      get model() { throw new Error("must not read model credentials"); },
    },
    async shutdownForHostUpgrade() { throw new Error("must not close a busy owner"); },
  };
}

test("busy response identifies every runtime lock and safe wrapper bit without reading content", async (t) => {
  const wrapper = diagnosticWrapper();
  wrapper.activeMutatingCommands = 2;
  wrapper.pendingPromptCount = 3;
  wrapper.profileTransitionLocked = true;
  wrapper.inner.isStreaming = true;
  wrapper.inner.isBashRunning = true;
  wrapper.inner.isCompacting = true;
  busySetup(t, wrapper);
  globalThis.__piStartLocks.set("private-lock-key", Promise.resolve());
  globalThis.__piStartingSessionCwds.set("private-working-directory", 2);
  globalThis.__piModePackStartLocks.set("private-pack-key", Promise.resolve());
  globalThis.__piModePackActivationLocks.add("private-activation-key");
  globalThis.__piHarnessProfileTransitionLocks.add("private-profile-key");
  const response = await POST(request());
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.deepEqual(body.busyReasons.lockCounts, {
    startup: 1, startingCwd: 1, modePackStartup: 1, modePackActivation: 1, profileTransition: 1,
  });
  assert.deepEqual(body.busyReasons.sessions, [{
    sessionId: "diagnostic-session", running: false, alive: true, closing: false,
    streaming: true, bash: true, compacting: true, pendingPromptCount: 3,
    activeMutatingCommands: 2, profileTransitionLocked: true, liveness: false,
  }]);
  assert.equal(JSON.stringify(body).includes("private-"), false);
  assert.equal(globalThis.__piHostUpgradePending, false);
  assert.equal(globalThis.__piSessions.get(wrapper.sessionId), wrapper);
});

test("liveness-only busy owner is diagnosed when no session is running", async (t) => {
  const wrapper = diagnosticWrapper();
  busySetup(t, wrapper);
  const release = registerSessionLivenessProvider({ name: "fake-detached-owner", sessionId: wrapper.sessionId, isActive: () => true });
  t.after(release);
  const response = await POST(request());
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.equal(body.code, "HOST_UPGRADE_BUSY");
  assert.equal(body.busyReasons.sessions[0].running, false);
  assert.equal(body.busyReasons.sessions[0].liveness, true);
  assert.deepEqual(body.closedSessionIds, []);
  assert.equal(body.remainingSessionCount, 1);
  assert.equal(globalThis.__piHostUpgradePending, false);
});

test("explicit Host drain releases selected-view leases but preserves real extension work", async (t) => {
  const wrapper = diagnosticWrapper();
  busySetup(t, wrapper);
  const view = acquireSessionLivenessLease(wrapper.sessionId);
  t.after(view.release);
  const releaseWork = registerSessionLivenessProvider({ name: "actual-extension-work", sessionId: wrapper.sessionId, isActive: () => true });
  t.after(releaseWork);
  const registry = globalThis[Symbol.for(SESSION_LIVENESS_REGISTRY_KEY)];
  const originalRegister = registry.register;
  const response = await POST(request());
  const body = await response.json();
  assert.equal(response.status, 409);
  assert.equal(body.releasedViewLeaseCount, 1);
  assert.equal(body.busyReasons.sessions[0].liveness, true);
  assert.equal(globalThis.__piHostUpgradePending, false);
  assert.equal(registry.register, originalRegister);
  releaseWork();
  wrapper.shutdownForHostUpgrade = async () => { globalThis.__piSessions.delete(wrapper.sessionId); wrapper.isAlive = () => false; };
  const renewedView = acquireSessionLivenessLease(wrapper.sessionId);
  t.after(renewedView.release);
  const success = await POST(request());
  assert.equal(success.status, 200);
  assert.deepEqual(await success.json(), { closedSessionIds: [wrapper.sessionId], remainingSessionCount: 0, releasedViewLeaseCount: 1 });
});

test("known active commands reject before selected-view leases are released", async (t) => {
  const wrapper = diagnosticWrapper();
  wrapper.activeMutatingCommands = 1;
  busySetup(t, wrapper);
  const view = acquireSessionLivenessLease(wrapper.sessionId);
  t.after(view.release);
  const response = await POST(request());
  const body = await response.json();
  assert.equal(response.status, 409);
  assert.equal(body.releasedViewLeaseCount, 0);
  assert.equal(body.busyReasons.sessions[0].activeMutatingCommands, 1);
  assert.equal(hasActiveSessionLivenessProvider(wrapper), true);
});
