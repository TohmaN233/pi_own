import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  clearSessionViewCache,
  deleteSessionViewSnapshot,
  getSessionViewSnapshot,
  resetSessionViewCacheForTests,
  setSessionViewSnapshot,
  snapshotCoversLoadedEntries,
} = await jiti.import("./session-view-cache.ts");

function snapshot(overrides = {}) {
  return {
    sessionId: "s1",
    revision: "rev-1",
    messages: [{ role: "user", content: "hello" }],
    entryIds: ["e1"],
    leafId: "e1",
    oldestEntryId: "e1",
    hasMore: false,
    thinkingLevel: "off",
    model: null,
    loadedEntryIds: ["e1"],
    ...overrides,
  };
}

test("stores, reads, and deletes one snapshot with LRU touch", () => {
  resetSessionViewCacheForTests();
  assert.equal(setSessionViewSnapshot(snapshot()), true);
  assert.equal(getSessionViewSnapshot("s1")?.revision, "rev-1");
  assert.equal(getSessionViewSnapshot("missing"), null);
  deleteSessionViewSnapshot("s1");
  assert.equal(getSessionViewSnapshot("s1"), null);
});

test("refuses snapshots without a session id or revision", () => {
  resetSessionViewCacheForTests();
  assert.equal(setSessionViewSnapshot(snapshot({ sessionId: "" })), false);
  assert.equal(setSessionViewSnapshot(snapshot({ revision: "" })), false);
  assert.equal(getSessionViewSnapshot("s1"), null);
});

test("evicts least-recently-used sessions beyond the session cap", () => {
  resetSessionViewCacheForTests();
  for (let i = 0; i < 9; i++) {
    setSessionViewSnapshot(snapshot({ sessionId: `s${i}`, revision: `rev-${i}` }));
  }
  assert.equal(getSessionViewSnapshot("s0"), null, "oldest session evicted");
  assert.equal(getSessionViewSnapshot("s8")?.revision, "rev-8");
});

test("reading a snapshot refreshes its recency", () => {
  resetSessionViewCacheForTests();
  for (let i = 0; i < 8; i++) {
    setSessionViewSnapshot(snapshot({ sessionId: `s${i}`, revision: `rev-${i}` }));
  }
  // Touch s0 so it becomes most-recently used.
  assert.ok(getSessionViewSnapshot("s0"));
  setSessionViewSnapshot(snapshot({ sessionId: "s8", revision: "rev-8" }));
  assert.ok(getSessionViewSnapshot("s0"), "touched session survives eviction");
  assert.equal(getSessionViewSnapshot("s1"), null, "untouched oldest is evicted");
});

test("clearSessionViewCache drops every entry (logout path)", () => {
  resetSessionViewCacheForTests();
  setSessionViewSnapshot(snapshot({ sessionId: "a" }));
  setSessionViewSnapshot(snapshot({ sessionId: "b" }));
  clearSessionViewCache();
  assert.equal(getSessionViewSnapshot("a"), null);
  assert.equal(getSessionViewSnapshot("b"), null);
});

test("coverage check treats paged-in entries as covered only when recorded", () => {
  const base = snapshot({ entryIds: ["e1", "e2"] });
  assert.equal(snapshotCoversLoadedEntries(base, []), true);
  assert.equal(snapshotCoversLoadedEntries(base, ["e1"]), true);
  assert.equal(snapshotCoversLoadedEntries(base, ["e9"]), false);
  assert.equal(
    snapshotCoversLoadedEntries({ ...base, loadedEntryIds: ["e1", "e2", "e3", "e4"] }, ["e3", "e4"]),
    true,
  );
});


test("nonserializable snapshots are refused with identity diagnostics", (t) => {
  resetSessionViewCacheForTests();
  const errors = [];
  t.mock.method(console, "error", (...args) => errors.push(args));
  const circular = {};
  circular.self = circular;
  assert.equal(setSessionViewSnapshot(snapshot({ stats: circular })), false);
  assert.equal(getSessionViewSnapshot("s1"), null);
  assert.equal(errors.length, 1);
  assert.equal(errors[0][1].sessionId, "s1");
  assert.equal(errors[0][1].revision, "rev-1");
  assert.match(errors[0][1].error, /circular/i);
});

test("writes serialize only the incoming snapshot and account for UTF-8 bytes", (t) => {
  resetSessionViewCacheForTests();
  let calls = 0;
  const stringify = JSON.stringify;
  t.mock.method(JSON, "stringify", (...args) => { calls++; return stringify(...args); });
  for (let i = 0; i < 8; i++) assert.equal(setSessionViewSnapshot(snapshot({ sessionId: `s${i}` })), true);
  assert.equal(calls, 8, "existing entries must not be serialized again during eviction");
  assert.equal(setSessionViewSnapshot(snapshot({ messages: [{ role: "user", content: "汉".repeat(12 * 1024 * 1024) }] })), false);
});

test("expanded windows reject mismatched message IDs and snapshots own their data", () => {
  resetSessionViewCacheForTests();
  assert.equal(setSessionViewSnapshot(snapshot({ entryIds: [] })), false);
  const input = snapshot();
  assert.equal(setSessionViewSnapshot(input), true);
  input.messages.push({ role: "user", content: "not persisted" });
  assert.equal(getSessionViewSnapshot("s1").messages.length, 1);
  assert.throws(() => getSessionViewSnapshot("s1").messages.push({ role: "user", content: "mutate" }), TypeError);
});

test("replacement, deletion and expiry all release exactly their recorded byte weight", (t) => {
  resetSessionViewCacheForTests();
  const text = "x".repeat(12 * 1024 * 1024);
  const large = id => snapshot({ sessionId: id, messages: [{ role: "user", content: text }] });
  for (const id of ["a", "b", "c"]) assert.equal(setSessionViewSnapshot(large(id)), true);
  assert.equal(getSessionViewSnapshot("a"), null, "36 MiB cannot fit in a 32 MiB cache");
  assert.equal(setSessionViewSnapshot(snapshot({ sessionId: "b" })), true);
  assert.equal(setSessionViewSnapshot(large("d")), true);
  assert.ok(getSessionViewSnapshot("c"), "replacing b released its old weight");
  deleteSessionViewSnapshot("d");
  assert.equal(setSessionViewSnapshot(large("e")), true);
  assert.ok(getSessionViewSnapshot("c"), "deleting d released its weight");
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 11 * 60_000);
  assert.equal(getSessionViewSnapshot("e"), null);
  assert.equal(setSessionViewSnapshot(large("f")), true);
  assert.ok(getSessionViewSnapshot("f"), "expired e released its weight");
});
