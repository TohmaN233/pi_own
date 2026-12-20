import { lstat, readdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validationTreeUsage } from "./validation-scratch.mjs";

const repository = fileURLToPath(new URL("..", import.meta.url));
const roots = process.argv.length > 2 ? process.argv.slice(2) : [repository];
const reports = [];

async function inspect(report, path, kind) {
	const stat = await lstat(path).catch(error => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
	if (!stat) return;
	if (await realpath(path) !== path || stat.isSymbolicLink()) {
		report.skippedLinks.push(path);
		return;
	}
	const size = stat.isDirectory() ? await validationTreeUsage(path) : { files: 1, bytes: stat.size };
	report.entries.push({ kind, path, ...size });
}

for (const input of roots) {
	const worktree = await realpath(resolve(input));
	await lstat(join(worktree, ".git"));
	const web = join(worktree, "apps/pi-web");
	const runtime = join(web, "runtime");
	const report = { worktree, entries: [], skippedLinks: [] };
	for (const [path, kind] of [
		[join(worktree, ".artifacts"), "mixed validation evidence and scratch"],
		[join(web, ".next/dev/cache"), "Next development cache"],
		[join(runtime, "ohmygame-source"), "OhMyGame source and development dependencies"],
		[join(runtime, "ohmygame-download-cache"), "OhMyGame download cache"],
		[join(runtime, "module-runtimes/ohmygame"), "staged OhMyGame runtime"],
		[join(runtime, "mode-packs"), "portable package archive"],
		[join(worktree, ".learning-harness-data/pi-agent/sessions"), "Pi conversations"],
		[join(worktree, ".learning-harness-data/pi-agent/state/workspace-history"), "workspace rollback history"],
		[join(worktree, ".learning-harness-data/pi-agent/pi-CAW"), "Workflow definitions and Run history"],
	]) await inspect(report, path, kind);

	const courseRoot = join(web, ".pi/course-builder");
	const courses = await readdir(courseRoot, { withFileTypes: true }).catch(error => {
		if (error.code === "ENOENT") return [];
		throw error;
	});
	for (const course of courses) {
		if (!course.isDirectory()) continue;
		const directory = join(courseRoot, course.name);
		for (const name of ["edge-mc-clean", "edge-mc-test"]) {
			await inspect(report, join(directory, name), "Edge validation profile inside course");
		}
	}
	report.entries.sort((a, b) => b.bytes - a.bytes);
	reports.push(report);
}
console.log(JSON.stringify(reports, null, 2));
