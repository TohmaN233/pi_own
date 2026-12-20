import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createBundledPluginStorePreparation } from "./bundled-plugin-store.mjs";
import { createOhMyGameDaemonService } from "./daemon-service.mjs";

const packageContentHash = `sha256:${"b".repeat(64)}`;
const preparedEntry = { id: "ohmygame/test", version: "1.0.0", root: "test", digest: "a".repeat(64),
  manifest: { id: "ohmygame/test", version: "1.0.0" }, strings: {}, skills: [], toolSchemas: {} };
const bytes = Buffer.from(JSON.stringify({ format: "pi-own-ohmygame-bundled-plugins/v1", entries: [preparedEntry] }));

async function fixture(t) {
  const temporary = await realpath(os.tmpdir());
  const directory = await mkdtemp(path.join(temporary, "omg-plugin-store-"));
  t.after(async () => {
    const target = await realpath(directory);
    assert.equal(path.dirname(target).toLowerCase(), temporary.toLowerCase());
    assert.ok(path.basename(target).startsWith("omg-plugin-store-"));
    await rm(target, { recursive: true, force: true });
  });
  const physical = path.join(directory, "package"), source = path.join(physical, "module-runtime", "upstream");
  const dataDirectory = path.join(directory, "data"), store = path.join(dataDirectory, "plugin-store");
  await mkdir(path.join(source, "plugins", "test"), { recursive: true });
  await mkdir(store, { recursive: true });
  const file = path.join(store, "index.json");
  await writeFile(path.join(source, "pi-own-bundled-plugins.json"), bytes);
  const document = { schema: 2, entries: [{ ...preparedEntry, root: path.join(source, "plugins", "test") }] };
  await writeFile(file, JSON.stringify(document));
  return { directory, physical, source, store, dataDirectory, file, document };
}

test("Host snapshot revocation immediately before replacement preserves the original and permits an explicit retry", async (t) => {
  const f = await fixture(t);
  const original = await readFile(f.file);
  const prepare = createBundledPluginStorePreparation({ dataDirectory: f.dataDirectory, packageContentHash,
    physicalBundledDirectory: path.join(f.source, "plugins"), readVerifiedIndex: () => bytes });
  let assertions = 0;
  await assert.rejects(prepare({ assertCurrent() { if (++assertions === 2) throw new Error("Host generation revoked"); } }), /Host generation revoked/u);
  assert.equal(assertions, 2);
  assert.deepEqual(await readFile(f.file), original);
  assert.deepEqual(await readdir(f.store), ["index.json"]);
  assert.deepEqual(await prepare({ assertCurrent() {} }), { changed: true, diagnostics: [] });
  assert.deepEqual(await prepare({ assertCurrent() {} }), { changed: false, diagnostics: [] });
});

test("a running writer cannot be bypassed and malformed external-source evidence is never discarded", async (t) => {
  const f = await fixture(t);
  const original = await readFile(f.file);
  const prepare = createBundledPluginStorePreparation({ dataDirectory: f.dataDirectory, packageContentHash,
    physicalBundledDirectory: path.join(f.source, "plugins"), readVerifiedIndex: () => bytes });
  await assert.rejects(prepare({ writable: false }), (error) => error.code === "BUNDLED_PLUGIN_STORE_ACTIVE");
  assert.deepEqual(await readFile(f.file), original);
  await writeFile(path.join(f.store, "origins.json"), "{broken");
  await assert.rejects(prepare(), /invalid JSON/u);
  assert.deepEqual(await readFile(f.file), original);
});

