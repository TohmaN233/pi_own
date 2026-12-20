import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after, before } from "node:test";
import { readWorkspaceFile, workspaceFileExists } from "./workspace-safe-read.mjs";
import { adaptOhMyGameWorkspaceProjects, adaptOhMyGameWorkspaceProjectPlugins, adaptOhMyGameWorkspaceAssetMetadata,
  adaptOhMyGameWorkspaceNotice, adaptOhMyGameWorkspaceCovers } from "./build-workspace-safe-read-overlay.mjs";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const source = path.join(repo, "apps/pi-web/runtime/ohmygame-source/f353687d74adb31044cbeaae5d7a16615be24253");
const sourceDaemon = path.join(source, "dist/daemon");
const id = "11111111-1111-4111-8111-111111111111";
let root, staged, modules;

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "pi-own-workspace-read-"));
  staged = path.join(root, "upstream");
  await mkdir(path.join(root, "runtime"));
  await cp(new URL("./workspace-safe-read.mjs", import.meta.url), path.join(root, "runtime/workspace-safe-read.mjs"));
  await cp(path.join(source, "dist"), path.join(staged, "dist"), { recursive: true });
  await cp(path.join(source, "package.json"), path.join(staged, "package.json"));
  await symlink(path.join(source, "node_modules"), path.join(staged, "node_modules"), "junction");
  await symlink(path.join(source, "packages"), path.join(staged, "packages"), "junction");
  for (const [name, transform] of Object.entries({
    "projects.js": adaptOhMyGameWorkspaceProjects,
    "project-plugins.js": adaptOhMyGameWorkspaceProjectPlugins,
    "asset-metadata.js": adaptOhMyGameWorkspaceAssetMetadata,
    "workspace-notice.js": adaptOhMyGameWorkspaceNotice,
    "project-covers.js": adaptOhMyGameWorkspaceCovers,
  })) {
    const file = path.join(staged, "dist/daemon", name);
    const output = transform(await readFile(file, "utf8"));
    assert.throws(() => transform(output), /Pinned workspace-read/u);
    await writeFile(file, output);
    execFileSync(process.execPath, ["--check", file], { windowsHide: true });
  }
  const load = (name) => import(pathToFileURL(path.join(staged, "dist/daemon", name)).href);
  modules = {
    projects: await load("projects.js"),
    original: await import(pathToFileURL(path.join(sourceDaemon, "projects.js")).href),
    plugins: await load("project-plugins.js"),
    assets: await load("asset-metadata.js"),
    covers: await load("project-covers.js"),
    notice: await load("workspace-notice.js"),
  };
});

after(async () => {
  if (!root) return;
  const local = path.relative(os.tmpdir(), root);
  assert.ok(local && !path.isAbsolute(local) && !local.startsWith(".."));
  await rm(root, { recursive: true, force: true });
});

async function project(name, { type = "web-game", settings = { version: 1, name: "project" } } = {}) {
  const data = path.join(root, name, "data"), storage = path.join(data, "projects", id), workspace = path.join(storage, "workspace");
  await mkdir(workspace, { recursive: true });
  await writeFile(path.join(storage, "project.json"), JSON.stringify({ version: 2, id, type, updatedAt: new Date().toISOString() }));
  if (settings) {
    await mkdir(path.join(workspace, ".ohmygame"));
    await writeFile(path.join(workspace, ".ohmygame/settings.json"), JSON.stringify(settings));
  }
  return { data, storage, workspace };
}
const boundary = { code: "OHMYGAME_WORKSPACE_PATH_UNSAFE" };

test("pinned ProjectManager previously read an outside junction; overlay rejects without exposing its data", async () => {
  const f = await project("escape", { settings: null });
  const outside = path.join(root, "private");
  await mkdir(outside);
  await writeFile(path.join(outside, "settings.json"), JSON.stringify({ version: 1, name: "outside-private-name" }));
  await symlink(outside, path.join(f.workspace, ".ohmygame"), "junction");
  const old = new modules.original.ProjectManager(f.data);
  await old.load();
  assert.equal(old.list()[0].name, "outside-private-name", "test reproduces the upstream root escape");
  const next = new modules.projects.ProjectManager(f.data);
  await assert.rejects(next.load(), boundary);
  assert.equal(next.list().length, 0);
  assert.equal(JSON.parse(await readFile(path.join(outside, "settings.json"), "utf8")).name, "outside-private-name");
});

test("real Windows junctions to an authorized root and to an in-root metadata directory work", async () => {
  const f = await project("inside", { settings: null });
  const metadata = path.join(f.workspace, "real-metadata");
  await mkdir(metadata);
  await writeFile(path.join(metadata, "settings.json"), JSON.stringify({ version: 1, name: "in-root project" }));
  await symlink(metadata, path.join(f.workspace, ".ohmygame"), "junction");
  const alias = path.join(root, "authorized-root-alias");
  await symlink(f.workspace, alias, "junction");
  assert.equal(JSON.parse(await readWorkspaceFile(alias, ".ohmygame/settings.json", "utf8")).name, "in-root project");
  const manager = new modules.projects.ProjectManager(f.data);
  await manager.load();
  assert.equal(manager.list()[0].name, "in-root project");
});

