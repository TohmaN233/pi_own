import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { updatePushView, hasVisiblePushView, PUSH_VIEW_TTL_MS } = await jiti.import("./push-presence.ts");
const { createWebPushNotifier } = await jiti.import("./web-push.ts");
const { trackPushSessionView } = await jiti.import("./push-presence-client.ts");

test("real push dispatch honors per-browser, per-session views, tab closure and lease expiry", async () => {
  const sent = [];
  const endpoint = "https://push.test/desktop";
  const notifier = createWebPushNotifier({
    loadState: () => null, saveState() {}, generateVapidKeys: () => ({ publicKey: "pub", privateKey: "priv" }),
    listSessionNames: async () => new Map(),
    send: async (subscription) => { sent.push(subscription.endpoint); },
    isSessionVisible: hasVisiblePushView,
  });
  for (const target of [endpoint, "https://push.test/mobile"]) {
    notifier.addSubscription({ endpoint: target, keys: { p256dh: "p", auth: "a" }, locale: "en" });
  }
  updatePushView("first-tab", endpoint, "current-session");
  updatePushView("second-tab", endpoint, "current-session");
  updatePushView("first-tab", endpoint, null);
  await notifier.notifySessionComplete("current-session");
  assert.deepEqual(sent.splice(0), ["https://push.test/mobile"], "closing one tab must not clear a second visible tab");
  await notifier.notifySessionComplete("other-session");
  assert.equal(sent.splice(0).length, 2);
  updatePushView("second-tab", endpoint, null);
  await notifier.notifySessionComplete("current-session");
  assert.equal(sent.splice(0).length, 2, "background notifications resume immediately after hide/close");
  updatePushView("crashed-tab", endpoint, "current-session", 1000);
  assert.equal(hasVisiblePushView(endpoint, "current-session", 1000 + PUSH_VIEW_TTL_MS - 1), true);
  assert.equal(hasVisiblePushView(endpoint, "current-session", 1000 + PUSH_VIEW_TTL_MS), false);
});

test("chat visibility lifecycle publishes immediately, handles background/return and cleans up without polling hidden tabs", async () => {
  let visible = true;
  let refresh, hide, tick;
  let cleaned = 0;
  const sent = [];
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const stop = trackPushSessionView("course-session", {
    endpoint: async () => "https://push.test/course",
    visible: () => visible,
    send: async (value) => { sent.push(value); },
    listen: (onRefresh, onHide) => { refresh = onRefresh; hide = onHide; return () => { cleaned++; }; },
    every: (onTick) => { tick = onTick; return () => { cleaned++; }; },
    viewId: () => "course-tab",
    onError: (error) => { throw error; },
  });
  await flush();
  assert.equal(sent.at(-1).sessionId, "course-session");
  visible = false;
  refresh();
  await flush();
  assert.equal(sent.at(-1).sessionId, null);
  const count = sent.length;
  tick(); await flush();
  assert.equal(sent.length, count);
  visible = true; refresh(); await flush();
  assert.equal(sent.at(-1).sessionId, "course-session");
  hide(); await flush();
  assert.equal(sent.at(-1).sessionId, null, "pagehide removes presence even before visibility changes");
  refresh(); await flush();
  stop(); await flush();
  assert.equal(sent.at(-1).sessionId, null);
  assert.equal(cleaned, 2);
});

test("a slow registration lookup cannot resurrect a conversation after unmount", async () => {
  const sent = [];
  let resolveEndpoint;
  const endpoint = new Promise((resolve) => { resolveEndpoint = resolve; });
  const stop = trackPushSessionView("old-session", {
    endpoint: () => endpoint, visible: () => true,
    send: async (value) => { sent.push(value); },
    listen: () => () => {}, every: () => () => {}, viewId: () => "old-tab",
    onError: (error) => { throw error; },
  });
  stop();
  resolveEndpoint("https://push.test/slow");
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(sent.length > 0);
  assert.ok(sent.every((value) => value.sessionId === null));
});
