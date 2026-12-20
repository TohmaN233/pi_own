import { randomUUID } from "node:crypto";

/**
 * Worker and Host transport seam for lazy on-demand project authority.
 * No project IDs or paths are authorized in the Worker; the Host owns request
 * scopes, current records, leases and revocation.
 */
export function lazyProjectAuthority() {
  const authority = globalThis.__PI_OWN_OHMYGAME_LAZY_PROJECTS__;
  for (const name of ["currentScope", "runScope", "projectIds", "isVisible", "withProject", "planRequest", "beginRequest", "assertRequest", "finishRequest", "approveCreated", "assertCurrent", "noticeIdentity", "usageIdentity", "canViewConversation", "setupIds", "withSetup", "approveCreatedSetup", "assertExternalSession", "bindExternalSession", "releaseExternalSession", "beginExternalJob", "runExternalJob", "finishExternalJob", "assertExternalJob", "withLibraryMaintenance"]) {
    if (typeof authority?.[name] !== "function") throw new Error(`OhMyGame lazy-project Host authority is missing ${name}`);
  }
  return authority;
}

export function attachWorkerLazyProjectAuthority(channel, { requestScope, resolveTurnAdmission } = {}) {
  if (!channel || !requestScope) throw new TypeError("Worker lazy-project authority requires channel and AsyncLocalStorage requestScope");
  const pending = new Map();
  const noticeIdentities = new Map();
  const usageIdentities = new Map();
  const revokedOwnerKeys = new Set();
  const fencedProjects = new Set();
  let closed = false;

  const send = (payload) => new Promise((resolve, reject) => {
    if (closed || !channel.connected) return reject(new Error("OhMyGame lazy-project channel is disconnected"));
    channel.send(payload, (error) => error ? reject(error) : resolve());
  });

  const onMessage = (message) => {
    if (message?.type === "lazy-project-revoke") {
      if (typeof message.ownerKey === "string" && message.ownerKey) revokedOwnerKeys.add(message.ownerKey);
      if (typeof message.projectId === "string" && message.projectId) fencedProjects.add(message.projectId);
      if (typeof message.restoreProjectId === "string" && message.restoreProjectId) fencedProjects.delete(message.restoreProjectId);
      return;
    }
    if (message?.type !== "lazy-project-response") return;
    const waiter = pending.get(message.requestId);
    if (!waiter) return;
    pending.delete(message.requestId);
    if (message.error) {
      if (message.revoked && waiter.scope) waiter.scope.revoked = true;
      waiter.reject(new Error(message.error));
    } else {
      waiter.resolve(message.value);
    }
  };
  channel.on("message", onMessage);

  function applySnapshot(scope, snapshot) {
    if (!scope || !snapshot || typeof snapshot !== "object") return;
    if (Array.isArray(snapshot.visibleProjects)) scope.visibleProjects = new Set(snapshot.visibleProjects);
    if (Array.isArray(snapshot.setupIds)) scope.setupIds = new Set(snapshot.setupIds);
    if (typeof snapshot.ownerGeneration === "string" && snapshot.ownerGeneration) {
      scope.ownerGeneration = snapshot.ownerGeneration;
      if (scope.sessionId) scope.ownerKey = `${scope.sessionId}:${snapshot.ownerGeneration}`;
    }
    if (Array.isArray(snapshot.deniedConversations)) {
      scope.deniedConversations = new Set(snapshot.deniedConversations);
    }
    if (snapshot.isHostDeletion === true) scope.isHostDeletion = true;
  }

  async function callHost(scope, rpcMessage, extra = {}) {
    if (!scope) throw new Error("OhMyGame operation requires an active Host project scope");
    // The Host still needs acknowledgments for work it admitted before revocation.
    const finishing = extra.finishHandler === true || rpcMessage.operation === "finish-project";
    if (!finishing && (scope.revoked || (scope.ownerKey && revokedOwnerKeys.has(scope.ownerKey)))) {
      throw new Error("OhMyGame Host project scope was revoked");
    }
    const requestId = randomUUID();
    const turnContext = typeof resolveTurnAdmission === "function" ? resolveTurnAdmission(scope) : undefined;
    const wait = new Promise((resolve, reject) => {
      pending.set(requestId, { resolve, reject, scope });
    });
    try {
      await send({
        type: "lazy-project-request",
        requestId,
        scopeId: scope.lazyScopeId,
        ...(turnContext ? { turnContext } : {}),
        rpcMessage,
        ...extra,
      });
    } catch (error) {
      pending.delete(requestId);
      throw error;
    }
    const result = await wait;
    applySnapshot(scope, result);
    return result;
  }

  const authority = Object.freeze({
    currentScope() {
      return requestScope.getStore();
    },
    runScope(scope, operation) {
      return requestScope.run(scope, operation);
    },
    async projectIds(scope) {
      const res = await callHost(scope, { version: 1, operation: "list-projects" });
      const ids = Array.isArray(res?.projectIds) ? res.projectIds : [];
      if (scope) scope.visibleProjects = new Set(ids);
      return ids;
    },
    isVisible(scope, id) {
      if (!scope || scope.revoked) return false;
      if (scope.ownerKey && revokedOwnerKeys.has(scope.ownerKey)) return false;
      if (!scope.isHostDeletion && fencedProjects.has(id)) return false;
      return Boolean(scope.visibleProjects?.has(id));
    },
    async withProject(scope, id, _purpose, operation) {
      const started = await callHost(scope, { version: 1, operation: "begin-project", projectId: id });
      if (!started?.operationId || !started?.target) throw new Error("Host did not return a lazy project target");
      scope.visibleProjects ??= new Set();
      scope.visibleProjects.add(id);
      let finished = false;
      try {
        const result = await operation(started.target);
        await callHost(scope, { version: 1, operation: "assert-project", operationId: started.operationId });
        finished = true;
        await callHost(scope, { version: 1, operation: "finish-project", operationId: started.operationId });
        return result;
      } finally {
        if (!finished) {
          await callHost(scope, { version: 1, operation: "finish-project", operationId: started.operationId }).catch(() => {});
        }
      }
    },
    async planRequest(scope, request) {
      const res = await callHost(scope, { version: 1, operation: "plan-request" }, { requestMeta: { method: request?.method, route: request?.route, url: request?.url } });
      if (!res?.plan || !Array.isArray(res.plan.hydrate)) throw new Error("Host did not return a valid lazy request plan");
      return res.plan;
    },
    async beginRequest(scope, plan) {
      const res = await callHost(scope, { version: 1, operation: "assert" }, { beginHandler: true, hydrate: plan?.hydrate ?? [] });
      return Object.freeze({ scope, requestLeaseId: res?.requestLeaseId ?? scope.lazyScopeId });
    },
    async assertRequest(scope, lease) {
      if (!lease || lease.scope !== scope) throw new Error("Host request lease does not match current scope");
      await callHost(scope, { version: 1, operation: "assert" });
    },
    async finishRequest(scope, lease) {
      if (!lease || lease.scope !== scope) throw new Error("Host request lease scope changed before finish");
      await callHost(scope, { version: 1, operation: "assert" }, { finishHandler: true });
    },
    async assertCreateLocation(scope, location) {
      const result = await callHost(scope, { version: 1, operation: "assert-create-location", location });
      if (result?.authorized !== true) throw new Error("Host did not authorize the default project location");
    },
    async reserveCreated(scope, { id, storagePath, workspacePath }) {
      const result = await callHost(scope, { version: 1, operation: "reserve-created", id, storagePath, workspacePath });
      if (result?.reserved !== true) throw new Error("Host did not reserve the project destination");
    },
    async approveCreated(scope, { id, storagePath, workspacePath }) {
      const res = await callHost(scope, { version: 1, operation: "approve-created", id, storagePath, workspacePath });
      scope.visibleProjects ??= new Set();
      scope.visibleProjects.add(id);
      if (Array.isArray(res?.visibleProjects)) scope.visibleProjects = new Set(res.visibleProjects);
    },
    async assertCurrent(scope) {
      await callHost(scope, { version: 1, operation: "assert" });
    },
    noticeIdentity(scope) {
      if (!scope || scope.revoked || !scope.ownerKey || revokedOwnerKeys.has(scope.ownerKey)) return undefined;
      let token = noticeIdentities.get(scope.ownerKey);
      if (!token) {
        token = Object.freeze({ ownerKey: scope.ownerKey });
        noticeIdentities.set(scope.ownerKey, token);
      }
      return token;
    },
    usageIdentity(scope) {
      if (!scope || scope.revoked || !scope.ownerKey || revokedOwnerKeys.has(scope.ownerKey)) return undefined;
      const projectsKey = [...(scope.visibleProjects ?? [])].sort().join(",");
      const deniedKey = [...(scope.deniedConversations ?? [])].sort().join(",");
      const composite = `${scope.ownerKey}|${projectsKey}|${deniedKey}`;
      let token = usageIdentities.get(composite);
      if (!token) {
        token = Object.freeze({});
        usageIdentities.set(composite, token);
      }
      return token;
    },
    canViewConversation(scope, projectId, conversationId) {
      if (!scope || scope.revoked) return false;
      if (scope.ownerKey && revokedOwnerKeys.has(scope.ownerKey)) return false;
      if (fencedProjects.has(projectId)) return false;
      if (!scope.visibleProjects?.has(projectId)) return false;
      return !scope.deniedConversations?.has(`${projectId}:${conversationId}`);
    },
    async setupIds(scope, filter = {}) {
      const res = await callHost(scope, { version: 1, operation: "list-setups" });
      const ids = Array.isArray(res?.setupIds) ? res.setupIds : [];
      if (!filter?.projectId) return ids;
      const matching = [];
      for (const id of ids) {
        const detail = await callHost(scope, { version: 1, operation: "setup-target", setupId: id });
        if (detail?.target?.projectId === filter.projectId) matching.push(id);
      }
      return matching;
    },
    async withSetup(scope, id, operation) {
      const res = await callHost(scope, { version: 1, operation: "setup-target", setupId: id });
      if (!res?.target) throw new Error("Host did not return a setup target");
      if (res.target.projectId) {
        scope.visibleProjects ??= new Set();
        scope.visibleProjects.add(res.target.projectId);
      }
      const result = await operation(res.target);
      await callHost(scope, { version: 1, operation: "assert" });
      return result;
    },
    async approveCreatedSetup(scope, { id, projectId }) {
      const res = await callHost(scope, { version: 1, operation: "approve-created-setup", id, projectId });
      scope.setupIds ??= new Set();
      scope.setupIds.add(id);
      if (Array.isArray(res?.setupIds)) scope.setupIds = new Set(res.setupIds);
    },
    async assertExternalSession(scope, id) {
      await callHost(scope, { version: 1, operation: "assert-external-session", sessionId: id });
    },
    async bindExternalSession(scope, id) {
      await callHost(scope, { version: 1, operation: "bind-external-session", sessionId: id });
    },
    async releaseExternalSession(scope, id) {
      await callHost(scope, { version: 1, operation: "release-external-session", sessionId: id });
    },
    async beginExternalJob(scope, { jobId, projectId, tool, sessionId }) {
      const res = await callHost(scope, { version: 1, operation: "begin-external-job", jobId, projectId, tool, sessionId });
      const ownerKey = `${res.ownerSessionId}:${res.ownerGeneration}`;
      const durableScope = {
        lazyScopeId: res.jobScopeId,
        sessionId: res.ownerSessionId,
        ownerGeneration: res.ownerGeneration,
        ownerKey,
        visibleProjects: new Set([projectId]),
        finished: true,
        kind: "external-job",
      };
      return Object.freeze({ jobId, projectId, jobScopeId: res.jobScopeId, durableScope });
    },
    async runExternalJob(claim, work) {
      return requestScope.run(claim.durableScope, work);
    },
    async finishExternalJob(claim, receipt) {
      await callHost(claim.durableScope, { version: 1, operation: "finish-external-job", jobId: claim.jobId, receipt });
    },
    async assertExternalJob(scope, { jobId, action, sessionId }) {
      await callHost(scope, { version: 1, operation: "assert-external-job", jobId, action, sessionId });
    },
    async withLibraryMaintenance(scope, assetId, operation) {
      await callHost(scope, { version: 1, operation: "with-library-maintenance", assetId });
      const result = await operation();
      await callHost(scope, { version: 1, operation: "assert" });
      return result;
    },
    close() {
      closed = true;
      channel.off?.("message", onMessage);
      for (const waiter of pending.values()) waiter.reject(new Error("OhMyGame Worker lazy-project authority closed"));
      pending.clear();
    },
  });
  return authority;
}

