import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import test from "node:test";
import { createBundledPluginIndex, createBundledPluginProvider } from "./bundled-plugin-index.mjs";
import { BUNDLED_ORIGIN_FORMAT, createBundledPluginStoreCodec, createBundledPluginStorePreparation } from "./bundled-plugin-store.mjs";
import { adaptOhMyGameBundledPluginApp, adaptOhMyGameBundledPluginIndex,
  adaptOhMyGameBundledPluginServices, adaptOhMyGameBundledNativePlugins,
  adaptOhMyGameBundledPluginUiServer, adaptOhMyGameBundledProjectTypes, adaptOhMyGameBundledPluginIcons } from "./build-bundled-index-overlay.mjs";
import { createPortableModeFileIntegrity } from "../../../apps/pi-web/lib/portable-mode-file-integrity.mjs";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const source = path.join(repo, "apps/pi-web/runtime/ohmygame-source/f353687d74adb31044cbeaae5d7a16615be24253");
const daemon = path.join(source, "dist/daemon");
const upstream = await import(pathToFileURL(path.join(daemon, "plugin-index.js")).href);

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "pi-own-bundled-index-"));
  const old = globalThis.__PI_OWN_OHMYGAME_BUNDLED__;
  t.after(async () => {
    if (old === undefined) delete globalThis.__PI_OWN_OHMYGAME_BUNDLED__;
    else globalThis.__PI_OWN_OHMYGAME_BUNDLED__ = old;
    const local = path.relative(os.tmpdir(), directory);
    assert.ok(local && !path.isAbsolute(local) && !local.startsWith(".."));
    await rm(directory, { recursive: true, force: true });
  });
  const staged = path.join(directory, "upstream"), plugins = path.join(staged, "plugins");
  await mkdir(plugins, { recursive: true });
  for (const name of ["game-studio", "tiled", "godot"]) await cp(path.join(source, "plugins", name), path.join(plugins, name), { recursive: true });
  await cp(path.join(source, "dist"), path.join(staged, "dist"), { recursive: true });
  await cp(path.join(source, "package.json"), path.join(staged, "package.json"));
  await symlink(path.join(source, "node_modules"), path.join(staged, "node_modules"), "junction");
  await symlink(path.join(source, "packages"), path.join(staged, "packages"), "junction");
  const transforms = {
    "app.js": adaptOhMyGameBundledPluginApp,
    "plugin-index.js": adaptOhMyGameBundledPluginIndex,
    "plugin-services.js": adaptOhMyGameBundledPluginServices,
    "native-plugins.js": adaptOhMyGameBundledNativePlugins,
    "plugin-ui-server.js": adaptOhMyGameBundledPluginUiServer,
    "project-types.js": adaptOhMyGameBundledProjectTypes,
    "plugin-icons.js": adaptOhMyGameBundledPluginIcons,
  };
  for (const [name, transform] of Object.entries(transforms)) {
    const file = path.join(staged, "dist/daemon", name);
    const original = await readFile(file, "utf8");
    const adapted = transform(original);
    assert.throws(() => transform(adapted), /Pinned/u);
    await writeFile(file, adapted);
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe", windowsHide: true });
  }
  const prepared = await createBundledPluginIndex({ bundledDirectory: plugins, indexPluginPackage: upstream.indexPluginPackage });
  const records = new Map();
  const collect = async (directory) => {
    for (const child of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, child.name);
      if (child.isDirectory()) await collect(file);
      else {
        const bytes = await readFile(file), relative = path.relative(staged, file).replaceAll("\\", "/");
        records.set(relative, { path: relative, bytes: bytes.length, contentHash: `sha256:${createHash("sha256").update(bytes).digest("hex")}` });
      }
    }
  };
  await collect(plugins);
  const integrity = createPortableModeFileIntegrity({ packageRoot: staged, packageContentHash: `sha256:${"b".repeat(64)}` }, (relative) => records.get(relative));
  const readVerifiedFile = (file) => integrity.readVerifiedFile(file);
  let verifications = 0;
  globalThis.__PI_OWN_OHMYGAME_BUNDLED__ = createBundledPluginProvider({ bundledDirectory: plugins,
    packageContentHash: `sha256:${"b".repeat(64)}`,
    readVerifiedIndex: () => prepared, readVerifiedFile, indexPluginPackage: async (root) => { verifications++; return upstream.indexPluginPackage(root); } });
  const adapted = await import(pathToFileURL(path.join(staged, "dist/daemon/plugin-services.js")).href);
  const original = await import(pathToFileURL(path.join(daemon, "plugin-services.js")).href);
  return { directory, plugins, prepared, adapted, original, integrity, readVerifiedFile, verifications: () => verifications };
}

