import { isModeEnabledAtStartup } from "./startup-config";
import { AsyncLocalStorage } from "node:async_hooks";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { stableStringify } from "../../../packages/harness-core/src/index.ts";
import { assertPortableModePackageContentHash, parsePortableModePackage, type PortableModePackage } from "../../../packages/mode-pack-host/src/portable-mode-package.ts";
import { freezePortableObjectWithoutGetters, getPortableModeIndexBacking, type PortableModeCompactRuntimeManifestHeader } from "../../../packages/mode-pack-host/src/portable-mode-package-index.ts";
import {
  persistPortableModePackageIndexSync,
  readVerifiedPortableModePackageIndexSync,
  removePortableModePackageIndexSync,
  tryPersistPortableModePackageIndexSync,
} from "./portable-mode-package-index-store";
import { modePackStorePathFromEnvironment } from "./mode-pack-paths";
import { bundledCodeModePackage } from "./bundled-code-mode-package";
import type { ResourceSnapshot } from "../../../packages/harness-contracts/src/index.ts";
import { isExplicitlyUninstalledPackage } from "./resource-uninstall-state";
import { createPortableModeFileIntegrity } from "./portable-mode-file-integrity.mjs";
import type { PortableModeExecutionView } from "./portable-mode-execution-view";

export function portableModePackageDirectory(hash: string): string {
  const contentHash = assertPortableModePackageContentHash(hash);
  return join(getAgentDir(), "mode-packs", "packages", contentHash.slice("sha256:".length));
}

const candidates = new AsyncLocalStorage<ReadonlyMap<string, PortableModePackage>>();
const verifiedFiles = new Map<string, string>();
const MAX_VERIFIED_FILES = 100_000;
const reportedIncompleteBuiltins = new Set<string>();
// Verification is synchronous, so one bounded scratch buffer can be safely
// reused even for very large packages with many small files.
const verificationBuffer = Buffer.allocUnsafe(64 * 1024);
const MANIFEST_CACHE_BYTES = 128 * 1024 * 1024;
const MAX_CACHED_MANIFESTS = 1024;
const manifestCache = new Map<string, { stamp: string; size: number; archive: PortableModePackage; legacy: boolean }>();
const integrityIndexes = new WeakMap<PortableModePackage, ReadonlyMap<string, PortableModePackage["files"][number]>>();
let cachedManifestBytes = 0;

function freezePackage(value: unknown): void {
  freezePortableObjectWithoutGetters(value);
}

function discardCachedManifest(path: string): void {
  const cached = manifestCache.get(path);
  if (cached) { manifestCache.delete(path); cachedManifestBytes -= cached.size; }
}

function cacheManifestEntry(manifest: string, entry: { stamp: string; size: number; archive: PortableModePackage; legacy: boolean }): void {
  if (entry.legacy || entry.size > MANIFEST_CACHE_BYTES) return;
  freezePackage(entry.archive);
  while ((cachedManifestBytes + entry.size > MANIFEST_CACHE_BYTES || manifestCache.size >= MAX_CACHED_MANIFESTS) && manifestCache.size)
    discardCachedManifest(manifestCache.keys().next().value!);
  manifestCache.set(manifest, entry);
  cachedManifestBytes += entry.size;
}

/** Reuse only a fully parsed, immutable stored manifest whose file identity is
 * unchanged. Individual package files still undergo normal verification. */
