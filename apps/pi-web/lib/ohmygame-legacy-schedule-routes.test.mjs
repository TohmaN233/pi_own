import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { DatabaseSync } from "node:sqlite";
import { createOhMyGameDaemonService } from "../../../mode-packs/ohmygame/runtime/daemon-service.mjs";
import { legacyScheduleJobId } from "../../../mode-packs/ohmygame/runtime/legacy-scheduled-messages.mjs";
import { openBackgroundJobJournal } from "../../../mode-packs/ohmygame/runtime/background-job-journal.mjs";

const jiti = createJiti(import.meta.url);
const { respondOhMyGameLegacySchedules } = await jiti.import("./ohmygame-legacy-schedule-routes.ts");
const { OhMyGameSessionBroker } = await jiti.import("./ohmygame-session-broker.ts");
const hash = (character) => `sha256:${character.repeat(64)}`;
async function fixture(t) {
  const temporary = await realpath(os.tmpdir()), directory = await mkdtemp(path.join(temporary, "omg-legacy-route-"));
  const dataDirectory = path.join(directory, "data"), source = path.join(directory, "source");
  await mkdir(dataDirectory); await mkdir(source);
  const service = createOhMyGameDaemonService({ sourceRoot: source, dataDirectory, logger() {} });
  t.after(async () => {
    await service.close(); const target = await realpath(directory);
    assert.equal(path.dirname(target).toLowerCase(), temporary.toLowerCase()); assert.ok(path.basename(target).startsWith("omg-legacy-route-"));
    await rm(target, { recursive: true, force: true });
  });
  const bindingDirectory = path.join(directory, "bindings"); await mkdir(bindingDirectory);
  const records = ["owner", "other"].map((ownerSessionId) => ({ version: 1, phase: "bound", ownerSessionId, projectId: "project", conversationId: `${ownerSessionId}-legacy-id`,
    workspacePath: path.join(directory, "workspace"), piSessionId: `${ownerSessionId}-actual-pi-id`, profileId: "game", packageContentHash: hash("a"), creationSnapshotId: "snapshot" }));
  for (const record of records) {
    const file = createHash("sha256").update(JSON.stringify([record.ownerSessionId, record.projectId, record.conversationId])).digest("hex");
    await writeFile(path.join(bindingDirectory, `${file}.json`), JSON.stringify(record));
  }
  const broker = new OhMyGameSessionBroker(bindingDirectory, {});
  const at = Date.now() + 3600_000;
  const messages = [
    { id: "future", projectId: "project", conversationId: "owner-legacy-id", prompt: "private owner's future prompt", at },
    { id: "past", projectId: "project", conversationId: "owner-legacy-id", prompt: "keep missed prompt", at: 1 },
    { id: "foreign", projectId: "project", conversationId: "other-legacy-id", prompt: "foreign secret must stay hidden", at },
    { id: "unassigned", projectId: "project", conversationId: "no-binding", prompt: "unassigned secret", at },
  ];
  const sourceFile = path.join(dataDirectory, "scheduled-messages.json"); await writeFile(sourceFile, JSON.stringify({ messages }));
  const control = { current: true, revision: hash("b"), readCount: 0, imported: 0, fences: [], schedulerFails: false, importHook: undefined };
  const assertCurrent = () => { if (!control.current) throw new Error("snapshot revoked private/path and prompt"); };
  const options = { viewer: { ownerSessionId: "owner", profileId: "game", packageContentHash: hash("a"), assertCurrent },
    createMigration: (callbacks) => service.createLegacyScheduleMigration(callbacks), listBindings: (project) => broker.listProjectConversationBindings(project),
    async authorizeRead(_binding, { includePrompt }) { control.readCount++; return { prompt: includePrompt, authorizationRevision: control.revision, assertCurrent }; },
    async authorizeImport(binding) { await control.importHook?.(); assertCurrent(); return { ownerSessionId: binding.ownerSessionId, projectId: binding.projectId, conversationId: binding.conversationId,
      piSessionId: binding.piSessionId, packageContentHash: binding.packageContentHash, authorizationRevision: control.revision, assertCurrent }; },
    withProjectFence: (project, work) => broker.withProjectOwnershipFence(project, async () => { control.fences.push(project); return work(); }),
    async afterImport() { control.imported++; if (control.schedulerFails) throw new Error("private scheduler error"); }, logger() {},
  };
  const request = (method = "GET", body, query = "", extra = {}) => new Request(`http://host/legacy-scheduled-messages${query}`, { method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), ...extra });
  const readJournal = (read) => { const journal = openBackgroundJobJournal(dataDirectory, { readOnly: true }); try { return read(journal); } finally { journal.close(); } };
  return { service, dataDirectory, sourceFile, messages, control, options, request, readJournal };
}

