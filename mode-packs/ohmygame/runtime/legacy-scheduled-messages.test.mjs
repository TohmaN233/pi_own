import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile, appendFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { createLegacyScheduledMessageMigration, LEGACY_SCHEDULE_FILE, legacyScheduleJobId, readLegacyScheduledMessageSource } from "./legacy-scheduled-messages.mjs";
import { openBackgroundJobJournal } from "./background-job-journal.mjs";
import { JOB_INPUT_FORMAT, expectedActualInputHash } from "./background-job-contract.mjs";

const hash = (letter) => `sha256:${letter.repeat(64)}`;
const entry = (extra = {}) => ({ id: "legacy-original-id", projectId: "original-project", conversationId: "original-conversation-alias", prompt: "  Original 提示\r\nPreserve every byte. ", at: 1000, ...extra });

async function fixture(t, entries = [entry()]) {
  let journal;
  t.after(() => journal?.close());
  const temporaryRoot = await realpath(os.tmpdir());
  const directory = await mkdtemp(path.join(temporaryRoot, "ohmygame-legacy-schedule-"));
  t.after(async () => {
    const target = await realpath(directory);
    assert.equal(path.dirname(target).toLowerCase(), temporaryRoot.toLowerCase());
    assert.ok(path.basename(target).startsWith("ohmygame-legacy-schedule-"));
    await rm(target, { recursive: true, force: true });
  });
  const dataDirectory = path.join(directory, "data");
  await mkdir(dataDirectory);
  const file = path.join(dataDirectory, LEGACY_SCHEDULE_FILE);
  await writeFile(file, `${JSON.stringify({ messages: entries }, null, 2)}\n`);
  const original = await readFile(file);
  const state = { now: 200, selected: true, permitted: true, revision: hash("b"), view: true, promptView: true,
    owners: [{ version: 1, phase: "bound", ownerSessionId: "original-owner", projectId: entry().projectId, conversationId: entry().conversationId,
      piSessionId: "original-real-pi-id", workspacePath: path.join(directory, "project"), profileId: "custom.original-game", packageContentHash: hash("a") }],
    authorizeCalls: 0, ownerLookups: 0, proofCalls: 0, beforePermit: undefined, assertHook: undefined };
  journal = openBackgroundJobJournal(dataDirectory, { now: () => state.now });
  const logs = [];
  const controller = (overrides = {}) => createLegacyScheduledMessageMigration({ dataDirectory, journal, now: () => state.now, logger: (event) => logs.push(event),
    assertModeSelected() { if (!state.selected) throw new Error("Game mode is not selected"); },
    async authorizeView() { return { metadata: state.view, prompt: state.promptView, ownerSessionId: "original-owner", authorizationRevision: state.revision }; },
    async findOwners() { state.ownerLookups++; return state.owners; },
    async authorizeOwner({ binding, existingJob }) {
      state.authorizeCalls++;
      await state.beforePermit?.();
      if (!state.permitted) throw Object.assign(new Error("Host permission revoked; original task retained"), { code: "LEGACY_AUTHORIZATION_DENIED" });
      return { ownerSessionId: binding.ownerSessionId, projectId: binding.projectId, conversationId: binding.conversationId, piSessionId: binding.piSessionId,
        packageContentHash: binding.packageContentHash, authorizationRevision: state.revision,
        assertCurrent() { state.proofCalls++; state.assertHook?.(); if (!state.permitted) throw new Error("Host permission changed before import commit"); } };
    }, ...overrides,
  });
  return { directory, dataDirectory, file, original, state, logs, controller,
    get journal() { return journal; }, reopen() { journal.close(); journal = openBackgroundJobJournal(dataDirectory, { now: () => state.now }); } };
}

test("real upstream schedules migrate with stable IDs, exact input, atomic missed state and retained source", async (t) => {
  const entries = [entry(), entry({ id: "already-overdue", at: 100 }), entry({ id: "explicitly-missed", missed: true, at: 5000 })];
  const env = await fixture(t, entries);
  const migration = env.controller();
  const view = await migration.inspect({ includePrompts: true });
  assert.ok(view.records.every((item) => item.state === "pending-authorization"));
  assert.equal(view.records[0].prompt, entries[0].prompt);
  assert.equal(env.state.authorizeCalls, 0, "status must not restore an owner, daemon or model");
  const imported = await migration.migrate();
  assert.deepEqual(imported.records.map((item) => item.jobState), ["pending", "missed", "missed"]);
  for (const original of entries) {
    const stored = env.journal.get(legacyScheduleJobId(original.id));
    assert.equal(stored.prompt, original.prompt);
    assert.equal(stored.at, original.at);
    assert.equal(stored.ownerSessionId, "original-owner");
    assert.equal(stored.piSessionId, "original-real-pi-id");
    assert.equal(stored.packageContentHash, hash("a"));
    assert.equal(stored.authorizationRevision, hash("b"));
  }
  assert.deepEqual(await readFile(env.file), env.original);
  assert.equal(env.journal.dueIds().length, 0, "no expired import was ever dispatchable");
});

