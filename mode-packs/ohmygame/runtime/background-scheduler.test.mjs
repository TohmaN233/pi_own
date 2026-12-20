import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createOhMyGameDaemonService } from "./daemon-service.mjs";
import { stageLifecycleTestSource } from "./lifecycle-test-fixture.mjs";
import { JOB_INPUT_FORMAT, hashActualInput } from "./background-job-contract.mjs";

async function until(predicate, diagnosis) {
  for (let count = 0; count < 400; count++) { if (await predicate()) return; await new Promise((resolve) => setTimeout(resolve, 10)); }
  assert.fail(`Background condition timed out: ${diagnosis()}`);
}

test("real upstream scheduled routes use a durable Host claim, retain denied jobs and complete once after turn-end", { skip: !process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT, timeout: 60_000 }, async () => {
  const directory = await mkdtemp(path.join(await realpath(os.tmpdir()), "ohmygame-background-upstream-"));
  const sourceRoot = await stageLifecycleTestSource(process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT, path.join(directory, "source"), { background: true });
  const { SessionManager } = await import(pathToFileURL(path.resolve("apps/pi-web/node_modules/@earendil-works/pi-coding-agent/dist/index.js")).href);
  const { CheckpointStore } = await import(pathToFileURL(path.join(sourceRoot, "dist/daemon/checkpoints.js")).href);
  const checkpoints = new CheckpointStore();
  const logs = [];
  const calls = [];
  const managers = new Map();
  let allow = true;
  let pending;
  let allowAcceptance;
  let holdAcceptance = true;
  const queued = [];
  const service = createOhMyGameDaemonService({ sourceRoot, dataDirectory: path.join(directory, "data"), shutdownTimeoutMs: 3000, logger: (entry) => logs.push(entry),
    authorizeBackgroundJob(job, { phase }) {
      if (!allow && phase !== "schedule") throw new Error("Fixture owner permission revoked; preserve job");
      return { ownerSessionId: job.ownerSessionId, projectId: job.projectId, conversationId: job.conversationId, piSessionId: job.conversationId, packageContentHash: `sha256:${"a".repeat(64)}`, authorizationRevision: "fixture-v1", assertCurrent() { assert.ok(service.status().leases > 0); } };
    },
    async runBackgroundInput({ binding, session, job, invoke, bindActualInput, confirmAccepted }) {
      assert.equal(binding.sessionId, job.ownerSessionId);
      assert.equal(session, managers.get(binding.conversationId).session);
      calls.push({ owner: binding.sessionId, jobId: job.jobId, executionId: job.executionId, prompt: job.prompt });
      // This fixture confirms real upstream orchestration/IPC against a
      // controlled Host receipt. The Host SDK barrier has separate real tests.
      const before = managers.get(binding.conversationId).manager.getEntries().filter((entry) => entry.type === "message" && entry.message.role === "user").length;
      const running = invoke();
      await until(() => managers.get(binding.conversationId).manager.getEntries().filter((entry) => entry.type === "message" && entry.message.role === "user").length > before, () => "controlled user entry");
      if (holdAcceptance) await new Promise((resolve) => { allowAcceptance = resolve; });
      const user = managers.get(binding.conversationId).manager.getEntries().findLast((entry) => entry.type === "message" && entry.message.role === "user");
      const actualInputHash = hashActualInput(user.message);
      await bindActualInput(actualInputHash);
      await confirmAccepted({ format: JOB_INPUT_FORMAT, jobId: job.jobId, executionId: job.executionId, ownerSessionId: job.ownerSessionId, projectId: job.projectId, conversationId: job.conversationId, turnId: job.turnId, rawInputHash: job.rawInputHash, submittedInputHash: job.submittedInputHash, sessionId: job.piSessionId, userEntryId: user.id, receiptEntryId: "controlled-host-receipt", actualInputHash, acceptedAt: Date.now() });
      return running;
    },
    async recoverBackgroundInput() { return { status: "unconfirmed", reason: "Controlled fixture has no restart writer proof" }; },
    async createSession({ project, conversation }) {
      const manager = SessionManager.open(conversation.sessionPath, path.dirname(conversation.sessionPath), project.workspacePath);
      const listeners = new Set();
      const session = { emitsInitialUserMessage: true, sessionManager: manager, get messages() { return manager.buildSessionContext().messages; },
        async prompt(text) {
          const user = { role: "user", content: text, timestamp: Date.now() };
          for (const listener of listeners) listener({ type: "message_start", message: user });
          manager.appendCustomEntry("ohmygame-checkpoint", { version: 1, commit: await checkpoints.snapshot(project) });
          for (const listener of listeners) listener({ type: "message_end", message: user });
          manager.appendMessage(user);
          await new Promise((resolve) => { pending = resolve; });
        },
        async abort() { pending?.(); }, async dispose() {}, subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); } };
      session.followUp = async (text) => { queued.push(text); };
      session.steer = async (text) => { queued.push(text); };
      session.clearQueue = async () => { queued.length = 0; };
      managers.set(conversation.summary.id, { manager, session });
      return session;
    },
  });
  try {
    assert.equal(service.hasBackgroundWork(), false);
    const leases = await Promise.all(["owner-a", "owner-b"].map((sessionId) => service.acquire({ modeId: "ohmygame", sessionId })));
    const call = (lease, method, endpoint, body) => lease.gateway(new Request(`http://host${endpoint}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }), endpoint, { queryIsOriginal: true });
    const project = await (await call(leases[0], "POST", "/projects", { name: "Background", type: "general" })).json();
    const conversation = await (await call(leases[0], "POST", `/projects/${project.id}/conversations`, {})).json();
    service.registerSessionBinding({ sessionId: "owner-a", projectId: project.id, conversationId: conversation.id });
    const endpoint = `/projects/${project.id}/conversations/${conversation.id}`;
    assert.equal((await service.startBackgroundScheduler()).started, true);
    const scheduled = await call(leases[0], "POST", `${endpoint}/scheduled-messages`, { prompt: "one exact authorized input", at: Date.now() });
    assert.equal(scheduled.status, 204, await scheduled.clone().text());
    await until(() => pending, () => JSON.stringify(logs.slice(-8)));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].owner, "owner-a");
    const job = service.readBackgroundJobs()[0];
    assert.equal(service.hasBackgroundWork(), true);
    assert.equal(job.state, "dispatching");
    assert.throws(() => service.assertBackgroundInputAvailable({ sessionId: "owner-a", projectId: project.id, conversationId: conversation.id }), /CLAIMED/u);
    assert.doesNotThrow(() => service.assertBackgroundInputAvailable({ sessionId: "owner-a", projectId: project.id, conversationId: conversation.id }, { executionId: job.executionId }));
    await assert.rejects(call(leases[1], "GET", endpoint), /matching owner binding/u);
    await assert.rejects(call(leases[0], "POST", `${endpoint}/turns`, { prompt: "interleaved input" }), /CLAIMED/u);
    await until(() => allowAcceptance, () => JSON.stringify(logs.slice(-8)));
    holdAcceptance = false;
    allowAcceptance();
    await until(() => service.readBackgroundJobs()[0]?.state === "accepted", () => JSON.stringify(logs.slice(-8)));
    assert.doesNotThrow(() => service.assertBackgroundInputAvailable({ sessionId: "owner-a", projectId: project.id, conversationId: conversation.id }));
    const follow = await call(leases[0], "POST", `${endpoint}/turns`, { prompt: "ordinary follow-up after confirmed acceptance" });
    assert.equal(follow.status, 202, await follow.clone().text());
    const followup = await follow.json();
    assert.equal(followup.queued, true);
    assert.equal(queued.length, 1);
    const cancelledFollowup = await call(leases[0], "DELETE", `${endpoint}/queue/${followup.turnId}`);
    assert.equal(cancelledFollowup.status, 204, await cancelledFollowup.clone().text());
    pending();
    await until(() => service.readBackgroundJobs({ includeTerminal: true })[0]?.state === "completed", () => JSON.stringify(logs.slice(-8)));
    assert.equal(calls.length, 1);
    assert.equal(service.status().background.claims.length, 0);
    assert.equal(service.hasBackgroundWork(), false);
    allow = false;
    assert.equal((await call(leases[0], "POST", `${endpoint}/scheduled-messages`, { prompt: "denied input stays", at: Date.now() })).status, 204);
    await until(() => service.readBackgroundJobs().some((entry) => entry.error?.includes("permission revoked")), () => JSON.stringify(logs.slice(-8)));
    assert.equal(service.readBackgroundJobs().find((entry) => entry.prompt === "denied input stays").state, "pending");
    const denied = service.readBackgroundJobs()[0];
    assert.equal((await call(leases[0], "DELETE", `${endpoint}/scheduled-messages/${denied.jobId}`)).status, 204);
    assert.equal(calls.length, 1);
    allow = true;
    pending = undefined;
    assert.equal((await call(leases[0], "POST", `${endpoint}/scheduled-messages`, { prompt: "cancel a running exact task", at: Date.now() })).status, 204);
    await until(() => pending, () => JSON.stringify(logs.slice(-8)));
    const cancelling = service.readBackgroundJobs().find((entry) => entry.prompt === "cancel a running exact task");
    assert.equal((await call(leases[0], "DELETE", `${endpoint}/scheduled-messages/${cancelling.jobId}`)).status, 204);
    await until(() => service.status().background.claims.length === 0, () => JSON.stringify(logs.slice(-8)));
    assert.equal(calls.length, 2);
    pending = undefined;
    assert.equal((await call(leases[0], "POST", `${endpoint}/scheduled-messages`, { prompt: "stop must drain actual running task", at: Date.now() })).status, 204);
    await until(() => pending, () => JSON.stringify(logs.slice(-8)));
    const stopped = await service.stopBackgroundScheduler();
    assert.deepEqual(stopped.drainedBindings, [{ sessionId: "owner-a", projectId: project.id, conversationId: conversation.id }]);
    assert.equal(service.status().background.enabled, false);
    assert.equal(service.status().leases, 2, "stopping timers never closes another owner's lease");
    service.registerSessionBinding({ sessionId: "owner-a", projectId: project.id, conversationId: conversation.id });
    assert.equal((await call(leases[0], "GET", endpoint)).status, 200, "a new binding must not retain the old draining credential");
    assert.equal(calls.length, 3);
    for (const lease of leases) await lease.release();
  } finally {
    allowAcceptance?.();
    pending?.();
    await service.close();
    const target = await realpath(directory);
    assert.equal(path.dirname(target).toLowerCase(), (await realpath(os.tmpdir())).toLowerCase());
    assert.ok(path.basename(target).startsWith("ohmygame-background-upstream-"));
    await rm(target, { recursive: true, force: true });
  }
});
