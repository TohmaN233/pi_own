import { getAgentDir, getPackageDir } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gt, minVersion, satisfies, valid, validRange } from "semver";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { isBuiltInSubagentsEnabled, writeBuiltInSubagentsEnabled } from "./subagent-settings";

// Defaults are used only to reinstall a dependency absent from package.json.
// An installed dependency's declared version or matching lock entry is authoritative.
const HOST_PLUGIN_INSTALL_DEFAULTS = {
  "pi-subagents": "0.88.1",
  "@eko24ive/pi-ask": "1.2.0",
  "pi-context-usage": "2.1.0",
  "@ff-labs/pi-fff": "0.11.0",
  "pi-caw": "0.7.0",
  "pi-observational-memory": "3.1.4",
  "pi-memory": "0.4.2",
} as const;
export type HostPluginId = keyof typeof HOST_PLUGIN_INSTALL_DEFAULTS;

function appDirectory(): string {
  return dirname(dirname(dirname(getPackageDir())));
}

function configuredDependency(id: HostPluginId, directory: string): string | undefined {
  const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as { dependencies?: Record<string, unknown> };
  const value = manifest.dependencies?.[id];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value) throw new Error(`Invalid Host plugin dependency: ${id}`);
  return value;
}

/** Resolve versions from the actual application dependency, not a second stale pin. */
export function resolveHostPluginVersion(id: HostPluginId, directory = appDirectory()): string {
  const spec = configuredDependency(id, directory);
  if (!spec) return HOST_PLUGIN_INSTALL_DEFAULTS[id];
  if (valid(spec)) return spec;
  const installedPath = join(directory, "node_modules", ...id.split("/"), "package.json");
  let installedVersion: string | undefined;
  if (existsSync(installedPath)) {
    const installed = JSON.parse(readFileSync(installedPath, "utf8")) as { name?: unknown; version?: unknown };
    if (installed.name === id && typeof installed.version === "string" && valid(installed.version)) installedVersion = installed.version;
  }
  // A declared range accepts any installed version inside it, even when the
  // lock file still records an older allowed release.
  if (validRange(spec)) {
    return installedVersion && satisfies(installedVersion, spec) ? installedVersion : spec;
  }
  if (spec.startsWith("file:")) {
    const lockPath = join(directory, "package-lock.json");
    if (existsSync(lockPath)) {
      const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { packages?: Record<string, { version?: unknown; dependencies?: Record<string, unknown> }> };
      const version = lock.packages?.[`node_modules/${id}`]?.version;
      if (lock.packages?.[""]?.dependencies?.[id] === spec && typeof version === "string" && valid(version)) return version;
    }
  }
  return installedVersion ?? spec;
}

export function hostPluginInstallSource(id: HostPluginId, directory = appDirectory()): string {
  const spec = configuredDependency(id, directory);
  if (spec?.startsWith("file:")) return spec;
  if (spec) return `${id}@${spec}`;
  return id === "pi-caw" ? `file:host-plugins/pi-caw-${HOST_PLUGIN_INSTALL_DEFAULTS[id]}.tgz` : `${id}@${HOST_PLUGIN_INSTALL_DEFAULTS[id]}`;
}

export const HOST_PLUGIN_VERSIONS = Object.defineProperties({} as Record<HostPluginId, string>,
  Object.fromEntries((Object.keys(HOST_PLUGIN_INSTALL_DEFAULTS) as HostPluginId[]).map(id => [id, {
    enumerable: true, get: () => resolveHostPluginVersion(id),
  }])));

export function hostPluginDirectory(id: HostPluginId, directory = appDirectory()): string {
  return join(directory, "node_modules", ...id.split("/"));
}

/** An older dependency declaration cannot reject a newer installed plugin. */
export function inspectHostPluginInstallation(
  id: HostPluginId,
  manifest: { name?: unknown; version?: unknown },
  directory = appDirectory(),
): { installed: boolean; expected: string; ahead: boolean } {
  const expected = resolveHostPluginVersion(id, directory);
  const version = typeof manifest.version === "string" ? valid(manifest.version) : null;
  if (manifest.name !== id || !version) return { installed: false, expected, ahead: false };
  const range = validRange(expected);
  const matches = range ? satisfies(version, range) : version === expected;
  const minimum = valid(expected) ?? (range ? minVersion(range)?.version : undefined);
  const ahead = !matches && Boolean(minimum && gt(version, minimum));
  return { installed: matches || ahead, expected, ahead };
}

export function readHostPluginSettings(): Partial<Record<HostPluginId, boolean>> {
  const file = join(getAgentDir(), "host-plugins.json");
  if (!existsSync(file)) return {};
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid Host plugin settings");
  for (const [id, value] of Object.entries(parsed)) {
    if (!Object.hasOwn(HOST_PLUGIN_VERSIONS, id) || typeof value !== "boolean") throw new Error(`Invalid Host plugin setting: ${id}`);
  }
  return parsed as Partial<Record<HostPluginId, boolean>>;
}

export function isHostPluginEnabled(id: HostPluginId): boolean {
  return readHostPluginSettings()[id] ?? (id === "pi-subagents" ? isBuiltInSubagentsEnabled() : true);
}

export function writeHostPluginEnabled(id: HostPluginId, enabled: boolean): void {
  const file = join(getAgentDir(), "host-plugins.json");
  mkdirSync(dirname(file), { recursive: true });
  writePrivateFileAtomicSync(file, `${JSON.stringify({ ...readHostPluginSettings(), [id]: enabled }, null, 2)}\n`);
  if (id === "pi-subagents") writeBuiltInSubagentsEnabled(enabled);
}

const loggedNewerPlugins = new Set<string>();
export function assertHostPluginInstalled(id: HostPluginId, directory = appDirectory()): void {
  const file = join(hostPluginDirectory(id, directory), "package.json");
  if (!existsSync(file)) throw new Error(`Enabled Host plugin is missing: ${id}. Reinstall or disable it in Settings > Plugins.`);
  const manifest = JSON.parse(readFileSync(file, "utf8")) as { name?: string; version?: string };
  const installation = inspectHostPluginInstallation(id, manifest, directory);
  if (!installation.installed) {
    throw new Error(`Unsupported Host plugin: expected ${id}@${installation.expected}, found ${manifest.name}@${manifest.version}`);
  }
  if (installation.ahead) {
    const key = `${directory}:${id}:${manifest.version}:${installation.expected}`;
    if (!loggedNewerPlugins.has(key)) {
      loggedNewerPlugins.add(key);
      console.info("[host-plugins] loading newer installed plugin", { id, installed: manifest.version, declared: installation.expected });
    }
  }
}
