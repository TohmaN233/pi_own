import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createServer } from "node:http";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { launchElectronPlaytestHelper } from "../../../mode-packs/ohmygame/desktop/electron-helper-client.mjs";
import { electronExecutablePath } from "../../../mode-packs/ohmygame/desktop-bridge/playtest-ipc.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createOhMyGameDesktopController, defaultOhMyGameDesktopShellActions } = await jiti.import("./ohmygame-desktop-routes.ts");
const { getAdditionalAllowedRoots, normalizeSlashes } = await jiti.import("./allowed-roots.ts");

function makeTempRoot(t) {
	const root = mkdtempSync(join(tmpdir(), "pi-ohmygame-desktop-"));
	t.after(() => {
		rmSync(root, { recursive: true, force: true });
	});
	return realpathSync(root);
}

test("OhMyGame's default opener preserves the path through Windows PowerShell 5.1", { skip: process.platform !== "win32" }, async (t) => {
	const root = makeTempRoot(t);
	const folder = join(root, "游戏 [测试] & assets");
	const file = join(folder, "打开 [测试].exe");
	const system32 = join(process.env.SystemRoot, "System32");
	mkdirSync(folder);
	copyFileSync(join(system32, "whoami.exe"), file);
	const nativeExecFile = childProcess.execFile;
	const launcher = t.mock.method(childProcess, "execFile", (command, args, options, callback) => {
		assert.equal(command, "powershell.exe");
		assert.equal(options.env.PI_OHMYGAME_OPEN_TARGET, file);
		// Launch a benign fixture through the production command with no visible window.
		const stockPowerShell = join(system32, "WindowsPowerShell", "v1.0", command);
		return nativeExecFile(stockPowerShell, [...args.slice(0, -1), `${args.at(-1)} -WindowStyle Hidden -Wait`], options, callback);
	});
	syncBuiltinESMExports();
	try {
		await defaultOhMyGameDesktopShellActions.openProjectFile(file, "default");
	} finally {
		launcher.mock.restore();
		syncBuiltinESMExports();
	}
	assert.equal(launcher.mock.callCount(), 1);
});

