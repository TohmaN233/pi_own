import { randomUUID } from "node:crypto";

/** Same advertised operations as the pinned upstream Electron driver. */
export const WEB_GAME_USE_CAPABILITIES = Object.freeze({
  runtime: "web",
  projectTypes: Object.freeze(["web-game", "interactive-story", "general"]),
  input: Object.freeze(["pointer", "keyboard", "text", "touch", "resize"]),
  observation: Object.freeze(["screenshot", "video", "dom", "canvas", "console", "network"]),
  deterministic: Object.freeze([]),
  watch: true,
});

const scopedId = /^[A-Za-z0-9_-]{1,128}$/u;
const conversationScopedId = /^(?:(?:external|plugin):)?[A-Za-z0-9_-]{1,128}$/u;
const operations = new Set(["open", "inspect", "act", "capture", "captureFrame", "recordStart", "recordStop", "close", "closeAll"]);
const desktopOperations = new Set(["capturePreview", "captureNodeThumbnail", "userRecordStart", "userRecordStop", "userRecordState"]);

function checkedScope(input) {
  if (!input || typeof input !== "object" ||
      typeof input.ownerSessionId !== "string" || !scopedId.test(input.ownerSessionId) ||
      typeof input.projectId !== "string" || !scopedId.test(input.projectId) ||
      typeof input.conversationId !== "string" || !conversationScopedId.test(input.conversationId)) {
    throw new TypeError("An active Host session, project and conversation are required for game use");
  }
  return Object.freeze({ ownerSessionId: input.ownerSessionId, projectId: input.projectId, conversationId: input.conversationId });
}

function scopeKey(scope) {
  return JSON.stringify([scope.ownerSessionId, scope.projectId, scope.conversationId]);
}

function previewOrigin(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("The project preview URL is invalid"); }
  if (url.protocol !== "http:" || !["127.0.0.1", "127.0.0.3", "localhost", "[::1]"].includes(url.hostname) ||
      url.username || url.password || !url.port) {
    throw new Error("Game use requires the project's loopback HTTP preview");
  }
  return url.origin;
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The helper is owned by exactly one Host conversation. The caller supplies the
 * Host's binding check and the project's *current* preview URL, never a URL
 * supplied by the mode frontend. No local process starts until the first call.
 * A failed/crashed helper stays fenced until the owner is explicitly drained.
 */
