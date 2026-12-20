import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync, renameSync } from "node:fs";
import { lstat, open, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

export const BUNDLED_ORIGIN_FORMAT = "pi-own-ohmygame-bundled-origin/v1";
const PREPARED_FORMAT = "pi-own-ohmygame-bundled-plugins/v1";
const MAX_INDEX_BYTES = 32 * 1024 * 1024;
const locks = globalThis[Symbol.for("pi-own.ohmygame.bundled-store-locks")] ??= new Map();
const comparable = (value) => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
const key = (entry) => `${entry.id}@${entry.version}`;
const metadata = ({ root: _root, piOwnBundledOrigin: _origin, ...entry }) => entry;
const fingerprint = (info) => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
const fail = (code, message, diagnostics) => Object.assign(new Error(message), { code, ...(diagnostics ? { diagnostics } : {}) });
function folder(value) {
  if (typeof value !== "string" || !value || value === "." || value === ".." || /[\\/:\u0000-\u001f]/u.test(value)) throw new Error("Invalid authenticated bundled plugin folder");
  return value;
}

/** A codec never grants authority to a cached root. It constructs roots solely
 * from the authenticated current package and exact prepared plugin metadata. */
export function createBundledPluginStoreCodec({ packageContentHash, physicalBundledDirectory, readVerifiedIndex, legacySources = [] }) {
  if (!/^sha256:[a-f0-9]{64}$/u.test(packageContentHash) || !path.isAbsolute(physicalBundledDirectory) || typeof readVerifiedIndex !== "function") throw new Error("Bundled plugin persistence requires its exact authenticated Host package");
  const physical = path.resolve(physicalBundledDirectory);
  let previousBytes;
  let prepared;
  async function entries() {
    const bytes = await readVerifiedIndex();
    if (!Buffer.isBuffer(bytes) || bytes.length > MAX_INDEX_BYTES) throw new Error("Bundled plugin index must be bounded Host-verified bytes");
    if (bytes !== previousBytes) {
      const document = JSON.parse(bytes.toString("utf8"));
      if (document.format !== PREPARED_FORMAT || !Array.isArray(document.entries) || document.entries.length > 10_000) throw new Error("Invalid authenticated bundled plugin index");
      const next = new Map();
      for (const entry of document.entries) {
        if (!entry || typeof entry.id !== "string" || typeof entry.version !== "string" || !/^[a-f0-9]{64}$/u.test(entry.digest)
          || entry.manifest?.id !== entry.id || entry.manifest?.version !== entry.version || next.has(key(entry))) throw new Error("Invalid or duplicate authenticated bundled plugin identity");
        const local = folder(entry.root);
        next.set(key(entry), { ...entry, root: path.join(physical, local), local });
      }
      previousBytes = bytes;
      prepared = next;
    }
    return prepared;
  }
  function validateOrigins(origins) {
    if (!origins || typeof origins !== "object" || Array.isArray(origins) || Object.values(origins).some((origin) => !origin || typeof origin !== "object" || Array.isArray(origin))) throw new Error("Invalid plugin origins; external source evidence may not be discarded");
  }
  async function project(document, origins = {}, { runtimeDirectory, forPersistence = false } = {}) {
    validateOrigins(origins);
    if (!document || document.schema !== 2 || !Array.isArray(document.entries) || document.entries.length > 10_000) throw new Error("Unsupported plugin store index; source identity requires explicit migration");
    const known = await entries();
    const externalIds = new Set(document.entries.filter((entry) => Object.hasOwn(origins, key(entry))).map((entry) => entry.id));
    const seen = new Set();
    const diagnostics = [];
    const projected = [];
    for (const entry of document.entries) {
      if (!entry || typeof entry.root !== "string" || !path.isAbsolute(entry.root) || seen.has(key(entry))) throw new Error("Invalid or duplicate installed plugin index entry");
      seen.add(key(entry));
      const expected = known.get(key(entry));
      const marker = entry.piOwnBundledOrigin;
      if (externalIds.has(entry.id)) {
        if (marker) diagnostics.push({ id: entry.id, version: entry.version, code: "BUNDLED_EXTERNAL_ORIGIN_CONFLICT", reason: "External source evidence conflicts with a bundled-origin claim" });
        projected.push(entry);
        continue;
      }
      if (!expected) {
        if (marker) diagnostics.push({ id: entry.id, version: entry.version, code: "BUNDLED_PLUGIN_NOT_CURRENT", reason: "Claimed bundled identity is absent from the authenticated current package" });
        projected.push(entry);
        continue;
      }
      const { local, ...expectedEntry } = expected;
      if (!isDeepStrictEqual(metadata(entry), metadata(expectedEntry))) {
        diagnostics.push({ id: entry.id, version: entry.version, code: "BUNDLED_PLUGIN_METADATA_MISMATCH", reason: "Cached metadata differs from the exact authenticated plugin" });
        projected.push(entry);
        continue;
      }
      const expectedMarker = { format: BUNDLED_ORIGIN_FORMAT, packageContentHash, folder: local, digest: entry.digest };
      let sourceProven = Boolean(marker && (isDeepStrictEqual(marker, expectedMarker)
        || (marker.format === BUNDLED_ORIGIN_FORMAT && marker.folder === local && marker.digest === entry.digest
          && legacySources.some((proof) => proof?.authorizedPredecessorPackageHash === marker.packageContentHash))));
      if (marker && !sourceProven) diagnostics.push({ id: entry.id, version: entry.version, code: "BUNDLED_PACKAGE_ORIGIN_MISMATCH", reason: "Bundled provenance belongs to another package or plugin identity" });
      if (!marker) {
        // An existing path may prove that this is the current immutable bundle.
        // A vanished path proves nothing; never infer authority from p-* names.
        sourceProven = comparable(entry.root) === comparable(expectedEntry.root)
          || Boolean(forPersistence && runtimeDirectory && comparable(entry.root) === comparable(path.join(runtimeDirectory, local)));
        if (!sourceProven) try { sourceProven = comparable(await realpath(entry.root)) === comparable(expectedEntry.root); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
        if (!sourceProven) sourceProven = legacySources.some((proof) => (proof?.packageContentHash === packageContentHash || Boolean(proof?.authorizedPredecessorPackageHash))
          && path.isAbsolute(proof.bundledDirectory ?? "")
          && comparable(path.join(proof.bundledDirectory, local)) === comparable(entry.root));
        if (!sourceProven) diagnostics.push({ id: entry.id, version: entry.version, code: "BUNDLED_SOURCE_UNCONFIRMED", reason: "Legacy cache has no proven bundled source; retain it for explicit Host recovery" });
      }
      if (!sourceProven) { projected.push(entry); continue; }
      if (forPersistence) projected.push({ ...expectedEntry, piOwnBundledOrigin: expectedMarker });
      else projected.push({ ...expectedEntry, root: runtimeDirectory ? path.join(runtimeDirectory, local) : expectedEntry.root });
    }
    if (diagnostics.length) throw fail("BUNDLED_PLUGIN_STORE_UNCONFIRMED", "Bundled plugin store requires source-safe recovery; no cached root was authorized or rewritten", diagnostics);
    return { document: { ...document, entries: projected }, externalIds };
  }
  return Object.freeze({ project, entries });
}

/** Fixed small data files only. Pin descriptors and reject links before read. */
async function readStoreFile(directory, name, maximum = MAX_INDEX_BYTES) {
  const file = path.join(directory, name);
  let before;
  try { before = await lstat(file, { bigint: true }); }
  catch (error) { if (error.code === "ENOENT") return { file, missing: true, stamp: "missing", value: undefined }; throw error; }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(maximum)
    || comparable(await realpath(file)) !== comparable(file)) throw fail("BUNDLED_PLUGIN_STORE_UNSAFE", `Unsafe plugin metadata file: ${file}`);
  const handle = await open(file, "r");
  let bytes;
  try {
    if (fingerprint(await handle.stat({ bigint: true })) !== fingerprint(before)) throw new Error(`Plugin metadata changed before read: ${file}`);
    bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) { const read = await handle.read(bytes, offset, bytes.length - offset, offset); if (!read.bytesRead) throw new Error(`Plugin metadata was truncated: ${file}`); offset += read.bytesRead; }
    if (fingerprint(await handle.stat({ bigint: true })) !== fingerprint(before)) throw new Error(`Plugin metadata changed while reading: ${file}`);
  } finally { await handle.close(); }
  let value;
  try { value = JSON.parse(bytes.toString("utf8")); } catch { throw new Error(`Plugin metadata contains invalid JSON: ${file}`); }
  return { file, stamp: fingerprint(before), value };
}
async function assertStamp(snapshot) {
  let current;
  try { current = await lstat(snapshot.file, { bigint: true }); }
  catch (error) { if (error.code === "ENOENT" && snapshot.missing) return; throw error; }
  if (snapshot.missing || !current.isFile() || current.isSymbolicLink() || current.nlink !== 1n || fingerprint(current) !== snapshot.stamp) throw new Error(`Plugin metadata changed; retry preparation: ${snapshot.file}`);
}