test("view/owner read failures are logged and propagate instead of looking like an authorized empty list", async (t) => {
  const env = await fixture(t), io = Object.assign(new Error("I/O failed at /private/prompt"), { code: "EIO" });
  await assert.rejects(env.controller({ async authorizeView() { throw io; } }).inspect(), (error) => error === io);
  await assert.rejects(env.controller({ async findOwners() { throw io; } }).inspect(), (error) => error === io);
  assert.ok(env.logs.some((event) => event.event === "legacy-schedule-view-failed" && event.error.includes("/private/prompt")));
  assert.ok(env.logs.some((event) => event.event === "legacy-schedule-owner-read-failed"));
  assert.deepEqual((await env.controller({ async authorizeView() { return { metadata: false }; } }).inspect()).records, []);
});

test("unexpected journal failures do not become per-record authorization denials", async (t) => {
  const env = await fixture(t), failure = new TypeError("unexpected journal implementation failure");
  const migration = env.controller({ journal: { get: env.journal.get, importLegacySchedule() { throw failure; } } });
  await assert.rejects(migration.migrate(), (error) => error === failure);
  assert.ok(env.logs.some((event) => event.event === "legacy-schedule-import-failed"));
  assert.equal(env.journal.get(legacyScheduleJobId(entry().id)), undefined);
});

test("async owner authorization accepts explicit rejection codes and never infers authority from a generic Error", async (t) => {
  const env = await fixture(t), internal = new Error("internal authorizeOwner bug");
  await assert.rejects(env.controller({ async authorizeOwner() { throw internal; } }).migrate(), (error) => error === internal);
  const denied = await env.controller({ async authorizeOwner() { throw Object.assign(new Error("explicit Host refusal"), { code: "LEGACY_AUTHORIZATION_DENIED" }); } }).migrate();
  assert.equal(denied.records[0].state, "authorization-denied");
  assert.equal(env.journal.get(legacyScheduleJobId(entry().id)), undefined);
});

test("repeated migration and restart preserve cancellation and completed receipts without new sends", async (t) => {
  const env = await fixture(t, [entry(), entry({ id: "already-completed" })]);
  await env.controller().migrate();
  const cancelledId = legacyScheduleJobId(entry().id);
  env.journal.cancel(cancelledId);
  env.state.now = 2000;
  const completedId = legacyScheduleJobId("already-completed");
  const claim = env.journal.prepare(completedId, { generation: "only-host-writer" });
  env.journal.dispatch(claim);
  let job = env.journal.bindSubmittedInput(claim, entry().prompt);
  const actualInputHash = expectedActualInputHash(entry().prompt);
  job = env.journal.bindActualInput(claim, actualInputHash);
  env.journal.confirmAccepted(claim, { format: JOB_INPUT_FORMAT, jobId: job.jobId, executionId: job.executionId, ownerSessionId: job.ownerSessionId,
    projectId: job.projectId, conversationId: job.conversationId, turnId: job.turnId, rawInputHash: job.rawInputHash, submittedInputHash: job.submittedInputHash,
    sessionId: job.piSessionId, actualInputHash, userEntryId: "real-user-receipt", receiptEntryId: "persisted-host-receipt", acceptedAt: 2000 });
  env.journal.complete(claim);
  const before = env.journal.list({ includeTerminal: true });
  env.reopen();
  const result = await env.controller().migrate();
  assert.ok(result.records.every((item) => item.state === "migrated"));
  assert.deepEqual(env.journal.list({ includeTerminal: true }), before);
  assert.equal(env.journal.hasWork(), false);
  assert.deepEqual(await readFile(env.file), env.original);
});

test("missing or ambiguous owners stay explicitly pending and never reveal prompts or call input authorization", async (t) => {
  const env = await fixture(t);
  for (const [owners, state] of [[[], "owner-unresolved"], [[env.state.owners[0], { ...env.state.owners[0], ownerSessionId: "another-owner" }], "owner-ambiguous"]]) {
    env.state.owners = owners;
    const migration = env.controller();
    const status = await migration.inspect({ includePrompts: true });
    assert.equal(status.records[0].state, state);
    assert.equal(Object.hasOwn(status.records[0], "prompt"), false);
    assert.equal((await migration.migrate()).records[0].state, state);
    assert.equal(env.journal.list().length, 0);
    assert.equal(env.state.authorizeCalls, 0);
  }
  assert.deepEqual(await readFile(env.file), env.original);
});

test("duplicate legacy IDs and changed immutable records conflict instead of minting a second task", async (t) => {
  const env = await fixture(t);
  await env.controller().migrate();
  const id = legacyScheduleJobId(entry().id);
  assert.equal(legacyScheduleJobId(entry({ prompt: "edited input" }).id), id);
  await writeFile(env.file, JSON.stringify({ messages: [entry({ prompt: "edited input" })] }));
  let result = await env.controller().migrate();
  assert.equal(result.records[0].state, "conflict");
  assert.equal(env.journal.get(id).prompt, entry().prompt);
  await writeFile(env.file, JSON.stringify({ messages: [entry(), entry({ at: 2000 })] }));
  result = await env.controller().migrate();
  assert.deepEqual(result.records.map((item) => item.state), ["conflict", "conflict"]);
  assert.equal(env.journal.list().length, 1);
});

