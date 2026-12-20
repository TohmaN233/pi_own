import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { mkdir, readdir, realpath, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import lockfile from "proper-lockfile";
import type { AgentSession, AgentSessionEvent, SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import type { ResourceSnapshot } from "../../../packages/harness-contracts/src/index.ts";
import { readPrivateFile, writePrivateFileAtomic } from "./atomic-file";
import { registerSessionLivenessProvider } from "./session-liveness";
import type { AgentSessionWrapper } from "./rpc-manager-base";
import type { OhMyGameCapabilityClient, OhMyGameCapabilityDescriptor } from "./ohmygame-capabilities";
import type { OhMyGameProjectAuthorization } from "./ohmygame-project-authorization";
import { parseModePackSettingsPatch, type ModePackSettingsPatch } from "../../../packages/profile-resource-host/src/session-settings.ts";

export type OhMyGameInitialSettings = Pick<ModePackSettingsPatch, "provider" | "model" | "thinkingLevel">;
type ArmProjectOwnershipMutation = (workspaceAuthorization?: OhMyGameProjectAuthorization) => Promise<void>;
export type OhMyGameMetadataMutation =
  | { type: "set_model"; provider: string; modelId: string }
  | { type: "set_thinking_level"; level: NonNullable<OhMyGameInitialSettings["thinkingLevel"]> }
  | { type: "set_session_name"; name: string }
  | { type: "append_custom_entry"; customType: string; data?: unknown };

export function parseOhMyGameInitialSettings(value: OhMyGameInitialSettings | undefined): OhMyGameInitialSettings | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid OhMyGame initial model settings");
  if (Object.keys(value).some((key) => !["provider", "model", "thinkingLevel"].includes(key))) throw new Error("OhMyGame initial settings may change only the model and thinking level");
  return Object.keys(value).length ? parseModePackSettingsPatch(value) : undefined;
}

/** Created by the authenticated package dispatcher. Never accept this from an iframe. */
export interface OhMyGameSessionScope {
  ownerSessionId: string;
  ownerWorkspacePath: string;
  /** Resolved by the Host for read-only checks of a dormant owner's exact ledger. */
  ownerSessionFile?: string;
  workspacePath: string;
  resourceSnapshot: ResourceSnapshot;
}

export interface OhMyGameConversationBinding {
  scope: OhMyGameSessionScope;
  projectId: string;
  conversationId: string;
  capabilityDescriptor?: OhMyGameCapabilityDescriptor;
  capabilityClient?: OhMyGameCapabilityClient;
}

export type OhMyGameHostSession = Pick<AgentSessionWrapper,
  "sessionId" | "sessionFile" | "cwd" | "send" | "onEvent" | "isAlive" | "isRunning" | "waitUntilReady" | "shutdown"
> & { readonly inner: AgentSession };

export interface OhMyGameBrokerHost {
  /** Revalidate the authenticated owner's exact current snapshot and workspace. */
  assertScope(scope: OhMyGameSessionScope): void;
  assertReadScope?(scope: OhMyGameSessionScope): void;
  ownerWitness?(scope: OhMyGameSessionScope): object;
  ownerStatus?(scope: OhMyGameSessionScope, witness: object): "current" | "closing" | "missing" | "replaced" | "changed";
  /** Validate the real daemon project record and the Host's project-directory authorization. */
  assertProjectWorkspace(binding: OhMyGameConversationBinding): void;
  /** When Host ownership grants are enabled, revalidate the exact grant while the project ownership fence is held. */
  assertProjectOwnership?(scope: OhMyGameSessionScope, projectId: string): void | Promise<void>;
  /** Reconcile interrupted mutations against real Host ledgers and receipts, or explain why evidence is insufficient. */
  reconcileProjectOwnershipIntent?(intent: Readonly<OhMyGameProjectOwnershipIntent>): Promise<OhMyGameProjectOwnershipRecovery>;
  /** Persist the Pi identity before loading extensions or making any model request. */
  createPersistedSession(scope: OhMyGameSessionScope, name: string, initialSettings?: OhMyGameInitialSettings): string | Promise<string>;
  /** Must use the ordinary Host registry, never open a second SessionManager writer. */
  startSession(sessionId: string): Promise<OhMyGameHostSession>;
  readSession(sessionId: string, scope: OhMyGameSessionScope): Promise<SessionManager>;
  closeSession(sessionId: string): Promise<void>;
  assertSession(session: OhMyGameHostSession, scope: OhMyGameSessionScope): void;
  prepareSession?(sessionId: string, binding: OhMyGameConversationBinding): Promise<void>;
  onConversationDisposed?(sessionId: string, binding: OhMyGameConversationBinding): void;
  mutateMetadata?(binding: OhMyGameConversationBinding, sessionId: string, mutation: OhMyGameMetadataMutation, assertCurrent: () => void): Promise<string | void>;
  /** Parent-only deletion under the ordinary Host writer lock. Seal the exact path before unlinking it. */
  deleteProjectSession?(binding: OhMyGameConversationBinding, record: OhMyGameBindingRecord, approvedPath: string | undefined,
    sealPath: (path: string) => Promise<void>, assertCurrent: () => void): Promise<void>;
  /** Close only the exact native writer in the sealed project deletion inventory. */
  closeProjectSession?(record: OhMyGameBindingRecord): Promise<void>;
  assertProjectSessionClosed?(sessionId: string): void;
  /** Optional Host barrier serializing reference-adding writes with project checkpoint maintenance. */
  withProjectReferenceMutation?<T>(projectId: string, work: () => Promise<T>): Promise<T>;
}

export interface OhMyGameProjectDeletion {
  readonly projectId: string;
  readonly deletionId: string;
}
export interface OhMyGameProjectDeletionRecord {
  version: 1;
  projectId: string;
  deletionId: string;
  workspacePath: string;
  keepWorkspace: boolean;
  phase: "draining" | "deleting" | "ready" | "project_delete_requested" | "deleted";
  inventoried: boolean;
  initiator?: { ownerSessionId: string; profileId: string; packageContentHash: string };
  entries: { binding: OhMyGameBindingRecord; sessionPath?: string; deleted: boolean }[];
  ownerReceipts: { ownerSessionId: string; hostRunId: string }[];
  error?: string;
}
export interface OhMyGameProjectDeletedReceipt {
  deletionId: string;
  projectId: string;
  workspacePath: string;
  confirmed: true;
}
export interface OhMyGameProjectOwnershipIntent {
  version: 1;
  mutationId: string;
  projectId: string;
  ownerSessionId: string;
  workspacePath: string;
  profileId: string;
  packageContentHash: string;
  operation: string;
  error?: string;
}
export type OhMyGameProjectOwnershipRecovery =
  | { projectId: string; mutationId: string; outcome: "committed" | "rolled-back"; evidence: string }
  | { outcome: "indeterminate"; reason: string; action: string };

export interface OhMyGameBindingRecord {
  version: 1;
  phase: "created" | "bound";
  ownerSessionId: string;
  projectId: string;
  conversationId: string;
  workspacePath: string;
  profileId: string;
  packageContentHash: string;
  creationSnapshotId: string;
  piSessionId: string;
  archived?: boolean;
  deletion?: {
    sessionPath: string;
    summary: { id: string; projectId: string; title: string; createdAt: string; updatedAt: string; messageCount: number };
  };
}

const HOST_BINDING_ENTRY = "pi-web-ohmygame-conversation-binding";

type SessionManagerView = Pick<SessionManager,
  "appendCustomEntry" | "appendModelChange" | "appendThinkingLevelChange" | "buildSessionContext" | "getBranch" | "branch"
>;

const CUSTOM_ENTRIES = new Set([
  "ohmygame-plan", "ohmygame-native-reasoning", "ohmygame-checkpoint",
  "ohmygame-checkpoint-restored", "ohmygame-turn-end", "ohmygame-checkpoint-undone",
  "ohmygame-user-prompt", "ohmygame-agent-error", "ohmygame-approval",
  "ohmygame-account-profile",
]);

type SessionAccess = "work" | "read" | "finalize";
const FINAL_ENTRIES = new Set(["ohmygame-turn-end", "ohmygame-agent-error"]);

/** In-process CodingSession adapter. All durable mutations use the existing Host writer. */
export class OhMyGameCodingSession {
  readonly emitsInitialUserMessage = true;
  readonly sessionManager: SessionManagerView;
  private disposed = false;
  private promptPending = false;
  private settingsTransition = false;
  private readonly toolCeiling: string[];
  private readonly rollbackLeaves = new Set<string>();
  private readonly subscriptions = new Map<(event: AgentSessionEvent) => void, () => void>();
  private readonly releaseLiveness: () => void;
  private stopLifetimeEvents: () => void;

  constructor(
    private wrapper: OhMyGameHostSession,
    private readonly validate: (wrapper: OhMyGameHostSession, access: SessionAccess) => void,
    private readonly onDispose: () => void = () => {},
    private readonly refresh: () => Promise<OhMyGameHostSession> = async () => wrapper,
  ) {
    this.toolCeiling = [...wrapper.inner.getActiveToolNames()];
    this.releaseLiveness = registerSessionLivenessProvider({
      name: "ohmygame", sessionId: wrapper.sessionId, sessionFile: wrapper.sessionFile,
      isActive: () => !this.disposed,
    });
    this.stopLifetimeEvents = this.listenForClosure();
    const manager = () => this.wrapper.inner.sessionManager;
    this.sessionManager = {
      getBranch: (...args) => { this.assertActive("read"); return manager().getBranch(...args); },
      buildSessionContext: () => { this.assertActive("read"); return manager().buildSessionContext(); },
      appendCustomEntry: (type, data) => {
        if (!CUSTOM_ENTRIES.has(type)) throw new Error(`OhMyGame cannot append Host metadata type '${type}'`);
        const finalPlan = type === "ohmygame-plan" && data && typeof data === "object" && ["normal", "awaiting_approval"].includes(String(Reflect.get(data, "mode")));
        this.assertActive(FINAL_ENTRIES.has(type) || finalPlan ? "finalize" : "work");
        return manager().appendCustomEntry(type, data);
      },
      appendModelChange: (provider, modelId) => {
        this.assertActive();
        if (this.model?.provider !== provider || this.model.id !== modelId) {
          throw new Error("Model ledger changes must match the authoritative Host model");
        }
        return manager().appendModelChange(provider, modelId);
      },
      appendThinkingLevelChange: (level) => {
        this.assertActive();
        if (this.thinkingLevel !== level) throw new Error("Thinking ledger changes must match the authoritative Host setting");
        return manager().appendThinkingLevelChange(level);
      },
      branch: (entryId) => {
        this.assertIdle();
        if (!this.rollbackLeaves.delete(entryId)) {
          throw new Error("Synchronous branch is restricted to rollback of this adapter's tree navigation");
        }
        manager().branch(entryId);
        this.wrapper.inner.agent.state.messages = manager().buildSessionContext().messages;
      },
    };
  }

  get sessionId() { return this.wrapper.sessionId; }
  /** Parent-only integration seam. Never include this object in a worker response. */
  get authoritativeHostSession() { this.assertActive(); return this.wrapper; }
  get messages() { this.assertActive("read"); return this.wrapper.inner.messages; }
  get model() { this.assertActive("read"); return this.wrapper.inner.model; }
  get thinkingLevel() { this.assertActive("read"); return this.wrapper.inner.thinkingLevel; }
  get hasPendingWork() { return this.promptPending || this.settingsTransition || this.wrapper.isRunning(); }

  /** Captured by the parent before disposal. Never add this closure to a worker RPC surface. */
  terminalBranchReader(): () => SessionEntry[] {
    this.assertActive("finalize");
    const manager = this.wrapper.inner.sessionManager;
    return () => structuredClone(manager.getBranch());
  }

  /** Parent-only checkpoint inventory before a Worker admits new turns. */
  readPersistedCheckpointIds(): string[] {
    this.assertActive("read");
    return this.wrapper.inner.sessionManager.getEntries()
      .filter((entry) => entry.type === "custom" && entry.customType === "ohmygame-checkpoint")
      .map((entry) => entry.id);
  }

  /** Parent-only path identity check for the existing finalization writer. */
  boundTranscriptPath(): string {
    this.assertActive("finalize");
    if (!this.wrapper.sessionFile) throw new Error("OhMyGame bound conversation has no persisted transcript path");
    return this.wrapper.sessionFile;
  }

  private assertActive(access: SessionAccess = "work"): void {
    if (this.disposed || !this.wrapper.isAlive()) throw new Error("OhMyGame Host session is closed");
    this.validate(this.wrapper, access);
  }

  private assertIdle(): void {
    this.assertActive();
    if (this.promptPending || this.settingsTransition || this.wrapper.isRunning()) throw new Error("OhMyGame Host session is busy");
  }

  async prompt(message: string, options?: { images?: Array<{ type: "image"; data: string; mimeType: string }> }): Promise<void> {
    this.assertIdle();
    if (typeof message !== "string" || (!message.trim() && !options?.images?.length)) throw new Error("OhMyGame prompt needs text or images");
    this.promptPending = true;
    let finish!: () => void;
    let fail!: (error: Error) => void;
    let promptError: Error | undefined;
    const requestId = randomUUID();
    const completed = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
    // A transport failure can precede send() returning its preflight ACK.
    void completed.catch(() => {});
    const unsubscribe = this.wrapper.onEvent((event) => {
      if (event.type === "prompt_error" && event.requestId === requestId) promptError = new Error(String(event.errorMessage));
      if (event.type === "prompt_done" && event.requestId === requestId) {
        if (promptError) fail(promptError);
        else finish();
      }
      if (event.type === "session_shutdown" || event.type === "session_ended") fail(new Error("Host session closed before prompt completion"));
    });
    try {
      // send() confirms preflight. prompt_done confirms the SDK promise settled,
      // including an extension command that completes without starting an agent.
      await this.wrapper.send({ type: "prompt", message, requestId, ...options });
      await completed;
    } catch (error) {
      // A failed compaction flush may restore its prompt to the Host queue.
      // Withdraw this failed conversation turn before returning its failure.
      if (promptError) {
        try { await this.abort(); }
        catch (cancellation) { throw new AggregateError([error, cancellation], "OhMyGame prompt failed and its queued work could not be cancelled"); }
      }
      throw error;
    } finally {
      unsubscribe();
      this.promptPending = false;
    }
  }

  async abort(): Promise<void> {
    // Revoking a lease must still allow its already-started work to unwind.
    if (this.disposed || !this.wrapper.isAlive()) return;
    await this.wrapper.send({ type: "abort" });
  }
  async followUp(message: string, images?: Parameters<AgentSession["followUp"]>[1]): Promise<unknown> {
    this.assertActive();
    if (!this.promptPending) throw new Error("Follow-up requires this conversation's active prompt");
    return this.wrapper.send({ type: "follow_up", message, images });
  }
  async steer(message: string, images?: Parameters<AgentSession["steer"]>[1]): Promise<unknown> {
    this.assertActive();
    if (!this.promptPending) throw new Error("Steering requires this conversation's active prompt");
    return this.wrapper.send({ type: "steer", message, images });
  }
  async compact(customInstructions?: string): Promise<unknown> {
    this.assertIdle(); return this.wrapper.send({ type: "compact", customInstructions });
  }
  abortCompaction(): void { if (!this.disposed && this.wrapper.isAlive()) this.wrapper.inner.abortCompaction(); }
  getContextUsage() { this.assertActive("read"); return this.wrapper.inner.getContextUsage(); }
  /** The worker's synchronous bridge waits for this Host RPC acknowledgement. */
  async clearQueue() { return this.clearPendingQueue(); }
  async clearPendingQueue() {
    this.assertActive("read");
    return await this.wrapper.send({ type: "clear_queue" }) as { steering: string[]; followUp: string[] };
  }

  async navigateTree(targetId: string, options?: { summarize?: boolean }) {
    this.assertIdle();
    if (options?.summarize) throw new Error("OhMyGame tree navigation supports summarize=false only");
    const leaf = this.wrapper.inner.sessionManager.getLeafId();
    if (leaf) this.rollbackLeaves.add(leaf);
    return await this.wrapper.send({ type: "navigate_tree", targetId }) as { editorText?: string; cancelled: boolean };
  }

  async setModel(model: { provider: string; id: string }): Promise<void> {
    // Resolve credentials, allowed models and snapshot persistence through Host RPC.
    await this.changeSettings({ type: "set_model", provider: model.provider, modelId: model.id });
  }
  /** The worker's synchronous bridge waits until the Host snapshot is persisted. */
  async setThinkingLevel(level: string): Promise<void> { await this.changeThinkingLevel(level); }
  async changeThinkingLevel(level: string): Promise<void> {
    await this.changeSettings({ type: "set_thinking_level", level });
  }
  setActiveToolsByName(names: string[]): void {
    this.assertIdle();
    if (!Array.isArray(names) || names.some((name) => typeof name !== "string")) throw new Error("Invalid OhMyGame tool selection");
    // Planning temporarily narrows the Host-selected tools. Normal mode may
    // restore that initial ceiling, including tools selected before narrowing.
    this.wrapper.inner.setActiveToolsByName([...new Set(names)].filter((name) => this.toolCeiling.includes(name)));
  }
  getAllTools(): Array<{ name: string }> {
    this.assertActive("read"); return this.toolCeiling.map((name) => ({ name }));
  }
  getSkills(): Array<{ name: string; description: string }> {
    this.assertActive("read");
    return this.wrapper.inner.resourceLoader.getSkills().skills.map(({ name, description }) => ({ name, description }));
  }

  subscribe(listener: (event: AgentSessionEvent) => void): () => void {
    this.assertActive();
    const stop = this.wrapper.inner.subscribe(listener);
    const unsubscribe = () => { this.subscriptions.get(listener)?.(); this.subscriptions.delete(listener); };
    this.subscriptions.set(listener, stop);
    return unsubscribe;
  }

  private listenForClosure(): () => void {
    return this.wrapper.onEvent((event) => {
      if (!this.settingsTransition && (event.type === "session_shutdown" || event.type === "session_ended")) this.closeAdapter();
    });
  }

  private async changeSettings(command: Record<string, unknown>): Promise<void> {
    this.assertIdle();
    this.settingsTransition = true;
    try {
      await this.wrapper.send(command);
      const replacement = await this.refresh();
      this.validate(replacement, "work");
      if (!isDeepStrictEqual([...replacement.inner.getActiveToolNames()].sort(), [...this.toolCeiling].sort())) {
        throw new Error("Host tool permissions changed during settings activation; reopen the conversation");
      }
      this.stopLifetimeEvents();
      for (const [listener, stop] of this.subscriptions) {
        stop();
        this.subscriptions.set(listener, replacement.inner.subscribe(listener));
      }
      this.wrapper = replacement;
      this.stopLifetimeEvents = this.listenForClosure();
    } catch (error) {
      if (!this.wrapper.isAlive()) this.closeAdapter();
      throw error;
    } finally { this.settingsTransition = false; }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    if (this.settingsTransition) throw new Error("OhMyGame settings activation is still running; disposal is unconfirmed");
    if (this.promptPending || this.wrapper.isRunning()) await this.abort();
    if (this.hasPendingWork) throw new Error("OhMyGame session cancellation has not settled; disposal is unconfirmed");
    this.closeAdapter();
    // The Host owns the writer, extension shutdown and normal idle eviction.
  }

  private closeAdapter(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const stop of this.subscriptions.values()) stop();
    this.subscriptions.clear();
    this.releaseLiveness();
    this.stopLifetimeEvents?.();
    this.onDispose();
  }
}

