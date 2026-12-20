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
import { adaptIsolatedBrowserPlayer, adaptIsolatedHostedDesktop, adaptIsolatedWebGamePlayer } from "./build-overlay.mjs";
import { startIsolatedGameFrontend } from "./isolated-server.mjs";

const repository = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const requireWeb = createRequire(path.join(repository, "apps/pi-web/package.json"));
const { chromium } = requireWeb("playwright");
const chrome = process.env.PI_OWN_HEADLESS_CHROMIUM ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const source = process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT;

async function listen(server, hostname) {
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, hostname, resolve); });
  return `http://${hostname}:${server.address().port}`;
}
async function manifest(root) {
  const result = [];
  async function walk(directory, prefix = "") {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(directory, entry.name), relative);
      else {
        const bytes = await readFile(path.join(directory, entry.name));
        result.push({ path: relative, bytes: bytes.length, contentHash: `sha256:${createHash("sha256").update(bytes).digest("hex")}` });
      }
    }
  }
  await walk(root);
  return result;
}

test("real sandboxed editor preserves upstream Playtest navigation, shared storage and browser game popup", {
  skip: !source || !existsSync(chrome), timeout: 45_000,
}, async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "pi-own-isolated-browser-test-"));
  let browser, frontend;
  const gameRequests = [];
  const game = createServer((request, response) => {
    gameRequests.push({ cookie: request.headers.cookie, referer: request.headers.referer });
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<!doctype html><title>Test game</title><script>localStorage.setItem('game-save','ok');</script>");
  });
  const gameOrigin = await listen(game, "127.0.0.3");
  let launchUrl, isolatedOrigin, launchToken;
  const host = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "set-cookie": "pi_web_session=host-secret; HttpOnly; SameSite=Lax; Path=/" });
    response.end(`<!doctype html><title>Test Host</title><iframe id="mode" sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-popups allow-pointer-lock allow-modals" src=${JSON.stringify(launchUrl)}></iframe><script>
      window.addEventListener('message', event => {
        const iframe = document.getElementById('mode');
        if (event.source !== iframe.contentWindow || event.origin !== ${JSON.stringify(isolatedOrigin)} || event.data?.channel !== 'pi-own-isolated-frontend-v1' || event.data?.type !== 'ready' || event.data?.context !== ${JSON.stringify(launchToken)}) return;
        event.source.postMessage({ channel:'pi-own-isolated-frontend-v1', type:'storage-init', context:${JSON.stringify(launchToken)}, local:[['legacy-preference','old-value']], session:[['legacy-tab','old-tab']] }, event.origin);
      });
    </script>`);
  });
  const hostOrigin = await listen(host, "127.0.0.1");
  try {
    await mkdir(path.join(folder, "assets"));
    await build({ entryPoints: [fileURLToPath(new URL("./browser-entry.mjs", import.meta.url))], bundle: true, format: "esm", platform: "browser", outfile: path.join(folder, "assets/pi-own-game-isolation.js"), logLevel: "silent" });
    const editor = await readFile(path.join(source, "src/renderer/playable-editor-workspace.tsx"), "utf8");
    const start = editor.indexOf("  async function startPlaytest(request?: PlaytestRequest): Promise<void> {");
    const end = editor.indexOf("  async function publishGame(", start);
    assert.ok(start >= 0 && end > start, "the actual upstream Playtest function must remain recognizable");
    const startPlaytest = editor.slice(start, end);
    const playable = await readFile(path.join(source, "src/renderer/playable-playtest.tsx"), "utf8");
    const requestStart = playable.indexOf("export function requestPlaytest(");
    const requestEnd = playable.indexOf("/** Calls `onRequest`", requestStart);
    const askStart = playable.indexOf("export function requestAskAgent(");
    const askEnd = playable.indexOf("/** How long a request waits", askStart);
    assert.ok(requestStart >= 0 && requestEnd > requestStart && askStart >= 0 && askEnd > askStart);
    const originalStorage = playable.slice(requestStart, requestEnd).replaceAll("export function", "function");
    const originalAsk = playable.slice(askStart, askEnd).replace("export function", "function");
    const playerModule = path.join(source, "src/renderer/use-web-game-player.ts").replaceAll("\\", "/");
    const transferModule = path.join(source, "src/renderer/file-transfer.ts").replaceAll("\\", "/");
    const main = `
      import { BrowserGamePlayers } from ${JSON.stringify(playerModule)};
      import { clipboardFiles, pasteNativeFiles } from ${JSON.stringify(transferModule)};
      type PlaytestStart = { nodeId: string }; type PlaytestAction = 'replay' | 'forget-seen';
      type PlaytestRequest = { action: 'start'; start: PlaytestStart } | { action: PlaytestAction | 'open' };
      const requestKey = (id: string) => 'ohmygame:playtest:request:' + id;
      const askKey = (id: string) => 'ohmygame:playtest:ask:' + id;
      ${originalStorage}
      ${originalAsk}
      const projectId = 'project-1', codebase = { graph: { nodes: [{ id: 'scene-1' }], viewport: { width: 640, height: 480 } } };
      let playtesting = false;
      const setPlaytesting = (value: boolean) => { playtesting = value; };
      const clearSelection = () => {};
      const save = async () => {};
      const playtestHash = (id: string) => '#/playtest/' + encodeURIComponent(id);
      const setNotice = (value: string) => { (window as any).__error = value; };
      const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
      const t = (key: string) => key;
      ${startPlaytest}
      (window as any).__ask = () => requestAskAgent(projectId, 'please fix');
      (window as any).__playtestRequest = location.hash.startsWith('#/playtest/') ? takePlaytestRequest(projectId) : undefined;
      (window as any).__storageEvents = [];
      addEventListener('storage', (event) => (window as any).__storageEvents.push({ key:event.key, newValue:event.newValue }));
      const playtest = document.createElement('button'); playtest.id = 'playtest'; playtest.textContent = 'Playtest';
      playtest.addEventListener('click', () => void startPlaytest({ action:'start', start:{ nodeId:'scene-1' } })); document.body.append(playtest);
      const player = window.ohMyGameDesktop?.webGamePlayer ?? new BrowserGamePlayers();
      (window as any).__refreshPlayer = async (path: string) => {
        (player as any).observePath(projectId, path);
        await player.refresh(projectId, true);
      };
      const gameButton = document.createElement('button'); gameButton.id = 'play'; gameButton.textContent = 'Play';
      gameButton.addEventListener('click', () => void player.open(projectId, { path:'/game', viewport:{ width:640, height:480 } }).catch((error: Error) => { (window as any).__error = error.message; })); document.body.append(gameButton);
      const game = document.createElement('iframe'); game.id = 'preview'; game.sandbox = 'allow-scripts allow-same-origin allow-forms allow-pointer-lock'; game.src = ${JSON.stringify(`${gameOrigin}/embedded`)}; document.body.append(game);
      const input = document.createElement('textarea'); input.id = 'paste-target'; document.body.append(input);
      (window as any).__pastedFiles = [];
      input.addEventListener('keydown', event => pasteNativeFiles(Object.assign(event, { nativeEvent: event }) as any, () => {
        throw new Error('The hosted browser must use its normal paste event');
      }));
      input.addEventListener('paste', event => {
        const files = event.clipboardData ? clipboardFiles(event.clipboardData) : [];
        if (!files.length) return;
        event.preventDefault();
        (window as any).__pastedFiles = files.map(file => ({ name: file.name, type: file.type, size: file.size }));
      });
      (window as any).__ready = true;`;
    await build({ stdin: { contents: main, resolveDir: source, sourcefile: "pi-own-game-test.ts", loader: "ts" }, bundle: true, format: "esm", platform: "browser",
      outfile: path.join(folder, "assets/main.js"), logLevel: "silent", plugins: [{ name: "test-upstream-adapters", setup(plugin) {
        plugin.onLoad({ filter: /[\\/]src[\\/]renderer[\\/]api\.ts$/ }, async (args) => {
          const content = await readFile(args.path, "utf8");
          return { contents: adaptIsolatedHostedDesktop(content, "api"), loader: "ts" };
        });
        plugin.onLoad({ filter: /[\\/]src[\\/]shared[\\/]web-game-player\.ts$/ }, async (args) => ({ contents: adaptIsolatedWebGamePlayer(await readFile(args.path, "utf8")), loader: "ts" }));
        plugin.onLoad({ filter: /[\\/]src[\\/]renderer[\\/]use-web-game-player\.ts$/ }, async (args) => ({ contents: adaptIsolatedBrowserPlayer(await readFile(args.path, "utf8")), loader: "ts" }));
      } }] });
    await writeFile(path.join(folder, "index.html"), `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; connect-src 'self'; frame-src 'self' ${gameOrigin};"><div id="root"></div><script type="module" src="./assets/pi-own-game-isolation.js" data-upstream-entry="./assets/main.js"></script>`);
    const assets = await manifest(folder);
    const scope = { sessionId: "owner-1", snapshotId: "snapshot-1", packageContentHash: `sha256:${"b".repeat(64)}`, parentOrigin: hostOrigin };
    const arguments_ = { frontendRoot: folder, assets, port: 0, authorize: async () => true,
      dispatch: async (_scope, request, target) => {
        if (request.method === "GET" && target === "/projects/project-1") return Response.json({ id: "project-1" });
        if (request.method === "POST" && target === "/projects/project-1/preview?reuse=1") return Response.json({ url: gameOrigin, title: "Game" });
        return Response.json({ error: "unexpected test request" }, { status: 404 });
      }, logger: () => {} };
    frontend = await startIsolatedGameFrontend(arguments_);
    let session = await frontend.register(scope);
    launchUrl = session.url; isolatedOrigin = session.origin; launchToken = session.token;
    browser = await chromium.launch({ headless: true, executablePath: chrome });
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(hostOrigin);
    const frame = page.frameLocator("#mode");
    await frame.locator("#playtest").waitFor();
    const editorFrame = page.frames().find((candidate) => candidate.url().startsWith(isolatedOrigin));
    assert.ok(editorFrame);
    assert.equal(await editorFrame.evaluate(() => localStorage.getItem("legacy-preference")), "old-value");
    assert.equal(await editorFrame.evaluate(() => sessionStorage.getItem("legacy-tab")), "old-tab");
    assert.equal(await editorFrame.evaluate(() => typeof window.ohMyGameDesktop?.openPlaytest), "function");
    assert.equal(await editorFrame.evaluate(() => typeof window.ohMyGameDesktop?.clipboard), "undefined");
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: hostOrigin });
    await page.evaluate(() => navigator.clipboard.writeText("Text from the clipboard"));
    const pasteTarget = frame.locator("#paste-target");
    await pasteTarget.focus();
    await page.keyboard.press("Control+V");
    assert.equal(await pasteTarget.inputValue(), "Text from the clipboard");
    const attachments = await editorFrame.evaluate(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["image"], "sprite.png", { type: "image/png" }));
      transfer.items.add(new File(["audio"], "effect.wav", { type: "audio/wav" }));
      document.querySelector("#paste-target").dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
      return window.__pastedFiles;
    });
    assert.deepEqual(attachments, [{ name: "sprite.png", type: "image/png", size: 5 }, { name: "effect.wav", type: "audio/wav", size: 5 }]);
    const preview = editorFrame.childFrames()[0];
    await preview.waitForLoadState();
    assert.equal(await preview.evaluate(() => localStorage.getItem("game-save")), "ok");
    assert.equal(await preview.evaluate(() => document.cookie.includes("pi_web_session")), false);
    assert.equal(gameRequests[0].cookie, undefined);
    assert.equal(gameRequests[0].referer, undefined);

    const [playtest] = await Promise.all([page.waitForEvent("popup"), frame.locator("#playtest").click()]);
    await playtest.waitForURL(/#\/playtest\/project-1$/u);
    await playtest.waitForFunction(() => window.__ready === true);
    assert.equal(new URL(playtest.url()).searchParams.get("context"), session.token);
    assert.equal(new URL(playtest.url()).searchParams.get("parentOrigin"), hostOrigin);
    assert.deepEqual(await playtest.evaluate(() => window.__playtestRequest), { action: "start", start: { nodeId: "scene-1" } });
    await playtest.evaluate(() => window.__ask());
    await editorFrame.waitForFunction(() => window.__storageEvents.some((event) => event.key === "ohmygame:playtest:ask:project-1"));

    const [player] = await Promise.all([page.waitForEvent("popup"), frame.locator("#play").click()]);
    try { await player.frameLocator('iframe[title="Game preview"]').locator("title").waitFor({ state: "attached", timeout: 5000 }); }
    catch (error) { throw new Error(`Hosted player could not open its game: popup=${player.url()} error=${await editorFrame.evaluate(() => window.__error ?? "none")}`, { cause: error }); }
    const gameFrame = player.frames().find((candidate) => candidate.url().startsWith(gameOrigin));
    assert.ok(gameFrame);
    const playerUrl = new URL(gameFrame.url());
    assert.equal(playerUrl.searchParams.get("__ohmygame_view"), "player");
    const client = playerUrl.searchParams.get("__ohmygame_client");
    assert.match(client, /^[0-9a-f-]{36}$/u);
    await editorFrame.evaluate(() => window.__refreshPlayer("/chapter?slot=2#next"));
    await gameFrame.waitForURL(`${gameOrigin}/chapter**`);
    const refreshed = new URL(gameFrame.url());
    assert.equal(refreshed.searchParams.get("__ohmygame_view"), "player");
    assert.equal(refreshed.searchParams.get("__ohmygame_client"), client);
    assert.equal(refreshed.searchParams.get("slot"), "2");
    assert.equal(refreshed.hash, "#next");
    assert.equal(await editorFrame.evaluate(() => typeof window.ohMyGameDesktop.setKeepAwake), "undefined");
    assert.equal(await editorFrame.evaluate(() => typeof window.ohMyGameDesktop.updates), "undefined");
    assert.equal(await player.evaluate(() => window.opener === null), true);
    assert.equal(await gameFrame.evaluate(() => localStorage.getItem("game-save")), "ok");
    assert.equal(await preview.evaluate(async ({ origin, token }) => {
      return new Promise((resolve) => {
        const receive = (event) => { if (event.data?.type === 'popup-accepted') resolve('unexpected'); };
        window.addEventListener('message', receive, { once: true });
        parent.postMessage({ channel:'pi-own-isolated-frontend-v1', type:'popup-ready', context:token }, origin);
        setTimeout(() => resolve('rejected'), 100);
      });
    }, { origin: isolatedOrigin, token: session.token }), "rejected");
    assert.equal(await preview.evaluate(async ({ origin, token }) => {
      try { await fetch(`${origin}/api/ohmygame/gateway/projects`, { headers: { "x-pi-own-game-context": token } }); return "unexpected"; }
      catch { return "blocked"; }
    }, { origin: isolatedOrigin, token: session.token }), "blocked");
    await editorFrame.evaluate(() => localStorage.setItem("legacy-preference", "updated-value"));
    await playtest.close(); await player.close();
    const fixedPort = frontend.port;
    await frontend.release(session.token);
    await frontend.close();
    frontend = await startIsolatedGameFrontend({ ...arguments_, port: fixedPort });
    session = await frontend.register(scope);
    launchUrl = session.url; isolatedOrigin = session.origin; launchToken = session.token;
    await page.reload();
    await page.frameLocator("#mode").locator("#playtest").waitFor();
    const reloaded = page.frames().find((candidate) => candidate.url().startsWith(isolatedOrigin));
    assert.equal(await reloaded.evaluate(() => localStorage.getItem("legacy-preference")), "updated-value");
    await context.close();
  } finally {
    if (browser) await browser.close();
    if (frontend) await frontend.close();
    await Promise.all([new Promise((resolve) => host.close(resolve)), new Promise((resolve) => game.close(resolve))]);
    const relative = path.relative(os.tmpdir(), folder);
    if (!relative.startsWith("pi-own-isolated-browser-test-") || path.isAbsolute(relative) || relative.includes(path.sep)) throw new Error("Unsafe browser test cleanup");
    await rm(folder, { recursive: true, force: true });
  }
});
