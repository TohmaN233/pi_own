import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const id = (value) => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f]/u.test(value);
const oid = (value) => typeof value === "string" && /^[0-9a-f]{40}$/u.test(value);
const bindingKey = (binding) => JSON.stringify([binding.ownerSessionId, binding.conversationId, binding.piSessionId, binding.authorizationRevision]);
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
function syncAssert(check) {
  if (typeof check !== "function" || check()?.then) throw new Error("Project maintenance requires synchronous Host assertions");
}
function deadline(promise, milliseconds) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Project maintenance drain timed out; original fence is retained")), milliseconds); })])
    .finally(() => clearTimeout(timer));
}

/** Host-only coordinator, intentionally not yet connected to the daemon.
 * Every reference-adding Host writer and project delete must share this object.
 * A ticket is a narrow bearer capability, not isolation from same-Worker code.
 */
export function createProjectMaintenanceAuthority({ workerGeneration, packageContentHash, authorizeProject, writeReceipt,
  now = Date.now, lifetimeMs = 120_000, drainTimeoutMs = 10_000, maxReferences = 1_000_000, logger = () => {} }) {
  if (!id(workerGeneration) || !/^sha256:[0-9a-f]{64}$/u.test(packageContentHash) || typeof authorizeProject !== "function" || typeof writeReceipt !== "function"
    || !Number.isSafeInteger(lifetimeMs) || lifetimeMs < 1 || lifetimeMs > 900_000 || !Number.isSafeInteger(drainTimeoutMs) || drainTimeoutMs < 1 || drainTimeoutMs > 60_000
    || !Number.isSafeInteger(maxReferences) || maxReferences < 1 || maxReferences > 1_000_000) throw new Error("Invalid Host project maintenance configuration");
  const runs = new WeakMap(), knownRuns = new Set(), claims = new Map(), projects = new Map(), fenceHandles = new WeakMap(), recoveryHandles = new WeakMap();
  const project = (projectId) => {
    if (!id(projectId)) throw new Error("Invalid project maintenance identity");
    if (!projects.has(projectId)) projects.set(projectId, { projectId, runs: new Set(), mutations: new Map(), mutationErrors: new Map(), recovered: new Map() });
    return projects.get(projectId);
  };
  const emit = (event, record, extra = {}) => logger({ component: "ohmygame-project-maintenance", event, projectId: record.projectId, claimId: record.claimId,
    ...(record.run ? { ownerSessionId: record.run.ownerSessionId, conversationId: record.run.conversationId, turnId: record.run.turnId } : {}), ...extra });
  function lookup(ticket) {
    const record = claims.get(ticket);
    if (!record) throw new Error("Unknown or consumed project maintenance ticket");
    return record;
  }
  function assert(record) {
    if (!["authorizing", "ready", "scanning", "deleting", "receipting"].includes(record.phase) || now() >= record.expiresAt || record.controller.signal.aborted) throw new Error("Project maintenance was revoked, expired, or requires recovery");
    syncAssert(record.run.assertCurrent);
    if (record.authorization) {
      syncAssert(record.authorization.assertCurrent);
      for (const grant of record.grants) syncAssert(grant.assertCurrent);
    }
  }
  async function releaseAuthorization(record) {
    if (!record.releasing) record.releasing = (async () => {
      if (record.authorization) await record.authorization.release();
      record.authorizationReleased = true;
    })().catch((error) => { record.releasing = undefined; throw error; });
    await record.releasing;
  }
  function unlock(record) {
    const state = project(record.projectId);
    if (state.claim === record) state.claim = undefined;
    claims.delete(record.ticket);
    record.done.resolve();
  }
  async function release(record, phase = "released") {
    await releaseAuthorization(record);
    if (record.journalStarted) await persist(record, phase);
    unlock(record);
  }
  async function persist(record, phase) {
    if (record.pendingReceipt) throw new Error("Maintenance receipt commit is unacknowledged; Host must reconcile the exact pending step before another sequence");
    const payload = { format: "pi-own-ohmygame-project-maintenance/v1", workerGeneration, packageContentHash, claimId: record.claimId,
      projectId: record.projectId, ownerSessionId: record.run.ownerSessionId, conversationId: record.run.conversationId, turnId: record.run.turnId,
      inventoryRevision: record.authorization.inventoryRevision, phase, sequence: (record.sequence ?? 0) + 1,
      referencesHash: record.referencesHash ?? null, removals: record.removals.map((entry) => ({ ...entry })), marker: record.marker ?? null, error: record.error ?? null,
      outcome: phase === "completed" ? "completed" : phase === "failed-safe" ? "failed-safe" : record.outcome ?? null,
      recovery: phase === "resolved" ? record.recovery : null };
    record.journalStarted = true;
    const expected = structuredClone(payload);
    record.pendingReceipt = expected;
    const receipt = await writeReceipt(payload);
    const { receiptId, durable, ...observed } = receipt ?? {};
    if (!id(receiptId) || durable !== true || !isDeepStrictEqual(observed, expected)) throw new Error("Host maintenance receipt does not confirm the exact removal ledger");
    record.sequence = payload.sequence;
    record.outcome = payload.outcome;
    record.receipt = receipt;
    record.pendingReceipt = undefined;
    return receipt;
  }
  async function fail(record, error) {
    record.error = error.message;
    record.controller.abort(error);
    record.phase = "unconfirmed";
    emit("maintenance-unconfirmed", record, { error: error.message, removals: record.removals.map((entry) => ({ ...entry })) });
    // Once removal began, even a rejected unlink may have changed storage.
    // An actual Host recovery receipt is required; never unlock in finally.
    if (!record.removals.length && !record.marker && record.outcome !== "completed" && !record.pending) {
      try { if (record.journalStarted) await persist(record, "failed-safe"); await release(record); record.phase = "failed-safe"; }
      catch (releaseError) {
        record.error = `${error.message}; lease release: ${releaseError.message}`;
        if (record.journalStarted && !record.pendingReceipt) {
          try { await persist(record, "unconfirmed"); }
          catch (receiptError) { throw new AggregateError([error, releaseError, receiptError], "Project maintenance and authorization release are unconfirmed"); }
        }
        throw new AggregateError([error, releaseError], "Project maintenance and authorization release are unconfirmed");
      }
    } else if (record.journalStarted) {
      try { await persist(record, "unconfirmed"); }
      catch (receiptError) { record.error = `${error.message}; recovery journal: ${receiptError.message}`; throw new AggregateError([error, receiptError], "Project maintenance recovery journal is unconfirmed"); }
    }
  }
  async function operation(record, phase, work) {
    if (record.pending) throw new Error("Project maintenance already has an operation in flight");
    record.pending = true;
    try { assert(record); record.phase = phase; const result = await work(); assert(record); record.phase = "ready"; return result; }
    catch (error) { record.pending = false; await fail(record, error); throw error; }
    finally { record.pending = false; }
  }
  function validateAuthorization(record, value) {
    if (!value || value.projectId !== record.projectId || !id(value.inventoryRevision) || !Array.isArray(value.inventory) || !Array.isArray(value.grants)
      || value.inventory.length > 100_000 || value.grants.length !== value.inventory.length || typeof value.release !== "function" || typeof value.readProjectReferences !== "function") throw new Error("Host did not authorize the complete project reference inventory");
    const expected = new Set();
    for (const binding of value.inventory) {
      if (![binding.ownerSessionId, binding.conversationId, binding.piSessionId, binding.authorizationRevision].every(id) || !["active", "archived"].includes(binding.state)
        || expected.has(bindingKey(binding))) throw new Error("Invalid or duplicate authoritative project binding inventory");
      expected.add(bindingKey(binding));
    }
    for (const grant of value.grants) {
      if (!expected.delete(bindingKey(grant)) || typeof grant.readReferences !== "function" || typeof grant.assertCurrent !== "function") throw new Error("One or more project owners lack exact reference authorization");
    }
    if (expected.size || !value.inventory.some((binding) => binding.ownerSessionId === record.run.ownerSessionId && binding.conversationId === record.run.conversationId)) throw new Error("Completed run is absent from the complete authorized project inventory");
    record.grants = value.grants;
    assert(record);
  }
  const authority = Object.freeze({
    registerRun({ ownerSessionId, projectId, conversationId, turnId, assertCurrent }) {
      if (![ownerSessionId, projectId, conversationId, turnId].every(id)) throw new Error("Invalid authoritative maintenance run binding");
      const state = project(projectId);
      if (state.fence || state.claim || state.mutationErrors.size || state.recovered.size) throw new Error("Project cannot admit another run while fenced or under maintenance");
      syncAssert(assertCurrent);
      const key = JSON.stringify([ownerSessionId, projectId, conversationId, turnId]);
      if (knownRuns.has(key) || knownRuns.size >= 100_000) throw new Error("Maintenance run already registered or generation run limit reached");
      knownRuns.add(key);
      const handle = Object.freeze({});
      const run = { ownerSessionId, projectId, conversationId, turnId, assertCurrent, phase: "running", done: deferred() };
      runs.set(handle, run);
      state.runs.add(run);
      return handle;
    },
    completeRun(handle, { status }) {
      const run = runs.get(handle);
      if (!run || run.phase !== "running") throw new Error("Unknown or already completed Host run");
      syncAssert(run.assertCurrent);
      run.phase = status === "completed" ? "completed" : "ineligible";
      project(run.projectId).runs.delete(run);
      run.done.resolve();
    },
    async begin(handle) {
      const run = runs.get(handle);
      if (!run || run.phase !== "completed") throw new Error("Maintenance requires one exact completed Host run");
      syncAssert(run.assertCurrent);
      const state = project(run.projectId);
      if (state.fence || state.claim || state.runs.size || state.mutationErrors.size || state.recovered.size) throw new Error("Project is fenced, busy, or has unconfirmed reference mutations");
      run.phase = "consumed";
      const record = { projectId: run.projectId, claimId: randomUUID(), ticket: randomBytes(32).toString("base64url"), run,
        phase: "authorizing", expiresAt: now() + lifetimeMs, controller: new AbortController(), done: deferred(), removals: [], pending: true, grants: [] };
      state.claim = record;
      claims.set(record.ticket, record);
      try {
        await deadline(Promise.all([...state.mutations.values()].map((mutation) => mutation.promise)), drainTimeoutMs);
        if (state.fence || state.mutationErrors.size) throw new Error("Project was fenced or a reference mutation failed before maintenance");
        assert(record);
        record.authorization = await authorizeProject({ projectId: run.projectId, workerGeneration, packageContentHash,
          run: { ownerSessionId: run.ownerSessionId, conversationId: run.conversationId, turnId: run.turnId }, signal: record.controller.signal });
        validateAuthorization(record, record.authorization);
        await persist(record, "prepared");
        assert(record);
        record.phase = "ready";
        emit("maintenance-admitted", record, { bindings: record.grants.length });
        return Object.freeze({ ticket: record.ticket, claimId: record.claimId, projectId: record.projectId, workerGeneration });
      } catch (error) { record.pending = false; await fail(record, error); throw error; }
      finally { record.pending = false; }
    },
    async references(ticket) {
      const record = lookup(ticket);
      if (record.references) throw new Error("Project reference scan is single use");
      return operation(record, "scanning", async () => {
        const found = new Set();
        const collect = (values) => {
          if (!Array.isArray(values) || values.length > maxReferences) throw new Error("Invalid or oversized project snapshot reference result");
          for (const value of values) { if (!oid(value) || found.size >= maxReferences && !found.has(value)) throw new Error("Invalid or excessive project snapshot references"); found.add(value); }
        };
        for (const grant of record.grants) { assert(record); collect(await grant.readReferences()); assert(record); }
        collect(await record.authorization.readProjectReferences());
        assert(record);
        record.references = found;
        record.referencesHash = `sha256:${createHash("sha256").update(JSON.stringify([...found].sort())).digest("hex")}`;
        return [...found];
      });
    },
    async withDeletion(ticket, objectId, remove) {
      const record = lookup(ticket);
      if (!oid(objectId) || typeof remove !== "function" || !record.references || record.references.has(objectId)
        || record.removals.some((entry) => entry.objectId === objectId)) throw new Error("Deletion must name an unreferenced object once after the complete scan");
      return operation(record, "deleting", async () => {
        const removal = { objectId, state: "unconfirmed" };
        record.removals.push(removal);
        await persist(record, "removal-intent");
        assert(record);
        // The Host-supplied closure must constrain filesystem operations to
        // this project's physical checkpoint store, never a Worker path.
        const result = await remove({ projectId: record.projectId, objectId, claimId: record.claimId, signal: record.controller.signal });
        assert(record);
        removal.state = "removed";
        await persist(record, "removal-confirmed");
        return result;
      });
    },
    async withMarker(ticket, write) {
      const record = lookup(ticket);
      if (!record.references || record.marker || typeof write !== "function") throw new Error("Prune marker requires a completed reference scan and one Host-controlled write");
      return operation(record, "deleting", async () => {
        record.marker = "unconfirmed";
        await persist(record, "marker-intent"); assert(record);
        const result = await write({ projectId: record.projectId, claimId: record.claimId, signal: record.controller.signal });
        assert(record); record.marker = "written";
        await persist(record, "marker-confirmed");
        return result;
      });
    },
    async finish(ticket, { skipped = false } = {}) {
      const record = lookup(ticket);
      if (!record.references && !(skipped === true && !record.removals.length && !record.marker)) throw new Error("Maintenance cannot finish without a complete reference scan");
      if (record.pending) throw new Error("Project maintenance already has an operation in flight");
      record.pending = true;
      try {
        assert(record); record.phase = "receipting";
        await persist(record, "completed");
        assert(record);
        await release(record);
        record.phase = "completed";
        emit("maintenance-completed", record);
        return record.receipt;
      }
      catch (error) { record.pending = false; await fail(record, error); throw error; }
      finally { record.pending = false; }
    },
    async cancel(ticket, reason = "Maintenance interrupted") {
      const record = lookup(ticket);
      const error = new Error(reason);
      record.controller.abort(error);
      record.error = reason;
      record.phase = "unconfirmed";
      if (!record.pending) await fail(record, error);
    },
    async recover(ticket, verify) {
      const record = lookup(ticket);
      if (record.phase !== "unconfirmed" || record.pending || typeof verify !== "function") throw new Error("Maintenance recovery requires a stopped operation and Host evidence");
      record.pending = true;
      try {
        const evidence = await verify({ claimId: record.claimId, projectId: record.projectId, workerGeneration, packageContentHash,
        removals: record.removals.map((entry) => ({ ...entry })), marker: record.marker, receipt: record.receipt, pendingReceipt: record.pendingReceipt });
        if (evidence?.quiescent !== true || evidence.claimId !== record.claimId || evidence.projectId !== record.projectId || evidence.durable !== true
          || !id(evidence.receiptId) || !["restored", "committed"].includes(evidence.resolution)) throw new Error("Host cannot prove maintenance recovery; fence is retained");
        if (record.pendingReceipt) {
          const observed = evidence.latestReceipt;
          const { receiptId, durable, ...payload } = observed ?? {};
          if (durable === true && id(receiptId) && isDeepStrictEqual(payload, record.pendingReceipt)) {
            record.sequence = payload.sequence; record.outcome = payload.outcome; record.receipt = observed;
          } else if (!isDeepStrictEqual(observed, record.receipt ?? null)) throw new Error("Host did not reconcile the exact uncertain receipt commit");
          // The Host verifier must prove the writer transaction is quiescent;
          // the matching previous receipt/null then proves no later commit.
          record.pendingReceipt = undefined;
        }
        if (record.receipt) {
          // Recovery resolves the existing ledger; it must not rewrite an
          // uncertain unlink as "removed" or replace its original error.
          record.removals = structuredClone(record.receipt.removals);
          record.marker = record.receipt.marker ?? undefined;
          record.error = record.receipt.error ?? undefined;
          record.referencesHash = record.receipt.referencesHash ?? undefined;
          record.outcome = record.receipt.outcome ?? undefined;
        }
        if (["released", "resolved"].includes(record.receipt?.phase)) {
          if (!record.authorizationReleased) throw new Error("Durable terminal receipt lacks this Host's confirmed authorization release");
          unlock(record); record.phase = "recovered";
          emit("maintenance-recovered", record, { receiptId: record.receipt.receiptId, resolution: evidence.resolution });
          return;
        }
        record.recovery = { receiptId: evidence.receiptId, resolution: evidence.resolution };
        await release(record, "resolved");
        record.phase = "recovered";
        emit("maintenance-recovered", record, { receiptId: evidence.receiptId, resolution: evidence.resolution });
      } finally { record.pending = false; }
    },
    recoverClaim(claimId, verify) {
      const record = [...claims.values()].find((entry) => entry.claimId === claimId);
      if (!record) throw new Error("Unknown Host maintenance recovery claim");
      return authority.recover(record.ticket, verify);
    },
    async withReferenceMutation(projectId, work) {
      const state = project(projectId);
      if (state.fence || state.claim || state.mutationErrors.size || state.recovered.size) throw new Error("Project reference mutation blocked by maintenance or unconfirmed deletion");
      if (typeof work !== "function") throw new Error("Reference mutation requires Host work");
      const mutationId = randomUUID(), pending = deferred();
      state.mutations.set(mutationId, pending);
      try { return await work(); }
      catch (error) { state.mutationErrors.set(mutationId, error.message); emit("reference-mutation-unconfirmed", { projectId }, { mutationId, error: error.message }); throw Object.assign(error, { maintenanceMutationId: mutationId }); }
      finally { state.mutations.delete(mutationId); pending.resolve(); }
    },
    async recoverReferenceMutation(projectId, mutationId, verify) {
      const state = project(projectId);
      if (!state.mutationErrors.has(mutationId) || typeof verify !== "function" || await verify({ projectId, mutationId }) !== true) throw new Error("Reference mutation recovery is unconfirmed");
      state.mutationErrors.delete(mutationId);
    },
    restoreProjectFence(receipt, verifySource) {
      if (!receipt || receipt.format !== "pi-own-ohmygame-project-maintenance/v1" || !id(receipt.projectId) || !id(receipt.claimId)
        || !id(receipt.workerGeneration) || !/^sha256:[0-9a-f]{64}$/u.test(receipt.packageContentHash) || !id(receipt.receiptId) || receipt.durable !== true
        || !["prepared", "removal-intent", "removal-confirmed", "marker-intent", "marker-confirmed", "completed", "failed-safe", "unconfirmed"].includes(receipt.phase)
        || !Array.isArray(receipt.removals) || receipt.removals.length > maxReferences || receipt.removals.some((row) => !oid(row.objectId) || !["removed", "unconfirmed"].includes(row.state))
        || typeof verifySource !== "function" || verifySource(receipt) !== true) throw new Error("Cannot restore an unauthenticated Host maintenance journal");
      const state = project(receipt.projectId);
      if (state.claim || state.runs.size || state.mutations.size || state.recovered.has(receipt.claimId)) throw new Error("Maintenance recovery fence must be restored before project admission");
      const handle = Object.freeze({}), record = { state, receipt: structuredClone(receipt) };
      state.recovered.set(receipt.claimId, record);
      recoveryHandles.set(handle, record);
      emit("maintenance-restart-fenced", receipt, { sourceWorkerGeneration: receipt.workerGeneration });
      return handle;
    },
    async resolveRestoredFence(handle, verify) {
      const record = recoveryHandles.get(handle);
      if (!record || typeof verify !== "function") throw new Error("Unknown Host maintenance recovery fence");
      const evidence = await verify(structuredClone(record.receipt));
      if (!evidence || evidence.claimId !== record.receipt.claimId || evidence.projectId !== record.receipt.projectId
        || evidence.sourceWorkerGeneration !== record.receipt.workerGeneration || evidence.quiescent !== true || evidence.durable !== true
        || !id(evidence.receiptId) || !["restored", "committed"].includes(evidence.resolution)) throw new Error("Restarted maintenance remains unconfirmed; original fence is retained");
      record.state.recovered.delete(record.receipt.claimId);
      recoveryHandles.delete(handle);
      emit("maintenance-restart-recovered", record.receipt, { receiptId: evidence.receiptId, resolution: evidence.resolution });
    },
    fenceProject(projectId) {
      const state = project(projectId);
      if (state.fence) throw new Error("Project maintenance deletion fence already exists");
      const handle = Object.freeze({});
      state.fence = handle;
      fenceHandles.set(handle, state);
      return handle;
    },
    async waitForProjectDrain(handle) {
      const state = fenceHandles.get(handle);
      if (!state || state.fence !== handle) throw new Error("Unknown Host project deletion fence");
      if (state.recovered.size) throw new Error("Project maintenance from a previous process remains unconfirmed");
      await deadline(Promise.all([...(state.claim ? [state.claim.done.promise] : []), ...[...state.runs].map((run) => run.done.promise), ...[...state.mutations.values()].map((entry) => entry.promise)]), drainTimeoutMs);
      if (state.claim || state.runs.size || state.mutations.size || state.mutationErrors.size || state.recovered.size) throw new Error("Project maintenance or reference writer closure remains unconfirmed");
    },
    resumeProject(handle) {
      const state = fenceHandles.get(handle);
      if (!state || state.fence !== handle || state.claim || state.runs.size || state.mutations.size || state.mutationErrors.size || state.recovered.size) throw new Error("Cannot resume an unconfirmed project deletion");
      state.fence = undefined;
      fenceHandles.delete(handle);
    },
    status() {
      return { claims: [...claims.values()].map((record) => ({ projectId: record.projectId, claimId: record.claimId, phase: record.phase,
        expiresAt: record.expiresAt, error: record.error, marker: record.marker, outcome: record.outcome, authorizationReleased: Boolean(record.authorizationReleased),
        pendingReceipt: record.pendingReceipt ? { phase: record.pendingReceipt.phase, sequence: record.pendingReceipt.sequence } : undefined,
        removals: record.removals.map((entry) => ({ ...entry })) })),
      projects: [...projects.values()].filter((state) => state.fence || state.mutationErrors.size || state.recovered.size).map((state) => ({ projectId: state.projectId,
        deletionFenced: Boolean(state.fence), recoveredClaims: [...state.recovered.keys()], mutationErrors: [...state.mutationErrors].map(([mutationId, error]) => ({ mutationId, error })) })) };
    },
  });
  return authority;
}

