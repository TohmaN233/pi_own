import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { createJiti } from "jiti";
import { parseStartupConfig } from "./startup-config.ts";

const { startupRouteRefusal, withPortableStartupRoute } = await createJiti(import.meta.url).import("./startup-route-admission.ts");
const compile = (source) => ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;

test("every disabled Course, Study and learner HTTP handler refuses before invoking any domain dependency", async (t) => {
  const previous = globalThis.__piStartupConfig;
  globalThis.__piStartupConfig = parseStartupConfig("general,coding");
  t.after(() => { globalThis.__piStartupConfig = previous; });
  const paths = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name === "route.ts") paths.push(path);
    }
  };
  for (const family of ["course-builder", "study-research", "harness"]) walk(fileURLToPath(new URL(`../app/api/${family}/`, import.meta.url)));
  const forbiddenDependency = new Proxy({}, { get: (_target, name) => () => { throw new Error(`Domain dependency executed: ${String(name)}`); } });
  let assertions = 0;
  for (const path of paths) {
    const routeModule = { exports: {} };
    vm.runInNewContext(compile(readFileSync(path, "utf8")), { module: routeModule, exports: routeModule.exports, process, Buffer, console,
      require: (id) => id.includes("startup-route-admission") ? { startupRouteRefusal } : forbiddenDependency,
    }, { filename: path });
    for (const method of ["GET", "POST", "PATCH", "PUT", "DELETE"]) {
      if (typeof routeModule.exports[method] !== "function") continue;
      const response = await routeModule.exports[method](new Request("http://localhost/api/disabled"), { params: Promise.resolve({}) });
      assert.equal(response.status, 403, `${path} ${method}`);
      assert.equal((await response.json()).code, "MODE_DISABLED_AT_STARTUP");
      assertions++;
    }
  }
  assert.ok(assertions >= 50, `Expected coverage of every domain method, found ${assertions}`);
  t.diagnostic(`${assertions} direct handlers rejected without a domain call`);
});

test("a selected verified portable dispatcher grants only its bound route family", (t) => {
  const previous = globalThis.__piStartupConfig;
  globalThis.__piStartupConfig = parseStartupConfig("module:custom.course");
  t.after(() => { globalThis.__piStartupConfig = previous; });
  assert.equal(startupRouteRefusal("/api/course-builder").status, 403);
  withPortableStartupRoute("course-builder", () => {
    assert.equal(startupRouteRefusal("/api/course-builder"), null);
    assert.equal(startupRouteRefusal("/api/study-research").status, 403);
  });
  assert.equal(startupRouteRefusal("/api/course-builder").status, 403);
});