export async function readBundledPluginStoreOrigins(indexFile) {
  return (await readStoreFile(path.dirname(indexFile), "origins.json", 8 * 1024 * 1024)).value ?? {};
}

/** Parent-side migration before its normal gateway preflight. No Worker may
 * write concurrently; running Workers validate only and refuse a rewrite. */
export function createBundledPluginStorePreparation({ dataDirectory, ...options }) {
  if (!path.isAbsolute(dataDirectory)) throw new Error("Bundled store preparation requires absolute Host mode-data");
  const codec = createBundledPluginStoreCodec(options);
  const store = path.join(path.resolve(dataDirectory), "plugin-store");
  let cached;
  const files = new Map();
  async function cachedFile(name, maximum) {
    const file = path.join(store, name);
    const previous = files.get(name);
    try {
      const info = await lstat(file, { bigint: true });
      if (previous?.stamp === fingerprint(info) && info.isFile() && !info.isSymbolicLink() && info.nlink === 1n) return previous;
    } catch (error) { if (error.code !== "ENOENT") throw error; if (previous?.missing) return previous; }
    const current = await readStoreFile(store, name, maximum);
    files.set(name, current);
    return current;
  }
  return async function prepare({ writable = true, assertCurrent } = {}) {
    const lockKey = comparable(store);
    const previous = locks.get(lockKey);
    const run = async () => {
      assertCurrent?.();
      let directoryIdentity;
      try {
        const directory = await lstat(store, { bigint: true });
        if (!directory.isDirectory() || directory.isSymbolicLink() || comparable(await realpath(store)) !== comparable(store)) throw fail("BUNDLED_PLUGIN_STORE_UNSAFE", `Plugin metadata directory is redirected: ${store}`);
        directoryIdentity = directory;
      } catch (error) { if (error.code === "ENOENT") { assertCurrent?.(); return { changed: false, diagnostics: [] }; } throw error; }
      // Re-ask the verified index callback: unchanged identities reuse its cached
      // bytes; a changed package file is reverified rather than silently reused.
      await codec.entries();
      const index = await cachedFile("index.json", MAX_INDEX_BYTES);
      const origins = await cachedFile("origins.json", 8 * 1024 * 1024);
      if (index.missing) { assertCurrent?.(); return { changed: false, diagnostics: [] }; }
      if (cached?.index === index.stamp && cached.origins === origins.stamp) { assertCurrent?.(); return { changed: false, diagnostics: [] }; }
      const projected = await codec.project(index.value, origins.value ?? {}, { forPersistence: true });
      if (isDeepStrictEqual(projected.document, index.value)) { assertCurrent?.(); cached = { index: index.stamp, origins: origins.stamp }; return { changed: false, diagnostics: [] }; }
      if (!writable) throw fail("BUNDLED_PLUGIN_STORE_ACTIVE", "Plugin store needs recovery while a Worker is active; its writer must drain before rewriting");
      await assertStamp(index); await assertStamp(origins);
      const temporary = path.join(store, `.pi-own-index-${randomUUID()}.tmp`);
      let created = false;
      try {
        const handle = await open(temporary, "wx", 0o600); created = true;
        try { await handle.writeFile(`${JSON.stringify(projected.document)}\n`); await handle.sync(); }
        finally { await handle.close(); }
        await assertStamp(index); await assertStamp(origins);
        const currentDirectory = lstatSync(store, { bigint: true });
        if (currentDirectory.isSymbolicLink() || currentDirectory.dev !== directoryIdentity.dev || currentDirectory.ino !== directoryIdentity.ino
          || comparable(realpathSync(store)) !== comparable(store)) throw new Error("Plugin store directory changed before index replacement");
        for (const snapshot of [index, origins]) {
          let current;
          try { current = lstatSync(snapshot.file, { bigint: true }); }
          catch (error) { if (error.code === "ENOENT" && snapshot.missing) continue; throw error; }
          if (snapshot.missing || !current.isFile() || current.isSymbolicLink() || current.nlink !== 1n || fingerprint(current) !== snapshot.stamp) throw new Error(`Plugin metadata changed before atomic replacement: ${snapshot.file}`);
        }
        assertCurrent?.();
        // No JavaScript await may separate Host revocation checks and rename.
        renameSync(temporary, index.file); created = false;
      } catch (error) {
        if (created) { try { await unlink(temporary); } catch (cleanup) { throw new AggregateError([error, cleanup], "Plugin index preparation and temporary cleanup failed"); } }
        throw error;
      }
      cached = { index: (await cachedFile("index.json", MAX_INDEX_BYTES)).stamp, origins: origins.stamp };
      return { changed: true, diagnostics: [] };
    };
    const pending = previous ? previous.then(run, run) : run();
    locks.set(lockKey, pending);
    try { return await pending; } finally { if (locks.get(lockKey) === pending) locks.delete(lockKey); }
  };
}

export { readStoreFile as readBundledPluginStoreFile };