test("permission changes cannot repin an imported task and rollback leaves no partially authorized row", async (t) => {
  const env = await fixture(t);
  let migration = env.controller();
  env.state.assertHook = () => { if (env.state.proofCalls === 2) env.state.permitted = false; };
  assert.equal((await migration.migrate()).records[0].state, "authorization-denied");
  assert.equal(env.journal.list().length, 0);
  const db = new DatabaseSync(env.journal.file, { readOnly: true });
  try { assert.deepEqual({ ...db.prepare("SELECT count,bytes FROM journal_size WHERE id=1").get() }, { count: 0, bytes: 0 }); }
  finally { db.close(); }
  env.state.permitted = true; env.state.assertHook = undefined;
  await migration.migrate();
  const prior = env.journal.get(legacyScheduleJobId(entry().id));
  env.state.revision = hash("c");
  migration = env.controller();
  assert.equal((await migration.migrate()).records[0].state, "authorization-changed");
  assert.equal((await migration.inspect()).records[0].state, "authorization-changed");
  assert.deepEqual(env.journal.get(prior.jobId), prior);
  assert.deepEqual(await readFile(env.file), env.original);
});

test("source edits during authorization revoke the exact snapshot and original bytes are never overwritten", async (t) => {
  const env = await fixture(t);
  env.state.beforePermit = () => appendFile(env.file, "\n");
  assert.equal((await env.controller().migrate()).records[0].state, "source-changed");
  assert.equal(env.journal.list().length, 0);
  assert.deepEqual(await readFile(env.file), Buffer.concat([env.original, Buffer.from("\n")]));
});

test("invalid entries are retained as diagnostics; malformed whole source and disabled mode never import", async (t) => {
  const env = await fixture(t, [entry({ prompt: "" }), entry({ id: "other-invalid", ownerSessionId: "forged-owner" })]);
  const status = await env.controller().inspect();
  assert.deepEqual(status.records.map((item) => item.state), ["invalid", "invalid"]);
  assert.equal(env.state.ownerLookups, 0);
  await writeFile(env.file, "invalid private source body");
  assert.equal((await env.controller().inspect()).sourceError.code, "LEGACY_SOURCE_INVALID");
  assert.equal(env.journal.list().length, 0);
  env.state.selected = false;
  await assert.rejects(env.controller().inspect(), /not selected/u);
  await assert.rejects(env.controller().migrate(), /not selected/u);
});

test("pagination and prompt visibility use Host view authorization rather than caller owner fields", async (t) => {
  const env = await fixture(t, [entry(), entry({ id: "second" })]);
  env.state.promptView = false;
  const controller = env.controller();
  const first = await controller.inspect({ limit: 1, includePrompts: true });
  assert.equal(first.records.length, 1);
  assert.equal(Object.hasOwn(first.records[0], "prompt"), false);
  const second = await controller.inspect({ after: first.nextAfter, includePrompts: true });
  assert.equal(second.records[0].legacyId, "second");
  env.state.view = false;
  assert.deepEqual((await controller.inspect({ includePrompts: true })).records, []);
  assert.deepEqual((await controller.migrate()).records, []);
  assert.equal(env.state.authorizeCalls, 0);
});

test("ordinary create cannot acquire import initial-state privileges", async (t) => {
  const env = await fixture(t);
  const ordinary = env.journal.create({ ownerSessionId: "owner", projectId: "p", conversationId: "c", prompt: "new prompt", at: 100,
    initialState: "missed", source: { format: "forged" } });
  assert.equal(ordinary.state, "pending");
  assert.throws(() => env.journal.importLegacySchedule({ kind: "scheduled", jobId: "forged" }, { initialState: "missed", assertCurrent() {} }), /Invalid Host/u);
  const source = readLegacyScheduledMessageSource(env.dataDirectory);
  assert.equal(source.records[0].entry.prompt, entry().prompt);
});

test("source whitespace and record order do not change identities or cause duplicate imports", async (t) => {
  const originals = [entry(), entry({ id: "second-original", at: 100 })];
  const env = await fixture(t, originals);
  await env.controller().migrate();
  const before = env.journal.list({ includeTerminal: true });
  await writeFile(env.file, JSON.stringify({ messages: [...originals].reverse() }));
  const reformatted = await readFile(env.file);
  env.reopen();
  const imported = await env.controller().migrate();
  assert.ok(imported.records.every((item) => item.state === "migrated"));
  assert.deepEqual(env.journal.list({ includeTerminal: true }), before);
  assert.deepEqual(await readFile(env.file), reformatted);
});
