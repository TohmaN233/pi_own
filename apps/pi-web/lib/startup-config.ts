import { createHash } from "node:crypto";

export const BUILTIN_STARTUP_MODULES = ["general", "creative", "coding", "course-builder", "study-research"] as const;
export interface StartupModeIdentity { profileId?: string; modePackId?: string; moduleId?: string; packageContentHash?: string }
export interface StartupConfig {
  readonly version: 1;
  readonly modules: readonly string[];
  readonly all: boolean;
  readonly fingerprint: string;
  readonly capabilities: Readonly<{ courseWorkspace: boolean; studyWorkspace: boolean; learningHarness: boolean }>;
}

export class ModeDisabledAtStartupError extends Error {
  readonly code = "MODE_DISABLED_AT_STARTUP";
  readonly moduleId: string;
  constructor(moduleId: string) {
    super(`MODE_DISABLED_AT_STARTUP: ${moduleId} is disabled for this Host; select it at startup and restart when idle.`);
    this.name = "ModeDisabledAtStartupError";
    this.moduleId = moduleId;
  }
}

/** Explicit custom selections bind a module identity or exact immutable package,
 * never a guessed profile-name prefix. Omitted configuration preserves all modes. */
export function parseStartupConfig(value?: string): StartupConfig {
  const tokens = value === undefined ? ["all"] : value.split(",").map((item) => item.trim());
  if (!tokens.length || tokens.some((item) => !item)) throw new Error("PI_ENABLED_MODE_MODULES must contain one or more comma-separated module identities");
  if (tokens.includes("all") && tokens.length !== 1) throw new Error("Startup module 'all' cannot be combined with other identities");
  for (const token of tokens) {
    if (token !== "all" && !BUILTIN_STARTUP_MODULES.includes(token as typeof BUILTIN_STARTUP_MODULES[number])
      && !/^module:[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(token) && !/^package:sha256:[a-f0-9]{64}$/u.test(token)) {
      throw new Error(`Unknown startup module identity: ${token}`);
    }
  }
  const all = tokens[0] === "all";
  const modules = Object.freeze([...new Set(tokens)].sort());
  const courseWorkspace = all || modules.includes("course-builder");
  const studyWorkspace = all || modules.includes("study-research");
  const fingerprint = createHash("sha256").update(JSON.stringify({ version: 1, modules })).digest("hex");
  return Object.freeze({ version: 1, modules, all, fingerprint, capabilities: Object.freeze({ courseWorkspace, studyWorkspace, learningHarness: studyWorkspace }) });
}

declare global { var __piStartupConfig: StartupConfig | undefined; }
export function getStartupConfig(): StartupConfig {
  return globalThis.__piStartupConfig ??= parseStartupConfig(process.env.PI_ENABLED_MODE_MODULES);
}

export function startupModuleForProfile(profile: string): string | null {
  if (BUILTIN_STARTUP_MODULES.includes(profile as typeof BUILTIN_STARTUP_MODULES[number])) return profile;
  if (["study-research.study", "study-research.research", "student-learn", "practice", "teach-back", "visual-lab", "teacher-prep"].includes(profile)) return "study-research";
  return null;
}

export function isModeEnabledAtStartup(identity: StartupModeIdentity | string, config = getStartupConfig()): boolean {
  if (config.all) return true;
  const item = typeof identity === "string" ? { profileId: identity } : identity;
  const profile = item.profileId ?? item.modePackId ?? "general";
  const builtin = startupModuleForProfile(profile);
  // Custom packages can retain an upstream moduleId. Exact package selection or
  // explicit custom module selection is required; profile spelling grants nothing.
  if (profile.startsWith("custom.")) return Boolean(
    (item.packageContentHash && config.modules.includes(`package:${item.packageContentHash}`))
    || (item.moduleId && config.modules.includes(`module:${item.moduleId}`)));
  return Boolean((builtin && config.modules.includes(builtin))
    || (item.moduleId && config.modules.includes(`module:${item.moduleId}`))
    || (item.packageContentHash && config.modules.includes(`package:${item.packageContentHash}`)));
}

export function assertModeEnabledAtStartup(identity: StartupModeIdentity | string, config = getStartupConfig()): void {
  if (!isModeEnabledAtStartup(identity, config)) throw new ModeDisabledAtStartupError(typeof identity === "string" ? identity : identity.moduleId ?? identity.profileId ?? identity.modePackId ?? "general");
}

/** Route families are fenced before any domain handler or factory executes. */
export function assertStartupRouteEnabled(pathname: string, config = getStartupConfig()): void {
  if (/^\/(?:api\/)?course-builder(?:\/|$)/u.test(pathname)) assertModeEnabledAtStartup("course-builder", config);
  if (/^\/(?:api\/study-research|study|api\/harness)(?:\/|$)/u.test(pathname)) assertModeEnabledAtStartup("study-research", config);
}
