import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, isAbsolute, sep } from "node:path";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { acquireSessionInput, registerSessionInputGuard, tryClaimSessionInput, withSessionInputClaim } = await jiti.import("./session-input-admission.ts");

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function tick() { for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve)); }

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-web-session-input-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  const listeners = new Set(), calls = [];
  const inner = {
    sessionId: manager.getSessionId(), sessionFile: manager.getSessionFile(), sessionManager: manager,
    isStreaming: false, isCompacting: false, isBashRunning: false, autoCompactionEnabled: true,
    autoRetryEnabled: true, pendingMessageCount: 0, model: undefined, systemPrompt: "", agent: { state: {} },
    extensionRunner: {}, steering: [], followUpQueue: [],
    prompt(message, input) { calls.push(["prompt", message]); input?.preflightResult?.("started"); return Promise.resolve(); },
    async steer(message) { calls.push(["steer", message]); },
    async followUp(message) { calls.push(["follow_up", message]); },
    async compact() { calls.push(["compact"]); return { summary: "summary" }; },
    getSteeringMessages: () => [...inner.steering], getFollowUpMessages: () => [...inner.followUpQueue],
    clearQueue: () => ({ steering: [], followUp: [] }), getContextUsage: () => undefined,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); }, dispose() {},
  };
  inner.emit = (event) => { for (const listener of [...listeners]) listener(event); };
  const wrapper = new AgentSessionWrapper(inner, options);
  const events = [];
  wrapper.onEvent((event) => events.push(event));
  wrapper.start();
  t.after(async () => {
    wrapper.destroy();
    const local = relative(tmpdir(), root);
    assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
    await rm(root, { recursive: true, force: true });
  });
  return { root, wrapper, inner, calls, events };
}

test("claims and synchronous guards are session-scoped, revocable, and reject stale async owners", async () => {
  const first = randomUUID(), second = randomUUID(), seen = [];
  const unregister = registerSessionInputGuard(first, (context) => { seen.push(context); });
  const claim = tryClaimSessionInput(first);
  assert.ok(claim);
  assert.equal(tryClaimSessionInput(first), null);
  assert.throws(() => acquireSessionInput(first, "prompt"), /reserved by a background task/u);
  const other = acquireSessionInput(second, "prompt");
  assert.equal(tryClaimSessionInput(second), null);
  other();
  const otherClaim = tryClaimSessionInput(second);
  assert.ok(otherClaim);
  assert.throws(() => withSessionInputClaim(claim, () => acquireSessionInput(second, "prompt")), /reserved by a background task/u);
  otherClaim.release();
  const ownerInput = withSessionInputClaim(claim, () => acquireSessionInput(first, "prompt"));
  assert.equal(seen[0].claim, claim);
  assert.throws(() => claim.release(), /still being admitted/u);
  assert.throws(() => withSessionInputClaim(claim, () => {}), /stale/u);
  ownerInput();
  const freshClaim = tryClaimSessionInput(first);
  assert.ok(freshClaim, "an abandoned claim is released automatically after its input drains");
  const gate = deferred();
  const stale = withSessionInputClaim(freshClaim, async () => {
    await gate.promise;
    return acquireSessionInput(first, "prompt");
  });
  freshClaim.release();
  freshClaim.release();
  gate.resolve();
  await assert.rejects(stale, /claim is no longer active/u);
  assert.throws(() => withSessionInputClaim(freshClaim, () => {}), /stale/u);
  unregister();
  unregister();
  const fresh = tryClaimSessionInput(first);
  assert.ok(fresh);
  fresh.release();
});

test("guard failure releases admission and unregistering does not affect another session", () => {
  const first = randomUUID(), second = randomUUID();
  const off = registerSessionInputGuard(first, () => {
    assert.equal(tryClaimSessionInput(first), null, "a guard cannot claim around the admission invoking it");
    throw new Error("policy denied");
  });
  assert.throws(() => acquireSessionInput(first, "steer"), /policy denied/u);
  const claim = tryClaimSessionInput(first);
  assert.ok(claim, "a failed guard must not leave an admission lease behind");
  claim.release();
  const releaseOther = acquireSessionInput(second, "prompt");
  releaseOther();
  off();
  const release = acquireSessionInput(first, "prompt");
  release();
});

test("an asynchronous guard is rejected rather than silently treated as approval", () => {
  const id = randomUUID();
  const off = registerSessionInputGuard(id, async () => {});
  assert.throws(() => acquireSessionInput(id, "prompt"), /must run synchronously/u);
  off();
  const claim = tryClaimSessionInput(id);
  assert.ok(claim);
  claim.release();
});

test("MCP preparation retains user admission, preventing a concurrent background claim", async (t) => {
  const started = deferred(), prepare = deferred();
  const mcpHost = { prepareForPrompt() { started.resolve(); return prepare.promise; }, dispose() {} };
  const f = await fixture(t, { mcpHost });
  const user = f.wrapper.send({ type: "prompt", message: "user" });
  await started.promise;
  assert.equal(tryClaimSessionInput(f.wrapper.sessionId), null, "MCP awaits must remain inside input admission");
  prepare.resolve();
  await user;
  assert.deepEqual(f.calls, [["prompt", "user"]]);
  const claim = tryClaimSessionInput(f.wrapper.sessionId);
  assert.ok(claim);
  claim.release();
});

test("a failed MCP preparation releases admission and never sends the prompt", async (t) => {
  const mcpHost = { async prepareForPrompt() { throw new Error("MCP unavailable"); }, dispose() {} };
  const f = await fixture(t, { mcpHost });
  await assert.rejects(f.wrapper.send({ type: "prompt", message: "user" }), /MCP unavailable/u);
  assert.deepEqual(f.calls, []);
  const claim = tryClaimSessionInput(f.wrapper.sessionId);
  assert.ok(claim);
  claim.release();
});

