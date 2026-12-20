import test from "node:test";
import assert from "node:assert/strict";
import { link, lstat, mkdir, mkdtemp, readFile, rename, rm, realpath, rmdir, stat, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { JOB_INPUT_FORMAT, hashActualInput, hashActualInputs, hashSubmittedInput, expectedActualInputHash } from "./background-job-contract.mjs";
import { openBackgroundJobJournal, inspectBackgroundJobJournal, hasBackgroundJobWork } from "./background-job-journal.mjs";
import { createProjectMaintenanceAuthority } from "./project-maintenance.mjs";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { once } from "node:events";

async function temporary(t) {
  const root = await realpath(os.tmpdir());
  const directory = await mkdtemp(path.join(root, "ohmygame-jobs-"));
  t.after(async () => {
    const resolved = await realpath(directory);
    assert.equal(path.dirname(resolved).toLowerCase(), root.toLowerCase());
    assert.ok(path.basename(resolved).startsWith("ohmygame-jobs-"));
    await rm(resolved, { recursive: true, force: true });
  });
  return directory;
}
const input = (extra = {}) => ({ ownerSessionId: "owner-a", projectId: "project-a", conversationId: "conversation-a", piSessionId: "real-pi-a", prompt: "Keep all text\r\n  bytes.", at: 100, ...extra });

const maintenance = (extra = {}) => ({ format: "pi-own-ohmygame-project-maintenance/v1", workerGeneration: "worker-a",
  packageContentHash: `sha256:${"a".repeat(64)}`, claimId: "claim-a", projectId: "project-a", ownerSessionId: "owner-a",
  conversationId: "conversation-a", turnId: "turn-a", inventoryRevision: "inventory-a", phase: "prepared", sequence: 1,
  referencesHash: null, removals: [], marker: null, error: null, outcome: null, recovery: null, ...extra });

test("maintenance receipts persist exact CAS steps, retry idempotently and reject authority changes", async (t) => {
  let journal;
  t.after(() => journal?.close());
  const directory = await temporary(t);
  journal = openBackgroundJobJournal(directory);
  const authorized = { assertCurrent() {} };
  const first = journal.writeMaintenanceReceipt(maintenance(), authorized);
  assert.equal(first.durable, true);
  assert.equal(journal.writeMaintenanceReceipt(maintenance(), authorized).receiptId, first.receiptId);
  const secondHandle = openBackgroundJobJournal(directory);
  try {
    assert.equal(secondHandle.writeMaintenanceReceipt(maintenance(), authorized).receiptId, first.receiptId);
    assert.throws(() => secondHandle.writeMaintenanceReceipt(maintenance({ ownerSessionId: "other" }), authorized), /conflicts/u);
  } finally { secondHandle.close(); }
  assert.throws(() => journal.writeMaintenanceReceipt(maintenance({ projectId: "other" }), authorized), /conflicts/u);
  const intent = maintenance({ sequence: 2, phase: "removal-intent", referencesHash: `sha256:${"b".repeat(64)}`,
    removals: [{ objectId: "1".repeat(40), state: "unconfirmed" }] });
  let checks = 0;
  assert.throws(() => journal.writeMaintenanceReceipt(intent, { assertCurrent() { if (++checks === 2) throw new Error("revoked before commit"); } }), /revoked before commit/u);
  assert.equal(journal.getMaintenanceReceipt("claim-a").sequence, 1);
  const second = journal.writeMaintenanceReceipt(intent, authorized);
  assert.equal(journal.writeMaintenanceReceipt(intent, authorized).receiptId, second.receiptId);
  assert.throws(() => journal.writeMaintenanceReceipt({ ...intent, sequence: 4 }, authorized), /advance/u);
  assert.throws(() => journal.writeMaintenanceReceipt({ ...intent, sequence: 3, phase: "completed" }, authorized), /phase/u);
  const confirmed = { ...intent, sequence: 3, phase: "removal-confirmed", removals: [{ ...intent.removals[0], state: "removed" }] };
  journal.writeMaintenanceReceipt(confirmed, authorized);
  assert.equal(journal.writeMaintenanceReceipt(maintenance(), authorized).receiptId, first.receiptId, "a delayed duplicate must not advance the latest ledger");
  assert.equal(journal.getMaintenanceReceipt("claim-a").sequence, 3);
  const marker = { ...confirmed, sequence: 4, phase: "marker-intent", marker: "unconfirmed" };
  journal.writeMaintenanceReceipt(marker, authorized);
  const marked = { ...marker, sequence: 5, phase: "marker-confirmed", marker: "written" };
  journal.writeMaintenanceReceipt(marked, authorized);
  const done = { ...marked, sequence: 6, phase: "completed", outcome: "completed" };
  const final = journal.writeMaintenanceReceipt(done, authorized);
  assert.deepEqual(journal.listUnresolvedMaintenanceReceipts(), [final], "completed work is not proof that its project lease was released");
  const lateFailure = { ...done, sequence: 7, phase: "unconfirmed", error: "lease release failed" };
  assert.throws(() => journal.writeMaintenanceReceipt({ ...lateFailure, marker: null }, authorized), /unchanged ledger/u);
  const pending = journal.writeMaintenanceReceipt(lateFailure, authorized);
  journal.close();
  journal = openBackgroundJobJournal(directory, { readOnly: true });
  assert.deepEqual(journal.getMaintenanceReceipt("claim-a"), pending);
  assert.deepEqual(journal.listUnresolvedMaintenanceReceipts(), [pending]);
  assert.throws(() => journal.writeMaintenanceReceipt(done, authorized), /writable authority/u);
  journal.close();
  journal = openBackgroundJobJournal(directory);
  const resolved = { ...lateFailure, sequence: 8, phase: "resolved", recovery: { receiptId: "recovery-a", resolution: "restored" } };
  assert.throws(() => journal.writeMaintenanceReceipt({ ...resolved, removals: [] }, authorized), /unchanged ledger/u);
  const receipt = journal.writeMaintenanceReceipt(resolved, authorized);
  assert.equal(journal.writeMaintenanceReceipt(resolved, authorized).receiptId, receipt.receiptId);
  assert.deepEqual(journal.listUnresolvedMaintenanceReceipts(), []);
  assert.throws(() => journal.writeMaintenanceReceipt({ ...resolved, sequence: 9 }, authorized), /advance/u);
  journal.close();
  journal = openBackgroundJobJournal(directory, { readOnly: true });
  assert.deepEqual(journal.getMaintenanceReceipt("claim-a"), receipt);
  assert.deepEqual(journal.listUnresolvedMaintenanceReceipts(), []);
});

test("maintenance receipt requires a separate confirmed release", async (t) => {
  let journal;
  t.after(() => journal?.close());
  const directory = await temporary(t);
  journal = openBackgroundJobJournal(directory);
  const authorized = { assertCurrent() {} };
  journal.writeMaintenanceReceipt(maintenance(), authorized);
  assert.throws(() => journal.writeMaintenanceReceipt(maintenance({ sequence: 2, phase: "unconfirmed", outcome: "completed", error: "unknown" }), authorized), /advance/u);
  const done = maintenance({ sequence: 2, phase: "completed", outcome: "completed" });
  journal.writeMaintenanceReceipt(done, authorized);
  assert.equal(journal.listUnresolvedMaintenanceReceipts().length, 1);
  const released = { ...done, sequence: 3, phase: "released" };
  const receipt = journal.writeMaintenanceReceipt(released, authorized);
  assert.equal(journal.writeMaintenanceReceipt(released, authorized).receiptId, receipt.receiptId);
  assert.deepEqual(journal.listUnresolvedMaintenanceReceipts(), []);
  assert.throws(() => journal.writeMaintenanceReceipt({ ...released, sequence: 4, phase: "unconfirmed", error: "late" }, authorized), /advance/u);
});

test("maintenance recovery can record a proven absent first commit without inventing work", async (t) => {
  let journal;
  t.after(() => journal?.close());
  journal = openBackgroundJobJournal(await temporary(t));
  const authorized = { assertCurrent() {} };
  const resolved = maintenance({ phase: "resolved", error: "first receipt was not committed",
    recovery: { receiptId: "host-proof", resolution: "restored" } });
  assert.throws(() => journal.writeMaintenanceReceipt({ ...resolved, referencesHash: `sha256:${"c".repeat(64)}` }, authorized), /empty proven-recovery/u);
  const receipt = journal.writeMaintenanceReceipt(resolved, authorized);
  assert.equal(journal.writeMaintenanceReceipt(resolved, authorized).receiptId, receipt.receiptId);
  assert.deepEqual(journal.listUnresolvedMaintenanceReceipts(), []);
});

test("real maintenance coordinator uses guarded SQLite receipts and retains uncertain deletion after reopen", async (t) => {
  let journal;
  t.after(() => journal?.close());
  const directory = await temporary(t);
  journal = openBackgroundJobJournal(directory);
  let allowed = true;
  const assertCurrent = () => { if (!allowed) throw new Error("authorization revoked"); };
  const binding = { ownerSessionId: "owner-a", conversationId: "conversation-a", piSessionId: "pi-a", authorizationRevision: "rev-a", state: "active" };
  const coordinator = createProjectMaintenanceAuthority({ workerGeneration: "worker-a", packageContentHash: `sha256:${"a".repeat(64)}`,
    async authorizeProject() { return { projectId: "project-a", inventoryRevision: "inventory-a", inventory: [binding],
      grants: [{ ...binding, assertCurrent, async readReferences() { return ["2".repeat(40)]; } }],
      assertCurrent, async readProjectReferences() { return []; }, async release() {} }; },
    async writeReceipt(payload) { return journal.writeMaintenanceReceipt(payload, { assertCurrent() {} }); },
  });
  const run = coordinator.registerRun({ ownerSessionId: "owner-a", projectId: "project-a", conversationId: "conversation-a", turnId: "turn-a", assertCurrent });
  coordinator.completeRun(run, { status: "completed" });
  const claim = await coordinator.begin(run);
  await coordinator.references(claim.ticket);
  await assert.rejects(coordinator.withDeletion(claim.ticket, "1".repeat(40), async () => { allowed = false; }), /authorization revoked/u);
  journal.close(); journal = openBackgroundJobJournal(directory, { readOnly: true });
  const [pending] = journal.listUnresolvedMaintenanceReceipts();
  assert.equal(pending.claimId, claim.claimId);
  assert.equal(pending.phase, "unconfirmed");
  assert.deepEqual(pending.removals, [{ objectId: "1".repeat(40), state: "unconfirmed" }]);
});

test("real SQLite maintenance receipts resolve an acknowledged release and a lost commit reply", async (t) => {
  let journal;
  t.after(() => journal?.close());
  journal = openBackgroundJobJournal(await temporary(t));
  const assertCurrent = () => {};
  const binding = { ownerSessionId: "owner-a", conversationId: "conversation-a", piSessionId: "pi-a", authorizationRevision: "rev-a", state: "active" };
  let loseReply = false;
  const coordinator = createProjectMaintenanceAuthority({ workerGeneration: "worker-a", packageContentHash: `sha256:${"a".repeat(64)}`,
    async authorizeProject() { return { projectId: "project-a", inventoryRevision: "inventory-a", inventory: [binding],
      grants: [{ ...binding, assertCurrent, async readReferences() { return []; } }],
      assertCurrent, async readProjectReferences() { return []; }, async release() {} }; },
    async writeReceipt(payload) {
      const result = journal.writeMaintenanceReceipt(payload, { assertCurrent });
      if (loseReply && payload.phase === "removal-intent") { loseReply = false; throw new Error("receipt reply lost after commit"); }
      return result;
    },
  });
  function completedRun(turnId) {
    const run = coordinator.registerRun({ ownerSessionId: "owner-a", projectId: "project-a", conversationId: "conversation-a", turnId, assertCurrent });
    coordinator.completeRun(run, { status: "completed" });
    return run;
  }
  const first = await coordinator.begin(completedRun("turn-1"));
  await coordinator.references(first.ticket);
  const finished = await coordinator.finish(first.ticket);
  assert.equal(finished.phase, "released");
  assert.equal(finished.outcome, "completed");
  assert.deepEqual(journal.listUnresolvedMaintenanceReceipts(), []);

  const second = await coordinator.begin(completedRun("turn-2"));
  await coordinator.references(second.ticket);
  loseReply = true;
  let removed = false;
  await assert.rejects(coordinator.withDeletion(second.ticket, "1".repeat(40), async () => { removed = true; }), /unconfirmed/u);
  assert.equal(removed, false, "a lost intent acknowledgement cannot start removal");
  const pending = journal.getMaintenanceReceipt(second.claimId);
  assert.equal(pending.phase, "removal-intent");
  await coordinator.recover(second.ticket, async (identity) => ({ ...identity, latestReceipt: pending,
    quiescent: true, durable: true, receiptId: "recovery-proof", resolution: "restored" }));
  const resolved = journal.getMaintenanceReceipt(second.claimId);
  assert.equal(resolved.phase, "resolved");
  assert.deepEqual(resolved.removals, pending.removals, "recovery must not rewrite uncertain deletion history");
  assert.deepEqual(journal.listUnresolvedMaintenanceReceipts(), []);
});

test("journal survives reopen, binds actual post-extension image input after dispatch and accepts once", async (t) => {
  let journal;
  t.after(() => journal?.close());
  const directory = await temporary(t);
  journal = openBackgroundJobJournal(directory, { now: () => 200 });
  const created = journal.create(input());
  const claim = journal.prepare(created.jobId, { generation: "worker-a" });
  journal.dispatch(claim);
  let job = journal.bindSubmittedInput(claim, "Prepared prompt with skill instructions");
  assert.equal(job.submittedInputHash, hashSubmittedInput("Prepared prompt with skill instructions"));
  const transformed = { role: "user", content: [{ type: "text", text: "mutated by extension" }, { type: "image", data: "aGk=", mimeType: "image/png" }] };
  const actualInputHash = hashActualInput(transformed);
  assert.notEqual(actualInputHash, expectedActualInputHash(job.prompt));
  job = journal.bindActualInput(claim, actualInputHash);
  assert.equal(journal.bindActualInput(claim, actualInputHash).revision, job.revision);
  assert.throws(() => journal.bindActualInput(claim, expectedActualInputHash("wrong")), /already differs/u);
  const receipt = { format: JOB_INPUT_FORMAT, jobId: job.jobId, executionId: job.executionId, ownerSessionId: job.ownerSessionId, projectId: job.projectId, conversationId: job.conversationId, turnId: job.turnId, rawInputHash: job.rawInputHash, submittedInputHash: job.submittedInputHash, actualInputHash, sessionId: job.piSessionId, userEntryId: "user-1", receiptEntryId: "receipt-1", acceptedAt: 200 };
  journal.confirmAccepted(claim, receipt);
  journal.close();
  journal = openBackgroundJobJournal(directory, { now: () => 500 });
  assert.equal(journal.confirmAccepted(claim, receipt).state, "accepted");
  journal.complete(claim);
  assert.throws(() => journal.prepare(job.jobId, { generation: "worker-b" }), /not due/u);
  assert.equal(inspectBackgroundJobJournal(directory).length, 0);
  assert.equal(inspectBackgroundJobJournal(directory, { includeTerminal: true })[0].acceptedReceipt.actualInputHash, actualInputHash);
});

test("expired dispatch remains ambiguous; cancellation and exact recovery never authorize replay", async (t) => {
  let journal;
  t.after(() => journal?.close());
  const directory = await temporary(t);
  let clock = 200;
  journal = openBackgroundJobJournal(directory, { now: () => clock });
  const created = journal.create(input());
  const claim = journal.prepare(created.jobId, { generation: "worker-a", leaseMs: 1 });
  journal.dispatch(claim);
  clock += 100_000;
  assert.throws(() => journal.prepare(created.jobId, { generation: "worker-b" }), /not due/u);
  journal.recover(claim, { status: "unconfirmed", reason: "writer live" });
  assert.equal(journal.get(created.jobId).state, "dispatching");
  assert.equal(journal.cancel(created.jobId).state, "cancel-requested");
  assert.throws(() => journal.bindSubmittedInput(claim, "No send after cancellation"), /stale/u);
  assert.equal(journal.recover(claim, { status: "not_started", quiescentProof: { processExited: true, ledgerIntent: "intent-1" } }).state, "cancelled");
  assert.throws(() => journal.dispatch(claim), /stale/u);
});

test("pending commands, unauthorized lookup and startup missed tasks stay durably observable", async (t) => {
  let journal;
  t.after(() => journal?.close());
  const directory = await temporary(t);
  journal = openBackgroundJobJournal(directory, { now: () => 200 });
  const command = journal.create(input({ prompt: "/publish secret" }));
  assert.throws(() => journal.prepare(command.jobId, { generation: "worker-a" }), /COMMAND_UNSUPPORTED/u);
  assert.equal(journal.get(command.jobId).state, "pending");
  journal.noteError(command.jobId, "authorization denied; lookup is not authoritative deletion");
  assert.match(journal.get(command.jobId).error, /authorization denied/u);
  const future = journal.create(input({ jobId: "future", at: 300 }));
  journal.markMissedAtStartup();
  assert.equal(journal.get(command.jobId).state, "missed");
  assert.equal(journal.get(future.jobId).state, "pending");
});

test("two Host journal handles cannot claim the same work or alias another owner's job", async (t) => {
  let first, second;
  t.after(() => { first?.close(); second?.close(); });
  const directory = await temporary(t);
  first = openBackgroundJobJournal(directory, { now: () => 200 });
  second = openBackgroundJobJournal(directory, { now: () => 200 });
  const job = first.create(input({ jobId: "stable-source-window" }));
  const claim = first.prepare(job.jobId, { generation: "worker-a" });
  assert.throws(() => second.prepare(job.jobId, { generation: "worker-b" }), /not due/u);
  assert.throws(() => second.create(input({ jobId: job.jobId, ownerSessionId: "owner-b" })), /different input/u);
  first.cancel(job.jobId);
  assert.throws(() => second.dispatch(claim), /stale/u);
  assert.deepEqual(second.list({ ownerSessionId: "owner-b" }), []);
});

test("canonical actual batch distinguishes image bytes, order and extension-created user entries", () => {
  const a = { role: "user", content: [{ type: "text", text: "hello" }] };
  const b = { role: "user", content: [{ type: "image", data: "aGk=", mimeType: "image/png" }] };
  assert.equal(hashActualInput(a), hashActualInput({ role: "user", content: "hello" }));
  assert.notEqual(hashActualInputs([a, b]), hashActualInputs([b, a]));
  assert.throws(() => hashActualInput({ role: "user", content: [{ type: "image", data: "not base64", mimeType: "image/png" }] }), /Unsupported/u);
});

test("legacy conversation aliases need explicit Host Pi identity migration and retain package pins", async (t) => {
  let journal;
  t.after(() => journal?.close());
  const directory = await temporary(t);
  journal = openBackgroundJobJournal(directory, { now: () => 200 });
  const legacy = journal.create(input({ piSessionId: undefined }));
  assert.throws(() => journal.prepare(legacy.jobId, { generation: "worker-a" }), /migration required/u);
  const pinned = { piSessionId: "actual-imported-pi-session", packageContentHash: `sha256:${"a".repeat(64)}`, authorizationRevision: "snapshot-v1" };
  const migrated = journal.bindHostIdentity(legacy.jobId, pinned);
  assert.equal(migrated.identityMigratedAt, 200);
  assert.notEqual(migrated.piSessionId, migrated.conversationId);
  assert.equal(journal.prepare(legacy.jobId, { generation: "worker-a" }).piSessionId, pinned.piSessionId);
  assert.throws(() => journal.bindHostIdentity(legacy.jobId, { ...pinned, piSessionId: "another-session" }), /identity changed/u);
  assert.throws(() => journal.bindHostIdentity(legacy.jobId, { ...pinned, authorizationRevision: "snapshot-v2" }), /identity changed/u);
});

test("indexed work presence ignores missed and terminal jobs and observes concurrent committed claims", async (t) => {
  let journal, second;
  t.after(() => { journal?.close(); second?.close(); });
  const directory = await temporary(t);
  assert.equal(hasBackgroundJobWork(directory), false, "absence must not create mutable bookkeeping");
  journal = openBackgroundJobJournal(directory, { now: () => 200 });
  const missed = journal.create(input());
  assert.equal(hasBackgroundJobWork(directory), true);
  journal.markMissedAtStartup();
  assert.equal(journal.get(missed.jobId).state, "missed");
  assert.equal(journal.hasWork(), false);
  second = openBackgroundJobJournal(directory, { now: () => 200 });
  const active = second.create(input({ jobId: "another-owner-task", ownerSessionId: "owner-b" }));
  assert.equal(journal.hasWork(), true, "an already-open Host observes another committed writer");
  const prepared = second.prepare(active.jobId, { generation: "worker-b" });
  assert.equal(journal.hasWork(), true);
  second.dispatch(prepared);
  second.cancel(active.jobId);
  assert.equal(journal.hasWork(), true, "cancel-requested dispatch still needs writer recovery");
  second.recover(prepared, { status: "not_started", quiescentProof: { sessionId: active.piSessionId, idle: true } });
  assert.equal(journal.hasWork(), false);
  const db = new DatabaseSync(journal.file, { readOnly: true });
  try {
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM jobs INDEXED BY jobs_due WHERE state IN ('pending','prepared','dispatching','cancel-requested','accepted') LIMIT 1").all();
    assert.ok(plan.some((row) => /SEARCH jobs USING COVERING INDEX jobs_due/u.test(row.detail)), JSON.stringify(plan));
  } finally { db.close(); }
});

test("main, WAL, SHM and initial rollback journal hardlinks cannot redirect writes", async (t) => {
  const root = await temporary(t);
  const outside = path.join(root, "private-outside.bin");
  const sentinel = Buffer.from("Host-private bytes must remain untouched");
  await writeFile(outside, sentinel);
  for (const [index, suffix] of ["", "-wal", "-shm", "-journal"].entries()) {
    const directory = path.join(root, `data-${index}`);
    await mkdir(directory);
    const linked = path.join(directory, `background-jobs.sqlite${suffix}`);
    await link(outside, linked);
    assert.throws(() => openBackgroundJobJournal(directory), { code: "OHMYGAME_JOURNAL_PATH_UNSAFE" });
    assert.throws(() => hasBackgroundJobWork(directory), { code: "OHMYGAME_JOURNAL_PATH_UNSAFE" });
    if (!suffix) assert.throws(() => inspectBackgroundJobJournal(directory), { code: "OHMYGAME_JOURNAL_PATH_UNSAFE" });
    assert.deepEqual(await readFile(outside), sentinel);
    await unlink(linked);
    assert.equal((await lstat(outside)).nlink, 1);
  }
});

test("redirected mode-data directories and reparse-point auxiliary paths are refused before SQLite", async (t) => {
  const root = await temporary(t);
  const outside = path.join(root, "outside");
  await mkdir(outside);
  const directory = path.join(root, "redirected-data");
  await symlink(outside, directory, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => openBackgroundJobJournal(directory), { code: "OHMYGAME_JOURNAL_PATH_UNSAFE" });
  assert.throws(() => openBackgroundJobJournal(path.join(directory, "new-child")), { code: "OHMYGAME_JOURNAL_PATH_UNSAFE" });
  assert.equal(await stat(path.join(outside, "new-child")).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error; }), false);
  await unlink(directory);
  await mkdir(directory);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const selected = path.join(directory, `background-jobs.sqlite${suffix}`);
    await symlink(outside, selected, process.platform === "win32" ? "junction" : "dir");
    assert.throws(() => openBackgroundJobJournal(directory), { code: "OHMYGAME_JOURNAL_PATH_UNSAFE" });
    await unlink(selected);
  }
});

