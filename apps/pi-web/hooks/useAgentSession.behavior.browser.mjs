import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";

// Mount the production hook with real React effects. Only HTTP and EventSource
// are fixtures; deferred responses exercise actual async commits and cleanup.
const app = fileURLToPath(new URL("../", import.meta.url));
const bundle = await build({
  absWorkingDir: app, bundle: true, write: false, platform: "browser", format: "iife",
  define: { "process.env.NODE_ENV": '"test"' },
  stdin: { resolveDir: app, loader: "tsx", contents: `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import { useAgentSession } from "./hooks/useAgentSession";
    import { getSessionViewSnapshot, setSessionViewSnapshot } from "./lib/session-view-cache";
    window.getSnapshot = getSessionViewSnapshot;
    window.seedSnapshot = setSessionViewSnapshot;
    window.requests = []; window.pending = []; window.restored = [];
    window.defer = (match) => window.pending.push({ match });
    window.reply = (match, body, status = 200) => {
      const item = window.pending.find(x => x.match === match && x.resolve);
      if (!item) throw new Error("No deferred request: " + match);
      window.pending.splice(window.pending.indexOf(item), 1);
      item.resolve(Response.json(body, { status }));
    };
    window.view = (ids = ["a"], revision = "rev-a", leaf = "a") => ({
      sessionId: "s1", filePath: "", totalActiveMs: 0, tree: [], leafId: leaf,
      treeFormat: "summary", snapshotRevision: revision,
      context: { messages: ids.map(id => ({ role: "user", content: id })), entryIds: ids,
        oldestEntryId: ids[0] ?? null, hasMore: true, thinkingLevel: "off", model: null }
    });
    window.serverView = window.view();
    window.fetch = async (url, options = {}) => {
      const command = options.body ? JSON.parse(options.body) : null;
      const key = command?.type === "navigate_tree" ? "navigate:" + command.targetId
        : command?.type === "prompt" ? "prompt" : String(url);
      window.requests.push({ url: String(url), command, key });
      const pending = window.pending.find(x => !x.resolve && key.includes(x.match));
      if (pending) return new Promise(resolve => pending.resolve = resolve);
      if (String(url).includes("/api/models")) return Response.json({ models: {}, modelList: [] });
      if (String(url).includes("/state") || (!command && String(url) === "/api/agent/s1")) return Response.json({ running: false });
      if (String(url).includes("/context?")) throw new Error("Unexpected context fixture: " + url);
      if (/^\\/api\\/sessions\\/[^/?]+\\?/.test(String(url))) return window.failSessionReads
        ? Response.json({ error: "read unavailable" }, { status: 503 }) : Response.json(window.serverView);
      if (String(url).endsWith("/lease")) return Response.json({ renewed: 1 });
      if (command?.type === "get_tools") return Response.json({ success: true, data: [] });
      return Response.json({ success: true, data: {} });
    };
    window.EventSource = class {
      readyState = 1; onmessage; onerror;
      constructor() { queueMicrotask(() => this.onmessage?.({ data: '{"type":"connected"}' })); }
      close() { this.readyState = 2; }
    };
    let root;
    const options = { session: { id: "s1", cwd: "fixture" }, newSessionCwd: null,
      newSessionDraftKey: null, deferInitialScroll: true,
      chatInputRef: { current: { restoreSubmission: (...args) => window.restored.push(args) } },
      onBranchDataChange: (tree, leaf, change, locked) => { window.changeLeaf = change; window.branchLocked = locked; }
    };
    function Fixture() { window.hook = useAgentSession(options); return null; }
    window.mount = (sessionId = "s1") => { options.session = { id: sessionId, cwd: "fixture" }; root = createRoot(document.getElementById("root")); flushSync(() => root.render(<Fixture />)); };
    window.unmount = () => flushSync(() => root.unmount());
  ` },
});
const executablePath = [process.env.PI_TEST_BROWSER, "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(p => p && existsSync(p));

async function fixture(t) {
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  page.on("pageerror", error => console.error("Hook fixture:", error.message));
  await page.route("http://localhost/**", route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }));
  await page.goto("http://localhost/");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.evaluate(() => window.mount());
  await page.waitForFunction(() => window.hook?.data?.snapshotRevision === "rev-a");
  return page;
}