test("authenticated GET is redacted and paged, hides unassigned/foreign tasks, and never starts a Worker or creates SQLite", async (t) => {
  const f = await fixture(t);
  const response = await respondOhMyGameLegacySchedules(f.request("GET", undefined, "?limit=1"), f.options), page = await response.json();
  assert.equal(response.headers.get("cache-control"), "no-store"); assert.equal(response.status, 200);
  assert.equal(page.records.length, 1); assert.equal(page.records[0].prompt, undefined); assert.equal(page.nextAfter, 0);
  const rest = await (await respondOhMyGameLegacySchedules(f.request("GET", undefined, "?after=0&includePrompts=1"), f.options)).json();
  assert.equal(rest.records.length, 1); assert.equal(rest.records[0].prompt, "keep missed prompt");
  assert.equal(JSON.stringify(rest).includes("foreign secret"), false); assert.equal(JSON.stringify(rest).includes("unassigned"), false);
  assert.equal(f.service.status().phase, "idle"); assert.equal(f.service.status().leases, 0); assert.equal(f.control.imported, 0);
  await assert.rejects(lstat(path.join(f.dataDirectory, "background-jobs.sqlite")), { code: "ENOENT" });
});

test("POST imports exact owned Pi/package records atomically, keeps missed time, and retries preserve terminal state", async (t) => {
  const f = await fixture(t), original = await readFile(f.sourceFile);
  const ids = ["future", "past", "foreign", "unassigned"].map(legacyScheduleJobId);
  const records = [];
  for (const id of ids) records.push(...(await (await respondOhMyGameLegacySchedules(f.request("POST", { jobIds: [id] }), f.options)).json()).records);
  const page = { records };
  assert.deepEqual(page.records.map((record) => record.state), ["migrated", "migrated", "authorization-denied", "authorization-denied"]);
  assert.deepEqual(f.control.fences, ids.map(() => "project")); assert.equal(f.control.imported, 2);
  assert.equal(page.records[2].projectId, undefined); assert.equal(page.records[3].prompt, undefined);
  f.readJournal((journal) => {
    assert.equal(journal.get(ids[0]).piSessionId, "owner-actual-pi-id"); assert.equal(journal.get(ids[0]).conversationId, "owner-legacy-id");
    assert.equal(journal.get(ids[0]).state, "pending"); assert.equal(journal.get(ids[1]).state, "missed");
    assert.equal(journal.get(ids[2]), undefined); assert.equal(journal.get(ids[3]), undefined);
  });
  const writable = openBackgroundJobJournal(f.dataDirectory); writable.cancel(ids[0]); writable.close();
  const repeated = await (await respondOhMyGameLegacySchedules(f.request("POST", { jobIds: [ids[0]] }), f.options)).json();
  assert.equal(repeated.records[0].jobState, "cancelled"); assert.deepEqual(await readFile(f.sourceFile), original);
});

