import { createHash } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { getStartupConfig, isModeEnabledAtStartup, type StartupConfig } from "./startup-config";
import type { ResourceSnapshot } from "../../../packages/harness-contracts/src/index.ts";
import type { PortableModePackage } from "../../../packages/mode-pack-host/src/index.ts";
import type { OhMyGameBindingRecord } from "./ohmygame-session-broker";

const JOB_FORMAT = "pi-own-ohmygame-job/v1";
const MAX_JOBS = 10_000;
const HOST_STARTED_AT = Math.floor(Date.now() - process.uptime() * 1000);
const HASH = /^sha256:[a-f0-9]{64}$/u;
const identity = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f]/u.test(value);

export interface OhMyGamePendingJobIdentity {
  jobId: string; kind: "scheduled" | "limit-resume"; state: string; revision: number; ownerSessionId: string; projectId: string; conversationId: string;
  piSessionId: string; packageContentHash: string; authorizationRevision: string;
}
interface OwnerIdentity { ownerSessionId: string; snapshot: ResourceSnapshot; cwd: string; file?: string; alive: boolean }
export interface OhMyGameBackgroundBootstrapResult {
  phase: "skipped" | "completed" | "failed";
  pending: number;
  activatedOwners: string[];
  issues: Array<{ code: string; error: string; jobId?: string; ownerSessionId?: string; packageContentHash?: string }>;
}
export interface OhMyGameBackgroundBootstrapDependencies {
  readJobs(agentDirectory: string, startedAt: number): OhMyGamePendingJobIdentity[];
  readCurrentJob(agentDirectory: string, jobId: string, startedAt: number): OhMyGamePendingJobIdentity | undefined;
  readPackage(hash: string): Promise<PortableModePackage | null>;
  readBinding(agentDirectory: string, job: OhMyGamePendingJobIdentity): Promise<OhMyGameBindingRecord>;
  readOwner(ownerSessionId: string): Promise<OwnerIdentity>;
  verifyConversation(binding: OhMyGameBindingRecord): Promise<void>;
  authorizationRevision(job: OhMyGamePendingJobIdentity, binding: OhMyGameBindingRecord, owner: OwnerIdentity): Promise<string>;
  startOwner(owner: OwnerIdentity): Promise<OwnerIdentity>;
  dispatch(archive: PortableModePackage, owner: OwnerIdentity, job: OhMyGamePendingJobIdentity): Promise<void>;
}

/** Read Host-owned identity columns only. No package code or dependency tree is opened. */
export function readOhMyGamePendingJobIdentities(agentDirectory: string, jobId?: string, { startedAt = HOST_STARTED_AT }: { startedAt?: number } = {}): OhMyGamePendingJobIdentity[] {
  if (jobId !== undefined && !identity(jobId)) throw new Error("Invalid OhMyGame background recovery job identity");
  if (!Number.isSafeInteger(startedAt) || startedAt < 0) throw new Error("Invalid OhMyGame Host startup timestamp");
  const file = join(agentDirectory, "ohmygame", "runtime-data", "background-jobs.sqlite");
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("OhMyGame background journal is not a regular Host data file");
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=1000");
    const rows = db.prepare(`SELECT id, state, revision, json_extract(job,'$.kind') AS kind, json_extract(job,'$.revision') AS jobRevision,
      json_extract(job,'$.state') AS jobState, json_extract(job,'$.format') AS format, json_extract(job,'$.jobId') AS jobId,
      json_extract(job,'$.ownerSessionId') AS ownerSessionId, json_extract(job,'$.projectId') AS projectId,
      json_extract(job,'$.conversationId') AS conversationId, json_extract(job,'$.piSessionId') AS piSessionId,
      json_extract(job,'$.packageContentHash') AS packageContentHash, json_extract(job,'$.authorizationRevision') AS authorizationRevision
      FROM jobs ${jobId === undefined ? "INDEXED BY jobs_due" : ""} WHERE state IN ('pending','prepared','dispatching','cancel-requested','accepted')
      AND NOT(state='pending' AND coalesce(json_extract(job,'$.kind'),'')='scheduled' AND due<=?) ${jobId === undefined ? "" : "AND id=?"} ORDER BY id LIMIT ?`)
      .all(startedAt, ...(jobId === undefined ? [] : [jobId]), jobId === undefined ? MAX_JOBS + 1 : 1);
    if (rows.length > MAX_JOBS) throw new Error("OhMyGame background journal exceeds its 10000-job identity limit");
    return rows.map((row) => {
      if (row.format !== JOB_FORMAT || row.id !== row.jobId || !["scheduled", "limit-resume"].includes(String(row.kind)) || row.state !== row.jobState || row.revision !== row.jobRevision
        || !Number.isSafeInteger(row.revision) || Number(row.revision) < 1 || !["pending", "prepared", "dispatching", "cancel-requested", "accepted"].includes(String(row.state))
        || ![row.jobId, row.ownerSessionId, row.projectId, row.conversationId, row.piSessionId].every(identity)
        || !HASH.test(String(row.packageContentHash)) || !HASH.test(String(row.authorizationRevision))) {
        throw new Error(`OhMyGame background job ${String(row.id).slice(0, 256)} lacks a verified Host identity; explicit durable-binding migration is required`);
      }
      return { jobId: row.jobId, kind: row.kind, state: row.state, revision: row.revision, ownerSessionId: row.ownerSessionId, projectId: row.projectId, conversationId: row.conversationId,
        piSessionId: row.piSessionId, packageContentHash: row.packageContentHash, authorizationRevision: row.authorizationRevision } as OhMyGamePendingJobIdentity;
    });
  } finally { db.close(); }
}

