import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { adaptOhMyGameWorkspaceProjectPlugins } from "./build-workspace-safe-read-overlay.mjs";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const source = path.join(repo, "apps/pi-web/runtime/ohmygame-source/f353687d74adb31044cbeaae5d7a16615be24253");

test("pinned project manifest accepts internal file symlinks and refuses external ones", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-own-file-link-"));
  t.after(async () => {
    const local = path.relative(os.tmpdir(), root);
    assert.ok(local && !path.isAbsolute(local) && !local.startsWith(".."));
    await rm(root, { recursive: true, force: true });
  });
  const workspace = path.join(root, "workspace"), daemon = path.join(root, "upstream/dist/daemon");
  await mkdir(workspace);
  await mkdir(daemon, { recursive: true });
  await mkdir(path.join(root, "runtime"));
  await cp(new URL("./workspace-safe-read.mjs", import.meta.url), path.join(root, "runtime/workspace-safe-read.mjs"));
  await cp(path.join(source, "package.json"), path.join(root, "upstream/package.json"));
  await symlink(path.join(source, "node_modules"), path.join(root, "upstream/node_modules"), "junction");
  await symlink(path.join(source, "dist/shared"), path.join(root, "upstream/dist/shared"), "junction");
  const original = await readFile(path.join(source, "dist/daemon/project-plugins.js"), "utf8");
  await writeFile(path.join(daemon, "project-plugins.js"), adaptOhMyGameWorkspaceProjectPlugins(original));
  const manifest = JSON.stringify({ type: "general", plugins: {} });
  await writeFile(path.join(workspace, "internal.json"), manifest);
  await writeFile(path.join(root, "external.json"), manifest);
  const link = path.join(workspace, "ohmygame.json");
  try { await symlink(path.join(workspace, "internal.json"), link, "file"); }
  catch (cause) {
    if (cause.code === "EPERM" || cause.code === "EACCES") return t.skip(`file symlink creation unavailable: ${cause.code}`);
    throw cause;
  }
  const { readProjectFile } = await import(pathToFileURL(path.join(daemon, "project-plugins.js")).href);
  assert.equal((await readProjectFile(workspace)).file.type, "general");
  await rm(link);
  await symlink(path.join(root, "external.json"), link, "file");
  await assert.rejects(readProjectFile(workspace), { code: "OHMYGAME_WORKSPACE_PATH_UNSAFE" });
});
