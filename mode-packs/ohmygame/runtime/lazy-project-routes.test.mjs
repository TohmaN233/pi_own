import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { adaptOhMyGameLazyApp, adaptOhMyGameLazyProjects, adaptOhMyGameLazyPluginSetup, adaptOhMyGameLazyExternalMcp, adaptOhMyGameLazyAssetLibrary } from "./build-lazy-project-overlay.mjs";
import { adaptOhMyGameBackgroundSources } from "./build-background-overlay.mjs";
import { adaptOhMyGameWorkspaceProjects, adaptOhMyGameWorkspaceProjectPlugins, adaptOhMyGameWorkspaceAssetMetadata,
  adaptOhMyGameWorkspaceNotice, adaptOhMyGameWorkspaceCovers } from "./build-workspace-safe-read-overlay.mjs";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const source = process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT ?? path.join(repo, "apps/pi-web/runtime/ohmygame-source/f353687d74adb31044cbeaae5d7a16615be24253");
const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
const setups = ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "cccccccc-cccc-4ccc-8ccc-cccccccccccc", "dddddddd-dddd-4ddd-8ddd-dddddddddddd"];
const current = new AsyncLocalStorage();

test("real upstream routes use owner summaries, read-only covers and revalidated SSE", { timeout: 45_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-own-lazy-routes-"));
  const old = globalThis.__PI_OWN_OHMYGAME_LAZY_PROJECTS__;
  const oldBackground = globalThis.__PI_OWN_OHMYGAME_BACKGROUND__;
  const oldTestNotices = globalThis.__PI_OWN_LAZY_TEST_NOTICES__;
  let app;
  t.after(async () => {
    if (app) await app.close();
    if (old === undefined) delete globalThis.__PI_OWN_OHMYGAME_LAZY_PROJECTS__; else globalThis.__PI_OWN_OHMYGAME_LAZY_PROJECTS__ = old;
    if (oldBackground === undefined) delete globalThis.__PI_OWN_OHMYGAME_BACKGROUND__; else globalThis.__PI_OWN_OHMYGAME_BACKGROUND__ = oldBackground;
    if (oldTestNotices === undefined) delete globalThis.__PI_OWN_LAZY_TEST_NOTICES__; else globalThis.__PI_OWN_LAZY_TEST_NOTICES__ = oldTestNotices;
    const local = path.relative(os.tmpdir(), root);
    assert.ok(local && !path.isAbsolute(local) && !local.startsWith(".."));
    await rm(root, { recursive: true, force: true });
  });
  const upstream = path.join(root, "upstream"), data = path.join(root, "data"), daemon = path.join(upstream, "dist/daemon");
  await cp(path.join(source, "dist"), path.join(upstream, "dist"), { recursive: true });
  await cp(path.join(source, "package.json"), path.join(upstream, "package.json"));
  await symlink(path.join(source, "node_modules"), path.join(upstream, "node_modules"), "junction");
  await symlink(path.join(source, "packages"), path.join(upstream, "packages"), "junction");
  await mkdir(path.join(root, "runtime"));
  for (const name of ["workspace-safe-read.mjs", "lazy-project-authority.mjs", "lazy-project-assets.mjs", "lazy-project-notices.mjs", "lazy-request-lifecycle.mjs", "background-scheduler.mjs"]) await cp(new URL(`./${name}`, import.meta.url), path.join(root, "runtime", name));
  const background = adaptOhMyGameBackgroundSources({ app: await readFile(path.join(daemon, "app.js"), "utf8"), agent: await readFile(path.join(daemon, "agent.js"), "utf8") });
  await writeFile(path.join(daemon, "app.js"), background.app);
  await writeFile(path.join(daemon, "agent.js"), background.agent);
  for (const [name, transform] of Object.entries({
    "app.js": (input) => adaptOhMyGameLazyApp(input).replace('    const notices = new AgentNoticeLog((projectId) => projects.get(projectId)?.name ?? null);',
      '    const notices = new AgentNoticeLog((projectId) => projects.get(projectId)?.name ?? null);\n    globalThis.__PI_OWN_LAZY_TEST_NOTICES__ = notices;'),
    "projects.js": (input) => adaptOhMyGameLazyProjects(adaptOhMyGameWorkspaceProjects(input)),
    "project-plugins.js": adaptOhMyGameWorkspaceProjectPlugins,
    "asset-metadata.js": adaptOhMyGameWorkspaceAssetMetadata,
    "workspace-notice.js": adaptOhMyGameWorkspaceNotice,
    "project-covers.js": adaptOhMyGameWorkspaceCovers,
    "plugin-setup.js": adaptOhMyGameLazyPluginSetup,
    "external-mcp.js": adaptOhMyGameLazyExternalMcp,
    "asset-library.js": adaptOhMyGameLazyAssetLibrary,
  })) {
    const file = path.join(daemon, name);
    await writeFile(file, transform(await readFile(file, "utf8")));
  }
  for (const [index, id] of ids.entries()) {
    const storage = path.join(data, "projects", id), workspace = path.join(storage, "workspace");
    await mkdir(path.join(workspace, ".ohmygame"), { recursive: true });
    await mkdir(path.join(workspace, ".data"));
    await writeFile(path.join(storage, "project.json"), JSON.stringify({ version: 2, id, type: "general", updatedAt: new Date().toISOString() }));
    await writeFile(path.join(storage, "cover.webp"), `legacy-cover-${index}`);
    await writeFile(path.join(workspace, ".ohmygame/settings.json"), JSON.stringify({ version: 1, name: `Secret ${index + 1}` }));
    await writeFile(path.join(workspace, ".data/assets.json"), JSON.stringify({ version: 1, prompts: { "hero.png": `hero ${index}` } }));
  }
  const excludedId = "33333333-3333-4333-8333-333333333333";
  const excluded = path.join(data, "projects", excludedId), outside = path.join(root, "outside");
  await mkdir(path.join(excluded, "workspace"), { recursive: true });
  await mkdir(outside);
  await writeFile(path.join(excluded, "project.json"), JSON.stringify({ version: 2, id: excludedId, type: "general", updatedAt: new Date().toISOString() }));
  await writeFile(path.join(outside, "settings.json"), JSON.stringify({ version: 1, name: "private outside" }));
  await symlink(outside, path.join(excluded, "workspace/.ohmygame"), "junction");
  for (const [index, id] of setups.entries()) {
    const directory = path.join(data, "plugin-setup", id);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "state.json"), JSON.stringify({ ...(index < 2 ? { id } : {}), mode: "create", title: `Setup ${index + 1}`,
      ...(index < 2 ? { projectId: ids[index] } : index === 3 ? { projectId: "44444444-4444-4444-8444-444444444444" } : {}), createdAt: 1, updatedAt: 1 }));
  }
  const setupBefore = await Promise.all(setups.map((id) => readFile(path.join(data, "plugin-setup", id, "state.json"), "utf8")));
  const scopes = new Map([
    ["a", { owner: "A", targets: new Set([ids[0]]), setups: new Set([setups[0]]), adoption: new Set(), active: true, checks: 0, mayCreate: true }],
    ["b", { owner: "B", targets: new Set([ids[1]]), setups: new Set([setups[1]]), adoption: new Set(), active: true, checks: 0, mayCreate: true }],
  ]);
  const externalSessions = new Map(), externalJobs = new Map(), usageIdentities = new WeakMap(), requestLeases = new Set();
  const assertActive = (scope) => { if (!scope?.active) throw new Error("Host scope revoked"); scope.checks++; };
  let due = true;
  const backgroundReceipts = [];
  globalThis.__PI_OWN_OHMYGAME_BACKGROUND__ = {
    async request(operation, args) { return this.call(operation, args); },
    call(operation, args) {
      if (operation === "due") return args.kind === "scheduled" && due ? ["job-1"] : [];
      if (operation === "claim") {
        due = false;
        return { scope: scopes.get("b"), job: { projectId: ids[1], conversationId: "missing-conversation", executionId: "exec-1", claimEpoch: 1, prompt: "resume" } };
      }
      if (operation === "release" || operation === "failed") { backgroundReceipts.push({ operation, ...args }); return true; }
      if (operation === "list") return [];
      throw new Error(`Unexpected fake Host background call: ${operation}`);
    },
    run(claim, operation) { return current.run(claim.scope, operation); },
  };
  globalThis.__PI_OWN_OHMYGAME_LAZY_PROJECTS__ = {
    currentScope: () => current.getStore(),
    runScope: (scope, work) => current.run(scope, work),
    noticeIdentity: (scope) => scope,
    usageIdentity: (scope) => {
      const grant = [...scope.targets].sort().join(",");
      let known = usageIdentities.get(scope);
      if (!known || known.grant !== grant) { known = { grant, identity: {} }; usageIdentities.set(scope, known); }
      return known.identity;
    },
    canViewConversation: (scope, id, conversationId) => !!scope?.active && scope.targets.has(id) && !scope.deniedConversations?.has(conversationId),
    async projectIds(scope) { assertActive(scope); return [...scope.targets]; },
    isVisible: (scope, id) => !!scope?.active && scope.targets.has(id),
    async withProject(scope, id, _purpose, operation) {
      assertActive(scope);
      assert.equal(current.getStore(), scope, "operation retains its original Host request or job claim");
      if (!scope.targets.has(id)) throw new Error("Host denied target");
      const storagePath = path.join(data, "projects", id), record = JSON.parse(await readFile(path.join(storagePath, "project.json"), "utf8"));
      const target = { id, storagePath, workspacePath: record.workspacePath ?? path.join(storagePath, "workspace"), record };
      const result = await operation(target);
      assertActive(scope);
      if (!scope.targets.has(id)) throw new Error("Host revoked target");
      return result;
    },
    async reserveCreated(scope) {
      assertActive(scope);
      if (!scope.mayCreate) throw new Error("Host denied create");
    },
    async approveCreated(scope, target) {
      assertActive(scope);
      if (!scope.mayCreate) throw new Error("Host denied create");
      const record = JSON.parse(await readFile(path.join(target.storagePath, "project.json"), "utf8"));
      assert.equal(record.id, target.id);
      assert.equal(target.workspacePath, record.workspacePath ?? path.join(target.storagePath, "workspace"));
      if (record.workspacePath) assert.ok([...scope.setups].some((id) => path.join(data, "plugin-setup", id, "workspace") === target.workspacePath), "Host must authorize the setup workspace");
      scope.targets.add(record.id);
    },
    async setupIds(scope, filter) {
      assertActive(scope);
      if (!filter.projectId) return [...scope.setups];
      const results = [];
      for (const id of scope.setups) {
        const record = JSON.parse(await readFile(path.join(data, "plugin-setup", id, "state.json"), "utf8"));
        if (record.projectId === filter.projectId) results.push(id);
      }
      return results;
    },
    async withSetup(scope, id, operation) {
      assertActive(scope);
      if (!scope.setups.has(id)) throw new Error("Host denied setup");
      const record = JSON.parse(await readFile(path.join(data, "plugin-setup", id, "state.json"), "utf8"));
      let linkedProjectMissing = false;
      if (record.projectId) {
        try { await readFile(path.join(data, "projects", record.projectId, "project.json")); }
        catch (error) { if (error.code !== "ENOENT") throw error; linkedProjectMissing = true; }
      }
      const result = await operation({ record, linkedProjectMissing, allowAdoption: scope.adoption.has(id) });
      assertActive(scope);
      return result;
    },
    async approveCreatedSetup(scope, target) {
      assertActive(scope);
      const record = JSON.parse(await readFile(path.join(data, "plugin-setup", target.id, "state.json"), "utf8"));
      assert.equal(record.projectId, target.projectId);
      scope.setups.add(target.id);
    },
    async assertExternalSession(scope, id) { assertActive(scope); if (externalSessions.get(id) !== scope) throw new Error("Host denied external MCP session"); },
    async bindExternalSession(scope, id) { assertActive(scope); if (externalSessions.has(id)) throw new Error("External MCP session already bound"); externalSessions.set(id, scope); },
    async releaseExternalSession(scope, id) { assertActive(scope); if (externalSessions.get(id) !== scope) throw new Error("Host denied external MCP session"); externalSessions.delete(id); },
    async beginExternalJob(scope, job) {
      assertActive(scope);
      if (!scope.targets.has(job.projectId)) throw new Error("Host denied external job project");
      const claim = { scope, durableScope: { ...scope, kind: "external-job" }, ...job }; externalJobs.set(job.jobId, claim); return claim;
    },
    async runExternalJob(claim, work) { return current.run(claim.durableScope, work); },
    async finishExternalJob(claim, result) { claim.receipt = result; },
    async assertExternalJob(scope, { jobId }) { assertActive(scope); if (externalJobs.get(jobId)?.scope !== scope) throw new Error("Host denied external job"); },
    async withLibraryMaintenance() { throw new Error("Host denied Library maintenance"); },
    async beginRequest(scope, plan) { assertActive(scope); const lease = { scope, plan, active: true }; requestLeases.add(lease); return lease; },
    async assertRequest(scope, lease) { assertActive(scope); if (!lease.active || lease.scope !== scope) throw new Error("Host request lease is unavailable"); },
    async finishRequest(scope, lease) { if (lease.scope !== scope) throw new Error("Host request lease scope changed"); lease.active = false; requestLeases.delete(lease); },
    async planRequest(scope, request) {
      assertActive(scope);
      if (request.route === "/usage") return { hydrate: [...scope.targets], allConversationsAuthorized: true };
      if (request.route === "/external-mcp") return { hydrate: [], externalMcpAuthorized: true };
      if (request.route?.startsWith("/library/assets")) {
        const aggregate = request.route === "/library/assets" && request.method === "GET" || request.route === "/library/assets/:assetId/references" || request.route === "/library/assets/:assetId" && request.method === "DELETE";
        return { hydrate: aggregate ? [...scope.targets] : [], sharedLibraryAuthorized: scope.sharedLibrary === true,
          includesAllVisibleProjects: aggregate, allProjectReferencesVerified: scope.allProjectReferencesVerified === true };
      }
      const summary = request.method === "GET" && ["/projects/:projectId/cover", "/projects/:projectId/logo"].includes(request.route);
      return { hydrate: request.params?.projectId && !summary ? [request.params.projectId] : [], route: request.route };
    },
    async assertCurrent(scope) { assertActive(scope); },
  };
  const { createApp } = await import(pathToFileURL(path.join(daemon, "app.js")).href);
  const emptyPlugins = path.join(root, "plugins"); await mkdir(emptyPlugins);
  await mkdir(path.join(data, "external-mcp"));
  await writeFile(path.join(data, "external-mcp/settings.json"), JSON.stringify({ version: 1, enabled: true }));
  app = createApp({ dataDirectory: data, piAgentDirectory: path.join(root, "pi"), bundledPluginsDirectory: emptyPlugins, pluginSafeMode: true, lazyProjectHeartbeatMs: 30,
    createSession: async () => { throw new Error("No model should be started"); } });
  let enterSlow, finishSlow;
  const slowEntered = new Promise((resolve) => { enterSlow = resolve; });
  const slowWork = new Promise((resolve) => { finishSlow = resolve; });
  app.post("/test-held-request", async () => { enterSlow(); await slowWork; return { ok: true }; });
  app.get("/test-revoke-before-send", async () => { current.getStore().active = false; return { secret: "must-not-leave" }; });
  app.addHook("onRequest", (request, _reply, done) => current.run(scopes.get(request.headers["x-test-owner"]), done));
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const request = (owner, route, init = {}) => fetch(`${base}${route}`, { ...init, headers: { ...init.headers, "x-test-owner": owner } });

  const aborted = new AbortController();
  const running = request("a", "/test-held-request", { method: "POST", signal: aborted.signal });
  await slowEntered;
  aborted.abort();
  await assert.rejects(running, { name: "AbortError" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok([...requestLeases].some((lease) => lease.plan.route === "/test-held-request"), "disconnect cannot release a running Host request lease");
  finishSlow();
  for (let attempt = 0; [...requestLeases].some((lease) => lease.plan.route === "/test-held-request") && attempt < 100; attempt++) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.equal([...requestLeases].some((lease) => lease.plan.route === "/test-held-request"), false);
  const revokedBeforeSend = await request("a", "/test-revoke-before-send");
  assert.ok(revokedBeforeSend.status >= 400);
  assert.equal((await revokedBeforeSend.text()).includes("must-not-leave"), false);
  scopes.get("a").active = true;

  assert.equal(await readFile(path.join(data, "projects", ids[0], "cover.webp"), "utf8"), "legacy-cover-0");
  assert.deepEqual(await Promise.all(setups.map((id) => readFile(path.join(data, "plugin-setup", id, "state.json"), "utf8"))), setupBefore, "startup does not load or adopt setup sessions");
  assert.equal(await readFile(path.join(data, "projects", ids[1], "workspace/.data/assets.json"), "utf8").then(() => true), true);
  assert.deepEqual((await (await request("a", "/projects")).json()).map((item) => item.name), ["Secret 1"]);
  assert.deepEqual((await (await request("b", "/projects")).json()).map((item) => item.name), ["Secret 2"]);
  assert.equal(await (await request("a", `/projects/${ids[0]}/cover`)).text(), "legacy-cover-0");
  assert.equal(await readFile(path.join(data, "projects", ids[0], "cover.webp"), "utf8"), "legacy-cover-0", "cover read does not migrate");
  const setupList = await request("a", "/plugins/setup-sessions");
  assert.deepEqual((await setupList.json()).map((setup) => setup.id), [setups[0]]);
  const { PluginSetupManager } = await import(pathToFileURL(path.join(daemon, "plugin-setup.js")).href);
  const pluginProject = { id: ids[0], type: "plugin", name: "fixture", updatedAt: new Date().toISOString() };
  const isolatedSetup = new PluginSetupManager(data, path.join(root, "pi"), undefined, undefined, undefined,
    { get: () => pluginProject, hydrate: async () => pluginProject, busy: () => false });
  const pluginTools = await current.run(scopes.get("a"), () => isolatedSetup.agentTools(pluginProject));
  assert.equal(pluginTools.length, 1);
  scopes.get("a").active = false;
  await assert.rejects(current.run(scopes.get("a"), () => pluginTools[0].execute("call", { action: "list" })), /Host scope revoked/u);
  scopes.get("a").active = true;
  assert.equal(await readFile(path.join(data, "plugin-setup", setups[1], "state.json"), "utf8"), setupBefore[1], "another owner's setup was not loaded or modified");
  assert.ok((await request("a", `/plugins/setup-sessions/${setups[1]}`)).status >= 400);
  scopes.get("a").setups.add(setups[1]);
  assert.ok((await request("a", `/plugins/setup-sessions/${setups[1]}`)).status >= 400, "setup permission does not authorize its linked project");
  scopes.get("a").setups.delete(setups[1]);
  assert.equal(await readFile(path.join(data, "plugin-setup", setups[1], "state.json"), "utf8"), setupBefore[1]);
  const unverifiedWorkspace = await request("a", "/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "denied", workspacePath: outside }) });
  assert.ok(unverifiedWorkspace.status >= 400, "Host must verify selected workspace registration");
  const endpoint = JSON.parse(await readFile(path.join(data, "external-mcp/endpoint.json"), "utf8"));
  const external = (owner, session, body) => request(owner, "/external-mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${endpoint.token}`,
    ...(session ? { "mcp-session-id": session } : {}) }, body: JSON.stringify(body) });
  const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "isolated-test", version: "1" } } };
  const startA = await external("a", undefined, initialize), startB = await external("b", undefined, initialize);
  assert.equal(startA.status, 200); assert.equal(startB.status, 200);
  const externalA = startA.headers.get("mcp-session-id"), externalB = startB.headers.get("mcp-session-id");
  const call = (name, args = {}) => ({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } });
  const listingA = JSON.parse((await (await external("a", externalA, call("list_projects"))).json()).result.content[0].text);
  const listingB = JSON.parse((await (await external("b", externalB, call("list_projects"))).json()).result.content[0].text);
  assert.deepEqual(listingA.projects.map((project) => project.name), ["Secret 1"]);
  assert.deepEqual(listingB.projects.map((project) => project.name), ["Secret 2"]);
  const foreignSession = await external("b", externalA, call("list_projects"));
  assert.ok(foreignSession.status >= 400, "MCP session IDs are bound to their Host owner");
  assert.equal((await foreignSession.text()).includes("Secret 1"), false);
  const foreignProject = await (await external("a", externalA, call("open_project", { project: ids[1] }))).json();
  assert.equal(foreignProject.result.isError, true);
  const opened = await (await external("a", externalA, call("open_project", { project: ids[0] }))).json();
  assert.equal(JSON.parse(opened.result.content[0].text).id, ids[0]);
  assert.equal(await readFile(path.join(data, "projects", ids[1], "workspace/.data/assets.json"), "utf8").then(() => true), true, "another owner's external list does not hydrate its project");
  const { ExternalMcpService } = await import(pathToFileURL(path.join(daemon, "external-mcp.js")).href);
  let finishGeneration;
  const generation = new Promise((resolve) => { finishGeneration = resolve; });
  let jobScope;
  const testTool = { name: "generate_image", label: "test image", description: "isolated fake", parameters: { type: "object", properties: {} },
    async execute() { jobScope = current.getStore(); await generation; return { content: [{ type: "text", text: "fake image complete" }] }; } };
  const isolatedService = new ExternalMcpService({ dataDirectory: path.join(root, "external-jobs"), waitMs: 1,
    projects: async () => [{ id: ids[0], name: "Secret 1", type: "general", workspacePath: path.join(data, "projects", ids[0], "workspace") }],
    hydrate: async (id) => id === ids[0] ? { id, name: "Secret 1", type: "general", workspacePath: path.join(data, "projects", id, "workspace") } : undefined,
    tools: async () => [testTool], pluginTools: async () => [], catalog: () => [testTool] });
  await isolatedService.load(); await isolatedService.setEnabled(true); await isolatedService.listening("http://127.0.0.1:1/external-mcp");
  const isolatedToken = JSON.parse(await readFile(path.join(root, "external-jobs/external-mcp/endpoint.json"), "utf8")).token;
  const isolatedCall = (scope, session, body) => current.run(scope, async () => {
    if (session) await globalThis.__PI_OWN_OHMYGAME_LAZY_PROJECTS__.assertExternalSession(scope, session);
    const result = await isolatedService.handle({ authorization: `Bearer ${isolatedToken}`, sessionId: session, body });
    if (!session && result.headers?.["mcp-session-id"]) await globalThis.__PI_OWN_OHMYGAME_LAZY_PROJECTS__.bindExternalSession(scope, result.headers["mcp-session-id"]);
    return result;
  });
  const jobA = (await isolatedCall(scopes.get("a"), undefined, initialize)).headers["mcp-session-id"];
  const jobB = (await isolatedCall(scopes.get("b"), undefined, initialize)).headers["mcp-session-id"];
  await isolatedCall(scopes.get("a"), jobA, call("open_project", { project: ids[0] }));
  const startedJob = await isolatedCall(scopes.get("a"), jobA, call("generate_image"));
  const jobId = /job ([0-9a-f-]{36})/u.exec(startedJob.body.result.content[0].text)?.[1];
  assert.ok(jobId, "fake generation returned an owned background job");
  assert.equal(jobScope?.kind, "external-job", "work runs under the Host durable job claim");
  await assert.rejects(isolatedCall(scopes.get("b"), jobB, call("get_job", { jobId })), /Host denied external job/u);
  scopes.get("a").active = false;
  await assert.rejects(isolatedCall(scopes.get("a"), jobA, call("get_job", { jobId })), /Host scope revoked/u);
  scopes.get("a").active = true;
  finishGeneration();
  const job = externalJobs.get(jobId);
  for (let attempt = 0; !job.receipt && attempt < 50; attempt++) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.equal(job.receipt?.ok, true);
  const finishedJob = await isolatedCall(scopes.get("a"), jobA, call("get_job", { jobId }));
  assert.equal(finishedJob.body.result.content[0].text, "fake image complete");
  await isolatedService.close();
  const denied = await request("a", `/projects/${ids[1]}`);
  assert.ok(denied.status >= 400);
  assert.equal((await denied.text()).includes("Secret 2"), false);
  const deniedCanvas = await request("a", `/projects/${ids[1]}/canvas/workspace`);
  assert.ok(deniedCanvas.status >= 400, "routes registered before the lazy hook must also receive Host admission");
  assert.equal((await deniedCanvas.text()).includes("Secret 2"), false);
  assert.equal((await (await request("a", `/projects/${ids[0]}`)).json()).name, "Secret 1");
  await assert.rejects(readFile(path.join(data, "projects", ids[0], "workspace/.data/assets.json")), { code: "ENOENT" });
  assert.equal(await readFile(path.join(data, "projects", ids[1], "workspace/.data/assets.json"), "utf8").then(() => true), true);
  const backgroundScheduler = await import(pathToFileURL(path.join(root, "runtime/background-scheduler.mjs")).href);
  await backgroundScheduler.startWorkerBackgroundSchedulers();
  backgroundScheduler.stopWorkerBackgroundSchedulers();
  assert.equal(backgroundReceipts[0]?.operation, "release");
  assert.match(backgroundReceipts[0]?.reason, /retained/u);
  await assert.rejects(readFile(path.join(data, "projects", ids[1], "workspace/.data/assets.json")), { code: "ENOENT" }, "background claim hydrates only its own target");

  const { UsageIndex } = await import(pathToFileURL(path.join(daemon, "usage-stats.js")).href);
  const shared = new UsageIndex(() => [...current.getStore().targets].map((id) => ({ id, name: id, storagePath: path.join(data, "projects", id), workspacePath: path.join(data, "projects", id, "workspace") })));
  const [oldA, oldB] = await Promise.all([current.run(scopes.get("a"), () => shared.stats()), current.run(scopes.get("b"), () => shared.stats())]);
  assert.deepEqual(oldA.projects, oldB.projects, "unpatched upstream coalesces concurrent owners into the same result");
  const [usageA, usageB] = await Promise.all([request("a", "/usage"), request("b", "/usage")]);
  assert.deepEqual((await usageA.json()).projects.map((item) => item.id), [ids[0]]);
  assert.deepEqual((await usageB.json()).projects.map((item) => item.id), [ids[1]]);
  assert.ok((await request("a", "/library/assets")).status >= 400, "shared Library needs explicit Host permission");
  assert.ok((await request("a", "/diagnostics/export", { method: "POST" })).status >= 400, "shared diagnostics need explicit Host permission");
  scopes.get("a").sharedLibrary = true; scopes.get("b").sharedLibrary = true;
  const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aU0AAAAASUVORK5CYII=";
  const uploaded = await request("a", "/library/assets", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "fixture.png", image: { mediaType: "image/png", data: image } }) });
  assert.equal(uploaded.status, 201, await uploaded.clone().text());
  const assetId = (await uploaded.json()).id;
  for (const id of ids) await writeFile(path.join(data, "projects", id, "workspace/.ohmygame/assets.json"), JSON.stringify({ version: 1, prompts: {}, libraryAssets: { "hero.png": assetId } }));
  const [libraryA, libraryB] = await Promise.all([request("a", "/library/assets"), request("b", "/library/assets")]);
  assert.deepEqual((await libraryA.json()).find((asset) => asset.id === assetId).projects.map((project) => project.id), [ids[0]]);
  assert.deepEqual((await libraryB.json()).find((asset) => asset.id === assetId).projects.map((project) => project.id), [ids[1]]);
  assert.ok((await request("a", `/library/assets/${assetId}?force=true`, { method: "DELETE" })).status >= 400, "a subset of project references cannot authorize shared deletion");
  assert.equal((await request("b", `/library/assets/${assetId}/content`)).status, 200);
  for (const [owner, projectId, conversationId] of [["a", ids[0], "allowed"], ["b", ids[1], "other"], ["a", ids[0], "restricted"]]) {
    current.run(scopes.get(owner), () => globalThis.__PI_OWN_LAZY_TEST_NOTICES__.event({ type: "agent.completed", projectId, conversationId }));
  }
  scopes.get("a").deniedConversations = new Set(["restricted"]);
  const noticeA = await (await request("a", "/agent-notices")).json(), noticeB = await (await request("b", "/agent-notices")).json();
  assert.deepEqual(noticeA.notices.map(({ seq, conversationId }) => ({ seq, conversationId })), [{ seq: 1, conversationId: "allowed" }]);
  assert.deepEqual(noticeB.notices.map(({ seq, conversationId }) => ({ seq, conversationId })), [{ seq: 1, conversationId: "other" }]);
  assert.equal(noticeA.latestSeq, 1);
  assert.notEqual(noticeA.epoch, noticeB.epoch);

  const streamA = await request("a", "/projects/activity/events"), streamB = await request("b", "/projects/activity/events");
  const aReader = streamA.body.getReader(), bReader = streamB.body.getReader();
  const initialA = await nextActivity(aReader), initialB = await nextActivity(bReader);
  assert.deepEqual(initialA.names.map((item) => item.name), ["Secret 1"]);
  assert.deepEqual(initialB.names.map((item) => item.name), ["Secret 2"]);
  const aBefore = scopes.get("a").checks, bBefore = scopes.get("b").checks;
  const created = await request("a", "/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Created A", type: "general" }) });
  assert.equal(created.status, 201, await created.text());
  const changedA = await nextActivity(aReader);
  assert.deepEqual(new Set(changedA.names.map((item) => item.name)), new Set(["Secret 1", "Created A"]));
  assert.ok(scopes.get("a").checks > aBefore && scopes.get("b").checks > bBefore, "each subscriber is revalidated on notification");
  scopes.get("a").active = false;
  for (;;) {
    const part = await Promise.race([aReader.read(), new Promise((_, reject) => setTimeout(() => reject(new Error("revoked stream did not close")), 5000))]);
    if (part.done) break;
    assert.equal(new TextDecoder().decode(part.value).includes("event: activity"), false, "revoked stream emits no further activity");
  }
  const createdB = await request("b", "/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Created B", type: "general" }) });
  assert.equal(createdB.status, 201, await createdB.text());
  const changedB = await nextActivity(bReader);
  assert.deepEqual(new Set(changedB.names.map((item) => item.name)), new Set(["Secret 2", "Created B"]));
  await bReader.cancel();
  scopes.get("a").active = true;
  scopes.get("a").setups.add(setups[2]);
  assert.ok((await request("a", `/plugins/setup-sessions/${setups[2]}`)).status >= 400, "old setup adoption requires an explicit Host grant");
  assert.equal(await readFile(path.join(data, "plugin-setup", setups[2], "state.json"), "utf8"), setupBefore[2]);
  scopes.get("a").adoption.add(setups[2]);
  const adopted = await request("a", `/plugins/setup-sessions/${setups[2]}`);
  assert.equal(adopted.status, 200, await adopted.text());
  const adoptedRecord = JSON.parse(await readFile(path.join(data, "plugin-setup", setups[2], "state.json"), "utf8"));
  assert.ok(scopes.get("a").targets.has(adoptedRecord.projectId), "Host approved the newly adopted project record");
  scopes.get("a").setups.add(setups[3]);
  assert.ok((await request("a", `/plugins/setup-sessions/${setups[3]}`)).status >= 400, "orphaned project adoption also needs a Host grant");
  assert.equal(await readFile(path.join(data, "plugin-setup", setups[3], "state.json"), "utf8"), setupBefore[3]);
  scopes.get("a").adoption.add(setups[3]);
  const orphan = await request("a", `/plugins/setup-sessions/${setups[3]}`);
  assert.equal(orphan.status, 200, await orphan.text());
  const orphanRecord = JSON.parse(await readFile(path.join(data, "plugin-setup", setups[3], "state.json"), "utf8"));
  assert.ok(scopes.get("a").targets.has(orphanRecord.projectId) && orphanRecord.projectId !== "44444444-4444-4444-8444-444444444444");
});

const carry = new WeakMap();
async function nextActivity(reader) {
  let text = carry.get(reader) ?? "";
  for (;;) {
    const end = text.indexOf("\n\n");
    if (end >= 0) {
      const event = text.slice(0, end); text = text.slice(end + 2); carry.set(reader, text);
      if (event.includes("event: activity\n")) return JSON.parse(event.split("\n").find((line) => line.startsWith("data: ")).slice(6));
      continue;
    }
    const part = await Promise.race([reader.read(), new Promise((_, reject) => setTimeout(() => reject(new Error("timed out waiting for activity")), 5000))]);
    if (part.done) throw new Error("activity stream ended early");
    text += new TextDecoder().decode(part.value);
  }
}
