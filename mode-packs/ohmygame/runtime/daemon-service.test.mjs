import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createOhMyGameDaemonService, daemonEnvironment } from "./daemon-service.mjs";
import { stageLifecycleTestSource } from "./lifecycle-test-fixture.mjs";

async function removeTemporary(directory) {
  const root = await realpath(tmpdir());
  const target = await realpath(directory);
  const relative = path.relative(root, target);
  assert.ok(relative && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`), target);
  assert.ok(path.basename(target).startsWith("pi-own-ohmygame-test-"));
  await rm(target, { recursive: true, force: true });
}

test("daemon environment isolates Host homes and credentials while retaining safe OS toolchains", () => {
  const data = path.resolve("mode-data");
  const env = daemonEnvironment(data, { OPENAI_API_KEY: "host-secret", ANTHROPIC_API_KEY: "host-secret", NODE_OPTIONS: "--import secret.mjs", HOME: "host", USERPROFILE: "host", PATH: "host", PI_CODING_AGENT_DIR: "host" });
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.HOME, path.join(data, "home"));
  assert.equal(env.PI_CODING_AGENT_DIR, path.join(data, "pi-agent"));
  assert.equal(env.PATH, path.dirname(process.execPath));

  const agentRoot = path.resolve("host-agent-dir");
  const gitBin = path.resolve("toolchain-git", "cmd");
  const sysRoot = path.resolve("win-root");
  const withTools = daemonEnvironment(data, {
    SystemRoot: sysRoot,
    PROGRAMFILES: path.resolve("program-files"),
    PI_CODING_AGENT_DIR: agentRoot,
    PATH: [path.join(agentRoot, "bin"), gitBin, "relative/unsafe"].join(path.delimiter),
  });
  const parts = withTools.PATH.split(path.delimiter);
  assert.ok(parts.includes(path.join(sysRoot, "System32")));
  assert.ok(parts.includes(gitBin));
  assert.equal(parts.some((entry) => entry.includes("host-agent-dir") || entry.includes("relative")), false);
  assert.equal(withTools.PROGRAMFILES, path.resolve("program-files"));
});

test("disabled Host maintenance reports missing proofs without startup, journal writes or repeated issues", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "pi-own-ohmygame-test-"));
  t.after(() => removeTemporary(directory));
  const diagnostics = [];
  const disabled = { enabled: false, packageContentHash: `sha256:${"a".repeat(64)}`,
    missingProofs: ["all-reference-writer-barriers", "crash-quiescence-and-recovery-loader"] };
  const dataDirectory = path.join(directory, "data");
  const service = createOhMyGameDaemonService({ sourceRoot: path.join(directory, "source"), dataDirectory,
    projectMaintenanceDisabled: disabled, logger: (entry) => diagnostics.push(entry) });
  try {
    const expected = structuredClone(disabled);
    disabled.missingProofs.length = 0;
    for (let index = 0; index < 3; index++) {
      assert.deepEqual(service.status().checkpointMaintenance, expected);
      assert.equal(service.status().phase, "idle");
      assert.equal(service.status().fenced, false);
    }
    assert.throws(() => service.getProjectMaintenanceAuthority(), { code: "OHMYGAME_PROJECT_MAINTENANCE_DISABLED" });
    assert.throws(() => service.withProjectReferenceMutation("project", () => assert.fail("disabled authority invoked work")), /not configured/u);
    assert.deepEqual(diagnostics, []);
    await assert.rejects(readFile(path.join(dataDirectory, "background-jobs.sqlite")), { code: "ENOENT" });
  } finally { await service.close(); }
});

test("disabled maintenance cannot mask authorization callbacks or a different package", () => {
  const disabled = { enabled: false, packageContentHash: `sha256:${"a".repeat(64)}`, missingProofs: ["all-reference-writer-barriers"] };
  const options = { sourceRoot: path.resolve("package/upstream"), dataDirectory: path.resolve("private-data"), projectMaintenanceDisabled: disabled };
  for (const edit of [{ projectMaintenance: {} }, { projectMaintenanceDisabled: { ...disabled, enabled: true } },
    { projectMaintenanceDisabled: { ...disabled, missingProofs: [] } },
    { projectMaintenanceDisabled: { ...disabled, authorizeProject() {} } },
    { workerBootstrapData: { portableIntegrity: { descriptor: { packageContentHash: `sha256:${"b".repeat(64)}` } } } }]) {
    assert.throws(() => createOhMyGameDaemonService({ ...options, ...edit }), /explicit missing Host proofs/u);
  }
});

test("production Worker integrity requires a Host data URL and the exact package Worker entry", async () => {
  const options = { sourceRoot: path.resolve("integrity-package/upstream"), dataDirectory: path.resolve("integrity-private-data"), requireWorkerIntegrity: true };
  assert.throws(() => createOhMyGameDaemonService(options), /Host-verified integrity preload/u);
  const entry = new URL("./daemon-worker.mjs", import.meta.url);
  const { fileURLToPath } = await import("node:url");
  const descriptor = { packageRoot: path.resolve(fileURLToPath(new URL("../", import.meta.url))), packageContentHash: `sha256:${"a".repeat(64)}` };
  const workerEntrypoint = new URL("data:text/javascript,void%200");
  assert.throws(() => createOhMyGameDaemonService({ ...options, workerEntrypoint, workerBootstrapData: { portableIntegrity: { descriptor, entry: path.resolve("wrong-worker.mjs") } } }), /exact Worker package identity/u);
  const service = createOhMyGameDaemonService({ ...options, workerEntrypoint, workerBootstrapData: { portableIntegrity: { descriptor, entry: fileURLToPath(entry) } } });
  assert.equal(service.status().phase, "idle");
  await service.close();
});

async function fixture(t, appOptions = {}, serviceOptions = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "pi-own-ohmygame-test-"));
  const sourceRoot = path.join(directory, "source");
  await mkdir(path.join(sourceRoot, "dist", "daemon"), { recursive: true });
  await writeFile(path.join(sourceRoot, "dist", "daemon", "app.js"), `import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
export function createApp(options) {
  let activePrompt;
  class Manager {
    constructor(_events, settings) { this.settings = settings; }
    async prompt(project, conversation) {
      globalThis.__PI_OWN_OHMYGAME_ADMISSION__.bindTurn(project, conversation, 'fixture-turn');
      this.session = await this.settings.createSession(project, conversation);
      const result = this.session.prompt('active work', {ohMyGameTurnId:'fixture-turn'});
      return { turnId: 'fixture-turn', result };
    }
    async cancel() { await this.session?.abort(); }
    async release() {
      if (!this.session) return;
      this.session.sessionManager?.appendCustomEntry('ohmygame-turn-end', {closed:true});
      await this.session.dispose();
      this.session = undefined;
    }
    async close() { await this.cancel(); await activePrompt; await this.release(); }
  }
  const manager = globalThis.__PI_OWN_OHMYGAME_LIFECYCLE__.createAgentManager(Manager, {}, {createSession:options.createSession});
  const requestHooks = [];
  const server = http.createServer((request, response) => {
    const handle = async () => {
    if (request.headers.authorization !== 'Bearer ' + options.accessToken) { response.writeHead(401); response.end(); return; }
    if (request.url === '/projects/project/conversations/conversation/turns') {
      const run = await manager.prompt({id:'project'}, {summary:{id:'conversation'}});
      activePrompt = run.result;
    }
    if (request.url === '/spawn-crash') {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio:'ignore',windowsHide:true});
      await once(child, 'spawn');
      await writeFile(options.testChildPidPath, String(child.pid));
      child.unref();
    }
    if (request.url === '/projects/project') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({id:'project',workspacePath:options.testWorkspace,preview:{status:'ready',url:'http://127.0.0.1:45555/'}}));
      return;
    }
    if (request.url === '/playtest') {
      try {
        const driver = options.createOwnedPlaytestDriver('project', 'project:conversation');
        const result = await driver.request({operation:'open',target:{runtime:'web',url:'http://127.0.0.1:45555/play'}});
        response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(result));
      } catch (error) { response.writeHead(500, {'content-type':'application/json'}); response.end(JSON.stringify({error:error.message})); }
      return;
    }
    if (request.url === '/events') { response.writeHead(200, {'content-type':'text/event-stream'}); response.write('data: ready\\n\\n'); return; }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ tag: options.testTag, home: process.env.HOME, hasHostKey: Boolean(process.env.OPENAI_API_KEY), pluginFrameAncestors: options.pluginFrameAncestors }));
    if (request.url === '/crash' || request.url === '/spawn-crash') setTimeout(() => process.exit(17), 10);
    if (request.url === '/late-error') setTimeout(() => { throw new Error('late Worker failure sentinel'); }, 10);
    };
    let index = 0;
    const next = () => {
      const hook = requestHooks[index++];
      if (hook) hook({headers:request.headers,url:request.url,method:request.method,raw:request}, {raw:response}, next);
      else void handle().catch(error => {response.writeHead(500);response.end(error.stack);});
    };
    next();
  });
  return { server, addHook(name, hook) { if(name==='onRequest') requestHooks.push(hook); }, async listen({host,port}) {
    if (options.testStartupDelay) await new Promise(resolve => setTimeout(resolve, options.testStartupDelay));
    server.listen(port,host); await once(server,'listening');
  }, async close() {
    if (options.testHangClose) await new Promise(() => {});
    await manager.close();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    if (options.testCloseFailure) throw new Error('fixture close failed');
  } };
}`);
  const logs = [];
  const service = createOhMyGameDaemonService({ sourceRoot, dataDirectory: path.join(directory, "mode-data"), appOptions: { ...appOptions, testChildPidPath: path.join(directory, "child.pid"), testWorkspace: directory }, shutdownTimeoutMs: 1000, ...serviceOptions, logger: (entry) => logs.push(entry) });
  t.after(async () => {
    try { await service.close(); }
    catch (error) {
      assert.equal(service.status().fenced, true, `unexpected fixture cleanup failure: ${error.message}`);
      assert.match(error.message, /fenced|termination|unconfirmed|cleanup failed/u);
    } finally { await removeTemporary(directory); }
  });
  return { service, logs, directory };
}

test("the daemon binds and drains a worker playtest through the owning Host lease", async (t) => {
  const actions = [];
  const { service, directory } = await fixture(t, {}, {
    frontendRoot: path.resolve("fixture-frontend"),
    authorizePlaytestBinding(binding) { return binding.sessionId === "owner"; },
    assertPlaytestProject(binding, project) {
      assert.equal(binding.projectId, "project");
      assert.equal(project.workspacePath, directory);
    },
    async startPlaytestHelper() {
      return {
        async request(request) {
          actions.push(request.operation);
          if (request.operation === "open") return { operation: "open", snapshot: { sessionId: "game-session" } };
          return { operation: request.operation };
        },
        async close() { actions.push("helper-close"); },
      };
    },
  });
  const lease = await service.acquire({ modeId: "ohmygame", sessionId: "owner" });
  service.registerSessionBinding({ sessionId: "owner", projectId: "project", conversationId: "conversation" });
  const response = await lease.gateway(new Request("http://host/playtest"), "/playtest");
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json()).snapshot.sessionId, "game-session");
  assert.equal(service.status().playtests.length, 1);
  await lease.release();
  assert.deepEqual(actions, ["open", "close", "helper-close"]);
  assert.deepEqual(service.status().playtests, []);
});

test("separate selected services isolate requests and release streaming work", async (t) => {
  const one = await fixture(t, { testTag: "one" });
  const two = await fixture(t, { testTag: "two" });
  const first = await one.service.acquire({ modeId: "ohmygame", sessionId: "host-one" });
  const second = await two.service.acquire({ modeId: "ohmygame", sessionId: "host-two" });
  const a = await first.gateway(new Request("http://host/health"), "/health");
  const b = await second.gateway(new Request("http://host/health"), "/health");
  const aJson = await a.json();
  assert.equal(aJson.tag, "one");
  assert.deepEqual(aJson.pluginFrameAncestors, ["http://127.0.0.2:*"]);
  assert.equal((await b.json()).tag, "two");
  await assert.rejects(first.gateway(new Request("http://host/health"), "/health?__piOwnHostSessionId=host-two"), /does not match/u);
  const stream = await first.gateway(new Request("http://host/events"), "/events");
  const reader = stream.body.getReader();
  await reader.read();
  const rejected = assert.rejects(reader.read(), /lease ended|owner-draining/u);
  await first.release();
  await rejected;
  assert.equal(one.service.status().requests, 0);
  assert.equal(one.service.status().lastShutdown.forced, false);
  assert.equal(two.service.status().phase, "running");
  await second.release();
});

test("forced worker termination is reported and fences automatic restart", async (t) => {
  const { service } = await fixture(t, { testHangClose: true }, { shutdownTimeoutMs: 100 });
  const lease = await service.acquire({ modeId: "ohmygame", sessionId: "owner" });
  await assert.rejects(lease.release(), /forced termination.*unconfirmed/u);
  assert.equal(service.status().lastShutdown.forced, true);
  assert.equal(service.status().fenced, true);
  assert.equal(service.status().phase, "failed");
  await assert.rejects(service.acquire({ modeId: "ohmygame", sessionId: "another" }), /automatic restart is fenced/u);
});

test("service close retains pending Host work before a recovered drain permits fenced termination", async (t) => {
  let releaseAbort;
  const abortGate = new Promise((resolve) => { releaseAbort = resolve; });
  const { service } = await fixture(t, { testHangClose: true }, {
    shutdownTimeoutMs: 100,
    async createSession() {
      return { messages: [], sessionManager: { getBranch: () => [], appendCustomEntry() {} }, prompt: async () => {}, abort: async () => abortGate, dispose: async () => {}, subscribe: () => () => {} };
    },
  });
  const lease = await service.acquire({ modeId: "ohmygame", sessionId: "owner" });
  service.registerSessionBinding({ sessionId: "owner", projectId: "project", conversationId: "conversation" });
  await (await lease.gateway(new Request("http://host/projects/project/conversations/conversation/turns", { method: "POST" }), "/projects/project/conversations/conversation/turns")).text();
  await assert.rejects(service.close("pending-test-shutdown"), /drain timed out.*retained/u);
  assert.equal(service.status().fenced, false);
  assert.equal(service.status().bindings, 1);
  assert.equal(service.status().leases, 1);
  assert.equal(service.status().closed, false);
  releaseAbort();
  await assert.rejects(service.close(), /forced shutdown|forced termination|cleanup failed/iu);
  await assert.rejects(service.acquire({ modeId: "ohmygame", sessionId: "another" }), /closed|fenced|shutdown/iu);
});

test("unexpected exit stays fenced after the prior Host session finishes cleanup", async (t) => {
  let releaseAbort;
  const abortGate = new Promise((resolve) => { releaseAbort = resolve; });
  let disposed = false;
  const { service } = await fixture(t, {}, {
    async createSession() {
      return {
        messages: [], sessionManager: { getBranch: () => [], appendCustomEntry: () => "id" },
        prompt: async () => {}, abort: async () => abortGate, dispose: async () => { disposed = true; }, subscribe: () => () => {},
      };
    },
  });
  const original = await service.acquire({ modeId: "ohmygame", sessionId: "owner" });
  const unbind = service.registerSessionBinding({ sessionId: "owner", projectId: "project", conversationId: "conversation" });
  await (await original.gateway(new Request("http://host/projects/project/conversations/conversation/turns", { method: "POST" }), "/projects/project/conversations/conversation/turns")).text();
  await (await original.gateway(new Request("http://host/crash"), "/crash")).text();
  for (let attempt = 0; attempt < 100 && service.status().phase !== "crashed"; attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(service.status().phase, "crashed");
  assert.equal(service.status().fenced, true);
  await assert.rejects(service.acquire({ modeId: "ohmygame", sessionId: "other" }), /automatic restart is fenced/u);
  assert.equal(disposed, false);
  releaseAbort();
  for (let attempt = 0; attempt < 100 && !disposed; attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(disposed, true);
  await assert.rejects(service.acquire({ modeId: "ohmygame", sessionId: "other" }), /automatic restart is fenced/u);
  await assert.rejects(unbind(), /unconfirmed after worker exit/u);
  assert.equal(service.status().bindings, 1);
  await assert.rejects(service.close(), /automatic restart is fenced|unconfirmed after worker exit/u);
});

test("a Worker failure after readiness records the exception and stays fenced", async (t) => {
  const { service, logs } = await fixture(t);
  const lease = await service.acquire({ modeId: "ohmygame", sessionId: "owner" });
  await (await lease.gateway(new Request("http://host/late-error"), "/late-error")).text();
  for (let attempt = 0; attempt < 100 && service.status().phase !== "crashed"; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(service.status().phase, "crashed");
  assert.equal(service.status().fenced, true);
  assert.ok(logs.some((event) => event.event === "worker-error" && event.error === "late Worker failure sentinel"));
});

test("an unexpected Worker exit leaves its controlled subprocess alive and fences replacement", async (t) => {
  const { service, directory, logs } = await fixture(t);
  let childPid;
  try {
    const lease = await service.acquire({ modeId: "ohmygame", sessionId: "spawn-owner" });
    await (await lease.gateway(new Request("http://host/spawn-crash"), "/spawn-crash")).text();
    childPid = Number(await readFile(path.join(directory, "child.pid"), "utf8"));
    assert.ok(Number.isSafeInteger(childPid) && childPid > 0 && childPid !== process.pid);
    for (let attempt = 0; attempt < 100 && service.status().phase !== "crashed"; attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(service.status().phase, "crashed");
    assert.equal(service.status().fenced, true);
    // This PID came from the fixture's sole spawn, which runs no plugin or GUI.
    assert.doesNotThrow(() => process.kill(childPid, 0), "the subprocess survives the Worker that spawned it");
    await assert.rejects(service.acquire({ modeId: "ohmygame", sessionId: "replacement" }), /automatic restart is fenced/u);
    assert.ok(logs.some((entry) => entry.event === "unexpected-exit-fenced"));
  } finally {
    if (childPid) {
      process.kill(childPid);
      let ended = false;
      for (let attempt = 0; attempt < 100 && !ended; attempt++) {
        try { process.kill(childPid, 0); }
        catch (error) { if (error.code !== "ESRCH") throw error; ended = true; }
        if (!ended) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(ended, true, "the controlled subprocess must be confirmed exited before test cleanup");
    }
  }
});

test("startup cancellation, crash fencing and close failure are observable", async (t) => {
  const cancelled = await fixture(t, { testStartupDelay: 3000 });
  const controller = new AbortController();
  const starting = cancelled.service.acquire({ modeId: "ohmygame", sessionId: "cancelled", signal: controller.signal });
  controller.abort(new Error("cancel startup"));
  await assert.rejects(starting, /cancel|before ready/u);
  assert.equal(cancelled.service.status().leases, 0);
  assert.equal(cancelled.service.status().workerId, undefined);
  const crashed = await fixture(t);
  const original = await crashed.service.acquire({ modeId: "ohmygame", sessionId: "crash" });
  await (await original.gateway(new Request("http://host/crash"), "/crash")).text();
  for (let attempt = 0; attempt < 100 && crashed.service.status().phase !== "crashed"; attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(crashed.service.status().phase, "crashed");
  await assert.rejects(original.gateway(new Request("http://host/health"), "/health"), /unavailable/u);
  assert.equal(crashed.service.status().fenced, true);
  await assert.rejects(crashed.service.acquire({ modeId: "ohmygame", sessionId: "recovered" }), /automatic restart is fenced/u);
  await assert.rejects(original.release(), /automatic restart is fenced/u);
  const failed = await fixture(t, { testCloseFailure: true });
  const bad = await failed.service.acquire({ modeId: "ohmygame", sessionId: "bad-close" });
  await assert.rejects(bad.release(), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.ok(error.errors.some((cause) => /fixture close failed/u.test(cause.message)));
    assert.ok(error.errors.some((cause) => /automatic restart is fenced/u.test(cause.message)));
    return true;
  });
  assert.equal(failed.service.status().fenced, true);
  assert.equal(failed.service.status().workerId, undefined);
  assert.match(failed.service.status().error, /automatic restart is fenced/u);
  assert.ok(failed.logs.some((entry) => entry.event === "stopped"));
});

test("concurrent final owner leases preserve authorization until active work and checkpoint closure finish", async (t) => {
  let finish;
  const work = new Promise((resolve) => { finish = resolve; });
  const writes = [];
  let disposed = false;
  const manager = { getBranch: () => [], appendCustomEntry: (type, data) => { writes.push({ type, data }); return "final"; } };
  const { service, logs } = await fixture(t, {}, {
    async createSession() {
      return {
        get messages() { if (disposed) throw new Error("disposed session getter"); return []; },
        sessionManager: manager,
        prompt: async () => work,
        abort: async () => { finish(); },
        dispose: async () => { disposed = true; },
        subscribe: () => () => {},
      };
    },
  });
  const [one, two] = await Promise.all([service.acquire({ modeId: "ohmygame", sessionId: "owner" }), service.acquire({ modeId: "ohmygame", sessionId: "owner" })]);
  service.registerSessionBinding({ sessionId: "owner", projectId: "project", conversationId: "conversation" });
  assert.equal((await one.gateway(new Request("http://host/projects/project/conversations/conversation/turns", { method: "POST" }), "/projects/project/conversations/conversation/turns")).status, 200);
  await Promise.all([one.release(), two.release()]);
  assert.deepEqual(writes, [{ type: "ohmygame-turn-end", data: { closed: true } }]);
  assert.equal(disposed, true);
  assert.equal(service.status().leases, 0);
  assert.equal(service.status().bindings, 0);
  assert.equal(service.status().workerId, undefined);
  assert.equal(logs.filter((entry) => entry.event === "stopped").length, 1);
});

test("real upstream daemon handles project and canvas operations with isolated concurrent leases", { skip: !process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT, timeout: 60_000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "pi-own-ohmygame-test-"));
  const sourceRoot = await stageLifecycleTestSource(process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT, path.join(directory, "source"));
  const logs = [];
  const factory = path.join(directory, "fake-session.mjs");
  await writeFile(factory, `import { appendFile } from 'node:fs/promises';
