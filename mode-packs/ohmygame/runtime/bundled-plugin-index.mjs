import { lstat, readdir, realpath } from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createBundledPluginStoreCodec, readBundledPluginStoreFile, readBundledPluginStoreOrigins } from "./bundled-plugin-store.mjs";

const FORMAT = "pi-own-ohmygame-bundled-plugins/v1";

function folderName(value) {
  if (typeof value !== "string" || !value || value === "." || value === ".." || /[\\/:\0]/u.test(value)) {
    throw new Error("Invalid bundled plugin directory in prepared index");
  }
  return value;
}

function validEntry(entry) {
  return entry && typeof entry === "object" && !Array.isArray(entry)
    && typeof entry.id === "string" && typeof entry.version === "string"
    && typeof entry.digest === "string" && /^[a-f0-9]{64}$/u.test(entry.digest)
    && entry.manifest && entry.manifest.id === entry.id && entry.manifest.version === entry.version
    && entry.strings && typeof entry.strings === "object" && Array.isArray(entry.skills)
    && entry.toolSchemas && typeof entry.toolSchemas === "object";
}

function integrityFailure(entry, cause) {
  return Object.assign(new Error(`Bundled plugin package failed integrity verification: ${entry.id}@${entry.version}`, { cause }),
    { code: "BUNDLED_PLUGIN_INTEGRITY" });
}

/** Build-time only: validate the actual staged bundled directories using pinned upstream logic. */
export async function createBundledPluginIndex({ bundledDirectory, indexPluginPackage }) {
  if (!path.isAbsolute(bundledDirectory) || typeof indexPluginPackage !== "function") throw new TypeError("Bundled plugin index needs an absolute directory and upstream indexer");
  const folders = await readdir(bundledDirectory, { withFileTypes: true });
  const entries = [];
  const ids = new Set();
  for (const folder of folders.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!folder.isDirectory() || folder.isSymbolicLink()) throw new Error(`Unexpected bundled plugin entry: ${folder.name}`);
    const name = folderName(folder.name);
    const root = path.resolve(bundledDirectory, name);
    const result = await indexPluginPackage(root);
    if (!result?.ok || !validEntry(result.entry) || path.resolve(result.entry.root) !== root) {
      throw new Error(`Bundled plugin ${name} failed upstream indexing: ${JSON.stringify(result?.issues ?? [])}`);
    }
    const identity = `${result.entry.id}@${result.entry.version}`;
    if (ids.has(identity)) throw new Error(`Duplicate bundled plugin identity: ${identity}`);
    ids.add(identity);
    entries.push({ ...result.entry, root: name });
  }
  return Buffer.from(`${JSON.stringify({ format: FORMAT, entries })}\n`);
}

/**
 * Runtime only. readVerifiedIndex must use Host-bound integrity, not ordinary fs.
 * Package bytes are checked on use against the prepared upstream digest.
 */
