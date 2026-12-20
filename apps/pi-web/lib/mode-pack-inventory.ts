import { assertStartupModeSelection } from "./startup-mode-admission";
import { getStartupConfig, parseStartupConfig, isModeEnabledAtStartup, assertModeEnabledAtStartup } from "./startup-config";
import { createHash } from "crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "fs";
import { basename, dirname, extname, join, relative, resolve } from "path";
import {
  DefaultPackageManager,
  getAgentDir,
  SettingsManager,
  loadSkillsFromDir,
  type ResolvedResource,
} from "@earendil-works/pi-coding-agent";
import type {
  ModePackDefinition,
  ResourceDescriptor,
  ResourceDelivery,
  ResourceKind,
  ResourceSnapshot,
} from "../../../packages/harness-contracts/src/index.ts";
import { contentHash, sha256Hex, stableStringify } from "../../../packages/harness-core/src/index.ts";
import {
  createBuiltinModeResources,
  compileModePackDraft,
  ResourceCatalog,
  resolveBuiltinModeSkillPath,
  localModeSkillsDirectory,
  isBuiltinModeSkillDeleted,
  MODE_PACK_TOOL_NAMES,
} from "../../../packages/profile-resource-host/src/index.ts";
import {
  assertGenericModePackSnapshot,
  createRuntimeBuiltinModePacks,
  assertModePackDefinitionIntegrity,
  formatModePackResourceBlock,
  formatModePackSystemPrompt,
  type ModePackRuntimeEvidence,
  type ModePackRuntimeExpectation,
} from "../../../packages/mode-pack-host/src/index.ts";
import { getProjectTrustStatus } from "./project-trust";
import { COURSE_BUILDER_DRAFT } from "./course-builder-pack";
import { assertStudyModeBoundary } from "./study-mode-policy";
import { STUDY_RESEARCH_DRAFTS } from "./study-research-pack";
import { resolveShellTools } from "./powershell-settings";
import { nativeMcpDirectToolNames } from "./pi-builtin-mode-extensions";
import { findPortableModeIntegrityFile, portableModePackageDirectory, readHistoricalSharedProvider, readLatestPortableModePackages, readPortableModePackage, readPortableModePackageManifest, verifyStoredPortableFile } from "./portable-mode-pack-registry";
import { resolveSharedResourceProviders, sharedResourceClaims, type SharedResourceClaim } from "./portable-mode-shared-resources";
import { bundledCodeModePackage } from "./bundled-code-mode-package";
import { portablePackageRuntimeDirectory, type PortableModePackageSelection } from "./portable-mode-package-install";
import { inspectSpecKit, SPEC_KIT_COMMANDS } from "./code-mode-spec-kit";
import { hostBaselineToolNames } from "./host-baseline-plugins";

const TOOL_HASH = "sha256:built-in-tool";
const BUILTIN_EXTENSION_HASH = "sha256:learning-harness-v1";
const MAX_RESOURCE_TEXT_BYTES = 256 * 1024;
const MAX_COMPILED_PROMPT_BYTES = 768 * 1024;

export interface RuntimeModeResource {
  kind: ResourceKind;
  id: string;
  title: string;
  version: string;
  contentHash: string;
  paths: string[];
  pathHashes: Readonly<Record<string, string>>;
  text: string | null;
  source: string;
  scope: string;
  synthetic: boolean;
  delivery?: ResourceDelivery;
  /** Known package resource which has not yet been installed for this mode. */
  available?: boolean;
}

export interface ModePackInventoryDiagnostic {
  severity: "warning" | "error";
  source: string | null;
  message: string;
}

export interface ModePackInventory {
  cwd: string;
  catalog: ResourceCatalog;
  resources: RuntimeModeResource[];
  resourcesByKey: Map<string, RuntimeModeResource>;
  diagnostics: ModePackInventoryDiagnostic[];
  builtinPacks: Readonly<Record<string, ModePackDefinition>>;
}

export interface ModePackRuntimePlan {
  snapshot: ResourceSnapshot;
  definition: ModePackDefinition | null;
  toolNames: string[];
  extensionPaths: string[];
  skillPaths: string[];
  promptPaths: string[];
  themePaths: string[];
  expected: ModePackRuntimeExpectation;
  systemPrompt: string;
  systemPromptMode: "replace" | "append";
  resourceIdsByPath: ReadonlyMap<string, string>;
  resourceHashesByPath: ReadonlyMap<string, string>;
  resourcePromptBlocksByKey: ReadonlyMap<string, string>;
}

interface ResourceLoaderLike {
  getExtensions(): { extensions: Array<{ path?: string; sourceInfo?: { path?: string }; tools?: ReadonlyMap<string, unknown> }> };
  getSkills(): { skills: Array<{ filePath?: string; sourceInfo?: { path?: string } }> };
  getPrompts(): { prompts: Array<{ filePath?: string; sourceInfo?: { path?: string } }> };
  getThemes(): { themes: Array<{ path?: string; filePath?: string; sourcePath?: string; sourceInfo?: { path?: string } }> };
}

interface RuntimeSessionLike {
  settingsManager: { getDefaultTools(): string[] | undefined };
  getActiveToolNames(): string[];
  getAllTools(): Array<{ name: string; sourceInfo?: unknown }>;
  resourceLoader: ResourceLoaderLike;
  agent?: { state?: { systemPrompt?: string } };
  systemPrompt?: string;
}

