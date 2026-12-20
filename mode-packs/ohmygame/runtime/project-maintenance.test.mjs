import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, readdir, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createProjectMaintenanceAuthority } from "./project-maintenance.mjs";

const objects = ["1", "2", "3", "4", "5"].map((character) => character.repeat(40));
const hash = `sha256:${"b".repeat(64)}`;
const defer = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
async function fixture(t, overrides = {}) {
  const temporary = await realpath(os.tmpdir()), directory = await mkdtemp(path.join(temporary, "omg-maintenance-"));
  t.after(async () => {
    const target = await realpath(directory);
    assert.equal(path.dirname(target).toLowerCase(), temporary.toLowerCase());
    assert.ok(path.basename(target).startsWith("omg-maintenance-"));
    await rm(target, { recursive: true, force: true });
  });
  for (const object of objects) await writeFile(path.join(directory, object), object);
  const inventory = [
    { ownerSessionId: "owner-a", conversationId: "conversation-a", piSessionId: "pi-a", authorizationRevision: "rev-a", state: "active" },
    { ownerSessionId: "owner-b", conversationId: "conversation-b", piSessionId: "pi-b", authorizationRevision: "rev-b", state: "archived" },
  ];
  const control = { valid: true, released: 0, reads: [], receipts: [], events: [], deletes: [], tick: 0, inventory,
    references: [[objects[0]], [objects[1]]], projectReferences: [objects[2]] };
  const assertCurrent = () => { if (!control.valid) throw new Error("owner permission revoked"); };
  const authority = createProjectMaintenanceAuthority({ workerGeneration: "worker-one", packageContentHash: hash,
    now: () => control.tick, lifetimeMs: 100, drainTimeoutMs: 15,
    async authorizeProject(request) {
      assert.equal(request.projectId, "project");
      return { projectId: "project", inventoryRevision: "inventory-rev", inventory, assertCurrent,
        grants: inventory.map((binding, index) => ({ ...binding, assertCurrent, async readReferences() { control.reads.push(binding.ownerSessionId); return control.references[index]; } })),
        async readProjectReferences() { control.reads.push("plugin-writes"); return control.projectReferences; },
        async release() { control.released++; if (control.releaseError) throw new Error("Host lease release failed"); },
      };
    },
    async writeReceipt(payload) { control.receipts.push(structuredClone(payload)); return { ...payload, durable: true, receiptId: `receipt-${control.receipts.length}` }; },
    logger(event) { control.events.push(event); }, ...overrides,
  });
  const run = () => authority.registerRun({ ownerSessionId: "owner-a", projectId: "project", conversationId: "conversation-a", turnId: `turn-${Math.random()}`, assertCurrent });
  const begin = async () => { const handle = run(); authority.completeRun(handle, { status: "completed" }); return { ...await authority.begin(handle), handle }; };
  const remove = async ({ projectId, objectId }) => { assert.equal(projectId, "project"); control.deletes.push(objectId); await unlink(path.join(directory, objectId)); };
  return { authority, control, directory, run, begin, remove, files: () => readdir(directory) };
}

test("one completed Host run grants one full active/archived/plugin scan and a durable per-object removal ledger", async (t) => {
  const f = await fixture(t);
  const running = f.run();
  await assert.rejects(f.authority.begin(running), /completed Host run/u);
  await assert.rejects(f.authority.begin({}), /completed Host run/u);
  f.authority.completeRun(running, { status: "cancelled" });
  const claim = await f.begin();
  assert.deepEqual(await f.authority.references(claim.ticket), objects.slice(0, 3));
  assert.deepEqual(f.control.reads, ["owner-a", "owner-b", "plugin-writes"]);
  await assert.rejects(f.authority.references(claim.ticket), /single use/u);
  await assert.rejects(f.authority.withDeletion(claim.ticket, objects[1], f.remove), /unreferenced/u);
  await assert.rejects(f.authority.withDeletion("fake", objects[3], f.remove), /Unknown/u);
  await f.authority.withDeletion(claim.ticket, objects[3], f.remove);
  const receipt = await f.authority.finish(claim.ticket);
  assert.equal(receipt.phase, "released");
  assert.equal(receipt.outcome, "completed");
  assert.deepEqual(f.control.receipts.map((row) => row.phase), ["prepared", "removal-intent", "removal-confirmed", "completed", "released"]);
  assert.deepEqual(f.control.receipts[1].removals, [{ objectId: objects[3], state: "unconfirmed" }]);
  assert.deepEqual(await f.files(), objects.filter((value) => value !== objects[3]));
  assert.equal(f.control.released, 1);
  await assert.rejects(f.authority.begin(claim.handle), /completed Host run/u);
  await assert.rejects(f.authority.withDeletion(claim.ticket, objects[4], f.remove), /consumed/u);
});