export async function createSession(project, conversation) {
  await appendFile(${JSON.stringify(path.join(directory, "sessions.jsonl"))}, JSON.stringify({ projectId: project.id, conversationId: conversation.summary.id, home: process.env.HOME, apiKey: process.env.OPENAI_API_KEY }) + '\\n');
  return { messages: [], sessionManager:{getBranch:()=>[],appendCustomEntry:()=>''}, prompt: async () => {}, abort: async () => {}, dispose: async () => {}, subscribe: () => () => {} };
}`);
  const service = createOhMyGameDaemonService({ sourceRoot, dataDirectory: path.join(directory, "mode-data"), sessionBrokerModule: factory, logger: (entry) => logs.push(entry) });
  t.after(async () => { await service.close(); await removeTemporary(directory); });
  assert.equal(service.status().phase, "idle");
  await assert.rejects(service.acquire({ modeId: "general", sessionId: "other" }), /explicit game mode/u);
  assert.equal(service.status().phase, "idle");
  const [one, two] = await Promise.all([service.acquire({ modeId: "ohmygame", sessionId: "one" }), service.acquire({ modeId: "ohmygame", sessionId: "two" })]);
  assert.equal(service.status().leases, 2);
  assert.equal(logs.filter((entry) => entry.event === "ready").length, 1);
  const call = (lease, method, endpoint, body) => lease.gateway(new Request(`http://host/api/ohmygame/gateway${endpoint}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }), endpoint);
  const health = await call(one, "GET", "/health?sessionId=one");
  assert.deepEqual(await health.json(), { status: "ok" });
  const plugin = await call(one, "GET", "/plugins/ohmygame%2Ftaptap-maker/icon");
  assert.equal(plugin.status, 200, await plugin.clone().text());
  assert.equal(plugin.headers.get("content-type"), "image/svg+xml");
  const model = await call(one, "PUT", "/settings/models/providers/meshy/models/vendor%2Fmodel", {});
  assert.equal(model.status, 404);
  assert.deepEqual(await model.json(), { error: "3D model not found" });
  const created = await call(one, "POST", "/projects", { name: "Gateway test", type: "general" });
  assert.equal(created.status, 201, await created.clone().text());
  const project = await created.json();
  assert.ok(project.workspacePath.startsWith(path.join(directory, "mode-data")));
  const listed = await call(two, "GET", "/projects");
  assert.ok((await listed.json()).some((entry) => entry.id === project.id));
  const workspace = await call(one, "GET", `/projects/${project.id}/canvas/workspace`);
  assert.equal(workspace.status, 200, await workspace.clone().text());
  const document = await call(one, "POST", `/projects/${project.id}/canvas/documents`, { title: "Test design" });
  assert.equal(document.status, 201, await document.clone().text());
  const board = await call(two, "POST", `/projects/${project.id}/canvas/boards`, { name: "Assets" });
  assert.equal(board.status, 201, await board.clone().text());
  const conversationResponse = await call(one, "POST", `/projects/${project.id}/conversations`, {});
  assert.equal(conversationResponse.status, 201, await conversationResponse.clone().text());
  const conversation = await conversationResponse.json();
  service.registerSessionBinding({ sessionId: "one", projectId: project.id, conversationId: conversation.id });
  const turn = await call(one, "POST", `/projects/${project.id}/conversations/${conversation.id}/turns`, { prompt: "Fake session only" });
  assert.equal(turn.status, 202, await turn.clone().text());
  for (let attempt = 0; attempt < 100; attempt++) {
    try { if ((await readFile(path.join(directory, "sessions.jsonl"), "utf8")).includes(project.id)) break; }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const session = JSON.parse((await readFile(path.join(directory, "sessions.jsonl"), "utf8")).trim());
  assert.equal(session.projectId, project.id);
  assert.equal(session.conversationId, conversation.id);
  assert.equal(session.apiKey, undefined);
  assert.equal(session.home, path.join(directory, "mode-data", "home"));
  assert.ok(!JSON.stringify(logs).includes("Bearer"));
  await one.release();
  assert.equal(service.status().phase, "running");
  await assert.rejects(one.gateway(new Request("http://host/health"), "/health"), /unavailable/u);
  assert.equal((await call(two, "GET", "/health")).status, 200);
  await two.release();
  assert.equal(service.status().phase, "idle");
  assert.equal(service.status().workerId, undefined);
  assert.equal(logs.filter((entry) => entry.event === "stopped").length, 1);
});

