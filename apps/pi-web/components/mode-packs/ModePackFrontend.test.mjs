import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { MessageChannel, MessagePort } from "node:worker_threads";
import test from "node:test";
import ts from "typescript";

function load(path, modules, globals = {}) {
  const exports = {};
  const code = ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  new Script(code, { filename: path }).runInNewContext({ exports, require: (name) => {
    assert.ok(name in modules, `Unexpected dependency ${name}`);
    return modules[name];
  }, Error, URL, URLSearchParams, Headers, Request, Response, ReadableStream, ArrayBuffer, Uint8Array, AbortController, DOMException, MessageChannel, MessagePort, Event, MessageEvent, crypto, setTimeout, clearTimeout, console, ...globals });
  return exports;
}
const api = load("../../lib/mode-pack-frontend-api.ts", {});
const bindings = load("../../lib/mode-pack-frontend-bridge.ts", {});
const requestId = "11111111-1111-4111-8111-111111111111";

function harness(t, fetch, globals = {}) {
  const posts = [];
  const events = new EventTarget();
  let receiver;
  const source = { postMessage(data) { posts.push(data); receiver?.(data); } };
  let effect;
  const jsx = (type, props) => ({ type, props });
  const { ModePackFrontend } = load("./ModePackFrontend.tsx", {
    react: {
      useRef: () => ({ current: { contentWindow: source } }),
      useMemo: (callback) => callback(),
      useState(initial) { return [typeof initial === "boolean" ? true : initial === null ? "https://pi.local" : initial, () => {}]; },
      useEffect(callback) { effect = callback; },
    },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "@/lib/session-configuration-events": { notifySessionConfiguration() { throw new Error("Unexpected session mutation"); } },
    "@/lib/mode-pack-frontend-api": api,
    "@/lib/mode-pack-frontend-bridge": bindings,
    "@/lib/mode-pack-client": {},
  }, { fetch, window: {}, addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events), ...globals });
  const selected = ModePackFrontend({ sessionId: "session-1", packageContentHash: "package-1", snapshotId: "snapshot-1", entry: "index.html", runtimeId: "game" });
  const view = selected.type(selected.props);
  const iframe = view.props.children[1].props.children[1];
  assert.equal(iframe.props.sandbox, "allow-scripts allow-forms allow-downloads");
  const nonce = new URL(iframe.props.src, "https://pi.local").searchParams.get("nonce");
  const binding = { channel: bindings.MODE_PACK_FRONTEND_CHANNEL, sessionId: "session-1", snapshotId: "snapshot-1", nonce };
  const cleanup = effect();
  t.after(cleanup);
  function send(data, overrides = {}) {
    const event = new Event("message");
    Object.assign(event, { origin: "null", source, data: { ...binding, ...data }, ...overrides });
    events.dispatchEvent(event);
  }
  return { posts, send, cleanup, binding, setReceiver(callback) { receiver = callback; }, request(data = {}, overrides) {
    send({ type: "api-request", requestId, method: "GET", url: "/api/game/events", headers: [], body: null, responseMode: "stream", ...data }, overrides);
  } };
}
async function waitFor(condition) {
  const end = Date.now() + 3000;
  while (!condition()) {
    assert.ok(Date.now() < end, "Bridge condition did not settle");
    await new Promise((done) => setImmediate(done));
  }
}
function messages(port, t) {
  const queue = [];
  port.onmessage = (event) => queue.push(event.data);
  t.after(() => port.close());
  return { queue, async pull() { port.postMessage({ type: "pull" }); await waitFor(() => queue.length); return queue.shift(); } };
}

