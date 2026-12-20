import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const registry = await jiti.import("./portable-mode-pack-registry.ts");
const { storedPackage } = await jiti.import("../../../packages/mode-pack-host/test/portable-mode-package-fixture.mjs");
const { createStoredPortableModePackage } = await jiti.import("../../../packages/mode-pack-host/src/portable-mode-package.ts");

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-own-portable-registry-"));
  const previous = { agent: process.env.PI_CODING_AGENT_DIR, store: process.env.PI_MODE_PACK_STORE_PATH };
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_MODE_PACK_STORE_PATH = join(root, "store.json");
  t.after(() => {
    for (const [key, value] of [["PI_CODING_AGENT_DIR", previous.agent], ["PI_MODE_PACK_STORE_PATH", previous.store]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    const local = relative(resolve(tmpdir()), resolve(root));
    assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test("only the current immutable large stored manifest identity permits serialization reuse", (t) => {
  fixture(t);
  const candidate = storedPackage(1400, 180);
  const json = `${JSON.stringify(candidate)}\n`;
  assert.ok(Buffer.byteLength(json) > 1024 * 1024);
  const directory = registry.portableModePackageDirectory(candidate.packageContentHash);
  mkdirSync(directory, { recursive: true });
  const manifest = join(directory, "manifest.json");
  writeFileSync(manifest, json);
  writeFileSync(process.env.PI_MODE_PACK_STORE_PATH, JSON.stringify({ histories: { "custom.memory": [{ packageContentHash: candidate.packageContentHash }] } }));
  const archive = registry.readPortableModePackageManifest(candidate.packageContentHash);
  assert.ok(Object.isFrozen(archive));
  assert.equal(registry.isCurrentStoredPortableManifest(archive), true);
  assert.equal(registry.isCurrentStoredPortableManifest(candidate), false);
  assert.equal(registry.isCurrentStoredPortableManifest(structuredClone(archive)), false);
  const before = statSync(manifest);
  writeFileSync(manifest, `${json.slice(0, -1)} `);
  utimesSync(manifest, before.atime, before.mtime);
  assert.equal(statSync(manifest).size, before.size);
  assert.equal(registry.isCurrentStoredPortableManifest(archive), false, "same-size rewrite with restored mtime invalidates object identity");
  const current = registry.readPortableModePackageManifest(candidate.packageContentHash);
  assert.notStrictEqual(current, archive);
  assert.equal(registry.isCurrentStoredPortableManifest(current), true);
  writeFileSync(manifest, `!${json.slice(1)}`);
  assert.throws(() => registry.isCurrentStoredPortableManifest(current));
  writeFileSync(manifest, json);
  const restored = registry.readPortableModePackageManifest(candidate.packageContentHash);
  unlinkSync(manifest);
  assert.throws(() => registry.isCurrentStoredPortableManifest(restored), /ENOENT/u);
});

test("small stored manifests reuse exact identity while import candidates remain untrusted", async (t) => {
  fixture(t);
  const candidate = storedPackage();
  const directory = registry.portableModePackageDirectory(candidate.packageContentHash);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(candidate));
  writeFileSync(process.env.PI_MODE_PACK_STORE_PATH, JSON.stringify({ histories: { "custom.memory": [{ packageContentHash: candidate.packageContentHash }] } }));
  const stored = registry.readPortableModePackageManifest(candidate.packageContentHash);
  assert.equal(registry.isCurrentStoredPortableManifest(stored), true);
  assert.ok(Object.isFrozen(stored));
  assert.strictEqual(registry.readPortableModePackageManifest(candidate.packageContentHash), stored);
  await registry.withPortableModePackageCandidate(candidate, async () => {
    assert.strictEqual(registry.readPortableModePackageManifest(candidate.packageContentHash), candidate);
    assert.equal(registry.isCurrentStoredPortableManifest(candidate), false);
  });
});

test("warm per-file validation rejects same-size edits with restored mtime", (t) => {
  const root = fixture(t);
  const path = join(root, "asset.mjs");
  const content = "export default 1;\n";
  const hash = `sha256:${createHash("sha256").update(content).digest("hex")}`;
  writeFileSync(path, content);
  registry.verifyStoredPortableFile(path, Buffer.byteLength(content), hash);
  registry.verifyStoredPortableFile(path, Buffer.byteLength(content), hash);
  const before = statSync(path);
  writeFileSync(path, "export default 2;\n");
  utimesSync(path, before.atime, before.mtime);
  assert.equal(statSync(path).size, before.size);
  assert.throws(() => registry.verifyStoredPortableFile(path, Buffer.byteLength(content), hash), /tampered/u);
  writeFileSync(path, content);
  registry.verifyStoredPortableFile(path, Buffer.byteLength(content), hash);
  assert.equal(readFileSync(path, "utf8"), content);
});

test("shared arbitration is metadata-only and a selected extension verifies only its declared entry", (t) => {
  fixture(t);
  const base = storedPackage();
  const source = "export default 1;";
  const entry = { path: "plugins/entry.mjs", bytes: Buffer.byteLength(source), contentHash: `sha256:${createHash("sha256").update(source).digest("hex")}` };
  const unused = { path: "assets/unused.bin", bytes: 1, contentHash: `sha256:${"f".repeat(64)}` };
  const archive = createStoredPortableModePackage({
    moduleId: "custom.shared", definition: { ...base.definition, modePackId: "custom.shared", components: [
      { type: "plugin", id: "fixture.shared", version: "1.0.0", contentHash: entry.contentHash, required: false, enabled: true },
    ] },
    files: [entry, unused], resources: [{ kind: "extension", id: "fixture.shared", delivery: "system-instruction", contentHash: entry.contentHash, source: { type: "bundled", path: entry.path } }],
    sharedResources: [{ logicalId: "fixture.shared", kind: "extension", id: "fixture.shared", files: [entry.path], compatibleVersions: [] }],
    frontend: { entry: entry.path, assets: [entry] }, projectCapabilities: [], targetPlatform: base.targetPlatform, externalDependencies: [],
  });
  const directory = registry.portableModePackageDirectory(archive.packageContentHash);
  mkdirSync(join(directory, "plugins"), { recursive: true });
  writeFileSync(join(directory, entry.path), source);
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(archive));
  writeFileSync(process.env.PI_MODE_PACK_STORE_PATH, JSON.stringify({ histories: { "custom.shared": [{ packageContentHash: archive.packageContentHash }] } }));
  const metadata = registry.readPortableModePackageManifest(archive.packageContentHash);
  assert.strictEqual(registry.readLatestPortableModePackages([], ["fixture.shared"])[0], metadata);
  assert.strictEqual(registry.readHistoricalSharedProvider("fixture.shared", "1.0.0", entry.contentHash), metadata);
  assert.strictEqual(registry.readLatestPortableModePackageManifests()[0], metadata);
  assert.equal(registry.registeredPortableExtensionAtPath(join(directory, entry.path)).resourceId, "fixture.shared");
  assert.throws(() => registry.readPortableModePackage(archive.packageContentHash), /ENOENT/u, "explicit full validation still detects the missing unused file");
  writeFileSync(join(directory, entry.path), "export default 2;");
  assert.throws(() => registry.registeredPortableExtensionAtPath(join(directory, entry.path)), /tampered/u);
});
