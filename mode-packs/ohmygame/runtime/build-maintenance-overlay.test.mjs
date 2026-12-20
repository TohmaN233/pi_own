import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { stageLifecycleTestSource } from "./lifecycle-test-fixture.mjs";
import { adaptOhMyGameMaintenanceSources } from "./build-maintenance-overlay.mjs";
import { createProjectMaintenanceAuthority, attachParentProjectMaintenance, attachWorkerProjectMaintenance } from "./project-maintenance.mjs";
import { workerChannel } from "./worker-channel.mjs";
import { createOhMyGameDaemonService } from "./daemon-service.mjs";

const source = process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT ?? fileURLToPath(new URL("../../../apps/pi-web/runtime/ohmygame-source/f353687d74adb31044cbeaae5d7a16615be24253", import.meta.url));
const hash = `sha256:${"b".repeat(64)}`;
const defer = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
async function fixture(t) {
  const directory = await mkdtemp(path.join(await realpath(os.tmpdir()), "omg-maintenance-upstream-"));
  const root = await stageLifecycleTestSource(source, path.join(directory, "source"));
  const names = { app: "app.js", agent: "agent.js", checkpoints: "checkpoints.js" };
  const originals = Object.fromEntries(await Promise.all(Object.entries(names).map(async ([name, file]) => [name, await readFile(path.join(root, "dist/daemon", file), "utf8")])));
  const patched = adaptOhMyGameMaintenanceSources(originals);
  assert.throws(() => adaptOhMyGameMaintenanceSources(patched), /already applied/u);
  // The production overlay composes with Host-backed reference scanning too.
  assert.match(adaptOhMyGameMaintenanceSources({ ...originals, app: originals.app.replace("referencedSnapshots(sessionDirectory(project))", "conversations.referencedSnapshots(project)") }).app, /MAINTENANCE__\.references\(claim\)/u);
  for (const [name, file] of Object.entries(names)) await writeFile(path.join(root, "dist/daemon", file), patched[name]);
  t.after(async () => {
    const target = await realpath(directory), temporary = await realpath(os.tmpdir());
    assert.equal(path.dirname(target).toLowerCase(), temporary.toLowerCase());
    assert.ok(path.basename(target).startsWith("omg-maintenance-upstream-"));
    await rm(target, { recursive: true, force: true });
  });
  const { CheckpointStore, checkpointDirectory } = await import(pathToFileURL(path.join(root, "dist/daemon/checkpoints.js")).href);
  const { listObjects } = await import(pathToFileURL(path.join(root, "dist/daemon/checkpoint-objects.js")).href);
  return { root, directory, CheckpointStore, checkpointDirectory, listObjects };
}