test("pinned upstream cold startup uses the authenticated prepared index and keeps defaults and choices", { timeout: 45_000 }, async (t) => {
  const f = await fixture(t);
  const seedDir = path.join(f.directory, "seed");
  const seed = new f.original.PluginServices({ directory: seedDir, bundled: f.plugins, bundledOff: f.original.BUNDLED_PLUGINS_OFF });
  await seed.ready();
  assert.equal(seed.onInEveryProject("ohmygame/tiled"), false);
  assert.equal(seed.onInEveryProject("ohmygame/game-studio"), true);
  await seed.setEveryProject("ohmygame/tiled", true);
  await seed.setEveryProject("ohmygame/game-studio", false);
  const installed = path.join(f.directory, "separately-installed");
  await cp(path.join(source, "plugins", "blender"), installed, { recursive: true });
  assert.equal((await seed.index.add(installed)).ok, true);
  await seed.close();
  const baselineDir = path.join(f.directory, "baseline"), adaptedDir = path.join(f.directory, "adapted");
  await cp(seedDir, baselineDir, { recursive: true });
  await cp(seedDir, adaptedDir, { recursive: true });
  const base = new f.original.PluginServices({ directory: baselineDir, bundled: f.plugins, bundledOff: f.original.BUNDLED_PLUGINS_OFF });
  const next = new f.adapted.PluginServices({ directory: adaptedDir, bundled: f.plugins, bundledOff: f.adapted.BUNDLED_PLUGINS_OFF });
  t.after(async () => { await base.close(); await next.close(); });
  await base.ready();
  const folder = path.join(f.plugins, "game-studio"), hidden = path.join(f.directory, "unavailable-package");
  await rename(folder, hidden);
  try { await next.ready(); } finally { await rename(hidden, folder); }
  assert.equal(f.verifications(), 0, "startup must not recursively read any bundled package");
  const state = (service) => service.index.entries().map(({ id, version, digest }) => ({ id, version, digest, every: service.onInEveryProject(id), grant: service.grants.plugin(id) }));
  assert.deepEqual(state(next), state(base));
  assert.equal(next.onInEveryProject("ohmygame/tiled"), true);
  assert.equal(next.onInEveryProject("ohmygame/game-studio"), false);
  assert.ok(next.index.get("ohmygame/blender"), "user-installed plugins stay registered");
});

test("only a used plugin is verified and a valid same-version file alteration fails visibly", { timeout: 45_000 }, async (t) => {
  const f = await fixture(t);
  const service = new f.adapted.PluginServices({ directory: path.join(f.directory, "store"), bundled: f.plugins, bundledOff: f.adapted.BUNDLED_PLUGINS_OFF });
  t.after(() => service.close());
  await service.ready();
  assert.equal(f.verifications(), 0);
  const entry = service.index.get("ohmygame/game-studio");
  assert.deepEqual(await Promise.all([
    globalThis.__PI_OWN_OHMYGAME_BUNDLED__.verifyIfBundled(entry),
    globalThis.__PI_OWN_OHMYGAME_BUNDLED__.verifyIfBundled(entry),
  ]), [true, true]);
  assert.equal(f.verifications(), 1);
  assert.equal(await service.index.verify(entry.id, entry.version), true);
  assert.equal(f.verifications(), 1, "unchanged package identity must reuse verification without hashing its contents again");
  const skill = path.join(entry.root, entry.skills[0].path);
  const before = await stat(skill), altered = await readFile(skill);
  altered[altered.length - 1] = altered.at(-1) === 10 ? 32 : 33;
  await writeFile(skill, altered);
  await utimes(skill, before.atime, before.mtime);
  await assert.rejects(service.index.verify(entry.id, entry.version), /integrity verification/u);
  await assert.rejects(service.everyProjectSkills({ type: "general" }), /integrity verification/u);
  assert.equal(service.index.get(entry.id, entry.version).digest, entry.digest, "tampering must not replace the trusted digest");
});