function resourceKey(kind: ResourceKind, id: string): string {
  return `${kind}:${id}`;
}

function normalizePath(value: string): string {
  const normalized = resolve(value).replace(/\\/gu, "/");
  return process.platform === "win32" ? normalized.toLocaleLowerCase("en-US") : normalized;
}

function stablePathLabel(resource: ResolvedResource): string {
  const baseDir = resource.metadata.baseDir;
  if (!baseDir) return basename(resource.path);
  const label = relative(baseDir, resource.path).replace(/\\/gu, "/");
  return label && !label.startsWith("../") ? label : basename(resource.path);
}

function fileDigest(path: string): string {
  if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`Mode Pack resource is not a file: ${path}`);
  const bytes = readFileSync(path);
  if (bytes.byteLength > MAX_RESOURCE_TEXT_BYTES) {
    throw new Error(`Mode Pack resource exceeds ${MAX_RESOURCE_TEXT_BYTES} bytes: ${path}`);
  }
  return sha256Hex(bytes);
}

function readText(path: string): string {
  const bytes = readFileSync(path);
  if (bytes.byteLength > MAX_RESOURCE_TEXT_BYTES) {
    throw new Error(`Mode Pack resource exceeds ${MAX_RESOURCE_TEXT_BYTES} bytes: ${path}`);
  }
  return bytes.toString("utf8");
}

function slug(value: string): string {
  const result = value
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^a-z0-9]+/gu, ".")
    .replace(/^\.+|\.+$/gu, "")
    .slice(0, 48);
  return result || "resource";
}

function stableRuntimeId(kind: Exclude<ResourceKind, "tool">, label: string, identity: string): string {
  const suffix = createHash("sha256").update(identity).digest("hex").slice(0, 10);
  return `runtime.${kind}.${slug(label)}.${suffix}`;
}

function resourceTitle(path: string, kind: ResourceKind): string {
  const file = basename(path);
  if (kind === "skill" && file.toLocaleLowerCase("en-US") === "skill.md") return basename(dirname(path));
  const extension = extname(file);
  return extension ? file.slice(0, -extension.length) : file;
}

function runtimeResource(options: {
  kind: Exclude<ResourceKind, "tool">;
  id: string;
  title: string;
  paths: readonly string[];
  source: string;
  scope: string;
  text?: string | null;
  synthetic?: boolean;
  version?: string;
  digestPayload?: unknown;
  delivery?: ResourceDelivery;
}): RuntimeModeResource {
  const paths = [...options.paths].sort((left, right) => normalizePath(left).localeCompare(normalizePath(right)));
  const pathHashes = Object.fromEntries(paths.map((path) => [normalizePath(path), fileDigest(path)]));
  const digestPayload = options.digestPayload ?? paths.map((path) => ({ name: basename(path), sha256: pathHashes[normalizePath(path)] }));
  return {
    kind: options.kind,
    id: options.id,
    title: options.title,
    version: options.version ?? "runtime-v1",
    contentHash: contentHash({
      kind: options.kind,
      id: options.id,
      source: options.source,
      scope: options.scope,
      payload: digestPayload,
    }),
    paths,
    pathHashes,
    text: options.text ?? null,
    source: options.source,
    scope: options.scope,
    synthetic: options.synthetic ?? false,
    ...(options.delivery ? { delivery: options.delivery } : {}),
  };
}

