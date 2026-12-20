import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	createReadStream,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { OHMYGAME_FRONTEND_FILES, OHMYGAME_OVERLAY_FILES, OHMYGAME_RUNTIME_FILES, OHMYGAME_STAGING_FILES } from "../../../mode-packs/ohmygame/build-inputs.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { buildOhMyGamePackage, inspectOhMyGameRuntime, OHMYGAME_REVISION } =
	await jiti.import("./ohmygame-pack-source.ts");
const { readPortableModeBundle, writePortableModeBundle } = await jiti.import("./portable-mode-bundle.ts");
const { parseStartupConfig, isModeEnabledAtStartup } = await jiti.import("./startup-config.ts");
const hash = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

// Synthetic bytes exercise packaging boundaries. They are never execution evidence for upstream/native features.
function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), "pi-ohmygame-package-"));
	t.after(() => {
		if (!resolve(root).startsWith(`${resolve(tmpdir())}${sep}`)) throw new Error("Unsafe package test cleanup");
		rmSync(root, { recursive: true, force: true });
	});
	const runtimeRoot = join(root, "runtime"),
		frontendRoot = join(root, "frontend"),
		sourcePinDirectory = join(root, "pin"),
		preparedSourceRoot = join(root, "prepared");
	const put = (path, content) => {
		const target = join(root, path);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, content);
	};
	for (const path of [
		"dist/daemon/app.js",
		"dist/story-web/resources.json",
		"dist/multiplayer-sdk/resources.json",
		"pi-own-bundled-plugins.json",
		"LICENSE",
		"bun.lock",
		".runtime/preinstalled-plugins/index.json",
		".runtime/examples/catalog.json",
	])
		put(`runtime/upstream/${path}`, "fixture");
	for (const path of [
		"electron/dist/electron.exe",
		"ffmpeg-static/ffmpeg.exe",
		"@img/sharp-win32-x64/lib/sharp-win32-x64-0.35.5.node",
		"@img/sharp-win32-x64/lib/libvips-42.dll",
		"@img/sharp-win32-x64/lib/libvips-cpp-8.18.7.dll",
	])
		put(`runtime/upstream/node_modules/${path}`, "MZfixture");
	put("runtime/upstream/node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm", "\0asmfixture");
	for (const path of [
		"electron/LICENSE",
		"electron/dist/LICENSE",
		"electron/dist/LICENSES.chromium.html",
		"ffmpeg-static/LICENSE",
		"sharp/LICENSE",
		"@img/sharp-win32-x64/LICENSE",
		"@silvia-odwyer/photon-node/LICENSE.md",
	])
		put(`runtime/upstream/node_modules/${path}`, "fixture license");
	put(
		"runtime/upstream/package.json",
		JSON.stringify({ name: "ohmygame", dependencies: { "fixture-dependency": "1.0.0" } }),
	);
	put(
		"runtime/upstream/node_modules/fixture-dependency/package.json",
		JSON.stringify({ name: "fixture-dependency", version: "1.0.0" }),
	);
	put("pin/source.tar.gz", "pinned source fixture");
	const sourceArchiveSha256 = hash(readFileSync(join(root, "pin/source.tar.gz"))).slice(7);
	const sourceManifestBytes = Buffer.from(
		JSON.stringify({
			version: 1,
			revision: OHMYGAME_REVISION,
			archiveSha256: sourceArchiveSha256,
			files: ["LICENSE", "bun.lock", "package.json"].map((path) => {
				const bytes = readFileSync(join(runtimeRoot, "upstream", path));
				return { path, bytes: bytes.length, sha256: hash(bytes).slice(7) };
			}),
		}),
	);
	put("prepared/.pi-own-source-manifest.json", sourceManifestBytes);
	put(
		"pin/source.json",
		JSON.stringify({
			revision: OHMYGAME_REVISION,
			archive: "source.tar.gz",
			sha256: sourceArchiveSha256,
			sourceManifestSha256: hash(sourceManifestBytes).slice(7),
			license: "Apache-2.0",
			licenseNote: "The upstream name and logo are not covered by the Apache-2.0 license.",
		}),
	);
	put(
		"runtime/build-receipt.json",
		JSON.stringify({
			format: "pi-own-ohmygame-build/v1",
			revision: OHMYGAME_REVISION,
			sourceArchiveSha256,
			lockHash: hash(Buffer.from("fixture")),
			peerDependencyLockHash: hash(readFileSync(new URL("../../../third_party/ohmygame-dependency-closure/package-lock.json", import.meta.url))),
			stagingInputHashes: Object.fromEntries(OHMYGAME_STAGING_FILES.map((path) => [path, hash(readFileSync(new URL(`../../../${path}`, import.meta.url)))])),
			integrityImplementationHash: hash(readFileSync(new URL("./portable-mode-file-integrity.mjs", import.meta.url))),
			overlayHashes: Object.fromEntries(OHMYGAME_OVERLAY_FILES.map((path) => [path, hash(readFileSync(new URL(`../../../mode-packs/ohmygame/${path}`, import.meta.url)))])),
			runtimeSourceHashes: Object.fromEntries([...OHMYGAME_RUNTIME_FILES, "entry.mjs"].map((path) => [path, hash(readFileSync(new URL(`../../../mode-packs/ohmygame/${path}`, import.meta.url)))])),
			targetPlatform: { os: process.platform, arch: process.arch },
		}),
	);
	put("runtime/entry.mjs", "export const routes = {}; export const extensions = {};");
	for (const path of ["runtime/daemon-worker.mjs", "runtime/worker-integrity-preload.mjs", "runtime/request-admission.mjs", "runtime/bundled-plugin-index.mjs", "runtime/bundled-plugin-store.mjs", "runtime/workspace-safe-read.mjs", "runtime/lazy-project-authority.mjs", "runtime/lazy-project-assets.mjs", "runtime/lazy-project-notices.mjs", "runtime/lazy-request-lifecycle.mjs", "runtime/background-job-contract.mjs", "runtime/background-job-journal.mjs", "runtime/legacy-scheduled-messages.mjs", "runtime/project-maintenance.mjs", "runtime/background-scheduler.mjs", "models/model-catalog.mjs", "models/model-execution.mjs", "desktop/node-thumbnail-preload.cjs", "desktop-bridge/playtest-ipc.mjs", "frontend-bridge/isolated-server.mjs"])
		put(`runtime/${path}`, "synthetic support fixture");
	put("runtime/capability-marker.mjs", "export default function capability() {}\n");
	const asset = (base, path) => {
		const bytes = readFileSync(join(base, path));
		return { path, bytes: bytes.length, contentHash: hash(bytes) };
	};
	const list = (path, base = "") =>
		readdirSync(join(path, base), { withFileTypes: true }).flatMap((entry) => {
			const name = base ? `${base}/${entry.name}` : entry.name;
			return entry.isDirectory() ? list(path, name) : [name];
		});
	put(
		"runtime/runtime-manifest.json",
		JSON.stringify({
			format: "pi-own-portable-runtime/v1",
			moduleId: "ohmygame",
			entry: "entry.mjs",
			...JSON.parse(readFileSync(new URL("../../../mode-packs/ohmygame/runtime-contract.json", import.meta.url), "utf8")),
			files: list(runtimeRoot).map((path) => asset(runtimeRoot, path)),
		}),
	);
	put("frontend/index.html", "<!doctype html><title>fixture</title>");
	put(
		"frontend/frontend-manifest.json",
		JSON.stringify({
			format: "pi-own-portable-frontend/v1",
			moduleId: "ohmygame",
			entries: { ohmygame: "index.html" },
			buildInputs: Object.fromEntries(OHMYGAME_FRONTEND_FILES
				.map((path) => [path, hash(readFileSync(new URL(`../../../${path}`, import.meta.url)))])),
			assets: [asset(frontendRoot, "index.html")],
		}),
	);
	return { root, runtimeRoot, frontendRoot, sourcePinDirectory, preparedSourceRoot, put };
}

