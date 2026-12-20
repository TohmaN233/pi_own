import { lstat, readFile, realpath, rm } from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";

const GENERATED = ["node_modules", "dist", ".runtime/preinstalled-plugins", ".runtime/examples"];

/** Only generated directories outside the verified upstream manifest are
 * eligible, and only once the independent mode archive has been written. */
export async function inspectOhMyGameSourceBuildCache(sourceRoot) {
	const resolved = resolve(sourceRoot);
	if (await realpath(resolved) !== resolved || !/^[a-f0-9]{40}$/u.test(basename(resolved)))
		throw new Error(`Invalid prepared OhMyGame source root: ${sourceRoot}`);
	const manifest = JSON.parse(await readFile(join(resolved, ".pi-own-source-manifest.json"), "utf8"));
	if (manifest.revision !== basename(resolved) || !Array.isArray(manifest.files)) {
		throw new Error("OhMyGame source build cache requires the pinned source manifest");
	}
	const candidates = [];
	for (const name of GENERATED) {
		const path = join(resolved, name);
		const stat = await lstat(path, { bigint: true }).catch(error => {
			if (error.code === "ENOENT") return undefined;
			throw error;
		});
		if (!stat) continue;
		if (!stat.isDirectory() || manifest.files.some(file => file.path === name || file.path.startsWith(`${name}/`))) {
			throw new Error(`OhMyGame build cache overlaps pinned source or is linked: ${name}`);
		}
		if (await realpath(path) !== path) throw new Error(`Invalid build cache directory: ${path}`);
		candidates.push({ path, dev: stat.dev, ino: stat.ino });
	}
	return candidates;
}

export async function retireOhMyGameSourceBuildCache(sourceRoot, candidates) {
	const resolved = resolve(sourceRoot);
	for (const candidate of candidates) {
		if (!GENERATED.includes(relative(resolved, candidate.path).split(sep).join("/"))) {
			throw new Error(`Unsafe OhMyGame build cache target: ${candidate.path}`);
		}
		const stat = await lstat(candidate.path, { bigint: true });
		if (!stat.isDirectory() || stat.dev !== candidate.dev || stat.ino !== candidate.ino ||
			await realpath(candidate.path) !== candidate.path) {
			throw new Error(`OhMyGame build cache was replaced: ${candidate.path}`);
		}
		await rm(candidate.path, { recursive: true });
		console.info("[ohmygame] retired prepared source build cache", { path: candidate.path });
	}
}
