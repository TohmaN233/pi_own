import { randomUUID } from "node:crypto";
import { checkpointIds } from "./lifecycle.mjs";

const asyncMethods = ["prompt", "followUp", "steer", "compact", "navigateTree", "abort", "dispose", "setModel"];
const syncMethods = ["getContextUsage", "clearQueue", "abortCompaction", "getAllTools", "getSkills", "setActiveToolsByName", "setThinkingLevel"];
const managerMethods = ["getBranch", "buildSessionContext", "appendCustomEntry", "appendModelChange", "appendThinkingLevelChange", "branch"];

function send(channel, message) {
  return new Promise((resolve, reject) => {
    if (!channel.connected) return reject(new Error("OhMyGame session broker disconnected"));
    channel.send(message, (error) => error ? reject(error) : resolve());
  });
}

function snapshot(session) {
  return {
    messages: session.messages,
    model: session.model,
    runtime: session.runtime,
    profileId: session.profileId,
    emitsInitialUserMessage: session.emitsInitialUserMessage,
    thinkingLevel: session.thinkingLevel,
    tools: session.getAllTools?.(),
    skills: session.getSkills?.(),
    contextUsage: session.getContextUsage?.(),
    methods: asyncMethods.filter((name) => typeof session[name] === "function"),
    syncMethods: syncMethods.filter((name) => typeof session[name] === "function"),
    sessionManager: Boolean(session.sessionManager),
  };
}