function parsedManifestAt(contentHash: string): { archive: PortableModePackage; legacy: boolean } {
  const directory = portableModePackageDirectory(contentHash);
  const manifest = join(directory, "manifest.json");
  const before = statSync(manifest, { bigint: true });
  if (!before.isFile()) throw new Error(`Portable Mode Package manifest is not a regular file: ${contentHash}`);
  const stamp = `${before.dev}:${before.ino}:${before.size}:${before.mtimeNs}:${before.ctimeNs}`;
  const prior = manifestCache.get(manifest);
  if (prior?.stamp === stamp) {
    manifestCache.delete(manifest); manifestCache.set(manifest, prior);
    return prior;
  }
  discardCachedManifest(manifest);
  const started = performance.now();
  const indexed = readVerifiedPortableModePackageIndexSync(getAgentDir(), contentHash, directory, stamp);
  if (indexed.status === "verified") {
    const afterIndexed = statSync(manifest, { bigint: true });
    if (`${afterIndexed.dev}:${afterIndexed.ino}:${afterIndexed.size}:${afterIndexed.mtimeNs}:${afterIndexed.ctimeNs}` !== stamp) {
      throw new Error(`Portable Mode Package manifest changed while reading index: ${contentHash}`);
    }
    if (indexed.header.fileCount >= 1000) {
      console.info("[mode-pack] indexed package header verified", {
        packageContentHash: contentHash, headerBytes: indexed.headerBytes, files: indexed.header.fileCount,
        durationMs: Math.round(performance.now() - started), rssMiB: Math.round(process.memoryUsage().rss / 1024 ** 2),
      });
    }
    const entry = { stamp, size: indexed.headerBytes, archive: indexed.archive, legacy: false };
    cacheManifestEntry(manifest, entry);
    return entry;
  }
  const raw = JSON.parse(readFileSync(manifest, "utf8")) as PortableModePackage;
  const legacy = raw.files?.some((file) => typeof file.base64 === "string") ?? false;
  const archive = parsePortableModePackage(raw, legacy ? undefined : { storedManifest: true });
  const after = statSync(manifest, { bigint: true });
  if (`${after.dev}:${after.ino}:${after.size}:${after.mtimeNs}:${after.ctimeNs}` !== stamp)
    throw new Error(`Portable Mode Package manifest changed while reading: ${contentHash}`);
  if (archive.packageContentHash !== contentHash || resolve(directory) !== resolve(portableModePackageDirectory(archive.packageContentHash)))
    throw new Error(`Portable Mode Package directory identity mismatch: ${contentHash}`);
  const size = Number(before.size);
  if (size >= 1024 * 1024) console.info("[mode-pack] large stored manifest verified", {
    packageContentHash: contentHash, bytes: size, files: archive.files.length,
    durationMs: Math.round(performance.now() - started), rssMiB: Math.round(process.memoryUsage().rss / 1024 ** 2),
  });
  if (!legacy && (registeredPackageHashes().has(contentHash) || registeredBuiltinPackageHashes().has(contentHash))) {
    const receipt = tryPersistPortableModePackageIndexSync(getAgentDir(), archive, directory);
    if (receipt) {
      const currentStat = statSync(manifest, { bigint: true });
      const currentStamp = `${currentStat.dev}:${currentStat.ino}:${currentStat.size}:${currentStat.mtimeNs}:${currentStat.ctimeNs}`;
      const migrated = readVerifiedPortableModePackageIndexSync(getAgentDir(), contentHash, directory, currentStamp);
      if (migrated.status === "verified") {
        const entry = { stamp: currentStamp, size: migrated.headerBytes, archive: migrated.archive, legacy: false };
        cacheManifestEntry(manifest, entry);
        return entry;
      }
    }
  }
  cacheManifestEntry(manifest, { stamp, size, archive, legacy });
  return { archive, legacy };
}

/** Serialization can be reused only for the exact frozen stored object, after
 * checking the manifest's own identity again. This does not verify payload
 * files: installers must still check every file before publishing a runtime. */
export function isCurrentStoredPortableManifest(archive: PortableModePackage): boolean {
  const manifest = join(portableModePackageDirectory(archive.packageContentHash), "manifest.json");
  if (manifestCache.get(manifest)?.archive !== archive) return false;
  return parsedManifestAt(archive.packageContentHash).archive === archive;
}

/** Pass this small identity through the private Worker bootstrap channel. The
 * Host retains the hash index and answers only relative-file metadata lookups. */
export function portableModePackageIntegrityDescriptor(archive: PortableModePackage): { packageContentHash: string; packageRoot: string } {
  return { packageContentHash: archive.packageContentHash, packageRoot: portableModePackageDirectory(archive.packageContentHash) };
}

export const hasPortableModeIndexedLookup = true;

export function findPortableModeIntegrityFile(
  archive: PortableModePackage,
  path: string,
): { path: string; bytes: number; contentHash: string; base64?: string } | undefined {
  if (typeof path !== "string" || !path || path.includes("\\") || path.includes(":") || path.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error("Portable integrity lookup has an invalid relative path");
  }
  const backing = getPortableModeIndexBacking(archive);
  if (backing) {
    return backing.lookupEntry(path);
  }
  let files = integrityIndexes.get(archive);
  if (!files) { files = new Map(archive.files.map((file) => [file.path, file])); integrityIndexes.set(archive, files); }
  const record = files.get(path);
  if (!record) return undefined;
  return { path: record.path, bytes: record.bytes, contentHash: record.contentHash, ...(record.base64 ? { base64: record.base64 } : {}) };
}

