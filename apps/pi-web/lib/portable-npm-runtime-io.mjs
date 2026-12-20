import fs from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { AsyncLocalStorage } from "node:async_hooks";
import { Readable } from "node:stream";

const stateKey = Symbol.for("pi-own.portable-npm-runtime-io.v1");
if (!globalThis[stateKey]) Object.defineProperty(globalThis, stateKey, { value: { bypass: 0, owners: 0, restore: null, asyncRead: new AsyncLocalStorage() }, configurable: false, writable: false });
const state = globalThis[stateKey];
const bypassed = () => state.bypass > 0 || state.asyncRead.getStore() === true;
export function withPortableNpmInternalIO(operation) {
  state.bypass++;
  try { return operation(); } finally { state.bypass--; }
}
function owned(input) {
  if (typeof input !== "string" && !(input instanceof URL) && !Buffer.isBuffer(input)) return null;
  const path = resolve(input instanceof URL ? fileURLToPath(input) : String(input));
  const registry = globalThis[Symbol.for("pi-own.portable-npm-runtime-integrity.v1")];
  for (const entry of registry?.active.values() ?? []) {
    const local = relative(entry.root, path);
    if (local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`)) {
      // These Host records have their own receipt/hash verification path.
      if ([".portable-install.json", ".portable-integrity-index.json"].includes(local)) return null;
      if (!entry.records.has(local.replaceAll(sep, "/"))) throw new Error(`Portable npm artifact is undeclared: ${local}`);
      return { entry, path };
    }
  }
  return null;
}
function rawOptions(options) { return typeof options === "object" && options !== null ? { ...options, encoding: null } : { encoding: null }; }
function decode(bytes, options) {
  const encoding = typeof options === "string" ? options : options?.encoding;
  return encoding ? bytes.toString(encoding) : bytes;
}
function verify(target, bytes) {
  withPortableNpmInternalIO(() => { target.entry.scopes(target.path); target.entry.guard.verifyCompiledSource(target.path, bytes); });
}

/** Narrow process-wide routing: unowned paths call the exact original API.
 * Owned readFile calls return the very byte snapshot authenticated here. Raw
 * descriptors/streaming over owned artifacts are rejected, not certified by a
 * pre-read of different bytes. Node's own loader/guard I/O is a private scope.
 */
export function installPortableNpmRuntimeIO() {
  if (state.owners++ === 0) {
    const original = { readFileSync: fs.readFileSync, readFile: fs.readFile, promiseRead: fs.promises.readFile,
      openSync: fs.openSync, open: fs.open, promiseOpen: fs.promises.open, createReadStream: fs.createReadStream };
    const wrappers = {
      readFileSync(input, options) {
        const target = bypassed() ? null : owned(input);
        if (!target) return original.readFileSync(input, options);
        const bytes = withPortableNpmInternalIO(() => original.readFileSync(input, rawOptions(options))); verify(target, bytes); return decode(bytes, options);
      },
      readFile(input, options, callback) {
        if (typeof options === "function") { callback = options; options = undefined; }
        const target = bypassed() ? null : owned(input);
        if (!target) return original.readFile(input, options, callback);
        return state.asyncRead.run(true, () => original.readFile(input, rawOptions(options), (error, bytes) => state.asyncRead.exit(() => {
          if (error) return callback(error);
          try { verify(target, bytes); } catch (failure) { callback(failure); return; }
          callback(null, decode(bytes, options));
        })));
      },
      async promiseRead(input, options) {
        const target = bypassed() ? null : owned(input);
        if (!target) return original.promiseRead(input, options);
        const bytes = await state.asyncRead.run(true, () => original.promiseRead(input, rawOptions(options))); verify(target, bytes); return decode(bytes, options);
      },
    };
    wrappers.createReadStream = function (input, options = {}) {
      const target = bypassed() ? null : owned(input);
      if (!target) return original.createReadStream(input, options);
      if (typeof options === "string") options = { encoding: options };
      if (options.fd !== undefined || options.fs || options.autoClose === false || options.flags && options.flags !== "r") throw new Error("Portable npm artifact stream requires the supported verified snapshot reader");
      if (target.entry.records.get(relative(target.entry.root, target.path).replaceAll(sep, "/"))?.bytes > 64 * 1024 * 1024) throw new Error("Portable npm verified stream snapshot exceeds 64 MiB; a streaming integrity provider is required");
      const bytes = withPortableNpmInternalIO(() => original.readFileSync(input)); verify(target, bytes);
      const start = options.start ?? 0, end = options.end ?? bytes.length - 1;
      if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(end) || end < -1 || end < start && bytes.length) throw new RangeError("Invalid portable npm snapshot stream range");
      const stream = Readable.from(bytes.subarray(start, end + 1), { objectMode: false, highWaterMark: options.highWaterMark, signal: options.signal });
      if (options.encoding) stream.setEncoding(options.encoding);
      Object.defineProperties(stream, { path: { value: input }, bytesRead: { value: bytes.length }, fd: { value: null }, pending: { value: false } });
      stream.close = (callback) => { stream.destroy(); if (callback) stream.once("close", callback); };
      return stream;
    };
    for (const name of ["openSync", "open"]) wrappers[name] = function (input, ...args) {
      if (!bypassed() && owned(input)) throw new Error(`Portable npm artifact ${name} requires a supported verified byte reader`);
      return original[name](input, ...args);
    };
    wrappers.promiseOpen = async function (input, ...args) {
      if (!bypassed() && owned(input)) throw new Error("Portable npm artifact FileHandle requires a supported verified byte reader");
      return original.promiseOpen(input, ...args);
    };
    for (const name of ["readFileSync", "readFile", "openSync", "open", "createReadStream"]) fs[name] = wrappers[name];
    fs.promises.readFile = wrappers.promiseRead; fs.promises.open = wrappers.promiseOpen;
    syncBuiltinESMExports();
    state.restore = () => {
      for (const name of ["readFileSync", "readFile", "openSync", "open", "createReadStream"]) if (fs[name] === wrappers[name]) fs[name] = original[name];
      if (fs.promises.readFile === wrappers.promiseRead) fs.promises.readFile = original.promiseRead;
      if (fs.promises.open === wrappers.promiseOpen) fs.promises.open = original.promiseOpen;
      syncBuiltinESMExports();
    };
  }
  const hook = registerHooks({
    resolve(specifier, context, next) { return withPortableNpmInternalIO(() => next(specifier, context)); },
    load(url, context, next) { return withPortableNpmInternalIO(() => next(url, context)); },
  });
  let disposed = false;
  return { deregister() { if (disposed) return; disposed = true; hook.deregister(); if (--state.owners === 0) { state.restore(); state.restore = null; } } };
}
