/** Host-owned launch identities also permit an old snapshot to release only
 * its own frontend after a mode switch. They never grant a new runtime call. */
export interface PortableFrontendSessionIdentity {
  sessionId: string;
  snapshotId: string;
  runtimeId: string;
  requestId: string;
}

export interface PortableFrontendSessionLease {
  url: string;
  origin: string;
  token: string;
  release(): Promise<void>;
}

interface Entry {
  identity: PortableFrontendSessionIdentity;
  cancelled: boolean;
  launchBinding?: string;
  lease?: PortableFrontendSessionLease;
  opening?: Promise<PortableFrontendSessionLease>;
  closing?: Promise<void>;
  pendingLaunches?: number;
  reap?: ReturnType<typeof setTimeout>;
}

class PortableFrontendCancelledError extends Error {}
declare global { var __piPortableFrontendSessions: Map<string, Entry> | undefined; }
const entries = globalThis.__piPortableFrontendSessions ??= new Map<string, Entry>();

function key(identity: PortableFrontendSessionIdentity): string {
  if (!identity || !/^[A-Za-z0-9_-]{1,128}$/u.test(identity.sessionId)
    || typeof identity.snapshotId !== "string" || !identity.snapshotId || identity.snapshotId.length > 256
    || !/^[A-Za-z0-9._-]{1,128}$/u.test(identity.runtimeId)
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(identity.requestId)) {
    throw new Error("Invalid portable frontend launch identity");
  }
  return JSON.stringify([identity.sessionId, identity.snapshotId, identity.runtimeId, identity.requestId]);
}

function entryFor(identity: PortableFrontendSessionIdentity): Entry {
  const id = key(identity);
  const current = entries.get(id);
  if (current) return current;
  if (entries.size >= 65_536) throw new Error("Portable frontend launch registry reached its limit");
  const created: Entry = { identity: { ...identity }, cancelled: false };
  entries.set(id, created);
  return created;
}

function reapCancelledLaunch(entry: Entry): void {
  if (!entry.cancelled || entry.lease || entry.opening || entry.pendingLaunches || entry.reap) return;
  // An unmatched cancellation must cover the browser's 30-second launch
  // window. An observed POST holds the entry until its handler has settled.
  entry.reap = setTimeout(() => {
    entry.reap = undefined;
    const id = key(entry.identity);
    if (!entry.pendingLaunches && !entry.opening && !entry.lease && entries.get(id) === entry) entries.delete(id);
  }, 60_000);
  entry.reap.unref?.();
}

export function holdPortableFrontendLaunch(identity: PortableFrontendSessionIdentity): () => void {
  const entry = entryFor(identity);
  if (entry.cancelled) throw new PortableFrontendCancelledError("Portable frontend launch was cancelled");
  entry.pendingLaunches = (entry.pendingLaunches ?? 0) + 1;
  return () => {
    entry.pendingLaunches! -= 1;
    if (entry.cancelled) reapCancelledLaunch(entry);
    else if (!entry.pendingLaunches && !entry.lease && !entry.opening && entries.get(key(identity)) === entry) entries.delete(key(identity));
  };
}

async function closeEntry(entry: Entry, token?: string): Promise<void> {
  // A supplied token must be checked before changing a still-opening launch;
  // cancellation by requestId alone remains available for an early cleanup.
  if (token !== undefined && !entry.lease && entry.opening) {
    try { await entry.opening; }
    catch (error) { if (!(error instanceof PortableFrontendCancelledError)) throw error; }
  }
  if (entry.lease && token !== undefined && entry.lease.token !== token) throw new Error("Portable frontend release token does not match its launch");
  entry.cancelled = true;
  if (!entry.lease && entry.opening) {
    try { await entry.opening; }
    catch (error) { if (!(error instanceof PortableFrontendCancelledError)) throw error; }
  }
  if (!entry.lease) return;
  if (token !== undefined && entry.lease.token !== token) throw new Error("Portable frontend release token does not match its launch");
  if (!entry.closing) entry.closing = entry.lease.release().then(() => { entry.lease = undefined; }).finally(() => { entry.closing = undefined; });
  await entry.closing;
}

export async function openPortableFrontendSession(identity: PortableFrontendSessionIdentity,
  start: () => Promise<PortableFrontendSessionLease>, launchBinding = ""): Promise<Pick<PortableFrontendSessionLease, "url" | "origin" | "token">> {
  const entry = entryFor(identity);
  if (entry.cancelled) throw new PortableFrontendCancelledError("Portable frontend launch was cancelled");
  if (entry.launchBinding !== undefined && entry.launchBinding !== launchBinding) throw new Error("Portable frontend launch identity has a different binding");
  entry.launchBinding = launchBinding;
  if (!entry.opening && !entry.lease) {
    entry.opening = (async () => {
      const lease = await start();
      if (!lease || typeof lease.url !== "string" || typeof lease.origin !== "string" || typeof lease.token !== "string" || typeof lease.release !== "function") {
        throw new Error("Portable frontend returned an invalid Host lease");
      }
      entry.lease = lease;
      if (entry.cancelled) {
        await closeEntry(entry);
        throw new PortableFrontendCancelledError("Portable frontend launch was cancelled");
      }
      return lease;
    })().finally(() => { entry.opening = undefined; reapCancelledLaunch(entry); });
  }
  const lease = entry.lease ?? await entry.opening!;
  if (entry.cancelled) throw new PortableFrontendCancelledError("Portable frontend launch was cancelled");
  return { url: lease.url, origin: lease.origin, token: lease.token };
}

/** An early release covers the pending launch and the browser's request window. */
export async function releasePortableFrontendSession(identity: PortableFrontendSessionIdentity, token?: string, allowNewTombstone = true): Promise<void> {
  if (token !== undefined && (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(token))) throw new Error("Invalid portable frontend release token");
  const entry = allowNewTombstone ? entryFor(identity) : entries.get(key(identity));
  if (entry) {
    try { await closeEntry(entry, token); }
    finally { reapCancelledLaunch(entry); }
  }
}

export async function releasePortableFrontendOwner(sessionId: string): Promise<void> {
  const selected = [...entries.entries()].filter(([, entry]) => entry.identity.sessionId === sessionId);
  const results = await Promise.allSettled(selected.map(([, entry]) => closeEntry(entry)));
  const errors = results.filter((result): result is PromiseRejectedResult => result.status === "rejected").map((result) => result.reason);
  if (errors.length) throw new AggregateError(errors, "Portable frontend owner release is unconfirmed");
  for (const [id, entry] of selected) if (entries.get(id) === entry) {
    if (entry.reap) clearTimeout(entry.reap);
    // The old POST may still be waiting in the portable runtime route.
    if (entry.pendingLaunches) continue;
    entries.delete(id);
  }
}
