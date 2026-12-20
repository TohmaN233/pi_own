import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { adaptOhMyGameLazyProjects } from "./build-lazy-project-overlay.mjs";
import { adaptOhMyGameWorkspaceProjects, adaptOhMyGameWorkspaceProjectPlugins, adaptOhMyGameWorkspaceAssetMetadata,
  adaptOhMyGameWorkspaceNotice, adaptOhMyGameWorkspaceCovers } from "./build-workspace-safe-read-overlay.mjs";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const source = process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT ?? path.join(repo, "apps/pi-web/runtime/ohmygame-source/f353687d74adb31044cbeaae5d7a16615be24253");
const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
const localScope = new AsyncLocalStorage();

test("fixed upstream project manager only reads authorized summaries and hydrates on demand", { timeout: 45_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-own-lazy-projects-"));
  const old = globalThis.__PI_OWN_OHMYGAME_LAZY_PROJECTS__;
  t.after(async () => {
    if (old === undefined) delete globalThis.__PI_OWN_OHMYGAME_LAZY_PROJECTS__; else globalThis.__PI_OWN_OHMYGAME_LAZY_PROJECTS__ = old;
    const local = path.relative(os.tmpdir(), root);
    assert.ok(local && !path.isAbsolute(local) && !local.startsWith(".."));
    await rm(root, { recursive: true, force: true });
  });
  const upstream = path.join(root, "upstream"), data = path.join(root, "data"), daemon = path.join(upstream, "dist/daemon");
  await cp(path.join(source, "dist"), path.join(upstream, "dist"), { recursive: true });
  await cp(path.join(source, "package.json"), path.join(upstream, "package.json"));
  await symlink(path.join(source, "node_modules"), path.join(upstream, "node_modules"), "junction");
  await symlink(path.join(source, "packages"), path.join(upstream, "packages"), "junction");
  await mkdir(path.join(root, "runtime"));
  for (const name of ["workspace-safe-read.mjs", "lazy-project-authority.mjs", "lazy-project-assets.mjs"]) await cp(new URL(`./${name}`, import.meta.url), path.join(root, "runtime", name));
  for (const [name, transform] of Object.entries({
    "projects.js": (input) => adaptOhMyGameLazyProjects(adaptOhMyGameWorkspaceProjects(input)),
    "project-plugins.js": adaptOhMyGameWorkspaceProjectPlugins,
    "asset-metadata.js": adaptOhMyGameWorkspaceAssetMetadata,
    "workspace-notice.js": adaptOhMyGameWorkspaceNotice,
    "project-covers.js": adaptOhMyGameWorkspaceCovers,
  })) {
    const file = path.join(daemon, name);
    await writeFile(file, transform(await readFile(file, "utf8")));
  }

  for (const [index, id] of ids.entries()) {
    const storage = path.join(data, "projects", id), workspace = path.join(storage, "workspace");
    await mkdir(path.join(workspace, ".ohmygame"), { recursive: true });
    await mkdir(path.join(workspace, ".data"));
    await writeFile(path.join(storage, "project.json"), JSON.stringify({ version: 2, id, type: "general", updatedAt: new Date().toISOString() }));
    await writeFile(path.join(workspace, ".ohmygame/settings.json"), JSON.stringify({ version: 1, name: `Project ${index + 1}` }));
    await writeFile(path.join(workspace, ".data/assets.json"), JSON.stringify({ version: 1, prompts: { "hero.png": `hero ${index + 1}` } }));
  }
  const first = { owner: "A", targets: new Set([ids[0]]), active: true };
  const second = { owner: "B", targets: new Set([ids[1]]), active: true };
  let visits = [];
  function assertGrant(scope, id) {
    if (!scope?.active || !scope.targets.has(id)) throw new Error("Host scope does not authorize this project");
  }
  globalThis.__PI_OWN_OHMYGAME_LAZY_PROJECTS__ = {
    currentScope: () => localScope.getStore(),
    runScope: (scope, work) => localScope.run(scope, work),
    noticeIdentity: (scope) => scope,
    usageIdentity: (scope) => scope,
    canViewConversation: (scope, id) => !!scope?.active && scope.targets.has(id),
    setupIds: async () => [],
    beginRequest: async () => { throw new Error("Request is not authorized"); },
    assertRequest: async () => { throw new Error("Request is not authorized"); },
    finishRequest: async () => { throw new Error("Request is not authorized"); },
    withSetup: async () => { throw new Error("Setup is not authorized"); },
    approveCreatedSetup: async () => { throw new Error("Setup creation is not authorized"); },
    assertExternalSession: async () => { throw new Error("External session is not authorized"); },
    bindExternalSession: async () => { throw new Error("External session is not authorized"); },
    releaseExternalSession: async () => { throw new Error("External session is not authorized"); },
    beginExternalJob: async () => { throw new Error("External job is not authorized"); },
    runExternalJob: async () => { throw new Error("External job is not authorized"); },
    finishExternalJob: async () => { throw new Error("External job is not authorized"); },
    assertExternalJob: async () => { throw new Error("External job is not authorized"); },
    withLibraryMaintenance: async () => { throw new Error("Library maintenance is not authorized"); },
    projectIds: async (scope) => { if (!scope?.active) throw new Error("Host scope revoked"); return [...scope.targets]; },
    isVisible: (scope, id) => !!scope?.active && scope.targets.has(id),
    async withProject(scope, id, purpose, operation) {
      assertGrant(scope, id); visits.push(`${scope.owner}:${id}:${purpose}`);
      const storagePath = path.join(data, "projects", id), record = JSON.parse(await readFile(path.join(storagePath, "project.json"), "utf8"));
      const target = { id, storagePath, workspacePath: record.workspacePath ?? path.join(storagePath, "workspace"), record };
      const result = await operation(target);
      assertGrant(scope, id);
      return result;
    },
    async approveCreated(scope, target) {
      if (!scope?.active || !scope.mayCreate) throw new Error("Host refused project creation");
      const record = JSON.parse(await readFile(path.join(target.storagePath, "project.json"), "utf8"));
      assert.equal(record.id, target.id);
      assert.equal(target.workspacePath, path.join(target.storagePath, "workspace"));
      scope.targets.add(record.id);
    },
    async reserveCreated(scope) {
      if (!scope?.active || !scope.mayCreate) throw new Error("Host refused project creation");
    },
    async planRequest() { return { hydrate: [] }; },
    async assertCurrent(scope) { if (!scope?.active) throw new Error("Host scope revoked"); },
  };
  const { ProjectManager } = await import(pathToFileURL(path.join(daemon, "projects.js")).href);
  const manager = new ProjectManager(data);
  await manager.load();
  assert.deepEqual(visits, [], "startup does not read project workspaces");
  assert.equal(await readFile(path.join(data, "projects", ids[1], "workspace/.data/assets.json"), "utf8").then(() => true), true);

  const summaries = await localScope.run(first, () => manager.summaries(first));
  assert.deepEqual(summaries.map((item) => item.name), ["Project 1"]);
  assert.deepEqual(visits, [`A:${ids[0]}:summary`]);
  assert.equal(await readFile(path.join(data, "projects", ids[0], "workspace/.data/assets.json"), "utf8").then(() => true), true, "summaries do not migrate");
  await assert.rejects(localScope.run(first, () => manager.summary(first, ids[1])), /does not authorize/u);

  let preparations = 0;
  const open = (scope, id) => localScope.run(scope, () => manager.hydrate(scope, id, async () => { preparations++; }));
  const [a, same] = await Promise.all([open(first, ids[0]), open(first, ids[0])]);
  assert.equal(a.name, "Project 1");
  assert.equal(a, same);
  assert.equal(preparations, 1);
  await assert.rejects(readFile(path.join(data, "projects", ids[0], "workspace/.data/assets.json")), { code: "ENOENT" });
  assert.equal(await readFile(path.join(data, "projects", ids[1], "workspace/.data/assets.json"), "utf8").then(() => true), true, "other owner was not hydrated");
  await open(second, ids[1]);
  assert.deepEqual(localScope.run(first, () => manager.list()).map((item) => item.id), [ids[0]]);
  assert.equal(localScope.run(first, () => manager.get(ids[1])), undefined);
  assert.deepEqual(localScope.run(second, () => manager.list()).map((item) => item.id), [ids[1]]);
  const lateId = "33333333-3333-4333-8333-333333333333";
  const lateStorage = path.join(data, "projects", lateId);
  const lateWorkspace = path.join(lateStorage, "workspace");
  await mkdir(lateWorkspace, { recursive: true });
  await writeFile(path.join(lateStorage, "project.json"), JSON.stringify({ version: 2, id: lateId, type: "general", updatedAt: new Date().toISOString() }));
  await assert.rejects(open(first, lateId), /does not authorize/u);
  second.targets.add(lateId);
  assert.ok((await localScope.run(second, () => manager.summaries(second))).some((project) => project.id === lateId));
  assert.equal((await open(second, lateId)).id, lateId, "a Host-authorized record added after startup can be hydrated");
  assert.equal((await localScope.run(second, () => manager.findByWorkspace(lateWorkspace))).id, lateId);
  first.active = false;
  await assert.rejects(localScope.run(first, () => manager.summaries(first)), /revoked/u);
  assert.equal(localScope.run(first, () => manager.get(ids[0])), undefined);
  second.mayCreate = true;
  const created = await localScope.run(second, () => manager.create("created", "general"));
  assert.ok(second.targets.has(created.id), "Host approved the actual persisted project before publication");
});
