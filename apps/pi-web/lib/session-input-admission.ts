import { AsyncLocalStorage } from "node:async_hooks";

export type SessionInputOperation = "prompt" | "steer" | "follow_up" | "compact" | "compaction-replay";

/** Opaque Host-only ownership; it is never carried in a browser or worker request. */
export interface SessionInputClaim {
  readonly sessionId: string;
  release(): void;
  /** Stop new claimed inputs and release once every already admitted input settles. */
  releaseWhenIdle(): Promise<void>;
}

export interface SessionInputGuardContext {
  readonly sessionId: string;
  readonly operation: SessionInputOperation;
  readonly claim?: SessionInputClaim;
}

export type SessionInputGuard = (context: SessionInputGuardContext) => void;

interface State {
  readonly sessionId: string;
  readonly inputs: Set<symbol>;
  readonly guards: Set<SessionInputGuard>;
  readonly listeners: Set<() => void>;
  claim?: SessionInputClaim;
  claimClosing?: boolean;
  finishClaim?: () => void;
}

interface Registry {
  readonly states: Map<string, State>;
  readonly context: AsyncLocalStorage<SessionInputClaim>;
}

const REGISTRY = Symbol.for("pi-web.session-input-admission.v1");
const globals = globalThis as Record<symbol, Registry | undefined>;
const registry = globals[REGISTRY] ??= { states: new Map(), context: new AsyncLocalStorage() };

function checkedSessionId(sessionId: string): string {
  if (typeof sessionId !== "string" || !sessionId || sessionId.length > 256) throw new Error("Session input requires an exact session id");
  return sessionId;
}

function stateFor(sessionId: string): State {
  const id = checkedSessionId(sessionId);
  let state = registry.states.get(id);
  if (!state) {
    state = { sessionId: id, inputs: new Set(), guards: new Set(), listeners: new Set() };
    registry.states.set(id, state);
  }
  return state;
}

function forgetIfUnused(state: State): void {
  if (!state.claim && !state.inputs.size && !state.guards.size && !state.listeners.size && registry.states.get(state.sessionId) === state) {
    registry.states.delete(state.sessionId);
  }
}

function notifyAvailable(state: State): void {
  const errors: unknown[] = [];
  for (const listener of [...state.listeners]) {
    try { listener(); } catch (error) { errors.push(error); }
  }
  forgetIfUnused(state);
  if (errors.length) throw new AggregateError(errors, "Session input availability notification failed");
}

/** Register a synchronous, revocable policy for this exact session. */
export function registerSessionInputGuard(sessionId: string, guard: SessionInputGuard): () => void {
  if (typeof guard !== "function") throw new TypeError("Session input guard must be a function");
  const state = stateFor(sessionId);
  if (state.guards.has(guard)) throw new Error("Session input guard is already registered");
  state.guards.add(guard);
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    state.guards.delete(guard);
    notifyAvailable(state);
  };
}

/** Called by a parked queue to retry when an exclusive claim or guard ends. */
export function onSessionInputAvailable(sessionId: string, listener: () => void): () => void {
  if (typeof listener !== "function") throw new TypeError("Session input listener must be a function");
  const state = stateFor(sessionId);
  state.listeners.add(listener);
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    state.listeners.delete(listener);
    forgetIfUnused(state);
  };
}

/**
 * Claim synchronously, or return null while any input is still being admitted.
 * The caller must also check its live wrapper's identity and idle state before
 * beginning background work; a previously accepted run can still be active.
 */
export function tryClaimSessionInput(sessionId: string): SessionInputClaim | null {
  const state = stateFor(sessionId);
  if (state.claim || state.inputs.size) return null;
  let released = false;
  let pending: Promise<void> | undefined;
  let resolvePending: (() => void) | undefined;
  let rejectPending: ((error: unknown) => void) | undefined;
  const finish = () => {
    if (released) return;
    if (state.claim !== claim || state.inputs.size) throw new Error("Session input claim is not ready to release");
    released = true;
    state.claim = undefined;
    state.claimClosing = false;
    state.finishClaim = undefined;
    try {
      notifyAvailable(state);
      resolvePending?.();
    } catch (error) {
      if (rejectPending) rejectPending(error);
      else throw error;
    }
  };
  const claim: SessionInputClaim = Object.freeze({
    sessionId: state.sessionId,
    release() {
      if (released) return;
      if (state.claim !== claim) throw new Error("Session input claim no longer owns its session");
      if (state.inputs.size) {
        state.claimClosing = true;
        throw new Error("Session input claim is still being admitted; it will release automatically when the input drains");
      }
      finish();
    },
    releaseWhenIdle() {
      if (released) return pending ?? Promise.resolve();
      if (state.claim !== claim) return Promise.reject(new Error("Session input claim no longer owns its session"));
      pending ??= new Promise<void>((resolve, reject) => { resolvePending = resolve; rejectPending = reject; });
      state.claimClosing = true;
      if (!state.inputs.size) finish();
      return pending;
    },
  });
  state.claim = claim;
  state.finishClaim = finish;
  return claim;
}

/** Bind an existing claim only to trusted Host async work, never to wire input. */
export function withSessionInputClaim<T>(claim: SessionInputClaim, operation: () => T): T {
  const state = claim && registry.states.get(claim.sessionId);
  if (!claim || typeof operation !== "function" || state?.claim !== claim || state.claimClosing) {
    throw new Error("Session input claim is missing, stale, or belongs to another session");
  }
  return registry.context.run(claim, operation);
}

/** Synchronously admit an input and hold its lease through all async preflight. */
export function acquireSessionInput(sessionId: string, operation: SessionInputOperation, options: { allowClaimContext?: boolean } = {}): () => void {
  const state = stateFor(sessionId);
  const current = options.allowClaimContext === false ? undefined : registry.context.getStore();
  const claim = current?.sessionId === state.sessionId ? current : undefined;
  if (claim && (state.claim !== claim || state.claimClosing)) {
    forgetIfUnused(state);
    throw new Error("Session input claim is no longer active");
  }
  if (state.claim && state.claim !== claim) throw new Error("Session is reserved by a background task; try again after it finishes");
  const input = Symbol(operation);
  state.inputs.add(input);
  try {
    for (const guard of [...state.guards]) {
      const result = guard({ sessionId: state.sessionId, operation, ...(claim ? { claim } : {}) }) as unknown;
      if (result && typeof (result as { then?: unknown }).then === "function") {
        void Promise.resolve(result).catch((error) => console.error("[pi-web] asynchronous session input guard rejected", { sessionId, error }));
        throw new Error("Session input guard must run synchronously");
      }
    }
  } catch (error) {
    state.inputs.delete(input);
    try {
      if (state.claimClosing && !state.inputs.size) state.finishClaim?.();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Session input guard failed and its claim could not be released");
    }
    forgetIfUnused(state);
    throw error;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.inputs.delete(input);
    if (state.claimClosing && !state.inputs.size) state.finishClaim?.();
    forgetIfUnused(state);
  };
}
