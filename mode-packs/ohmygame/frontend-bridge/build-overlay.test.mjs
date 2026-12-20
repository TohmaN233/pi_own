import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { adaptOhMyGameEntry } from "../../../scripts/build-ohmygame-frontend.mjs";
import { adaptIsolatedGameFrontendHtml, adaptIsolatedPreviewSources, adaptIsolatedWebGamePlayer } from "./build-overlay.mjs";

test("rejects changed upstream entry and preview code", () => {
  assert.throws(() => adaptIsolatedGameFrontendHtml("changed"), /bootstrap/u);
  assert.throws(() => adaptIsolatedWebGamePlayer("changed"), /validation/u);
  assert.throws(() => adaptIsolatedPreviewSources({ previewProxy: "changed", electronPlaytest: "changed" }), /proxy bind/u);
});

test("the pinned preview proxy really binds its isolated loopback host", { skip: !process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT }, async (t) => {
  const source = process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT;
  const [proxy, desktop, player, sourceHtml, builtHtml] = await Promise.all([
    readFile(path.join(source, "dist/daemon/preview-proxy.js"), "utf8"),
    readFile(path.join(source, "dist/desktop/playtest-driver.js"), "utf8"),
    readFile(path.join(source, "src/shared/web-game-player.ts"), "utf8"),
    readFile(path.join(source, "index.html"), "utf8"),
    readFile(path.resolve(source, "../../module-frontends/ohmygame/index.html"), "utf8"),
  ]);
  const adapted = adaptIsolatedPreviewSources({ previewProxy: proxy, electronPlaytest: desktop });
  assert.match(adapted.electronPlaytest, /url\.hostname === "127\.0\.0\.3"/u);
  assert.match(adaptIsolatedWebGamePlayer(player), /"127\.0\.0\.3"/u);
  const upstreamEntry = '<script type="module" src="/src/renderer/main.tsx"></script>';
  assert.equal(sourceHtml.split(upstreamEntry).length, 2, "pinned upstream renderer entry changed");
  const simulatedBuild = sourceHtml.replace(upstreamEntry, '<script type="module" crossorigin src="./assets/main-fixture.js"></script>');
  const adaptedHtml = adaptIsolatedGameFrontendHtml(adaptOhMyGameEntry(simulatedBuild));
  assert.match(adaptedHtml, /pi-own-game-isolation\.js/u);
  assert.match(builtHtml, /pi-own-game-isolation\.js/u);
  assert.match(builtHtml, /frame-src 'self' http:\/\/127\.0\.0\.1:\* http:\/\/127\.0\.0\.3:\*/u);
  assert.doesNotMatch(builtHtml, /src="\.\/assets\/pi-own-bridge\.js"/u);
  const folder = await mkdtemp(path.join(os.tmpdir(), "pi-own-preview-proxy-test-"));
  t.after(async () => {
    const name = path.relative(os.tmpdir(), folder);
    if (!name.startsWith("pi-own-preview-proxy-test-") || path.isAbsolute(name) || name.includes(path.sep)) throw new Error("Unsafe preview test cleanup");
    await rm(folder, { recursive: true, force: true });
  });
  const adjusted = adapted.previewProxy.replaceAll('from "../shared/', `from "${pathToFileURL(path.join(source, "dist/shared/")).href}/`);
  const moduleFile = path.join(folder, "proxy.mjs");
  await writeFile(moduleFile, adjusted);
  const module = await import(pathToFileURL(moduleFile).href);
  const target = createServer((_request, response) => response.writeHead(200, { "content-type": "text/plain" }).end("game"));
  await new Promise((resolve) => target.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => target.close(resolve)));
  const runtime = await module.createPreviewProxy(`http://127.0.0.1:${target.address().port}`, () => {});
  t.after(() => runtime.close());
  assert.equal(new URL(runtime.url).hostname, "127.0.0.3");
  assert.equal(await fetch(runtime.url).then((response) => response.text()), "game");
});