export function lookupPortableModeIntegrityFile(archive: PortableModePackage, request: { packageContentHash: string; path: string }): { path: string; bytes: number; contentHash: string } {
  if (request.packageContentHash !== archive.packageContentHash || typeof request.path !== "string" || !request.path
    || request.path.includes("\\") || request.path.includes(":") || request.path.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error("Portable integrity lookup has an invalid package identity or relative path");
  }
  const record = findPortableModeIntegrityFile(archive, request.path);
  if (!record) throw new Error(`Portable runtime file is undeclared: ${request.path}`);
  return { path: record.path, bytes: record.bytes, contentHash: record.contentHash };
}

export function portableModePackageSummaryStats(archive: Pick<PortableModePackage, "files">): { fileCount: number; totalBytes: number } {
  const backing = getPortableModeIndexBacking(archive);
  if (backing) return backing.summary;
  return {
    fileCount: archive.files.length,
    totalBytes: archive.files.reduce((sum, file) => sum + file.bytes, 0),
  };
}

export function readIndexedPortableRuntimeManifest(
  archive: PortableModePackage,
  manifestPath: string,
): PortableModeCompactRuntimeManifestHeader | undefined {
  return getPortableModeIndexBacking(archive)?.readRuntimeManifestHeader(manifestPath);
}

export function persistInstalledPortableModePackageIndex(archive: PortableModePackage): void {
  const agentDir = getAgentDir();
  const directory = portableModePackageDirectory(archive.packageContentHash);
  const manifest = join(directory, "manifest.json");
  if (!existsSync(manifest)) return;
  const info = statSync(manifest, { bigint: true });
  const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  if (readVerifiedPortableModePackageIndexSync(agentDir, archive.packageContentHash, directory, stamp).status === "verified") {
    return;
  }
  discardCachedManifest(manifest);
  const storedRaw = JSON.parse(readFileSync(manifest, "utf8")) as PortableModePackage;
  const storedArchive = storedRaw.moduleId === archive.moduleId && storedRaw.definition?.modePackId === archive.definition.modePackId
    ? archive
    : parsePortableModePackage(storedRaw, { storedManifest: !storedRaw.files?.some((file) => typeof file.base64 === "string") });
  persistPortableModePackageIndexSync(agentDir, storedArchive, directory);
}

export function forgetPortableModePackageIndexes(hashes: readonly string[]): void {
  const agentDir = getAgentDir();
  for (const hash of hashes) {
    discardCachedManifest(join(portableModePackageDirectory(hash), "manifest.json"));
    removePortableModePackageIndexSync(agentDir, hash);
  }
}

/** Launch verified bootstrap bytes from memory, so the new Worker never has
 * to trust a second read of its executable preload from the package cache. */
export function portableModeWorkerBootstrap(archive: PortableModePackage, preloadPath: string, workerPath: string, view?: PortableModeExecutionView): {
  workerEntrypoint: URL;
  workerBootstrapData: { portableIntegrity: { descriptor: ReturnType<typeof portableModePackageIntegrityDescriptor>; entry: string } };
} {
  const descriptor = portableModePackageIntegrityDescriptor(archive);
  if (view) {
    view.assertCurrent();
    if (view.packageContentHash !== archive.packageContentHash || realpathSync(descriptor.packageRoot) !== view.physicalPackageRoot) {
      throw new Error("Portable Worker execution view does not match its verified package identity");
    }
    descriptor.packageRoot = view.packageRoot;
  }
  const preload = lookupPortableModeIntegrityFile(archive, { packageContentHash: archive.packageContentHash, path: preloadPath });
  lookupPortableModeIntegrityFile(archive, { packageContentHash: archive.packageContentHash, path: workerPath });
  const integrity = createPortableModeFileIntegrity(descriptor, (path: string) => lookupPortableModeIntegrityFile(archive, { packageContentHash: archive.packageContentHash, path }));
  const source = integrity.readVerifiedFile(join(descriptor.packageRoot, preload.path));
  return {
    workerEntrypoint: new URL(`data:text/javascript;base64,${source.toString("base64")}`),
    workerBootstrapData: { portableIntegrity: { descriptor, entry: join(descriptor.packageRoot, workerPath) } },
  };
}

