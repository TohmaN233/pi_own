import { closeSync, fstatSync, openSync, readFileSync, readdirSync, statSync, type BigIntStats } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { runtimeHomeDirectory } from "./runtime-home.ts";
import { MODE_PACK_BINDING_CUSTOM_TYPE, recoverModePackBindingHistory, type ModePackEntryLike } from "../../../packages/mode-pack-host/src/index.ts";
import { parsePortableModePackage, portableModuleProfileIds, type PortableModePackage } from "../../../packages/mode-pack-host/src/portable-mode-package.ts";
import { readVerifiedPortableWorkerManifestHeaderSync } from "./portable-mode-package-index-store.ts";
import { getStartupConfig, isModeEnabledAtStartup, ModeDisabledAtStartupError, parseStartupConfig, type StartupConfig, type StartupModeIdentity } from "./startup-config.ts";
import { RUNTIME_JOURNAL_CUSTOM_TYPE, RuntimeSessionHost } from "../../../packages/pi-runtime-host/src/runtime-session-host.ts";

type ParentEntry = ModePackEntryLike & { id: string };
type StudyWorkerManifest = Readonly<{
  packageContentHash: string;
  moduleId?: string;
  layout: Parameters<typeof portableModuleProfileIds>[0];
  hasStudyHarness: boolean;
}>;

const MAX_WORKER_MANIFESTS = 256;
const MAX_WORKER_MANIFEST_METADATA_BYTES = 4 * 1024 * 1024;
const workerManifests = new Map<string, { stamp: string; size: number; value: StudyWorkerManifest }>();
let workerManifestBytes = 0;

function dropWorkerManifest(path: string): void {
  const cached = workerManifests.get(path);
  if (cached) { workerManifests.delete(path); workerManifestBytes -= cached.size; }
}

function freezeMetadata(value: unknown): void {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
  Object.freeze(value);
  if (Array.isArray(value)) for (const item of value) freezeMetadata(item);
  else for (const item of Object.values(value)) freezeMetadata(item);
}

function workerManifestView(manifest: Pick<PortableModePackage, "packageContentHash" | "moduleId" | "definition" | "profiles"> & { runtimeAssets?: ReadonlyArray<{ kind: string; id: string }> }): StudyWorkerManifest {
  // Retain only the fields consumed by worker admission; in particular do not
  // pin the package's full file catalog or dependency graph in worker memory.
  const layout = { moduleId: manifest.moduleId, definition: { modePackId: manifest.definition.modePackId },
    profiles: manifest.profiles?.map(({ modePackId }) => ({ modePackId })) };
  const value = { packageContentHash: manifest.packageContentHash, moduleId: manifest.moduleId, layout,
    hasStudyHarness: Boolean(manifest.runtimeAssets?.some(asset => asset.kind === "harness" && asset.id === "study-research")) };
  freezeMetadata(value);
  return value;
}

function manifestStamp(info: BigIntStats): string {
  if (!info.isFile()) throw new Error("Study worker package manifest is not a regular file");
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

/** Detached children receive the process-frozen selection, never a later ambient edit. */
export function studyWorkerEnvironment(agentDir: string, base: NodeJS.ProcessEnv = process.env, config = getStartupConfig()): NodeJS.ProcessEnv {
  if (!isAbsolute(agentDir)) throw new Error("Study worker agent directory must be absolute");
  return { ...base, PI_CODING_AGENT_DIR: agentDir, PI_ENABLED_MODE_MODULES: config.modules.join(","), PI_STARTUP_CONFIG_FINGERPRINT: config.fingerprint };
}

/** A manual entry uses its own startup selection; a launched child also verifies its parent's pin. */
export function studyWorkerStartupConfig(env: NodeJS.ProcessEnv = process.env): StartupConfig {
  const config = getStartupConfig();
  const supplied = parseStartupConfig(env.PI_ENABLED_MODE_MODULES);
  if (supplied.fingerprint !== config.fingerprint || (env.PI_STARTUP_CONFIG_FINGERPRINT !== undefined && env.PI_STARTUP_CONFIG_FINGERPRINT !== config.fingerprint)) {
    throw new Error("STUDY_WORKER_STARTUP_CONFIG_MISMATCH: worker startup selection differs from its frozen parent configuration");
  }
  assertStudyWorkerEnabled(config);
  return config;
}

export function assertStudyWorkerEnabled(config = getStartupConfig()): void {
  if (!config.all && !config.modules.includes("study-research") && !config.modules.some(token => token.startsWith("module:") || token.startsWith("package:"))) {
    throw new ModeDisabledAtStartupError("study-research");
  }
}

export function studyWorkerAgentDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const directory = env.PI_CODING_AGENT_DIR ?? join(runtimeHomeDirectory(), ".pi", "agent");
  if (!isAbsolute(directory)) throw new Error("Study worker agent directory must be absolute");
  return directory;
}