export function attachHostLazyProjectAuthority(channel, {
  openRequestScope,
  openBackgroundScope,
  openDeletionScope,
  openTurnScope,
  logger = () => {},
} = {}) {
  const scopes = new Map();
  let closed = false;

  const send = (payload) => {
    if (!closed && channel.connected) {
      channel.send(payload, () => {});
    }
  };

  function registerScope(entry) {
    const scopeId = randomUUID();
    const record = {
      scopeId,
      handlerStarted: false,
      handlerFinishedCalled: false,
      outputFinishedCalled: false,
      ...entry,
    };
    scopes.set(scopeId, record);
    return record;
  }

  async function settleIfComplete(record) {
    if (record.handlerFinishedCalled && record.outputFinishedCalled) {
      scopes.delete(record.scopeId);
    }
  }

  const onMessage = (message) => {
    if (closed || message?.type !== "lazy-project-request") return;
    void (async () => {
      let record = message.scopeId ? scopes.get(message.scopeId) : undefined;
      let ephemeral = false;
      if (!record && message.turnContext && typeof openTurnScope === "function") {
        const opened = await openTurnScope(message.turnContext);
        if (opened) {
          record = {
            scopeId: `turn-${randomUUID()}`,
            rpc: opened.rpc,
            lease: opened.lease,
            handlerStarted: true,
            handlerFinishedCalled: false,
            outputFinishedCalled: true,
          };
          ephemeral = true;
        }
      }
      if (!record) throw new Error("OhMyGame lazy-project request scope is unavailable or already settled");
      try {
        if (message.finishHandler === true) {
          if (!record.handlerFinishedCalled) {
            record.handlerFinishedCalled = true;
            await record.lease.handlerFinished();
          }
          await settleIfComplete(record);
          return { finished: true };
        }
        if (message.beginHandler === true) {
          const res = await record.rpc.dispatch({ version: 1, operation: "assert" });
          if (record.outputFinishedCalled) throw new Error("OhMyGame request closed before the handler was admitted");
          record.handlerStarted = true;
          return { ...res, requestLeaseId: record.scopeId };
        }
        const value = await record.rpc.dispatch(message.rpcMessage);
        if (message.rpcMessage?.operation === "begin-external-job" && value?.jobId) {
          let jobRpc = record.rpc;
          let jobLease = { async handlerFinished() {}, async outputFinished() {} };
          if (typeof openTurnScope === "function") {
            const openedJob = await openTurnScope({
              externalJob: true,
              ownerSessionId: value.ownerSessionId,
              projectId: value.projectId,
              jobId: value.jobId,
            });
            if (openedJob) {
              jobRpc = openedJob.rpc;
              jobLease = openedJob.lease;
            }
          }
          const jobEntry = registerScope({
            rpc: jobRpc,
            lease: jobLease,
            isExternalJob: true,
            jobId: value.jobId,
          });
          jobEntry.handlerStarted = true;
          jobEntry.outputFinishedCalled = true;
          return { ...value, jobScopeId: jobEntry.scopeId };
        }
        if (message.rpcMessage?.operation === "finish-external-job" && record.isExternalJob) {
          if (!record.handlerFinishedCalled) {
            record.handlerFinishedCalled = true;
            await record.lease.handlerFinished().catch(() => {});
          }
          await record.lease.outputFinished().catch(() => {});
          scopes.delete(record.scopeId);
        }
        return value;
      } finally {
        if (ephemeral) {
          await record.lease.handlerFinished().catch(() => {});
          await record.lease.outputFinished().catch(() => {});
        }
      }
    })().then(
      (value) => send({ type: "lazy-project-response", requestId: message.requestId, value }),
      (error) => {
        const text = error instanceof Error ? error.message : String(error);
        const revoked = /revoked|expired|no longer active|deletion|changed/iu.test(text);
        logger({ event: "lazy-project-rpc-failed", operation: message.rpcMessage?.operation, error: text });
        send({ type: "lazy-project-response", requestId: message.requestId, error: text, revoked });
      },
    );
  };
  channel.on("message", onMessage);

  return Object.freeze({
    async openHttpRequest({ sessionId, request, path, signal, deletionFence }) {
      if (deletionFence) {
        if (typeof openDeletionScope !== "function") throw new Error("Host lazy deletion scope handler is unavailable");
        const opened = await openDeletionScope(deletionFence);
        const record = registerScope({ rpc: opened.rpc, lease: opened.lease });
        return {
          scopeId: record.scopeId,
          async completeOutput() {
            record.outputFinishedCalled = true;
            await record.lease.outputFinished();
            if (!record.handlerStarted && !record.handlerFinishedCalled) {
              record.handlerFinishedCalled = true;
              await record.lease.handlerFinished();
            }
            await settleIfComplete(record);
          },
        };
      }
      if (typeof openRequestScope !== "function") throw new Error("Host lazy request scope handler is unavailable");
      const opened = await openRequestScope({ sessionId, request, path, signal });
      const record = registerScope({ rpc: opened.rpc, lease: opened.lease });
      return {
        scopeId: record.scopeId,
        async completeOutput() {
          record.outputFinishedCalled = true;
          await record.lease.outputFinished();
          if (!record.handlerStarted && !record.handlerFinishedCalled) {
            record.handlerFinishedCalled = true;
            await record.lease.handlerFinished();
          }
          await settleIfComplete(record);
        },
      };
    },
    async openBackgroundJob(job) {
      if (typeof openBackgroundScope !== "function") throw new Error("Host lazy background scope handler is unavailable");
      const opened = await openBackgroundScope(job);
      const record = registerScope({ rpc: opened.rpc, lease: opened.lease });
      record.handlerStarted = true;
      record.outputFinishedCalled = true;
      return {
        scopeId: record.scopeId,
        ownerGeneration: opened.ownerGeneration,
        visibleProjects: [job.projectId],
        async release() {
          if (!record.handlerFinishedCalled) {
            record.handlerFinishedCalled = true;
            await record.lease.handlerFinished();
          }
          scopes.delete(record.scopeId);
        },
      };
    },
    notifyRevoke(payload) {
      send({ type: "lazy-project-revoke", ...payload });
    },
    async closeAfterWorkerExit() {
      if (closed) return;
      closed = true;
      channel.off?.("message", onMessage);
      const active = [...scopes.values()];
      scopes.clear();
      for (const entry of active) {
        await entry.rpc?.closeAfterVerifiedWorkerExit?.().catch(() => {});
        if (!entry.handlerFinishedCalled) await entry.lease?.handlerFinished?.().catch(() => {});
        if (!entry.outputFinishedCalled) await entry.lease?.outputFinished?.().catch(() => {});
      }
    },
  });
}