export function createBundledPluginProvider({ bundledDirectory, readVerifiedIndex, readVerifiedFile, indexPluginPackage, packageContentHash, legacySources }) {
  if (!path.isAbsolute(bundledDirectory) || typeof readVerifiedIndex !== "function" || typeof readVerifiedFile !== "function" || typeof indexPluginPackage !== "function") {
    throw new TypeError("Bundled plugin provider requires verified index and file reads and the upstream indexer");
  }
  const root = path.resolve(bundledDirectory);
  // The verified runtime may use a short Windows junction; pin its physical
  // target without requiring the logical and physical paths to be identical.
  const physicalRoot = path.resolve(realpathSync(root));
  const storeCodec = packageContentHash ? createBundledPluginStoreCodec({ packageContentHash, physicalBundledDirectory: physicalRoot, readVerifiedIndex, legacySources }) : undefined;
  let externalIds = new Set();
  const comparable = (value) => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
  const verified = new Map();
  const verifying = new Map();
  let pending;
  async function load() {
    pending ??= (async () => {
      const bytes = await readVerifiedIndex();
      if (!Buffer.isBuffer(bytes)) throw new Error("Host did not return verified bundled plugin index bytes");
      const data = JSON.parse(bytes.toString("utf8"));
      if (!data || data.format !== FORMAT || !Array.isArray(data.entries)) throw new Error("Invalid verified bundled plugin index");
      const seen = new Set();
      return data.entries.map((entry) => {
        if (!validEntry(entry)) throw new Error("Invalid prepared bundled plugin entry");
        const local = folderName(entry.root);
        const key = `${entry.id}@${entry.version}`;
        if (seen.has(key)) throw new Error(`Duplicate prepared bundled plugin: ${key}`);
        seen.add(key);
        return Object.freeze({ ...entry, root: path.join(root, local) });
      });
    })();
    try { return await pending; } catch (error) { pending = undefined; throw error; }
  }
  async function entries(directory) {
    if (path.resolve(directory) !== root) throw new Error("Bundled plugin directory does not match the verified index");
    if (comparable(await realpath(root)) !== comparable(physicalRoot)) throw new Error("Bundled plugin directory changed after authorization");
    return (await load()).filter((entry) => !externalIds.has(entry.id)).map((entry) => structuredClone(entry));
  }
  async function expectedEntry(entry) {
    if (!entry || typeof entry.root !== "string") throw new Error("Invalid plugin identity for bundled verification");
    const relative = path.relative(root, path.resolve(entry.root));
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
    const expected = (await load()).find((candidate) => candidate.id === entry.id && candidate.version === entry.version && candidate.root === path.resolve(entry.root));
    if (!expected || !isDeepStrictEqual(entry, expected)) throw integrityFailure(entry, new Error("Bundled plugin index identity changed"));
    return expected;
  }
  async function snapshot(directory) {
    const identities = [];
    const walk = async (current, local) => {
      const info = await lstat(current, { bigint: true });
      if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) throw new Error("Bundled plugin contains a link or special file");
      identities.push(`${local}\0${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`);
      if (!info.isDirectory()) return;
      const children = await readdir(current, { withFileTypes: true });
      children.sort((a, b) => a.name.localeCompare(b.name));
      for (const child of children) await walk(path.join(current, child.name), `${local}/${child.name}`);
    };
    await walk(directory, ".");
    return identities.join("\n");
  }
  async function assertPluginRoot(expected) {
    const [currentRoot, directory, physical] = await Promise.all([realpath(root), lstat(expected.root), realpath(expected.root)]);
    const local = path.relative(root, expected.root);
    const target = path.resolve(physicalRoot, local);
    if (!local || local === ".." || local.startsWith(`..${path.sep}`) || path.isAbsolute(local)
        || comparable(currentRoot) !== comparable(physicalRoot)
        || !directory.isDirectory() || directory.isSymbolicLink() || comparable(physical) !== comparable(target)) {
      throw new Error("Bundled plugin directory changed or escaped its authorized root");
    }
  }
  async function verifyIfBundled(entry) {
    const expected = await expectedEntry(entry);
    if (!expected) return false;
    try {
      await assertPluginRoot(expected);
      const identity = await snapshot(expected.root);
      if (verified.get(expected.root) === identity) { await assertPluginRoot(expected); return true; }
      const active = verifying.get(expected.root);
      if (active) {
        await active;
        if (verified.get(expected.root) !== identity || await snapshot(expected.root) !== identity) throw new Error("Bundled plugin changed while verification was pending");
        await assertPluginRoot(expected);
        return true;
      }
      const work = (async () => {
        const checked = await indexPluginPackage(expected.root);
        if (!checked?.ok || checked.entry.id !== expected.id || checked.entry.version !== expected.version || checked.entry.digest !== expected.digest) throw new Error("Bundled plugin bytes changed");
        if (await snapshot(expected.root) !== identity) throw new Error("Bundled plugin changed while it was being verified");
        await assertPluginRoot(expected);
        verified.set(expected.root, identity);
      })();
      verifying.set(expected.root, work);
      try { await work; } finally { if (verifying.get(expected.root) === work) verifying.delete(expected.root); }
    } catch (cause) { throw integrityFailure(entry, cause); }
    return true;
  }
  async function readFileIfBundled(entry, relative) {
    const expected = await expectedEntry(entry);
    if (!expected) return undefined;
    const local = typeof relative === "string" && relative.startsWith("./") ? relative.slice(2) : relative;
    if (typeof local !== "string" || !local || local.includes("\\") || local.includes(":") || local.startsWith("/") || local.split("/").some((part) => !part || part === "." || part === "..")) {
      throw integrityFailure(entry, new Error("Invalid bundled plugin file path"));
    }
    try {
      await assertPluginRoot(expected);
      const bytes = await readVerifiedFile(path.join(expected.root, ...local.split("/")));
      if (!Buffer.isBuffer(bytes)) throw new Error("Host did not return verified plugin file bytes");
      await assertPluginRoot(expected);
      return bytes;
    } catch (cause) { throw integrityFailure(entry, cause); }
  }
  async function readFileAtRoot(directory, relative) {
    const target = path.resolve(directory);
    const entry = (await load()).find((candidate) => candidate.root === target);
    if (entry) return readFileIfBundled(entry, relative);
    const local = path.relative(root, target);
    if (local && local !== ".." && !local.startsWith(`..${path.sep}`) && !path.isAbsolute(local)) {
      throw integrityFailure({ id: "unknown", version: "unknown" }, new Error("Unlisted bundled plugin root"));
    }
    return undefined;
  }
  async function loadStoreIndex(file) {
    if (!storeCodec) throw new Error("Bundled plugin store requires its Host package provenance");
    const document = (await readBundledPluginStoreFile(path.dirname(file), path.basename(file))).value;
    if (!document) return undefined;
    const projected = await storeCodec.project(document, await readBundledPluginStoreOrigins(file), { runtimeDirectory: root });
    externalIds = projected.externalIds;
    return projected.document;
  }
  async function persistStoreIndex(file, indexed) {
    if (!storeCodec) throw new Error("Bundled plugin store requires its Host package provenance");
    const projected = await storeCodec.project({ schema: 2, entries: indexed }, await readBundledPluginStoreOrigins(file), { runtimeDirectory: root, forPersistence: true });
    externalIds = projected.externalIds;
    return projected.document;
  }
  return Object.freeze({ entries, verifyIfBundled, readFileIfBundled, readFileAtRoot, loadStoreIndex, persistStoreIndex });
}