function readManifest(agentDir: string, hash: string): StudyWorkerManifest {
  if (!/^sha256:[a-f0-9]{64}$/u.test(hash)) throw new Error("Invalid Study worker parent package hash");
  const path = resolve(join(agentDir, "mode-packs", "packages", hash.slice(7), "manifest.json"));
  let stamp: string, sourceBytes: number;
  try { const info = statSync(path, { bigint: true }); stamp = manifestStamp(info); sourceBytes = Number(info.size); }
  catch (error) { dropWorkerManifest(path); throw error; }
  const cached = workerManifests.get(path);
  if (cached?.stamp === stamp) {
    workerManifests.delete(path); workerManifests.set(path, cached);
    return cached.value;
  }
  dropWorkerManifest(path);
  const started = performance.now();
  const indexed = readVerifiedPortableWorkerManifestHeaderSync(agentDir, hash, stamp);
  if (indexed.status === "verified") {
    if (manifestStamp(statSync(path, { bigint: true })) !== stamp) {
      throw new Error("Study worker package manifest changed during indexed validation");
    }
    const value = workerManifestView(indexed.header);
    const size = Buffer.byteLength(JSON.stringify(value), "utf8");
    if (indexed.header.fileCount >= 1000) console.info("[study-worker] indexed package header verified", {
      packageContentHash: hash, headerBytes: indexed.headerBytes, files: indexed.header.fileCount,
      durationMs: Math.round(performance.now() - started), rssMiB: Math.round(process.memoryUsage().rss / 1024 ** 2),
    });
    if (size <= MAX_WORKER_MANIFEST_METADATA_BYTES) {
      while ((workerManifests.size >= MAX_WORKER_MANIFESTS || workerManifestBytes + size > MAX_WORKER_MANIFEST_METADATA_BYTES) && workerManifests.size) {
        dropWorkerManifest(workerManifests.keys().next().value!);
      }
      workerManifests.set(path, { stamp, size, value }); workerManifestBytes += size;
    }
    return value;
  }
  const file = openSync(path, "r");
  try {
    if (manifestStamp(fstatSync(file, { bigint: true })) !== stamp) throw new Error("Study worker package manifest changed before reading");
    const raw = JSON.parse(readFileSync(file, "utf8")) as PortableModePackage;
    const manifest = parsePortableModePackage(raw, { storedManifest: !raw.files?.some(item => typeof item.base64 === "string") });
    if (manifest.packageContentHash !== hash) throw new Error("Study worker package directory identity mismatch");
    if (manifestStamp(fstatSync(file, { bigint: true })) !== stamp || manifestStamp(statSync(path, { bigint: true })) !== stamp) {
      throw new Error("Study worker package manifest changed during validation");
    }
    const value = workerManifestView(manifest), size = Buffer.byteLength(JSON.stringify(value), "utf8");
    if (sourceBytes >= 1024 * 1024) console.info("[study-worker] large manifest verified", {
      packageContentHash: hash, bytes: sourceBytes, files: manifest.files.length,
      durationMs: Math.round(performance.now() - started), rssMiB: Math.round(process.memoryUsage().rss / 1024 ** 2),
    });
    if (size <= MAX_WORKER_MANIFEST_METADATA_BYTES) {
      while ((workerManifests.size >= MAX_WORKER_MANIFESTS || workerManifestBytes + size > MAX_WORKER_MANIFEST_METADATA_BYTES) && workerManifests.size) {
        dropWorkerManifest(workerManifests.keys().next().value!);
      }
      workerManifests.set(path, { stamp, size, value }); workerManifestBytes += size;
    }
    return value;
  } finally { closeSync(file); }
}

/** Worker entry preflight only: a selected custom Course package cannot boot a
 * Study Harness merely because its identity is syntactically custom. */
export function assertStudyWorkerPackageAvailable(agentDir: string, config = getStartupConfig()): void {
  assertStudyWorkerEnabled(config);
  if (config.all || config.modules.includes("study-research")) return;
  const root = join(agentDir, "mode-packs", "packages");
  let directories;
  try { directories = readdirSync(root, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ModeDisabledAtStartupError("study-research"); throw error; }
  for (const entry of directories) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/u.test(entry.name)) continue;
    const hash = `sha256:${entry.name}`;
    // Package-only selection reads only its own exact manifest.
    if (!config.modules.some(token => token.startsWith("module:")) && !config.modules.includes(`package:${hash}`)) continue;
    const archive = readManifest(agentDir, hash);
    if (!archive.hasStudyHarness) continue;
    if (isModeEnabledAtStartup({ profileId: archive.layout.definition.modePackId, moduleId: archive.moduleId, packageContentHash: hash }, config)) return;
  }
  throw new ModeDisabledAtStartupError("study-research");
}

/** No Agent, resource inventory or portable runtime is opened here. The parent
 * binding and immutable package manifest are the only authority for custom work. */
export function studyWorkerIdentityEnabled(identity: StartupModeIdentity, manifest: PortableModePackage | null, config = getStartupConfig()): boolean {
  if (!identity.packageContentHash) return studyWorkerIdentityEnabledFromView(identity, null, config);
  if (!manifest || manifest.packageContentHash !== identity.packageContentHash) throw new Error("Study worker parent package identity mismatch");
  return studyWorkerIdentityEnabledFromView(identity, { packageContentHash: manifest.packageContentHash, moduleId: manifest.moduleId,
    layout: manifest, hasStudyHarness: Boolean(manifest.runtimeAssets?.some(asset => asset.kind === "harness" && asset.id === "study-research")) }, config);
}