test("strict request fields and byte-stream limits reject forged owner/package or oversized payloads", async (t) => {
  const f = await fixture(t);
  for (const body of [{ ownerSessionId: "other", jobIds: [legacyScheduleJobId("future")] }, { jobIds: [] }, { jobIds: ["x", "x"] }, { jobIds: [legacyScheduleJobId("future"), legacyScheduleJobId("past")] }, { jobIds: ["x"], packageContentHash: hash("b") }]) {
    assert.equal((await respondOhMyGameLegacySchedules(f.request("POST", body), f.options)).status, 400);
  }
  assert.equal((await respondOhMyGameLegacySchedules(f.request("GET", undefined, "?ownerSessionId=other"), f.options)).status, 400);
  assert.equal((await respondOhMyGameLegacySchedules(f.request("GET", undefined, "?sessionId=other"), f.options)).status, 400);
  const body = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(" ".repeat(33 * 1024))); controller.close(); } });
  assert.equal((await respondOhMyGameLegacySchedules(f.request("POST", undefined, "", { headers: { "content-type": "application/json", "content-length": "1" }, body, duplex: "half" }), f.options)).status, 400);
  assert.equal(f.control.imported, 0);
});

test("revocation/cancellation cannot commit or expose diagnostics, and changed permissions never repin an imported task", async (t) => {
  const f = await fixture(t), id = legacyScheduleJobId("future");
  const abort = new AbortController(); f.control.importHook = () => abort.abort();
  const aborted = await respondOhMyGameLegacySchedules(f.request("POST", { jobIds: [id] }, "", { signal: abort.signal }), f.options);
  assert.equal(aborted.status, 403); await assert.rejects(lstat(path.join(f.dataDirectory, "background-jobs.sqlite")), { code: "ENOENT" });
  f.control.importHook = undefined;
  await respondOhMyGameLegacySchedules(f.request("POST", { jobIds: [id] }), f.options);
  f.control.revision = hash("c");
  const changed = await (await respondOhMyGameLegacySchedules(f.request("POST", { jobIds: [id] }), f.options)).json();
  assert.equal(changed.records[0].state, "authorization-changed"); assert.equal(f.readJournal((journal) => journal.get(id).authorizationRevision), hash("b"));
  f.control.current = false;
  const rejected = await respondOhMyGameLegacySchedules(f.request(), f.options);
  assert.equal(rejected.status, 403); assert.equal(JSON.stringify(await rejected.json()).includes("private/path"), false);
});

test("source errors are public-safe and scheduler failure reports retained migration separately", async (t) => {
  const f = await fixture(t); f.control.schedulerFails = true;
  const result = await (await respondOhMyGameLegacySchedules(f.request("POST", { jobIds: [legacyScheduleJobId("future")] }), f.options)).json();
  assert.equal(result.records[0].state, "migrated"); assert.equal(result.schedulerError.code, "LEGACY_SCHEDULE_SCHEDULER_UNAVAILABLE");
  await writeFile(f.sourceFile, "{invalid");
  const page = await (await respondOhMyGameLegacySchedules(f.request(), f.options)).json();
  assert.equal(page.sourcePresent, null); assert.equal(page.sourceError.reason, "The retained task source is unavailable or invalid");
  assert.equal(page.sourceError.code, "LEGACY_SOURCE_INVALID");
  assert.equal(JSON.stringify(page).includes(f.dataDirectory), false);
});

test("a matched owner's actual I/O failure is a visible internal error, not an empty list or authorization denial", async (t) => {
  const f = await fixture(t), logs = [], sensitive = path.join(f.dataDirectory, "private-prompt-path");
  f.options.logger = (event) => logs.push(event);
  f.options.authorizeRead = async () => { await readFile(sensitive); throw new Error("unreachable"); };
  const response = await respondOhMyGameLegacySchedules(f.request(), f.options), body = await response.json();
  assert.equal(response.status, 500); assert.equal(body.code, "LEGACY_SCHEDULE_INTERNAL_ERROR");
  assert.equal(JSON.stringify(body).includes("private-prompt-path"), false);
  assert.ok(logs.some((event) => event.event === "legacy-schedule-route-failed" && event.error.includes("private-prompt-path")));
});