export function verifyStoredPortableFile(path: string, expectedBytes: number, expectedHash: string): void {
  const absolute = resolve(path);
  const cacheKey = process.platform === "win32" ? absolute.replaceAll("\\", "/").toLocaleLowerCase("en-US") : absolute;
  const before = statSync(path, { bigint: true });
  if (!before.isFile() || before.size !== BigInt(expectedBytes)) throw new Error(`Portable Mode Package file is tampered (size changed): ${path}`);
  const stamp = `${before.dev}:${before.ino}:${before.size}:${before.mtimeNs}:${before.ctimeNs}`;
  if (verifiedFiles.get(cacheKey) === `${stamp}:${expectedHash}`) return;
  const digest = createHash("sha256");
  const descriptor = openSync(path, "r");
  try {
    let count: number;
    while ((count = readSync(descriptor, verificationBuffer, 0, verificationBuffer.length, null)) > 0) digest.update(verificationBuffer.subarray(0, count));
  } finally { closeSync(descriptor); }
  const after = statSync(path, { bigint: true });
  if (`${after.dev}:${after.ino}:${after.size}:${after.mtimeNs}:${after.ctimeNs}` !== stamp || `sha256:${digest.digest("hex")}` !== expectedHash) {
    throw new Error(`Portable Mode Package file is tampered: ${path}`);
  }
  if (!verifiedFiles.has(cacheKey) && verifiedFiles.size >= MAX_VERIFIED_FILES) verifiedFiles.delete(verifiedFiles.keys().next().value!);
  verifiedFiles.set(cacheKey, `${stamp}:${expectedHash}`);
}

/** Runtime-only scratch space. Never use the system temp root for archive
 * assembly: Next's file tracer may otherwise capture unrelated host files. */
export function portableModeTemporaryDirectory(): string {
  const directory = join(getAgentDir(), "mode-packs", "tmp");
  mkdirSync(directory, { recursive: true });
  return directory;
}

function currentCandidate(hash: string): PortableModePackage | null {
  return candidates.getStore()?.get(hash) ?? null;
}

function definitionPackageHashes(): Set<string> {
  const path = modePackStorePathFromEnvironment();
  if (!existsSync(path)) return new Set();
  const value = JSON.parse(readFileSync(path, "utf8")) as { histories?: Record<string, Array<{ packageContentHash?: string }> > };
  return new Set(Object.values(value.histories ?? {}).flatMap((history) => history
    .map((definition) => definition.packageContentHash)
    .filter((hash): hash is string => typeof hash === "string" && /^sha256:[a-f0-9]{64}$/u.test(hash))));
}

function registeredPackageHashes(): Set<string> {
  const path = modePackStorePathFromEnvironment();
  if (!existsSync(path)) return new Set();
  const value = JSON.parse(readFileSync(path, "utf8")) as { retainedSharedPackageHashes?: string[]; retainedSnapshotPackageHashes?: string[] };
  return new Set([...definitionPackageHashes(),
    ...(value.retainedSharedPackageHashes ?? []).map((hash) => assertPortableModePackageContentHash(hash, "retained shared package hash")),
    ...(value.retainedSnapshotPackageHashes ?? []).map((hash) => assertPortableModePackageContentHash(hash, "retained snapshot package hash"))]);
}

const BUILTIN_REGISTRY_VERSION = 1;

function builtinRegistryPath(): string {
  return join(getAgentDir(), "mode-packs", "builtin-packages.json");
}

function registeredBuiltinPackageHashes(): Set<string> {
  const path = builtinRegistryPath();
  if (!existsSync(path)) return new Set();
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown; hashes?: unknown };
  if (parsed.version !== BUILTIN_REGISTRY_VERSION || !Array.isArray(parsed.hashes)) {
    throw new Error(`Builtin Mode Package registry is invalid: ${path}`);
  }
  return new Set(parsed.hashes.map((hash) => assertPortableModePackageContentHash(hash, "builtin package hash")));
}