test("real upstream daemon sends prompts only through its explicitly bound Host broker", { skip: !process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT, timeout: 60_000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "pi-own-ohmygame-test-"));
  const sourceRoot = await stageLifecycleTestSource(process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT, path.join(directory, "source"));
  const calls = [];
  const service = createOhMyGameDaemonService({
    sourceRoot,
    dataDirectory: path.join(directory, "mode-data"),
    logger: () => {},
    async createSession(binding) {
      calls.push({ operation: "create", sessionId: binding.sessionId, projectId: binding.projectId, conversationId: binding.conversationId });
      return {
        messages: [],
        sessionManager: { getBranch: () => [] },
        async prompt(prompt) { calls.push({ operation: "prompt", prompt }); },
        async abort() { calls.push({ operation: "abort" }); },
        async dispose() { calls.push({ operation: "dispose" }); },
        subscribe: () => () => {},
      };
    },
  });
  t.after(async () => { await service.close(); await removeTemporary(directory); });
  const lease = await service.acquire({ modeId: "ohmygame", sessionId: "exact-host-owner" });
  const call = (method, endpoint, body) => lease.gateway(new Request(`http://host${endpoint}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }), endpoint);
  const project = await (await call("POST", "/projects", { name: "Bound IPC", type: "general" })).json();
  const conversation = await (await call("POST", `/projects/${project.id}/conversations`, {})).json();
  const unbind = service.registerSessionBinding({ sessionId: "exact-host-owner", projectId: project.id, conversationId: conversation.id });
  assert.throws(() => service.registerSessionBinding({ sessionId: "other-owner", projectId: project.id, conversationId: "other" }), /no active game-mode lease/u);
  const response = await call("POST", `/projects/${project.id}/conversations/${conversation.id}/turns`, { prompt: "Only the Host factory runs" });
  assert.equal(response.status, 202, await response.clone().text());
  for (let attempt = 0; attempt < 100 && !calls.some((entry) => entry.operation === "prompt"); attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(calls[0], { operation: "create", sessionId: "exact-host-owner", projectId: project.id, conversationId: conversation.id });
  assert.ok(calls.some((entry) => entry.operation === "prompt" && entry.prompt.includes("Only the Host factory runs")));
  await unbind();
  assert.equal(service.status().bindings, 0);
  assert.ok(calls.some((entry) => entry.operation === "abort"));
  assert.ok(calls.some((entry) => entry.operation === "dispose"));
  await lease.release();
  assert.equal(service.status().workerId, undefined);
});
