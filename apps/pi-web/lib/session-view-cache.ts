// Bounded in-memory snapshot of one session's rendered view, so switching back
// to a recently visited session shows history immediately while a background
// freshness check runs.
//
// Constraints (deliberate):
// - Page-memory only. Never localStorage/IndexedDB/Service Worker, never sent
//   anywhere. Cleared by a full page reload by design.
// - LRU: at most MAX_SESSIONS sessions and MAX_TOTAL_BYTES serialized bytes;
//   oversize or error snapshots are simply not cached.
// - Only *settled history* is cached: the confirmed message window, entry ids,
//   active leaf, pagination cursor, summary tree, and display stats. Never
//   streaming state, queued messages, run state, or SSE objects.

import type { AgentMessage } from "./types";

export interface SessionViewSnapshot {
	sessionId: string;
	/** Opaque server revision the snapshot was validated against. */
	revision: string;
	messages: AgentMessage[];
	entryIds: string[];
	leafId: string | null;
	/** Oldest entry id currently loaded — the pagination cursor. */
	oldestEntryId: string | null;
	hasMore: boolean;
	/** Turns before `oldestEntryId` (the server's `turnsBefore`). */
	turnsBefore: number;
	/** Summary-format branch tree (no bodies) when the server sent one. */
	summaryTree?: unknown;
	thinkingLevel: string;
	model: { provider: string; modelId: string } | null;
	stats?: unknown;
	totalActiveMs?: number;
	/** Ids of history pages the user already paged in beyond the first window. */
	loadedEntryIds: string[];
	savedAt: number;
}

const MAX_SESSIONS = 8;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const TTL_MS = 10 * 60_000;

interface CacheEntry {
	snapshot: SessionViewSnapshot;
	bytes: number;
}
interface CacheStore {
	entries: Map<string, CacheEntry>;
	totalBytes: number;
}

declare global {
	var __piSessionViewCacheV2: CacheStore | undefined;
}

function cache(): CacheStore {
	if (!globalThis.__piSessionViewCacheV2) {
		// HMR must release the previous unweighted store as well.
		Reflect.deleteProperty(globalThis, "__piSessionViewCache");
		globalThis.__piSessionViewCacheV2 = { entries: new Map(), totalBytes: 0 };
	}
	return globalThis.__piSessionViewCacheV2;
}

function remove(sessionId: string): void {
	const store = cache();
	const entry = store.entries.get(sessionId);
	if (!entry) return;
	store.entries.delete(sessionId);
	store.totalBytes -= entry.bytes;
}

// Detach cache ownership from mutable React arrays and keep recorded weights
// valid even if a consumer accidentally tries to mutate a returned snapshot.
function freezeSnapshot<T>(value: T): T {
	if (value && typeof value === "object" && !Object.isFrozen(value)) {
		for (const child of Object.values(value)) freezeSnapshot(child);
		Object.freeze(value);
	}
	return value;
}

export function getSessionViewSnapshot(sessionId: string): SessionViewSnapshot | null {
	const store = cache();
	const entry = store.entries.get(sessionId);
	if (!entry) return null;
	if (Date.now() - entry.snapshot.savedAt > TTL_MS) {
		remove(sessionId);
		return null;
	}
	store.entries.delete(sessionId);
	store.entries.set(sessionId, entry);
	return entry.snapshot;
}

/** Store a snapshot; returns false when it was refused (oversize/invalid). */
export function setSessionViewSnapshot(snapshot: Omit<SessionViewSnapshot, "savedAt">): boolean {
	if (!snapshot.sessionId || !snapshot.revision) return false;
	remove(snapshot.sessionId);
	if (snapshot.messages.length !== snapshot.entryIds.length) return false;
	try {
		const serialized = JSON.stringify({ ...snapshot, savedAt: Date.now() });
		const bytes = new TextEncoder().encode(serialized).byteLength;
		if (bytes > MAX_TOTAL_BYTES) return false;
		const entry = freezeSnapshot(JSON.parse(serialized) as SessionViewSnapshot);
		const store = cache();
		store.entries.set(entry.sessionId, { snapshot: entry, bytes });
		store.totalBytes += bytes;
		while (store.entries.size > MAX_SESSIONS || store.totalBytes > MAX_TOTAL_BYTES) {
			const oldestKey = store.entries.keys().next().value;
			if (oldestKey === undefined) break;
			remove(oldestKey);
		}
		return store.entries.has(entry.sessionId);
	} catch (error) {
		console.error("[sessions/view-cache] snapshot serialization failed", {
			sessionId: snapshot.sessionId, revision: snapshot.revision,
			error: error instanceof Error ? error.message : String(error),
		});
		return false;
	}
}

export function deleteSessionViewSnapshot(sessionId: string): void {
	remove(sessionId);
}

export function clearSessionViewCache(): void {
	globalThis.__piSessionViewCacheV2 = undefined;
}

/** True when a cached window still covers every entry the UI has loaded. */
export function snapshotCoversLoadedEntries(
	snapshot: SessionViewSnapshot,
	loadedEntryIds: string[],
): boolean {
	if (loadedEntryIds.length === 0) return true;
	const known = new Set([...snapshot.entryIds, ...snapshot.loadedEntryIds]);
	return loadedEntryIds.every((id) => known.has(id));
}

/** Test seam: drop all module state. */
export function resetSessionViewCacheForTests(): void {
	globalThis.__piSessionViewCacheV2 = undefined;
}
