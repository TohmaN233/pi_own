import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { fork } from "node:child_process";
import { once } from "node:events";
import { createOhMyGameDaemonService } from "./daemon-service.mjs";
import { stageLifecycleTestSource } from "./lifecycle-test-fixture.mjs";

const deferred = () => {
  let resolve;
  const promise = new Promise((finish) => { resolve = finish; });
  return { promise, resolve };
};

for (const failure of ["checkpoint", "turn-end"]) {
  if (failure === "checkpoint") {
    test("the last lease and service close retain a failed checkpoint in an isolated process", { skip: !process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT, timeout: 60_000 }, async () => {
      const child = fork(fileURLToPath(new URL("./drain-checkpoint-failure.fixture.mjs", import.meta.url)), [], { execArgv: [], stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true });
      let directory;
      let result;
      let diagnostics = "";
      child.on("message", (message) => { if (message.type === "directory") directory = message.directory; else if (message.type === "result") result = message; });
      for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { diagnostics = (diagnostics + String(chunk)).slice(-8192); });
      const timer = setTimeout(() => child.kill(), 45_000);
      try {
        const [code] = await once(child, "exit");
        assert.equal(code, 0, result?.error ?? diagnostics);
        assert.equal(result?.ok, true, result?.error ?? diagnostics);
      } finally {
        clearTimeout(timer);
        if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, "exit"); }
        if (directory) {
          const target = await realpath(directory);
          const relative = path.relative(await realpath(tmpdir()), target);
          assert.ok(relative && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
          assert.ok(path.basename(target).startsWith("pi-own-ohmygame-test-"));
          await rm(target, { recursive: true, force: true });
        }
      }
    });
    continue;
  }
  test(`the last lease retains an active real upstream turn after ${failure} failure`, { skip: !process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT, timeout: 60_000 }, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "pi-own-ohmygame-test-"));
    const sourceRoot = await stageLifecycleTestSource(process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT, path.join(directory, "source"));
    const { SessionManager } = await import(pathToFileURL(fileURLToPath(new URL("../../../apps/pi-web/node_modules/@earendil-works/pi-coding-agent/dist/index.js", import.meta.url))).href);
    const { CheckpointStore } = await import(pathToFileURL(path.join(sourceRoot, "dist/daemon/checkpoints.js")).href);
    const checkpoints = new CheckpointStore();
    const started = deferred();
    const finish = deferred();
    let disposed = false;
    let projectState;
    let manager;
    let checkpointId;
    let rejectTurnEnd = true;
    const service = createOhMyGameDaemonService({ sourceRoot, dataDirectory: path.join(directory, "mode-data"), logger: () => {}, shutdownTimeoutMs: 1000,
      async createSession({ project }) {
        projectState = project;
        manager = SessionManager.create(project.workspacePath, path.join(directory, "host-sessions"));
        const append = manager.appendCustomEntry.bind(manager);
        manager.appendCustomEntry = (type, data) => {
          if (rejectTurnEnd && type === "ohmygame-turn-end") throw new Error("injected authoritative turn-end failure");
          return append(type, data);
        };
        const listeners = new Set();
        return {
          get messages() { if (disposed) throw new Error("disposed Host getter"); return manager.buildSessionContext().messages; },
          sessionManager: manager,
          async prompt(prompt) {
            const user = { role: "user", content: prompt, timestamp: Date.now() };
            for (const listener of listeners) listener({ type: "message_start", message: user });
            const commit = await checkpoints.snapshot(project);
            checkpointId = manager.appendCustomEntry("ohmygame-checkpoint", { version: 1, commit });
            for (const listener of listeners) listener({ type: "message_end", message: user });
            manager.appendMessage(user);
            await writeFile(path.join(project.workspacePath, "game.txt"), "active test turn\n");
            started.resolve();
            await finish.promise;
          },
          async abort() { finish.resolve(); },
          async dispose() { disposed = true; },
          subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        };
      },
    });
    try {
      const lease = await service.acquire({ modeId: "ohmygame", sessionId: "last-owner" });
      const call = (method, url, body) => lease.gateway(new Request(`http://host${url}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }), url, { queryIsOriginal: true });
      const project = await (await call("POST", "/projects", { name: "Last owner", type: "general" })).json();
      const conversation = await (await call("POST", `/projects/${project.id}/conversations`, {})).json();
      service.registerSessionBinding({ sessionId: "last-owner", projectId: project.id, conversationId: conversation.id });
      assert.equal((await call("POST", `/projects/${project.id}/conversations/${conversation.id}/turns`, { prompt: "deterministic local test turn" })).status, 202);
      await started.promise;
      await assert.rejects(lease.release("last-owner-closed"), /durability could not be confirmed|final checkpoint is unconfirmed/u);
      assert.equal(disposed, false);
      assert.equal(service.status().leases, 1);
      assert.equal(service.status().bindings, 1);
      assert.equal(service.status().drainingBindings, 1);
      assert.equal(service.status().fenced, false);
      assert.ok(service.status().drainErrors.length);
      assert.equal(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === "ohmygame-turn-end" && entry.data.checkpoint === checkpointId), false);
      await assert.rejects(lease.release("explicit-retry"), /durability could not be confirmed|final checkpoint is unconfirmed/u);
      assert.equal(service.status().leases, 1);
      assert.equal(service.status().bindings, 1);
    } finally {
      finish.resolve();
      rejectTurnEnd = false;
      if (projectState && checkpointId) {
        const commit = await checkpoints.snapshot(projectState);
        manager.appendCustomEntry("ohmygame-turn-end", { version: 1, checkpoint: checkpointId, commit, files: 0 });
      }
      await service.close("recovered-test-cleanup");
      if (projectState) await checkpoints.settled(projectState);
      const target = await realpath(directory);
      const relative = path.relative(await realpath(tmpdir()), target);
      assert.ok(relative && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
      await rm(target, { recursive: true, force: true });
    }
  });
}

test("real active upstream turns drain per conversation and owner with durable checkpoints", { skip: !process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT, timeout: 60_000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "pi-own-ohmygame-test-"));
  const sourceRoot = await stageLifecycleTestSource(process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT, path.join(directory, "source"));
  const { SessionManager } = await import(pathToFileURL(fileURLToPath(new URL("../../../apps/pi-web/node_modules/@earendil-works/pi-coding-agent/dist/index.js", import.meta.url))).href);
  const { CheckpointStore } = await import(pathToFileURL(path.join(sourceRoot, "dist/daemon/checkpoints.js")).href);
  const checkpoints = new CheckpointStore();
  const sessions = new Map();
  const service = createOhMyGameDaemonService({ sourceRoot, dataDirectory: path.join(directory, "mode-data"), logger: () => {}, shutdownTimeoutMs: 600,
    async createSession({ project, conversation }) {
      const state = sessions.get(conversation.summary.id);
      const listeners = new Set();
      state.manager = SessionManager.create(project.workspacePath, path.join(directory, "host-sessions"));
      const append = state.manager.appendCustomEntry.bind(state.manager);
      state.manager.appendCustomEntry = (type, data) => {
        if (state.failDurable && type === "ohmygame-turn-end") throw new Error("Host durable turn-end write failed");
        return append(type, data);
      };
      state.project = project;
      return {
        get messages() { if (state.disposed) throw new Error("disposed Host getter"); return state.manager.buildSessionContext().messages; },
        sessionManager: state.manager,
        async prompt(prompt) {
          const user = { role: "user", content: prompt, timestamp: Date.now() };
          for (const listener of listeners) listener({ type: "message_start", message: user });
          const commit = await checkpoints.snapshot(project);
          state.checkpointId = state.manager.appendCustomEntry("ohmygame-checkpoint", { version: 1, commit });
          for (const listener of listeners) listener({ type: "message_end", message: user });
          state.manager.appendMessage(user);
          await writeFile(path.join(project.workspacePath, "game.txt"), "changed by the fake turn\n");
          state.started.resolve();
          await state.finish.promise;
        },
        async abort() {
          if (state.abortFailure) throw new Error("Host abort failed explicitly");
          await state.allowAbort.promise;
          state.finish.resolve();
        },
        async dispose() { state.disposed = true; },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  });
  const allLeases = [];
  async function createOwner(owner, gated = false) {
    const lease = await service.acquire({ modeId: "ohmygame", sessionId: owner });
    allLeases.push(lease);
    const call = (method, url, body) => lease.gateway(new Request(`http://host${url}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }), url, { queryIsOriginal: true });
    const project = await (await call("POST", "/projects", { name: owner, type: "general" })).json();
    const conversation = await (await call("POST", `/projects/${project.id}/conversations`, {})).json();
    const state = { started: deferred(), finish: deferred(), allowAbort: deferred(), disposed: false };
    if (!gated) state.allowAbort.resolve();
    sessions.set(conversation.id, state);
    const unbind = service.registerSessionBinding({ sessionId: owner, projectId: project.id, conversationId: conversation.id });
    const endpoint = `/projects/${project.id}/conversations/${conversation.id}/turns`;
    assert.equal((await call("POST", endpoint, { prompt: `Fake work for ${owner}` })).status, 202);
    await state.started.promise;
    return { lease, call, project, conversation, state, unbind, endpoint };
  }
  const assertClosed = (state) => {
    assert.equal(state.disposed, true);
    assert.ok(state.manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === "ohmygame-turn-end" && entry.data.checkpoint === state.checkpointId));
  };
  try {
    const one = await createOwner("one", true);
    const two = await createOwner("two");
    const unbinding = one.unbind();
    for (let attempt = 0; attempt < 100 && service.status().drainingBindings === 0; attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(service.status().bindings, 2);
    assert.equal(one.state.disposed, false);
    await assert.rejects(one.call("POST", one.endpoint, { prompt: "must be rejected" }), /draining/u);
    assert.equal((await two.call("GET", "/health")).status, 200);
    one.state.allowAbort.resolve();
    await unbinding;
    assertClosed(one.state);
    assert.equal(two.state.disposed, false);
    assert.equal(service.status().bindings, 1);
    await one.lease.release();
    const three = await createOwner("three");
    await three.lease.release();
    assertClosed(three.state);
    assert.equal(two.state.disposed, false);
    const timed = await createOwner("timed", true);
    await assert.rejects(timed.unbind(), /timed out.*binding is retained/u);
    assert.equal(timed.state.disposed, false);
    assert.equal(service.status().bindings, 2);
    assert.ok(service.status().drainErrors.length);
    assert.equal(service.status().fenced, false);
    assert.equal((await two.call("GET", "/health")).status, 200);
    timed.state.allowAbort.resolve();
    await timed.unbind();
    assertClosed(timed.state);
    await timed.lease.release();
    const failed = await createOwner("failed");
    failed.state.abortFailure = true;
    await assert.rejects(failed.unbind(), /Host abort failed explicitly/u);
    assert.equal(failed.state.disposed, false);
    assert.equal(service.status().bindings, 2);
    failed.state.abortFailure = false;
    await failed.unbind();
    assertClosed(failed.state);
    await failed.lease.release();
    const durable = await createOwner("durable");
    durable.state.failDurable = true;
    await assert.rejects(durable.unbind(), /final checkpoint is unconfirmed/u);
    assert.equal(durable.state.disposed, false);
    assert.equal(service.status().bindings, 2);
    durable.state.failDurable = false;
    // An explicit Host recovery writes the confirmed real checkpoint receipt.
    const commit = await checkpoints.snapshot(durable.state.project);
    durable.state.manager.appendCustomEntry("ohmygame-turn-end", { version: 1, checkpoint: durable.state.checkpointId, commit, files: 1 });
    await durable.unbind();
    assertClosed(durable.state);
    await durable.lease.release();
    await two.unbind();
    assertClosed(two.state);
    await two.lease.release();
    assert.equal(service.status().bindings, 0);
    assert.equal(service.status().leases, 0);
  } finally {
    for (const state of sessions.values()) { state.abortFailure = false; state.allowAbort.resolve(); state.finish.resolve(); }
    await service.close();
    for (const state of sessions.values()) if (state.project) await checkpoints.settled(state.project);
    const target = await realpath(directory);
    const relative = path.relative(await realpath(tmpdir()), target);
    assert.ok(relative && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
    await rm(target, { recursive: true, force: true });
  }
});

test("a real upstream active turn crash cannot acknowledge conversation drain", { skip: !process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT, timeout: 30_000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "pi-own-ohmygame-test-"));
  const sourceRoot = await stageLifecycleTestSource(process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT, path.join(directory, "source"));
  const factory = path.join(directory, "crashing-session.mjs");
  await writeFile(factory, `export async function createSession(){return {messages:[],sessionManager:{getBranch:()=>[],appendCustomEntry:()=>''},subscribe:()=>()=>{},prompt:async()=>{setTimeout(()=>process.exit(17),150);await new Promise(()=>{});},abort:async()=>new Promise(()=>{}),dispose:async()=>{}};}`);
  const service = createOhMyGameDaemonService({ sourceRoot, dataDirectory: path.join(directory, "mode-data"), sessionBrokerModule: factory, logger: () => {}, shutdownTimeoutMs: 1000 });
  try {
    const lease = await service.acquire({ modeId: "ohmygame", sessionId: "crash-owner" });
    const call = (method, url, body) => lease.gateway(new Request(`http://host${url}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }), url);
    const project = await (await call("POST", "/projects", { name: "Crash", type: "general" })).json();
    const conversation = await (await call("POST", `/projects/${project.id}/conversations`, {})).json();
    const unbind = service.registerSessionBinding({ sessionId: "crash-owner", projectId: project.id, conversationId: conversation.id });
    assert.equal((await call("POST", `/projects/${project.id}/conversations/${conversation.id}/turns`, { prompt: "fake crash" })).status, 202);
    await assert.rejects(unbind(), /worker exited before drain confirmation/u);
    assert.equal(service.status().bindings, 1);
    assert.equal(service.status().leases, 1);
    assert.equal(service.status().phase, "crashed");
    assert.equal(service.status().fenced, true);
    assert.ok(service.status().drainErrors.length);
    await assert.rejects(unbind(), /unconfirmed after worker exit/u);
    await assert.rejects(service.acquire({ modeId: "ohmygame", sessionId: "replacement-owner" }), /automatic restart is fenced/u);
  } finally {
    await assert.rejects(service.close(), /automatic restart is fenced|unconfirmed after worker exit/u);
    const target = await realpath(directory);
    const relative = path.relative(await realpath(tmpdir()), target);
    assert.ok(relative && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
    await rm(target, { recursive: true, force: true });
  }
});
