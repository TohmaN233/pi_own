import { randomUUID } from "node:crypto";

const requestType = "ohmygame-capability-request";
const responseType = "ohmygame-capability-response";
const updateType = "ohmygame-capability-update";

function send(channel, message) {
  return new Promise((resolve, reject) => {
    if (!channel.connected) return reject(new Error("OhMyGame capability transport disconnected"));
    channel.send(message, (error) => error ? reject(error) : resolve());
  });
}

// JSON Schema crosses the SDK 1.3/1.5 boundary as plain JSON. Pi 1.5's
// pi-schema accepts JSON Schema directly, including TypeBox-produced schemas.
function json(value) { return JSON.parse(JSON.stringify(value)); }

/** Keeps real tool closures, plugin grants and checkpoint stores in the daemon. */
export function attachWorkerCapabilities(channel, { runInScope = (_binding, work) => work() } = {}) {
  const contexts = new Map();
  const running = new Map();
  const fencedContexts = new Set();
  const releases = new Map();
  let closed = false;
  async function handle(message) {
    if (closed) throw new Error("OhMyGame capability service is closed");
    const entry = contexts.get(message.capabilityId);
    if (!entry) throw new Error("OhMyGame project capabilities are no longer available");
    const { context, binding } = entry;
    if (message.operation === "release") {
      const previous = releases.get(message.capabilityId);
      if (previous) return previous;
      fencedContexts.add(message.capabilityId);
      const release = (async () => {
        for (const call of running.values()) if (call.capabilityId === message.capabilityId) call.controller.abort();
        await Promise.all([...running.values()].filter((call) => call.capabilityId === message.capabilityId).map((call) => call.done));
        await context.close?.();
        contexts.delete(message.capabilityId);
        fencedContexts.delete(message.capabilityId);
      })();
      releases.set(message.capabilityId, release);
      try { return await release; }
      finally { if (releases.get(message.capabilityId) === release) releases.delete(message.capabilityId); }
    }
    if (fencedContexts.has(message.capabilityId)) throw new Error("OhMyGame project capabilities are draining or cleanup failed");
    if (message.operation === "snapshot") return runInScope(binding, () => context.snapshotBeforeMessage());
    if (message.operation === "turnNotice") return runInScope(binding, () => context.turnNotice());
    if (message.operation === "guardMcp") return runInScope(binding, () => context.guardMcp());
    if (message.operation === "filterMcpTools") {
      return runInScope(binding, async () => {
        const reason = await context.guardMcp();
        if (reason) throw new Error(reason);
        if (typeof context.filterMcpTools !== "function") throw new Error("OhMyGame MCP tool selectors are unavailable");
        return context.filterMcpTools(message.server, message.names);
      });
    }
    if (message.operation !== "execute") throw new Error(`Unknown OhMyGame capability operation ${message.operation}`);
    const tool = context.tools.find((candidate) => candidate.name === message.name);
    if (!tool) throw new Error(`OhMyGame project tool is unavailable: ${message.name}`);
    if (running.has(message.requestId)) throw new Error("Duplicate OhMyGame capability execution");
    const controller = new AbortController();
    const call = { capabilityId: message.capabilityId, controller, done: undefined };
    running.set(message.requestId, call);
    let updates = Promise.resolve();
    call.done = runInScope(binding, async () => {
      try {
        await context.guardTool(message.name);
        controller.signal.throwIfAborted();
        const result = await tool.execute(message.toolCallId, message.params, controller.signal, (update) => {
          updates = updates.then(() => send(channel, { type: updateType, requestId: message.requestId, update: json(update) }));
          void updates.catch(() => {}); // The execution awaits and propagates delivery failure.
        });
        await updates;
        return json(result);
      } finally { running.delete(message.requestId); }
    });
    return call.done;
  }
  const listener = (message) => {
    if (message?.type !== requestType || typeof message.requestId !== "string") return;
    if (message.operation === "cancel") {
      const call = running.get(message.targetRequestId);
      if (call?.capabilityId === message.capabilityId) call.controller.abort(new Error("Host cancelled OhMyGame tool"));
      return;
    }
    void handle(message).then(
      (value) => send(channel, { type: responseType, requestId: message.requestId, value }),
      (error) => send(channel, { type: responseType, requestId: message.requestId, error: { message: error instanceof Error ? error.message : String(error), code: error?.code } }),
    ).catch((error) => { console.error("[ohmygame-capabilities] response delivery failed", error); });
  };
  channel.on("message", listener);
  return {
    async release(id) {
      if (!contexts.has(id)) return;
      return handle({ capabilityId: id, operation: "release" });
    },
    async register(context, binding) {
      if (closed) throw new Error("OhMyGame capability service is closed");
      if (!Array.isArray(context?.tools) || typeof context.snapshotBeforeMessage !== "function" || typeof context.guardMcp !== "function"
        || typeof context.guardTool !== "function" || typeof context.resolvePluginSkills !== "function" || typeof context.turnNotice !== "function") {
        throw new Error("OhMyGame project capability context is incomplete");
      }
      if (Object.keys(context.mcpConfig?.mcpServers ?? {}).length && typeof context.filterMcpTools !== "function") throw new Error("OhMyGame project MCP requires its upstream tool selector guard");
      const names = new Set();
      for (const tool of context.tools) {
        if (!tool.name || names.has(tool.name) || typeof tool.execute !== "function" || !tool.parameters) throw new Error("Invalid or duplicate OhMyGame project tool");
        if (tool.prepareArguments || tool.prepareLoadout) throw new Error(`OhMyGame tool ${tool.name} requires an unsupported callable SDK preparation hook`);
        names.add(tool.name);
      }
      const skills = await context.resolvePluginSkills();
      if (skills.length && typeof context.resolvePluginRoots !== "function") throw new Error("OhMyGame plugin Skills require selected/granted plugin roots");
      const pluginRoots = await context.resolvePluginRoots?.() ?? [];
      const id = randomUUID();
      const descriptor = json({
        version: 1, id, workspacePath: context.workspacePath,
        tools: context.tools.map(({ name, label, description, parameters, promptSnippet, promptGuidelines, namespace, outputSchema, constrainedSampling, annotations, reachesTools }) =>
          ({ name, label, description, parameters, promptSnippet, promptGuidelines, namespace, outputSchema, constrainedSampling, annotations, reachesTools })),
        skills, pluginRoots, mcp: context.mcpConfig, instructions: context.instructions ?? [],
      });
      contexts.set(id, { context, binding: binding ? { ...binding } : undefined });
      return descriptor;
    },
    async close() {
      closed = true;
      channel.removeListener("message", listener);
      for (const call of running.values()) call.controller.abort(new Error("OhMyGame daemon closing"));
      await Promise.allSettled([...running.values()].map((call) => call.done));
      const results = await Promise.allSettled([...contexts.values()].map(({ context }) => context.close?.()));
      contexts.clear();
      fencedContexts.clear();
      const errors = results.filter((result) => result.status === "rejected").map((result) => result.reason);
      if (errors.length) throw new AggregateError(errors, "OhMyGame capability cleanup failed");
    },
  };
}

