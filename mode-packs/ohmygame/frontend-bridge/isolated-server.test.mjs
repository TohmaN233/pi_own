import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { startIsolatedGameFrontend } from "./isolated-server.mjs";

async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-own-isolated-test-"));
  t.after(async () => {
    const name = path.relative(os.tmpdir(), root);
    if (!name.startsWith("pi-own-isolated-test-") || name.includes(path.sep) || path.isAbsolute(name)) throw new Error("Unsafe isolated frontend test cleanup");
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(path.join(root, "assets"));
  const entries = {
    "index.html": '<script type="module" src="./assets/pi-own-game-isolation.js" data-upstream-entry="./assets/main.js"></script>',
    "assets/pi-own-game-isolation.js": "export {};",
    "assets/main.js": "export const version = 1;",
  };
  const assets = [];
  for (const [name, contents] of Object.entries(entries)) {
    const bytes = Buffer.from(contents);
    await writeFile(path.join(root, name), bytes);
    assets.push({ path: name, bytes: bytes.length, contentHash: `sha256:${createHash("sha256").update(bytes).digest("hex")}` });
  }
  const calls = [];
  const base = { frontendRoot: root, assets, port: 0, authorize: async () => true,
    dispatch: async (scope, request, route) => { calls.push({ scope, request, route }); return new Response("ok"); },
    logger: () => {}, ...options };
  const server = await startIsolatedGameFrontend(base);
  return { root, assets, server, calls, base };
}

const scope = { sessionId: "owner-1", snapshotId: "snapshot-1", packageContentHash: `sha256:${"a".repeat(64)}`, parentOrigin: "http://127.0.0.1:30141" };
const headers = (token, origin) => ({ "x-pi-own-game-context": token, ...(origin ? { origin } : {}), "sec-fetch-site": "same-origin" });

test("serves only hash-verified assets and same-origin, session-authorized API calls", async (t) => {
  const { server, root, calls } = await fixture(t);
  t.after(() => server.close());
  const session = await server.register(scope);
  assert.equal((await fetch(`${server.origin}/index.html`)).status, 403);
  const page = await fetch(session.url);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors http:\/\/127\.0\.0\.1:30141/u);
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.equal((await fetch(`${server.origin}/api/ohmygame/gateway/projects`)).status, 403);
  assert.equal((await fetch(`${server.origin}/api/ohmygame/gateway/projects`, { headers: headers(session.token, "http://127.0.0.3:4444") })).status, 403);
  assert.equal((await fetch(`${server.origin}/api/ohmygame/gateway/projects`, { method: "OPTIONS", headers: { origin: "http://127.0.0.3:4444" } })).status, 405);
  const result = await fetch(`${server.origin}/api/ohmygame/gateway/plugins/vendor%2Fname?x=1`, { headers: { ...headers(session.token, server.origin), cookie: "secret=do-not-forward", authorization: "private", "x-pi-own-mode-snapshot": "forged" } });
  assert.equal(await result.text(), "ok");
  assert.equal(calls[0].scope.sessionId, "owner-1");
  assert.equal(calls[0].route, "/plugins/vendor%2Fname?x=1");
  for (const name of ["cookie", "authorization", "x-pi-own-mode-snapshot", "x-pi-own-game-context"]) assert.equal(calls[0].request.headers.has(name), false);
  const original = await stat(path.join(root, "assets/main.js"));
  assert.equal((await fetch(`${server.origin}/assets/main.js`)).status, 200);
  await writeFile(path.join(root, "assets/main.js"), "export const version = 2;");
  await utimes(path.join(root, "assets/main.js"), original.atime, original.mtime);
  assert.equal((await fetch(`${server.origin}/assets/main.js`)).status, 500);
});

test("a fixed port is retained across restart and conflicts fail instead of changing storage origin", async (t) => {
  const { server, base } = await fixture(t);
  const oldOrigin = server.origin, port = server.port;
  await assert.rejects(startIsolatedGameFrontend({ ...base, port }), /EADDRINUSE/u);
  await server.close();
  const restarted = await startIsolatedGameFrontend({ ...base, port });
  assert.equal(restarted.origin, oldOrigin);
  await restarted.close();
});

test("revocation aborts active requests and cannot race asynchronous admission", async (t) => {
  let finishAdmission, admissionEntered;
  const entered = new Promise((resolve) => { admissionEntered = resolve; });
  let checks = 0, dispatched = 0;
  const { server } = await fixture(t, {
    authorize: async () => {
      if (++checks === 2) { admissionEntered(); await new Promise((resolve) => { finishAdmission = resolve; }); }
      return true;
    },
    dispatch: async () => { dispatched++; return new Response("should not run"); },
  });
  t.after(() => server.close());
  const session = await server.register(scope);
  const response = fetch(`${server.origin}/api/ohmygame/gateway/projects`, { headers: headers(session.token, server.origin) });
  await entered;
  const release = server.release(session.token);
  finishAdmission();
  await release;
  assert.equal((await response).status, 403);
  assert.equal(dispatched, 0);
});

test("a stuck authorization has bounded cleanup and retains a retryable fence", async (t) => {
  let finishAdmission, notify;
  const entered = new Promise((resolve) => { notify = resolve; });
  let checks = 0;
  const { server } = await fixture(t, { drainTimeoutMs: 30, authorize: async () => {
    if (++checks === 2) { notify(); await new Promise((resolve) => { finishAdmission = resolve; }); }
    return true;
  } });
  t.after(() => server.close());
  const session = await server.register(scope);
  const response = fetch(`${server.origin}/api/ohmygame/gateway/projects`, { headers: headers(session.token, server.origin) });
  await entered;
  await assert.rejects(server.release(session.token), /cleanup timed out/u);
  assert.equal(server.status().draining, 1);
  assert.match(server.status().errors[0].error, /fenced/u);
  await assert.rejects(server.register(scope), /still draining/u);
  finishAdmission();
  assert.equal((await response).status, 403);
  await server.release(session.token);
  assert.equal(server.status().sessions, 0);
});

test("allows distinct Host instances to use distinct pinned ports and rejects Host-origin aliasing", async (t) => {
  const { server, base } = await fixture(t);
  const second = await startIsolatedGameFrontend({ ...base, port: 0 });
  t.after(async () => { await server.close(); await second.close(); });
  assert.notEqual(second.origin, server.origin);
  await assert.rejects(server.register({ ...scope, parentOrigin: server.origin }), /distinct local Host origin/u);
  const one = await server.register(scope);
  const two = await second.register({ ...scope, sessionId: "owner-2", parentOrigin: "http://127.0.0.1:30142" });
  assert.notEqual(one.token, two.token);
  assert.equal((await fetch(`${second.origin}/api/ohmygame/gateway/projects`, { headers: headers(one.token, second.origin) })).status, 403);
});