test("reader fails closed for outside and dangling junctions, and preserves ordinary missing files", async () => {
  const workspace = path.join(root, "reader"), inside = path.join(workspace, "inside"), outside = path.join(root, "elsewhere");
  await mkdir(inside, { recursive: true });
  await mkdir(outside);
  await writeFile(path.join(inside, "file.txt"), "allowed");
  await writeFile(path.join(outside, "file.txt"), "private");
  await symlink(inside, path.join(workspace, "valid"), "junction");
  await symlink(outside, path.join(workspace, "escape"), "junction");
  await symlink(path.join(root, "not-there"), path.join(workspace, "dangling"), "junction");
  assert.equal(await readWorkspaceFile(workspace, "valid/file.txt", "utf8"), "allowed");
  assert.equal(await workspaceFileExists(workspace, "valid/file.txt"), true);
  assert.equal(await workspaceFileExists(workspace, "absent/file.txt"), false);
  await assert.rejects(readWorkspaceFile(workspace, "escape/file.txt"), boundary);
  await assert.rejects(workspaceFileExists(workspace, "escape/file.txt"), boundary);
  await assert.rejects(readWorkspaceFile(workspace, "dangling/file.txt"), boundary);
  await assert.rejects(readWorkspaceFile(workspace, "../elsewhere/file.txt"), boundary);
});

test("normal settings, manifest, preview and legacy asset migration preserve upstream behavior", async () => {
  const f = await project("normal", { settings: { version: 1, name: "Normal project", startupDirectory: "frontend" } });
  await writeFile(path.join(f.workspace, "ohmygame.json"), JSON.stringify({ type: "general", plugins: {} }));
  assert.equal((await modules.plugins.readProjectFile(f.workspace)).file.type, "general");
  await mkdir(path.join(f.workspace, "frontend"));
  await writeFile(path.join(f.workspace, "frontend/package.json"), JSON.stringify({ scripts: { dev: "vite" } }));
  assert.equal((await modules.projects.previewWorkspaceStatus(path.join(f.workspace, "frontend"), "dev", f.workspace)).runnable, true);
  await mkdir(path.join(f.workspace, ".data"));
  await writeFile(path.join(f.workspace, ".data/assets.json"), JSON.stringify({ version: 1, prompts: { "hero.png": "hero" } }));
  await modules.assets.migrateLegacyAssetMetadata(f.workspace);
  assert.equal((await modules.assets.readAssetMetadata(f.workspace)).prompts["hero.png"], "hero");
  const manager = new modules.projects.ProjectManager(f.data);
  await manager.load();
  assert.equal(manager.list()[0].name, "Normal project");
});

test("legacy cover migration retains a legitimate cover", async () => {
  const f = await project("normal-covers");
  await writeFile(path.join(f.storage, "cover.webp"), "cover bytes");
  await new modules.covers.ProjectCovers().migrate(f.storage, path.join(f.workspace, ".ohmygame"));
  assert.equal(await readFile(path.join(f.workspace, ".ohmygame/cover.webp"), "utf8"), "cover bytes");
  await assert.rejects(readFile(path.join(f.storage, "cover.webp")), { code: "ENOENT" });
});

test("project manifest, legacy assets, preview and stored restore notice reject linked outside targets", async () => {
  const f = await project("operations");
  const outside = path.join(root, "targets");
  await mkdir(outside);
  // Final-slot junctions still exercise the check if Windows denies file-symlink creation.
  await symlink(outside, path.join(f.workspace, "ohmygame.json"), "junction");
  await assert.rejects(modules.plugins.readProjectFile(f.workspace), boundary);
  await rm(path.join(f.workspace, "ohmygame.json"));
  await mkdir(path.join(f.workspace, ".data"));
  await symlink(outside, path.join(f.workspace, ".data/assets.json"), "junction");
  await assert.rejects(modules.assets.migrateLegacyAssetMetadata(f.workspace), boundary);
  await assert.rejects(new modules.projects.ProjectManager(f.data).load(), boundary);
  const frontend = path.join(f.workspace, "frontend");
  await mkdir(frontend);
  await symlink(outside, path.join(frontend, "package.json"), "junction");
  await assert.rejects(modules.projects.previewWorkspaceStatus(frontend, "dev", f.workspace), boundary);
  await symlink(outside, path.join(f.storage, "workspace-restore-notice.txt"), "junction");
  await assert.rejects(modules.notice.readWorkspaceVersion({ storagePath: f.storage, workspacePath: f.workspace }), boundary);
});

test("legacy cover migration rejects an outside source and preserves the destination", async () => {
  const f = await project("covers");
  const outside = path.join(root, "outside-covers");
  await mkdir(outside);
  await symlink(outside, path.join(f.storage, "cover.webp"), "junction");
  await assert.rejects(new modules.covers.ProjectCovers().migrate(f.storage, path.join(f.workspace, ".ohmygame")), boundary);
  assert.equal(await workspaceFileExists(f.workspace, ".ohmygame/cover.webp"), false);
});

