import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createJiti } from "jiti";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });

const registry = await jiti.import("./portable-mode-pack-registry.ts");
const indexStore = await jiti.import("./portable-mode-package-index-store.ts");
const indexFormat = await jiti.import("../../../packages/mode-pack-host/src/portable-mode-package-index.ts");
const { createStoredPortableModePackage } = await jiti.import(
	"../../../packages/mode-pack-host/src/portable-mode-package.ts",
);
const { storedPackage } = await jiti.import(
	"../../../packages/mode-pack-host/test/portable-mode-package-fixture.mjs",
);

function createTempFixture(t) {
	const root = mkdtempSync(join(tmpdir(), "pi-own-pkg-index-test-"));
	const prev = {
		agent: process.env.PI_CODING_AGENT_DIR,
		store: process.env.PI_MODE_PACK_STORE_PATH,
		harness: process.env.PI_LEARNING_HARNESS_DIR,
	};
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	process.env.PI_MODE_PACK_STORE_PATH = join(root, "store.json");
	process.env.PI_LEARNING_HARNESS_DIR = join(root, "harness");
	t.after(() => {
		for (const [k, v] of [
			["PI_CODING_AGENT_DIR", prev.agent],
			["PI_MODE_PACK_STORE_PATH", prev.store],
			["PI_LEARNING_HARNESS_DIR", prev.harness],
		]) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		const rel = relative(resolve(tmpdir()), resolve(root));
		assert.ok(rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
		rmSync(root, { recursive: true, force: true });
	});
	return root;
}

function sha256Prefixed(content) {
	return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

function createLargeRuntimeFixturePackage(root, extraFileCount = 900, options = {}) {
	const base = storedPackage(1, 32);
	const entryCode =
		'export const routes = { "gateway/*": { GET: () => new Response("ok") } };\nexport const extensions = { "fixture.ext": () => {} };\n';
	const extCode = "export default function register() {}\n";

	const runtimeRelativeFiles = [
		{ rel: "entry.mjs", content: entryCode },
		{ rel: "ext.mjs", content: extCode },
	];
	const modePackId = options.modePackId ?? "custom.fixture";
	for (let i = 0; i < extraFileCount; i += 1) {
		const content = `export const asset_${i} = "${modePackId}:${i}";\n`;
		runtimeRelativeFiles.push({
			rel: `vendor/pkg-${String(i).padStart(5, "0")}/index.mjs`,
			content,
		});
	}

	const runtimeManifestObj = {
		format: "pi-own-portable-runtime/v1",
		moduleId: options.runtimeId ?? "fixture-runtime",
		entry: "entry.mjs",
		routes: ["gateway/*"],
		extensionEntries: { "fixture.ext": "ext.mjs" },
		hostCapabilities: [],
		platformImports: [],
		files: runtimeRelativeFiles
			.map(({ rel, content }) => ({
				path: rel,
				bytes: Buffer.byteLength(content),
				contentHash: sha256Prefixed(content),
			}))
			.sort((a, b) => indexFormat.comparePortablePath(a.path, b.path)),
	};
	const runtimeManifestText = `${JSON.stringify(runtimeManifestObj)}\n`;

	const allFilesWithBytes = [
		{ path: "module-runtime/runtime-manifest.json", content: runtimeManifestText },
		...runtimeRelativeFiles.map(({ rel, content }) => ({
			path: `module-runtime/${rel}`,
			content,
		})),
	].sort((a, b) => indexFormat.comparePortablePath(a.path, b.path));

	const fileRecords = allFilesWithBytes.map(({ path, content }) => ({
		path,
		bytes: Buffer.byteLength(content),
		contentHash: sha256Prefixed(content),
	}));

	const entryRecord = fileRecords.find((f) => f.path === "module-runtime/entry.mjs");
	const extRecord = fileRecords.find((f) => f.path === "module-runtime/ext.mjs");
	const primaryDef = {
		...base.definition,
		modePackId,
		components: [
			{
				type: "plugin",
				id: "fixture.ext",
				version: "1.0.0",
				contentHash: extRecord.contentHash,
				required: false,
				enabled: true,
			},
		],
	};

	const profiles = options.profiles
		? options.profiles.map((profileId) => ({
				...primaryDef,
				modePackId: profileId,
			}))
		: undefined;

	const archive = createStoredPortableModePackage({
		moduleId: options.moduleId ?? modePackId,
		definition: primaryDef,
		...(profiles ? { profiles } : {}),
		resources: [
			{
				kind: "extension",
				id: "fixture.ext",
				delivery: "system-instruction",
				contentHash: extRecord.contentHash,
				source: { type: "bundled", path: "module-runtime/ext.mjs" },
			},
		],
		frontend: null,
		projectCapabilities: [],
		targetPlatform: { os: process.platform, arch: process.arch },
		externalDependencies: [],
		runtimeAssets: ["harness", "route-validation"].map((kind) => ({
			kind,
			id: options.runtimeId ?? "fixture-runtime",
			version: "1.0.0",
			entry: "module-runtime/entry.mjs",
			contentHash: entryRecord.contentHash,
			files: fileRecords.map((f) => f.path),
		})),
		files: fileRecords,
	});

	const pkgDir = registry.portableModePackageDirectory(archive.packageContentHash);
	mkdirSync(pkgDir, { recursive: true });
	for (const item of allFilesWithBytes) {
		const dest = join(pkgDir, item.path);
		mkdirSync(dirname(dest), { recursive: true });
		writeFileSync(dest, item.content);
	}
	writeFileSync(join(pkgDir, "manifest.json"), `${JSON.stringify(archive)}\n`);

	const histories = { [archive.definition.modePackId]: [archive.definition] };
	for (const prof of archive.profiles ?? []) {
		histories[prof.modePackId] = [prof];
	}
	writeFileSync(join(root, "store.json"), JSON.stringify({ version: 1, histories }));

	return { archive, pkgDir };
}

test("chunked Merkle index lookup loads only targeted 256-entry chunks and summary stats load zero chunks", (t) => {
	const root = createTempFixture(t);
	const { archive, pkgDir } = createLargeRuntimeFixturePackage(root, 900);
	registry.persistInstalledPortableModePackageIndex(archive);

	const agentDir = join(root, "agent");
	const manifestStat = statSync(join(pkgDir, "manifest.json"), { bigint: true });
	const stamp = indexStore.portableFileBigIntStamp(manifestStat);
	const verified = indexStore.readVerifiedPortableModePackageIndexSync(
		agentDir,
		archive.packageContentHash,
		pkgDir,
		stamp,
	);
	assert.equal(verified.status, "verified");
	assert.ok(verified.header.chunks.length >= 4);
	assert.equal(verified.chunkStats().chunksLoaded, 0);

	const summary = registry.portableModePackageSummaryStats(verified.archive);
	assert.equal(summary.fileCount, archive.files.length);
	assert.equal(
		summary.totalBytes,
		archive.files.reduce((sum, f) => sum + f.bytes, 0),
	);
	assert.equal(verified.chunkStats().chunksLoaded, 0, "summary stats must not load any chunk");

	const found = registry.lookupPortableModeIntegrityFile(verified.archive, {
		packageContentHash: archive.packageContentHash,
		path: "module-runtime/vendor/pkg-00600/index.mjs",
	});
	assert.equal(found.path, "module-runtime/vendor/pkg-00600/index.mjs");
	assert.equal(verified.chunkStats().chunksLoaded, 1, "single-file lookup must read exactly one chunk");
});

test("cold child process reads zero bytes of manifest.json and runtime-manifest.json for indexed packages", async (t) => {
	const root = createTempFixture(t);
	const { archive } = createLargeRuntimeFixturePackage(root, 800, {
		moduleId: "study-research",
		modePackId: "study-research.study",
		profiles: ["study-research.research"],
		runtimeId: "study-research",
	});
	registry.persistInstalledPortableModePackageIndex(archive);

	const runnerScript = `
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { createJiti } from "jiti";

const libDir = process.env.TEST_LIB_DIR;
const forbiddenReads = [];
for (const fn of ["readFileSync", "openSync"]) {
  const orig = fs[fn];
  fs[fn] = function(target, ...rest) {
    const s = String(target).replaceAll("\\\\", "/");
    if (s.endsWith("/manifest.json") || s.endsWith("/runtime-manifest.json")) {
      forbiddenReads.push({ fn, target: s });
    }
    return orig.call(this, target, ...rest);
  };
}
syncBuiltinESMExports();

const jiti = createJiti(pathToFileURL(join(libDir, "portable-mode-pack-registry.ts")).href, { tsconfigPaths: true });
const { parseStartupConfig } = await jiti.import("./startup-config.ts");
globalThis.__piStartupConfig = parseStartupConfig("module:study-research");

const registry = await jiti.import("./portable-mode-pack-registry.ts");
const loader = await jiti.import("./portable-mode-runtime-loader.ts");
const workerAdmission = await jiti.import("./startup-worker-admission.ts");

const hash = process.env.TEST_PKG_HASH;
const loadedManifest = registry.readPortableModePackageManifest(hash);
assert.ok(loadedManifest);
assert.equal(loadedManifest.packageContentHash, hash);
assert.equal(loadedManifest.profiles?.length, 1);

const runtime = await loader.loadPortableModeRuntime(loadedManifest);
assert.ok(runtime.routes["gateway/*"]);

workerAdmission.assertStudyWorkerPackageAvailable(process.env.PI_CODING_AGENT_DIR, parseStartupConfig("package:" + hash));

assert.deepEqual(forbiddenReads, []);
console.log("ZERO_MANIFEST_READS_OK");
`;

	const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", runnerScript], {
		cwd: __dirname,
		env: {
			...process.env,
			PI_CODING_AGENT_DIR: join(root, "agent"),
			PI_MODE_PACK_STORE_PATH: join(root, "store.json"),
			PI_LEARNING_HARNESS_DIR: join(root, "harness"),
			PI_ENABLED_MODE_MODULES: "module:study-research",
			TEST_PKG_HASH: archive.packageContentHash,
			TEST_LIB_DIR: __dirname,
		},
		windowsHide: true,
	});
	assert.match(stdout, /ZERO_MANIFEST_READS_OK/u);
});

