import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

test("model settings honor project trust for reads and edits", { timeout: 30000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-enabled-models-trust-"));
  const agent = join(root, "agent"), cwd = join(root, "project");
  mkdirSync(agent); mkdirSync(join(cwd, ".pi"), { recursive: true });
  const projectFile = join(cwd, ".pi", "settings.json");
  const projectSettings = JSON.stringify({ enabledModels: ["openai/*"] });
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ enabledModels: ["anthropic/*"] }));
  writeFileSync(projectFile, projectSettings);
  const previousAgent = process.env.PI_CODING_AGENT_DIR, previousRoots = globalThis.__piAllowedRootsCache;
  process.env.PI_CODING_AGENT_DIR = agent;
  globalThis.__piAllowedRootsCache = { roots: new Set([root]), expiresAt: Date.now() + 60000 };
  t.after(() => {
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgent;
    globalThis.__piAllowedRootsCache = previousRoots;
    rmSync(root, { recursive: true, force: true });
  });
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  const route = await jiti.import("./route.ts");
  const { trustProject } = await jiti.import("../../../../lib/project-trust.ts");
  const get = () => route.GET(new Request(`http://127.0.0.1:30141/api/models/enabled?cwd=${encodeURIComponent(cwd)}`));
  const clear = () => route.PUT(new Request("http://127.0.0.1:30141/api/models/enabled", {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd, op: "clear" }),
  }));

  let response = await get(), body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.scope, "global");
  assert.deepEqual(body.patterns, ["anthropic/*"]);
  response = await clear(); body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(readFileSync(projectFile, "utf8"), projectSettings);

  trustProject(cwd, agent);
  response = await get(); body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.scope, "project");
  assert.deepEqual(body.patterns, ["openai/*"]);
  response = await clear(); body = await response.json();
  assert.equal(response.status, 409, JSON.stringify(body));
  assert.equal(body.reason, "project-scope");
  assert.equal(readFileSync(projectFile, "utf8"), projectSettings);
});
