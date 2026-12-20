import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { ModePackDefinition } from "../../../packages/harness-contracts/src/index.ts";
import { OHMYGAME_FRONTEND_FILES, OHMYGAME_OVERLAY_FILES, OHMYGAME_RUNTIME_FILES, OHMYGAME_STAGING_FILES } from "../../../mode-packs/ohmygame/build-inputs.mjs";
import {
	createStoredPortableModePackage,
	portableModePackageAssetHash,
	type PortableModePackage,
} from "../../../packages/mode-pack-host/src/index.ts";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const OHMYGAME_REVISION = "f353687d74adb31044cbeaae5d7a16615be24253";
const forbidden = /^(?:\.env(?:\.(?!example$|sample$).+)?|\.data|\.git|\.pi|\.npmrc|auth\.json|credentials\.json)$/iu;
const semver = createRequire(join(repository, "apps/pi-web/package.json"))("semver") as {
	satisfies(version: string, range: string): boolean;
};
interface Asset {
	path: string;
	contentHash: string;
	bytes: number;
}
interface RuntimeManifest {
	format: string;
	moduleId: string;
	entry: string;
	routes: string[];
	extensionEntries: Record<string, string>;
	hostCapabilities: string[];
	platformImports: string[];
	files: Asset[];
}

/** Hash file-backed package assets with bounded memory and reject changed bytes. */
function fileIdentity(file: string): { bytes: number; contentHash: string } {
	const descriptor = openSync(file, "r");
	try {
		const before = fstatSync(descriptor);
		if (!before.isFile()) throw new Error(`OhMyGame asset is not a regular file: ${file}`);
		const hash = createHash("sha256");
		const chunk = Buffer.allocUnsafe(64 * 1024);
		let bytes = 0;
		for (;;) {
			const length = readSync(descriptor, chunk, 0, chunk.length, null);
			if (!length) break;
			bytes += length;
			hash.update(chunk.subarray(0, length));
		}
		const after = fstatSync(descriptor);
		if (bytes !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ino !== before.ino)
			throw new Error(`OhMyGame asset changed while hashing: ${file}`);
		return { bytes, contentHash: `sha256:${hash.digest("hex")}` };
	} finally { closeSync(descriptor); }
}
export interface OhMyGamePackageRoots {
	frontendRoot: string;
	runtimeRoot: string;
	sourcePinDirectory?: string;
	preparedSourceRoot?: string;
}
export class OhMyGamePackagingBlockedError extends Error {
	readonly code = "OHMYGAME_PORTABLE_PAYLOAD_INCOMPLETE";
	constructor(readonly blockers: string[]) {
		super(`OhMyGame portable payload is incomplete:\n${blockers.map((item) => `- ${item}`).join("\n")}`);
	}
}

