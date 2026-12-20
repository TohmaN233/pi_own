import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import test from "node:test";
import ts from "typescript";

const code = ts.transpileModule(readFileSync(new URL("./[sessionId]/[...path]/route.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const workerSelectionCode = ts.transpileModule(readFileSync(new URL("../../../../lib/ohmygame-runtime-compatibility.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function harness() {
  let snapshot = { resourceSnapshotId: "snapshot-1", profileId: "game-profile", packageContentHash: "package-1" };
  const saved = snapshot;
  let trusted = true;
  let afterLoad = () => {};
  let restore = async () => { snapshot = saved; };
  const calls = [];
  const restores = [];
  const reads = [];
  const releases = [];
  const runtimeLoads = [];
  const routes = {};
  const archive = { moduleId: "game", packageContentHash: "package-1", frontend: { launch: "isolated-origin" }, runtimeAssets: [{ kind: "harness", id: "game" }] };
  let executionArchive = archive;
  let repairMissing = false;
  const dependencies = {
    "@/lib/startup-route-admission": { withPortableStartupRoute(id, action, binding, sessionId) { calls.push({ id, binding, sessionId }); return action(); } },
    "@/lib/rpc-manager": {
      getLiveModePackSnapshot(id) { return id === "session-1" ? snapshot : null; },
      async getPersistedModePackSnapshot(id) {
        reads.push(id);
        return id === "session-1" ? { snapshot: saved, sessionFile: "saved.jsonl" } : null;
      },
      async startRpcSession(id, file) { restores.push([id, file]); await restore(); },
    },
    "@/lib/portable-mode-pack-registry": { activePortableModePackageManifestForSnapshot() { return archive; } },
    "@/lib/portable-mode-runtime-loader": { async loadPortableModeRuntime(selected) { runtimeLoads.push(selected); afterLoad(); return { routes }; } },
    "@/lib/ohmygame-runtime-compatibility": {
      OHMYGAME_WORKER_REPAIR_REQUIRED: "OHMYGAME_WORKER_REPAIR_REQUIRED",
      ohMyGameExecutionPackage() {
        if (repairMissing) throw Object.assign(new Error("OhMyGame repair unavailable"), { code: "OHMYGAME_WORKER_REPAIR_REQUIRED" });
        return executionArchive;
      },
    },
    "@/lib/request-security": { isApiRequestAllowed() { return trusted; }, isApiRequestLoopback(request) { return request.headers.get("host") === "localhost:3030"; } },
    "@/lib/portable-frontend-session-registry": { holdPortableFrontendLaunch() { return () => {}; }, async releasePortableFrontendSession(...args) { releases.push(args); } },
  };
  const exports = {};
  new Script(code).runInNewContext({ exports, require(name) { assert.ok(name in dependencies); return dependencies[name]; }, Request, Response, URL, console });
  return { routes, calls, reads, releases, restores, exports, runtimeLoads, useOhMyGameRepair() {
    archive.runtimeAssets[0].id = "ohmygame";
    executionArchive = { ...archive, packageContentHash: "package-repaired" };
  }, setRepairMissing() { repairMissing = true; }, setSnapshot(value) { snapshot = value; }, setTrusted(value) { trusted = value; }, afterLoad(callback) { afterLoad = callback; }, onRestore(callback) { restore = callback; },
    invoke(method = "GET", path = ["game", "gateway", "projects", "p", "canvas"], options = {}) {
      const request = new Request(`https://pi.local/api/mode-packs/runtime/${options.sessionId ?? "session-1"}/${path.join("/")}?${options.query ?? "sessionId=session-1"}`, { method, headers: options.headers, signal: options.signal, body: options.body });
      return exports[method](request, { params: Promise.resolve({ sessionId: options.sessionId ?? "session-1", path }) });
    },
  };
}

test("all five runtime methods dispatch only the current package and session", async () => {
  const h = harness();
  const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"];
  h.routes["gateway/*"] = Object.fromEntries(methods.map((method) => [method, async (request) => new Response(`${request.method}:${await request.text()}`, { status: 202 })]));
  for (const method of methods) {
    const response = await h.invoke(method, undefined, { headers: { "x-pi-own-mode-snapshot": "snapshot-1" }, ...(method === "GET" ? {} : { body: "saved" }) });
    assert.equal(response.status, 202);
    assert.equal(await response.text(), `${method}:${method === "GET" ? "" : "saved"}`);
  }
  assert.equal(h.calls.length, 5);
  assert.ok(h.calls.every((call) => call.id === "game" && call.binding.packageContentHash === "package-1" && call.sessionId === "session-1"));
  assert.equal((await h.invoke("PUT", ["other", "gateway", "projects"])).status, 400);
  assert.equal((await h.invoke("PUT", undefined, { sessionId: "session-2", query: "sessionId=session-2" })).status, 400);
  assert.equal(h.calls.length, 5);
});

test("a repaired OhMyGame Worker sends input under the original conversation binding", async () => {
  const h = harness();
  h.useOhMyGameRepair();
  h.routes["gateway/*"] = { POST: () => new Response(null, { status: 202 }) };
  const response = await h.invoke("POST", ["ohmygame", "gateway", "projects", "p", "conversations", "c", "prompt"], {
    headers: { "x-pi-own-mode-snapshot": "snapshot-1" }, body: "offline fixture",
  });
  assert.equal(response.status, 202);
  assert.equal(h.runtimeLoads[0].packageContentHash, "package-repaired");
  assert.equal(h.calls[0].binding.packageContentHash, "package-1");
  assert.equal(h.calls[0].sessionId, "session-1");
});

test("unavailable OhMyGame repair refuses input before loading a Worker", async () => {
  const h = harness();
  h.useOhMyGameRepair();
  h.setRepairMissing();
  const response = await h.invoke("POST", ["ohmygame", "gateway", "projects", "p", "conversations", "c", "turns"], { body: "offline fixture" });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, "OHMYGAME_WORKER_REPAIR_REQUIRED");
  assert.deepEqual(h.runtimeLoads, []);
  assert.deepEqual(h.calls, []);
});

test("the Worker repair is selected only for the known affected hashes and respects startup selection", () => {
  const profile = { moduleId: "custom.ohmygame", definition: { modePackId: "custom.ohmygame" } };
  const original = { ...profile, packageContentHash: "sha256:7efa9a212bb83d493e7fbfada1400dfd55e818fd8ea5e182daa2573088e0b1fb" };
  const repaired = { ...profile, packageContentHash: "sha256:20dda140f1ea23c156299ff9ca2352a7012f770275d30336900bb056a977b8e4" };
  const previewRepair = { ...profile, packageContentHash: "sha256:e869857a6091727a0b5c0ce183154fb8ee6e29d348c6cfe024ef75fb05b36c38" };
  const lifecycleRepair = { ...profile, packageContentHash: "sha256:f8461308f15d746fea0f7c260aaa61fdda694594e43dcd026a0aa666bda78351" };
  const other = { ...profile, packageContentHash: "sha256:" + "f".repeat(64) };
  const installed = new Map([[repaired.packageContentHash, repaired]]);
  let enabled = new Set([original.packageContentHash, repaired.packageContentHash]);
  const dependencies = {
    "./portable-mode-pack-registry": { activePortableModePackageManifestForSnapshot(snapshot) {
      return installed.get(snapshot.packageContentHash);
    } },
    "./startup-mode-admission": { startupModeSelectionEnabled(identity) { return enabled.has(identity.packageContentHash); } },
  };
  const exports = {};
  new Script(workerSelectionCode).runInNewContext({ exports, require(name) { assert.ok(name in dependencies); return dependencies[name]; } });
  assert.equal(exports.ohMyGameExecutionPackage(original), repaired);
  assert.equal(exports.ohMyGameExecutionPackage(other), other);
  enabled = new Set([repaired.packageContentHash]);
  assert.equal(exports.ohMyGameExecutionPackage(original), original);
  enabled = new Set([original.packageContentHash]);
  assert.throws(() => exports.ohMyGameExecutionPackage(original), { code: "OHMYGAME_WORKER_REPAIR_REQUIRED" });
  enabled.add(repaired.packageContentHash);
  installed.set(repaired.packageContentHash, other);
  assert.throws(() => exports.ohMyGameExecutionPackage(original), { code: "OHMYGAME_WORKER_REPAIR_REQUIRED" });
  installed.set(previewRepair.packageContentHash, previewRepair);
  enabled.add(previewRepair.packageContentHash);
  assert.equal(exports.ohMyGameExecutionPackage(original), previewRepair);
  assert.equal(exports.ohMyGameExecutionPackage(repaired), previewRepair);
  installed.set(lifecycleRepair.packageContentHash, lifecycleRepair);
  assert.equal(exports.ohMyGameExecutionPackage(previewRepair), previewRepair);
  enabled.add(lifecycleRepair.packageContentHash);
  assert.equal(exports.ohMyGameExecutionPackage(original), lifecycleRepair);
  assert.equal(exports.ohMyGameExecutionPackage(previewRepair), lifecycleRepair);
});

const launchId = "8b924a63-e39d-4476-b63d-723479c44cdf";
const launchHeaders = { host: "localhost:3030", "x-pi-own-mode-snapshot": "snapshot-1" };
const launchBody = { requestId: launchId, parentOrigin: "https://localhost:3030", packageContentHash: "package-1" };
const launchPath = ["game", "frontend-session"];

test("opening a saved isolated workspace restores Pi and loads its package concurrently before dispatch", async () => {
  const h = harness();
  h.setSnapshot(null);
  const loaded = Promise.withResolvers();
  const restored = Promise.withResolvers();
  const finishRestore = Promise.withResolvers();
  h.afterLoad(loaded.resolve);
  h.onRestore(async () => {
    restored.resolve();
    await finishRestore.promise;
    h.setSnapshot({ resourceSnapshotId: "snapshot-1", packageContentHash: "package-1" });
  });
  h.routes["frontend-session"] = { POST: async (request) => Response.json(await request.json()) };
  const pending = h.invoke("POST", launchPath, { headers: launchHeaders, body: JSON.stringify(launchBody) });
  await Promise.race([Promise.all([loaded.promise, restored.promise]), pending]);
  assert.deepEqual(h.restores, [["session-1", "saved.jsonl"]]);
  assert.equal(h.calls.length, 0);
  finishRestore.resolve();
  const response = await pending;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), launchBody);
  assert.equal(h.calls.length, 1);
});

