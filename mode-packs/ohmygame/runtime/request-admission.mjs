import { randomBytes } from "node:crypto";

export const REQUEST_ADMISSION_HEADER = "x-pi-own-ohmygame-admission";
export const FINALIZATION_ADMISSION_HEADER = "x-pi-own-ohmygame-finalization";
export const EXECUTION_ADMISSION_HEADER = "x-pi-own-ohmygame-execution";
export const MEDIA_ADMISSION_HEADER = "x-pi-own-ohmygame-media-admission";
export const LAZY_SCOPE_HEADER = "x-pi-own-ohmygame-lazy-scope";
const actions = new Set(["models.read", "models.defaults.write", "conversations.read", "conversations.create", "conversations.write", "conversations.import", "conversations.finalize"]);
const finalizationActions = new Set(["models.read", "conversations.read", "conversations.finalize"]);
const keyOf = ({ projectId, conversationId }) => JSON.stringify([projectId, conversationId]);
const conversationReads = new Set(["list", "get", "viewSession", "openSession", "archived", "model", "lastResponse", "reasoningLevel", "nativeReasoningLevel", "accountProfiles", "accountProfileId", "planState", "referencedSnapshots", "sessionFiles", "forget"]);
const managerReads = new Set(["getBranch", "getEntries", "buildSessionContext", "getHeader", "getSessionId", "getSessionFile", "getSessionName", "getEntry", "getLeafId", "getCwd", "getSessionDir", "isPersisted"]);

export function isFinalMetadata(type, data) {
  return ["ohmygame-turn-end", "ohmygame-agent-error"].includes(type)
    || type === "ohmygame-plan" && ["normal", "awaiting_approval"].includes(data?.mode);
}

