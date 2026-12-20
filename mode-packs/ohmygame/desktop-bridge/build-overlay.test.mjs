import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { adaptOhMyGameRuntimeSources, OHMYGAME_DAEMON_SOURCE_FILES } from "../../../scripts/stage-ohmygame-runtime.mjs";
import { adaptOhMyGameDesktopApp } from "./build-overlay.mjs";

test("desktop overlay requires the exact original playtest integration point", () => {
  assert.throws(() => adaptOhMyGameDesktopApp("unexpected upstream code"), /playtest implementation changed/u);
});

test("desktop overlay composes with all pinned runtime overlays", { skip: !process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT }, async () => {
  const root = path.join(process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT, "dist/daemon");
  const entries = await Promise.all(Object.entries(OHMYGAME_DAEMON_SOURCE_FILES).map(async ([key, name]) => [key, await readFile(path.join(root, name), "utf8")]));
  const adapted = adaptOhMyGameRuntimeSources(Object.fromEntries(entries)).app;
  assert.equal(adapted.split("options.createOwnedPlaytestDriver(project.id, key)").length, 2);
  assert.match(adapted, /const runtime = plugin \?\?/u);
  assert.throws(() => adaptOhMyGameDesktopApp(adapted), /playtest implementation changed/u);
});
