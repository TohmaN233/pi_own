import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, rmdirSync, writeFileSync, symlinkSync, linkSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createJiti } from "jiti";

const { bootstrapOhMyGameBackgroundJobs, readOhMyGamePendingJobIdentities, readOhMyGameBootstrapBinding } = await createJiti(import.meta.url).import("./ohmygame-background-bootstrap.ts");
const { parseStartupConfig } = await createJiti(import.meta.url).import("./startup-config.ts");
const hash = (letter) => `sha256:${letter.repeat(64)}`;
const job = (extra = {}) => ({ jobId: "job-a", kind: "scheduled", state: "pending", revision: 1, ownerSessionId: "owner-a", projectId: "project-a", conversationId: "alias-a", piSessionId: "actual-pi-a", packageContentHash: hash("a"), authorizationRevision: hash("b"), ...extra });

function fixture(t) {
  const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), "ohmygame-bootstrap-"));
  t.after(() => {
    const target = realpathSync(root);
    assert.equal(path.dirname(target).toLowerCase(), realpathSync(os.tmpdir()).toLowerCase());
    assert.ok(path.basename(target).startsWith("ohmygame-bootstrap-"));
    rmSync(target, { recursive: true, force: true });
  });
  return root;
}

function fakeDependencies(jobs = [job()], overrides = {}) {
  const calls = [];
  const packages = new Map();
  for (const item of jobs) packages.set(item.packageContentHash, { packageContentHash: item.packageContentHash, moduleId: "ohmygame", definition: { modePackId: "custom.game" }, runtimeAssets: [{ kind: "harness", id: "ohmygame" }] });
  const dependencies = {
    readJobs() { calls.push(["journal"]); return jobs; },
    readCurrentJob(_directory, id) { return jobs.find((item) => item.jobId === id); },
    async readPackage(id) { calls.push(["package", id]); return packages.get(id) ?? null; },
    async readBinding(_directory, item) { calls.push(["binding", item.jobId]); return { ...item, version: 1, phase: "bound", profileId: "custom.game", workspacePath: path.resolve("private-project"), creationSnapshotId: "original" }; },
    async readOwner(ownerSessionId) { calls.push(["owner", ownerSessionId]); const item = jobs.find((candidate) => candidate.ownerSessionId === ownerSessionId); return { ownerSessionId, alive: false, cwd: path.resolve("private-owner"), file: "private.jsonl", snapshot: { profileId: "custom.game", packageContentHash: item.packageContentHash, resourceSnapshotId: "snapshot-a" } }; },
    async verifyConversation(binding) { calls.push(["verify-conversation", binding.piSessionId]); },
    async authorizationRevision() { return hash("b"); },
    async startOwner(owner) { calls.push(["start", owner.ownerSessionId]); return { ...owner, alive: true }; },
    async dispatch(_archive, owner, item) { calls.push(["gateway", owner.ownerSessionId, item.projectId, item.conversationId]); },
    ...overrides,
  };
  return { calls, dependencies };
}

test("disabled builtin-only selection and missing journal never load a package or restore an owner", async () => {
  const first = fakeDependencies();
  const disabled = await bootstrapOhMyGameBackgroundJobs({ config: parseStartupConfig("general,coding"), dependencies: first.dependencies, logger() {} });
  assert.equal(disabled.phase, "skipped");
  assert.deepEqual(first.calls, []);
  const second = fakeDependencies([]);
  const empty = await bootstrapOhMyGameBackgroundJobs({ agentDirectory: path.resolve("unused"), config: parseStartupConfig("all"), dependencies: second.dependencies, logger() {} });
  assert.equal(empty.phase, "skipped");
  assert.deepEqual(second.calls, [["journal"]]);
});