test("OhMyGame desktop routes enforce directory grants, Recycle Bin safety, shell containment, thumbnails and PKCE OAuth", async (t) => {
	const root = makeTempRoot(t);
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const agentDir = join(root, "pi-agent");
	const dataDirectory = join(agentDir, "ohmygame", "runtime-data");
	const sourceRoot = join(root, "immutable-source");
	const ownerCwd = join(root, "owner-cwd");
	const workspaceRoot = join(root, "projects", "hero-quest");
	const projectFolderName = "游戏 [测试] & assets";
	const projectFolder = join(workspaceRoot, projectFolderName);
	const pluginDir = join(dataDirectory, "plugin-store", "packages", "custom-plugin");
	const bundledSkillDir = join(sourceRoot, "plugins", "godot");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(dataDirectory, { recursive: true });
	mkdirSync(bundledSkillDir, { recursive: true });
	mkdirSync(ownerCwd, { recursive: true });
	mkdirSync(workspaceRoot, { recursive: true });
	mkdirSync(projectFolder);
	mkdirSync(pluginDir, { recursive: true });
	writeFileSync(join(workspaceRoot, "index.html"), "<!doctype html><title>Hero</title>");
	writeFileSync(join(bundledSkillDir, "SKILL.md"), "# Godot skill\n");

	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	});

	const shellCalls = [];
	let failTrash = false;
	const watchState = { visible: false, activeSessions: 1 };
	let removeMovedTo = undefined;

	const helper = {
		watchStateForOwner: () => ({ ...watchState }),
		setWatchVisibleForOwner: async (_sid, visible) => {
			watchState.visible = visible;
			return { ...watchState };
		},
		capturePreview: async () => ({ pngBase64: Buffer.from("\x89PNG\r\n\x1a\nfixture", "binary").toString("base64") }),
		captureNodeThumbnail: async (_sid, _pid, payload) => ({
			captured: true,
			seenUrl: payload.thumbnailPageUrl,
			hasSnapshot: Boolean(payload.snapshot),
		}),
		startUserRecording: async (_sid, projectId) => ({ projectId, status: "recording", maxSeconds: 60 }),
		stopUserRecording: async (_sid, projectId) => ({
			projectId,
			status: "idle",
			saved: { assetId: "asset_rec_1", name: "Hero.mp4", duration: 2.5, bytes: 4096 },
		}),
		userRecordingState: (_sid, projectId) => ({ projectId, status: "idle" }),
	};

	const controller = createOhMyGameDesktopController();
	let grantedWorkspace = workspaceRoot;
	const callRoute = (path, init = {}) =>
		controller.handle(new Request(`http://127.0.0.1${path}`, init), path, {
			sessionId: "session-1",
			ownerCwd,
			dataDirectory,
			sourceRoot,
			assertCurrent() {},
			isolatedFrontendOrigin: () => "http://127.0.0.2:54321",
			desktopHelper: () => helper,
			authorizeProject: async (projectId) => {
				if (projectId !== "proj_1") throw new Error("Unauthorized project");
				return { workspacePath: grantedWorkspace };
			},
			daemonJson: async (targetPath) => {
				if (targetPath.startsWith("/projects/proj_1/files/location")) {
					throw new Error("Native file actions must not ask the game Worker for a location");
				}
				if (targetPath === "/plugins/acme%2Fcustom/directory") {
					return { status: 200, body: { path: pluginDir } };
				}
				if (targetPath.startsWith("/plugins/whitetower%2Fgodot/skill-file")) {
					return { status: 200, body: { path: join(bundledSkillDir, "SKILL.md") } };
				}
				return { status: 404, body: {} };
			},
			removeProjectKeepFiles: async () => ({
				status: 200,
				body: JSON.stringify(removeMovedTo ? { movedTo: removeMovedTo } : {}),
			}),
			shellActions: {
				openProjectFile: async (filePath, mode) => { shellCalls.push(["openProjectFile", filePath, mode]); },
				openDirectory: async (dirPath) => { shellCalls.push(["openDirectory", dirPath]); },
				revealItem: async (filePath) => { shellCalls.push(["revealItem", filePath]); },
				openExternalUrl: async (url) => { shellCalls.push(["openExternalUrl", url]); },
				moveToTrash: async (targetPath) => {
					if (failTrash) throw new Error("Recycle Bin unavailable");
					shellCalls.push(["moveToTrash", targetPath]);
					rmSync(targetPath, { recursive: true, force: true });
				},
			},
		});

	// 1. Directory picker + mkdir + Host allowFileRoot grant + protected directory rejection
	const createdRes = await callRoute("/__pi-own/desktop/directories/mkdir", {
		method: "POST",
		body: JSON.stringify({ parent: ownerCwd, name: "new-game-folder" }),
	});
	assert.equal(createdRes.status, 201);
	const createdFolder = (await createdRes.json()).path;
	assert.equal(existsSync(createdFolder), true);

	const selectProtected = await callRoute("/__pi-own/desktop/directories/select", {
		method: "POST",
		body: JSON.stringify({ path: agentDir, kind: "project" }),
	});
	assert.equal(selectProtected.status, 403);

	const selectSource = await callRoute("/__pi-own/desktop/directories/select", {
		method: "POST",
		body: JSON.stringify({ path: sourceRoot, kind: "project" }),
	});
	assert.equal(selectSource.status, 403);

	const selectOk = await callRoute("/__pi-own/desktop/directories/select", {
		method: "POST",
		body: JSON.stringify({ path: createdFolder, kind: "project" }),
	});
	assert.equal(selectOk.status, 200);
	assert.equal(getAdditionalAllowedRoots().has(normalizeSlashes(createdFolder)), true);

	// 2. Shell containment checks
	symlinkSync(ownerCwd, join(workspaceRoot, "escape"), process.platform === "win32" ? "junction" : "dir");
	const escapedFile = await callRoute("/__pi-own/desktop/open-project-file", {
		method: "POST",
		body: JSON.stringify({ projectId: "proj_1", path: "escape", mode: "vscode" }),
	});
	assert.equal(escapedFile.status, 403);
	const redirectedWorkspace = join(root, "redirected-workspace");
	symlinkSync(workspaceRoot, redirectedWorkspace, process.platform === "win32" ? "junction" : "dir");
	grantedWorkspace = redirectedWorkspace;
	const redirectedFile = await callRoute("/__pi-own/desktop/open-project-file", {
		method: "POST",
		body: JSON.stringify({ projectId: "proj_1", path: "index.html", mode: "reveal" }),
	});
	assert.equal(redirectedFile.status, 403);
	grantedWorkspace = workspaceRoot;
	for (const path of ["../outside.txt", "C:outside.txt"]) {
		const invalidFile = await callRoute("/__pi-own/desktop/open-project-file", {
			method: "POST",
			body: JSON.stringify({ projectId: "proj_1", path, mode: "reveal" }),
		});
		assert.equal(invalidFile.status, 400);
	}

	const validFile = await callRoute("/__pi-own/desktop/open-project-file", {
		method: "POST",
		body: JSON.stringify({ projectId: "proj_1", path: "index.html", mode: "reveal" }),
	});
	assert.equal(validFile.status, 204);
	assert.deepEqual(shellCalls.at(-1), ["openProjectFile", realpathSync(join(workspaceRoot, "index.html")), "reveal"]);

	const validFolder = await callRoute("/__pi-own/desktop/open-project-file", {
		method: "POST",
		body: JSON.stringify({ projectId: "proj_1", path: projectFolderName }),
	});
	assert.equal(validFolder.status, 204);
	assert.deepEqual(shellCalls.at(-1), ["openDirectory", realpathSync(projectFolder)]);

	const validPlugin = await callRoute("/__pi-own/desktop/browse-plugin", {
		method: "POST",
		body: JSON.stringify({ pluginId: "acme/custom" }),
	});
	assert.equal(validPlugin.status, 204);

	const validSkill = await callRoute("/__pi-own/desktop/reveal-skill", {
		method: "POST",
		body: JSON.stringify({ pluginId: "whitetower/godot", skillId: "godot-export" }),
	});
	assert.equal(validSkill.status, 204);

	// 3. removeProject (?keep=1 + Recycle Bin + error preservation when Trash fails)
	const stagedTrashA = join(dataDirectory, "removed-projects", "batch-a", "hero-quest");
	mkdirSync(stagedTrashA, { recursive: true });
	removeMovedTo = stagedTrashA;
	failTrash = true;
	const failedTrashRes = await callRoute("/__pi-own/desktop/remove-project", {
		method: "POST",
		body: JSON.stringify({ projectId: "proj_1" }),
	});
	assert.equal(failedTrashRes.status, 500);
	const failedTrashBody = await failedTrashRes.json();
	assert.match(failedTrashBody.error, /could not be moved to the Trash/u);
	assert.equal(existsSync(stagedTrashA), true);

	failTrash = false;
	const okTrashRes = await callRoute("/__pi-own/desktop/remove-project", {
		method: "POST",
		body: JSON.stringify({ projectId: "proj_1" }),
	});
	assert.equal(okTrashRes.status, 204);
	assert.equal(existsSync(stagedTrashA), false);

	// 4. Watch window, preview screenshot, Story node thumbnails, and user recording
	const visRes = await callRoute("/__pi-own/desktop/agent-playtests", {
		method: "PUT",
		body: JSON.stringify({ visible: true }),
	});
	assert.deepEqual(await visRes.json(), { visible: true, activeSessions: 1 });

	const capRes = await callRoute("/__pi-own/desktop/capture-preview", {
		method: "POST",
		body: JSON.stringify({ projectId: "proj_1", width: 640, height: 360 }),
	});
	assert.equal(capRes.status, 200);
	assert.equal(capRes.headers.get("content-type"), "image/png");
	const pngBytes = Buffer.from(await capRes.arrayBuffer());
	assert.equal(pngBytes.subarray(0, 8).toString("binary"), "\x89PNG\r\n\x1a\n");

	await callRoute("/__pi-own/desktop/node-thumbnails/prepare", {
		method: "POST",
		body: JSON.stringify({ projectId: "proj_1", batchId: "batch_1", snapshot: { nodes: [] } }),
	});
	const badOriginThumb = await callRoute("/__pi-own/desktop/node-thumbnails/capture", {
		method: "POST",
		body: JSON.stringify({
			projectId: "proj_1",
			nodeId: "node_1",
			batchId: "batch_1",
			viewport: { width: 640, height: 360 },
			thumbnailPageUrl: "http://127.0.0.1:9999/index.html#/thumbnail/proj_1/node_1",
		}),
	});
	assert.equal(badOriginThumb.status, 403);

	const goodThumb = await callRoute("/__pi-own/desktop/node-thumbnails/capture", {
		method: "POST",
		body: JSON.stringify({
			projectId: "proj_1",
			nodeId: "node_1",
			batchId: "batch_1",
			viewport: { width: 640, height: 360 },
			thumbnailPageUrl: "http://127.0.0.2:54321/index.html?context=abc#/thumbnail/proj_1/node_1",
		}),
	});
	assert.equal(goodThumb.status, 200);
	assert.deepEqual(await goodThumb.json(), { captured: true });

	const recStop = await callRoute("/__pi-own/desktop/recording/stop", {
		method: "POST",
		body: JSON.stringify({ projectId: "proj_1" }),
	});
	assert.equal((await recStop.json()).saved.assetId, "asset_rec_1");

	// 5. Loopback PKCE OAuth flow
	const cbRes = await callRoute("/__pi-own/desktop/oauth/callback-url", { method: "POST" });
	const { url: callbackUrl } = await cbRes.json();
	assert.match(callbackUrl, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback\//u);

	const hit = await fetch(`${callbackUrl}?code=pkce_code_123&state=xyz`);
	assert.equal(hit.status, 200);

	const stateRes = await callRoute("/__pi-own/desktop/state");
	assert.equal((await stateRes.json()).oauthCallbackReady, true);

	const takenRes = await callRoute("/__pi-own/desktop/oauth/take-callback", { method: "POST" });
	assert.equal((await takenRes.json()).callbackUrl, `${callbackUrl}?code=pkce_code_123&state=xyz`);

	await controller.releaseOwner("session-1");
});