async function bindFrame(t, host) {
  const window = new EventTarget();
  const origin = "https://pi.local";
  const search = new URLSearchParams({ ...host.binding, parentOrigin: origin }).toString();
  window.location = { search: `?${search}`, href: `${origin}/frontend?${search}` };
  window.fetch = () => { throw new Error("Unexpected native frame fetch"); };
  function deliver(data) {
    const event = new Event("message");
    Object.assign(event, { origin, source: window.parent, data });
    window.dispatchEvent(event);
  }
  window.parent = { postMessage(data) {
    if (data.type === "ready") queueMicrotask(() => deliver({ ...host.binding, type: "storage-init", local: [], session: [] }));
    else setImmediate(() => host.send(data));
  } };
  host.setReceiver((data) => setImmediate(() => deliver(data)));
  const bridge = load("../../lib/portable-frontend/bridge.ts", { "./routes": { portableFrontendApiUrl: (value) => value } }, { window, document: new EventTarget() });
  await bridge.installPortableFrontendBridge();
  t.after(() => window.dispatchEvent(new Event("pagehide")));
  return (init) => window.fetch(`${origin}/api/game/gateway/status`, init);
}

function controlledTimers() {
  let nextId = 0;
  const timers = new Map();
  return { timers, globals: {
    setTimeout(callback, delay) { const id = ++nextId; timers.set(id, { callback, delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
  }, advance() {
    for (const [id, timer] of [...timers]) { timers.delete(id); timer.callback(); }
  } };
}

test("real frame and Host release more than 32 unread short responses, including a full byte window", async (t) => {
  let calls = 0;
  const retained = [];
  const completions = [];
  const h = harness(t, async () => new Response(++calls % 2 ? "saved" : new Uint8Array(65536).fill(7)));
  const fetch = await bindFrame(t, h);
  for (let index = 0; index < 80; index++) {
    const response = await fetch();
    assert.equal(response.status, 200);
    assert.equal(response.ok, true);
    retained.push(response);
    // Completion is asynchronous to headers. Port closure proves both bridge
    // ends have observed EOF without requiring the caller to consume the body.
    const port = h.posts.at(-1).port;
    completions.push(new Promise((done) => port.on("close", done)));
  }
  await Promise.all(completions);
  assert.equal(calls, 80);
  assert.equal(await retained[0].text(), "saved");
  assert.equal((await retained[1].arrayBuffer()).byteLength, 65536);
});

test("unread large bodies expire observably and release frame and Host capacity", async (t) => {
  const clock = controlledTimers();
  const logs = [];
  let large = true;
  let cancelled = false;
  const h = harness(t, async () => large ? new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(3 * 65536)); }, cancel() { cancelled = true; } })) : new Response("saved"), {
    ...clock.globals, console: { error(...args) { logs.push(args); } },
  });
  const fetch = await bindFrame(t, h);
  const unread = await fetch();
  assert.equal(unread.ok, true);
  await waitFor(() => clock.timers.size === 1);
  assert.equal([...clock.timers.values()][0].delay, 120000);
  clock.advance();
  await waitFor(() => cancelled);
  await assert.rejects(unread.text(), /buffered data had no consumer demand/u);
  assert.ok(logs.some((entry) => entry[1]?.message?.includes("buffered data had no consumer demand")));
  large = false;
  for (let index = 0; index < 40; index++) {
    const response = await fetch();
    assert.equal(response.ok, true);
    await response.text();
  }
  assert.equal(clock.timers.size, 0);
});

test("a live SSE waiting for its next event has no abandonment timeout", async (t) => {
  const clock = controlledTimers();
  let upstream;
  let cancelled = false;
  const h = harness(t, async () => new Response(new ReadableStream({ start(controller) { upstream = controller; }, cancel() { cancelled = true; } }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } }), clock.globals);
  const fetch = await bindFrame(t, h);
  const controller = new AbortController();
  const response = await fetch({ signal: controller.signal });
  const reader = response.body.getReader();
  upstream.enqueue(new TextEncoder().encode("data: first\n\n"));
  assert.equal(new TextDecoder().decode((await reader.read()).value), "data: first\n\n");
  await new Promise((done) => setImmediate(done));
  assert.equal(clock.timers.size, 0);
  clock.advance();
  upstream.enqueue(new TextEncoder().encode("data: later\n\n"));
  assert.equal(new TextDecoder().decode((await reader.read()).value), "data: later\n\n");
  const reading = reader.read();
  controller.abort();
  await assert.rejects(reading, { name: "AbortError" });
  await waitFor(() => cancelled);
  assert.equal(clock.timers.size, 0);
});