test("index fails closed on header tamper, chunk tamper, missing chunk, and cross-package swap", (t) => {
	const root = createTempFixture(t);
	const agentDir = join(root, "agent");
	const first = createLargeRuntimeFixturePackage(root, 600, { modePackId: "custom.alpha" });
	const second = createLargeRuntimeFixturePackage(root, 620, { modePackId: "custom.beta" });
	writeFileSync(
		join(root, "store.json"),
		JSON.stringify({
			version: 1,
			histories: {
				"custom.alpha": [first.archive.definition],
				"custom.beta": [second.archive.definition],
			},
		}),
	);
	registry.persistInstalledPortableModePackageIndex(first.archive);
	registry.persistInstalledPortableModePackageIndex(second.archive);

	const indexDirA = indexStore.portableModePackageIndexDirectory(agentDir, first.archive.packageContentHash);
	const indexDirB = indexStore.portableModePackageIndexDirectory(agentDir, second.archive.packageContentHash);
	const headerPathA = join(indexDirA, "header.json");
	const originalHeaderA = readFileSync(headerPathA);

	// 1. Header tamper
	writeFileSync(headerPathA, `${originalHeaderA.toString("utf8").slice(0, -2)} \n`);
	assert.throws(
		() =>
			indexStore.readVerifiedPortableModePackageIndexSync(
				agentDir,
				first.archive.packageContentHash,
				first.pkgDir,
				indexStore.portableFileBigIntStamp(statSync(join(first.pkgDir, "manifest.json"), { bigint: true })),
			),
		/header is tampered/u,
	);
	writeFileSync(headerPathA, originalHeaderA);

	// 2. Chunk tamper
	const chunk1Path = join(indexDirA, "chunks", "000001.json");
	const originalChunk1 = readFileSync(chunk1Path);
	const flippedChunk = Buffer.from(originalChunk1);
	flippedChunk[5] ^= 1;
	writeFileSync(chunk1Path, flippedChunk);
	{
		const loaded = indexStore.readVerifiedPortableModePackageIndexSync(
			agentDir,
			first.archive.packageContentHash,
			first.pkgDir,
			indexStore.portableFileBigIntStamp(statSync(join(first.pkgDir, "manifest.json"), { bigint: true })),
		);
		assert.equal(loaded.status, "verified");
		assert.throws(
			() =>
				registry.lookupPortableModeIntegrityFile(loaded.archive, {
					packageContentHash: first.archive.packageContentHash,
					path: "module-runtime/vendor/pkg-00300/index.mjs",
				}),
			/chunk 1 is tampered/u,
		);
	}
	writeFileSync(chunk1Path, originalChunk1);

	// 3. Missing chunk
	unlinkSync(chunk1Path);
	{
		const loaded = indexStore.readVerifiedPortableModePackageIndexSync(
			agentDir,
			first.archive.packageContentHash,
			first.pkgDir,
			indexStore.portableFileBigIntStamp(statSync(join(first.pkgDir, "manifest.json"), { bigint: true })),
		);
		assert.equal(loaded.status, "verified");
		assert.throws(
			() =>
				registry.lookupPortableModeIntegrityFile(loaded.archive, {
					packageContentHash: first.archive.packageContentHash,
					path: "module-runtime/vendor/pkg-00300/index.mjs",
				}),
			/missing or tampered/u,
		);
	}
	writeFileSync(chunk1Path, originalChunk1);

	// 4. Cross-package header swap & chunk swap
	writeFileSync(headerPathA, readFileSync(join(indexDirB, "header.json")));
	assert.throws(
		() =>
			indexStore.readVerifiedPortableModePackageIndexSync(
				agentDir,
				first.archive.packageContentHash,
				first.pkgDir,
				indexStore.portableFileBigIntStamp(statSync(join(first.pkgDir, "manifest.json"), { bigint: true })),
			),
		/header is tampered/u,
	);
	writeFileSync(headerPathA, originalHeaderA);

	writeFileSync(chunk1Path, readFileSync(join(indexDirB, "chunks", "000001.json")));
	{
		const loaded = indexStore.readVerifiedPortableModePackageIndexSync(
			agentDir,
			first.archive.packageContentHash,
			first.pkgDir,
			indexStore.portableFileBigIntStamp(statSync(join(first.pkgDir, "manifest.json"), { bigint: true })),
		);
		assert.equal(loaded.status, "verified");
		assert.throws(
			() =>
				registry.lookupPortableModeIntegrityFile(loaded.archive, {
					packageContentHash: first.archive.packageContentHash,
					path: "module-runtime/vendor/pkg-00300/index.mjs",
				}),
			/tampered/u,
		);
	}
	writeFileSync(chunk1Path, originalChunk1);

	// 5. Same-size runtime-manifest.json tamper with restored mtime invalidates stamp and fails hash check
	const runtimeManifestPath = join(first.pkgDir, "module-runtime", "runtime-manifest.json");
	const originalRuntimeBytes = readFileSync(runtimeManifestPath);
	const beforeStat = statSync(runtimeManifestPath);
	const mutatedRuntime = Buffer.from(originalRuntimeBytes);
	mutatedRuntime[10] ^= 1;
	writeFileSync(runtimeManifestPath, mutatedRuntime);
	utimesSync(runtimeManifestPath, beforeStat.atime, beforeStat.mtime);
	{
		const loaded = indexStore.readVerifiedPortableModePackageIndexSync(
			agentDir,
			first.archive.packageContentHash,
			first.pkgDir,
			indexStore.portableFileBigIntStamp(statSync(join(first.pkgDir, "manifest.json"), { bigint: true })),
		);
		assert.equal(loaded.status, "verified");
		assert.equal(
			registry.readIndexedPortableRuntimeManifest(loaded.archive, "module-runtime/runtime-manifest.json"),
			undefined,
			"modified runtime-manifest.json must not reuse pre-verified header",
		);
	}
	writeFileSync(runtimeManifestPath, originalRuntimeBytes);
});

