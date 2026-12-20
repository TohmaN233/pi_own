import { DatabaseSync } from "node:sqlite";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { JOB_FORMAT, LIMIT_RESUME_PROMPT, hashRawInput, hashSubmittedInput, jobIdentity, validateAcceptedReceipt, assertBackgroundTextCommandSafe } from "./background-job-contract.mjs";
import { LEGACY_SCHEDULE_SOURCE_FORMAT, legacyScheduleJobId } from "./legacy-scheduled-messages.mjs";

export const BACKGROUND_JOURNAL_FILE = "background-jobs.sqlite";
const HAS_BACKGROUND_WORK_SQL = "SELECT 1 AS present FROM jobs INDEXED BY jobs_due WHERE state IN ('pending','prepared','dispatching','cancel-requested','accepted') LIMIT 1";
const MAX_JOBS = 10_000;
const MAX_JOB_BYTES = 2 * 1024 * 1024;
const MAX_JOURNAL_BYTES = 64 * 1024 * 1024;
const MAX_MAINTENANCE_STEPS = 200_000;
const MAINTENANCE_FORMAT = "pi-own-ohmygame-project-maintenance/v1";
const maintenancePhases = new Set(["prepared", "removal-intent", "removal-confirmed", "marker-intent", "marker-confirmed", "completed", "failed-safe", "unconfirmed", "released", "resolved"]);
const terminal = new Set(["completed", "cancelled", "deleted"]);
const states = new Set(["pending", "missed", "prepared", "dispatching", "accepted", "completed", "cancelled", "cancel-requested", "deleted"]);
const hash = (value) => typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value);
const time = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;

export function backgroundJournalPath(dataDirectory) {
  if (!path.isAbsolute(dataDirectory)) throw new Error("OhMyGame background journal requires an absolute mode-data directory");
  return path.join(dataDirectory, BACKGROUND_JOURNAL_FILE);
}

const sameIdentity = (one, two) => one.dev === two.dev && one.ino === two.ino;
const comparable = (value) => process.platform === "win32" ? value.toLowerCase() : value;
function pathFailure(message, cause) {
  return Object.assign(new Error(`Unsafe OhMyGame background journal path: ${message}`, cause ? { cause } : undefined), { code: "OHMYGAME_JOURNAL_PATH_UNSAFE" });
}
function optionalStat(file) {
  try { return lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
}

/** DatabaseSync accepts a filename, not an opened fd or an openat directory.
 * Pin canonical identities around every native operation. This detects path
 * replacement but cannot atomically prevent same-UID swaps inside SQLite's VFS.
 */
function guardedDatabase(dataDirectory, { readOnly = false, allowMissing = false } = {}) {
  const directory = path.resolve(dataDirectory);
  backgroundJournalPath(dataDirectory);
  let info = optionalStat(directory);
  if (!info && readOnly && allowMissing) return undefined;
  if (!info && !readOnly) {
    let ancestor = path.dirname(directory);
    while (!optionalStat(ancestor)) ancestor = path.dirname(ancestor);
    if (comparable(realpathSync(ancestor)) !== comparable(ancestor)) throw pathFailure(`${ancestor}: mode-data ancestor redirects outside its canonical path`);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    info = optionalStat(directory);
  }
  if (!info?.isDirectory() || info.isSymbolicLink() || info.ino === 0n || comparable(realpathSync(directory)) !== comparable(directory)) throw pathFailure(`${directory}: mode-data must be a stable canonical directory`);
  const directoryIdentity = info;
  const file = backgroundJournalPath(directory);
  const identities = new Map();
  const suffixes = ["", "-wal", "-shm", "-journal"];
  let rollbackGuard = true;
  let mainFd;
  let raw;
  let closed = false;
  function assertDirectory() {
    const current = optionalStat(directory);
    if (!current?.isDirectory() || current.isSymbolicLink() || !sameIdentity(current, directoryIdentity)
      || comparable(realpathSync(directory)) !== comparable(directory)) throw pathFailure(`${directory}: mode-data directory was replaced or redirected`);
  }
  function assertPaths({ closing = false } = {}) {
    assertDirectory();
    for (const suffix of rollbackGuard ? suffixes : suffixes.slice(0, 3)) {
      const selected = `${file}${suffix}`;
      const current = optionalStat(selected);
      const previous = identities.get(suffix);
      if (!current) {
        if (!suffix || previous && !closing && suffix !== "-journal") throw pathFailure(`${selected}: file disappeared while the journal was open`);
        identities.delete(suffix);
        continue;
      }
      if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1n || current.ino === 0n
        || comparable(realpathSync(selected)) !== comparable(selected)) throw pathFailure(`${selected}: expected a single-link regular file inside mode-data`);
      if (previous && !sameIdentity(previous, current)) throw pathFailure(`${selected}: file identity was replaced`);
      if (!suffix && mainFd !== undefined && !sameIdentity(current, fstatSync(mainFd, { bigint: true }))) throw pathFailure(`${file}: pathname no longer identifies the pinned main file`);
      identities.set(suffix, current);
    }
  }
  function checked(operation) {
    if (closed) throw new Error("OhMyGame guarded journal connection is closed");
    assertPaths();
    let result;
    let failure;
    try { result = operation(); }
    catch (error) { failure = error; }
    try { assertPaths(); }
    catch (error) { if (failure) throw new AggregateError([failure, error], "OhMyGame SQLite operation and path identity validation failed"); throw error; }
    if (failure) throw failure;
    return result;
  }
  function close() {
    if (closed) return;
    const failures = [];
    try { assertPaths(); } catch (error) { failures.push(error); }
    try { raw?.close(); } catch (error) { failures.push(error); }
    try { assertPaths({ closing: true }); } catch (error) { failures.push(error); }
    if (mainFd !== undefined) { try { closeSync(mainFd); } catch (error) { failures.push(error); } mainFd = undefined; }
    closed = true;
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, "OhMyGame SQLite close could not confirm safe path identities");
  }
  try {
    // Inspect every pre-existing auxiliary file before SQLite may read, recover
    // or truncate it. Dangling links are visible through lstat, unlike exists.
    for (const suffix of suffixes) {
      const selected = `${file}${suffix}`;
      const current = optionalStat(selected);
      if (!current) continue;
      if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1n || current.ino === 0n
        || comparable(realpathSync(selected)) !== comparable(selected)) throw pathFailure(`${selected}: file is linked, redirected or not regular`);
      identities.set(suffix, current);
    }
    if (!identities.has("") && readOnly && allowMissing) return undefined;
    if (!identities.has("") && !readOnly) {
      const created = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
      try { identities.set("", fstatSync(created, { bigint: true })); }
      finally { closeSync(created); }
    }
    mainFd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    assertPaths();
    raw = new DatabaseSync(file, { readOnly });
    assertPaths();
    return {
      exec(sql) { return checked(() => raw.exec(sql)); },
      prepare(sql) {
        const statement = checked(() => raw.prepare(sql));
        return Object.fromEntries(["get", "all", "run"].map((method) => [method, (...args) => checked(() => statement[method](...args))]));
      },
      close,
      finishWalInitialization() {
        // Switching an empty database to WAL may use -journal. Once SQLite
        // confirms WAL, this API never changes modes and checks only 3 paths.
        const mode = checked(() => raw.prepare("PRAGMA journal_mode").get());
        if (mode?.journal_mode !== "wal") throw new Error("OhMyGame background journal did not enter WAL mode");
        rollbackGuard = false;
      },
    };
  } catch (error) {
    // Release our descriptors on all setup failures. Never unlink or recreate a
    // suspicious database, and never treat ordinary crash WALs as stale locks.
    const failures = [error];
    if (raw) { try { raw.close(); } catch (cleanup) { failures.push(cleanup); } }
    if (mainFd !== undefined) { try { closeSync(mainFd); } catch (cleanup) { failures.push(cleanup); } }
    if (failures.length > 1) throw new AggregateError(failures, "OhMyGame guarded SQLite startup and cleanup failed");
    throw error;
  }
}