interface BrokerRegistry {
  pending: Map<string, Promise<OhMyGameCodingSession>>;
  sessions: Map<string, { identity: string; adapter: OhMyGameCodingSession }>;
  owners?: Map<string, OwnerRecord>;
  ownerListeners?: Map<string, Set<(drain: OhMyGameOwnerDrain) => void>>;
  drainHandles?: WeakMap<OhMyGameOwnerDrain, OwnerRecord>;
  projectFences?: Set<string>;
  projectAdmissions?: Map<string, { count: number; settled: (() => void)[] }>;
  projectFinalizations?: Map<string, number>;
  projectOwnerFinalizations?: Map<string, number>;
  projectDeletionHandles?: WeakMap<OhMyGameProjectDeletion, string>;
  projectAdmissionContext?: AsyncLocalStorage<Map<string, { active: boolean }>>;
  projectOwnershipTails?: Map<string, Promise<void>>;
  projectOwnershipContext?: AsyncLocalStorage<Map<string, ProjectOwnershipPermit>>;
  transcriptOwnershipTails?: Map<string, Promise<void>>;
  transcriptOwnershipContext?: AsyncLocalStorage<Map<string, { active: boolean }>>;
  hostRunId?: string;
}
interface ProjectOwnershipPermit {
  active: boolean;
  mutation?: { identity: string; arm: ArmProjectOwnershipMutation };
}
export interface OhMyGameOwnerDrain {
  readonly ownerSessionId: string;
  readonly generation: string;
  readonly reason: string;
}
interface OwnerRecord {
  key: string;
  witness: object;
  scope: OhMyGameSessionScope;
  generation: string;
  phase: "active" | "draining" | "failed" | "closed";
  bindings: Map<string, { binding: OhMyGameConversationBinding; adapter: OhMyGameCodingSession }>;
  finalizations: number;
  admissions: number;
  handle?: OhMyGameOwnerDrain;
  error?: unknown;
}
const registryKey = Symbol.for("pi-web/ohmygame-session-broker/v1");
const globalRegistry = globalThis as typeof globalThis & { [registryKey]?: BrokerRegistry };
const registry: BrokerRegistry = globalRegistry[registryKey] ??= { pending: new Map(), sessions: new Map() };
const owners = registry.owners ??= new Map();
const ownerListeners = registry.ownerListeners ??= new Map();
const drainHandles = registry.drainHandles ??= new WeakMap();
const projectFences = registry.projectFences ??= new Set();
const projectAdmissions = registry.projectAdmissions ??= new Map();
const projectFinalizations = registry.projectFinalizations ??= new Map();
const projectOwnerFinalizations = registry.projectOwnerFinalizations ??= new Map();
const projectDeletionHandles = registry.projectDeletionHandles ??= new WeakMap();
const projectAdmissionContext = registry.projectAdmissionContext ??= new AsyncLocalStorage();
const projectOwnershipTails = registry.projectOwnershipTails ??= new Map();
const projectOwnershipContext = registry.projectOwnershipContext ??= new AsyncLocalStorage();
const transcriptOwnershipTails = registry.transcriptOwnershipTails ??= new Map();
const transcriptOwnershipContext = registry.transcriptOwnershipContext ??= new AsyncLocalStorage();
const hostRunId = registry.hostRunId ??= randomUUID();