test("branch mutations serialize before publishing history and preserve the committed leaf on rejection", async t => {
  const page = await fixture(t);
  await page.evaluate(() => { window.defer("navigate:b"); window.defer("navigate:c"); window.changeLeaf("b"); window.changeLeaf("c"); });
  await page.waitForFunction(() => window.requests.some(x => x.key === "navigate:b"));
  assert.equal(await page.evaluate(() => window.requests.some(x => x.key === "navigate:c")), false);
  assert.equal(await page.evaluate(() => window.hook.activeLeafId), "a");
  await page.evaluate(() => { window.serverView = window.view(["b"], "rev-b", "b"); window.reply("navigate:b", { success: true, data: {} }); });
  await page.waitForFunction(() => window.requests.some(x => x.key === "navigate:c"));
  await page.evaluate(() => window.reply("navigate:c", { error: "denied" }, 409));
  await page.waitForFunction(() => window.hook.notices.some(x => x.message.includes("denied")));
  assert.equal(await page.evaluate(() => window.hook.activeLeafId), "b");
  assert.deepEqual(await page.evaluate(() => window.hook.entryIds), ["b"]);
});

test("a context read started before a branch mutation cannot overwrite its committed window", async t => {
  const page = await fixture(t);
  await page.evaluate(() => { window.defer("/context?"); window.hook.loadContext("s1", "a", "a"); window.serverView = window.view(["b"], "rev-b", "b"); window.changeLeaf("b"); });
  await page.waitForFunction(() => window.hook.activeLeafId === "b").catch(async error => {
    console.error(await page.evaluate(() => ({ requests: window.requests, notices: window.hook.notices, leaf: window.hook.activeLeafId, data: window.hook.data })));
    throw error;
  });
  await page.evaluate(() => window.reply("/context?", { context: window.view(["old-a"]).context }));
  await page.waitForTimeout(30);
  assert.deepEqual(await page.evaluate(() => window.hook.entryIds), ["b"]);
});

test("unchanged refresh caches one aligned expanded window", async t => {
  const page = await fixture(t);
  await page.evaluate(() => { window.defer("/context?"); window.hook.loadContext("s1", "a", "a"); });
  await page.waitForFunction(() => window.pending.some(x => x.resolve));
  await page.evaluate(() => window.reply("/context?", { context: window.view(["older"]).context }));
  await page.waitForFunction(() => window.hook.entryIds.length === 2);
  await page.evaluate(() => window.hook.handleAgentEventRef.current({ type: "auto_compaction_end" }));
  await page.waitForTimeout(40);
  const cached = await page.evaluate(() => window.getSnapshot("s1"));
  assert.deepEqual(cached.entryIds, ["older", "a"]);
  assert.deepEqual(cached.messages.map(x => x.content), cached.entryIds);
  assert.equal(cached.oldestEntryId, "older");
  await page.evaluate(() => { window.unmount(); window.mount(); });
  await page.waitForFunction(() => window.hook.data?.snapshotRevision === "rev-a");
  await page.waitForTimeout(40);
  assert.deepEqual(await page.evaluate(() => window.hook.entryIds), ["older", "a"]);
  assert.deepEqual(await page.evaluate(() => window.getSnapshot("s1").entryIds), ["older", "a"]);
});

test("unmount during an optimistic prompt caches confirmed history only, including after rejection", async t => {
  const page = await fixture(t);
  await page.evaluate(() => { window.defer("prompt"); window.hook.handleSend("ghost"); });
  await page.waitForFunction(() => window.pending.some(x => x.match === "prompt" && x.resolve));
  await page.evaluate(() => window.unmount());
  assert.deepEqual(await page.evaluate(() => window.getSnapshot("s1").messages.map(x => x.content)), ["a"]);
  await page.evaluate(() => window.reply("prompt", { error: "denied", code: "prompt_rejected", accepted: false }, 409));
  await page.waitForTimeout(30);
  assert.deepEqual(await page.evaluate(() => window.getSnapshot("s1").messages.map(x => x.content)), ["a"]);
});

test("editing a user entry accepts Pi's parent leaf, including the root", async t => {
  const page = await fixture(t);
  await page.evaluate(() => { window.serverView = window.view([], "rev-root", null); });
  assert.equal(await page.evaluate(() => window.hook.handleNavigate("first-user-entry")), true);
  await page.waitForFunction(() => window.hook.activeLeafId === null);
  assert.deepEqual(await page.evaluate(() => window.hook.entryIds), []);
});

test("queued navigation is abandoned after unmount and an unresolved branch is not cached", async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    window.defer("navigate:b"); window.defer("/context?");
    window.hook.loadContext("s1", "a", "a");
    window.changeLeaf("b"); window.changeLeaf("c");
  });
  await page.waitForFunction(() => window.pending.filter(x => x.resolve).length === 2);
  await page.evaluate(() => {
    window.unmount();
    window.reply("navigate:b", { success: true, data: {} });
    window.reply("/context?", { context: window.view(["old"]).context });
  });
  await page.waitForTimeout(40);
  assert.equal(await page.evaluate(() => window.requests.some(x => x.key === "navigate:c")), false);
  assert.equal(await page.evaluate(() => window.getSnapshot("s1")), null);
});

