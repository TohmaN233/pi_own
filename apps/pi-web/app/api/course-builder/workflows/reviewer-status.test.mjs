import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";

const stale = "Configured reviewer binding is stale; rebind that Provider before starting";
const source = await readFile(new URL("./route.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;

function route({ bindingError, allowed = true } = {}) {
  const calls = [];
  const dependencies = {
    "@/lib/startup-route-admission": { startupRouteRefusal: () => null },
    "@/lib/request-security": { isApiRequestAllowed: () => allowed },
    "@/lib/course-reviewer-recovery": { COURSE_REVIEWER_STALE_ERROR: stale },
    "@/lib/course-builder-request": {
      builderError: error => Response.json({ error: error.message }, { status: 400 }),
      builderString: value => String(value ?? ""),
      requireCourseBuilderRuntime: async sessionId => {
        calls.push(["session", sessionId]);
        return { wrapper: { inner: { sessionManager: { getCwd: () => "C:/course" } } } };
      },
    },
    "@/lib/course-workflow-tasks": { listCourseWorkflowTasks: async () => ({ tasks: [] }) },
    "@/lib/course-workflow-quality-selection": {
      prepareCourseWorkflowQualityBinding: async (...args) => {
        calls.push(["binding", ...args]);
        if (bindingError) throw new Error(bindingError);
        return { selection: { providerId: "pi-reviewer" } };
      },
    },
  };
  const routeModule = { exports: {} };
  vm.runInNewContext(compiled, { module: routeModule, exports: routeModule.exports, Response, URL, Error, require: name => {
    if (dependencies[name]) return dependencies[name];
    throw new Error(`Unexpected import ${name}`);
  } });
  return { GET: routeModule.exports.GET, calls };
}

const request = () => new Request("http://localhost/api/course-builder/workflows?sessionId=course-session&reviewerStatus=1", { headers: { "x-course-builder-teacher": "1" } });

test("reviewer recheck validates the same live course session without starting a task", async () => {
  const app = route();
  const response = await app.GET(request());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ready: true, providerId: "pi-reviewer" });
  assert.deepEqual(app.calls, [["session", "course-session"], ["binding", "course-session", "C:/course"]]);
  assert.match(response.headers.get("cache-control"), /no-store/);
});

test("stale binding is reported explicitly, and other errors remain visible", async () => {
  const staleResponse = await route({ bindingError: stale }).GET(request());
  assert.deepEqual(await staleResponse.json(), { ready: false, reason: "binding-stale" });
  const failure = await route({ bindingError: "settings unavailable" }).GET(request());
  assert.equal(failure.status, 400);
  assert.deepEqual(await failure.json(), { error: "settings unavailable" });
});

test("reviewer recheck retains the existing request security guard", async () => {
  const app = route({ allowed: false });
  assert.equal((await app.GET(request())).status, 403);
  assert.deepEqual(app.calls, []);
});