function builtinResources(toolsOnly = false, config = getStartupConfig()): RuntimeModeResource[] {
  const tools: RuntimeModeResource[] = MODE_PACK_TOOL_NAMES.map((id) => ({
    kind: "tool",
    id,
    title: id,
    version: "1",
    contentHash: TOOL_HASH,
    paths: [],
    pathHashes: {},
    text: null,
    source: "pi-builtin",
    scope: "platform",
    synthetic: true,
  }));
  if (toolsOnly) return tools;
  const learningHarness: RuntimeModeResource = {
    kind: "extension",
    id: "learning-harness",
    title: "Learning Harness",
    version: "1",
    contentHash: BUILTIN_EXTENSION_HASH,
    paths: [],
    pathHashes: {},
    text: null,
    source: "pi-own",
    scope: "platform",
    synthetic: true,
  };
  // A mode switch gates runtimes, not the shared resource catalog or the
  // user's selections. Both all-mode and selective startup use this path.
  const modeResources = createBuiltinModeResources()
    .filter(entry => config.capabilities.learningHarness || !entry.id.startsWith("education."))
    .map((entry) => {
    const text = entry.instructions.join("\n\n");
    if (entry.kind !== "skill") {
      return {
        kind: entry.kind,
        id: entry.id,
        title: entry.id,
        version: entry.version,
        contentHash: entry.contentHash,
        paths: [],
        pathHashes: {},
        text,
        source: "pi-own-mode-pack",
        scope: "platform",
        synthetic: true,
      } satisfies RuntimeModeResource;
    }
    const path = resolveBuiltinModeSkillPath(entry.id);
    const physicalText = readText(path);
    if (physicalText !== text) throw new Error(`Built-in Skill catalog drifted from its file: ${entry.id}`);
    const normalizedPath = normalizePath(path);
    return {
      kind: entry.kind,
      id: entry.id,
      title: resourceTitle(path, entry.kind),
      version: entry.version,
      contentHash: entry.contentHash,
      paths: [path],
      pathHashes: { [normalizedPath]: fileDigest(path) },
      text: physicalText,
      source: "pi-own-mode-pack",
      scope: "platform",
      synthetic: false,
    } satisfies RuntimeModeResource;
  });
  // The app is a source-vendored local workspace. Resolve its physical extension,
  // not a synthetic plugin: the Pi loader must genuinely register its tools.
  const extensionPath = [resolve(process.cwd(), "lib/course-builder-extension.ts"), resolve(process.cwd(), "apps/pi-web/lib/course-builder-extension.ts")].find(existsSync);
  const courseResources = config.capabilities.courseWorkspace && extensionPath ? [
    runtimeResource({kind:"extension",id:"course-builder",title:"Course Builder",paths:[extensionPath],source:"pi-own",scope:"platform"}),
  ] : [];
  const studyResources: RuntimeModeResource[] = [];
  for (const [id, filename] of (config.capabilities.studyWorkspace ? [
    ["study-research", "study-research-extension.ts"],
    ["study-visualization", "study-visualization-extension.ts"],
    ["research-execution", "research-execution-extension.ts"],
    ["study-results", "study-results-extension.ts"],
    ["study-manuscript", "study-manuscript-extension.ts"],
    ["study-assignment", "study-assignment-extension.ts"],
  ] : [])) {
    const path = [resolve(process.cwd(), "lib", filename), resolve(process.cwd(), "apps/pi-web/lib", filename)].find(existsSync);
    if (path) studyResources.push(runtimeResource({ kind: "extension", id, title: id, paths: [path], source: "pi-own", scope: "platform" }));
  }
  for (const [id, folder] of (config.capabilities.studyWorkspace ? [
    ["study.paper-learning", "paper-learning"],
    ["study.visual-validation", "visual-validation"],
    ["study.research-execution", "research-execution"],
  ] : [])) {
    const path = resolve(localModeSkillsDirectory(), folder, "SKILL.md");
    if (existsSync(path)) studyResources.push(runtimeResource({ kind: "skill", id, title: folder, paths: [path], text: readText(path), source: "pi-own", scope: "platform" }));
  }
  return [...tools, learningHarness, ...modeResources, ...courseResources, ...studyResources];
}

function pushResource(
  resources: RuntimeModeResource[],
  resourcesByKey: Map<string, RuntimeModeResource>,
  resource: RuntimeModeResource,
): void {
  const key = resourceKey(resource.kind, resource.id);
  const existing = resourcesByKey.get(key);
  if (existing && stableStringify(existing) !== stableStringify(resource)) {
    throw new Error(`Mode Pack resource identity collision: ${key}`);
  }
  if (!existing) resources.push(resource);
  resourcesByKey.set(key, resource);
}

function groupExtensions(resources: ResolvedResource[]): RuntimeModeResource[] {
  const groups = new Map<string, ResolvedResource[]>();
  for (const resource of resources.filter((entry) => entry.enabled)) {
    // A package can expose several extension entrypoints and must be selected as
    // one plugin. Top-level and auto-discovered files are independent plugins;
    // grouping every user extension under source=auto would make unrelated
    // files impossible to enable or disable separately.
    const identity = resource.metadata.origin === "package"
      ? `${resource.metadata.scope}\0package\0${resource.metadata.source}`
      : `${resource.metadata.scope}\0path\0${normalizePath(resource.path)}`;
    const group = groups.get(identity) ?? [];
    group.push(resource);
    groups.set(identity, group);
  }
  return [...groups.entries()].map(([identity, entries]) => {
    const first = entries[0] as ResolvedResource;
    const packageGrouped = first.metadata.origin === "package";
    const title = packageGrouped ? first.metadata.source : resourceTitle(first.path, "extension");
    const id = stableRuntimeId("extension", title, identity);
    const digests = entries
      .map((entry) => ({ path: stablePathLabel(entry), sha256: fileDigest(entry.path) }))
      .sort((left, right) => left.path.localeCompare(right.path));
    return runtimeResource({
      kind: "extension",
      id,
      title,
      paths: entries.map((entry) => entry.path),
      source: first.metadata.source,
      scope: first.metadata.scope,
      digestPayload: digests,
    });
  });
}

function mapIndividualResources(kind: "skill" | "prompt" | "theme", resources: ResolvedResource[]): RuntimeModeResource[] {
  return resources
    .filter((entry) => entry.enabled)
    .map((entry) => {
      const title = resourceTitle(entry.path, kind);
      const identity = `${entry.metadata.scope}\0${entry.metadata.source}\0${stablePathLabel(entry)}`;
      return runtimeResource({
        kind,
        id: stableRuntimeId(kind, title, identity),
        title,
        paths: [entry.path],
        source: entry.metadata.source,
        scope: entry.metadata.scope,
        text: kind === "theme" ? null : readText(entry.path),
        digestPayload: { path: stablePathLabel(entry), sha256: fileDigest(entry.path) },
      });
    });
}

/** Project-owned Spec Kit templates are capability resources, never implicit
 * Code-mode paths. They are admitted only as the complete official command
 * set, which prevents a partial or unrelated `.pi/prompts` directory from
 * being silently loaded into a Mode Pack. */
