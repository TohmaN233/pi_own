import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { sha256Hex } from "../packages/harness-core/src/index.ts";
import { createPortableModePackage } from "../packages/mode-pack-host/src/portable-mode-package.ts";
import { parseStartupConfig } from "../apps/pi-web/lib/startup-config.ts";
import { selectedCustomRuntimeManifests, selectedRuntimeCommands } from "./prepare-selected-runtime.mjs";
import { buildStudyWorker } from "./build-study-worker.mjs";

const workerCommands = ["build-study-worker.mjs", "build-portable-registration-probe.mjs"];

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), "selected-runtime-"));
  t.after(() => { assert.ok(resolve(root).startsWith(resolve(tmpdir()))); rmSync(root, { recursive: true, force: true }); });
  return root;
}

function archive(moduleId = "custom.selected-study", harnessId = "study-research") {
  const bytes = Buffer.from("throw new Error('metadata only: never execute');\n");
  const file = { path: "harness/index.mjs", bytes: bytes.length, contentHash: `sha256:${sha256Hex(bytes)}`, base64: bytes.toString("base64") };
  return createPortableModePackage({ moduleId, definition: {
    version: 1, modePackId: `${moduleId}.study`, revision: 1, title: "Fixture", description: "fixture", category: "general", role: "general", runtimeMode: "general", provider: null, model: null, thinkingLevel: "medium", externalKnowledgePolicy: "allow", courseRequired: false, tools: [], components: [], systemPrompt: "Fixture", instructions: [],
  }, resources: [], files: [file], frontend: null, projectCapabilities: [], targetPlatform: { os: process.platform, arch: process.arch }, externalDependencies: [],
  runtimeAssets: [{ kind: "harness", id: harnessId, version: "1", entry: file.path, contentHash: file.contentHash, files: [file.path] }] });
}

function installMetadata(root, value) {
  const agentDir = join(root, "agent"), harnessDir = join(root, "harness");
  const path = join(agentDir, "mode-packs", "packages", value.packageContentHash.slice(7));
  mkdirSync(path, { recursive: true }); mkdirSync(harnessDir, { recursive: true });
  writeFileSync(join(path, "manifest.json"), JSON.stringify(value));
  writeFileSync(join(harnessDir, "mode-packs.json"), JSON.stringify({ histories: { [value.definition.modePackId]: [value.definition] } }));
  return { PI_CODING_AGENT_DIR: agentDir, PI_LEARNING_HARNESS_DIR: harnessDir };
}

test("pure preparation plan includes shared Study workers only for exact selected custom metadata", () => {
  const study = archive(), course = archive("custom.selected-course", "course-builder");
  for (const selection of [`module:${study.moduleId}`, `package:${study.packageContentHash}`]) {
    assert.deepEqual(selectedRuntimeCommands(parseStartupConfig(selection), [study, course]), workerCommands);
  }
  assert.deepEqual(selectedRuntimeCommands(parseStartupConfig(`module:${course.moduleId}`), [study, course]), ["build-portable-registration-probe.mjs"]);
  assert.deepEqual(selectedRuntimeCommands(parseStartupConfig(`package:${course.packageContentHash}`), [study, course]), ["build-portable-registration-probe.mjs"]);
  assert.deepEqual(selectedRuntimeCommands(parseStartupConfig("general,creative"), [study]), ["build-portable-registration-probe.mjs"]);
  assert.deepEqual(selectedRuntimeCommands(parseStartupConfig("coding"), [study]), ["build-portable-code-mode-archive.mjs", "build-portable-registration-probe.mjs"]);
  assert.deepEqual(selectedRuntimeCommands(parseStartupConfig("study-research")), ["build-study-worker.mjs", "build-portable-module-frontends.mjs", "build-portable-module-runtime.mjs", "build-portable-registration-probe.mjs"]);
});