test("forged index without Host receipt is ignored and replaced during trusted v1 migration, including interrupted and concurrent migrations", async (t) => {
	const root = createTempFixture(t);
	const agentDir = join(root, "agent");
	const { archive } = createLargeRuntimeFixturePackage(root, 550);

	// Forge an index directory without a Host receipt
	const indexDir = indexStore.portableModePackageIndexDirectory(agentDir, archive.packageContentHash);
	const receiptPath = indexStore.portableModePackageIndexReceiptPath(agentDir, archive.packageContentHash);
	assert.equal(existsSync(receiptPath), false);
	mkdirSync(join(indexDir, "chunks"), { recursive: true });
	writeFileSync(join(indexDir, "header.json"), '{"forged":true}\n');
	writeFileSync(join(indexDir, "chunks", "000000.json"), "[]\n");

	// Concurrent migrations across 3 child processes
	const workerCode = `
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { createJiti } from "jiti";
const jiti = createJiti(pathToFileURL(join(process.env.TEST_LIB_DIR, "portable-mode-pack-registry.ts")).href, { tsconfigPaths: true });
const registry = await jiti.import("./portable-mode-pack-registry.ts");
const pkg = registry.readPortableModePackageManifest(process.env.TEST_PKG_HASH);
assert.ok(pkg);
const entry = registry.lookupPortableModeIntegrityFile(pkg, { packageContentHash: pkg.packageContentHash, path: "module-runtime/entry.mjs" });
assert.equal(entry.path, "module-runtime/entry.mjs");
`;
	await Promise.all(
		[0, 1, 2].map(() =>
			execFileAsync(process.execPath, ["--input-type=module", "-e", workerCode], {
				cwd: __dirname,
				env: {
					...process.env,
					PI_CODING_AGENT_DIR: agentDir,
					PI_MODE_PACK_STORE_PATH: join(root, "store.json"),
					TEST_PKG_HASH: archive.packageContentHash,
					TEST_LIB_DIR: __dirname,
				},
				windowsHide: true,
			}),
		),
	);

	assert.equal(existsSync(receiptPath), true, "trusted migration must publish Host receipt");
	const migratedHeader = JSON.parse(readFileSync(join(indexDir, "header.json"), "utf8"));
	assert.equal(migratedHeader.format, indexFormat.PORTABLE_MODE_PACKAGE_INDEX_FORMAT);
	assert.equal(migratedHeader.packageContentHash, archive.packageContentHash);
});

test("compact v2 package identity hash binds Merkle root and rejects tampered compact headers", (t) => {
	const root = createTempFixture(t);
	const { archive } = createLargeRuntimeFixturePackage(root, 300);
	const built = indexFormat.buildPortableModePackageIndex(archive);
	const v2Candidate = {
		...built.header,
		packageVersion: 2,
	};
	const v2Hash = indexFormat.computePortableCompactIdentityHash(v2Candidate);
	const v2Header = { ...v2Candidate, packageContentHash: v2Hash };
	const verified = indexFormat.verifyPortableModePackageIndexHeader(v2Header, v2Hash);
	assert.equal(verified.packageContentHash, v2Hash);

	assert.throws(
		() =>
			indexFormat.verifyPortableModePackageIndexHeader({
				...v2Header,
				totalBytes: v2Header.totalBytes + 1,
			}),
		/mismatch/u,
	);
});