const send = (channel, message) => new Promise((resolve, reject) => {
  if (!channel.connected) return reject(new Error("Project maintenance transport is disconnected"));
  channel.send(message, (error) => error ? reject(error) : resolve());
});
const errorText = (error) => typeof error?.message === "string" ? error.message : String(error ?? "Unknown project maintenance failure");

/** Async transport is essential: the Host must not block the Worker on Atomics
 * while asking that same Worker to execute a filesystem operation. */
export function attachParentProjectMaintenance(channel, { authority, begin, logger = () => {} }) {
  const performing = new Map(), tickets = new Map(), active = new Map();
  let closed = false;
  async function perform(request, kind) {
    const operationId = randomUUID(), pending = deferred();
    let reject;
    const promise = new Promise((resolve, fail) => { pending.resolve = resolve; reject = fail; });
    performing.set(operationId, { ...pending, reject, ticket: request.ticket, requestId: request.requestId });
    try {
      await send(channel, { type: "maintenance-perform", operationId, requestId: request.requestId, ticket: request.ticket, kind,
        ...(kind === "delete" ? { objectId: request.objectId } : {}) });
      return await promise;
    } finally { performing.delete(operationId); }
  }
  async function dispatch(message) {
    if (closed) throw new Error("Project maintenance transport is closed");
    if (!authority || typeof begin !== "function") throw new Error("OhMyGame project checkpoint maintenance requires Host completed-run proof, complete-owner writer barrier and durable maintenance receipts");
    if (message.operation === "begin") {
      const claim = await begin(message);
      tickets.set(claim.ticket, claim);
      return claim;
    }
    const claim = tickets.get(message.ticket);
    if (!claim) throw new Error("Unknown or consumed project maintenance transport ticket");
    if (message.operation === "references") return authority.references(message.ticket);
    if (message.operation === "delete") return authority.withDeletion(message.ticket, message.objectId, () => perform(message, "delete"));
    if (message.operation === "marker") return authority.withMarker(message.ticket, () => perform(message, "marker"));
    if (message.operation === "finish") {
      const receipt = await authority.finish(message.ticket, { skipped: message.skipped === true });
      tickets.delete(message.ticket);
      return receipt;
    }
    if (message.operation === "cancel") {
      if (authority.status().claims.some((entry) => entry.claimId === claim.claimId)) await authority.cancel(message.ticket, String(message.reason ?? "Worker interrupted maintenance").slice(0, 2048));
      else tickets.delete(message.ticket);
      return;
    }
    throw new Error("Unknown project maintenance operation");
  }
  function onMessage(message) {
    if (message?.type === "maintenance-performed") {
      const selected = performing.get(message.operationId);
      if (!selected || selected.ticket !== message.ticket || selected.requestId !== message.requestId) { logger({ event: "maintenance-unmatched-perform-receipt" }); return; }
      if (typeof message.error === "string") selected.reject(new Error(message.error)); else selected.resolve();
      return;
    }
    if (message?.type !== "maintenance-request") return;
    const task = (async () => {
      try { await send(channel, { type: "maintenance-response", requestId: message.requestId, value: await dispatch(message) }); }
      catch (error) { logger({ event: "maintenance-request-failed", operation: message.operation, error: errorText(error) }); await send(channel, { type: "maintenance-response", requestId: message.requestId, error: errorText(error) }); }
    })();
    active.set(task, message.projectId ?? tickets.get(message.ticket)?.projectId);
    void task.catch((error) => logger({ event: "maintenance-response-failed", error: error.message })).finally(() => active.delete(task));
  }
  channel.on("message", onMessage);
  return Object.freeze({
    async drain({ projectIds } = {}) {
      const wanted = projectIds ? new Set(projectIds) : undefined;
      const relevant = () => [...active].filter(([, projectId]) => !wanted || wanted.has(projectId)).map(([task]) => task);
      while (relevant().length) await Promise.all(relevant());
      if (authority?.status().claims.some((entry) => !wanted || wanted.has(entry.projectId))) throw new Error("Project checkpoint maintenance still has an unconfirmed removal or receipt; original lease is retained");
    },
    async disconnect(reason = "Worker disconnected during project maintenance") {
      closed = true;
      for (const selected of performing.values()) selected.reject(new Error(reason));
      for (const [ticket, claim] of tickets) if (authority?.status().claims.some((entry) => entry.claimId === claim.claimId)) await authority.cancel(ticket, reason);
      await Promise.allSettled([...active.keys()]);
      channel.removeListener("message", onMessage);
    },
  });
}

