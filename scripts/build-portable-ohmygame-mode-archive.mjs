import { mkdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { inspectOhMyGameSourceBuildCache, retireOhMyGameSourceBuildCache } from "./ohmygame-source-build-cache.mjs";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Package already verified build outputs. This command performs no builds, installation or catalog registration. */
export async function buildPortableOhMyGameModeArchive({
	frontendRoot = resolve(repository, "apps/pi-web/runtime/module-frontends/ohmygame"),
	runtimeRoot = resolve(repository, "apps/pi-web/runtime/module-runtimes/ohmygame"),
	sourcePinDirectory = resolve(repository, "third_party/ohmygame-source"),
	preparedSourceRoot,
	output = resolve(repository, "apps/pi-web/runtime/mode-packs/ohmygame.mode-pack.tar"),
	retireBuildCache = false,
} = {}) {
	const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
	const { buildOhMyGamePackage } = await jiti.import(resolve(repository, "apps/pi-web/lib/ohmygame-pack-source.ts"));
	const { writePortableModeBundle } = await jiti.import(
		resolve(repository, "apps/pi-web/lib/portable-mode-bundle.ts"),
	);
	const { archive, sources } = buildOhMyGamePackage({
		frontendRoot,
		runtimeRoot,
		sourcePinDirectory,
		preparedSourceRoot,
	});
	let cache;
	if (retireBuildCache) {
		if (preparedSourceRoot || sourcePinDirectory !== resolve(repository, "third_party/ohmygame-source") ||
			runtimeRoot !== resolve(repository, "apps/pi-web/runtime/module-runtimes/ohmygame") ||
			frontendRoot !== resolve(repository, "apps/pi-web/runtime/module-frontends/ohmygame")) {
			throw new Error("Build cache retirement requires the checkout's default pinned source");
		}
		const { revision } = JSON.parse(await readFile(resolve(sourcePinDirectory, "source.json"), "utf8"));
		if (!/^[a-f0-9]{40}$/u.test(revision)) throw new Error("Invalid OhMyGame source pin");
		const sourceRoot = resolve(repository, "apps/pi-web/runtime/ohmygame-source", revision);
		await mkdir(dirname(output), { recursive: true });
		const physicalOutput = resolve(await realpath(dirname(output)), basename(output));
		for (const product of [physicalOutput, await realpath(runtimeRoot), await realpath(frontendRoot)]) {
			const local = relative(sourceRoot, product);
			if (!local || (!isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`))) {
				throw new Error(`Published product must be outside the prepared source before retiring its build cache: ${product}`);
			}
		}
		cache = { sourceRoot, candidates: await inspectOhMyGameSourceBuildCache(sourceRoot) };
	}
	await mkdir(dirname(output), { recursive: true });
	const temporary = `${output}.${process.pid}.${Date.now()}.tmp`;
	try {
		await writePortableModeBundle(archive, sources, temporary);
		await rename(temporary, output);
	} finally {
		await rm(temporary, { force: true });
	}
	if (cache) await retireOhMyGameSourceBuildCache(cache.sourceRoot, cache.candidates);
	return {
		output,
		packageContentHash: archive.packageContentHash,
		files: archive.files.length,
		bytes: archive.files.reduce((sum, file) => sum + file.bytes, 0),
	};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	const outputs = args.filter(arg => arg !== "--retire-build-cache");
	if (outputs.length > 1 || outputs.some(arg => arg.startsWith("--"))) {
		throw new Error("Usage: build-portable-ohmygame-mode-archive.mjs [output] [--retire-build-cache]");
	}
	const result = await buildPortableOhMyGameModeArchive({
		...(outputs[0] ? { output: resolve(outputs[0]) } : {}),
		retireBuildCache: args.includes("--retire-build-cache"),
	});
	console.info(JSON.stringify(result));
}