test("metadata resolver honors explicit stores, checks exact package hashes and refuses missing selections", (t) => {
  const root = temporary(t), study = archive();
  const environment = installMetadata(root, study);
  for (const selection of [`module:${study.moduleId}`, `package:${study.packageContentHash}`]) {
    assert.deepEqual(selectedCustomRuntimeManifests(parseStartupConfig(selection), environment).map(value => value.packageContentHash), [study.packageContentHash]);
  }
  assert.throws(() => selectedCustomRuntimeManifests(parseStartupConfig(`package:sha256:${"a".repeat(64)}`), environment), /not installed/);
  assert.throws(() => selectedCustomRuntimeManifests(parseStartupConfig("module:custom.missing"), environment), /not installed/);
  const explicit = join(root, "explicit-store.json"); writeFileSync(explicit, JSON.stringify({ histories: {} }));
  assert.throws(() => selectedCustomRuntimeManifests(parseStartupConfig(`package:${study.packageContentHash}`), { ...environment, PI_MODE_PACK_STORE_PATH: explicit }), /not installed/);
  const manifest = join(environment.PI_CODING_AGENT_DIR, "mode-packs", "packages", study.packageContentHash.slice(7), "manifest.json");
  writeFileSync(manifest, JSON.stringify({ ...study, packageContentHash: `sha256:${"f".repeat(64)}` }));
  assert.throws(() => selectedCustomRuntimeManifests(parseStartupConfig(`package:${study.packageContentHash}`), environment), /identity/i);
});

test("Next development env loading resolves the actual .env.local store and preserves launcher overrides", (t) => {
  const root = temporary(t), study = archive();
  const environment = installMetadata(root, study);
  const app = join(root, "app"); mkdirSync(app);
  const slash = path => path.replaceAll("\\", "/");
  writeFileSync(join(app, ".env.local"), [
    `FIXTURE_STORAGE=${slash(root)}`,
    "PI_CODING_AGENT_DIR=${FIXTURE_STORAGE}/agent",
    "PI_LEARNING_HARNESS_DIR=${FIXTURE_STORAGE}/harness",
    `PI_ENABLED_MODE_MODULES=module:${study.moduleId}`,
  ].join("\n"));
  const clean = { ...process.env, NODE_ENV: "development" };
  for (const key of ["PI_CODING_AGENT_DIR", "PI_LEARNING_HARNESS_DIR", "PI_MODE_PACK_STORE_PATH", "PI_ENABLED_MODE_MODULES", "__NEXT_PROCESSED_ENV", "FIXTURE_STORAGE"]) delete clean[key];
  const source = `import { prepareSelectedRuntime } from ${JSON.stringify(new URL("./prepare-selected-runtime.mjs", import.meta.url).href)};
    const result = prepareSelectedRuntime({appDirectory:${JSON.stringify(app)},runCommand:(_node,args,options)=>{ if(options.env.PI_CODING_AGENT_DIR!==${JSON.stringify(slash(environment.PI_CODING_AGENT_DIR))}) throw new Error('wrong configured store'); return {status:0}; }});
    if(JSON.stringify(result.commands)!==${JSON.stringify(JSON.stringify(workerCommands))}) throw new Error('wrong custom plan');`;
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", source], { encoding: "utf8", windowsHide: true, env: clean });
  assert.equal(result.status, 0, result.stderr);
  const override = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
    import {prepareSelectedRuntime} from ${JSON.stringify(new URL("./prepare-selected-runtime.mjs", import.meta.url).href)};
    const result=prepareSelectedRuntime({appDirectory:${JSON.stringify(app)},runCommand:()=>({status:0})});
    if(JSON.stringify(result.commands)!=='["build-portable-registration-probe.mjs"]') throw new Error('launcher selection lost');
  `], { encoding: "utf8", windowsHide: true, env: { ...clean, PI_ENABLED_MODE_MODULES: "general", PI_CODING_AGENT_DIR: join(root, "launcher-agent") } });
  assert.equal(override.status, 0, override.stderr);
});

test("a custom-only plan prepares all shared workers into an absent runtime without builtin resources", async (t) => {
  const root = temporary(t), study = archive();
  const runtime = join(root, "fresh", "runtime");
  assert.equal(existsSync(runtime), false);
  const previous = process.env.PI_PREPARE_MODE_MODULES;
  process.env.PI_PREPARE_MODE_MODULES = `module:${study.moduleId}`;
  try {
    assert.deepEqual(selectedRuntimeCommands(parseStartupConfig(process.env.PI_PREPARE_MODE_MODULES), [study]), workerCommands);
    await buildStudyWorker(runtime);
  } finally {
    if (previous === undefined) delete process.env.PI_PREPARE_MODE_MODULES; else process.env.PI_PREPARE_MODE_MODULES = previous;
  }
  for (const [packageName, file] of [["study-agent", "study-agent-worker.mjs"], ["study-environment", "study-environment-worker.mjs"], ["study-execution-host", "study-execution-coordinator.mjs"]]) {
    assert.ok(readFileSync(join(runtime, "packages", packageName, "src", file), "utf8").length > 0);
  }
  for (const path of ["skills", "module-frontends", "module-runtime", "mode-packs"]) assert.equal(existsSync(join(runtime, path)), false, `${path} is owned by unselected builtin modules`);
});