test("only selected exact packages may restore the original owner and dispatch a metadata route", async () => {
  const { calls, dependencies } = fakeDependencies([job(), job({ jobId: "job-b" })]);
  const result = await bootstrapOhMyGameBackgroundJobs({ agentDirectory: path.resolve("private"), config: parseStartupConfig("module:ohmygame"), dependencies, logger() {} });
  assert.equal(result.phase, "completed");
  assert.deepEqual(result.activatedOwners, ["owner-a"]);
  assert.equal(calls.filter(([operation]) => operation === "start").length, 1);
  assert.equal(calls.filter(([operation]) => operation === "package").length, 1);
  assert.deepEqual(calls.filter(([operation]) => operation === "gateway"), [["gateway", "owner-a", "project-a", "alias-a"]]);
  assert.equal(calls.filter(([operation]) => operation === "verify-conversation").length, 2, "same binding is verified once before restore and once before activation, independent of job count");
  const disabled = fakeDependencies();
  const skipped = await bootstrapOhMyGameBackgroundJobs({ agentDirectory: path.resolve("private"), config: parseStartupConfig("module:other"), dependencies: disabled.dependencies, logger() {} });
  assert.equal(skipped.phase, "skipped");
  assert.ok(disabled.calls.every(([operation]) => ["journal", "package"].includes(operation)));
});

for (const failure of ["missing-package", "wrong-owner", "wrong-pi-session", "changed-permissions", "missing-jsonl"]) {
  test(`bootstrap retains ${failure} with an observable error and no activation`, async () => {
    const overrides = {
      "missing-package": { async readPackage() { return null; } },
      "wrong-owner": { async readOwner() { return { ownerSessionId: "another-owner", snapshot: {}, alive: false }; } },
      "wrong-pi-session": { async readBinding() { return { ...job(), version: 1, phase: "bound", workspacePath: path.resolve("private"), piSessionId: "another-pi" }; } },
      "changed-permissions": { async authorizationRevision() { return hash("c"); } },
      "missing-jsonl": { async verifyConversation() { throw new Error("Exact original transcript unavailable"); } },
    }[failure];
    const { calls, dependencies } = fakeDependencies([job()], overrides);
    const logs = [];
    const result = await bootstrapOhMyGameBackgroundJobs({ agentDirectory: path.resolve("private"), config: parseStartupConfig("all"), dependencies, logger: (entry) => logs.push(entry) });
    assert.equal(result.phase, "failed");
    assert.equal(result.issues.length, 1);
    assert.equal(logs[0].event, "recovery-refused");
    assert.ok(calls.every(([operation]) => !["start", "gateway"].includes(operation)));
  });
}

test("selected pending packages cannot race to claim the one shared runtime directory", async () => {
  const { calls, dependencies } = fakeDependencies([job(), job({ jobId: "job-c", ownerSessionId: "owner-c", packageContentHash: hash("c") })]);
  const result = await bootstrapOhMyGameBackgroundJobs({ agentDirectory: path.resolve("private"), config: parseStartupConfig("all"), dependencies, logger() {} });
  assert.equal(result.phase, "failed");
  assert.equal(result.issues[0].code, "BACKGROUND_PACKAGE_CONFLICT");
  assert.ok(calls.every(([operation]) => !["start", "gateway"].includes(operation)));
});

test("cancellation and permission changes racing bootstrap revoke activation without mutating the journal", async () => {
  for (const mode of ["cancelled", "changed-before-gateway"]) {
    let reads = 0;
    const { calls, dependencies } = fakeDependencies([job()], {
      readCurrentJob() {
        reads++;
        if (mode === "cancelled") return undefined;
        return reads === 1 ? job() : job({ revision: 2, authorizationRevision: hash("c") });
      },
    });
    const result = await bootstrapOhMyGameBackgroundJobs({ agentDirectory: path.resolve("private"), config: parseStartupConfig("all"), dependencies, logger() {} });
    assert.equal(result.phase, "failed");
    assert.ok(calls.every(([operation]) => operation !== "gateway"));
    if (mode === "cancelled") assert.ok(calls.every(([operation]) => operation !== "start"));
  }
});

