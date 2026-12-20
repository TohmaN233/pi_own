import { createHash } from "node:crypto";
import type { ModePackDefinition } from "../../harness-contracts/src/index.ts";
import { contentHash, sha256Hex, stableStringify } from "../../harness-core/src/index.ts";
import type {
	PortableModePackage,
	PortableModePackageExternalDependency,
	PortableModePackageFile,
	PortableModePackageNpmDependency,
	PortableModePackageOfflineRuntime,
	PortableModePackageResource,
	PortableModePackageRuntimeAsset,
	PortableModePackageSharedResource,
} from "./portable-mode-package.ts";

type PortableModePackageFrontend = PortableModePackage["frontend"];
type PortableModePackagePlatform = NonNullable<PortableModePackage["targetPlatform"]>;

export const PORTABLE_MODE_PACKAGE_INDEX_FORMAT = "pi-own-portable-package-index/v2" as const;
export const PORTABLE_MODE_PACKAGE_V2_VERSION = 2 as const;
export const PORTABLE_MODE_INDEX_CHUNK_SIZE = 256 as const;

const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/u;
const PORTABLE_INDEX_BACKING = Symbol.for("pi-own.portableModePackage.indexBacking");

export interface PortableModeIndexFileEntry {
	path: string;
	contentHash: string;
	bytes: number;
	order?: number;
}

export interface PortableModeIndexChunkDescriptor {
	index: number;
	firstPath: string;
	lastPath: string;
	count: number;
	bytes: number;
	chunkHash: string;
}

export interface PortableModeCompactRuntimeAsset {
	kind: PortableModePackageRuntimeAsset["kind"];
	id: string;
	version: string;
	entry: string;
	contentHash: string;
	fileCount: number;
	filesDigest: string;
	filesPrefix?: string;
	explicitFiles?: string[];
	runtimeDependencies?: PortableModePackageNpmDependency[];
}

export interface PortableModeRuntimeManifestInput {
	manifestPath: string;
	manifestContentHash: string;
	manifestBytes: number;
	format: "pi-own-portable-runtime/v1";
	moduleId: string;
	entry: string;
	routes: string[];
	extensionEntries: Record<string, string>;
	hostCapabilities: string[];
	platformImports: string[];
	files: PortableModeIndexFileEntry[];
}

export interface PortableModeCompactRuntimeManifestHeader {
	manifestPath: string;
	manifestContentHash: string;
	manifestBytes: number;
	format: "pi-own-portable-runtime/v1";
	moduleId: string;
	entry: string;
	routes: string[];
	extensionEntries: Record<string, string>;
	hostCapabilities: string[];
	platformImports: string[];
	fileCount: number;
	filesDigest: string;
}

export interface PortableModePackageIndexHeader {
	format: typeof PORTABLE_MODE_PACKAGE_INDEX_FORMAT;
	packageContentHash: string;
	packageVersion: 1 | 2;
	moduleId?: string;
	definition: ModePackDefinition;
	profiles?: ModePackDefinition[];
	resources: PortableModePackageResource[];
	frontend: PortableModePackageFrontend;
	projectCapabilities: string[];
	targetPlatform?: PortableModePackagePlatform;
	externalDependencies?: PortableModePackageExternalDependency[];
	offlineRuntime?: PortableModePackageOfflineRuntime;
	runtimeAssets?: PortableModeCompactRuntimeAsset[];
	runtimeManifests?: Record<string, PortableModeCompactRuntimeManifestHeader>;
	sharedResources?: PortableModePackageSharedResource[];
	fileCount: number;
	totalBytes: number;
	chunkSize: number;
	filesMerkleRoot: string;
	dependencyGraphDigest: string;
	chunks: PortableModeIndexChunkDescriptor[];
}

export interface BuiltPortableModePackageIndex {
	header: PortableModePackageIndexHeader;
	serializedHeader: string;
	headerHash: string;
	chunks: Array<{
		descriptor: PortableModeIndexChunkDescriptor;
		entries: PortableModeIndexFileEntry[];
		serialized: string;
	}>;
}

