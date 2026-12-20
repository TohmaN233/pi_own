import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import lockfile from "proper-lockfile";
import { writePrivateFileAtomic } from "./atomic-file";
import { authorizeOhMyGameGatewayRequest, type OhMyGameGatewayAuthorization } from "./ohmygame-gateway-authorization";
import { authorizeOhMyGameProject, type OhMyGameProjectAuthorization } from "./ohmygame-project-authorization";
import { isPathWithinRoots } from "./path-security";
import { readWorkspaceFile } from "../../../mode-packs/ohmygame/runtime/workspace-safe-read.mjs";
import type { OhMyGameBindingRecord, OhMyGameSessionBroker, OhMyGameSessionScope } from "./ohmygame-session-broker";

const PROJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const SETUP_ID = /^[0-9a-f-]{36}$/u;
const CATALOG_FORMAT = "pi-own-ohmygame-lazy-grants/v1";
const MAX_TTL_MS = 15 * 60_000;

export class OhMyGameLegacyWorkspaceConflict extends Error {
  constructor(readonly claimableProjectId?: string) {
    super(claimableProjectId
      ? "This folder belongs to a previous OhMyGame project. Claim the project to continue using this folder."
      : "This folder already belongs to an OhMyGame project. Open its original session or choose another folder.");
  }
}

type Broker = Pick<OhMyGameSessionBroker, "ownerDrainStatus" | "listProjectConversationBindings" | "findDurableOwner" | "withProjectAdmission" | "withProjectOwnershipFence" | "withProjectOwnershipMutation" | "supportsProjectOwnershipRecovery" | "assertProjectOwnershipResolved" | "isProjectDeleting">;
type ProjectGrant = { id: string; ownerSessionId: string; workspacePath: string; profileId: string; packageContentHash: string };
type SetupGrant = { id: string; ownerSessionId: string; projectId: string; workspacePath: string; profileId: string; packageContentHash: string };
type Catalog = { format: typeof CATALOG_FORMAT; projects: ProjectGrant[]; setups: SetupGrant[]; pendingProjects?: ProjectGrant[] };

export interface OhMyGameLazyAuthorityHost {
  /** Check the live Host session object, cwd and exact current mode snapshot. */
  assertOwner(scope: OhMyGameSessionScope): void;
  /** Dynamic Host roots; the owner workspace is added separately. */
  allowedRoots(scope: OhMyGameSessionScope): ReadonlySet<string>;
  /** Verify and consume an actual user confirmation bound to this exact candidate. */
  verifyLegacyClaim(scope: OhMyGameSessionScope, candidate: { projectId: string; workspacePath: string }, proof: unknown): Promise<{ assertCurrent(): void }>;
  verifyLegacySetupClaim(scope: OhMyGameSessionScope, candidate: { setupId: string; projectId: string; workspacePath: string }, proof: unknown): Promise<{ assertCurrent(): void }>;
  /** Verify the Host journal's actual job id, claim epoch, execution and owner. */
  verifyBackgroundClaim(scope: OhMyGameSessionScope, job: OhMyGameLazyBackgroundJob): Promise<{ assertCurrent(): void }>;
  logger?(event: { event: string; ownerSessionId?: string; projectId?: string; reason?: string }): void;
}

export interface OhMyGameLazyBackgroundJob {
  jobId: string;
  executionId: string;
  claimEpoch: number;
  ownerSessionId: string;
  projectId: string;
  conversationId: string;
  piSessionId: string;
  packageContentHash: string;
}

export interface OhMyGameLazyOwner { readonly ownerSessionId: string; readonly generation: string }
export interface OhMyGameLazyLease {
  readonly leaseId: string;
  readonly ownerSessionId: string;
  readonly projectIds: readonly string[];
  readonly setupIds: readonly string[];
  readonly signal: AbortSignal;
  assertCurrent(): void;
  renew(): void;
  revoke(reason: string): void;
  /** Host calls these only after the actual handler and response have independently finished. */
  handlerFinished(): Promise<void>;
  outputFinished(): Promise<void>;
  settled(): Promise<void>;
}
export interface OhMyGameLazyProjectOperation {
  readonly target: OhMyGameLazyProjectTarget;
  readonly signal: AbortSignal;
  assertCurrent(): void;
  finish(): Promise<void>;
}

export interface OhMyGameLazyRequestPlan {
  readonly hydrate: readonly string[];
  readonly sharedLibraryAuthorized?: boolean;
  readonly includesAllVisibleProjects?: boolean;
  readonly allProjectReferencesVerified?: boolean;
  readonly globalDiagnosticsAuthorized?: boolean;
  readonly externalMcpAuthorized?: boolean;
  readonly workspaceRegistrationChecked?: boolean;
  readonly existingProjectId?: string;
  readonly allConversationsAuthorized?: boolean;
  readonly mayCreateProject?: boolean;
  readonly mayCreateSetup?: boolean;
}

interface OwnerState { handle: OhMyGameLazyOwner; scope: OhMyGameSessionScope; active: boolean; leases: Set<LeaseState> }
interface LeaseState {
  lease: OhMyGameLazyLease;
  owner: OwnerState;
  ids: Set<string>;
  setups: Set<string>;
  projectTickets: Map<string, OhMyGameProjectAuthorization>;
  gateway?: OhMyGameGatewayAuthorization;
  background?: { assertCurrent(): void };
  controller: AbortController;
  active: boolean;
  reason?: string;
  deadline: number;
  ttl: number;
  timer?: ReturnType<typeof setTimeout>;
  handlerDone: boolean;
  outputDone: boolean;
  releases: Array<() => Promise<void>>;
  heldIds: Set<string>;
  operations: Set<{ settled: Promise<void> }>;
  settlement: Promise<void>;
  resolveSettlement(): void;
  rejectSettlement(error: unknown): void;
  removeAbort?: () => void;
  completion?: Promise<void>;
  request?: { method: string; pathname: string; body: Record<string, unknown> };
  plan?: OhMyGameLazyRequestPlan;
  creating?: Set<string>;
}

export interface OhMyGameLazyProjectTarget {
  readonly id: string;
  readonly storagePath: string;
  readonly workspacePath: string;
  readonly record: Readonly<Record<string, unknown>>;
}
export interface OhMyGameLazySetupTarget {
  readonly id: string;
  readonly projectId: string;
  readonly workspacePath: string;
  readonly record: Readonly<Record<string, unknown>>;
  readonly allowAdoption: false;
}
/** Serializable Worker messages; the Host resolves the enclosing request to a
 * particular RPC object and never accepts an owner or lease from the Worker. */
export type OhMyGameLazyWorkerMessage =
  | { version: 1; operation: "assert" | "list-projects" | "list-setups" | "plan-request" }
  | { version: 1; operation: "begin-project"; projectId: string }
  | { version: 1; operation: "assert-project"; operationId: string }
  | { version: 1; operation: "finish-project"; operationId: string }
  | { version: 1; operation: "setup-target"; setupId: string }
  | { version: 1; operation: "assert-create-location"; location: string }
  | { version: 1; operation: "reserve-created" | "approve-created"; id: string; storagePath: string; workspacePath: string }
  | { version: 1; operation: "approve-created-setup"; id: string; projectId: string }
  | { version: 1; operation: "assert-external-session" | "bind-external-session" | "release-external-session"; sessionId: string }
  | { version: 1; operation: "begin-external-job"; jobId: string; projectId: string; tool: string; sessionId: string }
  | { version: 1; operation: "finish-external-job"; jobId: string; receipt: { ok: boolean; error?: string } }
  | { version: 1; operation: "assert-external-job"; jobId: string; action?: string; sessionId?: string }
  | { version: 1; operation: "with-library-maintenance"; assetId: string };
export interface OhMyGameLazyWorkerRpc {
  dispatch(message: OhMyGameLazyWorkerMessage): Promise<unknown>;
  /** Host only, after independently confirming that the Worker has stopped. */
  closeAfterVerifiedWorkerExit(): Promise<void>;
}
export interface OhMyGameLegacyProjectCandidate {
  readonly projectId: string;
  readonly workspacePath: string;
  readonly name: string;
  readonly nameStatus: "record" | "workspace" | "default" | "unreadable";
  readonly claimStatus: "awaiting-approval" | "package-migration-required";
}

function projectId(value: string): string {
  if (typeof value !== "string" || !PROJECT_ID.test(value)) throw new Error("Invalid OhMyGame project identity");
  return value;
}
function setupId(value: string): string {
  if (typeof value !== "string" || !SETUP_ID.test(value)) throw new Error("Invalid OhMyGame setup identity");
  return value;
}
function samePath(a: string, b: string): boolean { return relative(resolve(a), resolve(b)) === ""; }
function emptyCatalog(): Catalog { return { format: CATALOG_FORMAT, projects: [], setups: [] }; }
function parseCatalog(value: unknown): Catalog {
  const item = value as Catalog;
  if (!item || item.format !== CATALOG_FORMAT || !Array.isArray(item.projects) || !Array.isArray(item.setups)) throw new Error("Invalid OhMyGame Host project grant catalog");
  if (item.pendingProjects !== undefined && !Array.isArray(item.pendingProjects)) throw new Error("Invalid OhMyGame pending project reservations");
  const projects = new Set<string>(), setups = new Set<string>();
  for (const entry of [...item.projects, ...(item.pendingProjects ?? [])]) {
    if (!entry || !PROJECT_ID.test(entry.id) || projects.has(entry.id) || typeof entry.ownerSessionId !== "string" || !entry.ownerSessionId
      || !isAbsolute(entry.workspacePath ?? "") || typeof entry.profileId !== "string" || !entry.profileId || !/^sha256:[0-9a-f]{64}$/u.test(entry.packageContentHash ?? "")) throw new Error("Invalid OhMyGame Host project grant");
    projects.add(entry.id);
  }
  for (const entry of item.setups) {
    if (!entry || !SETUP_ID.test(entry.id) || setups.has(entry.id) || !projects.has(entry.projectId)
      || typeof entry.ownerSessionId !== "string" || !entry.ownerSessionId || !isAbsolute(entry.workspacePath ?? "")
      || typeof entry.profileId !== "string" || !entry.profileId || !/^sha256:[0-9a-f]{64}$/u.test(entry.packageContentHash ?? "")) throw new Error("Invalid OhMyGame Host setup grant");
    const parent = item.projects.find((project) => project.id === entry.projectId);
    if (!parent || parent.ownerSessionId !== entry.ownerSessionId || parent.profileId !== entry.profileId || parent.packageContentHash !== entry.packageContentHash || !samePath(parent.workspacePath, entry.workspacePath)) throw new Error("OhMyGame setup grant does not match its project grant");
    setups.add(entry.id);
  }
  return structuredClone(item);
}

/**
 * Host-only authority. The runtime dispatcher creates owner handles after its
 * normal mode/snapshot admission; Worker-supplied handles are never trusted.
 */
