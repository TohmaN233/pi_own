import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { OHMYGAME_OVERLAY_FILES, OHMYGAME_RUNTIME_FILES } from "../mode-packs/ohmygame/build-inputs.mjs";
import { OHMYGAME_DAEMON_SOURCE_FILES, adaptOhMyGameRuntimeSources, buildOhMyGameWorkerPreload, loadOhMyGameBuildIndexer, copyOhMyGamePeerDependencies, copyOhMyGameTree, hashOhMyGameAssetFile } from "./stage-ohmygame-runtime.mjs";

async function fixture(t) {
	const root = await mkdtemp(join(tmpdir(), "ohmygame-stage-"));
	t.after(() => {
		if (!resolve(root).startsWith(`${resolve(tmpdir())}${sep}`)) throw new Error("Unsafe staging test cleanup");
		return rm(root, { recursive: true, force: true });
	});
	const source = join(root, "source"),
		destination = join(root, "output");
	await mkdir(source);
	return { root, source, destination };
}

test("OhMyGame workspace junctions become private ordinary files", async (t) => {
	const { source, destination } = await fixture(t);
	const workspace = join(source, "packages/sdk"),
		modules = join(source, "node_modules/@ohmygame");
	await mkdir(workspace, { recursive: true });
	await mkdir(modules, { recursive: true });
	await writeFile(join(workspace, "index.js"), "export const fixture = true;\n");
	await symlink(workspace, join(modules, "sdk"), process.platform === "win32" ? "junction" : "dir");
	await copyOhMyGameTree(join(source, "node_modules"), destination, source);
	assert.equal((await lstat(join(destination, "@ohmygame/sdk"))).isSymbolicLink(), false);
	assert.equal(await readFile(join(destination, "@ohmygame/sdk/index.js"), "utf8"), "export const fixture = true;\n");
});

test("large runtime assets receive their exact streamed hash and length", async (t) => {
	const { source } = await fixture(t);
	const content = Buffer.alloc(2 * 1024 * 1024 + 7, 0x5a);
	const file = join(source, "binary");
	await writeFile(file, content);
	assert.deepEqual(await hashOhMyGameAssetFile(file), {
		contentHash: `sha256:${createHash("sha256").update(content).digest("hex")}`,
		bytes: content.length,
	});
});

