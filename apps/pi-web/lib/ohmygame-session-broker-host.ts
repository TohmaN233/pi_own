import { constants, realpathSync } from "node:fs";
import { copyFile, lstat, readFile, realpath, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { MODE_PACK_BINDING_CUSTOM_TYPE, prepareModePackSessionBinding, recoverModePackBindingHistory } from "../../../packages/mode-pack-host/src/index.ts";
import {
  closingRpcSessionWait, createPersistedGenericSession, getLiveModePackSnapshot, getRpcSession, resolveSavedModeSettings, startRpcSession, withModePackSessionMetadataTransition,
} from "./rpc-manager";
import { invalidateSessionListCache, invalidateSessionManagerCache, invalidateSessionPathCache, openSessionManager, resolveSessionPath } from "./session-reader";
import { writePrivateFileAtomic } from "./atomic-file";
import { ohMyGamePermissionProjection } from "./ohmygame-capabilities";
import {
  OhMyGameSessionBroker, parseOhMyGameInitialSettings, type OhMyGameBrokerHost, type OhMyGameConversationBinding, type OhMyGameHostSession,
} from "./ohmygame-session-broker";

/** Called only after the package dispatcher authenticates its conversation/snapshot lease. */
export function createHostOhMyGameSessionBroker(options: {
  authorizeProjectWorkspace(binding: OhMyGameConversationBinding): void;
  prepareSession?(sessionId: string, binding: OhMyGameConversationBinding): Promise<void>;
  onConversationDisposed?(sessionId: string, binding: OhMyGameConversationBinding): void;
  withProjectReferenceMutation?<T>(projectId: string, work: () => Promise<T>): Promise<T>;
  assertProjectOwnership?: OhMyGameBrokerHost["assertProjectOwnership"];
  reconcileProjectOwnershipIntent?: OhMyGameBrokerHost["reconcileProjectOwnershipIntent"];
}): OhMyGameSessionBroker {
  if (typeof options?.authorizeProjectWorkspace !== "function") throw new Error("OhMyGame requires Host authorization of the daemon's project workspace");
  const permissionPins = new Map<string, { projection: string; descriptorId?: string }>();
  const preparedDescriptors = new Map<string, string | undefined>();
  const host: OhMyGameBrokerHost = {
    assertScope(scope) {
      const owner = getRpcSession(scope.ownerSessionId);
      if (!owner?.isAlive() || realpathSync(owner.cwd) !== realpathSync(scope.ownerWorkspacePath)
        || !isDeepStrictEqual(getLiveModePackSnapshot(scope.ownerSessionId), scope.resourceSnapshot)) {
        throw new Error("OhMyGame owner authorization is stale or belongs to another workspace/snapshot");
      }
    },
    ownerWitness(scope) {
      host.assertScope(scope);
      return getRpcSession(scope.ownerSessionId)!;
    },
    ownerStatus(scope, witness) {
      const current = getRpcSession(scope.ownerSessionId);
      if (current !== witness) return current ? "replaced" : "missing";
      if (!current.isAlive()) return "closing";
      if (realpathSync(current.cwd) !== realpathSync(scope.ownerWorkspacePath)
        || !isDeepStrictEqual(getLiveModePackSnapshot(scope.ownerSessionId), scope.resourceSnapshot)) return "changed";
      return "current";
    },
    assertReadScope(scope) {
      const owner = getRpcSession(scope.ownerSessionId);
      const manager = owner?.inner.sessionManager ?? (scope.ownerSessionFile ? openSessionManager(scope.ownerSessionFile) : null);
      if (!manager || manager.getSessionId() !== scope.ownerSessionId || realpathSync(manager.getCwd()) !== realpathSync(scope.ownerWorkspacePath)) {
        throw new Error("OhMyGame cannot verify the dormant owner's exact Host transcript");
      }
      const recovery = recoverModePackBindingHistory(manager.getEntries(), scope.ownerSessionId);
      const snapshot = (recovery.current ?? recovery.inherited)?.snapshot;
      if (!isDeepStrictEqual(snapshot, scope.resourceSnapshot)) throw new Error("OhMyGame read-only owner snapshot authorization is stale");
    },
    assertProjectWorkspace: options.authorizeProjectWorkspace,
    withProjectReferenceMutation: options.withProjectReferenceMutation,
    assertProjectOwnership: options.assertProjectOwnership,
    reconcileProjectOwnershipIntent: options.reconcileProjectOwnershipIntent,
    prepareSession: options.prepareSession ? async (id, binding) => {
      await options.prepareSession!(id, binding);
      preparedDescriptors.set(id, binding.capabilityDescriptor?.id);
    } : undefined,
    onConversationDisposed(id, binding) {
      const descriptorId = binding.capabilityDescriptor?.id;
      if (permissionPins.get(id)?.descriptorId === descriptorId) permissionPins.delete(id);
      if (preparedDescriptors.get(id) === descriptorId) preparedDescriptors.delete(id);
      options.onConversationDisposed?.(id, binding);
    },
    async createPersistedSession(scope, name, initialSettings) {
      host.assertScope(scope);
      const settings = parseOhMyGameInitialSettings(initialSettings);
      const owner = getRpcSession(scope.ownerSessionId)!;
      if (settings?.provider && settings.model && !owner.inner.modelRuntime.getModel(settings.provider, settings.model)) {
        throw new Error(`OhMyGame initial model is unavailable in the Host registry: ${settings.provider}/${settings.model}`);
      }
      const changesModel = settings?.provider !== undefined && (settings.provider !== scope.resourceSnapshot.provider || settings.model !== scope.resourceSnapshot.model);
      const changesThinking = settings?.thinkingLevel !== undefined && settings.thinkingLevel !== scope.resourceSnapshot.thinkingLevel;
      const snapshot = changesModel || changesThinking
        ? (await resolveSavedModeSettings(scope.resourceSnapshot, settings, scope.workspacePath)).snapshot : scope.resourceSnapshot;
      host.assertScope(scope);
      if (getRpcSession(scope.ownerSessionId) !== owner) throw new Error("OhMyGame owner changed during initial settings resolution");
      return createPersistedGenericSession(scope.workspacePath, name, snapshot);
    },
    async startSession(sessionId) {
      const existing = getRpcSession(sessionId);
      if (existing?.isAlive()) {
        return existing as unknown as OhMyGameHostSession;
      }
      const file = await resolveSessionPath(sessionId);
      if (!file) throw new Error(`OhMyGame Pi session '${sessionId}' is missing its persisted transcript`);
      const result = await startRpcSession(sessionId, file, undefined);
      if (result.realSessionId !== sessionId) throw new Error("OhMyGame Host changed the persisted Pi session identity");
      return result.session as unknown as OhMyGameHostSession;
    },
    async mutateMetadata(binding, sessionId, mutation, assertCurrent) {
      const closing = closingRpcSessionWait(sessionId);
      if (closing) await closing;
      return withModePackSessionMetadataTransition(sessionId, async () => {
        assertCurrent();
        const file = await resolveSessionPath(sessionId);
        if (!file) throw new Error("OhMyGame metadata target has no persisted Pi transcript");
        const live = getRpcSession(sessionId);
        let manager = live?.inner.sessionManager ?? SessionManager.open(file, undefined);
        const recovery = recoverModePackBindingHistory(manager.getEntries(), sessionId);
        const snapshot = (recovery.current ?? recovery.inherited)?.snapshot;
        if (!snapshot || snapshot.profileId !== binding.scope.resourceSnapshot.profileId || snapshot.packageContentHash !== binding.scope.resourceSnapshot.packageContentHash
          || manager.getSessionId() !== sessionId || realpathSync(manager.getCwd()) !== realpathSync(binding.scope.workspacePath)) throw new Error("OhMyGame metadata target lost its exact project/package identity");
        const changesSettings = mutation.type === "set_model" || mutation.type === "set_thinking_level";
        let nextSnapshot = snapshot;
        if (changesSettings) {
          const patch = mutation.type === "set_model" ? { provider: mutation.provider, model: mutation.modelId } : { thinkingLevel: mutation.level };
          if (mutation.type === "set_model" && !getRpcSession(binding.scope.ownerSessionId)?.inner.modelRuntime.getModel(mutation.provider, mutation.modelId)) {
            throw new Error(`OhMyGame model is unavailable in the Host registry: ${mutation.provider}/${mutation.modelId}`);
          }
          nextSnapshot = (await resolveSavedModeSettings(snapshot, patch, binding.scope.workspacePath)).snapshot;
          assertCurrent();
          if (live) {
            // The global transition lock still fences startup. Strict shutdown
            // must see an idle wrapper after releasing this operation's profile lock.
            live.releaseProfileTransition();
            await live.shutdown({ strict: true, reason: "reload", assertIdle: () => {
              if (live.isRunning()) throw new Error("OhMyGame conversation became busy before its settings were persisted");
            } });
            manager = SessionManager.open(file, undefined);
            const current = recoverModePackBindingHistory(manager.getEntries(), sessionId);
            if ((current.current ?? current.inherited)?.snapshot.resourceSnapshotId !== snapshot.resourceSnapshotId) throw new Error("OhMyGame settings changed during metadata writer shutdown");
          }
        } else if (live) {
          let entryId: string | undefined;
          if (mutation.type === "set_session_name") live.inner.setSessionName(mutation.name.trim());
          else if (mutation.type === "append_custom_entry") entryId = manager.appendCustomEntry(mutation.customType, mutation.data);
          invalidateSessionManagerCache(file);
          invalidateSessionListCache();
          return entryId;
        }
        const baseline = await readFile(file);
        const scratch = `${file}.metadata-${randomUUID()}.tmp`;
        await copyFile(file, scratch, constants.COPYFILE_EXCL);
        let failure: unknown;
        let entryId: string | undefined;
        try {
          const writer = SessionManager.open(scratch, manager.getSessionDir());
          if (changesSettings) {
            const current = recoverModePackBindingHistory(writer.getEntries(), sessionId);
            const prepared = prepareModePackSessionBinding({ sessionId, targetSnapshot: nextSnapshot, history: current.history, inherited: current.inherited, idempotencyKey: randomUUID() });
            writer.appendCustomEntry(MODE_PACK_BINDING_CUSTOM_TYPE, prepared.binding);
            if (nextSnapshot.provider && nextSnapshot.model) writer.appendModelChange(nextSnapshot.provider, nextSnapshot.model);
            writer.appendThinkingLevelChange(nextSnapshot.thinkingLevel);
          } else if (mutation.type === "set_session_name") writer.appendSessionInfo(mutation.name.trim());
          else if (mutation.type === "append_custom_entry") entryId = writer.appendCustomEntry(mutation.customType, mutation.data);
          assertCurrent();
          if (!(await readFile(file)).equals(baseline)) throw new Error("OhMyGame transcript changed during its locked metadata update");
          await writePrivateFileAtomic(file, await readFile(scratch, "utf8"));
          invalidateSessionManagerCache(file);
          invalidateSessionListCache();
          return entryId;
        } catch (error) { failure = error; throw error; }
        finally {
          try { await unlink(scratch); }
          catch (cleanup) {
            if (failure) throw new AggregateError([failure, cleanup], "OhMyGame metadata update and scratch cleanup failed");
            throw new Error("OhMyGame metadata was committed but its scratch cleanup failed", { cause: cleanup });
          }
        }
      });
    },
    async readSession(sessionId, scope) {
      const live = getRpcSession(sessionId);
      const file = live?.sessionFile ?? await resolveSessionPath(sessionId);
      if (!file) throw new Error(`OhMyGame Pi session '${sessionId}' has no persisted transcript`);
      const manager = live?.inner.sessionManager ?? openSessionManager(file);
      if (manager.getSessionId() !== sessionId) throw new Error(`OhMyGame Pi transcript '${sessionId}' is missing or has changed identity`);
      const recovery = recoverModePackBindingHistory(manager.getEntries(), sessionId);
      const snapshot = (recovery.current ?? recovery.inherited)?.snapshot;
      if (snapshot?.profileId !== scope.resourceSnapshot.profileId || snapshot.packageContentHash !== scope.resourceSnapshot.packageContentHash) throw new Error("OhMyGame read-only transcript is outside the authorized package/profile");
      return manager;
    },
    async deleteProjectSession(binding, record, approvedPath, sealPath, assertCurrent) {
      const sessionId = record.piSessionId;
      const closing = closingRpcSessionWait(sessionId);
      if (closing) await closing;
      await withModePackSessionMetadataTransition(sessionId, async () => {
        assertCurrent();
        const live = getRpcSession(sessionId);
        if (live) {
          live.releaseProfileTransition();
          await live.shutdown({ strict: true, reason: "reload", assertIdle: () => {
            if (live.isRunning()) throw new Error("OhMyGame project ledger became busy before deletion");
          } });
        }
        const knownPath = await resolveSessionPath(sessionId);
        const priorApprovedPath = approvedPath ?? record.deletion?.sessionPath;
        if (priorApprovedPath && knownPath && resolve(knownPath) !== resolve(priorApprovedPath)) throw new Error("OhMyGame project deletion resolved a different native transcript");
        const file = priorApprovedPath ?? knownPath;
        if (!file || !basename(file).endsWith(`_${sessionId}.jsonl`)) throw new Error("OhMyGame project deletion has no exact native transcript path");
        const sessionsRoot = join(getAgentDir(), "sessions");
        if ((await lstat(sessionsRoot)).isSymbolicLink()) throw new Error("OhMyGame native sessions root is a symbolic link");
        const canonicalRoot = await realpath(sessionsRoot);
        const canonicalParent = await realpath(dirname(file));
        const inside = relative(canonicalRoot, canonicalParent);
        const normalize = (path: string) => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
        if (inside === ".." || inside.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(inside)
          || normalize(file) !== normalize(join(canonicalParent, basename(file)))) throw new Error("OhMyGame project deletion transcript escaped the native Host session directory");
        let exists = true;
        try {
          const details = await lstat(file);
          if (!details.isFile() || details.isSymbolicLink()) throw new Error("OhMyGame project deletion target is not a regular native transcript");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !priorApprovedPath) throw error;
          exists = false;
        }
        if (exists) {
          const baseline = await readFile(file);
          const manager = SessionManager.open(file, undefined);
          const recovery = recoverModePackBindingHistory(manager.getEntries(), sessionId);
          const snapshot = (recovery.current ?? recovery.inherited)?.snapshot;
          if (manager.getSessionId() !== sessionId || realpathSync(manager.getCwd()) !== binding.scope.workspacePath
            || snapshot?.profileId !== record.profileId || snapshot.packageContentHash !== record.packageContentHash) {
            throw new Error("OhMyGame project deletion transcript lost its ID/workspace/package identity");
          }
          const marker = manager.getEntries().findLast((entry) => entry.type === "custom" && entry.customType === "pi-web-ohmygame-conversation-binding");
          const expected = { ownerSessionId: record.ownerSessionId, projectId: record.projectId, conversationId: record.conversationId,
            workspacePath: record.workspacePath, profileId: record.profileId, packageContentHash: record.packageContentHash };
          if ((marker?.type === "custom" && !isDeepStrictEqual(marker.data, expected)) || (record.phase === "bound" && !marker)) {
            throw new Error("OhMyGame project deletion transcript has a conflicting conversation marker");
          }
          await sealPath(file);
          assertCurrent();
          if (getRpcSession(sessionId)) throw new Error("OhMyGame project transcript writer reopened before deletion");
          if (!(await readFile(file)).equals(baseline)) throw new Error("OhMyGame project transcript changed after its deletion path was sealed");
          await unlink(file);
        } else {
          await sealPath(file);
          assertCurrent();
          console.info("[ohmygame-broker] confirmed previously sealed project transcript deletion", { projectId: record.projectId, sessionId });
        }
        invalidateSessionManagerCache(file);
        invalidateSessionPathCache(sessionId);
        invalidateSessionListCache();
      });
    },
    async closeProjectSession(record) {
      await withModePackSessionMetadataTransition(record.piSessionId, async () => {
        const closing = closingRpcSessionWait(record.piSessionId);
        if (closing) await closing;
        const live = getRpcSession(record.piSessionId);
        if (!live) return;
        const snapshot = getLiveModePackSnapshot(record.piSessionId);
        const marker = live.inner.sessionManager.getEntries().findLast((entry) => entry.type === "custom" && entry.customType === "pi-web-ohmygame-conversation-binding");
        const expected = { ownerSessionId: record.ownerSessionId, projectId: record.projectId, conversationId: record.conversationId,
          workspacePath: record.workspacePath, profileId: record.profileId, packageContentHash: record.packageContentHash };
        if (live.sessionId !== record.piSessionId || realpathSync(live.cwd) !== record.workspacePath
          || snapshot?.profileId !== record.profileId || snapshot.packageContentHash !== record.packageContentHash
          || (marker?.type === "custom" && !isDeepStrictEqual(marker.data, expected)) || (record.phase === "bound" && !marker)) {
          throw new Error("OhMyGame project deletion writer lost its sealed conversation identity");
        }
        if (live.isRunning()) throw new Error("OhMyGame project conversation is still running during deletion");
        // The global metadata transition remains held; release its wrapper
        // lock immediately before strict shutdown, which acquires closing state
        // synchronously and otherwise considers that lock active work.
        live.releaseProfileTransition();
        await live.shutdown({ strict: true, reason: "reload", assertIdle: () => {
          if (getRpcSession(record.piSessionId) !== live || live.isRunning()) throw new Error("OhMyGame project writer changed before deletion shutdown");
        } });
      });
    },
    assertProjectSessionClosed(sessionId) {
      if (getRpcSession(sessionId) || closingRpcSessionWait(sessionId)) throw new Error("OhMyGame project transcript still has a registered or closing Host writer");
    },
    async closeSession(sessionId) {
      const live = getRpcSession(sessionId);
      if (!live) return;
      if (live.isRunning()) throw new Error("Wait for the agent to finish before closing this conversation");
      await live.shutdown({ strict: true, reason: "reload", assertIdle: () => {
        if (live.isRunning()) throw new Error("Conversation became busy before its Host shutdown");
      } });
    },
    assertSession(session, scope) {
      const snapshot = getLiveModePackSnapshot(session.sessionId);
      if ((getRpcSession(session.sessionId) as unknown) !== session || realpathSync(session.cwd) !== realpathSync(scope.workspacePath)
        || snapshot?.profileId !== scope.resourceSnapshot.profileId
        || snapshot.packageContentHash !== scope.resourceSnapshot.packageContentHash) {
        throw new Error("OhMyGame Pi conversation lost its authoritative workspace/package binding");
      }
      const permissions = JSON.stringify(ohMyGamePermissionProjection(snapshot));
      const previous = permissionPins.get(session.sessionId);
      if (previous !== undefined && previous.projection !== permissions) throw new Error("OhMyGame Host permissions changed; reopen the conversation with a fresh adapter");
      permissionPins.set(session.sessionId, { projection: permissions, descriptorId: preparedDescriptors.get(session.sessionId) });
    },
  };
  return new OhMyGameSessionBroker(join(getAgentDir(), "ohmygame", "conversation-bindings"), host);
}
