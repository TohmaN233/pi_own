import { randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
	type BigIntStats,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { stableStringify } from "../../../packages/harness-core/src/index.ts";
import {
	buildPortableModePackageIndex,
	computePortableBytesHash,
	createIndexedPortableModePackage,
	findPortableEntryInChunk,
	findPortableIndexChunkDescriptor,
	parseAndVerifyPortableIndexChunk,
	portableIndexChunkFileName,
	verifyPortableModePackageIndexHeader,
	type PortableModeCompactRuntimeManifestHeader,
	type PortableModeIndexChunkDescriptor,
	type PortableModeIndexFileEntry,
	type PortableModePackageIndexHeader,
	type PortableModeRuntimeManifestInput,
} from "../../../packages/mode-pack-host/src/portable-mode-package-index.ts";
import type { PortableModePackage } from "../../../packages/mode-pack-host/src/portable-mode-package.ts";

export const PORTABLE_MODE_INDEX_RECEIPT_FORMAT = "pi-own-portable-package-index-receipt/v1" as const;

const HASH_PATTERN = /^sha256:([a-f0-9]{64})$/u;
const SHA256_VALUE_PATTERN = /^sha256:[a-f0-9]{64}$/u;
const MAX_CACHED_CHUNKS_PER_PACKAGE = 32;
const STALE_INDEX_LOCK_MS = 60_000;

export interface PortableModePackageIndexReceipt {
	format: typeof PORTABLE_MODE_INDEX_RECEIPT_FORMAT;
	packageContentHash: string;
	headerHash: string;
	headerBytes: number;
	filesMerkleRoot: string;
	dependencyGraphDigest: string;
	fileCount: number;
	totalBytes: number;
	manifestStamp: string;
	runtimeManifestStamps: Record<string, string>;
	createdAt: string;
}

export type VerifiedPortablePackageIndexLookup =
	| { status: "missing-receipt" }
	| { status: "stale-manifest" }
	| {
			status: "verified";
			archive: PortableModePackage;
			header: PortableModePackageIndexHeader;
			receipt: PortableModePackageIndexReceipt;
			headerBytes: number;
			chunkStats: () => { chunksLoaded: number; chunkBytesRead: number };
	  };

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hashHexFromContentHash(contentHash: string): string {
	const match = HASH_PATTERN.exec(contentHash);
	if (!match) {
		throw new Error(`Invalid Portable Mode Package hash: ${contentHash}`);
	}
	return match[1]!;
}

function assertContainedPath(root: string, candidate: string, label: string): string {
	const resolvedRoot = resolve(root);
	const resolvedCandidate = resolve(candidate);
	const rel = relative(resolvedRoot, resolvedCandidate);
	if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
		throw new Error(`${label} escaped root: ${resolvedCandidate}`);
	}
	return resolvedCandidate;
}

