import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Script } from "node:vm";
import { createJiti } from "jiti";
import ts from "typescript";

const jiti = createJiti(import.meta.url);
const admission = await jiti.import("./startup-route-admission.ts");
const compatibility = await jiti.import("./ohmygame-runtime-compatibility.ts");
function load(relativePath, dependencies) {
  const path = new URL(relativePath, import.meta.url);
  const source = ts.transpileModule(readFileSync(path, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const routeModule = { exports: {} };
  new Script(source, { filename: path.pathname }).runInNewContext({
    module: routeModule, exports: routeModule.exports, Request, Response, URL, Buffer, console,
    require(name) {
      if (name === "@/lib/ohmygame-runtime-compatibility") return compatibility;
      if (!(name in dependencies)) throw new Error(`Unexpected dependency ${name} in ${relativePath}`);
      return dependencies[name];
    },
  });
  return routeModule.exports;
}

function courseHarness() {
  const calls = [];
  const wrapper = { isAlive: () => true, isRunning: () => false };
  const snapshot = { resourceSnapshotId: "snapshot-a", profileId: "course-builder", packageContentHash: "package-a" };
  const rpc = {
    getRpcSession: () => wrapper,
    getGenericModePackStatus: async () => ({ runtime: { live: true, verified: true, busy: false, cwd: "fixture-workspace", binding: { snapshot } } }),
  };
  const service = {
    assertCourseBuilderSession() {},
    courseBuilderState: (sessionId) => ({ sessionId }),
    courseBuilderCommand: async (sessionId, command, assertCurrent) => { await assertCurrent(); calls.push({ sessionId, command }); return { sessionId }; },
    getCourseBuilderHost: () => ({ setAgentAssignmentScope() {}, cleanupStoredCourseAssets(sessionId) { calls.push({ sessionId, cleanup: true }); return {}; } }),
  };
  const request = load("./course-builder-request.ts", {
    "./rpc-manager": rpc,
    "./course-builder-service": service,
    "./session-reader": { resolveSessionPath: async () => "fixture-session" },
    "./course-builder-mode": { isCourseBuilderSnapshot: () => true },
    "./startup-route-admission": admission,
  });
  const domain = load("../app/api/course-builder/route.ts", {
    "@/lib/startup-route-admission": admission,
    "@/lib/request-security": { isApiRequestAllowed: () => true },
    "@/lib/rpc-manager": rpc,
    "@/lib/course-builder-service": service,
    "@/lib/course-builder-request": request,
    "@/lib/course-builder-revisions": {},
    "@/lib/course-builder-lesson-tasks": {},
    "@/lib/course-workflow-tasks": {},
    "@/lib/course-workflow-quality-selection": {},
    "@/lib/course-builder-assignment-assets": {},
  });
  const sessionDomain = load("../app/api/course-builder/session/route.ts", {
    "@/lib/startup-route-admission": admission,
    "@/lib/file-access": { allowFileRoot() {} },
    "node:crypto": { randomUUID: () => "fixture-id" },
    "@/lib/course-builder-service": service,
    "@/lib/course-builder-request": request,
    "@/lib/rpc-manager": rpc,
    "@/lib/request-security": { isApiRequestAllowed: () => true },
    "@/lib/session-reader": { invalidateSessionListCache() {} },
    "@/lib/course-builder-pack": { COURSE_BUILDER_DRAFT: { revision: 1 } },
    "@/lib/course-builder-mode": { isCourseBuilderSnapshot: () => true },
  });
  const archive = { moduleId: "course-builder", packageContentHash: "package-a", runtimeAssets: [{ kind: "harness", id: "course-builder" }] };
  const dispatcher = load("../app/api/mode-packs/runtime/[sessionId]/[...path]/route.ts", {
    "@/lib/startup-route-admission": admission,
    "@/lib/rpc-manager": { getLiveModePackSnapshot: (sessionId) => sessionId === "session-a" ? snapshot : null },
    "@/lib/portable-mode-pack-registry": { activePortableModePackageManifestForSnapshot: () => archive },
    "@/lib/portable-mode-runtime-loader": { loadPortableModeRuntime: async () => ({ routes: { "": domain, session: sessionDomain } }) },
    "@/lib/request-security": { isApiRequestAllowed: () => true },
    "@/lib/portable-frontend-session-registry": { releasePortableFrontendSession: async () => {} },
  });
  return {
    calls,
    request,
    async post(body, suffix = "") {
      const url = `http://localhost/api/mode-packs/runtime/session-a/course-builder${suffix ? `/${suffix}` : ""}?sessionId=session-a`;
      return dispatcher.POST(new Request(url, { method: "POST", headers: { "content-type": "application/json", "x-course-builder-teacher": "1", "x-pi-own-mode-snapshot": "snapshot-a" }, body: JSON.stringify(body) }), { params: Promise.resolve({ sessionId: "session-a", path: ["course-builder", ...(suffix ? [suffix] : [])] }) });
    },
  };
}

test("the real portable dispatcher and Course Builder guard bind JSON actions to the active session", async () => {
  const h = courseHarness();
  const same = await h.post({ action: "command", sessionId: "session-a", command: { action: "state" } });
  const sameBody = await same.json();
  assert.equal(same.status, 200, JSON.stringify(sameBody));
  assert.equal(sameBody.result.sessionId, "session-a");
  const other = await h.post({ action: "command", sessionId: "session-b", command: { action: "state" } });
  assert.equal(other.status, 400);
  assert.match((await other.json()).error, /another session/);
  const cleanup = await h.post({ action: "cleanup_materials", sessionId: "session-b", dryRun: true });
  assert.equal(cleanup.status, 400);
  assert.deepEqual(h.calls.map((call) => call.sessionId), ["session-a"]);
  const activation = await h.post({ sourceSessionId: "session-b" }, "session");
  assert.equal(activation.status, 400);
  assert.match((await activation.json()).error, /another session/);
  assert.equal((await h.post({ sourceSessionId: "session-a" }, "session")).status, 200);
});

test("acting-session binding survives async work, while explicitly named transfer targets remain separate", async () => {
  const study = load("./study-api-request.ts", { "./request-security": {}, "./startup-route-admission": admission });
  await admission.withPortableStartupRoute("study-research", async () => {
    await Promise.resolve();
    assert.equal(study.studyText("session-a", "sessionId"), "session-a");
    assert.throws(() => study.studyText("session-b", "sessionId"), /another session/);
    assert.equal(study.studyText("course-b", "courseSessionId"), "course-b");
  }, undefined, "session-a");
  assert.equal(study.studyText("session-b", "sessionId"), "session-b");
});

test("gateway dispatcher verifies a separate Host identity without consuming business query IDs", async () => {
  const snapshot = { resourceSnapshotId: "snapshot-a", profileId: "game", packageContentHash: "package-a" };
  const dispatcher = load("../app/api/mode-packs/runtime/[sessionId]/[...path]/route.ts", {
    "@/lib/startup-route-admission": admission,
    "@/lib/rpc-manager": { getLiveModePackSnapshot: () => snapshot },
    "@/lib/portable-mode-pack-registry": { activePortableModePackageManifestForSnapshot: () => ({ moduleId: "game", packageContentHash: "package-a", runtimeAssets: [{ kind: "harness", id: "game" }] }) },
    "@/lib/portable-mode-runtime-loader": { loadPortableModeRuntime: async () => ({ routes: { gateway: { GET: (request) => Response.json({ raw: new URL(request.url).searchParams.get("__piOwnGatewayPath") }) }, "gateway/*": { GET: (request) => Response.json({ query: new URL(request.url).searchParams.getAll("sessionId") }) }, other: { GET: () => Response.json({ ok: true }) } } }) },
    "@/lib/request-security": { isApiRequestAllowed: () => true },
    "@/lib/portable-frontend-session-registry": { releasePortableFrontendSession: async () => {} },
  });
  const dispatch = (path, query) => dispatcher.GET(new Request(`http://localhost/api/mode-packs/runtime/session-a/game/${path}?${query}`), { params: Promise.resolve({ sessionId: "session-a", path: ["game", ...path.split("/")] }) });
  const valid = await dispatch("gateway/plugins", "sessionId=plugin-a&sessionId=plugin-b&__piOwnHostSessionId=session-a");
  assert.equal(valid.status, 200);
  assert.deepEqual((await valid.json()).query, ["plugin-a", "plugin-b"]);
  assert.equal((await dispatch("gateway/plugins", "sessionId=plugin-a&__piOwnHostSessionId=session-b")).status, 400);
  assert.equal((await dispatch("gateway/plugins", "__piOwnHostSessionId=session-a&__piOwnHostSessionId=session-a")).status, 400);
  assert.equal((await dispatch("other", "__piOwnHostSessionId=session-a")).status, 400);
  assert.equal((await dispatch("gateway/plugins", "sessionId=session-a")).status, 200);
  const nested = await dispatch("gateway", "__piOwnHostSessionId=session-a&__piOwnGatewayPath=%2Fplugins%2Fpublisher%252Fname%2Fskill-content%3Fid%3Done");
  assert.equal(nested.status, 200);
  assert.equal((await nested.json()).raw, "/plugins/publisher%2Fname/skill-content?id=one");
  assert.equal((await dispatch("gateway", "__piOwnHostSessionId=session-a")).status, 400);
  assert.equal((await dispatch("gateway", "sessionId=session-a&__piOwnGatewayPath=%2Fplugins")).status, 400);
});

test("old portable snapshots can only release their own registered frontend launch", async () => {
  const releases = [];
  const dispatcher = load("../app/api/mode-packs/runtime/[sessionId]/[...path]/route.ts", {
    "@/lib/startup-route-admission": admission,
    "@/lib/rpc-manager": { getLiveModePackSnapshot: () => ({ resourceSnapshotId: "snapshot-new", packageContentHash: "package-new" }) },
    "@/lib/portable-mode-pack-registry": { activePortableModePackageManifestForSnapshot: () => ({ runtimeAssets: [{ kind: "harness", id: "other" }] }) },
    "@/lib/portable-mode-runtime-loader": { loadPortableModeRuntime: async () => { throw new Error("retired package must not load"); } },
    "@/lib/request-security": { isApiRequestAllowed: () => true, isApiRequestLoopback: () => true },
    "@/lib/portable-frontend-session-registry": { releasePortableFrontendSession: async (...args) => releases.push(args) },
  });
  const request = new Request("http://localhost/api/mode-packs/runtime/session-a/game/frontend-session?sessionId=session-a", {
    method: "DELETE", headers: { "content-type": "application/json", "x-pi-own-mode-snapshot": "snapshot-old" },
    body: JSON.stringify({ requestId: "fixture-request", token: "fixture-token" }),
  });
  const response = await dispatcher.DELETE(request, { params: Promise.resolve({ sessionId: "session-a", path: ["game", "frontend-session"] }) });
  assert.equal(response.status, 204);
  assert.equal(releases.length, 1);
  assert.equal(releases[0][0].snapshotId, "snapshot-old");
  assert.equal(releases[0][2], false, "a retired snapshot cannot create a new tombstone");
});