export class OhMyGameLazyProjectAuthority {
  readonly dataDirectory: string;
  readonly sourceRoot: string;
  private readonly grantsDirectory: string;
  private readonly catalogPath: string;
  private readonly owners = new WeakMap<OhMyGameLazyOwner, OwnerState>();
  private readonly ownerGenerations = new Map<string, OwnerState>();
  private readonly leases = new WeakMap<OhMyGameLazyLease, LeaseState>();
  private readonly reservations = new WeakMap<object, { lease: LeaseState; id: string; expectedWorkspace: string; completed: boolean }>();
  private readonly externalSessions = new Map<string, OwnerState>();
  private readonly externalJobs = new Map<string, {
    owner: OwnerState;
    jobId: string;
    projectId: string;
    tool: string;
    sessionId: string;
    release: () => Promise<void>;
    settledPromise: Promise<void>;
    resolveSettled(): void;
    completed: boolean;
    receipt?: { ok: boolean; error?: string };
  }>();

  constructor(private readonly options: { dataDirectory: string; sourceRoot: string; broker: Broker; host: OhMyGameLazyAuthorityHost }) {
    if (!isAbsolute(options.dataDirectory) || !isAbsolute(options.sourceRoot)) throw new Error("OhMyGame lazy authority requires absolute Host paths");
    if (!options.broker.supportsProjectOwnershipRecovery()) throw new Error("OhMyGame lazy authority requires configured Host ownership-mutation recovery");
    this.dataDirectory = realpathSync(options.dataDirectory);
    this.sourceRoot = realpathSync(options.sourceRoot);
    this.grantsDirectory = join(this.dataDirectory, "pi-own-project-grants");
    this.catalogPath = join(this.grantsDirectory, "catalog.json");
  }

  registerOwner(input: OhMyGameSessionScope): OhMyGameLazyOwner {
    const scope = structuredClone(input);
    const status = this.options.broker.ownerDrainStatus(scope.ownerSessionId);
    if (status.phase !== "active" || !("generation" in status) || !status.generation) throw new Error("OhMyGame owner has no active broker generation");
    if (!scope.resourceSnapshot.profileId || !/^sha256:[0-9a-f]{64}$/u.test(scope.resourceSnapshot.packageContentHash ?? "")) throw new Error("OhMyGame owner has no package-bound snapshot");
    scope.ownerWorkspacePath = realpathSync(scope.ownerWorkspacePath);
    this.options.host.assertOwner(scope);
    const previous = this.ownerGenerations.get(scope.ownerSessionId);
    if (previous && (previous.active || previous.leases.size || previous.handle.generation === status.generation)) throw new Error("OhMyGame previous lazy owner generation has not drained");
    const handle = Object.freeze({ ownerSessionId: scope.ownerSessionId, generation: status.generation });
    const state = { handle, scope, active: true, leases: new Set<LeaseState>() };
    this.owners.set(handle, state); this.ownerGenerations.set(scope.ownerSessionId, state);
    return handle;
  }

  private owner(handle: OhMyGameLazyOwner): OwnerState {
    const state = this.owners.get(handle);
    if (!state || !state.active) throw new Error("OhMyGame lazy owner is unavailable or revoked");
    const status = this.options.broker.ownerDrainStatus(state.scope.ownerSessionId);
    if (status.phase !== "active" || !("generation" in status) || status.generation !== handle.generation) throw new Error("OhMyGame lazy owner generation changed");
    this.options.host.assertOwner(state.scope);
    return state;
  }

  private roots(owner: OwnerState): Set<string> {
    return new Set([...this.options.host.allowedRoots(owner.scope), owner.scope.ownerWorkspacePath]);
  }