test("a claim blocks all user input but admits its own Host async invocation", async (t) => {
  const f = await fixture(t);
  const claim = tryClaimSessionInput(f.wrapper.sessionId);
  assert.ok(claim);
  const commands = [
    { type: "prompt", message: "x" }, { type: "steer", message: "x" },
    { type: "follow_up", message: "x" }, { type: "compact" },
  ];
  for (const command of commands) await assert.rejects(f.wrapper.send(command), /reserved by a background task/u);
  assert.deepEqual(f.calls, []);
  for (const command of commands) await withSessionInputClaim(claim, async () => { await Promise.resolve(); return f.wrapper.send(command); });
  assert.deepEqual(f.calls.map(([type]) => type), commands.map(({ type }) => type));
  claim.release();
  await f.wrapper.send({ type: "steer", message: "after" });
  assert.deepEqual(f.calls.at(-1), ["steer", "after"]);
});

test("a persisted receipt can release its claim while prompt preflight is still pending", async (t) => {
  const f = await fixture(t);
  const entered = deferred(), modelRun = deferred(), later = deferred();
  let preflight;
  f.inner.prompt = (message, options) => { f.calls.push(["prompt", message]); preflight = options.preflightResult; entered.resolve(); return modelRun.promise; };
  const claim = tryClaimSessionInput(f.wrapper.sessionId);
  assert.ok(claim);
  const stale = withSessionInputClaim(claim, async () => { await later.promise; return f.wrapper.send({ type: "steer", message: "stale" }); });
  const submitted = withSessionInputClaim(claim, () => f.wrapper.send({ type: "prompt", message: "background" }));
  await entered.promise;
  const release = claim.releaseWhenIdle();
  assert.equal(claim.releaseWhenIdle(), release, "duplicate release must share one completion");
  await assert.rejects(f.wrapper.send({ type: "steer", message: "too early" }), /reserved by a background task/u);
  later.resolve();
  await assert.rejects(stale, /claim is no longer active/u);
  preflight("started");
  await submitted;
  await release;
  await f.wrapper.send({ type: "steer", message: "after receipt" });
  assert.deepEqual(f.calls, [["prompt", "background"], ["steer", "after receipt"]]);
  modelRun.resolve();
});

test("a receipt after preflight releases immediately and repeated releases are safe", async (t) => {
  const f = await fixture(t);
  const claim = tryClaimSessionInput(f.wrapper.sessionId);
  await withSessionInputClaim(claim, () => f.wrapper.send({ type: "prompt", message: "background" }));
  await claim.releaseWhenIdle();
  await claim.releaseWhenIdle();
  claim.release();
  await f.wrapper.send({ type: "follow_up", message: "user follow-up" });
  assert.deepEqual(f.calls, [["prompt", "background"], ["follow_up", "user follow-up"]]);
});

test("compaction replay cannot borrow a background context and resumes after release", async (t) => {
  const f = await fixture(t);
  f.inner.isCompacting = true;
  f.inner.prompt = () => Promise.reject(new Error("Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry."));
  assert.deepEqual(await f.wrapper.send({ type: "prompt", message: "parked" }), { queued: true });
  const claim = tryClaimSessionInput(f.wrapper.sessionId);
  assert.ok(claim);
  f.inner.prompt = (message, options) => { f.calls.push(["prompt", message]); options?.preflightResult?.("started"); return Promise.resolve(); };
  f.inner.isCompacting = false;
  withSessionInputClaim(claim, () => f.inner.emit({ type: "compaction_end" }));
  await tick();
  assert.deepEqual(f.calls, []);
  assert.ok(f.events.some((event) => event.type === "prompt_error" && /reserved by a background task/u.test(event.errorMessage)));
  f.inner.emit({ type: "compaction_end" });
  await tick();
  assert.equal(f.events.filter((event) => event.type === "prompt_error").length, 1, "blocked replay must not accumulate retries or listeners");
  assert.deepEqual((await f.wrapper.send({ type: "get_state" })).queuedMessages.steering, ["parked"]);
  claim.release();
  await tick();
  assert.deepEqual(f.calls, [["prompt", "parked"]]);
  assert.deepEqual((await f.wrapper.send({ type: "get_state" })).queuedMessages.steering, []);
});

test("recalling a fenced compaction replay removes its retry listener", async (t) => {
  const f = await fixture(t);
  f.inner.isCompacting = true;
  f.inner.prompt = () => Promise.reject(new Error("Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry."));
  await f.wrapper.send({ type: "prompt", message: "take back" });
  const claim = tryClaimSessionInput(f.wrapper.sessionId);
  f.inner.isCompacting = false;
  f.inner.emit({ type: "compaction_end" });
  await tick();
  assert.deepEqual(await f.wrapper.send({ type: "clear_queue" }), { steering: ["take back"], followUp: [] });
  claim.release();
  await tick();
  assert.deepEqual(f.calls, []);
});

test("removing a guard resumes an input parked during compaction", async (t) => {
  const f = await fixture(t);
  f.inner.isCompacting = true;
  f.inner.prompt = () => Promise.reject(new Error("Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry."));
  await f.wrapper.send({ type: "prompt", message: "resume" });
  const off = registerSessionInputGuard(f.wrapper.sessionId, () => { throw new Error("policy is busy"); });
  f.inner.prompt = (message, options) => { f.calls.push(["prompt", message]); options?.preflightResult?.("started"); return Promise.resolve(); };
  f.inner.isCompacting = false;
  f.inner.emit({ type: "compaction_end" });
  await tick();
  assert.deepEqual(f.calls, []);
  off();
  await tick();
  assert.deepEqual(f.calls, [["prompt", "resume"]]);
});
