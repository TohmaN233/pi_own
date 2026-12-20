import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { createHostModelCatalog } from "../../../mode-packs/ohmygame/models/model-catalog.mjs";
import { startIsolatedGameFrontend } from "../../../mode-packs/ohmygame/frontend-bridge/isolated-server.mjs";
import { hashRawInput, hashSubmittedInput } from "../../../mode-packs/ohmygame/runtime/background-job-contract.mjs";
import { createOhMyGameDaemonService } from "../../../mode-packs/ohmygame/runtime/daemon-service.mjs";
import { legacyScheduleJobId } from "../../../mode-packs/ohmygame/runtime/legacy-scheduled-messages.mjs";
import { openBackgroundJobJournal } from "../../../mode-packs/ohmygame/runtime/background-job-journal.mjs";

function file(path, text) {
  const bytes = Buffer.from(text);
  return { path, bytes: bytes.length, contentHash: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, base64: bytes.toString("base64") };
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  assert.ok(predicate(), "expected runtime lifecycle step did not complete");
}

test("real portable Host gateway binds the imported game package, startup authorization and one owner's conversation ledger", { timeout: 90_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ohmygame-runtime-host-integration-"));
  const agent = join(root, "agent"), cwd = join(root, "owner-project"), otherCwd = join(root, "other-owner-project"), forbidden = join(root, "ungranted");
  for (const path of [agent, cwd, otherCwd, forbidden]) mkdirSync(path);
  const skills = join(root, "skills");
  cpSync(new URL("../../../skills/", import.meta.url), skills, { recursive: true });
  writeFileSync(join(agent, "host-plugins.json"), JSON.stringify({ "pi-caw": false, "pi-subagents": false, "pi-context-usage": false }));
  const overrides = {
    PI_SKILLS_DIR: skills, PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: join(agent, "sessions"),
    PI_MODE_PACK_STORE_PATH: join(root, "mode-packs.json"), PI_LEARNING_HARNESS_DIR: join(root, "harness"),
    ANTHROPIC_API_KEY: "offline-game-gateway-fixture", PI_OFFLINE: "1",
  };
  const priorEnvironment = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  const globalKeys = ["__piStartupConfig", "__piOhMyGameRuntimeHosts", "__piAllowedRootsCache", "__piAdditionalAllowedRoots"];
  const priorGlobals = Object.fromEntries(globalKeys.map((key) => [key, globalThis[key]]));
  Object.assign(process.env, overrides);
  globalThis.__piOhMyGameRuntimeHosts = undefined;
  globalThis.__piAllowedRootsCache = undefined;
  globalThis.__piAdditionalAllowedRoots = new Set();
  const owners = [];
  t.after(async () => {
    for (const wrapper of owners) await wrapper.shutdown();
    globalThis.__piLearningHarness?.close(); globalThis.__piLearningHarness = undefined;
    for (const key of globalKeys) priorGlobals[key] === undefined ? delete globalThis[key] : globalThis[key] = priorGlobals[key];
    for (const [key, value] of Object.entries(priorEnvironment)) value === undefined ? delete process.env[key] : process.env[key] = value;
    const local = relative(resolve(tmpdir()), resolve(root));
    assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
    rmSync(root, { recursive: true, force: true });
  });
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  const { parseStartupConfig } = await jiti.import("./startup-config.ts");
  globalThis.__piStartupConfig = parseStartupConfig("all");
  const { createPortableModePackage } = await jiti.import("../../../packages/mode-pack-host/src/index.ts");
  const { importPortableModePackage } = await jiti.import("./portable-mode-pack-service.ts");
  const { portableModePackageDirectory, activePortableModePackageManifestForSnapshot } = await jiti.import("./portable-mode-pack-registry.ts");
  const { ModePackStore } = await jiti.import("./mode-pack-store.ts");
  const rpc = await jiti.import("./rpc-manager.ts");
  const { resolveSessionPath } = await jiti.import("./session-reader.ts");
  const { withPortableStartupRoute } = await jiti.import("./startup-route-admission.ts");
  const { dispatchOhMyGameFrontendSession, dispatchOhMyGameGateway, dispatchOhMyGameLegacySchedules } = await jiti.import("./ohmygame-runtime-host.ts");
  const { releasePortableFrontendSession } = await jiti.import("./portable-frontend-session-registry.ts");
  const entry = file("assets/fixture-runtime/index.mjs", "export const routes = { gateway: { GET: () => Response.json({ fixture: true }) } };\nexport const extensions = {};\n");
  const source = file("assets/fixture-runtime/upstream/plugins/fixture.txt", "Only local fixture assets.\n");
  const manifest = file("assets/fixture-runtime/runtime-manifest.json", JSON.stringify({
    format: "pi-own-portable-runtime/v1", moduleId: "ohmygame", entry: "index.mjs", routes: ["gateway"], extensionEntries: {}, hostCapabilities: [], platformImports: [],
    files: [entry, source].map((item) => ({ path: item.path.slice("assets/fixture-runtime/".length), bytes: item.bytes, contentHash: item.contentHash })),
  }));
  const html = file("frontend/index.html", '<!doctype html><script type="module" src="./assets/pi-own-game-isolation.js" data-upstream-entry="./assets/main.js"></script>\n');
  const bootstrap = file("frontend/assets/pi-own-game-isolation.js", "export {};\n");
  const runtimeFiles = [entry.path, source.path, manifest.path];
  const archive = createPortableModePackage({ moduleId: "custom.ohmygame", definition: {
    version: 1, modePackId: "custom.ohmygame", revision: 1, title: "Offline game gateway fixture", description: "Host gateway integration",
    category: "creative", role: "general", runtimeMode: "general", provider: null, model: null, thinkingLevel: "medium",
    externalKnowledgePolicy: "allow", courseRequired: false, tools: ["read"], components: [], systemPrompt: "Game gateway fixture.", instructions: [],
  }, resources: [], files: [entry, source, manifest, html, bootstrap],
    frontend: { entry: html.path, launch: "isolated-origin", assets: [html, bootstrap].map(({ path, bytes, contentHash }) => ({ path, bytes, contentHash })) },
    runtimeAssets: ["harness", "route-validation"].map((kind) => ({ kind, id: "ohmygame", version: "1.0.0", entry: entry.path, contentHash: entry.contentHash, files: runtimeFiles })),
    projectCapabilities: [], targetPlatform: { os: process.platform, arch: process.arch }, externalDependencies: [],
  });
  await importPortableModePackage(archive, cwd);
  const { snapshot } = await new ModePackStore().resolve("custom.ohmygame", cwd);
  const sourceRoot = join(portableModePackageDirectory(archive.packageContentHash), "assets", "fixture-runtime", "upstream");
  const identity = { modePackId: "custom.ohmygame", moduleId: "custom.ohmygame", packageContentHash: archive.packageContentHash };
  const openOwner = async (workspace, name) => {
    const id = rpc.createPersistedGenericSession(workspace, name, snapshot);
    const started = await rpc.startRpcSession(id, await resolveSessionPath(id), undefined);
    await started.session.waitUntilReady(); owners.push(started.session);
    return started.session;
  };
  const owner = await openOwner(cwd, "game owner");
  const data = join(agent, "ohmygame", "runtime-data"), projectDirectory = join(data, "projects", "project-1"), workspace = join(projectDirectory, "workspace");
  mkdirSync(workspace, { recursive: true });
  const projectFile = join(projectDirectory, "project.json");
  const record = (workspacePath) => writeFileSync(projectFile, JSON.stringify({ version: 2, id: "project-1", ...(workspacePath ? { workspacePath } : {}) }));
  const acquired = [], forwarded = [], bindings = [], releases = [];
  const deletionReceipts = new Map();
  const lostDeletionId = "discarded-project";
  let failProjectDrain = false;
  let failProjectCompletion = true;
  let projectDeleteCalls = 0;
  let schedulerStops = 0, daemonCloses = 0, hasBackgroundJobs = true;
  let schedulerStopGate, schedulerStartGate, ownerAcquireGate, ownerReleaseGate;
  const context = (ownerSessionId) => ({ ownerSessionId, admissionKind: "request", activeSessionIds: [ownerSessionId], assertCurrent() {} });
  let daemonOptions;
  let legacySupported = true, daemonFenced = false;
  const factory = (options) => {
    daemonOptions = options;
    const legacyService = createOhMyGameDaemonService({ sourceRoot: options.sourceRoot, dataDirectory: options.dataDirectory, logger() {} });
    return {
      get createLegacyScheduleMigration() { return legacySupported ? legacyService.createLegacyScheduleMigration : undefined; },
      async acquire(binding) {
        acquired.push(binding);
        if (ownerAcquireGate) await ownerAcquireGate;
        return { async gateway(request, path, gatewayOptions) {
          forwarded.push({ owner: binding.sessionId, path, bodyUsed: request.bodyUsed, gatewayOptions });
          const route = new URL(path, "http://upstream.invalid").pathname;
          if (route === "/projects/project-1/conversations" && request.method === "POST") {
            const stored = await options.invokeSynchronous("conversations", [{ sessionId: binding.sessionId, operation: "create", args: [{ id: "project-1", workspacePath: workspace }] }], context(binding.sessionId));
            return Response.json(stored);
          }
          const conversation = /^\/projects\/project-1\/conversations\/([^/]+)$/u.exec(route);
          if (conversation) {
            assert.ok(bindings.some((item) => item.sessionId === binding.sessionId && item.projectId === "project-1" && item.conversationId === conversation[1]), "the Host must register the exact conversation binding before worker dispatch");
            return Response.json({ conversationId: conversation[1], owner: binding.sessionId });
          }
          return Response.json({ owner: binding.sessionId, body: request.body ? await request.json() : null });
        }, async release(reason) {
          if (ownerReleaseGate?.sessionId === binding.sessionId) await ownerReleaseGate.ready;
          releases.push({ sessionId: binding.sessionId, reason });
        } };
      },
      registerSessionBinding(binding) { bindings.push(binding); return async () => {}; },
      async startBackgroundScheduler() { if (schedulerStartGate) await schedulerStartGate; },
      async stopBackgroundScheduler() { schedulerStops += 1; if (schedulerStopGate) await schedulerStopGate; return { stopped: true, drainedBindings: [] }; },
      hasBackgroundWork() { return hasBackgroundJobs; },
      beginProjectDeletion({ projectId }) {
        if (!deletionReceipts.has(projectId)) deletionReceipts.set(projectId, { projectId });
        return deletionReceipts.get(projectId);
      },
      async drainProject({ sessionId, projectId, receipt }) {
        assert.strictEqual(receipt, deletionReceipts.get(projectId));
        if (failProjectDrain) throw new Error("fixture project drain is unconfirmed");
        const selected = bindings.filter((binding) => binding.sessionId === sessionId && binding.projectId === projectId);
        for (const binding of selected) bindings.splice(bindings.indexOf(binding), 1);
        return { ownerSessionId: sessionId, projectId, conversationIds: selected.map((binding) => binding.conversationId) };
      },
      async deleteProject(receipt, { keep }) {
        assert.strictEqual(receipt, deletionReceipts.get(receipt.projectId));
        assert.equal(keep, true);
        projectDeleteCalls += 1;
        if (receipt.projectId === lostDeletionId) {
          const storage = join(data, "projects", lostDeletionId);
          const preserved = join(data, "removed-projects", lostDeletionId);
          mkdirSync(preserved, { recursive: true });
          renameSync(join(storage, "workspace"), join(preserved, "kept-game"));
          unlinkSync(join(storage, "project.json"));
          rmdirSync(storage);
          throw new Error("fixture lost the successful Worker reply");
        }
        unlinkSync(projectFile);
        return { projectId: "project-1", httpStatus: 200, body: JSON.stringify({ movedTo: workspace }), projectRecordAbsent: true };
      },
      async restoreProjectAdmission(receipt) {
        assert.strictEqual(receipt, deletionReceipts.get(lostDeletionId));
        deletionReceipts.delete(lostDeletionId);
      },
      async completeProjectDeletion(receipt) {
        assert.strictEqual(receipt, deletionReceipts.get("project-1"));
        if (failProjectCompletion) throw new Error("fixture completion receipt is pending");
      },
      status: () => ({ phase: daemonFenced ? "crashed" : "ready", fenced: daemonFenced, requests: 0 }), hasActiveWork: () => false,
      async close() { daemonCloses += 1; await legacyService.close(); },
    };
  };

  const legacySource = join(data, "scheduled-messages.json");
  writeFileSync(legacySource, JSON.stringify({ messages: [{ id: "unassigned-original", projectId: "project-1", conversationId: "no-owner", prompt: "unassigned private prompt", at: 1 }] }));
  await t.test("the authenticated direct legacy route does not acquire a game Worker or inspect unrelated project roots", async () => {
    record(forbidden);
    const request = new Request(`http://localhost/api/mode-packs/runtime/${owner.sessionId}/ohmygame/legacy-scheduled-messages?sessionId=${owner.sessionId}`);
    const response = await withPortableStartupRoute("ohmygame", () => dispatchOhMyGameLegacySchedules(request, sourceRoot, factory, createHostModelCatalog,
      { createFrontend: startIsolatedGameFrontend }), identity, owner.sessionId);
    assert.equal(response.status, 200); assert.deepEqual((await response.json()).records, []);
    assert.equal(acquired.length, 0); assert.equal(existsSync(join(data, "background-jobs.sqlite")), false);
    const abort = new AbortController(); abort.abort();
    const aborted = new Request(request, { signal: abort.signal });
    assert.equal((await withPortableStartupRoute("ohmygame", () => dispatchOhMyGameLegacySchedules(aborted, sourceRoot, factory, createHostModelCatalog,
      { createFrontend: startIsolatedGameFrontend }), identity, owner.sessionId)).status, 403);
    legacySupported = false;
    const unavailable = await withPortableStartupRoute("ohmygame", () => dispatchOhMyGameLegacySchedules(request, sourceRoot, factory, createHostModelCatalog,
      { createFrontend: startIsolatedGameFrontend }), identity, owner.sessionId);
    assert.equal(unavailable.status, 503); assert.equal((await unavailable.json()).code, "LEGACY_SCHEDULE_UNAVAILABLE");
    legacySupported = true;
    record();
  });
  await t.test("maintenance requires a running Worker and a durable Host binding", async () => {
    assert.equal(daemonOptions.projectMaintenance.packageContentHash, archive.packageContentHash);
    await assert.rejects(daemonOptions.projectMaintenance.proveCompletedRun({
      binding: { projectId: "project-1", sessionId: owner.sessionId, conversationId: "unbound" },
      context: context(owner.sessionId),
    }), /no matching active durable Host conversation binding/u);
    const service = createOhMyGameDaemonService({ ...daemonOptions, logger() {} });
    try {
      assert.throws(() => service.getProjectMaintenanceAuthority(), /not configured for this live generation/u);
      assert.equal(existsSync(join(data, "background-jobs.sqlite")), false);
    } finally { await service.close(); }
  });
  const dispatch = (path, { session = owner, method = "GET", body, runtimeId = "ohmygame", modeIdentity = identity, packageRoot = sourceRoot } = {}) => {
    const request = new Request(`http://localhost/api/mode-packs/runtime/${session.sessionId}/ohmygame/gateway${path}`, {
      method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    return withPortableStartupRoute(runtimeId, () => dispatchOhMyGameGateway(request, packageRoot, factory, createHostModelCatalog,
      { createFrontend: startIsolatedGameFrontend }), modeIdentity, session.sessionId);
  };

  const parentOrigin = "http://127.0.0.1:30141";
  const launchFrontend = (session, requestId, origin = parentOrigin) => {
    const request = new Request(`${parentOrigin}/api/mode-packs/runtime/${session.sessionId}/ohmygame/frontend-session`, {
      method: "POST", headers: { host: "127.0.0.1:30141", origin: parentOrigin, "content-type": "application/json", "x-pi-own-mode-snapshot": snapshot.resourceSnapshotId },
      body: JSON.stringify({ requestId, parentOrigin: origin, packageContentHash: archive.packageContentHash }),
    });
    return withPortableStartupRoute("ohmygame", () => dispatchOhMyGameFrontendSession(request, sourceRoot, factory, createHostModelCatalog,
      { createFrontend: startIsolatedGameFrontend }), identity, session.sessionId);
  };

  await t.test("the workspace shell opens while its authenticated game Worker is still starting", async () => {
    const shellOwner = await openOwner(cwd, "frontend only");
    const requestId = randomUUID();
    await assert.rejects(launchFrontend(shellOwner, requestId, "http://127.0.0.1:9999"), /different Host origin/u);
    assert.equal(acquired.length, 0, "an invalid launch must not start either lease");
    const startup = Promise.withResolvers();
    const scheduler = Promise.withResolvers();
    ownerAcquireGate = startup.promise;
    schedulerStartGate = scheduler.promise;
    try {
      const result = await (await launchFrontend(shellOwner, requestId)).json();
      assert.equal((await fetch(result.url)).status, 200);
      await waitFor(() => acquired.some((binding) => binding.sessionId === shellOwner.sessionId));
      const read = (route) => fetch(`${result.origin}/api/ohmygame/gateway/${route}`, {
        headers: { origin: result.origin, "x-pi-own-game-context": result.token }, signal: AbortSignal.timeout(2_000),
      });
      const health = read("health");
      startup.resolve();
      assert.equal((await health).status, 200);
      assert.equal((await read("projects")).status, 200, "project reads can complete while background recovery is pending");
      scheduler.resolve();
      assert.equal((await dispatch("/models", { session: shellOwner })).status, 200);
      assert.equal(acquired.filter((binding) => binding.sessionId === shellOwner.sessionId).length, 1);
      await shellOwner.shutdown();
      const afterShutdown = await fetch(result.url).then((response) => response.status, () => 0);
      assert.ok([0, 403].includes(afterShutdown), "the old isolated frontend URL loses access when its Host session closes");
      await waitFor(() => releases.some((binding) => binding.sessionId === shellOwner.sessionId));
    } finally {
      ownerAcquireGate = undefined;
      schedulerStartGate = undefined;
      startup.resolve();
      scheduler.resolve();
    }
  });

  await t.test("startup project and plugin authorization run before the first acquire", async () => {
    record(forbidden);
    await assert.rejects(dispatch("/health"), /outside Host-authorized/u);
    const acquiredBefore = acquired.length;
    record();
    mkdirSync(join(data, "plugin-store"));
    const index = join(data, "plugin-store", "index.json");
    writeFileSync(index, JSON.stringify({ schema: 2, entries: [{ id: "fixture/development", root: forbidden }] }));
    await assert.rejects(dispatch("/health"), /plugin root/u);
    assert.equal(acquired.length, acquiredBefore);
    writeFileSync(index, JSON.stringify({ schema: 2, entries: [] }));
    record(cwd);
    let rootReads = 0;
    const trackedRoots = new Set();
    trackedRoots[Symbol.iterator] = function* () { rootReads += 1; yield* Set.prototype.values.call(this); };
    globalThis.__piAdditionalAllowedRoots = trackedRoots;
    globalThis.__piAllowedRootsCache = { roots: new Set([cwd]), expiresAt: Date.now() + 60_000 };
    const requestId = randomUUID();
    const { origin, token } = await (await launchFrontend(owner, requestId)).json();
    try {
      const response = await fetch(`${origin}/api/ohmygame/gateway/health`, {
        headers: { origin, "x-pi-own-game-context": token },
      });
      assert.equal(response.status, 200);
      assert.equal(rootReads, 2, "the real startup performs the initial project check and one final pass before acquire");
    } finally {
      await releasePortableFrontendSession({ sessionId: owner.sessionId, snapshotId: snapshot.resourceSnapshotId, runtimeId: "ohmygame", requestId }, token);
      globalThis.__piAdditionalAllowedRoots = new Set();
      record();
    }
    assert.equal(acquired.length, acquiredBefore + 1, "the new foreground owner reuses the private scheduler");
    assert.equal(daemonOptions.sourceRoot, sourceRoot);
  });

  await t.test("reopening a replaced Pi session renders its workspace while the previous Worker lease drains", async () => {
    const first = await openOwner(cwd, "reopen after replacement");
    const oldLaunch = await (await launchFrontend(first, randomUUID())).json();
    const readHealth = (lease) => fetch(`${lease.origin}/api/ohmygame/gateway/health`, {
      headers: { origin: lease.origin, "x-pi-own-game-context": lease.token }, signal: AbortSignal.timeout(8_000),
    });
    assert.equal((await readHealth(oldLaunch)).status, 200);
    const settled = Promise.withResolvers();
    ownerReleaseGate = { sessionId: first.sessionId, ready: settled.promise };
    try {
      await first.shutdown();
      const { session: reopened } = await rpc.startRpcSession(first.sessionId, await resolveSessionPath(first.sessionId), undefined);
      owners.push(reopened);
      const requestId = randomUUID();
      const launch = await (await launchFrontend(reopened, requestId)).json();
      assert.equal((await fetch(launch.url)).status, 200);
      const health = readHealth(launch);
      assert.equal(acquired.filter((item) => item.sessionId === reopened.sessionId).length, 1);
      settled.resolve();
      assert.equal((await health).status, 200);
      assert.equal(acquired.filter((item) => item.sessionId === reopened.sessionId).length, 2);
      await releasePortableFrontendSession({ sessionId: reopened.sessionId, snapshotId: snapshot.resourceSnapshotId, runtimeId: "ohmygame", requestId }, launch.token);
      await reopened.shutdown();
    } finally {
      ownerReleaseGate = undefined;
      settled.resolve();
    }
  });

  await t.test("request preflight rejects ungranted external writes and leaves valid JSON unread for forwarding", async () => {
    const count = forwarded.length;
    await assert.rejects(dispatch("/projects", { method: "POST", body: { workspacePath: forbidden } }), /outside Host-authorized/u);
    assert.equal(forwarded.length, count);
    const body = { name: "valid game", workspacePath: join(cwd, "future-game") };
    const response = await dispatch("/projects", { method: "POST", body });
    assert.deepEqual((await response.json()).body, body);
    assert.equal(forwarded.at(-1).bodyUsed, false);
  });

  await t.test("the isolated frontend uses the active Host session and the same authorized gateway", async () => {
    const requestId = randomUUID();
    const result = await (await launchFrontend(owner, requestId)).json();
    assert.equal((await fetch(result.url)).status, 200);
    const response = await fetch(`${result.origin}/api/ohmygame/gateway/projects/project-1`, {
      headers: { origin: result.origin, "x-pi-own-game-context": result.token },
    });
    assert.equal((await response.json()).owner, owner.sessionId);
    const legacy = await fetch(`${result.origin}/api/ohmygame/gateway/__pi-own/legacy-scheduled-messages`, {
      headers: { origin: result.origin, "x-pi-own-game-context": result.token },
    });
    assert.equal(legacy.status, 200); assert.deepEqual((await legacy.json()).records, []);
    await releasePortableFrontendSession({ sessionId: owner.sessionId, snapshotId: snapshot.resourceSnapshotId, runtimeId: "ohmygame", requestId }, result.token);
  });

  let stored;
  await t.test("a fenced Worker is reported through the real frontend without forwarding or restarting it", async () => {
    const requestId = randomUUID();
    const result = await (await launchFrontend(owner, requestId)).json();
    const before = { calls: forwarded.length, acquisitions: acquired.length };
    daemonFenced = true;
    try {
      const root = `${result.origin}/api/ohmygame/gateway`;
      const headers = { origin: result.origin, "x-pi-own-game-context": result.token };
      for (const [method, path] of [["GET", "/projects/activity/events"], ["POST", "/projects/project-1/conversations"]]) {
        const response = await fetch(root + path, { headers, method });
        assert.equal(response.status, 503);
        assert.equal((await response.json()).code, "OHMYGAME_RUNTIME_FENCED");
      }
      assert.equal((await fetch(root + "/health", { headers: { ...headers, "x-pi-own-game-context": "z".repeat(43) } })).status, 403);
      assert.equal(forwarded.length, before.calls);
      assert.equal(acquired.length, before.acquisitions);
      assert.equal((await fetch(result.url)).status, 200, "the browser can keep its existing workspace mounted");
    } finally {
      daemonFenced = false;
      await releasePortableFrontendSession({ sessionId: owner.sessionId, snapshotId: snapshot.resourceSnapshotId, runtimeId: "ohmygame", requestId }, result.token);
    }
  });

  await t.test("the Host persists one conversation and registers its binding before subsequent gateway dispatch", async () => {
    stored = await (await dispatch("/projects/project-1/conversations", { method: "POST", body: {} })).json();
    assert.ok(stored.summary.id);
    assert.ok(existsSync(stored.sessionPath));
    assert.equal((await resolveSessionPath(stored.summary.id)), stored.sessionPath);
    const response = await dispatch(`/projects/project-1/conversations/${stored.summary.id}`);
    assert.equal((await response.json()).owner, owner.sessionId);
    assert.ok(bindings.some((item) => item.conversationId === stored.summary.id && item.sessionId === owner.sessionId));
  });

  await t.test("real Host legacy GET/POST validates native binding and rejects another owner without leaking prompts", async () => {
    const messages = [JSON.parse(readFileSync(legacySource, "utf8")).messages[0], { id: "owned-original", projectId: "project-1", conversationId: stored.summary.id, prompt: "original text preserved\r\n", at: 1 }];
    writeFileSync(legacySource, JSON.stringify({ messages })); const retained = readFileSync(legacySource);
    const acquiredBefore = acquired.length;
    const page = await (await dispatch("/__pi-own/legacy-scheduled-messages")).json();
    assert.equal(page.records.length, 1); assert.equal(page.records[0].prompt, undefined); assert.equal(acquired.length, acquiredBefore);
    const result = await (await dispatch("/__pi-own/legacy-scheduled-messages", { method: "POST", body: { jobIds: [legacyScheduleJobId("owned-original")] } })).json();
    assert.equal(result.records[0].state, "migrated"); assert.equal(result.records[0].jobState, "missed");
    const journal = openBackgroundJobJournal(data, { readOnly: true }); let importedJob;
    try { importedJob = journal.get(legacyScheduleJobId("owned-original")); assert.equal(importedJob.ownerSessionId, owner.sessionId); assert.equal(importedJob.piSessionId, stored.summary.id); assert.equal(importedJob.prompt, messages[1].prompt); }
    finally { journal.close(); }
    const permission = await daemonOptions.authorizeBackgroundJob(importedJob, { phase: "verify-migrated-permissions" });
    assert.equal(importedJob.authorizationRevision, permission.authorizationRevision);
    assert.deepEqual(readFileSync(legacySource), retained);
    const foreign = await openOwner(otherCwd, "legacy foreign viewer"), beforeForeign = acquired.length;
    assert.deepEqual((await (await dispatch("/__pi-own/legacy-scheduled-messages?includePrompts=1", { session: foreign })).json()).records, []);
    const denied = await (await dispatch("/__pi-own/legacy-scheduled-messages", { session: foreign, method: "POST", body: { jobIds: [legacyScheduleJobId("owned-original")] } })).json();
    assert.equal(denied.records[0].state, "authorization-denied"); assert.equal(JSON.stringify(denied).includes(messages[1].prompt), false);
    assert.equal(acquired.length, beforeForeign);
  });

  await t.test("background work binds the durable owner, Pi transcript and permission revision", async () => {
    const job = { ownerSessionId: owner.sessionId, projectId: "project-1", conversationId: stored.summary.id };
    const permit = await daemonOptions.authorizeBackgroundJob(job, { phase: "schedule" });
    permit.assertCurrent();
    assert.equal(permit.piSessionId, stored.summary.id);
    assert.equal(permit.packageContentHash, archive.packageContentHash);
    assert.match(permit.authorizationRevision, /^sha256:[a-f0-9]{64}$/u);
    const resumed = await daemonOptions.authorizeBackgroundJob({ ...job, piSessionId: permit.piSessionId,
      packageContentHash: permit.packageContentHash, authorizationRevision: permit.authorizationRevision }, { phase: "dispatch" });
    resumed.assertCurrent();
    await assert.rejects(daemonOptions.authorizeBackgroundJob({ ...job, ownerSessionId: "wrong-owner" }, { phase: "dispatch" }), /durable conversation identity/u);
    await assert.rejects(daemonOptions.authorizeBackgroundJob({ ...job, piSessionId: "wrong-session" }, { phase: "dispatch" }), /durable conversation identity/u);
    await assert.rejects(daemonOptions.authorizeBackgroundJob({ ...job, authorizationRevision: "changed" }, { phase: "dispatch" }), /permissions changed/u);
  });

  await t.test("the actual Host input claim persists a background receipt before invoking its model", async () => {
    const original = owner.inner.model;
    assert.ok(original);
    const faux = fauxProvider({ models: [{ id: "host-background-fixture" }] });
    owner.inner.modelRuntime.registerNativeProvider(faux.provider);
    await owner.inner.setModel(faux.getModel("host-background-fixture"));
    faux.setResponses([fauxAssistantMessage([fauxText("fixture reply")])]);
    const text = "background input with Host admission";
    const job = { jobId: "fixture-job", executionId: "fixture-execution", ownerSessionId: owner.sessionId,
      projectId: "project-1", conversationId: "fixture-conversation", piSessionId: owner.sessionId, turnId: "fixture-turn",
      prompt: text, rawInputHash: hashRawInput(text), submittedInputHash: hashSubmittedInput(text), submittedInput: { text, images: [] } };
    const requestId = randomUUID();
    let stop = () => {};
    const done = new Promise((resolveDone, rejectDone) => {
      stop = owner.onEvent((event) => {
        if (event.requestId !== requestId) return;
        if (event.type === "prompt_error") rejectDone(new Error(event.errorMessage));
        if (event.type === "prompt_done") resolveDone();
      });
    });
    const stages = [];
    try {
      await daemonOptions.runBackgroundInput({ binding: { sessionId: owner.sessionId, projectId: job.projectId, conversationId: job.conversationId },
        session: { authoritativeHostSession: owner }, job,
        async bindActualInput() { stages.push("bound"); assert.equal(faux.getPendingResponseCount(), 1); },
        async confirmAccepted(receipt) { stages.push("confirmed"); assert.equal(receipt.sessionId, owner.sessionId); assert.equal(faux.getPendingResponseCount(), 1); },
        async invoke() { await owner.send({ type: "prompt", message: text, requestId }); await done; },
      });
      assert.deepEqual(stages, ["bound", "confirmed"]);
      assert.equal(faux.getPendingResponseCount(), 0);
    } finally { stop(); await owner.inner.setModel(original); }
  });

  await t.test("the real Host model catalog follows owner settings and rejects a different owner", async () => {
    const scope = { ownerSessionId: owner.sessionId, projectId: "project-1", conversationId: stored.summary.id };
    const invoke = (request, admittedOwner = owner.sessionId) => daemonOptions.invokeSynchronous("models", [request], context(admittedOwner));
    const catalog = await invoke({ operation: "snapshot", scope });
    assert.ok(catalog.models.length, "the offline Host fixture has an authenticated provider");
    assert.ok(catalog.defaultModel);
    assert.ok(catalog.models.every((model) => !Object.hasOwn(model, "baseUrl") && !Object.hasOwn(model, "headers") && !Object.hasOwn(model, "auth")));
    const model = catalog.models.find((entry) => entry.provider === catalog.defaultModel.provider && entry.id === catalog.defaultModel.id);
    const updated = await invoke({ operation: "setDefaults", scope, expectedRevision: catalog.revision,
      model: catalog.defaultModel, reasoningLevel: model.reasoningLevels[0] });
    assert.deepEqual(updated.defaultModel, catalog.defaultModel);
    assert.equal(updated.defaultReasoningLevel, model.reasoningLevels[0]);
    await assert.rejects(invoke({ operation: "snapshot", scope }, "another-owner"), /does not match its Host admission/u);
    await assert.rejects(invoke({ operation: "snapshot", scope: { ...scope, conversationId: "not-a-conversation" } }), /no durable Host owner/u);
  });

  await t.test("external module imports use their exact Host project and owner grant", async () => {
    const modulePath = join(workspace, "plugin.mjs"), denied = join(forbidden, "plugin.mjs");
    writeFileSync(modulePath, "export default 1\n"); writeFileSync(denied, "export default 2\n");
    const request = { packageContentHash: archive.packageContentHash, projectId: "project-1", conversationId: stored.summary.id,
      targetPath: modulePath, parentPath: join(sourceRoot, "plugins", "fixture.txt") };
    const invoke = (payload, admittedOwner = owner.sessionId) => daemonOptions.invokeSynchronous("integrity.authorizeExternal", [payload], context(admittedOwner));
    assert.equal((await invoke(request)).contentHash, `sha256:${createHash("sha256").update("export default 1\n").digest("hex")}`);
    await assert.rejects(invoke({ ...request, targetPath: denied }), /outside the current Host authorization/u);
    await assert.rejects(invoke({ ...request, conversationId: "another-conversation" }), /does not belong to its Host owner/u);
    await assert.rejects(invoke({ ...request, packageContentHash: `sha256:${"b".repeat(64)}` }), /Invalid OhMyGame external module request/u);
  });

  let otherOwner;
  await t.test("another real owner cannot access the existing conversation and a failed project drain preserves its ledger", async () => {
    assert.ok(stored, "conversation setup must complete before isolation checks");
    const other = await openOwner(otherCwd, "other game owner");
    otherOwner = other;
    const before = forwarded.length;
    await assert.rejects(dispatch(`/projects/project-1/conversations/${stored.summary.id}`, { session: other }), /unique authorized owner|another durable owner/u);
    assert.equal(forwarded.length, before);
    const transcript = readFileSync(stored.sessionPath, "utf8");
    failProjectDrain = true;
    await assert.rejects(dispatch("/projects/project-1?keep=1", { method: "DELETE" }), /project drain is unconfirmed/u);
    failProjectDrain = false;
    assert.equal(readFileSync(stored.sessionPath, "utf8"), transcript);
    await assert.rejects(dispatch("/projects/project-1", { method: "DELETE" }), /different keep-files intent|another owner, workspace or keep-files intent/u);
  });

  await t.test("all and single-module startup retain the same imported identity and foreign route identities fail", async () => {
    const first = rpc.getLiveModePackSnapshot(owner.sessionId);
    globalThis.__piStartupConfig = parseStartupConfig("module:custom.ohmygame");
    assert.equal((await dispatch("/health")).status, 200);
    assert.deepEqual(rpc.getLiveModePackSnapshot(owner.sessionId), first);
    const singleCwd = join(root, "single-mode-owner"); mkdirSync(singleCwd);
    const single = await openOwner(singleCwd, "single-mode game owner");
    assert.equal((await dispatch("/health", { session: single })).status, 200);
    assert.deepEqual(rpc.getLiveModePackSnapshot(single.sessionId), first);
    assert.deepEqual([...single.inner.getActiveToolNames()].sort(), [...owner.inner.getActiveToolNames()].sort());
    await assert.rejects(dispatch("/health", { runtimeId: "course-builder" }), /authenticated mode session/u);
    await assert.rejects(dispatch("/health", { modeIdentity: { ...identity, moduleId: "custom.other" } }), /active package/u);
    await assert.rejects(dispatch("/health", { packageRoot: forbidden }), /active package/u);
    assert.equal(acquired.filter((item) => item.sessionId === owner.sessionId).length, 1);
  });

  await t.test("project deletion retries its confirmed owner drain and retains the keep-files intent", async () => {
    await assert.rejects(dispatch("/projects/project-1?keep=1", { method: "DELETE" }), /completion receipt is pending/u);
    assert.equal(existsSync(projectFile), false);
    assert.equal(existsSync(stored.sessionPath), false);
    await assert.rejects(dispatch("/projects/project-1?keep=1", { method: "DELETE", session: otherOwner }), /another Host request/u);
    failProjectCompletion = false;
    const result = await dispatch("/projects/project-1?keep=1", { method: "DELETE" });
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { movedTo: workspace });
    assert.equal(existsSync(projectFile), false);
    assert.equal(existsSync(workspace), true);
    assert.equal(existsSync(stored.sessionPath), false);
    assert.equal(projectDeleteCalls, 1, "a confirmed upstream DELETE is not replayed after a lost completion receipt");
  });

  await t.test("an exact durable delete can complete after the Worker removed its project and the Host restarted", async () => {
    const projectId = "interrupted-project";
    const preserved = join(cwd, "preserved-game");
    mkdirSync(preserved);
    const game = join(preserved, "index.html");
    writeFileSync(game, "<title>Kept game</title>");
    const directory = join(agent, "ohmygame", "conversation-bindings", "project-deletions");
    mkdirSync(directory, { recursive: true });
    const recordFile = join(directory, `${createHash("sha256").update(projectId).digest("hex")}.json`);
    writeFileSync(recordFile, JSON.stringify({
      version: 1, projectId, deletionId: randomUUID(), workspacePath: preserved, keepWorkspace: true,
      inventoried: true, phase: "project_delete_requested", entries: [], ownerReceipts: [],
      initiator: { ownerSessionId: owner.sessionId, profileId: snapshot.profileId, packageContentHash: archive.packageContentHash },
    }));
    const path = `/projects/${projectId}`;
    const workerCalls = projectDeleteCalls;
    await assert.rejects(dispatch(path + "?keep=1", { method: "DELETE", session: otherOwner }), /another Host request/u);
    await assert.rejects(dispatch(path, { method: "DELETE" }), /different keep-files intent/u);
    assert.equal((await dispatch(path + "?keep=1", { method: "DELETE" })).status, 204);
    assert.equal((await dispatch(path + "?keep=1", { method: "DELETE" })).status, 204);
    assert.equal(JSON.parse(readFileSync(recordFile, "utf8")).phase, "deleted");
    assert.equal(readFileSync(game, "utf8"), "<title>Kept game</title>");
    assert.equal(projectDeleteCalls, workerCalls);
  });

  await t.test("concurrent retries confirm a lost Worker delete reply and release its existing fence", async () => {
    const storage = join(data, "projects", lostDeletionId);
    mkdirSync(join(storage, "workspace"), { recursive: true });
    writeFileSync(join(storage, "project.json"), JSON.stringify({ version: 2, id: lostDeletionId }));
    writeFileSync(join(storage, "workspace", "index.html"), "<title>Keep it</title>");
    const path = `/projects/${lostDeletionId}?keep=1`, workerCalls = projectDeleteCalls;
    await assert.rejects(dispatch(path, { method: "DELETE" }), /lost the successful Worker reply/u);
    assert.equal(deletionReceipts.has(lostDeletionId), true);
    const [a, b] = await Promise.all([dispatch(path, { method: "DELETE" }), dispatch(path, { method: "DELETE" })]);
    assert.equal(a.status, 204);
    assert.equal(b.status, 204);
    assert.equal(projectDeleteCalls, workerCalls + 1);
    assert.equal(deletionReceipts.has(lostDeletionId), false);
    assert.equal(readFileSync(join(data, "removed-projects", lostDeletionId, "kept-game", "index.html"), "utf8"), "<title>Keep it</title>");
  });

  await t.test("a closed workspace permits switching packages after active work finishes while its Pi chat stays alive", async () => {
    globalThis.__piStartupConfig = parseStartupConfig("all");
    const nextEntry = file(entry.path, "export const routes = { gateway: { GET: () => Response.json({ fixture: 'next' }) } };\nexport const extensions = {};\n");
    const nextManifest = file(manifest.path, JSON.stringify({
      format: "pi-own-portable-runtime/v1", moduleId: "ohmygame", entry: "index.mjs", routes: ["gateway"], extensionEntries: {}, hostCapabilities: [], platformImports: [],
      files: [nextEntry, source].map((item) => ({ path: item.path.slice("assets/fixture-runtime/".length), bytes: item.bytes, contentHash: item.contentHash })),
    }));
    const next = createPortableModePackage({ moduleId: "custom.next-game", definition: { ...archive.definition, modePackId: "custom.next-game" },
      resources: [], files: [nextEntry, source, nextManifest, html, bootstrap], frontend: archive.frontend,
      runtimeAssets: ["harness", "route-validation"].map((kind) => ({ kind, id: "ohmygame", version: "1.0.0", entry: nextEntry.path, contentHash: nextEntry.contentHash, files: runtimeFiles })),
      projectCapabilities: [], targetPlatform: { os: process.platform, arch: process.arch }, externalDependencies: [] });
    await importPortableModePackage(next, cwd);
    const { snapshot: nextSnapshot } = await new ModePackStore().resolve("custom.next-game", cwd);
    const id = rpc.createPersistedGenericSession(cwd, "new game owner", nextSnapshot);
    const nextOwner = (await rpc.startRpcSession(id, await resolveSessionPath(id), undefined)).session;
    owners.push(nextOwner);
    const nextRoot = join(portableModePackageDirectory(next.packageContentHash), "assets", "fixture-runtime", "upstream");
    const nextIdentity = { modePackId: "custom.next-game", moduleId: "custom.next-game", packageContentHash: next.packageContentHash };
    assert.equal(rpc.getLiveModePackSnapshot(id).packageContentHash, next.packageContentHash);
    assert.equal(activePortableModePackageManifestForSnapshot(rpc.getLiveModePackSnapshot(id))?.moduleId, nextIdentity.moduleId);
    await assert.rejects(dispatch("/health", { session: nextOwner, modeIdentity: nextIdentity, packageRoot: nextRoot }), /still running project work/u);
    assert.equal(daemonCloses, 0);
    hasBackgroundJobs = false;
    assert.equal((await dispatch("/health", { session: nextOwner, modeIdentity: nextIdentity, packageRoot: nextRoot })).status, 200);
    assert.equal(owner.isAlive(), true);
    assert.ok(releases.some((lease) => lease.sessionId === owner.sessionId));
    assert.equal(schedulerStops, 1);
    assert.equal(daemonCloses, 1);
    assert.ok(releases.some((lease) => lease.sessionId.startsWith("host-scheduler-") && lease.reason === "package-switch"));
    let resumeStop;
    schedulerStopGate = new Promise((resolveStop) => { resumeStop = resolveStop; });
    await nextOwner.shutdown();
    for (let i = 0; i < 100 && schedulerStops < 2; i++) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 10));
    }
    assert.equal(schedulerStops, 2, "last-owner drain should stop a scheduler with no jobs");
    const replacementId = rpc.createPersistedGenericSession(cwd, "concurrent game owner", nextSnapshot);
    const replacement = (await rpc.startRpcSession(replacementId, await resolveSessionPath(replacementId), undefined)).session;
    owners.push(replacement);
    const dispatchWhileStopping = dispatch("/health", { session: replacement, modeIdentity: nextIdentity, packageRoot: nextRoot });
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    assert.ok(!acquired.some((lease) => lease.sessionId === replacementId), "new owners wait until scheduler cleanup completes");
    schedulerStopGate = undefined;
    resumeStop();
    assert.equal((await dispatchWhileStopping).status, 200);
    assert.ok(releases.some((lease) => lease.sessionId.startsWith("host-scheduler-") && lease.reason === "background-idle"),
      "an idle runtime with no jobs must not retain the game worker");
  });
});
