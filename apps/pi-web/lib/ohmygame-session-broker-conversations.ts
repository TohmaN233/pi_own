import { unlink } from "node:fs/promises";
import { realpathSync } from "node:fs";
import type { SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "../../../packages/harness-contracts/src/index.ts";
import {
  OhMyGameSessionBroker, type OhMyGameCodingSession, type OhMyGameMetadataMutation, type OhMyGameSessionScope,
} from "./ohmygame-session-broker";
import { invalidateSessionListCache, invalidateSessionManagerCache, invalidateSessionPathCache } from "./session-reader";
import { importOhMyGameTranscript } from "./ohmygame-session-broker-import";

export interface OhMyGameConversationProject { id: string; workspacePath: string }
export interface OhMyGameStoredConversation {
  sessionPath: string;
  summary: {
    id: string; projectId: string; title: string; createdAt: string; updatedAt: string; messageCount: number;
  };
}

export interface OhMyGameConversationStoreOptions {
  broker: OhMyGameSessionBroker;
  /** Resolves a live request lease or the exact persisted owner of a background conversation. */
  resolveScope(request: {
    ownerSessionId?: string; project: OhMyGameConversationProject; conversationId?: string;
    readOnlyAggregate?: boolean;
  }): Promise<OhMyGameSessionScope>;
  onTranscriptDeleted?(sessionId: string, sessionPath: string): void | Promise<void>;
  authorizeLegacyTranscript?(request: { ownerSessionId: string; projectId: string; sourcePath: string }): Promise<{ sourcePath: string; assertCurrent(): void }>;
}

const MANAGER_READS = new Set([
  "getBranch", "getEntries", "buildSessionContext", "getHeader", "getSessionId", "getSessionFile",
  "getSessionName", "getEntry", "getLeafId", "getCwd", "getSessionDir", "isPersisted",
]);
const MANAGER_WRITES = new Set([
  "appendCustomEntry", "appendModelChange", "appendThinkingLevelChange", "branch",
]);

function title(text: string): string {
  const normalized = text.replace(/\s+/gu, " ").trim();
  const characters = [...normalized];
  return characters.length <= 80 ? normalized : `${characters.slice(0, 77).join("")}...`;
}

/** Every conversation operation resolves the same Host writer, including background metadata writes. */
export class OhMyGameHostConversationStore {
  private readonly mutations = new Map<string, Promise<unknown>>();
  constructor(private readonly options: OhMyGameConversationStoreOptions) {}

  async invoke(payload: { sessionId?: string; operation: string; args: unknown[] }, activeOwnerSessionIds?: readonly string[]): Promise<unknown> {
    if (!payload || typeof payload.operation !== "string" || !Array.isArray(payload.args)) throw new Error("Invalid OhMyGame conversation store request");
    const [inputProject, ...args] = payload.args;
    const project = inputProject as OhMyGameConversationProject;
    if (!project || typeof project.id !== "string" || !project.id || typeof project.workspacePath !== "string") throw new Error("Invalid OhMyGame project record");
    const stored = args[0] as OhMyGameStoredConversation | undefined;
    const conversationId = typeof args[0] === "string" ? args[0] : stored?.summary?.id;
    if (stored?.summary && stored.summary.projectId !== project.id) throw new Error("OhMyGame conversation belongs to another project");
    // Background callbacks do not always retain the HTTP request scope. Resolve
    // their owner from the persisted conversation, never from a worker claim.
    const durable = !payload.sessionId && activeOwnerSessionIds
      ? await this.options.broker.findDurableOwner(project.id, conversationId) : null;
    const trustedOwner = payload.sessionId ?? durable?.ownerSessionId;
    if (activeOwnerSessionIds && (!trustedOwner || !activeOwnerSessionIds.includes(trustedOwner))) {
      throw new Error("OhMyGame conversation operation has no active authenticated Host owner");
    }

    // During shutdown only an already bound conversation can finish its
    // current turn. Do not reopen it or authorize fresh work in this path.
    const ownerPhase = trustedOwner && this.options.broker.ownerDrainStatus(trustedOwner).phase;
    if (trustedOwner && conversationId && (this.options.broker.isProjectDeleting(project.id)
      || (ownerPhase !== "active" && ownerPhase !== "unregistered"))) {
      const method = payload.operation === "manager" ? args[1] : undefined;
      const methodArgs = args.slice(2);
      const data = methodArgs[1];
      const finalPlan = method === "appendCustomEntry" && methodArgs[0] === "ohmygame-plan"
        && data && typeof data === "object" && ["normal", "awaiting_approval"].includes(String(Reflect.get(data, "mode")));
      const finalEntry = method === "appendCustomEntry" && ["ohmygame-turn-end", "ohmygame-agent-error"].includes(String(methodArgs[0]));
      if (method !== "getBranch" && method !== "buildSessionContext" && !finalPlan && !finalEntry) {
        throw new Error("OhMyGame owner is closing and cannot admit this conversation operation");
      }
      const scope = this.options.broker.boundConversationScope(trustedOwner, project.id, conversationId);
      if (realpathSync(project.workspacePath) !== scope.workspacePath) throw new Error("OhMyGame closing project workspace changed");
      const bound = { scope, projectId: project.id, conversationId };
      const release = this.options.broker.acquireConversationFinalization(bound);
      try {
        const opened = this.options.broker.getBoundConversation(bound, "finalize");
        if (stored?.sessionPath && stored.sessionPath !== opened.boundTranscriptPath()) throw new Error("OhMyGame closing conversation path changed");
        return Reflect.apply(Reflect.get(opened.sessionManager, method as string), opened.sessionManager, methodArgs);
      } finally { release(); }
    }
    const scope = await this.options.resolveScope({ ownerSessionId: payload.sessionId, project, conversationId });
    if (activeOwnerSessionIds && !activeOwnerSessionIds.includes(scope.ownerSessionId)) throw new Error("OhMyGame resolved an owner outside the active Host leases");
    const binding = (id: string) => ({ scope, projectId: project.id, conversationId: id });
    const records = async () => this.options.broker.listConversationBindings(scope, project.id);
    const find = async (id: string, archived = false) => (await records()).find((item) => item.conversationId === id && Boolean(item.archived) === archived);
    const session = async (id = conversationId, archived = false): Promise<OhMyGameCodingSession> => {
      if (!id || !await find(id, archived)) throw new Error("OhMyGame conversation is missing from its authenticated Host project");
      return this.options.broker.createSession(binding(id), { allowArchived: archived });
    };
    const inspect = async (id = conversationId, archived = false) => {
      if (!id || !await find(id, archived)) throw new Error("OhMyGame conversation is missing from its authenticated Host project");
      const manager = await this.options.broker.readConversation(binding(id));
      if (stored?.sessionPath && manager.getSessionFile() !== stored.sessionPath) throw new Error("OhMyGame conversation path differs from its authoritative Host transcript");
      return manager;
    };
    const mutate = async (mutation: OhMyGameMetadataMutation) => {
      await inspect();
      if (!conversationId) throw new Error("OhMyGame metadata requires a conversation identity");
      return this.options.broker.mutateConversationMetadata(binding(conversationId), mutation);
    };
    const list = async (archived: boolean) => {
      const summaries = [];
      for (const record of (await records()).filter((entry) => Boolean(entry.archived) === archived)) {
        if (record.deletion) { summaries.push(record.deletion.summary); continue; }
        summaries.push(this.describeManager(project.id, await inspect(record.conversationId, archived)).summary);
      }
      return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    };
    const projectReaders = async function* (options: OhMyGameConversationStoreOptions) {
      for (const record of await options.broker.listProjectConversationBindings(project.id)) {
        if (record.workspacePath !== scope.workspacePath) throw new Error("Shared OhMyGame project has ambiguous workspace bindings");
        const ownerScope = await options.resolveScope({ ownerSessionId: record.ownerSessionId, project, conversationId: record.conversationId, readOnlyAggregate: true });
        if (ownerScope.ownerSessionId !== record.ownerSessionId || ownerScope.workspacePath !== record.workspacePath) throw new Error("Cannot authorize every owner of the shared OhMyGame project");
        yield { record, manager: record.deletion ? null : await options.broker.readConversation({ scope: ownerScope, projectId: project.id, conversationId: record.conversationId }) };
      }
    };
    switch (payload.operation) {
      case "forget": return undefined;
      case "create": {
        if (!payload.sessionId) throw new Error("Creating an OhMyGame conversation requires an active authenticated request lease");
        const model = args[0] as { provider?: unknown; id?: unknown } | undefined;
        if (model !== undefined && (!model || typeof model.provider !== "string" || typeof model.id !== "string")) throw new Error("Invalid OhMyGame initial model");
        if (args[1] !== undefined && typeof args[1] !== "string") throw new Error("Invalid OhMyGame initial reasoning level");
        const createdBinding = await this.options.broker.createPersistedConversation(scope, project.id, {
          ...(model ? { provider: model.provider as string, model: model.id as string } : {}),
          ...(typeof args[1] === "string" ? { thinkingLevel: args[1] as ThinkingLevel } : {}),
        });
        const manager = await this.options.broker.readConversation(createdBinding);
        return this.describeManager(project.id, manager);
      }
      case "importLegacy": {
        return this.options.broker.withProjectAdmission(project.id, async () => {
          if (!payload.sessionId || !this.options.authorizeLegacyTranscript) throw new Error("Historical OhMyGame import requires an authenticated request and Host source authorization");
          const paths = args[0];
          if (!Array.isArray(paths) || paths.some((path) => typeof path !== "string")) throw new Error("Invalid OhMyGame historical transcript list");
          const imported = [];
          for (const sourcePath of paths) {
            const ticket = await this.options.authorizeLegacyTranscript({ ownerSessionId: scope.ownerSessionId, projectId: project.id, sourcePath });
            const id = await importOhMyGameTranscript({
              broker: this.options.broker, scope, projectId: project.id, sourcePath,
              authorizeSource(path) {
                ticket.assertCurrent();
                if (path !== ticket.sourcePath) throw new Error("OhMyGame historical transcript changed after authorization");
              },
            });
            imported.push(id);
          }
          return imported;
        });
      }
      case "list": return list(false);
      case "archived": return list(true);
      case "sessionFiles": {
        const paths = [];
        for await (const { record, manager } of projectReaders(this.options)) {
          if (record.deletion) continue;
          const path = manager!.getSessionFile();
          if (!path) throw new Error("OhMyGame conversation is missing its authoritative transcript path");
          paths.push(path);
        }
        return paths;
      }
      case "referencedSnapshots": {
        const found = new Set<string>();
        const collect = (value: unknown) => {
          if (typeof value === "string" && /^[a-f0-9]{40}$/u.test(value)) found.add(value);
          else if (value && typeof value === "object") for (const item of Object.values(value)) collect(item);
        };
        for await (const { record, manager } of projectReaders(this.options)) {
          if (record.deletion) throw new Error("Complete the pending conversation deletion before pruning workspace snapshots");
          for (const entry of manager!.getEntries()) {
            if (entry.type === "custom" && entry.customType.startsWith("ohmygame-")) collect(entry.data);
          }
        }
        return [...found];
      }
      case "get": return conversationId && await find(conversationId) ? this.describeManager(project.id, await inspect()) : undefined;
      case "openSession": case "viewSession": {
        const opened = await inspect();
        return { id: opened.getSessionId() };
      }
      case "manager": {
        const method = args[1];
        const methodArgs = args.slice(2);
        if (typeof method !== "string") throw new Error("Invalid OhMyGame session manager method");
        if (MANAGER_READS.has(method)) {
          const manager = await inspect();
          return Reflect.apply(Reflect.get(manager, method), manager, methodArgs);
        }
        if (MANAGER_WRITES.has(method)) {
          if (method === "appendCustomEntry") {
            if (typeof methodArgs[0] !== "string") throw new Error("Invalid OhMyGame custom entry type");
            return mutate({ type: "append_custom_entry", customType: methodArgs[0], data: methodArgs[1] });
          }
          if (method === "appendModelChange") {
            if (typeof methodArgs[0] !== "string" || typeof methodArgs[1] !== "string") throw new Error("Invalid OhMyGame model change");
            return mutate({ type: "set_model", provider: methodArgs[0], modelId: methodArgs[1] });
          }
          if (method === "appendThinkingLevelChange") {
            if (typeof methodArgs[0] !== "string") throw new Error("Invalid OhMyGame reasoning level");
            return mutate({ type: "set_thinking_level", level: methodArgs[0] as ThinkingLevel });
          }
          const opened = await session();
          return Reflect.apply(Reflect.get(opened.sessionManager, method), opened.sessionManager, methodArgs);
        }
        throw new Error(`OhMyGame Host session manager operation '${method}' is unsupported`);
      }
      case "model": {
        const model = (await inspect()).buildSessionContext().model;
        return model ? { provider: model.provider, id: model.modelId } : undefined;
      }
      case "setModel": {
        const model = args[1] as { provider?: unknown; id?: unknown } | undefined;
        if (!model || typeof model.provider !== "string" || typeof model.id !== "string") throw new Error("Invalid OhMyGame model selection");
        await mutate({ type: "set_model", provider: model.provider, modelId: model.id });
        return undefined;
      }
      case "reasoningLevel": return (await inspect()).buildSessionContext().thinkingLevel;
      case "setReasoningLevel": {
        if (typeof args[1] !== "string") throw new Error("Invalid OhMyGame reasoning level");
        await mutate({ type: "set_thinking_level", level: args[1] as ThinkingLevel });
        return undefined;
      }
      case "nativeReasoningLevel": {
        const model = args[1] as { provider: string; id: string };
        const entry = (await inspect()).getBranch().findLast((item) => item.type === "custom" && item.customType === "ohmygame-native-reasoning");
        const data = entry?.type === "custom" ? entry.data as { version?: number; provider?: string; model?: string; level?: string } : undefined;
        return data?.version === 1 && data.provider === model.provider && data.model === model.id ? data.level : undefined;
      }
      case "setNativeReasoningLevel": {
        const model = args[1] as { provider: string; id: string };
        if (!model || typeof model.provider !== "string" || typeof model.id !== "string" || typeof args[2] !== "string") throw new Error("Invalid OhMyGame native reasoning selection");
        await mutate({ type: "append_custom_entry", customType: "ohmygame-native-reasoning", data: { version: 1, provider: model.provider, model: model.id, level: args[2] } });
        return undefined;
      }
      case "planState": {
        const entry = (await inspect()).getBranch().findLast((item) => item.type === "custom" && item.customType === "ohmygame-plan");
        const state = entry?.type === "custom" ? entry.data as { mode?: string; plan?: unknown } : undefined;
        if (!state || !["normal", "planning", "awaiting_approval", "executing"].includes(state.mode ?? "")) return { mode: "normal" };
        if (state.mode === "planning" || state.mode === "executing") return state.plan ? { mode: "awaiting_approval", plan: state.plan } : { mode: "normal" };
        return state;
      }
      case "accountProfiles": case "accountProfileId": {
        const profiles: Record<string, string> = {};
        for (const entry of (await inspect()).getEntries()) {
          const data = entry.type === "custom" && entry.customType === "ohmygame-account-profile" ? entry.data as { version?: number; runtime?: string; profileId?: string } : undefined;
          if (data?.version === 1 && typeof data.runtime === "string" && typeof data.profileId === "string") profiles[data.runtime] = data.profileId;
        }
        return payload.operation === "accountProfileId" ? profiles[String(args[1])] ?? "system" : profiles;
      }
      case "setAccountProfile": {
        if (typeof args[1] !== "string" || typeof args[2] !== "string") throw new Error("Invalid OhMyGame account profile");
        await mutate({ type: "append_custom_entry", customType: "ohmygame-account-profile", data: { version: 1, runtime: args[1], profileId: args[2] } });
        return undefined;
      }
      case "lastResponse": return this.lastResponse((await inspect()).getBranch());
      case "setInitialTitle": return this.serially(scope.ownerSessionId, project.id, conversationId, async () => {
        const current = (await inspect()).getSessionName();
        if (current && current !== "New conversation") return undefined;
        const normalized = title(String(args[1]));
        if (!normalized) return undefined;
        await mutate({ type: "set_session_name", name: normalized });
        return this.describeManager(project.id, await inspect()).summary;
      });
      case "rename": return this.serially(scope.ownerSessionId, project.id, conversationId, async () => {
        if (!conversationId || !await find(conversationId)) return undefined;
        const normalized = title(String(args[1]));
        if (!normalized) throw new Error("Conversation title must not be empty");
        await mutate({ type: "set_session_name", name: normalized });
        return this.describeManager(project.id, await inspect()).summary;
      });
      case "archive": return this.serially(scope.ownerSessionId, project.id, conversationId, () => this.options.broker.withProjectAdmission(project.id, async () => {
        if (!conversationId || !await find(conversationId)) return false;
        await inspect();
        await this.options.broker.closeConversation(binding(conversationId));
        await this.options.broker.setArchived(binding(conversationId), true);
        return true;
      }));
      case "unarchive": return this.serially(scope.ownerSessionId, project.id, conversationId, () => this.options.broker.withProjectAdmission(project.id, async () => {
        if (!conversationId || !await find(conversationId, true)) return undefined;
        await this.options.broker.setArchived(binding(conversationId), false);
        return this.describeManager(project.id, await inspect()).summary;
      }));
      case "deleteArchived": return this.serially(scope.ownerSessionId, project.id, conversationId, () => this.options.broker.withProjectAdmission(project.id, () => this.options.broker.withProjectOwnershipFence(project.id, async () => {
        await this.options.broker.assertProjectOwnership(scope, project.id);
        if (!conversationId) return false;
        const record = await find(conversationId, true);
        if (!record) return false;
        return this.options.broker.withTranscriptOwnershipFence(record.piSessionId, async () => {
          const deletion = record.deletion ?? this.describeManager(project.id, await inspect(conversationId, true));
          if (!record.deletion) await this.options.broker.beginConversationDeletion(binding(conversationId), deletion);
          await this.options.broker.closeConversation(binding(conversationId));
          const sessionPath = deletion.sessionPath;
          try { await unlink(sessionPath); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            console.info("[ohmygame-broker] completing the recorded deletion of an already-removed transcript", { conversationId, sessionPath });
          }
          invalidateSessionListCache();
          invalidateSessionManagerCache(sessionPath);
          invalidateSessionPathCache(conversationId);
          await this.options.onTranscriptDeleted?.(conversationId, sessionPath);
          await this.options.broker.forgetConversationBinding(binding(conversationId));
          return true;
        });
      })));
      case "branch": return this.serially(scope.ownerSessionId, project.id, conversationId, () => this.options.broker.withProjectAdmission(project.id, () => this.options.broker.withProjectOwnershipMutation(scope, project.id, "branch-conversation", async (arm) => {
        await this.options.broker.assertProjectOwnership(scope, project.id);
        const opened = await session();
        const wrapper = opened.authoritativeHostSession;
        if (wrapper.isRunning()) throw new Error("Wait for the agent to finish before branching");
        const entryId = args[1];
        const entry = wrapper.inner.sessionManager.getBranch().find((item) => item.id === entryId);
        if (entry?.type !== "message" || entry.message.role !== "assistant" || !["stop", "length"].includes(entry.message.stopReason)
          || !entry.message.content.some((block) => block.type === "text" && block.text.trim())) throw new Error("Choose a completed agent response on the current conversation branch");
        await arm();
        const fork = await wrapper.send({ type: "fork_branch", entryId }) as { cancelled: boolean; newSessionId?: string };
        if (fork.cancelled || !fork.newSessionId) throw new Error("Host cancelled conversation branching");
        const child = await this.options.broker.createSession(binding(fork.newSessionId), { sessionId: fork.newSessionId, inherited: true });
        child.sessionManager.appendCustomEntry("ohmygame-plan", { mode: "normal" });
        await child.authoritativeHostSession.send({ type: "set_session_name", name: title(`${this.describe(project.id, opened).summary.title.slice(0, 71)} (branch)`) });
        return this.describe(project.id, child);
      })));
      default: throw new Error(`OhMyGame conversation operation '${payload.operation}' is unsupported`);
    }
  }

  private describe(projectId: string, session: OhMyGameCodingSession): OhMyGameStoredConversation {
    return this.describeManager(projectId, session.authoritativeHostSession.inner.sessionManager);
  }

  private describeManager(projectId: string, manager: SessionManager): OhMyGameStoredConversation {
    const header = manager.getHeader();
    if (!header) throw new Error("OhMyGame Host conversation has no session header");
    const sessionPath = manager.getSessionFile();
    if (!sessionPath) throw new Error("OhMyGame Host conversation has no persisted transcript path");
    const branch = manager.getBranch();
    return {
      sessionPath,
      summary: {
        id: manager.getSessionId(), projectId, title: manager.getSessionName() || "New conversation",
        createdAt: header.timestamp, updatedAt: branch.at(-1)?.timestamp ?? header.timestamp,
        messageCount: branch.filter((entry) => entry.type === "message" && ["user", "assistant"].includes(entry.message.role)).length,
      },
    };
  }

  private lastResponse(branch: SessionEntry[]) {
    const index = branch.findLastIndex((entry) => entry.type === "message" && entry.message.role === "assistant" && Boolean(entry.message.usage?.output));
    const entry = branch[index];
    if (entry?.type !== "message" || entry.message.role !== "assistant") return undefined;
    const { usage, timestamp } = entry.message;
    const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
    const seconds = (Date.parse(entry.timestamp) - timestamp) / 1000;
    return {
      outputTokens: usage.output,
      ...(seconds >= 0.5 ? { tokensPerSecond: Math.round(usage.output / seconds) } : {}),
      ...(prompt > 0 ? { cacheHitPercent: Math.round((usage.cacheRead / prompt) * 100) } : {}),
      ...(branch.slice(index + 1).some((item) => item.type === "compaction") ? {} : { contextTokens: prompt + usage.output }),
    };
  }

  private async serially<T>(owner: string, project: string, conversation: string | undefined, action: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([owner, project, conversation]);
    const previous = this.mutations.get(key);
    const current = previous ? previous.then(action, action) : action();
    this.mutations.set(key, current);
    try { return await current; }
    finally { if (this.mutations.get(key) === current) this.mutations.delete(key); }
  }
}