test("cold launches reject stale package, path or origin without starting Pi, and allow early cancellation", async () => {
  const h = harness();
  h.setSnapshot(null);
  for (const [path, headers, body] of [
    [launchPath, { ...launchHeaders, "x-pi-own-mode-snapshot": "stale" }, launchBody],
    [["other", "frontend-session"], launchHeaders, launchBody],
    [launchPath, {}, launchBody],
    [launchPath, launchHeaders, { ...launchBody, packageContentHash: "stale" }],
    [launchPath, launchHeaders, { ...launchBody, parentOrigin: "https://elsewhere.example" }],
    [launchPath, launchHeaders, { ...launchBody, requestId: "invalid" }],
  ]) {
    assert.equal((await h.invoke("POST", path, { headers, body: JSON.stringify(body) })).status, 400);
  }
  assert.equal((await h.invoke()).status, 400);
  assert.equal((await h.invoke("DELETE", launchPath, { headers: launchHeaders, body: JSON.stringify({ requestId: launchId }) })).status, 204);
  assert.equal(h.releases[0][2], true);
  assert.deepEqual(h.restores, []);
  assert.deepEqual(h.calls, []);
});

test("closing or switching bindings during cold startup prevents workspace dispatch", async () => {
  const h = harness();
  h.setSnapshot(null);
  const controller = new AbortController();
  h.onRestore(async () => {
    controller.abort();
    h.setSnapshot({ resourceSnapshotId: "changed", packageContentHash: "package-1" });
  });
  h.routes["frontend-session"] = { POST: () => new Response("unexpected") };
  assert.equal((await h.invoke("POST", launchPath, { headers: launchHeaders, body: JSON.stringify(launchBody), signal: controller.signal })).status, 400);
  h.setSnapshot(null);
  assert.equal((await h.invoke("POST", launchPath, { headers: launchHeaders, body: JSON.stringify(launchBody) })).status, 400);
  assert.equal(h.restores.length, 2);
  assert.equal(h.calls.length, 0);
});

