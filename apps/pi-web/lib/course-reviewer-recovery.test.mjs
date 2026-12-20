import test from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";

const { checkCourseReviewerBinding, watchCourseReviewerBinding } = await createJiti(import.meta.url).import("./course-reviewer-recovery.ts");

test("reviewer status uses a read-only, uncached request for the exact session", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ ready: true, providerId: "pi-reviewer" }) };
  });
  const controller = new AbortController();
  assert.equal(await checkCourseReviewerBinding("course session", controller.signal), true);
  assert.equal(calls[0].url, "/api/course-builder/workflows?sessionId=course+session&reviewerStatus=1");
  assert.equal(calls[0].options.headers["x-course-builder-teacher"], "1");
  assert.equal(calls[0].options.cache, "no-store");
  assert.equal(calls[0].options.signal, controller.signal);
  assert.equal(calls[0].options.method, undefined);
});

test("stale, failed, and malformed responses are distinct", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => ({ ok: true, json: async () => ({ ready: false, reason: "binding-stale" }) }));
  const signal = new AbortController().signal;
  assert.equal(await checkCourseReviewerBinding("s", signal), false);
  fetch.mock.mockImplementation(async () => ({ ok: false, status: 400, json: async () => ({ error: "settings unavailable" }) }));
  await assert.rejects(checkCourseReviewerBinding("s", signal), /settings unavailable/);
  fetch.mock.mockImplementation(async () => ({ ok: true, json: async () => ({ ready: true }) }));
  await assert.rejects(checkCourseReviewerBinding("s", signal), /Invalid Course reviewer status response/);
});

test("watch keeps the error until validation succeeds, reports failures, and stops on recovery", async () => {
  const calls = [], errors = []; let resolved = 0;
  let finish;
  const done = new Promise(resolve => { finish = resolve; });
  const stop = watchCourseReviewerBinding("live-session", {
    onResolved: () => { resolved++; finish(); },
    onError: error => errors.push(error.message),
  }, { intervalMs: 5, check: async (sessionId, signal) => {
    calls.push({ sessionId, signal });
    if (calls.length === 1) return false;
    if (calls.length === 2) throw new Error("settings unavailable");
    return true;
  } });
  try {
    await done;
    assert.equal(resolved, 1);
    assert.deepEqual(errors, ["settings unavailable"]);
    assert.equal(calls.length, 3);
    assert.ok(calls.every(call => call.sessionId === "live-session"));
  } finally { stop(); }
  assert.equal(calls[0].signal.aborted, true);
});

test("watch aborts an in-flight check without reporting a false recovery", async () => {
  let finish, signal, resolved = false, failed = false;
  const stop = watchCourseReviewerBinding("s", {
    onResolved: () => { resolved = true; }, onError: () => { failed = true; },
  }, { check: (_sessionId, inputSignal) => { signal = inputSignal; return new Promise(resolve => { finish = resolve; }); } });
  stop(); finish(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(signal.aborted, true);
  assert.equal(resolved, false);
  assert.equal(failed, false);
});

test("watch retries a confirmed binding if another workspace action is in progress", async () => {
  let callbacks = 0, finish;
  const done = new Promise(resolve => { finish = resolve; });
  const stop = watchCourseReviewerBinding("s", {
    onResolved: () => { callbacks++; if (callbacks === 1) return false; finish(); },
    onError: error => { throw error; },
  }, { intervalMs: 5, check: async () => true });
  try { await done; assert.equal(callbacks, 2); } finally { stop(); }
});

test("watch reports a recheck failure even when its error message is empty", async () => {
  let finish;
  const error = new Error("");
  const reported = new Promise(resolve => { finish = resolve; });
  const stop = watchCourseReviewerBinding("s", {
    onResolved: () => { throw new Error("unexpected recovery"); }, onError: finish,
  }, { check: async () => { throw error; } });
  try { assert.equal(await reported, error); } finally { stop(); }
});
