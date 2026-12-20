import assert from "node:assert/strict";
import { test } from "node:test";
import { createOwnedPlaytestService } from "./playtest-owner.mjs";

const first = { ownerSessionId: "owner-a", projectId: "project-1", conversationId: "conversation-1" };
const second = { ...first, ownerSessionId: "owner-b" };
const open = (url = "http://127.0.0.1:41111/play?ohmygame=1") => ({ operation: "open", target: { runtime: "web", url } });

function fixture(overrides = {}) {
  const calls = [];
  let identity = 0;
  const helpers = [];
  const service = createOwnedPlaytestService({
    authorizeScope: async () => true,
    currentPreviewUrl: async () => "http://127.0.0.1:41111/",
    saveRecording: async () => ({ assetId: "saved" }),
    startHelper: async (options) => {
      const helper = {
        options,
        async request(request) {
          calls.push(request);
          if (request.operation === "open") return { operation: "open", snapshot: { sessionId: `game-${++identity}` } };
          if (request.operation === "recordStop") return { operation: "recordStop", sessionId: request.sessionId, recording: { assetId: "library-1" } };
          return { operation: request.operation, sessionId: request.sessionId };
        },
        async setVisible(visible) { return { visible, activeSessions: 1 }; },
        async close() { calls.push({ operation: "helper-close" }); },
      };
      helpers.push(helper);
      return helper;
    },
    ...overrides,
  });
  return { service, calls, helpers };
}

test("binds sessions to the exact Host conversation and current preview", async () => {
  const { service, calls, helpers } = fixture();
  const a = service.bind(first), b = service.bind(second);
  await assert.rejects(a.request(open("http://127.0.0.1:9222/")), /not the active project's preview/u);
  await assert.rejects(a.request(open("https://127.0.0.1:41111/")), /loopback/u);
  assert.equal(helpers.length, 0);
  const result = await a.request(open());
  assert.equal(result.snapshot.sessionId, "game-1");
  await assert.rejects(b.request({ operation: "inspect", sessionId: "game-1" }), /does not belong/u);
  assert.equal(helpers.length, 1);
  await a.request({ operation: "inspect", sessionId: "game-1" });
  assert.deepEqual(calls.map((call) => call.operation), ["open", "inspect"]);
  await service.release(first);
  await service.release(second);
  assert.deepEqual(service.status(), []);
});

test("accepts the isolated game preview only for the exact current origin", async () => {
  const { service } = fixture({ currentPreviewUrl: async () => "http://127.0.0.3:41111/" });
  const game = service.bind(first);
  await assert.rejects(game.request(open("http://127.0.0.1:41111/")), /not the active project's preview/u);
  assert.equal((await game.request(open("http://127.0.0.3:41111/play"))).snapshot.sessionId, "game-1");
  await service.release(first);
});

test("revokes access before each request and keeps a draining owner until cleanup can be confirmed", async () => {
  let permitted = true;
  const { service, helpers } = fixture({ authorizeScope: async () => permitted });
  const driver = service.bind(first);
  await driver.request(open());
  permitted = false;
  await assert.rejects(driver.request({ operation: "inspect", sessionId: "game-1" }), /no longer active/u);
  await assert.rejects(service.release(first), /no longer active/u);
  assert.equal(service.status()[0].draining, true);
  await assert.rejects(driver.request(open()), /draining/u);
  permitted = true;
  await service.release(first);
  assert.equal(helpers.length, 1);
  assert.deepEqual(service.status(), []);
});

test("drain stops and saves a recording before closing its game and helper", async () => {
  const { service, calls } = fixture();
  const driver = service.bind(first);
  await driver.request(open());
  await driver.request({ operation: "recordStart", sessionId: "game-1" });
  await assert.rejects(driver.request({ operation: "close", sessionId: "game-1" }), /Stop and save/u);
  await service.release(first);
  assert.deepEqual(calls.map((call) => call.operation), ["open", "recordStart", "recordStop", "close", "helper-close"]);
});

test("a missing recording receipt stops drain and leaves its owner inspectable", async () => {
  const { service } = fixture({
    startHelper: async () => ({
      async request(request) {
        if (request.operation === "open") return { operation: "open", snapshot: { sessionId: "game-1" } };
        return { operation: request.operation };
      },
      async close() { throw new Error("must not close"); },
    }),
  });
  const driver = service.bind(first);
  await driver.request(open());
  await driver.request({ operation: "recordStart", sessionId: "game-1" });
  await assert.rejects(service.release(first), /saved to the Library/u);
  assert.match(service.status()[0].error, /saved to the Library/u);
  assert.equal(service.status()[0].sessions, 1);
});

test("drain cancels active work and waits for its cleanup before closing", async () => {
  const events = [];
  const { service } = fixture({
    startHelper: async () => ({
      request(request, signal) {
        if (request.operation !== "open") return Promise.resolve({ operation: request.operation });
        events.push("start");
        return new Promise((_resolve, reject) => signal.addEventListener("abort", () => {
          setTimeout(() => { events.push("cancelled"); reject(signal.reason); }, 10);
        }, { once: true }));
      },
      async close() { events.push("close"); },
    }),
  });
  const pending = service.bind(first).request(open());
  while (!events.length) await new Promise((resolve) => setImmediate(resolve));
  const cancellation = assert.rejects(pending, /closing/u);
  await service.release(first);
  await cancellation;
  assert.deepEqual(events, ["start", "cancelled", "close"]);
});

test("a failed Electron process fences the owner instead of starting a replacement", async () => {
  const { service, helpers } = fixture();
  const driver = service.bind(first);
  await driver.request(open());
  helpers[0].options.onFailure(new Error("process lost"));
  await assert.rejects(driver.request({ operation: "inspect", sessionId: "game-1" }), /fenced/u);
  await assert.rejects(service.release(first), /cleanup/u);
  assert.match(service.status()[0].error, /process lost/u);
  assert.equal(helpers.length, 1);
});

test("never starts a helper after a concurrent owner drain has finished", async () => {
  let releaseAuthorization;
  let helperCount = 0;
  const authorize = new Promise((resolve) => { releaseAuthorization = resolve; });
  let checks = 0;
  const { service } = fixture({
    authorizeScope: async () => { if (++checks === 1) await authorize; return true; },
    startHelper: async () => { helperCount++; throw new Error("must not start"); },
  });
  const pending = service.bind(first).request(open());
  await service.release(first);
  releaseAuthorization();
  await assert.rejects(pending, /draining/u);
  assert.equal(helperCount, 0);
});