test("declared wildcard routes use longest matching prefix and exact routes retain method authority", async () => {
  const h = harness();
  h.routes["gateway/*"] = { GET: () => new Response("base"), PUT: () => new Response("base mutation") };
  h.routes["gateway/projects/*"] = { GET: () => new Response("projects") };
  h.routes["gateway/projects/exact"] = { GET: () => new Response("exact") };
  assert.equal(await (await h.invoke("GET", ["game", "gateway", "settings"])).text(), "base");
  assert.equal(await (await h.invoke("GET", ["game", "gateway", "projects", "p"])).text(), "projects");
  assert.equal(await (await h.invoke("GET", ["game", "gateway", "projects", "exact"])).text(), "exact");
  assert.equal((await h.invoke("PUT", ["game", "gateway", "projects", "exact"])).status, 404);
  assert.equal((await h.invoke("PUT", ["game", "gateway", "projects", "p"])).status, 404);
  assert.equal((await h.invoke("GET", ["game", "gateway-escape", "p"])).status, 404);
  assert.equal((await h.invoke("GET", ["game", "undeclared", "p"])).status, 404);
});

test("direct exports and PDF-source reads remain valid without a new mandatory snapshot header", async () => {
  const h = harness();
  const bytes = new Uint8Array([37, 80, 68, 70]);
  h.routes.export = { GET: () => new Response(bytes, { headers: { "content-type": "application/pdf", "content-disposition": "attachment; filename=export.pdf" } }) };
  const response = await h.invoke("GET", ["game", "export"]);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/pdf");
  assert.equal(response.headers.get("content-disposition"), "attachment; filename=export.pdf");
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
  assert.equal((await h.invoke("GET", ["game", "export"], { headers: { "x-pi-own-mode-snapshot": "stale" } })).status, 400);
});

