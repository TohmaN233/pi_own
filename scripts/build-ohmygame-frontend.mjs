import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { prepareOhMyGameSource } from "./prepare-ohmygame-source.mjs";
import { adaptIsolatedGameFrontendHtml } from "../mode-packs/ohmygame/frontend-bridge/build-overlay.mjs";
import { OHMYGAME_FRONTEND_FILES } from "../mode-packs/ohmygame/build-inputs.mjs";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const web = join(repository, "apps", "pi-web");
const outputRoot = join(web, "runtime", "module-frontends");
const sourcePin = join(repository, "third_party", "ohmygame-source", "source.json");
const hash = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

function checkedChild(root, name) {
  const absoluteRoot = resolve(root);
  const target = resolve(absoluteRoot, name);
  const local = relative(absoluteRoot, target);
  if (!local || isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`)) throw new Error(`Unsafe OhMyGame frontend path: ${target}`);
  for (let cursor = target; ; cursor = dirname(cursor)) {
    try { if (lstatSync(cursor).isSymbolicLink()) throw new Error(`Linked OhMyGame frontend path: ${cursor}`); }
    catch (error) { if (error?.code !== "ENOENT") throw error; }
    if (cursor === dirname(cursor)) break;
  }
  return target;
}

/** Install the bridge before any upstream module evaluates its storage. */
export function adaptOhMyGameEntry(html) {
  const scripts = [...html.matchAll(/<script type="module" crossorigin src="([^"]+)"><\/script>/gu)];
  if (scripts.length !== 1 || !/^\.\/assets\/[A-Za-z0-9._-]+\.js$/u.test(scripts[0][1])) {
    throw new Error("OhMyGame renderer entry changed; cannot safely install the mode bridge");
  }
  return html.replace(scripts[0][0], `<script type="module" crossorigin src="./assets/pi-own-bridge.js" data-upstream-entry="${scripts[0][1]}"></script>`);
}

function rendererOverlay(sourceRoot) {
  let adapter = relative(sourceRoot, join(repository, "mode-packs/ohmygame/frontend-bridge/build-overlay.mjs")).replaceAll("\\", "/");
  if (!adapter.startsWith(".")) adapter = `./${adapter}`;
  const panel = join(repository, "mode-packs/ohmygame/frontend-bridge/legacy-scheduled-panel.fragment.tsx");
  const panelCss = join(repository, "mode-packs/ohmygame/frontend-bridge/legacy-scheduled-panel.css");
  return `
import base from "./vite.config.ts";
import { mergeConfig } from "vite";
import { readFileSync } from "node:fs";
import { adaptIsolatedWebGamePlayer, adaptIsolatedBrowserPlayer, adaptLegacyScheduledOverview, adaptLegacyProjectCreation, adaptIsolatedHostedDesktop, adaptOhMyGameAccountMenu } from ${JSON.stringify(adapter)};
const legacyPanel = readFileSync(${JSON.stringify(panel)}, "utf8");
const legacyPanelCss = readFileSync(${JSON.stringify(panelCss)}, "utf8");
const patched = new Set();
export default mergeConfig(base, {
  plugins: [{
    name: "pi-own-ohmygame-api",
    enforce: "pre",
    transform(code, id) {
      const path = id.split("?")[0].replaceAll("\\\\", "/");
      if (path.endsWith("/src/renderer/api.ts")) { patched.add("api"); return { code: adaptIsolatedHostedDesktop(code, "api"), map: null }; }
      if (path.endsWith("/src/renderer/runtime-connection.ts")) { patched.add("runtime-connection"); return { code: adaptIsolatedHostedDesktop(code, "runtime-connection"), map: null }; }
      if (path.endsWith("/src/renderer/main.tsx")) { patched.add("main"); return { code: adaptIsolatedHostedDesktop(code, "main"), map: null }; }
      if (path.endsWith("/src/renderer/settings-page.tsx")) { patched.add("settings"); return { code: adaptIsolatedHostedDesktop(code, "settings"), map: null }; }
      if (path.endsWith("/src/renderer/playable-editor-workspace.tsx")) { patched.add("playable-editor"); return { code: adaptIsolatedHostedDesktop(code, "playable-editor"), map: null }; }
      if (path.endsWith("/src/renderer/auth.tsx")) { patched.add("auth"); return { code: adaptOhMyGameAccountMenu(code, "auth"), map: null }; }
      if (path.endsWith("/src/renderer/app-sidebar.tsx")) { patched.add("account-sidebar"); return { code: adaptOhMyGameAccountMenu(code, "sidebar"), map: null }; }
      if (path.endsWith("/src/shared/web-game-player.ts")) { patched.add("web-player"); return { code: adaptIsolatedWebGamePlayer(code), map: null }; }
      if (path.endsWith("/src/renderer/use-web-game-player.ts")) { patched.add("browser-player"); return { code: adaptIsolatedBrowserPlayer(code), map: null }; }
      if (path.endsWith("/src/renderer/project-create-dialog.tsx")) { patched.add("legacy-project-create"); return { code: adaptLegacyProjectCreation(code), map: null }; }
      if (path.endsWith("/src/renderer/home.tsx")) { patched.add("legacy-home"); return { code: adaptLegacyScheduledOverview(code, "home", legacyPanel), map: null }; }
      if (path.endsWith("/src/renderer/projects.tsx")) { patched.add("legacy-projects"); return { code: adaptLegacyScheduledOverview(code, "projects", legacyPanel), map: null }; }
      if (path.endsWith("/src/renderer/styles.css")) { patched.add("legacy-styles"); return { code: code + "\\n" + legacyPanelCss, map: null }; }
      return null;
    },
    buildEnd() { for (const name of ["api", "runtime-connection", "main", "settings", "playable-editor", "auth", "account-sidebar", "web-player", "browser-player", "legacy-project-create", "legacy-home", "legacy-projects", "legacy-styles"]) if (!patched.has(name)) throw new Error("OhMyGame frontend adapter was not applied: " + name); },
  }],
  build: { outDir: process.env.PI_OWN_OHMYGAME_FRONTEND_OUT, emptyOutDir: false },
});
`;
}

function listAssets(root) {
  const files = [];
  const walk = (directory, parts = []) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const next = [...parts, entry.name];
      const path = checkedChild(root, next.join("/"));
      if (entry.isDirectory()) walk(path, next);
      else if (entry.isFile()) {
        const bytes = readFileSync(path);
        files.push({ path: next.join("/"), contentHash: hash(bytes), bytes: bytes.length });
      } else throw new Error(`OhMyGame frontend asset is not a file: ${path}`);
    }
  };
  walk(root);
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

function removeOwned(root, path) {
  const checked = checkedChild(root, relative(root, path));
  if (existsSync(checked)) rmSync(checked, { recursive: true, force: true });
}

/** Build original renderer bytes with a session-bound mode transport. */
export async function buildOhMyGameFrontend({ sourceRoot, destination = outputRoot }) {
  const source = resolve(sourceRoot);
  const vite = join(source, "node_modules", "vite", "bin", "vite.js");
  if (!existsSync(vite)) throw new Error("OhMyGame build dependencies are missing; install its locked dependencies without lifecycle scripts");
  mkdirSync(destination, { recursive: true });
  const target = checkedChild(destination, "ohmygame");
  const staging = checkedChild(destination, `.ohmygame-${randomUUID()}.building`);
  const backup = checkedChild(destination, `.ohmygame-${randomUUID()}.backup`);
  const overlay = rendererOverlay(source);
  const overlayName = `.pi-own-vite-${createHash("sha256").update(overlay).digest("hex").slice(0, 16)}.ts`;
  const overlayPath = join(source, overlayName);
  if (existsSync(overlayPath) && readFileSync(overlayPath, "utf8") !== overlay) throw new Error("OhMyGame Vite adapter changed unexpectedly");
  if (!existsSync(overlayPath)) writeFileSync(overlayPath, overlay, { flag: "wx" });
  mkdirSync(staging);
  let backedUp = false;
  let primaryError;
  try {
    const result = spawnSync(process.execPath, [vite, "build", "--config", overlayPath], {
      cwd: source,
      env: { ...process.env, SENTRY_AUTH_TOKEN: "", PI_OWN_OHMYGAME_FRONTEND_OUT: staging },
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.error || result.status !== 0) throw new Error(`OhMyGame renderer build failed: ${result.error?.message ?? `exit ${result.status}`}`);
    const index = join(staging, "index.html");
    writeFileSync(index, adaptIsolatedGameFrontendHtml(adaptOhMyGameEntry(readFileSync(index, "utf8"))));
    const bridge = join(staging, "assets", "pi-own-game-isolation.js");
    if (existsSync(bridge)) throw new Error("OhMyGame renderer already contains the mode bridge path");
    await build({ entryPoints: [join(repository, "mode-packs/ohmygame/frontend-bridge/browser-entry.mjs")], bundle: true, format: "esm", platform: "browser", outfile: bridge, logLevel: "silent" });
    const assets = listAssets(staging);
    if (!assets.some((item) => item.path === "index.html") || !assets.some((item) => item.path === "assets/pi-own-game-isolation.js")) throw new Error("OhMyGame frontend output is incomplete");
    const buildInputs = Object.fromEntries(OHMYGAME_FRONTEND_FILES.map((path) => [path, hash(readFileSync(join(repository, path)))]));
    writeFileSync(join(staging, "frontend-manifest.json"), `${JSON.stringify({ format: "pi-own-portable-frontend/v1", moduleId: "ohmygame", entries: { ohmygame: "index.html" }, buildInputs, assets }, null, 2)}\n`, { flag: "wx" });
    if (existsSync(target)) {
      const previous = JSON.parse(readFileSync(join(target, "frontend-manifest.json"), "utf8"));
      if (previous.format !== "pi-own-portable-frontend/v1" || previous.moduleId !== "ohmygame") throw new Error("Refusing to replace an unowned OhMyGame frontend directory");
      listAssets(target);
      renameSync(target, backup);
      backedUp = true;
    }
    renameSync(staging, target);
    if (backedUp) removeOwned(destination, backup);
    console.info(`[ohmygame] built portable frontend (${assets.length} assets)`);
    return target;
  } catch (error) {
    primaryError = error;
    if (backedUp && !existsSync(target) && existsSync(backup)) {
      try { renameSync(backup, target); }
      catch (restoreError) { throw new AggregateError([error, restoreError], "OhMyGame frontend build and rollback both failed"); }
    }
    throw error;
  } finally {
    try { removeOwned(destination, staging); }
    catch (cleanupError) {
      if (!primaryError) throw cleanupError;
      console.error("[ohmygame] failed to clean frontend staging", cleanupError);
    }
  }
}

async function main() {
  const pin = JSON.parse(readFileSync(sourcePin, "utf8"));
  const sourceRoot = await prepareOhMyGameSource({ archive: join(dirname(sourcePin), pin.archive), archiveSha256: pin.sha256,
    sourceManifestSha256: pin.sourceManifestSha256, revision: pin.revision, outputRoot: join(web, "runtime", "ohmygame-source") });
  await buildOhMyGameFrontend({ sourceRoot });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
