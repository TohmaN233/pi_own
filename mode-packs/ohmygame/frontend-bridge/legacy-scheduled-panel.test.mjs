import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, transform } from "esbuild";
import { createJiti } from "jiti";
import { adaptLegacyScheduledOverview } from "./build-overlay.mjs";
import { installIsolatedGameFrontend, isolatedStorageReply } from "./browser-bootstrap.mjs";
import { startIsolatedGameFrontend } from "./isolated-server.mjs";
import { createOhMyGameDaemonService } from "../runtime/daemon-service.mjs";
import { legacyScheduleJobId } from "../runtime/legacy-scheduled-messages.mjs";
import { openBackgroundJobJournal } from "../runtime/background-job-journal.mjs";

const repository = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const pin = JSON.parse(readFileSync(path.join(repository, "third_party/ohmygame-source/source.json"), "utf8"));
const source = process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT ?? path.join(repository, "apps/pi-web/runtime/ohmygame-source", pin.revision);
const available = existsSync(path.join(source, "node_modules/react/package.json")) && existsSync(path.join(source, "node_modules/happy-dom/lib/index.js"));
const fragment = readFileSync(fileURLToPath(new URL("./legacy-scheduled-panel.fragment.tsx", import.meta.url)), "utf8");

test("both pinned overview transforms contain the panel and reject upstream drift", { skip: !available }, async () => {
  for (const [page, name] of [["home", "home.tsx"], ["projects", "projects.tsx"]]) {
    const original = readFileSync(path.join(source, "src/renderer", name), "utf8");
    const adapted = adaptLegacyScheduledOverview(original, page, fragment);
    assert.equal(adapted.split("<PiOwnLegacyScheduledPanel generation={serviceGeneration} />").length, 2);
    assert.equal(adapted.split("function PiOwnLegacyScheduledPanel(").length, 2);
    await transform(adapted, { loader: "tsx", jsx: "automatic" });
    assert.throws(() => adaptLegacyScheduledOverview("changed", page, fragment), /changed/);
  }
  assert.throws(() => adaptLegacyScheduledOverview("", "home", ""), /missing/);
  assert.throws(() => adaptLegacyScheduledOverview("", "other", fragment), /Unknown/);
});