test("prepared index refuses unverifiable bytes and fails closed on altered index identity", { timeout: 45_000 }, async (t) => {
  const f = await fixture(t);
  const bad = createBundledPluginProvider({ bundledDirectory: f.plugins, readVerifiedIndex: () => "not verified bytes", readVerifiedFile: f.readVerifiedFile, indexPluginPackage: upstream.indexPluginPackage });
  await assert.rejects(bad.entries(f.plugins), /verified bundled plugin index bytes/u);
  const provider = globalThis.__PI_OWN_OHMYGAME_BUNDLED__;
  const [entry] = await provider.entries(f.plugins);
  await assert.rejects(provider.verifyIfBundled({ ...entry, digest: "0".repeat(64) }), (error) => error.code === "BUNDLED_PLUGIN_INTEGRITY" && /identity changed/u.test(error.cause?.message));
  await assert.rejects(provider.entries(path.join(f.directory, "other")), /does not match/u);
});

test("a short junction preserves verified plugin access and rejects retargeting or linked plugin roots", { timeout: 45_000 }, async (t) => {
  const f = await fixture(t);
  const physicalPackage = path.join(f.directory, "upstream"), alias = path.join(f.directory, "short-view");
  await symlink(physicalPackage, alias, process.platform === "win32" ? "junction" : "dir");
  const plugins = path.join(alias, "plugins");
  const relative = "plugins/game-studio/skills/game-studio/SKILL.md";
  const original = await readFile(path.join(alias, ...relative.split("/")));
  const asset = { path: relative, bytes: original.length, contentHash: `sha256:${createHash("sha256").update(original).digest("hex")}` };
  const host = createPortableModeFileIntegrity({ packageRoot: alias, packageContentHash: `sha256:${"c".repeat(64)}` },
    (name) => name === relative ? asset : undefined);
  const provider = createBundledPluginProvider({ bundledDirectory: plugins, readVerifiedIndex: () => f.prepared,
    readVerifiedFile: (absolute) => host.readVerifiedFile(absolute), indexPluginPackage: upstream.indexPluginPackage });
  const entry = (await provider.entries(plugins)).find((item) => item.id === "ohmygame/game-studio");
  assert.ok(entry);
  assert.equal(await provider.verifyIfBundled(entry), true);
  assert.deepEqual(await provider.readFileIfBundled(entry, "./skills/game-studio/SKILL.md"), original);

  const replacement = path.join(f.directory, "replacement");
  await mkdir(path.join(replacement, "plugins"), { recursive: true });
  await cp(path.join(f.plugins, "game-studio"), path.join(replacement, "plugins/game-studio"), { recursive: true });
  await unlink(alias);
  await symlink(replacement, alias, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(provider.entries(plugins), /changed after authorization/u);
  await assert.rejects(provider.verifyIfBundled(entry), (error) => error.code === "BUNDLED_PLUGIN_INTEGRITY");
  await assert.rejects(provider.readFileIfBundled(entry, "./skills/game-studio/SKILL.md"), (error) => error.code === "BUNDLED_PLUGIN_INTEGRITY");

  const linkedRoot = path.join(f.directory, "linked-plugins");
  await mkdir(linkedRoot);
  await symlink(path.join(f.plugins, "game-studio"), path.join(linkedRoot, "game-studio"), process.platform === "win32" ? "junction" : "dir");
  const linked = createBundledPluginProvider({ bundledDirectory: linkedRoot, readVerifiedIndex: () => f.prepared,
    readVerifiedFile: f.readVerifiedFile, indexPluginPackage: upstream.indexPluginPackage });
  const linkedEntry = (await linked.entries(linkedRoot)).find((item) => item.id === "ohmygame/game-studio");
  await assert.rejects(linked.verifyIfBundled(linkedEntry), (error) => error.code === "BUNDLED_PLUGIN_INTEGRITY");
  await assert.rejects(linked.readFileIfBundled(linkedEntry, "./skills/game-studio/SKILL.md"), (error) => error.code === "BUNDLED_PLUGIN_INTEGRITY");
});

test("real upstream restart survives destruction of a temporary execution junction without persisting aliases", { timeout: 45_000 }, async (t) => {
  const f = await fixture(t);
  const packageHash = `sha256:${"b".repeat(64)}`;
  const firstView = path.join(f.directory, "first-view");
  const secondView = path.join(f.directory, "second-view");
  const physicalPackage = path.join(f.directory, "upstream");
  const store = path.join(f.directory, "restart-store");
  const provider = (view) => createBundledPluginProvider({ packageContentHash: packageHash, bundledDirectory: path.join(view, "plugins"), readVerifiedIndex: () => f.prepared,
    readVerifiedFile: (file) => f.readVerifiedFile(path.join(physicalPackage, path.relative(view, file))), indexPluginPackage: upstream.indexPluginPackage });
  await symlink(physicalPackage, firstView, process.platform === "win32" ? "junction" : "dir");
  globalThis.__PI_OWN_OHMYGAME_BUNDLED__ = provider(firstView);
  const first = new f.adapted.PluginServices({ directory: store, bundled: path.join(firstView, "plugins") });
  await first.ready();
  assert.ok(first.index.get("ohmygame/game-studio").root.startsWith(firstView), "runtime Node paths must remain short");
  const saved = JSON.parse(await readFile(path.join(store, "index.json"), "utf8"));
  assert.ok(saved.entries.every((entry) => entry.root.startsWith(f.plugins) && !entry.root.startsWith(firstView)));
  assert.ok(saved.entries.every((entry) => entry.piOwnBundledOrigin?.format === BUNDLED_ORIGIN_FORMAT && entry.piOwnBundledOrigin.packageContentHash === packageHash));
  await first.close();
  await unlink(firstView);
  await assert.rejects(stat(firstView), (error) => error.code === "ENOENT");
  await symlink(physicalPackage, secondView, process.platform === "win32" ? "junction" : "dir");
  globalThis.__PI_OWN_OHMYGAME_BUNDLED__ = provider(secondView);
  const second = new f.adapted.PluginServices({ directory: store, bundled: path.join(secondView, "plugins") });
  try {
    await second.ready();
    const current = second.index.get("ohmygame/game-studio");
    assert.ok(current.root.startsWith(secondView));
    assert.equal(await second.index.verify(current.id, current.version), true);
    assert.ok((await globalThis.__PI_OWN_OHMYGAME_BUNDLED__.readFileIfBundled(current, "./skills/game-studio/SKILL.md")).length > 0);
    const restarted = JSON.parse(await readFile(path.join(store, "index.json"), "utf8"));
    assert.deepEqual(restarted, saved);
  } finally { await second.close(); await unlink(secondView); }
});

test("vanished unmarked aliases need independent Host source proof and preparation fails atomically", { timeout: 45_000 }, async (t) => {
  const f = await fixture(t);
  const hash = `sha256:${"b".repeat(64)}`;
  const old = path.join(f.directory, "gone-old-view", "plugins");
  const prepared = JSON.parse(f.prepared.toString("utf8"));
  const legacy = { schema: 2, entries: prepared.entries.map((entry) => ({ ...entry, root: path.join(old, entry.root) })) };
  const data = path.join(f.directory, "mode-data"), store = path.join(data, "plugin-store");
  await mkdir(store, { recursive: true });
  const file = path.join(store, "index.json");
  await writeFile(file, JSON.stringify(legacy));
  const original = await readFile(file);
  const options = { dataDirectory: data, packageContentHash: hash, physicalBundledDirectory: f.plugins, readVerifiedIndex: () => f.prepared };
  const unproven = createBundledPluginStorePreparation(options);
  await assert.rejects(unproven(), (error) => error.code === "BUNDLED_PLUGIN_STORE_UNCONFIRMED" && error.diagnostics.every((entry) => entry.code === "BUNDLED_SOURCE_UNCONFIRMED"));
  assert.deepEqual(await readFile(file), original);
  const proven = createBundledPluginStorePreparation({ ...options, legacySources: [{ packageContentHash: hash, bundledDirectory: old }] });
  assert.deepEqual(await proven(), { changed: true, diagnostics: [] });
  const rebound = JSON.parse(await readFile(file, "utf8"));
  assert.ok(rebound.entries.every((entry) => entry.root.startsWith(f.plugins) && entry.piOwnBundledOrigin.packageContentHash === hash));
  assert.deepEqual(await proven(), { changed: false, diagnostics: [] });
  const wrongPackage = createBundledPluginStoreCodec({ packageContentHash: hash, physicalBundledDirectory: f.plugins, readVerifiedIndex: () => f.prepared,
    legacySources: [{ packageContentHash: `sha256:${"c".repeat(64)}`, bundledDirectory: old }] });
  await assert.rejects(wrongPackage.project(legacy, {}, { forPersistence: true }), (error) => error.code === "BUNDLED_PLUGIN_STORE_UNCONFIRMED");
});

test("explicit external sources, forged bundled metadata and cross-package markers never gain bundled authority", { timeout: 45_000 }, async (t) => {
  const f = await fixture(t);
  const hash = `sha256:${"b".repeat(64)}`;
  const prepared = JSON.parse(f.prepared.toString("utf8"));
  const selected = prepared.entries[0];
  const external = path.join(f.directory, "external-development");
  await cp(path.join(f.plugins, selected.root), external, { recursive: true });
  const document = { schema: 2, entries: [{ ...selected, root: external }] };
  const origins = { [`${selected.id}@${selected.version}`]: { type: "development", folder: external } };
  const codec = createBundledPluginStoreCodec({ packageContentHash: hash, physicalBundledDirectory: f.plugins, readVerifiedIndex: () => f.prepared });
  const projected = await codec.project(document, origins, { forPersistence: true });
  assert.deepEqual(projected.document, document);
  assert.equal(projected.externalIds.has(selected.id), true);
  const marker = { format: BUNDLED_ORIGIN_FORMAT, packageContentHash: hash, folder: selected.root, digest: selected.digest };
  await assert.rejects(codec.project({ schema: 2, entries: [{ ...document.entries[0], piOwnBundledOrigin: marker }] }, origins, { forPersistence: true }), (error) => error.diagnostics.some((item) => item.code === "BUNDLED_EXTERNAL_ORIGIN_CONFLICT"));
  const canonical = { ...selected, root: path.join(f.plugins, selected.root), piOwnBundledOrigin: marker };
  await assert.rejects(codec.project({ schema: 2, entries: [{ ...canonical, piOwnBundledOrigin: { ...marker, packageContentHash: `sha256:${"c".repeat(64)}` } }] }), (error) => error.diagnostics.some((item) => item.code === "BUNDLED_PACKAGE_ORIGIN_MISMATCH"));
  await assert.rejects(codec.project({ schema: 2, entries: [{ ...canonical, strings: { en: { displayName: "forged" } } }] }), (error) => error.diagnostics.some((item) => item.code === "BUNDLED_PLUGIN_METADATA_MISMATCH"));
  const store = path.join(f.directory, "external-store");
  await mkdir(store);
  await writeFile(path.join(store, "index.json"), JSON.stringify(document));
  await writeFile(path.join(store, "origins.json"), JSON.stringify(origins));
  const service = new f.adapted.PluginServices({ directory: store, bundled: f.plugins });
  try { await service.ready(); assert.equal(service.index.get(selected.id, selected.version).root, external); }
  finally { await service.close(); }
});

test("the Host package identity authenticates index bytes and a corrupt index blocks startup", { timeout: 45_000 }, async (t) => {
  const f = await fixture(t);
  const file = path.join(f.directory, "upstream", "pi-own-bundled-plugins.json");
  await writeFile(file, f.prepared);
  const contentHash = `sha256:${createHash("sha256").update(f.prepared).digest("hex")}`;
  const integrity = createPortableModeFileIntegrity({ packageRoot: f.directory, packageContentHash: `sha256:${"a".repeat(64)}` },
    (relative) => relative === "upstream/pi-own-bundled-plugins.json" ? { path: relative, bytes: f.prepared.length, contentHash } : undefined);
  const verified = () => integrity.readVerifiedFile(file);
  const provider = createBundledPluginProvider({ bundledDirectory: f.plugins, readVerifiedIndex: verified, readVerifiedFile: f.readVerifiedFile, indexPluginPackage: upstream.indexPluginPackage });
  assert.equal((await provider.entries(f.plugins)).length, 3);
  const corrupt = Buffer.from(f.prepared);
  corrupt[10] ^= 1;
  await writeFile(file, corrupt);
  globalThis.__PI_OWN_OHMYGAME_BUNDLED__ = createBundledPluginProvider({ packageContentHash: `sha256:${"a".repeat(64)}`, bundledDirectory: f.plugins, readVerifiedIndex: verified, readVerifiedFile: f.readVerifiedFile, indexPluginPackage: upstream.indexPluginPackage });
  const service = new f.adapted.PluginServices({ directory: path.join(f.directory, "bad-store"), bundled: f.plugins });
  t.after(() => service.close());
  await assert.rejects(service.ready(), /tampered/u);
});

test("a verified index failure rejects the real Fastify ready hook", { timeout: 45_000 }, async (t) => {
  const f = await fixture(t);
  globalThis.__PI_OWN_OHMYGAME_BUNDLED__ = createBundledPluginProvider({ bundledDirectory: f.plugins,
    packageContentHash: `sha256:${"b".repeat(64)}`,
    readVerifiedIndex: () => { throw new Error("injected verified index failure"); },
    readVerifiedFile: f.readVerifiedFile, indexPluginPackage: upstream.indexPluginPackage });
  const { createApp } = await import(pathToFileURL(path.join(f.directory, "upstream/dist/daemon/app.js")).href);
  const app = createApp({ dataDirectory: path.join(f.directory, "data"), bundledPluginsDirectory: f.plugins, accessToken: "test" });
  t.after(async () => {
    try { await app.close(); }
    catch (error) { if (!/injected verified index failure/u.test(error.message)) throw error; }
  });
  await assert.rejects(app.ready(), /injected verified index failure/u);
});

test("an old bundled package that disappeared is removed without dropping separately installed plugins", { timeout: 45_000 }, async (t) => {
  const f = await fixture(t);
  const old = path.join(f.directory, "old-plugins"), data = path.join(f.directory, "old-store");
  await mkdir(old);
  await cp(path.join(source, "plugins", "aseprite"), path.join(old, "aseprite"), { recursive: true });
  const seeded = new f.original.PluginServices({ directory: data, bundled: old });
  await seeded.ready();
  assert.ok(seeded.index.get("ohmygame/aseprite"));
  await seeded.close();
  await rm(old, { recursive: true });
  const service = new f.adapted.PluginServices({ directory: data, bundled: f.plugins });
  t.after(() => service.close());
  await service.ready();
  assert.equal(f.verifications(), 0);
  assert.equal(service.index.get("ohmygame/aseprite"), undefined);
  assert.ok(service.index.get("ohmygame/game-studio"));
});

test("real plugin UI server rejects modified assets instead of serving them", { timeout: 45_000 }, async (t) => {
  const f = await fixture(t);
  const service = new f.adapted.PluginServices({ directory: path.join(f.directory, "store"), bundled: f.plugins });
  await service.ready();
  const { startPluginUiServer } = await import(pathToFileURL(path.join(f.directory, "upstream/dist/daemon/plugin-ui-server.js")).href);
  const server = await startPluginUiServer({ index: service.index, sdkDirectory: path.join(f.directory, "unused") });
  t.after(async () => { await server.close(); await service.close(); });
  const entry = service.index.get("ohmygame/game-studio");
  const url = `${server.url}/${entry.id}/${entry.version}/${entry.manifest.icon.replace(/^\.\//u, "")}`;
  assert.equal((await fetch(url)).status, 200);
  const first = f.integrity.stats();
  assert.equal((await fetch(url)).status, 200);
  assert.equal(f.integrity.stats().hashOperations, first.hashOperations, "unchanged icon bytes reuse Host verification");
  assert.equal(f.verifications(), 0, "requesting an icon does not scan the entire package");
  const icon = path.join(entry.root, entry.manifest.icon);
  await writeFile(icon, `${await readFile(icon, "utf8")}\n<!-- modified -->\n`);
  const errors = [], previous = console.error;
  console.error = (...args) => errors.push(args);
  try { assert.equal((await fetch(url)).status, 500); } finally { console.error = previous; }
  assert.match(String(errors[0]?.[0]), /integrity verification failed/u);
});

test("pinned icon reader uses one verified file and reuses its content identity", { timeout: 45_000 }, async (t) => {
  const f = await fixture(t);
  const service = new f.adapted.PluginServices({ directory: path.join(f.directory, "store"), bundled: f.plugins });
  t.after(() => service.close());
  await service.ready();
  const { readPluginIconAsset } = await import(pathToFileURL(path.join(f.directory, "upstream/dist/daemon/plugin-icons.js")).href);
  const entry = service.index.get("ohmygame/game-studio");
  const icon = { type: "asset", path: entry.manifest.icon };
  assert.equal((await readPluginIconAsset(entry.root, icon)).mediaType, "image/svg+xml");
  const first = f.integrity.stats();
  await readPluginIconAsset(entry.root, icon);
  assert.equal(f.verifications(), 0);
  assert.equal(f.integrity.stats().hashOperations, first.hashOperations);
  const file = path.join(entry.root, icon.path);
  await writeFile(file, `${await readFile(file, "utf8")}\n<!-- modified -->\n`);
  await assert.rejects(readPluginIconAsset(entry.root, icon), (error) => error.code === "BUNDLED_PLUGIN_INTEGRITY");
});

test("a modified project template is rejected before project metadata or template writes", { timeout: 45_000 }, async (t) => {
  const f = await fixture(t);
  const service = new f.adapted.PluginServices({ directory: path.join(f.directory, "store"), bundled: f.plugins });
  t.after(() => service.close());
  await service.ready();
  const { createTypedProject } = await import(pathToFileURL(path.join(f.directory, "upstream/dist/daemon/project-types.js")).href);
  const entry = service.index.get("ohmygame/godot");
  const template = path.join(entry.root, "templates/godot-game/main.gd");
  const working = path.join(f.directory, "working-project");
  await createTypedProject({ folder: working, type: "ohmygame/godot:godot-game", name: "Game", services: service });
  assert.deepEqual(await readFile(path.join(working, "main.gd")), await readFile(template));
  assert.ok(f.integrity.stats().files.some((file) => file.endsWith("/templates/godot-game/main.gd")));
  await writeFile(template, `${await readFile(template, "utf8")}\n# modified\n`);
  const folder = path.join(f.directory, "new-project");
  await assert.rejects(createTypedProject({ folder, type: "ohmygame/godot:godot-game", name: "Game", services: service }), /integrity verification/u);
  assert.deepEqual(await readdir(folder), []);
});
