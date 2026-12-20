import type { DebugLivenessProvider } from "./debug-types";

const SESSION_LIVENESS_PROTOCOL_VERSION = 1;
export const SESSION_LIVENESS_REGISTRY_KEY = "@agegr/pi-web/session-liveness/v1";
export const SESSION_LIVENESS_LEASE_TTL_MS = 90_000;
const SESSION_LIVENESS_LEASES_KEY = "@agegr/pi-web/session-liveness-leases/v1";
const LIVENESS_HOLDER_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export interface SessionLivenessProvider {
  name: string;
  sessionId: string;
  sessionFile?: string;
  isActive(): boolean;
}

interface SessionIdentity {
  sessionId: string;
  sessionFile?: string;
}

export interface SessionLivenessLease { renew(): void; release(): void }
interface LeaseRecord extends SessionLivenessLease {
  sessionId: string;
  expiresAt: number;
  released: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}
type LeaseStore = Map<string, Set<LeaseRecord>>;

/** A registered provider as list() reports it; `isActive` calls the provider's own. */
interface ListedLivenessProvider {
  name: string;
  sessionId: string;
  sessionFile?: string;
  isActive(): boolean;
}

interface SessionLivenessRegistry {
  version: typeof SESSION_LIVENESS_PROTOCOL_VERSION;
  register(provider: SessionLivenessProvider): () => void;
  hasActiveProvider(session: SessionIdentity): boolean;
  /**
   * For pi-web's debug panel, not part of the extension contract. Optional: a registry made by
   * older code survives a hot reload on globalThis without it.
   */
  list?(): ListedLivenessProvider[];
}

