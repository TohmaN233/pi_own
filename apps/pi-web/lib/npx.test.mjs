import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const { npxEnvironment, runNpx } = await createJiti(import.meta.url).import("./npx.ts");

test("npx environment removes host-only variables without changing the caller", () => {
  const input = { PATH: "/usr/bin", HTTPS_PROXY: "http://proxy.example:8080", GITHUB_TOKEN: "token", PI_WEB_PASSWORD: "secret", PORT: "30141", NODE_ENV: "production", NEXT_RUNTIME: "nodejs", FORCE_COLOR: "3" };
  const before = { ...input };
  assert.deepEqual(npxEnvironment(input), { PATH: "/usr/bin", HTTPS_PROXY: "http://proxy.example:8080", GITHUB_TOKEN: "token", FORCE_COLOR: "0" });
  assert.deepEqual(input, before);
});

test("skill npx children do not inherit Pi Web variables", { timeout: 30000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-web-npx-env-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const probe = join(root, "probe.cjs");
  writeFileSync(probe, `process.stdout.write(JSON.stringify({
    hasPassword: Object.keys(process.env).some(key => key.toUpperCase() === "PI_WEB_PASSWORD"),
    hasPort: Object.keys(process.env).some(key => key.toUpperCase() === "PORT"),
    hasNodeEnv: Object.keys(process.env).some(key => key.toUpperCase() === "NODE_ENV"),
    hasNext: Object.keys(process.env).some(key => key.toUpperCase().startsWith("NEXT_")),
    userSetting: process.env.PI_NPX_FIXTURE,
    telemetry: process.env.DISABLE_TELEMETRY
  }));`);
  const bin = join(root, "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "pi-npx-env-fixture", version: "1.0.0" }));
  const localPackage = join(root, "node_modules", "pi-npx-env-probe");
  mkdirSync(localPackage);
  writeFileSync(join(localPackage, "package.json"), JSON.stringify({ name: "pi-npx-env-probe", version: "1.0.0", bin: "probe.cjs" }));
  writeFileSync(join(localPackage, "probe.cjs"), `require(${JSON.stringify(probe)});\n`);
  const command = join(bin, "pi-npx-env-probe");
  if (process.platform === "win32") {
    writeFileSync(`${command}.cmd`, `@echo off\r\n"${process.execPath}" "${probe}"\r\n`);
  } else {
    writeFileSync(command, `#!/usr/bin/env node\nrequire(${JSON.stringify(probe)});\n`);
    chmodSync(command, 0o755);
  }
  const env = { ...process.env, PI_WEB_PASSWORD: "fixture-password", PORT: "1234", NODE_ENV: "fixture",
    NEXT_PRIVATE_FIXTURE: "fixture", PI_NPX_FIXTURE: "preserved", DISABLE_TELEMETRY: "1", FORCE_COLOR: "0" };
  const { stdout } = await runNpx(["--offline", "--no-install", "--", "pi-npx-env-probe"], { cwd: root, env });
  const expected = { hasPassword: false, hasPort: false, hasNodeEnv: false, hasNext: false,
    userSetting: "preserved", telemetry: "1" };
  assert.deepEqual(JSON.parse(stdout), expected);
  assert.equal(env.PI_WEB_PASSWORD, "fixture-password", "sanitizing must not mutate the caller's environment");

  const fixture = { PI_WEB_PASSWORD: "fixture-password", PORT: "1234", NODE_ENV: "fixture", NEXT_PRIVATE_FIXTURE: "fixture",
    PI_NPX_FIXTURE: "preserved", DISABLE_TELEMETRY: "1", FORCE_COLOR: "0" };
  const original = Object.fromEntries(Object.keys(fixture).map(key => [key, process.env[key]]));
  Object.assign(process.env, fixture);
  try {
    const inherited = await runNpx(["--offline", "--no-install", "--", "pi-npx-env-probe"], { cwd: root });
    assert.deepEqual(JSON.parse(inherited.stdout), expected);
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
