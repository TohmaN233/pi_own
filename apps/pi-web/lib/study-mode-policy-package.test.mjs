import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

test("classification reads verified metadata without running code, while execution rejects modified payloads", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-own-study-classification-"));
  const previous = { agent: process.env.PI_CODING_AGENT_DIR, store: process.env.PI_MODE_PACK_STORE_PATH };
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_MODE_PACK_STORE_PATH = join(root, "store.json");
  t.after(() => {
    for (const [key, value] of [["PI_CODING_AGENT_DIR", previous.agent], ["PI_MODE_PACK_STORE_PATH", previous.store]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    delete globalThis.__studyPolicyPackageExecuted;
    const local = relative(resolve(tmpdir()), resolve(root));
    assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
    rmSync(root, { recursive: true, force: true });
  });
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  const { createStoredPortableModePackage } = await jiti.import("../../../packages/mode-pack-host/src/portable-mode-package.ts");
  const registry = await jiti.import("./portable-mode-pack-registry.ts");
  const { studyModePhaseForSnapshot } = await jiti.import("./study-mode-policy.ts");
  const content = "globalThis.__studyPolicyPackageExecuted = 1; export const routes = {}; export const extensions = {};\n";
  const record = { path: "image/entry.mjs", bytes: Buffer.byteLength(content), contentHash: `sha256:${createHash("sha256").update(content).digest("hex")}` };
  const manifest = JSON.stringify({ format: "pi-own-portable-runtime/v1", moduleId: "study-research", entry: "entry.mjs",
    routes: [], extensionEntries: {}, hostCapabilities: [], platformImports: [], files: [{ ...record, path: "entry.mjs" }] });
  const manifestRecord = { path: "image/runtime-manifest.json", bytes: Buffer.byteLength(manifest), contentHash: `sha256:${createHash("sha256").update(manifest).digest("hex")}` };
  const archive = createStoredPortableModePackage({
    moduleId: "custom.classified", definition: {
      version: 1, modePackId: "custom.classified.study", revision: 1, title: "Classification fixture", description: "Isolated metadata classification",
      category: "creative", role: "general", runtimeMode: "general", provider: null, model: null, thinkingLevel: "medium",
      externalKnowledgePolicy: "allow", courseRequired: false, tools: [], components: [], systemPrompt: "Fixture.", instructions: [],
    }, resources: [], files: [record, manifestRecord], frontend: { entry: record.path, assets: [record] },
    projectCapabilities: [], targetPlatform: { os: process.platform, arch: process.arch }, externalDependencies: [],
    runtimeAssets: ["harness", "route-validation"].map((kind) => ({ kind, id: "study-research", version: "1.0.0", entry: record.path,
      contentHash: record.contentHash, files: [record.path, manifestRecord.path] })),
  });
  const directory = registry.portableModePackageDirectory(archive.packageContentHash);
  mkdirSync(join(directory, "image"), { recursive: true });
  writeFileSync(join(directory, record.path), content);
  writeFileSync(join(directory, manifestRecord.path), manifest);
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(archive));
  writeFileSync(process.env.PI_MODE_PACK_STORE_PATH, JSON.stringify({ version: 1, histories: { [archive.definition.modePackId]: [archive.definition] } }));
  const snapshot = { profileId: archive.definition.modePackId, packageContentHash: archive.packageContentHash };
  assert.equal(studyModePhaseForSnapshot(snapshot), "study");
  assert.equal(globalThis.__studyPolicyPackageExecuted, undefined);
  const stored = registry.readPortableModePackage(archive.packageContentHash);
  const entry = join(directory, record.path);
  const before = statSync(entry);
  writeFileSync(entry, content.replace("= 1;", "= 2;"));
  utimesSync(entry, before.atime, before.mtime);
  assert.equal(statSync(entry).size, before.size);
  assert.equal(studyModePhaseForSnapshot(snapshot), "study", "metadata classification avoids another full payload scan");
  assert.equal(globalThis.__studyPolicyPackageExecuted, undefined);
  assert.throws(() => registry.readPortableModePackage(archive.packageContentHash), /tampered/u);
  const { inspectModePackInventory } = await jiti.import("./mode-pack-inventory.ts");
  await assert.doesNotReject(inspectModePackInventory(root, { packageContentHash: archive.packageContentHash }), "an unused runtime file is deferred until actual execution");
  const { loadPortableModeRuntime } = await jiti.import("./portable-mode-runtime-loader.ts");
  await assert.rejects(loadPortableModeRuntime(stored), /tampered/u);
  assert.equal(globalThis.__studyPolicyPackageExecuted, undefined, "modified runtime code and its exported tools were never executed");
  writeFileSync(entry, content);
  await loadPortableModeRuntime(stored);
  assert.equal(globalThis.__studyPolicyPackageExecuted, 1, "a repaired, fully verified runtime can load normally");
});