/** Persist exactly the immutable built-in hashes this installation has
 * materialized. This is a registry, never a cache scan: an orphan package
 * cannot become trusted merely because its directory happens to exist. */
function registerBuiltinPackageHash(hash: string): void {
  const path = builtinRegistryPath();
  const hashes = registeredBuiltinPackageHashes();
  if (hashes.has(hash)) return;
  hashes.add(hash);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ version: BUILTIN_REGISTRY_VERSION, hashes: [...hashes].sort() })}\n`, { flag: "wx", flush: true });
  renameSync(temporary, path);
}

/** Register the current built-in only after its durable archive was written. */
export function registerMaterializedBuiltinPackage(hash: string): void {
  if (bundledCodeModePackage().packageContentHash !== hash) throw new Error(`Not the current builtin Code package: ${hash}`);
  readPortableModePackageAt(hash);
  registerBuiltinPackageHash(hash);
  reportedIncompleteBuiltins.delete(hash);
}

export function forgetUninstalledBuiltinArchives(hashes: readonly string[]): void {
  const path = builtinRegistryPath();
  if (!existsSync(path)) return;
  const removed = new Set(hashes);
  const remaining = [...registeredBuiltinPackageHashes()].filter(hash => !removed.has(hash));
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ version: BUILTIN_REGISTRY_VERSION, hashes: remaining.sort() })}\n`, { flag: "wx", flush: true });
  renameSync(temporary, path);
}

export async function withPortableModePackageCandidate<T>(archive: PortableModePackage, operation: () => Promise<T>): Promise<T> {
  const inherited = candidates.getStore() ?? new Map<string, PortableModePackage>();
  const scoped = new Map(inherited);
  scoped.set(archive.packageContentHash, archive);
  return candidates.run(scoped, operation);
}

/** Previous releases could register the current bundled archive before
 * writing its manifest. Keep its exact trusted identity available for
 * admission; activation will materialize it. Other missing or corrupt
 * packages continue to fail their normal integrity checks. */
function incompleteRegisteredBuiltin(hash: string, allowDisabled = false): PortableModePackage | null {
  if ((!allowDisabled && !isModeEnabledAtStartup("coding"))
      || existsSync(join(portableModePackageDirectory(hash), "manifest.json"))
      || !registeredBuiltinPackageHashes().has(hash)) return null;
  const bundled = bundledCodeModePackage();
  if (bundled.packageContentHash !== hash) return null;
  if (!reportedIncompleteBuiltins.has(hash)) {
    console.warn("[mode-pack] incomplete built-in registration; activation will materialize the bundled archive", { packageContentHash: hash });
    reportedIncompleteBuiltins.add(hash);
  }
  return bundled;
}

/** Reads only a selected, persisted package, or the candidate scoped to the
 * current import transaction. It intentionally never scans the cache: orphan
 * and tampered cache directories cannot affect unrelated modes. */
export function readPortableModePackage(hash: string): PortableModePackage | null {
  const contentHash = assertPortableModePackageContentHash(hash);
  const incompleteBuiltin = incompleteRegisteredBuiltin(contentHash);
  if (incompleteBuiltin) return incompleteBuiltin;
  if (registeredPackageHashes().has(contentHash) || currentCandidate(contentHash) || registeredBuiltinPackageHashes().has(contentHash)) {
    return readPortableModePackageAt(contentHash);
  }
  return null;
}

/** Metadata-only identity inspection. Execution still uses the full verified read. */
export function readPortableModePackageManifest(hash: string): PortableModePackage | null {
  const contentHash = assertPortableModePackageContentHash(hash);
  const candidate = currentCandidate(contentHash);
  if (candidate) return candidate;
  const incompleteBuiltin = incompleteRegisteredBuiltin(contentHash);
  if (incompleteBuiltin) return incompleteBuiltin;
  if (!registeredPackageHashes().has(contentHash) && !registeredBuiltinPackageHashes().has(contentHash)) return null;
  return parsedManifestAt(contentHash).archive;
}

