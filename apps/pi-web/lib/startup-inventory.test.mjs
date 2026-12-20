import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

test("General+Coding catalogs do not read education resources or construct education services", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-startup-inventory-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const skills = join(root, "skills"), personal = join(skills, "personal-skill-builder");
  mkdirSync(personal, { recursive: true });
  writeFileSync(join(personal, "SKILL.md"), "---\nname: personal-skill-builder\ndescription: Test general resource.\n---\nGeneral resource fixture.\n");
  for (const name of ["pi-caw", "revision-discipline"]) {
    const directory = join(skills, name); mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "SKILL.md"), `---\nname: ${name}\ndescription: Shared fixture.\n---\nGeneral resource fixture.\n`);
  }
  // Every education Skill is intentionally absent: an eager read must fail.
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
    import { createJiti } from "jiti";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const originalRead = fs.readFileSync;
    fs.readFileSync = function(path, ...args) {
      if (String(path).endsWith("coding.archive.json")) throw new Error("Disabled/unselected Code payload was read");
      return originalRead.call(this, path, ...args);
    };
    syncBuiltinESMExports();
    const jiti = createJiti(${JSON.stringify(import.meta.url)}, { tsconfigPaths: true });
    const before = process.memoryUsage(), started = performance.now();
    const { inspectModePackInventory } = await jiti.import(${JSON.stringify(new URL("./mode-pack-inventory.ts", import.meta.url).href)});
    const inventory = await inspectModePackInventory(${JSON.stringify(root)});
    const forbidden = inventory.resources.filter(item => item.id.startsWith("education.") || item.id.startsWith("study.") || ["course-builder", "study-research", "study-assignment", "study-manuscript", "research-execution"].includes(item.id));
    if (forbidden.length) throw new Error("Disabled domain resources read: " + JSON.stringify(forbidden));
    if (globalThis.__piLearningHarness) throw new Error("Catalog initialized Harness");
    console.log(JSON.stringify({ modules: process.env.PI_ENABLED_MODE_MODULES, educationResources: forbidden.length, resourceCount: inventory.resources.length, durationMs: performance.now() - started, before, after: process.memoryUsage() }));
  `], { encoding: "utf8", env: { ...process.env, PI_ENABLED_MODE_MODULES: "general,coding", PI_SKILLS_DIR: skills, PI_CODING_AGENT_DIR: join(root, "agent"), PI_MODE_PACK_STORE_PATH: join(root, "packs.json"), PI_LEARNING_HARNESS_DIR: join(root, "data") } });
  assert.equal(result.status, 0, result.stderr);
  t.diagnostic(result.stdout.trim());
});


test("disabled Coding metadata can be listed without its generated payload", () => {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { createJiti } from "jiti";
    const originalRead = fs.readFileSync;
    fs.readFileSync = function(path, ...args) {
      if (String(path).endsWith("coding.archive.json")) throw new Error("Disabled Code payload read");
      return originalRead.call(this, path, ...args);
    };
    syncBuiltinESMExports();
    const jiti = createJiti(${JSON.stringify(import.meta.url)}, { tsconfigPaths: true });
    const { ModePackStore } = await jiti.import(${JSON.stringify(new URL("./mode-pack-store.ts", import.meta.url).href)});
    const result = await new ModePackStore().list(process.cwd());
    const code = result.packs.find(item => item.definition.modePackId === "coding");
    if (!code || code.selectable || code.packageError !== "MODE_DISABLED_AT_STARTUP") throw new Error("Disabled Code metadata is missing");
  `], { encoding: "utf8", env: { ...process.env, PI_ENABLED_MODE_MODULES: "general" } });
  assert.equal(result.status, 0, result.stderr);
});