test(
	"Real pinned Electron helper captures PNG preview screenshots and records user gameplay video",
	{ skip: process.platform !== "win32" || process.arch !== "x64" },
	async (t) => {
		const runtimeUpstream = resolve(new URL("../runtime/module-runtimes/ohmygame/upstream", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/u, "$1"));
		const frontendRoot = resolve(new URL("../runtime/module-frontends/ohmygame", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/u, "$1"));
		if (!existsSync(electronExecutablePath(runtimeUpstream)) || !existsSync(join(frontendRoot, "game-recorder.html"))) {
			t.skip("Staged OhMyGame Electron runtime or frontend is not present");
			return;
		}
		const tempRoot = makeTempRoot(t);
		const shortUpstream = join(tempRoot, "u");
		symlinkSync(runtimeUpstream, shortUpstream, "junction");
		const gameHtml = `<!doctype html>
<html><body style="margin:0;background:#1d4ed8;overflow:hidden;">
<canvas id="c" width="640" height="360"></canvas>
<script>
const ctx = document.getElementById("c").getContext("2d");
let frame = 0;
function draw() {
  frame++;
  ctx.fillStyle = frame % 2 === 0 ? "#1d4ed8" : "#10b981";
  ctx.fillRect(0, 0, 640, 360);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect((frame * 8) % 580, 120, 60, 60);
  requestAnimationFrame(draw);
}
draw();
</script>
</body></html>`;
		const server = createServer((_req, res) => {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			res.end(gameHtml);
		});
		await new Promise((resolvePromise, rejectPromise) => {
			server.once("error", rejectPromise);
			server.listen(0, "127.0.0.3", resolvePromise);
		});
		t.after(() => new Promise((resolvePromise) => {
			server.closeAllConnections?.();
			server.close(() => resolvePromise());
		}));
		const port = server.address().port;
		const previewUrl = `http://127.0.0.3:${port}/`;

		let recordedFiles = [];
		let helper;
		try {
			helper = await launchElectronPlaytestHelper({
				executable: electronExecutablePath(shortUpstream),
				sourceRoot: shortUpstream,
				frontendRoot,
				temporaryRoot: join(tempRoot, "tmp"),
				environment: process.env,
				onWatchState() {},
				onFailure() {},
				async onRecording(file) {
					recordedFiles.push(file);
					return { assetId: "asset_live_electron_1", name: "Recorded.mp4", duration: file.duration, bytes: file.bytes };
				},
			});

			const shot = await helper.request({ operation: "capturePreview", url: previewUrl, width: 640, height: 360, settleMs: 250 });
			const png = Buffer.from(shot.pngBase64, "base64");
			assert.equal(png.subarray(0, 8).toString("binary"), "\x89PNG\r\n\x1a\n");
			assert.ok(png.byteLength > 200);

			const started = await helper.request({ operation: "userRecordStart", projectId: "proj_live", url: previewUrl, title: "Hero Quest", maxSeconds: 15 });
			assert.equal(started.state.status, "recording");
			await new Promise((resolvePromise) => setTimeout(resolvePromise, 900));
			const stopped = await helper.request({ operation: "userRecordStop", projectId: "proj_live" });
			assert.equal(stopped.state.status, "idle");
			assert.equal(stopped.state.saved.assetId, "asset_live_electron_1");
			assert.equal(recordedFiles.length, 1);
			assert.ok(recordedFiles[0].bytes > 100);
		} catch (error) {
			console.error("ELECTRON_HELPER_TEST_ERROR:", error);
			throw error;
		} finally {
			if (helper) await helper.close().catch(() => {});
		}
	},
);
