import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { modePackFrontendApiTarget } = await createJiti(import.meta.url).import("./mode-pack-frontend-api.ts");

test("package API requests bind to the active module and session", () => {
  const options = { sessionId: "session-1", runtimeId: "study-research", method: "POST" };
  assert.equal(modePackFrontendApiTarget({ ...options, url: "/api/study-research/research?plan=1" }), "/api/mode-packs/runtime/session-1/study-research/research?plan=1&sessionId=session-1");
  assert.equal(modePackFrontendApiTarget({ ...options, url: "/api/agent/session-1" }), "/api/agent/session-1");
  assert.throws(() => modePackFrontendApiTarget({ ...options, url: "/api/study-research?sessionId=session-2" }), /another session/u);
  assert.throws(() => modePackFrontendApiTarget({ ...options, url: "/api/agent/session-2" }), /not granted/u);
  assert.throws(() => modePackFrontendApiTarget({ ...options, url: "/api/projects" }), /not granted/u);
  assert.throws(() => modePackFrontendApiTarget({ ...options, url: "/api/cwd/browse" }), /not granted/u);
  assert.equal(modePackFrontendApiTarget({ ...options, method: "GET", projectCapabilities: ["host-api:cwd-browse@1"], url: "/api/cwd/browse?path=G%3A%5Ctmp" }), "/api/cwd/browse?path=G%3A%5Ctmp");
  assert.throws(() => modePackFrontendApiTarget({ ...options, projectCapabilities: ["host-api:cwd-browse@1"], url: "/api/cwd/browse" }), /not granted/u);
  assert.equal(modePackFrontendApiTarget({ ...options, method: "GET", projectCapabilities: ["host-api:pdf-preview@1"], url: "/api/pdf-content?file=%2Fapi%2Fstudy-research%2Fsource%3FsourceId%3Ds1" }), "/api/pdf-content?file=%2Fapi%2Fmode-packs%2Fruntime%2Fsession-1%2Fstudy-research%2Fsource%3FsourceId%3Ds1%26sessionId%3Dsession-1");
  assert.throws(() => modePackFrontendApiTarget({ ...options, method: "GET", projectCapabilities: ["host-api:pdf-preview@1"], url: "/api/pdf-content?file=%2Fapi%2Fcourse-builder%2Fexport" }), /outside the active package/u);
  assert.throws(() => modePackFrontendApiTarget({ ...options, url: "//evil.test/api/study-research" }), /local API/u);
});

test("PUT/PATCH/DELETE are confined to the active runtime without widening host methods", () => {
  for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
    const options = { sessionId: "session-1", runtimeId: "game", method };
    assert.equal(modePackFrontendApiTarget({ ...options, url: "/api/game/projects/p/canvas?revision=1" }), "/api/mode-packs/runtime/session-1/game/projects/p/canvas?revision=1&sessionId=session-1");
    for (const url of ["/api/other/projects", "/api/game?sessionId=session-1&sessionId=session-2", "/api/agent/session-2", "/api/mode-packs/runtime/session-2/game/projects"]) {
      assert.throws(() => modePackFrontendApiTarget({ ...options, url }));
    }
    if (method !== "GET" && method !== "POST") {
      for (const url of ["/api/agent/session-1", "/api/sessions/session-1", "/api/models", "/api/projects", "/api/cwd/browse", "/api/pdf-content"]) {
        assert.throws(() => modePackFrontendApiTarget({ ...options, projectCapabilities: ["host-api:cwd-browse@1", "host-api:pdf-preview@1"], url }), /not granted/u);
      }
    }
  }
  for (const method of ["HEAD", "OPTIONS", "CONNECT", "get"]) {
    assert.throws(() => modePackFrontendApiTarget({ sessionId: "session-1", runtimeId: "game", method, url: "/api/game/projects" }), /Unsupported/u);
  }
  for (const url of ["/api/game/gateway//x", "/api/game/gateway/../x", "/api/game/gateway/%2e%2e/x", "/api/game/gateway/%252e%252e/x", "/api/game/gateway/a%2f..%2fb", "/api/game/gateway/a%252fb"]) {
    assert.throws(() => modePackFrontendApiTarget({ sessionId: "session-1", runtimeId: "game", method: "GET", url }), /canonical/u);
  }
});

test("gateway business session IDs remain distinct from the Host session binding", () => {
  const options = { sessionId: "host-session", runtimeId: "game", method: "GET" };
  const target = new URL(modePackFrontendApiTarget({ ...options, url: "/api/game/gateway/plugins/thing?sessionId=plugin-a&sessionId=plugin-b" }), "http://localhost");
  assert.equal(target.pathname, "/api/mode-packs/runtime/host-session/game/gateway");
  const original = new URL(target.searchParams.get("__piOwnGatewayPath"), "http://upstream.invalid");
  assert.deepEqual(original.searchParams.getAll("sessionId"), ["plugin-a", "plugin-b"]);
  assert.deepEqual(target.searchParams.getAll("__piOwnHostSessionId"), ["host-session"]);
  const encoded = new URL(modePackFrontendApiTarget({ ...options, url: "/api/game/gateway/plugins/publisher%2Fname/skill-content?id=one" }), "http://localhost");
  assert.equal(encoded.searchParams.get("__piOwnGatewayPath"), "/plugins/publisher%2Fname/skill-content?id=one");
  assert.throws(() => modePackFrontendApiTarget({ ...options, url: "/api/game/gateway/thing?__piOwnHostSessionId=forged" }), /reserved Host/u);
  assert.throws(() => modePackFrontendApiTarget({ ...options, url: "/api/game/projects?sessionId=plugin-a" }), /another session/u);
});