/** Called only on Host, after canonical path validation and project authorization. */
export function describeGatewayAdmission(method, rawPath, authorizedProjectIds = []) {
  const pathname = new URL(rawPath, "http://ohmygame.invalid").pathname;
  const parts = pathname.split("/").slice(1).map(decodeURIComponent);
  const projectId = parts[0] === "projects" && parts[1] && !["activity", "folder-type", "import"].includes(parts[1]) ? parts[1] : undefined;
  const conversationRoute = projectId && parts[2] === "conversations";
  const conversationId = conversationRoute ? parts[3] === "archived" ? parts[4] : parts[3] : undefined;
  const read = ["GET", "HEAD"].includes(method.toUpperCase());
  const permissions = new Set();
  const canvasRoute = Boolean(projectId && parts[2] === "canvas");
  const modelOrMediaRoute = pathname === "/models" || pathname === "/models/default" || pathname === "/settings/onboarding"
    || pathname === "/settings/providers" || pathname === "/usage" || pathname === "/diagnostics"
    || pathname === "/image-models" || pathname === "/video-models" || pathname === "/audio-models/catalog"
    || pathname === "/model3d-operations" || pathname === "/model3d-animations" || pathname === "/model3d-balance"
    || pathname.startsWith("/settings/models/") || pathname.startsWith("/image-models/")
    || pathname.startsWith("/video-models/") || pathname.startsWith("/model3d-models/")
    || pathname.startsWith("/tools/") || pathname.startsWith("/tool-jobs/");
  if (modelOrMediaRoute || canvasRoute || conversationRoute) permissions.add("models.read");
  if (pathname === "/models/default" && method === "PUT") permissions.add("models.defaults.write");
  if (conversationRoute || projectId && parts.length === 2 || authorizedProjectIds.length) permissions.add("conversations.read");
  if (conversationRoute && !read) {
    permissions.add("conversations.write");
    permissions.add("conversations.finalize");
    if (/\/conversations$/u.test(pathname) && method === "POST" || /\/branch$/u.test(pathname) && method === "POST") permissions.add("conversations.create");
  }
  if (/^\/plugins\/setup-sessions\//u.test(pathname) && !read) permissions.add("conversations.import");
  const targets = projectId ? [{ projectId, ...(conversationId ? { conversationId } : { includeConversations: true }) }]
    : authorizedProjectIds.map((id) => ({ projectId: id, includeConversations: true }));
  const execution = conversationId && !read ? "control" : undefined;
  const backgroundMediaJob = method.toUpperCase() === "POST" && (
    /^\/tools\/[^/]+\/jobs$/u.test(pathname)
    || /^\/tool-jobs\/[^/]+\/retry$/u.test(pathname)
    || Boolean(projectId && /^\/projects\/[^/]+\/canvas\/boards\/[^/]+\/nodes\/[^/]+\/(?:generate|regenerate)$/u.test(pathname))
  );
  return { permissions: [...permissions], targets, projectId, conversationId, execution, backgroundMediaJob };
}

/** No authorization field supplied by the Worker influences this operation classification. */
export function describeSynchronousAdmission(method, payload) {
  if (method === "models") return { action: payload.operation === "snapshot" ? "models.read" : payload.operation === "setDefaults" ? "models.defaults.write" : undefined, projectId: payload.scope?.projectId, conversationId: payload.scope?.conversationId };
  if (method !== "conversations" || !Array.isArray(payload.args)) throw new Error("Unknown OhMyGame admitted RPC method");
  const [project, selected, managerMethod, ...parameters] = payload.args;
  const conversationId = typeof selected === "string" ? selected : selected?.summary?.id;
  let action = "conversations.write";
  if (conversationReads.has(payload.operation) || payload.operation === "manager" && managerReads.has(managerMethod)) action = "conversations.read";
  if (payload.operation === "create" || payload.operation === "branch") action = "conversations.create";
  if (payload.operation === "importLegacy") action = "conversations.import";
  if (payload.operation === "manager" && managerMethod === "appendCustomEntry" && isFinalMetadata(parameters[0], parameters[1])) action = "conversations.finalize";
  return { action, projectId: project?.id, ...(conversationId ? { conversationId } : {}) };
}

/** Revoke at body EOF, read failure or downstream cancellation, including binary streams. */
export function bindAdmissionResponse(response, admission) {
  if (!response.body) { admission.finish("response-without-body"); return response; }
  const reader = response.body.getReader();
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const item = await reader.read();
        if (item.done) { admission.finish("response-finished"); controller.close(); }
        else controller.enqueue(item.value);
      } catch (error) { admission.finish("response-failed"); controller.error(error); }
    },
    async cancel(reason) {
      admission.finish("response-cancelled");
      await reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

function identifier(value, field) {
  if (typeof value !== "string" || !value || value.length > 256 || /[\u0000-\u001f]/u.test(value)) throw new Error(`Invalid OhMyGame admission ${field}`);
  return value;
}

function duration(value, maximum) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) throw new Error("Invalid OhMyGame admission lifetime");
  return value;
}

function target(value) {
  const result = { projectId: identifier(value?.projectId, "project identity") };
  if (value.conversationId !== undefined) result.conversationId = identifier(value.conversationId, "conversation identity");
  if (value.includeConversations === true) result.includeConversations = true;
  if (result.conversationId && result.includeConversations) throw new Error("An exact conversation admission cannot also cover the project");
  return Object.freeze(result);
}

function bounded(work, milliseconds) {
  let timer;
  return Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("OhMyGame admission durable closure timed out; original authorization is retained")), milliseconds); })]).finally(() => clearTimeout(timer));
}

/**
 * Host-only authority. Keep this object and its owner/binding handles out of the
 * Worker. Create one authority per Worker transport generation. The Worker
 * receives bearer tickets, which do not sandbox code sharing its thread,
 * workerData or MessagePorts.
 */