export interface PortableModeIndexBacking {
	readonly header: PortableModePackageIndexHeader;
	readonly summary: Readonly<{ fileCount: number; totalBytes: number }>;
	lookupEntry(relativePath: string): PortableModeIndexFileEntry | undefined;
	loadAllEntries(): readonly PortableModeIndexFileEntry[];
	readRuntimeManifestHeader(manifestPath: string): PortableModeCompactRuntimeManifestHeader | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

const RESERVED_DOS_SEGMENT = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;

export function assertPortableModeAssetPath(value: unknown, fieldPath: string): string {
	if (typeof value !== "string" || !value.trim()) {
		throw new Error(`${fieldPath}: expected non-empty string`);
	}
	const segments = value.split("/");
	if (
		value.includes("\\") ||
		value.includes(":") ||
		value.startsWith("/") ||
		value.startsWith("//") ||
		value.endsWith("/") ||
		segments.some(
			(segment) =>
				!segment ||
				segment === "." ||
				segment === ".." ||
				/[. ]$/u.test(segment) ||
				/[\0-\x1f<>"|?*]/u.test(segment) ||
				RESERVED_DOS_SEGMENT.test(segment.split(".", 1)[0]!),
		)
	) {
		throw new Error(
			`${fieldPath}: expected a canonical relative slash path without traversal, Windows aliases, drive, URL, controls, or reserved characters`,
		);
	}
	return value;
}

export function comparePortablePath(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

export function portableIndexChunkFileName(index: number): string {
	if (!Number.isSafeInteger(index) || index < 0) {
		throw new Error(`Invalid portable package chunk index: ${index}`);
	}
	return `${String(index).padStart(6, "0")}.json`;
}

export function serializePortableIndexChunk(entries: readonly PortableModeIndexFileEntry[]): string {
	return `${stableStringify(entries)}\n`;
}

export function computePortableBytesHash(bytes: Buffer | string): string {
	return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

export function computePortableStringListDigest(paths: readonly string[]): string {
	const hash = createHash("sha256");
	hash.update(`count:${paths.length}\n`);
	for (const item of [...paths].sort(comparePortablePath)) {
		hash.update(`${item.length}:${item}\n`);
	}
	return `sha256:${hash.digest("hex")}`;
}

export function computePortableFileEntriesDigest(entries: readonly PortableModeIndexFileEntry[]): string {
	const hash = createHash("sha256");
	hash.update(`entries:${entries.length}\n`);
	for (const item of [...entries].sort((a, b) => comparePortablePath(a.path, b.path))) {
		hash.update(`${item.path}\0${item.bytes}\0${item.contentHash}\n`);
	}
	return `sha256:${hash.digest("hex")}`;
}

export function computePortableFilesMerkleRoot(chunks: readonly PortableModeIndexChunkDescriptor[]): string {
	if (chunks.length === 0) {
		return `sha256:${sha256Hex("pi-own-portable-merkle-empty/v2")}`;
	}
	let level: string[] = [];
	for (let index = 0; index < chunks.length; index += 1) {
		const chunk = chunks[index]!;
		if (chunk.index !== index) {
			throw new Error(`Portable package index chunk sequence is non-contiguous at ${index}`);
		}
		if (!Number.isSafeInteger(chunk.count) || chunk.count < 1) {
			throw new Error(`Portable package index chunk ${index} must contain at least one file`);
		}
		if (!Number.isSafeInteger(chunk.bytes) || chunk.bytes < 0) {
			throw new Error(`Portable package index chunk ${index} has invalid byte total`);
		}
		if (!SHA256_PATTERN.test(chunk.chunkHash)) {
			throw new Error(`Portable package index chunk ${index} has invalid chunkHash`);
		}
		assertPortableModeAssetPath(chunk.firstPath, `chunks[${index}].firstPath`);
		assertPortableModeAssetPath(chunk.lastPath, `chunks[${index}].lastPath`);
		if (comparePortablePath(chunk.firstPath, chunk.lastPath) > 0) {
			throw new Error(`Portable package index chunk ${index} has inverted path bounds`);
		}
		if (index > 0 && comparePortablePath(chunks[index - 1]!.lastPath, chunk.firstPath) >= 0) {
			throw new Error(`Portable package index chunks ${index - 1} and ${index} overlap or are unsorted`);
		}
		level.push(
			sha256Hex(
				`leaf/v2:${chunk.index}:${chunk.firstPath}:${chunk.lastPath}:${chunk.count}:${chunk.bytes}:${chunk.chunkHash}`,
			),
		);
	}
	while (level.length > 1) {
		const next: string[] = [];
		for (let i = 0; i < level.length; i += 2) {
			if (i + 1 < level.length) {
				next.push(sha256Hex(`node/v2:${level[i]!}:${level[i + 1]!}`));
			} else {
				next.push(sha256Hex(`odd/v2:${level[i]!}`));
			}
		}
		level = next;
	}
	return `sha256:${level[0]!}`;
}

export function computePortableDependencyGraphDigest(input: {
	resources: readonly PortableModePackageResource[];
	runtimeAssets?: readonly PortableModeCompactRuntimeAsset[];
	sharedResources?: readonly PortableModePackageSharedResource[];
	offlineRuntime?: PortableModePackageOfflineRuntime;
	externalDependencies?: readonly PortableModePackageExternalDependency[];
}): string {
	return contentHash({
		format: "pi-own-portable-dependency-graph/v2",
		resources: input.resources,
		runtimeAssets: (input.runtimeAssets ?? []).map((asset) => ({
			kind: asset.kind,
			id: asset.id,
			version: asset.version,
			entry: asset.entry,
			contentHash: asset.contentHash,
			fileCount: asset.fileCount,
			filesDigest: asset.filesDigest,
			...(asset.runtimeDependencies ? { runtimeDependencies: asset.runtimeDependencies } : {}),
		})),
		...(input.sharedResources ? { sharedResources: input.sharedResources } : {}),
		...(input.offlineRuntime ? { offlineRuntime: input.offlineRuntime } : {}),
		externalDependencies: input.externalDependencies ?? [],
	});
}

export function computePortableCompactIdentityHash(
	header: Omit<PortableModePackageIndexHeader, "packageContentHash">,
): string {
	return contentHash({
		version: PORTABLE_MODE_PACKAGE_V2_VERSION,
		...(header.moduleId ? { moduleId: header.moduleId } : {}),
		definition: header.definition,
		...(header.profiles ? { profiles: header.profiles } : {}),
		resources: header.resources,
		frontend: header.frontend,
		projectCapabilities: header.projectCapabilities,
		...(header.targetPlatform ? { targetPlatform: header.targetPlatform } : {}),
		...(header.externalDependencies ? { externalDependencies: header.externalDependencies } : {}),
		...(header.offlineRuntime ? { offlineRuntime: header.offlineRuntime } : {}),
		...(header.runtimeAssets ? { runtimeAssets: header.runtimeAssets } : {}),
		...(header.sharedResources ? { sharedResources: header.sharedResources } : {}),
		fileCount: header.fileCount,
		totalBytes: header.totalBytes,
		filesMerkleRoot: header.filesMerkleRoot,
		dependencyGraphDigest: header.dependencyGraphDigest,
	});
}

function compactRuntimeAsset(
	asset: PortableModePackageRuntimeAsset,
	sortedPackagePaths: readonly string[],
): PortableModeCompactRuntimeAsset {
	const sortedAssetFiles = [...asset.files].sort(comparePortablePath);
	const filesDigest = computePortableStringListDigest(sortedAssetFiles);
	const entrySlash = asset.entry.indexOf("/");
	const candidatePrefix = entrySlash > 0 ? asset.entry.slice(0, entrySlash + 1) : "";
	let matchesPrefixSubset = false;
	if (candidatePrefix) {
		const allPrefixed = sortedPackagePaths.filter((path) => path.startsWith(candidatePrefix));
		if (
			allPrefixed.length === sortedAssetFiles.length &&
			allPrefixed.every((path, idx) => path === sortedAssetFiles[idx])
		) {
			matchesPrefixSubset = true;
		}
	}
	return {
		kind: asset.kind,
		id: asset.id,
		version: asset.version,
		entry: asset.entry,
		contentHash: asset.contentHash,
		fileCount: asset.files.length,
		filesDigest,
		...(matchesPrefixSubset ? { filesPrefix: candidatePrefix } : { explicitFiles: [...asset.files] }),
		...(asset.runtimeDependencies ? { runtimeDependencies: asset.runtimeDependencies } : {}),
	};
}

export function buildPortableModePackageIndex(
	archive: PortableModePackage,
	runtimeManifests?: Readonly<Record<string, PortableModeRuntimeManifestInput>>,
	chunkSize: number = PORTABLE_MODE_INDEX_CHUNK_SIZE,
): BuiltPortableModePackageIndex {
	if (!Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > 4096) {
		throw new Error(`Invalid portable package chunkSize: ${chunkSize}`);
	}
	const sortedRaw = archive.files
		.map((file, rawIndex) => ({
			path: assertPortableModeAssetPath(file.path, "files.path"),
			contentHash: file.contentHash,
			bytes: file.bytes,
			rawIndex,
		}))
		.sort((left, right) => comparePortablePath(left.path, right.path));

	const sortedEntries: PortableModeIndexFileEntry[] = sortedRaw.map((item, sortedIndex) => ({
		path: item.path,
		contentHash: item.contentHash,
		bytes: item.bytes,
		...(item.rawIndex !== sortedIndex ? { order: item.rawIndex } : {}),
	}));

	for (let index = 1; index < sortedEntries.length; index += 1) {
		if (sortedEntries[index - 1]!.path === sortedEntries[index]!.path) {
			throw new Error(`Duplicate portable package asset path: ${sortedEntries[index]!.path}`);
		}
	}

	const chunks: BuiltPortableModePackageIndex["chunks"] = [];
	let totalBytes = 0;
	for (let offset = 0; offset < sortedEntries.length; offset += chunkSize) {
		const slice = sortedEntries.slice(offset, offset + chunkSize);
		const serialized = serializePortableIndexChunk(slice);
		const chunkBytes = slice.reduce((sum, entry) => sum + entry.bytes, 0);
		totalBytes += chunkBytes;
		const descriptor: PortableModeIndexChunkDescriptor = {
			index: chunks.length,
			firstPath: slice[0]!.path,
			lastPath: slice[slice.length - 1]!.path,
			count: slice.length,
			bytes: chunkBytes,
			chunkHash: computePortableBytesHash(serialized),
		};
		chunks.push({ descriptor, entries: slice, serialized });
	}

	const chunkDescriptors = chunks.map((item) => item.descriptor);
	const filesMerkleRoot = computePortableFilesMerkleRoot(chunkDescriptors);
	const sortedPaths = sortedEntries.map((item) => item.path);
	const compactAssets = archive.runtimeAssets?.map((asset) => compactRuntimeAsset(asset, sortedPaths));

	let compactRuntimeManifests: Record<string, PortableModeCompactRuntimeManifestHeader> | undefined;
	if (runtimeManifests && Object.keys(runtimeManifests).length > 0) {
		compactRuntimeManifests = {};
		for (const key of Object.keys(runtimeManifests).sort(comparePortablePath)) {
			const item = runtimeManifests[key]!;
			compactRuntimeManifests[key] = {
				manifestPath: assertPortableModeAssetPath(item.manifestPath, `runtimeManifests[${key}].manifestPath`),
				manifestContentHash: item.manifestContentHash,
				manifestBytes: item.manifestBytes,
				format: item.format,
				moduleId: item.moduleId,
				entry: item.entry,
				routes: [...item.routes],
				extensionEntries: { ...item.extensionEntries },
				hostCapabilities: [...item.hostCapabilities],
				platformImports: [...item.platformImports],
				fileCount: item.files.length,
				filesDigest: computePortableFileEntriesDigest(item.files),
			};
		}
	}

	const dependencyGraphDigest = computePortableDependencyGraphDigest({
		resources: archive.resources,
		...(compactAssets ? { runtimeAssets: compactAssets } : {}),
		...(archive.sharedResources ? { sharedResources: archive.sharedResources } : {}),
		...(archive.offlineRuntime ? { offlineRuntime: archive.offlineRuntime } : {}),
		...(archive.externalDependencies ? { externalDependencies: archive.externalDependencies } : {}),
	});

	const header: PortableModePackageIndexHeader = {
		format: PORTABLE_MODE_PACKAGE_INDEX_FORMAT,
		packageContentHash: archive.packageContentHash,
		packageVersion: 1,
		...(archive.moduleId ? { moduleId: archive.moduleId } : {}),
		definition: archive.definition,
		...(archive.profiles ? { profiles: archive.profiles } : {}),
		resources: archive.resources,
		frontend: archive.frontend ?? null,
		projectCapabilities: archive.projectCapabilities ?? [],
		...(archive.targetPlatform ? { targetPlatform: archive.targetPlatform } : {}),
		...(archive.externalDependencies ? { externalDependencies: archive.externalDependencies } : {}),
		...(archive.offlineRuntime ? { offlineRuntime: archive.offlineRuntime } : {}),
		...(compactAssets ? { runtimeAssets: compactAssets } : {}),
		...(compactRuntimeManifests ? { runtimeManifests: compactRuntimeManifests } : {}),
		...(archive.sharedResources ? { sharedResources: archive.sharedResources } : {}),
		fileCount: sortedEntries.length,
		totalBytes,
		chunkSize,
		filesMerkleRoot,
		dependencyGraphDigest,
		chunks: chunkDescriptors,
	};

	const serializedHeader = `${stableStringify(header)}\n`;
	const headerHash = computePortableBytesHash(serializedHeader);
	return { header, serializedHeader, headerHash, chunks };
}

export function verifyPortableModePackageIndexHeader(
	raw: unknown,
	expectedPackageContentHash?: string,
): PortableModePackageIndexHeader {
	if (!isRecord(raw)) {
		throw new Error("Portable Mode Package index header must be an object");
	}
	if (raw.format !== PORTABLE_MODE_PACKAGE_INDEX_FORMAT) {
		throw new Error(`Unsupported portable package index format: ${String(raw.format)}`);
	}
	if (typeof raw.packageContentHash !== "string" || !SHA256_PATTERN.test(raw.packageContentHash)) {
		throw new Error("Portable Mode Package index header has invalid packageContentHash");
	}
	if (expectedPackageContentHash && raw.packageContentHash !== expectedPackageContentHash) {
		throw new Error(
			`Portable Mode Package index identity mismatch: expected ${expectedPackageContentHash}, got ${raw.packageContentHash}`,
		);
	}
	if (raw.packageVersion !== 1 && raw.packageVersion !== 2) {
		throw new Error(`Unsupported portable package version in index header: ${String(raw.packageVersion)}`);
	}
	if (!Number.isSafeInteger(raw.fileCount) || (raw.fileCount as number) < 0) {
		throw new Error("Portable Mode Package index header has invalid fileCount");
	}
	if (!Number.isSafeInteger(raw.totalBytes) || (raw.totalBytes as number) < 0) {
		throw new Error("Portable Mode Package index header has invalid totalBytes");
	}
	if (!Number.isSafeInteger(raw.chunkSize) || (raw.chunkSize as number) < 1) {
		throw new Error("Portable Mode Package index header has invalid chunkSize");
	}
	if (!Array.isArray(raw.chunks)) {
		throw new Error("Portable Mode Package index header chunks must be an array");
	}
	const chunks: PortableModeIndexChunkDescriptor[] = raw.chunks.map((item, idx) => {
		if (!isRecord(item)) throw new Error(`Portable Mode Package index chunk descriptor ${idx} must be an object`);
		return {
			index: item.index as number,
			firstPath: String(item.firstPath ?? ""),
			lastPath: String(item.lastPath ?? ""),
			count: item.count as number,
			bytes: item.bytes as number,
			chunkHash: String(item.chunkHash ?? ""),
		};
	});
	const computedMerkle = computePortableFilesMerkleRoot(chunks);
	if (raw.filesMerkleRoot !== computedMerkle) {
		throw new Error(`Portable Mode Package Merkle root is tampered for ${raw.packageContentHash}`);
	}
	const sumCount = chunks.reduce((acc, item) => acc + item.count, 0);
	const sumBytes = chunks.reduce((acc, item) => acc + item.bytes, 0);
	if (sumCount !== raw.fileCount || sumBytes !== raw.totalBytes) {
		throw new Error(`Portable Mode Package index chunk totals mismatch for ${raw.packageContentHash}`);
	}
	const header = raw as unknown as PortableModePackageIndexHeader;
	const computedDepDigest = computePortableDependencyGraphDigest({
		resources: header.resources,
		...(header.runtimeAssets ? { runtimeAssets: header.runtimeAssets } : {}),
		...(header.sharedResources ? { sharedResources: header.sharedResources } : {}),
		...(header.offlineRuntime ? { offlineRuntime: header.offlineRuntime } : {}),
		externalDependencies: header.externalDependencies,
	});
	if (header.dependencyGraphDigest !== computedDepDigest) {
		throw new Error(`Portable Mode Package dependency graph digest is tampered for ${raw.packageContentHash}`);
	}
	if (header.packageVersion === 2) {
		const expectedV2Hash = computePortableCompactIdentityHash(header);
		if (header.packageContentHash !== expectedV2Hash) {
			throw new Error(`Portable Mode Package v2 compact identity mismatch for ${header.packageContentHash}`);
		}
	}
	return header;
}

export function parseAndVerifyPortableIndexChunk(
	rawBytes: Buffer,
	descriptor: PortableModeIndexChunkDescriptor,
): PortableModeIndexFileEntry[] {
	const actualHash = computePortableBytesHash(rawBytes);
	if (actualHash !== descriptor.chunkHash) {
		throw new Error(`Portable Mode Package index chunk ${descriptor.index} is tampered`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawBytes.toString("utf8"));
	} catch {
		throw new Error(`Portable Mode Package index chunk ${descriptor.index} is invalid JSON`);
	}
	if (!Array.isArray(parsed) || parsed.length !== descriptor.count) {
		throw new Error(`Portable Mode Package index chunk ${descriptor.index} entry count mismatch`);
	}
	const entries: PortableModeIndexFileEntry[] = [];
	let bytesTotal = 0;
	for (let i = 0; i < parsed.length; i += 1) {
		const item = parsed[i];
		if (
			!isRecord(item) ||
			typeof item.path !== "string" ||
			typeof item.contentHash !== "string" ||
			!Number.isSafeInteger(item.bytes) ||
			(item.bytes as number) < 0 ||
			(item.order !== undefined && (!Number.isSafeInteger(item.order) || (item.order as number) < 0))
		) {
			throw new Error(`Portable Mode Package index chunk ${descriptor.index} entry ${i} is malformed`);
		}
		assertPortableModeAssetPath(item.path, `chunk[${descriptor.index}][${i}].path`);
		if (!SHA256_PATTERN.test(item.contentHash)) {
			throw new Error(`Portable Mode Package index chunk ${descriptor.index} entry ${i} has invalid contentHash`);
		}
		if (i > 0 && comparePortablePath(entries[i - 1]!.path, item.path) >= 0) {
			throw new Error(`Portable Mode Package index chunk ${descriptor.index} entries are unsorted`);
		}
		bytesTotal += item.bytes as number;
		entries.push(
			Object.freeze({
				path: item.path,
				contentHash: item.contentHash,
				bytes: item.bytes as number,
				...(item.order !== undefined ? { order: item.order as number } : {}),
			}),
		);
	}
	if (
		entries[0]?.path !== descriptor.firstPath ||
		entries[entries.length - 1]?.path !== descriptor.lastPath ||
		bytesTotal !== descriptor.bytes
	) {
		throw new Error(`Portable Mode Package index chunk ${descriptor.index} boundary metadata mismatch`);
	}
	return entries;
}

export function findPortableIndexChunkDescriptor(
	chunks: readonly PortableModeIndexChunkDescriptor[],
	targetPath: string,
): PortableModeIndexChunkDescriptor | null {
	let low = 0;
	let high = chunks.length - 1;
	while (low <= high) {
		const mid = (low + high) >>> 1;
		const chunk = chunks[mid]!;
		if (comparePortablePath(targetPath, chunk.firstPath) < 0) {
			high = mid - 1;
		} else if (comparePortablePath(targetPath, chunk.lastPath) > 0) {
			low = mid + 1;
		} else {
			return chunk;
		}
	}
	return null;
}

export function findPortableEntryInChunk(
	entries: readonly PortableModeIndexFileEntry[],
	targetPath: string,
): PortableModeIndexFileEntry | null {
	let low = 0;
	let high = entries.length - 1;
	while (low <= high) {
		const mid = (low + high) >>> 1;
		const entry = entries[mid]!;
		const cmp = comparePortablePath(targetPath, entry.path);
		if (cmp < 0) {
			high = mid - 1;
		} else if (cmp > 0) {
			low = mid + 1;
		} else {
			return entry;
		}
	}
	return null;
}

export function freezePortableObjectWithoutGetters<T>(value: T): T {
	if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
	Object.freeze(value);
	if (Array.isArray(value)) {
		for (const item of value) freezePortableObjectWithoutGetters(item);
		return value;
	}
	for (const key of Object.getOwnPropertyNames(value)) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (descriptor && "value" in descriptor) {
			freezePortableObjectWithoutGetters(descriptor.value);
		}
	}
	return value;
}

export function getPortableModeIndexBacking(archive: unknown): PortableModeIndexBacking | undefined {
	if (!archive || typeof archive !== "object") return undefined;
	return (archive as Record<symbol, PortableModeIndexBacking | undefined>)[PORTABLE_INDEX_BACKING];
}

export function createIndexedPortableModePackage(
	header: PortableModePackageIndexHeader,
	backing: Omit<PortableModeIndexBacking, "header" | "summary">,
): PortableModePackage {
	let materializedFiles: readonly PortableModePackageFile[] | null = null;
	const loadMaterializedFiles = (): readonly PortableModePackageFile[] => {
		if (!materializedFiles) {
			const rawEntries = backing.loadAllEntries();
			const needsOrderRestore = rawEntries.some((entry) => entry.order !== undefined);
			const ordered = needsOrderRestore
				? rawEntries
						.map((entry, idx) => ({ entry, order: entry.order ?? idx }))
						.sort((a, b) => a.order - b.order)
						.map(({ entry }) => entry)
				: rawEntries;
			const all = ordered.map((entry) =>
				Object.freeze({ path: entry.path, contentHash: entry.contentHash, bytes: entry.bytes }),
			);
			materializedFiles = Object.freeze(all);
		}
		return materializedFiles;
	};

	const runtimeAssets: PortableModePackageRuntimeAsset[] | undefined = header.runtimeAssets?.map((compactAsset) => {
		let materializedAssetFiles: readonly string[] | null = compactAsset.explicitFiles
			? Object.freeze([...compactAsset.explicitFiles])
			: null;
		const assetRecord: Record<string, unknown> = {
			kind: compactAsset.kind,
			id: compactAsset.id,
			version: compactAsset.version,
			entry: compactAsset.entry,
			contentHash: compactAsset.contentHash,
			...(compactAsset.runtimeDependencies ? { runtimeDependencies: compactAsset.runtimeDependencies } : {}),
		};
		Object.defineProperty(assetRecord, "files", {
			enumerable: true,
			configurable: false,
			get(): readonly string[] {
				if (!materializedAssetFiles) {
					const prefix = compactAsset.filesPrefix ?? "";
					const paths = backing
						.loadAllEntries()
						.filter((item) => item.path.startsWith(prefix))
						.map((item) => item.path);
					if (
						paths.length !== compactAsset.fileCount ||
						computePortableStringListDigest(paths) !== compactAsset.filesDigest
					) {
						throw new Error(`Portable Mode Package runtime asset file index is tampered: ${compactAsset.id}`);
					}
					materializedAssetFiles = Object.freeze(paths);
				}
				return materializedAssetFiles;
			},
		});
		return freezePortableObjectWithoutGetters(assetRecord as unknown as PortableModePackageRuntimeAsset);
	});

	const fullBacking: PortableModeIndexBacking = Object.freeze({
		header,
		summary: Object.freeze({ fileCount: header.fileCount, totalBytes: header.totalBytes }),
		lookupEntry: backing.lookupEntry,
		loadAllEntries: backing.loadAllEntries,
		readRuntimeManifestHeader: backing.readRuntimeManifestHeader,
	});

	const archiveRecord: Record<string | symbol, unknown> = {
		version: 1,
		packageContentHash: header.packageContentHash,
		...(header.moduleId ? { moduleId: header.moduleId } : {}),
		definition: structuredClone(header.definition),
		...(header.profiles ? { profiles: structuredClone(header.profiles) } : {}),
		resources: structuredClone(header.resources),
		frontend: header.frontend ? structuredClone(header.frontend) : null,
		projectCapabilities: [...header.projectCapabilities],
		...(header.targetPlatform ? { targetPlatform: structuredClone(header.targetPlatform) } : {}),
		...(header.externalDependencies ? { externalDependencies: structuredClone(header.externalDependencies) } : {}),
		...(header.offlineRuntime ? { offlineRuntime: structuredClone(header.offlineRuntime) } : {}),
		...(runtimeAssets ? { runtimeAssets } : {}),
		...(header.sharedResources ? { sharedResources: structuredClone(header.sharedResources) } : {}),
	};

	Object.defineProperty(archiveRecord, "files", {
		enumerable: true,
		configurable: false,
		get(): readonly PortableModePackageFile[] {
			return loadMaterializedFiles();
		},
	});
	Object.defineProperty(archiveRecord, PORTABLE_INDEX_BACKING, {
		value: fullBacking,
		enumerable: false,
		writable: false,
		configurable: false,
	});

	return freezePortableObjectWithoutGetters(archiveRecord as unknown as PortableModePackage);
}