test("real unexpected SQLite read and insert failures return redacted 500 diagnostics and never become permission problems", async (t) => {
  const f = await fixture(t), logs = [];
  f.options.logger = (event) => logs.push(event);
  const database = openBackgroundJobJournal(f.dataDirectory); database.close();
  const sql = new DatabaseSync(path.join(f.dataDirectory, "background-jobs.sqlite"));
  sql.exec("CREATE TRIGGER fail_import BEFORE INSERT ON jobs BEGIN SELECT RAISE(FAIL,'unexpected SQLite failure /private/prompt'); END"); sql.close();
  const insert = await respondOhMyGameLegacySchedules(f.request("POST", { jobIds: [legacyScheduleJobId("future")] }), f.options);
  assert.equal(insert.status, 500); assert.equal((await insert.json()).code, "LEGACY_SCHEDULE_INTERNAL_ERROR");
  assert.equal(f.control.imported, 0); assert.equal(f.readJournal((journal) => journal.get(legacyScheduleJobId("future"))), undefined);
  const corrupt = new DatabaseSync(path.join(f.dataDirectory, "background-jobs.sqlite")); corrupt.exec("DROP TABLE jobs"); corrupt.close();
  const read = await respondOhMyGameLegacySchedules(f.request(), f.options), body = await read.json();
  assert.equal(read.status, 500); assert.equal(body.code, "LEGACY_SCHEDULE_INTERNAL_ERROR");
  assert.equal(JSON.stringify(body).includes("/private/prompt"), false);
  assert.ok(logs.some((event) => event.error.includes("unexpected SQLite failure /private/prompt")));
  assert.ok(logs.some((event) => event.error.includes("no such table")));
});

test("generic asynchronous import errors return 500 while explicitly coded Host rejection remains a task-level refusal", async (t) => {
  const f = await fixture(t), logs = [];
  f.options.logger = (event) => logs.push(event);
  f.options.authorizeImport = async () => { throw new Error("internal authorizeOwner bug /private/prompt"); };
  const failed = await respondOhMyGameLegacySchedules(f.request("POST", { jobIds: [legacyScheduleJobId("future")] }), f.options), failure = await failed.json();
  assert.equal(failed.status, 500); assert.equal(failure.code, "LEGACY_SCHEDULE_INTERNAL_ERROR");
  assert.equal(JSON.stringify(failure).includes("/private/prompt"), false); assert.ok(logs.some((event) => event.error.includes("internal authorizeOwner bug /private/prompt")));
  f.options.authorizeImport = async () => { throw Object.assign(new Error("explicit Host rejection"), { code: "LEGACY_AUTHORIZATION_DENIED" }); };
  const denied = await respondOhMyGameLegacySchedules(f.request("POST", { jobIds: [legacyScheduleJobId("future")] }), f.options);
  assert.equal(denied.status, 200); assert.equal((await denied.json()).records[0].state, "authorization-denied");
  assert.equal(f.control.imported, 0);
});

for (const failure of ["revoked", "program"]) test(`confirmed single import still attempts scheduling when the response path is ${failure}`, async (t) => {
  const f = await fixture(t), createMigration = f.options.createMigration;
  let committed = false;
  f.options.createMigration = (callbacks) => {
    const controller = createMigration(callbacks);
    return { ...controller, async migrate(input) { const result = await controller.migrate(input); committed = true; if (failure === "revoked") f.control.current = false; return result; } };
  };
  f.options.authorizeRead = async () => ({ prompt: false, authorizationRevision: f.control.revision, assertCurrent() { if (committed && failure === "program") throw new TypeError("unexpected response bug /private/prompt"); } });
  const response = await respondOhMyGameLegacySchedules(f.request("POST", { jobIds: [legacyScheduleJobId("future")] }), f.options);
  assert.equal(response.status, failure === "revoked" ? 403 : 500);
  assert.equal(f.control.imported, 1);
  assert.equal(f.readJournal((journal) => journal.get(legacyScheduleJobId("future"))).state, "pending");
  assert.equal(JSON.stringify(await response.json()).includes("/private/prompt"), false);
});