test(
	"OhMyGame portable output streams exact local bytes and is identical for all/single selection",
	{ skip: process.platform !== "win32" || process.arch !== "x64" },
	async (t) => {
		const roots = fixture(t),
			first = buildOhMyGamePackage(roots),
			second = buildOhMyGamePackage(roots);
		assert.equal(first.archive.packageContentHash, second.archive.packageContentHash);
		assert.deepEqual(first.archive.definition.tools, ["bash", "edit", "find", "grep", "ls", "read", "write"]);
		assert.equal(first.archive.definition.components[0].enabled, true);
		assert.ok(first.archive.files.every((file) => file.base64 === undefined));
		assert.ok(
			first.archive.files.some((file) => file.path.startsWith("provenance/") && file.path.endsWith(".tar.gz")),
		);
		const identity = {
			modePackId: "custom.ohmygame",
			moduleId: "custom.ohmygame",
			packageContentHash: first.archive.packageContentHash,
		};
		assert.equal(isModeEnabledAtStartup(identity, parseStartupConfig("all")), true);
		assert.equal(isModeEnabledAtStartup(identity, parseStartupConfig("module:custom.ohmygame")), true);
		assert.equal(isModeEnabledAtStartup(identity, parseStartupConfig("general")), false);
		const destination = join(roots.root, "fixture.mode-pack.tar"),
			extracted = join(roots.root, "extracted");
		await writePortableModeBundle(first.archive, first.sources, destination);
		const imported = await readPortableModeBundle(createReadStream(destination), extracted);
		assert.deepEqual(imported, first.archive);
		for (const file of imported.files) assert.equal(hash(readFileSync(join(extracted, file.path))), file.contentHash);
	},
);