test("an unknown owner's missing grant causes zero scans, zero deletions and no successful prune receipt", async (t) => {
  let released = 0;
  const f = await fixture(t, { async authorizeProject() {
    const inventory = [
      { ownerSessionId: "owner-a", conversationId: "conversation-a", piSessionId: "pi-a", authorizationRevision: "rev-a", state: "active" },
      { ownerSessionId: "unknown-owner", conversationId: "hidden", piSessionId: "pi-hidden", authorizationRevision: "rev-hidden", state: "archived" },
    ];
    return { projectId: "project", inventoryRevision: "all-bindings", inventory, grants: [], assertCurrent() {}, readProjectReferences() { throw new Error("must not scan"); }, async release() { released++; } };
  } });
  await assert.rejects(f.begin(), /complete project reference inventory/u);
  assert.equal(released, 1);
  assert.equal(f.control.receipts.length, 0);
  assert.deepEqual(await f.files(), objects);
});

test("another owner's active run prevents maintenance until its real terminal closure", async (t) => {
  const f = await fixture(t);
  const first = f.run();
  const other = f.authority.registerRun({ ownerSessionId: "owner-b", projectId: "project", conversationId: "conversation-b", turnId: "other-turn", assertCurrent() {} });
  f.authority.completeRun(first, { status: "completed" });
  await assert.rejects(f.authority.begin(first), /busy/u);
  assert.equal(f.control.receipts.length, 0);
  f.authority.completeRun(other, { status: "cancelled" });
  const claim = await f.authority.begin(first);
  await f.authority.references(claim.ticket);
  await f.authority.finish(claim.ticket);
});

test("project deletion also waits for an existing registered run's terminal closure", async (t) => {
  const f = await fixture(t), run = f.run();
  const fence = f.authority.fenceProject("project");
  await assert.rejects(f.authority.waitForProjectDrain(fence), /timed out/u);
  assert.throws(() => f.authority.resumeProject(fence), /unconfirmed/u);
  f.authority.completeRun(run, { status: "cancelled" });
  await f.authority.waitForProjectDrain(fence);
  f.authority.resumeProject(fence);
});

test("revocation while scanning any owner leaves every object intact", async (t) => {
  const f = await fixture(t);
  const claim = await f.begin();
  f.control.valid = false;
  await assert.rejects(f.authority.references(claim.ticket), /permission revoked/u);
  assert.equal(f.control.released, 1);
  assert.deepEqual(await f.files(), objects);
  assert.equal(f.control.receipts.at(-1).phase, "released");
  assert.equal(f.control.receipts.at(-1).outcome, "failed-safe");
  assert.ok(f.control.events.some((row) => row.event === "maintenance-unconfirmed"));
});

test("existing branch mutation drains before the all-owner scan; later branch/import mutations are blocked through receipt", async (t) => {
  const f = await fixture(t), entered = defer(), finishBranch = defer();
  const mutation = f.authority.withReferenceMutation("project", async () => { entered.resolve(); await finishBranch.promise; f.control.references[1].push(objects[3]); });
  await entered.promise;
  const starting = f.begin();
  await assert.rejects(f.authority.withReferenceMutation("project", async () => {}), /blocked by maintenance/u);
  finishBranch.resolve();
  await mutation;
  const claim = await starting;
  assert.ok((await f.authority.references(claim.ticket)).includes(objects[3]));
  await assert.rejects(f.authority.withDeletion(claim.ticket, objects[3], f.remove), /unreferenced/u);
  await assert.rejects(f.authority.withReferenceMutation("project", async () => { throw new Error("import must not begin"); }), /blocked by maintenance/u);
  await f.authority.finish(claim.ticket);
  await f.authority.withReferenceMutation("project", async () => {});
});

