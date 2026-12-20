import { lstat, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

export async function validationTreeUsage(directory) {
	let bytes = 0;
	let files = 0;
	const pending = [directory];
	while (pending.length) {
		const current = pending.pop();
		for (const entry of await readdir(current, { withFileTypes: true })) {
			const path = join(current, entry.name);
			if (entry.isDirectory()) pending.push(path);
			else if (entry.isFile()) {
				bytes += (await lstat(path)).size;
				files++;
			}
		}
	}
	return { bytes, files };
}

/** Run a validation in a fresh, owned directory and keep failure evidence. */
export async function withValidationScratch(label, run, parent = resolve(".artifacts/validation-scratch")) {
	if (!/^[a-z0-9][a-z0-9-]*$/u.test(label)) throw new Error(`Invalid validation name: ${label}`);
	await mkdir(parent, { recursive: true });
	const root = await realpath(parent);
	if (root !== resolve(parent)) throw new Error(`Validation root must be a regular directory: ${parent}`);
	const directory = await mkdtemp(join(root, `${label}-`));
	console.info("[validation] scratch allocated", { label, directory });
	let result;
	try {
		result = await run(directory);
	} catch (error) {
		console.error("[validation] failed scratch retained", { label, directory });
		throw error;
	}
	try {
		if (dirname(directory) !== root || !basename(directory).startsWith(`${label}-`) ||
			!(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) {
			throw new Error(`Refusing to clean a replaced validation directory: ${directory}`);
		}
		const stats = await validationTreeUsage(directory);
		await rm(directory, { recursive: true });
		console.info("[validation] scratch released", { label, directory, ...stats });
	} catch (error) {
		console.error("[validation] scratch cleanup failed", { label, directory, error });
		throw error;
	}
	return result;
}
