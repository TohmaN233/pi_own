import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createPortableModeFileIntegrity } from "./portable-mode-file-integrity.mjs";
import { installPortableNpmRuntimeIO, withPortableNpmInternalIO } from "./portable-npm-runtime-io.mjs";

const registryKey = Symbol.for("pi-own.portable-npm-runtime-integrity.v1");
if (!globalThis[registryKey]) Object.defineProperty(globalThis, registryKey, {
  value: Object.freeze({ format: "pi-own.portable-npm-runtime-integrity.v1", active: new Map() }), writable: false, configurable: false,
});
if (globalThis[registryKey].format !== "pi-own.portable-npm-runtime-integrity.v1" || !(globalThis[registryKey].active instanceof Map)) throw new Error("Portable npm runtime integrity registry is incompatible");
const active = globalThis[registryKey].active;
const validatedIndexes = new WeakSet();
const hashPattern = /^sha256:[a-f0-9]{64}$/u;
const inside = (root, file) => { const local = relative(root, file); return local === "" || (!isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`)); };
function keys(value, expected) {
  return value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join("\0") === [...expected].sort().join("\0");
}
function canonical(path) {
  return typeof path === "string" && path && !/[\\:\x00-\x1f]/u.test(path) && !path.split("/").some((part) => !part || part === "." || part === "..");
}

/** Check the complete *metadata index*, without reading installed payload files.
 * Its tree root retains the v5 digest algorithm, so an offline package's pinned
 * nodeModulesHash authenticates the same file hashes and topology as before.
 */
export function validatePortableNpmRuntimeIndex(value) {
  if (value && typeof value === "object" && validatedIndexes.has(value)) return value;
  if (!keys(value, ["version", "nodeModulesHash", "entries"]) || value.version !== 1 || !hashPattern.test(value.nodeModulesHash)
    || !Array.isArray(value.entries) || value.entries.length > 100_002) throw new Error("Invalid portable npm integrity index");
  const seen = new Set(), digest = createHash("sha256");
  let rootSeen = false, extrasStarted = false;
  for (const entry of value.entries) {
    const fields = entry?.kind === "file" ? ["path", "kind", "bytes", "contentHash"] : entry?.kind === "symlink" ? ["path", "kind", "linkTarget"] : ["path", "kind"];
    if (!keys(entry, fields) || !canonical(entry.path) || seen.has(entry.path) || !["file", "directory", "symlink"].includes(entry.kind)) throw new Error("Invalid portable npm index entry");
    seen.add(entry.path);
    const inTree = entry.path === "node_modules" || entry.path.startsWith("node_modules/");
    if (!inTree && (entry.kind !== "file" || !["package.json", "package-lock.json"].includes(entry.path))) throw new Error("Unexpected portable npm index path");
    if (inTree && extrasStarted) throw new Error("Portable npm index tree order changed");
    if (!inTree) extrasStarted = true;
    if (entry.kind === "file" && (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || !hashPattern.test(entry.contentHash))) throw new Error("Invalid portable npm index file");
    if (entry.kind === "symlink" && (typeof entry.linkTarget !== "string" || !entry.linkTarget || isAbsolute(entry.linkTarget) || entry.linkTarget.includes("\0"))) throw new Error("Invalid portable npm index symlink");
    if (!inTree) continue;
    if (!rootSeen && (entry.path !== "node_modules" || entry.kind !== "directory")) throw new Error("Portable npm index has no tree root");
    rootSeen = true;
    const label = entry.path === "node_modules" ? "." : `./${entry.path.slice("node_modules/".length)}`;
    digest.update(`${entry.kind}:${label}\0`);
    if (entry.kind === "file") digest.update(entry.contentHash.slice(7));
    if (entry.kind === "symlink") digest.update(entry.linkTarget);
  }
  if (!rootSeen || !seen.has("package.json") || !seen.has("package-lock.json") || `sha256:${digest.digest("hex")}` !== value.nodeModulesHash) throw new Error("Portable npm index tree hash mismatch");
  for (const entry of value.entries) Object.freeze(entry);
  Object.freeze(value.entries); Object.freeze(value); validatedIndexes.add(value);
  return value;
}

function forPath(input) {
  const path = resolve(input);
  for (const entry of active.values()) if (inside(entry.root, path)) return entry;
  return null;
}

/** The installer supplies an index already authenticated by a separate Host
 * receipt (or by a package-pinned offline tree root). A cache marker alone is
 * never authority. One root/guard is shared by all exact dependency consumers.
 */
export function registerPortableNpmRuntimeIntegrity({ runtimeDirectory, packageContentHash, indexHash, index }) {
  if (!hashPattern.test(packageContentHash) || !hashPattern.test(indexHash)) throw new Error("Invalid portable npm runtime binding");
  const root = resolve(runtimeDirectory), prior = active.get(root);
  if (prior) {
    if (prior.indexHash !== indexHash) throw new Error("Portable npm runtime identity changed while loaded; restart its binding");
    prior.packages.add(packageContentHash);
    return;
  }
  validatePortableNpmRuntimeIndex(index);
  const records = new Map(index.entries.filter((entry) => entry.kind === "file").map((entry) => [entry.path, Object.freeze({ path: entry.path, bytes: entry.bytes, contentHash: entry.contentHash })]));
  const guard = createPortableModeFileIntegrity({ packageRoot: root, packageContentHash: indexHash }, (path) => records.get(path));
  function scopes(input) {
    const absolute = resolve(input);
    if (!inside(root, absolute)) return;
    for (let directory = dirname(absolute); inside(root, directory); directory = dirname(directory)) {
      const packageJson = join(directory, "package.json"), local = relative(root, packageJson).replaceAll(sep, "/");
      if (records.has(local)) withPortableNpmInternalIO(() => guard.verifyFile(packageJson));
      else if (existsSync(packageJson)) throw new Error(`Portable npm package scope is undeclared: ${local}`);
      if (directory === root) break;
    }
  }
  const hook = guard.install();
  let scopeHook;
  try {
    scopeHook = registerHooks({
      resolve(specifier, context, next) {
        if (context.parentURL?.startsWith("file:")) scopes(fileURLToPath(context.parentURL));
        const result = next(specifier, context);
        if (result.url.startsWith("file:")) scopes(fileURLToPath(result.url));
        return result;
      },
    });
  } catch (error) { hook.deregister(); throw error; }
  active.set(root, { root, guard, scopes, records, indexHash, packages: new Set([packageContentHash]), hooks: [hook, scopeHook] });
  try { active.get(root).hooks.push(installPortableNpmRuntimeIO()); }
  catch (error) { active.delete(root); scopeHook.deregister(); hook.deregister(); throw error; }
}

export function verifyPortableNpmRuntimeSource(filename, source) {
  const entry = forPath(filename);
  if (!entry) return false;
  entry.scopes(filename);
  entry.guard.verifyCompiledSource(filename, source);
  return true;
}

/** Pure lexical ownership lookup, including a directory entry. No I/O. */
export function isPortableNpmRuntimePath(filename) {
  return forPath(filename) !== null;
}

/** Host-only metadata needed to bind an explicit loader/child invocation.
 * It authorizes no tools and performs no filesystem reads or payload hashes. */
export function portableNpmRuntimeBindingForPath(filename) {
  const entry = forPath(filename);
  if (!entry) return null;
  const local = relative(entry.root, resolve(filename)).replaceAll(sep, "/");
  return Object.freeze({ runtimeDirectory: entry.root, indexHash: entry.indexHash,
    packageContentHashes: Object.freeze([...entry.packages].sort()), file: entry.records.get(local) ?? null });
}

export function verifyPortableNpmRuntimeFile(filename) {
  const entry = forPath(filename);
  if (!entry) return false;
  entry.scopes(filename);
  withPortableNpmInternalIO(() => entry.guard.verifyFile(filename));
  return true;
}

export function portableNpmRuntimeIntegrityStats(runtimeDirectory) {
  const entry = active.get(resolve(runtimeDirectory));
  return entry ? { ...entry.guard.stats(), packages: [...entry.packages].sort(), indexHash: entry.indexHash } : null;
}

/** Explicit disposal is for a drained runtime/test, never an automatic fallback
 * after a source mismatch. Evaluated Node modules still require new identities.
 */
export function disposePortableNpmRuntimeIntegrity(runtimeDirectory) {
  const root = resolve(runtimeDirectory), entry = active.get(root);
  if (!entry) return;
  for (const hook of entry.hooks.toReversed()) hook.deregister();
  active.delete(root);
}
