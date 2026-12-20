import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

test("production desktop sidecars copy and load without launching Electron", async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "pi-own-desktop-stage-test-"));
  t.after(async () => {
    const name = path.relative(os.tmpdir(), folder);
    if (!name.startsWith("pi-own-desktop-stage-test-") || path.isAbsolute(name) || name.includes(path.sep)) throw new Error("Unsafe staging test cleanup");
    await rm(folder, { recursive: true, force: true });
  });
  const source = fileURLToPath(new URL(".", import.meta.url));
  for (const name of ["playtest-owner.mjs", "electron-helper-client.mjs", "electron-helper-core.mjs", "electron-helper-entry.mjs"]) {
    await cp(path.join(source, name), path.join(folder, name));
  }
  const owner = await import(pathToFileURL(path.join(folder, "playtest-owner.mjs")).href);
  const client = await import(pathToFileURL(path.join(folder, "electron-helper-client.mjs")).href);
  const core = await import(pathToFileURL(path.join(folder, "electron-helper-core.mjs")).href);
  assert.equal(typeof owner.createOwnedPlaytestService, "function");
  assert.equal(typeof client.launchElectronPlaytestHelper, "function");
  assert.equal(typeof core.createPlaytestHelperEndpoint, "function");
  const syntax = spawnSync(process.execPath, ["--check", path.join(folder, "electron-helper-entry.mjs")], { encoding: "utf8", windowsHide: true });
  assert.equal(syntax.status, 0, syntax.stderr);
});

test("the pinned built source supplies the Electron driver and recording assets", { skip: !process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT }, async () => {
  const root = process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT;
  for (const name of ["package.json", "dist/desktop/playtest-driver.js", "dist/desktop/game-recorder.js", "dist/desktop/game-recorder-preload.cjs", "node_modules/electron/dist/electron.exe"]) {
    assert.equal((await stat(path.join(root, name))).isFile(), true, name);
  }
  const renderer = path.resolve(root, "../../module-frontends/ohmygame");
  assert.equal((await stat(path.join(renderer, "game-recorder.html"))).isFile(), true);
});
