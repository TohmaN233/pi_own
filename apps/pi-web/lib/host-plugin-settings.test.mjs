import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false });
const { HOST_PLUGIN_VERSIONS, assertHostPluginInstalled, inspectHostPluginInstallation, resolveHostPluginVersion, hostPluginInstallSource } = await jiti.import("./host-plugin-settings.ts");
const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));

test("Host plugin compatibility pins match the application dependency lock", () => {
  for (const [id, version] of Object.entries(HOST_PLUGIN_VERSIONS)) {
    assert.equal(version, lock.packages[`node_modules/${id}`]?.version, `Host pin drifted from the shipped dependency: ${id}`);
  }
});

test("the installed pinned CAW passes the real Host extension admission check", () => {
  assert.doesNotThrow(() => assertHostPluginInstalled("pi-caw"));
});

test("an updated declared plugin version wins over stale Host defaults and stale lock entries", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-host-plugin-version-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const manifestPath = join(directory, "package.json");
  const lockPath = join(directory, "package-lock.json");
  mkdirSync(join(directory, "node_modules", "pi-subagents"), { recursive: true });
  writeFileSync(manifestPath, JSON.stringify({ dependencies: { "pi-subagents": "0.88.1" } }));
  writeFileSync(lockPath, JSON.stringify({ packages: { "": { dependencies: { "pi-subagents": "0.88.1" } }, "node_modules/pi-subagents": { version: "0.88.1" } } }));
  assert.equal(resolveHostPluginVersion("pi-subagents", directory), "0.88.1");
  writeFileSync(manifestPath, JSON.stringify({ dependencies: { "pi-subagents": "0.99.0" } }));
  assert.equal(resolveHostPluginVersion("pi-subagents", directory), "0.99.0");
  assert.equal(hostPluginInstallSource("pi-subagents", directory), "pi-subagents@0.99.0");
  writeFileSync(manifestPath, JSON.stringify({ dependencies: { "pi-subagents": "^0.99.0" } }));
  writeFileSync(lockPath, JSON.stringify({ packages: { "": { dependencies: { "pi-subagents": "^0.99.0" } }, "node_modules/pi-subagents": { version: "0.99.0" } } }));
  writeFileSync(join(directory, "node_modules", "pi-subagents", "package.json"), JSON.stringify({ name: "pi-subagents", version: "0.99.2" }));
  assert.equal(resolveHostPluginVersion("pi-subagents", directory), "0.99.2");
});

test("private CAW installs retain the archive named by the dependency", () => {
  assert.equal(hostPluginInstallSource("pi-caw"), lock.packages[""].dependencies["pi-caw"]);
});

test("a newer installed plugin is admitted even before an older manifest is updated", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-host-plugin-upgrade-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const pluginDir = join(directory, "node_modules", "pi-subagents");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(directory, "package.json"), JSON.stringify({ dependencies: { "pi-subagents": "0.74.0" } }));
  const metadata = { name: "pi-subagents", version: "0.88.1" };
  writeFileSync(join(pluginDir, "package.json"), JSON.stringify(metadata));
  assert.equal(inspectHostPluginInstallation("pi-subagents", metadata, directory).installed, true);
  assert.doesNotThrow(() => assertHostPluginInstalled("pi-subagents", directory));
  const tooOld = { ...metadata, version: "0.70.0" };
  writeFileSync(join(pluginDir, "package.json"), JSON.stringify(tooOld));
  assert.equal(inspectHostPluginInstallation("pi-subagents", tooOld, directory).installed, false);
  assert.throws(() => assertHostPluginInstalled("pi-subagents", directory), /Unsupported Host plugin/);
  assert.equal(inspectHostPluginInstallation("pi-subagents", { name: "wrong", version: "9.0.0" }, directory).installed, false);
});
