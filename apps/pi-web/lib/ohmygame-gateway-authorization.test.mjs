import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import ts from "typescript";
import { createJiti } from "jiti";

const { authorizeOhMyGameGatewayStartup, authorizeOhMyGameGatewayRequest } = await createJiti(import.meta.url).import("./ohmygame-gateway-authorization.ts");

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "ohmygame-gateway-auth-"));
  t.after(() => {
    const local = relative(resolve(tmpdir()), resolve(root));
    assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
    rmSync(root, { recursive: true, force: true });
  });
  const dataDirectory = join(root, "data");
  const sourceRoot = join(root, "source");
  const allowed = join(root, "allowed");
  const forbidden = join(root, "forbidden");
  const workspace = join(dataDirectory, "projects", "project-1", "workspace");
  for (const directory of [workspace, join(sourceRoot, "plugins"), allowed, forbidden]) mkdirSync(directory, { recursive: true });
  const records = join(dataDirectory, "projects", "project-1", "project.json");
  const setProject = (workspacePath) => writeFileSync(records, JSON.stringify({ id: "project-1", ...(workspacePath ? { workspacePath } : {}) }));
  setProject();
  const roots = new Set([allowed]);
  const events = [];
  const options = { dataDirectory, sourceRoot, allowedRoots: () => roots, logger: (event) => events.push(event) };
  const authorize = (path, { method = "GET", body, contentType = "application/json" } = {}) => {
    const request = new Request(`http://host.invalid/gateway${path}`, { method, ...(body === undefined ? {} : { body: contentType === "application/json" ? JSON.stringify(body) : body, headers: { "content-type": contentType } }) });
    return { request, result: authorizeOhMyGameGatewayRequest({ ...options, request, upstreamPath: path }) };
  };
  return { root, dataDirectory, sourceRoot, allowed, forbidden, workspace, roots, events, options, authorize, setProject };
}

test("startup authorizes every project before upstream load can migrate external folders", (t) => {
  const f = fixture(t);
  authorizeOhMyGameGatewayStartup(f.options).assertCurrent();
  f.setProject(f.forbidden);
  assert.throws(() => authorizeOhMyGameGatewayStartup(f.options), /outside Host-authorized/);
  assert.equal(f.events.at(-1).event, "gateway-authorization-denied");
  f.roots.add(f.forbidden);
  const ticket = authorizeOhMyGameGatewayStartup(f.options);
  ticket.assertCurrent();
  f.roots.delete(f.forbidden);
  assert.throws(() => ticket.assertCurrent(), /outside Host-authorized/);
});

test("startup performs a final authorization pass and rejects roots revoked during its initial scan", (t) => {
  const f = fixture(t);
  f.setProject(f.allowed);
  let calls = 0;
  f.options.allowedRoots = () => { calls += 1; return f.roots; };
  const ticket = authorizeOhMyGameGatewayStartup(f.options);
  assert.equal(calls, 2, "one initial project check and one final check are required");
  assert.equal(ticket.projectWorkspaces.get("project-1"), f.allowed);
  f.roots.delete(f.allowed);
  assert.throws(() => ticket.assertCurrent(), /outside Host-authorized/);
  assert.equal(calls, 3, "a later explicit recheck must observe root revocation");

  f.roots.add(f.allowed); calls = 0;
  f.options.allowedRoots = () => {
    calls += 1;
    const before = new Set(f.roots);
    if (calls === 1) f.roots.delete(f.allowed);
    return before;
  };
  assert.throws(() => authorizeOhMyGameGatewayStartup(f.options), /outside Host-authorized/);
  assert.equal(calls, 2, "the final startup pass must detect changes made while assembling authorization");
});

test("external project creation, adoption, plugin sources and exports require Host roots before dispatch", async (t) => {
  const f = fixture(t);
  for (const [path, body] of [
    ["/projects", { workspacePath: join(f.forbidden, "new-game") }],
    ["/projects/folder-type", { workspacePath: f.forbidden }],
    ["/settings/project-location", { location: f.forbidden }],
    ["/plugin-sources/inspect", { source: { type: "directory", path: f.forbidden } }],
    ["/plugin-sources/install", { source: { type: "directory", path: f.forbidden }, digest: "a".repeat(64) }],
    ["/plugin-store/publisher/name/export", { publisher: "publisher", folder: join(f.forbidden, "package") }],
    ["/agent-runtimes/codex-cli/profiles", { name: "external", configDirectory: f.forbidden }],
  ]) await assert.rejects(f.authorize(path, { method: path.startsWith("/settings") ? "PUT" : "POST", body }).result, /outside Host-authorized/);
  const body = { name: "Game", workspacePath: join(f.allowed, "new-game") };
  const request = f.authorize("/projects", { method: "POST", body });
  const ticket = await request.result;
  ticket.assertCurrent();
  assert.deepEqual(await request.request.json(), body);
  const defaultProject = f.authorize("/projects", { method: "POST" });
  (await defaultProject.result).assertCurrent();
  assert.equal(defaultProject.request.bodyUsed, false);
});