export function createOwnedPlaytestService({ startHelper, authorizeScope, currentPreviewUrl, saveRecording, logger = () => {} }) {
  for (const [name, value] of Object.entries({ startHelper, authorizeScope, currentPreviewUrl, saveRecording, logger })) {
    if (typeof value !== "function") throw new TypeError(`OhMyGame game use requires ${name}`);
  }
  const owners = new Map();
  const emit = (event, owner, detail = {}) => logger({ component: "ohmygame-playtest", event, ...owner.scope, ...detail });

  async function assertActive(owner) {
    if (await authorizeScope(owner.scope) !== true) throw new Error("The game-use Host binding is no longer active");
  }

  async function ensureHelper(owner) {
    if (owner.failure) throw new Error(`The game-use helper is fenced: ${owner.failure.message}`, { cause: owner.failure });
    if (owner.helper) return owner.helper;
    if (!owner.starting) {
      emit("helper-starting", owner);
      owner.starting = Promise.resolve().then(() => startHelper({
        scope: owner.scope,
        onRecording: async (file) => {
          await assertActive(owner);
          return saveRecording(owner.scope, file);
        },
        onWatchState: (state) => {
          owner.watchState = state;
          for (const listener of owner.listeners) listener(state);
        },
        onUserRecordingState: (state) => {
          if (state?.status === "idle") owner.userRecordings.delete(state.projectId);
          owner.lastUserRecordingState = state;
          for (const listener of owner.recordingListeners) listener(state);
        },
        onFailure: (cause) => {
          owner.failure = cause instanceof Error ? cause : new Error(String(cause));
          emit("helper-failed", owner, { error: owner.failure.message });
        },
      })).then((helper) => {
        if (!helper || typeof helper.request !== "function" || typeof helper.close !== "function") {
          throw new Error("The Electron game-use helper did not return its required interface");
        }
        owner.helper = helper;
        emit("helper-ready", owner);
        return helper;
      }).catch((error) => {
        owner.failure = error instanceof Error ? error : new Error(String(error));
        emit("helper-start-failed", owner, { error: owner.failure.message });
        throw owner.failure;
      }).finally(() => { owner.starting = undefined; });
    }
    return owner.starting;
  }

  async function invoke(owner, request, signal) {
    if (owner.draining) throw new Error("The game-use conversation is draining");
    const isDesktopOp = Boolean(request && typeof request === "object" && desktopOperations.has(request.operation));
    if (!request || typeof request !== "object" || (!operations.has(request.operation) && !isDesktopOp)) throw new TypeError("Invalid game-use request");
    await assertActive(owner);
    const checkPreview = async () => {
      if (request.target?.runtime !== "web" || typeof request.target.url !== "string") throw new Error("The desktop helper only opens web previews");
      const current = await currentPreviewUrl(owner.scope);
      if (typeof current !== "string" || previewOrigin(request.target.url) !== previewOrigin(current)) {
        throw new Error("The game-use target is not the active project's preview");
      }
    };
    const checkDesktopUrl = async () => {
      const current = await currentPreviewUrl(owner.scope);
      if (typeof current !== "string" || typeof request.url !== "string" || previewOrigin(request.url) !== previewOrigin(current)) {
        throw new Error("The desktop helper target is not the active project's preview");
      }
    };
    if (request.operation === "open") await checkPreview();
    else if (request.operation === "capturePreview" || request.operation === "userRecordStart") await checkDesktopUrl();
    else if (!isDesktopOp && request.operation !== "closeAll") {
      if (typeof request.sessionId !== "string" || !owner.sessions.has(request.sessionId)) throw new Error("The game session does not belong to this Host conversation");
    }
    signal?.throwIfAborted();
    if (owner.draining || owners.get(scopeKey(owner.scope)) !== owner) throw new Error("The game-use conversation is draining");
    const helper = await ensureHelper(owner);
    if (owner.draining) throw new Error("The game-use conversation is draining");
    const controller = new AbortController();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let finish;
    const done = new Promise((resolve) => { finish = resolve; });
    if (!isDesktopOp && ((request.operation === "closeAll" && owner.active.size) ||
        [...owner.active].some((active) => active.operation === "closeAll" || request.sessionId && active.sessionId === request.sessionId))) {
      throw new Error("Another operation is already using this game session");
    }
    const flight = { id: randomUUID(), controller, done, sessionId: request.sessionId, operation: request.operation };
    owner.active.add(flight);
    try {
      await assertActive(owner);
      if (owner.draining) throw new Error("The game-use conversation is draining");
      if (request.operation === "open") await checkPreview();
      else if (request.operation === "capturePreview" || request.operation === "userRecordStart") await checkDesktopUrl();
      if (owner.draining) throw new Error("The game-use conversation is draining");
      if (request.operation === "close" && owner.recordings.has(request.sessionId)) {
        throw new Error("Stop and save the recording before closing the game session");
      }
      if (request.operation === "closeAll" && owner.recordings.size) {
        throw new Error("Stop and save every recording before closing game sessions");
      }
      const result = await helper.request(request, combined);
      if (!result || result.operation !== request.operation) throw new Error("The game-use helper returned a mismatched result");
      if (request.operation === "open") {
        const id = result.snapshot?.sessionId;
        if (typeof id !== "string" || !scopedId.test(id) || owner.sessions.has(id)) {
          owner.failure = new Error("The game-use helper returned an invalid game session; cleanup is unconfirmed");
          throw owner.failure;
        }
        owner.sessions.add(id);
        if (owner.draining || await authorizeScope(owner.scope) !== true) {
          try {
            const closed = await helper.request({ operation: "close", sessionId: id });
            if (closed?.operation !== "close") throw new Error("The helper did not confirm closing the newly opened game");
            owner.sessions.delete(id);
          } catch (error) {
            owner.failure = new Error(`The newly opened game could not be cleaned up: ${errorText(error)}`, { cause: error });
            throw owner.failure;
          }
          throw new Error("The game-use binding closed while opening the preview");
        }
      } else if (request.operation === "recordStart") owner.recordings.add(request.sessionId);
      else if (request.operation === "recordStop") {
        if (typeof result.recording?.assetId !== "string" || !result.recording.assetId) {
          throw new Error("The game recording has no Library receipt");
        }
        owner.recordings.delete(request.sessionId);
      } else if (request.operation === "userRecordStart") {
        owner.userRecordings.add(owner.scope.projectId);
      } else if (request.operation === "userRecordStop") {
        owner.userRecordings.delete(owner.scope.projectId);
        owner.lastUserRecordingState = result.state;
      }
      else if (request.operation === "close") { owner.recordings.delete(request.sessionId); owner.sessions.delete(request.sessionId); }
      else if (request.operation === "closeAll") { owner.recordings.clear(); owner.sessions.clear(); }
      return result;
    } catch (error) {
      emit("request-failed", owner, { operation: request.operation, error: errorText(error) });
      throw error;
    } finally { owner.active.delete(flight); finish(); }
  }

  function bind(input) {
    const scope = checkedScope(input);
    const key = scopeKey(scope);
    let owner = owners.get(key);
    if (!owner) {
      owner = { scope, sessions: new Set(), recordings: new Set(), userRecordings: new Set(), active: new Set(), listeners: new Set(), recordingListeners: new Set(), draining: false };
      owners.set(key, owner);
    }
    return Object.freeze({
      get available() { return !owner.draining && !owner.failure; },
      capabilities: WEB_GAME_USE_CAPABILITIES,
      request(request, signal) { return invoke(owner, request, signal); },
      watchState() { return owner.watchState ?? { visible: false, activeSessions: 0 }; },
      onWatchState(listener) { owner.listeners.add(listener); return () => owner.listeners.delete(listener); },
      userRecordingState() { return owner.lastUserRecordingState ?? { projectId: scope.projectId, status: "idle" }; },
      onUserRecordingState(listener) { owner.recordingListeners.add(listener); return () => owner.recordingListeners.delete(listener); },
      async setVisible(visible) {
        if (typeof visible !== "boolean") throw new TypeError("Watch visibility must be a boolean");
        if (owner.draining) throw new Error("The game-use conversation is draining");
        await assertActive(owner);
        if (owner.draining || owners.get(key) !== owner) throw new Error("The game-use conversation is draining");
        const helper = await ensureHelper(owner);
        if (owner.draining) throw new Error("The game-use conversation is draining");
        if (typeof helper.setVisible !== "function") throw new Error("The game-use helper cannot control watch visibility");
        let finish;
        const done = new Promise((resolve) => { finish = resolve; });
        const flight = { id: randomUUID(), controller: new AbortController(), done };
        owner.active.add(flight);
        try {
          await assertActive(owner);
          if (owner.draining) throw new Error("The game-use conversation is draining");
          return await helper.setVisible(visible);
        } finally { owner.active.delete(flight); finish(); }
      },
    });
  }

  /** Drain while the Host keeps the owner binding valid; failures retain the fence. */
  async function release(input, { allowRevokedClose = false } = {}) {
    const scope = checkedScope(input);
    const key = scopeKey(scope);
    const owner = owners.get(key);
    if (!owner) return;
    if (owner.releasing) return owner.releasing;
    owner.draining = true;
    emit("draining", owner);
    owner.releasing = (async () => {
      // A rejected request may create the bookkeeping entry before any
      // process starts. It is safe to forget that empty entry even after the
      // session was revoked; failed startups remain fenced.
      if (!owner.helper && !owner.starting && !owner.failure && !owner.active.size && !owner.sessions.size) {
        owners.delete(key);
        emit("drained", owner);
        return;
      }
      if (!allowRevokedClose) await assertActive(owner);
      for (const flight of owner.active) flight.controller.abort(new Error("The Host conversation is closing"));
      await Promise.all([...owner.active].map((flight) => flight.done));
      const helper = owner.helper ?? await owner.starting;
      if (owner.failure) throw new Error(`Cannot confirm game-use cleanup: ${owner.failure.message}`, { cause: owner.failure });
      if (helper) {
        // Preserve an in-progress recording and wait for its Library receipt.
        for (const sessionId of owner.recordings) {
          await assertActive(owner);
          const result = await helper.request({ operation: "recordStop", sessionId });
          if (result?.operation !== "recordStop" || typeof result.recording?.assetId !== "string" || !result.recording.assetId) {
            throw new Error("Cannot confirm the game recording was saved to the Library");
          }
          owner.recordings.delete(sessionId);
        }
        for (const projectId of owner.userRecordings) {
          await assertActive(owner);
          const result = await helper.request({ operation: "userRecordStop", projectId });
          if (result?.operation !== "userRecordStop" || typeof result.state?.saved?.assetId !== "string" || !result.state.saved.assetId) {
            throw new Error("Cannot confirm the user game recording was saved to the Library");
          }
          owner.userRecordings.delete(projectId);
        }
        for (const sessionId of owner.sessions) {
          const result = await helper.request({ operation: "close", sessionId });
          if (result?.operation !== "close") throw new Error("Cannot confirm the game session closed");
          owner.sessions.delete(sessionId);
        }
        await helper.close();
      }
      owners.delete(key);
      emit("drained", owner);
    })().catch((error) => {
      owner.drainError = error instanceof Error ? error : new Error(String(error));
      emit("drain-failed", owner, { error: errorText(error) });
      throw error;
    }).finally(() => { owner.releasing = undefined; });
    return owner.releasing;
  }

  function status() {
    return [...owners.values()].map((owner) => ({ ...owner.scope, draining: owner.draining, sessions: owner.sessions.size,
      recordings: owner.recordings.size + owner.userRecordings.size,
      active: owner.active.size, ...(owner.helper?.pid ? { pid: owner.helper.pid } : {}),
      ...(owner.helper?.temporaryDirectory ? { temporaryDirectory: owner.helper.temporaryDirectory } : {}),
      ...(owner.failure || owner.drainError ? { error: (owner.failure ?? owner.drainError).message } : {}) }));
  }
  return Object.freeze({ bind, release, status });
}
