import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import test from "node:test";
import { createOhMyGameDaemonService } from "./daemon-service.mjs";
import { stageLifecycleTestSource } from "./lifecycle-test-fixture.mjs";

const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };

test("Host project deletion fences every owner, drains only that project and verifies HTTP plus managed storage", { skip: !process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT, timeout: 60_000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "pi-own-ohmygame-project-drain-"));
  const sourceRoot = await stageLifecycleTestSource(process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT, path.join(directory, "source"));
  const { SessionManager } = await import(pathToFileURL(fileURLToPath(new URL("../../../apps/pi-web/node_modules/@earendil-works/pi-coding-agent/dist/index.js", import.meta.url))).href);
  const { CheckpointStore } = await import(pathToFileURL(path.join(sourceRoot, "dist", "daemon", "checkpoints.js")).href);
  const checkpoints = new CheckpointStore();
  const states = new Map();
  const service = createOhMyGameDaemonService({ sourceRoot, dataDirectory: path.join(directory, "data"), logger: () => {}, shutdownTimeoutMs: 300,
    async createSession({ project, conversation }) {
      const state = states.get(conversation.summary.id);
      state.project = project;
      const manager = SessionManager.create(project.workspacePath, path.join(directory, "host-sessions"));
      const listeners = new Set();
      return { sessionManager: manager, emitsInitialUserMessage: true, get messages() { return manager.buildSessionContext().messages; },
        async prompt(prompt) {
          const user = { role: "user", content: prompt, timestamp: Date.now() };
          for (const listener of listeners) listener({ type: "message_start", message: user });
          const commit = await checkpoints.snapshot(project);
          manager.appendCustomEntry("ohmygame-checkpoint", { version: 1, commit });
          for (const listener of listeners) listener({ type: "message_end", message: user });
          manager.appendMessage(user);
          await writeFile(path.join(project.workspacePath, "work.txt"), prompt);
          state.started.resolve(); await state.finished.promise;
        },
        async abort() { await state.abortAllowed.promise; state.finished.resolve(); },
        async dispose() { state.disposed = true; },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  });
  try {
    const [one, two, departed] = await Promise.all(["one", "two", "departed"].map((sessionId) => service.acquire({ modeId: "ohmygame", sessionId })));
    const call = (lease, method, endpoint, payload) => lease.gateway(new Request(`http://host${endpoint}`, { method, ...(payload === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }) }), endpoint, { queryIsOriginal: true });
    const createProject = async (lease, name) => (await call(lease, "POST", "/projects", { name, type: "general" })).json();
    const project = await createProject(one, "delete-target");
    const otherProject = await createProject(one, "keep-running");
    const thirdProject = await createProject(two, "other-owner-running");
    async function conversation(lease, sessionId, target, active = false, blockedAbort = false) {
      const created = await (await call(lease, "POST", `/projects/${target.id}/conversations`, {})).json();
      const state = { started: deferred(), finished: deferred(), abortAllowed: deferred(), disposed: false };
      if (!blockedAbort) state.abortAllowed.resolve();
      states.set(created.id, state);
      service.registerSessionBinding({ sessionId, projectId: target.id, conversationId: created.id });
      if (active) {
        assert.equal((await call(lease, "POST", `/projects/${target.id}/conversations/${created.id}/turns`, { prompt: `local fixture for ${sessionId}` })).status, 202);
        await state.started.promise;
      }
      return { id: created.id, state };
    }
    const first = await conversation(one, "one", project, true, true);
    await conversation(two, "two", project);
    await conversation(departed, "departed", project);
    const other = await conversation(one, "one", otherProject, true);
    const third = await conversation(two, "two", thirdProject, true);
    const receipt = service.beginProjectDeletion({ projectId: project.id });
    await assert.rejects(call(two, "POST", `/projects/${project.id}/conversations`, {}), /fenced/u);
    await assert.rejects(call(one, "DELETE", `/projects/${project.id}`), /fenced/u);
    await assert.rejects(service.deleteProject({ ...receipt }), /receipt.*unavailable/u);
    await assert.rejects(service.drainProject({ sessionId: "one", projectId: project.id, receipt }), /timed out/u);
    await assert.rejects(service.restoreProjectAdmission(receipt), /unconfirmed/u);
    assert.equal(first.state.disposed, false);
    assert.equal(other.state.disposed, false);
    assert.equal(third.state.disposed, false);
    first.state.abortAllowed.resolve();
    const firstDrain = await service.drainProject({ sessionId: "one", projectId: project.id, receipt });
    assert.deepEqual(firstDrain.conversationIds, [first.id]);
    assert.equal(first.state.disposed, true);
    assert.equal(other.state.disposed, false);
    assert.equal((await call(two, "GET", `/projects/${thirdProject.id}`)).status, 200);
    const departedDrain = await service.drainProject({ sessionId: "departed", projectId: project.id, receipt });
    await departed.release();
    assert.deepEqual(await service.drainProject({ sessionId: "departed", projectId: project.id, receipt }), departedDrain);
    await assert.rejects(service.deleteProject(receipt), /undrained owner/u);
    await service.drainProject({ sessionId: "two", projectId: project.id, receipt });
    const result = await service.deleteProject(receipt);
    assert.equal(result.httpStatus, 204);
    assert.equal(result.projectRecordAbsent, true);
    assert.match(result.originalRecordHash, /^[0-9a-f]{64}$/u);
    assert.equal(await service.deleteProject(receipt), result);
    assert.equal((await call(one, "GET", `/projects/${otherProject.id}`)).status, 200);
    assert.equal(other.state.disposed, false);
    assert.equal(third.state.disposed, false);
    await service.completeProjectDeletion(receipt);
    assert.equal(await service.completeProjectDeletion(receipt), result);
    const kept = await createProject(one, "keep-files");
    await writeFile(path.join(kept.workspacePath, "keep.txt"), "keep this workspace");
    const keepReceipt = service.beginProjectDeletion({ projectId: kept.id });
    await service.drainProject({ sessionId: "one", projectId: kept.id, receipt: keepReceipt });
    const keptResult = await service.deleteProject(keepReceipt, { keep: true });
    assert.equal(keptResult.httpStatus, 200);
    const moved = JSON.parse(keptResult.body).movedTo;
    const keptRelative = path.relative(directory, await realpath(moved));
    assert.ok(keptRelative && !path.isAbsolute(keptRelative) && !keptRelative.startsWith(`..${path.sep}`));
    assert.equal(await readFile(path.join(moved, "keep.txt"), "utf8"), "keep this workspace");
    await service.completeProjectDeletion(keepReceipt);
    const restored = await createProject(one, "restore-fence");
    const restoreReceipt = service.beginProjectDeletion({ projectId: restored.id });
    await service.drainProject({ sessionId: "one", projectId: restored.id, receipt: restoreReceipt });
    await service.restoreProjectAdmission(restoreReceipt);
    await service.restoreProjectAdmission(restoreReceipt);
    assert.equal((await call(two, "GET", `/projects/${restored.id}`)).status, 200);
    await one.release(); await two.release();
    assert.equal(service.status().leases, 0);
  } finally {
    for (const state of states.values()) { state.abortAllowed.resolve(); state.finished.resolve(); }
    await service.close();
    for (const state of states.values()) if (state.project) await checkpoints.settled(state.project);
    const target = await realpath(directory);
    const relative = path.relative(await realpath(tmpdir()), target);
    assert.ok(relative && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
    assert.ok(path.basename(target).startsWith("pi-own-ohmygame-project-drain-"));
    await rm(target, { recursive: true, force: true });
  }
});