test("configured project destinations and installed development roots are rechecked", async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.dataDirectory, "project-location.json"), JSON.stringify({ version: 1, location: f.forbidden }));
  await assert.rejects(f.authorize("/projects", { method: "POST", body: { name: "Uses default" } }).result, /configured project location/);
  await f.authorize("/projects/import", { method: "POST", contentType: "application/zip", body: "archive" }).result;
  await f.authorize("/projects", { method: "POST", body: { workspacePath: f.allowed } }).result;
  await f.authorize("/settings/project-location", { method: "PUT", body: { location: null } }).result;
  mkdirSync(join(f.dataDirectory, "plugin-store"));
  writeFileSync(join(f.dataDirectory, "plugin-store", "index.json"), JSON.stringify({ schema: 2, entries: [{ id: "publisher/plugin", root: f.forbidden }] }));
  await assert.rejects(f.authorize("/plugins/publisher%2Fplugin/skill-content?id=SKILL.md").result, /plugin root/);
  f.roots.add(f.forbidden);
  const ticket = await f.authorize("/plugin-store/plugins").result;
  f.roots.delete(f.forbidden);
  assert.throws(() => ticket.assertCurrent(), /plugin root/);
});

test("project-relative filesystem requests reject traversal and symlink escapes while binary uploads remain intact", async (t) => {
  const f = fixture(t);
  for (const path of ["/projects/project-1/files/content?path=..%2Fsecret", `/projects/project-1/files/raw?path=${encodeURIComponent(f.forbidden)}`]) await assert.rejects(f.authorize(path).result, /project-relative/);
  const link = join(f.workspace, "escape");
  symlinkSync(f.forbidden, link, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(f.authorize("/projects/project-1/files/raw?path=escape%2Fsecret.txt").result, /outside Host-authorized/);
  await assert.rejects(f.authorize("/projects/project-1/plugin-files/publisher/name/move", { method: "POST", body: { from: "game.js", to: "../secret.js" } }).result, /project-relative/);
  const binary = f.authorize("/projects/project-1/plugin-files/publisher/name/content?path=new.bin", { method: "PUT", contentType: "application/octet-stream", body: new Uint8Array([0, 1, 255]) });
  await binary.result;
  assert.deepEqual(new Uint8Array(await binary.request.arrayBuffer()), new Uint8Array([0, 1, 255]));
});

test("authorization tickets detect path retargeting and project record changes", async (t) => {
  const f = fixture(t);
  const future = join(f.allowed, "future");
  const ticket = await f.authorize("/projects", { method: "POST", body: { workspacePath: join(future, "game") } }).result;
  symlinkSync(f.forbidden, future, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => ticket.assertCurrent(), /changed after authorization/);
  const project = await f.authorize("/projects/project-1/build", { method: "POST" }).result;
  assert.equal(project.projectWorkspaces.get("project-1"), f.workspace);
  f.setProject(f.forbidden);
  assert.throws(() => project.assertCurrent(), /outside Host-authorized/);
});

test("request tickets reject newly substituted project-location or plugin-index targets", async (t) => {
  const f = fixture(t);
  const destination = await f.authorize("/projects", { method: "POST", body: {} }).result;
  writeFileSync(join(f.dataDirectory, "project-location.json"), JSON.stringify({ version: 1, location: f.forbidden }));
  assert.throws(() => destination.assertCurrent(), /record changed/);
  mkdirSync(join(f.dataDirectory, "plugin-store"));
  const index = join(f.dataDirectory, "plugin-store", "index.json");
  writeFileSync(index, JSON.stringify({ entries: [] }));
  const catalog = await f.authorize("/plugin-store/plugins").result;
  writeFileSync(index, JSON.stringify({ entries: [{ root: f.forbidden }] }));
  assert.throws(() => catalog.assertCurrent(), /record changed/);
});

test("library cross-project operations and project-context jobs cannot bypass project authorization", async (t) => {
  const f = fixture(t);
  f.setProject(f.forbidden);
  for (const path of ["/library/assets", "/library/assets/asset/references", "/usage", "/diagnostics/export"]) await assert.rejects(f.authorize(path).result, /outside Host-authorized/);
  await assert.rejects(f.authorize("/tools/generate-image/jobs", { method: "POST", body: { projectId: "project-1", nodeId: "node" } }).result, /outside Host-authorized/);
  mkdirSync(join(f.dataDirectory, "tools"));
  writeFileSync(join(f.dataDirectory, "tools", "jobs.json"), JSON.stringify([{ id: "retry-1", context: { projectId: "project-1" } }]));
  await assert.rejects(f.authorize("/tool-jobs/retry-1/retry", { method: "POST" }).result, /outside Host-authorized/);
  await f.authorize("/tool-jobs/retry-1/cancel", { method: "POST" }).result;
  f.setProject();
  const retry = await f.authorize("/tool-jobs/retry-1/retry", { method: "POST" }).result;
  const jobsPath = join(f.dataDirectory, "tools", "jobs.json");
  writeFileSync(jobsPath, JSON.stringify([{ id: "retry-1", context: { projectId: "another-project" } }]));
  assert.throws(() => retry.assertCurrent(), /project changed after authorization/);
  writeFileSync(jobsPath, JSON.stringify([{ id: "retried-2", context: { projectId: "project-1" } }]));
  retry.assertCurrent();
  const unaffected = f.authorize("/settings/network", { method: "PUT", body: { source: "system" } });
  await unaffected.result;
  assert.deepEqual(await unaffected.request.json(), { source: "system" });
});

test("plugin setup state and stored native account directories are authorized before reading drafts or probing accounts", async (t) => {
  const f = fixture(t);
  const id = "11111111-1111-1111-1111-111111111111";
  const directory = join(f.dataDirectory, "plugin-setup", id);
  mkdirSync(join(directory, "workspace"), { recursive: true });
  writeFileSync(join(directory, "state.json"), JSON.stringify({ id, projectId: "project-1", draftPath: "../outside" }));
  await assert.rejects(f.authorize(`/plugins/setup-sessions/${id}/draft`).result, /project-relative/);
  writeFileSync(join(f.dataDirectory, "agent-runtimes.json"), JSON.stringify({ accountProfiles: { "codex-cli": [{ id: "external", configDirectory: f.forbidden }] } }));
  await assert.rejects(f.authorize("/agent-runtimes/codex-cli/profiles?recheck=1").result, /account configuration directory/);
});

test("the fixed upstream project route inventory is covered by authoritative project checks", async (t) => {
  const f = fixture(t);
  f.setProject(f.forbidden);
  const source = process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT;
  const upstream = source ? join(source, "src", "daemon") : new URL("../runtime/ohmygame-source/f353687d74adb31044cbeaae5d7a16615be24253/src/daemon/", import.meta.url);
  let checked = 0;
  for (const name of ["app.ts", "canvas-routes.ts", "checkpoint-routes.ts", "story-web-routes.ts"]) {
    const file = ts.createSourceFile(name, readFileSync(typeof upstream === "string" ? join(upstream, name) : new URL(name, upstream), "utf8"), ts.ScriptTarget.Latest, true);
    const routes = [];
    const constants = new Map();
    const value = (node) => {
      if (!node) return;
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
      if (ts.isIdentifier(node)) return constants.get(node.text);
      if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((span) => (value(span.expression) ?? "value") + span.literal.text).join("");
    };
    const visit = (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) { const text = value(node.initializer); if (text) constants.set(node.name.text, text); }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.expression.getText(file) === "app") {
        const path = value(node.arguments[0]);
        if (path?.startsWith("/projects/:projectId")) routes.push(path);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    for (const route of routes) {
      const path = route.replace(":projectId", "project-1").replace(/:[A-Za-z]+/gu, "value");
      await assert.rejects(f.authorize(path).result, /outside Host-authorized/);
      checked += 1;
    }
  }
  assert.ok(checked >= 100, `Expected at least 100 fixed project endpoints, checked ${checked}`);
});
