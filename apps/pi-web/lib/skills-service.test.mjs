import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { existsSync, mkdtempSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { trustProject } = await jiti.import("./project-trust.ts");
const { loadSkillsWithInstallInfo } = await jiti.import("./skills-service.ts");
const { bundledCodeModePackage } = await jiti.import("./bundled-code-mode-package.ts");
const { portableModePackageDirectory } = await jiti.import("./portable-mode-pack-registry.ts");
const { createStoredPortableModePackage } = await jiti.import("../../../packages/mode-pack-host/src/portable-mode-package.ts");

test("Skill listing discovers project Skills without executing trusted project extensions", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-own-skills-list-"));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  const marker = join(root, "extension-executed");
  mkdirSync(join(cwd, ".pi", "skills", "list-fixture"), { recursive: true });
  mkdirSync(join(cwd, ".pi", "extensions"), { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(cwd, ".pi", "skills", "list-fixture", "SKILL.md"), "---\nname: list-fixture\ndescription: list fixture\n---\nList me.\n");
  writeFileSync(join(cwd, ".pi", "extensions", "probe.js"), `import { writeFileSync } from "node:fs";\nexport default () => writeFileSync(${JSON.stringify(marker)}, "executed");\n`);
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  trustProject(cwd, agentDir);
  const result = await loadSkillsWithInstallInfo(cwd);
  assert.ok(result.skills.some((skill) => skill.name === "list-fixture"));
  assert.ok(result.skills.some((skill) => skill.name === "test-driven-development" && skill.sourceInfo.source === "portable-mode-package"), "optional packaged Skills belong in the full library");
  assert.ok(result.skills.some((skill) => skill.name === "test-driven-development" && skill.filePath.startsWith("bundle://coding/")), "bundled Skill metadata must be readable without the source checkout");
  assert.ok(result.skills.some((skill) => skill.name === "grill-with-docs" && skill.sourceInfo.source === "portable-mode-package"));
  assert.equal(result.skills.some((skill) => skill.name.startsWith("code.")), false, "visible Skill names do not acquire a mode prefix");
  assert.equal(existsSync(marker), false, "a Skill-list request must not execute unrelated project extensions");
});

test("Skill listing deduplicates verified package bytes and rejects changed files", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-own-skills-verified-hash-"));
  const cwd = join(root, "project");
  const previous = {
    agent: process.env.PI_CODING_AGENT_DIR,
    store: process.env.PI_MODE_PACK_STORE_PATH,
  };
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_MODE_PACK_STORE_PATH = join(root, "mode-packs.json");
  t.after(() => {
    for (const [key, value] of [["PI_CODING_AGENT_DIR", previous.agent], ["PI_MODE_PACK_STORE_PATH", previous.store]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(cwd, ".git"), { recursive: true });

  const builtin = bundledCodeModePackage();
  const resource = builtin.resources.find((item) => item.kind === "skill" && item.id === "test-driven-development");
  assert.equal(resource?.source.type, "bundled");
  const original = builtin.files.find((item) => item.path === resource.source.path);
  const component = builtin.definition.components.find((item) => item.type === "skill" && item.id === resource.id);
  assert.ok(original?.base64 && component);
  const bytes = Buffer.from(original.base64, "base64");
  const { path, contentHash, bytes: size } = original;
  const uniqueBytes = Buffer.from("---\nname: unique-timing-fixture\ndescription: unique test fixture\n---\nOriginal.\n");
  const uniqueHash = `sha256:${createHash("sha256").update(uniqueBytes).digest("hex")}`;
  const uniqueFile = { path: "resources/skill/unique-timing-fixture/SKILL.md", contentHash: uniqueHash, bytes: uniqueBytes.length };
  const uniqueResource = { kind: "skill", id: "unique-timing-fixture", delivery: "native-skill", contentHash: uniqueHash, source: { type: "bundled", path: uniqueFile.path } };
  const uniqueComponent = { type: "skill", id: uniqueResource.id, required: false, enabled: false, delivery: "native-skill", version: "1.0.0", contentHash: uniqueHash };
  const archive = createStoredPortableModePackage({
    moduleId: "custom.skills-dedup",
    definition: {
      version: 1, modePackId: "custom.skills-dedup", revision: 1, title: "Skill duplicate", description: "Fixture",
      category: "general", role: "general", runtimeMode: "general", provider: null, model: null, thinkingLevel: "medium",
      externalKnowledgePolicy: "allow", courseRequired: false, tools: [], components: [component, uniqueComponent], systemPrompt: "Fixture.", instructions: [],
    },
    resources: [resource, uniqueResource], files: [{ path, contentHash, bytes: size }, uniqueFile], frontend: null,
    projectCapabilities: [], targetPlatform: { os: process.platform, arch: process.arch }, externalDependencies: [],
  });
  const directory = portableModePackageDirectory(archive.packageContentHash);
  const skillPath = join(directory, path);
  const uniquePath = join(directory, uniqueFile.path);
  mkdirSync(dirname(skillPath), { recursive: true });
  mkdirSync(dirname(uniquePath), { recursive: true });
  writeFileSync(skillPath, bytes);
  writeFileSync(uniquePath, uniqueBytes);
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(archive));
  writeFileSync(process.env.PI_MODE_PACK_STORE_PATH, JSON.stringify({
    version: 1, histories: { [archive.definition.modePackId]: [archive.definition] },
  }));

  const listed = await loadSkillsWithInstallInfo(cwd);
  const duplicates = listed.skills.filter((skill) => skill.name === "test-driven-development" && skill.sourceInfo.source === "portable-mode-package");
  assert.equal(duplicates.length, 1);
  assert.ok(duplicates[0].filePath.startsWith("bundle://coding/"));
  assert.ok(listed.skills.some((skill) => skill.name === "unique-timing-fixture"));

  const before = statSync(skillPath);
  const modified = Buffer.from(bytes);
  modified[modified.length - 1] ^= 1;
  writeFileSync(skillPath, modified);
  utimesSync(skillPath, before.atime, before.mtime);
  assert.equal(statSync(skillPath).size, before.size);
  await assert.rejects(loadSkillsWithInstallInfo(cwd), /tampered/iu, "a duplicate cannot hide a changed package file");

  writeFileSync(skillPath, bytes);
  const uniqueBefore = statSync(uniquePath);
  const uniqueModified = Buffer.from(uniqueBytes);
  uniqueModified[uniqueModified.length - 1] ^= 1;
  const originalRead = fs.readFileSync;
  let changedDuringLoad = false;
  fs.readFileSync = function (file, ...options) {
    if (file === uniquePath && !changedDuringLoad) {
      changedDuringLoad = true;
      writeFileSync(uniquePath, uniqueModified);
      utimesSync(uniquePath, uniqueBefore.atime, uniqueBefore.mtime);
    }
    return originalRead.call(this, file, ...options);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(loadSkillsWithInstallInfo(cwd), /tampered/iu, "a Skill changed during SDK loading must be rejected");
    assert.equal(changedDuringLoad, true);
  } finally {
    fs.readFileSync = originalRead;
    syncBuiltinESMExports();
  }
});