function validate(job) {
  if (!job || job.format !== JOB_FORMAT || !["scheduled", "limit-resume"].includes(job.kind) || !states.has(job.state)) throw new Error("Invalid OhMyGame durable background job");
  for (const field of ["jobId", "ownerSessionId", "projectId", "conversationId"]) jobIdentity(job[field], field);
  if (job.piSessionId !== undefined) jobIdentity(job.piSessionId, "Host Pi session identity");
  if (job.packageContentHash !== undefined && !hash(job.packageContentHash)) throw new Error("Invalid OhMyGame background package identity");
  if (job.authorizationRevision !== undefined) jobIdentity(job.authorizationRevision, "Host authorization revision");
  if (!time(job.at) || !time(job.createdAt) || !time(job.updatedAt) || !Number.isSafeInteger(job.revision) || job.revision < 1) throw new Error("Invalid OhMyGame background job revision/time");
  if (hashRawInput(job.prompt) !== job.rawInputHash || job.kind === "limit-resume" && job.prompt !== LIMIT_RESUME_PROMPT) throw new Error("OhMyGame durable background prompt changed");
  if (job.expectedActualInputHash !== undefined && !hash(job.expectedActualInputHash)) throw new Error("Invalid OhMyGame actual input hash");
  if (job.submittedInputHash !== undefined && !hash(job.submittedInputHash)) throw new Error("Invalid OhMyGame submitted input hash");
  if (job.executionId !== undefined) jobIdentity(job.executionId, "executionId");
  if (job.turnId !== undefined) jobIdentity(job.turnId, "turnId");
  if (Buffer.byteLength(JSON.stringify(job), "utf8") > MAX_JOB_BYTES) throw new Error("OhMyGame durable job exceeds 2 MiB");
  return job;
}