function projectCapabilityResources(cwd: string, projectCapabilities: readonly string[]): RuntimeModeResource[] {
  if (!projectCapabilities.includes("spec-kit")) return [];
  const status = inspectSpecKit(cwd);
  if (status.state !== "ready") return [];
  return SPEC_KIT_COMMANDS.map((command) => {
    const path = join(status.promptDirectory, `${command}.md`);
    return runtimeResource({
      kind: "prompt",
      id: `spec-kit.template.${command}`,
      title: command,
      paths: [path],
      text: readText(path),
      source: "project:spec-kit",
      scope: "project",
      version: "specify-cli@1.0.5/pi-template-v1",
      digestPayload: { command, sha256: fileDigest(path) },
      delivery: "native-prompt-template",
    });
  });
}

export async function inspectModePackInventory(cwd: string, options: { packageContentHash?: string; includeBundledCode?: boolean; selection?: PortableModePackageSelection; useLatestSharedResources?: boolean; sharedResourcePins?: readonly ResourceDescriptor[]; purpose?: "export" } = {}): Promise<ModePackInventory> {
  const resolvedCwd = resolve(cwd);
  const startupConfig = options.purpose === "export" ? parseStartupConfig("all") : getStartupConfig();
  if (options.includeBundledCode && options.purpose !== "export") assertModeEnabledAtStartup("coding");
  const agentDir = getAgentDir();
  const diagnostics: ModePackInventoryDiagnostic[] = [];
  const resources: RuntimeModeResource[] = [];
  const resourcesByKey = new Map<string, RuntimeModeResource>();
  if (options.packageContentHash && options.purpose !== "export") {
    const metadata = readPortableModePackageManifest(options.packageContentHash);
    if (metadata) assertStartupModeSelection({ ...metadata.definition, moduleId: metadata.moduleId, packageContentHash: metadata.packageContentHash });
  }
  const selectedPackage = options.packageContentHash
    ? options.purpose === "export" ? readPortableModePackage(options.packageContentHash) : readPortableModePackageManifest(options.packageContentHash)
    : null;
  const bundledCode = options.includeBundledCode ? bundledCodeModePackage() : null;
  const selectedArchive = selectedPackage ?? (bundledCode && (!options.packageContentHash || bundledCode.packageContentHash === options.packageContentHash) ? bundledCode : null);
  if (options.packageContentHash && !selectedArchive) {
    throw new Error(`Selected portable Mode Pack is unavailable: ${options.packageContentHash}`);
  }
  if (selectedArchive && options.purpose !== "export") assertModeEnabledAtStartup({ ...selectedArchive.definition, moduleId: selectedArchive.moduleId, packageContentHash: selectedArchive.packageContentHash });
  // A clone of the bundled Code archive owns its stable logical IDs. Do not add
  // a second ambient Code catalog with different paths into this inventory.
  for (const resource of builtinResources(Boolean(selectedArchive), startupConfig)) pushResource(resources, resourcesByKey, resource);
  if (selectedArchive) {
    const archive = selectedArchive;
    const sharedProviders = new Map<string, SharedResourceClaim>();
    if (archive.sharedResources?.length && options.useLatestSharedResources) {
      const other = readLatestPortableModePackages(
        [archive.definition, ...(archive.profiles ?? [])].map((definition) => definition.modePackId),
        archive.sharedResources.map((binding) => binding.logicalId),
      );
      const resolution = resolveSharedResourceProviders([...other, archive]);
      if (resolution.conflicts.length) throw new Error(`Portable shared resource registry conflicts: ${JSON.stringify(resolution.conflicts)}`);
      for (const binding of archive.sharedResources) sharedProviders.set(`${binding.kind}:${binding.id}`, resolution.providers.get(binding.logicalId)!);
    } else if (archive.sharedResources?.length && options.sharedResourcePins) {
      for (const binding of archive.sharedResources) {
        const pin = options.sharedResourcePins.find((item) => item.kind === binding.kind && item.id === binding.id);
        if (!pin) continue;
        const own = sharedResourceClaims(archive).find((claim) => claim.binding.logicalId === binding.logicalId)!;
        if (pin.version === own.version && pin.contentHash === own.contentHash) continue;
        const providerArchive = readHistoricalSharedProvider(binding.logicalId, pin.version, pin.contentHash);
        const provider = providerArchive && sharedResourceClaims(providerArchive).find((claim) => claim.binding.logicalId === binding.logicalId);
        if (!provider) throw new Error(`Pinned shared resource provider is unavailable: ${binding.logicalId}@${pin.version} (${pin.contentHash})`);
        sharedProviders.set(`${binding.kind}:${binding.id}`, provider);
      }
    }
    const packageComponents = [archive.definition, ...(archive.profiles ?? [])].flatMap((definition) => definition.components);
    for (const entry of archive.resources) {
      const shared = sharedProviders.get(`${entry.kind}:${entry.id}`);
      const backingArchive = shared?.archive ?? archive;
      const backingEntry = shared?.resource ?? entry;
      const candidateFile = backingEntry.source.type === "bundled"
        ? resolve(portableModePackageDirectory(backingArchive.packageContentHash), backingEntry.source.path)
        : options.selection
          ? join(portablePackageRuntimeDirectory(backingArchive, options.selection), "node_modules", backingEntry.source.package)
          : null;
      if (!candidateFile) {
        pushResource(resources, resourcesByKey, {
          kind: entry.kind, id: entry.id, title: entry.id, version: packageComponents.find((candidate) =>
            entry.kind === "extension" ? candidate.type === "plugin" && candidate.id === entry.id
              : candidate.type === "workflow" ? entry.kind === "prompt" && entry.id === `workflow:${candidate.id}`
              : candidate.type === entry.kind && candidate.id === entry.id,
          )?.version ?? archive.packageContentHash,
          contentHash: backingEntry.contentHash, paths: [], pathHashes: {}, text: null,
          source: `portable:${backingArchive.packageContentHash}`, scope: shared ? "mode-shared" : "mode-private", synthetic: false, available: false,
        });
        continue;
      }
      const file = candidateFile;
      const paths = existsSync(file) ? [file] : [];
      const fileIsRegular = paths.length === 1 && statSync(file).isFile();
      const selected = options.purpose === "export" || !options.selection
        || options.selection.resources.some((item) => item.kind === entry.kind && item.id === entry.id && item.enabled);
      const bundledPath = backingEntry.source.type === "bundled" ? backingEntry.source.path : undefined;
      const declaredFile = bundledPath ? findPortableModeIntegrityFile(backingArchive, bundledPath) : undefined;
      if (backingEntry.source.type === "bundled" && !declaredFile) throw new Error(`Portable resource is absent from its package manifest: ${entry.id}`);
      if (selected && declaredFile) {
        // Merely listing the built-in Code definition must not materialize its
        // private package. An actual selected/exported package must exist.
        if (!fileIsRegular && (options.packageContentHash || options.selection || options.purpose === "export")) {
          throw new Error(`Selected portable resource is missing: ${entry.id}`);
        }
        // The manifest is metadata only; verify bytes before using them to
        // construct the runtime's expected path hashes or prompt text.
        if (fileIsRegular) verifyStoredPortableFile(file, declaredFile.bytes, declaredFile.contentHash);
      }
      const component = packageComponents.find((candidate) =>
        entry.kind === "extension" ? candidate.type === "plugin" && candidate.id === entry.id
          : candidate.type === "workflow" ? entry.kind === "prompt" && entry.id === `workflow:${candidate.id}`
          : candidate.type === entry.kind && candidate.id === entry.id,
      );
      pushResource(resources, resourcesByKey, {
        kind: entry.kind, id: entry.id, title: entry.id, version: shared?.version ?? component?.version ?? archive.packageContentHash, contentHash: backingEntry.contentHash,
        // Runtime evidence uses the bare SHA-256 hex produced by fileDigest;
        // package-manifest hashes include the "sha256:" algorithm prefix.
        paths, pathHashes: Object.fromEntries(paths.map((path) => [normalizePath(path), declaredFile ? declaredFile.contentHash.slice("sha256:".length) : (fileIsRegular && selected ? fileDigest(path) : backingEntry.contentHash)])),
        text: selected && (entry.kind === "skill" || entry.kind === "prompt") && fileIsRegular ? readText(file) : null,
        source: `portable:${backingArchive.packageContentHash}`, scope: shared ? "mode-shared" : "mode-private", synthetic: false, available: paths.length === 1,
        delivery: entry.delivery,
      });
    }
    for (const resource of projectCapabilityResources(resolvedCwd, archive.projectCapabilities)) {
      pushResource(resources, resourcesByKey, resource);
    }
  }
  // A portable package owns its exact resource selection. Other modes use
  // the same ambient inventory regardless of the selected startup modules.
  if (!selectedArchive) {
    const projectTrust = getProjectTrustStatus(resolvedCwd, agentDir);
    const settingsManager = SettingsManager.create(resolvedCwd, agentDir, { projectTrusted: projectTrust.trusted });
    const packageManager = new DefaultPackageManager({ cwd: resolvedCwd, agentDir, settingsManager });
    const localSkills = loadSkillsFromDir({ dir: localModeSkillsDirectory(), source: "pi-own-local-skills" });
    for (const diagnostic of localSkills.diagnostics) diagnostics.push({ severity: "warning", source: "pi-own-local-skills", message: diagnostic.message });
    for (const skill of localSkills.skills) {
      // Study's required logical IDs may point at the same physical file.
      // Keep the stable local ID too, so selecting the shared Skill in another
      // mode does not depend on whether Study was included at startup.
      if (resources.some((resource) => resource.source === "pi-own-mode-pack" && resource.paths.some((path) => normalizePath(path) === normalizePath(skill.filePath)))) continue;
      pushResource(resources, resourcesByKey, runtimeResource({ kind: "skill", id: `local.skill.${slug(skill.name)}`, title: skill.name, paths: [skill.filePath], source: "pi-own-local-skills", scope: "user", text: readText(skill.filePath) }));
    }

    try {
      const resolved = await packageManager.resolve(async (source) => {
        diagnostics.push({ severity: "warning", source, message: "Configured package is not installed and was skipped." });
        return "skip";
      });
      for (const resource of groupExtensions(resolved.extensions)) pushResource(resources, resourcesByKey, resource);
      for (const resource of mapIndividualResources("skill", resolved.skills)) pushResource(resources, resourcesByKey, resource);
      for (const resource of mapIndividualResources("prompt", resolved.prompts)) pushResource(resources, resourcesByKey, resource);
      for (const resource of mapIndividualResources("theme", resolved.themes)) pushResource(resources, resourcesByKey, resource);
    } catch (error) {
      diagnostics.push({
        severity: "error",
        source: null,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const catalog = new ResourceCatalog(
    resources.map((resource) => ({
      kind: resource.kind,
      id: resource.id,
      version: resource.version,
      contentHash: resource.contentHash,
      ...(resource.available === false ? { available: false } : {}),
      ...(resource.delivery ? { delivery: resource.delivery } : {}),
    })),
  );
  return {
    cwd: resolvedCwd,
    catalog,
    resources: resources.sort((left, right) => resourceKey(left.kind, left.id).localeCompare(resourceKey(right.kind, right.id))),
    resourcesByKey,
    diagnostics,
    builtinPacks: {
      ...(!selectedArchive ? createRuntimeBuiltinModePacks(catalog, (id) => isModeEnabledAtStartup(id, startupConfig)) : {}),
      ...(bundledCode ? { [bundledCode.definition.modePackId]: bundledCode.definition } : {}),
      ...(!selectedArchive && catalog.get("extension", "course-builder") ? {"course-builder": compileModePackDraft({ ...COURSE_BUILDER_DRAFT, components: COURSE_BUILDER_DRAFT.components.filter(component => component.type !== "skill" || !isBuiltinModeSkillDeleted(component.id)) }, catalog)} : {}),
      ...Object.fromEntries((selectedArchive ? [] : STUDY_RESEARCH_DRAFTS).filter((draft) => draft.components.every((component) =>
        catalog.get(component.type === "plugin" ? "extension" : "skill", component.id),
      )).map((draft) => [draft.modePackId, compileModePackDraft(draft, catalog)])),
    },
  };
}

function mapPath(
  resourceIdsByPath: Map<string, string>,
  resourceHashesByPath: Map<string, string>,
  resource: RuntimeModeResource,
): void {
  for (const path of resource.paths) {
    const key = normalizePath(path);
    const previous = resourceIdsByPath.get(key);
    if (previous && previous !== resource.id) throw new Error(`Mode Pack path is claimed by two resources: ${path}`);
    const digest = resource.pathHashes[key];
    if (!digest) throw new Error(`Mode Pack resource is missing its path digest: ${path}`);
    resourceIdsByPath.set(key, resource.id);
    resourceHashesByPath.set(key, digest);
  }
}

export function buildModePackRuntimePlanFromInventory(options: {
  snapshot: ResourceSnapshot;
  inventory: ModePackInventory;
  definition?: ModePackDefinition | null;
}): ModePackRuntimePlan {
  const snapshot = assertGenericModePackSnapshot(options.snapshot);
  assertStudyModeBoundary(snapshot);
  const definition = options.definition ? assertModePackDefinitionIntegrity(options.definition) : null;
  if (definition && definition.modePackId !== snapshot.profileId) {
    throw new Error("Mode Pack definition and snapshot profile differ");
  }
  const extensionPaths: string[] = [];
  const skillPaths: string[] = [];
  const promptPaths: string[] = [];
  const themePaths: string[] = [];
  const expectedSkillIds: string[] = [];
  const expectedPluginIds: string[] = [];
  const expectedPromptIds: string[] = [];
  const expectedThemeIds: string[] = [];
  const loadedResourceText: Array<{ id: string; text: string }> = [];
  const resourceIdsByPath = new Map<string, string>();
  const resourceHashesByPath = new Map<string, string>();
  const resourcePromptBlocksByKey = new Map<string, string>();

  for (const descriptor of snapshot.resources) {
    if (!descriptor.enabled) continue;
    const key = resourceKey(descriptor.kind, descriptor.id);
    const installed = options.inventory.resourcesByKey.get(key);
    if (!installed) {
      if (descriptor.required) throw new Error(`Required Mode Pack resource is missing: ${key}`);
      continue;
    }
    if (installed.version !== descriptor.version || installed.contentHash !== descriptor.contentHash) {
      throw new Error(`Mode Pack resource identity changed: ${key}`);
    }
    if (descriptor.kind === "extension" && descriptor.id === "learning-harness") {
      throw new Error("Generic Mode Packs cannot activate the course-only learning-harness extension");
    }
    const delivery = descriptor.delivery;
    if (installed.text && delivery !== "native-skill" && delivery !== "native-prompt-template") {
      loadedResourceText.push({ id: key, text: installed.text });
      resourcePromptBlocksByKey.set(key, formatModePackResourceBlock(key, installed.text));
    }
    if (descriptor.kind === "extension") {
      extensionPaths.push(...installed.paths);
      expectedPluginIds.push(descriptor.id);
    } else if (descriptor.kind === "skill") {
      if (delivery === "native-skill") {
        skillPaths.push(...installed.paths);
        expectedSkillIds.push(descriptor.id);
      }
    } else if (descriptor.kind === "prompt") {
      if (delivery === "native-prompt-template") {
        promptPaths.push(...installed.paths);
        expectedPromptIds.push(descriptor.id);
      }
    } else if (descriptor.kind === "theme") {
      themePaths.push(...installed.paths);
      expectedThemeIds.push(descriptor.id);
    }
    mapPath(resourceIdsByPath, resourceHashesByPath, installed);
  }

  const systemPrompt = formatModePackSystemPrompt(
    snapshot,
    loadedResourceText.sort((left, right) => left.id.localeCompare(right.id)),
  );
  if (Buffer.byteLength(systemPrompt, "utf8") > MAX_COMPILED_PROMPT_BYTES) {
    throw new Error(`Compiled Mode Pack prompt exceeds ${MAX_COMPILED_PROMPT_BYTES} bytes`);
  }
  return {
    snapshot,
    definition,
    toolNames: [...snapshot.tools],
    extensionPaths: [...new Set(extensionPaths)].sort(),
    skillPaths: [...new Set(skillPaths)].sort(),
    promptPaths: [...new Set(promptPaths)].sort(),
    themePaths: [...new Set(themePaths)].sort(),
    expected: {
      activeTools: [...snapshot.tools],
      loadedSkillIds: [...new Set(expectedSkillIds)].sort(),
      loadedPluginIds: [...new Set(expectedPluginIds)].sort(),
      loadedPromptIds: [...new Set(expectedPromptIds)].sort(),
      loadedThemeIds: [...new Set(expectedThemeIds)].sort(),
    },
    systemPrompt,
    systemPromptMode: snapshot.modePackSystemPromptMode ?? (snapshot.profileId === "coding" ? "append" : "replace"),
    resourceIdsByPath,
    resourceHashesByPath,
    resourcePromptBlocksByKey,
  };
}

export async function buildModePackRuntimePlan(options: {
  snapshot: ResourceSnapshot;
  cwd: string;
  definition?: ModePackDefinition | null;
}): Promise<ModePackRuntimePlan> {
  const inventory = await inspectModePackInventory(options.cwd, {
    ...(options.snapshot.packageContentHash ? { packageContentHash: options.snapshot.packageContentHash } : {}),
    ...(options.snapshot.packageContentHash ? { selection: { resources: options.snapshot.resources.map((resource) => ({ kind: resource.kind, id: resource.id, enabled: resource.enabled })) } } : {}),
    ...(options.snapshot.packageContentHash ? { sharedResourcePins: options.snapshot.resources } : {}),
    ...(options.snapshot.packageContentHash && !readPortableModePackageManifest(options.snapshot.packageContentHash) ? { includeBundledCode: true } : {}),
  });
  if (inventory.diagnostics.some((item) => item.severity === "error")) {
    throw new Error(inventory.diagnostics.map((item) => item.message).join("; "));
  }
  return buildModePackRuntimePlanFromInventory({
    snapshot: options.snapshot,
    inventory,
    definition: options.definition,
  });
}

function loadedPath(value: { path?: string; filePath?: string; sourcePath?: string; sourceInfo?: { path?: string } }): string | null {
  return value.filePath ?? value.sourcePath ?? value.path ?? value.sourceInfo?.path ?? null;
}

function idsFromLoadedPaths(
  values: Array<{ path?: string; filePath?: string; sourcePath?: string; sourceInfo?: { path?: string } }>,
  plan: ModePackRuntimePlan,
  syntheticKind: ResourceKind,
): string[] {
  const loadedPaths = new Set<string>();
  const unexpected = new Set<string>();
  for (const value of values) {
    const path = loadedPath(value);
    if (!path || path.startsWith("<")) continue;
    // Pi 1.0 names its Host-owned MCP extension canonically instead of using
    // the legacy <inline:pi-native-mcp> path. Exempt only that exact identity;
    // other loaded plugins still require a selected physical resource.
    if (syntheticKind === "extension" && path === "builtin:mcp") continue;
    const normalized = normalizePath(path);
    loadedPaths.add(normalized);
    if (![...plan.resourceIdsByPath.keys()].some((root) => normalized === root || normalized.startsWith(`${root}/`))) unexpected.add(`unexpected:${normalized}`);
  }

  const ids = new Set<string>(unexpected);
  const expectedIds = syntheticKind === "skill"
    ? plan.expected.loadedSkillIds
    : syntheticKind === "extension"
      ? plan.expected.loadedPluginIds
      : syntheticKind === "prompt"
        ? plan.expected.loadedPromptIds
        : plan.expected.loadedThemeIds;
  for (const id of expectedIds) {
    const key = resourceKey(syntheticKind, id);
    const expectedBlock = plan.resourcePromptBlocksByKey.get(key);
    if (expectedBlock) {
      if (plan.systemPrompt.includes(expectedBlock)) ids.add(id);
      continue;
    }
    const paths = [...plan.resourceIdsByPath.entries()]
      .filter(([, resourceId]) => resourceId === id)
      .map(([path]) => path);
    if (paths.length === 0) {
      if (expectedBlock) ids.add(id);
      continue;
    }
    const current = paths.every((path) => {
      const isDirectory = existsSync(path) && statSync(path).isDirectory();
      if (!isDirectory && !loadedPaths.has(path)) return false;
      if (isDirectory && ![...loadedPaths].some((loaded) => loaded === path || loaded.startsWith(`${path}/`))) return false;
      if (isDirectory) return true;
      try {
        const hash = plan.resourceHashesByPath.get(path);
        if (!hash || !/^[a-f0-9]{64}$/u.test(hash)) return false;
        // A selected package file was already verified while constructing the
        // plan. Reuse that identity check and only hash again if it changed.
        const size = statSync(path).size;
        if (size > MAX_RESOURCE_TEXT_BYTES) return false;
        verifyStoredPortableFile(path, size, `sha256:${hash}`);
        return true;
      } catch {
        return false;
      }
    });
    if (current) ids.add(id);
  }

  return [...ids].sort();
}

function selectedPluginToolNames(session: RuntimeSessionLike, plan: ModePackRuntimePlan): string[] {
  const selectedPluginPaths = new Set(plan.extensionPaths.map(normalizePath));
  // Extension objects are the authoritative ownership boundary: the SDK
  // carries their path and registered tools even when a later registry refresh
  // has normalized source metadata. Do not infer from package IDs or names.
  const extensionRecords = session.resourceLoader.getExtensions().extensions;
  // A selected directory can resolve to its concrete index file. Ownership
  // stays tied to that declared physical source; unselected extensions never
  // become active merely because they are loaded in the same host process.
  const physicalRecords = extensionRecords.filter((extension) => typeof extension.path === "string" && !extension.path.startsWith("<"));
  const exactRecords = physicalRecords.filter((extension) => {
    const path = normalizePath(extension.path!);
    return [...selectedPluginPaths].some((selected) => path === selected || path.startsWith(`${selected}/`));
  });
  const ownedRecords = exactRecords;
  const registered = ownedRecords
    .flatMap((extension) => extension.tools ? [...extension.tools.keys()] : []);
  const sourced = session
    .getAllTools()
    .filter((tool) => {
      const source = tool.sourceInfo;
      if (!source || typeof source !== "object" || Array.isArray(source) || !("path" in source)) return false;
      const path = source.path;
      return typeof path === "string" && Boolean(path) && !path.startsWith("<") && selectedPluginPaths.has(normalizePath(path));
    })
    .map((tool) => tool.name);
  return [...new Set([...registered, ...sourced])].sort();
}

export function expectedModePackActiveTools(session: RuntimeSessionLike, plan: ModePackRuntimePlan): string[] {
  const tools = resolveShellTools(plan.toolNames, session.settingsManager.getDefaultTools());
  const hostSubagentTools = hostBaselineToolNames(session);
  return [...new Set([...tools, ...selectedPluginToolNames(session, plan), ...hostSubagentTools, ...nativeMcpDirectToolNames(session.resourceLoader.getExtensions().extensions)])].sort();
}

export function applyModePackToolSelection(session: RuntimeSessionLike, plan: ModePackRuntimePlan): string[] {
  const active = expectedModePackActiveTools(session, plan);
  const known = new Set(session.getAllTools().map((tool) => tool.name));
  const missing = active.filter((name) => !known.has(name));
  if (missing.length > 0) throw new Error(`Mode Pack tools were not registered: ${missing.join(", ")}`);
  const mutating = session as RuntimeSessionLike & { setActiveToolsByName(toolNames: string[]): void };
  mutating.setActiveToolsByName(active);
  return active;
}

/** Project resources are bound separately from the immutable mode snapshot. */
export function projectSkillEvidenceIds(paths: readonly string[]): string[] {
  return [...new Set(paths.map((path) => `project-skill:${normalizePath(path)}`))].sort();
}

export function collectModePackRuntimeEvidence(
  session: RuntimeSessionLike,
  plan: ModePackRuntimePlan,
  authorizedProjectSkillFiles: readonly string[] = [],
): ModePackRuntimeEvidence {
  const loader = session.resourceLoader;
  // Pi 0.87 exposes the effective prompt through AgentSession.systemPrompt;
  // AgentState.systemPrompt is a legacy compatibility field and may be empty.
  const systemPrompt = session.systemPrompt ?? session.agent?.state?.systemPrompt ?? "";
  const skills = loader.getSkills().skills;
  const authorized = new Set(authorizedProjectSkillFiles.map(normalizePath));
  const actualProjectSkills = new Set<string>();
  const authorizedLoadedPaths = new Set<string>();
  if (authorized.size) {
    for (const skill of skills) {
      const path = loadedPath(skill);
      if (!path || path.startsWith("<")) continue;
      const physical = normalizePath(realpathSync(path));
      if (authorized.has(physical)) {
        authorizedLoadedPaths.add(normalizePath(path));
        actualProjectSkills.add(`project-skill:${physical}`);
      }
    }
  }
  const skillIds = idsFromLoadedPaths(skills, { ...plan, systemPrompt }, "skill")
    .filter((id) => !id.startsWith("unexpected:") || !authorizedLoadedPaths.has(id.slice("unexpected:".length)));
  return {
    activeTools: [...session.getActiveToolNames()].sort(),
    loadedSkillIds: [...new Set([...skillIds, ...actualProjectSkills])].sort(),
    loadedPluginIds: idsFromLoadedPaths(loader.getExtensions().extensions, { ...plan, systemPrompt }, "extension"),
    loadedPromptIds: idsFromLoadedPaths(loader.getPrompts().prompts, { ...plan, systemPrompt }, "prompt"),
    loadedThemeIds: idsFromLoadedPaths(loader.getThemes().themes, { ...plan, systemPrompt }, "theme"),
    systemPrompt,
  };
}

export function summarizeInventory(inventory: ModePackInventory): Array<{
  kind: ResourceKind;
  id: string;
  title: string;
  version: string;
  contentHash: string;
  source: string;
  scope: string;
}> {
  return inventory.resources.map(({ kind, id, title, version, contentHash: hash, source, scope }) => ({
    kind,
    id,
    title,
    version,
    contentHash: hash,
    source,
    scope,
  }));
}
