import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { createJiti } from "jiti";
const selectedModules = process.env.PI_PREPARE_MODE_MODULES?.split(",");
const selected = (id) => !selectedModules || selectedModules.includes("all") || selectedModules.includes(id);

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const web = join(repository, "apps", "pi-web");
const destination = join(web, "runtime", "module-runtimes");
const hostCapabilities = [
  "file-access", "harness-server", "mode-pack-inventory", "mode-pack-store",
  "portable-mode-pack-registry", "portable-mode-pack-service", "request-security",
  "rpc-manager", "session-reader", "bundled-domain-workflows", "course-workflow-tasks",
];
const hostCapabilitySet = new Set(hostCapabilities);

async function copyDomainWorkflowBundles() {
  const source = join(repository, "mode-packs", "domain-workflows");
  const runtimeRoot = resolve(web, "runtime"), target = resolve(runtimeRoot, "domain-workflows");
  const checkedOutput = (path) => {
    const absolute = resolve(path), local = relative(runtimeRoot, absolute);
    if (!local || isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`) || resolve(runtimeRoot, local) !== absolute) throw new Error(`Unsafe bundled Workflow output path: ${path}`);
    let cursor = absolute;
    for (;;) {
      try { if (lstatSync(cursor).isSymbolicLink()) throw new Error(`Linked bundled Workflow output path: ${cursor}`); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      const parent = dirname(cursor); if (parent === cursor) break; cursor = parent;
    }
    return absolute;
  };
  if (!existsSync(join(source, "manifest.json"))) {
    // Generated assets cannot retain a stale bundle when the canonical source is unavailable.
    if (existsSync(target)) rmSync(checkedOutput(target), { recursive: true, force: true });
    process.stderr.write("Bundled domain Workflows unavailable: source manifest has not been exported; no defaults were manufactured.\n");
    return;
  }
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  const { readBundledDomainWorkflows } = await jiti.import(join(web, "lib", "bundled-domain-workflows.ts"));
  const sourceManifest = JSON.parse(readFileSync(join(source, "manifest.json"), "utf8"));
  if (sourceManifest.version !== 1 || !Array.isArray(sourceManifest.workflows)) throw new Error("Invalid source bundled Workflow manifest");
  const selectedWorkflowIds = new Set([...(selected("course-builder") ? ["course-production"] : []), ...(selected("study-research") ? ["study-explanation"] : [])]);
  const selectedManifest = { ...sourceManifest, workflows: !selectedModules || selectedModules.includes("all") ? sourceManifest.workflows : sourceManifest.workflows.filter(entry => selectedWorkflowIds.has(entry.id)) };
  const manifest = Buffer.from(JSON.stringify(selectedManifest));
  mkdirSync(runtimeRoot, { recursive: true });
  const stage = checkedOutput(mkdtempSync(join(runtimeRoot, ".domain-workflows-")));
  try {
    for (const entry of selectedManifest.workflows) {
      if (typeof entry.path !== "string" || !/^[A-Za-z0-9._-]+\.workflow\.json$/u.test(entry.path)) throw new Error("Invalid source bundled Workflow path");
      const bytes = readFileSync(join(source, entry.path));
      if (createHash("sha256").update(bytes).digest("hex") !== entry.sha256) throw new Error(`Bundled Workflow changed during packaging: ${entry.id}`);
      writeFileSync(join(stage, entry.path), bytes);
    }
    writeFileSync(join(stage, "manifest.json"), manifest);
    const staged = await readBundledDomainWorkflows(stage);
    if (staged.length !== selectedManifest.workflows.length) throw new Error("Bundled Workflow manifest changed during packaging");
    if (existsSync(target)) rmSync(checkedOutput(target), { recursive: true, force: true });
    renameSync(stage, checkedOutput(target));
    process.stdout.write(`Bundled domain Workflows: ${staged.length} verified packages copied to Host runtime assets\n`);
  } catch (error) {
    if (existsSync(stage)) rmSync(checkedOutput(stage), { recursive: true, force: true });
    throw error;
  }
}
const modules = [
  { id: "course-builder", extensions: { "course-builder": "course-builder-extension.ts" } },
  { id: "study-research", extensions: {
    "study-research": "study-research-extension.ts",
    "study-visualization": "study-visualization-extension.ts",
    "research-execution": "research-execution-extension.ts",
    "study-results": "study-results-extension.ts",
    "study-manuscript": "study-manuscript-extension.ts",
    "study-assignment": "study-assignment-extension.ts",
  } },
];
function hash(bytes) { return `sha256:${createHash("sha256").update(bytes).digest("hex")}`; }
function slash(path) { return path.replaceAll("\\", "/"); }
const pdfRuntimeImport = "pdfjs-dist/legacy/build/pdf.mjs";

/** This is a package-owned external, not an additional Host/platform capability. */
export function assertPortableRuntimeExternalImports(moduleId, externals, hasPdfRuntime = false) {
  for (const item of externals) {
    if (item.startsWith("node:") || hostCapabilities.some((name) => item === `pi-own-host:${name}`)
      || /^@(?:earendil-works|mariozechner)\/pi-[a-z-]+(?:\/.*)?$/u.test(item)
      || /^[a-z][a-z_]*(?:\/[a-z_]+)?$/u.test(item)
      || moduleId === "course-builder" && hasPdfRuntime && item === pdfRuntimeImport) continue;
    throw new Error(`Portable ${moduleId} runtime has undeclared external module: ${item}`);
  }
}

/** Exact local PDF.js package/data/native closure; no install or arbitrary peers. */
export function stageCoursePdfRuntimeDependencies(stage, { platform = process.platform, arch = process.arch } = {}) {
  const linuxGnu = platform === "linux" && process.report.getReport().header.glibcVersionRuntime;
  if (platform !== process.platform || arch !== process.arch || arch !== "x64" || (platform !== "win32" && !linuxGnu)) {
    throw new Error("Course PDF runtime requires a native win32/x64 or linux/x64 glibc host");
  }
  const nativeCanvas = linuxGnu
    ? { name: "@napi-rs/canvas-linux-x64-gnu", entries: ["package.json", "skia.linux-x64-gnu.node"] }
    : { name: "@napi-rs/canvas-win32-x64-msvc", entries: ["package.json", "skia.win32-x64-msvc.node", "icudtl.dat"] };
  const require = createRequire(join(web, "package.json"));
  const lock = JSON.parse(readFileSync(join(web, "package-lock.json"), "utf8"));
  const packages = [
    { name: "pdfjs-dist", entries: ["package.json", "LICENSE", "legacy/build/pdf.mjs", "legacy/build/pdf.worker.mjs", "standard_fonts", "cmaps", "wasm", "iccs"] },
    { name: "@napi-rs/canvas", entries: ["package.json", "LICENSE", "index.js", "geometry.js", "js-binding.js", "load-image.js", "node-canvas.js"] },
    nativeCanvas,
  ];
  const files = [], bundledDependencies = [];
  for (const spec of packages) {
    const packagePath = require.resolve(`${spec.name}/package.json`), sourceRoot = dirname(packagePath);
    const metadata = JSON.parse(readFileSync(packagePath, "utf8")), expected = lock.packages?.[`node_modules/${spec.name}`];
    if (metadata.name !== spec.name || !expected || metadata.version !== expected.version) throw new Error(`Portable PDF runtime dependency differs from its lock: ${spec.name}`);
    if (spec === nativeCanvas && (!metadata.os?.includes(platform) || !metadata.cpu?.includes(arch)
      || (linuxGnu && !metadata.libc?.includes("glibc")))) throw new Error("Canvas native package does not match the qualified target");
    const copy = (local) => {
      const input = join(sourceRoot, local), details = lstatSync(input);
      if (details.isSymbolicLink()) throw new Error(`Linked PDF runtime dependency is not package-owned: ${input}`);
      if (details.isDirectory()) {
        for (const name of readdirSync(input).sort()) copy(join(local, name));
        return;
      }
      if (!details.isFile()) throw new Error(`PDF runtime dependency is not a file: ${input}`);
      const path = slash(join("node_modules", spec.name, local)), output = assertOutput(join(stage, path), stage);
      const bytes = readFileSync(input);
      mkdirSync(dirname(output), { recursive: true });
      writeFileSync(output, bytes, { flag: "wx" });
      const contentHash = hash(bytes);
      if (hash(readFileSync(output)) !== contentHash) throw new Error(`PDF runtime dependency changed during staging: ${path}`);
      files.push({ path, contentHash, bytes: bytes.byteLength });
    };
    if (lstatSync(sourceRoot).isSymbolicLink()) throw new Error(`Linked PDF runtime package is not owned: ${sourceRoot}`);
    for (const entry of spec.entries) copy(entry);
    bundledDependencies.push({ name: spec.name, version: metadata.version, integrity: expected.integrity, ...(metadata.os ? { platform, arch } : {}) });
  }
  if (bundledDependencies[1].version !== bundledDependencies[2].version) throw new Error("Canvas JS/native package versions differ");
  return { files: files.sort((a, b) => a.path.localeCompare(b.path)), bundledDependencies };
}

function assertOutput(path, outputRoot = destination) {
  const resolved = resolve(path);
  if (!resolved.startsWith(`${resolve(outputRoot)}${sep}`)) throw new Error(`Module runtime path escaped its output root: ${resolved}`);
  for (let cursor = resolved; cursor !== dirname(cursor); cursor = dirname(cursor)) {
    try { if (lstatSync(cursor).isSymbolicLink()) throw new Error(`Linked module runtime output path: ${cursor}`); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  return resolved;
}
function routesFor(moduleId) {
  const root = join(web, "app", "api", moduleId);
  const routes = [];
  function walk(directory, names = []) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(directory, entry.name), [...names, entry.name]);
      else if (entry.name === "route.ts") routes.push({ route: names.join("/"), source: join(directory, entry.name) });
    }
  }
  walk(root);
  return routes.sort((a, b) => a.route.localeCompare(b.route));
}
function entrySource(module, routes) {
  const lines = [];
  for (const [index, item] of routes.entries()) lines.push(`import * as route${index} from ${JSON.stringify(slash(item.source))};`);
  const extensions = Object.entries(module.extensions);
  for (const [index, [, filename]] of extensions.entries()) lines.push(`import extension${index} from ${JSON.stringify(slash(join(web, "lib", filename)))};`);
  lines.push(`export const routes = {${routes.map((item, index) => `${JSON.stringify(item.route)}:route${index}`).join(",")}};`);
  lines.push(`export const extensions = {${extensions.map(([id], index) => `${JSON.stringify(id)}:extension${index}`).join(",")}};`);
  return `${lines.join("\n")}\n`;
}

export async function buildModule(module, outputRoot = destination) {
  const checked = (path) => assertOutput(path, outputRoot);
  const target = checked(join(outputRoot, module.id));
  const stage = checked(`${target}.${process.pid}.building`);
  if (existsSync(stage)) throw new Error(`Stale module runtime staging directory: ${stage}`);
  mkdirSync(stage, { recursive: true });
  try {
    const pdfRuntime = module.id === "course-builder" ? stageCoursePdfRuntimeDependencies(stage) : null;
    const routes = routesFor(module.id);
    const result = await build({
      absWorkingDir: web,
      stdin: { contents: entrySource(module, routes), loader: "ts", resolveDir: web },
      outfile: join(stage, "module.mjs"),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      logLevel: "warning",
      metafile: true,
      banner: { js: 'import { createRequire as __portableCreateRequire } from "node:module"; const require = __portableCreateRequire(import.meta.url);' },
      external: ["@earendil-works/*", "@mariozechner/*", ...(pdfRuntime ? [pdfRuntimeImport] : [])],
      plugins: [{
        name: "portable-host-capability-boundary",
        setup(plugin) {
          plugin.onResolve({ filter: /(?:^@\/lib\/|^\.\.?\/).*/ }, ({ path }) => {
            const basename = path.split("/").at(-1).replace(/\.[cm]?[jt]sx?$/u, "");
            if (hostCapabilitySet.has(basename)) return { path: `pi-own-host:${basename}`, external: true };
            return null;
          });
        },
      }],
    });
    const output = Object.values(result.metafile.outputs)[0];
    if (!output) throw new Error(`No runtime output for ${module.id}`);
    const externals = [...new Set(output.imports.filter((item) => item.external).map((item) => item.path))].sort();
    assertPortableRuntimeExternalImports(module.id, externals, !!pdfRuntime);
    const extensionEntries = {};
    for (const id of Object.keys(module.extensions)) {
      const name = `extension-${id}.mjs`;
      writeFileSync(join(stage, name), `import { extensions } from "./module.mjs";\nconst factory = extensions[${JSON.stringify(id)}];\nif (typeof factory !== "function") throw new Error("Portable extension factory is missing: ${id}");\nexport default factory;\n`);
      extensionEntries[id] = name;
    }
    const names = ["module.mjs", ...Object.values(extensionEntries)];
    const files = [...names.map((path) => {
      const bytes = readFileSync(join(stage, path));
      return { path, contentHash: hash(bytes), bytes: bytes.byteLength };
    }), ...(pdfRuntime?.files ?? [])].sort((a, b) => a.path.localeCompare(b.path));
    const manifest = { format: "pi-own-portable-runtime/v1", moduleId: module.id,
      entry: "module.mjs", routes: routes.map((item) => item.route), extensionEntries,
      hostCapabilities: externals.filter((item) => item.startsWith("pi-own-host:")).map((item) => item.slice("pi-own-host:".length)),
      platformImports: externals.filter((item) => !item.startsWith("pi-own-host:") && item !== pdfRuntimeImport),
      ...(pdfRuntime ? { bundledDependencies: pdfRuntime.bundledDependencies, targetPlatform: { os: process.platform, arch: process.arch } } : {}), files };
    writeFileSync(join(stage, "runtime-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    if (existsSync(target)) rmSync(checked(target), { recursive: true, force: true });
    renameSync(stage, target);
    return manifest;
  } catch (error) {
    if (existsSync(stage)) rmSync(checked(stage), { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== "--output-root")) throw new Error("Usage: build-portable-module-runtime.mjs [--output-root .artifacts/<isolated-directory>]");
  const outputRoot = args.length ? resolve(args[1]) : destination;
  if (args.length) {
    const local = relative(join(repository, ".artifacts"), outputRoot);
    if (!local || isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`)) throw new Error("Isolated portable runtime output must be a dedicated directory beneath .artifacts");
    process.stdout.write("Isolated runtime build: preserving source identities and active Workflow/runtime assets.\n");
  } else {
    if (selected("course-builder")) {
      const generated = spawnSync(process.execPath, [fileURLToPath(new URL("./build-course-workflow-domain-identity.mjs", import.meta.url))], { stdio: "inherit" });
      if (generated.error) throw generated.error;
      if (generated.status !== 0) throw new Error(`Course Workflow identity preparation failed (${generated.signal ?? generated.status})`);
    }
    await copyDomainWorkflowBundles();
  }
  for (const module of modules.filter((item) => selected(item.id))) {
    const manifest = await buildModule(module, outputRoot);
    process.stdout.write(`${module.id}: ${manifest.routes.length} routes, ${Object.keys(manifest.extensionEntries).length} extensions, ${manifest.files.reduce((total, file) => total + file.bytes, 0)} bytes\n`);
  }
}
