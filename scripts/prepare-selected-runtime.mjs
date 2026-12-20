import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseStartupConfig } from "../apps/pi-web/lib/startup-config.ts";
import { assertPortableModePackageContentHash, parsePortableModePackage } from "../packages/mode-pack-host/src/portable-mode-package.ts";

const root = dirname(fileURLToPath(import.meta.url));
const web = resolve(root, "..", "apps", "pi-web");
const require = createRequire(join(web, "package.json"));

/** Match Next dev's environment precedence and expansion before reading either
 * the selection or its installation paths. Explicit launcher env still wins. */
export function loadPreparationEnvironment(appDirectory = web) {
  const { loadEnvConfig } = require("@next/env");
  return loadEnvConfig(appDirectory, true).combinedEnv;
}

/** Pure plan: custom packages may require shared Host workers, while their own
 * frontend/resources remain supplied by their already imported archive. */
export function selectedRuntimeCommands(config, manifests = []) {
  const selected = (id) => config.all || config.modules.includes(id);
  const customStudy = manifests.some(manifest =>
    (config.modules.includes(`module:${manifest.moduleId}`) || config.modules.includes(`package:${manifest.packageContentHash}`))
    && manifest.runtimeAssets?.some(asset => asset.kind === "harness" && asset.id === "study-research"));
  return [
    ...(selected("coding") ? ["build-portable-code-mode-archive.mjs"] : []),
    ...(selected("study-research") || customStudy ? ["build-study-worker.mjs"] : []),
    ...(selected("course-builder") || selected("study-research") ? ["build-portable-module-frontends.mjs", "build-portable-module-runtime.mjs"] : []),
    "build-portable-registration-probe.mjs",
  ];
}

function optionalJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function expandedDirectory(path) {
  return resolve(path === "~" ? homedir() : /^[~][/\\]/u.test(path) ? join(homedir(), path.slice(2)) : path);
}

/** Metadata only: registry hashes establish installation membership; immutable
 * manifests establish exact module/package and shared harness requirements. */
export function selectedCustomRuntimeManifests(config, environment = process.env) {
  const tokens = config.modules.filter(token => token.startsWith("module:") || token.startsWith("package:"));
  if (tokens.length === 0) return [];
  const agentDir = expandedDirectory(environment.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"));
  const storePath = expandedDirectory(environment.PI_MODE_PACK_STORE_PATH || (environment.PI_LEARNING_HARNESS_DIR
    ? join(environment.PI_LEARNING_HARNESS_DIR, "mode-packs.json") : join(agentDir, "mode-packs.json")));
  const store = optionalJson(storePath);
  const builtin = optionalJson(join(agentDir, "mode-packs", "builtin-packages.json"));
  const hashes = new Set([
    ...Object.values(store?.histories ?? {}).flatMap(history => history.map(definition => definition.packageContentHash).filter(Boolean)),
    ...(store?.retainedSharedPackageHashes ?? []), ...(store?.retainedSnapshotPackageHashes ?? []), ...(builtin?.hashes ?? []),
  ].map(hash => assertPortableModePackageContentHash(hash)));
  const manifests = [];
  const matched = new Set();
  for (const hash of hashes) {
    if (!tokens.some(token => token.startsWith("module:")) && !tokens.includes(`package:${hash}`)) continue;
    const path = join(agentDir, "mode-packs", "packages", hash.slice(7), "manifest.json");
    const raw = JSON.parse(readFileSync(path, "utf8"));
    if (!tokens.includes(`package:${hash}`) && !tokens.includes(`module:${raw.moduleId}`)) continue;
    const archive = parsePortableModePackage(raw, { storedManifest: !raw.files?.some(file => typeof file.base64 === "string") });
    if (archive.packageContentHash !== hash) throw new Error(`Selected runtime package directory identity mismatch: ${hash}`);
    for (const token of tokens) if (token === `package:${hash}` || token === `module:${archive.moduleId}`) matched.add(token);
    manifests.push(archive);
  }
  const missing = tokens.filter(token => !matched.has(token));
  if (missing.length) throw new Error(`Selected startup modules are not installed in the configured Mode Pack store: ${missing.join(", ")}`);
  return manifests;
}

export function prepareSelectedRuntime({ appDirectory = web, runCommand = spawnSync } = {}) {
  const environment = loadPreparationEnvironment(appDirectory);
  const config = parseStartupConfig(environment.PI_ENABLED_MODE_MODULES);
  const commands = selectedRuntimeCommands(config, selectedCustomRuntimeManifests(config, environment));
  console.info("[pi-web] prepare selected runtime", { modules: config.modules, fingerprint: config.fingerprint, commands });
  for (const command of commands) {
    const result = runCommand(process.execPath, [join(root, command)], {
      stdio: "inherit", env: { ...environment, PI_PREPARE_MODE_MODULES: config.modules.join(",") },
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Selected runtime preparation failed: ${command} (${result.signal ?? result.status})`);
  }
  return { config, commands };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) prepareSelectedRuntime();
