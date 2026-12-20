import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";
import { Script } from "node:vm";
import ts from "typescript";

const source = await readFile(new URL("./SkillsConfig.tsx", import.meta.url), "utf8");
const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { itemsToSwitch } = await jiti.import("./settings-ui-helpers.ts");
// Execute the real pure helpers without loading the browser-only Mode Pack CSS.
const helpers = ["skillsToSwitch", "applySkillToggleResults"].map((name) =>
  source.match(new RegExp(`export function ${name}[\\s\\S]*?\\n\\}\\n`))?.[0] ?? "",
).join("\n");
assert.ok(helpers.includes("skillsToSwitch") && helpers.includes("applySkillToggleResults"));
const context = { exports: {}, itemsToSwitch };
new Script(ts.transpileModule(helpers, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText).runInNewContext(context);
const { applySkillToggleResults, skillsToSwitch } = context.exports;

const skills = [
  { name: "a", filePath: "/skills/a/SKILL.md", disableModelInvocation: false },
  { name: "b", filePath: "/skills/b/SKILL.md", disableModelInvocation: true },
  { name: "c", filePath: "/skills/c/SKILL.md", disableModelInvocation: true },
];

test("a group switch only targets the skills that would change", () => {
  assert.deepEqual(Array.from(skillsToSwitch(skills, true)).map((skill) => skill.name), ["b", "c"]);
  assert.deepEqual(Array.from(skillsToSwitch(skills, false)).map((skill) => skill.name), ["a"]);
  const allVisible = skills.map((skill) => ({ ...skill, disableModelInvocation: false }));
  assert.equal(skillsToSwitch(allVisible, true).length, 0);
});

test("a bulk result switches the skills that succeeded and keeps the failures as they were", () => {
  const next = applySkillToggleResults(skills, [
    { filePath: "/skills/b/SKILL.md" },
    { filePath: "/skills/c/SKILL.md", error: "Access denied" },
  ], false);

  assert.deepEqual(Array.from(next).map((skill) => [skill.name, skill.disableModelInvocation]), [
    ["a", false],
    ["b", false],
    ["c", true],
  ]);
  assert.equal(next[0], skills[0], "untouched skills keep their identity");
});
