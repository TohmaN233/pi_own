// Explicit offline diagnostic for a complete, already-built portable archive.
// Prepare once, then run cold processes with --stage=registry|runtime|host.
import assert from "node:assert/strict";
import crypto, { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { createJiti } from "jiti";

const option = (name) => process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const log = (value) => console.log(`PORTABLE_VERIFICATION:${JSON.stringify(value)}`);
const root = option("root") ? resolve(option("root")) : fs.mkdtempSync(join(tmpdir(), "pi-own-portable-verification-"));
const local = relative(fs.realpathSync(tmpdir()), fs.realpathSync(root));
assert.ok(local.startsWith("pi-own-portable-verification-") && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
assert.ok(!fs.lstatSync(root).isSymbolicLink());
if (option("stage") === "cleanup") {
  fs.rmSync(root, { recursive: true, force: true });
  log({ stage: "cleanup", root });
} else {
  for (const key of Object.keys(process.env)) if (/(?:API_KEY|TOKEN|SECRET)$/iu.test(key)) delete process.env[key];
  Object.assign(process.env, { PI_CODING_AGENT_DIR: join(root, "agent"), PI_MODE_PACK_STORE_PATH: join(root, "store.json"),
    PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"), PI_SKILLS_DIR: join(root, "skills"),
    PI_LEARNING_HARNESS_DIR: join(root, "harness"), PI_ENABLED_MODE_MODULES: "module:custom.ohmygame", PI_OFFLINE: "1",
    ANTHROPIC_API_KEY: "offline-portable-verification" });
  globalThis.fetch = () => { throw new Error("Network is forbidden in this diagnostic"); };
  const metrics = {};
  for (const name of ["statSync", "readFileSync", "openSync", "readSync"]) {
    const original = fs[name];
    metrics[name] = { calls: 0, elapsedMs: 0 };
    fs[name] = (...args) => {
      const started = performance.now();
      try { return original(...args); }
      finally { metrics[name].calls += 1; metrics[name].elapsedMs += performance.now() - started; }
    };
  }
  const nativeCreateHash = crypto.createHash;
  metrics.createHash = { calls: 0, algorithms: {} };
  crypto.createHash = (algorithm, ...args) => {
    metrics.createHash.calls += 1;
    metrics.createHash.algorithms[algorithm] = (metrics.createHash.algorithms[algorithm] ?? 0) + 1;
    return nativeCreateHash(algorithm, ...args);
  };
  syncBuiltinESMExports();
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  const { parseStartupConfig } = await jiti.import("./startup-config.ts");
  globalThis.__piStartupConfig = parseStartupConfig("module:custom.ohmygame");
  const started = performance.now();
  const stage = option("stage") ?? "prepare";
  const sourceSha256 = Object.fromEntries(["portable-mode-pack-registry.ts", "portable-mode-runtime-loader.ts", "portable-mode-package-install.ts", "study-mode-policy.ts"].map((path) =>
    [path, createHash("sha256").update(fs.readFileSync(new URL(path, import.meta.url))).digest("hex")]));
  log({ stage, phase: "started", root, sourceSha256 });
  try {
    if (stage === "prepare") {
      assert.ok(option("archive"), "Preparing requires --archive=<complete tar>");
      for (const path of ["agent", "project", "skills"]) fs.mkdirSync(join(root, path), { recursive: true });
      fs.writeFileSync(join(root, "agent", "host-plugins.json"), JSON.stringify({ "pi-caw": false, "pi-subagents": false, "pi-context-usage": false }));
      const { readPortableModeBundle } = await jiti.import("./portable-mode-bundle.ts");
      const payload = join(root, "payload");
      const archive = await readPortableModeBundle(fs.createReadStream(resolve(option("archive"))), payload);
      const { portableModePackageDirectory } = await jiti.import("./portable-mode-pack-registry.ts");
      const target = portableModePackageDirectory(archive.packageContentHash);
      fs.mkdirSync(dirname(target), { recursive: true });
      fs.renameSync(payload, target);
      fs.writeFileSync(join(target, "manifest.json"), JSON.stringify(archive));
      fs.writeFileSync(join(root, "identity.json"), JSON.stringify({ hash: archive.packageContentHash, files: archive.files.length }));
      fs.writeFileSync(join(root, "store.json"), JSON.stringify({ version: 1, histories: { [archive.definition.modePackId]: [archive.definition] } }));
      const { persistInstalledPortableModePackageIndex } = await jiti.import("./portable-mode-pack-registry.ts");
      persistInstalledPortableModePackageIndex(archive);
    } else {
      const { hash, files } = JSON.parse(fs.readFileSync(join(root, "identity.json"), "utf8"));
      const registry = await jiti.import("./portable-mode-pack-registry.ts");
      const readStarted = performance.now();
      const archive = ["registry", "installer-old", "installer-new"].includes(stage)
        ? registry.readPortableModePackage(hash) : registry.readPortableModePackageManifest(hash);
      assert.equal(registry.portableModePackageSummaryStats(archive).fileCount, files);
      log({ stage, phase: "first-read", elapsedMs: performance.now() - readStarted, metrics });
      if (stage === "registry") {
        for (let index = 0; index < 3; index += 1) {
          const began = performance.now();
          assert.strictEqual(registry.readPortableModePackage(hash), archive);
          log({ stage, phase: "repeat-read", index, elapsedMs: performance.now() - began, metrics });
        }
        assert.equal(registry.isCurrentStoredPortableManifest(archive), true);
        assert.equal(registry.isCurrentStoredPortableManifest({ ...archive }), false);
        const record = archive.files.findLast((file) => file.bytes > 0);
        const asset = join(registry.portableModePackageDirectory(hash), record.path);
        const before = fs.statSync(asset);
        const descriptor = fs.openSync(asset, "r+");
        const byte = Buffer.alloc(1);
        fs.readSync(descriptor, byte, 0, 1, 0);
        try {
          fs.writeSync(descriptor, Buffer.from([byte[0] ^ 1]), 0, 1, 0);
          fs.utimesSync(asset, before.atime, before.mtime);
          assert.equal(fs.statSync(asset).size, before.size);
          assert.throws(() => registry.readPortableModePackage(hash), /tampered/u);
        } finally {
          fs.writeSync(descriptor, byte, 0, 1, 0);
          fs.closeSync(descriptor);
          fs.utimesSync(asset, before.atime, before.mtime);
        }
        assert.strictEqual(registry.readPortableModePackage(hash), archive);
        log({ stage, phase: "same-size-tamper-rejected", path: record.path, restored: true, metrics });
      } else if (stage === "installer-old") {
        // Exact former verification/serialization work, without lock acquisition.
        // The fixture is exclusively owned by this one diagnostic process.
        const { portableModePackageAssetHash } = await jiti.import("../../../packages/mode-pack-host/src/index.ts");
        const { stableStringify } = await jiti.import("../../../packages/harness-core/src/index.ts");
        const target = registry.portableModePackageDirectory(hash);
        const began = performance.now();
        for (const file of archive.files) {
          const destination = join(target, file.path);
          assert.ok(fs.existsSync(destination));
          const bytes = fs.readFileSync(destination);
          assert.equal(bytes.byteLength, file.bytes);
          assert.equal(portableModePackageAssetHash(bytes), file.contentHash);
        }
        const content = `${stableStringify({ ...archive, files: archive.files.map(({ path, contentHash, bytes }) => ({ path, contentHash, bytes })) })}\n`;
        const manifest = join(target, "manifest.json");
        if (fs.readFileSync(manifest, "utf8") !== content) fs.writeFileSync(manifest, content);
        log({ stage, phase: "ensured", elapsedMs: performance.now() - began, metrics });
      } else if (stage === "installer-new") {
        const { ensurePortableModePackageArchive } = await jiti.import("./portable-mode-package-install.ts");
        const began = performance.now();
        await ensurePortableModePackageArchive(archive);
        log({ stage, phase: "ensured", elapsedMs: performance.now() - began, metrics });
        const record = archive.files.findLast((file) => file.bytes > 0);
        const path = join(registry.portableModePackageDirectory(hash), record.path);
        const bytes = fs.readFileSync(path);
        const before = fs.statSync(path);
        try {
          const changed = Buffer.from(bytes);
          changed[0] ^= 1;
          fs.writeFileSync(path, changed);
          fs.utimesSync(path, before.atime, before.mtime);
          await assert.rejects(ensurePortableModePackageArchive(archive), /tampered/u);
        } finally {
          fs.writeFileSync(path, bytes);
          fs.utimesSync(path, before.atime, before.mtime);
        }
        await ensurePortableModePackageArchive(archive);
        log({ stage, phase: "same-size-installer-tamper-rejected", restored: true, metrics });
      } else if (stage === "runtime") {
        const { loadPortableModeRuntime } = await jiti.import("./portable-mode-runtime-loader.ts");
        const began = performance.now();
        const runtime = await loadPortableModeRuntime(archive);
        log({ stage, phase: "loaded", elapsedMs: performance.now() - began, routes: Object.keys(runtime.routes), metrics });
      } else if (stage === "host") {
        const hostStarted = performance.now();
        const { ModePackStore } = await jiti.import("./mode-pack-store.ts");
        const rpc = await jiti.import("./rpc-manager.ts");
        const { resolveSessionPath } = await jiti.import("./session-reader.ts");
        const { snapshot } = await new ModePackStore().resolve("custom.ohmygame", join(root, "project"));
        const id = rpc.createPersistedGenericSession(join(root, "project"), "Offline verification performance", snapshot);
        const sessionPath = await resolveSessionPath(id);
        const host = await rpc.startRpcSession(id, sessionPath, undefined);
        try {
          await host.session.waitUntilReady();
          assert.equal(rpc.getLiveModePackSnapshot(id).packageContentHash, hash);
          const { portableModeRuntimeIntegrityStats } = await jiti.import("./portable-mode-runtime-loader.ts");
          log({ stage, phase: "ready", afterInitialVerificationMs: performance.now() - hostStarted,
            activeTools: host.session.inner.getActiveToolNames(), integrity: portableModeRuntimeIntegrityStats(hash), metrics });
        } finally {
          await host.session.shutdown();
          globalThis.__piLearningHarness?.close();
          globalThis.__piLearningHarness = undefined;
        }
      } else throw new Error(`Unknown diagnostic stage ${stage}`);
    }
    log({ stage, phase: "completed", elapsedMs: performance.now() - started, peakRssMiB: process.resourceUsage().maxRSS / 1024, metrics });
  } catch (error) {
    log({ stage, phase: "failed", elapsedMs: performance.now() - started, peakRssMiB: process.resourceUsage().maxRSS / 1024, error: String(error.stack), metrics });
    process.exitCode = 1;
  }
}