function validateMaintenanceReceipt(value, { allowLegacy = false } = {}) {
  if (allowLegacy && value && !Object.hasOwn(value, "outcome") && !Object.hasOwn(value, "recovery")) {
    // Older experimental records did not prove lease release. Preserve their
    // outcome where explicit and always leave them eligible for recovery.
    value = { ...value, outcome: ["completed", "failed-safe"].includes(value.phase) ? value.phase : null, recovery: null };
  }
  const fields = ["format", "workerGeneration", "packageContentHash", "claimId", "projectId", "ownerSessionId", "conversationId", "turnId", "inventoryRevision", "phase", "sequence", "referencesHash", "removals", "marker", "error", "outcome", "recovery"];
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== fields.length || fields.some((field) => !Object.hasOwn(value, field))
    || value.format !== MAINTENANCE_FORMAT || !hash(value.packageContentHash) || !maintenancePhases.has(value.phase)
    || !Number.isSafeInteger(value.sequence) || value.sequence < 1 || value.sequence > MAX_MAINTENANCE_STEPS
    || value.referencesHash !== null && !hash(value.referencesHash) || ![null, "unconfirmed", "written"].includes(value.marker)
    || ![null, "completed", "failed-safe"].includes(value.outcome)
    || value.error !== null && (typeof value.error !== "string" || value.error.length > 4000)
    || !Array.isArray(value.removals) || value.removals.length > 20_000) {
    throw new Error("Invalid Host project maintenance receipt");
  }
  for (const field of ["workerGeneration", "claimId", "projectId", "ownerSessionId", "conversationId", "turnId", "inventoryRevision"]) jobIdentity(value[field], field);
  if (value.recovery !== null) {
    if (!value.recovery || typeof value.recovery !== "object" || Array.isArray(value.recovery) || Object.keys(value.recovery).length !== 2
      || !["restored", "committed"].includes(value.recovery.resolution)) throw new Error("Invalid project maintenance recovery receipt");
    jobIdentity(value.recovery.receiptId, "maintenance recovery receipt identity");
  }
  const seen = new Set();
  for (const item of value.removals) {
    if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).length !== 2 || !/^[a-f0-9]{40}$/u.test(item.objectId)
      || !["unconfirmed", "removed"].includes(item.state) || seen.has(item.objectId)) throw new Error("Invalid project maintenance removal ledger");
    seen.add(item.objectId);
  }
  const unresolved = value.removals.filter((item) => item.state === "unconfirmed");
  if (unresolved.length > 1 || unresolved.length && value.removals.at(-1) !== unresolved[0]) throw new Error("Project maintenance has multiple or nonterminal uncertain removals");
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_JOB_BYTES) throw new Error("Project maintenance receipt exceeds 2 MiB");
  if (value.phase === "prepared" && (value.referencesHash !== null || value.removals.length || value.marker !== null)
    || value.phase === "removal-intent" && (!value.referencesHash || value.removals.at(-1)?.state !== "unconfirmed")
    || value.phase === "removal-confirmed" && (!value.referencesHash || value.removals.some((item) => item.state !== "removed"))
    || value.phase === "marker-intent" && (!value.referencesHash || unresolved.length || value.marker !== "unconfirmed")
    || value.phase === "marker-confirmed" && (!value.referencesHash || unresolved.length || value.marker !== "written")
    || value.phase === "completed" && (value.removals.some((item) => item.state !== "removed") || value.marker === "unconfirmed")
    || value.phase === "failed-safe" && (value.removals.length || value.marker !== null)
    || ["prepared", "removal-intent", "removal-confirmed", "marker-intent", "marker-confirmed"].includes(value.phase) && value.outcome !== null
    || value.phase === "completed" && value.outcome !== "completed" || value.phase === "failed-safe" && value.outcome !== "failed-safe"
    || value.phase === "released" && value.outcome === null || value.phase === "resolved" && value.recovery === null
    || value.phase !== "resolved" && value.recovery !== null) throw new Error("Project maintenance phase does not match its persisted work");
  return value;
}