test("actual Host effect routes all package methods and overrides the snapshot header", async (t) => {
  const calls = [];
  const h = harness(t, async (...args) => { calls.push(args); return new Response(null, { status: 204 }); });
  for (const [index, method] of ["GET", "POST", "PUT", "PATCH", "DELETE"].entries()) {
    h.request({ requestId: `11111111-1111-4111-8111-${String(index).padStart(12, "0")}`, method, headers: [["x-pi-own-mode-snapshot", "forged"], ["authorization", "forbidden"], ["x-workspace-version", "7"]] });
  }
  await waitFor(() => h.posts.length === 5);
  assert.equal(calls.length, 5);
  for (const [target, options] of calls) {
    assert.equal(target, "/api/mode-packs/runtime/session-1/game/events?sessionId=session-1");
    assert.equal(options.headers.get("x-pi-own-mode-snapshot"), "snapshot-1");
    assert.equal(options.headers.get("authorization"), null);
    assert.equal(options.headers.get("x-workspace-version"), "7");
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.redirect, "error");
  }
  assert.ok(h.posts.every((data) => data.status === 204 && data.body === null));
});

test("Host sends the first SSE event before EOF and reads only under bounded consumer demand", async (t) => {
  let upstream;
  let reads = 0;
  let cancelled = false;
  const response = new Response(new ReadableStream({ start(controller) { upstream = controller; }, pull() { reads++; }, cancel() { cancelled = true; } }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } });
  const h = harness(t, async () => response);
  h.request();
  await waitFor(() => h.posts.length);
  assert.equal(reads, 0);
  const stream = messages(h.posts[0].port, t);
  upstream.enqueue(new TextEncoder().encode("data: first\n\n"));
  assert.equal(new TextDecoder().decode((await stream.pull()).body), "data: first\n\n");
  const large = new Uint8Array(3 * 65536 + 11).fill(8);
  upstream.enqueue(large);
  for (const size of [65536, 65536, 65536, 11]) assert.equal((await stream.pull()).body.byteLength, size);
  await new Promise((done) => setImmediate(done));
  assert.equal(stream.queue.length, 0);
  assert.equal(reads, 2, "one EOF lookahead per exhausted source block");
  h.send({ type: "api-abort", requestId });
  await waitFor(() => cancelled);
});

test("Host propagates upstream errors and closes detached streams", async (t) => {
  let upstream;
  let cancelled = 0;
  const h = harness(t, async () => new Response(new ReadableStream({ start(controller) { upstream = controller; }, cancel() { cancelled++; } }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } }));
  h.request();
  await waitFor(() => h.posts.length);
  const first = messages(h.posts[0].port, t);
  upstream.error(new Error("upstream lost"));
  assert.deepEqual(await first.pull(), { type: "error", error: "upstream lost", name: "Error" });
  h.request();
  await waitFor(() => h.posts.length === 2);
  const second = messages(h.posts[1].port, t);
  h.posts[1].port.postMessage({ type: "pull" });
  h.cleanup();
  await waitFor(() => cancelled === 1);
  await waitFor(() => second.queue.length);
  assert.equal(second.queue[0].name, "AbortError");
});