test("revocation during real removal retains the exact uncertain ledger and blocks all later deletion until Host recovery", async (t) => {
  const f = await fixture(t), removed = defer(), returned = defer();
  const claim = await f.begin();
  await f.authority.references(claim.ticket);
  const deleting = f.authority.withDeletion(claim.ticket, objects[3], async (operation) => { await f.remove(operation); removed.resolve(); await returned.promise; });
  await removed.promise;
  f.control.valid = false;
  returned.resolve();
  await assert.rejects(deleting, /permission revoked/u);
  assert.deepEqual(f.authority.status().claims[0].removals, [{ objectId: objects[3], state: "unconfirmed" }]);
  assert.equal(f.control.receipts.at(-1).phase, "unconfirmed");
  assert.equal(f.control.released, 0);
  await assert.rejects(f.authority.withDeletion(claim.ticket, objects[4], f.remove), /requires recovery/u);
  assert.equal(await readFile(path.join(f.directory, objects[4]), "utf8"), objects[4]);
  const fence = f.authority.fenceProject("project");
  await assert.rejects(f.authority.waitForProjectDrain(fence), /timed out/u);
  await assert.rejects(f.authority.recover(claim.ticket, async () => ({ quiescent: true })), /cannot prove/u);
  await f.authority.recover(claim.ticket, async (input) => ({ ...input, quiescent: true, durable: true, receiptId: "recovery", resolution: "committed" }));
  await f.authority.waitForProjectDrain(fence);
  f.authority.resumeProject(fence);
  assert.equal(f.control.released, 1);
});

test("project deletion waits for scan, each removal, durable final receipt and authorization release", async (t) => {
  const receiptEntered = defer(), publish = defer();
  let f;
  f = await fixture(t, { async writeReceipt(payload) {
    f.control.receipts.push(structuredClone(payload));
    if (payload.phase === "completed") { receiptEntered.resolve(); await publish.promise; }
    return { ...payload, receiptId: "durable", durable: true };
  }, drainTimeoutMs: 1000 });
  const claim = await f.begin();
  const fence = f.authority.fenceProject("project");
  let drained = false;
  const draining = f.authority.waitForProjectDrain(fence).then(() => { drained = true; });
  await f.authority.references(claim.ticket);
  await f.authority.withDeletion(claim.ticket, objects[3], f.remove);
  const finishing = f.authority.finish(claim.ticket);
  await receiptEntered.promise;
  assert.equal(drained, false);
  assert.equal(f.control.released, 0);
  assert.throws(() => f.run(), /fenced/u);
  await assert.rejects(f.authority.withReferenceMutation("project", async () => {}), /blocked/u);
  publish.resolve();
  await finishing; await draining;
  assert.equal(drained, true);
  f.authority.resumeProject(fence);
});

test("interrupted in-flight removal does not unlock on cancellation or reuse the interrupted ticket", async (t) => {
  const f = await fixture(t), entered = defer(), proceed = defer();
  const claim = await f.begin();
  await f.authority.references(claim.ticket);
  const deletion = f.authority.withDeletion(claim.ticket, objects[3], async () => { entered.resolve(); await proceed.promise; });
  await entered.promise;
  await f.authority.cancel(claim.ticket, "Worker disappeared");
  await assert.rejects(f.authority.recover(claim.ticket, async () => ({ quiescent: true })), /stopped operation/u);
  assert.equal(f.control.released, 0);
  proceed.resolve();
  await assert.rejects(deletion, /requires recovery/u);
  assert.deepEqual(await f.files(), objects);
  assert.equal(f.authority.status().claims[0].phase, "unconfirmed");
});

test("an expired claim cannot delete and a failed reference writer needs explicit quiescent recovery", async (t) => {
  const f = await fixture(t), claim = await f.begin();
  await f.authority.references(claim.ticket);
  f.control.tick = 100;
  await assert.rejects(f.authority.withDeletion(claim.ticket, objects[3], f.remove), /expired/u);
  assert.deepEqual(await f.files(), objects);
  let mutationId;
  await assert.rejects(f.authority.withReferenceMutation("project", async () => { throw new Error("JSONL write unconfirmed"); }), (error) => { mutationId = error.maintenanceMutationId; return Boolean(mutationId); });
  assert.throws(() => f.run(), /fenced/u);
  await assert.rejects(f.authority.recoverReferenceMutation("project", mutationId, async () => false), /unconfirmed/u);
  await f.authority.recoverReferenceMutation("project", mutationId, async () => true);
  assert.ok(f.run());
});