export function portableFileBigIntStamp(info: BigIntStats): string {
	if (!info.isFile()) {
		throw new Error("Portable Mode Package tracked file is not a regular file");
	}
	return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

export function portableModePackageIndexDirectory(agentDir: string, contentHash: string): string {
	const hex = hashHexFromContentHash(contentHash);
	const root = join(agentDir, "mode-packs", "package-indexes");
	return assertContainedPath(root, join(root, hex), "Portable package index directory");
}

export function portableModePackageIndexReceiptPath(agentDir: string, contentHash: string): string {
	const hex = hashHexFromContentHash(contentHash);
	const root = join(agentDir, "mode-packs", "package-index-receipts");
	return assertContainedPath(root, join(root, `${hex}.json`), "Portable package index receipt");
}

function portableModePackageIndexLockPath(agentDir: string, contentHash: string): string {
	const hex = hashHexFromContentHash(contentHash);
	const root = join(agentDir, "mode-packs", "package-index-receipts");
	return assertContainedPath(root, join(root, `${hex}.lock`), "Portable package index lock");
}

function parseIndexReceipt(rawBytes: Buffer, expectedContentHash: string): PortableModePackageIndexReceipt {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawBytes.toString("utf8"));
	} catch {
		throw new Error(`Portable Mode Package index receipt is invalid JSON: ${expectedContentHash}`);
	}
	if (!isRecord(parsed) || parsed.format !== PORTABLE_MODE_INDEX_RECEIPT_FORMAT) {
		throw new Error(`Portable Mode Package index receipt is malformed: ${expectedContentHash}`);
	}
	if (parsed.packageContentHash !== expectedContentHash) {
		throw new Error(`Portable Mode Package index receipt identity mismatch: ${expectedContentHash}`);
	}
	if (
		typeof parsed.headerHash !== "string" ||
		!SHA256_VALUE_PATTERN.test(parsed.headerHash) ||
		typeof parsed.filesMerkleRoot !== "string" ||
		!SHA256_VALUE_PATTERN.test(parsed.filesMerkleRoot) ||
		typeof parsed.dependencyGraphDigest !== "string" ||
		!SHA256_VALUE_PATTERN.test(parsed.dependencyGraphDigest) ||
		!Number.isSafeInteger(parsed.headerBytes) ||
		(parsed.headerBytes as number) < 2 ||
		!Number.isSafeInteger(parsed.fileCount) ||
		(parsed.fileCount as number) < 0 ||
		!Number.isSafeInteger(parsed.totalBytes) ||
		(parsed.totalBytes as number) < 0 ||
		typeof parsed.manifestStamp !== "string" ||
		!parsed.manifestStamp ||
		!isRecord(parsed.runtimeManifestStamps)
	) {
		throw new Error(`Portable Mode Package index receipt fields are invalid: ${expectedContentHash}`);
	}
	const runtimeManifestStamps: Record<string, string> = {};
	for (const [key, val] of Object.entries(parsed.runtimeManifestStamps)) {
		if (typeof val !== "string" || !val) {
			throw new Error(`Portable Mode Package index receipt runtime stamp is invalid: ${key}`);
		}
		runtimeManifestStamps[key] = val;
	}
	return {
		format: PORTABLE_MODE_INDEX_RECEIPT_FORMAT,
		packageContentHash: expectedContentHash,
		headerHash: parsed.headerHash,
		headerBytes: parsed.headerBytes as number,
		filesMerkleRoot: parsed.filesMerkleRoot,
		dependencyGraphDigest: parsed.dependencyGraphDigest,
		fileCount: parsed.fileCount as number,
		totalBytes: parsed.totalBytes as number,
		manifestStamp: parsed.manifestStamp,
		runtimeManifestStamps,
		createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
	};
}