export async function readOhMyGameBootstrapBinding(agentDirectory: string, job: OhMyGamePendingJobIdentity): Promise<OhMyGameBindingRecord> {
  if (![job.ownerSessionId, job.projectId, job.conversationId].every(identity)) throw new Error("Invalid OhMyGame durable binding lookup identity");
  const name = createHash("sha256").update(JSON.stringify([job.ownerSessionId, job.projectId, job.conversationId])).digest("hex");
  const file = join(agentDirectory, "ohmygame", "conversation-bindings", `${name}.json`);
  const root = await realpath(agentDirectory);
  const parent = await realpath(dirname(file));
  const inside = (target: string) => { const local = relative(root, target); return local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`); };
  if (!inside(parent)) throw new Error("OhMyGame durable binding directory escapes Host private storage");
  const logical = await lstat(file);
  if (!logical.isFile() || logical.isSymbolicLink() || logical.nlink !== 1) throw new Error("OhMyGame durable binding must be an unlinked regular Host file");
  const physical = await realpath(file);
  if (!inside(physical) || dirname(physical) !== parent) throw new Error("OhMyGame durable binding escapes its exact Host directory");
  const handle = await open(physical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1 || before.dev !== logical.dev || before.ino !== logical.ino || before.size > 1024 * 1024) throw new Error("Invalid bounded OhMyGame durable binding file identity");
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!read.bytesRead) throw new Error("OhMyGame durable binding was truncated during bootstrap");
      offset += read.bytesRead;
    }
    const after = await handle.stat();
    const current = await lstat(file);
    if (current.isSymbolicLink() || current.dev !== before.dev || current.ino !== before.ino || await realpath(file) !== physical
      || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error("OhMyGame durable binding changed during bootstrap");
    try { return JSON.parse(bytes.toString("utf8")) as OhMyGameBindingRecord; }
    catch { throw new Error("OhMyGame durable binding contains invalid JSON; no private file content was logged"); }
  } finally { await handle.close(); }
}

const defaults: OhMyGameBackgroundBootstrapDependencies = {
  readJobs(agentDirectory, startedAt) { return readOhMyGamePendingJobIdentities(agentDirectory, undefined, { startedAt }); },
  readCurrentJob(agentDirectory, jobId, startedAt) { return readOhMyGamePendingJobIdentities(agentDirectory, jobId, { startedAt })[0]; },
  async readPackage(hash) { return (await import("./portable-mode-pack-registry")).readPortableModePackageManifest(hash); },
  readBinding: readOhMyGameBootstrapBinding,
  async readOwner(ownerSessionId) {
    const rpc = await import("./rpc-manager");
    const live = rpc.getRpcSession(ownerSessionId);
    if (live?.isAlive()) {
      const snapshot = rpc.getLiveModePackSnapshot(ownerSessionId);
      if (!snapshot || live.sessionId !== ownerSessionId) throw new Error("OhMyGame live owner has no exact Mode Pack binding");
      return { ownerSessionId, snapshot, cwd: live.cwd, alive: true };
    }
    const reader = await import("./session-reader");
    const file = await reader.resolveSessionPath(ownerSessionId);
    if (!file) throw new Error("OhMyGame original owner transcript is unavailable");
    const manager = reader.openSessionManager(file);
    if (manager.getSessionId() !== ownerSessionId) throw new Error("OhMyGame original owner transcript changed identity");
    const { recoverModePackBindingHistory } = await import("../../../packages/mode-pack-host/src/index.ts");
    const history = recoverModePackBindingHistory(manager.getEntries(), ownerSessionId);
    const snapshot = (history.current ?? history.inherited)?.snapshot;
    if (!snapshot) throw new Error("OhMyGame original owner transcript has no durable Mode Pack binding");
    return { ownerSessionId, snapshot, cwd: manager.getCwd(), file, alive: false };
  },
  async verifyConversation(binding) {
    const reader = await import("./session-reader");
    const file = await reader.resolveSessionPath(binding.piSessionId);
    if (!file) throw new Error("OhMyGame original game conversation transcript is unavailable");
    const manager = reader.openSessionManager(file);
    const { recoverModePackBindingHistory } = await import("../../../packages/mode-pack-host/src/index.ts");
    const entries = manager.getEntries();
    const history = recoverModePackBindingHistory(entries, binding.piSessionId);
    const snapshot = (history.current ?? history.inherited)?.snapshot;
    if (manager.getSessionId() !== binding.piSessionId || await realpath(manager.getCwd()) !== binding.workspacePath
      || snapshot?.packageContentHash !== binding.packageContentHash || snapshot.profileId !== binding.profileId) throw new Error("OhMyGame conversation JSONL differs from its durable binding");
    const marker = entries.findLast((entry) => entry.type === "custom" && entry.customType === "pi-web-ohmygame-conversation-binding");
    const expected = { ownerSessionId: binding.ownerSessionId, projectId: binding.projectId, conversationId: binding.conversationId,
      workspacePath: binding.workspacePath, profileId: binding.profileId, packageContentHash: binding.packageContentHash };
    if (marker && (marker.type !== "custom" || !isDeepStrictEqual(marker.data, expected)) || !marker && binding.phase === "bound") throw new Error("OhMyGame conversation JSONL has no matching Host owner marker");
  },
  async authorizationRevision(job, binding, owner) {
    const { ohMyGamePermissionProjection } = await import("./ohmygame-capabilities");
    return `sha256:${createHash("sha256").update(JSON.stringify({ ownerSessionId: job.ownerSessionId, projectId: job.projectId,
      conversationId: job.conversationId, piSessionId: binding.piSessionId, ownerWorkspacePath: await realpath(owner.cwd),
      workspacePath: await realpath(binding.workspacePath), permissions: ohMyGamePermissionProjection(owner.snapshot) })).digest("hex")}`;
  },
  async startOwner(owner) {
    if (!owner.alive) {
      if (!owner.file) throw new Error("OhMyGame original owner has no transcript for normal restoration");
      const { startRpcSession } = await import("./rpc-manager");
      const resumed = await startRpcSession(owner.ownerSessionId, owner.file, undefined);
      if (resumed.realSessionId !== owner.ownerSessionId) throw new Error("OhMyGame normal owner restoration changed its identity");
    }
    return defaults.readOwner(owner.ownerSessionId);
  },
  async dispatch(archive, owner, job) {
    const { loadPortableModeRuntime } = await import("./portable-mode-runtime-loader");
    const { withPortableStartupRoute } = await import("./startup-route-admission");
    const { ohMyGameExecutionPackage } = await import("./ohmygame-runtime-compatibility");
    const runtime = await loadPortableModeRuntime(ohMyGameExecutionPackage(archive));
    const handler = runtime.routes.gateway?.GET;
    if (typeof handler !== "function") throw new Error("OhMyGame selected package has no normal GET gateway");
    const query = new URLSearchParams({ __piOwnHostSessionId: owner.ownerSessionId,
      __piOwnGatewayPath: `/projects/${encodeURIComponent(job.projectId)}/conversations/${encodeURIComponent(job.conversationId)}` });
    const request = new Request(`http://127.0.0.1/api/mode-packs/runtime/${encodeURIComponent(owner.ownerSessionId)}/ohmygame/gateway?${query}`, {
      headers: { host: "127.0.0.1", "x-pi-own-mode-snapshot": owner.snapshot.resourceSnapshotId },
    });
    const response = await withPortableStartupRoute("ohmygame", () => handler(request), { profileId: owner.snapshot.profileId,
      moduleId: archive.moduleId, packageContentHash: archive.packageContentHash }, owner.ownerSessionId);
    if (!(response instanceof Response)) throw new Error("OhMyGame bootstrap gateway did not return a Response");
    try { if (!response.ok) throw new Error(`OhMyGame normal conversation gateway refused startup (${response.status})`); }
    finally { await response.body?.cancel(); }
  },
};

