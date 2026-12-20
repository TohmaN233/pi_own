import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { canonicalGatewayPath, forwardOhMyGameRequest, gatewayHeaders } from "./gateway.mjs";

test("gateway rejects path ambiguity and removes only the Host session query", () => {
  for (const path of ["//other/health", "http://other/", "/../health", "/%2e%2e/health", "/%252e%252e/health", "/a%2f%2e", "/a%2f..", "/a%2f%2fb", "/a%2f", "/a%5cb", "/a\\b", "/a//b", "/a/", "/a#b", "/%xx", "/health?x=%xx"]) {
    assert.throws(() => canonicalGatewayPath(path), undefined, path);
  }
  assert.equal(canonicalGatewayPath("/projects?__piOwnHostSessionId=host&sessionId=plugin&path=a%2Fb&after=4", "host"), "/projects?sessionId=plugin&path=a%2Fb&after=4");
  assert.equal(canonicalGatewayPath("/health?sessionId=host", "host"), "/health");
  assert.equal(canonicalGatewayPath("/health?%73essionId=host&after=a%2Fb&sessionId=host", "host"), "/health?after=a%2Fb");
  assert.equal(canonicalGatewayPath("/health?__piOwnHostSessionId=host&sessionId=plugin&sessionId=second", "host"), "/health?sessionId=plugin&sessionId=second");
  assert.equal(canonicalGatewayPath("/health?sessionId=plugin"), "/health?sessionId=plugin");
  assert.throws(() => canonicalGatewayPath("/health?sessionId=other", "host"), /does not match/u);
  assert.throws(() => canonicalGatewayPath("/health?__piOwnHostSessionId=other", "host"), /does not match/u);
  assert.equal(canonicalGatewayPath("/health?x=a+b&x=a%20b"), "/health?x=a+b&x=a%20b");
  assert.equal(canonicalGatewayPath("/plugins/publisher%2Fname/icon"), "/plugins/publisher%2Fname/icon");
  assert.equal(canonicalGatewayPath("/providers/vendor/models/vendor%2Fmodel"), "/providers/vendor/models/vendor%2Fmodel");
  assert.equal(canonicalGatewayPath("/health?sessionId=plugin&__piOwnHostSessionId=business&__piOwnGatewayPath=value", "host", { queryIsOriginal: true }), "/health?sessionId=plugin&__piOwnHostSessionId=business&__piOwnGatewayPath=value");
});

test("gateway strips hop-by-hop nominated and private headers", () => {
  const headers = gatewayHeaders({ connection: "x-secret, keep-alive", "x-secret": "hidden", authorization: "Bearer host", cookie: "secret", "proxy-authorization": "hidden", "x-workspace-version": "7" });
  assert.deepEqual(Object.fromEntries(headers), { "x-workspace-version": "7" });
});

test("gateway forwards methods, queries, status and binary bytes without exposing authentication", async (t) => {
  let seen;
  const bytes = Buffer.from([0, 1, 255, 128, 27]);
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    seen = { method: request.method, path: request.url, headers: request.headers, body: Buffer.concat(chunks) };
    response.writeHead(418, { "content-type": "application/octet-stream", connection: "x-private", "x-private": "hidden", authorization: "Bearer private-daemon", "set-cookie": "private-cookie", "x-workspace-version": "8", "x-pi-own-ohmygame-admission": "private-admission", "x-pi-own-ohmygame-execution": "private-work", "x-pi-own-ohmygame-finalization": "private-final" });
    response.end(bytes);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await forwardOhMyGameRequest(new Request("http://host/api/ohmygame/gateway/files", { method: "PATCH", headers: { authorization: "Bearer host-secret", "content-type": "application/octet-stream", "x-pi-own-ohmygame-admission": "forged", "x-pi-own-ohmygame-execution": "forged", "x-pi-own-ohmygame-finalization": "forged" }, body: bytes }), "/files?__piOwnHostSessionId=host&sessionId=plugin&path=a%2Fb", { port: server.address().port, token: "private-daemon", hostSessionId: "host", admission: "signed-request", execution: "signed-work", finalization: "signed-final" });
  assert.equal(response.status, 418);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  assert.equal(seen.method, "PATCH");
  assert.equal(seen.path, "/files?sessionId=plugin&path=a%2Fb");
  assert.equal(seen.headers.authorization, "Bearer private-daemon");
  assert.equal(seen.headers["x-pi-own-ohmygame-admission"], "signed-request");
  assert.equal(seen.headers["x-pi-own-ohmygame-execution"], "signed-work");
  assert.equal(seen.headers["x-pi-own-ohmygame-finalization"], "signed-final");
  assert.deepEqual(seen.body, bytes);
  assert.equal(response.headers.get("authorization"), null);
  assert.equal(response.headers.get("x-private"), null);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("x-pi-own-ohmygame-admission"), null);
  assert.equal(response.headers.get("x-pi-own-ohmygame-execution"), null);
  assert.equal(response.headers.get("x-pi-own-ohmygame-finalization"), null);
  assert.equal(response.headers.get("x-workspace-version"), "8");
});

test("gateway cancellation closes streams and propagates transport errors", async (t) => {
  let closed;
  const wasClosed = new Promise((resolve) => { closed = resolve; });
  const server = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("data: ready\n\n");
    request.once("close", closed);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  const controller = new AbortController();
  const response = await forwardOhMyGameRequest(new Request("http://host/events", { signal: controller.signal }), "/events", { port: server.address().port, token: "test" });
  const reader = response.body.getReader();
  assert.equal((await reader.read()).done, false);
  controller.abort(new Error("cancelled by test"));
  await assert.rejects(reader.read(), /cancelled by test/u);
  await wasClosed;
  const broken = http.createServer((_request, response) => response.destroy()).listen(0, "127.0.0.1");
  await once(broken, "listening");
  t.after(() => new Promise((resolve) => broken.close(resolve)));
  await assert.rejects(forwardOhMyGameRequest(new Request("http://host/health"), "/health", { port: broken.address().port, token: "test" }), /socket hang up/u);
});