function collectVerifiedRuntimeManifests(
	archive: PortableModePackage,
	packageDirectory: string,
): {
	inputs: Record<string, PortableModeRuntimeManifestInput>;
	stamps: Record<string, string>;
} {
	const inputs: Record<string, PortableModeRuntimeManifestInput> = {};
	const stamps: Record<string, string> = {};
	const harness = archive.runtimeAssets?.find((asset) => asset.kind === "harness");
	if (!harness) return { inputs, stamps };

	const slashIndex = harness.entry.indexOf("/");
	const base = slashIndex >= 0 ? harness.entry.slice(0, slashIndex + 1) : "";
	const manifestRelPath = `${base}runtime-manifest.json`;
	const fileEntry = archive.files.find((item) => item.path === manifestRelPath);
	if (!fileEntry) return { inputs, stamps };

	const absolutePath = assertContainedPath(
		packageDirectory,
		join(packageDirectory, manifestRelPath),
		"Portable runtime manifest",
	);
	if (!existsSync(absolutePath)) return { inputs, stamps };

	const beforeStat = statSync(absolutePath, { bigint: true });
	const stamp = portableFileBigIntStamp(beforeStat);
	const rawBytes = readFileSync(absolutePath);
	const afterStat = statSync(absolutePath, { bigint: true });
	if (portableFileBigIntStamp(afterStat) !== stamp) {
		throw new Error(`Portable runtime manifest changed while indexing: ${manifestRelPath}`);
	}
	if (rawBytes.byteLength !== fileEntry.bytes || computePortableBytesHash(rawBytes) !== fileEntry.contentHash) {
		throw new Error(`Portable runtime manifest is tampered: ${manifestRelPath}`);
	}

	const parsed = JSON.parse(rawBytes.toString("utf8")) as unknown;
	if (
		!isRecord(parsed) ||
		parsed.format !== "pi-own-portable-runtime/v1" ||
		typeof parsed.moduleId !== "string" ||
		typeof parsed.entry !== "string" ||
		!Array.isArray(parsed.routes) ||
		parsed.routes.some((item) => typeof item !== "string") ||
		!isRecord(parsed.extensionEntries) ||
		Object.values(parsed.extensionEntries).some((item) => typeof item !== "string") ||
		!Array.isArray(parsed.hostCapabilities) ||
		parsed.hostCapabilities.some((item) => typeof item !== "string") ||
		!Array.isArray(parsed.platformImports) ||
		parsed.platformImports.some((item) => typeof item !== "string") ||
		!Array.isArray(parsed.files)
	) {
		return { inputs, stamps };
	}

	const runtimeFiles: PortableModeIndexFileEntry[] = [];
	for (const item of parsed.files) {
		if (
			!isRecord(item) ||
			typeof item.path !== "string" ||
			typeof item.contentHash !== "string" ||
			!Number.isSafeInteger(item.bytes)
		) {
			return { inputs, stamps };
		}
		runtimeFiles.push({
			path: item.path,
			contentHash: item.contentHash,
			bytes: item.bytes as number,
		});
	}

	inputs[manifestRelPath] = {
		manifestPath: manifestRelPath,
		manifestContentHash: fileEntry.contentHash,
		manifestBytes: fileEntry.bytes,
		format: "pi-own-portable-runtime/v1",
		moduleId: parsed.moduleId,
		entry: parsed.entry,
		routes: parsed.routes as string[],
		extensionEntries: parsed.extensionEntries as Record<string, string>,
		hostCapabilities: parsed.hostCapabilities as string[],
		platformImports: parsed.platformImports as string[],
		files: runtimeFiles,
	};
	stamps[manifestRelPath] = stamp;
	return { inputs, stamps };
}

