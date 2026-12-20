import assert from "node:assert/strict";
import { test } from "node:test";
import { installIsolatedGameFrontend, isIsolatedGameReady, isolatedStorageReply } from "./browser-bootstrap.mjs";

const token = "A".repeat(43), own = "http://127.0.0.2:33333", hostOrigin = "http://127.0.0.1:30141";

function storage() {
  const map = new Map();
  return { getItem: (key) => map.get(key) ?? null, setItem: (key, value) => map.set(key, String(value)), removeItem: (key) => map.delete(key) };
}
function windowFixture() {
  const listeners = new Set(), calls = [];
  const popup = { closed: false, postMessage: (message, destination) => calls.push({ message, destination }) };
  const window_ = {
    location: { href: `${own}/index.html?${new URLSearchParams({ context: token, parentOrigin: hostOrigin })}` },
    localStorage: storage(), sessionStorage: storage(),
    fetch: async (request) => { calls.push({ request }); return new Response("ok"); },
    open: () => popup,
    addEventListener(name, listener) { if (name === "message") listeners.add(listener); },
    removeEventListener(name, listener) { if (name === "message") listeners.delete(listener); },
    emit(event) { for (const listener of listeners) listener(event); },
  };
  const parent = { postMessage(message) {
    if (message.type !== "ready") return;
    queueMicrotask(() => {
      const reply = isolatedStorageReply(token, { local: [["old", "value"]], session: [["tab", "value"]] });
      window_.emit({ source: {}, origin: hostOrigin, data: reply });
      window_.emit({ source: parent, origin: "http://127.0.0.1:9999", data: reply });
      window_.emit({ source: parent, origin: hostOrigin, data: reply });
    });
  } };
  window_.parent = parent;
  return { window_, parent, popup, calls };
}

test("migrates only the authenticated Host's storage and confines its context header", async () => {
  const { window_, parent, popup, calls } = windowFixture();
  await installIsolatedGameFrontend(window_, { timeoutMs: 100 });
  assert.equal(window_.localStorage.getItem("old"), "value");
  assert.equal(window_.sessionStorage.getItem("tab"), "value");
  await window_.fetch("/api/ohmygame/gateway/projects");
  assert.equal(calls.at(-1).request.headers.get("x-pi-own-game-context"), token);
  await window_.fetch("https://example.com/data");
  assert.equal(calls.at(-1).request.headers.has("x-pi-own-game-context"), false);
  assert.throws(() => window_.fetch("/api/ohmygame/gateway/projects", { headers: { authorization: "forged" } }), /reserved authorization/u);
  assert.equal(isIsolatedGameReady({ source: {}, origin: own, data: { channel: "pi-own-isolated-frontend-v1", type: "ready", context: token } }, parent, own, token), false);
  assert.equal(isIsolatedGameReady({ source: parent, origin: own, data: { channel: "pi-own-isolated-frontend-v1", type: "ready", context: token } }, parent, own, token), true);
  window_.open("", "ohmygame-playtest");
  const ready = { channel: "pi-own-isolated-frontend-v1", type: "popup-ready", context: token };
  window_.emit({ source: {}, origin: own, data: ready });
  window_.emit({ source: popup, origin: "http://127.0.0.3:4444", data: ready });
  assert.equal(calls.filter((call) => call.message?.type === "popup-accepted").length, 0);
  window_.emit({ source: popup, origin: own, data: ready });
  assert.equal(calls.filter((call) => call.message?.type === "popup-accepted").length, 1);
});

test("a popup requires a response from its own registered opener and matching token", async () => {
  const { window_ } = windowFixture();
  window_.localStorage.setItem("pi-own:ohmygame:isolated-storage-migrated:v1", "1");
  window_.parent = window_;
  const opener = { postMessage() {
    queueMicrotask(() => {
      const data = { channel: "pi-own-isolated-frontend-v1", type: "popup-accepted", context: token };
      window_.emit({ source: {}, origin: own, data });
      window_.emit({ source: opener, origin: hostOrigin, data });
      window_.emit({ source: opener, origin: own, data: { ...data, context: "B".repeat(43) } });
      window_.emit({ source: opener, origin: own, data });
    });
  } };
  window_.opener = opener;
  await installIsolatedGameFrontend(window_, { timeoutMs: 100 });
  const unregistered = windowFixture().window_;
  unregistered.localStorage.setItem("pi-own:ohmygame:isolated-storage-migrated:v1", "1");
  unregistered.parent = unregistered;
  unregistered.opener = { postMessage() {} };
  await assert.rejects(installIsolatedGameFrontend(unregistered, { timeoutMs: 10 }), /did not authorize/u);
});
