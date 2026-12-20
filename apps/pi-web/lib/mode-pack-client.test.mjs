import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { modePackDefinitionToDraft, validateIsolatedModeFrontendSession, startIsolatedModeFrontend, releaseIsolatedModeFrontend } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./mode-pack-client.ts");

test("imported immutable Mode Pack definitions become strict editable drafts", () => {
  const draft = modePackDefinitionToDraft({
    version: 1, modePackId: "custom.imported", revision: 1, title: "Imported", description: "d", category: "general", role: "general", runtimeMode: "general", provider: null, model: null, thinkingLevel: "medium", externalKnowledgePolicy: "allow", courseRequired: false, tools: ["read"], systemPrompt: "p", instructions: [], packageContentHash: "sha256:abc", contentHash: "sha256:definition", components: [{ type: "skill", id: "fixture", required: false, enabled: true, delivery: "native-skill", version: "v1", contentHash: "sha256:component" }],
  });
  assert.deepEqual(draft, {
    version: 1, modePackId: "custom.imported", revision: 1, title: "Imported", description: "d", category: "general", role: "general", runtimeMode: "general", provider: null, model: null, thinkingLevel: "medium", externalKnowledgePolicy: "allow", courseRequired: false, tools: ["read"], systemPrompt: "p", instructions: [], packageContentHash: "sha256:abc", components: [{ type: "skill", id: "fixture", required: false, enabled: true, delivery: "native-skill" }],
  });
  assert.equal(Object.hasOwn(draft, "contentHash"), false);
});

test("isolated frontend requires a separate loopback hostname and the exact session token", () => {
  const parent = "http://127.0.0.1:30141", origin = "http://127.0.0.2:34567", token = "A".repeat(43);
  const url = `${origin}/index.html?${new URLSearchParams({ context: token, parentOrigin: parent })}`;
  assert.deepEqual(validateIsolatedModeFrontendSession({ url, origin, token }, parent), { url, origin, token });
  for (const value of [
    { url, origin: "http://attacker.example", token },
    { url: url.replace("127.0.0.2", "127.0.0.1"), origin: "http://127.0.0.1:34567", token },
    { url: url.replace("127.0.0.2", "example.com"), origin: "http://example.com:34567", token },
    { url: url.replace("/index.html", "/other.html"), origin, token },
    { url: `${url}&context=${token}`, origin, token },
    { url: `${url}&extra=x`, origin, token },
    { url: `${url}#fragment`, origin, token },
    { url, origin, token: "wrong" },
  ]) assert.throws(() => validateIsolatedModeFrontendSession(value, parent), /隔离工作区/u);
  assert.throws(() => validateIsolatedModeFrontendSession({ url, origin, token }, "https://remote.example"), /隔离工作区/u);
});

test("isolated frontend creates and revokes a snapshot-bound request with a late-token tombstone", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (...args) => { calls.push(args); return new Response("{}", { status: 200, headers: { "content-type": "application/json" } }); });
  const binding = { sessionId: "session-1", snapshotId: "snapshot-1", runtimeId: "game", requestId: "11111111-1111-4111-8111-111111111111" };
  const token = "A".repeat(43), parentOrigin = "http://127.0.0.1:30141", packageContentHash = `sha256:${"a".repeat(64)}`;
  await startIsolatedModeFrontend({ ...binding, parentOrigin, packageContentHash });
  await releaseIsolatedModeFrontend(binding);
  await releaseIsolatedModeFrontend({ ...binding, token });
  assert.equal(calls[0][0], "/api/mode-packs/runtime/session-1/game/frontend-session?sessionId=session-1");
  assert.deepEqual(calls.map((entry) => entry[1].method), ["POST", "DELETE", "DELETE"]);
  for (const [, options] of calls) {
    assert.equal(options.headers["x-pi-own-mode-snapshot"], "snapshot-1");
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.redirect, "error");
  }
  assert.deepEqual(JSON.parse(calls[0][1].body), { requestId: binding.requestId, parentOrigin, packageContentHash });
  assert.deepEqual(JSON.parse(calls[1][1].body), { requestId: binding.requestId });
  assert.deepEqual(JSON.parse(calls[2][1].body), { requestId: binding.requestId, token });
  assert.equal(calls[1][1].keepalive, true);
});