export function createRequestAdmissionAuthority({ requestTtlMs = 120_000, finalizationTtlMs = 600_000, drainTimeoutMs = 10_000, maxRequests = 2048, maxFinalizations = 2048, now = Date.now, logger = () => {} } = {}) {
  duration(requestTtlMs, 900_000);
  duration(finalizationTtlMs, 3_600_000);
  duration(drainTimeoutMs, 60_000);
  duration(maxRequests, 100_000);
  duration(maxFinalizations, 100_000);
  const owners = new Map();
  const bindings = new Map();
  const requests = new Map();
  const finalizations = new Map();
  const projectFences = new Set();
  const projectOperations = new Map();
  const ownerHandles = new WeakMap();
  const bindingHandles = new WeakMap();
  const finalizationHandles = new WeakMap();
  const emit = (event, record, reason) => logger({ event, ownerSessionId: record.owner?.id ?? record.id, ...(record.binding ? { projectId: record.binding.projectId, conversationId: record.binding.conversationId } : {}), ...(reason ? { reason } : {}) });

  const ownerFor = (handle) => {
    const owner = ownerHandles.get(handle);
    if (!owner || owners.get(owner.id) !== owner) throw new Error("OhMyGame admission owner handle is unavailable");
    return owner;
  };
  const bindingFor = (handle) => {
    const binding = bindingHandles.get(handle);
    if (!binding || bindings.get(binding.key) !== binding) throw new Error("OhMyGame durable admission binding is unavailable");
    return binding;
  };
  function revokeRequest(record, reason) {
    if (!record.active) return;
    record.active = false;
    clearTimeout(record.timer);
    record.externalSignal?.removeEventListener("abort", record.cancel);
    requests.delete(record.ticket);
    record.owner.requests.delete(record);
    record.controller.abort(new Error(`OhMyGame request admission ended: ${reason}`));
    emit("request-admission-revoked", record, reason);
  }
  function matches(record, claim) {
    if (!claim.projectId) return !claim.conversationId;
    return record.targets.some((selected) => selected.projectId === claim.projectId
      && (selected.conversationId === claim.conversationId || !selected.conversationId && selected.includeConversations));
  }
  function assertGrant(record, claim, existingOperation = false) {
    if (!record || !actions.has(claim?.action)) throw new Error("OhMyGame RPC requires a valid Host request admission");
    if (!record.active || now() >= record.expiresAt) {
      if (record?.kind === "request") revokeRequest(record, "expired");
      throw new Error("OhMyGame RPC admission is expired or revoked");
    }
    if (record.completion && !existingOperation) throw new Error("OhMyGame finalization is closing and cannot admit another operation");
    if (owners.get(record.owner.id) !== record.owner) throw new Error("OhMyGame admission owner generation changed");
    if (claim.ownerSessionId !== undefined && claim.ownerSessionId !== record.owner.id) throw new Error("OhMyGame RPC owner does not match its Host admission");
    if (!record.permissions.has(claim.action) || !matches(record, claim)) throw new Error("OhMyGame RPC operation or target is outside its Host admission");
    if (claim.action.startsWith("conversations.") && !claim.projectId) throw new Error("OhMyGame conversation admission requires a project identity");
    if (claim.conversationId) {
      const binding = bindings.get(keyOf(claim));
      if (!binding || binding.owner !== record.owner) throw new Error("OhMyGame RPC has no matching durable owner binding");
      if (record.kind === "finalization") {
        if (binding !== record.binding) throw new Error("OhMyGame finalization binding changed");
        binding.assertFinalization();
      } else if (binding.phase !== "active") throw new Error("OhMyGame conversation is draining");
    } else if (record.kind === "finalization") throw new Error("OhMyGame finalization requires its exact conversation identity");
    if (record.kind === "request") {
      if (claim.projectId && projectFences.has(claim.projectId)) throw new Error("OhMyGame project admission is fenced");
      if (record.owner.phase !== "active") throw new Error("OhMyGame request owner is draining");
      record.owner.assertActive();
    }
  }

  async function run(ticket, claim, operation) {
    claim = Object.freeze({ action: claim?.action, ...(claim?.ownerSessionId === undefined ? {} : { ownerSessionId: identifier(claim.ownerSessionId, "RPC owner") }), ...(claim?.projectId === undefined ? {} : { projectId: identifier(claim.projectId, "RPC project") }), ...(claim?.conversationId === undefined ? {} : { conversationId: identifier(claim.conversationId, "RPC conversation") }) });
    const record = requests.get(ticket) ?? finalizations.get(ticket);
    try { assertGrant(record, claim); }
    catch (error) { logger({ event: "rpc-admission-denied", action: claim.action, ownerSessionId: claim.ownerSessionId, projectId: claim.projectId, conversationId: claim.conversationId, reason: error.message }); throw error; }
    if (typeof operation !== "function") throw new Error("OhMyGame admitted RPC operation is required");
    let settled;
    const pending = new Promise((resolve) => { settled = resolve; });
    record.inFlight.add(pending);
    record.owner.inFlight.add(pending);
    if (claim.projectId && record.kind === "request") {
      if (!projectOperations.has(claim.projectId)) projectOperations.set(claim.projectId, new Set());
      projectOperations.get(claim.projectId).add(pending);
    }
    const affectedBindings = [...record.owner.bindings].filter((binding) => binding.projectId === claim.projectId && (!claim.conversationId || binding.conversationId === claim.conversationId));
    for (const binding of affectedBindings) binding.inFlight.add(pending);
    const permit = Object.freeze({ ownerSessionId: record.owner.id, generation: record.owner.generation, admissionKind: record.kind, action: claim.action, projectId: claim.projectId, conversationId: claim.conversationId,
      signal: record.controller.signal, assertCurrent: () => assertGrant(record, claim, true) });
    try {
      const result = await operation(permit);
      permit.assertCurrent();
      return result;
    } finally {
      record.inFlight.delete(pending);
      record.owner.inFlight.delete(pending);
      if (claim.projectId && record.kind === "request") {
        const operations = projectOperations.get(claim.projectId);
        operations.delete(pending);
        if (!operations.size) projectOperations.delete(claim.projectId);
      }
      for (const binding of affectedBindings) binding.inFlight.delete(pending);
      settled();
    }
  }

  return Object.freeze({
    registerOwner({ ownerSessionId, generation, assertActive }) {
      const id = identifier(ownerSessionId, "owner identity");
      identifier(generation, "owner generation");
      if (owners.has(id) || typeof assertActive !== "function") throw new Error("OhMyGame admission owner is already registered or lacks generation validation");
      assertActive();
      const handle = Object.freeze({ ownerSessionId: id, generation });
      const record = { id, generation, assertActive, phase: "active", requests: new Set(), bindings: new Set(), finalizations: new Set(), inFlight: new Set() };
      owners.set(id, record);
      ownerHandles.set(handle, record);
      return handle;
    },
    registerBinding(ownerHandle, { projectId, conversationId, assertFinalization }) {
      const owner = ownerFor(ownerHandle);
      if (owner.phase !== "active" || typeof assertFinalization !== "function") throw new Error("OhMyGame durable admission requires an active owner and finalization validator");
      owner.assertActive();
      const identity = target({ projectId, conversationId });
      if (!identity.conversationId) throw new Error("OhMyGame durable admission requires a conversation identity");
      const key = keyOf(identity);
      if (bindings.has(key)) throw new Error("OhMyGame durable admission is already registered");
      const handle = Object.freeze({ ownerSessionId: owner.id, generation: owner.generation, ...identity });
      const binding = { owner, key, ...identity, phase: "active", assertFinalization, finalizations: new Set(), inFlight: new Set() };
      bindings.set(key, binding);
      owner.bindings.add(binding);
      bindingHandles.set(handle, binding);
      return handle;
    },
    issueRequest(ownerHandle, { permissions, targets = [], signal, ttlMs = requestTtlMs } = {}) {
      const owner = ownerFor(ownerHandle);
      if (owner.phase !== "active") throw new Error("OhMyGame admission owner is draining");
      owner.assertActive();
      signal?.throwIfAborted();
      duration(ttlMs, 900_000);
      if (requests.size >= maxRequests) throw new Error("OhMyGame active request admission limit reached");
      if (!Array.isArray(permissions) || permissions.some((action) => !actions.has(action))) throw new Error("Invalid OhMyGame request permission set");
      if (!Array.isArray(targets) || targets.length > 4096) throw new Error("Invalid OhMyGame request target set");
      const ticket = randomBytes(32).toString("base64url");
      const record = { kind: "request", ticket, owner, permissions: new Set(permissions), targets: targets.map(target), controller: new AbortController(), active: true, expiresAt: now() + ttlMs, inFlight: new Set(), externalSignal: signal };
      record.cancel = () => revokeRequest(record, "request-cancelled");
      record.timer = setTimeout(() => revokeRequest(record, "expired"), ttlMs);
      record.timer.unref();
      requests.set(ticket, record);
      owner.requests.add(record);
      signal?.addEventListener("abort", record.cancel, { once: true });
      if (signal?.aborted) record.cancel();
      emit("request-admission-issued", record);
      return Object.freeze({ ticket, get expiresAt() { return record.expiresAt; }, signal: record.controller.signal,
        renew() {
          if (!record.active || record.owner.phase !== "active" || now() >= record.expiresAt) throw new Error("OhMyGame request admission can no longer be renewed");
          record.owner.assertActive();
          clearTimeout(record.timer);
          record.expiresAt = now() + ttlMs;
          record.timer = setTimeout(() => revokeRequest(record, "expired"), ttlMs);
          record.timer.unref();
        },
        finish: (reason = "response-finished") => revokeRequest(record, reason) });
    },
    admitCreatedConversation(requestTicket, bindingHandle) {
      const binding = bindingFor(bindingHandle);
      const record = requests.get(requestTicket);
      assertGrant(record, { action: "conversations.create", ownerSessionId: binding.owner.id, projectId: binding.projectId });
      if (record.owner !== binding.owner) throw new Error("OhMyGame created conversation owner differs from its request");
      record.targets.push(target(binding));
    },
    issueFinalization(requestTicket, bindingHandle, { ttlMs = finalizationTtlMs, allowWrites = true } = {}) {
      const binding = bindingFor(bindingHandle);
      const request = requests.get(requestTicket);
      assertGrant(request, { action: allowWrites ? "conversations.write" : "conversations.read", ownerSessionId: binding.owner.id, projectId: binding.projectId, conversationId: binding.conversationId });
      duration(ttlMs, 3_600_000);
      if (finalizations.size >= maxFinalizations) throw new Error("OhMyGame finalization admission limit reached");
      const ticket = randomBytes(32).toString("base64url");
      const record = { kind: "finalization", ticket, owner: binding.owner, binding, permissions: allowWrites ? finalizationActions : new Set(["models.read", "conversations.read"]), targets: [target(binding)], controller: new AbortController(), active: true, expiresAt: now() + ttlMs, inFlight: new Set() };
      const handle = Object.freeze({ ticket, ownerSessionId: binding.owner.id, projectId: binding.projectId, conversationId: binding.conversationId, get expiresAt() { return record.expiresAt; } });
      finalizations.set(ticket, record);
      binding.finalizations.add(record);
      binding.owner.finalizations.add(record);
      finalizationHandles.set(handle, record);
      emit("finalization-admission-issued", record);
      return handle;
    },
    renewFinalization(handle, { ttlMs = finalizationTtlMs } = {}) {
      const record = finalizationHandles.get(handle);
      if (!record?.active || finalizations.get(record.ticket) !== record || record.completion) throw new Error("OhMyGame finalization admission cannot be renewed");
      if (bindings.get(record.binding.key) !== record.binding || owners.get(record.owner.id) !== record.owner) throw new Error("OhMyGame finalization binding changed");
      duration(ttlMs, 3_600_000);
      record.binding.assertFinalization();
      record.expiresAt = now() + ttlMs;
      emit("finalization-admission-renewed", record);
    },
    run,
    beginBindingDrain(handle) {
      const binding = bindingFor(handle);
      binding.phase = "draining";
      for (const request of [...binding.owner.requests]) if (matches(request, binding)) revokeRequest(request, "conversation-draining");
    },
    beginOwnerDrain(handle) {
      const owner = ownerFor(handle);
      owner.phase = "draining";
      for (const request of [...owner.requests]) revokeRequest(request, "owner-draining");
    },
    beginProjectDrain(projectId) {
      identifier(projectId, "project identity");
      projectFences.add(projectId);
      for (const request of [...requests.values()]) if (request.targets.some((selected) => selected.projectId === projectId)) revokeRequest(request, "project-draining");
    },
    async settleProjectRequests(projectId) {
      if (!projectFences.has(projectId)) throw new Error("OhMyGame project admission is not fenced");
      await bounded(Promise.all([...(projectOperations.get(projectId) ?? [])]), drainTimeoutMs);
    },
    resumeProject(projectId) {
      if (projectOperations.get(projectId)?.size || [...bindings.values()].some((binding) => binding.projectId === projectId && binding.phase === "draining")) throw new Error("OhMyGame project still has unconfirmed admission work");
      projectFences.delete(projectId);
    },
    async settleOwner(handle) {
      const owner = ownerFor(handle);
      if (owner.phase !== "draining") throw new Error("OhMyGame owner admission is not draining");
      await bounded(Promise.all([...owner.inFlight]), drainTimeoutMs);
    },
    completeFinalization(handle, receipt, confirmDurableClosure) {
      const record = finalizationHandles.get(handle);
      if (!record) return Promise.reject(new Error("Unknown OhMyGame finalization handle"));
      if (!record.active) return Promise.resolve(record.receipt);
      if (record.completion) return record.completion;
      if (typeof confirmDurableClosure !== "function") return Promise.reject(new Error("OhMyGame finalization requires Host durable closure confirmation"));
      const completion = (async () => {
        try {
          await bounded((async () => {
            await Promise.all([...record.inFlight]);
            record.binding.assertFinalization();
            if (await confirmDurableClosure({ ownerSessionId: record.owner.id, projectId: record.binding.projectId, conversationId: record.binding.conversationId }, receipt) !== true) throw new Error("OhMyGame finalization durable closure is unconfirmed");
          })(), drainTimeoutMs);
          if (bindings.get(record.binding.key) !== record.binding || owners.get(record.owner.id) !== record.owner) throw new Error("OhMyGame finalization binding changed before confirmation");
          record.binding.assertFinalization();
          record.active = false;
          record.receipt = receipt;
          finalizations.delete(record.ticket);
          record.binding.finalizations.delete(record);
          record.owner.finalizations.delete(record);
          record.controller.abort(new Error("OhMyGame finalization confirmed"));
          emit("finalization-admission-completed", record);
          return receipt;
        } catch (error) {
          record.error = error.message;
          emit("finalization-admission-unconfirmed", record, error.message);
          record.completion = undefined;
          throw error;
        }
      })();
      record.completion = completion;
      return completion;
    },
    releaseBinding(handle) {
      const binding = bindingFor(handle);
      if (binding.phase !== "draining" || binding.finalizations.size || binding.inFlight.size) throw new Error("OhMyGame durable binding still has unconfirmed admission work");
      bindings.delete(binding.key);
      binding.owner.bindings.delete(binding);
    },
    closeOwner(handle) {
      const owner = ownerFor(handle);
      if (owner.phase !== "draining" || owner.bindings.size || owner.finalizations.size || owner.inFlight.size) throw new Error("OhMyGame owner still has unconfirmed admission work");
      owners.delete(owner.id);
    },
    status() {
      return { owners: owners.size, requests: requests.size, bindings: bindings.size, finalizations: finalizations.size, inFlight: [...owners.values()].reduce((count, owner) => count + owner.inFlight.size, 0), expiredFinalizations: [...finalizations.values()].filter((record) => now() >= record.expiresAt).length, failures: [...finalizations.values()].filter((record) => record.error).map((record) => ({ ownerSessionId: record.owner.id, projectId: record.binding.projectId, conversationId: record.binding.conversationId, error: record.error })) };
    },
  });
}
