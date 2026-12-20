import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { startIsolatedGameFrontend } from "../../../../mode-packs/ohmygame/frontend-bridge/isolated-server.mjs";

const web = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const repository = path.resolve(web, "../..");
const { chromium } = createRequire(path.join(web, "package.json"))("playwright");
const chrome = process.env.PI_OWN_HEADLESS_CHROMIUM ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const packageHash = `sha256:${"d".repeat(64)}`;

async function assets(root) {
  const result = [];
  async function walk(directory, prefix = "") {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const local = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(directory, entry.name), local);
      else { const bytes = await readFile(path.join(directory, entry.name)); result.push({ path: local, bytes: bytes.length, contentHash: `sha256:${createHash("sha256").update(bytes).digest("hex")}` }); }
    }
  }
  await walk(root);
  return result;
}

async function waitFor(condition) {
  const deadline = Date.now() + 5000;
  while (!condition()) { if (Date.now() > deadline) throw new Error("Isolated frontend test condition did not settle"); await new Promise((resolve) => setTimeout(resolve, 10)); }
}

test("real React frontend migrates storage and revokes old, pending and invalid sessions", { skip: !existsSync(chrome), timeout: 30_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-own-react-mode-test-"));
  let browser, isolated, host, resolveDelayed;
  let stage = "setup";
  const browserErrors = [];
  const calls = [], sessions = new Map(), tombstones = new Set();
  let hostOrigin, snapshot = "snapshot-1", delayNext = false, invalidNext = false, failDelete = false;
  try {
    await mkdir(path.join(root, "assets"));
    await build({ entryPoints: [path.join(repository, "mode-packs/ohmygame/frontend-bridge/browser-entry.mjs")], bundle: true, platform: "browser", format: "esm", outfile: path.join(root, "assets/pi-own-game-isolation.js"), logLevel: "silent" });
    await writeFile(path.join(root, "assets/main.js"), "document.body.dataset.ready = 'yes';");
    await writeFile(path.join(root, "index.html"), '<!doctype html><div id="root"></div><script type="module" src="./assets/pi-own-game-isolation.js" data-upstream-entry="./assets/main.js"></script>');
    const frontendAssets = await assets(root);
    const app = path.join(root, "app.js");
    await build({ stdin: { resolveDir: web, sourcefile: "isolated-frontend-react-test.tsx", loader: "tsx", contents: `
      import React from 'react'; import { createRoot } from 'react-dom/client';
      import { ModePackFrontend } from ${JSON.stringify(path.join(web, "components/mode-packs/ModePackFrontend.tsx").replaceAll("\\", "/"))};
      let snapshot = 'snapshot-1'; const root = createRoot(document.getElementById('app')!);
      function render() { root.render(<ModePackFrontend sessionId="session-1" snapshotId={snapshot} packageContentHash=${JSON.stringify(packageHash)} entry="frontend/index.html" runtimeId="game" launch="isolated-origin" presentation="workspace" />); }
      (window as any).changeSnapshot = (value: string) => { snapshot = value; render(); };
      localStorage.setItem(${JSON.stringify(`pi-own:portable:${packageHash}:local:legacy`)}, 'preserved');
      sessionStorage.setItem(${JSON.stringify(`pi-own:portable:${packageHash}:session:tab`)}, 'tab-value');
      render();` }, bundle: true, platform: "browser", format: "esm", jsx: "automatic", outfile: app, logLevel: "silent",
      plugins: [{ name: "web-alias", setup(plugin) { plugin.onResolve({ filter: /^@\// }, (args) => ({ path: `${path.join(web, args.path.slice(2))}.ts` })); } }] });
    const appBytes = await readFile(app);
    host = createServer(async (request, response) => {
      try {
        if (request.url === "/") { response.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><div id="app"></div><script type="module" src="/app.js"></script>'); return; }
        if (request.url === "/app.js") { response.writeHead(200, { "content-type": "application/javascript" }).end(appBytes); return; }
        if (!request.url.startsWith("/api/mode-packs/runtime/session-1/game/frontend-session?")) { response.writeHead(404).end(); return; }
        const chunks = []; for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const boundSnapshot = request.headers["x-pi-own-mode-snapshot"];
        calls.push({ method: request.method, snapshot: boundSnapshot, body });
        if (request.method === "DELETE") {
          if (failDelete) { failDelete = false; response.writeHead(500, { "content-type": "application/json" }).end('{"error":"cleanup not confirmed"}'); return; }
          tombstones.add(body.requestId);
          const prior = sessions.get(body.requestId);
          if (prior) { await isolated.release(prior.token); sessions.delete(body.requestId); }
          response.writeHead(204).end(); return;
        }
        if (request.method !== "POST" || boundSnapshot !== snapshot || body.parentOrigin !== hostOrigin || body.packageContentHash !== packageHash) {
          response.writeHead(403, { "content-type": "application/json" }).end('{"error":"invalid Host binding"}'); return;
        }
        if (invalidNext) {
          invalidNext = false;
          response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ url: "https://attacker.example/index.html", origin: "https://attacker.example", token: "A".repeat(43) })); return;
        }
        const session = await isolated.register({ sessionId: "session-1", snapshotId: boundSnapshot, packageContentHash: packageHash, parentOrigin: hostOrigin });
        sessions.set(body.requestId, session);
        if (tombstones.has(body.requestId)) { await isolated.release(session.token); sessions.delete(body.requestId); }
        if (delayNext) { delayNext = false; await new Promise((resolve) => { resolveDelayed = resolve; }); }
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ url: session.url, origin: session.origin, token: session.token }));
      } catch (error) { if (!response.headersSent) response.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: error.message })); else response.destroy(error); }
    });
    await new Promise((resolve) => host.listen(0, "127.0.0.1", resolve));
    hostOrigin = `http://127.0.0.1:${host.address().port}`;
    isolated = await startIsolatedGameFrontend({ frontendRoot: root, assets: frontendAssets, port: 0,
      authorize: async (scope) => scope.sessionId === "session-1" && scope.snapshotId === snapshot && scope.packageContentHash === packageHash && scope.parentOrigin === hostOrigin,
      dispatch: async () => new Response("ok"), logger: () => {} });
    browser = await chromium.launch({ headless: true, executablePath: chrome });
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    page.on("pageerror", (error) => browserErrors.push(error.message));
    stage = "open page";
    await page.goto(hostOrigin);
    stage = "open workspace";
    await page.getByRole("button", { name: "打开工作区" }).click();
    const first = page.frameLocator('iframe[title="工作模块工作区"]');
    stage = "first isolated renderer";
    await first.locator('body[data-ready="yes"]').waitFor({ state: "attached" });
    const firstFrame = page.frames().find((frame) => frame.url().startsWith(isolated.origin));
    assert.equal(await firstFrame.evaluate(() => localStorage.getItem("legacy")), "preserved");
    assert.equal(await firstFrame.evaluate(() => sessionStorage.getItem("tab")), "tab-value");
    const firstPost = calls.find((call) => call.method === "POST");
    assert.equal(firstPost.snapshot, "snapshot-1");
    snapshot = "snapshot-2";
    stage = "replace snapshot";
    await page.evaluate(() => window.changeSnapshot("snapshot-2"));
    await waitFor(() => calls.some((call) => call.method === "DELETE" && call.snapshot === "snapshot-1" && call.body.token));
    await first.locator('body[data-ready="yes"]').waitFor({ state: "attached" });
    assert.ok(calls.some((call) => call.method === "POST" && call.snapshot === "snapshot-2"));
    await page.getByRole("button", { name: "关闭工作区" }).last().click();
    await waitFor(() => calls.some((call) => call.method === "DELETE" && call.snapshot === "snapshot-2" && call.body.token));

    delayNext = true;
    stage = "cancel pending creation";
    await page.getByRole("button", { name: "打开工作区" }).click();
    await waitFor(() => typeof resolveDelayed === "function");
    const delayedPost = calls.filter((call) => call.method === "POST").at(-1);
    await page.getByRole("button", { name: "关闭工作区" }).last().click();
    await waitFor(() => calls.some((call) => call.method === "DELETE" && call.body.requestId === delayedPost.body.requestId && !call.body.token));
    resolveDelayed();
    await waitFor(() => calls.some((call) => call.method === "DELETE" && call.body.requestId === delayedPost.body.requestId && call.body.token));
    assert.equal(await page.locator('iframe[title="工作模块工作区"]').count(), 0);

    invalidNext = true;
    stage = "invalid endpoint";
    await page.getByRole("button", { name: "打开工作区" }).click();
    await page.getByRole("alert").waitFor();
    assert.match(await page.getByRole("alert").textContent(), /隔离工作区/u);
    assert.equal(await page.locator('iframe[title="工作模块工作区"]').count(), 0);
    stage = "release failure visibility";
    await page.getByRole("button", { name: "关闭工作区" }).last().click();
    await page.getByRole("button", { name: "打开工作区" }).click();
    await page.frameLocator('iframe[title="工作模块工作区"]').locator('body[data-ready="yes"]').waitFor({ state: "attached" });
    failDelete = true;
    await page.getByRole("button", { name: "关闭工作区" }).last().click();
    await page.getByRole("alert").waitFor();
    assert.match(await page.getByRole("alert").textContent(), /cleanup not confirmed/u);
  } catch (error) {
    throw new Error(`React isolated frontend test failed at ${stage}; page errors=${JSON.stringify(browserErrors)}; requests=${JSON.stringify(calls.map(({ method, snapshot }) => ({ method, snapshot })))}`, { cause: error });
  } finally {
    if (resolveDelayed) resolveDelayed();
    if (browser) await browser.close();
    if (host) await new Promise((resolve) => host.close(resolve));
    if (isolated) await isolated.close();
    const relative = path.relative(os.tmpdir(), root);
    if (!relative.startsWith("pi-own-react-mode-test-") || relative.includes(path.sep) || path.isAbsolute(relative)) throw new Error("Unsafe React test cleanup");
    await rm(root, { recursive: true, force: true });
  }
});