/** Host-side session authority. The child can only access explicitly registered exact bindings. */
export function attachParentSessionBroker(channel, { createSession, resolveBinding, isBindingDraining = () => false, onDisposed = () => {}, authorizeOperation = (_message, _binding, invoke) => invoke(), logger = () => {} }) {
  const sessions = new Map();
  const creating = new Set();
  let closed = false;

  async function dispose(record) {
    if (record.disposing) return record.disposing;
    record.disposing = (async () => {
      if (!record.terminalReader && record.session.sessionManager) {
        if (typeof record.session.terminalBranchReader === "function") record.terminalReader = record.session.terminalBranchReader();
        else {
          const manager = record.session.sessionManager;
          record.terminalReader = () => structuredClone(manager.getBranch());
        }
      }
      record.controller.abort(new Error("OhMyGame session binding ended"));
      record.unsubscribe?.();
      if (!record.abortConfirmed) { await record.session.abort(); record.abortConfirmed = true; }
      if (!record.disposeConfirmed) { await record.session.dispose(); record.disposeConfirmed = true; }
      if (record.terminalReader) {
        record.terminalBranch = record.terminalReader();
        if (!Array.isArray(record.terminalBranch)) throw new Error("OhMyGame terminal ledger receipt is invalid");
      }
      await onDisposed(record.binding, record.capabilityDescriptor);
      sessions.delete(record.key);
      record.failure = undefined;
    })().catch((error) => {
      record.failure = error;
      record.disposing = undefined;
      throw error;
    });
    return record.disposing;
  }

  async function handle(message) {
    if (closed) throw new Error("OhMyGame session broker is closed");
    if (message.operation === "create") {
      if (typeof createSession !== "function") throw new Error("Pi Own session broker is not configured for OhMyGame");
      const projectId = message.project?.id;
      const conversationId = message.conversation?.summary?.id;
      const binding = resolveBinding(projectId, conversationId);
      if (!binding) throw new Error("OhMyGame conversation has no active Host session binding");
      if (isBindingDraining(binding)) throw new Error("OhMyGame Host binding is draining");
      const controller = new AbortController();
      const creation = { binding, controller };
      creation.done = new Promise((resolve) => { creation.finish = resolve; });
      creating.add(creation);
      let session;
      let record;
      try {
        session = await createSession({ ...binding, project: message.project, conversation: message.conversation, capabilityDescriptor: message.capabilityDescriptor, signal: controller.signal });
        if (closed || controller.signal.aborted) {
          await session.abort();
          await session.dispose();
          throw new Error("OhMyGame Host session binding ended during creation");
        }
        for (const method of ["prompt", "abort", "dispose", "subscribe"]) if (typeof session[method] !== "function") throw new Error(`Pi Own session broker is missing ${method}`);
        const key = randomUUID();
        record = { key, binding, session, controller, capabilityDescriptor: message.capabilityDescriptor };
        sessions.set(key, record);
        record.unsubscribe = session.subscribe((event) => {
          // Upstream reads the ledger synchronously inside its SDK listener.
          // Capture that exact event boundary before Host appends the message.
          const eventBranch = ["message_start", "message_end"].includes(event.type) && session.sessionManager
            ? structuredClone(session.sessionManager.getBranch()) : undefined;
          void Promise.resolve().then(() => {
          // Pi appends finalized messages just after emitting the SDK event.
          // Preserve its identity by the authoritative persisted entry ID.
          const messageEntryId = event.type === "message_end" && session.sessionManager
            ? session.sessionManager.getBranch().findLast((entry) => entry.type === "message" && entry.message === event.message)?.id
            : undefined;
          return send(channel, { type: "broker-event", sessionKey: key, event, eventBranch, messageEntryId, snapshot: snapshot(session) });
          }).catch((error) => {
            logger({ event: "broker-event-failed", sessionId: binding.sessionId, error: error.message });
            void dispose(record).catch((cause) => logger({ event: "broker-dispose-failed", error: cause.message }));
          });
        });
        const initialCheckpointIds = session.readPersistedCheckpointIds?.() ?? checkpointIds(session.sessionManager?.getBranch() ?? []);
        return { sessionKey: key, snapshot: snapshot(session), initialCheckpointIds };
      } catch (error) {
        if (record) { record.unsubscribe?.(); sessions.delete(record.key); }
        if (session && !controller.signal.aborted) { await session.abort(); await session.dispose(); }
        throw error;
      } finally { creating.delete(creation); creation.finish(); }
    }
    const record = sessions.get(message.sessionKey);
    if (!record || record.disposing || (record.failure && message.operation !== "dispose") || resolveBinding(record.binding.projectId, record.binding.conversationId) !== record.binding) throw new Error("OhMyGame Host session binding is unavailable");
    if (isBindingDraining(record.binding) && !["abort", "dispose"].includes(message.operation)) throw new Error("OhMyGame Host binding is draining");
    if (!asyncMethods.includes(message.operation) || typeof record.session[message.operation] !== "function") throw new Error(`Unsupported OhMyGame broker operation: ${message.operation}`);
    if (message.operation === "dispose") {
      const finalSnapshot = record.finalSnapshot ??= snapshot(record.session);
      await dispose(record);
      const terminalBranch = record.terminalBranch;
      return { value: undefined, snapshot: finalSnapshot, ...(terminalBranch ? { terminalBranch } : {}) };
    }
    const value = await record.session[message.operation](...(message.args ?? []));
    return { value, snapshot: snapshot(record.session) };
  }

  const listener = (message) => {
    if (message?.type !== "broker-request" || typeof message.requestId !== "string") return;
    const binding = message.operation === "create" ? resolveBinding(message.project?.id, message.conversation?.summary?.id) : sessions.get(message.sessionKey)?.binding;
    void Promise.resolve().then(() => authorizeOperation(message, binding, () => handle(message), sessions.get(message.sessionKey)?.session)).then(
      (value) => send(channel, { type: "broker-response", requestId: message.requestId, value }),
      (error) => send(channel, { type: "broker-response", requestId: message.requestId, error: { message: error.message, code: error.code } }),
    ).catch((error) => logger({ event: "broker-response-failed", error: error.message }));
  };
  channel.on("message", listener);
  return {
    async invokeSynchronous(method, args) {
      if (closed || method !== "session" || !Array.isArray(args)) throw new Error("Invalid synchronous OhMyGame broker operation");
      const envelope = args.length === 1 && args[0] && typeof args[0] === "object" ? args[0] : undefined;
      const [key, operation, ...parameters] = envelope ? [envelope.sessionKey, envelope.operation, ...(envelope.args ?? [])] : args;
      const record = sessions.get(key);
      if (!record || record.disposing || record.failure || resolveBinding(record.binding.projectId, record.binding.conversationId) !== record.binding) throw new Error("OhMyGame Host session binding is unavailable");
      if (typeof operation !== "string") throw new Error("Invalid synchronous OhMyGame session method");
      return authorizeOperation({ ...envelope, operation, args: parameters }, record.binding, async () => {
      if (operation.startsWith("sessionManager.")) {
        const name = operation.slice("sessionManager.".length);
        if (!managerMethods.includes(name) || typeof record.session.sessionManager?.[name] !== "function") throw new Error(`Unsupported OhMyGame session manager operation: ${name}`);
        return await record.session.sessionManager[name](...parameters);
      }
      if (!syncMethods.includes(operation) || typeof record.session[operation] !== "function") throw new Error(`Unsupported synchronous OhMyGame session operation: ${operation}`);
      if (operation === "setActiveToolsByName") {
        // Upstream owns project tool preferences. Host owns the frozen Pi
        // capability ceiling, so the request can select only its admitted subset.
        const ceiling = new Set(record.session.getAllTools().map((tool) => tool.name));
        if (!Array.isArray(parameters[0]) || parameters[0].some((name) => typeof name !== "string")) throw new Error("Invalid OhMyGame active tool selection");
        const selected = parameters[0].filter((name) => ceiling.has(name));
        logger({ event: "host-tool-selection-bounded", sessionId: record.binding.sessionId, selected: selected.length });
        return await record.session.setActiveToolsByName(selected);
      }
      return await record.session[operation](...parameters);
      });
    },
    async releaseBinding(projectId, conversationId) {
      const matches = (binding) => binding.projectId === projectId && binding.conversationId === conversationId;
      const pendingCreations = [...creating].filter((record) => matches(record.binding));
      for (const record of pendingCreations) record.controller.abort(new Error("OhMyGame Host binding released"));
      await Promise.all([...sessions.values()].filter((record) => matches(record.binding)).map(dispose));
      await Promise.all(pendingCreations.map((record) => record.done));
    },
    async abortBinding(projectId, conversationId) {
      await Promise.all([...sessions.values()].filter((record) => record.binding.projectId === projectId && record.binding.conversationId === conversationId).map((record) => record.session.abort()));
    },
    async releaseSession(sessionId) {
      const pendingCreations = [...creating].filter((record) => record.binding.sessionId === sessionId);
      for (const record of pendingCreations) record.controller.abort(new Error("OhMyGame Host lease released"));
      await Promise.all([...sessions.values()].filter((record) => record.binding.sessionId === sessionId).map(dispose));
      await Promise.all(pendingCreations.map((record) => record.done));
    },
    async close() {
      closed = true;
      channel.removeListener("message", listener);
      const pendingCreations = [...creating];
      for (const record of pendingCreations) record.controller.abort(new Error("OhMyGame daemon closed"));
      await Promise.all([...sessions.values()].map(dispose));
      await Promise.all(pendingCreations.map((record) => record.done));
    },
  };
}