/** Every call revalidates the Host lease and project before crossing to a writer. */
export function attachHostCapabilities(channel, { validate }) {
  if (typeof validate !== "function") throw new Error("OhMyGame capabilities require Host authorization");
  const pending = new Map();
  let closed = false;
  const disconnect = () => {
    closed = true;
    for (const call of pending.values()) call.reject(new Error("OhMyGame capability transport disconnected"));
    pending.clear();
  };
  const listener = (message) => {
    if (message?.type !== responseType && message?.type !== updateType) return;
    const call = pending.get(message.requestId);
    if (!call) return;
    if (message.type === updateType) {
      try { validate(call.capabilityId); call.onUpdate?.(message.update); }
      catch (error) { call.reject(error); void call.cancel().catch((cause) => console.error("[ohmygame-capabilities] cancellation failed", cause)); }
      return;
    }
    pending.delete(message.requestId);
    if (message.error) call.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
    else {
      try { validate(call.capabilityId); call.resolve(message.value); }
      catch (error) { call.reject(error); }
    }
  };
  channel.on("message", listener);
  channel.once("disconnect", disconnect);
  async function invoke(capabilityId, operation, payload = {}, signal, onUpdate) {
    if (closed) throw new Error("OhMyGame capability transport is closed");
    validate(capabilityId);
    signal?.throwIfAborted();
    const requestId = randomUUID();
    const cancel = () => send(channel, { type: requestType, requestId: randomUUID(), capabilityId, operation: "cancel", targetRequestId: requestId });
    const abort = () => { void cancel().catch((error) => { pending.get(requestId)?.reject(error); }); };
    const result = new Promise((resolve, reject) => { pending.set(requestId, { resolve, reject, onUpdate, capabilityId, cancel }); });
    signal?.addEventListener("abort", abort, { once: true });
    try {
      await send(channel, { type: requestType, requestId, capabilityId, operation, ...payload });
      if (signal?.aborted) abort();
      // Cancellation keeps ownership until the actual tool has settled.
      return await result;
    } finally { pending.delete(requestId); signal?.removeEventListener("abort", abort); }
  }
  return {
    execute: (id, name, toolCallId, params, signal, onUpdate) => invoke(id, "execute", { name, toolCallId, params }, signal, onUpdate),
    snapshot: (id) => invoke(id, "snapshot"),
    turnNotice: (id) => invoke(id, "turnNotice"),
    guardMcp: (id) => invoke(id, "guardMcp"),
    filterMcpTools: (id, server, names) => invoke(id, "filterMcpTools", { server, names }),
    release: (id) => invoke(id, "release"),
    close() { channel.removeListener("message", listener); channel.removeListener("disconnect", disconnect); disconnect(); },
  };
}