test("same-revision refresh during a rejected prompt cannot copy optimistic rows into cache", async t => {
  const page = await fixture(t);
  await page.evaluate(() => { window.defer("prompt"); window.hook.handleSend("ghost"); });
  await page.waitForFunction(() => window.pending.some(x => x.resolve));
  await page.evaluate(() => window.hook.handleAgentEventRef.current({ type: "auto_compaction_end" }));
  await page.waitForTimeout(40);
  assert.deepEqual(await page.evaluate(() => window.getSnapshot("s1").messages.map(x => x.content)), ["a"]);
  assert.deepEqual(await page.evaluate(() => window.hook.messages.map(x => x.content)), ["a", "ghost"], "a running refresh preserves the live overlay");
  await page.evaluate(() => window.reply("prompt", { error: "denied", code: "prompt_rejected", accepted: false }, 409));
  await page.waitForFunction(() => window.hook.messages.length === 1);
  assert.deepEqual(await page.evaluate(() => window.hook.messages.map(x => x.content)), ["a"]);
  assert.equal(await page.evaluate(() => window.restored.length), 1);
  await page.evaluate(() => window.unmount());
  assert.deepEqual(await page.evaluate(() => window.getSnapshot("s1").entryIds), ["a"]);
});

test("switching sessions while navigation is pending preserves both session identities", async t => {
  const page = await fixture(t);
  await page.evaluate(() => { window.defer("navigate:b"); window.changeLeaf("b"); window.changeLeaf("c"); });
  await page.waitForFunction(() => window.pending.some(x => x.resolve));
  await page.evaluate(() => {
    window.unmount();
    window.serverView = { ...window.view(["s2-entry"], "rev-s2", "s2-entry"), sessionId: "s2" };
    window.mount("s2");
  });
  await page.waitForFunction(() => window.hook.data?.sessionId === "s2");
  await page.evaluate(() => window.reply("navigate:b", { success: true, data: {} }));
  await page.waitForTimeout(40);
  assert.equal(await page.evaluate(() => window.requests.some(x => x.key === "navigate:c")), false);
  assert.equal(await page.evaluate(() => window.hook.data.sessionId), "s2");
  assert.equal(await page.evaluate(() => window.getSnapshot("s1")), null);
  assert.deepEqual(await page.evaluate(() => window.getSnapshot("s2").entryIds), ["s2-entry"]);
});

test("unknown prompt acknowledgement never replays or restores a prompt, and unmount stops settlement polling", async t => {
  const page = await fixture(t);
  await page.evaluate(() => { window.defer("prompt"); window.hook.handleSend("once"); });
  await page.waitForFunction(() => window.pending.some(x => x.resolve));
  await page.evaluate(() => window.reply("prompt", {}));
  await page.waitForTimeout(30);
  assert.equal(await page.evaluate(() => window.restored.length), 0);
  assert.equal(await page.evaluate(() => window.requests.filter(x => x.key === "prompt").length), 1);
  await page.evaluate(() => { window.unmount(); window.requestCountAtUnmount = window.requests.length; });
  await page.waitForTimeout(900);
  assert.equal(await page.evaluate(() => window.requests.length), await page.evaluate(() => window.requestCountAtUnmount));
});

test("unknown prompt acknowledgement followed by confirmed idle reconciles display without replay or draft restoration", async t => {
  const page = await fixture(t);
  await page.evaluate(() => { window.defer("prompt"); window.hook.handleSend("unconfirmed"); });
  await page.waitForFunction(() => window.pending.some(x => x.resolve));
  await page.evaluate(() => window.reply("prompt", {}));
  await page.waitForFunction(() => window.hook.agentRunning === false);
  assert.deepEqual(await page.evaluate(() => window.hook.messages.map(x => x.content)), ["a"]);
  assert.equal(await page.evaluate(() => window.restored.length), 0);
  assert.equal(await page.evaluate(() => window.requests.filter(x => x.key === "prompt").length), 1);
});