test("file symlinks including dangling SQLite auxiliary links are rejected", { skip: process.platform === "win32" ? "file symlinks require a Windows privilege; real hardlinks and junctions are tested separately" : false }, async (t) => {
  const root = await temporary(t);
  const directory = path.join(root, "data");
  await mkdir(directory);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const selected = path.join(directory, `background-jobs.sqlite${suffix}`);
    await symlink(path.join(root, "nonexistent-private-target"), selected, "file");
    assert.throws(() => openBackgroundJobJournal(directory), { code: "OHMYGAME_JOURNAL_PATH_UNSAFE" });
    await unlink(selected);
  }
});

test("an open journal rechecks main identity before writes and recovers after the unsafe link is removed", async (t) => {
  let journal;
  t.after(() => journal?.close());
  const root = await temporary(t);
  journal = openBackgroundJobJournal(path.join(root, "data"), { now: () => 200 });
  const externalAlias = path.join(root, "outside-alias.sqlite");
  await link(journal.file, externalAlias);
  assert.throws(() => journal.create(input({ jobId: "not-written" })), { code: "OHMYGAME_JOURNAL_PATH_UNSAFE" });
  await unlink(externalAlias);
  assert.equal(journal.get("not-written"), undefined);
  assert.equal(journal.create(input({ jobId: "after-safe-repair" })).state, "pending");
});