  private assertGrantsDirectory(): void {
    if (realpathSync(this.options.dataDirectory) !== this.dataDirectory) throw new Error("OhMyGame data directory changed after authorization");
    try {
      const item = lstatSync(this.grantsDirectory);
      if (item.isSymbolicLink() || !item.isDirectory() || !isPathWithinRoots(realpathSync(this.grantsDirectory), new Set([this.dataDirectory]))) throw new Error("OhMyGame Host grant directory is unsafe");
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }

  private catalog(): Catalog {
    this.assertGrantsDirectory();
    try {
      const before = lstatSync(this.catalogPath, { bigint: true });
      if (before.isSymbolicLink() || !before.isFile()) throw new Error("OhMyGame Host project grant catalog is not an unlinked file");
      const value: unknown = JSON.parse(readFileSync(this.catalogPath, "utf8"));
      const after = lstatSync(this.catalogPath, { bigint: true });
      if (["dev", "ino", "size", "mtimeNs", "ctimeNs"].some((key) => before[key as keyof typeof before] !== after[key as keyof typeof after])) throw new Error("OhMyGame Host project grant catalog changed while reading");
      return parseCatalog(value);
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyCatalog(); throw error; }
  }

  private async mutateCatalog<T>(work: (catalog: Catalog) => Promise<T>): Promise<T> {
    this.assertGrantsDirectory();
    await mkdir(this.grantsDirectory, { recursive: true, mode: 0o700 });
    this.assertGrantsDirectory();
    const release = await lockfile.lock(this.catalogPath, { realpath: false, retries: { retries: 8, minTimeout: 25, maxTimeout: 200 }, stale: 30_000 });
    try {
      const catalog = this.catalog();
      const result = await work(catalog);
      this.assertGrantsDirectory();
      await writePrivateFileAtomic(this.catalogPath, JSON.stringify(parseCatalog(catalog)));
      return result;
    } finally { await release(); }
  }

  private ownProject(owner: OwnerState, id: string): ProjectGrant {
    projectId(id);
    this.options.broker.assertProjectOwnershipResolved(id);
    const found = this.catalog().projects.find((entry) => entry.id === id);
    if (!found || found.ownerSessionId !== owner.scope.ownerSessionId || found.profileId !== owner.scope.resourceSnapshot.profileId
      || found.packageContentHash !== owner.scope.resourceSnapshot.packageContentHash) throw new Error("OhMyGame project is not registered to this Host owner and snapshot");
    return found;
  }

  /** Wire into broker Host.assertProjectOwnership before enabling lazy grants. */
  assertProjectOwnership(scope: OhMyGameSessionScope, id: string): void {
    const owner = this.ownerGenerations.get(scope.ownerSessionId);
    if (!owner) throw new Error("OhMyGame project write has no registered lazy owner");
    this.owner(owner.handle);
    if (!samePath(scope.ownerWorkspacePath, owner.scope.ownerWorkspacePath)
      || !isDeepStrictEqual(scope.resourceSnapshot, owner.scope.resourceSnapshot)) throw new Error("OhMyGame project write belongs to another owner generation or snapshot");
    const grant = this.ownProject(owner, id);
    if (!samePath(scope.workspacePath, grant.workspacePath)) throw new Error("OhMyGame project write has another registered workspace");
    this.project(owner, id, grant.workspacePath).ticket.assertCurrent();
  }

  projectForWorkspace(handle: OhMyGameLazyOwner, workspacePath: string): OhMyGameLazyProjectTarget | undefined {
    const owner = this.owner(handle);
    const grant = this.catalog().projects.find((entry) =>
      entry.ownerSessionId === owner.scope.ownerSessionId && entry.profileId === owner.scope.resourceSnapshot.profileId
      && entry.packageContentHash === owner.scope.resourceSnapshot.packageContentHash && samePath(entry.workspacePath, workspacePath));
    return grant ? this.project(owner, grant.id, grant.workspacePath).target : undefined;
  }

  private ownSetup(owner: OwnerState, id: string): SetupGrant {
    setupId(id);
    const found = this.catalog().setups.find((entry) => entry.id === id);
    if (!found || found.ownerSessionId !== owner.scope.ownerSessionId || found.profileId !== owner.scope.resourceSnapshot.profileId
      || found.packageContentHash !== owner.scope.resourceSnapshot.packageContentHash) throw new Error("OhMyGame setup is not registered to this Host owner and snapshot");
    this.ownProject(owner, found.projectId);
    return found;
  }

  private project(owner: OwnerState, id: string, claimedPath?: string): { target: OhMyGameLazyProjectTarget; ticket: OhMyGameProjectAuthorization } {
    projectId(id);
    if (this.options.broker.isProjectDeleting(id)) throw new Error("OhMyGame project is fenced for deletion");
    const projectsDirectory = join(this.dataDirectory, "projects"), storagePath = join(projectsDirectory, id);
    for (const directory of [projectsDirectory, storagePath]) {
      const entry = lstatSync(directory);
      if (entry.isSymbolicLink() || !entry.isDirectory() || !isPathWithinRoots(realpathSync(directory), new Set([this.dataDirectory]))) throw new Error("OhMyGame project record directory is unsafe");
    }
    const file = join(storagePath, "project.json");
    const before = lstatSync(file, { bigint: true });
    if (before.isSymbolicLink() || !before.isFile()) throw new Error("OhMyGame project record must be an unlinked file");
    const record: unknown = JSON.parse(readFileSync(file, "utf8"));
    const after = lstatSync(file, { bigint: true });
    if (["dev", "ino", "size", "mtimeNs", "ctimeNs"].some((key) => before[key as keyof typeof before] !== after[key as keyof typeof after])) throw new Error("OhMyGame project record changed while reading");
    if (!record || typeof record !== "object" || Array.isArray(record) || (record as { id?: unknown }).id !== id) throw new Error("OhMyGame project record identity is invalid");
    const raw = record as Record<string, unknown>;
    const path = raw.workspacePath === undefined ? join(storagePath, "workspace") : raw.workspacePath;
    if (typeof path !== "string" || !isAbsolute(path)) throw new Error("OhMyGame project workspace record is invalid");
    const ticket = authorizeOhMyGameProject({ dataDirectory: this.dataDirectory, projectId: id, claimedWorkspacePath: path, allowedRoots: () => this.roots(owner) });
    if (claimedPath && !samePath(ticket.workspacePath, claimedPath)) throw new Error("OhMyGame project workspace differs from its Host grant");
    ticket.assertCurrent();
    return { ticket, target: Object.freeze({ id, storagePath, workspacePath: ticket.workspacePath, record: Object.freeze(structuredClone(raw)) }) };
  }

  listProjects(handle: OhMyGameLazyOwner): readonly string[] {
    const owner = this.owner(handle);
    const entries = this.catalog().projects.filter((entry) => entry.ownerSessionId === owner.scope.ownerSessionId
      && entry.profileId === owner.scope.resourceSnapshot.profileId && entry.packageContentHash === owner.scope.resourceSnapshot.packageContentHash);
    for (const entry of entries) this.options.broker.assertProjectOwnershipResolved(entry.id);
    return Object.freeze(entries.map((entry) => entry.id));
  }

  listSetups(handle: OhMyGameLazyOwner): readonly string[] {
    const owner = this.owner(handle);
    const entries = this.catalog().setups.filter((entry) => entry.ownerSessionId === owner.scope.ownerSessionId
      && entry.profileId === owner.scope.resourceSnapshot.profileId && entry.packageContentHash === owner.scope.resourceSnapshot.packageContentHash);
    for (const entry of entries) this.options.broker.assertProjectOwnershipResolved(entry.projectId);
    return Object.freeze(entries.map((entry) => entry.id));
  }

  private async setup(owner: OwnerState, id: string): Promise<{ target: OhMyGameLazySetupTarget; gateway: OhMyGameGatewayAuthorization; ticket: OhMyGameProjectAuthorization }> {
    setupId(id);
    const directory = join(this.dataDirectory, "plugin-setup", id);
    const file = join(directory, "state.json");
    for (const path of [join(this.dataDirectory, "plugin-setup"), directory]) {
      const entry = lstatSync(path);
      if (entry.isSymbolicLink() || !entry.isDirectory() || !isPathWithinRoots(realpathSync(path), new Set([this.dataDirectory]))) throw new Error("OhMyGame setup directory is unsafe");
    }
    const before = lstatSync(file, { bigint: true });
    if (before.isSymbolicLink() || !before.isFile()) throw new Error("OhMyGame setup record must be an unlinked file");
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    const after = lstatSync(file, { bigint: true });
    if (["dev", "ino", "size", "mtimeNs", "ctimeNs"].some((key) => before[key as keyof typeof before] !== after[key as keyof typeof after])) throw new Error("OhMyGame setup record changed while reading");
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("OhMyGame setup record is invalid");
    const record = value as Record<string, unknown>;
    if (record.id !== undefined && record.id !== id || typeof record.projectId !== "string") throw new Error("OhMyGame old or orphan setup needs explicit Host adoption support");
    const grant = this.ownProject(owner, record.projectId);
    const { ticket } = this.project(owner, grant.id, grant.workspacePath);
    const workspacePath = join(directory, "workspace");
    if (!samePath(realpathSync(workspacePath), grant.workspacePath)) throw new Error("OhMyGame setup workspace does not match its authorized project");
    const path = `/plugins/setup-sessions/${encodeURIComponent(id)}`;
    const request = new Request(`http://ohmygame.invalid${path}`);
    const gateway = await authorizeOhMyGameGatewayRequest({ dataDirectory: this.dataDirectory, sourceRoot: this.sourceRoot,
      allowedRoots: () => this.roots(owner), request, upstreamPath: path });
    gateway.assertCurrent();
    return { gateway, ticket, target: Object.freeze({ id, projectId: grant.id, workspacePath: grant.workspacePath, record: Object.freeze(structuredClone(record)), allowAdoption: false }) };
  }

  /** Claim a legacy setup only after its already-registered project and user consent are verified. */
  async claimLegacySetup(handle: OhMyGameLazyOwner, id: string, proof: unknown): Promise<OhMyGameLazySetupTarget> {
    const owner = this.owner(handle), selected = await this.setup(owner, id);
    const approval = await this.options.host.verifyLegacySetupClaim(owner.scope,
      { setupId: id, projectId: selected.target.projectId, workspacePath: selected.target.workspacePath }, proof);
    return this.options.broker.withProjectOwnershipMutation({ ...owner.scope, workspacePath: selected.target.workspacePath }, selected.target.projectId, "claim-legacy-setup", (arm) => this.options.broker.withProjectAdmission(selected.target.projectId, async () => {
      await this.mutateCatalog(async (catalog) => {
        this.owner(handle); approval.assertCurrent(); selected.gateway.assertCurrent();
        const existing = catalog.setups.find((entry) => entry.id === id);
        if (existing && (existing.ownerSessionId !== owner.scope.ownerSessionId || existing.projectId !== selected.target.projectId
          || existing.profileId !== owner.scope.resourceSnapshot.profileId || existing.packageContentHash !== owner.scope.resourceSnapshot.packageContentHash)) throw new Error("OhMyGame setup belongs to another owner or package");
        if (!existing) {
          await arm(selected.ticket);
          catalog.setups.push({ id, projectId: selected.target.projectId, ownerSessionId: owner.scope.ownerSessionId,
            workspacePath: selected.target.workspacePath, profileId: owner.scope.resourceSnapshot.profileId, packageContentHash: owner.scope.resourceSnapshot.packageContentHash! });
        }
      });
      this.owner(handle); approval.assertCurrent(); selected.gateway.assertCurrent();
      return selected.target;
    }));
  }

  /** Explicit, paged discovery; it does not run at startup or grant a project. */
  async discoverUnclaimed(handle: OhMyGameLazyOwner, options: { after?: string; limit?: number } = {}): Promise<{ candidates: OhMyGameLegacyProjectCandidate[]; next?: string; blocked: number }> {
    const owner = this.owner(handle), limit = options.limit ?? 25;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid OhMyGame legacy discovery limit");
    const directory = join(this.dataDirectory, "projects");
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { candidates: [], blocked: 0 }; throw error; }
    const ids = entries.filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && PROJECT_ID.test(entry.name)).map((entry) => entry.name).sort().filter((id) => !options.after || id > options.after);
    const page = ids.slice(0, limit), catalog = this.catalog(), candidates: OhMyGameLegacyProjectCandidate[] = [];
    let blocked = 0;
    for (const id of page) {
      const existing = catalog.projects.find((entry) => entry.id === id);
      if (existing && (existing.ownerSessionId !== owner.scope.ownerSessionId
        || existing.profileId === owner.scope.resourceSnapshot.profileId && existing.packageContentHash === owner.scope.resourceSnapshot.packageContentHash)) continue;
      try {
        const bindings = await this.options.broker.listProjectConversationBindings(id);
        if (bindings.some((entry) => entry.ownerSessionId !== owner.scope.ownerSessionId || entry.deletion)) { blocked++; continue; }
        const { target, ticket } = this.project(owner, id);
        if (existing && !samePath(existing.workspacePath, target.workspacePath) || bindings.some((entry) => !samePath(entry.workspacePath, target.workspacePath))) throw new Error("OhMyGame legacy workspace differs from its durable ownership record");
        const migrationRequired = Boolean(existing) || bindings.some((entry) => entry.profileId !== owner.scope.resourceSnapshot.profileId
          || entry.packageContentHash !== owner.scope.resourceSnapshot.packageContentHash);
        let name = typeof target.record.name === "string" && target.record.name.trim() ? target.record.name.trim() : "";
        let nameStatus: OhMyGameLegacyProjectCandidate["nameStatus"] = name ? "record" : "default";
        if (!name) {
          try {
            const contents = await readWorkspaceFile(target.workspacePath, ".ohmygame/settings.json", "utf8");
            if (typeof contents !== "string") throw new Error("OhMyGame workspace settings did not return UTF-8 text");
            const raw: unknown = JSON.parse(contents);
            if (raw && typeof raw === "object" && (raw as { version?: unknown }).version === 1 && typeof (raw as { name?: unknown }).name === "string"
              && (raw as { name: string }).name.trim()) { name = (raw as { name: string }).name.trim(); nameStatus = "workspace"; }
            else nameStatus = "unreadable";
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
              if ((error as NodeJS.ErrnoException).code === "OHMYGAME_WORKSPACE_PATH_UNSAFE") throw error;
              nameStatus = "unreadable";
              this.options.host.logger?.({ event: "legacy-project-name-unreadable", ownerSessionId: owner.scope.ownerSessionId, projectId: id, reason: error instanceof Error ? error.message : String(error) });
            }
          }
        }
        name ||= target.record.workspacePath ? target.workspacePath.split(/[\\/]/u).filter(Boolean).at(-1) ?? "Untitled project" : "Untitled project";
        ticket.assertCurrent();
        candidates.push(Object.freeze({ projectId: id, workspacePath: target.workspacePath, name, nameStatus,
          claimStatus: migrationRequired ? "package-migration-required" : "awaiting-approval" }));
      } catch (error) {
        blocked++;
        this.options.host.logger?.({ event: "legacy-project-discovery-blocked", ownerSessionId: owner.scope.ownerSessionId, projectId: id, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    this.owner(handle);
    return { candidates, ...(ids.length > limit ? { next: page.at(-1) } : {}), blocked };
  }

  /** Only an exact, independently confirmed Host user action may claim legacy data. */
  async claimLegacyProject(handle: OhMyGameLazyOwner, id: string, proof: unknown): Promise<OhMyGameLazyProjectTarget> {
    const owner = this.owner(handle), selected = this.project(owner, id);
    const approval = await this.options.host.verifyLegacyClaim(owner.scope, { projectId: id, workspacePath: selected.target.workspacePath }, proof);
    return this.options.broker.withProjectOwnershipMutation({ ...owner.scope, workspacePath: selected.target.workspacePath }, id, "claim-legacy-project", (arm) => this.options.broker.withProjectAdmission(id, async () => {
      this.owner(handle); approval.assertCurrent(); selected.ticket.assertCurrent();
      const bindings = await this.options.broker.listProjectConversationBindings(id);
      if (bindings.some((entry) => entry.ownerSessionId !== owner.scope.ownerSessionId || entry.deletion
        || entry.profileId !== owner.scope.resourceSnapshot.profileId || entry.packageContentHash !== owner.scope.resourceSnapshot.packageContentHash
        || !samePath(entry.workspacePath, selected.target.workspacePath))) throw new Error("OhMyGame legacy project has another or unresolved durable owner or package");
      await this.mutateCatalog(async (catalog) => {
        this.owner(handle); approval.assertCurrent(); selected.ticket.assertCurrent();
        if (catalog.pendingProjects?.some((entry) => entry.id === id)) throw new Error("This project still has a Host creation reservation; reopen its original OhMyGame session");
        const previous = catalog.projects.find((entry) => entry.id === id);
        if (catalog.projects.some((entry) => entry.id !== id && samePath(entry.workspacePath, selected.target.workspacePath))) throw new Error("OhMyGame project workspace is already registered");
        if (previous && (previous.ownerSessionId !== owner.scope.ownerSessionId || !samePath(previous.workspacePath, selected.target.workspacePath)
          || previous.profileId !== owner.scope.resourceSnapshot.profileId || previous.packageContentHash !== owner.scope.resourceSnapshot.packageContentHash)) throw new Error("OhMyGame project is already registered to another owner, workspace or package");
        if (!previous) {
          await arm(selected.ticket);
          catalog.projects.push({ id, ownerSessionId: owner.scope.ownerSessionId, workspacePath: selected.target.workspacePath,
            profileId: owner.scope.resourceSnapshot.profileId, packageContentHash: owner.scope.resourceSnapshot.packageContentHash! });
        }
      });
      this.owner(handle); approval.assertCurrent(); selected.ticket.assertCurrent();
      return selected.target;
    }));
  }

  /** A known conversation may restore its exact project grant without guessing an owner. */
  async registerDurableProject(handle: OhMyGameLazyOwner, id: string, conversationId: string): Promise<OhMyGameLazyProjectTarget> {
    const owner = this.owner(handle), binding = await this.options.broker.findDurableOwner(projectId(id), conversationId);
    this.assertBinding(owner, binding, id, conversationId, true);
    const selected = this.project(owner, id, binding!.workspacePath);
    return this.options.broker.withProjectOwnershipMutation({ ...owner.scope, workspacePath: selected.target.workspacePath }, id, "restore-durable-project", (arm) => this.options.broker.withProjectAdmission(id, async () => {
      const bindings = await this.options.broker.listProjectConversationBindings(id);
      if (bindings.some((entry) => entry.ownerSessionId !== owner.scope.ownerSessionId || entry.deletion
        || entry.profileId !== owner.scope.resourceSnapshot.profileId || entry.packageContentHash !== owner.scope.resourceSnapshot.packageContentHash
        || !samePath(entry.workspacePath, selected.target.workspacePath))) throw new Error("OhMyGame project has multiple or unresolved durable owners");
      await this.mutateCatalog(async (catalog) => {
        this.owner(handle); selected.ticket.assertCurrent();
        const current = await this.options.broker.findDurableOwner(id, conversationId);
        this.assertBinding(owner, current, id, conversationId, true);
        const prior = catalog.projects.find((entry) => entry.id === id);
        if (catalog.projects.some((entry) => entry.id !== id && samePath(entry.workspacePath, selected.target.workspacePath))) throw new Error("OhMyGame project workspace is already registered");
        if (prior && (prior.ownerSessionId !== owner.scope.ownerSessionId || !samePath(prior.workspacePath, selected.target.workspacePath)
          || prior.profileId !== owner.scope.resourceSnapshot.profileId)) throw new Error("OhMyGame project grant conflicts with another owner or workspace");
        if (!prior) {
          await arm(selected.ticket);
          catalog.projects.push({ id, ownerSessionId: owner.scope.ownerSessionId, workspacePath: selected.target.workspacePath,
            profileId: owner.scope.resourceSnapshot.profileId, packageContentHash: owner.scope.resourceSnapshot.packageContentHash! });
        } else if (prior.packageContentHash !== owner.scope.resourceSnapshot.packageContentHash) {
          // An older Host could move the grant without moving its transcripts.
          // Every durable binding was checked above under the ownership fence.
          await arm(selected.ticket);
          const previousHash = prior.packageContentHash;
          prior.packageContentHash = owner.scope.resourceSnapshot.packageContentHash!;
          for (const setup of catalog.setups) {
            if (setup.projectId === id && setup.ownerSessionId === prior.ownerSessionId && setup.profileId === prior.profileId
              && setup.packageContentHash === previousHash) setup.packageContentHash = prior.packageContentHash;
          }
        }
      });
      return selected.target;
    }));
  }

  private assertBinding(owner: OwnerState, record: OhMyGameBindingRecord | null, id: string, conversationId: string, allowArchived = false): void {
    if (!record || record.ownerSessionId !== owner.scope.ownerSessionId || record.projectId !== id || record.conversationId !== conversationId
      || typeof record.piSessionId !== "string" || !record.piSessionId || (!allowArchived && record.archived) || record.deletion || record.profileId !== owner.scope.resourceSnapshot.profileId
      || record.packageContentHash !== owner.scope.resourceSnapshot.packageContentHash) throw new Error("OhMyGame background or durable conversation binding is unavailable or belongs to another owner");
  }

  private async holdProjects(ids: readonly string[]): Promise<() => Promise<void>> {
    let entered!: () => void, failed!: (error: unknown) => void, release!: () => void;
    const ready = new Promise<void>((resolveReady, rejectReady) => { entered = resolveReady; failed = rejectReady; });
    const done = new Promise<void>((resolveDone) => { release = resolveDone; });
    const unique = [...new Set(ids)].sort();
    const run = (index: number): Promise<void> => index === unique.length ? (entered(), done) : this.options.broker.withProjectAdmission(unique[index], () => run(index + 1));
    const held = Promise.resolve().then(() => run(0));
    void held.catch(failed);
    await ready;
    return async () => { release(); await held; };
  }

  private async makeLease(owner: OwnerState, ids: readonly string[], setupIds: readonly string[], options: { ttlMs?: number; signal?: AbortSignal; gateway?: OhMyGameGatewayAuthorization; background?: { assertCurrent(): void }; request?: LeaseState["request"]; plan?: OhMyGameLazyRequestPlan; outputDone?: boolean; holdTargets?: boolean; renewWhileStreaming?: boolean }): Promise<OhMyGameLazyLease> {
    this.owner(owner.handle);
    const ttl = options.ttlMs ?? 120_000;
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_TTL_MS) throw new Error("Invalid OhMyGame lazy lease lifetime");
    options.signal?.throwIfAborted();
    const heldIds = options.holdTargets === false ? [] : [...ids];
    const release = await this.holdProjects(heldIds);
    try {
      this.owner(owner.handle); options.gateway?.assertCurrent(); options.background?.assertCurrent(); options.signal?.throwIfAborted();
      const controller = new AbortController();
      const state = {} as LeaseState;
      let resolveSettlement!: () => void, rejectSettlement!: (error: unknown) => void;
      const settlement = new Promise<void>((resolveDone, rejectDone) => { resolveSettlement = resolveDone; rejectSettlement = rejectDone; });
      void settlement.catch(() => {});
      const lease: OhMyGameLazyLease = Object.freeze({
        leaseId: randomUUID(), ownerSessionId: owner.scope.ownerSessionId,
        get projectIds() { return Object.freeze([...state.ids]); }, get setupIds() { return Object.freeze([...state.setups]); }, signal: controller.signal,
        assertCurrent: () => this.assertLease(state),
        renew: () => { this.assertLease(state); state.deadline = Date.now() + state.ttl; this.arm(state); },
        revoke: (reason: string) => this.revokeLease(state, reason),
        handlerFinished: () => this.finishSide(state, "handler"), outputFinished: () => this.finishSide(state, "output"),
        settled: () => state.settlement,
      });
      Object.assign(state, { lease, owner, ids: new Set(ids), setups: new Set(setupIds), projectTickets: new Map(), controller,
        active: true, deadline: Date.now() + ttl, ttl, handlerDone: false, outputDone: options.outputDone === true, releases: [release],
        heldIds: new Set(heldIds), operations: new Set(), settlement, resolveSettlement, rejectSettlement,
        ...(options.gateway ? { gateway: options.gateway } : {}), ...(options.background ? { background: options.background } : {}), ...(options.request ? { request: options.request } : {}), ...(options.plan ? { plan: options.plan } : {}) });
      this.leases.set(lease, state); owner.leases.add(state);
      const abort = () => this.revokeLease(state, "request-aborted");
      options.signal?.addEventListener("abort", abort, { once: true });
      state.removeAbort = () => options.signal?.removeEventListener("abort", abort);
      if (options.signal?.aborted) abort();
      this.arm(state);
      if (state.active && options.renewWhileStreaming) {
        const renewal = setInterval(() => {
          try { lease.renew(); }
          catch { /* assertLease has already recorded the reason and revoked this lease. */ }
        }, Math.max(1, Math.floor(ttl / 2)));
        renewal.unref?.();
        lease.signal.addEventListener("abort", () => clearInterval(renewal), { once: true });
      }
      return lease;
    } catch (error) { await release(); throw error; }
  }

  private arm(state: LeaseState): void {
    clearTimeout(state.timer);
    state.timer = setTimeout(() => this.revokeLease(state, "expired"), Math.max(1, state.deadline - Date.now()));
    state.timer.unref?.();
  }
  private revokeLease(state: LeaseState, reason: string): void {
    if (!state.active) return;
    state.active = false; state.reason = reason; clearTimeout(state.timer);
    state.controller.abort(new Error(`OhMyGame lazy lease revoked: ${reason}`));
    this.options.host.logger?.({ event: "lazy-lease-revoked", ownerSessionId: state.owner.scope.ownerSessionId, reason });
  }
  private assertLease(state: LeaseState): void {
    if (!state.active || Date.now() >= state.deadline) { this.revokeLease(state, state.reason ?? "expired"); throw new Error("OhMyGame lazy lease is expired or revoked"); }
    try {
      this.owner(state.owner.handle); state.gateway?.assertCurrent(); state.background?.assertCurrent();
      for (const [id, ticket] of state.projectTickets) {
        if (this.options.broker.isProjectDeleting(id)) throw new Error("OhMyGame project entered deletion while leased");
        const grant = this.ownProject(state.owner, id);
        if (!samePath(grant.workspacePath, ticket.workspacePath)) throw new Error("OhMyGame project grant changed while leased");
        ticket.assertCurrent();
      }
    } catch (error) { this.revokeLease(state, "authorization-changed"); throw error; }
  }
  private async finishSide(state: LeaseState, side: "handler" | "output"): Promise<void> {
    if (side === "handler") state.handlerDone = true; else state.outputDone = true;
    if (!state.handlerDone || !state.outputDone) return;
    state.completion ??= (async () => {
      this.revokeLease(state, state.reason ?? "completed");
      await Promise.all([...state.operations].map((operation) => operation.settled));
      for (const release of [...state.releases].reverse()) await release();
      state.removeAbort?.();
      state.owner.leases.delete(state);
      state.resolveSettlement();
    })().catch((error) => { state.rejectSettlement(error); throw error; });
    await state.completion;
  }

  private runtimeProjectIdsOnDisk(): { ids: string[]; hasInvalidEntries: boolean } {
    const directory = join(this.dataDirectory, "projects");
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ids: [], hasInvalidEntries: false }; throw error; }
    const ids: string[] = [];
    let hasInvalidEntries = false;
    for (const entry of entries) {
      if (entry.name.startsWith(".import-")) continue;
      if (entry.isSymbolicLink() || !entry.isDirectory() || !PROJECT_ID.test(entry.name)) {
        hasInvalidEntries = true;
        continue;
      }
      try {
        const recordFile = lstatSync(join(directory, entry.name, "project.json"));
        if (recordFile.isFile() && !recordFile.isSymbolicLink()) ids.push(entry.name);
        else hasInvalidEntries = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") hasInvalidEntries = true;
      }
    }
    return { ids, hasInvalidEntries };
  }

  private areAllRuntimeProjectsOwnedBy(ownedIds: readonly string[]): boolean {
    const owned = new Set(ownedIds);
    const { ids, hasInvalidEntries } = this.runtimeProjectIdsOnDisk();
    return !hasInvalidEntries && ids.every((id) => owned.has(id));
  }

  private async areAllConversationsOwnedBy(owner: OwnerState, ids: readonly string[]): Promise<boolean> {
    for (const id of ids) {
      const bindings = await this.options.broker.listProjectConversationBindings(id);
      if (bindings.some((entry) => entry.ownerSessionId !== owner.scope.ownerSessionId
        || entry.profileId !== owner.scope.resourceSnapshot.profileId
        || entry.packageContentHash !== owner.scope.resourceSnapshot.packageContentHash
        || entry.deletion)) {
        return false;
      }
    }
    return true;
  }

  private async foreignConversationKeys(owner: OwnerState, ids: Iterable<string>): Promise<string[]> {
    const denied: string[] = [];
    for (const id of ids) {
      const bindings = await this.options.broker.listProjectConversationBindings(id);
      for (const entry of bindings) {
        if (entry.ownerSessionId !== owner.scope.ownerSessionId
          || entry.profileId !== owner.scope.resourceSnapshot.profileId
          || entry.packageContentHash !== owner.scope.resourceSnapshot.packageContentHash
          || entry.deletion) {
          denied.push(`${id}:${entry.conversationId}`);
        }
      }
    }
    return denied;
  }

  private configuredProjectLocation(): string | undefined {
    const file = join(this.dataDirectory, "project-location.json");
    try {
      const entry = lstatSync(file);
      if (!entry.isFile() || entry.isSymbolicLink()) throw new Error("OhMyGame project-location.json must be a regular unlinked file");
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof (parsed as { location?: unknown }).location === "string" && isAbsolute((parsed as { location: string }).location)) {
        return realpathSync((parsed as { location: string }).location);
      }
      return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  /** Project and shared routes use the real gateway authorizer plus explicit Host ownership scope. */
  async openRequest(handle: OhMyGameLazyOwner, request: Request, upstreamPath: string, options: { ttlMs?: number; signal?: AbortSignal } = {}): Promise<OhMyGameLazyLease> {
    const owner = this.owner(handle);
    const url = new URL(upstreamPath, "http://ohmygame.invalid"), pathname = decodeURIComponent(url.pathname);
    if (!upstreamPath.startsWith("/") || upstreamPath.startsWith("//") || /[\\#\u0000-\u0020]/u.test(upstreamPath)) throw new Error("Invalid OhMyGame lazy request path");
    const method = request.method.toUpperCase();
    const rawPath = upstreamPath.split("?", 1)[0];
    const isLibrary = /^\/library\/assets(?:\/|$)/u.test(pathname);
    const isLibraryAggregate = pathname === "/library/assets" && method === "GET"
      || /^\/library\/assets\/[^/]+\/references$/u.test(pathname)
      || /^\/library\/assets\/[^/]+$/u.test(pathname) && method === "DELETE";
    const isLibraryDelete = /^\/library\/assets\/[^/]+$/u.test(pathname) && method === "DELETE";
    const isUsage = pathname === "/usage";
    const isPluginUsage = /^\/projects\/[^/]+\/plugin-data\/[^/]+\/[^/]+\/usage$/u.test(pathname);
    const isDiagnostics = pathname === "/diagnostics/export";
    const isExternalMcp = pathname === "/external-mcp";
    if (/^\/(?:library|diagnostics)(?:\/|$)/u.test(pathname) && !isLibrary && !isDiagnostics && pathname !== "/diagnostics") {
      throw new Error("Unsupported OhMyGame shared Library or diagnostics route");
    }
    const projectMatch = /^\/projects\/([^/]+)(?:\/|$)/u.exec(rawPath);
    const requestedProjectId = projectMatch ? decodeURIComponent(projectMatch[1]) : undefined;
    const concreteProjectId = requestedProjectId && !["activity", "folder-type", "import"].includes(requestedProjectId) ? requestedProjectId : undefined;
    if (concreteProjectId) this.ownProject(owner, concreteProjectId);
    const setupMatch = /^\/plugins\/setup-sessions\/([^/]+)(?:\/|$)/u.exec(rawPath);
    const setupList = pathname === "/plugins/setup-sessions" && method === "GET";
    const setupCreate = pathname === "/plugins/setup-sessions" && method === "POST";
    let setupIds: string[] = [];
    if (setupMatch) {
      const grant = this.ownSetup(owner, decodeURIComponent(setupMatch[1]));
      setupIds = [grant.id];
    } else if (setupList) setupIds = [...this.listSetups(handle)];
    else if (pathname.startsWith("/plugins/setup-sessions") && !setupCreate) {
      throw new Error("OhMyGame setup creation or adoption requires a Host reservation");
    }
    let body: Record<string, unknown> = {};
    if (method === "POST" && pathname === "/projects" && request.body) {
      const raw = await request.clone().text();
      if (raw.trim()) {
        const value: unknown = JSON.parse(raw);
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid OhMyGame project creation body");
        body = value as Record<string, unknown>;
      }
    }
    const ownedProjectIds = [...this.listProjects(handle)];
    let existingProjectId: string | undefined;
    if (method === "POST" && pathname === "/projects" && body.workspacePath !== undefined) {
      if (typeof body.workspacePath !== "string" || !isAbsolute(body.workspacePath)) {
        throw new Error("OhMyGame selected project workspace must be an absolute path");
      }
      if (this.catalog().pendingProjects?.some((entry) =>
        entry.ownerSessionId === owner.scope.ownerSessionId && samePath(entry.workspacePath, body.workspacePath as string))) {
        await this.recoverPendingProjects(handle, body.workspacePath);
      }
      const catalog = this.catalog();
      const matchedGrant = catalog.projects.find((entry) => samePath(entry.workspacePath, body.workspacePath as string));
      if (matchedGrant) {
        if (matchedGrant.ownerSessionId !== owner.scope.ownerSessionId
          || matchedGrant.profileId !== owner.scope.resourceSnapshot.profileId
          || matchedGrant.packageContentHash !== owner.scope.resourceSnapshot.packageContentHash) {
          throw new Error("OhMyGame selected workspace is already registered to another Host owner or package");
        }
        existingProjectId = matchedGrant.id;
      } else {
        const workspacePath = body.workspacePath;
        for (const diskId of this.runtimeProjectIdsOnDisk().ids) {
          if (catalog.projects.some((entry) => entry.id === diskId)) continue;
          let candidateWorkspace: string;
          try {
            const rawRecord = JSON.parse(readFileSync(join(this.dataDirectory, "projects", diskId, "project.json"), "utf8")) as Record<string, unknown>;
            candidateWorkspace = typeof rawRecord.workspacePath === "string" ? rawRecord.workspacePath : join(this.dataDirectory, "projects", diskId, "workspace");
          } catch {
            continue;
          }
          if (!samePath(candidateWorkspace, workspacePath)) continue;
          if (catalog.pendingProjects?.some((entry) => entry.id === diskId)) throw new OhMyGameLegacyWorkspaceConflict();
          // The hint carries a project ID only if this owner could claim it.
          // The explicit claim still verifies the current workspace and bindings.
          try { this.project(owner, diskId, workspacePath).ticket.assertCurrent(); }
          catch { throw new OhMyGameLegacyWorkspaceConflict(); }
          const bindings = await this.options.broker.listProjectConversationBindings(diskId);
          this.owner(handle);
          const claimable = !bindings.some((entry) => entry.ownerSessionId !== owner.scope.ownerSessionId
            || entry.deletion || entry.profileId !== owner.scope.resourceSnapshot.profileId
            || entry.packageContentHash !== owner.scope.resourceSnapshot.packageContentHash
            || !samePath(entry.workspacePath, workspacePath));
          throw new OhMyGameLegacyWorkspaceConflict(claimable ? diskId : undefined);
        }
      }
    }
    if (isDiagnostics && !this.areAllRuntimeProjectsOwnedBy(ownedProjectIds)) {
      throw new Error("OhMyGame shared diagnostics export requires exclusive ownership of all runtime projects");
    }
    const gatewayPath = setupList || setupCreate ? "/plugins" : upstreamPath;
    const gateway = await authorizeOhMyGameGatewayRequest({
      dataDirectory: this.dataDirectory,
      sourceRoot: this.sourceRoot,
      allowedRoots: () => this.roots(owner),
      request,
      upstreamPath: gatewayPath,
      scopedTargets: { projectIds: ownedProjectIds, setupIds },
    });
    this.owner(handle); gateway.assertCurrent();
    const list = method === "GET" && ["/projects", "/projects/activity", "/projects/activity/events"].includes(pathname);
    const toolJobCatalog = method === "GET" && pathname === "/tool-jobs"
      || method === "POST" && /^\/tool-jobs\/[^/]+\/cancel$/u.test(pathname);
    const ids = setupList
      ? [...new Set(setupIds.map((id) => this.ownSetup(owner, id).projectId))]
      : list || toolJobCatalog || isLibraryAggregate || isUsage || isDiagnostics || isExternalMcp
        ? ownedProjectIds
        : existingProjectId
          ? [...new Set([...gateway.projectIds, existingProjectId])]
          : [...gateway.projectIds];
    for (const id of ids) this.ownProject(owner, id);
    const summaryAssetRoute = Boolean(concreteProjectId && method === "GET" && (pathname === `/projects/${concreteProjectId}/cover` || pathname === `/projects/${concreteProjectId}/logo`));
    const hydrate = isLibraryAggregate || isUsage || isDiagnostics
      ? [...ids]
      : existingProjectId
        ? [existingProjectId]
        : concreteProjectId && !summaryAssetRoute
          ? [concreteProjectId]
          : (/^\/tools\/[^/]+\/jobs$/u.test(pathname) || /^\/tool-jobs\/[^/]+\/retry$/u.test(pathname)) && ids.length
            ? [...ids]
            : [];
    const allConversationsAuthorized = isUsage || isPluginUsage ? await this.areAllConversationsOwnedBy(owner, ids) : undefined;
    if ((isUsage || isPluginUsage) && !allConversationsAuthorized) {
      throw new Error("OhMyGame usage statistics contain conversations outside this Host owner");
    }
    const allProjectReferencesVerified = isLibraryDelete ? this.areAllRuntimeProjectsOwnedBy(ownedProjectIds) : undefined;
    if (isLibraryDelete && !allProjectReferencesVerified) {
      throw new Error("OhMyGame shared Library asset deletion requires ownership of all runtime project references");
    }
    const globalDiagnosticsAuthorized = isDiagnostics
      ? this.areAllRuntimeProjectsOwnedBy(ownedProjectIds) && await this.areAllConversationsOwnedBy(owner, ownedProjectIds)
      : undefined;
    if (isDiagnostics && !globalDiagnosticsAuthorized) {
      throw new Error("OhMyGame shared diagnostics export requires ownership of all runtime projects and conversations");
    }
    const mayCreateProject = method === "POST" && (
      pathname === "/projects"
      || pathname === "/projects/import"
      || setupCreate
      || Boolean(concreteProjectId && pathname === `/projects/${concreteProjectId}/duplicate`)
    );
    const plan: OhMyGameLazyRequestPlan = Object.freeze({
      hydrate: Object.freeze(hydrate),
      ...(isLibrary ? { sharedLibraryAuthorized: true } : {}),
      ...(isLibraryAggregate ? { includesAllVisibleProjects: true } : {}),
      ...(allProjectReferencesVerified !== undefined ? { allProjectReferencesVerified } : {}),
      ...(globalDiagnosticsAuthorized !== undefined ? { globalDiagnosticsAuthorized } : {}),
      ...(isExternalMcp ? { externalMcpAuthorized: true } : {}),
      ...(method === "POST" && pathname === "/projects" && body.workspacePath !== undefined ? { workspaceRegistrationChecked: true } : {}),
      ...(existingProjectId ? { existingProjectId } : {}),
      ...(allConversationsAuthorized !== undefined ? { allConversationsAuthorized } : {}),
      ...(mayCreateProject ? { mayCreateProject: true } : {}),
      ...(setupCreate ? { mayCreateSetup: true } : {}),
    });
    const holdTargets = !(list || toolJobCatalog || isExternalMcp || summaryAssetRoute);
    const renewWhileStreaming = method === "GET" && request.headers.get("accept") === "text/event-stream"
      && (pathname === "/projects/activity/events" || Boolean(concreteProjectId && pathname === `/projects/${concreteProjectId}/events`));
    return this.makeLease(owner, ids, setupIds, { ...options, gateway, holdTargets, renewWhileStreaming, request: { method, pathname, body }, plan });
  }

  async openBackground(handle: OhMyGameLazyOwner, job: OhMyGameLazyBackgroundJob, options: { ttlMs?: number; signal?: AbortSignal } = {}): Promise<OhMyGameLazyLease> {
    const owner = this.owner(handle);
    if (!job.jobId || !job.executionId || !Number.isSafeInteger(job.claimEpoch) || job.claimEpoch < 1 || job.ownerSessionId !== owner.scope.ownerSessionId
      || job.packageContentHash !== owner.scope.resourceSnapshot.packageContentHash || typeof job.piSessionId !== "string" || !job.piSessionId) throw new Error("Invalid OhMyGame background claim identity");
    this.ownProject(owner, job.projectId);
    const binding = await this.options.broker.findDurableOwner(job.projectId, job.conversationId);
    this.assertBinding(owner, binding, job.projectId, job.conversationId);
    if (binding!.piSessionId !== job.piSessionId) throw new Error("OhMyGame background claim Pi identity differs from its durable binding");
    const claim = await this.options.host.verifyBackgroundClaim(owner.scope, job);
    const currentBinding = await this.options.broker.findDurableOwner(job.projectId, job.conversationId);
    this.assertBinding(owner, currentBinding, job.projectId, job.conversationId);
    if (currentBinding!.piSessionId !== job.piSessionId) throw new Error("OhMyGame background claim Pi identity changed during Host authorization");
    this.owner(handle); claim.assertCurrent();
    const lease = await this.makeLease(owner, [job.projectId], [], { ...options, background: claim, outputDone: true });
    try { this.projectTarget(lease, job.projectId); return lease; }
    catch (error) { lease.revoke("background-target-invalid"); await lease.handlerFinished(); throw error; }
  }

  projectTarget(lease: OhMyGameLazyLease, id: string): OhMyGameLazyProjectTarget {
    const state = this.leases.get(lease);
    if (!state) throw new Error("Unknown OhMyGame lazy lease");
    this.assertLease(state);
    if (!state.ids.has(projectId(id))) throw new Error("OhMyGame project is outside this request scope");
    if (!state.heldIds.has(id)) throw new Error("OhMyGame summary or stream requires a scoped project operation");
    const grant = this.ownProject(state.owner, id), selected = this.project(state.owner, id, grant.workspacePath);
    state.projectTickets.set(id, selected.ticket);
    this.assertLease(state);
    return selected.target;
  }

  async setupTarget(lease: OhMyGameLazyLease, id: string): Promise<OhMyGameLazySetupTarget> {
    const state = this.leases.get(lease);
    if (!state) throw new Error("Unknown OhMyGame lazy lease");
    this.assertLease(state);
    if (!state.setups.has(setupId(id))) throw new Error("OhMyGame setup is outside this request scope");
    const grant = this.ownSetup(state.owner, id);
    if (!state.heldIds.has(grant.projectId)) throw new Error("OhMyGame setup requires its linked project lease");
    const selected = await this.setup(state.owner, id);
    this.assertLease(state); selected.gateway.assertCurrent();
    if (selected.target.projectId !== grant.projectId || !samePath(selected.target.workspacePath, grant.workspacePath)) throw new Error("OhMyGame setup changed after Host registration");
    return selected.target;
  }

  /** Short-lived per-target admission for summaries and SSE snapshots. */
  async beginProjectOperation(lease: OhMyGameLazyLease, id: string): Promise<OhMyGameLazyProjectOperation> {
    const state = this.leases.get(lease);
    if (!state) throw new Error("Unknown OhMyGame lazy lease");
    this.assertLease(state);
    if (!state.ids.has(projectId(id))) throw new Error("OhMyGame project is outside this request scope");
    let resolveDone!: () => void, rejectDone!: (error: unknown) => void, ending: Promise<void> | undefined;
    const entry = { settled: new Promise<void>((resolveOperation, rejectOperation) => { resolveDone = resolveOperation; rejectDone = rejectOperation; }) };
    void entry.settled.catch(() => {});
    state.operations.add(entry);
    let release: (() => Promise<void>) | undefined;
    try {
      release = await this.holdProjects([id]);
      this.assertLease(state);
      const grant = this.ownProject(state.owner, id), selected = this.project(state.owner, id, grant.workspacePath);
      if (state.heldIds.has(id)) state.projectTickets.set(id, selected.ticket);
      selected.ticket.assertCurrent();
      const finishRelease = release;
      return Object.freeze({ target: selected.target, signal: state.controller.signal,
        assertCurrent: () => {
          try {
            this.assertLease(state);
            if (this.options.broker.isProjectDeleting(id)) throw new Error("OhMyGame project entered deletion during scoped operation");
            const current = this.ownProject(state.owner, id);
            if (!samePath(current.workspacePath, selected.target.workspacePath)) throw new Error("OhMyGame project grant changed during scoped operation");
            selected.ticket.assertCurrent();
          } catch (error) { this.revokeLease(state, "authorization-changed"); throw error; }
        },
        finish: () => ending ??= finishRelease().then(() => { state.operations.delete(entry); resolveDone(); }, (error) => { rejectDone(error); throw error; }),
      });
    } catch (error) {
      try { await release?.(); state.operations.delete(entry); resolveDone(); }
      catch (cleanup) { rejectDone(cleanup); throw new AggregateError([error, cleanup], "OhMyGame project operation and admission cleanup failed"); }
      throw error;
    }
  }

  /**
   * One RPC object per admitted Host request. The transport must look it up by
   * its own unforgeable request identity, not by a Worker-provided owner ID.
   * Host acknowledges handler/output completion separately on the lease.
   */
  createWorkerRpc(lease: OhMyGameLazyLease): OhMyGameLazyWorkerRpc {
    const state = this.leases.get(lease);
    if (!state) throw new Error("Unknown OhMyGame lazy lease");
    this.assertLease(state);
    let closed = false;
    const operations = new Map<string, OhMyGameLazyProjectOperation>();
    const pending = new Set<Promise<unknown>>();
    const track = <T>(promise: Promise<T>): Promise<T> => {
      pending.add(promise);
      void promise.then(() => pending.delete(promise), () => pending.delete(promise));
      return promise;
    };
    const dispatch = async (message: OhMyGameLazyWorkerMessage): Promise<unknown> => {
      if (closed) throw new Error("OhMyGame lazy Worker RPC is closed");
      if (!message || typeof message !== "object" || message.version !== 1) throw new Error("Invalid OhMyGame lazy Worker RPC envelope");
      if (message.operation === "finish-project") {
        const operation = operations.get(message.operationId);
        if (!operation) throw new Error("Unknown or foreign OhMyGame project operation");
        await operation.finish(); operations.delete(message.operationId);
        return { finished: true };
      }
      if (message.operation === "assert-project") {
        const operation = operations.get(message.operationId);
        if (!operation) throw new Error("Unknown or foreign OhMyGame project operation");
        operation.assertCurrent();
        return { current: true };
      }
      this.assertLease(state);
      switch (message.operation) {
        case "assert": return {
          current: true,
          visibleProjects: [...state.ids],
          ownerGeneration: state.owner.handle.generation,
          deniedConversations: await this.foreignConversationKeys(state.owner, state.ids),
        };
        case "plan-request": return {
          plan: state.plan ?? { hydrate: [...state.heldIds] },
          visibleProjects: [...state.ids],
          setupIds: [...state.setups],
          ownerGeneration: state.owner.handle.generation,
          deniedConversations: await this.foreignConversationKeys(state.owner, state.ids),
        };
        case "list-projects": return { projectIds: [...state.ids] };
        case "list-setups": return { setupIds: [...state.setups] };
        case "setup-target": return { target: await this.setupTarget(lease, message.setupId) };
        case "begin-project": {
          if (operations.size + pending.size >= 128) throw new Error("Too many OhMyGame lazy project operations");
          return track((async () => {
            const operation = await this.beginProjectOperation(lease, message.projectId);
            if (closed) { await operation.finish(); throw new Error("OhMyGame lazy Worker RPC closed during admission"); }
            const operationId = randomUUID(); operations.set(operationId, operation);
            return { operationId, target: operation.target };
          })());
        }
        case "assert-create-location": {
          this.assertLease(state);
          const configured = this.configuredProjectLocation();
          if (!state.plan?.mayCreateProject || state.request?.pathname !== "/projects" || state.request.body?.workspacePath !== undefined
            || typeof message.location !== "string" || !configured || !samePath(configured, message.location)
            || !isPathWithinRoots(configured, this.roots(state.owner))) {
            throw new Error("OhMyGame default project location changed or is outside this Host workspace");
          }
          return { authorized: true };
        }
        case "reserve-created": case "approve-created": {
          if (!state.plan?.mayCreateProject) throw new Error("OhMyGame request was not authorized to create a project");
          const createdId = projectId(message.id);
          const expectedStorage = join(this.dataDirectory, "projects", createdId);
          if (typeof message.storagePath !== "string" || !samePath(message.storagePath, expectedStorage)) {
            throw new Error("Created project storage path does not match managed storage");
          }
          if (message.operation === "reserve-created") {
            return track(this.reserveWorkerCreatedProject(state, createdId, message.workspacePath));
          }
          return track(this.approveWorkerCreatedProject(lease, state, createdId, message.workspacePath));
        }
        case "approve-created-setup": {
          if (!state.plan?.mayCreateSetup) throw new Error("OhMyGame request was not authorized to create a plugin setup session");
          return track(this.approveWorkerCreatedSetup(state, setupId(message.id), projectId(message.projectId)));
        }
        case "assert-external-session": {
          if (typeof message.sessionId !== "string" || !message.sessionId || this.externalSessions.get(message.sessionId) !== state.owner) {
            throw new Error("OhMyGame external MCP session is unauthorized or belongs to another Host owner");
          }
          return { current: true };
        }
        case "bind-external-session": {
          if (typeof message.sessionId !== "string" || !message.sessionId) throw new Error("Invalid OhMyGame external MCP session ID");
          const prior = this.externalSessions.get(message.sessionId);
          if (prior && prior !== state.owner) throw new Error("OhMyGame external MCP session is already bound");
          this.externalSessions.set(message.sessionId, state.owner);
          return { bound: true };
        }
        case "release-external-session": {
          if (typeof message.sessionId !== "string" || !message.sessionId || this.externalSessions.get(message.sessionId) !== state.owner) {
            throw new Error("OhMyGame external MCP session is unauthorized or belongs to another Host owner");
          }
          this.externalSessions.delete(message.sessionId);
          return { released: true };
        }
        case "begin-external-job": {
          const targetProjectId = projectId(message.projectId);
          if (typeof message.jobId !== "string" || !PROJECT_ID.test(message.jobId) || typeof message.tool !== "string" || !message.tool) {
            throw new Error("Invalid OhMyGame external job claim");
          }
          if (message.sessionId && this.externalSessions.get(message.sessionId) !== state.owner) {
            throw new Error("OhMyGame external job session is not bound to this Host owner");
          }
          if (this.externalJobs.has(message.jobId)) throw new Error("Duplicate OhMyGame external job ID");
          this.ownProject(state.owner, targetProjectId);
          return track((async () => {
            const release = await this.holdProjects([targetProjectId]);
            try {
              this.assertLease(state);
              const grant = this.ownProject(state.owner, targetProjectId);
              this.project(state.owner, targetProjectId, grant.workspacePath).ticket.assertCurrent();
              let resolveSettled!: () => void;
              const settledPromise = new Promise<void>((res) => { resolveSettled = res; });
              this.externalJobs.set(message.jobId, {
                owner: state.owner,
                jobId: message.jobId,
                projectId: targetProjectId,
                tool: message.tool,
                sessionId: message.sessionId,
                release,
                settledPromise,
                resolveSettled,
                completed: false,
              });
              return {
                jobId: message.jobId,
                projectId: targetProjectId,
                ownerSessionId: state.owner.scope.ownerSessionId,
                ownerGeneration: state.owner.handle.generation,
              };
            } catch (error) {
              await release();
              throw error;
            }
          })());
        }
        case "finish-external-job": {
          const entry = this.externalJobs.get(message.jobId);
          if (!entry || entry.owner !== state.owner) throw new Error("Unknown or foreign OhMyGame external job");
          if (!entry.completed) {
            entry.completed = true;
            entry.receipt = message.receipt;
            try { await entry.release(); }
            finally { entry.resolveSettled(); }
          }
          return { finished: true };
        }
        case "assert-external-job": {
          const entry = typeof message.jobId === "string" ? this.externalJobs.get(message.jobId) : undefined;
          if (!entry || entry.owner !== state.owner) throw new Error("OhMyGame external job is unauthorized or belongs to another Host owner");
          if (message.sessionId && this.externalSessions.get(message.sessionId) !== state.owner) {
            throw new Error("OhMyGame external MCP session is unauthorized");
          }
          this.ownProject(state.owner, entry.projectId);
          return { current: true };
        }
        case "with-library-maintenance": {
          projectId(message.assetId);
          return { authorized: true };
        }
        default: throw new Error("Unsupported OhMyGame lazy Worker RPC operation");
      }
    };
    return Object.freeze({ dispatch,
      closeAfterVerifiedWorkerExit: async () => {
        if (closed) return;
        closed = true;
        lease.revoke("worker-exited");
        const errors: unknown[] = [];
        while (pending.size) {
          const results = await Promise.allSettled([...pending]);
          for (const result of results) if (result.status === "rejected") errors.push(result.reason);
        }
        const results = await Promise.allSettled([...operations.values()].map((operation) => operation.finish()));
        operations.clear();
        for (const result of results) if (result.status === "rejected") errors.push(result.reason);
        if (errors.length) throw new AggregateError(errors, "OhMyGame Worker RPC cleanup failed");
      },
    });
  }

  revokeOwner(handle: OhMyGameLazyOwner, reason: string): void {
    const owner = this.owners.get(handle);
    if (!owner || !owner.active) return;
    owner.active = false;
    for (const [sessionId, sessionOwner] of this.externalSessions) {
      if (sessionOwner === owner) this.externalSessions.delete(sessionId);
    }
    for (const lease of owner.leases) this.revokeLease(lease, reason);
  }

  /** The Host must await this before completing the matching broker owner drain. */
  async drainOwner(handle: OhMyGameLazyOwner, reason: string): Promise<void> {
    const owner = this.owners.get(handle);
    if (!owner) throw new Error("Unknown OhMyGame lazy owner");
    this.revokeOwner(handle, reason);
    const activeExternalJobs = [...this.externalJobs.values()].filter((job) => job.owner === owner && !job.completed);
    await Promise.all([
      ...[...owner.leases].map((lease) => lease.settlement),
      ...activeExternalJobs.map((job) => job.settledPromise),
    ]);
  }

  private assertCreationDestination(state: LeaseState, id: string, workspacePath: string): void {
    if (typeof workspacePath !== "string" || !isAbsolute(workspacePath)) {
      throw new Error("Created project workspace path is invalid");
    }
    const managedWorkspace = join(this.dataDirectory, "projects", id, "workspace");
    const setupDirectory = join(this.dataDirectory, "plugin-setup");
    const inSetupWorkspace = state.plan?.mayCreateSetup === true && (() => {
      const rel = relative(setupDirectory, workspacePath);
      const parts = rel.split(/[\\/]/u);
      return parts.length === 2 && SETUP_ID.test(parts[0]) && parts[1] === "workspace";
    })();
    const requestedWorkspace = typeof state.request?.body?.workspacePath === "string" ? state.request.body.workspacePath : undefined;
    const creationPath = state.request?.pathname;
    // Duplicate and ZIP import always create a managed workspace upstream.
    // The default project location only controls ordinary project creation.
    const configuredLocation = creationPath === "/projects" ? this.configuredProjectLocation() : undefined;
    const validDestination =
      (requestedWorkspace !== undefined && samePath(workspacePath, requestedWorkspace))
      || inSetupWorkspace
      || (requestedWorkspace === undefined && configuredLocation !== undefined && isPathWithinRoots(workspacePath, new Set([configuredLocation])))
      || (requestedWorkspace === undefined && configuredLocation === undefined && samePath(workspacePath, managedWorkspace));
    if (!validDestination) {
      throw new Error("Created project workspace does not match an authorized Host destination");
    }
  }

  private async reserveWorkerCreatedProject(state: LeaseState, id: string, workspacePath: string) {
    this.assertLease(state);
    this.assertCreationDestination(state, id, workspacePath);
    const owner = state.owner.scope;
    const reservation = { id, workspacePath, ownerSessionId: owner.ownerSessionId,
      profileId: owner.resourceSnapshot.profileId, packageContentHash: owner.resourceSnapshot.packageContentHash! };
    state.creating ??= new Set();
    state.creating.add(id);
    await this.mutateCatalog(async (catalog) => {
      this.assertLease(state);
      this.assertCreationDestination(state, id, workspacePath);
      const entries = [...catalog.projects, ...(catalog.pendingProjects ?? [])];
      if (entries.some((entry) => entry.id === id || samePath(entry.workspacePath, workspacePath))) {
        throw new Error("This workspace already has a Host project or an unfinished creation request");
      }
      (catalog.pendingProjects ??= []).push(reservation);
    });
    return { reserved: true };
  }

  async recoverPendingProjects(handle: OhMyGameLazyOwner, workspacePath?: string): Promise<void> {
    const owner = this.owner(handle);
    const pending = this.catalog().pendingProjects?.filter((entry) =>
      entry.ownerSessionId === owner.scope.ownerSessionId && entry.profileId === owner.scope.resourceSnapshot.profileId
      && entry.packageContentHash === owner.scope.resourceSnapshot.packageContentHash
      && (workspacePath === undefined || samePath(workspacePath, entry.workspacePath))) ?? [];
    for (const entry of pending) {
      if ([...owner.leases].some((lease) => lease.creating?.has(entry.id))) continue;
      let selected: ReturnType<OhMyGameLazyProjectAuthority["project"]>;
      try {
        lstatSync(join(this.dataDirectory, "projects", entry.id, "project.json"));
        selected = this.project(owner, entry.id, entry.workspacePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await this.mutateCatalog(async (catalog) => {
          this.owner(handle);
          catalog.pendingProjects = catalog.pendingProjects?.filter((item) => !isDeepStrictEqual(item, entry));
        });
        continue;
      }
      await this.options.broker.withProjectOwnershipMutation({ ...owner.scope, workspacePath: selected.target.workspacePath }, entry.id, "approve-created-project", async (arm) => {
        await this.mutateCatalog(async (catalog) => {
          this.owner(handle); selected.ticket.assertCurrent();
          if (!catalog.pendingProjects?.some((item) => isDeepStrictEqual(item, entry))) return;
          if (catalog.projects.some((item) => item.id === entry.id || samePath(item.workspacePath, entry.workspacePath))) throw new Error("Recovered project has a conflicting Host owner");
          const bindings = await this.options.broker.listProjectConversationBindings(entry.id);
          if (bindings.length) throw new Error("Unfinished project creation already has conversations");
          await arm(selected.ticket);
          catalog.pendingProjects = catalog.pendingProjects.filter((item) => item.id !== entry.id);
          catalog.projects.push({ ...entry, workspacePath: selected.target.workspacePath });
        });
      });
    }
  }

  private async approveWorkerCreatedProject(lease: OhMyGameLazyLease, state: LeaseState, id: string, claimedWorkspacePath: string): Promise<{ approved: true; target: OhMyGameLazyProjectTarget; visibleProjects: string[] }> {
    this.assertLease(state);
    const selected = this.project(state.owner, id, claimedWorkspacePath);
    this.assertCreationDestination(state, id, selected.target.workspacePath);
    await this.options.broker.withProjectOwnershipMutation({ ...state.owner.scope, workspacePath: selected.target.workspacePath }, id, "approve-created-project", async (arm) => {
      this.assertLease(state);
      const release = await this.holdProjects([id]);
      try {
        const bindings = await this.options.broker.listProjectConversationBindings(id);
        if (bindings.some((entry) => entry.ownerSessionId !== state.owner.scope.ownerSessionId)) {
          throw new Error("Created OhMyGame project has foreign durable conversations");
        }
        await this.mutateCatalog(async (catalog) => {
          this.assertLease(state); selected.ticket.assertCurrent();
          const prior = catalog.projects.find((entry) => entry.id === id);
          const reservation = catalog.pendingProjects?.find((entry) => entry.id === id || samePath(entry.workspacePath, selected.target.workspacePath));
          if (reservation && (reservation.id !== id || reservation.ownerSessionId !== state.owner.scope.ownerSessionId
            || reservation.profileId !== state.owner.scope.resourceSnapshot.profileId
            || reservation.packageContentHash !== state.owner.scope.resourceSnapshot.packageContentHash
            || !samePath(reservation.workspacePath, selected.target.workspacePath))) {
            throw new Error("Created project does not match its Host creation reservation");
          }
          if (catalog.projects.some((entry) => entry.id !== id && samePath(entry.workspacePath, selected.target.workspacePath))) {
            throw new Error("Created OhMyGame project workspace already has a Host owner");
          }
          if (prior && (prior.ownerSessionId !== state.owner.scope.ownerSessionId || !samePath(prior.workspacePath, selected.target.workspacePath)
            || prior.profileId !== state.owner.scope.resourceSnapshot.profileId || prior.packageContentHash !== state.owner.scope.resourceSnapshot.packageContentHash)) {
            throw new Error("Created OhMyGame project ID already belongs to another Host owner or package");
          }
          if (!prior) {
            await arm(selected.ticket);
            if (reservation) catalog.pendingProjects = catalog.pendingProjects?.filter((entry) => entry.id !== id);
            catalog.projects.push({
              id,
              ownerSessionId: state.owner.scope.ownerSessionId,
              workspacePath: selected.target.workspacePath,
              profileId: state.owner.scope.resourceSnapshot.profileId,
              packageContentHash: state.owner.scope.resourceSnapshot.packageContentHash!,
            });
          }
        });
        state.ids.add(id);
        state.heldIds.add(id);
        state.projectTickets.set(id, selected.ticket);
        state.releases.push(release);
        this.assertLease(state);
      } catch (error) {
        await release();
        throw error;
      }
    });
    return { approved: true, target: selected.target, visibleProjects: [...state.ids] };
  }

  private async approveWorkerCreatedSetup(state: LeaseState, id: string, linkedProjectId: string): Promise<{ approved: true; target: OhMyGameLazySetupTarget; setupIds: string[] }> {
    this.assertLease(state);
    const projectGrant = this.ownProject(state.owner, linkedProjectId);
    const selected = await this.setup(state.owner, id);
    if (selected.target.projectId !== linkedProjectId || !samePath(selected.target.workspacePath, projectGrant.workspacePath)) {
      throw new Error("Created plugin setup does not match its authorized project");
    }
    await this.options.broker.withProjectOwnershipMutation({ ...state.owner.scope, workspacePath: selected.target.workspacePath }, linkedProjectId, "approve-created-setup", async (arm) => {
      await this.mutateCatalog(async (catalog) => {
        this.assertLease(state); selected.gateway.assertCurrent();
        const prior = catalog.setups.find((entry) => entry.id === id);
        if (prior && (prior.ownerSessionId !== state.owner.scope.ownerSessionId || prior.projectId !== linkedProjectId
          || prior.profileId !== state.owner.scope.resourceSnapshot.profileId || prior.packageContentHash !== state.owner.scope.resourceSnapshot.packageContentHash)) {
          throw new Error("Created plugin setup ID belongs to another owner or package");
        }
        if (!prior) {
          await arm(selected.ticket);
          catalog.setups.push({
            id,
            projectId: linkedProjectId,
            ownerSessionId: state.owner.scope.ownerSessionId,
            workspacePath: selected.target.workspacePath,
            profileId: state.owner.scope.resourceSnapshot.profileId,
            packageContentHash: state.owner.scope.resourceSnapshot.packageContentHash!,
          });
        }
      });
    });
    state.setups.add(id);
    this.assertLease(state);
    return { approved: true, target: selected.target, setupIds: [...state.setups] };
  }

  hasPersistedProjectGrant(intent: { projectId: string; ownerSessionId: string; workspacePath: string; profileId: string; packageContentHash: string }): boolean {
    const found = this.catalog().projects.find((entry) => entry.id === intent.projectId);
    return Boolean(found
      && found.ownerSessionId === intent.ownerSessionId
      && samePath(found.workspacePath, intent.workspacePath)
      && found.profileId === intent.profileId
      && found.packageContentHash === intent.packageContentHash);
  }

  hasPersistedSetupGrantForProject(intent: { projectId: string; ownerSessionId: string; workspacePath: string; profileId: string; packageContentHash: string }): boolean {
    return this.catalog().setups.some((entry) =>
      entry.projectId === intent.projectId
      && entry.ownerSessionId === intent.ownerSessionId
      && samePath(entry.workspacePath, intent.workspacePath)
      && entry.profileId === intent.profileId
      && entry.packageContentHash === intent.packageContentHash);
  }

  async forgetDeletedProject(id: string): Promise<void> {
    if (!PROJECT_ID.test(id)) return;
    const current = this.catalog();
    if (!current.projects.some((entry) => entry.id === id) && !current.setups.some((entry) => entry.projectId === id)) return;
    await this.mutateCatalog(async (catalog) => {
      catalog.setups = catalog.setups.filter((entry) => entry.projectId !== id);
      catalog.projects = catalog.projects.filter((entry) => entry.id !== id);
    });
  }

  async forgetRemovedSetup(id: string): Promise<void> {
    if (!SETUP_ID.test(id)) return;
    try {
      lstatSync(join(this.dataDirectory, "plugin-setup", id, "state.json"));
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (!this.catalog().setups.some((entry) => entry.id === id)) return;
    await this.mutateCatalog(async (catalog) => {
      catalog.setups = catalog.setups.filter((entry) => entry.id !== id);
    });
  }

  /** Migrate same-owner project and setup grants across Host-authenticated package upgrades. */
  async migrateAuthorizedPredecessorGrants(handle: OhMyGameLazyOwner, predecessorHashes: readonly string[]): Promise<string[]> {
    const owner = this.owner(handle);
    const allowedPredecessors = new Set(predecessorHashes.filter((hash) => /^sha256:[0-9a-f]{64}$/u.test(hash)));
    if (!allowedPredecessors.size) return [];
    const targetHash = owner.scope.resourceSnapshot.packageContentHash!;
    const candidates = this.catalog().projects.filter((entry) =>
      entry.ownerSessionId === owner.scope.ownerSessionId
      && entry.profileId === owner.scope.resourceSnapshot.profileId
      && allowedPredecessors.has(entry.packageContentHash));
    const migrated: string[] = [];
    for (const candidate of candidates) {
      if (this.options.broker.isProjectDeleting(candidate.id)) continue;
      let selected: { target: OhMyGameLazyProjectTarget; ticket: OhMyGameProjectAuthorization };
      try { selected = this.project(owner, candidate.id, candidate.workspacePath); }
      catch { continue; }
      await this.options.broker.withProjectOwnershipMutation({ ...owner.scope, workspacePath: selected.target.workspacePath }, candidate.id, "migrate-package-project", async (arm) => {
        await this.options.broker.withProjectAdmission(candidate.id, async () => {
          const bindings = await this.options.broker.listProjectConversationBindings(candidate.id);
          // Project visibility must move with its authoritative transcripts.
          // A new package can adopt an empty project or one whose bindings
          // already use the new pin, but cannot re-label older conversations.
          if (bindings.some((binding) => binding.ownerSessionId !== owner.scope.ownerSessionId || binding.deletion
            || binding.profileId !== owner.scope.resourceSnapshot.profileId || binding.packageContentHash !== targetHash
            || !samePath(binding.workspacePath, selected.target.workspacePath))) return;
          await this.mutateCatalog(async (catalog) => {
            this.owner(handle); selected.ticket.assertCurrent();
            const entry = catalog.projects.find((p) => p.id === candidate.id);
            if (!entry || entry.ownerSessionId !== owner.scope.ownerSessionId || entry.profileId !== owner.scope.resourceSnapshot.profileId) return;
            if (!allowedPredecessors.has(entry.packageContentHash)) return;
            await arm(selected.ticket);
            entry.packageContentHash = targetHash;
            for (const setupEntry of catalog.setups) {
              if (setupEntry.projectId === candidate.id && setupEntry.ownerSessionId === owner.scope.ownerSessionId && allowedPredecessors.has(setupEntry.packageContentHash)) {
                setupEntry.packageContentHash = targetHash;
              }
            }
            migrated.push(candidate.id);
          });
        });
      });
    }
    return migrated;
  }

  /** Host-only UI endpoint; trustedProof must come from the Host approval registry. */
  async legacyProjectResponse(handle: OhMyGameLazyOwner, request: Request, trustedProof?: unknown): Promise<Response> {
    this.owner(handle);
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/legacy-projects") {
      const rawLimit = url.searchParams.get("limit"), after = url.searchParams.get("after") ?? undefined;
      if (url.searchParams.getAll("limit").length > 1 || url.searchParams.getAll("after").length > 1
        || [...url.searchParams.keys()].some((key) => key !== "limit" && key !== "after") || after !== undefined && !PROJECT_ID.test(after)
        || rawLimit !== null && !/^[0-9]{1,3}$/u.test(rawLimit)) throw new Error("Invalid OhMyGame legacy project page");
      const result = await this.discoverUnclaimed(handle, { ...(after ? { after } : {}), ...(rawLimit ? { limit: Number(rawLimit) } : {}) });
      return Response.json(result, { headers: { "cache-control": "no-store" } });
    }
    const match = /^\/legacy-projects\/([^/]+)\/claim$/u.exec(url.pathname);
    if (request.method === "POST" && match && !url.search) {
      const id = projectId(decodeURIComponent(match[1]));
      const target = await this.claimLegacyProject(handle, id, trustedProof);
      return Response.json({ projectId: target.id, workspacePath: target.workspacePath }, { status: 201, headers: { "cache-control": "no-store" } });
    }
    throw new Error("Unsupported OhMyGame Host legacy-project route");
  }

  /** Host chooses the new ID before dispatch; the Worker must use exactly this reservation. */
  reserveManagedProject(lease: OhMyGameLazyLease): Readonly<{ projectId: string }> {
    const state = this.leases.get(lease);
    if (!state) throw new Error("Unknown OhMyGame lazy lease");
    this.assertLease(state);
    if (state.request?.method !== "POST" || state.request.pathname !== "/projects" || state.request.body.workspacePath !== undefined) throw new Error("Only an authorized managed project create can reserve an ID");
    try { if (JSON.parse(readFileSync(join(this.dataDirectory, "project-location.json"), "utf8"))?.location) throw new Error("Configured external project locations require a Host destination reservation"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const id = randomUUID(), expectedWorkspace = join(this.dataDirectory, "projects", id, "workspace");
    const reservation = Object.freeze({ projectId: id });
    this.reservations.set(reservation, { lease: state, id, expectedWorkspace, completed: false });
    return reservation;
  }

  async approveCreatedProject(lease: OhMyGameLazyLease, reservation: Readonly<{ projectId: string }>): Promise<OhMyGameLazyProjectTarget> {
    const state = this.leases.get(lease), reserved = this.reservations.get(reservation);
    if (!state || !reserved || reserved.lease !== state || reserved.id !== reservation.projectId) throw new Error("Unknown or foreign OhMyGame project creation reservation");
    this.assertLease(state);
    return this.options.broker.withProjectOwnershipMutation({ ...state.owner.scope, workspacePath: reserved.expectedWorkspace }, reserved.id, "approve-created-project", async (arm) => {
      this.assertLease(state);
      if (reserved.completed) return this.projectTarget(lease, reserved.id);
      const selected = this.project(state.owner, reserved.id);
      if (!samePath(selected.target.workspacePath, realpathSync(reserved.expectedWorkspace))) throw new Error("Created project does not match its Host-reserved workspace");
      const release = await this.holdProjects([reserved.id]);
      try {
        const bindings = await this.options.broker.listProjectConversationBindings(reserved.id);
        if (bindings.length) throw new Error("Reserved OhMyGame project already has durable conversations");
        await this.mutateCatalog(async (catalog) => {
          this.assertLease(state); selected.ticket.assertCurrent();
          if (catalog.projects.some((entry) => entry.id === reserved.id || samePath(entry.workspacePath, selected.target.workspacePath))) throw new Error("Reserved OhMyGame project ID or workspace already has a Host owner");
          await arm(selected.ticket);
          catalog.projects.push({ id: reserved.id, ownerSessionId: state.owner.scope.ownerSessionId, workspacePath: selected.target.workspacePath,
            profileId: state.owner.scope.resourceSnapshot.profileId, packageContentHash: state.owner.scope.resourceSnapshot.packageContentHash! });
        });
        state.ids.add(reserved.id); state.heldIds.add(reserved.id); state.projectTickets.set(reserved.id, selected.ticket); state.releases.push(release); reserved.completed = true;
        this.assertLease(state);
        return selected.target;
      } catch (error) { await release(); throw error; }
    });
  }
}