function studyWorkerIdentityEnabledFromView(identity: StartupModeIdentity, manifest: StudyWorkerManifest | null, config: StartupConfig): boolean {
  if (identity.packageContentHash) {
    if (!manifest || manifest.packageContentHash !== identity.packageContentHash) throw new Error("Study worker parent package identity mismatch");
    const profileId = identity.profileId ?? identity.modePackId;
    // portableModuleProfileIds consumes only these three authenticated fields;
    // the partial layout never leaves worker admission as an archive.
    const layout = profileId ? portableModuleProfileIds(manifest.layout, profileId) : null;
    if (!profileId || !layout?.profileIds.includes(profileId) || !manifest.hasStudyHarness) return false;
    return isModeEnabledAtStartup({ ...identity, moduleId: manifest.moduleId }, config);
  }
  const profileId = identity.profileId ?? identity.modePackId;
  return (profileId === "study-research.study" || profileId === "study-research.research" || profileId === "study-research") && isModeEnabledAtStartup(identity, config);
}

/** Host worker composition only. Portable domain services receive this callback
 * explicitly, so they never discover an ambient Host registry themselves. */
export function createStudyWorkerSessionEligibility(agentDir: string, config = getStartupConfig(), sessionsDirectory = process.env.PI_CODING_AGENT_SESSION_DIR ?? join(agentDir, "sessions")): (sessionId: string) => boolean {
  if (!isAbsolute(agentDir)) throw new Error("Study worker agent directory must be absolute");
  if (!isAbsolute(sessionsDirectory)) throw new Error("Study worker sessions directory must be absolute");
  const files = new Map<string, { path: string; stamp: string; entries: ParentEntry[] }>();
  const reportedDisabled = new Set<string>();
  return sessionId => {
    if (config.all) return true;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(sessionId)) throw new Error("Invalid Study worker parent session ID");
    const root = sessionsDirectory;
    const cached = files.get(sessionId);
    let entries: ParentEntry[] | undefined;
    if (cached) {
      const stat = statSync(cached.path, { bigint: true });
      const stamp = `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      if (stamp === cached.stamp) entries = cached.entries;
      else files.delete(sessionId);
    }
    if (!entries) {
      let directories;
      try { directories = readdirSync(root, { withFileTypes: true }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
      for (const project of [root, ...directories.filter(directory => directory.isDirectory()).map(directory => join(root, directory.name))]) {
        for (const file of readdirSync(project, { withFileTypes: true })) {
          if (!file.isFile() || !file.name.endsWith(`_${sessionId}.jsonl`)) continue;
          const path = join(project, file.name);
          const before = statSync(path, { bigint: true });
          const stamp = `${before.size}:${before.mtimeNs}:${before.ctimeNs}`;
          const lines = readFileSync(path, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
          const after = statSync(path, { bigint: true });
          if (stamp !== `${after.size}:${after.mtimeNs}:${after.ctimeNs}`) throw new Error("Study worker parent session changed during startup inspection");
          if (lines[0]?.type !== "session" || lines[0]?.id !== sessionId) throw new Error("Study worker parent session header mismatch");
          if (entries) throw new Error("Study worker parent session identity is ambiguous");
          entries = lines.slice(1).filter(entry => entry.type === "custom" && [MODE_PACK_BINDING_CUSTOM_TYPE, RUNTIME_JOURNAL_CUSTOM_TYPE].includes(entry.customType));
          files.set(sessionId, { path, stamp, entries: entries! });
        }
      }
    }
    if (!entries) return false;
    const snapshot = recoverModePackBindingHistory(entries, sessionId).current?.snapshot;
    // Legacy Harness-bound tasks belong to the builtin Study module. A custom
    // selection must always prove an exact committed Mode Pack parent binding.
    if (!snapshot) {
      const legacy = new RuntimeSessionHost({ getSessionId: () => sessionId, getBranch: () => entries!,
        appendCustomEntry: () => { throw new Error("Worker admission cannot mutate the parent session"); } }).recover();
      return legacy.binding !== null && isModeEnabledAtStartup("study-research", config);
    }
    let manifest: StudyWorkerManifest | null = null;
    if (snapshot.packageContentHash) {
      manifest = readManifest(agentDir, snapshot.packageContentHash);
    }
    const enabled = studyWorkerIdentityEnabledFromView(snapshot, manifest, config);
    const refusal = `${sessionId}:${snapshot.resourceSnapshotId}`;
    if (!enabled && !reportedDisabled.has(refusal)) {
      reportedDisabled.add(refusal);
      console.info("[study-worker] parent session disabled at startup; queued work preserved", { sessionId, profileId: snapshot.profileId, fingerprint: config.fingerprint });
    }
    return enabled;
  };
}