test("successful branch mutation with a failed refresh fences writes and remains unresolved across remount", async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    window.defer("/api/sessions/s1?");
    window.serverView = window.view(["b"], "rev-b", "b");
    window.navigationDone = false;
    window.hook.handleNavigate("b").then(() => { window.navigationDone = true; });
  });
  await page.waitForFunction(() => window.pending.some(x => x.resolve));
  await page.evaluate(() => window.reply("/api/sessions/s1?", { error: "read failed" }, 503));
  await page.waitForFunction(() => window.navigationDone);
  assert.equal(await page.evaluate(() => window.hook.activeLeafId), "a");
  assert.equal(await page.evaluate(() => window.branchLocked), true);
  await page.evaluate(() => window.hook.handleSend("unsafe"));
  assert.equal(await page.evaluate(() => window.requests.filter(x => x.key === "prompt").length), 0);
  await page.evaluate(() => { window.unmount(); window.defer("/api/sessions/s1?"); window.mount(); });
  await page.waitForFunction(() => window.pending.some(x => x.resolve));
  assert.equal(await page.evaluate(() => window.getSnapshot("s1")), null);
  await page.evaluate(() => window.hook.handleSend("still unsafe"));
  assert.equal(await page.evaluate(() => window.requests.filter(x => x.key === "prompt").length), 0);
  await page.evaluate(() => window.reply("/api/sessions/s1?", window.serverView));
  await page.waitForFunction(() => window.hook.activeLeafId === "b" && !window.branchLocked);
  await page.evaluate(() => window.hook.handleSend("safe"));
  assert.equal(await page.evaluate(() => window.requests.filter(x => x.key === "prompt").length), 1);
  assert.equal(await page.evaluate(() => window.requests.filter(x => x.key === "navigate:b").length), 1);
});

test("unknown branch acknowledgement reconciles with a canonical read without replaying the mutation", async t => {
  const page = await fixture(t);
  await page.evaluate(() => { window.defer("navigate:b"); window.hook.handleNavigate("b"); });
  await page.waitForFunction(() => window.pending.some(x => x.resolve));
  await page.evaluate(() => {
    window.serverView = window.view(["b"], "rev-b", "b");
    window.defer("/api/sessions/s1?");
    window.reply("navigate:b", {});
  });
  await page.waitForFunction(() => window.pending.some(x => x.resolve));
  assert.equal(await page.evaluate(() => window.hook.activeLeafId), "a");
  await page.evaluate(() => window.hook.handleSend("unsafe"));
  assert.equal(await page.evaluate(() => window.requests.filter(x => x.key === "prompt").length), 0);
  await page.evaluate(() => window.reply("/api/sessions/s1?", window.serverView));
  await page.waitForFunction(() => window.hook.activeLeafId === "b" && !window.branchLocked);
  assert.equal(await page.evaluate(() => window.requests.filter(x => x.key === "navigate:b").length), 1);
});

test("branch recovery bounds read retries, retains its fence on failure, and resumes on focus", async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    window.serverView = window.view(["b"], "rev-b", "b");
    window.failSessionReads = true;
    window.hook.handleNavigate("b");
  });
  await page.waitForFunction(() => window.hook.notices.some(x => x.message.includes("still unconfirmed")), null, { timeout: 10000 });
  const reads = await page.evaluate(() => window.requests.filter(x => x.url.startsWith("/api/sessions/s1?")).length);
  assert.equal(reads, 5, "one initial view, one post-write read and three recovery reads");
  await page.waitForTimeout(250);
  assert.equal(await page.evaluate(() => window.requests.filter(x => x.url.startsWith("/api/sessions/s1?")).length), reads);
  assert.equal(await page.evaluate(() => window.branchLocked), true);
  await page.evaluate(() => window.hook.handleSend("unsafe"));
  assert.equal(await page.evaluate(() => window.requests.filter(x => x.key === "prompt").length), 0);
  await page.evaluate(() => { window.failSessionReads = false; window.dispatchEvent(new Event("focus")); });
  await page.waitForFunction(() => window.hook.activeLeafId === "b" && !window.branchLocked);
  assert.equal(await page.evaluate(() => window.requests.filter(x => x.key === "navigate:b").length), 1);
});

test("a read begun during navigation cannot roll back the post-ack canonical branch after its fence releases", async t => {
  const page = await fixture(t);
  await page.evaluate(() => { window.defer("navigate:b"); window.hook.handleNavigate("b"); });
  await page.waitForFunction(() => window.pending.some(x => x.match === "navigate:b" && x.resolve));
  await page.evaluate(() => {
    window.defer("/api/sessions/s1?");
    window.hook.handleAgentEventRef.current({ type: "auto_compaction_end" });
  });
  await page.waitForFunction(() => window.pending.some(x => x.match === "/api/sessions/s1?" && x.resolve));
  await page.evaluate(() => {
    window.serverView = window.view(["b"], "rev-b", "b");
    window.reply("navigate:b", { success: true, data: {} });
  });
  await page.waitForFunction(() => window.hook.activeLeafId === "b" && !window.branchLocked);
  await page.evaluate(() => window.reply("/api/sessions/s1?", window.view(["a"], "rev-a", "a")));
  await page.waitForTimeout(40);
  assert.equal(await page.evaluate(() => window.hook.activeLeafId), "b");
  assert.deepEqual(await page.evaluate(() => window.hook.entryIds), ["b"]);
  assert.deepEqual(await page.evaluate(() => window.getSnapshot("s1").entryIds), ["b"]);
  assert.equal(await page.evaluate(() => window.branchLocked), false);
});