test("directory replacement is detected or prevented by the platform's pinned SQLite handles", async (t) => {
  let journal;
  t.after(() => journal?.close());
  const root = await temporary(t);
  const directory = path.join(root, "data");
  const moved = path.join(root, "moved-data");
  journal = openBackgroundJobJournal(directory, { now: () => 200 });
  try { await rename(directory, moved); }
  catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(error.code)) { t.diagnostic(`Windows refused directory replacement while SQLite was open (${error.code})`); return; }
    throw error;
  }
  try {
    await mkdir(directory);
    assert.throws(() => journal.hasWork(), { code: "OHMYGAME_JOURNAL_PATH_UNSAFE" });
  } finally {
    await rmdir(directory);
    await rename(moved, directory);
  }
  assert.equal(journal.hasWork(), false);
});

test("ordinary WAL and SHM left by a killed Host recover committed jobs without deleting recovery evidence", { timeout: 15_000 }, async (t) => {
  let journal;
  t.after(() => journal?.close());
  const root = await temporary(t);
  const directory = path.join(root, "data");
  const source = `import {openBackgroundJobJournal} from ${JSON.stringify(new URL("./background-job-journal.mjs", import.meta.url).href)};
    const journal=openBackgroundJobJournal(${JSON.stringify(directory)},{now:()=>200});
    journal.create(${JSON.stringify(input({ jobId: "committed-before-crash" }))});
    process.send({ready:true});setInterval(()=>{},1000);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], { stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true });
  const exited = once(child, "exit");
  let diagnostics = "";
  child.stderr.on("data", (chunk) => { diagnostics = (diagnostics + String(chunk)).slice(-8192); });
  try {
    const [ready] = await Promise.race([once(child, "message"), exited.then(([code]) => { throw new Error(`Crash fixture exited before a WAL commit (${code}): ${diagnostics}`); })]);
    assert.equal(ready.ready, true, diagnostics);
    assert.ok((await stat(path.join(directory, "background-jobs.sqlite-wal"))).size > 0, "the test must preserve actual uncheckpointed WAL data");
    child.kill("SIGKILL");
    await exited;
    assert.ok((await lstat(path.join(directory, "background-jobs.sqlite-wal"))).isFile());
    journal = openBackgroundJobJournal(directory, { now: () => 300 });
    assert.equal(journal.get("committed-before-crash").prompt, input().prompt);
    assert.equal(journal.hasWork(), true);
    journal.create(input({ jobId: "written-after-recovery" }));
    journal.close();
    journal = openBackgroundJobJournal(directory, { now: () => 400 });
    assert.equal(journal.get("written-after-recovery").revision, 1);
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; }
  }
});