function assertNonEmptyString(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Session liveness provider ${field} must be a non-empty string`);
  }
}

function validateProvider(provider: SessionLivenessProvider): void {
  if (!provider || typeof provider !== "object") {
    throw new Error("Session liveness provider must be an object");
  }
  assertNonEmptyString(provider.name, "name");
  assertNonEmptyString(provider.sessionId, "sessionId");
  if (provider.sessionFile !== undefined) {
    assertNonEmptyString(provider.sessionFile, "sessionFile");
  }
  if (typeof provider.isActive !== "function") {
    throw new Error("Session liveness provider isActive must be a function");
  }
}

function createRegistry(): SessionLivenessRegistry {
  const providers = new Map<symbol, SessionLivenessProvider>();

  return {
    version: SESSION_LIVENESS_PROTOCOL_VERSION,
    register(provider) {
      validateProvider(provider);
      const token = Symbol(provider.name);
      providers.set(token, provider);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        providers.delete(token);
      };
    },
    hasActiveProvider(session) {
      const identities = new Set([session.sessionId, session.sessionFile].filter((value): value is string => Boolean(value)));
      for (const provider of providers.values()) {
        if (!identities.has(provider.sessionId) && (!provider.sessionFile || !identities.has(provider.sessionFile))) {
          continue;
        }
        try {
          const active = provider.isActive();
          if (typeof active !== "boolean") {
            throw new Error("isActive() must return a boolean");
          }
          if (active) return true;
        } catch (error) {
          console.error(`[pi-web] Session liveness provider '${provider.name}' failed; preserving the session:`, error);
          return true;
        }
      }
      return false;
    },
    list() {
      return Array.from(providers.values(), (provider) => ({
        name: provider.name,
        sessionId: provider.sessionId,
        ...(provider.sessionFile !== undefined ? { sessionFile: provider.sessionFile } : {}),
        isActive: () => provider.isActive(),
      }));
    },
  };
}

function isCompatibleRegistry(value: unknown): value is SessionLivenessRegistry {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<SessionLivenessRegistry>;
  return candidate.version === SESSION_LIVENESS_PROTOCOL_VERSION
    && typeof candidate.register === "function"
    && typeof candidate.hasActiveProvider === "function";
}

function getRegistry(): SessionLivenessRegistry {
  const store = globalThis as Record<PropertyKey, unknown>;
  const key = Symbol.for(SESSION_LIVENESS_REGISTRY_KEY);
  const existing = store[key];
  if (isCompatibleRegistry(existing)) return existing;
  const registry = createRegistry();
  store[key] = registry;
  return registry;
}

const registry = getRegistry();

/** A page's id, the label of its event streams (GET /api/agent/[id]/events?holder=). */
export function isValidLivenessHolder(value: unknown): value is string {
  return typeof value === "string" && LIVENESS_HOLDER_PATTERN.test(value);
}

function listExtensionProviders(): ListedLivenessProvider[] | null {
  return typeof registry.list === "function" ? registry.list() : null;
}

/** The installed pi-subagents plugin owns active child work; do not revive the retired Web scheduler. */
export function activeHostSubagentSessionIds(): string[] {
  const providers = listExtensionProviders();
  if (!providers) throw new Error("Session liveness registry cannot list providers; restart the Host before querying subagent work");
  const active = new Set<string>();
  for (const provider of providers) {
    if (provider.name !== "pi-subagents") continue;
    try {
      const value = provider.isActive();
      if (typeof value !== "boolean") throw new Error("isActive() must return a boolean");
      if (value) active.add(provider.sessionId);
    } catch (error) {
      console.error("[pi-web] pi-subagents liveness check failed; retaining active state", { sessionId: provider.sessionId, error });
      active.add(provider.sessionId);
    }
  }
  return [...active];
}

export function listRegisteredSessionLivenessProviders(): { name: string; sessionId: string; sessionFile: string | null }[] | null {
  return listExtensionProviders()?.map((provider) => ({ name: provider.name, sessionId: provider.sessionId, sessionFile: provider.sessionFile ?? null })) ?? null;
}

function getLeaseStore(): LeaseStore {
  const store = globalThis as Record<PropertyKey, unknown>;
  const key = Symbol.for(SESSION_LIVENESS_LEASES_KEY);
  const existing = store[key];
  if (existing instanceof Map) return existing as LeaseStore;
  const leases: LeaseStore = new Map();
  store[key] = leases;
  return leases;
}

function scheduleLeaseExpiry(lease: LeaseRecord): void {
  if (lease.timer) clearTimeout(lease.timer);
  lease.timer = setTimeout(() => {
    if (!lease.released && lease.expiresAt <= Date.now()) lease.release();
    else if (!lease.released) scheduleLeaseExpiry(lease);
  }, Math.max(1, lease.expiresAt - Date.now()));
  const unref = (lease.timer as unknown as { unref?: () => void }).unref;
  unref?.call(lease.timer);
}

/** Keep one selected browser session alive while its lease is being renewed. */
export function acquireSessionLivenessLease(sessionId: string): SessionLivenessLease {
  if (globalThis.__piHostUpgradePending) throw new Error("Host upgrade is prepared or in progress; selected-session leases are paused");
  const leases = getLeaseStore();
  const providerRelease = registerSessionLivenessProvider({
    name: "pi-web-selected-session",
    sessionId,
    isActive: () => !lease.released && lease.expiresAt > Date.now(),
  });
  const release = () => {
    if (lease.released) return;
    lease.released = true;
    if (lease.timer) clearTimeout(lease.timer);
    providerRelease();
    const sessionLeases = leases.get(sessionId);
    sessionLeases?.delete(lease);
    if (sessionLeases?.size === 0) leases.delete(sessionId);
  };
  const renew = () => {
    if (lease.released) return;
    lease.expiresAt = Date.now() + SESSION_LIVENESS_LEASE_TTL_MS;
    scheduleLeaseExpiry(lease);
  };
  const lease: LeaseRecord = {
    sessionId,
    expiresAt: Date.now() + SESSION_LIVENESS_LEASE_TTL_MS,
    released: false,
    timer: null,
    renew,
    release,
  };
  const sessionLeases = leases.get(sessionId) ?? new Set<LeaseRecord>();
  sessionLeases.add(lease);
  leases.set(sessionId, sessionLeases);
  scheduleLeaseExpiry(lease);
  return lease;
}

export function renewSessionLivenessLeases(sessionId: string): number {
  const leases = getLeaseStore().get(sessionId);
  if (!leases) return 0;
  let renewed = 0;
  for (const lease of [...leases]) {
    if (lease.released || lease.expiresAt <= Date.now()) { lease.release(); continue; }
    lease.renew();
    renewed += 1;
  }
  return renewed;
}

/**
 * The extensions' providers for one session, matched as the idle timer matches them, each asked
 * whether it is active. A throw or a non-boolean reads "error" and is not logged: the idle
 * timer's own check reports it when it matters. Null when the registry cannot list.
 */
export function listSessionLivenessProviders(
  session: SessionIdentity,
): (DebugLivenessProvider & { sessionId: string; sessionFile: string | null })[] | null {
  const providers = listExtensionProviders();
  if (!providers) return null;
  const identities = new Set([session.sessionId, session.sessionFile].filter((value): value is string => Boolean(value)));
  return providers
    .filter((provider) => identities.has(provider.sessionId) || (provider.sessionFile !== undefined && identities.has(provider.sessionFile)))
    .map((provider) => {
      let active: boolean | "error";
      try {
        const answer = provider.isActive();
        active = typeof answer === "boolean" ? answer : "error";
      } catch {
        active = "error";
      }
      return {
        name: provider.name,
        sessionId: provider.sessionId,
        sessionFile: provider.sessionFile ?? null,
        active,
        byFile: !identities.has(provider.sessionId),
      };
    });
}

/** Explicit Host maintenance releases only exact browser leases, preserving opaque work owners. */
export function releaseSelectedSessionLeasesForHostUpgrade(sessionIds: readonly string[], onReleased: () => void): () => void {
  if (!globalThis.__piHostUpgradePending) throw new Error("Selected-session lease release requires an admitted Host upgrade");
  const original = registry.register;
  const guarded: SessionLivenessRegistry["register"] = function (provider) {
    if (globalThis.__piHostUpgradePending && provider.name === "pi-web-selected-session") {
      throw new Error("Host upgrade is prepared or in progress; selected-session leases are paused");
    }
    return original.call(registry, provider);
  };
  // Old HMR acquire closures still call this exact registry object dynamically.
  registry.register = guarded;
  const restore = () => { if (registry.register === guarded) registry.register = original; };
  try {
    const leases = getLeaseStore();
    for (const sessionId of new Set(sessionIds)) {
      for (const lease of [...(leases.get(sessionId) ?? [])]) {
        if (lease.released) continue;
        lease.release();
        onReleased();
      }
    }
    return restore;
  } catch (error) {
    restore();
    throw error;
  }
}

/**
 * Register session-scoped work that must survive pi-web's automatic idle eviction.
 * Explicit shutdown and runtime replacement still take precedence.
 */
export function registerSessionLivenessProvider(provider: SessionLivenessProvider): () => void {
  return registry.register(provider);
}

export function hasActiveSessionLivenessProvider(session: SessionIdentity): boolean {
  return registry.hasActiveProvider(session);
}