test("full package preparation authenticates one index, serializes startup, and rejects revocation or altered package bytes", async (t) => {
  const f = await fixture(t);
  const logical = path.join(f.directory, "execution-view");
  await symlink(f.physical, logical, "junction");
  t.after(async () => { try { await unlink(logical); } catch (error) { if (error.code !== "ENOENT") throw error; } });
  const relative = "module-runtime/upstream/pi-own-bundled-plugins.json";
  const declaration = { path: relative, bytes: bytes.length, contentHash: `sha256:${createHash("sha256").update(bytes).digest("hex")}` };
  let lookupCalls = 0, releaseLookup;
  let gate = new Promise((resolve) => { releaseLookup = resolve; });
  const service = createOhMyGameDaemonService({ sourceRoot: path.join(logical, "module-runtime/upstream"), dataDirectory: f.dataDirectory,
    workerBootstrapData: { portableIntegrity: { descriptor: { packageRoot: logical, packageContentHash } } }, logger() {},
    async invokeSynchronous(operation, args, context) {
      lookupCalls++;
      assert.equal(operation, "integrity.lookup");
      assert.deepEqual(args, [{ packageContentHash, path: relative }]);
      assert.deepEqual(context, { activeSessionIds: [] });
      await gate;
      return declaration;
    } });
  t.after(() => service.close());
  await assert.rejects(service.prepareBundledPluginStore(), /synchronous Host snapshot assertion/u);
  let assertionCalls = 0;
  const preparing = service.prepareBundledPluginStore({ assertCurrent() { assertionCalls++; } });
  await assert.rejects(service.acquire({ modeId: "ohmygame", sessionId: "owner" }), /preparation is in progress/u);
  await assert.rejects(service.prepareBundledPluginStore({ assertCurrent() {} }), /already in progress/u);
  releaseLookup();
  assert.deepEqual(await preparing, { changed: true, diagnostics: [] });
  assert.ok(assertionCalls >= 3);
  const saved = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(saved.entries[0].root, path.join(f.source, "plugins", "test"));
  assert.equal(saved.entries[0].piOwnBundledOrigin.packageContentHash, packageContentHash);
  assert.deepEqual(await service.prepareBundledPluginStore({ assertCurrent() {} }), { changed: false, diagnostics: [] });
  assert.ok(lookupCalls >= 2);
  await assert.rejects(service.prepareBundledPluginStore({ assertCurrent() { throw new Error("owner revoked"); } }), /owner revoked/u);
  const altered = Buffer.from(bytes); altered[0] ^= 1;
  await writeFile(path.join(f.source, "pi-own-bundled-plugins.json"), altered);
  await assert.rejects(service.prepareBundledPluginStore({ assertCurrent() {} }), /integrity verification/u);
  assert.deepEqual(JSON.parse(await readFile(f.file, "utf8")), saved);
});

test("upgraded package adopts predecessor piOwnBundledOrigin only when authorized in legacySources", async (t) => {
  const f = await fixture(t);
  const v1Prepare = createBundledPluginStorePreparation({ dataDirectory: f.dataDirectory, packageContentHash,
    physicalBundledDirectory: path.join(f.source, "plugins"), readVerifiedIndex: () => bytes });
  assert.deepEqual(await v1Prepare({ assertCurrent() {} }), { changed: true, diagnostics: [] });

  const nextPackageHash = `sha256:${"c".repeat(64)}`;
  const unauthorizedV2 = createBundledPluginStorePreparation({ dataDirectory: f.dataDirectory, packageContentHash: nextPackageHash,
    physicalBundledDirectory: path.join(f.source, "plugins"), readVerifiedIndex: () => bytes });
  await assert.rejects(unauthorizedV2({ assertCurrent() {} }), { code: "BUNDLED_PLUGIN_STORE_UNCONFIRMED" });

  const authorizedV2 = createBundledPluginStorePreparation({ dataDirectory: f.dataDirectory, packageContentHash: nextPackageHash,
    physicalBundledDirectory: path.join(f.source, "plugins"), readVerifiedIndex: () => bytes,
    legacySources: [{ authorizedPredecessorPackageHash: packageContentHash }] });
  assert.deepEqual(await authorizedV2({ assertCurrent() {} }), { changed: true, diagnostics: [] });
  const upgraded = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(upgraded.entries[0].piOwnBundledOrigin.packageContentHash, nextPackageHash);
});
