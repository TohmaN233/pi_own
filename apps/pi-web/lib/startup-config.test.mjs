import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { parseStartupConfig, assertModeEnabledAtStartup, assertStartupRouteEnabled, isModeEnabledAtStartup } from "./startup-config.ts";

test("startup combinations expose stable capabilities and reject disabled route families", () => {
  for (const [modules, course, study] of [["general,coding", false, false], ["course-builder", true, false], ["study-research", false, true], ["all", true, true]]) {
    const config = parseStartupConfig(modules);
    assert.equal(config.capabilities.courseWorkspace, course);
    assert.equal(config.capabilities.studyWorkspace, study);
    assert.equal(isModeEnabledAtStartup("study-research.research", config), study);
    for (const [path, enabled] of [["/api/course-builder", course], ["/api/study-research/execution", study], ["/api/harness/profile", study], ["/course-builder/lesson", course], ["/study", study]]) {
      if (enabled) assert.doesNotThrow(() => assertStartupRouteEnabled(path, config));
      else assert.throws(() => assertStartupRouteEnabled(path, config), { code: "MODE_DISABLED_AT_STARTUP" });
    }
  }
  assert.equal(parseStartupConfig("coding,general,general").fingerprint, parseStartupConfig("general,coding").fingerprint);
  assert.equal(parseStartupConfig().all, true);
  for (const input of ["", "coding,", "all,general", "research", "module:../bad"]) assert.throws(() => parseStartupConfig(input));
});

test("custom package selection uses declared module or exact package identity", () => {
  const identity = { profileId: "custom.my-study.study", moduleId: "custom.my-study", packageContentHash: `sha256:${"a".repeat(64)}` };
  assert.throws(() => assertModeEnabledAtStartup(identity, parseStartupConfig("study-research")), { code: "MODE_DISABLED_AT_STARTUP" });
  assert.doesNotThrow(() => assertModeEnabledAtStartup(identity, parseStartupConfig("module:custom.my-study")));
  assert.doesNotThrow(() => assertModeEnabledAtStartup(identity, parseStartupConfig(`package:${identity.packageContentHash}`)));
  assert.throws(() => assertModeEnabledAtStartup({ profileId: "custom.my-study.study" }, parseStartupConfig("module:custom.my-study")), { code: "MODE_DISABLED_AT_STARTUP" });
});

test("the process config remains frozen after the first read", () => {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
    import { getStartupConfig } from ${JSON.stringify(new URL("./startup-config.ts", import.meta.url).href)};
    const before = getStartupConfig(); process.env.PI_ENABLED_MODE_MODULES = "all";
    if (getStartupConfig() !== before || before.capabilities.courseWorkspace || !Object.isFrozen(before.modules)) throw new Error("Startup configuration changed");
  `], { encoding: "utf8", env: { ...process.env, PI_ENABLED_MODE_MODULES: "general,coding" } });
  assert.equal(result.status, 0, result.stderr);
});
