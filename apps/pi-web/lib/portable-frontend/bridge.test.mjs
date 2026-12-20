import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MessageChannel, MessagePort } from "node:worker_threads";
import { Script } from "node:vm";
import test from "node:test";
import ts from "typescript";

const source = ts.transpileModule(readFileSync(new URL("./bridge.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const binding = { channel: "pi-own-mode-pack", sessionId: "session-1", snapshotId: "snapshot-1", nonce: "nonce-1" };
const origin = "https://pi.local";

async function harness(t) {
  const posts = [];
  const timers = new Map();
  const window = new EventTarget();
  window.location = { href: `${origin}/frontend?sessionId=session-1&snapshotId=snapshot-1&nonce=nonce-1&parentOrigin=${encodeURIComponent(origin)}`, search: `?sessionId=session-1&snapshotId=snapshot-1&nonce=nonce-1&parentOrigin=${encodeURIComponent(origin)}` };
  window.fetch = () => { throw new Error("Unexpected native fetch"); };
  window.parent = { postMessage(data, target) {
    assert.equal(target, origin);
    posts.push(data);
    if (data.type === "ready") queueMicrotask(() => deliver({ type: "storage-init", local: [], session: [] }));
  } };
  function deliver(data, overrides = {}) {
    const event = new Event("message");
    Object.assign(event, { origin, source: window.parent, data: { ...binding, ...data }, ...overrides });
    window.dispatchEvent(event);
  }
  const exports = {};
  new Script(source, { filename: "bridge.ts" }).runInNewContext({
    exports, require: () => ({ portableFrontendApiUrl: (value) => value }), window, document: new EventTarget(),
    URL, URLSearchParams, Request, Response, ReadableStream, ArrayBuffer, Uint8Array, DOMException, MessagePort, Event, MessageEvent, crypto,
    setTimeout(callback, delay) { const timer = setTimeout(callback, delay); timers.set(timer, { callback, delay }); return timer; },
    clearTimeout(timer) { clearTimeout(timer); timers.delete(timer); },
  });
  t.after(() => {
    window.dispatchEvent(new Event("pagehide"));
    for (const timer of timers.keys()) clearTimeout(timer);
  });
  await exports.installPortableFrontendBridge();
  return { window, posts, deliver, timers, async request(init) {
    const pending = window.fetch(`${origin}/api/game/events`, init);
    await new Promise((done) => setImmediate(done));
    const request = posts.findLast((entry) => entry.type === "api-request");
    assert.ok(request);
    return { pending, request };
  }, respond(request, data = {}) {
    const channel = new MessageChannel();
    t.after(() => { channel.port1.close(); channel.port2.close(); });
    deliver({ type: "api-response", requestId: request.requestId, status: 200, headers: [["content-type", "text/event-stream"]], port: channel.port2, ...data });
    return channel.port1;
  } };
}

test("fetch exposes headers and an SSE event before EOF, with demand-driven bounded chunks", async (t) => {
  const h = await harness(t);
  const { pending, request } = await h.request();
  const port = h.respond(request);
  let pulls = 0;
  port.onmessage = (event) => {
    assert.equal(event.data.type, "pull");
    pulls++;
    const body = new Uint8Array(65536).fill(pulls).buffer;
    port.postMessage({ type: "chunk", body }, [body]);
  };
  const response = await pending;
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  assert.equal(h.timers.size, 0, "a live body must have no header timeout");
  while (pulls < 1) await new Promise((done) => setImmediate(done));
  assert.equal(pulls, 1, "unread responses receive a byte-bounded prefix");
  const reader = response.body.getReader();
  assert.equal((await reader.read()).value[0], 1);
  while (pulls < 2) await new Promise((done) => setImmediate(done));
  assert.equal(pulls, 2, "the byte queue stops prefetch when full");
  port.onmessage = () => port.postMessage({ type: "end" });
  assert.equal((await reader.read()).value[0], 2);
  assert.equal((await reader.read()).done, true);
  assert.equal(h.posts.filter((entry) => entry.type === "api-abort").length, 0);
});

test("fetch forwards PUT/PATCH/DELETE bodies and preserves null, binary and error responses", async (t) => {
  const h = await harness(t);
  for (const method of ["PUT", "PATCH", "DELETE"]) {
    const { pending, request } = await h.request({ method, body: "payload" });
    assert.equal(request.method, method);
    assert.equal(new TextDecoder().decode(request.body), "payload");
    h.deliver({ type: "api-response", requestId: request.requestId, status: 204, headers: [], body: null });
    const response = await pending;
    assert.equal(response.status, 204);
    assert.equal(response.body, null);
  }
  const { pending, request } = await h.request();
  const port = h.respond(request, { status: 409, statusText: "Conflict", headers: [["content-type", "application/octet-stream"]] });
  let sent = false;
  port.onmessage = () => {
    if (sent) port.postMessage({ type: "end" });
    else { sent = true; const body = new Uint8Array([0, 255, 128]).buffer; port.postMessage({ type: "chunk", body }, [body]); }
  };
  const response = await pending;
  assert.equal(response.status, 409);
  assert.equal(response.statusText, "Conflict");
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new Uint8Array([0, 255, 128]));
});

test("abort remains connected after headers and interrupts a pending body read", async (t) => {
  const h = await harness(t);
  const controller = new AbortController();
  const { pending, request } = await h.request({ signal: controller.signal });
  h.respond(request);
  const reader = (await pending).body.getReader();
  const reading = reader.read();
  controller.abort();
  await assert.rejects(reading, { name: "AbortError" });
  assert.ok(h.posts.some((entry) => entry.type === "api-abort" && entry.requestId === request.requestId));
  assert.equal(h.timers.size, 0);
});

test("reader cancellation and page detach both release the host request", async (t) => {
  const h = await harness(t);
  const first = await h.request();
  h.respond(first.request);
  await (await first.pending).body.cancel();
  const second = await h.request();
  h.respond(second.request);
  const reading = (await second.pending).body.getReader().read();
  h.window.dispatchEvent(new Event("pagehide"));
  await assert.rejects(reading, { name: "AbortError" });
  assert.deepEqual(h.posts.filter((entry) => entry.type === "api-abort").map((entry) => entry.requestId), [first.request.requestId, second.request.requestId]);
});

test("upstream and malformed stream errors reach the body reader", async (t) => {
  const h = await harness(t);
  for (const message of [{ type: "error", error: "upstream disconnected" }, { type: "chunk", body: new ArrayBuffer(65537) }]) {
    const { pending, request } = await h.request();
    const port = h.respond(request);
    port.onmessage = () => port.postMessage(message);
    await assert.rejects((await pending).body.getReader().read(), /upstream disconnected|invalid stream message/u);
  }
});

test("wrong origin/source/session/snapshot/nonce cannot supply fetch responses", async (t) => {
  const h = await harness(t);
  const { pending, request } = await h.request();
  const data = { type: "api-response", requestId: request.requestId, status: 204, headers: [], body: null };
  let settled = false;
  void pending.then(() => { settled = true; });
  h.deliver(data, { origin: "null" });
  h.deliver(data, { source: {} });
  for (const key of ["sessionId", "snapshotId", "nonce"]) h.deliver(data, { data: { ...binding, ...data, [key]: "other" } });
  await new Promise((done) => setImmediate(done));
  assert.equal(settled, false);
  h.deliver(data);
  assert.equal((await pending).status, 204);
});

test("pre-aborted and timed-out fetch requests reject and clean up", async (t) => {
  const h = await harness(t);
  await assert.rejects(h.window.fetch(`${origin}/api/game/events`, { signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.equal(h.posts.some((entry) => entry.type === "api-request"), false);
  const { pending } = await h.request();
  const timer = [...h.timers.values()].find((value) => value.delay === 120000);
  assert.ok(timer);
  timer.callback();
  await assert.rejects(pending, /timed out/u);
  assert.equal(h.timers.size, 0);
});