test("worker integrity bootstrap bundles its verifier and has no external project imports", async (t) => {
	const { destination } = await fixture(t);
	await mkdir(destination);
	const file = join(destination, "worker-preload.mjs");
	await buildOhMyGameWorkerPreload(file);
	const source = await readFile(file, "utf8");
	assert.match(source, /integrity\.lookup/u);
	assert.doesNotMatch(source, /portable-mode-file-integrity\.mjs["']/u);
	execFileSync(process.execPath, ["--check", file], { stdio: "pipe", windowsHide: true });
});

test("build-time bundled indexer matches the pinned upstream indexer", async (t) => {
	const sourceRoot = process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT;
	if (!sourceRoot) return t.skip("Set PI_OWN_OHMYGAME_TEST_SOURCE_ROOT to the isolated pinned build");
	const entry = join(sourceRoot, "dist/daemon/plugin-index.js");
	const bundled = await loadOhMyGameBuildIndexer(entry);
	const original = await import(pathToFileURL(entry).href);
	const plugin = join(sourceRoot, "plugins/game-studio");
	assert.deepEqual(await bundled(plugin), await original.indexPluginPackage(plugin));
});

test("all Host overlays compose on the pinned compiled daemon and remain valid JavaScript", async (t) => {
	const sourceRoot = process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT;
	if (!sourceRoot) return t.skip("Set PI_OWN_OHMYGAME_TEST_SOURCE_ROOT to the isolated pinned build");
	const { destination } = await fixture(t);
	await mkdir(destination);
	const names = OHMYGAME_DAEMON_SOURCE_FILES;
	const originals = Object.fromEntries(await Promise.all(Object.entries(names).map(async ([key, name]) => [key, await readFile(join(sourceRoot, "dist/daemon", name), "utf8")])));
	const result = adaptOhMyGameRuntimeSources(originals);
	assert.match(result.app, /__PI_OWN_OHMYGAME_LIFECYCLE__/u);
	assert.match(result.app, /__PI_OWN_OHMYGAME_MODELS__/u);
	assert.match(result.app, /await pluginServicesReady/u);
	assert.match(result.app, /HostScheduledMessages/u);
	assert.match(result.pluginServices, /__PI_OWN_OHMYGAME_BUNDLED__\.entries/u);
	assert.match(result.projects, /workspace-safe-read\.mjs/u);
	assert.match(result.app, /createOwnedPlaytestDriver/u);
	assert.match(result.app, /turnNotice: \(\) => readWorkspaceNotice\(project\)/u);
	assert.doesNotMatch(result.app, /conversations\.referencedSnapshots\(project\)/u);
	assert.match(result.app, /__PI_OWN_OHMYGAME_MAINTENANCE__\.run\(project, sourceRun/u);
	assert.match(result.app, /__PI_OWN_OHMYGAME_MAINTENANCE__\.references\(claim\)/u);
	assert.match(result.app, /maintenanceClaim: claim/u);
	assert.match(result.app, /onRunCompleted: \(project, sourceRun\) =>/u);
	assert.match(result.app, /void pruneCheckpoints\(project, sourceRun\)/u);
	assert.match(result.agent, /onRunCompleted\?\.\(project, \{ conversationId: active\.conversationId, turnId: active\.turnId \}\)/u);
	assert.match(result.checkpoints, /maintenance\.deleteObject\(options\.maintenanceClaim/u);
	assert.match(result.checkpoints, /maintenance\.writeMarker\(options\.maintenanceClaim/u);
	// Execute the actual staged prune method in a tiny harness. Missing Host
	// authority must reject before even resolving the checkpoint directory.
	const start = result.checkpoints.indexOf("    prune(project, referenced, options = {}) {");
	const end = result.checkpoints.indexOf("    /** Adds an object to `kept`", start);
	assert.ok(start >= 0 && end > start);
	const prune = result.checkpoints.slice(start, end);
	for (const [authority, options] of [[undefined, {}], [undefined, { maintenanceClaim: {} }], [{ deleteObject() {}, writeMarker() {} }, {}], [{ deleteObject() {} }, { maintenanceClaim: {} }], [{ writeMarker() {} }, { maintenanceClaim: {} }]]) {
		const store = runInNewContext(`new (class {
			#prunes = new Map(); #keep() {} #serialize() {} #unfinished() {}
			${prune}
		})()`, { __PI_OWN_OHMYGAME_MAINTENANCE__: authority,
			checkpointDirectory() { assert.fail("Unauthorised pruning touched checkpoint storage"); } });
		assert.throws(() => store.prune({}, () => assert.fail("Unauthorised pruning scanned references"), options), /requires its exact Host project maintenance claim/u);
	}
	const appStart = result.app.indexOf("    const pruneCheckpoints = async (project, sourceRun) => {");
	const appEnd = result.app.indexOf("    /** Each project's plugin game runtime", appStart);
	assert.ok(appStart >= 0 && appEnd > appStart);
	for (const authority of [undefined, {}, { async run() { throw new Error("Host denied maintenance"); } }]) {
		const warnings = [];
		let pruneCalls = 0;
		const pruneCheckpoints = runInNewContext(`(() => { ${result.app.slice(appStart, appEnd)} return pruneCheckpoints; })()`, {
			__PI_OWN_OHMYGAME_MAINTENANCE__: authority,
			projects: { get: () => ({}) }, agents: { isProjectBusy: () => false }, projectWrites: { isMutating: () => false },
			checkpoints: { prune() { pruneCalls++; } },
			app: { log: { warn: (...args) => warnings.push(args) } },
		});
		await pruneCheckpoints({ id: "synthetic-project" }, { conversationId: "conversation", turnId: "turn" });
		assert.equal(pruneCalls, 0);
		assert.equal(warnings.length, 1);
		assert.equal(warnings[0][0].projectId, "synthetic-project");
		assert.ok(warnings[0][0].err);
		assert.equal(warnings[0][1], "Could not prune checkpoints");
	}
	assert.match(result.pluginSetup, /importHostConversations/u);
	for (const [key, name] of Object.entries(names)) {
		const file = join(destination, name.replace(/\.js$/u, ".mjs"));
		await writeFile(file, result[key]);
		execFileSync(process.execPath, ["--check", file], { stdio: "pipe", windowsHide: true });
	}
	assert.throws(() => adaptOhMyGameRuntimeSources({ ...originals, app: originals.app.replace("agents = new AgentManager(events, {", "changed") }), /lifecycle overlay/u);
	assert.throws(() => adaptOhMyGameRuntimeSources({ ...originals, checkpoints: undefined }), /maintenance overlay.*missing inputs/u);
	assert.throws(() => adaptOhMyGameRuntimeSources({ ...originals, checkpoints: originals.checkpoints.replace("await removeObject(gitdir, object.oid);", "changed") }), /maintenance dependency changed/u);
});

test("checkpoint maintenance overlay and its runtime authority are build receipt inputs", () => {
	assert.ok(OHMYGAME_OVERLAY_FILES.includes("runtime/build-maintenance-overlay.mjs"));
	assert.ok(OHMYGAME_RUNTIME_FILES.includes("runtime/project-maintenance.mjs"));
});

test("OhMyGame rejects dependency junctions to ambient directories", async (t) => {
	const { root, source, destination } = await fixture(t),
		ambient = join(root, "ambient");
	await mkdir(ambient);
	await writeFile(join(ambient, "index.js"), "ambient");
	await symlink(ambient, join(source, "dependency"), process.platform === "win32" ? "junction" : "dir");
	await assert.rejects(copyOhMyGameTree(source, destination, source), /escapes pinned source/u);
});

test("the pinned supplemental peers never replace upstream packages", async (t) => {
	const { source, destination } = await fixture(t);
	await mkdir(join(source, "@scope", "extra"), { recursive: true });
	await mkdir(join(source, "existing"));
	await mkdir(join(destination, "existing"), { recursive: true });
	await writeFile(join(source, "@scope", "extra", "package.json"), JSON.stringify({ name: "@scope/extra", version: "1.0.0" }));
	await writeFile(join(source, "existing", "package.json"), JSON.stringify({ name: "existing", version: "2.0.0" }));
	await writeFile(join(destination, "existing", "package.json"), JSON.stringify({ name: "existing", version: "1.0.0" }));
	assert.equal(await copyOhMyGamePeerDependencies(source, destination), 1);
	assert.equal(JSON.parse(await readFile(join(destination, "existing", "package.json"))).version, "1.0.0");
	assert.equal(JSON.parse(await readFile(join(destination, "@scope", "extra", "package.json"))).version, "1.0.0");
});

test("OhMyGame rejects recursive junctions and credential files", async (t) => {
	const { source, destination } = await fixture(t);
	await symlink(source, join(source, "cycle"), process.platform === "win32" ? "junction" : "dir");
	await assert.rejects(copyOhMyGameTree(source, destination, source), /Cyclic/u);
	await rm(join(source, "cycle"));
	await writeFile(join(source, ".env"), "TOKEN=private\n");
	await assert.rejects(copyOhMyGameTree(source, join(destination, "secret"), source), /Private data/u);
});
