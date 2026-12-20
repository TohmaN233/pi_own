import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { createRequire } from "node:module";
import { access, cp, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { build as buildEsbuild } from "esbuild";
import { prepareOhMyGameSource } from "./prepare-ohmygame-source.mjs";
import { patchOhMyGameConversationSources } from "../mode-packs/ohmygame/conversations/patch-upstream.mjs";
import { adaptOhMyGameCapabilitiesApp } from "../mode-packs/ohmygame/capabilities/build-overlay.mjs";
import { adaptOhMyGameLifecycleApp } from "../mode-packs/ohmygame/runtime/build-lifecycle-overlay.mjs";
import { adaptOhMyGameModelsApp } from "../mode-packs/ohmygame/models/patch-upstream.mjs";
import { adaptOhMyGameDesktopApp, adaptOhMyGamePluginGameBridge } from "../mode-packs/ohmygame/desktop-bridge/build-overlay.mjs";
import { adaptOhMyGameAdmissionAgent, adaptOhMyGameToolJobs } from "../mode-packs/ohmygame/runtime/build-admission-overlay.mjs";
import { adaptOhMyGameBackgroundSources } from "../mode-packs/ohmygame/runtime/build-background-overlay.mjs";
import { adaptOhMyGameMaintenanceSources } from "../mode-packs/ohmygame/runtime/build-maintenance-overlay.mjs";
import { createBundledPluginIndex } from "../mode-packs/ohmygame/runtime/bundled-plugin-index.mjs";
import { adaptOhMyGameBundledPluginApp, adaptOhMyGameBundledPluginIndex, adaptOhMyGameBundledPluginServices,
	adaptOhMyGameBundledNativePlugins, adaptOhMyGameBundledPluginUiServer, adaptOhMyGameBundledProjectTypes,
	adaptOhMyGameBundledPluginIcons } from "../mode-packs/ohmygame/runtime/build-bundled-index-overlay.mjs";
import { adaptOhMyGameWorkspaceProjects, adaptOhMyGameWorkspaceProjectPlugins, adaptOhMyGameWorkspaceAssetMetadata,
	adaptOhMyGameWorkspaceNotice, adaptOhMyGameWorkspaceCovers } from "../mode-packs/ohmygame/runtime/build-workspace-safe-read-overlay.mjs";
import { adaptOhMyGameLazyApp, adaptOhMyGameLazyProjects, adaptOhMyGameLazyPluginSetup,
	adaptOhMyGameLazyExternalMcp, adaptOhMyGameLazyAssetLibrary } from "../mode-packs/ohmygame/runtime/build-lazy-project-overlay.mjs";
import { adaptIsolatedPreviewSources } from "../mode-packs/ohmygame/frontend-bridge/build-overlay.mjs";
import { OHMYGAME_OVERLAY_FILES, OHMYGAME_RUNTIME_FILES, OHMYGAME_STAGING_FILES } from "../mode-packs/ohmygame/build-inputs.mjs";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const web = join(repository, "apps/pi-web");
const tar = createRequire(join(web, "package.json"))("tar-stream");
const examplePin = {
	repository: "WhiteTowerAI/ohmygame-examples",
	revision: "a70a675825c05f897f666b32da69103c77a94bca",
	sha256: "c29331eb1a11c3a300c49082e4720c92d155c0365408badc41127efcd970435c",
};
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const hash = (bytes) => `sha256:${digest(bytes)}`;
const excluded = /^(?:\.env(?:\.(?!example$|sample$).+)?|\.data|\.git|\.pi|\.npmrc|auth\.json|credentials\.json)$/iu;

function inside(root, target) {
	const local = relative(resolve(root), resolve(target));
	return !local || (!isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
}

function pathIn(root, path) {
	if (
		!path ||
		path.includes("\\") ||
		path.includes(":") ||
		path.split("/").some((part) => !part || part === "." || part === ".." || excluded.test(part))
	)
		throw new Error(`Unsafe OhMyGame staging path: ${path}`);
	const target = resolve(root, ...path.split("/"));
	if (!inside(root, target)) throw new Error(`OhMyGame staging path escapes root: ${path}`);
	return target;
}

/** Flatten an internal workspace/npm link into real package bytes. Every resolved source must remain in the pinned build tree. */
export async function copyOhMyGameTree(source, destination, sourceBoundary = source, ancestors = new Set()) {
	const physical = await realpath(source);
	if (!inside(await realpath(sourceBoundary), physical))
		throw new Error(`OhMyGame dependency link escapes pinned source: ${source} -> ${physical}`);
	const details = await stat(physical);
	if (details.isDirectory()) {
		if (ancestors.has(physical)) throw new Error(`Cyclic OhMyGame dependency link: ${source}`);
		const next = new Set(ancestors).add(physical);
		await mkdir(destination, { recursive: true });
		for (const name of (await readdir(physical)).sort()) {
			if (excluded.test(name)) throw new Error(`Private data/configuration cannot enter OhMyGame runtime: ${name}`);
			await copyOhMyGameTree(join(physical, name), join(destination, name), sourceBoundary, next);
		}
	} else if (details.isFile()) {
		await mkdir(dirname(destination), { recursive: true });
		await cp(physical, destination, {
			dereference: true,
			preserveTimestamps: true,
			force: false,
			errorOnExist: true,
		});
	} else throw new Error(`Unsupported OhMyGame dependency file: ${source}`);
}

/** Add the independently locked peer closure without replacing any upstream package. */
export async function copyOhMyGamePeerDependencies(sourceModules, destinationModules) {
	const boundary = await realpath(sourceModules);
	let copied = 0;
	async function packageDirectory(name) {
		const source = pathIn(sourceModules, name), destination = pathIn(destinationModules, name);
		try { await access(destination); return; }
		catch (error) { if (error.code !== "ENOENT") throw error; }
		const manifest = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
		if (manifest.name !== name || typeof manifest.version !== "string") throw new Error(`Invalid supplemental OhMyGame peer package: ${name}`);
		await copyOhMyGameTree(source, destination, boundary);
		copied++;
	}
	for (const name of (await readdir(sourceModules)).sort()) {
		if (name === ".bin" || name === ".package-lock.json") continue;
		if (name.startsWith("@")) {
			for (const scoped of (await readdir(join(sourceModules, name))).sort()) await packageDirectory(`${name}/${scoped}`);
		} else await packageDirectory(name);
	}
	return copied;
}

async function hasVerifiedLockedPeerModules(directory, lockBytes) {
	const lock = JSON.parse(lockBytes.toString("utf8"));
	const packages = lock?.packages;
	if (!packages || typeof packages !== "object") return false;
	for (const [key, entry] of Object.entries(packages)) {
		if (!key) continue;
		if (!key.startsWith("node_modules/")) return false;
		const manifestPath = join(directory, ...key.split("/"), "package.json");
		let manifest;
		try {
			manifest = JSON.parse(await readFile(manifestPath, "utf8"));
		} catch {
			return false;
		}
		if (typeof manifest?.version !== "string" || manifest.version !== entry?.version) return false;
	}
	return true;
}

async function prepareOhMyGamePeerDependencies(validationRoot) {
	const pins = join(repository, "third_party/ohmygame-dependency-closure");
	const directory = validationRoot ? pathIn(validationRoot, "peer-dependencies") : pins;
	if (!inside(repository, directory) || directory === repository) throw new Error("Unsafe supplemental peer dependency installation directory");
	if (validationRoot) {
		await mkdir(directory);
		for (const file of ["package.json", "package-lock.json"]) {
			await writeFile(join(directory, file), await readFile(join(pins, file)), { flag: "wx" });
		}
	}
	const lockBytes = await readFile(join(directory, "package-lock.json"));
	const modules = join(directory, "node_modules");
	if (!validationRoot && await hasVerifiedLockedPeerModules(directory, lockBytes)) {
		return { modules, lockHash: hash(lockBytes) };
	}
	const npmCli = join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
	try { await access(npmCli); } catch { throw new Error(`npm CLI is required to install the locked OhMyGame peer closure: ${npmCli}`); }
	await run(directory, [npmCli, "ci", "--ignore-scripts", "--no-audit", "--no-fund"]);
	return { modules, lockHash: hash(await readFile(join(directory, "package-lock.json"))) };
}

async function run(sourceRoot, arguments_) {
	console.info(`[ohmygame] ${process.execPath} ${arguments_.join(" ")}`);
	await new Promise((resolveRun, reject) => {
		const child = spawn(process.execPath, arguments_, { cwd: sourceRoot, stdio: "inherit", windowsHide: true });
		child.once("error", reject);
		child.once("exit", (code, signal) =>
			code === 0
				? resolveRun()
				: reject(new Error(`OhMyGame build step failed (${code ?? signal}): ${arguments_.join(" ")}`)),
		);
	});
}

/** The original prepare script retains project files. Carry its exact source archive and root license as well. */
export async function prepareOhMyGameExampleProvenance(sourceRoot, { allowDownload = false } = {}) {
	const config = JSON.parse(await readFile(join(sourceRoot, "config/examples.json"), "utf8"));
	if (config.repository !== examplePin.repository || config.commit !== examplePin.revision)
		throw new Error("OhMyGame examples source pin changed; refresh its verified archive pin explicitly");
	const directory = join(sourceRoot, ".runtime/examples"),
		archive = join(directory, "upstream-source.tar.gz");
	try {
		await stat(archive);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
		if (!allowDownload)
			throw new Error(
				"Pinned examples source archive is missing; run stage-ohmygame-runtime.mjs --prepare-examples-provenance",
			);
		const response = await fetch(
			`https://codeload.github.com/${examplePin.repository}/tar.gz/${examplePin.revision}`,
		);
		if (!response.ok || !response.body)
			throw new Error(`OhMyGame examples archive download failed (${response.status})`);
		const temporary = `${archive}.${randomUUID()}.tmp`;
		try {
			await pipeline(response.body, createWriteStream(temporary, { flags: "wx" }));
			await rename(temporary, archive);
		} finally {
			await rm(temporary, { force: true });
		}
	}
	const digest_ = createHash("sha256");
	for await (const bytes of createReadStream(archive)) digest_.update(bytes);
	if (digest_.digest("hex") !== examplePin.sha256)
		throw new Error("OhMyGame examples source archive differs from its pin");
	const extract = tar.extract();
	let license;
	extract.on("entry", (header, stream, next) => {
		const expected = `ohmygame-examples-${examplePin.revision}/LICENSE`;
		if (header.name !== expected) {
			stream.resume();
			stream.once("end", next);
			return;
		}
		if (header.type !== "file" || header.size > 1024 * 1024) {
			extract.destroy(new Error("Invalid examples source license"));
			return;
		}
		const chunks = [];
		stream.on("data", (bytes) => chunks.push(bytes));
		stream.once("end", () => {
			license = Buffer.concat(chunks);
			next();
		});
	});
	await pipeline(createReadStream(archive), createGunzip(), extract);
	if (!license?.length) throw new Error("Pinned examples root LICENSE is missing");
	await writeFile(join(directory, "UPSTREAM_LICENSE"), license);
	await writeFile(
		join(directory, "upstream-source.json"),
		`${JSON.stringify({ ...examplePin, archive: "upstream-source.tar.gz", license: "Apache-2.0", licenseSha256: digest(license) }, null, 2)}\n`,
	);
	return { ...examplePin, bytes: (await stat(archive)).size };
}

/** Compile only the isolated pinned upstream. Pi Web and its running Host are never launched by this script. */
export async function buildOhMyGameUpstream(sourceRoot) {
	for (const name of ["sdk", "server", "games"]) {
		await run(sourceRoot, ["node_modules/typescript/bin/tsc", "-p", `packages/${name}/tsconfig.build.json`]);
		if (name === "sdk") await run(sourceRoot, ["packages/sdk/build.mjs"]);
	}
	await run(sourceRoot, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.build.json"]);
	for (const script of ["build-story-web.mjs", "build-multiplayer-sdk.mjs"])
		await run(sourceRoot, ["--import", "tsx", `scripts/${script}`]);
	await run(sourceRoot, [
		"--conditions=ohmygame-source",
		"--import",
		"tsx",
		"scripts/prepare-preinstalled-plugins.ts",
	]);
	await run(sourceRoot, [
		"--conditions=ohmygame-source",
		"--import",
		"tsx",
		"scripts/prepare-examples.ts",
		"--require",
	]);
	await prepareOhMyGameExampleProvenance(sourceRoot, { allowDownload: true });
}

/** Hash large runtime binaries without retaining a whole Electron/FFmpeg file. */
export async function hashOhMyGameAssetFile(absolute) {
	const before = await lstat(absolute);
	if (!before.isFile() || before.isSymbolicLink()) throw new Error(`OhMyGame runtime asset is not a regular file: ${absolute}`);
	const hash_ = createHash("sha256");
	let bytes = 0;
	for await (const chunk of createReadStream(absolute)) {
		bytes += chunk.length;
		hash_.update(chunk);
	}
	const after = await lstat(absolute);
	if (!after.isFile() || after.isSymbolicLink() || bytes !== before.size || after.size !== before.size
		|| after.mtimeMs !== before.mtimeMs || after.ino !== before.ino) {
		throw new Error(`OhMyGame runtime asset changed while hashing: ${absolute}`);
	}
	return { contentHash: `sha256:${hash_.digest("hex")}`, bytes };
}

async function assetList(root, path = "", progress = { files: 0 }) {
	const result = [];
	for (const name of (await readdir(join(root, path))).sort()) {
		const local = path ? `${path}/${name}` : name,
			absolute = pathIn(root, local),
			details = await lstat(absolute);
		if (details.isSymbolicLink()) throw new Error(`OhMyGame staged runtime retained a link: ${local}`);
		if (details.isDirectory()) result.push(...(await assetList(root, local, progress)));
		else if (details.isFile()) {
			result.push({ path: local, ...await hashOhMyGameAssetFile(absolute) });
			if (++progress.files % 10_000 === 0) console.info(`[ohmygame] verified ${progress.files} staged assets`);
		}
		else throw new Error(`Unsupported OhMyGame staged runtime file: ${local}`);
	}
	return result;
}

/** Every adapted daemon file must be read and written by staging. */
export const OHMYGAME_DAEMON_SOURCE_FILES = Object.freeze({ app: "app.js", agent: "agent.js", checkpoints: "checkpoints.js", usageStats: "usage-stats.js", pluginSetup: "plugin-setup.js",
	pluginIndex: "plugin-index.js", pluginServices: "plugin-services.js", nativePlugins: "native-plugins.js",
	pluginUiServer: "plugin-ui-server.js", projectTypes: "project-types.js", pluginIcons: "plugin-icons.js",
	projects: "projects.js", projectPlugins: "project-plugins.js", assetMetadata: "asset-metadata.js",
	workspaceNotice: "workspace-notice.js", projectCovers: "project-covers.js",
	externalMcp: "external-mcp.js", assetLibrary: "asset-library.js", tools: "tools.js", pluginGameBridge: "plugin-game-bridge.js" });

/** Compose the reviewed overlays before writing the private staged copy. */
export function adaptOhMyGameRuntimeSources(sources) {
	const patched = patchOhMyGameConversationSources({
		...sources,
		managerImport: "../../../conversations/conversation-manager.mjs",
	});
	const background = adaptOhMyGameBackgroundSources({
		agent: adaptOhMyGameAdmissionAgent(patched.agent),
		app: adaptOhMyGameBundledPluginApp(adaptOhMyGameDesktopApp(adaptOhMyGameModelsApp(adaptOhMyGameLifecycleApp(adaptOhMyGameCapabilitiesApp(patched.app))))),
	});
	// Maintenance consumes the Host conversation references and completed-run
	// identities established above; hash only the fully composed output.
	const maintenance = adaptOhMyGameMaintenanceSources({ ...background, checkpoints: sources.checkpoints });
	const workspaceProjects = adaptOhMyGameWorkspaceProjects(sources.projects);
	const toolJobs = adaptOhMyGameToolJobs(adaptOhMyGameLazyApp(maintenance.app), sources.tools);
	return { ...patched, ...maintenance,
		...toolJobs,
		pluginGameBridge: adaptOhMyGamePluginGameBridge(sources.pluginGameBridge),
		pluginSetup: adaptOhMyGameLazyPluginSetup(patched.pluginSetup),
		pluginIndex: adaptOhMyGameBundledPluginIndex(sources.pluginIndex),
		pluginServices: adaptOhMyGameBundledPluginServices(sources.pluginServices),
		nativePlugins: adaptOhMyGameBundledNativePlugins(sources.nativePlugins),
		pluginUiServer: adaptOhMyGameBundledPluginUiServer(sources.pluginUiServer),
		projectTypes: adaptOhMyGameBundledProjectTypes(sources.projectTypes),
		pluginIcons: adaptOhMyGameBundledPluginIcons(sources.pluginIcons),
		projects: adaptOhMyGameLazyProjects(workspaceProjects),
		projectPlugins: adaptOhMyGameWorkspaceProjectPlugins(sources.projectPlugins),
		assetMetadata: adaptOhMyGameWorkspaceAssetMetadata(sources.assetMetadata),
		workspaceNotice: adaptOhMyGameWorkspaceNotice(sources.workspaceNotice),
		projectCovers: adaptOhMyGameWorkspaceCovers(sources.projectCovers),
		externalMcp: adaptOhMyGameLazyExternalMcp(sources.externalMcp),
		assetLibrary: adaptOhMyGameLazyAssetLibrary(sources.assetLibrary),
	};
}

/** The worker starts from verified bytes; bootstrap dependencies must be inline. */
export async function buildOhMyGameWorkerPreload(destination) {
	await buildEsbuild({
		entryPoints: [join(repository, "mode-packs/ohmygame/runtime/worker-integrity-preload.mjs")],
		outfile: destination, bundle: true, platform: "node", format: "esm", target: "node22", logLevel: "silent",
	});
}

/** Resolve the pinned build-time indexer once, independently of Node's
 * Windows package-scope path-length limit. No bundled code is written out. */
export async function loadOhMyGameBuildIndexer(entry) {
	const output = await buildEsbuild({ entryPoints: [entry], bundle: true, platform: "node", format: "esm", target: "node22", write: false, logLevel: "silent",
		banner: { js: `import { createRequire as __piCreateRequire } from "node:module"; const require = __piCreateRequire(${JSON.stringify(entry)});` },
	});
	if (output.outputFiles.length !== 1) throw new Error("OhMyGame bundled plugin indexer did not produce one executable module");
	const url = `data:text/javascript;base64,${Buffer.from(output.outputFiles[0].contents).toString("base64")}`;
	let indexPluginPackage;
	try { ({ indexPluginPackage } = await import(url)); }
	catch (cause) { throw new Error(`Bundled OhMyGame build indexer failed to load: ${cause instanceof Error ? cause.message : String(cause)}`); }
	if (typeof indexPluginPackage !== "function") throw new Error("Pinned OhMyGame plugin indexer is unavailable");
	return indexPluginPackage;
}

async function renameWithRetry(from, to) {
	for (let attempt = 0; ; attempt++) {
		try {
			await rename(from, to);
			return;
		} catch (error) {
			if (!["EPERM", "EACCES", "EBUSY"].includes(error?.code) || attempt >= 40) throw error;
			await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
		}
	}
}

export async function stageOhMyGameRuntime({
	buildUpstream = false,
	entrySource = join(repository, "mode-packs/ohmygame/entry.mjs"),
	runtimeContract = join(repository, "mode-packs/ohmygame/runtime-contract.json"),
	preparedSourceRoot,
	destinationRoot,
	validationRoot,
} = {}) {
	if (validationRoot && (!inside(join(repository, ".artifacts"), validationRoot) ||
		resolve(validationRoot) === join(repository, ".artifacts") ||
		await realpath(validationRoot) !== resolve(validationRoot) ||
		(await readdir(validationRoot)).length !== 0 || buildUpstream)) {
		throw new Error("OhMyGame validation requires a fresh private directory beneath .artifacts and an existing upstream build");
	}
	const pinDirectory = join(repository, "third_party/ohmygame-source"),
		pin = JSON.parse(await readFile(join(pinDirectory, "source.json"), "utf8"));
	const sourceOutputRoot = preparedSourceRoot
		? dirname(resolve(preparedSourceRoot))
		: join(web, "runtime/ohmygame-source");
	const sourceRoot = await prepareOhMyGameSource({
		archive: join(pinDirectory, pin.archive),
		archiveSha256: pin.sha256,
		sourceManifestSha256: pin.sourceManifestSha256,
		revision: pin.revision,
		outputRoot: sourceOutputRoot,
	});
	if (buildUpstream) await buildOhMyGameUpstream(sourceRoot);
	await prepareOhMyGameExampleProvenance(sourceRoot);
	const peerDependencies = await prepareOhMyGamePeerDependencies(validationRoot);
	// A Host-owned entry and its supported APIs must exist before a selectable runtime can be frozen.
	const contract = JSON.parse(await readFile(runtimeContract, "utf8"));
	if (
		contract.moduleId !== "ohmygame" ||
		!Array.isArray(contract.routes) ||
		!contract.routes.includes("gateway") || !contract.routes.includes("gateway/*") ||
		!Array.isArray(contract.hostCapabilities) ||
		!Array.isArray(contract.platformImports)
	)
		throw new Error("OhMyGame Host runtime contract is incomplete");
	const outputRoot = validationRoot
			? pathIn(validationRoot, "module-runtimes")
			: destinationRoot
				? resolve(destinationRoot)
				: join(web, "runtime/module-runtimes"),
		staging = join(outputRoot, `.ohmygame-stage-${randomUUID()}`),
		target = join(outputRoot, "ohmygame");
	const backup = join(outputRoot, `.ohmygame-backup-${randomUUID()}`);
	await mkdir(staging, { recursive: true });
	let backedUp = false,
		published = false;
	try {
		console.info("[ohmygame] staging pinned upstream source and private dependencies");
		const original = JSON.parse(await readFile(join(sourceRoot, ".pi-own-source-manifest.json"), "utf8"));
		for (const file of original.files) {
			if (
				!/^(?:src\/|scripts\/|packages\/|plugins\/|integrations\/|config\/|schemas\/|LICENSE$|README[^/]*$|package\.json$|bun\.lock$|bunfig\.toml$|tsconfig[^/]*\.json$|electron-builder\.yml$)/u.test(
					file.path,
				)
			)
				continue;
			const source = pathIn(sourceRoot, file.path),
				bytes = await readFile(source);
			if (bytes.length !== file.bytes || digest(bytes) !== file.sha256)
				throw new Error(`Pinned OhMyGame source changed before staging: ${file.path}`);
			const destination = pathIn(staging, `upstream/${file.path}`);
			await mkdir(dirname(destination), { recursive: true });
			await writeFile(destination, bytes, { flag: "wx" });
		}
		for (const path of ["dist", "node_modules", ".runtime/preinstalled-plugins", ".runtime/examples"])
			await copyOhMyGameTree(pathIn(sourceRoot, path), pathIn(staging, `upstream/${path}`), sourceRoot);
		const supplementalPackages = await copyOhMyGamePeerDependencies(peerDependencies.modules, join(staging, "upstream/node_modules"));
		// Workspace junctions are flattened as private node_modules package directories, including their compiled dist.
		for (const name of ["sdk", "server", "games"])
			await copyOhMyGameTree(
				join(sourceRoot, "packages", name, "dist"),
				join(staging, "upstream/packages", name, "dist"),
				sourceRoot,
			);
		const modeRoot = join(repository, "mode-packs/ohmygame");
		for (const path of OHMYGAME_RUNTIME_FILES)
			await copyOhMyGameTree(pathIn(modeRoot, path), pathIn(staging, path), modeRoot);
		await buildOhMyGameWorkerPreload(join(staging, "runtime/worker-integrity-preload.mjs"));
		await copyOhMyGameTree(entrySource, join(staging, "entry.mjs"), modeRoot);
		const daemonDirectory = join(staging, "upstream/dist/daemon");
		const sourceNames = OHMYGAME_DAEMON_SOURCE_FILES;
		const sourceEntries = await Promise.all(Object.entries(sourceNames).map(async ([key, name]) => [key, await readFile(join(daemonDirectory, name), "utf8")]));
		// The index is created from the staged plugin bytes using the unmodified,
		// pinned upstream indexer. It is included in the final package manifest.
		const indexPluginPackage = await loadOhMyGameBuildIndexer(join(daemonDirectory, "plugin-index.js"));
		const pluginIndex = await createBundledPluginIndex({ bundledDirectory: join(staging, "upstream/plugins"), indexPluginPackage });
		await writeFile(join(staging, "upstream/pi-own-bundled-plugins.json"), pluginIndex, { flag: "wx" });
		const adapted = adaptOhMyGameRuntimeSources(Object.fromEntries(sourceEntries));
		for (const [key, name] of Object.entries(sourceNames)) await writeFile(join(daemonDirectory, name), adapted[key]);
		const previewProxyPath = join(daemonDirectory, "preview-proxy.js");
		const electronPlaytestPath = join(staging, "upstream/dist/desktop/playtest-driver.js");
		const preview = adaptIsolatedPreviewSources({ previewProxy: await readFile(previewProxyPath, "utf8"), electronPlaytest: await readFile(electronPlaytestPath, "utf8") });
		await writeFile(previewProxyPath, preview.previewProxy);
		await writeFile(electronPlaytestPath, preview.electronPlaytest);
		const overlayHashes = Object.fromEntries(await Promise.all(OHMYGAME_OVERLAY_FILES.map(async (path) => [path, hash(await readFile(pathIn(modeRoot, path)))])));
		const runtimeSourceHashes = Object.fromEntries(await Promise.all([...OHMYGAME_RUNTIME_FILES, "entry.mjs"].map(async (path) => [path, hash(await readFile(pathIn(staging, path)))])));
		const receipt = {
			format: "pi-own-ohmygame-build/v1",
			revision: pin.revision,
			sourceArchiveSha256: pin.sha256,
			sourceManifestSha256: pin.sourceManifestSha256,
			lockHash: hash(await readFile(join(sourceRoot, "bun.lock"))),
			targetPlatform: { os: process.platform, arch: process.arch },
			upstreamBuiltThisInvocation: buildUpstream,
			buildCommand: "node scripts/stage-ohmygame-runtime.mjs --build-upstream",
			dependencyLayout: "internal workspace links dereferenced to package-owned files",
			peerDependencyLockHash: peerDependencies.lockHash,
			stagingInputHashes: Object.fromEntries(await Promise.all(OHMYGAME_STAGING_FILES.map(async (path) => [path, hash(await readFile(pathIn(repository, path)))]))),
			integrityImplementationHash: hash(await readFile(join(repository, "apps/pi-web/lib/portable-mode-file-integrity.mjs"))),
			supplementalPackages,
			overlayHashes,
			runtimeSourceHashes,
		};
		await writeFile(join(staging, "build-receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx" });
		console.info("[ohmygame] hashing staged runtime assets");
		const files = await assetList(staging);
		const bytes = files.reduce((sum, file) => sum + file.bytes, 0);
		if (files.length >= 100_000 || bytes > 2 * 1024 * 1024 * 1024)
			throw new Error(`OhMyGame runtime exceeds portable bundle limits (${files.length} files, ${bytes} bytes)`);
		const manifest = {
			format: "pi-own-portable-runtime/v1",
			moduleId: "ohmygame",
			entry: "entry.mjs",
			routes: contract.routes,
			extensionEntries: contract.extensionEntries ?? {},
			hostCapabilities: contract.hostCapabilities,
			platformImports: contract.platformImports,
			files,
		};
		await writeFile(join(staging, "runtime-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
		try {
			await renameWithRetry(target, backup);
			backedUp = true;
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
		await renameWithRetry(staging, target);
		published = true;
		console.info(`[ohmygame] staged ${files.length} runtime files (${bytes} bytes)`);
		return { output: target, files: files.length, bytes };
	} catch (error) {
		if (backedUp && !published) await renameWithRetry(backup, target);
		throw error;
	} finally {
		for (const path of [staging, ...(published ? [backup] : [])]) {
			if (!inside(outputRoot, path) || path === outputRoot)
				throw new Error(`Unsafe OhMyGame staging cleanup: ${path}`);
			await rm(path, { recursive: true, force: true });
		}
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	if (process.argv.includes("--prepare-examples-provenance")) {
		const pin = JSON.parse(await readFile(join(repository, "third_party/ohmygame-source/source.json"), "utf8"));
		console.info(
			await prepareOhMyGameExampleProvenance(join(web, "runtime/ohmygame-source", pin.revision), {
				allowDownload: true,
			}),
		);
	} else await stageOhMyGameRuntime({ buildUpstream: process.argv.includes("--build-upstream") });
}
