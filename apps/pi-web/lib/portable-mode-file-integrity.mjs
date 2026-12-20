import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Node's module cache is process-wide. Different authorized modes must agree
// with the bytes already evaluated for a shared external module identity.
const evaluatedSources = new Map();
const physicalPath = process.platform === "win32" ? realpathSync.native : realpathSync;

function canonicalPath(path) {
  if (typeof path !== "string" || !path || path.includes("\\") || path.includes(":")
    || path.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error("Portable integrity requires a declared relative file path");
  }
  return path;
}

/** Metadata must originate from the Host's hash-bound parsed manifest. This
 * guard checks files on use and does not certify arbitrary fs or process I/O. */
export function createPortableModeFileIntegrity(descriptor, lookup, { authorizeExternal } = {}) {
  if (!/^sha256:[a-f0-9]{64}$/u.test(descriptor?.packageContentHash) || !isAbsolute(descriptor?.packageRoot ?? "")) {
    throw new Error("Invalid portable integrity identity");
  }
  const root = resolve(descriptor.packageRoot);
  const physicalRoot = physicalPath(root);
  const records = new Map();
  const verified = new Map();
  const verifiedSources = new Map();
  const observed = new Set();
  const externalRecords = new Map();
  let verifiedBytes = 0;
  let sourceCacheBytes = 0;
  let hashOperations = 0;
  let sourceReuses = 0;
  let fileIdentityReuses = 0;
  function record(path) {
    canonicalPath(path);
    if (!records.has(path)) {
      const value = lookup(path);
      if (!value || value.path !== path || !Number.isSafeInteger(value.bytes) || value.bytes < 0
        || !/^sha256:[a-f0-9]{64}$/u.test(value.contentHash)) throw new Error(`Portable runtime file is undeclared: ${path}`);
      records.set(path, Object.freeze({ path, bytes: value.bytes, contentHash: value.contentHash }));
    }
    return records.get(path);
  }
  function localPath(input) {
    const absolute = resolve(input instanceof URL ? fileURLToPath(input) : input);
    const path = relative(root, absolute);
    if (!path || isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`)) throw new Error(`Portable runtime path escaped its package: ${absolute}`);
    const physical = relative(physicalRoot, physicalPath(absolute));
    if (!physical || isAbsolute(physical) || physical === ".." || physical.startsWith(`..${sep}`)) throw new Error(`Portable runtime file resolves outside its package: ${absolute}`);
    return { absolute, path: path.replaceAll(sep, "/") };
  }
  function authorizeExternalPath(input, parentPath) {
    const absolute = resolve(input instanceof URL ? fileURLToPath(input) : input);
    const value = authorizeExternal?.({ packageContentHash: descriptor.packageContentHash, targetPath: absolute, parentPath });
    if (!value || !Number.isSafeInteger(value.bytes) || value.bytes < 0 || !/^sha256:[a-f0-9]{64}$/u.test(value.contentHash)) {
      throw new Error(`Portable runtime dependency resolved outside its package without Host authorization: ${absolute}`);
    }
    const expected = Object.freeze({ path: `external:${absolute}`, bytes: value.bytes, contentHash: value.contentHash });
    externalRecords.set(absolute, expected);
    return { absolute, path: expected.path, expected };
  }
  function expectedInput(input) {
    const absolute = resolve(input instanceof URL ? fileURLToPath(input) : input);
    const outside = relative(root, absolute);
    if (!outside || isAbsolute(outside) || outside === ".." || outside.startsWith(`..${sep}`)) {
      const expected = externalRecords.get(absolute);
      if (!expected) throw new Error(`Portable runtime path has no Host authorization: ${absolute}`);
      return { absolute, path: expected.path, expected };
    }
    const local = localPath(absolute);
    return { ...local, expected: record(local.path) };
  }
  function stamp(file) {
    if (!file.isFile()) throw new Error("Portable runtime input is not a regular file");
    return `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`;
  }
  function verifySource(input, source) {
    const { path, expected } = expectedInput(input);
    const bytes = typeof source === "string" ? Buffer.from(source) : ArrayBuffer.isView(source)
      ? Buffer.from(source.buffer, source.byteOffset, source.byteLength) : Buffer.from(source);
    const previous = verifiedSources.get(path);
    if (previous?.contentHash === expected.contentHash && previous.bytes.equals(bytes)) { sourceReuses += 1; return; }
    hashOperations += 1;
    if (bytes.byteLength !== expected.bytes || `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== expected.contentHash) {
      throw new Error(`Portable Mode Package file is tampered: ${path}`);
    }
    observed.add(path);
    verifiedBytes += bytes.byteLength;
    const limit = 8 * 1024 * 1024;
    if (bytes.byteLength <= limit) {
      if (previous) { verifiedSources.delete(path); sourceCacheBytes -= previous.bytes.byteLength; }
      while (sourceCacheBytes + bytes.byteLength > limit && verifiedSources.size) {
        const key = verifiedSources.keys().next().value;
        sourceCacheBytes -= verifiedSources.get(key).bytes.byteLength;
        verifiedSources.delete(key);
      }
      verifiedSources.set(path, { bytes: Buffer.from(bytes), contentHash: expected.contentHash });
      sourceCacheBytes += bytes.byteLength;
    }
  }
  function verifyFile(input) {
    const { absolute, path, expected } = expectedInput(input);
    const before = stamp(statSync(absolute, { bigint: true }));
    if (verified.get(path) === before) { fileIdentityReuses += 1; return; }
    const file = openSync(absolute, "r");
    const hash = createHash("sha256");
    hashOperations += 1;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let bytes = 0;
    try {
      let count;
      while ((count = readSync(file, buffer, 0, buffer.length, null)) > 0) { hash.update(buffer.subarray(0, count)); bytes += count; }
    } finally { closeSync(file); }
    if (stamp(statSync(absolute, { bigint: true })) !== before || bytes !== expected.bytes || `sha256:${hash.digest("hex")}` !== expected.contentHash) {
      throw new Error(`Portable Mode Package file is tampered: ${path}`);
    }
    observed.add(path);
    verifiedBytes += bytes;
    verified.set(path, before);
  }
  function owns(url) {
    if (!url.startsWith("file:")) return false;
    const path = relative(root, fileURLToPath(url));
    return Boolean(path && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
  }
  function install() {
    if (typeof registerHooks !== "function") throw new Error("Portable runtime integrity requires Node synchronous module hooks");
    return registerHooks({
      resolve(specifier, context, nextResolve) {
        const result = nextResolve(specifier, context);
        if (owns(result.url)) {
          const { path } = localPath(fileURLToPath(result.url));
          record(path);
          // CommonJS addons can bypass load(), but still pass resolve().
          if (path.endsWith(".node")) {
            verifyFile(fileURLToPath(result.url));
            evaluatedSources.set(result.url, record(path).contentHash);
          }
        } else if (context.parentURL && result.url.startsWith("file:") && (owns(context.parentURL)
          || context.parentURL.startsWith("file:") && externalRecords.has(resolve(fileURLToPath(context.parentURL))))) {
          const allowed = authorizeExternalPath(fileURLToPath(result.url), fileURLToPath(context.parentURL));
          const evaluated = evaluatedSources.get(result.url);
          if (evaluated && evaluated !== allowed.expected.contentHash) throw new Error("Portable external module changed after evaluation; reload with a new module identity");
          if (fileURLToPath(result.url).endsWith(".node")) {
            verifyFile(fileURLToPath(result.url));
            evaluatedSources.set(result.url, allowed.expected.contentHash);
          }
        }
        return result;
      },
      load(url, context, nextLoad) {
        if (!owns(url) && (!url.startsWith("file:") || !externalRecords.has(resolve(fileURLToPath(url))))) return nextLoad(url, context);
        const path = fileURLToPath(url);
        // Addons have no source result. Verify their bytes before Node opens them.
        if (context.format === "addon" || path.endsWith(".node")) verifyFile(path);
        const result = nextLoad(url, context);
        if (result.source !== null && result.source !== undefined) verifySource(path, result.source);
        else verifyFile(path);
        evaluatedSources.set(url, expectedInput(path).expected.contentHash);
        return result;
      },
    });
  }
  return Object.freeze({ packageRoot: root, verifyFile, verifySource, install,
    verifyCompiledSource(input, source) {
      const absolute = resolve(input);
      if (!owns(pathToFileURL(absolute).href)) authorizeExternalPath(absolute, root);
      verifySource(absolute, source);
    },
    readVerifiedFile(path) {
      const local = expectedInput(path);
      const bytes = readFileSync(local.absolute);
      verifySource(local.absolute, bytes);
      return bytes;
    },
    stats() { return { files: [...observed].sort(), verifiedBytes, cachedRecords: records.size + externalRecords.size,
      hashOperations, sourceReuses, fileIdentityReuses, sourceCacheBytes }; } });
}