function checkedId(value: string, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 256) throw new Error(`Invalid OhMyGame ${field}`);
  return value;
}

function parseBindingRecord(value: unknown): OhMyGameBindingRecord {
  const record = value as OhMyGameBindingRecord;
  if (!record || record.version !== 1 || !["created", "bound"].includes(record.phase)
    || [record.ownerSessionId, record.projectId, record.conversationId, record.piSessionId, record.profileId, record.packageContentHash, record.creationSnapshotId]
      .some((field) => typeof field !== "string" || !field || field.length > 256)
    || typeof record.workspacePath !== "string" || !isAbsolute(record.workspacePath)
    || (record.archived !== undefined && typeof record.archived !== "boolean")) throw new Error("Invalid OhMyGame durable conversation binding");
  if (record.deletion && (typeof record.deletion.sessionPath !== "string" || !isAbsolute(record.deletion.sessionPath)
    || record.deletion.summary?.id !== record.conversationId || record.deletion.summary.projectId !== record.projectId)) throw new Error("Invalid OhMyGame pending deletion identity");
  return record;
}

function parseOwnershipIntent(value: unknown, projectId: string): OhMyGameProjectOwnershipIntent {
  const item = value as OhMyGameProjectOwnershipIntent;
  if (!item || item.version !== 1 || item.projectId !== projectId || typeof item.mutationId !== "string" || !item.mutationId
    || typeof item.ownerSessionId !== "string" || !item.ownerSessionId || !isAbsolute(item.workspacePath ?? "")
    || typeof item.profileId !== "string" || !item.profileId || typeof item.packageContentHash !== "string" || !item.packageContentHash
    || typeof item.operation !== "string" || !item.operation || (item.error !== undefined && typeof item.error !== "string")) {
    throw new Error("Invalid OhMyGame project ownership mutation intent");
  }
  return item;
}

function parseProjectDeletion(value: unknown): OhMyGameProjectDeletionRecord {
  const record = value as OhMyGameProjectDeletionRecord;
  if (!record || record.version !== 1 || typeof record.projectId !== "string" || !record.projectId
    || typeof record.deletionId !== "string" || !record.deletionId || !isAbsolute(record.workspacePath ?? "") || typeof record.keepWorkspace !== "boolean"
    || !["draining", "deleting", "ready", "project_delete_requested", "deleted"].includes(record.phase)
    || typeof record.inventoried !== "boolean" || !Array.isArray(record.entries) || !Array.isArray(record.ownerReceipts)) {
    throw new Error("Invalid OhMyGame durable project deletion record");
  }
  if (record.initiator !== undefined && (!record.initiator || typeof record.initiator.ownerSessionId !== "string" || !record.initiator.ownerSessionId
    || typeof record.initiator.profileId !== "string" || !record.initiator.profileId
    || !/^sha256:[a-f0-9]{64}$/u.test(record.initiator.packageContentHash))) throw new Error("Invalid OhMyGame project deletion initiator");
  const identities = new Set<string>();
  for (const entry of record.entries) {
    const binding = parseBindingRecord(entry.binding);
    if (binding.projectId !== record.projectId || binding.workspacePath !== record.workspacePath || typeof entry.deleted !== "boolean"
      || (entry.sessionPath !== undefined && !isAbsolute(entry.sessionPath)) || (entry.deleted && !entry.sessionPath)
      || identities.has(binding.piSessionId)) throw new Error("OhMyGame project deletion contains conflicting transcript identities");
    identities.add(binding.piSessionId);
  }
  const receiptOwners = new Set<string>();
  for (const receipt of record.ownerReceipts) {
    if (typeof receipt.ownerSessionId !== "string" || typeof receipt.hostRunId !== "string" || !receipt.hostRunId
      || !record.entries.some((entry) => entry.binding.ownerSessionId === receipt.ownerSessionId)
      || receiptOwners.has(receipt.ownerSessionId)) throw new Error("Invalid OhMyGame project owner drain receipt");
    receiptOwners.add(receipt.ownerSessionId);
  }
  if (record.phase !== "draining" && !record.inventoried) throw new Error("OhMyGame project deletion has no sealed inventory");
  if (["ready", "project_delete_requested", "deleted"].includes(record.phase) && record.entries.some((entry) => !entry.deleted)) {
    throw new Error("OhMyGame project deletion claims completion with retained transcripts");
  }
  return record;
}

function conversationBindingPath(directory: string, ownerSessionId: string, projectId: string, conversationId: string): string {
  const hash = createHash("sha256").update(JSON.stringify([ownerSessionId, projectId, conversationId])).digest("hex");
  return join(resolve(directory), `${hash}.json`);
}