test(
	"OhMyGame fails with actionable native/dependency closure blockers",
	{ skip: process.platform !== "win32" || process.arch !== "x64" },
	(t) => {
		const roots = fixture(t);
		rmSync(join(roots.runtimeRoot, "upstream/node_modules/electron/dist/electron.exe"));
		rmSync(join(roots.runtimeRoot, "upstream/node_modules/fixture-dependency/package.json"));
		const blockers = inspectOhMyGameRuntime(roots.runtimeRoot);
		assert.ok(blockers.some((item) => item.includes("electron.exe")));
		assert.ok(blockers.some((item) => item.includes("private dependency fixture-dependency")));
		assert.throws(() => buildOhMyGamePackage(roots), { code: "OHMYGAME_PORTABLE_PAYLOAD_INCOMPLETE" });
	},
);

test(
	"OhMyGame refuses a staged runtime built from older staging inputs",
	{ skip: process.platform !== "win32" || process.arch !== "x64" },
	(t) => {
		for (const input of OHMYGAME_STAGING_FILES) {
			const roots = fixture(t);
			const path = join(roots.runtimeRoot, "build-receipt.json");
			const receipt = JSON.parse(readFileSync(path, "utf8"));
			receipt.stagingInputHashes[input] = `sha256:${"0".repeat(64)}`;
			writeFileSync(path, JSON.stringify(receipt));
			assert.throws(() => buildOhMyGamePackage(roots), /build receipt/u, input);
		}
	},
);

test(
	"OhMyGame build receipt rejects missing or stale checkpoint maintenance inputs",
	{ skip: process.platform !== "win32" || process.arch !== "x64" },
	(t) => {
		for (const [field, input] of [["overlayHashes", "runtime/build-maintenance-overlay.mjs"], ["runtimeSourceHashes", "runtime/project-maintenance.mjs"]]) {
			for (const value of [undefined, `sha256:${"0".repeat(64)}`]) {
				const roots = fixture(t);
				const path = join(roots.runtimeRoot, "build-receipt.json");
				const receipt = JSON.parse(readFileSync(path, "utf8"));
				receipt[field][input] = value;
				writeFileSync(path, JSON.stringify(receipt));
				assert.throws(() => buildOhMyGamePackage(roots), /build receipt/u, `${field}/${input}`);
			}
		}
	},
);

