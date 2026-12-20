import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { adaptOhMyGameLazyAssetLibrary } from "./build-lazy-project-overlay.mjs";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const source = path.join(repo, "apps/pi-web/runtime/ohmygame-source/f353687d74adb31044cbeaae5d7a16615be24253");

test("fixed upstream Library loads its index without asset reads or writes and enriches exact assets on demand", { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-own-lazy-library-"));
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
  await cp(new URL("./lazy-project-authority.mjs", import.meta.url), path.join(root, "runtime/lazy-project-authority.mjs"));
  const file = path.join(daemon, "asset-library.js"), adapted = adaptOhMyGameLazyAssetLibrary(await readFile(file, "utf8"));
  assert.throws(() => adaptOhMyGameLazyAssetLibrary(adapted), /Pinned lazy-project/u);
  await writeFile(file, adapted);
  const files = path.join(data, "library/files");
  await mkdir(files, { recursive: true });
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aU0AAAAASUVORK5CYII=", "base64");
  for (const id of ["asset-a", "asset-b"]) await writeFile(path.join(files, `${id}.png`), image);
  const outside = path.join(root, "outside"); await mkdir(outside);
  await symlink(outside, path.join(files, "asset-c.png"), "junction");
  const assets = ["asset-a", "asset-b", "asset-c"].map((id) => ({ id, name: `${id}.png`, size: image.length, mediaType: "image", contentType: "image/png", createdAt: "2026-01-01T00:00:00.000Z" }));
  const metadata = JSON.stringify({ version: 1, assets, sources: {} });
  await writeFile(path.join(data, "library/assets.json"), metadata);
  const baselineData = path.join(root, "baseline");
  await mkdir(path.join(baselineData, "library"), { recursive: true });
  await writeFile(path.join(baselineData, "library/assets.json"), metadata);
  await symlink(files, path.join(baselineData, "library/files"), "junction");
  const original = await import(pathToFileURL(path.join(source, "dist/daemon/asset-library.js")).href);
  const eagerLibrary = new original.AssetLibrary(baselineData);
  await eagerLibrary.load();
  assert.equal(eagerLibrary.get("asset-a").width, 1, "fixed upstream eagerly reads old media dimensions");
  assert.notEqual(await readFile(path.join(baselineData, "library/assets.json"), "utf8"), metadata, "fixed upstream rewrites the index at startup");
  const scope = { mayMaintain: false };
  globalThis.__PI_OWN_OHMYGAME_LAZY_PROJECTS__ = new Proxy({
    currentScope: () => scope,
    withLibraryMaintenance: async (owner, id, operation) => {
      if (owner !== scope || !owner.mayMaintain || id !== "asset-a") throw new Error("Host denied Library maintenance");
      return operation();
    },
  }, { get: (target, property) => target[property] ?? (() => { throw new Error(`Unexpected authority call: ${String(property)}`); }) });
  const { AssetLibrary } = await import(pathToFileURL(file).href);
  const library = new AssetLibrary(data);
  await library.load();
  assert.equal(await readFile(path.join(data, "library/assets.json"), "utf8"), metadata);
  assert.deepEqual(library.list().map((asset) => asset.width), [undefined, undefined, undefined]);
  assert.equal(library.list()[0].origin, "unknown", "legacy optional fields remain normalized in memory");
  const [first, same, other] = await Promise.all([library.content("asset-a"), library.content("asset-a"), library.content("asset-b")]);
  assert.equal(first.asset.width, 1);
  assert.equal(same.asset.width, 1);
  assert.equal(other.asset.height, 1);
  await assert.rejects(library.content("asset-c"), /Unsafe Library asset/u);
  assert.equal(await readFile(path.join(data, "library/assets.json"), "utf8"), metadata, "read access never persists enrichment");
  const added = await library.add("new.png", image);
  assert.equal(added.width, 1, "new uploads keep upstream dimensions");
  const afterUpload = JSON.parse(await readFile(path.join(data, "library/assets.json"), "utf8"));
  assert.equal(afterUpload.assets.find((asset) => asset.id === "asset-b").width, undefined, "an unrelated upload does not persist other cached dimensions");
  await assert.rejects(library.maintainDimensions("asset-a"), /Host denied/u);
  scope.mayMaintain = true;
  await library.maintainDimensions("asset-a");
  const persisted = JSON.parse(await readFile(path.join(data, "library/assets.json"), "utf8"));
  assert.equal(persisted.assets.find((asset) => asset.id === "asset-a").width, 1);
  assert.equal(persisted.assets.find((asset) => asset.id === "asset-b").width, undefined, "other read-only assets are not persisted by this grant");
  assert.equal(library.get("asset-b").width, 1, "in-memory details stay available to the current list");
  const emptyData = path.join(root, "empty-data"); await mkdir(emptyData);
  const empty = new AssetLibrary(emptyData); await empty.load();
  await assert.rejects(readFile(path.join(emptyData, "library/assets.json")), { code: "ENOENT" });
  assert.equal((await empty.add("first.png", image)).width, 1, "first upload creates the Library directory on demand");
});
