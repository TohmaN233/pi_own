import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repository = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const { chromium } = createRequire(path.join(repository, "apps/pi-web/package.json"))("playwright");
const chrome = process.env.PI_OWN_HEADLESS_CHROMIUM ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const executable = fileURLToPath(new URL("./server-process.fixture.mjs", import.meta.url));
const scope = { sessionId: "owner-1", snapshotId: "snapshot-1", packageContentHash: `sha256:${"c".repeat(64)}`, parentOrigin: "http://127.0.0.1:30141" };

async function launch(options) {
  const child = spawn(process.execPath, [executable], { stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true });
  child.send({ type: "start", options, scope });
  const [message] = await once(child, "message");
  if (message.type !== "ready") throw new Error(message.error ?? "isolated child did not start");
  return { child, ...message };
}
async function stop(child) {
  child.send({ type: "stop" });
  const [message] = await once(child, "message");
  assert.equal(message.type, "stopped", message.error);
  const [code] = await once(child, "exit");
  assert.equal(code, 0);
}

test("browser storage survives a real isolated service process restart on its persisted port", { skip: !existsSync(chrome), timeout: 20_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-own-origin-restart-test-"));
  let browser, first, second;
  try {
    await mkdir(path.join(root, "assets"));
    const files = {
      "index.html": '<script type="module" src="./assets/pi-own-game-isolation.js" data-upstream-entry="./assets/main.js"></script>',
      "assets/pi-own-game-isolation.js": "export {};",
      "assets/main.js": "export {};",
    };
    const assets = [];
    for (const [name, text] of Object.entries(files)) {
      const bytes = Buffer.from(text);
      await writeFile(path.join(root, name), bytes);
      assets.push({ path: name, bytes: bytes.length, contentHash: `sha256:${createHash("sha256").update(bytes).digest("hex")}` });
    }
    first = await launch({ frontendRoot: root, assets, port: 0 });
    browser = await chromium.launch({ headless: true, executablePath: chrome });
    const page = await browser.newPage();
    await page.goto(first.url);
    await page.evaluate(() => localStorage.setItem("persisted", "yes"));
    await stop(first.child);
    const oldToken = first.token, port = first.port, origin = first.origin;
    first = undefined;
    second = await launch({ frontendRoot: root, assets, port });
    assert.equal(second.origin, origin);
    assert.notEqual(second.token, oldToken);
    assert.equal((await page.request.get(`${origin}/index.html?${new URLSearchParams({ context: oldToken, parentOrigin: scope.parentOrigin })}`)).status(), 403);
    await page.goto(second.url);
    assert.equal(await page.evaluate(() => localStorage.getItem("persisted")), "yes");
    await stop(second.child);
    second = undefined;
  } finally {
    if (browser) await browser.close();
    if (first?.child.connected) await stop(first.child);
    if (second?.child.connected) await stop(second.child);
    const relative = path.relative(os.tmpdir(), root);
    if (!relative.startsWith("pi-own-origin-restart-test-") || path.isAbsolute(relative) || relative.includes(path.sep)) throw new Error("Unsafe restart test cleanup");
    await rm(root, { recursive: true, force: true });
  }
});