function readPortableModePackageAt(contentHash: string): PortableModePackage {
  const directory = portableModePackageDirectory(contentHash);
  const manifest = join(directory, "manifest.json");
  if (!existsSync(manifest)) throw new Error(`Portable Mode Package is missing its manifest: ${contentHash}`);
  const { archive: parsed, legacy } = parsedManifestAt(contentHash);
  for (const file of parsed.files) {
    verifyStoredPortableFile(join(directory, file.path), file.bytes, file.contentHash);
  }
  if (legacy) {
    const compact = { ...parsed, files: parsed.files.map(({ path, contentHash: fileHash, bytes }) => ({ path, contentHash: fileHash, bytes })) };
    const temporary = `${manifest}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temporary, `${stableStringify(compact)}\n`, { flag: "wx" });
    renameSync(temporary, manifest);
    discardCachedManifest(manifest);
    return parsePortableModePackage(compact, { storedManifest: true });
  }
  return parsed;
}

/** Compatibility read for package-management views. It reads only package
 * hashes referenced by durable definitions, never arbitrary cache folders. */
export function readPortableModePackages(): PortableModePackage[] {
  return [...definitionPackageHashes()].sort().flatMap((hash) => {
    const archive = readPortableModePackage(hash);
    return archive ? [archive] : [];
  });
}

export function installedPortableModePackageManifests(): PortableModePackage[] {
  return [...new Set([...registeredPackageHashes(), ...registeredBuiltinPackageHashes()])].map(hash => {
    const archive = readPortableModePackageManifest(hash);
    if (!archive) throw new Error(`Portable Mode Package is not registered: ${hash}`);
    return archive;
  });
}

/** Donors are optional. An unavailable legacy installation cannot block a complete new import. */
export function* portableModeFileDonors(excludeHash?: string): Generator<PortableModePackage> {
  for (const hash of new Set([...registeredPackageHashes(), ...registeredBuiltinPackageHashes()])) {
    if (hash === excludeHash) continue;
    try {
      const archive = readPortableModePackageManifest(hash);
      if (archive) yield archive;
    } catch (error) {
      console.warn("[mode-pack] installed package unavailable for file reuse", { packageContentHash: hash, error });
    }
  }
}

/** Current shared-component arbitration considers only the latest installed
 * revision of each mode. This is metadata arbitration; selected resources
 * verify their actual files before use. Explicit full reads remain available. */
export function readLatestPortableModePackages(excludingModePackIds: readonly string[] = [], sharedLogicalIds?: readonly string[]): PortableModePackage[] {
  const path = modePackStorePathFromEnvironment();
  if (!existsSync(path)) return [];
  const value = JSON.parse(readFileSync(path, "utf8")) as { histories?: Record<string, Array<{ packageContentHash?: string }>> };
  const excluded = new Set(excludingModePackIds);
  const hashes = new Set(Object.entries(value.histories ?? {}).filter(([id]) => !excluded.has(id)).map(([, history]) => history.at(-1)?.packageContentHash)
    .filter((hash): hash is string => typeof hash === "string" && /^sha256:[a-f0-9]{64}$/u.test(hash)));
  const wanted = sharedLogicalIds ? new Set(sharedLogicalIds) : null;
  return [...hashes].sort().flatMap((hash) => {
    const metadata = parsedManifestAt(hash).archive;
    if (wanted && !(metadata.sharedResources ?? []).some((binding) => wanted.has(binding.logicalId))) return [];
    return [metadata];
  });
}

/** Listing-only read: validate the hash-bound manifest identity without hashing
 * every frontend/runtime asset. Callers must verify each file they expose;
 * import and activation continue to use the full package read above. */
export function readLatestPortableModePackageManifests(): PortableModePackage[] {
  const path = modePackStorePathFromEnvironment();
  if (!existsSync(path)) return [];
  const value = JSON.parse(readFileSync(path, "utf8")) as { histories?: Record<string, Array<{ packageContentHash?: string }>> };
  const hashes = new Set(Object.values(value.histories ?? []).map((history) => history.at(-1)?.packageContentHash)
    .filter((hash): hash is string => typeof hash === "string" && /^sha256:[a-f0-9]{64}$/u.test(hash)));
  return [...hashes].sort().map((hash) => parsedManifestAt(hash).archive);
}

export function readHistoricalSharedProvider(logicalId: string, version: string, contentHash: string): PortableModePackage | null {
  for (const hash of [...registeredPackageHashes()].sort()) {
    const metadata = parsedManifestAt(hash).archive;
    for (const binding of metadata.sharedResources ?? []) {
      if (binding.logicalId !== logicalId) continue;
      const component = [metadata.definition, ...(metadata.profiles ?? [])].flatMap((definition) => definition.components).find((item) =>
        binding.kind === "extension" ? item.type === "plugin" && item.id === binding.id
          : binding.kind === "prompt" ? (item.type === "prompt" && item.id === binding.id) || (item.type === "workflow" && `workflow:${item.id}` === binding.id)
            : item.type === binding.kind && item.id === binding.id);
      if (component?.version === version && component.contentHash === contentHash) return metadata;
    }
  }
  return null;
}

/** Resolve a selected extension path through the registered package identity.
 * A path inside an unregistered cache directory grants no execution authority. */
export function registeredPortableExtensionAtPath(path: string): { archive: PortableModePackage; resourceId: string } | null {
  const root = join(getAgentDir(), "mode-packs", "packages");
  const relativePath = resolve(path).slice(resolve(root).length).replace(/^[/\\]/u, "").replaceAll("\\", "/");
  const match = /^([a-f0-9]{64})\/(.+)$/u.exec(relativePath);
  if (!match || resolve(path) !== resolve(join(root, match[1]!, match[2]!))) return null;
  const archive = readPortableModePackageManifest(`sha256:${match[1]}`);
  if (!archive) return null;
  const resource = archive.resources.find((item) => item.kind === "extension" && item.source.type === "bundled" && item.source.path === match[2]);
  if (!resource) return null;
  const descriptor = portableModePackageIntegrityDescriptor(archive);
  const integrity = createPortableModeFileIntegrity(descriptor, (file: string) => lookupPortableModeIntegrityFile(archive, { packageContentHash: archive.packageContentHash, path: file }));
  integrity.verifyFile(path);
  return { archive, resourceId: resource.id };
}

/** The built-in Code archive is immutable repository content, while imported
 * archives are durable cache content. Consumers use this one generic lookup. */
export function activePortableModePackage(hash: string, options: { allowHistoricalBuiltinSnapshot?: boolean } = {}): PortableModePackage | null {
  if (isExplicitlyUninstalledPackage(hash)) return null;
  const incompleteBuiltin = incompleteRegisteredBuiltin(hash, options.allowHistoricalBuiltinSnapshot);
  if (incompleteBuiltin) return incompleteBuiltin;
  const cached = readPortableModePackage(hash);
  if (cached) return cached;
  if (isModeEnabledAtStartup("coding") || options.allowHistoricalBuiltinSnapshot) {
    const bundled = bundledCodeModePackage();
    if (bundled.packageContentHash === hash) return bundled;
  }
  if (registeredBuiltinPackageHashes().has(hash)) return readPortableModePackageAt(hash);
  // One-time migration for sessions created before the durable registry was
  // introduced. Only a caller holding a persisted Coding snapshot may request
  // this exact hash; we still verify the cached archive's own immutable
  // identity and never enumerate package directories.
  if (options.allowHistoricalBuiltinSnapshot) {
    const historical = readPortableModePackageAt(assertPortableModePackageContentHash(hash));
    if (historical.definition.modePackId !== "coding") {
      throw new Error(`Persisted builtin package does not identify Coding: ${hash}`);
    }
    registerBuiltinPackageHash(hash);
    return historical;
  }
  return null;
}

/** A session binding is the authority for the one migration exception. An old
 * Coding snapshot may name its exact prior generated archive; no other cache
 * lookup gains that privilege. */
export function activePortableModePackageForSnapshot(snapshot: Pick<ResourceSnapshot, "profileId" | "packageContentHash">): PortableModePackage | null {
  if (!snapshot.packageContentHash) return null;
  return activePortableModePackage(snapshot.packageContentHash, {
    allowHistoricalBuiltinSnapshot: snapshot.profileId === "coding",
  });
}

/** Metadata-only lookup for callers that independently verify the exact file
 * they serve, or run inside a dispatcher that already verified the package. */
export function activePortableModePackageManifestForSnapshot(snapshot: Pick<ResourceSnapshot, "profileId" | "packageContentHash">): PortableModePackage | null {
  if (!snapshot.packageContentHash || isExplicitlyUninstalledPackage(snapshot.packageContentHash)) return null;
  return readPortableModePackageManifest(snapshot.packageContentHash) ?? activePortableModePackageForSnapshot(snapshot);
}