test("forged final receipts cannot release the project after storage changed", async (t) => {
  const f = await fixture(t, { async writeReceipt(payload) { return { ...payload, claimId: payload.phase === "completed" ? "wrong" : payload.claimId, receiptId: "receipt", durable: true }; } });
  const claim = await f.begin(); await f.authority.references(claim.ticket);
  await f.authority.withDeletion(claim.ticket, objects[3], f.remove);
  await assert.rejects(f.authority.finish(claim.ticket), (error) => error.errors?.some((cause) => /exact removal ledger/u.test(cause.message)));
  assert.equal(f.control.released, 0);
  assert.equal(f.authority.status().claims[0].phase, "unconfirmed");
});

for (const outcome of ["completed", "failed-safe"]) test(`${outcome} remains recoverable when the real authorization release fails`, async (t) => {
  const f = await fixture(t), claim = await f.begin();
  f.control.releaseError = true;
  if (outcome === "completed") {
    await f.authority.references(claim.ticket);
    await assert.rejects(f.authority.finish(claim.ticket), /Host lease release failed/u);
  } else {
    f.control.valid = false;
    await assert.rejects(f.authority.references(claim.ticket), /authorization release are unconfirmed/u);
  }
  assert.equal(f.control.receipts.at(-1).phase, "unconfirmed");
  assert.equal(f.control.receipts.at(-1).outcome, outcome);
  const unresolved = structuredClone(f.control.receipts.at(-1));
  await assert.rejects(f.authority.withReferenceMutation("project", async () => {}), /blocked/u);
  f.control.releaseError = false;
  await f.authority.recover(claim.ticket, async (identity) => ({ ...identity, quiescent: true, durable: true, receiptId: "host-recovery", resolution: "committed" }));
  assert.equal(f.control.receipts.at(-1).phase, "resolved");
  assert.deepEqual(f.control.receipts.at(-1).recovery, { receiptId: "host-recovery", resolution: "committed" });
  assert.equal(f.control.receipts.at(-1).outcome, outcome);
  for (const field of ["removals", "marker", "error", "referencesHash", "outcome"]) assert.deepEqual(f.control.receipts.at(-1)[field], unresolved[field]);
  await f.authority.withReferenceMutation("project", async () => {});
});

test("revocation after the completed receipt commits records an unresolved exact outcome", async (t) => {
  let f;
  f = await fixture(t, { async writeReceipt(payload) {
    f.control.receipts.push(structuredClone(payload));
    if (payload.phase === "completed") f.control.valid = false;
    return { ...payload, receiptId: "durable", durable: true };
  } });
  const claim = await f.begin(); await f.authority.references(claim.ticket);
  await assert.rejects(f.authority.finish(claim.ticket), /permission revoked/u);
  assert.equal(f.control.receipts.at(-1).phase, "unconfirmed");
  assert.equal(f.control.receipts.at(-1).outcome, "completed");
  assert.equal(f.control.released, 0);
  assert.equal(f.authority.status().claims.length, 1);
});

test("external release alone cannot unlock the project before its released receipt is durable", async (t) => {
  const entered = defer(), acknowledged = defer();
  const f = await fixture(t, { async writeReceipt(payload) {
    if (payload.phase === "released") { entered.resolve(); await acknowledged.promise; }
    return { ...payload, receiptId: "durable", durable: true };
  } });
  const claim = await f.begin(); await f.authority.references(claim.ticket);
  const finish = f.authority.finish(claim.ticket);
  await entered.promise;
  assert.equal(f.control.released, 1);
  assert.equal(f.authority.status().claims[0].authorizationReleased, true);
  await assert.rejects(f.authority.withReferenceMutation("project", async () => {}), /blocked/u);
  acknowledged.resolve(); await finish;
  await f.authority.withReferenceMutation("project", async () => {});
});