test("package entry routes match the manifest and an older Host reports migration unavailable without breaking its gateway", async () => {
  const entryUrl = new URL("../../../mode-packs/ohmygame/entry.mjs", import.meta.url);
  const original = await readFile(entryUrl, "utf8");
  const contract = JSON.parse(await readFile(new URL("../../../mode-packs/ohmygame/runtime-contract.json", import.meta.url), "utf8"));
  for (const supported of [false, true]) {
    const code = `export async function dispatchOhMyGameGateway(){return Response.json({gateway:true});}export async function dispatchOhMyGameFrontendSession(){return Response.json({frontend:true});}${supported ? "export async function dispatchOhMyGameLegacySchedules(){return Response.json({legacy:true});}" : ""}`;
    const hostModule = `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
    let source = original.replace('"pi-own-host:ohmygame-runtime-host"', JSON.stringify(hostModule));
    source = source.replace(/from "(\.\/[^"\n]+)"/gu, (_all, relative) => `from ${JSON.stringify(new URL(relative, entryUrl).href)}`);
    source = source.replace('const sourceRoot = join(dirname(fileURLToPath(import.meta.url)), "upstream");', `const sourceRoot = ${JSON.stringify(fileURLToPath(new URL("./upstream", entryUrl)))};`);
    const entry = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
    assert.deepEqual(Object.keys(entry.routes).sort(), [...contract.routes].sort());
    assert.equal((await entry.routes.gateway.GET(new Request("http://host/gateway"))).status, 200);
    const response = await entry.routes["legacy-scheduled-messages"].GET(new Request("http://host/legacy-scheduled-messages"));
    assert.equal(response.status, supported ? 200 : 503);
    if (!supported) assert.equal((await response.json()).code, "LEGACY_SCHEDULE_UNAVAILABLE");
  }
});

test("explicit includeOwnerless inspection and claim adopt verified unassigned pre-Host tasks without exposing foreign owners", async (t) => {
  const f = await fixture(t);
  const unassignedId = legacyScheduleJobId("unassigned");
  const foreignId = legacyScheduleJobId("foreign");

  f.options.authorizeOwnerlessView = async ({ projectId, conversationId }) => ({
    metadata: projectId === "project" && conversationId === "no-binding",
    assertCurrent: () => {},
  });
  f.options.claimOwnerless = async ({ projectId, conversationId }) => {
    assert.equal(projectId, "project");
    assert.equal(conversationId, "no-binding");
    const bindingDirectory = path.join(path.dirname(f.dataDirectory), "bindings");
    const record = {
      version: 1,
      phase: "created",
      ownerSessionId: "owner",
      projectId: "project",
      conversationId: "no-binding",
      workspacePath: path.join(path.dirname(f.dataDirectory), "workspace"),
      piSessionId: "adopted-pi-id",
      profileId: "game",
      packageContentHash: hash("a"),
      creationSnapshotId: "snapshot",
    };
    const file = createHash("sha256").update(JSON.stringify([record.ownerSessionId, record.projectId, record.conversationId])).digest("hex");
    await writeFile(path.join(bindingDirectory, `${file}.json`), JSON.stringify(record));
  };

  const inspected = await (await respondOhMyGameLegacySchedules(f.request("GET", undefined, "?includeOwnerless=1"), f.options)).json();
  assert.ok(inspected.records.some((r) => r.jobId === unassignedId && r.state === "owner-unresolved" && r.prompt === undefined));
  assert.equal(inspected.records.some((r) => r.jobId === foreignId), false);

  const foreignClaim = await (await respondOhMyGameLegacySchedules(f.request("POST", { action: "claim", jobIds: [foreignId] }), f.options)).json();
  assert.equal(foreignClaim.records[0].state, "authorization-denied");

  const claimed = await (await respondOhMyGameLegacySchedules(f.request("POST", { action: "claim", jobIds: [unassignedId] }), f.options)).json();
  assert.equal(claimed.records[0].state, "migrated");
  assert.equal(f.readJournal((journal) => journal.get(unassignedId).piSessionId), "adopted-pi-id");
});
