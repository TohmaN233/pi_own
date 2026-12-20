import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withValidationScratch } from "./validation-scratch.mjs";

test("successful validations release their own scratch and failed validations retain evidence", async t => {
	const root = await mkdtemp(join(tmpdir(), "pi-validate-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const success = await withValidationScratch("passed", async directory => {
		await writeFile(join(directory, "cache"), Buffer.alloc(16));
		return directory;
	}, root);
	await assert.rejects(readdir(success), { code: "ENOENT" });
	const failure = new Error("fixture rejection");
	let failedDirectory;
	await assert.rejects(withValidationScratch("failed", async directory => {
		failedDirectory = directory;
		await writeFile(join(directory, "stderr"), "failed verification");
		throw failure;
	}, root), error => error === failure);
	assert.equal(await readFile(join(failedDirectory, "stderr"), "utf8"), "failed verification");
});