test("Host rejects wrong source/origin/binding and mutation access to other Host routes", async (t) => {
  let calls = 0;
  const h = harness(t, async () => { calls++; return new Response(null); });
  h.request({}, { origin: "https://evil.local" });
  h.request({}, { source: {} });
  for (const key of ["sessionId", "snapshotId", "nonce"]) h.request({}, { data: { ...h.binding, type: "api-request", [key]: "wrong" } });
  assert.equal(calls, 0);
  assert.equal(h.posts.length, 0);
  for (const [index, url] of ["/api/agent/session-1", "/api/sessions/session-1", "/api/other/events", "/api/projects"].entries()) h.request({ requestId: `11111111-1111-4111-8111-${String(index).padStart(12, "0")}`, method: "DELETE", url });
  await waitFor(() => h.posts.length === 4);
  assert.equal(calls, 0);
  assert.ok(h.posts.every((data) => /not granted/u.test(data.error)));
});

test("Host bounds concurrent streams and rejects an oversized declared response", async (t) => {
  let cancelled = 0;
  const h = harness(t, async () => new Response(new ReadableStream({ cancel() { cancelled++; } }, { highWaterMark: 0 })));
  for (let index = 0; index < 33; index++) h.request({ requestId: `11111111-1111-4111-8111-${String(index).padStart(12, "0")}` });
  await waitFor(() => h.posts.length === 33);
  assert.equal(h.posts.filter((data) => data.port).length, 32);
  assert.match(h.posts.find((data) => data.error).error, /concurrent/u);
  for (const data of h.posts) if (data.port) t.after(() => data.port.close());
  h.cleanup();
  await waitFor(() => cancelled === 32);
  const limit = harness(t, async () => new Response(new ReadableStream({ cancel() { cancelled++; } }), { headers: { "content-length": String(128 * 1024 * 1024 + 1) } }));
  limit.request();
  await waitFor(() => limit.posts.length);
  assert.match(limit.posts[0].error, /128 MiB/u);
  await waitFor(() => cancelled === 33);
});

test("historical frontends retain finite ArrayBuffer responses, null statuses and abort", async (t) => {
  let upstream;
  let cancelled = false;
  let empty = false;
  const h = harness(t, async () => empty ? new Response(null, { status: 204 }) : new Response(new ReadableStream({ start(controller) { upstream = controller; }, cancel() { cancelled = true; } })));
  h.request({ responseMode: undefined });
  await new Promise((done) => setImmediate(done));
  assert.equal(h.posts.length, 0);
  upstream.enqueue(new Uint8Array([0, 255, 128]));
  upstream.close();
  await waitFor(() => h.posts.length);
  assert.deepEqual(new Uint8Array(h.posts[0].body), new Uint8Array([0, 255, 128]));
  assert.equal(h.posts[0].port, undefined);
  empty = true;
  h.request({ responseMode: undefined });
  await waitFor(() => h.posts.length === 2);
  assert.equal(h.posts[1].status, 204);
  assert.ok(h.posts[1].body instanceof ArrayBuffer);
  assert.equal(h.posts[1].body.byteLength, 0);
  empty = false;
  h.request({ responseMode: undefined });
  await new Promise((done) => setImmediate(done));
  h.send({ type: "api-abort", requestId });
  await waitFor(() => cancelled);
  h.request({ responseMode: "untrusted" });
  await waitFor(() => h.posts.length >= 3);
  assert.match(h.posts.at(-1).error, /response mode/u);
});

test("SSE can exceed the finite response quota while retaining only demand-driven chunks", async (t) => {
  const chunk = new Uint8Array(65536);
  for (const contentType of ["text/event-stream", "application/octet-stream"]) {
    const h = harness(t, async () => new Response(new ReadableStream({ pull(controller) { controller.enqueue(chunk); } }, { highWaterMark: 0 }), { headers: { "content-type": contentType } }));
    h.request();
    await waitFor(() => h.posts.length);
    const stream = messages(h.posts[0].port, t);
    for (let index = 0; index < 2048; index++) assert.equal((await stream.pull()).body.byteLength, 65536);
    const beyondQuota = await stream.pull();
    if (contentType === "text/event-stream") assert.equal(beyondQuota.body.byteLength, 65536);
    else assert.match(beyondQuota.error, /128 MiB/u);
    h.cleanup();
  }
});