for (const lostPhase of ["completed", "released"]) test(`an unknown ${lostPhase} COMMIT acknowledgment cannot be replaced by another payload at the same sequence`, async (t) => {
  let persisted;
  const f = await fixture(t, { async writeReceipt(payload) {
    const receipt = { ...structuredClone(payload), receiptId: "actually-committed", durable: true };
    if (payload.phase === lostPhase && !persisted) { persisted = receipt; throw new Error("COMMIT acknowledgment lost"); }
    return receipt;
  } });
  const claim = await f.begin(); await f.authority.references(claim.ticket);
  await assert.rejects(f.authority.finish(claim.ticket), /unconfirmed/u);
  assert.equal(f.authority.status().claims[0].pendingReceipt.phase, lostPhase);
  await assert.rejects(f.authority.recover(claim.ticket, async (identity) => ({ ...identity, quiescent: true, durable: true, receiptId: "proof", resolution: "committed" })), /exact uncertain receipt/u);
  await f.authority.recover(claim.ticket, async (identity) => ({ ...identity, latestReceipt: persisted, quiescent: true, durable: true, receiptId: "proof", resolution: "committed" }));
  assert.equal(f.control.released, 1);
  assert.equal(f.authority.status().claims.length, 0);
  await f.authority.withReferenceMutation("project", async () => {});
});

test("Host can recover a first prepared failure by exact claim ID without a returned Worker ticket", async (t) => {
  const written = [];
  const f = await fixture(t, { async writeReceipt(payload) {
    if (payload.phase === "prepared") throw new Error("prepared transaction rolled back before commit");
    written.push(structuredClone(payload));
    return { ...payload, receiptId: "durable-resolved", durable: true };
  } });
  await assert.rejects(f.begin(), /unconfirmed/u);
  const [status] = f.authority.status().claims;
  assert.equal(status.pendingReceipt.phase, "prepared");
  assert.equal(f.control.released, 0);
  assert.throws(() => f.authority.recoverClaim("unknown", async () => {}), /Unknown Host/u);
  await f.authority.recoverClaim(status.claimId, async (identity) => {
    assert.equal(identity.receipt, undefined);
    assert.equal(identity.pendingReceipt.phase, "prepared");
    return { ...identity, latestReceipt: null, quiescent: true, durable: true, receiptId: "host-durable-proof", resolution: "restored" };
  });
  assert.equal(f.control.released, 1);
  assert.equal(written.length, 1);
  assert.equal(written[0].sequence, 1);
  assert.equal(written[0].phase, "resolved");
  assert.equal(written[0].outcome, null);
  assert.equal(written[0].marker, null);
  assert.equal(written[0].referencesHash, null);
  assert.deepEqual(written[0].removals, []);
  assert.match(written[0].error, /prepared transaction rolled back/u);
  await f.authority.withReferenceMutation("project", async () => {});
});

test("a new Host generation restores only authenticated prior journal fences and needs explicit quiescent recovery", async (t) => {
  const f = await fixture(t), claim = await f.begin();
  await f.authority.references(claim.ticket);
  await f.authority.withDeletion(claim.ticket, objects[3], f.remove);
  await f.authority.cancel(claim.ticket, "process exit was not confirmed");
  const receipt = { ...f.control.receipts.at(-1), durable: true, receiptId: "old-durable-receipt" };
  const journalFile = path.join(f.directory, "maintenance-recovery.json");
  await writeFile(journalFile, JSON.stringify(receipt));
  const readBack = JSON.parse(await readFile(journalFile, "utf8"));
  const next = await fixture(t, { workerGeneration: "worker-two" });
  assert.throws(() => next.authority.restoreProjectFence(readBack, () => false), /unauthenticated/u);
  const restored = next.authority.restoreProjectFence(readBack, (ledger) => ledger.receiptId === "old-durable-receipt");
  assert.throws(() => next.run(), /fenced/u);
  await assert.rejects(next.authority.withReferenceMutation("project", async () => {}), /blocked/u);
  const fence = next.authority.fenceProject("project");
  await assert.rejects(next.authority.waitForProjectDrain(fence), /previous process/u);
  await assert.rejects(next.authority.resolveRestoredFence(restored, async () => ({ quiescent: true })), /remains unconfirmed/u);
  await next.authority.resolveRestoredFence(restored, async (ledger) => ({ claimId: ledger.claimId, projectId: ledger.projectId,
    sourceWorkerGeneration: ledger.workerGeneration, quiescent: true, durable: true, receiptId: "new-durable-recovery", resolution: "committed" }));
  await next.authority.waitForProjectDrain(fence);
  next.authority.resumeProject(fence);
  assert.ok(next.run());
});