for (const scenario of ["success", "unknown-owner", "revoked", "delete-fence", "forged", "empty-error"]) {
  test(`real fixed CheckpointStore async Host maintenance protocol: ${scenario}`, { timeout: 30_000 }, async (t) => {
    const f = await fixture(t), workspacePath = path.join(f.directory, "workspace"), storagePath = path.join(f.directory, "storage");
    await mkdir(workspacePath); await mkdir(storagePath);
    const project = { id: "project", workspacePath, storagePath }, store = new f.CheckpointStore();
    await writeFile(path.join(workspacePath, "game.txt"), "old garbage");
    await store.snapshot(project);
    await writeFile(path.join(workspacePath, "game.txt"), "archived owner's referenced content");
    const protectedSnapshot = await store.snapshot(project);
    await writeFile(path.join(workspacePath, "game.txt"), "current HEAD"); await store.snapshot(project);
    const gitdir = f.checkpointDirectory(project), before = await f.listObjects(gitdir, Number.POSITIVE_INFINITY);
    const entered = defer(), continueDelete = defer(), receipts = [];
    let valid = true, released = 0, claims = 0;
    const authority = createProjectMaintenanceAuthority({ workerGeneration: "real-protocol", packageContentHash: hash, drainTimeoutMs: 1000,
      async authorizeProject() {
        const inventory = ["owner-a", "owner-b"].map((owner, index) => ({ ownerSessionId: owner, conversationId: `conversation-${index}`, piSessionId: `pi-${index}`, authorizationRevision: `rev-${index}`, state: index ? "archived" : "active" }));
        const assertCurrent = () => { if (!valid) throw new Error("real owner was revoked"); };
        return { projectId: project.id, inventoryRevision: "all-real-bindings", inventory,
          grants: scenario === "unknown-owner" ? [] : inventory.map((binding) => ({ ...binding, assertCurrent, async readReferences() { return [protectedSnapshot]; } })),
          assertCurrent, async readProjectReferences() { return []; }, async release() { released++; } };
      },
      async writeReceipt(payload) {
        receipts.push(structuredClone(payload));
        if (scenario === "revoked" && payload.phase === "removal-confirmed") valid = false;
        if (scenario === "delete-fence" && payload.phase === "removal-intent" && payload.removals.length === 1) { entered.resolve(); await continueDelete.promise; }
        return { ...payload, durable: true, receiptId: `r-${receipts.length}` };
      } });
    const ports = new MessageChannel();
    const parent = attachParentProjectMaintenance(workerChannel(ports.port1), { authority, async begin(message) {
      if (message.admission !== "actual-completed-input" || message.projectId !== project.id || message.turnId !== "turn") throw new Error("forged completed run");
      claims++;
      const run = authority.registerRun({ ownerSessionId: "owner-a", projectId: project.id, conversationId: "conversation-0", turnId: "turn", assertCurrent() {} });
      authority.completeRun(run, { status: "completed" }); return authority.begin(run);
    } });
    const worker = attachWorkerProjectMaintenance(workerChannel(ports.port2), { admissionForRun: () => scenario === "forged" ? "forged-finalization" : "actual-completed-input" });
    const previous = globalThis.__PI_OWN_OHMYGAME_MAINTENANCE__;
    globalThis.__PI_OWN_OHMYGAME_MAINTENANCE__ = scenario === "empty-error" ? { ...worker, deleteObject(claim, objectId) { return worker.deleteObject(claim, objectId, async () => { throw new Error(""); }); } } : worker;
    const oldNow = Date.now;
    try {
      Date.now = () => oldNow() + 3 * 24 * 60 * 60 * 1000;
      const pruning = worker.run(project, { conversationId: "conversation-0", turnId: "turn" }, (claim) => store.prune(project, () => worker.references(claim), { maintenanceClaim: claim }));
      if (["unknown-owner", "forged"].includes(scenario)) {
        await assert.rejects(pruning, scenario === "forged" ? /forged completed run/u : /complete project reference inventory/u);
        assert.equal((await f.listObjects(gitdir, Infinity)).length, before.length);
      } else if (["revoked", "empty-error"].includes(scenario)) {
        await assert.rejects(pruning, scenario === "revoked" ? /revoked/u : undefined);
        assert.equal(released, 0);
        assert.equal(authority.status().claims[0].phase, "unconfirmed");
        assert.ok((await f.listObjects(gitdir, Infinity)).some((object) => object.oid === protectedSnapshot));
        await assert.rejects(parent.drain(), /unconfirmed removal/u);
      } else {
        let fence, drain;
        if (scenario === "delete-fence") {
          await entered.promise;
          fence = authority.fenceProject(project.id);
          await assert.rejects(authority.withReferenceMutation(project.id, async () => {}), /blocked/u);
          assert.throws(() => store.prune(project, async () => [], { maintenanceClaim: {} }), /Another maintenance claim/u);
          let drained = false;
          drain = authority.waitForProjectDrain(fence).then(() => { drained = true; });
          assert.equal(drained, false);
          continueDelete.resolve();
        }
        const result = await pruning;
        assert.ok(result.removed > 0);
        assert.equal(released, 1);
        assert.equal(receipts.at(-1).phase, "released");
        assert.equal(receipts.at(-1).marker, "written");
        if (drain) { await drain; authority.resumeProject(fence); }
        await parent.drain();
      }
      if (["revoked", "unknown-owner", "forged", "empty-error"].includes(scenario)) await assert.rejects(readFile(path.join(gitdir, "ohmygame-pruned.json")), { code: "ENOENT" });
      else assert.ok(JSON.parse(await readFile(path.join(gitdir, "ohmygame-pruned.json"), "utf8")).at);
      assert.equal(claims, scenario === "forged" ? 0 : 1);
    } finally {
      Date.now = oldNow; globalThis.__PI_OWN_OHMYGAME_MAINTENANCE__ = previous;
      await worker.close(); await parent.disconnect(); ports.port1.close(); ports.port2.close();
    }
  });
}