/** No owner, runtime or package is synthesized. Failures leave the job journal untouched. */
export async function bootstrapOhMyGameBackgroundJobs({ agentDirectory, config = getStartupConfig(), dependencies = defaults, startedAt = HOST_STARTED_AT,
  logger = (entry: object) => console.info("[ohmygame-background-bootstrap]", entry) }: {
  agentDirectory?: string; config?: StartupConfig; dependencies?: OhMyGameBackgroundBootstrapDependencies; startedAt?: number; logger?: (entry: object) => void;
} = {}): Promise<OhMyGameBackgroundBootstrapResult> {
  const result: OhMyGameBackgroundBootstrapResult = { phase: "skipped", pending: 0, activatedOwners: [], issues: [] };
  const issue = (code: string, error: unknown, job?: OhMyGamePendingJobIdentity) => {
    const entry = { code, error: error instanceof Error ? error.message : String(error), ...(job ? { jobId: job.jobId, ownerSessionId: job.ownerSessionId, packageContentHash: job.packageContentHash } : {}) };
    result.issues.push(entry); logger({ event: "recovery-refused", ...entry });
  };
  if (!config.all && !config.modules.some((module) => module.startsWith("module:") || module.startsWith("package:"))) return result;
  const directory = agentDirectory ?? (await import("@earendil-works/pi-coding-agent")).getAgentDir();
  let jobs;
  try { jobs = dependencies.readJobs(directory, startedAt); result.pending = jobs.length; }
  catch (error) { issue("BACKGROUND_JOURNAL_INVALID", error); result.phase = "failed"; return result; }
  if (!jobs.length) return result;
  const candidates: Array<{ job: OhMyGamePendingJobIdentity; binding: OhMyGameBindingRecord; owner: OwnerIdentity; archive: PortableModePackage }> = [];
  const packages = new Map<string, PortableModePackage | null>();
  const owners = new Map<string, OwnerIdentity>();
  const bindingKey = (job: OhMyGamePendingJobIdentity) => JSON.stringify([job.packageContentHash, job.ownerSessionId, job.projectId,
    job.conversationId, job.piSessionId, job.authorizationRevision]);
  const preparedBindings = new Map<string, { binding: OhMyGameBindingRecord; owner: OwnerIdentity } | Error>();
  for (const job of jobs) {
    try {
      if (!packages.has(job.packageContentHash)) packages.set(job.packageContentHash, await dependencies.readPackage(job.packageContentHash));
      const archive = packages.get(job.packageContentHash);
      if (!archive || archive.packageContentHash !== job.packageContentHash) throw new Error("OhMyGame original package is missing or unregistered");
      if (!isModeEnabledAtStartup({ ...archive.definition, moduleId: archive.moduleId, packageContentHash: archive.packageContentHash }, config)) continue;
      if (!archive.runtimeAssets?.some((asset) => asset.kind === "harness" && asset.id === "ohmygame")) throw new Error("The job's exact package has no OhMyGame runtime");
      const prepared = preparedBindings.get(bindingKey(job));
      if (prepared instanceof Error) throw prepared;
      if (prepared) { candidates.push({ job, ...prepared, archive }); continue; }
      const binding = await dependencies.readBinding(directory, job);
      if (binding.version !== 1 || !["created", "bound"].includes(binding.phase) || binding.archived || binding.deletion || !isAbsolute(binding.workspacePath)
        || !["ownerSessionId", "projectId", "conversationId", "piSessionId", "packageContentHash"].every((field) => Reflect.get(binding, field) === Reflect.get(job, field))) throw new Error("OhMyGame job no longer matches its exact durable conversation binding");
      if (!owners.has(job.ownerSessionId)) owners.set(job.ownerSessionId, await dependencies.readOwner(job.ownerSessionId));
      const owner = owners.get(job.ownerSessionId)!;
      if (owner.ownerSessionId !== job.ownerSessionId || owner.snapshot.packageContentHash !== job.packageContentHash || owner.snapshot.profileId !== binding.profileId) throw new Error("OhMyGame original owner currently belongs to another package/profile");
      await dependencies.verifyConversation(binding);
      if (await dependencies.authorizationRevision(job, binding, owner) !== job.authorizationRevision) throw new Error("OhMyGame job authorization revision differs from its original owner permissions");
      preparedBindings.set(bindingKey(job), { binding, owner });
      candidates.push({ job, binding, owner, archive });
    } catch (error) {
      preparedBindings.set(bindingKey(job), error instanceof Error ? error : new Error(String(error)));
      issue("BACKGROUND_IDENTITY_UNAVAILABLE", error, job);
    }
  }
  if (new Set(candidates.map(({ job }) => job.packageContentHash)).size > 1) {
    issue("BACKGROUND_PACKAGE_CONFLICT", new Error("Several selected packages have pending jobs in the same OhMyGame data directory; no package was chosen implicitly"));
    result.phase = "failed"; return result;
  }
  const activeOwners = new Map<string, Promise<OwnerIdentity>>();
  const activatedBindings = new Set<string>();
  const currentJobMatches = (expected: OhMyGamePendingJobIdentity) => {
    const current = dependencies.readCurrentJob(directory, expected.jobId, startedAt);
    return current && current.revision >= expected.revision && ["jobId", "kind", "ownerSessionId", "projectId", "conversationId", "piSessionId", "packageContentHash", "authorizationRevision"]
      .every((field) => Reflect.get(current, field) === Reflect.get(expected, field));
  };
  for (const { job, binding, owner, archive } of candidates) {
    try {
      if (!currentJobMatches(job)) throw new Error("OhMyGame job was cancelled or its authority revised during bootstrap; original activation was revoked");
      if (activatedBindings.has(bindingKey(job))) continue;
      const latestBinding = await dependencies.readBinding(directory, job);
      if (!isDeepStrictEqual(latestBinding, binding)) throw new Error("OhMyGame durable binding changed before normal owner restoration");
      if (!activeOwners.has(job.ownerSessionId)) activeOwners.set(job.ownerSessionId, dependencies.startOwner(owner));
      const active = await activeOwners.get(job.ownerSessionId)!;
      if (!active.alive || active.ownerSessionId !== job.ownerSessionId || active.snapshot.packageContentHash !== job.packageContentHash
        || active.snapshot.profileId !== binding.profileId) throw new Error("OhMyGame owner binding changed during normal restoration");
      if (await dependencies.authorizationRevision(job, binding, active) !== job.authorizationRevision) throw new Error("OhMyGame owner authorization changed before runtime startup");
      await dependencies.verifyConversation(binding);
      if (!currentJobMatches(job)) throw new Error("OhMyGame job was cancelled or its authority revised before runtime activation");
      await dependencies.dispatch(archive, active, job);
      activatedBindings.add(bindingKey(job));
      if (!result.activatedOwners.includes(job.ownerSessionId)) result.activatedOwners.push(job.ownerSessionId);
      logger({ event: "scheduler-owner-restored", jobId: job.jobId, ownerSessionId: job.ownerSessionId, packageContentHash: job.packageContentHash });
    } catch (error) { issue("BACKGROUND_STARTUP_REFUSED", error, job); }
  }
  result.phase = result.issues.length ? "failed" : candidates.length ? "completed" : "skipped";
  return result;
}

declare global {
  var __piOhMyGameBackgroundBootstrap: { pending?: Promise<OhMyGameBackgroundBootstrapResult>; result?: OhMyGameBackgroundBootstrapResult } | undefined;
}

/** Called once by Node instrumentation; an explicit retry can recheck retained failures. */
export function registerOhMyGameBackgroundBootstrap({ retry = false, startedAt = HOST_STARTED_AT }: { retry?: boolean; startedAt?: number } = {}): Promise<OhMyGameBackgroundBootstrapResult> {
  const state = globalThis.__piOhMyGameBackgroundBootstrap ??= {};
  if (state.pending) return state.pending;
  if (state.result && !retry) return Promise.resolve(state.result);
  const pending = bootstrapOhMyGameBackgroundJobs({ startedAt });
  state.pending = pending;
  void pending.then((result) => { state.result = result; }, (error) => { console.error("[ohmygame-background-bootstrap] recovery failed", error); })
    .finally(() => { if (state.pending === pending) state.pending = undefined; });
  return pending;
}

export function ohMyGameBackgroundBootstrapStatus(): OhMyGameBackgroundBootstrapResult | undefined {
  return globalThis.__piOhMyGameBackgroundBootstrap?.result;
}