function child(root: string, path: string): string {
	if (
		!path ||
		path.includes("\\") ||
		path.includes(":") ||
		path.split("/").some((part) => !part || part === "." || part === ".." || forbidden.test(part))
	)
		throw new Error(`Unsafe OhMyGame package path: ${path}`);
	const target = resolve(root, path),
		local = relative(resolve(root), target);
	if (!local || isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`))
		throw new Error(`OhMyGame package path escapes root: ${path}`);
	for (let cursor = target; ; cursor = dirname(cursor)) {
		if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink())
			throw new Error(`OhMyGame portable payload contains a link: ${cursor}`);
		if (cursor === dirname(cursor)) break;
	}
	return target;
}

function filesIn(root: string, base = ""): string[] {
	return readdirSync(base ? child(root, base) : root, { withFileTypes: true })
		.sort((a, b) => a.name.localeCompare(b.name))
		.flatMap((entry) => {
			const path = base ? `${base}/${entry.name}` : entry.name,
				absolute = child(root, path);
			if (entry.isDirectory()) return filesIn(root, path);
			if (!entry.isFile()) throw new Error(`Unsupported OhMyGame portable file: ${absolute}`);
			return [path];
		});
}

/** Diagnose local payloads without importing upstream code, starting processes or downloading dependencies. */
export function inspectOhMyGameRuntime(root: string): string[] {
	const blockers: string[] = [],
		upstream = join(root, "upstream");
	const requireFile = (path: string, magic?: string) => {
		const absolute = child(root, path);
		if (!existsSync(absolute)) {
			blockers.push(`Missing ${path}`);
			return;
		}
		const descriptor = openSync(absolute, "r");
		let size: number;
		let prefix: string | undefined;
		try {
			size = fstatSync(descriptor).size;
			if (magic) {
				const bytes = Buffer.alloc(magic.length);
				const count = readSync(descriptor, bytes, 0, bytes.length, 0);
				prefix = bytes.subarray(0, count).toString("binary");
			}
		} finally { closeSync(descriptor); }
		if (!size || (magic && prefix !== magic))
			blockers.push(`Invalid native/runtime bytes in ${path}`);
	};
	for (const path of [
		"runtime-manifest.json",
		"runtime/daemon-worker.mjs",
		"runtime/bundled-plugin-index.mjs",
		"runtime/bundled-plugin-store.mjs",
		"runtime/workspace-safe-read.mjs",
		"runtime/lazy-project-authority.mjs",
		"runtime/lazy-project-assets.mjs",
		"runtime/lazy-project-notices.mjs",
		"runtime/lazy-request-lifecycle.mjs",
		"runtime/background-job-contract.mjs",
		"runtime/background-job-journal.mjs",
		"runtime/legacy-scheduled-messages.mjs",
		"runtime/project-maintenance.mjs",
		"runtime/background-scheduler.mjs",
		"runtime/worker-integrity-preload.mjs",
		"runtime/request-admission.mjs",
		"models/model-catalog.mjs",
		"models/model-execution.mjs",
		"desktop/node-thumbnail-preload.cjs",
		"desktop-bridge/playtest-ipc.mjs",
		"frontend-bridge/isolated-server.mjs",
		"upstream/dist/daemon/app.js",
		"upstream/pi-own-bundled-plugins.json",
		"upstream/dist/story-web/resources.json",
		"upstream/dist/multiplayer-sdk/resources.json",
		"upstream/LICENSE",
		"upstream/bun.lock",
		"upstream/.runtime/preinstalled-plugins/index.json",
		"upstream/.runtime/examples/catalog.json",
	])
		requireFile(path);
	// The upstream Windows distribution ships these native files. npm package stubs do not satisfy them.
	if (process.platform !== "win32" || process.arch !== "x64")
		blockers.push("OhMyGame native payload verification currently supports win32-x64 only");
	for (const path of [
		"electron/dist/electron.exe",
		"ffmpeg-static/ffmpeg.exe",
		"@img/sharp-win32-x64/lib/libvips-42.dll",
		"@img/sharp-win32-x64/lib/libvips-cpp-8.18.7.dll",
	])
		requireFile(`upstream/node_modules/${path}`, "MZ");
	const sharpLib = join(upstream, "node_modules", "@img", "sharp-win32-x64", "lib");
	const sharpNodes = existsSync(sharpLib)
		? readdirSync(sharpLib).filter((name) => /^sharp-win32-x64(?:-[0-9.]+)?\.node$/u.test(name))
		: [];
	if (sharpNodes.length !== 1) blockers.push("Missing unique sharp win32-x64 native module");
	else requireFile(`upstream/node_modules/@img/sharp-win32-x64/lib/${sharpNodes[0]}`, "MZ");
	requireFile("upstream/node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm", "\0asm");
	for (const path of [
		"electron/LICENSE",
		"electron/dist/LICENSE",
		"electron/dist/LICENSES.chromium.html",
		"ffmpeg-static/LICENSE",
		"sharp/LICENSE",
		"@img/sharp-win32-x64/LICENSE",
		"@silvia-odwyer/photon-node/LICENSE.md",
	])
		requireFile(`upstream/node_modules/${path}`);
	const manifestPath = join(upstream, "package.json");
	if (!existsSync(manifestPath)) {
		blockers.push("Missing upstream/package.json and its dependency closure");
		return blockers;
	}
	const visited = new Set<string>();
	const visit = (packageRoot: string) => {
		if (visited.has(packageRoot)) return;
		visited.add(packageRoot);
		const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
			name?: string;
			dependencies?: Record<string, string>;
			optionalDependencies?: Record<string, string>;
			peerDependencies?: Record<string, string>;
			peerDependenciesMeta?: Record<string, { optional?: boolean }>;
		};
		const required = { ...manifest.dependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies };
		const optional = new Set([
			...Object.keys(manifest.optionalDependencies ?? {}),
			...Object.keys(manifest.peerDependencies ?? {}).filter(
				(name) => manifest.peerDependenciesMeta?.[name]?.optional && !manifest.dependencies?.[name],
			),
		]);
		for (const name of Object.keys(required).sort()) {
			if (!/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/iu.test(name))
				throw new Error(`Invalid upstream dependency name: ${name}`);
			let cursor = packageRoot,
				found: string | undefined;
			for (;;) {
				const candidate = join(cursor, "node_modules", name);
				if (existsSync(join(candidate, "package.json"))) {
					found = candidate;
					break;
				}
				if (cursor === upstream) break;
				const parent = dirname(cursor);
				if (parent === cursor || (!resolve(parent).startsWith(`${resolve(upstream)}${sep}`) && parent !== upstream))
					break;
				cursor = parent;
			}
			if (!found && !optional.has(name))
				blockers.push(
					`Missing private dependency ${name} required by ${manifest.name ?? relative(upstream, packageRoot)}`,
				);
			if (!found) continue;
			child(upstream, relative(upstream, found).replaceAll("\\", "/"));
			const installed = JSON.parse(readFileSync(join(found, "package.json"), "utf8"));
			const wanted = required[name],
				alias = /^npm:((?:@[^/]+\/)?[^@]+)@(.+)$/u.exec(wanted);
			const expectedName = alias?.[1] ?? name,
				range = alias?.[2] ?? wanted;
			const optionalPeerOnly = manifest.peerDependenciesMeta?.[name]?.optional
				&& !manifest.dependencies?.[name] && !manifest.optionalDependencies?.[name];
			const invalidIdentity = installed.name !== expectedName || typeof installed.version !== "string";
			const incompatible = !invalidIdentity && !range.startsWith("workspace:") && !semver.satisfies(installed.version, range);
			if (invalidIdentity || (incompatible && !optionalPeerOnly))
				blockers.push(
					`Private dependency identity mismatch for ${name}: requested ${wanted}, found ${installed.name}@${installed.version}`,
				);
			else if (incompatible)
				console.warn(`[ohmygame] optional peer version differs for ${manifest.name}: ${name} expects ${wanted}, installed ${installed.version}; runtime use still requires validation`);
			visit(found);
		}
	};
	visit(upstream);
	return blockers;
}

/** Assemble file-backed manifests only after complete native/runtime closure is available. No catalog mutation occurs. */
export function buildOhMyGamePackage(roots: OhMyGamePackageRoots): {
	archive: PortableModePackage;
	sources: Map<string, { file: string } | { bytes: Buffer }>;
} {
	const blockers = inspectOhMyGameRuntime(roots.runtimeRoot);
	if (blockers.length) throw new OhMyGamePackagingBlockedError(blockers);
	const pinDirectory = roots.sourcePinDirectory ?? join(repository, "third_party", "ohmygame-source");
	const pin = JSON.parse(readFileSync(join(pinDirectory, "source.json"), "utf8"));
	if (
		pin.revision !== OHMYGAME_REVISION ||
		pin.license !== "Apache-2.0" ||
		!/^[a-f0-9]{64}$/u.test(pin.sha256) ||
		typeof pin.licenseNote !== "string" ||
		!pin.licenseNote.includes("name and logo")
	)
		throw new Error("OhMyGame source pin or upstream trademark attribution is invalid");
	const sourceArchive = child(pinDirectory, pin.archive);
	if (fileIdentity(sourceArchive).contentHash !== `sha256:${pin.sha256}`)
		throw new Error("OhMyGame source archive differs from its pin");
	const preparedRoot =
		roots.preparedSourceRoot ?? join(repository, "apps/pi-web/runtime/ohmygame-source", pin.revision);
	const preparedManifestPath = child(preparedRoot, ".pi-own-source-manifest.json"),
		preparedManifestBytes = readFileSync(preparedManifestPath);
	if (createHash("sha256").update(preparedManifestBytes).digest("hex") !== pin.sourceManifestSha256)
		throw new Error("OhMyGame original source manifest differs from its pin");
	const preparedManifest = JSON.parse(preparedManifestBytes.toString("utf8"));
	if (
		preparedManifest.version !== 1 ||
		preparedManifest.revision !== pin.revision ||
		preparedManifest.archiveSha256 !== pin.sha256 ||
		!Array.isArray(preparedManifest.files)
	)
		throw new Error("OhMyGame original source manifest is invalid");
	// Keep every bundled plugin, plugin UI and external-agent Skill. These bytes remain tied to the original tarball.
	const supportFiles = preparedManifest.files.filter((file: { path: string }) =>
		/^(?:plugins\/|packages\/plugin-ui\/|integrations\/skills\/|config\/|LICENSE$|bun\.lock$|package\.json$)/u.test(
			file.path,
		),
	);
	for (const file of supportFiles) {
		const staged = readFileSync(child(roots.runtimeRoot, `upstream/${file.path}`));
		if (staged.length !== file.bytes || createHash("sha256").update(staged).digest("hex") !== file.sha256)
			throw new Error(`OhMyGame upstream support/source identity changed: ${file.path}`);
	}
	const runtime = JSON.parse(
		readFileSync(child(roots.runtimeRoot, "runtime-manifest.json"), "utf8"),
	) as RuntimeManifest;
	const frontend = JSON.parse(readFileSync(child(roots.frontendRoot, "frontend-manifest.json"), "utf8"));
	if (
		runtime.format !== "pi-own-portable-runtime/v1" ||
		runtime.moduleId !== "ohmygame" ||
		frontend.format !== "pi-own-portable-frontend/v1" ||
		frontend.moduleId !== "ohmygame" ||
		!Array.isArray(runtime.files) ||
		!Array.isArray(frontend.assets)
	)
		throw new Error("OhMyGame built manifest identity is invalid");
	const receipt = JSON.parse(readFileSync(child(roots.runtimeRoot, "build-receipt.json"), "utf8"));
	const lockHash = portableModePackageAssetHash(readFileSync(child(roots.runtimeRoot, "upstream/bun.lock")));
	const peerLock = join(repository, "third_party/ohmygame-dependency-closure/package-lock.json");
	const modeRoot = join(repository, "mode-packs/ohmygame");
	const contractBytes = readFileSync(join(modeRoot, "runtime-contract.json"));
	const contract = JSON.parse(contractBytes.toString("utf8"));
	if (["moduleId", "routes", "extensionEntries", "hostCapabilities", "platformImports"].some((field) =>
		!isDeepStrictEqual(Reflect.get(runtime, field), Reflect.get(contract, field)))) {
		throw new Error("OhMyGame runtime manifest differs from its build contract");
	}
	const overlaysMatch = OHMYGAME_OVERLAY_FILES.every((path: string) => receipt.overlayHashes?.[path] === fileIdentity(join(modeRoot, path)).contentHash);
	const runtimeSourcesMatch = [...OHMYGAME_RUNTIME_FILES, "entry.mjs"].every((path: string) => receipt.runtimeSourceHashes?.[path] === fileIdentity(join(modeRoot, path)).contentHash);
	const stagingInputsMatch = OHMYGAME_STAGING_FILES.every((path: string) => receipt.stagingInputHashes?.[path] === fileIdentity(join(repository, path)).contentHash);
	const frontendInputsMatch = OHMYGAME_FRONTEND_FILES.every((path: string) => frontend.buildInputs?.[path] === fileIdentity(join(repository, path)).contentHash);
	if (
		receipt.format !== "pi-own-ohmygame-build/v1" ||
		receipt.revision !== pin.revision ||
		receipt.sourceArchiveSha256 !== pin.sha256 ||
		receipt.lockHash !== lockHash ||
		receipt.peerDependencyLockHash !== fileIdentity(peerLock).contentHash ||
		receipt.integrityImplementationHash !== fileIdentity(join(repository, "apps/pi-web/lib/portable-mode-file-integrity.mjs")).contentHash ||
		!overlaysMatch || !runtimeSourcesMatch || !stagingInputsMatch || !frontendInputsMatch ||
		receipt.targetPlatform?.os !== process.platform ||
		receipt.targetPlatform?.arch !== process.arch
	)
		throw new Error("OhMyGame build receipt does not bind the pinned source, lockfile and native target");
	const sources = new Map<string, { file: string } | { bytes: Buffer }>(),
		files: PortableModePackage["files"] = [];
	const add = (path: string, file: string, expected?: Asset) => {
		const record = { path, ...fileIdentity(file) };
		if (sources.has(path)) throw new Error(`Duplicate OhMyGame asset: ${path}`);
		if (expected && (record.bytes !== expected.bytes || record.contentHash !== expected.contentHash))
			throw new Error(`OhMyGame built asset changed: ${path}`);
		files.push(record);
		sources.set(path, { file });
	};
	const runtimePaths = filesIn(roots.runtimeRoot);
	const declared = new Map(runtime.files.map((file) => [file.path, file]));
	if (declared.size !== runtime.files.length) throw new Error("Duplicate OhMyGame runtime manifest file");
	for (const path of runtimePaths) {
		const expected = declared.get(path);
		if (!expected && path !== "runtime-manifest.json") throw new Error(`Untracked OhMyGame runtime file: ${path}`);
		add(`module-runtime/${path}`, child(roots.runtimeRoot, path), expected);
	}
	if (runtimePaths.length !== declared.size + 1) throw new Error("OhMyGame runtime manifest declares missing files");
	for (const asset of frontend.assets as Asset[])
		add(`frontend/${asset.path}`, child(roots.frontendRoot, asset.path), asset);
	add("provenance/source.json", join(pinDirectory, "source.json"));
	add("provenance/source-manifest.json", preparedManifestPath);
	add("provenance/peer-dependency-package-lock.json", peerLock);
	add(`provenance/${pin.archive}`, sourceArchive);
	const notices = Buffer.from(
		`OhMyGame upstream source\n${pin.repository ?? "https://github.com/WhiteTowerAI/ohmygame"}\nRevision ${pin.revision}\nUpstream source license ${pin.license}\n${pin.licenseNote}\n\nThis Pi Own mode package is an adaptation. WhiteTowerAI retains the upstream name and logo.\nThe included dependencies carry their own licenses. Electron includes Chromium notices.\nffmpeg-static is GPL-3.0. The sharp Windows binary includes Apache-2.0 and LGPL-3.0-or-later components.\nRead the original license and notice files under module-runtime/upstream/node_modules and the complete pinned source archive under provenance.\n`,
	);
	const noticePath = "provenance/THIRD_PARTY_NOTICES.txt";
	files.push({ path: noticePath, bytes: notices.length, contentHash: portableModePackageAssetHash(notices) });
	sources.set(noticePath, { bytes: notices });
	const entry = `module-runtime/${runtime.entry}`;
	const runtimeEntry = files.find((file) => file.path === entry);
	if (!runtimeEntry || !runtime.routes.includes("gateway") || !runtime.routes.includes("gateway/*"))
		throw new Error("OhMyGame runtime entry or gateway routes are missing");
	const capabilityId = "ohmygame.project-capabilities";
	if (Object.keys(runtime.extensionEntries).length !== 1 || !runtime.extensionEntries[capabilityId])
		throw new Error("OhMyGame project capability selection entry is missing or ambiguous");
	const capabilityPath = `module-runtime/${runtime.extensionEntries[capabilityId]}`;
	const capability = files.find((file) => file.path === capabilityPath);
	if (!capability) throw new Error("OhMyGame project capability selection file is missing");
	const definition: Omit<ModePackDefinition, "contentHash"> = {
		version: 1,
		modePackId: "custom.ohmygame",
		revision: 1,
		title: "OhMyGame",
		description: "WhiteTowerAI OhMyGame 游戏工作区，固定上游版本。",
		category: "creative",
		role: "general",
		runtimeMode: "general",
		provider: null,
		model: null,
		thinkingLevel: "medium",
		externalKnowledgePolicy: "allow",
		courseRequired: false,
		tools: ["bash", "edit", "find", "grep", "ls", "read", "write"],
		components: [{ type: "plugin", id: capabilityId, required: false, enabled: true, version: "1.0.0", contentHash: capability.contentHash }],
		systemPrompt:
			"Use the active Host session settings and the OhMyGame project context. Preserve the user's selected tools and plugins.",
		systemPromptMode: "append",
		instructions: [],
	};
	const archive = createStoredPortableModePackage({
		moduleId: "custom.ohmygame",
		definition,
		resources: [{ kind: "extension", id: capabilityId, delivery: "system-instruction", contentHash: capability.contentHash, source: { type: "bundled", path: capabilityPath } }],
		frontend: {
			entry: `frontend/${frontend.entries.ohmygame}`,
			presentation: "workspace",
			launch: "isolated-origin",
			assets: (frontend.assets as Asset[]).map((asset) => ({ ...asset, path: `frontend/${asset.path}` })),
		},
		projectCapabilities: [],
		targetPlatform: { os: process.platform, arch: process.arch },
		externalDependencies: [],
		runtimeAssets: (["harness", "route-validation"] as const).map((kind) => ({
			kind,
			id: "ohmygame",
			version: "1.0.0",
			entry,
			contentHash: runtimeEntry.contentHash,
			files: runtimePaths.map((path) => `module-runtime/${path}`),
		})),
		files: files.sort((a, b) => a.path.localeCompare(b.path)),
	});
	return { archive, sources };
}