/** Child-side async CodingSession proxy. All model execution stays in the Host. */
export function createChildSessionFactory(channel, synchronous, capabilities, { admissionForOperation, runEvent = (_binding, work) => work() } = {}) {
  const pending = new Map();
  const sessions = new Map();
  const request = (message) => {
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      pending.set(requestId, { resolve, reject });
      void send(channel, { ...message, type: "broker-request", requestId }).catch((error) => { pending.delete(requestId); reject(error); });
    });
  };
  channel.on("message", (message) => {
    if (message?.type === "broker-response") {
      const waiter = pending.get(message.requestId);
      if (!waiter) return;
      pending.delete(message.requestId);
      if (message.error) waiter.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
      else waiter.resolve(message.value);
    }
    if (message?.type === "broker-event") {
      const record = sessions.get(message.sessionKey);
      if (!record) return;
      record.current = message.snapshot;
      if (message.messageEntryId) record.messageReferences.set(message.messageEntryId, message.event.message);
      record.eventBranch = message.eventBranch;
      try { runEvent(record.binding, () => { for (const listener of record.listeners) listener(message.event); }); }
      finally { record.eventBranch = undefined; }
    }
  });
  channel.once("disconnect", () => {
    for (const waiter of pending.values()) waiter.reject(new Error("Pi Own session broker disconnected"));
    pending.clear();
    sessions.clear();
  });
  return async (project, conversation, context) => {
    const binding = { projectId: project.id, conversationId: conversation.summary.id };
    if (context && !capabilities) throw new Error("OhMyGame project capability bridge is not configured");
    const capabilityDescriptor = context ? await capabilities.register(context, binding) : undefined;
    let created;
    try { created = await request({ operation: "create", project, conversation, capabilityDescriptor, admission: admissionForOperation?.(binding, "create", []) }); }
    catch (error) {
      if (capabilityDescriptor) await capabilities.release(capabilityDescriptor.id);
      throw error;
    }
    const record = { binding, current: created.snapshot, listeners: new Set(), messageReferences: new Map() };
    sessions.set(created.sessionKey, record);
    const proxy = {
      initialCheckpointIds: created.initialCheckpointIds,
      get messages() { return record.current.messages; },
      get model() { return record.current.model; },
      get runtime() { return record.current.runtime; },
      get profileId() { return record.current.profileId; },
      get emitsInitialUserMessage() { return record.current.emitsInitialUserMessage; },
      get thinkingLevel() { return record.current.thinkingLevel; },
      getAllTools: () => record.current.tools ?? [],
      getSkills: () => record.current.skills ?? [],
      getContextUsage: () => record.current.contextUsage,
      subscribe(listener) { record.listeners.add(listener); return () => record.listeners.delete(listener); },
    };
    for (const operation of record.current.methods) proxy[operation] = async (...args) => {
      const result = operation === "dispose" && record.parentDisposed
        ? { value: undefined, snapshot: record.current, terminalBranch: record.terminalBranch }
        : await request({ operation, sessionKey: created.sessionKey, args, admission: admissionForOperation?.(binding, operation, args) });
      record.current = result.snapshot;
      if (operation === "dispose") {
        record.parentDisposed = true;
        record.terminalBranch = result.terminalBranch;
        if (capabilityDescriptor) await capabilities.release(capabilityDescriptor.id);
        sessions.delete(created.sessionKey);
      }
      return operation === "dispose" ? { terminalBranch: record.terminalBranch } : result.value;
    };
    if (synchronous) {
      const call = (operation, ...args) => admissionForOperation
        ? synchronous.call("session", { sessionKey: created.sessionKey, operation, args, admission: admissionForOperation(binding, operation, args) })
        : synchronous.call("session", created.sessionKey, operation, ...args);
      for (const operation of record.current.syncMethods ?? []) proxy[operation] = (...args) => call(operation, ...args);
      if (record.current.sessionManager) {
        proxy.sessionManager = {};
        for (const method of managerMethods) proxy.sessionManager[method] = (...args) => {
          const value = method === "getBranch" && record.eventBranch !== undefined ? record.eventBranch : call(`sessionManager.${method}`, ...args);
          if (method === "getBranch") for (const entry of value) {
            if (entry.type === "message" && record.messageReferences.has(entry.id)) entry.message = record.messageReferences.get(entry.id);
          }
          return value;
        };
      }
    } else if (record.current.sessionManager) throw new Error("OhMyGame session manager requires the authenticated synchronous Host bridge");
    return proxy;
  };
}
