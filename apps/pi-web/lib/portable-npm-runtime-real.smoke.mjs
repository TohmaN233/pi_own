// Opt-in, offline, isolated validation of real cached portable npm plugins.
// Never executes in the supplied cache or reads agent auth/settings.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statfsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { createJiti } from "jiti";

const option = (name) => process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const log = (value) => console.log(`NPM_REAL_SMOKE:${JSON.stringify(value)}`);
const source = option("source"), resume = option("resume");
assert.ok(source || resume, "Supply an explicitly authorized cache --source or a retained --resume fixture");
const root = resume ? resolve(resume) : mkdtempSync(join(tmpdir(), "p-npm-real-"));
const local = relative(resolve(tmpdir()), root);
assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`) && local.startsWith("p-npm-real-"));
const space = statfsSync(root); assert.ok(space.bavail * space.bsize > 4 * 1024 ** 3, "Need 4 GiB free for the isolated copy and archive");
Object.assign(process.env, { PI_CODING_AGENT_DIR: join(root, "agent"), PI_MODE_PACK_STORE_PATH: join(root, "store.json"),
  PI_LEARNING_HARNESS_DIR: join(root, "harness"), PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"), PI_SKILLS_DIR: join(root, "skills"), PI_OFFLINE: "1" });
for (const key of Object.keys(process.env)) if (/(?:API_KEY|TOKEN|SECRET)$/iu.test(key)) delete process.env[key];
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const installer = await jiti.import("./portable-mode-package-install.ts");
const registry = await jiti.import("./portable-mode-pack-registry.ts");
const { createPortableModePackage } = await jiti.import("../../../packages/mode-pack-host/src/portable-mode-package.ts");
const { storedPackage } = await jiti.import("../../../packages/mode-pack-host/test/portable-mode-package-fixture.mjs");
if (!existsSync(join(root, "identity.json"))) {
  const started = performance.now(), copied = join(root, "source");
  if (!existsSync(copied)) { mkdirSync(copied);
  for (const name of ["node_modules", "package.json", "package-lock.json", ".portable-install.json"]) {
    cpSync(join(resolve(source), name), join(copied, name), { recursive: name === "node_modules", force: false, errorOnExist: true });
  }
  }
  log({ phase: "copied", root, elapsedMs: performance.now() - started });
  const marker = JSON.parse(readFileSync(join(copied, ".portable-install.json"), "utf8"));
  const { packPortableOfflineRuntime } = await jiti.import("./portable-mode-offline-runtime.ts");
  const tar = join(root, "runtime.tar.gz"); if (!existsSync(tar)) await packPortableOfflineRuntime(copied, tar);
  const record = (path, bytes) => ({ path, bytes: bytes.length, contentHash: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, base64: bytes.toString("base64") });
  const html = record("index.html", Buffer.from("<html>private npm validation</html>")), payload = record("payload/npm.tar.gz", readFileSync(tar));
  const resources = marker.dependencies.filter((pin) => ["pi-permission-system", "pi-lsp-extension", "pi-mcp-adapter"].includes(pin.package))
    .map((pin) => ({ kind: "extension", id: pin.package, delivery: "system-instruction", contentHash: `sha256:${createHash("sha256").update(pin.package).digest("hex")}`,
      source: { type: "npm", ...pin } }));
  // The real package parser supplies the fixture's complete, valid definition.
  const archive = createPortableModePackage({ definition: storedPackage().definition, resources, files: [html, payload],
    frontend: { entry: html.path, assets: [{ path: html.path, bytes: html.bytes, contentHash: html.contentHash }] }, projectCapabilities: [],
    targetPlatform: { os: process.platform, arch: process.arch }, externalDependencies: [],
    offlineRuntime: { archivePath: payload.path, dependencies: marker.dependencies, nodeModulesHash: marker.nodeModulesHash } });
  await installer.ensurePortableModePackageArchive(archive);
  writeFileSync(process.env.PI_MODE_PACK_STORE_PATH, JSON.stringify({ histories: { [archive.definition.modePackId]: [{ packageContentHash: archive.packageContentHash }] } }));
  writeFileSync(join(root, "identity.json"), JSON.stringify({ packageContentHash: archive.packageContentHash }));
  log({ phase: "archive-authenticated", root, packageContentHash: archive.packageContentHash, elapsedMs: performance.now() - started });
}
const identity = JSON.parse(readFileSync(join(root, "identity.json"), "utf8"));
const archive = registry.readPortableModePackageManifest(identity.packageContentHash);
assert.ok(archive && registry.isCurrentStoredPortableManifest(archive));
const selection = { resources: archive.resources.map((item) => ({ kind: item.kind, id: item.id, enabled: true })) };
const started = performance.now();
const runtime = await installer.ensurePortableModePackageInstalled(archive, selection, { experimentalOnUseIntegrity: true });
log({ phase: "installed", root, runtime, elapsedMs: performance.now() - started, peakRssMiB: process.resourceUsage().maxRSS / 1024 });
writeFileSync(join(root, "runtime.json"), JSON.stringify({ runtime, selection, packageContentHash: archive.packageContentHash }));
if (option("phase") === "prepare") process.exit(0);
// Factory evaluation is strictly offline and cannot start external processes,
// native addons or listeners. Server protocol tests use a separate child.
const deny = () => { throw new Error("Offline real-plugin factory probe denied network/process/native activity"); };
globalThis.fetch = deny;
const { syncBuiltinESMExports } = await import("node:module");
const net = process.getBuiltinModule("node:net"), tls = process.getBuiltinModule("node:tls"), child = process.getBuiltinModule("node:child_process");
net.Socket.prototype.connect = deny; net.Server.prototype.listen = deny; tls.connect = deny;
child.ChildProcess.prototype.spawn = deny; process.dlopen = deny; syncBuiltinESMExports();
const cwd = join(root, "project"); mkdirSync(cwd, { recursive: true });
// These selected factories do not make model calls or dispatch browser tools.
// Stdio servers are tested separately with an exact trusted Node invocation.
const sdk = await import("@earendil-works/pi-coding-agent");
const { loadModeExtensions, permissionStateEnvironmentForExtension } = await jiti.import("./mode-extension-loader.ts");
const selected = option("selected")?.split(",") ?? archive.resources.map((item) => item.id);
const paths = archive.resources.filter((item) => selected.includes(item.id)).map((item) => join(runtime, "node_modules", item.source.package, item.source.entries[0]));
const permission = paths.find((path) => path.includes("pi-permission-system"));
if (permission) {
  const env = permissionStateEnvironmentForExtension(permission, "custom.npm-smoke");
  assert.ok(env.PI_PERMISSION_SYSTEM_CONFIG_PATH.startsWith(join(root, "agent")) && !env.PI_PERMISSION_SYSTEM_CONFIG_PATH.startsWith(runtime));
  mkdirSync(dirname(env.PI_PERMISSION_SYSTEM_CONFIG_PATH), { recursive: true });
  writeFileSync(env.PI_PERMISSION_SYSTEM_CONFIG_PATH, JSON.stringify({ enabled: option("permission-disabled") !== "1", debug: false, yoloMode: false, forwardedPromptTimeoutSeconds: 30 }));
}
const result = await loadModeExtensions(paths, cwd, sdk.createEventBus(), undefined, archive, "custom.npm-smoke");
log({ phase: "factories", root, errors: result.errors, extensions: result.extensions.map((item) => ({ path: item.path, tools: [...item.tools.keys()], commands: [...item.commands.keys()] })), elapsedMs: performance.now() - started });
assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
assert.equal(result.extensions.length, paths.length);
if (!selected.includes("pi-lsp-extension")) assert.ok(result.extensions.every((item) => !item.tools.has("lsp_hover")));
if (!selected.includes("pi-mcp-adapter")) assert.ok(result.extensions.every((item) => !item.tools.has("mcp")));
if (option("permission-disabled") === "1") assert.equal(result.extensions.find((item) => item.path.includes("pi-permission-system")).commands.size, 0);
assert.equal(Object.hasOwn(globalThis, "__piPermissionSystem"), false);
log({ phase: "passed", root, peakRssMiB: process.resourceUsage().maxRSS / 1024 });
