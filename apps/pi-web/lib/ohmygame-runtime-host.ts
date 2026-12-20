import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import lockfile from "proper-lockfile";
import { getAgentDir, SessionManager, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { recoverModePackBindingHistory } from "../../../packages/mode-pack-host/src/index.ts";
import type { ResourceSnapshot } from "../../../packages/harness-contracts/src/index.ts";
import { getAdditionalAllowedRoots } from "./allowed-roots";
import { getAllowedFileRoots } from "./file-access";
import { isExistingPathWithinRoots } from "./path-security";
import { activePortableModePackageManifestForSnapshot, lookupPortableModeIntegrityFile, portableModePackageDirectory, portableModeWorkerBootstrap } from "./portable-mode-pack-registry";
import type { PortableModePackage } from "../../../packages/mode-pack-host/src/index.ts";
import { assertHostUpgradeNotPending, getRpcSession, getLiveModePackSnapshot, startRpcSession, withModePackSessionMetadataTransition } from "./rpc-manager";
import { currentPortableRouteRuntimeId, currentPortableRouteSessionId, currentStartupRouteIdentity } from "./startup-route-admission";
import { invalidateSessionListCache, invalidateSessionManagerCache, invalidateSessionPathCache, openSessionManager, resolveSessionPath } from "./session-reader";
import { authorizeOhMyGameLegacyTranscript, authorizeOhMyGameProject, type OhMyGameProjectAuthorization } from "./ohmygame-project-authorization";
import { authorizeOhMyGameGatewayRequest, authorizeOhMyGameGatewayStartup } from "./ohmygame-gateway-authorization";
import { createHostOhMyGameSessionBroker } from "./ohmygame-session-broker-host";
import { OhMyGameHostConversationStore, type OhMyGameConversationProject } from "./ohmygame-session-broker-conversations";
import type { OhMyGameConversationBinding, OhMyGameProjectDeletion, OhMyGameProjectDeletionRecord, OhMyGameSessionScope } from "./ohmygame-session-broker";
import { getOhMyGameCapabilities, ohMyGamePermissionProjection, registerOhMyGameCapabilities, unregisterOhMyGameCapabilities } from "./ohmygame-capabilities";
import {
  executeOhMyGameHostCompletion,
  executeOhMyGameHostStream,
  proxyOhMyGameHostMedia,
  readOhMyGameModelCatalog,
  writeOhMyGameModelDefaults,
  type OhMyGameHostMediaFetchRequest,
  type OhMyGameHostTextExecutionRequest,
  type OhMyGameModelOwner,
} from "./ohmygame-model-catalog";
import { createOhMyGameExternalModuleVerifier } from "./ohmygame-external-module-authorization";
import { createOhMyGameFrontendHost, type OhMyGameFrontendFactory, type OhMyGameFrontendScope } from "./ohmygame-frontend-host";
import { releasePortableFrontendOwner } from "./portable-frontend-session-registry";
import { isApiRequestLoopback } from "./request-security";
import { assertStartupModeSelection } from "./startup-mode-admission";
import { recoverOhMyGameBackgroundInput, runOhMyGameBackgroundInput } from "./ohmygame-background-input";
import { createPortableModeExecutionView } from "./portable-mode-execution-view";
import { ohMyGameExecutionPackage } from "./ohmygame-runtime-compatibility";
import { tryClaimSessionInput, withSessionInputClaim } from "./session-input-admission";
import { assertLegacyScheduleAuthority, legacyScheduleImportDenied, respondOhMyGameLegacySchedules, type LegacyScheduleRouteOptions } from "./ohmygame-legacy-schedule-routes";
import { createOhMyGameDesktopController, type OhMyGameDesktopHelperHandle } from "./ohmygame-desktop-routes";
import { ModePackStore } from "./mode-pack-store";
import { importOhMyGameTranscript } from "./ohmygame-session-broker-import";
import { isPathWithinRoots } from "./path-security";
import {
  OhMyGameLazyProjectAuthority,
  OhMyGameLegacyWorkspaceConflict,
  type OhMyGameLazyBackgroundJob,
  type OhMyGameLazyLease,
  type OhMyGameLazyOwner,
  type OhMyGameLazyWorkerRpc,
} from "./ohmygame-lazy-project-authority";

interface GameBackgroundIdentity {
  ownerSessionId: string; projectId: string; conversationId: string;
  piSessionId?: string; packageContentHash?: string; authorizationRevision?: string;
}

interface GameLease {
  gateway(request: Request, path: string, options?: { queryIsOriginal?: boolean; authorizedProjectIds?: readonly string[] }): Promise<Response>;
  release(reason?: string): Promise<void>;
}
interface GameDaemon {
  acquire(options: { modeId: string; sessionId: string }): Promise<GameLease>;
  prepareBundledPluginStore?(options: { legacySources?: Array<Record<string, unknown>>; assertCurrent(): void }): Promise<{ changed: boolean; diagnostics?: unknown }>;
  desktopHelper?(): (OhMyGameDesktopHelperHandle & { releaseOwnerDesktop?(sessionId: string): Promise<void> }) | undefined;
  notifyLazyRevoke?(payload: { ownerKey?: string; projectId?: string; restoreProjectId?: string }): void;
  getBackgroundJob?(jobId: string): Record<string, unknown> | undefined;
  withProjectReferenceMutation?<T>(projectId: string, work: () => Promise<T>): Promise<T>;
  writeMaintenanceReceipt?(payload: Record<string, unknown>, options: { assertCurrent(): void }): Record<string, unknown>;
  getMaintenanceReceipt?(claimId: string): Record<string, unknown> | undefined;
  registerSessionBinding(options: { sessionId: string; projectId: string; conversationId: string }): () => Promise<void>;
  beginProjectDeletion(options: { projectId: string; reason?: string }): object;
  drainProject(options: { sessionId: string; projectId: string; receipt: object; reason?: string }): Promise<{ ownerSessionId: string; projectId: string; conversationIds: readonly string[] }>;
  deleteProject(receipt: object, options: { keep: boolean }): Promise<{ projectId: string; httpStatus: number; body: string; projectRecordAbsent: boolean }>;
  completeProjectDeletion(receipt: object): Promise<unknown>;
  restoreProjectAdmission?(receipt: object): Promise<unknown>;
  status(): { phase: string; fenced?: boolean; requests?: number; playtests?: unknown[]; admissions?: { requests: number; inFlight: number } };
  hasActiveWork?(): boolean;
  hasBackgroundWork(): boolean;
  createLegacyScheduleMigration?: LegacyScheduleRouteOptions["createMigration"];
  startBackgroundScheduler(): Promise<void>;
  stopBackgroundScheduler(options?: { reason?: string }): Promise<{ stopped: boolean; drainedBindings: Array<{ sessionId: string; projectId: string; conversationId: string }> }>;
  close(reason?: string): Promise<void>;
}
interface GameInvocationContext {
  ownerSessionId: string;
  admissionKind: "request" | "execution" | "finalization";
  activeSessionIds: string[];
  assertCurrent(): void;
}
function fencedGameRuntimeResponse(): Response {
  return Response.json({
    code: "OHMYGAME_RUNTIME_FENCED",
    error: "OhMyGame 工作进程异常退出。请保留当前对话草稿后重启 Pi Web。",
    blocked: true,
  }, { status: 503, headers: { "cache-control": "no-store" } });
}

interface DisabledProjectMaintenance {
  enabled: false;
  packageContentHash: string;
  missingProofs: readonly string[];
}
interface ProjectMaintenanceConfig {
  packageContentHash: string;
  assertWriterCoverage(input: { projectId: string; workerGeneration: string }): void;
  proveCompletedRun(input: {
    binding: { sessionId: string; projectId: string; conversationId: string };
    turnId: string;
    session: { hasPendingWork?: boolean; authoritativeHostSession?: { inner: { sessionManager: SessionManager } } } | undefined;
    context: GameInvocationContext;
  }): Promise<{ proofId: string; assertCurrent(): void }>;
  authorizeProject(request: {
    projectId: string;
    workerGeneration: string;
    packageContentHash: string;
    run: { ownerSessionId: string; conversationId: string; turnId: string };
    signal: AbortSignal;
  }): Promise<{
    projectId: string;
    inventoryRevision: string;
    inventory: Array<{ ownerSessionId: string; conversationId: string; piSessionId: string; authorizationRevision: string; state: "active" | "archived" }>;
    grants: Array<{ ownerSessionId: string; conversationId: string; piSessionId: string; authorizationRevision: string; assertCurrent(): void; readReferences(): Promise<string[]> }>;
    assertCurrent(): void;
    readProjectReferences(): Promise<string[]>;
    release(): Promise<void>;
  }>;
  writeReceipt(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  resolveStartupReceipt?(receipt: Record<string, unknown>): Promise<{
    claimId: string;
    projectId: string;
    sourceWorkerGeneration: string;
    quiescent: true;
    durable: true;
    receiptId: string;
    resolution: "restored" | "committed";
  }>;
}
type GameDaemonFactory = (options: {
  sourceRoot: string;
  dataDirectory: string;
  frontendRoot: string;
  authorizePlaytestBinding(binding: { sessionId: string; projectId: string; conversationId: string }): boolean;
  assertPlaytestProject(binding: { sessionId: string; projectId: string; conversationId: string }, project: { workspacePath: string }): void;
  authorizeDesktopProject?(ownerSessionId: string, projectId: string): Promise<boolean>;
  resolvePluginPlaytestProject?(workspacePath: string): Promise<{ sessionId: string; projectId: string }>;
  resolveExternalPlaytestBinding?(projectId: string, conversationId: string): { sessionId: string; projectId: string; conversationId: string } | undefined;
  workerEntrypoint?: URL;
  workerBootstrapData?: ReturnType<typeof portableModeWorkerBootstrap>["workerBootstrapData"];
  requireWorkerIntegrity?: boolean;
  preservePackageSymlinks?: boolean;
  startupTimeoutMs?: number;
  projectMaintenance?: ProjectMaintenanceConfig;
  projectMaintenanceDisabled?: DisabledProjectMaintenance;
  createSession(request: Record<string, unknown>): Promise<unknown>;
  modelExecution?: {
    streamSimple(
      permit: GameInvocationContext,
      message: OhMyGameHostTextExecutionRequest & { scope?: { projectId?: string; conversationId?: string } },
      signal: AbortSignal,
    ): Promise<AsyncIterable<unknown>>;
    completeSimple(
      permit: GameInvocationContext,
      message: OhMyGameHostTextExecutionRequest & { scope?: { projectId?: string; conversationId?: string } },
      signal: AbortSignal,
    ): Promise<unknown>;
    mediaFetch(
      permit: GameInvocationContext,
      message: OhMyGameHostMediaFetchRequest & { scope?: { projectId?: string; conversationId?: string } },
      signal: AbortSignal,
    ): Promise<unknown>;
  };
  lazyProjects?: {
    openRequest(input: { sessionId: string; request: Request; path: string; signal?: AbortSignal }): Promise<{ lease: OhMyGameLazyLease; rpc: OhMyGameLazyWorkerRpc }>;
    openBackground(job: OhMyGameLazyBackgroundJob): Promise<{ lease: OhMyGameLazyLease; rpc: OhMyGameLazyWorkerRpc; ownerGeneration: string }>;
    openTurnScope(input: { ownerSessionId: string; projectId: string }): Promise<{ lease: OhMyGameLazyLease; rpc: OhMyGameLazyWorkerRpc }>;
    openExternalJobScope(input: { ownerSessionId: string; projectId: string }): Promise<{ lease: OhMyGameLazyLease; rpc: OhMyGameLazyWorkerRpc }>;
  };
  authorizeBackgroundJob(job: GameBackgroundIdentity, options: { phase: string }): Promise<{
    ownerSessionId: string; projectId: string; conversationId: string; piSessionId: string;
    packageContentHash: string; authorizationRevision: string; assertCurrent(): void;
  }>;
  runBackgroundInput(options: Parameters<typeof runOhMyGameBackgroundInput>[0]): Promise<unknown>;
  recoverBackgroundInput(options: { binding: Parameters<typeof recoverOhMyGameBackgroundInput>[0]["binding"];
    job: Parameters<typeof recoverOhMyGameBackgroundInput>[0]["job"] }): ReturnType<typeof recoverOhMyGameBackgroundInput>;
  invokeSynchronous(method: string, args: unknown[], context: GameInvocationContext): Promise<unknown>;
}) => GameDaemon;
interface GameModelBinding extends OhMyGameModelOwner { ownerSessionId: string }
type GameModelAuthorityFactory = (options: {
  resolveBinding(request: { ownerSessionId?: string; projectId?: string; conversationId?: string }, context: { activeSessionIds: string[] }): Promise<GameModelBinding>;
  readCatalog(binding: GameModelBinding): ReturnType<typeof readOhMyGameModelCatalog>;
  setDefaults(binding: GameModelBinding, edit: { model: { provider: string; id: string }; reasoningLevel: unknown; expectedRevision: string }): Promise<unknown>;
}) => { invoke(request: unknown, context: { activeSessionIds: string[] }): Promise<unknown> };

interface OwnerLease {
  owner: NonNullable<ReturnType<typeof getRpcSession>>;
  snapshot: ResourceSnapshot;
  lease: GameLease;
  roots: Set<string>;
  lazyOwner?: OhMyGameLazyOwner;
  stopEvents: () => void;
  bindings: Map<string, () => Promise<void>>;
  closing?: Promise<void>;
  retryClose?: () => Promise<void>;
}
type FrontendOwner = Pick<OwnerLease, "owner" | "snapshot" | "stopEvents">;
interface RuntimeHost {
  sourceRoot: string;
  packageHash: string;
  gateway(request: Request, sessionId: string, upstreamPath?: string, frontendScope?: OhMyGameFrontendScope): Promise<Response>;
  frontendSession(request: Request, sessionId: string): Promise<Response>;
  legacySchedules(request: Request, sessionId: string, logicalUrl?: string): Promise<Response>;
  retireIfIdle(options?: { unattended?: boolean }): Promise<void>;
}
declare global { var __piOhMyGameRuntimeHosts: Map<string, RuntimeHost> | undefined; }

export async function retireIdleOhMyGameRuntimes({ unattended = false } = {}): Promise<void> {
  const runtimes = globalThis.__piOhMyGameRuntimeHosts;
  if (!runtimes) return;
  for (const [key, runtime] of [...runtimes]) {
    await runtime.retireIfIdle({ unattended });
    if (runtimes.get(key) === runtime) runtimes.delete(key);
  }
}

function createRuntimeHost(sourceRoot: string, archive: PortableModePackage, executionArchive: PortableModePackage, factory: GameDaemonFactory, createModelAuthority?: GameModelAuthorityFactory,
  requireWorkerIntegrity = false, createFrontend?: OhMyGameFrontendFactory): RuntimeHost {
  const packageHash = archive.packageContentHash;
  const dataDirectory = join(getAgentDir(), "ohmygame", "runtime-data");
  const owners = new Map<string, OwnerLease>();
  const ownerStarts = new Map<string, { owner: OwnerLease["owner"]; snapshot: ResourceSnapshot; ready: Promise<OwnerLease> }>();
  let ownerAcquisitions = Promise.resolve();
  const frontendOwners = new Map<string, FrontendOwner>();
  const tickets = new Map<string, { authorization: OhMyGameProjectAuthorization; roots: Set<string> }>();
  const desktop = createOhMyGameDesktopController();
  const executionPackageRoot = portableModePackageDirectory(executionArchive.packageContentHash);
  const frontendRoot = join(executionPackageRoot, "frontend");
  const externalModules = createOhMyGameExternalModuleVerifier(executionArchive.packageContentHash);
  const projectDeletions = new Map<string, { ownerSessionId: string; keepWorkspace: boolean; workspacePath: string; handle: OhMyGameProjectDeletion;
    receipt: object; result?: Awaited<ReturnType<GameDaemon["deleteProject"]>> }>();
  const pendingProjectDeletions = new Map<string, Promise<{ status: number; body: string }>>();
  const key = (owner: string, project: string) => JSON.stringify([owner, project]);
  let daemon: GameDaemon;
  let releaseDataLock: (() => Promise<void>) | undefined;
  let dataLockPromise: Promise<void> | undefined;
  let schedulerLease: GameLease | undefined;
  let schedulerStarting: Promise<void> | undefined;
  let schedulerStopping: Promise<void> | undefined;
  let retiring: Promise<void> | undefined;
  let lazyAuthority: OhMyGameLazyProjectAuthority | undefined;
  const legacyApprovals = new WeakMap<object, { ownerSessionId: string; projectId: string; workspacePath: string }>();
  const legacySetupApprovals = new WeakMap<object, { ownerSessionId: string; setupId: string; projectId: string; workspacePath: string }>();
  const useLazyProjects = (() => {
    try {
      return readFileSync(join(sourceRoot, "dist", "daemon", "app.js"), "utf8").includes("lazyProjectAuthority");
    } catch {
      return false;
    }
  })();
  const authorizedPredecessorHashes = () => new ModePackStore().getPackageLineage(archive.definition.modePackId);

  async function ensureRuntimeDataLock(): Promise<void> {
    if (releaseDataLock) return;
    if (dataLockPromise) return dataLockPromise;
    const locking = (async () => {
      mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
      const lockFile = join(dataDirectory, ".host-runtime.lock");
      writeFileSync(lockFile, "lock\n", { flag: "a" });
      try {
        releaseDataLock = await lockfile.lock(lockFile, {
          realpath: false,
          stale: 30_000,
          update: 10_000,
          retries: 0,
        });
      } catch (error) {
        throw new Error("OhMyGame runtime-data is locked by another running Host process", { cause: error });
      }
    })();
    dataLockPromise = locking;
    try { await locking; }
    finally { if (dataLockPromise === locking) dataLockPromise = undefined; }
  }

  const assertProjectWorkspace = (binding: OhMyGameConversationBinding) => {
    const ticket = tickets.get(key(binding.scope.ownerSessionId, binding.projectId));
    if (!ticket || ticket.authorization.workspacePath !== realpathSync(binding.scope.workspacePath)) throw new Error("OhMyGame project has no current Host workspace authorization");
    ticket.authorization.assertCurrent();
  };

  const broker = createHostOhMyGameSessionBroker({
    authorizeProjectWorkspace: assertProjectWorkspace,
    assertProjectOwnership(scope, targetProjectId) {
      if (lazyAuthority) lazyAuthority.assertProjectOwnership(scope, targetProjectId);
    },
    async reconcileProjectOwnershipIntent(intent) {
      if (["claim-legacy-project", "restore-durable-project", "approve-created-project", "migrate-package-project"].includes(intent.operation)) {
        if (!lazyAuthority) {
          return { outcome: "indeterminate", reason: "Lazy project authority is unavailable", action: "reopen OhMyGame with lazy project authority" };
        }
        if (!lazyAuthority.hasPersistedProjectGrant(intent)) {
          return { projectId: intent.projectId, mutationId: intent.mutationId, outcome: "rolled-back", evidence: "Host grant catalog has no persisted project grant for the interrupted mutation" };
        }
        if (!intent.error) {
          return { projectId: intent.projectId, mutationId: intent.mutationId, outcome: "committed", evidence: "Host grant catalog persisted the exact project grant" };
        }
        return { outcome: "indeterminate", reason: intent.error, action: "re-verify project ownership approval or inspect grant catalog" };
      }
      if (["claim-legacy-setup", "approve-created-setup"].includes(intent.operation)) {
        if (!lazyAuthority) {
          return { outcome: "indeterminate", reason: "Lazy project authority is unavailable", action: "reopen OhMyGame with lazy project authority" };
        }
        if (!lazyAuthority.hasPersistedSetupGrantForProject(intent)) {
          return { projectId: intent.projectId, mutationId: intent.mutationId, outcome: "rolled-back", evidence: "Host grant catalog has no persisted setup grant for the interrupted mutation" };
        }
        if (!intent.error) {
          return { projectId: intent.projectId, mutationId: intent.mutationId, outcome: "committed", evidence: "Host grant catalog persisted the exact setup grant" };
        }
        return { outcome: "indeterminate", reason: intent.error, action: "re-verify plugin setup approval or inspect grant catalog" };
      }
      const bindings = await broker.listProjectConversationBindings(intent.projectId);
      const matching = bindings.filter((b) =>
        b.ownerSessionId === intent.ownerSessionId
        && b.workspacePath === intent.workspacePath
        && b.profileId === intent.profileId
        && b.packageContentHash === intent.packageContentHash);
      if (intent.operation === "import-historical-conversation") {
        const receiptsDir = join(getAgentDir(), "ohmygame", "import-receipts");
        if (existsSync(receiptsDir)) {
          for (const name of readdirSync(receiptsDir).filter((item) => item.endsWith(".json"))) {
            try {
              const rec = JSON.parse(readFileSync(join(receiptsDir, name), "utf8")) as { ownerSessionId?: string; projectId?: string; complete?: boolean };
              if (rec.ownerSessionId === intent.ownerSessionId && rec.projectId === intent.projectId && rec.complete === false) {
                return { outcome: "indeterminate", reason: intent.error ?? "Historical transcript import was interrupted before completion", action: "re-run historical transcript import to finish recovery" };
              }
            } catch {}
          }
        }
      }
      if (!matching.length) {
        return { projectId: intent.projectId, mutationId: intent.mutationId, outcome: "rolled-back", evidence: "No durable conversation binding was persisted for the interrupted mutation" };
      }
      for (const record of matching) {
        const transcriptPath = await resolveSessionPath(record.piSessionId);
        if (!transcriptPath) {
          return { outcome: "indeterminate", reason: "Persisted conversation binding is missing its native Pi transcript", action: "inspect native sessions directory and conversation bindings" };
        }
      }
      if (!intent.error) {
        return { projectId: intent.projectId, mutationId: intent.mutationId, outcome: "committed", evidence: "Durable Host conversation binding and native Pi transcript are both present" };
      }
      return { outcome: "indeterminate", reason: intent.error, action: "inspect interrupted conversation mutation" };
    },
    withProjectReferenceMutation(projectId, work) {
      if (daemon?.withProjectReferenceMutation && daemon.status().phase === "running") {
        return daemon.withProjectReferenceMutation(projectId, work);
      }
      return work();
    },
    onConversationDisposed(sessionId, binding) {
      if (binding.capabilityDescriptor) unregisterOhMyGameCapabilities(sessionId, binding.capabilityDescriptor.id);
    },
    async prepareSession(sessionId, binding) {
      if (!binding.capabilityDescriptor || !binding.capabilityClient) throw new Error("OhMyGame conversation has no authenticated project capability context");
      const owner = owners.get(binding.scope.ownerSessionId);
      const ticket = tickets.get(key(binding.scope.ownerSessionId, binding.projectId));
      if (!owner || !ticket) throw new Error("OhMyGame capability preparation has no active Host lease");
      const assertCurrent = () => {
        if (owners.get(binding.scope.ownerSessionId) !== owner || owner.closing || !owner.owner.isAlive()
          || !isDeepStrictEqual(getLiveModePackSnapshot(binding.scope.ownerSessionId), binding.scope.resourceSnapshot)) {
          throw new Error("OhMyGame owner or mode selection changed during project work");
        }
        assertProjectWorkspace(binding);
      };
      assertCurrent();
      const existing = getRpcSession(sessionId);
      if (existing?.isRunning()) throw new Error("Wait for the OhMyGame conversation to finish before rebinding project capabilities");
      const previous = getOhMyGameCapabilities(sessionId, binding.scope.workspacePath, binding.scope.resourceSnapshot);
      const capabilities = await registerOhMyGameCapabilities({
        sessionId, workspacePath: binding.scope.workspacePath, dataDirectory, snapshot: binding.scope.resourceSnapshot,
        descriptor: binding.capabilityDescriptor, client: binding.capabilityClient,
        disabledToolNames: () => (getLiveModePackSnapshot(sessionId) ?? binding.scope.resourceSnapshot).resources
          .filter((resource) => resource.kind === "tool" && !resource.enabled).map((resource) => resource.id),
        allowedPluginRoots: () => [join(sourceRoot, "plugins"), join(dataDirectory, "plugin-store", "packages"), binding.scope.workspacePath,
          ...ticket.roots, ...getAdditionalAllowedRoots()].filter((root) => existsSync(root)),
        assertCurrent,
        assertExecution: () => broker.assertConversationExecution(binding),
        acquireFinalization: () => broker.acquireConversationFinalization(binding),
        assertFinalization: () => { broker.getBoundConversation(binding, "finalize"); },
      });
      if (existing && previous?.fingerprint !== capabilities.fingerprint) {
        await existing.shutdown({ strict: true, reason: "reload", assertIdle: () => {
          if (existing.isRunning()) throw new Error("OhMyGame conversation became busy before capability reload");
        } });
      }
    },
  });

  if (useLazyProjects) {
    mkdirSync(join(dataDirectory, "projects"), { recursive: true, mode: 0o700 });
    lazyAuthority = new OhMyGameLazyProjectAuthority({
      dataDirectory,
      sourceRoot,
      broker,
      host: {
        assertOwner(scope) {
          const live = getRpcSession(scope.ownerSessionId);
          if (!live?.isAlive() || realpathSync(live.cwd) !== realpathSync(scope.ownerWorkspacePath)
            || !isDeepStrictEqual(getLiveModePackSnapshot(scope.ownerSessionId), scope.resourceSnapshot) || retiring) {
            throw new Error("OhMyGame lazy owner is no longer active");
          }
        },
        allowedRoots(scope) {
          const state = owners.get(scope.ownerSessionId);
          return new Set([...(state?.roots ?? []), ...getAdditionalAllowedRoots(), scope.ownerWorkspacePath]);
        },
        async verifyLegacyClaim(scope, candidate, proof) {
          const expected = proof && typeof proof === "object" ? legacyApprovals.get(proof as object) : undefined;
          if (!expected || expected.ownerSessionId !== scope.ownerSessionId || expected.projectId !== candidate.projectId || expected.workspacePath !== candidate.workspacePath) {
            throw new Error("Host user approval is missing or mismatched");
          }
          return {
            assertCurrent() {
              const live = getRpcSession(scope.ownerSessionId);
              if (!live?.isAlive() || !legacyApprovals.has(proof as object) || retiring) {
                throw new Error("Host user approval was revoked");
              }
            },
          };
        },
        async verifyLegacySetupClaim(scope, candidate, proof) {
          const expected = proof && typeof proof === "object" ? legacySetupApprovals.get(proof as object) : undefined;
          if (!expected || expected.ownerSessionId !== scope.ownerSessionId || expected.setupId !== candidate.setupId || expected.projectId !== candidate.projectId || expected.workspacePath !== candidate.workspacePath) {
            throw new Error("Host setup approval is missing or mismatched");
          }
          return {
            assertCurrent() {
              const live = getRpcSession(scope.ownerSessionId);
              if (!live?.isAlive() || !legacySetupApprovals.has(proof as object) || retiring) {
                throw new Error("Host setup approval was revoked");
              }
            },
          };
        },
        async verifyBackgroundClaim(scope, job) {
          const stored = daemon.getBackgroundJob?.(job.jobId);
          if (!stored || stored.ownerSessionId !== scope.ownerSessionId || stored.executionId !== job.executionId || stored.claimEpoch !== job.claimEpoch
            || !["prepared", "dispatching"].includes(String(stored.state ?? ""))) {
            throw new Error("Host journal claim is unavailable");
          }
          return {
            assertCurrent() {
              const currentJob = daemon.getBackgroundJob?.(job.jobId);
              if (!currentJob || currentJob.ownerSessionId !== scope.ownerSessionId || currentJob.executionId !== job.executionId || currentJob.claimEpoch !== job.claimEpoch
                || !["prepared", "dispatching", "accepted"].includes(String(currentJob.state ?? "")) || retiring) {
                throw new Error("Host journal claim was revoked");
              }
            },
          };
        },
        logger: (event) => console.info("[ohmygame-lazy]", event),
      },
    });
  }

  function acquireGameLease(work: () => Promise<GameLease>): Promise<GameLease> {
    const acquisition = ownerAcquisitions.then(work);
    ownerAcquisitions = acquisition.then(() => {}, () => {});
    return acquisition;
  }

  async function ensureOwner(sessionId: string): Promise<OwnerLease> {
    if (retiring) throw new Error("OhMyGame runtime is retiring; retry after its workspace closes");
    if (schedulerStopping) await schedulerStopping;
    if (retiring) throw new Error("OhMyGame runtime is retiring; retry after its workspace closes");
    const live = getRpcSession(sessionId);
    const snapshot = getLiveModePackSnapshot(sessionId);
    if (!live?.isAlive() || !snapshot || snapshot.packageContentHash !== packageHash) throw new Error("OhMyGame mode session is no longer active");
    const pending = ownerStarts.get(sessionId);
    if (pending) {
      if (pending.owner !== live || !isDeepStrictEqual(pending.snapshot, snapshot)) {
        await pending.ready.catch(() => {}); // The superseded startup also waits for its cleanup.
        return ensureOwner(sessionId);
      }
      const state = await pending.ready;
      if (getRpcSession(sessionId) !== live || state.closing || !isDeepStrictEqual(getLiveModePackSnapshot(sessionId), snapshot)) {
        throw new Error("OhMyGame workspace owner changed during startup");
      }
      return state;
    }
    const previous = owners.get(sessionId);
    if (previous) {
      if (previous.retryClose) {
        await previous.retryClose();
        return ensureOwner(sessionId);
      }
      if (previous.owner !== live || !isDeepStrictEqual(previous.snapshot, snapshot)) {
        if (!previous.closing) broker.beginOwnerDrain(sessionId, "owner-snapshot-changed");
        if (!previous.closing) throw new Error("OhMyGame could not drain the previous workspace owner");
        await previous.closing;
        return ensureOwner(sessionId);
      }
      if (previous.closing) throw new Error("OhMyGame workspace owner is closing");
      return previous;
    }
    const assertOwnerCurrent = () => {
      if (getRpcSession(sessionId) !== live || !live.isAlive() || !isDeepStrictEqual(getLiveModePackSnapshot(sessionId), snapshot)) {
        throw new Error("OhMyGame mode session changed during workspace startup");
      }
    };
    const starting = (async () => {
      const roots = new Set(await getAllowedFileRoots());
      roots.add(live.cwd);
      // Plugin preparation and acquire share one daemon across Pi owners. The
      // queued session must revalidate its own snapshot before starting work.
      const lease = await acquireGameLease(async () => {
        executionView?.assertCurrent();
        assertOwnerCurrent();
        await ensureRuntimeDataLock();
        if (requireWorkerIntegrity && daemon.prepareBundledPluginStore) {
          const predecessors = new Set(authorizedPredecessorHashes());
          if (executionArchive !== archive) predecessors.add(packageHash);
          const legacySources = [...predecessors].map((pred) => ({ authorizedPredecessorPackageHash: pred }));
          const prepared = await daemon.prepareBundledPluginStore({ legacySources, assertCurrent() {
            executionView?.assertCurrent();
            assertOwnerCurrent();
          } });
          if (prepared.changed || (Array.isArray(prepared.diagnostics) && prepared.diagnostics.length)) console.info("[ohmygame] bundled plugin store prepared", prepared);
        } else if (requireWorkerIntegrity) {
          console.warn("[ohmygame] package predates stable bundled plugin storage; reinstall an updated package if its plugin paths are stale");
        }
        authorizeOhMyGameGatewayStartup({ dataDirectory, sourceRoot, lazyProjects: Boolean(lazyAuthority),
          allowedRoots: () => new Set([...roots, ...getAdditionalAllowedRoots()]) });
        assertOwnerCurrent();
        return daemon.acquire({ modeId: "ohmygame", sessionId });
      });
      try { assertOwnerCurrent(); }
      catch (error) {
        await lease.release("stale-owner");
        throw error;
      }
      let lazyOwner: OhMyGameLazyOwner | undefined;
      try {
        await broker.registerOwner({ ownerSessionId: sessionId, ownerWorkspacePath: live.cwd, workspacePath: live.cwd, resourceSnapshot: snapshot });
        if (lazyAuthority) {
          lazyOwner = lazyAuthority.registerOwner({ ownerSessionId: sessionId, ownerWorkspacePath: live.cwd, workspacePath: live.cwd, resourceSnapshot: snapshot });
        }
      } catch (error) {
        try {
          if (lazyOwner && lazyAuthority) await lazyAuthority.drainOwner(lazyOwner, "owner-registration-failed").catch(() => {});
          const failedDrain = broker.ownerDrainStatus(sessionId);
          if (failedDrain.phase === "active") {
            const dh = broker.beginOwnerDrain(sessionId, "owner-registration-failed");
            broker.completeOwnerDrain(dh);
          }
          await lease.release("owner-registration-failed");
        }
        catch (cleanupError) { throw new AggregateError([error, cleanupError], "OhMyGame owner registration and lease cleanup both failed"); }
        throw error;
      }
      const state: OwnerLease = { owner: live, snapshot, lease, roots, ...(lazyOwner ? { lazyOwner } : {}), bindings: new Map(), stopEvents: () => {} };
      owners.set(sessionId, state);
      const startDrain = (handle: ReturnType<typeof broker.beginOwnerDrain>) => {
        if (state.closing) return state.closing;
        if (state.lazyOwner && lazyAuthority) {
          daemon.notifyLazyRevoke?.({ ownerKey: `${sessionId}:${state.lazyOwner.generation}` });
          lazyAuthority.revokeOwner(state.lazyOwner, "owner-session-closed");
        }
        const closing = Promise.allSettled([
          releasePortableFrontendOwner(sessionId),
          desktop.releaseOwner(sessionId),
          daemon.desktopHelper?.()?.releaseOwnerDesktop?.(sessionId) ?? Promise.resolve(),
        ]).then((results) => {
          const failed = results.find((item) => item.status === "rejected");
          if (failed?.status === "rejected") throw failed.reason;
          return lease.release("owner-session-closed");
        }).then(async () => {
          if (state.lazyOwner && lazyAuthority) {
            await lazyAuthority.drainOwner(state.lazyOwner, "owner-session-closed");
          }
          broker.completeOwnerDrain(handle);
          state.stopEvents();
          if (owners.get(sessionId) === state) owners.delete(sessionId);
          for (const ticketKey of tickets.keys()) if (JSON.parse(ticketKey)[0] === sessionId) tickets.delete(ticketKey);
        }).catch((error) => {
          broker.failOwnerDrain(handle, error);
          state.retryClose = async () => {
            broker.retryOwnerDrain(handle);
            state.closing = undefined;
            await startDrain(handle);
          };
          console.error("[ohmygame] owner lease cleanup failed", { sessionId, error: error instanceof Error ? error.message : String(error) });
          throw error;
        });
        state.closing = closing;
        void closing.catch(() => {}); // The failure remains visible and retryable in the owner state.
        void closing.then(() => stopIdleScheduler()).catch((error) => {
          console.error("[ohmygame] idle background scheduler cleanup failed", { error: error instanceof Error ? error.message : String(error) });
        });
        return closing;
      };
      const stopDrain = broker.onOwnerDrain(sessionId, (handle) => { void startDrain(handle); });
      const stopOwner = live.onEvent((event) => {
        if (event.type === "session_shutdown" || event.type === "session_ended") broker.beginOwnerDrain(sessionId, "owner-session-closed");
      });
      state.stopEvents = () => { stopOwner(); stopDrain(); };
      try {
        assertOwnerCurrent();
        if (lazyAuthority && lazyOwner) {
          await lazyAuthority.recoverPendingProjects(lazyOwner);
          await lazyAuthority.migrateAuthorizedPredecessorGrants(lazyOwner, authorizedPredecessorHashes());
          const durableRecords = await broker.listOwnerBindings(sessionId);
          const grantedSet = new Set(lazyAuthority.listProjects(lazyOwner));
          for (const rec of durableRecords) {
            if (grantedSet.has(rec.projectId) || rec.deletion || rec.profileId !== snapshot.profileId || rec.packageContentHash !== packageHash) continue;
            try {
              await lazyAuthority.registerDurableProject(lazyOwner, rec.projectId, rec.conversationId);
              grantedSet.add(rec.projectId);
            } catch (error) {
              console.error("[ohmygame] durable project grant recovery failed", { sessionId, projectId: rec.projectId, error });
            }
          }
        }
        assertOwnerCurrent();
        if (state.closing) throw new Error("OhMyGame workspace owner closed during startup");
        return state;
      } catch (error) {
        try { await (state.closing ?? startDrain(broker.beginOwnerDrain(sessionId, "owner-startup-failed"))); }
        catch (cleanup) { throw new AggregateError([error, cleanup], "OhMyGame workspace startup and owner cleanup both failed"); }
        throw error;
      }
    })();
    const pendingStart = { owner: live, snapshot, ready: starting };
    ownerStarts.set(sessionId, pendingStart);
    try { return await starting; }
    finally { if (ownerStarts.get(sessionId) === pendingStart) ownerStarts.delete(sessionId); }
  }

  async function resolveScope(input: { ownerSessionId?: string; project: OhMyGameConversationProject; conversationId?: string; readOnlyAggregate?: boolean }): Promise<OhMyGameSessionScope> {
    const durable = input.conversationId ? await broker.findDurableOwner(input.project.id, input.conversationId) : null;
    const ownerId = input.ownerSessionId ?? durable?.ownerSessionId;
    if (!ownerId || (durable && durable.ownerSessionId !== ownerId)) throw new Error("OhMyGame conversation has no unique authorized owner");
    let owner = getRpcSession(ownerId);
    let snapshot = getLiveModePackSnapshot(ownerId);
    let ownerSessionFile: string | undefined;
    let ownerWorkspacePath = owner?.cwd;
    if ((!owner?.isAlive() || !snapshot) && input.readOnlyAggregate) {
      ownerSessionFile = await resolveSessionPath(ownerId) ?? undefined;
      if (!ownerSessionFile) throw new Error("OhMyGame cannot locate the dormant project owner's transcript");
      const manager = openSessionManager(ownerSessionFile);
      if (manager.getSessionId() !== ownerId) throw new Error("OhMyGame dormant owner transcript identity changed");
      snapshot = (recoverModePackBindingHistory(manager.getEntries(), ownerId).current ?? recoverModePackBindingHistory(manager.getEntries(), ownerId).inherited)?.snapshot ?? null;
      ownerWorkspacePath = manager.getCwd();
      owner = undefined;
    }
    if (!snapshot || snapshot.packageContentHash !== packageHash || !ownerWorkspacePath || (!input.readOnlyAggregate && !owner?.isAlive())) {
      throw new Error("OhMyGame owner is unavailable or uses another mode package");
    }
    const roots = new Set(await getAllowedFileRoots());
    roots.add(ownerWorkspacePath);
    const ticket = { roots, authorization: authorizeOhMyGameProject({ dataDirectory, projectId: input.project.id,
      claimedWorkspacePath: input.project.workspacePath, allowedRoots: () => new Set([...roots, ...getAdditionalAllowedRoots()]) }) };
    tickets.set(key(ownerId, input.project.id), ticket);
    const scope: OhMyGameSessionScope = { ownerSessionId: ownerId, ownerWorkspacePath, workspacePath: ticket.authorization.workspacePath,
      resourceSnapshot: snapshot, ...(ownerSessionFile ? { ownerSessionFile } : {}) };
    if (!input.readOnlyAggregate) {
      const state = await ensureOwner(ownerId);
      if (input.conversationId) {
        const bindingKey = JSON.stringify([input.project.id, input.conversationId]);
        if (!state.bindings.has(bindingKey)) state.bindings.set(bindingKey, daemon.registerSessionBinding({ sessionId: ownerId, projectId: input.project.id, conversationId: input.conversationId }));
      }
    }
    return scope;
  }

  /** A background job can resume only its own previously authorized owner and
   * conversation. Temporary absence is retryable, not proof of deletion. */
  async function authorizeBackgroundJob(job: GameBackgroundIdentity, { phase }: { phase: string }) {
    const record = await broker.findDurableOwner(job.projectId, job.conversationId);
    if (!record || !["created", "bound"].includes(record.phase) || record.archived || record.deletion || record.ownerSessionId !== job.ownerSessionId
      || record.packageContentHash !== packageHash || (job.piSessionId && job.piSessionId !== record.piSessionId)
      || (job.packageContentHash && job.packageContentHash !== packageHash)) {
      throw new Error(`OhMyGame background ${phase} has no matching available durable conversation identity`);
    }
    if (broker.isProjectDeleting(job.projectId)) throw new Error("OhMyGame background project is being deleted");
    let live = getRpcSession(job.ownerSessionId);
    if (!live?.isAlive()) {
      const file = await resolveSessionPath(job.ownerSessionId);
      if (!file) throw new Error("OhMyGame background owner transcript is temporarily unavailable");
      const manager = openSessionManager(file);
      const history = recoverModePackBindingHistory(manager.getEntries(), job.ownerSessionId);
      const snapshot = (history.current ?? history.inherited)?.snapshot;
      if (manager.getSessionId() !== job.ownerSessionId || !snapshot || snapshot.packageContentHash !== packageHash) {
        throw new Error("OhMyGame background owner transcript has a different package identity");
      }
      assertStartupModeSelection({ ...snapshot, moduleId: archive.moduleId });
      const resumed = await startRpcSession(job.ownerSessionId, file, undefined);
      if (resumed.realSessionId !== job.ownerSessionId) throw new Error("OhMyGame background owner changed identity during restoration");
      live = resumed.session;
    }
    const snapshot = getLiveModePackSnapshot(job.ownerSessionId);
    if (!live.isAlive() || !snapshot || snapshot.packageContentHash !== packageHash) throw new Error("OhMyGame background owner is not active in this package");
    assertStartupModeSelection({ ...snapshot, moduleId: archive.moduleId });
    const scope = await resolveScope({ ownerSessionId: job.ownerSessionId, conversationId: job.conversationId,
      project: { id: job.projectId, workspacePath: record.workspacePath } });
    const state = owners.get(job.ownerSessionId);
    const ticket = tickets.get(key(job.ownerSessionId, job.projectId));
    if (!state || !ticket || state.owner !== live || scope.workspacePath !== record.workspacePath) {
      throw new Error("OhMyGame background owner or project changed during authorization");
    }
    const authorizationRevision = `sha256:${createHash("sha256").update(JSON.stringify({
      ownerSessionId: job.ownerSessionId, projectId: job.projectId, conversationId: job.conversationId,
      piSessionId: record.piSessionId, ownerWorkspacePath: realpathSync(state.owner.cwd), workspacePath: scope.workspacePath,
      permissions: ohMyGamePermissionProjection(state.snapshot),
    })).digest("hex")}`;
    if (job.authorizationRevision && job.authorizationRevision !== authorizationRevision) {
      throw new Error("OhMyGame background permissions changed since this job was authorized");
    }
    const assertCurrent = () => {
      const currentTicket = tickets.get(key(job.ownerSessionId, job.projectId));
      if (owners.get(job.ownerSessionId) !== state || state.closing || getRpcSession(job.ownerSessionId) !== state.owner
        || !state.owner.isAlive() || !isDeepStrictEqual(getLiveModePackSnapshot(job.ownerSessionId), state.snapshot)
        || !currentTicket || currentTicket.authorization.workspacePath !== scope.workspacePath || broker.isProjectDeleting(job.projectId)) {
        throw new Error("OhMyGame background authorization changed");
      }
      ticket.authorization.assertCurrent();
      if (currentTicket !== ticket) currentTicket.authorization.assertCurrent();
    };
    assertCurrent();
    return { ownerSessionId: job.ownerSessionId, projectId: job.projectId, conversationId: job.conversationId,
      piSessionId: record.piSessionId, packageContentHash: packageHash, authorizationRevision, assertCurrent };
  }

  async function recoverBackgroundInput({ binding, job }: { binding: Parameters<typeof recoverOhMyGameBackgroundInput>[0]["binding"];
    job: Parameters<typeof recoverOhMyGameBackgroundInput>[0]["job"] }) {
    const record = await broker.findDurableOwner(binding.projectId, binding.conversationId);
    if (!record || record.ownerSessionId !== binding.sessionId || record.piSessionId !== job.piSessionId
      || record.packageContentHash !== packageHash || record.deletion || record.archived) {
      throw new Error("OhMyGame background recovery lost its durable conversation binding");
    }
    const file = await resolveSessionPath(record.piSessionId);
    if (!file) throw new Error("OhMyGame background recovery transcript is unavailable");
    return withModePackSessionMetadataTransition(record.piSessionId, async () => {
      const current = getRpcSession(record.piSessionId);
      const assertQuiescent = () => {
        if (getRpcSession(record.piSessionId) !== current || current?.isRunning()
          || (current && (!current.isAlive() || resolve(current.sessionFile) !== resolve(file)))) {
          throw new Error("OhMyGame background recovery requires the exact idle Host writer");
        }
      };
      assertQuiescent();
      const manager = SessionManager.open(file, undefined);
      const marker = manager.getEntries().filter((entry) => entry.type === "custom" && entry.customType === "pi-web-ohmygame-conversation-binding").at(-1);
      const expected = { ownerSessionId: record.ownerSessionId, projectId: record.projectId, conversationId: record.conversationId,
        workspacePath: record.workspacePath, profileId: record.profileId, packageContentHash: record.packageContentHash };
      if (manager.getSessionId() !== record.piSessionId || realpathSync(manager.getCwd()) !== record.workspacePath
        || marker?.type !== "custom" || !isDeepStrictEqual(marker.data, expected)) throw new Error("OhMyGame background recovery transcript identity changed");
      return recoverOhMyGameBackgroundInput({ binding, job, sessionFile: file, assertQuiescent });
    });
  }

  const conversations = new OhMyGameHostConversationStore({ broker, resolveScope,
    async authorizeLegacyTranscript({ ownerSessionId, projectId, sourcePath }) {
      const owner = await ensureOwner(ownerSessionId);
      const ticket = tickets.get(key(ownerSessionId, projectId));
      if (!ticket) throw new Error("OhMyGame historical import has no authorized project workspace");
      const legacy = authorizeOhMyGameLegacyTranscript({ dataDirectory, projectId, sourcePath,
        allowedRoots: () => new Set([...ticket.roots, ...getAdditionalAllowedRoots()]) });
      return { sourcePath: legacy.sourcePath, assertCurrent() {
        if (owners.get(ownerSessionId) !== owner || owner.closing || !owner.owner.isAlive()) throw new Error("OhMyGame historical import lost its Host session lease");
        ticket.authorization.assertCurrent();
        legacy.assertCurrent();
      } };
    },
    onTranscriptDeleted(sessionId, sessionPath) { invalidateSessionPathCache(sessionId); invalidateSessionManagerCache(sessionPath); invalidateSessionListCache(); },
  });
  async function resolveModelBinding(
    requested: { ownerSessionId?: string; projectId?: string; conversationId?: string },
    context: { activeSessionIds: string[]; assertCurrent?: () => void },
  ): Promise<GameModelBinding> {
    if (requested.conversationId && !requested.projectId) throw new Error("OhMyGame model conversation requires its project identity");
    const durable = requested.projectId && requested.conversationId
      ? await broker.findDurableOwner(requested.projectId, requested.conversationId) : null;
    if (requested.conversationId && !durable) throw new Error("OhMyGame model conversation has no durable Host owner");
    const ownerSessionId = requested.ownerSessionId ?? durable?.ownerSessionId;
    if (!ownerSessionId || !context.activeSessionIds.includes(ownerSessionId)
      || (durable && durable.ownerSessionId !== ownerSessionId)) throw new Error("OhMyGame model lookup has no matching active Host owner");
    const state = await ensureOwner(ownerSessionId);
    const roots = new Set(await getAllowedFileRoots()); roots.add(state.owner.cwd);
    const authorization = requested.projectId ? await authorizeOhMyGameGatewayRequest({
      request: new Request("http://ohmygame.invalid/"), upstreamPath: `/projects/${encodeURIComponent(requested.projectId)}`,
      dataDirectory, sourceRoot, allowedRoots: () => new Set([...roots, ...getAdditionalAllowedRoots()]),
    }) : undefined;
    const projectWorkspace = requested.projectId && authorization?.projectWorkspaces.get(requested.projectId);
    if (requested.projectId && !projectWorkspace) throw new Error("OhMyGame model project has no Host workspace authorization");
    if (durable && durable.workspacePath !== projectWorkspace) throw new Error("OhMyGame model conversation workspace changed");
    const runtime = state.owner.inner.modelRuntime as unknown as ModelRuntime;
    if (!runtime || typeof runtime.getAvailable !== "function" || typeof runtime.getProviders !== "function" || typeof runtime.getError !== "function") {
      throw new Error("OhMyGame owner has no complete Host model registry");
    }
    const binding: GameModelBinding = {
      ownerSessionId, cwd: state.owner.cwd, runtime,
      assertCurrent() {
        context.assertCurrent?.();
        if (owners.get(ownerSessionId) !== state || state.closing || getRpcSession(ownerSessionId) !== state.owner
          || !state.owner.isAlive() || !isDeepStrictEqual(getLiveModePackSnapshot(ownerSessionId), state.snapshot)) {
          throw new Error("OhMyGame model owner or mode selection changed");
        }
        authorization?.assertCurrent();
      },
    };
    binding.assertCurrent();
    return binding;
  }

  const models = createModelAuthority?.({
    resolveBinding: resolveModelBinding,
    readCatalog: readOhMyGameModelCatalog,
    setDefaults: (binding, edit) => writeOhMyGameModelDefaults(binding, edit.expectedRevision, edit),
  });
  const modelExecution: Parameters<GameDaemonFactory>[0]["modelExecution"] = {
    async streamSimple(permit, message, signal) {
      const binding = await resolveModelBinding({ ownerSessionId: permit.ownerSessionId, ...message.scope }, permit);
      return executeOhMyGameHostStream(binding, message, signal);
    },
    async completeSimple(permit, message, signal) {
      const binding = await resolveModelBinding({ ownerSessionId: permit.ownerSessionId, ...message.scope }, permit);
      return executeOhMyGameHostCompletion(binding, message, signal);
    },
    async mediaFetch(permit, message, signal) {
      const binding = await resolveModelBinding({ ownerSessionId: permit.ownerSessionId, ...message.scope }, permit);
      return proxyOhMyGameHostMedia(binding, message, signal);
    },
  };
  async function authorizeOwnerProject(ownerSessionId: string, projectId: string): Promise<{ workspacePath: string }> {
    const state = owners.get(ownerSessionId);
    if (retiring || !state || state.closing || getRpcSession(ownerSessionId) !== state.owner || !state.owner.isAlive()
      || !isDeepStrictEqual(getLiveModePackSnapshot(ownerSessionId), state.snapshot) || broker.isProjectDeleting(projectId)) {
      throw new Error("OhMyGame project owner is unavailable or changing");
    }
    const roots = new Set(await getAllowedFileRoots());
    roots.add(state.owner.cwd);
    const authorization = await authorizeOhMyGameGatewayRequest({
      request: new Request("http://ohmygame.invalid/"),
      upstreamPath: `/projects/${encodeURIComponent(projectId)}`,
      dataDirectory,
      sourceRoot,
      allowedRoots: () => new Set([...roots, ...getAdditionalAllowedRoots()]),
    });
    const claimedWorkspacePath = authorization.projectWorkspaces.get(projectId);
    if (!claimedWorkspacePath) throw new Error("OhMyGame project has no Host workspace authorization");
    if (retiring || state.closing || owners.get(ownerSessionId) !== state || getRpcSession(ownerSessionId) !== state.owner
      || !state.owner.isAlive() || !isDeepStrictEqual(getLiveModePackSnapshot(ownerSessionId), state.snapshot) || broker.isProjectDeleting(projectId)) {
      throw new Error("OhMyGame project owner changed during authorization");
    }
    if (lazyAuthority) {
      if (!state.lazyOwner || !lazyAuthority.hasPersistedProjectGrant({ ownerSessionId, projectId, workspacePath: claimedWorkspacePath,
        profileId: state.snapshot.profileId, packageContentHash: packageHash })) throw new Error("OhMyGame project is outside this Host session");
    }
    authorization.assertCurrent();
    const ticket = {
      roots,
      authorization: authorizeOhMyGameProject({
        dataDirectory,
        projectId,
        claimedWorkspacePath,
        allowedRoots: () => new Set([...roots, ...getAdditionalAllowedRoots()]),
      }),
    };
    tickets.set(key(ownerSessionId, projectId), ticket);
    return { workspacePath: ticket.authorization.workspacePath };
  }

  const playtestTicket = (binding: { sessionId: string; projectId: string; conversationId: string }) => {
    const state = owners.get(binding.sessionId);
    const ticket = tickets.get(key(binding.sessionId, binding.projectId));
    if (!state || !ticket) throw new Error("OhMyGame game use has no authenticated project owner");
    if (!state.closing && (getRpcSession(binding.sessionId) !== state.owner || !state.owner.isAlive()
      || !isDeepStrictEqual(getLiveModePackSnapshot(binding.sessionId), state.snapshot))) {
      throw new Error("OhMyGame game-use owner changed before the conversation drained");
    }
    ticket.authorization.assertCurrent();
    return ticket;
  };
  const runtimeEntry = executionArchive.runtimeAssets?.find((item) => item.kind === "harness" && item.id === "ohmygame")?.entry;
  if (!runtimeEntry) throw new Error("OhMyGame has no declared runtime entry");
  const runtimeDirectory = posix.dirname(runtimeEntry);
  const executionView = requireWorkerIntegrity ? createPortableModeExecutionView(executionArchive.packageContentHash) : undefined;
  const relativeSource = executionView && relative(executionView.physicalPackageRoot, sourceRoot);
  if (executionView && (!relativeSource || isAbsolute(relativeSource) || relativeSource === ".." || relativeSource.startsWith(`..${sep}`))) {
    executionView.close();
    throw new Error("OhMyGame source is outside the verified execution package");
  }
  const executionSourceRoot = executionView ? join(executionView.packageRoot, relativeSource!) : sourceRoot;
  try {
    const bootstrap = requireWorkerIntegrity ? portableModeWorkerBootstrap(executionArchive,
      `${runtimeDirectory}/runtime/worker-integrity-preload.mjs`, `${runtimeDirectory}/runtime/daemon-worker.mjs`, executionView) : undefined;
    daemon = factory({ sourceRoot: executionSourceRoot, dataDirectory, frontendRoot,
    requireWorkerIntegrity, preservePackageSymlinks: executionView?.preserveSymlinks, ...bootstrap,
    // The verified Worker imports its dependencies from disk. Cold imports on
    // Windows can compete with Next's first compilation and exceed 30 seconds.
    startupTimeoutMs: 60_000,
    projectMaintenance: {
      packageContentHash: executionArchive.packageContentHash,
      assertWriterCoverage({ projectId }) {
        executionView?.assertCurrent();
        if (retiring || broker.isProjectDeleting(projectId)) {
          throw new Error("OhMyGame project maintenance writer coverage is unavailable during retirement or project deletion");
        }
      },
      async proveCompletedRun({ binding, session, context }) {
        context.assertCurrent();
        const durable = await broker.findDurableOwner(binding.projectId, binding.conversationId);
        if (!durable || durable.ownerSessionId !== binding.sessionId || durable.packageContentHash !== packageHash || durable.deletion || broker.isProjectDeleting(binding.projectId)) {
          throw new Error("Completed run has no matching active durable Host conversation binding");
        }
        if (session?.hasPendingWork || getRpcSession(durable.piSessionId)?.isRunning()) {
          throw new Error("Completed run conversation still has pending Host work");
        }
        const allBindings = await broker.listProjectConversationBindings(binding.projectId);
        for (const record of allBindings) {
          if (record.deletion || getRpcSession(record.piSessionId)?.isRunning()) {
            throw new Error("Project has another running or deleting conversation");
          }
        }
        const scope = await resolveScope({ ownerSessionId: durable.ownerSessionId, project: { id: binding.projectId, workspacePath: durable.workspacePath }, conversationId: binding.conversationId, readOnlyAggregate: true });
        const manager = session?.authoritativeHostSession?.inner.sessionManager ?? await broker.readConversation({ scope, projectId: binding.projectId, conversationId: binding.conversationId });
        const branch = manager.getBranch();
        const lastCheckpointIdx = branch.findLastIndex((entry) => entry.type === "custom" && entry.customType === "ohmygame-checkpoint");
        if (lastCheckpointIdx >= 0) {
          const cpEntry = branch[lastCheckpointIdx];
          const checkpoint = cpEntry?.type === "custom" ? cpEntry.data as { version?: unknown; commit?: unknown } | undefined : undefined;
          const cpId = checkpoint?.version === 1 && typeof checkpoint.commit === "string" && /^[0-9a-f]{40}$/u.test(checkpoint.commit)
            ? cpEntry?.id : undefined;
          const matchingEnd = typeof cpId === "string" && branch.slice(lastCheckpointIdx + 1).some((entry) =>
            entry.type === "custom" && entry.customType === "ohmygame-turn-end"
            && entry.data && typeof entry.data === "object"
            && (entry.data as { version?: unknown }).version === 1
            && (entry.data as { checkpoint?: unknown }).checkpoint === cpId
            && typeof (entry.data as { commit?: unknown }).commit === "string"
            && /^[0-9a-f]{40}$/u.test((entry.data as { commit: string }).commit),
          );
          if (!matchingEnd) throw new Error("Latest conversation checkpoint lacks its durable turn-end commit receipt");
        } else {
          const hasCompletedTurn = branch.some((entry) =>
            (entry.type === "custom" && entry.customType === "ohmygame-plan")
            || (entry.type === "message" && entry.message.role === "assistant"),
          );
          if (!hasCompletedTurn) throw new Error("Conversation transcript has no completed turn evidence");
        }
        return {
          proofId: randomUUID(),
          assertCurrent() {
            context.assertCurrent();
            if (retiring || broker.isProjectDeleting(binding.projectId) || getRpcSession(durable.piSessionId)?.isRunning()) {
              throw new Error("Completed-run proof was invalidated by concurrent project activity");
            }
          },
        };
      },
      async authorizeProject(request) {
        request.signal.throwIfAborted();
        const brokerLease = await broker.acquireProjectMaintenanceLease(request.projectId);
        try {
          const records = (await broker.listProjectConversationBindings(request.projectId)).sort((a, b) => {
            const left = JSON.stringify([a.ownerSessionId, a.conversationId, a.piSessionId]);
            const right = JSON.stringify([b.ownerSessionId, b.conversationId, b.piSessionId]);
            return left < right ? -1 : left > right ? 1 : 0;
          });
          if (!records.length) throw new Error("Project has no durable Host conversation bindings");
          if (records.some((r) => r.deletion || r.packageContentHash !== packageHash)) {
            throw new Error("Project has pending conversation deletions or cross-package bindings");
          }
          const roots = new Set(await getAllowedFileRoots());
          for (const state of owners.values()) roots.add(state.owner.cwd);
          const projectAuth = authorizeOhMyGameProject({
            dataDirectory,
            projectId: request.projectId,
            claimedWorkspacePath: records[0].workspacePath,
            allowedRoots: () => new Set([...roots, ...getAdditionalAllowedRoots()]),
          });
          const inventory: Array<{ ownerSessionId: string; conversationId: string; piSessionId: string; authorizationRevision: string; state: "active" | "archived" }> = [];
          const grants: Array<{ ownerSessionId: string; conversationId: string; piSessionId: string; authorizationRevision: string; assertCurrent(): void; readReferences(): Promise<string[]> }> = [];
          for (const record of records) {
            if (record.workspacePath !== projectAuth.workspacePath) throw new Error("Project bindings disagree on workspace path");
            if (getRpcSession(record.piSessionId)?.isRunning()) throw new Error("Project conversation is actively running");
            const ownerScope = await resolveScope({
              ownerSessionId: record.ownerSessionId,
              project: { id: request.projectId, workspacePath: record.workspacePath },
              conversationId: record.conversationId,
              readOnlyAggregate: true,
            });
            const verifiedManager = await broker.readConversation({ scope: ownerScope, projectId: request.projectId, conversationId: record.conversationId });
            if (verifiedManager.getSessionId() !== record.piSessionId) throw new Error("Project transcript identity mismatch");
            const authorizationRevision = `sha256:${createHash("sha256").update(JSON.stringify([
              record.ownerSessionId, record.projectId, record.conversationId, record.piSessionId,
              record.workspacePath, record.profileId, record.packageContentHash, Boolean(record.archived),
            ])).digest("hex")}`;
            inventory.push({
              ownerSessionId: record.ownerSessionId,
              conversationId: record.conversationId,
              piSessionId: record.piSessionId,
              authorizationRevision,
              state: record.archived ? "archived" : "active",
            });
            grants.push({
              ownerSessionId: record.ownerSessionId,
              conversationId: record.conversationId,
              piSessionId: record.piSessionId,
              authorizationRevision,
              assertCurrent() {
                request.signal.throwIfAborted();
                brokerLease.assertHeld();
                projectAuth.assertCurrent();
                if (retiring || broker.isProjectDeleting(request.projectId) || getRpcSession(record.piSessionId)?.isRunning()) {
                  throw new Error("Project maintenance grant was revoked");
                }
              },
              async readReferences() {
                const mgr = await broker.readConversation({ scope: ownerScope, projectId: request.projectId, conversationId: record.conversationId });
                const found = new Set<string>();
                const collect = (val: unknown) => {
                  if (typeof val === "string" && /^[0-9a-f]{40}$/u.test(val)) found.add(val);
                  else if (val && typeof val === "object") for (const item of Object.values(val)) collect(item);
                };
                for (const entry of mgr.getEntries()) {
                  if (entry.type === "custom" && entry.customType.startsWith("ohmygame-")) collect(entry.data);
                }
                return [...found];
              },
            });
          }
          const inventoryRevision = `sha256:${createHash("sha256").update(JSON.stringify(inventory)).digest("hex")}`;
          return {
            projectId: request.projectId,
            inventoryRevision,
            inventory,
            grants,
            assertCurrent() {
              request.signal.throwIfAborted();
              brokerLease.assertHeld();
              projectAuth.assertCurrent();
              if (retiring || broker.isProjectDeleting(request.projectId)) throw new Error("Project maintenance authorization changed");
            },
            async readProjectReferences() {
              const found = new Set<string>();
              const collect = (val: unknown) => {
                if (typeof val === "string" && /^[0-9a-f]{40}$/u.test(val)) found.add(val);
                else if (val && typeof val === "object") for (const item of Object.values(val)) collect(item);
              };
              const pluginWritesFile = join(dataDirectory, "projects", request.projectId, "plugin-writes.json");
              try {
                const statInfo = lstatSync(pluginWritesFile);
                if (statInfo.isFile() && !statInfo.isSymbolicLink()) {
                  collect(JSON.parse(readFileSync(pluginWritesFile, "utf8")));
                }
              } catch (err) {
                if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
              }
              return [...found];
            },
            async release() {
              brokerLease.release();
            },
          };
        } catch (error) {
          brokerLease.release();
          throw error;
        }
      },
      async writeReceipt(payload) {
        if (!daemon.writeMaintenanceReceipt) throw new Error("Daemon maintenance receipt writer is unavailable");
        return daemon.writeMaintenanceReceipt(payload, {
          assertCurrent() {
            executionView?.assertCurrent();
          },
        });
      },
      async resolveStartupReceipt(receipt) {
        const claimId = String(receipt.claimId ?? "");
        const projectId = String(receipt.projectId ?? "");
        const sourceWorkerGeneration = String(receipt.workerGeneration ?? "");
        const sequence = Number(receipt.sequence ?? 0);
        if (!daemon.writeMaintenanceReceipt || !releaseDataLock) {
          throw new Error("Startup maintenance recovery requires exclusive Host runtime-data lock and receipt writer");
        }
        const resolvedPayload = {
          format: receipt.format,
          workerGeneration: sourceWorkerGeneration,
          packageContentHash: receipt.packageContentHash,
          claimId,
          projectId,
          ownerSessionId: receipt.ownerSessionId,
          conversationId: receipt.conversationId,
          turnId: receipt.turnId,
          inventoryRevision: receipt.inventoryRevision,
          phase: "resolved",
          sequence: sequence + 1,
          referencesHash: receipt.referencesHash ?? null,
          removals: receipt.removals ?? [],
          marker: receipt.marker ?? null,
          error: receipt.error ?? null,
          outcome: receipt.outcome ?? null,
          recovery: { receiptId: String(receipt.receiptId), resolution: "committed" as const },
        };
        const saved = daemon.writeMaintenanceReceipt(resolvedPayload, {
          assertCurrent() {
            executionView?.assertCurrent();
          },
        });
        return {
          claimId,
          projectId,
          sourceWorkerGeneration,
          quiescent: true,
          durable: true,
          receiptId: String(saved.receiptId),
          resolution: "committed",
        };
      },
    },
    modelExecution,
    ...(lazyAuthority ? {
      lazyProjects: {
        async openRequest({ sessionId, request, path, signal }) {
          const state = await ensureOwner(sessionId);
          for (const root of await getAllowedFileRoots()) state.roots.add(root);
          if (!state.lazyOwner) throw new Error("OhMyGame owner has no active lazy project handle");
          const lease = await lazyAuthority!.openRequest(state.lazyOwner, request, path, { ...(signal ? { signal } : {}) });
          return { lease, rpc: lazyAuthority!.createWorkerRpc(lease) };
        },
        async openBackground(job) {
          const state = await ensureOwner(job.ownerSessionId);
          for (const root of await getAllowedFileRoots()) state.roots.add(root);
          if (!state.lazyOwner) throw new Error("OhMyGame background owner has no active lazy project handle");
          const lease = await lazyAuthority!.openBackground(state.lazyOwner, job);
          return { lease, rpc: lazyAuthority!.createWorkerRpc(lease), ownerGeneration: state.lazyOwner.generation };
        },
        async openTurnScope({ ownerSessionId, projectId: targetProjectId }) {
          const state = await ensureOwner(ownerSessionId);
          for (const root of await getAllowedFileRoots()) state.roots.add(root);
          if (!state.lazyOwner) throw new Error("OhMyGame turn owner has no active lazy project handle");
          const lease = await lazyAuthority!.openRequest(
            state.lazyOwner,
            new Request("http://ohmygame.invalid/plugins/setup-sessions"),
            "/plugins/setup-sessions",
            { ttlMs: 300_000 },
          );
          if (targetProjectId && !lease.projectIds.includes(targetProjectId)) {
            await lease.handlerFinished();
            await lease.outputFinished();
            const projLease = await lazyAuthority!.openRequest(
              state.lazyOwner,
              new Request(`http://ohmygame.invalid/projects/${encodeURIComponent(targetProjectId)}`),
              `/projects/${encodeURIComponent(targetProjectId)}`,
              { ttlMs: 300_000 },
            );
            return { lease: projLease, rpc: lazyAuthority!.createWorkerRpc(projLease) };
          }
          return { lease, rpc: lazyAuthority!.createWorkerRpc(lease) };
        },
        async openExternalJobScope({ ownerSessionId, projectId: targetProjectId }) {
          const state = await ensureOwner(ownerSessionId);
          for (const root of await getAllowedFileRoots()) state.roots.add(root);
          if (!state.lazyOwner) throw new Error("OhMyGame external job owner has no active lazy project handle");
          const lease = await lazyAuthority!.openRequest(
            state.lazyOwner,
            new Request(`http://ohmygame.invalid/projects/${encodeURIComponent(targetProjectId)}`),
            `/projects/${encodeURIComponent(targetProjectId)}`,
            { ttlMs: 900_000 },
          );
          return { lease, rpc: lazyAuthority!.createWorkerRpc(lease) };
        },
      },
    } : {}),
    authorizeBackgroundJob,
    recoverBackgroundInput,
    async runBackgroundInput(input) {
      const wrapper = input.session.authoritativeHostSession;
      const claim = tryClaimSessionInput(wrapper.sessionId);
      if (!claim) throw new Error("OhMyGame background input is waiting for another Host input admission");
      let failure: unknown;
      let failed = false;
      let releasing: Promise<void> | undefined;
      try {
        if (wrapper.sessionId !== input.job.piSessionId || !Object.is(getRpcSession(wrapper.sessionId), wrapper)
          || !wrapper.isAlive() || wrapper.isRunning()) throw new Error("OhMyGame background input requires its exact idle Host writer");
        return await withSessionInputClaim(claim, () => runOhMyGameBackgroundInput({ ...input,
          async confirmAccepted(receipt) {
            await input.confirmAccepted(receipt);
            // Once the exact input is durable, normal steer/follow-up work may
            // resume as soon as this prompt's Host preflight has unwound.
            releasing = claim.releaseWhenIdle();
            // Propagated in finally; observe it now so a long model turn does
            // not make a cleanup rejection an unhandled promise rejection.
            void releasing.catch(() => {});
          },
        }));
      } catch (error) { failed = true; failure = error; throw error; }
      finally {
        try { await (releasing ?? claim.releaseWhenIdle()); }
        catch (cleanup) {
          throw failed ? new AggregateError([failure, cleanup], "OhMyGame background input and admission cleanup both failed") : cleanup;
        }
      }
    },
    authorizePlaytestBinding(binding) { playtestTicket(binding); return true; },
    assertPlaytestProject(binding, project) {
      const ticket = playtestTicket(binding);
      if (typeof project?.workspacePath !== "string" || realpathSync(project.workspacePath) !== ticket.authorization.workspacePath) {
        throw new Error("OhMyGame game-use project no longer matches its authorized workspace");
      }
    },
    async authorizeDesktopProject(ownerSessionId, projectId) {
      try {
        await authorizeOwnerProject(ownerSessionId, projectId);
        return true;
      } catch {
        return false;
      }
    },
    async resolvePluginPlaytestProject(workspacePath) {
      if (!lazyAuthority || !isAbsolute(workspacePath) || retiring) throw new Error("OhMyGame plugin playtest has no Host project authority");
      const canonical = realpathSync(workspacePath);
      const matches: Array<{ sessionId: string; projectId: string }> = [];
      for (const [sessionId, state] of owners) {
        if (state.closing || !state.lazyOwner || ownerStarts.has(sessionId) || !state.owner.isAlive()) continue;
        const project = lazyAuthority.projectForWorkspace(state.lazyOwner, canonical);
        if (project) matches.push({ sessionId, projectId: project.id });
      }
      if (matches.length !== 1) throw new Error("OhMyGame plugin playtest has no unique live project owner");
      const match = matches[0];
      const authorized = await authorizeOwnerProject(match.sessionId, match.projectId);
      if (relative(authorized.workspacePath, canonical) !== "") throw new Error("OhMyGame plugin playtest workspace changed");
      return match;
    },
    resolveExternalPlaytestBinding(projectId, conversationId) {
      const activeOwners = [...owners.entries()].filter(([id, st]) => !st.closing && st.owner.isAlive() && getRpcSession(id) === st.owner);
      const withTicket = activeOwners.filter(([id]) => tickets.has(key(id, projectId)));
      const chosen = withTicket.length === 1 ? withTicket[0][0] : activeOwners.length === 1 ? activeOwners[0][0] : undefined;
      return chosen ? { sessionId: chosen, projectId, conversationId } : undefined;
    },
    async createSession(request) {
      const project = request.project as OhMyGameConversationProject;
      const sessionId = String(request.sessionId ?? ""), projectId = String(request.projectId ?? ""), conversationId = String(request.conversationId ?? "");
      if (!project || project.id !== projectId) throw new Error("OhMyGame daemon sent an invalid project identity");
      const scope = await resolveScope({ ownerSessionId: sessionId, project, conversationId });
      return broker.createSession({ scope, projectId, conversationId, capabilityDescriptor: request.capabilityDescriptor as OhMyGameConversationBinding["capabilityDescriptor"],
        capabilityClient: request.capabilityClient as OhMyGameConversationBinding["capabilityClient"] });
    },
    async invokeSynchronous(method, args, context) {
      if (method === "integrity.lookup") {
        if (args.length !== 1 || !args[0] || typeof args[0] !== "object") throw new Error("Invalid OhMyGame integrity lookup");
        return lookupPortableModeIntegrityFile(executionArchive, args[0] as { packageContentHash: string; path: string });
      }
      if (!context || typeof context.ownerSessionId !== "string" || typeof context.assertCurrent !== "function"
        || !["request", "execution", "finalization"].includes(context.admissionKind)
        || !Array.isArray(context.activeSessionIds) || context.activeSessionIds.length !== 1 || context.activeSessionIds[0] !== context.ownerSessionId) {
        throw new Error("OhMyGame Host operation has no authenticated request admission");
      }
      context.assertCurrent();
      if (method === "integrity.authorizeExternal") {
        if (args.length !== 1 || !args[0] || typeof args[0] !== "object") throw new Error("Invalid OhMyGame external module authorization");
        const payload = args[0] as { packageContentHash: string; targetPath: string; parentPath: string; projectId?: string; conversationId?: string };
        if (typeof payload.projectId !== "string" || !payload.projectId || (payload.conversationId !== undefined && typeof payload.conversationId !== "string")) {
          throw new Error("OhMyGame external module has no authorized project identity");
        }
        const state = await ensureOwner(context.ownerSessionId);
        const durable = payload.conversationId ? await broker.findDurableOwner(payload.projectId, payload.conversationId) : null;
        if (payload.conversationId && (!durable || durable.ownerSessionId !== context.ownerSessionId)) {
          throw new Error("OhMyGame external module conversation does not belong to its Host owner");
        }
        let ticket = tickets.get(key(context.ownerSessionId, payload.projectId));
        if (!ticket) {
          const roots = new Set(await getAllowedFileRoots()); roots.add(state.owner.cwd);
          const authorization = await authorizeOhMyGameGatewayRequest({ request: new Request("http://ohmygame.invalid/"),
            upstreamPath: `/projects/${encodeURIComponent(payload.projectId)}`, dataDirectory, sourceRoot,
            allowedRoots: () => new Set([...roots, ...getAdditionalAllowedRoots()]) });
          const claimedWorkspacePath = authorization.projectWorkspaces.get(payload.projectId);
          if (!claimedWorkspacePath) throw new Error("OhMyGame external module project has no Host authorization");
          authorization.assertCurrent();
          ticket = { roots, authorization: authorizeOhMyGameProject({ dataDirectory, projectId: payload.projectId,
            claimedWorkspacePath, allowedRoots: () => new Set([...roots, ...getAdditionalAllowedRoots()]) }) };
          tickets.set(key(context.ownerSessionId, payload.projectId), ticket);
        }
        const workspace = ticket.authorization.workspacePath;
        if ((durable && durable.workspacePath !== workspace) || broker.isProjectDeleting(payload.projectId)) {
          throw new Error("OhMyGame external module project is unavailable or changing");
        }
        const assertCurrent = () => {
          context.assertCurrent();
          if (owners.get(context.ownerSessionId) !== state || state.closing || getRpcSession(context.ownerSessionId) !== state.owner
            || !state.owner.isAlive() || !isDeepStrictEqual(getLiveModePackSnapshot(context.ownerSessionId), state.snapshot)
            || broker.isProjectDeleting(payload.projectId!)) throw new Error("OhMyGame external module owner or project changed");
          ticket.authorization.assertCurrent();
        };
        const result = externalModules.authorize(payload, { packageRoot: executionPackageRoot,
          allowedRoots: new Set([workspace, state.owner.cwd, join(dataDirectory, "plugin-store", "packages"), ...getAdditionalAllowedRoots()]), assertCurrent });
        assertCurrent();
        return result;
      }
      if (method === "models") {
        if (!models || args.length !== 1 || !args[0] || typeof args[0] !== "object") throw new Error("OhMyGame Host model catalog is not configured");
        const payload = args[0] as { scope?: { ownerSessionId?: string }; [key: string]: unknown };
        if (!payload.scope || typeof payload.scope !== "object" || (payload.scope.ownerSessionId && payload.scope.ownerSessionId !== context.ownerSessionId)) {
          throw new Error("OhMyGame model request owner does not match its Host admission");
        }
        const result = await models.invoke({ ...payload, scope: { ...payload.scope, ownerSessionId: context.ownerSessionId } }, context);
        context.assertCurrent();
        return result;
      }
      if (method !== "conversations" || args.length !== 1 || !args[0] || typeof args[0] !== "object") throw new Error(`Unsupported OhMyGame Host operation: ${method}`);
      const payload = args[0] as { sessionId?: string; operation: string; args: unknown[] };
      if (payload.sessionId && payload.sessionId !== context.ownerSessionId) throw new Error("OhMyGame conversation request owner does not match its Host admission");
      const admitted = { ...payload, sessionId: context.admissionKind === "finalization" ? undefined : context.ownerSessionId };
      const result = await conversations.invoke(admitted, [context.ownerSessionId]);
      context.assertCurrent();
      return result;
    },
  }); } catch (error) { executionView?.close(); throw error; }

  async function ensureBackgroundScheduler(): Promise<void> {
    if (retiring) throw new Error("OhMyGame runtime is retiring");
    if (schedulerStopping) await schedulerStopping;
    if (retiring) throw new Error("OhMyGame runtime is retiring");
    if (schedulerLease) return;
    if (schedulerStarting) return schedulerStarting;
    const starting = (async () => {
      await ensureRuntimeDataLock();
      // This internal lease has no public gateway. It keeps explicitly scheduled
      // jobs alive after a foreground owner closes; every job still restores its
      // own durable owner before obtaining an execution admission.
      const lease = await acquireGameLease(() => daemon.acquire({ modeId: "ohmygame", sessionId: `host-scheduler-${randomUUID()}` }));
      try {
        await daemon.startBackgroundScheduler();
        schedulerLease = lease;
      } catch (error) {
        try { await lease.release("background-start-failed"); }
        catch (cleanup) { throw new AggregateError([error, cleanup], "OhMyGame background startup and lease cleanup both failed"); }
        throw error;
      }
    })();
    schedulerStarting = starting;
    try { await starting; }
    finally {
      if (schedulerStarting === starting) schedulerStarting = undefined;
      if (!owners.size && !ownerStarts.size) void stopIdleScheduler().catch((error) => {
        console.error("[ohmygame] idle background scheduler cleanup failed", { error: error instanceof Error ? error.message : String(error) });
      });
    }
  }

  function stopIdleScheduler(): Promise<void> {
    if (schedulerStopping) return schedulerStopping;
    if (retiring || schedulerStarting || !schedulerLease || owners.size || ownerStarts.size || daemon.hasBackgroundWork()) return Promise.resolve();
    const lease = schedulerLease;
    const stopping = (async () => {
      const stopped = await daemon.stopBackgroundScheduler({ reason: "background-idle" });
      if (!stopped.stopped || stopped.drainedBindings.length) throw new Error("OhMyGame idle scheduler returned an unexpected active drain");
      await lease.release("background-idle");
      if (schedulerLease === lease) schedulerLease = undefined;
    })();
    schedulerStopping = stopping;
    return stopping.finally(() => { if (schedulerStopping === stopping) schedulerStopping = undefined; });
  }

  function retireIfIdle({ unattended = false } = {}): Promise<void> {
    if (retiring) return retiring;
    if (ownerStarts.size || (!unattended && frontend?.hasActiveSessions())) throw new Error("OhMyGame package changed while a workspace is opening or active; close it before switching packages");
    const work = Promise.resolve().then(async () => {
      if (schedulerStarting) await schedulerStarting;
      if (schedulerStopping) await schedulerStopping;
      if (ownerStarts.size || (!unattended && frontend?.hasActiveSessions())) throw new Error("OhMyGame workspace became active while retiring");
      if (owners.size) {
        const state = daemon.status();
        const previousOwners = [...owners.values()];
        const hasWorkerActivity = daemon.hasActiveWork?.() ?? Boolean(
          state.playtests?.length || state.admissions?.requests || state.admissions?.inFlight
          || (!state.admissions && state.phase !== "idle" && previousOwners.some((owner) => owner.bindings.size)),
        );
        const running = previousOwners.some((owner) => owner.owner.isRunning() || [...owner.bindings.keys()].some((key) => {
          const [, conversationId] = JSON.parse(key) as [string, string];
          return getRpcSession(conversationId)?.isRunning();
        }));
        if (state.requests !== 0 || ((!unattended || !daemon.hasActiveWork) && daemon.hasBackgroundWork())
          || hasWorkerActivity || running) {
          throw new Error("OhMyGame is still running project work. Finish it before switching packages.");
        }
        for (const [sessionId, owner] of owners) {
          if (owner.retryClose) await owner.retryClose();
          else {
            broker.beginOwnerDrain(sessionId, "package-switch");
            if (!owner.closing) throw new Error("OhMyGame could not drain the previous workspace owner");
            await owner.closing;
          }
        }
      }
      if (schedulerLease) {
        const stopped = await daemon.stopBackgroundScheduler({ reason: "package-switch" });
        if (!stopped.stopped) throw new Error("OhMyGame background scheduler did not confirm shutdown");
        for (const binding of stopped.drainedBindings) owners.get(binding.sessionId)?.bindings.delete(JSON.stringify([binding.projectId, binding.conversationId]));
        await schedulerLease.release("package-switch");
        schedulerLease = undefined;
      }
      await daemon.close("package-switch");
      for (const [sessionId, binding] of frontendOwners) {
        await releasePortableFrontendOwner(sessionId);
        binding.stopEvents();
        frontendOwners.delete(sessionId);
      }
      executionView?.close();
      if (releaseDataLock) {
        const unlock = releaseDataLock;
        releaseDataLock = undefined;
        await unlock().catch(() => {});
      }
    });
    retiring = work.catch((error) => { retiring = undefined; throw error; });
    return retiring;
  }

  async function finishDeletedProject(projectId: string, pending: NonNullable<ReturnType<typeof projectDeletions.get>>) {
    if (!pending.result || pending.result.projectId !== projectId || !pending.result.projectRecordAbsent
      || pending.result.httpStatus < 200 || pending.result.httpStatus >= 300) throw new Error("OhMyGame project deletion has no confirmed daemon receipt");
    await broker.confirmProjectDeletion(pending.handle, async (record) => {
      if (record.workspacePath !== pending.workspacePath || record.keepWorkspace !== pending.keepWorkspace) throw new Error("OhMyGame project deletion intent changed before confirmation");
      return { confirmed: true, deletionId: record.deletionId, projectId, workspacePath: record.workspacePath };
    });
    await daemon.completeProjectDeletion(pending.receipt);
    await lazyAuthority?.forgetDeletedProject(projectId);
    projectDeletions.delete(projectId);
    return { status: pending.result.httpStatus, body: pending.result.body };
  }

  function assertDeletionGrant(sessionId: string, projectId: string, workspacePath: string, record?: OhMyGameProjectDeletionRecord) {
    const snapshot = getLiveModePackSnapshot(sessionId);
    if (!snapshot || snapshot.packageContentHash !== packageHash || !getRpcSession(sessionId)?.isAlive()) {
      throw new Error("OhMyGame project deletion requires its active Host session");
    }
    const identity = { ownerSessionId: sessionId, profileId: snapshot.profileId, packageContentHash: packageHash };
    if (record?.initiator) {
      if (!isDeepStrictEqual(record.initiator, identity)) throw new Error("OhMyGame project deletion belongs to another Host request");
      return;
    }
    if ((record || lazyAuthority) && !lazyAuthority?.hasPersistedProjectGrant({ ...identity, projectId, workspacePath })) {
      throw new Error("OhMyGame deletion requires the exact persisted project grant");
    }
  }

  async function recoverFinishedProjectDeletion(sessionId: string, projectId: string, keepWorkspace: boolean) {
    const record = await broker.readProjectDeletion(projectId);
    if (!record || !["project_delete_requested", "deleted"].includes(record.phase)) return;
    assertDeletionGrant(sessionId, projectId, record.workspacePath, record);
    if (record.keepWorkspace !== keepWorkspace) throw new Error("OhMyGame project deletion has a different keep-files intent");
    const projects = join(dataDirectory, "projects");
    const checkResult = (current: OhMyGameProjectDeletionRecord): boolean => {
      assertDeletionGrant(sessionId, projectId, current.workspacePath, current);
      if (current.workspacePath !== record.workspacePath || current.keepWorkspace !== keepWorkspace
        || !["project_delete_requested", "deleted"].includes(current.phase)) throw new Error("OhMyGame project deletion receipt changed during recovery");
      const root = lstatSync(projects);
      if (!root.isDirectory() || root.isSymbolicLink()) throw new Error("OhMyGame projects directory changed during deletion recovery");
      try { lstatSync(join(projects, projectId)); return false; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (current.phase === "deleted" || !keepWorkspace) return true;
      const managed = relative(join(realpathSync(projects), projectId, "workspace"), current.workspacePath) === "";
      const preserved = managed ? join(dataDirectory, "removed-projects", projectId) : current.workspacePath;
      const kept = lstatSync(preserved);
      if (!kept.isDirectory() || kept.isSymbolicLink() || (managed && !readdirSync(preserved, { withFileTypes: true }).some((entry) => entry.isDirectory()))) {
        throw new Error("OhMyGame kept workspace could not be verified after interrupted deletion");
      }
      return true;
    };
    if (!checkResult(record)) return;
    if (record.phase !== "deleted") {
      const handle = await broker.resumeProjectDeletion(projectId, record.deletionId, async (current) => {
        if (!checkResult(current)) throw new Error("OhMyGame project reappeared during deletion recovery");
      });
      await broker.confirmProjectDeletion(handle, async (current) => {
        if (!checkResult(current)) throw new Error("OhMyGame project reappeared during deletion recovery");
        return { confirmed: true, deletionId: current.deletionId, projectId, workspacePath: current.workspacePath };
      });
    }
    await lazyAuthority?.forgetDeletedProject(projectId);
    return { status: 204, body: "" };
  }

  async function deleteProject(sessionId: string, projectId: string, keepWorkspace: boolean, workspacePath: string) {
    const previous = projectDeletions.get(projectId);
    if (previous && (previous.ownerSessionId !== sessionId || previous.keepWorkspace !== keepWorkspace || previous.workspacePath !== workspacePath)) {
      throw new Error("OhMyGame project deletion is already bound to another owner, workspace or keep-files intent");
    }
    if (previous?.result) return finishDeletedProject(projectId, previous);
    const scope = await resolveScope({ ownerSessionId: sessionId, project: { id: projectId, workspacePath } });
    let receipt: object | undefined;
    const record = await broker.readProjectDeletion(projectId);
    const interrupted = record?.phase !== "deleted" ? record : undefined;
    assertDeletionGrant(sessionId, projectId, scope.workspacePath, interrupted);
    const handle = interrupted
      ? await broker.resumeProjectDeletion(projectId, interrupted.deletionId, async (record) => {
          assertDeletionGrant(sessionId, projectId, scope.workspacePath, record);
          if (record.workspacePath !== scope.workspacePath || record.keepWorkspace !== keepWorkspace) {
            throw new Error("Interrupted project deletion has a different workspace or keep-files intent");
          }
          receipt = daemon.beginProjectDeletion({ projectId, reason: "Host-project-deletion-recovery" });
        })
      : await broker.beginProjectDeletion({ scope, projectId }, async () => {
          assertDeletionGrant(sessionId, projectId, scope.workspacePath);
          receipt = daemon.beginProjectDeletion({ projectId });
        }, { keepWorkspace });
    if (!receipt) throw new Error("OhMyGame daemon did not return a project deletion fence");
    const pending: NonNullable<ReturnType<typeof projectDeletions.get>> = { ownerSessionId: sessionId, keepWorkspace, workspacePath: scope.workspacePath, handle, receipt };
    projectDeletions.set(projectId, pending);
    const status = await broker.projectDeletionStatus(handle);
    const recordOwners = new Set(status.entries.map((entry) => entry.binding.ownerSessionId));
    const allOwners = new Set([...recordOwners, ...owners.keys()]);
    const drain = async (ownerSessionId: string) => {
      const result = await daemon.drainProject({ sessionId: ownerSessionId, projectId, receipt: pending.receipt });
      if (result.ownerSessionId !== ownerSessionId || result.projectId !== projectId || !Array.isArray(result.conversationIds)) {
        throw new Error("OhMyGame daemon returned a mismatched project drain receipt");
      }
      const owner = owners.get(ownerSessionId);
      for (const conversationId of result.conversationIds) owner?.bindings.delete(JSON.stringify([projectId, conversationId]));
    };
    for (const ownerSessionId of allOwners) {
      if (recordOwners.has(ownerSessionId) && ["draining", "deleting"].includes(status.phase)) {
        await broker.drainProjectDeletionOwner(handle, ownerSessionId, () => drain(ownerSessionId));
      } else await drain(ownerSessionId);
    }
    await broker.deleteProjectLedgers(handle, (record) => resolveScope({ ownerSessionId: record.ownerSessionId,
      project: { id: projectId, workspacePath: record.workspacePath }, readOnlyAggregate: true }));
    await broker.confirmProjectDeletion(handle, async (record) => {
      if (record.workspacePath !== pending.workspacePath || record.keepWorkspace !== keepWorkspace) throw new Error("OhMyGame project deletion intent changed before dispatch");
      const result = await daemon.deleteProject(pending.receipt, { keep: keepWorkspace });
      if (result.projectId !== projectId || !result.projectRecordAbsent || result.httpStatus < 200 || result.httpStatus >= 300) {
        throw new Error("OhMyGame daemon returned an unconfirmed project deletion");
      }
      pending.result = result;
      return { confirmed: true, deletionId: record.deletionId, projectId, workspacePath: record.workspacePath };
    });
    return finishDeletedProject(projectId, pending);
  }

  function deletionResponse(result: { status: number; body: string }): Response {
    return new Response(result.status === 204 || result.status === 205 ? null : result.body, {
      status: result.status, ...(result.body ? { headers: { "content-type": "application/json; charset=utf-8" } } : {}),
    });
  }

  async function dispatchProjectDeletion(sessionId: string, projectId: string, keepWorkspace: boolean, authorize: () => Promise<string>) {
    const pendingKey = JSON.stringify([projectId, sessionId, keepWorkspace]);
    const running = pendingProjectDeletions.get(pendingKey);
    if (running) return running;
    const work = (async () => {
      const previous = projectDeletions.get(projectId);
      if (previous && previous.ownerSessionId !== sessionId) throw new Error("OhMyGame project deletion belongs to another Host request");
      if (previous && previous.keepWorkspace !== keepWorkspace) throw new Error("OhMyGame project deletion has a different keep-files intent");
      if (previous?.result) return finishDeletedProject(projectId, previous);
      const recovered = await recoverFinishedProjectDeletion(sessionId, projectId, keepWorkspace);
      if (recovered) {
        if (previous) {
          if (!daemon.restoreProjectAdmission) throw new Error("OhMyGame runtime cannot release its recovered deletion fence");
          await daemon.restoreProjectAdmission(previous.receipt);
          projectDeletions.delete(projectId);
        }
        return recovered;
      }
      return deleteProject(sessionId, projectId, keepWorkspace, await authorize());
    })();
    pendingProjectDeletions.set(pendingKey, work);
    try { return await work; }
    finally { if (pendingProjectDeletions.get(pendingKey) === work) pendingProjectDeletions.delete(pendingKey); }
  }

  const frontendAssets = (executionArchive.frontend?.assets ?? []).map((asset) => {
    if (!asset.path.startsWith("frontend/")) throw new Error("OhMyGame frontend asset is outside the packaged frontend");
    return { ...asset, path: asset.path.slice("frontend/".length) };
  });
  function authorizeFrontend(scope: OhMyGameFrontendScope): boolean {
    const binding = frontendOwners.get(scope.sessionId);
    return Boolean(!retiring && binding && binding.owner.isAlive() && getRpcSession(scope.sessionId) === binding.owner
      && scope.packageContentHash === packageHash && scope.snapshotId === binding.snapshot.resourceSnapshotId
      && isDeepStrictEqual(getLiveModePackSnapshot(scope.sessionId), binding.snapshot));
  }

  const frontend = createFrontend ? createOhMyGameFrontendHost({ dataDirectory, frontendRoot,
    packageContentHash: packageHash, authorizedPredecessorHashes: authorizedPredecessorHashes(), assets: frontendAssets, start: createFrontend,
    async authorize(scope) { return authorizeFrontend(scope); },
    dispatch: (scope, request, upstreamPath) => host.gateway(request, scope.sessionId, upstreamPath, scope),
  }) : undefined;
  const host: RuntimeHost = {
    sourceRoot, packageHash,
    retireIfIdle,
    async legacySchedules(request, sessionId, logicalUrl) {
      const owner = getRpcSession(sessionId), snapshot = getLiveModePackSnapshot(sessionId);
      const assertCurrent = () => {
        request.signal.throwIfAborted();
        if (!owner?.isAlive() || getRpcSession(sessionId) !== owner || !snapshot || snapshot.packageContentHash !== packageHash
          || !isDeepStrictEqual(getLiveModePackSnapshot(sessionId), snapshot) || owners.get(sessionId)?.closing || retiring) {
          throw new Error("Legacy scheduled-message requester or package snapshot changed");
        }
        assertStartupModeSelection({ ...snapshot, moduleId: archive.moduleId });
      };
      try { assertCurrent(); }
      catch (error) {
        console.error("[ohmygame] legacy schedule requester authorization failed", { error: error instanceof Error ? error.message : String(error) });
        return Response.json({ error: "Legacy schedules are unavailable for this requester or mode snapshot", code: "LEGACY_SCHEDULE_AUTHORIZATION_DENIED" }, { status: 403, headers: { "cache-control": "no-store" } });
      }
      if (!daemon.createLegacyScheduleMigration) return Response.json({ error: "This game package has no Host legacy schedule controller", code: "LEGACY_SCHEDULE_UNAVAILABLE" }, { status: 503, headers: { "cache-control": "no-store" } });
      const readPermits = new Map<string, Promise<{ scope: OhMyGameSessionScope; authorizationRevision: string; assertCurrent(): void }>>();
      const readPermit = (binding: import("./ohmygame-session-broker").OhMyGameBindingRecord) => {
        const id = JSON.stringify([binding.projectId, binding.conversationId, binding.piSessionId]);
        if (!readPermits.has(id)) readPermits.set(id, (async () => {
          assertLegacyScheduleAuthority(assertCurrent);
          if (binding.ownerSessionId !== sessionId || binding.packageContentHash !== packageHash || binding.profileId !== snapshot!.profileId) throw legacyScheduleImportDenied("Legacy task has another original owner or package");
          const scope = await resolveScope({ ownerSessionId: sessionId, project: { id: binding.projectId, workspacePath: binding.workspacePath }, conversationId: binding.conversationId, readOnlyAggregate: true });
          const ticket = tickets.get(key(sessionId, binding.projectId));
          if (!ticket || ticket.authorization.workspacePath !== binding.workspacePath) throw legacyScheduleImportDenied("Legacy task project has no exact Host workspace permission");
          const authorizationRevision = `sha256:${createHash("sha256").update(JSON.stringify({ ownerSessionId: sessionId, projectId: binding.projectId,
            conversationId: binding.conversationId, piSessionId: binding.piSessionId, ownerWorkspacePath: realpathSync(owner!.cwd), workspacePath: scope.workspacePath,
            permissions: ohMyGamePermissionProjection(snapshot!),
          })).digest("hex")}`;
          return { scope, authorizationRevision, assertCurrent() { assertCurrent(); ticket.authorization.assertCurrent(); if (broker.isProjectDeleting(binding.projectId)) throw new Error("Legacy task project is being deleted"); } };
        })());
        return readPermits.get(id)!;
      };
      const verifyTranscript = async (binding: import("./ohmygame-session-broker").OhMyGameBindingRecord, scope: OhMyGameSessionScope) => {
        const manager = await broker.readConversation({ scope, projectId: binding.projectId, conversationId: binding.conversationId });
        if (manager.getSessionId() !== binding.piSessionId || realpathSync(manager.getCwd()) !== binding.workspacePath) throw legacyScheduleImportDenied("Legacy task Pi transcript differs from its durable identity");
        const marker = manager.getEntries().findLast((entry) => entry.type === "custom" && entry.customType === "pi-web-ohmygame-conversation-binding");
        const expected = { ownerSessionId: binding.ownerSessionId, projectId: binding.projectId, conversationId: binding.conversationId,
          workspacePath: binding.workspacePath, profileId: binding.profileId, packageContentHash: binding.packageContentHash };
        if (marker && (marker.type !== "custom" || !isDeepStrictEqual(marker.data, expected)) || !marker && binding.phase === "bound") throw legacyScheduleImportDenied("Legacy task transcript lacks its exact Host owner marker");
      };
      const locateOwnerlessLegacyTranscript = async (targetProjectId: string, targetConversationId: string): Promise<{ sourcePath: string; workspacePath: string; assertCurrent(): void } | undefined> => {
        if (!/^[A-Za-z0-9_-]{1,128}$/u.test(targetProjectId) || !/^[A-Za-z0-9_-]{1,128}$/u.test(targetConversationId)) return undefined;
        const roots = new Set(await getAllowedFileRoots());
        roots.add(owner!.cwd);
        let projectAuth: OhMyGameProjectAuthorization;
        try {
          const auth = await authorizeOhMyGameGatewayRequest({
            request: new Request("http://ohmygame.invalid/"),
            upstreamPath: `/projects/${encodeURIComponent(targetProjectId)}`,
            dataDirectory,
            sourceRoot,
            allowedRoots: () => new Set([...roots, ...getAdditionalAllowedRoots()]),
          });
          const ws = auth.projectWorkspaces.get(targetProjectId);
          if (!ws) return undefined;
          projectAuth = authorizeOhMyGameProject({
            dataDirectory,
            projectId: targetProjectId,
            claimedWorkspacePath: ws,
            allowedRoots: () => new Set([...roots, ...getAdditionalAllowedRoots()]),
          });
        } catch {
          return undefined;
        }
        const sessionsDir = join(realpathSync(dataDirectory), "projects", targetProjectId, "sessions");
        try {
          const dirStat = lstatSync(sessionsDir);
          if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return undefined;
        } catch {
          return undefined;
        }
        const realSessionsDir = realpathSync(sessionsDir);
        for (const name of readdirSync(realSessionsDir).filter((item) => item.endsWith(".jsonl"))) {
          const candidate = join(realSessionsDir, name);
          try {
            const st = lstatSync(candidate);
            if (!st.isFile() || st.isSymbolicLink() || !isPathWithinRoots(realpathSync(candidate), new Set([realSessionsDir]))) continue;
            const mgr = SessionManager.open(candidate, realSessionsDir);
            if (mgr.getSessionId() === targetConversationId) {
              const pinned = realpathSync(candidate);
              return {
                sourcePath: pinned,
                workspacePath: projectAuth.workspacePath,
                assertCurrent() {
                  assertCurrent();
                  projectAuth.assertCurrent();
                  if (broker.isProjectDeleting(targetProjectId) || lstatSync(pinned).isSymbolicLink()) {
                    throw new Error("Ownerless legacy transcript authorization changed");
                  }
                },
              };
            }
          } catch {}
        }
        return undefined;
      };
      return respondOhMyGameLegacySchedules(request, {
        viewer: { ownerSessionId: sessionId, profileId: snapshot!.profileId, packageContentHash: packageHash, assertCurrent },
        createMigration: (callbacks) => daemon.createLegacyScheduleMigration!(callbacks),
        listBindings: (projectId) => broker.listProjectConversationBindings(projectId),
        async authorizeOwnerlessView({ projectId: targetProjectId, conversationId: targetConversationId }) {
          const located = await locateOwnerlessLegacyTranscript(targetProjectId, targetConversationId);
          if (!located) return { metadata: false, assertCurrent };
          return { metadata: true, assertCurrent: located.assertCurrent };
        },
        async claimOwnerless({ projectId: targetProjectId, conversationId: targetConversationId }) {
          const located = await locateOwnerlessLegacyTranscript(targetProjectId, targetConversationId);
          if (!located) throw legacyScheduleImportDenied("Ownerless legacy task has no verified project transcript to adopt");
          const state = await ensureOwner(sessionId);
          for (const root of await getAllowedFileRoots()) state.roots.add(root);
          if (lazyAuthority && state.lazyOwner && !lazyAuthority.listProjects(state.lazyOwner).includes(targetProjectId)) {
            const proof = {};
            legacyApprovals.set(proof, { ownerSessionId: sessionId, projectId: targetProjectId, workspacePath: located.workspacePath });
            try {
              await lazyAuthority.claimLegacyProject(state.lazyOwner, targetProjectId, proof);
            } finally {
              legacyApprovals.delete(proof);
            }
          }
          const scope = await resolveScope({ ownerSessionId: sessionId, project: { id: targetProjectId, workspacePath: located.workspacePath } });
          await importOhMyGameTranscript({
            broker,
            scope,
            projectId: targetProjectId,
            sourcePath: located.sourcePath,
            authorizeSource(sourcePath) {
              located.assertCurrent();
              if (sourcePath !== located.sourcePath) throw legacyScheduleImportDenied("Legacy transcript source path changed during adoption");
            },
          });
        },
        async authorizeRead(binding, { includePrompt }) {
          const permit = await readPermit(binding);
          if (includePrompt) await verifyTranscript(binding, permit.scope);
          assertLegacyScheduleAuthority(permit.assertCurrent); return { ...permit, prompt: includePrompt };
        },
        async authorizeImport(binding) {
          const permit = await readPermit(binding);
          await verifyTranscript(binding, permit.scope);
          assertLegacyScheduleAuthority(permit.assertCurrent);
          return { ownerSessionId: binding.ownerSessionId, projectId: binding.projectId, conversationId: binding.conversationId,
            piSessionId: binding.piSessionId, packageContentHash: packageHash, authorizationRevision: permit.authorizationRevision, assertCurrent: permit.assertCurrent };
        },
        withProjectFence: (projectId, work) => broker.withProjectAdmission(projectId, () => broker.withProjectOwnershipFence(projectId, work)),
        async afterImport() { assertCurrent(); if (daemon.hasBackgroundWork()) { await ensureOwner(sessionId); await ensureBackgroundScheduler(); } },
        logger: (event) => console.error("[ohmygame]", event),
      }, logicalUrl);
    },
    async frontendSession(request, sessionId) {
      if (request.method !== "POST" || !frontend || archive.frontend?.launch !== "isolated-origin"
        || archive.frontend.entry !== "frontend/index.html" || !isApiRequestLoopback(request)) {
        throw new Error("OhMyGame isolated frontend is unavailable for this Host or package");
      }
      const snapshotId = request.headers.get("x-pi-own-mode-snapshot");
      const value: unknown = await request.json();
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid OhMyGame frontend launch");
      const body = value as { requestId?: unknown; parentOrigin?: unknown; packageContentHash?: unknown };
      const authority = request.headers.get("host");
      const owner = getRpcSession(sessionId);
      const snapshot = getLiveModePackSnapshot(sessionId);
      if (!authority || typeof body.requestId !== "string" || typeof body.parentOrigin !== "string" || body.packageContentHash !== packageHash
        || retiring || !owner?.isAlive() || snapshot?.packageContentHash !== packageHash || !snapshotId
        || snapshotId !== snapshot.resourceSnapshotId) throw new Error("OhMyGame frontend launch has a stale Host identity");
      const origin = new URL(`${new URL(request.url).protocol}//${authority}`).origin;
      if (body.parentOrigin !== origin || (request.headers.get("origin") && request.headers.get("origin") !== origin)) {
        throw new Error("OhMyGame frontend launch has a different Host origin");
      }
      request.signal.throwIfAborted();
      const previous = frontendOwners.get(sessionId);
      if (previous?.owner === owner) {
        previous.snapshot = snapshot;
      } else {
        previous?.stopEvents();
        const stopEvents = owner.onEvent((event) => {
          if (event.type !== "session_shutdown" && event.type !== "session_ended") return;
          if (frontendOwners.get(sessionId)?.owner !== owner) return;
          stopEvents();
          frontendOwners.delete(sessionId);
          void releasePortableFrontendOwner(sessionId).catch((error) => {
            console.error("[ohmygame] frontend owner cleanup failed", { sessionId, error });
          });
        });
        frontendOwners.set(sessionId, { owner, snapshot, stopEvents });
      }
      const scope = { sessionId, snapshotId, packageContentHash: packageHash, parentOrigin: origin };
      if (!authorizeFrontend(scope)) throw new Error("OhMyGame frontend Host binding is unavailable");
      const result = await frontend.open({ sessionId, snapshotId, runtimeId: "ohmygame", requestId: body.requestId }, scope, request.signal);
      // The page can render while the authorized Worker starts. Gateway calls
      // join the same owner startup before reading project data.
      if (!request.signal.aborted && authorizeFrontend(scope)) {
        void ensureOwner(sessionId).catch((error) => {
          console.error("[ohmygame] workspace runtime startup failed", { sessionId, error });
        });
      }
      return Response.json(result);
    },
    async gateway(request, sessionId, authorizedPath, frontendScope) {
      if (frontendScope && !authorizeFrontend(frontendScope)) throw new Error("OhMyGame frontend Host binding is unavailable");
      const url = new URL(request.url);
      const original = url.searchParams.getAll("__piOwnGatewayPath");
      let upstreamPath: string;
      if (authorizedPath !== undefined) upstreamPath = authorizedPath;
      else if (original.length === 1) upstreamPath = original[0];
      else {
        if (original.length) throw new Error("OhMyGame gateway has multiple upstream paths");
        const marker = "/gateway/";
        const offset = url.pathname.indexOf(marker);
        if (offset < 0) throw new Error("OhMyGame gateway path is missing");
        upstreamPath = `${url.pathname.slice(offset + marker.length - 1)}${url.search}`;
      }
      const requestedPath = new URL(upstreamPath, "http://ohmygame.invalid");
      if (requestedPath.pathname === "/__pi-own/legacy-scheduled-messages") return host.legacySchedules(request, sessionId, upstreamPath);
      if (daemon.status().fenced) return fencedGameRuntimeResponse();
      const state = await ensureOwner(sessionId).catch((error) => {
        if (daemon.status().fenced) return undefined;
        throw error;
      });
      if (!state) return fencedGameRuntimeResponse();
      const scheduler = ensureBackgroundScheduler();
      if (request.method === "GET" && (requestedPath.pathname === "/health" || requestedPath.pathname === "/projects")) {
        // These reads only need the authorized Worker. Background job recovery
        // can continue while the workspace displays its project list.
        void scheduler.catch((error) => {
          console.error("[ohmygame] workspace background scheduler startup failed", { sessionId, error });
        });
      } else {
        await scheduler;
      }
      if (frontendScope) {
        request.signal.throwIfAborted();
        if (!authorizeFrontend(frontendScope)) throw new Error("OhMyGame frontend Host binding changed during startup");
      }
      const roots = new Set(await getAllowedFileRoots()); roots.add(state.owner.cwd);
      for (const root of roots) state.roots.add(root);
      if (requestedPath.pathname === "/__pi-own/legacy-projects" || /^\/__pi-own\/legacy-projects\/[^/]+\/claim$/u.test(requestedPath.pathname)) {
        if (!lazyAuthority || !state.lazyOwner) {
          return Response.json({ candidates: [], blocked: 0 }, { headers: { "cache-control": "no-store" } });
        }
        const subPath = requestedPath.pathname.slice("/__pi-own".length) + requestedPath.search;
        const logicalRequest = new Request(`http://host.invalid${subPath}`, { method: request.method, headers: request.headers });
        const claimMatch = request.method === "POST" ? /^\/legacy-projects\/([^/]+)\/claim$/u.exec(subPath) : null;
        if (claimMatch) {
          const claimId = decodeURIComponent(claimMatch[1]);
          const projectAuth = await authorizeOhMyGameGatewayRequest({
            request: new Request("http://ohmygame.invalid/"),
            upstreamPath: `/projects/${encodeURIComponent(claimId)}`,
            dataDirectory,
            sourceRoot,
            allowedRoots: () => new Set([...roots, ...getAdditionalAllowedRoots()]),
          });
          const ws = projectAuth.projectWorkspaces.get(claimId);
          if (!ws) return Response.json({ error: "Legacy project workspace is outside Host-authorized roots" }, { status: 403, headers: { "cache-control": "no-store" } });
          const proof = {};
          legacyApprovals.set(proof, { ownerSessionId: sessionId, projectId: claimId, workspacePath: ws });
          try {
            return await lazyAuthority.legacyProjectResponse(state.lazyOwner, logicalRequest, proof);
          } finally {
            legacyApprovals.delete(proof);
          }
        }
        return lazyAuthority.legacyProjectResponse(state.lazyOwner, logicalRequest);
      }
      if (requestedPath.pathname.startsWith("/__pi-own/desktop/")) {
        return desktop.handle(request, upstreamPath, {
          sessionId,
          ownerCwd: state.owner.cwd,
          dataDirectory,
          sourceRoot,
          assertCurrent() {
            request.signal.throwIfAborted();
            if (owners.get(sessionId) !== state || state.closing || getRpcSession(sessionId) !== state.owner
              || !state.owner.isAlive() || !isDeepStrictEqual(getLiveModePackSnapshot(sessionId), state.snapshot) || retiring) {
              throw new Error("OhMyGame desktop owner or mode snapshot changed");
            }
          },
          isolatedFrontendOrigin: () => frontend?.originForSession(sessionId),
          desktopHelper: () => daemon.desktopHelper?.(),
          authorizeProject: (targetProjectId) => authorizeOwnerProject(sessionId, targetProjectId),
          async daemonJson(targetPath, init) {
            const subAuth = await authorizeOhMyGameGatewayRequest({
              request: new Request(`http://ohmygame.invalid${targetPath}`, init),
              upstreamPath: targetPath,
              dataDirectory,
              sourceRoot,
              allowedRoots: () => new Set([...roots, ...getAdditionalAllowedRoots()]),
            });
            subAuth.assertCurrent();
            const res = await state.lease.gateway(new Request(`http://ohmygame.invalid${targetPath}`, init), targetPath, {
              queryIsOriginal: targetPath.includes("?"),
              authorizedProjectIds: subAuth.projectIds,
            });
            const body = await res.json().catch(() => ({})) as Record<string, unknown>;
            return { status: res.status, body };
          },
          async removeProjectKeepFiles(targetProjectId) {
            const subPath = `/projects/${encodeURIComponent(targetProjectId)}?keep=1`;
            return dispatchProjectDeletion(sessionId, targetProjectId, true, async () => {
              const delAuth = await authorizeOhMyGameGatewayRequest({
                request: new Request(`http://ohmygame.invalid${subPath}`, { method: "DELETE" }),
                upstreamPath: subPath,
                dataDirectory,
                sourceRoot,
                allowedRoots: () => new Set([...roots, ...getAdditionalAllowedRoots()]),
              });
              const workspacePath = delAuth.projectWorkspaces.get(targetProjectId);
              if (!workspacePath) throw new Error("OhMyGame project deletion has no authorized workspace");
              delAuth.assertCurrent();
              return workspacePath;
            });
          },
        });
      }
      const deletion = request.method === "DELETE" ? /^\/projects\/([^/]+)$/u.exec(requestedPath.pathname) : null;
      const projectId = deletion ? decodeURIComponent(deletion[1]) : undefined;
      const keepValues = requestedPath.searchParams.getAll("keep");
      if (projectId && keepValues.length > 1) throw new Error("OhMyGame project deletion has ambiguous keep-files intent");
      const authorize = () => authorizeOhMyGameGatewayRequest({
        request,
        upstreamPath,
        dataDirectory,
        sourceRoot,
        allowedRoots: () => new Set([...roots, ...getAdditionalAllowedRoots()]),
        ...(lazyAuthority && state.lazyOwner ? {
          scopedTargets: {
            projectIds: lazyAuthority.listProjects(state.lazyOwner),
            setupIds: lazyAuthority.listSetups(state.lazyOwner),
          },
        } : {}),
      });
      if (projectId) {
        return deletionResponse(await dispatchProjectDeletion(sessionId, projectId, keepValues[0] === "1", async () => {
          const authorization = await authorize();
          const workspacePath = authorization.projectWorkspaces.get(projectId);
          if (!workspacePath) throw new Error("OhMyGame project deletion has no authorized workspace");
          authorization.assertCurrent();
          return workspacePath;
        }));
      }
      const authorization = await authorize();
      const pathname = new URL(upstreamPath, "http://ohmygame.invalid").pathname;
      const conversation = /^\/projects\/([^/]+)\/conversations\/(?:archived\/)?([^/]+)(?:\/|$)/u.exec(pathname);
      if (conversation && conversation[2] !== "archived") {
        const projectId = decodeURIComponent(conversation[1]), conversationId = decodeURIComponent(conversation[2]);
        const workspacePath = authorization.projectWorkspaces.get(projectId);
        if (!workspacePath) throw new Error("OhMyGame conversation project has no authorized workspace");
        if (await broker.findDurableOwner(projectId, conversationId))
          await resolveScope({ ownerSessionId: sessionId, project: { id: projectId, workspacePath }, conversationId });
      }
      authorization.assertCurrent();
      let response: Response;
      try {
        response = await state.lease.gateway(request, upstreamPath, { queryIsOriginal: original.length === 1, authorizedProjectIds: authorization.projectIds });
      } catch (error) {
        if (error instanceof Error && error.message === "OhMyGame daemon lease is unavailable" && daemon.status().fenced) {
          return fencedGameRuntimeResponse();
        }
        if (!(error instanceof OhMyGameLegacyWorkspaceConflict)) throw error;
        return Response.json({
          code: "OHMYGAME_LEGACY_WORKSPACE_CONFLICT", error: error.message,
          ...(error.claimableProjectId ? { claimableProjectId: error.claimableProjectId } : {}),
        }, { status: 409, headers: { "cache-control": "no-store" } });
      }
      const deletedSetup = request.method === "DELETE" ? /^\/plugins\/setup-sessions\/([^/]+)$/u.exec(pathname) : null;
      if (deletedSetup && response.ok && lazyAuthority) {
        await lazyAuthority.forgetRemovedSetup(decodeURIComponent(deletedSetup[1])).catch(() => {});
      }
      return response;
    },
  };
  return host;
}

async function selectedRuntime(sourceRoot: string, factory: GameDaemonFactory, createModelAuthority?: GameModelAuthorityFactory,
  options?: { requireWorkerIntegrity?: boolean; createFrontend?: OhMyGameFrontendFactory }): Promise<{ runtime: RuntimeHost; sessionId: string }> {
  assertHostUpgradeNotPending();
  const sessionId = currentPortableRouteSessionId();
  const identity = currentStartupRouteIdentity();
  if (!sessionId || currentPortableRouteRuntimeId() !== "ohmygame" || !identity?.moduleId || !identity.packageContentHash) throw new Error("OhMyGame gateway has no authenticated mode session");
  const snapshot = getLiveModePackSnapshot(sessionId);
  // The portable dispatcher validates package identity and used runtime files.
  const archive = snapshot && activePortableModePackageManifestForSnapshot(snapshot);
  if (!snapshot || snapshot.packageContentHash !== identity.packageContentHash || archive?.moduleId !== identity.moduleId
    || !archive.runtimeAssets?.some((asset) => asset.kind === "harness" && asset.id === "ohmygame")) throw new Error("OhMyGame gateway does not belong to the active package");
  const executionArchive = ohMyGameExecutionPackage(archive);
  const executionDirectory = portableModePackageDirectory(executionArchive.packageContentHash);
  if ((executionArchive !== archive && !options?.requireWorkerIntegrity) || !isExistingPathWithinRoots(sourceRoot, new Set([executionDirectory]))) {
    throw new Error("OhMyGame gateway does not belong to the active package's verified execution root");
  }
  const registry = globalThis.__piOhMyGameRuntimeHosts ??= new Map();
  const dataKey = resolve(getAgentDir(), "ohmygame", "runtime-data");
  let runtime = registry.get(dataKey);
  if (runtime && (runtime.packageHash !== identity.packageContentHash || runtime.sourceRoot !== realpathSync(sourceRoot))) {
    const previous = runtime;
    await previous.retireIfIdle();
    if (registry.get(dataKey) === previous) registry.delete(dataKey);
    runtime = registry.get(dataKey);
    if (runtime && (runtime.packageHash !== identity.packageContentHash || runtime.sourceRoot !== realpathSync(sourceRoot))) {
      throw new Error("OhMyGame package changed during runtime retirement; retry the request");
    }
  }
  if (!runtime) {
    runtime = createRuntimeHost(realpathSync(sourceRoot), archive, executionArchive, factory, createModelAuthority, options?.requireWorkerIntegrity, options?.createFrontend);
    registry.set(dataKey, runtime);
    if (executionArchive !== archive) console.info("[ohmygame] repaired Worker selected", { bindingRevision: archive.definition.revision, executionRevision: executionArchive.definition.revision });
  }
  return { runtime, sessionId };
}

/** Called only by the package runtime while the verified dispatcher scope is active. */
export async function dispatchOhMyGameGateway(request: Request, sourceRoot: string, factory: GameDaemonFactory, createModelAuthority?: GameModelAuthorityFactory,
  options?: { requireWorkerIntegrity?: boolean; createFrontend?: OhMyGameFrontendFactory }): Promise<Response> {
  const { runtime, sessionId } = await selectedRuntime(sourceRoot, factory, createModelAuthority, options);
  return runtime.gateway(request, sessionId);
}

export async function dispatchOhMyGameFrontendSession(request: Request, sourceRoot: string, factory: GameDaemonFactory, createModelAuthority?: GameModelAuthorityFactory,
  options?: { requireWorkerIntegrity?: boolean; createFrontend?: OhMyGameFrontendFactory }): Promise<Response> {
  const { runtime, sessionId } = await selectedRuntime(sourceRoot, factory, createModelAuthority, options);
  return runtime.frontendSession(request, sessionId);
}

export async function dispatchOhMyGameLegacySchedules(request: Request, sourceRoot: string, factory: GameDaemonFactory, createModelAuthority?: GameModelAuthorityFactory,
  options?: { requireWorkerIntegrity?: boolean; createFrontend?: OhMyGameFrontendFactory }): Promise<Response> {
  const { runtime, sessionId } = await selectedRuntime(sourceRoot, factory, createModelAuthority, options);
  return runtime.legacySchedules(request, sessionId);
}