function assertMaintenanceProgress(previous, next) {
  for (const field of ["format", "workerGeneration", "packageContentHash", "claimId", "projectId", "ownerSessionId", "conversationId", "turnId", "inventoryRevision"]) {
    if (previous[field] !== next[field]) throw new Error(`Project maintenance receipt changed its immutable ${field}`);
  }
  const finalDiagnostic = ["completed", "failed-safe"].includes(previous.phase) && next.phase === "unconfirmed";
  const closure = ["released", "resolved"].includes(next.phase);
  if ((finalDiagnostic || closure) && (finalDiagnostic && next.error === null || previous.referencesHash !== next.referencesHash || previous.marker !== next.marker
    || JSON.stringify(previous.removals) !== JSON.stringify(next.removals))) throw new Error("A maintenance closure or late failure may only record the unchanged ledger");
  if (closure && previous.error !== next.error) throw new Error("A maintenance closure cannot erase its earlier diagnostic");
  if (["released", "resolved"].includes(previous.phase) || ["completed", "failed-safe"].includes(previous.phase) && !finalDiagnostic && !closure
    || next.phase === "released" && !["completed", "failed-safe"].includes(previous.phase)
    || next.phase === "resolved" && ["released", "resolved"].includes(previous.phase)
    || next.sequence !== previous.sequence + 1
    || previous.phase === "unconfirmed" && !["unconfirmed", "resolved"].includes(next.phase) || next.phase === "prepared"
    || previous.outcome !== null && previous.outcome !== next.outcome
    || previous.outcome === null && next.outcome !== null && !["completed", "failed-safe"].includes(next.phase)
    || previous.referencesHash !== null && previous.referencesHash !== next.referencesHash
    || next.removals.length < previous.removals.length || next.removals.length > previous.removals.length + 1) {
    throw new Error("Project maintenance receipt did not advance its exact ledger");
  }
  for (let index = 0; index < previous.removals.length; index++) {
    const before = previous.removals[index], after = next.removals[index];
    if (before.objectId !== after.objectId || before.state === "removed" && after.state !== "removed"
      || before.state === "unconfirmed" && after.state === "removed" && next.phase !== "removal-confirmed") throw new Error("Project maintenance removal history regressed");
  }
  if (next.removals.length > previous.removals.length && (next.phase !== "removal-intent" || previous.marker !== null
    || previous.removals.some((item) => item.state !== "removed"))) throw new Error("Project maintenance cannot append an unadmitted removal");
  if (next.phase === "removal-intent" && next.removals.length !== previous.removals.length + 1) throw new Error("Project maintenance removal intent must append one object");
  if (next.phase === "removal-confirmed" && (previous.removals.at(-1)?.state !== "unconfirmed" || next.removals.at(-1)?.state !== "removed")) throw new Error("Project maintenance removal confirmation has no prior intent");
  if (previous.marker !== next.marker && !(previous.marker === null && next.marker === "unconfirmed" && next.phase === "marker-intent")
    && !(previous.marker === "unconfirmed" && next.marker === "written" && next.phase === "marker-confirmed")
    || next.phase === "marker-intent" && previous.marker !== null || next.phase === "marker-confirmed" && previous.marker !== "unconfirmed") {
    throw new Error("Project maintenance marker history regressed");
  }
}