function renameSyncWithRetry(from: string, to: string): void {
	const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
	for (let attempt = 0; ; attempt++) {
		try {
			renameSync(from, to);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if ((code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") || attempt >= 40) throw error;
			Atomics.wait(sleepBuffer, 0, 0, 200);
		}
	}
}

export function persistPortableModePackageIndexSync(
	agentDir: string,
	archive: PortableModePackage,
	packageDirectory: string,
): PortableModePackageIndexReceipt {
	const manifestPath = join(packageDirectory, "manifest.json");
	const beforeManifest = statSync(manifestPath, { bigint: true });
	const manifestStamp = portableFileBigIntStamp(beforeManifest);

	const { inputs: runtimeManifestInputs, stamps: runtimeManifestStamps } = collectVerifiedRuntimeManifests(
		archive,
		packageDirectory,
	);
	const built = buildPortableModePackageIndex(archive, runtimeManifestInputs);

	const indexDir = portableModePackageIndexDirectory(agentDir, archive.packageContentHash);
	const indexParent = dirname(indexDir);
	const receiptPath = portableModePackageIndexReceiptPath(agentDir, archive.packageContentHash);
	const receiptParent = dirname(receiptPath);
	mkdirSync(indexParent, { recursive: true });
	mkdirSync(receiptParent, { recursive: true });

	const stageDir = assertContainedPath(
		indexParent,
		`${indexDir}.stage-${process.pid}-${randomUUID()}`,
		"Portable package index stage",
	);
	const retireDir = assertContainedPath(
		indexParent,
		`${indexDir}.retire-${process.pid}-${randomUUID()}`,
		"Portable package index retire",
	);
	const receiptTmp = assertContainedPath(
		receiptParent,
		`${receiptPath}.tmp-${process.pid}-${randomUUID()}`,
		"Portable package index receipt stage",
	);

	// Invalidate any older receipt before replacing index directory contents.
	if (existsSync(receiptPath)) {
		rmSync(receiptPath, { force: true });
	}

	mkdirSync(join(stageDir, "chunks"), { recursive: true });
	try {
		for (const chunk of built.chunks) {
			const chunkFile = join(stageDir, "chunks", portableIndexChunkFileName(chunk.descriptor.index));
			writeFileSync(chunkFile, chunk.serialized, { flag: "wx" });
		}
		writeFileSync(join(stageDir, "header.json"), built.serializedHeader, { flag: "wx" });

		const afterManifest = statSync(manifestPath, { bigint: true });
		if (portableFileBigIntStamp(afterManifest) !== manifestStamp) {
			throw new Error(`Portable Mode Package manifest changed while building index: ${archive.packageContentHash}`);
		}

		if (existsSync(indexDir)) {
			renameSyncWithRetry(indexDir, retireDir);
		}
		try {
			renameSyncWithRetry(stageDir, indexDir);
		} catch (error) {
			if (!existsSync(indexDir) && existsSync(retireDir)) {
				try {
					renameSyncWithRetry(retireDir, indexDir);
				} catch {
					// Best-effort rollback; receipt was already removed above.
				}
			}
			throw error;
		} finally {
			if (existsSync(retireDir)) {
				rmSync(retireDir, { recursive: true, force: true });
			}
		}

		const headerBytes = Buffer.byteLength(built.serializedHeader, "utf8");
		const receipt: PortableModePackageIndexReceipt = {
			format: PORTABLE_MODE_INDEX_RECEIPT_FORMAT,
			packageContentHash: archive.packageContentHash,
			headerHash: built.headerHash,
			headerBytes,
			filesMerkleRoot: built.header.filesMerkleRoot,
			dependencyGraphDigest: built.header.dependencyGraphDigest,
			fileCount: built.header.fileCount,
			totalBytes: built.header.totalBytes,
			manifestStamp,
			runtimeManifestStamps,
			createdAt: new Date().toISOString(),
		};
		writeFileSync(receiptTmp, `${stableStringify(receipt)}\n`, { flag: "wx" });
		renameSyncWithRetry(receiptTmp, receiptPath);
		return receipt;
	} finally {
		if (existsSync(stageDir)) {
			rmSync(stageDir, { recursive: true, force: true });
		}
		if (existsSync(receiptTmp)) {
			rmSync(receiptTmp, { force: true });
		}
	}
}

export function tryPersistPortableModePackageIndexSync(
	agentDir: string,
	archive: PortableModePackage,
	packageDirectory: string,
): PortableModePackageIndexReceipt | null {
	const lockPath = portableModePackageIndexLockPath(agentDir, archive.packageContentHash);
	mkdirSync(dirname(lockPath), { recursive: true });

	let lockFd: number | null = null;
	try {
		lockFd = openSync(lockPath, "wx");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		try {
			const lockStat = statSync(lockPath);
			if (Date.now() - lockStat.mtimeMs > STALE_INDEX_LOCK_MS) {
				rmSync(lockPath, { force: true });
				lockFd = openSync(lockPath, "wx");
			} else {
				return null;
			}
		} catch {
			return null;
		}
	}

	try {
		writeFileSync(lockFd, `${process.pid}\n`);
		closeSync(lockFd);
		lockFd = null;
		return persistPortableModePackageIndexSync(agentDir, archive, packageDirectory);
	} finally {
		if (lockFd !== null) {
			try {
				closeSync(lockFd);
			} catch {
				// Ignore close failure on cleanup.
			}
		}
		rmSync(lockPath, { force: true });
	}
}

function readAuthenticatedHeaderAndReceiptSync(
	agentDir: string,
	contentHash: string,
	expectedManifestStamp: string,
):
	| { status: "missing-receipt" }
	| { status: "stale-manifest" }
	| {
			status: "verified";
			indexDir: string;
			header: PortableModePackageIndexHeader;
			receipt: PortableModePackageIndexReceipt;
			headerBytes: number;
	  } {
	const receiptPath = portableModePackageIndexReceiptPath(agentDir, contentHash);
	if (!existsSync(receiptPath)) {
		return { status: "missing-receipt" };
	}
	const receiptBytes = readFileSync(receiptPath);
	const receipt = parseIndexReceipt(receiptBytes, contentHash);
	if (receipt.manifestStamp !== expectedManifestStamp) {
		return { status: "stale-manifest" };
	}

	// Once a valid Host receipt matches the current manifest file stamp, any
	// missing or altered header/chunk file must fail closed immediately.
	const indexDir = portableModePackageIndexDirectory(agentDir, contentHash);
	const headerPath = join(indexDir, "header.json");
	let headerRawBytes: Buffer;
	try {
		headerRawBytes = readFileSync(headerPath);
	} catch {
		throw new Error(`Portable Mode Package index header is missing or tampered: ${contentHash}`);
	}
	if (
		headerRawBytes.byteLength !== receipt.headerBytes ||
		computePortableBytesHash(headerRawBytes) !== receipt.headerHash
	) {
		throw new Error(`Portable Mode Package index header is tampered: ${contentHash}`);
	}

	let parsedHeader: unknown;
	try {
		parsedHeader = JSON.parse(headerRawBytes.toString("utf8"));
	} catch {
		throw new Error(`Portable Mode Package index header is invalid JSON: ${contentHash}`);
	}
	const header = verifyPortableModePackageIndexHeader(parsedHeader, contentHash);
	if (
		header.filesMerkleRoot !== receipt.filesMerkleRoot ||
		header.dependencyGraphDigest !== receipt.dependencyGraphDigest ||
		header.fileCount !== receipt.fileCount ||
		header.totalBytes !== receipt.totalBytes
	) {
		throw new Error(`Portable Mode Package index header metadata differs from receipt: ${contentHash}`);
	}
	return {
		status: "verified",
		indexDir,
		header,
		receipt,
		headerBytes: headerRawBytes.byteLength,
	};
}

export function readVerifiedPortableModePackageIndexSync(
	agentDir: string,
	contentHash: string,
	packageDirectory: string,
	expectedManifestStamp: string,
): VerifiedPortablePackageIndexLookup {
	const authenticated = readAuthenticatedHeaderAndReceiptSync(agentDir, contentHash, expectedManifestStamp);
	if (authenticated.status !== "verified") {
		return authenticated;
	}

	const { indexDir, header, receipt, headerBytes } = authenticated;
	const chunkCache = new Map<number, readonly PortableModeIndexFileEntry[]>();
	let chunksLoaded = 0;
	let chunkBytesRead = 0;

	const loadChunk = (descriptor: PortableModeIndexChunkDescriptor): readonly PortableModeIndexFileEntry[] => {
		const cached = chunkCache.get(descriptor.index);
		if (cached) {
			chunkCache.delete(descriptor.index);
			chunkCache.set(descriptor.index, cached);
			return cached;
		}
		const chunkPath = assertContainedPath(
			indexDir,
			join(indexDir, "chunks", portableIndexChunkFileName(descriptor.index)),
			"Portable package index chunk",
		);
		let rawChunkBytes: Buffer;
		try {
			rawChunkBytes = readFileSync(chunkPath);
		} catch {
			throw new Error(
				`Portable Mode Package index chunk ${descriptor.index} is missing or tampered: ${contentHash}`,
			);
		}
		const verifiedEntries = Object.freeze(parseAndVerifyPortableIndexChunk(rawChunkBytes, descriptor));
		chunksLoaded += 1;
		chunkBytesRead += rawChunkBytes.byteLength;
		if (chunkCache.size >= MAX_CACHED_CHUNKS_PER_PACKAGE) {
			const oldest = chunkCache.keys().next().value;
			if (oldest !== undefined) chunkCache.delete(oldest);
		}
		chunkCache.set(descriptor.index, verifiedEntries);
		return verifiedEntries;
	};

	const lookupEntry = (relativePath: string): PortableModeIndexFileEntry | undefined => {
		const descriptor = findPortableIndexChunkDescriptor(header.chunks, relativePath);
		if (!descriptor) return undefined;
		const entries = loadChunk(descriptor);
		return findPortableEntryInChunk(entries, relativePath) ?? undefined;
	};

	let allEntriesCache: readonly PortableModeIndexFileEntry[] | null = null;
	const loadAllEntries = (): readonly PortableModeIndexFileEntry[] => {
		if (!allEntriesCache) {
			const combined: PortableModeIndexFileEntry[] = [];
			for (const descriptor of header.chunks) {
				for (const item of loadChunk(descriptor)) {
					combined.push(item);
				}
			}
			if (combined.length !== header.fileCount) {
				throw new Error(`Portable Mode Package chunk count mismatch: ${contentHash}`);
			}
			allEntriesCache = Object.freeze(combined);
		}
		return allEntriesCache;
	};

	const readRuntimeManifestHeader = (
		manifestPath: string,
	): PortableModeCompactRuntimeManifestHeader | undefined => {
		const compactManifest = header.runtimeManifests?.[manifestPath];
		const expectedStamp = receipt.runtimeManifestStamps[manifestPath];
		if (!compactManifest || !expectedStamp) return undefined;
		const absolutePath = assertContainedPath(
			packageDirectory,
			join(packageDirectory, manifestPath),
			"Portable runtime manifest",
		);
		let currentStat: BigIntStats;
		try {
			currentStat = statSync(absolutePath, { bigint: true });
		} catch {
			return undefined;
		}
		if (!currentStat.isFile() || portableFileBigIntStamp(currentStat) !== expectedStamp) {
			return undefined;
		}
		return compactManifest;
	};

	const archive = createIndexedPortableModePackage(header, {
		lookupEntry,
		loadAllEntries,
		readRuntimeManifestHeader,
	});

	return {
		status: "verified",
		archive,
		header,
		receipt,
		headerBytes,
		chunkStats: () => ({ chunksLoaded, chunkBytesRead }),
	};
}

export function readVerifiedPortableWorkerManifestHeaderSync(
	agentDir: string,
	contentHash: string,
	expectedManifestStamp: string,
):
	| { status: "missing-receipt" }
	| { status: "stale-manifest" }
	| {
			status: "verified";
			header: PortableModePackageIndexHeader;
			headerBytes: number;
	  } {
	const authenticated = readAuthenticatedHeaderAndReceiptSync(agentDir, contentHash, expectedManifestStamp);
	if (authenticated.status !== "verified") {
		return authenticated;
	}
	return {
		status: "verified",
		header: authenticated.header,
		headerBytes: authenticated.headerBytes,
	};
}

export function removePortableModePackageIndexSync(agentDir: string, contentHash: string): void {
	const receiptPath = portableModePackageIndexReceiptPath(agentDir, contentHash);
	const lockPath = portableModePackageIndexLockPath(agentDir, contentHash);
	const indexDir = portableModePackageIndexDirectory(agentDir, contentHash);
	if (existsSync(receiptPath)) rmSync(receiptPath, { force: true });
	if (existsSync(lockPath)) rmSync(lockPath, { force: true });
	if (existsSync(indexDir)) rmSync(indexDir, { recursive: true, force: true });
}
