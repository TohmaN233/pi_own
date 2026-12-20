import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

test("fresh process Harness construction keeps Course and Study services lazy for every startup combination", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-startup-domains-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const modules of ["general,coding", "course-builder", "study-research", "all"]) {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
      import { LearningHarness } from ${JSON.stringify(new URL("../../../packages/learning-harness/src/index.ts", import.meta.url).href)};
      const before = process.memoryUsage(); const started = performance.now();
      const harness = new LearningHarness({ deferLegacyState: true, databasePath: ${JSON.stringify(join(directory, modules.replaceAll(",", "-") + ".sqlite"))} });
      if (harness.initializedServices.length) throw new Error("Domain constructor ran before use");
      console.log(JSON.stringify({ modules: process.env.PI_ENABLED_MODE_MODULES, services: harness.initializedServices, durationMs: performance.now() - started, before, after: process.memoryUsage() }));
      if (process.env.PI_ENABLED_MODE_MODULES === "course-builder") {
        const first = harness.courseBuilder;
        if (harness.courseBuilder !== first || harness.initializedServices.join(",") !== "course-builder") throw new Error("Course construction leaked another service");
      }
      if (process.env.PI_ENABLED_MODE_MODULES === "study-research") {
        const first = harness.studyResearch;
        if (harness.studyResearch !== first || harness.initializedServices.join(",") !== "study-research") throw new Error("Study construction leaked another service");
        if (harness.studyExecution.activeEnvironmentExecutionCount() !== 0) throw new Error("Fresh queue is not empty");
        if (harness.initializedServices.join(",") !== "study-research,study-execution") throw new Error("Queue construction leaked another service");
      }
      harness.close();
    `], { encoding: "utf8", env: { ...process.env, PI_ENABLED_MODE_MODULES: modules } });
    assert.equal(result.status, 0, result.stderr);
    t.diagnostic(result.stdout.trim());
  }
});
