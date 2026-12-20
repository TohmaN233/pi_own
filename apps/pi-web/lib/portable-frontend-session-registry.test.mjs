import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createJiti } from "jiti";

const { holdPortableFrontendLaunch, openPortableFrontendSession, releasePortableFrontendSession, releasePortableFrontendOwner } =
  await createJiti(import.meta.url, { tsconfigPaths: true }).import("./portable-frontend-session-registry.ts");
const identity = () => ({ sessionId: randomUUID(), snapshotId: "snapshot-a", runtimeId: "fixture", requestId: randomUUID() });
const token = "a".repeat(43);
const value = (release) => ({ token, origin: "http://127.0.0.2:39001", url: "http://127.0.0.2:39001/index.html", release });

test("release arriving before registration prevents the later launch", async () => {
  const id = identity();
  await releasePortableFrontendSession(id);
  await assert.rejects(openPortableFrontendSession(id, async () => { throw new Error("must not start"); }), /cancelled/u);
  await releasePortableFrontendSession(id);
  await releasePortableFrontendOwner(id.sessionId);
});

test("a cold launch pins its cancellation until it settles and releases registry space later", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const id = identity();
  const done = holdPortableFrontendLaunch(id);
  await releasePortableFrontendSession(id);
  t.mock.timers.tick(60_000);
  await assert.rejects(openPortableFrontendSession(id, async () => value(async () => {})), /cancelled/u);
  done();
  t.mock.timers.tick(60_000);
  assert.equal((await openPortableFrontendSession(id, async () => value(async () => {}))).token, token);
  await releasePortableFrontendOwner(id.sessionId);
});

test("a cancelled in-flight launch releases its late lease exactly once", async () => {
  const id = identity();
  let resolveStart, releases = 0;
  const start = new Promise((resolve) => { resolveStart = resolve; });
  const opened = openPortableFrontendSession(id, () => start);
  const closed = releasePortableFrontendSession(id);
  resolveStart(value(async () => { releases += 1; }));
  await assert.rejects(opened, /cancelled/u);
  await closed;
  await releasePortableFrontendSession(id);
  assert.equal(releases, 1);
  await releasePortableFrontendOwner(id.sessionId);
});

test("failed release stays retryable and a different token cannot close a ready launch", async () => {
  const id = identity();
  let attempts = 0;
  await openPortableFrontendSession(id, async () => value(async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("release receipt pending");
  }));
  await assert.rejects(releasePortableFrontendSession(id, "b".repeat(43)), /does not match/u);
  await assert.rejects(releasePortableFrontendSession(id, token), /receipt pending/u);
  await assert.rejects(openPortableFrontendSession(id, async () => value(async () => {})), /cancelled/u);
  await releasePortableFrontendSession(id, token);
  assert.equal(attempts, 2);
  await releasePortableFrontendOwner(id.sessionId);
});

test("a wrong token arriving during launch cannot cancel the matching request", async () => {
  const id = identity();
  let resolveStart, releases = 0;
  const start = new Promise((resolve) => { resolveStart = resolve; });
  const opened = openPortableFrontendSession(id, () => start);
  const wrong = releasePortableFrontendSession(id, "b".repeat(43));
  resolveStart(value(async () => { releases += 1; }));
  assert.equal((await opened).token, token);
  await assert.rejects(wrong, /does not match/u);
  assert.equal(releases, 0);
  await releasePortableFrontendSession(id, token);
  await releasePortableFrontendOwner(id.sessionId);
});

test("a repeated request identity cannot change its Host launch binding", async () => {
  const id = identity();
  await openPortableFrontendSession(id, async () => value(async () => {}), "first-package-and-origin");
  await assert.rejects(openPortableFrontendSession(id, async () => value(async () => {}), "another-package-or-origin"), /different binding/u);
  await releasePortableFrontendSession(id, token);
  await releasePortableFrontendOwner(id.sessionId);
});