for (const scenario of ["approved", "missing", "denied"]) test(`real upstream AgentManager completed-run proof and Host callbacks: ${scenario}`, { timeout: 45_000 }, async (t) => {
  const f = await fixture(t), events = [], started = defer(), finished = defer(), receipt = defer();
  const { SessionManager } = await import(pathToFileURL(fileURLToPath(new URL("../../../apps/pi-web/node_modules/@earendil-works/pi-coding-agent/dist/index.js", import.meta.url))).href);
  const checkpoints = new f.CheckpointStore();
  let manager, projectState, binding;
  const service = createOhMyGameDaemonService({ sourceRoot: f.root, dataDirectory: path.join(f.directory, "mode-data"), shutdownTimeoutMs: 5000, logger: (entry) => { events.push(entry); if (entry.event === "maintenance-request-failed") receipt.resolve(); },
    projectMaintenance: scenario === "missing" ? undefined : { packageContentHash: hash, assertWriterCoverage() {},
      async proveCompletedRun({ binding: actual, turnId, context }) {
        assert.deepEqual(actual, binding); context.assertCurrent();
        if (scenario === "denied") throw new Error("Host denied the claimed completed run");
        assert.ok(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === "ohmygame-turn-end"));
        assert.equal(typeof turnId, "string");
        return { proofId: "controlled-real-ledger-proof", assertCurrent: context.assertCurrent };
      },
      async authorizeProject() {
        const identity = { ownerSessionId: binding.sessionId, conversationId: binding.conversationId, piSessionId: manager.getSessionId(), authorizationRevision: "test-grant", state: "active" };
        return { projectId: binding.projectId, inventoryRevision: "test-index", inventory: [identity], assertCurrent() {},
          grants: [{ ...identity, assertCurrent() {}, async readReferences() { return manager.getEntries().filter((entry) => entry.type === "custom" && ["ohmygame-turn-end", "ohmygame-checkpoint"].includes(entry.customType)).map((entry) => entry.data.commit).filter(Boolean); } }],
          async readProjectReferences() { return []; }, async release() {} };
      },
      async writeReceipt(payload) { if (payload.phase === "completed") receipt.resolve(); return { ...payload, receiptId: "test-durable-receipt", durable: true }; },
    },
    async createSession({ project }) {
      projectState = project;
      manager = SessionManager.create(project.workspacePath, path.join(f.directory, "host-sessions"));
      const listeners = new Set();
      return { sessionManager: manager, get messages() { return manager.buildSessionContext().messages; },
        async prompt(prompt) {
          const user = { role: "user", content: prompt, timestamp: Date.now() };
          for (const listen of listeners) listen({ type: "message_start", message: user });
          const commit = await checkpoints.snapshot(project);
          manager.appendCustomEntry("ohmygame-checkpoint", { version: 1, commit });
          for (const listen of listeners) listen({ type: "message_end", message: user });
          manager.appendMessage(user); started.resolve(); await finished.promise;
        }, async abort() { finished.resolve(); }, async dispose() {}, subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); } };
    } });
  t.after(async () => { finished.resolve(); await service.close(); if (projectState) await checkpoints.settled(projectState); });
  const lease = await service.acquire({ modeId: "ohmygame", sessionId: "owner" });
  const call = (method, url, body) => lease.gateway(new Request(`http://host${url}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }), url, { queryIsOriginal: true });
  const project = await (await call("POST", "/projects", { name: "Maintenance", type: "general" })).json();
  const conversation = await (await call("POST", `/projects/${project.id}/conversations`, {})).json();
  binding = { sessionId: "owner", projectId: project.id, conversationId: conversation.id };
  service.registerSessionBinding(binding);
  assert.equal((await call("POST", `/projects/${project.id}/conversations/${conversation.id}/turns`, { prompt: "local deterministic turn" })).status, 202);
  await started.promise; finished.resolve();
  await Promise.race([receipt.promise, new Promise((_, reject) => { setTimeout(() => reject(new Error(JSON.stringify(events.slice(-12)))), 7000).unref(); })]);
  assert.equal(events.some((entry) => entry.event === "maintenance-admitted"), scenario === "approved");
  if (scenario !== "approved") assert.match(events.find((entry) => entry.event === "maintenance-request-failed").error, scenario === "missing" ? /requires Host completed-run proof/u : /Host denied/u);
  await lease.release();
});
