import { randomUUID } from "node:crypto";
import path from "node:path";
import { createOwnedPlaytestService, WEB_GAME_USE_CAPABILITIES } from "../desktop/playtest-owner.mjs";
import { launchElectronPlaytestHelper } from "../desktop/electron-helper-client.mjs";
import { createPlaytestDaemonAccess } from "./daemon-access.mjs";

const requestType = "ohmygame-playtest-request";
const responseType = "ohmygame-playtest-response";
const watchType = "ohmygame-playtest-watch";
const idPattern = /^[A-Za-z0-9_-]{1,128}$/u;
const conversationIdPattern = /^(?:(?:external|plugin):)?[A-Za-z0-9_-]{1,128}$/u;
const DESKTOP_CONVERSATION_ID = "__desktop__";
const projectScoped = (id) => id === DESKTOP_CONVERSATION_ID || id.startsWith("external:") || id.startsWith("plugin:");

export function electronExecutablePath(sourceRoot, platform = process.platform) {
  if (typeof sourceRoot !== "string" || !path.isAbsolute(sourceRoot)) throw new TypeError("Electron needs an absolute pinned source directory");
  const directory = path.join(sourceRoot, "node_modules", "electron", "dist");
  if (platform === "win32") return path.join(directory, "electron.exe");
  if (platform === "darwin") return path.join(directory, "Electron.app", "Contents", "MacOS", "Electron");
  if (platform === "linux") return path.join(directory, "electron");
  throw new Error(`OhMyGame game-use Electron is unsupported on ${platform}`);
}

function send(channel, message) {
  return new Promise((resolve, reject) => {
    if (!channel.connected) return reject(new Error("The OhMyGame game-use bridge is disconnected"));
    try { channel.send(message, (error) => error ? reject(error) : resolve()); }
    catch (error) { reject(error); }
  });
}

function identity(projectId, conversationId) {
  if (typeof projectId !== "string" || !idPattern.test(projectId) || typeof conversationId !== "string" || !conversationIdPattern.test(conversationId)) {
    throw new Error("Invalid game-use project or conversation identity");
  }
  return JSON.stringify([projectId, conversationId]);
}

/** Reusable per-conversation worker adapters, with no authority to name a Host owner. */
export function attachWorkerPlaytest(channel) {
  const pending = new Map(), drivers = new Map();
  let closed = false;
  function cancel(id, projectId, conversationId) {
    return send(channel, { type: requestType, operation: "cancel", requestId: id, projectId, conversationId });
  }
  const listener = (message) => {
    if (message?.type === watchType) {
      const driver = drivers.get(identity(message.projectId, message.conversationId));
      if (driver) for (const listener of driver.listeners) listener(message.state);
      return;
    }
    if (message?.type !== responseType || typeof message.requestId !== "string") return;
    const waiter = pending.get(message.requestId);
    if (!waiter) return;
    pending.delete(message.requestId);
    if (message.error) waiter.reject(new Error(message.error));
    else waiter.resolve(message.value);
  };
  const disconnect = () => {
    closed = true;
    for (const waiter of pending.values()) waiter.reject(new Error("The OhMyGame game-use Host disconnected before completion"));
    pending.clear();
  };
  channel.on("message", listener);
  channel.once("disconnect", disconnect);
  async function invoke(operation, payload, signal) {
    if (closed) throw new Error("The OhMyGame game-use bridge is closed");
    signal?.throwIfAborted();
    const { projectId, conversationId } = payload;
    const requestId = randomUUID();
    const result = new Promise((resolve, reject) => pending.set(requestId, { resolve, reject, projectId, conversationId }));
    const abort = () => { void cancel(requestId, projectId, conversationId).catch((error) => pending.get(requestId)?.reject(error)); };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      await send(channel, { type: requestType, operation, requestId, ...payload });
      if (signal?.aborted) abort();
      return await result;
    } finally { pending.delete(requestId); signal?.removeEventListener("abort", abort); }
  }
  function bind(projectId, conversationId) {
    const key = identity(projectId, conversationId);
    const previous = drivers.get(key);
    if (previous) return previous.public;
    const driver = { listeners: new Set(), stopped: false };
    const dispatch = async (operation, payload, signal) => {
      if (driver.stopped) throw new Error("The OhMyGame game-use conversation is closed");
      return invoke(operation, { projectId, conversationId, ...payload }, signal);
    };
    driver.public = Object.freeze({
      get available() { return !closed && !driver.stopped; },
      capabilities: WEB_GAME_USE_CAPABILITIES,
      request: (request, signal) => dispatch("request", { request }, signal),
      setVisible: (visible) => dispatch("visibility", { visible }),
      onWatchState(listener) { driver.listeners.add(listener); return () => driver.listeners.delete(listener); },
      // The Host holds the authoritative drain receipt and closes the helper.
      close() {
        driver.stopped = true;
        drivers.delete(key);
        if (conversationId.startsWith("plugin:")) {
          return invoke("releasePlugin", { projectId, conversationId });
        }
        if (conversationId.startsWith("external:")) {
          void send(channel, { type: requestType, operation: "releaseExternal", requestId: randomUUID(), projectId, conversationId }).catch(() => {});
        }
      },
    });
    drivers.set(key, driver);
    return driver.public;
  }
  return Object.freeze({
    bind,
    async bindPlugin(caller, signal) {
      const { projectId, conversationId } = await invoke("bindPlugin", { caller }, signal);
      const driver = bind(projectId, conversationId);
      return { projectId, driver };
    },
    /** Original upstream `key` is `${project.id}:${conversation.summary.id}` or `${project.id}:external:${sessionId}`. */
    createOwnedPlaytestDriver(projectId, key) {
      if (typeof key !== "string" || !key.startsWith(`${projectId}:`)) throw new Error("Invalid upstream game-use owner key");
      const conversationId = key.slice(projectId.length + 1);
      return bind(projectId, conversationId);
    },
    close() {
      channel.removeListener("message", listener);
      channel.removeListener("disconnect", disconnect);
      for (const [id, call] of pending) void cancel(id, call.projectId, call.conversationId).catch((error) => console.error("[ohmygame-playtest] cancellation failed", error));
      disconnect();
    },
  });
}