test("real readonly journal reads metadata only, excludes terminal jobs and refuses unbound legacy identities", (t) => {
  const directory = fixture(t);
  assert.deepEqual(readOhMyGamePendingJobIdentities(directory), []);
  const data = path.join(directory, "ohmygame/runtime-data");
  mkdirSync(data, { recursive: true });
  const db = new DatabaseSync(path.join(data, "background-jobs.sqlite"));
  db.exec("CREATE TABLE jobs(id TEXT PRIMARY KEY,state TEXT,revision INTEGER,due INTEGER,job TEXT);CREATE INDEX jobs_due ON jobs(state,due)");
  const insert = db.prepare("INSERT INTO jobs VALUES(?,?,?,?,?)");
  const original = job();
  insert.run(original.jobId, original.state, 1, Date.now() + 100_000, JSON.stringify({ format: "pi-own-ohmygame-job/v1", ...original, prompt: "Private prompt must not appear in bootstrap metadata" }));
  insert.run("done", "completed", 1, 0, JSON.stringify({ malformed: "Terminal work must not be restored" }));
  insert.run("missed", "missed", 1, 0, JSON.stringify({ malformed: "Missed work requires an explicit user decision" }));
  db.close();
  assert.deepEqual(readOhMyGamePendingJobIdentities(directory), [original]);
  const writer = new DatabaseSync(path.join(data, "background-jobs.sqlite"));
  writer.prepare("UPDATE jobs SET job=? WHERE id=?").run(JSON.stringify({ format: "pi-own-ohmygame-job/v1", ...original, piSessionId: undefined }), original.jobId);
  writer.close();
  assert.throws(() => readOhMyGamePendingJobIdentities(directory), /migration is required/u);
});

test("exact durable binding refuses a file link or parent junction outside Host storage", async (t) => {
  const root = fixture(t);
  const outside = path.join(root, "outside");
  const agent = path.join(root, "agent");
  const directory = path.join(agent, "ohmygame/conversation-bindings");
  mkdirSync(directory, { recursive: true });
  mkdirSync(outside);
  const expected = job();
  const name = createHash("sha256").update(JSON.stringify([expected.ownerSessionId, expected.projectId, expected.conversationId])).digest("hex");
  const record = { ...expected, version: 1, phase: "bound", workspacePath: root, profileId: "custom.game" };
  const file = path.join(directory, `${name}.json`);
  writeFileSync(file, JSON.stringify(record));
  assert.deepEqual(await readOhMyGameBootstrapBinding(agent, expected), record);
  rmSync(file);
  const external = path.join(outside, "private.json");
  writeFileSync(external, JSON.stringify(record));
  if (process.platform === "win32") linkSync(external, file);
  else symlinkSync(external, file, "file");
  await assert.rejects(readOhMyGameBootstrapBinding(agent, expected), /unlinked regular/u);
  rmSync(file);
  rmdirSync(directory);
  symlinkSync(outside, directory, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(readOhMyGameBootstrapBinding(agent, expected), /escapes Host private/u);
  rmSync(directory);
});

test("Host startup skips only already-missed pending schedules and preserves quota or ambiguous work", (t) => {
  const directory = fixture(t);
  const data = path.join(directory, "ohmygame/runtime-data");
  mkdirSync(data, { recursive: true });
  const db = new DatabaseSync(path.join(data, "background-jobs.sqlite"));
  db.exec("CREATE TABLE jobs(id TEXT PRIMARY KEY,state TEXT,revision INTEGER,due INTEGER,job TEXT);CREATE INDEX jobs_due ON jobs(state,due)");
  const insert = db.prepare("INSERT INTO jobs VALUES(?,?,?,?,?)");
  const rows = [
    [job({ jobId: "old-schedule" }), 199],
    [job({ jobId: "at-startup" }), 200],
    [job({ jobId: "future-schedule" }), 201],
    [job({ jobId: "quota-due", kind: "limit-resume" }), 1],
    ...["prepared", "dispatching", "cancel-requested", "accepted"].map((state) => [job({ jobId: state, state }), 1]),
  ];
  for (const [item, due] of rows) insert.run(item.jobId, item.state, 1, due, JSON.stringify({ format: "pi-own-ohmygame-job/v1", ...item }));
  const before = db.prepare("SELECT id,state,revision,job FROM jobs ORDER BY id").all();
  db.close();
  const pending = readOhMyGamePendingJobIdentities(directory, undefined, { startedAt: 200 });
  assert.deepEqual(pending.map((item) => item.jobId), ["accepted", "cancel-requested", "dispatching", "future-schedule", "prepared", "quota-due"]);
  const reader = new DatabaseSync(path.join(data, "background-jobs.sqlite"), { readOnly: true });
  try { assert.deepEqual(reader.prepare("SELECT id,state,revision,job FROM jobs ORDER BY id").all(), before, "readonly bootstrap must not relabel or consume missed jobs"); }
  finally { reader.close(); }
});