let harness;
const nativeMessageChannel = globalThis.MessageChannel;
after(async () => {
  if (harness) { await harness.window.happyDOM.abort(); harness.window.close(); }
  globalThis.MessageChannel = nativeMessageChannel;
});
async function getHarness() {
  if (harness) return harness;
  const { Window } = await import(pathToFileURL(path.join(source, "node_modules/happy-dom/lib/index.js")).href);
  const window = new Window({ url: "http://127.0.0.2:40123/" });
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, MouseEvent: window.MouseEvent });
  // React's browser act() allocates a MessageChannel per flush. Node's native
  // ports remain referenced, so use a timer-backed browser-compatible channel.
  globalThis.MessageChannel = class {
    constructor() {
      this.port1 = { onmessage: null };
      this.port2 = { postMessage: (data) => setTimeout(() => this.port1.onmessage?.({ data }), 0) };
    }
  };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const result = await build({
    stdin: { contents: `import * as React from "react"; import {createRoot} from "react-dom/client";
      const {useEffect, useRef, useState} = React; ${fragment}
      export { React, createRoot, PiOwnLegacyScheduledPanel };`, resolveDir: source, sourcefile: "legacy-fixture.tsx", loader: "tsx" },
    bundle: true, platform: "browser", format: "esm", jsx: "automatic", write: false,
    define: { "process.env.NODE_ENV": '"development"' }, logLevel: "silent",
  });
  const module = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString("base64")}`);
  harness = { window, ...module };
  return harness;
}

async function render(t, fetch, { open = true } = {}) {
  const { window, React, createRoot, PiOwnLegacyScheduledPanel } = await getHarness();
  const previousFetch = globalThis.fetch;
  globalThis.fetch = fetch;
  window.document.documentElement.lang = "en";
  const element = window.document.createElement("div");
  window.document.body.append(element);
  const root = createRoot(element);
  t.after(async () => {
    await React.act(async () => root.unmount());
    element.remove();
    globalThis.fetch = previousFetch;
  });
  await React.act(async () => root.render(React.createElement(PiOwnLegacyScheduledPanel, { generation: 0 })));
  const view = { window, React, element, root, PiOwnLegacyScheduledPanel };
  if (open) await click(view, element.querySelector(".pi-own-legacy-toggle"));
  return view;
}

const ok = (body) => Response.json(body);
const entry = (overrides = {}) => ({
  index: 0, legacyId: "task-a", jobId: "job-a", projectId: "project-a", conversationId: "conversation-a",
  at: 1_700_000_000_000, state: "pending-authorization", reason: "private diagnostic", prompt: "secret prompt",
  ...overrides,
});
const page = (records, more = {}) => ({ sourcePresent: true, records, ...more });
const button = (element, label) => [...element.querySelectorAll("button")].find((node) => node.textContent.trim() === label);
const click = async ({ React, window }, node) => React.act(async () => node.dispatchEvent(new window.MouseEvent("click", { bubbles: true })));

test("mount does not inspect tasks; expanding loads them, closing clears them, and reopening reloads", { skip: !available }, async (t) => {
  const requests = [];
  const view = await render(t, async (url, options) => {
    requests.push({ url, options });
    return ok(page([entry({ legacyId: requests.length === 1 ? "first" : "second" })]));
  }, { open: false });
  const toggle = view.element.querySelector(".pi-own-legacy-toggle");
  assert.equal(requests.length, 0);
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  await click(view, toggle);
  assert.equal(requests.length, 1);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.match(view.element.textContent, /first/);
  await click(view, toggle);
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.doesNotMatch(view.element.textContent, /first|project-a|conversation-a/);
  assert.equal(requests[0].options.signal.aborted, false, "completed requests need no cancellation");
  await click(view, toggle);
  assert.equal(requests.length, 2);
  assert.match(view.element.textContent, /second/);
  assert.doesNotMatch(view.element.textContent, /first/);
});

test("an empty source remains discoverable and presents an empty state only after expansion", { skip: !available }, async (t) => {
  let requests = 0;
  const view = await render(t, async () => { requests++; return ok({ sourcePresent: false, records: [] }); }, { open: false });
  assert.match(view.element.textContent, /Previous scheduled messages/);
  assert.doesNotMatch(view.element.textContent, /No previous scheduled tasks/);
  assert.equal(requests, 0);
  await click(view, view.element.querySelector(".pi-own-legacy-toggle"));
  assert.equal(requests, 1);
  assert.match(view.element.textContent, /No previous scheduled tasks are available/);
});

test("closing aborts an in-flight read and ignores its late result after reopening", { skip: !available }, async (t) => {
  let resolveFirst;
  const requests = [];
  const view = await render(t, async (_url, options) => {
    requests.push(options);
    if (requests.length === 1) return new Promise((resolve) => { resolveFirst = resolve; });
    return ok(page([entry({ legacyId: "new-result" })]));
  });
  const toggle = view.element.querySelector(".pi-own-legacy-toggle");
  assert.equal(requests.length, 1);
  await click(view, toggle);
  assert.equal(requests[0].signal.aborted, true);
  await click(view, toggle);
  assert.equal(requests.length, 2);
  assert.match(view.element.textContent, /new-result/);
  await view.React.act(async () => resolveFirst(ok(page([entry({ legacyId: "old-private-result" })]))));
  assert.match(view.element.textContent, /new-result/);
  assert.doesNotMatch(view.element.textContent, /old-private-result/);
});

test("a new runtime generation aborts and collapses until the user explicitly opens it", { skip: !available }, async (t) => {
  let resolveFirst;
  const requests = [];
  const view = await render(t, async (_url, options) => {
    requests.push(options);
    if (requests.length === 1) return new Promise((resolve) => { resolveFirst = resolve; });
    return ok(page([entry({ legacyId: "new-generation" })]));
  });
  await view.React.act(async () => view.root.render(view.React.createElement(view.PiOwnLegacyScheduledPanel, { generation: 1 })));
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(requests.length, 1);
  assert.equal(view.element.querySelector(".pi-own-legacy-toggle").getAttribute("aria-expanded"), "false");
  await view.React.act(async () => resolveFirst(ok(page([entry({ legacyId: "old-generation" })]))));
  assert.doesNotMatch(view.element.textContent, /old-generation/);
  await click(view, view.element.querySelector(".pi-own-legacy-toggle"));
  assert.equal(requests.length, 2);
  assert.match(view.element.textContent, /new-generation/);
  assert.doesNotMatch(view.element.textContent, /old-generation/);
});

test("authorized metadata is shown but prompts and server diagnostic text are never rendered or requested", { skip: !available }, async (t) => {
  const requests = [];
  const view = await render(t, async (url, options) => { requests.push({ url: String(url), options }); return ok(page([entry(), entry({ index: 1, legacyId: "task-b", state: "conflict" })])); });
  assert.match(view.element.textContent, /project-a/);
  assert.match(view.element.textContent, /Create a new scheduled task/);
  assert.doesNotMatch(view.element.textContent, /secret prompt|private diagnostic/);
  assert.equal(view.element.querySelectorAll("button[aria-label^='Migrate']").length, 1);
  assert.match(requests[0].url, /^\/api\/ohmygame\/gateway\/__pi-own\/legacy-scheduled-messages\?limit=100$/);
  assert.doesNotMatch(requests[0].url, /includePrompts/);
  assert.equal(requests[0].options.method, undefined);
  assert.equal(requests[0].options.cache, "no-store");
});

test("migration requires a click, suppresses duplicate submits, and distinguishes import from scheduler startup", { skip: !available }, async (t) => {
  const requests = [];
  let complete;
  const delayed = new Promise((resolve) => { complete = resolve; });
  const view = await render(t, async (url, options) => {
    requests.push({ url: String(url), options });
    if (options.method === "POST") return delayed;
    return ok(page([entry()]));
  });
  assert.equal(requests.length, 1, "listing must not migrate");
  const migrate = button(view.element, "Migrate");
  await view.React.act(async () => {
    migrate.dispatchEvent(new view.window.MouseEvent("click", { bubbles: true }));
    migrate.dispatchEvent(new view.window.MouseEvent("click", { bubbles: true }));
  });
  assert.equal(requests.filter((request) => request.options.method === "POST").length, 1);
  assert.deepEqual(JSON.parse(requests[1].options.body), { jobIds: ["job-a"] });
  await view.React.act(async () => complete(ok({ sourcePresent: true, records: [{ jobId: "job-a", state: "migrated", jobState: "missed" }],
    schedulerError: { code: "LEGACY_SCHEDULE_SCHEDULER_UNAVAILABLE", reason: "secret diagnostic" } })));
  assert.match(view.element.textContent, /does not mean it was sent/);
  assert.match(view.element.textContent, /scheduler did not confirm startup/);
  assert.doesNotMatch(view.element.textContent, /secret diagnostic/);
  assert.equal(requests.length, 3, "successful import refreshes the authoritative page");
});

test("pagination requests one bounded page at a time and preserves the previous cursor", { skip: !available }, async (t) => {
  const urls = [];
  const view = await render(t, async (url) => {
    urls.push(String(url));
    return ok(urls.length === 1 || urls.length === 3 ? page([entry()], { nextAfter: 0 }) : page([entry({ index: 1, legacyId: "second" })]));
  });
  await click(view, button(view.element, "Next page"));
  assert.match(urls[1], /after=0/);
  assert.match(view.element.textContent, /second/);
  assert.doesNotMatch(view.element.textContent, /task-a/);
  await click(view, button(view.element, "Previous page"));
  assert.doesNotMatch(urls[2], /after=/);
  assert.match(view.element.textContent, /task-a/);
});

test("lost authorization clears old records, reports the error, and can be retried", { skip: !available }, async (t) => {
  let count = 0;
  const view = await render(t, async () => ++count === 2 ? new Response(null, { status: 403 }) : ok(page([entry()])));
  await click(view, button(view.element, "Retry"));
  assert.match(view.element.textContent, /Access to these scheduled messages has changed/);
  assert.doesNotMatch(view.element.textContent, /project-a/);
  await click(view, button(view.element, "Retry"));
  assert.match(view.element.textContent, /project-a/);
  assert.doesNotMatch(view.element.textContent, /Access to these scheduled messages has changed/);
});

test("source and migration failures stay visible without exposing diagnostics or claiming success", { skip: !available }, async (t) => {
  let count = 0;
  const view = await render(t, async (_url, options) => {
    count++;
    if (count === 1) return ok({ sourcePresent: null, records: [], sourceError: { code: "LEGACY_SOURCE_INVALID", reason: "secret path" } });
    if (options.method === "POST") return new Response(null, { status: 500 });
    return ok(page([entry()]));
  });
  assert.match(view.element.textContent, /LEGACY_SOURCE_INVALID/);
  assert.doesNotMatch(view.element.textContent, /secret path/);
  await click(view, button(view.element, "Retry"));
  await click(view, button(view.element, "Migrate"));
  assert.match(view.element.textContent, /Migration could not be confirmed/);
  assert.doesNotMatch(view.element.textContent, /Task imported/);
});

test("malformed pages and mismatched POST outcomes cannot be mistaken for success", { skip: !available }, async (t) => {
  let count = 0;
  const view = await render(t, async (_url, options) => {
    count++;
    if (count === 1) return ok({ sourcePresent: true, records: [{ index: 0, state: "ok" }], nextAfter: 9 });
    if (options.method === "POST") return ok({ sourcePresent: true, records: [{ jobId: "another-job", state: "migrated" }] });
    return ok(page([entry()]));
  });
  assert.match(view.element.textContent, /Could not load/);
  assert.match(view.element.textContent, /server returned an invalid response/);
  await click(view, button(view.element, "Retry"));
  await click(view, button(view.element, "Migrate"));
  assert.match(view.element.textContent, /Migration could not be confirmed/);
  assert.match(view.element.textContent, /server returned an invalid response/);
  assert.doesNotMatch(view.element.textContent, /Task imported/);
});

test("unmount aborts an outstanding list request", { skip: !available }, async (t) => {
  let signal;
  const view = await render(t, async (_url, options) => { signal = options.signal; return new Promise(() => {}); });
  assert.equal(signal.aborted, false);
  await view.React.act(async () => view.root.unmount());
  assert.equal(signal.aborted, true);
});

async function waitFor(view, predicate) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (predicate()) return;
    await view.React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  }
  throw new Error("Timed out waiting for the legacy schedule view");
}

test("authenticated isolated gateway and Host route keep two owners separated through actual migration", { skip: !available }, async (t) => {
  const jiti = createJiti(import.meta.url);
  const { respondOhMyGameLegacySchedules } = await jiti.import("../../../apps/pi-web/lib/ohmygame-legacy-schedule-routes.ts");
  const { OhMyGameSessionBroker } = await jiti.import("../../../apps/pi-web/lib/ohmygame-session-broker.ts");
  const tmp = await realpath(os.tmpdir());
  const root = await mkdtemp(path.join(tmp, "pi-own-legacy-ui-integration-"));
  const frontend = path.join(root, "frontend"), data = path.join(root, "data");
  const sourceRoot = path.join(root, "source"), bindingsRoot = path.join(root, "bindings");
  for (const directory of [frontend, data, sourceRoot, bindingsRoot]) await mkdir(directory);
  await mkdir(path.join(frontend, "assets"));
  const assetContents = {
    "index.html": '<script src="./assets/pi-own-game-isolation.js" data-upstream-entry="./assets/main.js"></script>',
    "assets/pi-own-game-isolation.js": "export {};",
  };
  const assets = [];
  for (const [name, content] of Object.entries(assetContents)) {
    await writeFile(path.join(frontend, name), content);
    const bytes = Buffer.from(content);
    assets.push({ path: name, bytes: bytes.length, contentHash: `sha256:${createHash("sha256").update(bytes).digest("hex")}` });
  }
  const packageHash = `sha256:${"a".repeat(64)}`, revision = `sha256:${"b".repeat(64)}`;
  for (const owner of ["owner-a", "owner-b"]) {
    const binding = { version: 1, phase: "bound", ownerSessionId: owner, projectId: "project",
      conversationId: `conversation-${owner}`, workspacePath: path.join(root, "workspace"), piSessionId: `pi-${owner}`,
      profileId: "game", packageContentHash: packageHash, creationSnapshotId: "snapshot" };
    const filename = createHash("sha256").update(JSON.stringify([binding.ownerSessionId, binding.projectId, binding.conversationId])).digest("hex");
    await writeFile(path.join(bindingsRoot, `${filename}.json`), JSON.stringify(binding));
  }
  await writeFile(path.join(data, "scheduled-messages.json"), JSON.stringify({ messages: [
    { id: "task-a", projectId: "project", conversationId: "conversation-owner-a", prompt: "owner-a-private", at: Date.now() + 3600_000 },
    { id: "task-b", projectId: "project", conversationId: "conversation-owner-b", prompt: "owner-b-private", at: Date.now() + 3600_000 },
    { id: "unowned", projectId: "project", conversationId: "unowned", prompt: "unowned-private", at: Date.now() + 3600_000 },
  ] }));
  const broker = new OhMyGameSessionBroker(bindingsRoot, {});
  const service = createOhMyGameDaemonService({ sourceRoot, dataDirectory: data, logger() {} });
  const calls = [];
  let imported = 0;
  const allowed = new Set(["owner-a", "owner-b"]);
  const nativeFetch = globalThis.fetch;
  const server = await startIsolatedGameFrontend({
    frontendRoot: frontend, assets, port: 0, authorize: async (scope) => allowed.has(scope.sessionId), logger() {},
    dispatch: (scope, request, target) => {
      calls.push({ owner: scope.sessionId, method: request.method, target });
      if (new URL(target, "http://game.invalid").pathname !== "/__pi-own/legacy-scheduled-messages") return new Response(null, { status: 404 });
      const assertCurrent = () => { if (!allowed.has(scope.sessionId)) throw new Error("revoked"); };
      return respondOhMyGameLegacySchedules(request, {
        viewer: { ownerSessionId: scope.sessionId, profileId: "game", packageContentHash: packageHash, assertCurrent },
        createMigration: (callbacks) => service.createLegacyScheduleMigration(callbacks),
        listBindings: (project) => broker.listProjectConversationBindings(project),
        authorizeRead: async () => ({ prompt: false, authorizationRevision: revision, assertCurrent }),
        authorizeImport: async (binding) => ({ ownerSessionId: binding.ownerSessionId, projectId: binding.projectId,
          conversationId: binding.conversationId, piSessionId: binding.piSessionId, packageContentHash: binding.packageContentHash,
          authorizationRevision: revision, assertCurrent }),
        withProjectFence: (project, work) => broker.withProjectOwnershipFence(project, work),
        afterImport: async () => { imported++; }, logger() {},
      }, target);
    },
  });
  t.after(async () => {
    await server.close();
    await service.close();
    const target = await realpath(root);
    assert.equal(path.dirname(target).toLowerCase(), tmp.toLowerCase());
    assert.ok(path.basename(target).startsWith("pi-own-legacy-ui-integration-"));
    await rm(target, { recursive: true, force: true });
  });
  async function authenticatedWindow(owner) {
    const session = await server.register({ sessionId: owner, snapshotId: "snapshot", packageContentHash: packageHash, parentOrigin: "http://127.0.0.1:30141" });
    const listeners = new Set();
    const storage = () => { const values = new Map(); return { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: (key) => values.delete(key) }; };
    const fake = { location: { href: session.url }, localStorage: storage(), sessionStorage: storage(), fetch: nativeFetch, open: () => null,
      addEventListener: (name, listener) => { if (name === "message") listeners.add(listener); },
      removeEventListener: (_name, listener) => listeners.delete(listener) };
    const parent = { postMessage(message) {
      if (message.type === "ready") queueMicrotask(() => {
        const data = isolatedStorageReply(session.token, { local: [], session: [] });
        for (const listener of listeners) listener({ source: parent, origin: "http://127.0.0.1:30141", data });
      });
    } };
    fake.parent = parent;
    await installIsolatedGameFrontend(fake, { timeoutMs: 1000 });
    return { session, fetch: fake.fetch.bind(fake) };
  }
  assert.equal((await nativeFetch(`${server.origin}/api/ohmygame/gateway/__pi-own/legacy-scheduled-messages`)).status, 403);
  const first = await authenticatedWindow("owner-a");
  const view = await render(t, first.fetch, { open: false });
  assert.equal(calls.length, 0, "mounting the real owner view must not inspect the legacy source");
  await click(view, view.element.querySelector(".pi-own-legacy-toggle"));
  await waitFor(view, () => view.element.textContent.includes("conversation-owner-a"));
  assert.doesNotMatch(view.element.textContent, /conversation-owner-b|unowned|private/);
  await click(view, button(view.element, "Migrate"));
  await waitFor(view, () => view.element.textContent.includes("Task imported"));
  const journal = openBackgroundJobJournal(data, { readOnly: true });
  try {
    assert.equal(journal.get(legacyScheduleJobId("task-a")).ownerSessionId, "owner-a");
    assert.equal(journal.get(legacyScheduleJobId("task-b")), undefined);
    assert.equal(journal.get(legacyScheduleJobId("unowned")), undefined);
  } finally { journal.close(); }
  assert.equal(imported, 1);
  assert.ok(calls.some((call) => call.owner === "owner-a" && call.method === "POST" && call.target === "/__pi-own/legacy-scheduled-messages"));
  await server.release(first.session.token);
  await click(view, button(view.element, "Retry"));
  await waitFor(view, () => view.element.textContent.includes("Access to these scheduled messages has changed"));
  assert.doesNotMatch(view.element.textContent, /conversation-owner-a/);
  await view.React.act(async () => view.root.unmount());
  const second = await authenticatedWindow("owner-b");
  const previousCalls = calls.length;
  const other = await render(t, second.fetch, { open: false });
  assert.equal(calls.length, previousCalls, "a second owner also inspects only after opening");
  await click(other, other.element.querySelector(".pi-own-legacy-toggle"));
  await waitFor(other, () => other.element.textContent.includes("conversation-owner-b"));
  assert.doesNotMatch(other.element.textContent, /conversation-owner-a|unowned|private/);
});
