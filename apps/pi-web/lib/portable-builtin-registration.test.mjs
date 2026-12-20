import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

test("single coding startup materializes its built-in before registering it and repairs an interrupted registration", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-coding-registration-"));
  const keys = ["PI_CODING_AGENT_DIR", "PI_LEARNING_HARNESS_DIR", "PI_MODE_PACK_STORE_PATH"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const previousConfig = globalThis.__piStartupConfig;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_LEARNING_HARNESS_DIR = join(root, "data");
  process.env.PI_MODE_PACK_STORE_PATH = join(root, "packs.json");
  t.after(() => {
    globalThis.__piStartupConfig = previousConfig;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep + "pi-coding-registration-"));
    rmSync(root, { recursive: true, force: true });
  });

  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  const { parseStartupConfig } = await jiti.import("./startup-config.ts");
  globalThis.__piStartupConfig = parseStartupConfig("coding");
  const { bundledCodeModePackage } = await jiti.import("./bundled-code-mode-package.ts");
  const { activePortableModePackage, installedPortableModePackageManifests, portableModePackageDirectory, readPortableModePackageManifest } = await jiti.import("./portable-mode-pack-registry.ts");
  const { assertStartupModeSelection } = await jiti.import("./startup-mode-admission.ts");
  const { ensurePortableModePackageArchive } = await jiti.import("./portable-mode-package-install.ts");
  const archive = bundledCodeModePackage();
  const hash = archive.packageContentHash;
  const registry = join(process.env.PI_CODING_AGENT_DIR, "mode-packs", "builtin-packages.json");
  const manifest = join(portableModePackageDirectory(hash), "manifest.json");

  assert.equal(activePortableModePackage(hash).packageContentHash, hash);
  assert.equal(existsSync(registry), false, "lookup alone cannot register an unmaterialized package");
  assert.doesNotThrow(() => assertStartupModeSelection({ ...archive.definition, packageContentHash: hash }));
  await ensurePortableModePackageArchive(archive);
  assert.ok(JSON.parse(readFileSync(registry, "utf8")).hashes.includes(hash));
  assert.equal(readPortableModePackageManifest(hash).packageContentHash, hash);

  unlinkSync(manifest);
  const project = join(root, "project");
  mkdirSync(project);
  const { ModePackStore } = await jiti.import("./mode-pack-store.ts");
  const coding = (await new ModePackStore().list(project)).packs.find((item) => item.definition.modePackId === "coding");
  assert.equal(coding?.selectable, true, `an incomplete built-in registration must remain selectable: ${coding?.packageError}`);
  assert.ok(installedPortableModePackageManifests().some((item) => item.packageContentHash === hash));
  const repair = activePortableModePackage(hash);
  assert.equal(repair.packageContentHash, hash);
  assert.doesNotThrow(() => assertStartupModeSelection({ ...archive.definition, packageContentHash: hash }));
  await ensurePortableModePackageArchive(repair);
  assert.equal(readPortableModePackageManifest(hash).packageContentHash, hash);

  writeFileSync(manifest, "invalid json");
  assert.throws(() => activePortableModePackage(hash), SyntaxError, "an existing corrupt manifest is reported");
});