test("runtime response streams retain early events, errors and cancellation", async () => {
  const h = harness();
  let upstream;
  let cancelled = false;
  h.routes["gateway/*"] = { GET: () => new Response(new ReadableStream({ start(controller) { upstream = controller; }, cancel() { cancelled = true; } }), { headers: { "content-type": "text/event-stream" } }) };
  const response = await h.invoke();
  const reader = response.body.getReader();
  upstream.enqueue(new TextEncoder().encode("data: first\n\n"));
  assert.equal(new TextDecoder().decode((await reader.read()).value), "data: first\n\n");
  await reader.cancel();
  assert.equal(cancelled, true);
  const errored = await h.invoke();
  upstream.error(new Error("runtime failed"));
  await assert.rejects(errored.body.getReader().read(), /runtime failed/u);
});

test("untrusted, stale, ambiguous and noncanonical runtime requests cannot dispatch", async () => {
  const h = harness();
  h.routes["gateway/*"] = { GET: () => new Response("unexpected") };
  for (const part of ["", ".", "..", "a/b", "a\\b", "%2f", "%252f", "%2e%2e", "*", "a:b"]) {
    assert.equal((await h.invoke("GET", ["game", "gateway", part])).status, 400, part);
  }
  assert.equal((await h.invoke("GET", undefined, { query: "sessionId=session-1&sessionId=session-2" })).status, 400);
  assert.equal((await h.invoke("GET", undefined, { headers: { "x-pi-own-mode-snapshot": "stale" } })).status, 400);
  h.setTrusted(false);
  assert.equal((await h.invoke()).status, 403);
  h.setTrusted(true);
  h.afterLoad(() => h.setSnapshot({ resourceSnapshotId: "new-snapshot", packageContentHash: "package-1" }));
  assert.equal((await h.invoke()).status, 400);
  assert.equal(h.calls.length, 0);
});