test(
	"OhMyGame refuses a runtime manifest that differs from its source contract",
	{ skip: process.platform !== "win32" || process.arch !== "x64" },
	(t) => {
		const roots = fixture(t);
		const path = join(roots.runtimeRoot, "runtime-manifest.json");
		const manifest = JSON.parse(readFileSync(path, "utf8"));
		manifest.routes.pop();
		writeFileSync(path, JSON.stringify(manifest));
		assert.throws(() => buildOhMyGamePackage(roots), /runtime manifest differs from its build contract/u);
	},
);

test(
	"OhMyGame rejects drift, secrets and unbound build provenance",
	{ skip: process.platform !== "win32" || process.arch !== "x64" },
	(t) => {
		const roots = fixture(t);
		roots.put("frontend/index.html", "drift");
		assert.throws(() => buildOhMyGamePackage(roots), /built asset changed/u);
		roots.put("runtime/.env", "SECRET=fixture");
		assert.throws(() => buildOhMyGamePackage(roots), /Unsafe OhMyGame package path/u);
		rmSync(join(roots.runtimeRoot, ".env"));
		roots.put("runtime/build-receipt.json", "{}");
		assert.throws(() => buildOhMyGamePackage(roots), /build receipt/u);
	},
);

test("OhMyGame never traverses ambient linked dependencies", { skip: process.platform !== "win32" }, (t) => {
	const roots = fixture(t);
	const dependency = join(roots.runtimeRoot, "upstream/node_modules/fixture-dependency");
	if (!resolve(dependency).startsWith(`${resolve(roots.root)}${sep}`)) throw new Error("Unsafe dependency test cleanup");
	rmSync(dependency, { recursive: true });
	roots.put("ambient/package.json", JSON.stringify({ name: "fixture-dependency", version: "1.0.0" }));
	symlinkSync(join(roots.root, "ambient"), dependency, "junction");
	assert.throws(() => inspectOhMyGameRuntime(roots.runtimeRoot), /contains a link/u);
});

test(
	"OhMyGame rejects missing bundled support files and incompatible installed dependency versions",
	{ skip: process.platform !== "win32" || process.arch !== "x64" },
	(t) => {
		const roots = fixture(t);
		roots.put(
			"runtime/upstream/node_modules/fixture-dependency/package.json",
			JSON.stringify({ name: "fixture-dependency", version: "2.0.0" }),
		);
		assert.ok(inspectOhMyGameRuntime(roots.runtimeRoot).some((item) => item.includes("identity mismatch")));
		roots.put(
			"runtime/upstream/node_modules/fixture-dependency/package.json",
			JSON.stringify({ name: "fixture-dependency", version: "1.0.0" }),
		);
		roots.put("runtime/upstream/LICENSE", "changed upstream license");
		assert.throws(() => buildOhMyGamePackage(roots), /support\/source identity changed: LICENSE/u);
	},
);

test("a newer optional peer is reported without blocking the pinned runtime", { skip: process.platform !== "win32" || process.arch !== "x64" }, (t) => {
	const roots = fixture(t);
	roots.put("runtime/upstream/node_modules/fixture-dependency/package.json", JSON.stringify({ name: "fixture-dependency", version: "1.0.0",
		peerDependencies: { "newer-peer": "^1.0.0" }, peerDependenciesMeta: { "newer-peer": { optional: true } } }));
	roots.put("runtime/upstream/node_modules/newer-peer/package.json", JSON.stringify({ name: "newer-peer", version: "2.0.0" }));
	const warning = t.mock.method(console, "warn", () => {});
	assert.ok(!inspectOhMyGameRuntime(roots.runtimeRoot).some((item) => item.includes("newer-peer")));
	assert.match(String(warning.mock.calls[0].arguments[0]), /optional peer version differs.*newer-peer/u);
});