export function attachWorkerProjectMaintenance(channel, { admissionForRun }) {
  const pending = new Map(), running = new Map(), scopes = new WeakMap();
  let closed = false;
  function request(operation, payload = {}, work) {
    if (closed) return Promise.reject(new Error("Worker project maintenance is closed"));
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      pending.set(requestId, { resolve, reject, work, operation, ...payload });
      send(channel, { type: "maintenance-request", requestId, operation, ...payload }).catch((error) => { pending.delete(requestId); reject(error); });
    });
  }
  async function onMessage(message) {
    if (message?.type === "maintenance-response") {
      const selected = pending.get(message.requestId);
      if (!selected) return;
      pending.delete(message.requestId);
      if (typeof message.error === "string") selected.reject(new Error(message.error)); else selected.resolve(message.value);
      return;
    }
    if (message?.type !== "maintenance-perform") return;
    const selected = pending.get(message.requestId);
    let error;
    try {
      if (!selected || typeof selected.work !== "function" || selected.performing || selected.ticket !== message.ticket || selected.operation !== message.kind
        || message.kind === "delete" && selected.objectId !== message.objectId) throw new Error("Host maintenance operation does not match its pending Worker closure");
      selected.performing = true;
      await selected.work();
    } catch (cause) { error = errorText(cause); }
    try { await send(channel, { type: "maintenance-performed", operationId: message.operationId, requestId: message.requestId, ticket: message.ticket, error }); }
    catch (cause) { selected?.reject(cause); }
  }
  const listener = (message) => { void onMessage(message); };
  channel.on("message", listener);
  const selected = (claim) => { if (!scopes.has(claim)) throw new Error("Unknown Worker project maintenance scope"); return scopes.get(claim); };
  return Object.freeze({
    run(project, source, work) {
      const binding = { projectId: project.id, conversationId: source?.conversationId, turnId: source?.turnId };
      const task = (async () => {
        const admission = admissionForRun(binding);
        const claim = Object.freeze(await request("begin", { ...binding, admission }));
        scopes.set(claim, { referenced: false });
        try { const result = await work(claim); await request("finish", { ticket: claim.ticket, skipped: !selected(claim).referenced }); return result; }
        catch (error) {
          try { await request("cancel", { ticket: claim.ticket, reason: error.message }); }
          catch (cancelError) { throw new AggregateError([error, cancelError], "Project maintenance failed and its closure is unconfirmed"); }
          throw error;
        } finally { scopes.delete(claim); }
      })();
      running.set(task, binding.projectId);
      void task.finally(() => running.delete(task)).catch(() => {});
      return task;
    },
    async references(claim) { const state = selected(claim); const result = await request("references", { ticket: claim.ticket }); state.referenced = true; return result; },
    deleteObject(claim, objectId, work) { selected(claim); return request("delete", { ticket: claim.ticket, objectId }, work); },
    writeMarker(claim, work) { selected(claim); return request("marker", { ticket: claim.ticket }, work); },
    async drain({ projectIds } = {}) {
      const wanted = projectIds ? new Set(projectIds) : undefined;
      await Promise.all([...running].filter(([, projectId]) => !wanted || wanted.has(projectId)).map(([task]) => task));
    },
    async close() {
      await Promise.all([...running.keys()]);
      closed = true;
      channel.removeListener("message", listener);
      for (const value of pending.values()) value.reject(new Error("Worker maintenance transport closed"));
      pending.clear();
    },
  });
}
