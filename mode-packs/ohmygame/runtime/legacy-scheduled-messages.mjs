import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";
import { hashRawInput, jobIdentity } from "./background-job-contract.mjs";

export const LEGACY_SCHEDULE_FILE = "scheduled-messages.json";
export const LEGACY_SCHEDULE_SOURCE_FORMAT = "pi-own-ohmygame-legacy-schedule/v1";
export const MAX_LEGACY_SCHEDULE_BYTES = 64 * 1024 * 1024;
export const MAX_LEGACY_SCHEDULE_ENTRIES = 10_000;
const digest = (text) => `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
const equalIdentity = (one, two) => one.dev === two.dev && one.ino === two.ino;
const equalStamp = (one, two) => equalIdentity(one, two) && one.size === two.size && one.mtimeNs === two.mtimeNs && one.ctimeNs === two.ctimeNs;
const comparable = (value) => process.platform === "win32" ? value.toLowerCase() : value;
const fault = (code, message) => Object.assign(new Error(message), { code });
const boundedError = (error) => String(error?.message ?? error).slice(0, 4000);
function assertAuthority(work) {
  try { return work(); }
  catch (error) {
    if (error?.statusCode === 403 || error?.code || error?.constructor !== Error) throw error;
    throw Object.assign(fault("LEGACY_AUTHORIZATION_DENIED", boundedError(error)), { cause: error });
  }
}
const safeId = (value) => { try { return jobIdentity(value, "legacy schedule identity"); } catch { return undefined; } };

/** IDs follow upstream's global id-keyed Map. Editing a task's project or text
 * must conflict with the prior import, never silently mint another send. */
export function legacyScheduleJobId(legacyId) {
  jobIdentity(legacyId, "legacy schedule id");
  return `legacy-schedule-${createHash("sha256").update(JSON.stringify([LEGACY_SCHEDULE_SOURCE_FORMAT, legacyId])).digest("hex")}`;
}

function parseEntry(value, index) {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((field) => !["id", "projectId", "conversationId", "prompt", "at", "missed"].includes(field))) throw new Error("Unsupported legacy scheduled-message fields");
    for (const field of ["id", "projectId", "conversationId"]) jobIdentity(value[field], field);
    hashRawInput(value.prompt);
    if (!Number.isSafeInteger(value.at) || value.at < 0 || value.at > 8_640_000_000_000_000 || value.missed !== undefined && typeof value.missed !== "boolean") throw new Error("Invalid legacy scheduled-message due time or missed flag");
    const entry = Object.freeze({ id: value.id, projectId: value.projectId, conversationId: value.conversationId,
      prompt: value.prompt, at: value.at, ...(value.missed === true ? { missed: true } : {}) });
    return { index, entry, jobId: legacyScheduleJobId(entry.id), recordHash: digest(JSON.stringify(entry)) };
  } catch (error) {
    return { index, invalid: true, ...(safeId(value?.id) ? { legacyId: value.id } : {}),
      ...(safeId(value?.projectId) ? { projectId: value.projectId } : {}), ...(safeId(value?.conversationId) ? { conversationId: value.conversationId } : {}),
      state: "invalid", reason: boundedError(error) };
  }
}

/** Fixed upstream file, read-only and bounded. No writer or cleanup touches it. */
export function readLegacyScheduledMessageSource(dataDirectory) {
  if (!path.isAbsolute(dataDirectory)) throw new Error("Legacy scheduled-message migration requires an absolute mode-data directory");
  const file = path.join(dataDirectory, LEGACY_SCHEDULE_FILE);
  let initial;
  try { initial = lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code === "ENOENT") return { present: false, records: [], assertCurrent() {} }; throw error; }
  const canonical = realpathSync(dataDirectory);
  const directoryStamp = lstatSync(dataDirectory, { bigint: true });
  if (!directoryStamp.isDirectory() || directoryStamp.isSymbolicLink() || comparable(canonical) !== comparable(path.resolve(dataDirectory))) throw fault("LEGACY_SOURCE_UNSAFE", "Legacy schedule mode-data directory must be canonical and unredirected");
  if (!initial.isFile() || initial.isSymbolicLink() || initial.nlink !== 1n || initial.size > BigInt(MAX_LEGACY_SCHEDULE_BYTES)
    || comparable(realpathSync(file)) !== comparable(file)) throw fault("LEGACY_SOURCE_UNSAFE", "Legacy schedules must be a single-link regular file within the 64 MiB limit");
  const assertCurrent = () => {
    const folder = lstatSync(dataDirectory, { bigint: true });
    const current = lstatSync(file, { bigint: true });
    if (!folder.isDirectory() || folder.isSymbolicLink() || !equalIdentity(folder, directoryStamp)
      || comparable(realpathSync(dataDirectory)) !== comparable(canonical) || !current.isFile() || current.isSymbolicLink()
      || current.nlink !== 1n || !equalStamp(initial, current) || comparable(realpathSync(file)) !== comparable(file)) throw fault("LEGACY_SOURCE_CHANGED", "Legacy scheduled-message source changed; no migration may commit from this snapshot");
  };
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let bytes;
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!equalStamp(initial, opened) || opened.nlink !== 1n) throw fault("LEGACY_SOURCE_CHANGED", "Legacy source changed before its read handle was pinned");
    bytes = Buffer.alloc(Number(opened.size));
    let position = 0;
    while (position < bytes.length) {
      const count = readSync(fd, bytes, position, bytes.length - position, position);
      if (!count) throw fault("LEGACY_SOURCE_CHANGED", "Legacy source was truncated during its bounded read");
      position += count;
    }
    if (!equalStamp(opened, fstatSync(fd, { bigint: true }))) throw fault("LEGACY_SOURCE_CHANGED", "Legacy source changed while reading");
    assertCurrent();
  } finally { closeSync(fd); }
  let parsed;
  try { parsed = JSON.parse(bytes.toString("utf8")); }
  catch { throw fault("LEGACY_SOURCE_INVALID", "Legacy scheduled-message source contains invalid JSON; the original file was retained"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.keys(parsed).some((field) => field !== "messages") || !Array.isArray(parsed.messages)
    || parsed.messages.length > MAX_LEGACY_SCHEDULE_ENTRIES) throw fault("LEGACY_SOURCE_INVALID", "Legacy source must contain messages[] with at most 10000 records");
  const records = parsed.messages.map(parseEntry);
  const groups = new Map();
  for (const record of records) if (!record.invalid) {
    const group = groups.get(record.entry.id) ?? [];
    group.push(record); groups.set(record.entry.id, group);
  }
  for (const group of groups.values()) if (group.length > 1) for (const record of group) {
    record.conflict = true;
    record.reason = "Duplicate legacy task identity; upstream's last-entry-wins behavior cannot establish migration authority";
  }
  return { present: true, records, assertCurrent };
}

function trustedBinding(value, entry) {
  if (!value || value.version !== 1 || !["created", "bound"].includes(value.phase) || value.archived || value.deletion
    || value.projectId !== entry.projectId || value.conversationId !== entry.conversationId || !path.isAbsolute(value.workspacePath ?? "")) throw fault("LEGACY_OWNER_UNAVAILABLE", "Legacy target has no active durable conversation binding");
  for (const field of ["ownerSessionId", "piSessionId", "profileId"]) jobIdentity(value[field], field);
  if (!/^sha256:[a-f0-9]{64}$/u.test(value.packageContentHash)) throw fault("LEGACY_OWNER_UNAVAILABLE", "Legacy target has no exact durable package identity");
  return Object.freeze(structuredClone(value));
}

/** Host-only controller. findOwners must read authoritative durable records;
 * authorizeOwner reuses normal current package/project/permission admission.
 * Status never restores an owner or starts a model/daemon by itself.
 */
export function createLegacyScheduledMessageMigration({ dataDirectory, journal, findOwners, authorizeOwner, authorizeView,
  assertModeSelected, now = Date.now, logger = () => {} }) {
  if (!journal || typeof journal.importLegacySchedule !== "function" || [findOwners, authorizeOwner, authorizeView, assertModeSelected].some((callback) => typeof callback !== "function")) throw new Error("Legacy scheduled-message migration requires its explicit Host authority and atomic journal import");
  const outcomes = new Map();
  async function describe(record, { includePrompts = false } = {}) {
    if (record.invalid) {
      try {
        const view = await authorizeView({ projectId: record.projectId, conversationId: record.conversationId, invalid: true });
        return view?.metadata ? { dto: { index: record.index, legacyId: record.legacyId, projectId: record.projectId, conversationId: record.conversationId, state: "invalid", reason: record.reason } } : undefined;
      } catch (error) { logger({ event: "legacy-schedule-view-failed", index: record.index, error: boundedError(error) }); throw error; }
    }
    const { entry, jobId, recordHash } = record;
    let view;
    try { view = await authorizeView({ projectId: entry.projectId, conversationId: entry.conversationId }); }
    catch (error) { logger({ event: "legacy-schedule-view-failed", jobId, error: boundedError(error) }); throw error; }
    if (!view?.metadata) return undefined;
    const dto = { index: record.index, legacyId: entry.id, jobId, projectId: entry.projectId, conversationId: entry.conversationId, at: entry.at,
      state: "pending-authorization", reason: "A unique original owner and current authorization are required" };
    if (record.conflict) return { dto: { ...dto, state: "conflict", reason: record.reason } };
    const existing = journal.get(jobId);
    if (existing && (existing.kind !== "scheduled" || existing.source?.format !== LEGACY_SCHEDULE_SOURCE_FORMAT
      || existing.source.legacyId !== entry.id || existing.source.recordHash !== recordHash || existing.projectId !== entry.projectId
      || existing.conversationId !== entry.conversationId || existing.prompt !== entry.prompt || existing.at !== entry.at)) {
      return { dto: { ...dto, state: "conflict", reason: "The immutable imported task differs from the retained legacy source" } };
    }
    let found;
    try { found = await findOwners({ projectId: entry.projectId, conversationId: entry.conversationId }); }
    catch (error) { logger({ event: "legacy-schedule-owner-read-failed", jobId, error: boundedError(error) }); throw error; }
    if (!Array.isArray(found)) throw new Error("Legacy findOwners must return all matching durable records");
    if (found.length !== 1) return { dto: { ...dto, state: found.length ? "owner-ambiguous" : "owner-unresolved", reason: found.length ? "Several durable owners match; none was chosen" : "No durable owner mapping exists; task retained without dispatch" } };
    let binding;
    try { binding = trustedBinding(found[0], entry); }
    catch (error) { return { dto: { ...dto, state: "owner-unavailable", reason: boundedError(error) } }; }
    if (existing && (existing.ownerSessionId !== binding.ownerSessionId || existing.piSessionId !== binding.piSessionId || existing.packageContentHash !== binding.packageContentHash)) return { dto: { ...dto, state: "conflict", reason: "The durable owner or Pi/package identity differs from the prior import" } };
    if (includePrompts && view.prompt === true && view.ownerSessionId === binding.ownerSessionId) dto.prompt = entry.prompt;
    if (existing) {
      dto.state = view.authorizationRevision && view.authorizationRevision !== existing.authorizationRevision ? "authorization-changed" : "migrated";
      dto.jobState = existing.state;
      dto.reason = dto.state === "authorization-changed" ? "Current permissions differ from the imported task; no permission was repinned" : "Imported task retains its authoritative journal state";
    }
    const previous = outcomes.get(jobId);
    if (previous?.recordHash === recordHash && !existing) Object.assign(dto, previous.status);
    return { dto, binding, existing };
  }
  function source() {
    assertModeSelected();
    return readLegacyScheduledMessageSource(dataDirectory);
  }
  return Object.freeze({
    async inspect({ projectId, conversationId, after = -1, limit = 100, includePrompts = false } = {}) {
      if (!Number.isSafeInteger(after) || after < -1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid legacy schedule status page");
      let snapshot;
      assertModeSelected();
      try { snapshot = source(); }
      catch (error) {
        logger({ event: "legacy-schedule-source-refused", error: boundedError(error) });
        if (!["LEGACY_SOURCE_UNSAFE", "LEGACY_SOURCE_CHANGED", "LEGACY_SOURCE_INVALID"].includes(error.code)) throw error;
        return { sourcePresent: null, records: [], sourceError: { code: error.code, reason: boundedError(error) } };
      }
      const records = [];
      for (const record of snapshot.records) {
        if (record.index <= after || projectId && (record.entry?.projectId ?? record.projectId) !== projectId || conversationId && (record.entry?.conversationId ?? record.conversationId) !== conversationId) continue;
        const described = await describe(record, { includePrompts });
        if (described) records.push(described.dto);
        if (records.length === limit) break;
      }
      return { sourcePresent: snapshot.present, records, ...(records.length === limit ? { nextAfter: records.at(-1).index } : {}) };
    },
    async migrate({ jobIds } = {}) {
      if (jobIds !== undefined && (!Array.isArray(jobIds) || jobIds.length > MAX_LEGACY_SCHEDULE_ENTRIES || jobIds.some((id) => typeof id !== "string"))) throw new Error("Invalid legacy migration selection");
      const selected = jobIds ? new Set(jobIds) : undefined;
      const snapshot = source();
      const records = [];
      for (const record of snapshot.records) {
        if (selected && !selected.has(record.jobId)) continue;
        const described = await describe(record);
        if (!described) continue;
        const { dto, binding, existing } = described;
        if (!binding || dto.state === "conflict") { records.push(dto); continue; }
        try {
          const input = { kind: "scheduled", jobId: record.jobId, ownerSessionId: binding.ownerSessionId, projectId: record.entry.projectId,
            conversationId: record.entry.conversationId, piSessionId: binding.piSessionId, packageContentHash: binding.packageContentHash,
            prompt: record.entry.prompt, at: record.entry.at,
            source: { format: LEGACY_SCHEDULE_SOURCE_FORMAT, legacyId: record.entry.id, recordHash: record.recordHash } };
          const permit = await authorizeOwner({ binding, entry: record.entry, existingJob: existing });
          if (!permit || ["ownerSessionId", "projectId", "conversationId", "piSessionId", "packageContentHash"].some((field) => permit[field] !== input[field])
            || !/^sha256:[a-f0-9]{64}$/u.test(permit.authorizationRevision) || typeof permit.assertCurrent !== "function") throw fault("LEGACY_AUTHORIZATION_DENIED", "Host legacy migration permit changed its exact durable binding");
          const assertCurrent = () => { assertAuthority(assertModeSelected); assertAuthority(permit.assertCurrent); snapshot.assertCurrent(); };
          const imported = journal.importLegacySchedule({ ...input, authorizationRevision: permit.authorizationRevision }, {
            initialState: record.entry.missed || record.entry.at <= now() ? "missed" : "pending", assertCurrent,
          });
          outcomes.delete(record.jobId);
          records.push({ ...dto, state: "migrated", jobState: imported.state, reason: "Task imported idempotently; original source file retained" });
          logger({ event: "legacy-schedule-imported", jobId: record.jobId, ownerSessionId: binding.ownerSessionId, state: imported.state });
        } catch (error) {
          if (!["LEGACY_SOURCE_CHANGED", "OHMYGAME_LEGACY_AUTHORIZATION_CHANGED", "LEGACY_AUTHORIZATION_DENIED"].includes(error.code)) {
            logger({ event: "legacy-schedule-import-failed", jobId: record.jobId, error: boundedError(error) }); throw error;
          }
          const state = error.code === "LEGACY_SOURCE_CHANGED" ? "source-changed" : error.code === "OHMYGAME_LEGACY_AUTHORIZATION_CHANGED" ? "authorization-changed" : "authorization-denied";
          const status = { state, reason: boundedError(error) };
          outcomes.set(record.jobId, { recordHash: record.recordHash, status });
          records.push({ ...dto, ...status });
          logger({ event: "legacy-schedule-import-refused", jobId: record.jobId, state, error: boundedError(error) });
        }
      }
      return { sourcePresent: snapshot.present, records };
    },
  });
}