/** Host-side admission, lifecycle, and bridge to the private daemon. */
export function attachHostPlaytest(channel, { resolveBinding, resolveExternalBinding, resolvePluginProject, authorizeDesktopProject, isBindingDraining, authorizeBinding, assertProject,
  gateway, startHelper, sourceRoot, frontendRoot, temporaryRoot, environment, logger = () => {}, onDisconnect = () => {} }) {
  for (const [name, value] of Object.entries({ resolveBinding, isBindingDraining, authorizeBinding, assertProject, gateway, logger, onDisconnect })) {
    if (typeof value !== "function") throw new TypeError(`OhMyGame game use needs ${name}`);
  }
  const pending = new Map(), watchers = new Map(), externalBindings = new Map(), desktopBindings = new Map(), pluginBindings = new Map();
  const draining = new Map();
  const ownerVisibility = new Map(), ownerDrivers = new Map();
  let disconnected = false, closing = false;
  const desktopBindingKey = (sessionId, projectId) => JSON.stringify([sessionId, projectId]);
  const resolveAnyBinding = (projectId, conversationId, ownerSessionId) => {
    if (conversationId === DESKTOP_CONVERSATION_ID) {
      return ownerSessionId ? desktopBindings.get(desktopBindingKey(ownerSessionId, projectId)) : undefined;
    }
    if (typeof conversationId === "string" && conversationId.startsWith("external:")) {
      const key = identity(projectId, conversationId);
      let binding = externalBindings.get(key);
      if (!binding && typeof resolveExternalBinding === "function") {
        binding = resolveExternalBinding(projectId, conversationId);
        if (binding) externalBindings.set(key, binding);
      }
      return binding;
    }
    if (conversationId.startsWith("plugin:")) return pluginBindings.get(identity(projectId, conversationId));
    return resolveBinding(projectId, conversationId);
  };
  const authorizeScope = async (scope) => {
    if (scope.conversationId === DESKTOP_CONVERSATION_ID) {
      return typeof authorizeDesktopProject === "function" && await authorizeDesktopProject(scope.ownerSessionId, scope.projectId) === true;
    }
    const binding = resolveAnyBinding(scope.projectId, scope.conversationId, scope.ownerSessionId);
    if (!binding || binding.sessionId !== scope.ownerSessionId) return false;
    if (projectScoped(scope.conversationId)) {
      return typeof authorizeDesktopProject === "function" && await authorizeDesktopProject(scope.ownerSessionId, scope.projectId) === true &&
        resolveAnyBinding(scope.projectId, scope.conversationId, scope.ownerSessionId) === binding;
    }
    return await authorizeBinding(binding) === true && resolveBinding(scope.projectId, scope.conversationId) === binding;
  };
  const access = createPlaytestDaemonAccess({ gateway, authorizeScope, assertProject });
  const makeHelper = startHelper ?? ((callbacks) => launchElectronPlaytestHelper({
    executable: electronExecutablePath(sourceRoot),
    sourceRoot, frontendRoot, temporaryRoot, environment, ...callbacks,
  }));
  const service = createOwnedPlaytestService({ startHelper: makeHelper, authorizeScope, ...access, logger });
  function scopeFor(binding) {
    if (!binding || typeof binding.sessionId !== "string" || !idPattern.test(binding.sessionId)) throw new Error("Game use has no active Host session binding");
    identity(binding.projectId, binding.conversationId);
    return { ownerSessionId: binding.sessionId, projectId: binding.projectId, conversationId: binding.conversationId };
  }
  function driverFor(binding) {
    const scope = scopeFor(binding);
    const key = identity(scope.projectId, scope.conversationId);
    const driver = service.bind(scope);
    if (!ownerDrivers.has(scope.ownerSessionId)) ownerDrivers.set(scope.ownerSessionId, new Map());
    ownerDrivers.get(scope.ownerSessionId).set(key, driver);
    if (!watchers.has(key)) {
      const unsubscribe = driver.onWatchState((state) => {
        void send(channel, { type: watchType, projectId: scope.projectId, conversationId: scope.conversationId, state })
          .catch((error) => logger({ component: "ohmygame-playtest", event: "watch-delivery-failed", error: error.message, ...scope }));
      });
      watchers.set(key, unsubscribe);
    }
    return driver;
  }
  function desktopDriverFor(sessionId, projectId) {
    const binding = Object.freeze({ sessionId, projectId, conversationId: DESKTOP_CONVERSATION_ID });
    desktopBindings.set(desktopBindingKey(sessionId, projectId), binding);
    return driverFor(binding);
  }
  async function bindPlugin(caller, signal) {
    if (!caller || typeof caller.folder !== "string" || !path.isAbsolute(caller.folder) ||
        typeof caller.plugin !== "string" || caller.plugin.length === 0 || caller.plugin.length > 256 ||
        !Number.isSafeInteger(caller.generation) || typeof resolvePluginProject !== "function") {
      throw new Error("Invalid OhMyGame plugin game caller");
    }
    const { folder, plugin, generation } = caller;
    const callerKey = JSON.stringify([folder, plugin, generation]);
    const { sessionId, projectId } = await resolvePluginProject(folder);
    signal.throwIfAborted();
    const existing = [...pluginBindings.values()].find((binding) =>
      binding.sessionId === sessionId && binding.projectId === projectId && binding.callerKey === callerKey);
    if (existing) {
      await existing.ready;
      signal.throwIfAborted();
      if (draining.has(existing) || resolveAnyBinding(projectId, existing.conversationId) !== existing) throw new Error("The plugin's game-use Host binding is draining");
      return { projectId, conversationId: existing.conversationId };
    }
    const conversationId = `plugin:${randomUUID()}`;
    const binding = { sessionId, projectId, conversationId, callerKey };
    const key = identity(projectId, conversationId);
    pluginBindings.set(key, binding);
    binding.ready = access.authorizedProject(scopeFor(binding));
    try {
      await binding.ready;
      if (draining.has(binding) || pluginBindings.get(key) !== binding) throw new Error("The plugin's game-use Host binding is draining");
      return { projectId, conversationId };
    } catch (error) {
      pluginBindings.delete(key);
      throw error;
    }
  }
  const listener = (message) => {
    if (message?.type !== requestType || typeof message.requestId !== "string" || !idPattern.test(message.requestId)) return;
    if (message.operation === "cancel") {
      const active = pending.get(message.requestId);
      if (active && active.projectId === message.projectId && active.conversationId === message.conversationId) active.controller.abort(new Error("The Host conversation cancelled game use"));
      return;
    }
    if (message.operation === "releaseExternal") {
      if (typeof message.conversationId === "string" && message.conversationId.startsWith("external:")) {
        const key = identity(message.projectId, message.conversationId);
        const binding = externalBindings.get(key);
        if (binding) {
          void releaseBinding(binding).catch((error) => logger({ component: "ohmygame-playtest", event: "external-release-failed", error: error.message }));
        }
      }
      return;
    }
    if (pending.has(message.requestId)) {
      void send(channel, { type: responseType, requestId: message.requestId, error: "Duplicate game-use request" }).catch((error) => logger({ event: "response-failed", error: error.message }));
      return;
    }
    const controller = new AbortController();
    const active = { controller, projectId: message.projectId, conversationId: message.conversationId };
    pending.set(message.requestId, active);
    active.done = (async () => {
      if (closing || disconnected) throw new Error("The OhMyGame game-use Host is closing");
      if (message.operation === "bindPlugin") return bindPlugin(message.caller, controller.signal);
      identity(message.projectId, message.conversationId);
      const binding = resolveAnyBinding(message.projectId, message.conversationId);
      if (message.operation === "releasePlugin" && message.conversationId.startsWith("plugin:")) {
        if (binding) await releaseBinding(binding, active);
        return;
      }
      if (!binding || draining.has(binding) || (!projectScoped(message.conversationId) && isBindingDraining(binding))) throw new Error("The game-use conversation has no active Host binding");
      if (!await authorizeScope(scopeFor(binding))) {
        throw new Error("The game-use Host binding changed");
      }
      controller.signal.throwIfAborted();
      const driver = driverFor(binding);
      if (message.operation === "request") {
        const result = await driver.request(message.request, controller.signal);
        if (message.request?.operation === "open" && ownerVisibility.get(binding.sessionId) === true) {
          await driver.setVisible(true).catch(() => {});
        }
        return result;
      }
      if (message.operation === "visibility") return driver.setVisible(message.visible);
      throw new Error("Unsupported game-use bridge operation");
    })();
    void active.done.then(
      (value) => send(channel, { type: responseType, requestId: message.requestId, value }),
      (error) => send(channel, { type: responseType, requestId: message.requestId, error: error instanceof Error ? error.message : String(error) }),
    ).catch((error) => logger({ component: "ohmygame-playtest", event: "response-failed", error: error.message }))
      .finally(() => pending.delete(message.requestId));
  };
  const disconnect = () => {
    disconnected = true;
    for (const call of pending.values()) call.controller.abort(new Error("The OhMyGame worker disconnected"));
    onDisconnect(new Error("OhMyGame worker disconnected while the game-use Host may own sessions"));
  };
  channel.on("message", listener);
  channel.once("disconnect", disconnect);
  async function releaseBinding(binding, initiatingCall) {
    if (!projectScoped(binding.conversationId) && resolveBinding(binding.projectId, binding.conversationId) !== binding) {
      throw new Error("Game-use drain lost its original Host binding");
    }
    const scope = scopeFor(binding);
    if (draining.has(binding)) return draining.get(binding);
    const releasing = (async () => {
      const calls = [...pending.values()].filter((item) => item !== initiatingCall && item.projectId === scope.projectId && item.conversationId === scope.conversationId);
      for (const call of calls) call.controller.abort(new Error("The game-use Host binding is draining"));
      await Promise.allSettled(calls.map((call) => call.done));
      // Revoking plugin access does not prevent closing the Host's own window.
      // Saving recordings still requires their exact project authorization.
      await service.release(scope, { allowRevokedClose: projectScoped(scope.conversationId) });
      const key = identity(scope.projectId, scope.conversationId);
      watchers.get(key)?.();
      watchers.delete(key);
      externalBindings.delete(key);
      pluginBindings.delete(key);
      if (scope.conversationId === DESKTOP_CONVERSATION_ID) desktopBindings.delete(desktopBindingKey(scope.ownerSessionId, scope.projectId));
      ownerDrivers.get(scope.ownerSessionId)?.delete(key);
    })();
    draining.set(binding, releasing);
    try { await releasing; } finally { draining.delete(binding); }
  }
  function watchStateForOwner(sessionId) {
    const map = ownerDrivers.get(sessionId);
    let visible = ownerVisibility.get(sessionId) === true;
    let activeSessions = 0;
    if (map) {
      for (const driver of map.values()) {
        const st = driver.watchState();
        if (st.visible) visible = true;
        activeSessions += st.activeSessions ?? 0;
      }
    }
    return { visible: activeSessions > 0 ? visible : false, activeSessions };
  }
  async function setWatchVisibleForOwner(sessionId, visible) {
    ownerVisibility.set(sessionId, Boolean(visible));
    const map = ownerDrivers.get(sessionId);
    if (map) {
      for (const driver of map.values()) {
        if (driver.watchState().activeSessions > 0 || driver.watchState().visible !== Boolean(visible)) {
          await driver.setVisible(Boolean(visible)).catch(() => {});
        }
      }
    }
    return watchStateForOwner(sessionId);
  }
  async function releaseOwnerDesktop(sessionId, projectId) {
    if (!projectId) ownerVisibility.delete(sessionId);
    const belongs = (ownerId, id) => ownerId === sessionId && (!projectId || projectId === id);
    for (const binding of pluginBindings.values()) {
      if (belongs(binding.sessionId, binding.projectId)) await releaseBinding(binding);
    }
    for (const scope of service.status()) {
      if (belongs(scope.ownerSessionId, scope.projectId) && projectScoped(scope.conversationId)) {
        const key = identity(scope.projectId, scope.conversationId);
        const binding = (scope.conversationId === DESKTOP_CONVERSATION_ID ? desktopBindings.get(desktopBindingKey(sessionId, scope.projectId)) : externalBindings.get(key)) ?? { sessionId, projectId: scope.projectId, conversationId: scope.conversationId };
        await releaseBinding(binding);
      }
    }
  }
  return Object.freeze({
    releaseBinding,
    releaseOwnerDesktop,
    watchStateForOwner,
    setWatchVisibleForOwner,
    async capturePreview(sessionId, projectId, options = {}, signal) {
      const driver = desktopDriverFor(sessionId, projectId);
      const url = await access.currentPreviewUrl({ ownerSessionId: sessionId, projectId, conversationId: DESKTOP_CONVERSATION_ID });
      return driver.request({ operation: "capturePreview", url, ...options }, signal);
    },
    async captureNodeThumbnail(sessionId, projectId, payload, signal) {
      const driver = desktopDriverFor(sessionId, projectId);
      return driver.request({ operation: "captureNodeThumbnail", ...payload }, signal);
    },
    async startUserRecording(sessionId, projectId, options = {}) {
      const scope = { ownerSessionId: sessionId, projectId, conversationId: DESKTOP_CONVERSATION_ID };
      const driver = desktopDriverFor(sessionId, projectId);
      const [project, url] = await Promise.all([access.authorizedProject(scope), access.currentPreviewUrl(scope)]);
      const result = await driver.request({ operation: "userRecordStart", projectId, url, title: project.name ?? "Game", ...options });
      return result.state;
    },
    async stopUserRecording(sessionId, projectId) {
      const driver = desktopDriverFor(sessionId, projectId);
      const result = await driver.request({ operation: "userRecordStop", projectId });
      return result.state;
    },
    userRecordingState(sessionId, projectId) {
      const map = ownerDrivers.get(sessionId);
      const driver = map?.get(identity(projectId, DESKTOP_CONVERSATION_ID));
      return driver ? driver.userRecordingState() : { projectId, status: "idle" };
    },
    status: service.status,
    async close() {
      closing = true;
      for (const call of pending.values()) call.controller.abort(new Error("The game-use Host is closing"));
      await Promise.allSettled([...pending.values()].map((call) => call.done));
      for (const binding of pluginBindings.values()) await releaseBinding(binding);
      for (const scope of service.status()) {
        const binding = resolveAnyBinding(scope.projectId, scope.conversationId, scope.ownerSessionId);
        if (!binding || binding.sessionId !== scope.ownerSessionId) throw new Error("Cannot confirm game-use cleanup after its Host binding was removed");
        await releaseBinding(binding);
      }
      channel.removeListener("message", listener);
      channel.removeListener("disconnect", disconnect);
    },
  });
}
