import { assertModeEnabledAtStartup, getStartupConfig, isModeEnabledAtStartup, type StartupModeIdentity } from "./startup-config";
import { readPortableModePackageManifest } from "./portable-mode-pack-registry";

/** Read only a hash-bound manifest to establish custom module identity. No
 * installation, selected resource hash traversal, runtime factory or Agent. */
export function startupModeIdentity(identity: StartupModeIdentity): StartupModeIdentity {
  // A built-in profile or exact package already admitted by the startup
  // selection does not need an installed manifest to establish its identity.
  if (getStartupConfig().all || isModeEnabledAtStartup(identity) || identity.moduleId || !identity.packageContentHash) return identity;
  const archive = readPortableModePackageManifest(identity.packageContentHash);
  return { ...identity, moduleId: archive?.moduleId };
}

export function assertStartupModeSelection(identity: StartupModeIdentity | string): void {
  assertModeEnabledAtStartup(typeof identity === "string" ? identity : startupModeIdentity(identity));
}

export function startupModeSelectionEnabled(identity: StartupModeIdentity): boolean {
  return isModeEnabledAtStartup(startupModeIdentity(identity));
}