/** Host-only durable state. Worker claims never supply owners, prompts or receipt hashes. */
export function openBackgroundJobJournal(dataDirectory, { now = Date.now, readOnly = false } = {}) {
  const file = backgroundJournalPath(dataDirectory);
  const db = guardedDatabase(dataDirectory, { readOnly });
  try {
    db.exec("PRAGMA busy_timeout=1000");
    if (!readOnly) {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL, due INTEGER NOT NULL, target TEXT NOT NULL, job TEXT NOT NULL); CREATE INDEX IF NOT EXISTS jobs_due ON jobs(state,due); CREATE INDEX IF NOT EXISTS jobs_target ON jobs(target,state)");
    db.finishWalInitialization();
    db.exec("CREATE TABLE IF NOT EXISTS journal_size(id INTEGER PRIMARY KEY CHECK(id=1),count INTEGER NOT NULL,bytes INTEGER NOT NULL)");
    db.exec("CREATE INDEX IF NOT EXISTS jobs_target_id ON jobs(target,id)");
    if (!db.prepare("SELECT id FROM journal_size WHERE id=1").get()) db.exec("INSERT INTO journal_size SELECT 1,count(*),coalesce(sum(length(CAST(job AS BLOB))),0) FROM jobs");
    db.exec("CREATE TABLE IF NOT EXISTS maintenance_claims(id TEXT PRIMARY KEY,project TEXT NOT NULL,sequence INTEGER NOT NULL,phase TEXT NOT NULL,payload TEXT NOT NULL,payload_hash TEXT NOT NULL,receipt_id TEXT NOT NULL); CREATE INDEX IF NOT EXISTS maintenance_project_phase ON maintenance_claims(project,phase); CREATE TABLE IF NOT EXISTS maintenance_steps(claim_id TEXT NOT NULL,sequence INTEGER NOT NULL,payload_hash TEXT NOT NULL,receipt_id TEXT NOT NULL,PRIMARY KEY(claim_id,sequence)); CREATE TABLE IF NOT EXISTS maintenance_size(id INTEGER PRIMARY KEY CHECK(id=1),claims INTEGER NOT NULL,steps INTEGER NOT NULL,bytes INTEGER NOT NULL)");
    if (!db.prepare("SELECT id FROM maintenance_size WHERE id=1").get()) {
      if (db.prepare("SELECT 1 FROM maintenance_claims LIMIT 1").get() || db.prepare("SELECT 1 FROM maintenance_steps LIMIT 1").get()) throw new Error("Project maintenance journal size accounting is missing");
      db.exec("INSERT INTO maintenance_size(id,claims,steps,bytes) VALUES(1,0,0,0)");
    }
    }
    if (readOnly) db.finishWalInitialization();
  } catch (error) {
    try { db.close(); } catch (cleanup) { throw new AggregateError([error, cleanup], "OhMyGame journal initialization and cleanup failed"); }
    throw error;
  }
  let closed = false;
  const active = () => { if (closed) throw new Error("OhMyGame background journal is closed"); };
  const get = (id) => {
    active(); jobIdentity(id, "jobId");
    const row = db.prepare("SELECT job FROM jobs WHERE id=?").get(id);
    return row ? validate(JSON.parse(row.job)) : undefined;
  };
  const target = (job) => JSON.stringify([job.ownerSessionId, job.projectId, job.conversationId]);
  function update(job, change) {
    active();
    if (readOnly) throw new Error("OhMyGame background journal is read-only");
    const next = validate({ ...job, ...change, revision: job.revision + 1, updatedAt: now() });
    const encoded = JSON.stringify(next);
    db.exec("BEGIN IMMEDIATE");
    try {
      const old = db.prepare("SELECT length(CAST(job AS BLOB)) AS bytes FROM jobs WHERE id=? AND revision=?").get(job.jobId, job.revision);
      if (!old) throw new Error("OhMyGame background job CAS changed; retry from its authoritative revision");
      const delta = Buffer.byteLength(encoded, "utf8") - old.bytes;
      if (db.prepare("SELECT bytes FROM journal_size WHERE id=1").get().bytes + delta > MAX_JOURNAL_BYTES) throw new Error("OhMyGame background journal reached its 64 MiB retention limit");
      db.prepare("UPDATE jobs SET revision=?,state=?,due=?,target=?,job=? WHERE id=? AND revision=?").run(next.revision, next.state, next.at, target(next), encoded, job.jobId, job.revision);
      db.prepare("UPDATE journal_size SET bytes=bytes+? WHERE id=1").run(delta);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    return structuredClone(next);
  }
  function matching(claim, allowed) {
    const job = get(claim.jobId);
    if (!job || job.executionId !== claim.executionId || job.claimEpoch !== claim.claimEpoch || !allowed.includes(job.state)) throw new Error("OhMyGame background claim is stale, cancelled or already consumed");
    return job;
  }
  function createJob({ jobId = randomUUID(), kind = "scheduled", ownerSessionId, projectId, conversationId, piSessionId, prompt, at, packageContentHash, authorizationRevision, source }, { initialState = "pending", assertCurrent, strictAuthority = false } = {}) {
    active();
    if (readOnly) throw new Error("OhMyGame background journal is read-only");
    const check = () => {
      const result = assertCurrent?.();
      if (result && typeof result.then === "function") throw new Error("OhMyGame import requires a synchronous Host authority/source assertion");
    };
    check();
    db.exec("BEGIN IMMEDIATE");
    try {
      const existing = get(jobId);
      if (existing) {
        if (existing.ownerSessionId !== ownerSessionId || existing.projectId !== projectId || existing.conversationId !== conversationId || existing.piSessionId !== piSessionId || existing.prompt !== prompt || existing.at !== at || existing.kind !== kind || JSON.stringify(existing.source) !== JSON.stringify(source)) throw new Error("OhMyGame durable job identity already belongs to different input");
        if (strictAuthority && (existing.packageContentHash !== packageContentHash || existing.authorizationRevision !== authorizationRevision)) throw Object.assign(new Error("Legacy scheduled-message permissions/package differ from the immutable imported task; no authorization was repinned"), { code: "OHMYGAME_LEGACY_AUTHORIZATION_CHANGED" });
        check();
        db.exec("COMMIT");
        return existing;
      }
      const job = validate({ format: JOB_FORMAT, jobId, kind, ownerSessionId, projectId, conversationId, ...(piSessionId ? { piSessionId } : {}), prompt, rawInputHash: hashRawInput(prompt), at, createdAt: now(), updatedAt: now(), revision: 1,
        state: strictAuthority && at <= now() ? "missed" : initialState, ...(packageContentHash ? { packageContentHash } : {}), ...(authorizationRevision ? { authorizationRevision } : {}), ...(source ? { source: structuredClone(source) } : {}) });
      const size = db.prepare("SELECT count,bytes FROM journal_size WHERE id=1").get();
      const encoded = JSON.stringify(job);
      if (size.count >= MAX_JOBS || size.bytes + Buffer.byteLength(encoded, "utf8") > MAX_JOURNAL_BYTES) throw new Error("OhMyGame background journal reached its 10000-job / 64 MiB retention limit");
      db.prepare("INSERT INTO jobs(id,revision,state,due,target,job) VALUES(?,?,?,?,?,?)").run(job.jobId, job.revision, job.state, job.at, target(job), encoded);
      db.prepare("UPDATE journal_size SET count=count+1,bytes=bytes+? WHERE id=1").run(Buffer.byteLength(encoded, "utf8"));
      check();
      db.exec("COMMIT");
      return structuredClone(job);
    } catch (error) {
      try { db.exec("ROLLBACK"); }
      catch (cleanup) { throw new AggregateError([error, cleanup], "OhMyGame job creation and rollback both failed"); }
      throw error;
    }
  }
  const maintenanceAvailable = () => Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='maintenance_claims'").get());
  function readMaintenanceRow(row) {
    if (!row) return undefined;
    const payload = validateMaintenanceReceipt(JSON.parse(row.payload), { allowLegacy: true });
    const digest = `sha256:${createHash("sha256").update(row.payload).digest("hex")}`;
    if (row.id !== payload.claimId || row.project !== payload.projectId || row.sequence !== payload.sequence || row.phase !== payload.phase || row.payload_hash !== digest) {
      throw new Error("Project maintenance journal identity or payload changed");
    }
    jobIdentity(row.receipt_id, "maintenance receipt identity");
    const step = db.prepare("SELECT payload_hash,receipt_id FROM maintenance_steps WHERE claim_id=? AND sequence=?").get(row.id, row.sequence);
    if (!step || step.payload_hash !== row.payload_hash || step.receipt_id !== row.receipt_id) throw new Error("Project maintenance journal lost its exact receipt step");
    return { ...payload, receiptId: row.receipt_id, durable: true };
  }
  function writeMaintenanceReceipt(payload, { assertCurrent } = {}) {
    active();
    if (readOnly || typeof assertCurrent !== "function") throw new Error("Project maintenance journal requires a Host-only writable authority");
    const check = () => { const result = assertCurrent(); if (result && typeof result.then === "function") throw new Error("Project maintenance journal authority must be synchronous"); };
    const value = validateMaintenanceReceipt(structuredClone(payload));
    const encoded = JSON.stringify(value);
    const digest = `sha256:${createHash("sha256").update(encoded).digest("hex")}`;
    check();
    db.exec("BEGIN IMMEDIATE");
    try {
      const existingStep = db.prepare("SELECT payload_hash,receipt_id FROM maintenance_steps WHERE claim_id=? AND sequence=?").get(value.claimId, value.sequence);
      if (existingStep) {
        if (existingStep.payload_hash !== digest) throw new Error("Project maintenance receipt sequence conflicts with a durable earlier step");
        check(); db.exec("COMMIT");
        return { ...value, receiptId: existingStep.receipt_id, durable: true };
      }
      const old = db.prepare("SELECT id,project,sequence,phase,payload,payload_hash,receipt_id FROM maintenance_claims WHERE id=?").get(value.claimId);
      const prior = readMaintenanceRow(old);
      if (prior) assertMaintenanceProgress(prior, value);
      else if (value.sequence !== 1 || !["prepared", "failed-safe", "resolved"].includes(value.phase)
        || value.phase === "resolved" && (value.referencesHash !== null || value.removals.length || value.marker !== null || value.outcome !== null || value.error === null)) {
        throw new Error("Project maintenance must start with a prepared, safe-failure, or empty proven-recovery receipt");
      }
      const size = db.prepare("SELECT claims,steps,bytes FROM maintenance_size WHERE id=1").get();
      if (!size || [size.claims, size.steps, size.bytes].some((value) => !Number.isSafeInteger(value) || value < 0)) throw new Error("Project maintenance journal size accounting is missing or invalid");
      const delta = Buffer.byteLength(encoded, "utf8") - (old ? Buffer.byteLength(old.payload, "utf8") : 0) + 256;
      if (size.bytes + delta < 0) throw new Error("Project maintenance journal byte accounting regressed");
      if ((!old && size.claims >= MAX_JOBS) || size.steps >= MAX_MAINTENANCE_STEPS || size.bytes + delta > MAX_JOURNAL_BYTES) {
        throw new Error("Project maintenance journal reached its bounded retention limit");
      }
      const receiptId = randomUUID();
      db.prepare("INSERT INTO maintenance_steps(claim_id,sequence,payload_hash,receipt_id) VALUES(?,?,?,?)").run(value.claimId, value.sequence, digest, receiptId);
      if (old) db.prepare("UPDATE maintenance_claims SET sequence=?,phase=?,payload=?,payload_hash=?,receipt_id=? WHERE id=? AND sequence=?")
        .run(value.sequence, value.phase, encoded, digest, receiptId, value.claimId, old.sequence);
      else db.prepare("INSERT INTO maintenance_claims(id,project,sequence,phase,payload,payload_hash,receipt_id) VALUES(?,?,?,?,?,?,?)")
        .run(value.claimId, value.projectId, value.sequence, value.phase, encoded, digest, receiptId);
      db.prepare("UPDATE maintenance_size SET claims=claims+?,steps=steps+1,bytes=bytes+? WHERE id=1").run(old ? 0 : 1, delta);
      check(); db.exec("COMMIT");
      return { ...value, receiptId, durable: true };
    } catch (error) {
      try { db.exec("ROLLBACK"); }
      catch (cleanup) { throw new AggregateError([error, cleanup], "Project maintenance receipt and rollback both failed"); }
      throw error;
    }
  }
  const api = {
    file, get,
    /** Host-only durable CAS; the Worker has no RPC for this method. */
    writeMaintenanceReceipt,
    getMaintenanceReceipt(claimId) {
      active(); jobIdentity(claimId, "maintenance claim identity");
      if (!maintenanceAvailable()) return undefined;
      return readMaintenanceRow(db.prepare("SELECT id,project,sequence,phase,payload,payload_hash,receipt_id FROM maintenance_claims WHERE id=?").get(claimId));
    },
    listUnresolvedMaintenanceReceipts({ after = "", limit = 100 } = {}) {
      active();
      if (typeof after !== "string" || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid project maintenance journal page");
      if (!maintenanceAvailable()) return [];
      // A completed/failed-safe operation may still have an unreleased lease.
      // Recovery must see it until a separately confirmed release is recorded.
      return db.prepare("SELECT id,project,sequence,phase,payload,payload_hash,receipt_id FROM maintenance_claims WHERE id>? AND phase NOT IN ('released','resolved') ORDER BY id LIMIT ?")
        .all(after, limit).map(readMaintenanceRow);
    },
    hasWork() { active(); return Boolean(db.prepare(HAS_BACKGROUND_WORK_SQL).get()); },
    list({ ownerSessionId, projectId, conversationId, includeTerminal = false, limit = 100, after = "" } = {}) {
      active();
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("OhMyGame background journal pages permit at most 100 jobs");
      const conditions = ["id>?"];
      const parameters = [after];
      if (!includeTerminal) conditions.push("state NOT IN ('completed','cancelled','deleted')");
      if (ownerSessionId && projectId && conversationId) { conditions.push("target=?"); parameters.push(JSON.stringify([ownerSessionId, projectId, conversationId])); }
      else for (const [field, value] of Object.entries({ ownerSessionId, projectId, conversationId })) if (value) { conditions.push(`json_extract(job,'$.${field}')=?`); parameters.push(value); }
      return db.prepare(`SELECT job FROM jobs WHERE ${conditions.join(" AND ")} ORDER BY id LIMIT ?`).all(...parameters, limit).map((row) => validate(JSON.parse(row.job)));
    },
    create(input) { return createJob(input); },
    /** Host-only. No Worker RPC exposes this method or its initial state. */
    importLegacySchedule(input, { initialState, assertCurrent } = {}) {
      if (!["pending", "missed"].includes(initialState) || typeof assertCurrent !== "function" || input?.kind !== "scheduled"
        || input.source?.format !== LEGACY_SCHEDULE_SOURCE_FORMAT || !/^sha256:[0-9a-f]{64}$/u.test(input.source.recordHash)
        || input.jobId !== legacyScheduleJobId(input.source.legacyId) || !hash(input.packageContentHash) || !hash(input.authorizationRevision)) throw new Error("Invalid Host legacy scheduled-message import contract");
      jobIdentity(input.piSessionId, "Host Pi session identity");
      return createJob(input, { initialState, assertCurrent, strictAuthority: true });
    },
    markMissedAtStartup(startedAt = now()) {
      for (const row of db.prepare("SELECT id FROM jobs WHERE state='pending' AND due<=?").all(startedAt)) {
        const job = get(row.id);
        if (job.kind === "scheduled") update(job, { state: "missed", error: "Scheduled time passed while runtime was closed; explicit user decision required" });
      }
    },
    dueIds(limit = 100) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid OhMyGame due-job page limit");
      return db.prepare("SELECT id FROM jobs WHERE state='pending' AND due<=? ORDER BY due,id LIMIT ?").all(now(), limit).map((row) => row.id);
    },
    prepare(jobId, { generation, leaseMs = 30_000 } = {}) {
      const job = get(jobId);
      if (!job || job.state !== "pending" || job.at > now()) throw new Error("OhMyGame background job is not due or is awaiting recovery/user decision");
      jobIdentity(generation, "worker generation");
      jobIdentity(job.piSessionId, "Host Pi session identity; explicit durable-binding migration required");
      if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 300_000) throw new Error("Invalid OhMyGame background claim lease");
      assertBackgroundTextCommandSafe(job.prompt);
      return update(job, { state: "prepared", generation, executionId: randomUUID(), turnId: randomUUID(), claimEpoch: (job.claimEpoch ?? 0) + 1, claimExpiresAt: now() + leaseMs, submittedInputHash: undefined, expectedActualInputHash: undefined, acceptedReceipt: undefined, dispatchedAt: undefined, error: undefined });
    },
    bindHostIdentity(jobId, { piSessionId, packageContentHash, authorizationRevision }) {
      const job = get(jobId);
      if (!job) throw new Error("Unknown OhMyGame background job");
      jobIdentity(piSessionId, "Host Pi session identity");
      if (job.piSessionId && job.piSessionId !== piSessionId) throw new Error("OhMyGame durable Host Pi session identity changed");
      if (job.packageContentHash && job.packageContentHash !== packageContentHash || job.authorizationRevision && job.authorizationRevision !== authorizationRevision) throw new Error("OhMyGame durable package/authorization identity changed");
      return job.piSessionId && job.packageContentHash && job.authorizationRevision ? job : update(job, { piSessionId, packageContentHash, authorizationRevision, identityMigratedAt: now() });
    },
    dispatch(claim) {
      const job = matching(claim, ["prepared"]);
      if (job.claimExpiresAt <= now()) throw new Error("OhMyGame background claim expired before dispatch");
      assertBackgroundTextCommandSafe(job.prompt);
      return update(job, { state: "dispatching", dispatchedAt: now() });
    },
    bindSubmittedInput(claim, text, images = []) {
      const job = matching(claim, ["dispatching"]);
      const submittedInputHash = hashSubmittedInput(text, images);
      if (job.submittedInputHash && job.submittedInputHash !== submittedInputHash) throw new Error("OhMyGame background submitted input changed after dispatch");
      return job.submittedInputHash ? job : update(job, { submittedInputHash });
    },
    bindActualInput(claim, actualInputHash) {
      const job = matching(claim, ["dispatching", "cancel-requested"]);
      if (!job.submittedInputHash || !hash(actualInputHash)) throw new Error("OhMyGame actual input requires a submitted-input intent and canonical hash");
      if (job.expectedActualInputHash && job.expectedActualInputHash !== actualInputHash) throw new Error("OhMyGame background actual input binding already differs");
      return job.expectedActualInputHash ? job : update(job, { expectedActualInputHash: actualInputHash });
    },
    confirmAccepted(claim, receipt) {
      const job = matching(claim, ["dispatching", "cancel-requested", "accepted", "completed"]);
      const acceptedReceipt = validateAcceptedReceipt(receipt, job);
      if (job.acceptedReceipt) {
        if (JSON.stringify(job.acceptedReceipt) !== JSON.stringify(acceptedReceipt)) throw new Error("OhMyGame background acceptance receipt changed");
        return job;
      }
      return update(job, { state: "accepted", acceptedReceipt, error: undefined });
    },
    complete(claim) {
      const job = matching(claim, ["accepted", "completed"]);
      return job.state === "completed" ? job : update(job, { state: "completed", completedAt: now() });
    },
    cancel(jobId) {
      const job = get(jobId);
      if (!job || terminal.has(job.state)) return job;
      if (job.state === "accepted") return update(job, { state: "completed", completedAt: now(), cancellationAfterAcceptance: true });
      return update(job, { state: ["dispatching", "cancel-requested"].includes(job.state) ? "cancel-requested" : "cancelled", cancelledAt: now() });
    },
    defer(claim, error) {
      const job = matching(claim, ["prepared"]);
      return update(job, { state: "pending", error: String(error?.message ?? error).slice(0, 4000) });
    },
    releaseBeforeInput(claim, error) {
      const job = matching(claim, ["prepared", "dispatching"]);
      if (job.submittedInputHash || job.expectedActualInputHash) throw new Error("OhMyGame job entered Host input; durable recovery is required");
      return update(job, { state: "pending", error: String(error?.message ?? error).slice(0, 4000) });
    },
    markDeleted(jobId, reason) {
      const job = get(jobId);
      if (!job || !["pending", "missed", "prepared"].includes(job.state)) throw new Error("OhMyGame deleted-target proof cannot erase an ambiguous dispatch");
      return update(job, { state: "deleted", error: String(reason).slice(0, 4000) });
    },
    noteError(jobId, error) {
      const job = get(jobId);
      if (!job) throw new Error("Unknown OhMyGame durable background job");
      return update(job, { error: String(error?.message ?? error).slice(0, 4000) });
    },
    /** Only Host-proven quiescence + exact durable ledger evidence may reset ambiguous work. */
    recover(claim, evidence, { retryNotStarted = false } = {}) {
      const job = matching(claim, ["prepared", "dispatching", "cancel-requested", "accepted"]);
      if (evidence?.status === "accepted") {
        if (!job.submittedInputHash) throw new Error("Recovered OhMyGame job lacks its submitted input binding");
        if (!job.expectedActualInputHash) api.bindActualInput(claim, evidence.receipt?.actualInputHash);
        return api.confirmAccepted(claim, evidence.receipt);
      }
      if (evidence?.status === "not_started" && evidence.quiescentProof && typeof evidence.quiescentProof === "object") {
        return update(job, { state: job.state === "cancel-requested" ? "cancelled" : job.kind === "scheduled" && !retryNotStarted ? "missed" : "pending", recoveryProof: structuredClone(evidence.quiescentProof), error: retryNotStarted ? "Live dispatch proved not started; exact original job may retry" : "Previous dispatch proved not started; scheduled jobs require explicit user decision" });
      }
      return update(job, { error: `Unconfirmed background dispatch retained: ${evidence?.reason ?? "missing Host writer/ledger evidence"}` });
    },
    close() { if (!closed) { db.close(); closed = true; } },
  };
  return Object.freeze(api);
}

/** No runtime starts and no user files are scanned when Host inspects recovery metadata. */
export function inspectBackgroundJobJournal(dataDirectory, options) {
  // Missing directories are harmless; linked or malformed existing paths fail.
  if (!optionalStat(backgroundJournalPath(dataDirectory))) return [];
  const journal = openBackgroundJobJournal(dataDirectory, { readOnly: true });
  try { return journal.list(options); }
  finally { journal.close(); }
}

/** Indexed existence check, including during Host idle teardown. Never creates a journal. */
export function hasBackgroundJobWork(dataDirectory) {
  const db = guardedDatabase(dataDirectory, { readOnly: true, allowMissing: true });
  if (!db) return false;
  try { db.exec("PRAGMA busy_timeout=1000"); db.finishWalInitialization(); return Boolean(db.prepare(HAS_BACKGROUND_WORK_SQL).get()); }
  finally { db.close(); }
}