async function readConversationBindings(directory: string): Promise<OhMyGameBindingRecord[]> {
  let names: string[];
  try { names = await readdir(directory); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const records: OhMyGameBindingRecord[] = [];
  for (const name of names.filter((value) => /^[a-f0-9]{64}\.json$/u.test(value))) {
    const file = join(resolve(directory), name);
    let record: OhMyGameBindingRecord;
    try { record = parseBindingRecord(JSON.parse(await readPrivateFile(file))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    if (conversationBindingPath(directory, record.ownerSessionId, record.projectId, record.conversationId) !== file) throw new Error("OhMyGame durable binding filename does not match its identity");
    records.push(record);
  }
  return records;
}

export async function readOhMyGameOwnerBindings(agentDirectory: string, ownerSessionId: string): Promise<OhMyGameBindingRecord[]> {
  checkedId(ownerSessionId, "owner session id");
  return (await readConversationBindings(join(agentDirectory, "ohmygame", "conversation-bindings")))
    .filter((record) => record.ownerSessionId === ownerSessionId);
}

/** Durable mapping contains Pi identities only. It never creates a transcript writer. */
export class OhMyGameSessionBroker {
  constructor(private readonly directory: string, private readonly host: OhMyGameBrokerHost) {}

  private ownerKey(ownerSessionId: string): string { return JSON.stringify([resolve(this.directory), ownerSessionId]); }

  private projectKey(projectId: string): string { return JSON.stringify([resolve(this.directory), checkedId(projectId, "project id")]); }

  private projectOwnerKey(projectId: string, ownerSessionId: string): string { return JSON.stringify([this.projectKey(projectId), ownerSessionId]); }

  private projectDeletionPath(projectId: string): string {
    const hash = createHash("sha256").update(checkedId(projectId, "project id")).digest("hex");
    return join(resolve(this.directory), "project-deletions", `${hash}.json`);
  }

  private projectOwnershipIntentPath(projectId: string): string {
    const hash = createHash("sha256").update(checkedId(projectId, "project id")).digest("hex");
    return join(resolve(this.directory), "project-ownership-intents", `${hash}.json`);
  }

  /** Uncertain mutations survive a Host process restart and block new ownership transactions. */
  projectOwnershipIntent(projectId: string): OhMyGameProjectOwnershipIntent | undefined {
    try { return structuredClone(parseOwnershipIntent(JSON.parse(readFileSync(this.projectOwnershipIntentPath(projectId), "utf8")), projectId)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  }

  supportsProjectOwnershipRecovery(): boolean { return typeof this.host.reconcileProjectOwnershipIntent === "function"; }

  /** Do not expose a possibly half-committed project grant to another request. */
  assertProjectOwnershipResolved(projectId: string): void {
    const pending = this.projectOwnershipIntent(projectId);
    if (!pending || projectOwnershipContext.getStore()?.get(this.projectKey(projectId))?.active) return;
    throw new Error(`OhMyGame project ownership mutation ${pending.mutationId} requires Host recovery`);
  }

  /**
   * Hold the project ownership fence across an explicit Host checkpoint-maintenance
   * scan/deletion lease so no conversation binding can be created, imported,
   * branched, archived or deleted until `release()` settles.
   */
  async acquireProjectMaintenanceLease(projectId: string): Promise<{ release(): void; assertHeld(): void }> {
    const key = this.projectKey(projectId);
    if (projectOwnershipContext.getStore()?.get(key)?.active) {
      throw new Error("Cannot acquire a project maintenance lease inside an active ownership mutation");
    }
    const previous = projectOwnershipTails.get(key) ?? Promise.resolve();
    let unlock!: () => void;
    const held = new Promise<void>((resolveHeld) => { unlock = resolveHeld; });
    const tail = previous.then(() => held);
    projectOwnershipTails.set(key, tail);
    await previous;
    let active = true;
    const release = () => {
      if (!active) return;
      active = false;
      unlock();
      if (projectOwnershipTails.get(key) === tail) projectOwnershipTails.delete(key);
    };
    try {
      this.assertProjectAdmission(projectId);
      this.assertProjectOwnershipResolved(projectId);
      return {
        release,
        assertHeld: () => {
          if (!active) throw new Error("OhMyGame project maintenance lease was already released");
          this.assertProjectAdmission(projectId);
        },
      };
    } catch (error) {
      release();
      throw error;
    }
  }

  private async runReferenceMutation<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    return this.host.withProjectReferenceMutation ? this.host.withProjectReferenceMutation(projectId, work) : work();
  }

  /**
   * Exclusive within this Host process, shared by broker instances for this
   * directory/project. This is not a cross-process data-directory lock.
   * Never wait for project admissions while holding this fence.
   */
  async withProjectOwnershipFence<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
    return this.withProjectOwnershipFenceInternal(projectId, operation, false);
  }

  private async withProjectOwnershipFenceInternal<T>(projectId: string, operation: () => Promise<T>, permitUnresolved: boolean): Promise<T> {
    const key = this.projectKey(projectId), current = projectOwnershipContext.getStore();
    if (current?.get(key)?.active) return operation();
    if (current && [...current.values()].some((entry) => entry.active)) throw new Error("Cannot acquire another OhMyGame project ownership fence while one is held");
    const previous = projectOwnershipTails.get(key) ?? Promise.resolve();
    let unlock!: () => void;
    const held = new Promise<void>((resolveHeld) => { unlock = resolveHeld; });
    const tail = previous.then(() => held);
    projectOwnershipTails.set(key, tail);
    await previous;
    const permit = { active: true }, context = new Map(current);
    context.set(key, permit);
    try { return await projectOwnershipContext.run(context, async () => {
      const pending = this.projectOwnershipIntent(projectId);
      if (pending && !permitUnresolved) {
        if (!this.host.reconcileProjectOwnershipIntent) throw new Error(`OhMyGame project ownership mutation ${pending.mutationId} requires a configured Host recovery`);
        const recovery = await this.host.reconcileProjectOwnershipIntent(Object.freeze(structuredClone(pending)));
        if (recovery?.outcome === "indeterminate") {
          if (typeof recovery.reason !== "string" || !recovery.reason.trim() || typeof recovery.action !== "string" || !recovery.action.trim()) throw new Error("OhMyGame Host recovery returned an invalid diagnostic");
          throw new Error(`OhMyGame project ownership mutation ${pending.mutationId} requires recovery: ${recovery.reason}; action: ${recovery.action}`);
        }
        await this.commitProjectOwnershipRecovery(pending, recovery);
      }
      return operation();
    }); }
    finally {
      permit.active = false;
      unlock();
      if (projectOwnershipTails.get(key) === tail) projectOwnershipTails.delete(key);
    }
  }

  /**
   * Call arm immediately before the first potentially durable side effect.
   * Nested writes in the same transaction share its intent and cannot clear it.
   * A project grant can supply the exact Host authorization checked during
   * admission, before any conversation has a workspace authorization.
   */
  async withProjectOwnershipMutation<T>(scope: OhMyGameSessionScope, projectId: string, operationName: string,
    operation: (arm: ArmProjectOwnershipMutation) => Promise<T>): Promise<T> {
    const workspacePath = await realpath(scope.workspacePath);
    const identity = JSON.stringify([scope.ownerSessionId, workspacePath, scope.resourceSnapshot.profileId, scope.resourceSnapshot.packageContentHash]);
    checkedId(operationName, "ownership operation");
    return this.withProjectOwnershipFence(projectId, async () => {
      const permit = projectOwnershipContext.getStore()?.get(this.projectKey(projectId));
      if (!permit?.active) throw new Error("OhMyGame ownership mutation has no active project fence");
      // Existing Hosts keep their current behavior until a real recovery
      // implementation is wired; lazy grants must require that capability.
      if (!this.supportsProjectOwnershipRecovery()) return operation(async () => {});
      if (permit.mutation) {
        if (permit.mutation.identity !== identity) throw new Error("Nested OhMyGame ownership mutation has another owner or workspace");
        return operation(permit.mutation.arm);
      }
      const intent: OhMyGameProjectOwnershipIntent = { version: 1, mutationId: randomUUID(), projectId, ownerSessionId: scope.ownerSessionId,
        workspacePath, profileId: scope.resourceSnapshot.profileId, packageContentHash: scope.resourceSnapshot.packageContentHash ?? "", operation: operationName };
      parseOwnershipIntent(intent, projectId);
      const path = this.projectOwnershipIntentPath(projectId);
      let armed = false, arming: Promise<void> | undefined;
      const arm: ArmProjectOwnershipMutation = (workspaceAuthorization) => arming ??= (async () => {
        this.host.assertScope(scope);
        if (workspaceAuthorization) {
          if (workspaceAuthorization.projectId !== projectId || workspaceAuthorization.workspacePath !== workspacePath) {
            throw new Error("OhMyGame ownership mutation authorization does not match its project or workspace");
          }
          workspaceAuthorization.assertCurrent();
        } else {
          this.host.assertProjectWorkspace({ scope: { ...scope, workspacePath }, projectId, conversationId: "ownership-intent" });
        }
        await mkdir(join(resolve(this.directory), "project-ownership-intents"), { recursive: true, mode: 0o700 });
        if (this.projectOwnershipIntent(projectId)) throw new Error("OhMyGame project already has an unresolved ownership mutation");
        // Set before writing: if the atomic-write acknowledgement is lost,
        // the catch path still attempts to preserve an explicit failure receipt.
        armed = true;
        await writePrivateFileAtomic(path, JSON.stringify(intent));
      })();
      permit.mutation = { identity, arm };
      try {
        const result = await operation(arm);
        if (arming) await arming;
        if (armed) {
          const current = this.projectOwnershipIntent(projectId);
          if (!current || current.mutationId !== intent.mutationId) throw new Error("OhMyGame ownership mutation intent changed before commit");
          await unlink(path);
        }
        return result;
      } catch (error) {
        if (armed) {
          const failed = { ...intent, error: error instanceof Error ? error.message : String(error) };
          try { await writePrivateFileAtomic(path, JSON.stringify(failed)); }
          catch (persistence) { throw new AggregateError([error, persistence], "OhMyGame ownership mutation failed and its recovery intent could not be persisted"); }
          console.error("[ohmygame-broker] project ownership mutation needs recovery", { projectId, mutationId: intent.mutationId, operation: operationName, error });
        }
        throw error;
      } finally { permit.mutation = undefined; }
    });
  }

  /** Host reconciles actual ledger/import/fork state, then returns a durable, exact-identity receipt. */
  async resolveProjectOwnershipIntent(projectId: string, mutationId: string, reconcile: (intent: Readonly<OhMyGameProjectOwnershipIntent>) => Promise<{
    projectId: string; mutationId: string; outcome: "committed" | "rolled-back"; evidence: string;
  }>): Promise<void> {
    checkedId(mutationId, "ownership mutation id");
    if (projectOwnershipContext.getStore()?.get(this.projectKey(projectId))?.active) throw new Error("Cannot reconcile an active OhMyGame ownership transaction");
    await this.withProjectOwnershipFenceInternal(projectId, async () => {
      const intent = this.projectOwnershipIntent(projectId);
      if (!intent || intent.mutationId !== mutationId) throw new Error("OhMyGame project ownership recovery identity changed");
      const receipt = await reconcile(Object.freeze(structuredClone(intent)));
      await this.commitProjectOwnershipRecovery(intent, receipt);
    }, true);
  }

  private async commitProjectOwnershipRecovery(intent: OhMyGameProjectOwnershipIntent, receipt: OhMyGameProjectOwnershipRecovery): Promise<void> {
    if (!receipt || receipt.outcome === "indeterminate" || receipt.projectId !== intent.projectId || receipt.mutationId !== intent.mutationId
      || !["committed", "rolled-back"].includes(receipt.outcome) || typeof receipt.evidence !== "string" || !receipt.evidence.trim()) throw new Error("OhMyGame ownership recovery requires an exact Host evidence receipt");
    if (!isDeepStrictEqual(this.projectOwnershipIntent(intent.projectId), intent)) throw new Error("OhMyGame ownership mutation changed during recovery");
    const directory = join(resolve(this.directory), "project-ownership-resolutions");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const receiptPath = join(directory, `${createHash("sha256").update(JSON.stringify([intent.projectId, intent.mutationId])).digest("hex")}.json`);
    await writePrivateFileAtomic(receiptPath, JSON.stringify({ version: 1, ...receipt, ownerSessionId: intent.ownerSessionId, operation: intent.operation }));
    await unlink(this.projectOwnershipIntentPath(intent.projectId));
    console.info("[ohmygame-broker] project ownership mutation reconciled", { projectId: intent.projectId, mutationId: intent.mutationId, outcome: receipt.outcome });
  }

  /** Serialize one native Pi identity across projects after taking the project fence. */
  async withTranscriptOwnershipFence<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([resolve(this.directory), checkedId(sessionId, "Pi session id")]);
    const current = transcriptOwnershipContext.getStore();
    if (current?.get(key)?.active) return operation();
    if (![...(projectOwnershipContext.getStore()?.values() ?? [])].some((entry) => entry.active)) throw new Error("OhMyGame transcript ownership requires a project ownership fence");
    const heldKeys = [...(current?.entries() ?? [])].filter(([, entry]) => entry.active).map(([item]) => item);
    if (heldKeys.some((item) => item >= key)) throw new Error("OhMyGame transcript ownership fences must be acquired in sorted order");
    const previous = transcriptOwnershipTails.get(key) ?? Promise.resolve();
    let unlock!: () => void;
    const held = new Promise<void>((resolveHeld) => { unlock = resolveHeld; });
    const tail = previous.then(() => held);
    transcriptOwnershipTails.set(key, tail);
    await previous;
    const permit = { active: true }, context = new Map(current);
    context.set(key, permit);
    try { return await transcriptOwnershipContext.run(context, operation); }
    finally {
      permit.active = false;
      unlock();
      if (transcriptOwnershipTails.get(key) === tail) transcriptOwnershipTails.delete(key);
    }
  }

  /** Host-only callback invoked while the matching project ownership fence is held. */
  async assertProjectOwnership(scope: OhMyGameSessionScope, projectId: string): Promise<void> {
    if (!projectOwnershipContext.getStore()?.get(this.projectKey(projectId))?.active) throw new Error("OhMyGame ownership assertion requires its project fence");
    this.host.assertScope(scope);
    this.host.assertProjectWorkspace({ scope, projectId, conversationId: "ownership-check" });
    await this.host.assertProjectOwnership?.(scope, projectId);
  }

  /** Also protects asynchronous import transactions. Nested admissions share their original permit. */
  async withProjectAdmission<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
    const key = this.projectKey(projectId);
    if (projectAdmissionContext.getStore()?.get(key)?.active) return operation();
    this.assertProjectAdmission(projectId);
    const state = projectAdmissions.get(key) ?? { count: 0, settled: [] };
    projectAdmissions.set(key, state);
    state.count += 1;
    const permit = { active: true };
    const context = new Map(projectAdmissionContext.getStore());
    context.set(key, permit);
    try { return await projectAdmissionContext.run(context, operation); }
    finally {
      permit.active = false;
      state.count -= 1;
      if (!state.count) {
        for (const settled of state.settled.splice(0)) settled();
        if (projectAdmissions.get(key) === state) projectAdmissions.delete(key);
      }
    }
  }

  assertProjectAdmission(projectId: string): void {
    const key = this.projectKey(projectId);
    if (projectAdmissionContext.getStore()?.get(key)?.active) return;
    if (this.isProjectDeleting(projectId)) throw new Error("OhMyGame project deletion fences new conversation work");
  }

  isProjectDeleting(projectId: string): boolean {
    const key = this.projectKey(projectId);
    if (projectFences.has(key)) return true;
    try {
      const record = parseProjectDeletion(JSON.parse(readFileSync(this.projectDeletionPath(projectId), "utf8")));
      if (record.projectId !== projectId) throw new Error("OhMyGame project deletion filename identity changed");
      projectFences.add(key);
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
    return true;
  }

  private async waitProjectAdmissions(projectId: string): Promise<void> {
    const state = projectAdmissions.get(this.projectKey(projectId));
    if (state?.count) await new Promise<void>((settled) => state.settled.push(settled));
  }

  private projectDeletionHandle(record: OhMyGameProjectDeletionRecord): OhMyGameProjectDeletion {
    const handle = Object.freeze({ projectId: record.projectId, deletionId: record.deletionId });
    projectDeletionHandles.set(handle, this.projectDeletionPath(record.projectId));
    return handle;
  }

  private async useProjectDeletion<T>(handle: OhMyGameProjectDeletion, operation: (record: OhMyGameProjectDeletionRecord, save: () => Promise<void>) => Promise<T>): Promise<T> {
    const path = projectDeletionHandles.get(handle);
    if (!path || path !== this.projectDeletionPath(handle.projectId)) throw new Error("Invalid or foreign OhMyGame project deletion handle");
    const release = await lockfile.lock(path, { realpath: false, retries: 0 });
    try {
      const record = parseProjectDeletion(JSON.parse(await readPrivateFile(path)));
      if (record.deletionId !== handle.deletionId || record.projectId !== handle.projectId) throw new Error("OhMyGame project deletion generation changed");
      const save = () => writePrivateFileAtomic(path, JSON.stringify(parseProjectDeletion(record)));
      try { return await operation(record, save); }
      catch (error) {
        record.error = error instanceof Error ? error.message : String(error);
        try { await save(); }
        catch (persistence) { throw new AggregateError([error, persistence], "OhMyGame project deletion failed and its failure receipt could not be saved"); }
        throw error;
      }
    } finally { await release(); }
  }

  private async inventoryProjectDeletion(record: OhMyGameProjectDeletionRecord, save: () => Promise<void>): Promise<void> {
    await this.waitProjectAdmissions(record.projectId);
    await this.withProjectOwnershipFence(record.projectId, async () => {
      if (record.inventoried) return;
      const projectRecords = (items: OhMyGameBindingRecord[]) => items.filter((item) => item.projectId === record.projectId).sort((a, b) => {
        const left = JSON.stringify([a.ownerSessionId, a.conversationId]), right = JSON.stringify([b.ownerSessionId, b.conversationId]);
        return left < right ? -1 : left > right ? 1 : 0;
      });
      const preliminary = projectRecords(await this.readBindings());
      const keys = [...new Set(preliminary.map((item) => item.piSessionId))].sort((a, b) => {
        const left = JSON.stringify([resolve(this.directory), a]), right = JSON.stringify([resolve(this.directory), b]);
        return left < right ? -1 : left > right ? 1 : 0;
      });
      const seal = async (index: number): Promise<void> => {
        if (index < keys.length) return this.withTranscriptOwnershipFence(keys[index], () => seal(index + 1));
        const all = await this.readBindings();
        const records = projectRecords(all);
        if (!isDeepStrictEqual(records, preliminary)) throw new Error("OhMyGame project bindings changed while sealing its deletion inventory");
        if (records.some((item) => item.workspacePath !== record.workspacePath)) throw new Error("OhMyGame project has bindings in another workspace; deletion requires explicit conflict resolution");
        if (all.some((item) => item.projectId !== record.projectId && records.some((target) => target.piSessionId === item.piSessionId))) {
          throw new Error("OhMyGame project transcript is also registered to another project; deletion requires explicit conflict resolution");
        }
        record.entries = records.map((item) => ({ binding: item, deleted: false }));
        record.inventoried = true;
        delete record.error;
        await save();
      };
      await seal(0);
    });
  }

  /** Parent-only. The callback must synchronously fence this project in the authenticated daemon. */
  async beginProjectDeletion(binding: Pick<OhMyGameConversationBinding, "scope" | "projectId">, fenceDaemon: () => Promise<void>, options: { keepWorkspace?: boolean } = {}): Promise<OhMyGameProjectDeletion> {
    const key = this.projectKey(binding.projectId);
    if (projectAdmissionContext.getStore()?.get(key)?.active) throw new Error("A project deletion cannot begin inside its own admitted transaction");
    if ([...(projectOwnershipContext.getStore()?.values() ?? [])].some((entry) => entry.active)) throw new Error("A project deletion cannot begin while an ownership transaction is held");
    this.host.assertScope(binding.scope);
    const workspacePath = await realpath(binding.scope.workspacePath);
    this.host.assertProjectWorkspace({ ...binding, scope: { ...binding.scope, workspacePath }, conversationId: "project-deletion" });
    projectFences.add(key);
    const path = this.projectDeletionPath(binding.projectId);
    await mkdir(join(resolve(this.directory), "project-deletions"), { recursive: true });
    const release = await lockfile.lock(path, { realpath: false, retries: 0 });
    let record: OhMyGameProjectDeletionRecord;
    try {
      let existing: OhMyGameProjectDeletionRecord | undefined;
      try { existing = parseProjectDeletion(JSON.parse(await readPrivateFile(path))); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const { ownerSessionId, resourceSnapshot } = binding.scope;
      const initiator = resourceSnapshot.packageContentHash ? { ownerSessionId, profileId: resourceSnapshot.profileId, packageContentHash: resourceSnapshot.packageContentHash } : undefined;
      record = existing ?? { version: 1, projectId: binding.projectId, deletionId: randomUUID(), workspacePath, keepWorkspace: options.keepWorkspace === true, ...(initiator ? { initiator } : {}),
        phase: "draining", inventoried: false, entries: [], ownerReceipts: [] };
      if (record.projectId !== binding.projectId || record.workspacePath !== workspacePath || record.keepWorkspace !== (options.keepWorkspace === true)) {
        throw new Error("OhMyGame project deletion belongs to another workspace or has a different keep-files intent");
      }
      try { await fenceDaemon(); }
      catch (error) {
        record.error = error instanceof Error ? error.message : String(error);
        await writePrivateFileAtomic(path, JSON.stringify(record));
        throw error;
      }
      await writePrivateFileAtomic(path, JSON.stringify(record));
    } finally { await release(); }
    const handle = this.projectDeletionHandle(record);
    await this.useProjectDeletion(handle, (current, save) => this.inventoryProjectDeletion(current, save));
    console.info("[ohmygame-broker] project deletion admission fenced", { projectId: handle.projectId, deletionId: handle.deletionId });
    return handle;
  }

  /** Recovery requires a fresh Host authorization and daemon fence, including an uncertain upstream deletion. */
  async resumeProjectDeletion(projectId: string, deletionId: string, authorizeAndFence: (record: Readonly<OhMyGameProjectDeletionRecord>) => Promise<void>): Promise<OhMyGameProjectDeletion> {
    const path = this.projectDeletionPath(projectId);
    const record = parseProjectDeletion(JSON.parse(await readPrivateFile(path)));
    if (record.projectId !== projectId || record.deletionId !== deletionId) throw new Error("OhMyGame project deletion recovery identity changed");
    projectFences.add(this.projectKey(projectId));
    const handle = this.projectDeletionHandle(record);
    await this.useProjectDeletion(handle, async (current, save) => {
      await authorizeAndFence(structuredClone(current));
      await this.inventoryProjectDeletion(current, save);
    });
    return handle;
  }

  async projectDeletionStatus(handle: OhMyGameProjectDeletion): Promise<OhMyGameProjectDeletionRecord> {
    return this.useProjectDeletion(handle, async (record) => structuredClone(record));
  }

  async readProjectDeletion(projectId: string): Promise<OhMyGameProjectDeletionRecord | undefined> {
    try {
      const record = parseProjectDeletion(JSON.parse(await readPrivateFile(this.projectDeletionPath(projectId))));
      if (record.projectId !== projectId) throw new Error("OhMyGame project deletion filename identity changed");
      return record;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async listProjectDeletions(): Promise<OhMyGameProjectDeletionRecord[]> {
    const directory = join(resolve(this.directory), "project-deletions");
    let names: string[];
    try { names = await readdir(directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    const records = [];
    for (const name of names.filter((item) => /^[a-f0-9]{64}\.json$/u.test(item))) {
      const record = parseProjectDeletion(JSON.parse(await readPrivateFile(join(directory, name))));
      if (this.projectDeletionPath(record.projectId) !== join(directory, name)) throw new Error("OhMyGame project deletion filename identity changed");
      records.push(record);
    }
    return records;
  }

  /** Native identities retained in deletion receipts cannot be adopted by a different project later. */
  async assertTranscriptNotDeleting(sessionId: string): Promise<void> {
    checkedId(sessionId, "Pi session id");
    if ((await this.listProjectDeletions()).some((record) => record.entries.some((entry) => entry.binding.piSessionId === sessionId))) {
      throw new Error("OhMyGame native Pi transcript belongs to a project deletion tombstone");
    }
  }

  /** A successful callback is a Host receipt. It must finish checkpoint/playtest shutdown and unregister project sessions. */
  async drainProjectDeletionOwner(handle: OhMyGameProjectDeletion, ownerSessionId: string,
    drain: (records: readonly OhMyGameBindingRecord[]) => Promise<void>): Promise<void> {
    await this.useProjectDeletion(handle, async (record, save) => {
      if (!record.inventoried || !["draining", "deleting"].includes(record.phase)) throw new Error("OhMyGame project is not awaiting owner drain");
      await this.waitProjectAdmissions(record.projectId);
      const entries = record.entries.filter((entry) => entry.binding.ownerSessionId === ownerSessionId);
      if (!entries.length) throw new Error("OhMyGame project deletion owner is outside its sealed inventory");
      await drain(structuredClone(entries.map((entry) => entry.binding)));
      const owner = owners.get(this.ownerKey(ownerSessionId));
      if ([...(owner?.bindings.values() ?? [])].some((item) => item.binding.projectId === record.projectId)
        || (projectOwnerFinalizations.get(this.projectOwnerKey(record.projectId, ownerSessionId)) ?? 0)) throw new Error("OhMyGame project owner still has bound sessions or unconfirmed finalization work");
      if (!this.host.assertProjectSessionClosed) throw new Error("OhMyGame Host writer closure verification is not configured");
      // Disposing the daemon adapter deliberately leaves the normal Host
      // writer alive. A project deletion must explicitly close that exact
      // writer before it can record an owner drain receipt.
      if (this.host.closeProjectSession) for (const entry of entries) await this.host.closeProjectSession(entry.binding);
      for (const entry of entries) this.host.assertProjectSessionClosed(entry.binding.piSessionId);
      record.ownerReceipts = record.ownerReceipts.filter((item) => item.ownerSessionId !== ownerSessionId);
      record.ownerReceipts.push({ ownerSessionId, hostRunId });
      delete record.error;
      await save();
    });
  }

  /** Deletes only sealed native ledgers. The project directory must still exist and remain authorized. */
  async deleteProjectLedgers(handle: OhMyGameProjectDeletion, resolveScope: (record: Readonly<OhMyGameBindingRecord>) => Promise<OhMyGameSessionScope>): Promise<void> {
    await this.useProjectDeletion(handle, async (record, save) => this.withProjectOwnershipFence(record.projectId, async () => {
      if (["ready", "project_delete_requested", "deleted"].includes(record.phase)) return;
      if (!record.inventoried) throw new Error("OhMyGame project deletion has no sealed inventory");
      const assertDrained = () => {
        if ((projectAdmissions.get(this.projectKey(record.projectId))?.count ?? 0) || (projectFinalizations.get(this.projectKey(record.projectId)) ?? 0)) throw new Error("OhMyGame project has unsettled admission or finalization work");
        for (const entry of record.entries) {
          if (!record.ownerReceipts.some((item) => item.ownerSessionId === entry.binding.ownerSessionId && item.hostRunId === hostRunId)) throw new Error("OhMyGame project requires a fresh Host owner drain receipt after restart");
          const owner = owners.get(this.ownerKey(entry.binding.ownerSessionId));
          if ([...(owner?.bindings.values() ?? [])].some((item) => item.binding.projectId === record.projectId)) throw new Error("OhMyGame project still has an authoritative bound session");
          if (!this.host.assertProjectSessionClosed) throw new Error("OhMyGame Host writer closure verification is not configured");
          this.host.assertProjectSessionClosed(entry.binding.piSessionId);
        }
      };
      assertDrained();
      const all = await this.readBindings();
      if (all.some((item) => item.projectId !== record.projectId && record.entries.some((entry) => entry.binding.piSessionId === item.piSessionId))) {
        throw new Error("OhMyGame project deletion transcript is shared by another project");
      }
      if (!this.host.deleteProjectSession) throw new Error("OhMyGame Host project ledger deletion is not configured");
      record.phase = "deleting";
      await save();
      for (const entry of record.entries) {
        const currentPath = this.recordPath({ scope: { ownerSessionId: entry.binding.ownerSessionId }, ...entry.binding });
        let current: OhMyGameBindingRecord | undefined;
        try { current = parseBindingRecord(JSON.parse(await readPrivateFile(currentPath))); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !entry.deleted) throw error; }
        if (current && !isDeepStrictEqual(current, entry.binding)) throw new Error("OhMyGame project deletion binding changed after its inventory was sealed");
        if (!entry.deleted) {
          const scope = await resolveScope(structuredClone(entry.binding));
          if (scope.ownerSessionId !== entry.binding.ownerSessionId || await realpath(scope.workspacePath) !== record.workspacePath
            || scope.resourceSnapshot.profileId !== entry.binding.profileId || scope.resourceSnapshot.packageContentHash !== entry.binding.packageContentHash) throw new Error("OhMyGame project deletion owner/package authorization changed");
          const binding = { scope, projectId: record.projectId, conversationId: entry.binding.conversationId };
          const assertCurrent = () => {
            assertDrained();
            (this.host.assertReadScope ?? this.host.assertScope).call(this.host, scope);
            this.host.assertProjectWorkspace(binding);
          };
          assertCurrent();
          await this.host.deleteProjectSession(binding, entry.binding, entry.sessionPath, async (path) => {
            if (!isAbsolute(path) || (entry.sessionPath && entry.sessionPath !== path)) throw new Error("OhMyGame project deletion transcript path changed");
            entry.sessionPath = path;
            await save();
          }, assertCurrent);
          entry.deleted = true;
          await save();
        }
        if (current) await unlink(currentPath);
      }
      record.phase = "ready";
      delete record.error;
      await save();
    }));
  }

  /** Retains a durable intent before invoking the upstream project DELETE. Missing directories alone are insufficient proof. */
  async confirmProjectDeletion(handle: OhMyGameProjectDeletion,
    deleteProject: (record: Readonly<OhMyGameProjectDeletionRecord>) => Promise<OhMyGameProjectDeletedReceipt>): Promise<void> {
    await this.useProjectDeletion(handle, async (record, save) => {
      if (record.phase === "deleted") return;
      if (!["ready", "project_delete_requested"].includes(record.phase)) throw new Error("OhMyGame project ledgers must be deleted before deleting its workspace");
      record.phase = "project_delete_requested";
      await save();
      const receipt = await deleteProject(structuredClone(record));
      if (receipt?.confirmed !== true || receipt.deletionId !== record.deletionId || receipt.projectId !== record.projectId || receipt.workspacePath !== record.workspacePath) {
        throw new Error("OhMyGame upstream project deletion has no matching explicit Host receipt");
      }
      record.phase = "deleted";
      delete record.error;
      await save();
    });
  }

  /** Call after acquiring a new Host lease. A closed generation requires this explicit renewal. */
  async registerOwner(input: OhMyGameSessionScope): Promise<void> {
    const scope = structuredClone(input);
    scope.ownerWorkspacePath = await realpath(scope.ownerWorkspacePath);
    this.authorizeOwner(scope, true);
  }

  onOwnerDrain(ownerSessionId: string, listener: (drain: OhMyGameOwnerDrain) => void): () => void {
    const key = this.ownerKey(checkedId(ownerSessionId, "owner session id"));
    const listeners = ownerListeners.get(key) ?? new Set();
    listeners.add(listener);
    ownerListeners.set(key, listeners);
    return () => { listeners.delete(listener); if (!listeners.size) ownerListeners.delete(key); };
  }

  beginOwnerDrain(ownerSessionId: string, reason: string): OhMyGameOwnerDrain {
    const owner = owners.get(this.ownerKey(ownerSessionId));
    if (!owner) throw new Error("OhMyGame owner has no authenticated lifecycle generation");
    return this.beginDrain(owner, reason);
  }

  private beginDrain(owner: OwnerRecord, reason: string): OhMyGameOwnerDrain {
    if (owner.handle) return owner.handle;
    owner.phase = "draining";
    const handle = Object.freeze({ ownerSessionId: owner.scope.ownerSessionId, generation: owner.generation, reason });
    owner.handle = handle;
    drainHandles.set(handle, owner);
    console.info("[ohmygame-broker] owner admission fenced for drain", { ownerSessionId: handle.ownerSessionId, generation: handle.generation, reason, bindings: owner.bindings.size });
    for (const listener of ownerListeners.get(owner.key) ?? []) {
      try { listener(handle); }
      catch (error) { this.failOwnerDrain(handle, error); }
    }
    return handle;
  }

  failOwnerDrain(handle: OhMyGameOwnerDrain, error: unknown): void {
    const owner = this.drainRecord(handle);
    if (owner.phase === "closed") throw new Error("A completed OhMyGame owner drain cannot be changed to a failed drain");
    owner.phase = "failed";
    owner.error = error;
    console.error("[ohmygame-broker] owner drain remains fenced after failure", { ownerSessionId: handle.ownerSessionId, generation: handle.generation, error });
  }

  retryOwnerDrain(handle: OhMyGameOwnerDrain): void {
    const owner = this.drainRecord(handle);
    if (owner.phase !== "failed") throw new Error("Only a failed OhMyGame owner drain can be retried");
    owner.phase = "draining";
    owner.error = undefined;
  }

  completeOwnerDrain(handle: OhMyGameOwnerDrain): void {
    const owner = this.drainRecord(handle);
    if (owner.phase === "closed") return;
    if (owner.phase !== "draining") throw new Error("OhMyGame owner drain has an unresolved failure");
    if (owner.bindings.size || owner.finalizations || owner.admissions) throw new Error("OhMyGame owner still has bound sessions or unconfirmed finalization/admission work");
    owner.phase = "closed";
    console.info("[ohmygame-broker] owner drain completed", { ownerSessionId: handle.ownerSessionId, generation: handle.generation });
  }

  private drainRecord(handle: OhMyGameOwnerDrain): OwnerRecord {
    const owner = drainHandles.get(handle);
    if (!owner || owner.key !== this.ownerKey(handle.ownerSessionId)) throw new Error("Invalid or foreign OhMyGame owner drain handle");
    return owner;
  }

  ownerDrainStatus(ownerSessionId: string) {
    const owner = owners.get(this.ownerKey(ownerSessionId));
    return owner ? { phase: owner.phase, generation: owner.generation, bindings: owner.bindings.size, finalizations: owner.finalizations, admissions: owner.admissions, ...(owner.error ? { error: owner.error instanceof Error ? owner.error.message : String(owner.error) } : {}) }
      : { phase: "unregistered" as const, bindings: 0, finalizations: 0, admissions: 0 };
  }

  private authorizeOwner(scope: OhMyGameSessionScope, explicitRenewal = false): OwnerRecord {
    const key = this.ownerKey(scope.ownerSessionId);
    let owner = owners.get(key);
    if (owner) owner.admissions ??= 0;
    const status = owner && this.host.ownerStatus?.(owner.scope, owner.witness);
    if (owner && owner.phase !== "closed" && status && status !== "current") {
      this.beginDrain(owner, "owner-lifecycle-changed");
    }
    if (owner && owner.phase !== "active" && !(explicitRenewal && owner.phase === "closed")) throw new Error("OhMyGame owner is draining or closed and cannot admit new work");
    this.host.assertScope(scope);
    const witness = this.host.ownerWitness?.(scope) ?? this.host;
    if (owner && owner.phase === "active" && (owner.witness !== witness || owner.scope.ownerWorkspacePath !== scope.ownerWorkspacePath
      || !isDeepStrictEqual(owner.scope.resourceSnapshot, scope.resourceSnapshot))) {
      this.beginDrain(owner, "owner-generation-replaced");
      throw new Error("The previous OhMyGame owner generation must finish draining before a new generation can start");
    }
    if (!owner || owner.phase === "closed") {
      owner = { key, witness, scope: structuredClone(scope), generation: randomUUID(), phase: "active", bindings: new Map(), finalizations: 0, admissions: 0 };
      owners.set(key, owner);
    }
    return owner;
  }

  private assertBoundAccess(owner: OwnerRecord, binding: OhMyGameConversationBinding, adapter: OhMyGameCodingSession, access: SessionAccess): void {
    const registered = owner.bindings.get(this.recordPath(binding));
    if (!registered || registered.adapter !== adapter || owner.phase === "closed") throw new Error("OhMyGame conversation no longer has its authenticated owner binding");
    const status = this.host.ownerStatus?.(owner.scope, owner.witness);
    if (status && status !== "current") this.beginDrain(owner, `owner-${status}`);
    if (access === "work") { this.assertProjectAdmission(binding.projectId); this.authorizeOwner(binding.scope); }
    else if (owner.phase === "active") this.host.assertScope(binding.scope);
    this.host.assertProjectWorkspace(binding);
  }

  /** Existing bindings only. The worker cannot supply or create an owner drain permit. */
  getBoundConversation(binding: OhMyGameConversationBinding, access: "read" | "finalize" = "read"): OhMyGameCodingSession {
    const owner = owners.get(this.ownerKey(binding.scope.ownerSessionId));
    const registered = owner?.bindings.get(this.recordPath(binding));
    if (!owner || !registered || !isDeepStrictEqual(registered.binding.scope.resourceSnapshot, binding.scope.resourceSnapshot)
      || registered.binding.scope.workspacePath !== binding.scope.workspacePath
      || registered.binding.scope.ownerWorkspacePath !== binding.scope.ownerWorkspacePath) throw new Error("OhMyGame finalization has no exact existing conversation binding");
    this.assertBoundAccess(owner, registered.binding, registered.adapter, access);
    registered.adapter.getAllTools();
    return registered.adapter;
  }

  boundConversationScope(ownerSessionId: string, projectId: string, conversationId: string): OhMyGameSessionScope {
    const owner = owners.get(this.ownerKey(ownerSessionId));
    const registered = owner?.bindings.get(this.recordPath({ scope: { ownerSessionId }, projectId, conversationId }));
    if (!registered) throw new Error("OhMyGame closing conversation has no previously authenticated scope");
    this.getBoundConversation(registered.binding, "read");
    return structuredClone(registered.binding.scope);
  }

  assertConversationExecution(binding: OhMyGameConversationBinding): void {
    const adapter = this.getBoundConversation(binding);
    const owner = owners.get(this.ownerKey(binding.scope.ownerSessionId))!;
    this.assertBoundAccess(owner, binding, adapter, "work");
  }

  acquireConversationFinalization(binding: OhMyGameConversationBinding): () => void {
    this.getBoundConversation(binding, "finalize");
    const owner = owners.get(this.ownerKey(binding.scope.ownerSessionId))!;
    owner.finalizations += 1;
    const key = this.projectKey(binding.projectId);
    projectFinalizations.set(key, (projectFinalizations.get(key) ?? 0) + 1);
    const ownerKey = this.projectOwnerKey(binding.projectId, binding.scope.ownerSessionId);
    projectOwnerFinalizations.set(ownerKey, (projectOwnerFinalizations.get(ownerKey) ?? 0) + 1);
    let released = false;
    return () => {
      if (!released) {
        released = true;
        owner.finalizations -= 1;
        const pending = projectFinalizations.get(key)! - 1;
        if (pending) projectFinalizations.set(key, pending);
        else projectFinalizations.delete(key);
        const ownerPending = projectOwnerFinalizations.get(ownerKey)! - 1;
        if (ownerPending) projectOwnerFinalizations.set(ownerKey, ownerPending);
        else projectOwnerFinalizations.delete(ownerKey);
      }
    };
  }

  /** Metadata writes reuse a bound writer or the Host's ordinary session transition lock. */
  async mutateConversationMetadata(binding: OhMyGameConversationBinding, mutation: OhMyGameMetadataMutation): Promise<string | void> {
    return this.withProjectAdmission(binding.projectId, () => this.runReferenceMutation(binding.projectId, () => this.mutateConversationMetadataAdmitted(binding, mutation)));
  }

  private async mutateConversationMetadataAdmitted(binding: OhMyGameConversationBinding, mutation: OhMyGameMetadataMutation): Promise<string | void> {
    const owner = this.authorizeOwner(binding.scope);
    if (mutation.type === "set_model") parseOhMyGameInitialSettings({ provider: mutation.provider, model: mutation.modelId });
    else if (mutation.type === "set_thinking_level") parseOhMyGameInitialSettings({ thinkingLevel: mutation.level });
    else if (mutation.type === "set_session_name") { if (typeof mutation.name !== "string" || !mutation.name.trim()) throw new Error("OhMyGame conversation name must not be empty"); }
    else if (mutation.type === "append_custom_entry") { if (!CUSTOM_ENTRIES.has(mutation.customType)) throw new Error("OhMyGame cannot append this Host metadata type"); }
    else throw new Error("Unsupported OhMyGame metadata mutation");
    const path = this.recordPath(binding);
    const assertCurrent = () => {
      if (this.authorizeOwner(binding.scope) !== owner) throw new Error("OhMyGame metadata write belongs to a retired owner generation");
      this.host.assertProjectWorkspace(binding);
      const current = parseBindingRecord(JSON.parse(readFileSync(path, "utf8")));
      if (current.ownerSessionId !== binding.scope.ownerSessionId || current.projectId !== binding.projectId || current.conversationId !== binding.conversationId
        || current.workspacePath !== binding.scope.workspacePath || current.archived || current.deletion) throw new Error("OhMyGame conversation is archived, deleting or no longer matches this metadata binding");
      return current;
    };
    const record = assertCurrent();
    owner.admissions += 1;
    try {
      const existing = owner.bindings.get(path)?.adapter;
      if (existing) {
        if (mutation.type === "set_model") await existing.setModel({ provider: mutation.provider, id: mutation.modelId });
        else if (mutation.type === "set_thinking_level") await existing.setThinkingLevel(mutation.level);
        else if (mutation.type === "set_session_name") await existing.authoritativeHostSession.send({ type: "set_session_name", name: mutation.name });
        else return existing.sessionManager.appendCustomEntry(mutation.customType, mutation.data);
        return;
      }
      if (!this.host.mutateMetadata) throw new Error("OhMyGame persistent metadata writes are not configured in this Host");
      return await this.host.mutateMetadata(binding, record.piSessionId, mutation, () => { assertCurrent(); });
    } finally { owner.admissions -= 1; }
  }

  async createConversation(scope: OhMyGameSessionScope, projectId: string, initialSettings?: OhMyGameInitialSettings): Promise<OhMyGameCodingSession> {
    const binding = await this.createPersistedConversation(scope, projectId, initialSettings);
    return this.createSession(binding, { sessionId: binding.conversationId });
  }

  /** Allocate the native Pi ledger without starting extensions, MCP or a model session. */
  async createPersistedConversation(inputScope: OhMyGameSessionScope, projectId: string, initialSettings?: OhMyGameInitialSettings): Promise<OhMyGameConversationBinding> {
    return this.withProjectAdmission(projectId, () => this.withProjectOwnershipMutation(inputScope, projectId, "create-native-conversation",
      (arm) => this.createPersistedConversationAdmitted(inputScope, projectId, initialSettings, arm)));
  }

  private async createPersistedConversationAdmitted(inputScope: OhMyGameSessionScope, projectId: string, initialSettings: OhMyGameInitialSettings | undefined, arm: () => Promise<void>): Promise<OhMyGameConversationBinding> {
    const settings = parseOhMyGameInitialSettings(initialSettings);
    const scope = structuredClone(inputScope);
    scope.workspacePath = await realpath(scope.workspacePath);
    scope.ownerWorkspacePath = await realpath(scope.ownerWorkspacePath);
    const owner = this.authorizeOwner(scope);
    checkedId(projectId, "project id");
    await this.assertProjectOwnership(scope, projectId);
    this.host.assertProjectWorkspace({ scope, projectId, conversationId: "new" });
    const packageContentHash = scope.resourceSnapshot.packageContentHash;
    if (!packageContentHash) throw new Error("OhMyGame requires a package-bound resource snapshot");
    owner.admissions += 1;
    try {
      await arm();
      const sessionId = await this.host.createPersistedSession(scope, "New conversation", settings);
      if (this.authorizeOwner(scope) !== owner) throw new Error("OhMyGame persisted conversation belongs to a retired owner generation");
      return await this.registerPersistedConversation(scope, projectId, sessionId);
    } finally { owner.admissions -= 1; }
  }

  /** Registers an already-validated native Pi ledger, including a verified historical import. */
  async registerPersistedConversation(scope: OhMyGameSessionScope, projectId: string, sessionId: string): Promise<OhMyGameConversationBinding> {
    return this.withProjectAdmission(projectId, () => this.runReferenceMutation(projectId, () => this.withProjectOwnershipMutation(scope, projectId, "register-native-conversation",
      (arm) => this.withTranscriptOwnershipFence(sessionId, () => this.registerPersistedConversationAdmitted(scope, projectId, sessionId, arm)))));
  }

  private async registerPersistedConversationAdmitted(scope: OhMyGameSessionScope, projectId: string, sessionId: string, arm: () => Promise<void>): Promise<OhMyGameConversationBinding> {
    this.authorizeOwner(scope);
    checkedId(projectId, "project id");
    checkedId(sessionId, "Pi session id");
    await this.assertProjectOwnership(scope, projectId);
    await this.assertTranscriptNotDeleting(sessionId);
    const binding = { scope, projectId, conversationId: sessionId };
    this.host.assertProjectWorkspace(binding);
    const owner = await this.findDurableOwner(projectId, sessionId);
    if (owner && owner.ownerSessionId !== scope.ownerSessionId) throw new Error("OhMyGame Pi conversation already has another durable owner");
    if ((await this.readBindings()).some((record) => record.piSessionId === sessionId
      && (record.ownerSessionId !== scope.ownerSessionId || record.projectId !== projectId || record.conversationId !== sessionId))) {
      throw new Error("OhMyGame native Pi transcript is already registered to another conversation/project");
    }
    const packageContentHash = scope.resourceSnapshot.packageContentHash;
    if (!packageContentHash) throw new Error("OhMyGame requires a package-bound resource snapshot");
    const record: OhMyGameBindingRecord = {
      version: 1, phase: "created", ownerSessionId: scope.ownerSessionId, projectId, conversationId: sessionId,
      workspacePath: scope.workspacePath, profileId: scope.resourceSnapshot.profileId, packageContentHash,
      creationSnapshotId: scope.resourceSnapshot.resourceSnapshotId, piSessionId: sessionId,
    };
    await mkdir(this.directory, { recursive: true });
    const path = this.recordPath(binding);
    let existing: OhMyGameBindingRecord | undefined;
    try { existing = parseBindingRecord(JSON.parse(await readPrivateFile(path))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (existing) {
      if (existing.piSessionId !== sessionId || existing.ownerSessionId !== scope.ownerSessionId || existing.projectId !== projectId || existing.workspacePath !== scope.workspacePath
        || existing.profileId !== record.profileId || existing.packageContentHash !== packageContentHash) throw new Error("Existing OhMyGame conversation registration conflicts with this native Pi ledger");
      return binding;
    }
    await arm();
    await writePrivateFileAtomic(path, JSON.stringify(record));
    return binding;
  }

  async listConversationBindings(scope: OhMyGameSessionScope, projectId: string): Promise<OhMyGameBindingRecord[]> {
    (this.host.assertReadScope ?? this.host.assertScope).call(this.host, scope);
    this.host.assertProjectWorkspace({ scope, projectId, conversationId: "list" });
    const records: OhMyGameBindingRecord[] = [];
    const workspacePath = await realpath(scope.workspacePath);
    for (const record of await this.readBindings()) {
      if (record.ownerSessionId === scope.ownerSessionId && record.projectId === projectId) {
        if (record.workspacePath !== workspacePath) throw new Error("OhMyGame conversation index belongs to another project workspace");
        records.push(record);
      }
    }
    return records;
  }

  /** Resolve background work by its persisted identity without activating any Pi wrappers. */
  async findDurableOwner(projectId: string, conversationId?: string): Promise<OhMyGameBindingRecord | null> {
    checkedId(projectId, "project id");
    if (conversationId !== undefined) checkedId(conversationId, "conversation id");
    const matches = (await this.readBindings()).filter((record) => record.projectId === projectId && (conversationId === undefined || record.conversationId === conversationId));
    const owners = new Set(matches.map((record) => record.ownerSessionId));
    if (owners.size > 1 || (conversationId !== undefined && matches.length > 1)) throw new Error("OhMyGame durable conversation owner is ambiguous");
    return matches[0] ?? null;
  }

  async listProjectConversationBindings(projectId: string): Promise<OhMyGameBindingRecord[]> {
    checkedId(projectId, "project id");
    return (await this.readBindings()).filter((record) => record.projectId === projectId);
  }

  async listOwnerBindings(ownerSessionId: string): Promise<OhMyGameBindingRecord[]> {
    checkedId(ownerSessionId, "owner session id");
    return (await this.readBindings()).filter((record) => record.ownerSessionId === ownerSessionId);
  }

  private readBindings(): Promise<OhMyGameBindingRecord[]> {
    return readConversationBindings(this.directory);
  }

  private recordPath(binding: { scope: Pick<OhMyGameSessionScope, "ownerSessionId">; projectId: string; conversationId: string }): string {
    return conversationBindingPath(this.directory, binding.scope.ownerSessionId, binding.projectId, binding.conversationId);
  }

  async readConversation(binding: OhMyGameConversationBinding): Promise<SessionManager> {
    (this.host.assertReadScope ?? this.host.assertScope).call(this.host, binding.scope);
    this.host.assertProjectWorkspace(binding);
    const record = parseBindingRecord(JSON.parse(await readPrivateFile(this.recordPath(binding))));
    if (record.ownerSessionId !== binding.scope.ownerSessionId || record.projectId !== binding.projectId || record.conversationId !== binding.conversationId) {
      throw new Error("Invalid OhMyGame read-only conversation binding");
    }
    if (record.profileId !== binding.scope.resourceSnapshot.profileId || record.packageContentHash !== binding.scope.resourceSnapshot.packageContentHash) throw new Error("OhMyGame transcript needs authorization for its exact persisted package/profile");
    const manager = await this.host.readSession(record.piSessionId, binding.scope);
    if (manager.getSessionId() !== record.piSessionId || await realpath(manager.getCwd()) !== record.workspacePath) throw new Error("OhMyGame read-only transcript identity/workspace changed");
    return manager;
  }

  async beginConversationDeletion(binding: OhMyGameConversationBinding, deletion: NonNullable<OhMyGameBindingRecord["deletion"]>) {
    return this.withProjectAdmission(binding.projectId, () => this.withProjectOwnershipFence(binding.projectId, async () => {
      await this.assertProjectOwnership(binding.scope, binding.projectId);
      return this.beginConversationDeletionAdmitted(binding, deletion);
    }));
  }

  private async beginConversationDeletionAdmitted(binding: OhMyGameConversationBinding, deletion: NonNullable<OhMyGameBindingRecord["deletion"]>) {
    const manager = await this.readConversation(binding);
    if (manager.getSessionFile() !== deletion.sessionPath || deletion.summary.id !== binding.conversationId) throw new Error("OhMyGame deletion transcript identity changed");
    const path = this.recordPath(binding);
    const record = parseBindingRecord(JSON.parse(await readPrivateFile(path)));
    if (!record.archived) throw new Error("Archive the conversation before deleting it");
    await writePrivateFileAtomic(path, JSON.stringify({ ...record, deletion }));
  }

  async closeConversation(binding: OhMyGameConversationBinding): Promise<void> {
    return this.withProjectAdmission(binding.projectId, () => this.closeConversationAdmitted(binding));
  }

  private async closeConversationAdmitted(binding: OhMyGameConversationBinding): Promise<void> {
    this.host.assertScope(binding.scope);
    this.host.assertProjectWorkspace(binding);
    const record = parseBindingRecord(JSON.parse(await readPrivateFile(this.recordPath(binding))));
    if (record.ownerSessionId !== binding.scope.ownerSessionId || record.projectId !== binding.projectId || record.conversationId !== binding.conversationId) throw new Error("Invalid OhMyGame close binding");
    await this.host.closeSession(record.piSessionId);
  }

  async setArchived(binding: OhMyGameConversationBinding, archived: boolean): Promise<void> {
    return this.withProjectAdmission(binding.projectId, () => this.runReferenceMutation(binding.projectId, () => this.withProjectOwnershipFence(binding.projectId, async () => {
      await this.assertProjectOwnership(binding.scope, binding.projectId);
      return this.setArchivedAdmitted(binding, archived);
    })));
  }

  private async setArchivedAdmitted(binding: OhMyGameConversationBinding, archived: boolean): Promise<void> {
    this.host.assertScope(binding.scope);
    this.host.assertProjectWorkspace(binding);
    const path = this.recordPath(binding);
    const record = parseBindingRecord(JSON.parse(await readPrivateFile(path)));
    if (record.piSessionId !== binding.conversationId || record.ownerSessionId !== binding.scope.ownerSessionId || record.projectId !== binding.projectId) throw new Error("Invalid OhMyGame archive binding");
    if (record.deletion) throw new Error("OhMyGame conversation deletion is pending; retry its deletion before changing archive state");
    await writePrivateFileAtomic(path, JSON.stringify({ ...record, archived }));
  }

  async forgetConversationBinding(binding: OhMyGameConversationBinding): Promise<void> {
    return this.withProjectAdmission(binding.projectId, () => this.withProjectOwnershipFence(binding.projectId, async () => {
      await this.assertProjectOwnership(binding.scope, binding.projectId);
      return this.forgetConversationBindingAdmitted(binding);
    }));
  }

  private async forgetConversationBindingAdmitted(binding: OhMyGameConversationBinding): Promise<void> {
    this.host.assertScope(binding.scope);
    this.host.assertProjectWorkspace(binding);
    await unlink(this.recordPath(binding));
  }

  async createSession(binding: OhMyGameConversationBinding, adoption?: { sessionId?: string; inherited?: boolean; allowArchived?: boolean }): Promise<OhMyGameCodingSession> {
    return this.withProjectAdmission(binding.projectId, () => this.withProjectOwnershipMutation(binding.scope, binding.projectId, "start-or-adopt-conversation",
      (arm) => this.createSessionAdmitted(binding, adoption, arm)));
  }

  private async createSessionAdmitted(binding: OhMyGameConversationBinding, adoption: { sessionId?: string; inherited?: boolean; allowArchived?: boolean } | undefined, arm: () => Promise<void>): Promise<OhMyGameCodingSession> {
    const scope = structuredClone(binding.scope);
    this.host.assertScope(scope);
    const ownerSessionId = checkedId(scope.ownerSessionId, "owner session id");
    const projectId = checkedId(binding.projectId, "project id");
    const conversationId = checkedId(binding.conversationId, "conversation id");
    const durableOwner = await this.findDurableOwner(projectId, conversationId);
    if (durableOwner && durableOwner.ownerSessionId !== ownerSessionId) throw new Error("OhMyGame conversation already belongs to another durable Host owner");
    const workspacePath = await realpath(scope.workspacePath);
    scope.workspacePath = workspacePath;
    scope.ownerWorkspacePath = await realpath(scope.ownerWorkspacePath);
    const owner = this.authorizeOwner(scope);
    await this.assertProjectOwnership(scope, projectId);
    const snapshot = scope.resourceSnapshot;
    const packageContentHash = snapshot.packageContentHash;
    if (!packageContentHash) throw new Error("OhMyGame requires a package-bound resource snapshot");
    const hash = createHash("sha256").update(JSON.stringify([ownerSessionId, projectId, conversationId])).digest("hex");
    const recordPath = join(resolve(this.directory), `${hash}.json`);
    const admissionKey = join(resolve(this.directory), `conversation-${createHash("sha256").update(JSON.stringify([projectId, conversationId])).digest("hex")}`);
    const identity = JSON.stringify([ownerSessionId, projectId, conversationId, workspacePath, snapshot.profileId, snapshot.packageContentHash]);
    const validate = () => {
      this.assertProjectAdmission(projectId);
      this.authorizeOwner(scope);
      this.host.assertProjectWorkspace({ scope, projectId, conversationId });
    };
    validate();
    const authorizedBinding = { ...binding, scope, projectId, conversationId,
      ...(binding.capabilityDescriptor ? { capabilityDescriptor: Object.freeze({ ...binding.capabilityDescriptor }) } : {}) };
    if (binding.capabilityDescriptor && !this.host.prepareSession) throw new Error("OhMyGame project capabilities require a configured Host preparation hook");
    const previous = registry.sessions.get(recordPath);
    if (previous && binding.capabilityDescriptor && this.host.prepareSession) {
      owner.admissions += 1;
      try { await this.host.prepareSession(previous.adapter.sessionId, authorizedBinding); }
      finally { owner.admissions -= 1; }
    }
    const existing = registry.sessions.get(recordPath);
    if (existing) {
      if (existing.identity !== identity) throw new Error("OhMyGame conversation binding differs from the active workspace/package");
      validate();
      // Reading through the adapter also validates its original authorization.
      try {
        existing.adapter.getAllTools();
        return existing.adapter;
      } catch (error) {
        console.warn("[ohmygame-broker] replacing an invalidated conversation adapter", { ownerSessionId, projectId, conversationId, error });
        await existing.adapter.dispose();
      }
    }
    const pending = registry.pending.get(admissionKey);
    if (pending) { await pending; return this.createSession(binding); }
    owner.admissions += 1;
    const starting = (async () => {
      await mkdir(this.directory, { recursive: true });
      let record: OhMyGameBindingRecord;
      try {
        record = parseBindingRecord(JSON.parse(await readPrivateFile(recordPath)));
        if (record.version !== 1 || !["created", "bound"].includes(record.phase) || typeof record.piSessionId !== "string" || !record.piSessionId
          || record.ownerSessionId !== ownerSessionId || record.projectId !== projectId || record.conversationId !== conversationId
          || record.workspacePath !== workspacePath || record.profileId !== snapshot.profileId || record.packageContentHash !== snapshot.packageContentHash) {
          throw new Error("OhMyGame conversation binding does not match its authenticated workspace and package");
        }
        if (adoption?.sessionId && record.piSessionId !== adoption.sessionId) throw new Error("OhMyGame adoption conflicts with its persisted Pi identity");
        if (record.archived && !adoption?.allowArchived) throw new Error("OhMyGame conversation is archived");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        validate();
        let piSessionId = adoption?.sessionId;
        if (!piSessionId) { await arm(); piSessionId = await this.host.createPersistedSession(scope, `OhMyGame ${conversationId}`); }
        record = {
          version: 1, phase: "created", ownerSessionId, projectId, conversationId, workspacePath,
          profileId: snapshot.profileId, packageContentHash,
          creationSnapshotId: snapshot.resourceSnapshotId,
          piSessionId,
        };
        await this.withTranscriptOwnershipFence(record.piSessionId, async () => {
          await this.assertTranscriptNotDeleting(record.piSessionId);
          if ((await this.readBindings()).some((other) => other.piSessionId === record.piSessionId
            && (other.ownerSessionId !== ownerSessionId || other.projectId !== projectId || other.conversationId !== conversationId))) {
            throw new Error("OhMyGame native Pi transcript is already registered to another conversation/project");
          }
          await arm();
          await writePrivateFileAtomic(recordPath, JSON.stringify(record));
        });
      }
      await this.assertTranscriptNotDeleting(record.piSessionId);
      validate();
      await this.host.prepareSession?.(record.piSessionId, authorizedBinding);
      const session = await this.host.startSession(record.piSessionId);
      await session.waitUntilReady();
      this.host.assertSession(session, scope);
      try {
        if (this.authorizeOwner(scope) !== owner) throw new Error("OhMyGame session startup belongs to a retired owner generation");
      }
      catch (error) {
        try { await this.host.closeSession(record.piSessionId); }
        catch (cleanup) { throw new AggregateError([error, cleanup], "OhMyGame owner closed during session startup and cleanup is unconfirmed"); }
        throw error;
      }
      const durableIdentity = {
        ownerSessionId, projectId, conversationId, workspacePath,
        profileId: record.profileId, packageContentHash: record.packageContentHash,
      };
      const markers = session.inner.sessionManager.getEntries().filter((entry) => entry.type === "custom" && entry.customType === HOST_BINDING_ENTRY);
      const marker = markers.at(-1);
      const markerMatches = marker?.type === "custom" && isDeepStrictEqual(marker.data, durableIdentity);
      if (marker && !markerMatches && !(record.phase === "created" && adoption?.inherited)) {
        throw new Error("OhMyGame Pi transcript belongs to another conversation binding");
      }
      if (!markerMatches) {
        if (record.phase === "bound") throw new Error("OhMyGame Pi transcript is missing its durable conversation binding");
        session.inner.sessionManager.appendCustomEntry(HOST_BINDING_ENTRY, durableIdentity);
      }
      if (record.phase !== "bound") {
        record.phase = "bound";
        await writePrivateFileAtomic(recordPath, JSON.stringify(record));
      }
      const adapter = new OhMyGameCodingSession(session, (current, access) => {
        this.assertBoundAccess(owner, authorizedBinding, adapter, access);
        this.host.assertSession(current, scope);
      }, () => {
        if (registry.sessions.get(recordPath)?.adapter === adapter) registry.sessions.delete(recordPath);
        if (owner.bindings.get(recordPath)?.adapter === adapter) owner.bindings.delete(recordPath);
        this.host.onConversationDisposed?.(record.piSessionId, authorizedBinding);
      }, async () => {
        const current = await this.host.startSession(record.piSessionId);
        await current.waitUntilReady();
        return current;
      });
      owner.bindings.set(recordPath, { binding: authorizedBinding, adapter });
      registry.sessions.set(recordPath, { identity, adapter });
      console.info("[ohmygame-broker] conversation session ready", {
        ownerSessionId, projectId, conversationId, piSessionId: session.sessionId,
        creationSnapshotId: record.creationSnapshotId,
      });
      return adapter;
    })();
    registry.pending.set(admissionKey, starting);
    try { return await starting; }
    finally {
      owner.admissions -= 1;
      if (registry.pending.get(admissionKey) === starting) registry.pending.delete(admissionKey);
    }
  }
}
