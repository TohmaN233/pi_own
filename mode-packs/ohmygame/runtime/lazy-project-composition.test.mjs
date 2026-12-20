import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { OHMYGAME_DAEMON_SOURCE_FILES, adaptOhMyGameRuntimeSources } from "../../../scripts/stage-ohmygame-runtime.mjs";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const daemon = path.join(repo, "apps/pi-web/runtime/ohmygame-source/f353687d74adb31044cbeaae5d7a16615be24253/dist/daemon");

test("lazy project overlays compose cleanly inside the complete staging adapter pipeline", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-own-lazy-compose-"));
  t.after(async () => {
    const local = path.relative(os.tmpdir(), root);
    assert.ok(local && !path.isAbsolute(local) && !local.startsWith(".."));
    await rm(root, { recursive: true, force: true });
  });
  const inputs = Object.fromEntries(await Promise.all(Object.entries(OHMYGAME_DAEMON_SOURCE_FILES).map(async ([key, name]) => [key, await readFile(path.join(daemon, name), "utf8")])));
  const adapted = adaptOhMyGameRuntimeSources(inputs);
  for (const [name, contents] of Object.entries(adapted)) {
    const output = path.join(root, `${name}.mjs`);
    await writeFile(output, contents);
    execFileSync(process.execPath, ["--check", output], { windowsHide: true });
  }
  assert.match(adapted.app, /__PI_OWN_OHMYGAME_LIFECYCLE__/u);
  assert.match(adapted.app, /HostScheduledMessages/u);
  assert.match(adapted.app, /__PI_OWN_OHMYGAME_MAINTENANCE__/u);
  assert.match(adapted.app, /lazyProjectAuthority/u);
  assert.match(adapted.projects, /lazyProjectAuthority/u);
  assert.match(adapted.pluginSetup, /adoptHostPluginProject/u);
  assert.match(adapted.pluginSetup, /lazyProjectAuthority/u);
  assert.match(adapted.externalMcp, /lazyProjectAuthority/u);
  assert.match(adapted.assetLibrary, /lazyProjectAuthority/u);
});
