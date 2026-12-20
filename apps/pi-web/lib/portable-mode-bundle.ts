import { createReadStream, createWriteStream, lstatSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import tar from "tar-stream";
import { stableStringify } from "../../../packages/harness-core/src/index.ts";
import { parsePortableModePackage, portableModePackageAssetHash, type PortableModePackage } from "../../../packages/mode-pack-host/src/index.ts";
import { verifyStoredPortableFile } from "./portable-mode-pack-registry";
import { preparePortableModeFileReuse } from "./portable-mode-archive-files";

const MAX_BUNDLE_FILES = 100_000;
const MAX_BUNDLE_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_PORTABLE_MODE_BUNDLE_MANIFEST_BYTES = 128 * 1024 * 1024;
const MAX_TAR_EXTENSION_BYTES = 64 * 1024;
const MAX_TAR_HEADERS = 3 * (MAX_BUNDLE_FILES + 1) + 2;
// Regular payload, manifest, aggregate extension metadata, headers and padding.
export const MAX_PORTABLE_MODE_BUNDLE_TRANSFER_BYTES = MAX_BUNDLE_BYTES
  + 2 * MAX_PORTABLE_MODE_BUNDLE_MANIFEST_BYTES + MAX_TAR_HEADERS * 1024;

function checkManifestLimits(value: unknown): void {
  const files = value && typeof value === "object" ? (value as { files?: unknown }).files : undefined;
  if (!Array.isArray(files)) throw new Error("Portable Mode Package manifest must declare files");
  if (files.length > MAX_BUNDLE_FILES) throw new Error(`Portable Mode Package exceeds ${MAX_BUNDLE_FILES} bundle files`);
  let total = 0;
  for (const file of files) {
    if (!file || !Number.isSafeInteger(file.bytes) || file.bytes < 0) throw new Error("Portable Mode Package manifest has invalid file bytes");
    if (file.bytes > MAX_BUNDLE_BYTES - total) throw new Error(`Portable Mode Package exceeds ${MAX_BUNDLE_BYTES} payload bytes`);
    total += file.bytes;
  }
}

/** Count canonical UTF-8 JSON without allocating a second large manifest first. */
function checkManifestByteLimit(value: unknown): void {
  let bytes = 1; // Writer's trailing newline.
  const seen = new Set<object>();
  const add = (count: number) => {
    bytes += count;
    if (bytes > MAX_PORTABLE_MODE_BUNDLE_MANIFEST_BYTES) throw new Error(`Portable Mode Package manifest exceeds ${MAX_PORTABLE_MODE_BUNDLE_MANIFEST_BYTES} bytes`);
  };
  const string = (text: string) => {
    add(Buffer.byteLength(text, "utf8") + 2);
    for (let index = 0; index < text.length; index++) {
      const code = text.charCodeAt(index);
      if (code === 34 || code === 92) add(1);
      else if (code < 32) add(code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 1 : 5);
      else if (code >= 0xd800 && code <= 0xdbff && text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff) index++;
      else if (code >= 0xd800 && code <= 0xdfff) add(3);
    }
  };
  const visit = (item: unknown, depth: number) => {
    if (depth > 64) throw new Error("Portable Mode Package manifest exceeds nesting limit");
    if (typeof item === "string") { string(item); return; }
    if (item === null || typeof item === "boolean" || typeof item === "number") {
      if (typeof item === "number" && !Number.isFinite(item)) throw new Error("Portable Mode Package manifest has a non-finite number");
      add(JSON.stringify(item).length); return;
    }
    if (!item || typeof item !== "object" || seen.has(item)) throw new Error("Portable Mode Package manifest must contain acyclic JSON values");
    seen.add(item);
    const entries = Array.isArray(item) ? item : Object.entries(item);
    add(2 + Math.max(0, entries.length - 1));
    for (const entry of entries) {
      if (Array.isArray(item)) visit(entry, depth + 1);
      else {
        const [key, child] = entry as [string, unknown];
        string(key); add(1); visit(child, depth + 1);
      }
    }
    seen.delete(item);
  };
  visit(value, 0);
}

/** Limit raw TAR metadata before tar-stream buffers PAX/GNU extension bodies. */
function boundedTarInput(): Transform {
  const header = Buffer.alloc(512);
  let headerBytes = 0;
  let remaining = 0;
  let received = 0;
  let headers = 0;
  let extensionBytes = 0;
  let firstPayload = true;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      try {
        received += chunk.byteLength;
        if (received > MAX_PORTABLE_MODE_BUNDLE_TRANSFER_BYTES) throw new Error(`Portable Mode Package exceeds ${MAX_PORTABLE_MODE_BUNDLE_TRANSFER_BYTES} transfer bytes`);
        let offset = 0;
        while (offset < chunk.length) {
          if (remaining) {
            const count = Math.min(remaining, chunk.length - offset);
            remaining -= count;
            offset += count;
            continue;
          }
          const count = Math.min(512 - headerBytes, chunk.length - offset);
          chunk.copy(header, headerBytes, offset, offset + count);
          headerBytes += count;
          offset += count;
          if (headerBytes !== 512) continue;
          headerBytes = 0;
          if (++headers > MAX_TAR_HEADERS) throw new Error("Portable Mode Package exceeds TAR header limit");
          if (header.every((byte) => byte === 0)) continue;
          let size = 0;
          if (header[124]! & 0x80) {
            if (header[124]! & 0x40) throw new Error("Portable Mode Package has a negative TAR size");
            size = header[124]! & 0x3f;
            for (let index = 125; index < 136; index++) {
              size = size * 256 + header[index]!;
              if (!Number.isSafeInteger(size) || size > MAX_BUNDLE_BYTES) throw new Error("Portable Mode Package exceeds TAR entry size limit");
            }
          } else {
            const octal = header.subarray(124, 136).toString("ascii").replace(/\0.*$/u, "").trim();
            if (!/^[0-7]*$/u.test(octal)) throw new Error("Portable Mode Package has an invalid TAR size");
            size = octal ? Number.parseInt(octal, 8) : 0;
            if (size > MAX_BUNDLE_BYTES) throw new Error("Portable Mode Package exceeds TAR entry size limit");
          }
          if ([0x78, 0x67, 0x4c, 0x4b, 0x4e].includes(header[156]!)) {
            extensionBytes += size;
            if (size > MAX_TAR_EXTENSION_BYTES || extensionBytes > MAX_PORTABLE_MODE_BUNDLE_MANIFEST_BYTES) throw new Error("Portable Mode Package exceeds TAR extension metadata limit");
          } else if (firstPayload) {
            firstPayload = false;
            if (size > MAX_PORTABLE_MODE_BUNDLE_MANIFEST_BYTES) throw new Error(`Portable Mode Package must begin with manifest.json of at most ${MAX_PORTABLE_MODE_BUNDLE_MANIFEST_BYTES} bytes`);
          }
          remaining = Math.ceil(size / 512) * 512;
        }
        callback(null, chunk);
      } catch (error) { callback(error instanceof Error ? error : new Error(String(error))); }
    },
  });
}

/** Version 1 wire format: uncompressed TAR, metadata-only manifest first,
 * followed by exactly its declared local files. Large files stay streamed. */
export async function writePortableModeBundle(
  archive: PortableModePackage,
  sources: ReadonlyMap<string, { file: string } | { bytes: Buffer }>,
  destination: string,
): Promise<void> {
  checkManifestLimits(archive);
  checkManifestByteLimit(archive);
  const manifest = parsePortableModePackage(archive, { storedManifest: true });
  const serialized = `${stableStringify(manifest)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > MAX_PORTABLE_MODE_BUNDLE_MANIFEST_BYTES) throw new Error(`Portable Mode Package manifest exceeds ${MAX_PORTABLE_MODE_BUNDLE_MANIFEST_BYTES} bytes`);
  const manifestBytes = Buffer.from(serialized, "utf8");
  const pack = tar.pack();
  const output = pipeline(pack, boundedTarInput(), createWriteStream(destination, { flags: "wx" }));
  let outputError: unknown;
  void output.catch((error) => { outputError = error; }); // Awaited below too.
  const bufferedEntry = (name: string, bytes: Buffer) => new Promise<void>((done, fail) => {
    if (outputError) { fail(outputError); return; }
    const failed = (error: Error) => { pack.removeListener("error", failed); fail(error); };
    pack.once("error", failed);
    try {
      pack.entry({ name, size: bytes.byteLength, mtime: new Date(0) }, bytes, (error) => {
        pack.removeListener("error", failed);
        if (error) fail(error); else done();
      });
    } catch (error) { pack.removeListener("error", failed); fail(error); }
  });
  try {
    await bufferedEntry("manifest.json", manifestBytes);
    for (const file of manifest.files) {
      const source = sources.get(file.path);
      if (!source) throw new Error(`Portable Mode Package source is missing: ${file.path}`);
      if ("file" in source) {
        verifyStoredPortableFile(source.file, file.bytes, file.contentHash);
        await pipeline(createReadStream(source.file), pack.entry({ name: file.path, size: file.bytes, mtime: new Date(0) }));
      } else {
        if (source.bytes.byteLength !== file.bytes || portableModePackageAssetHash(source.bytes) !== file.contentHash) {
          throw new Error(`Portable Mode Package source is tampered: ${file.path}`);
        }
        await bufferedEntry(file.path, source.bytes);
      }
    }
    pack.finalize();
    await output;
  } catch (error) {
    pack.destroy(error instanceof Error ? error : new Error(String(error)));
    try { await output; } catch { /* preserve the original cause */ }
    throw outputError ?? error;
  }
}

/** Extract into a fresh private directory. The first entry must supply the
 * complete dependency graph, and no extra paths or link types are accepted. */
export async function readPortableModeBundle(input: NodeJS.ReadableStream, destination: string, { reuseInstalledFiles = false } = {}): Promise<PortableModePackage> {
  const extract = tar.extract();
  const manifestBox: { value: PortableModePackage | null } = { value: null };
  let reuse: ReturnType<typeof preparePortableModeFileReuse> | undefined;
  const remainingFiles = new Map<string, PortableModePackage["files"][number]>();
  const directories = new Set<string>();
  const root = resolve(destination);
  mkdirSync(root, { recursive: true });
  const rootInfo = lstatSync(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error("Portable Mode Package destination must be a private regular directory");
  directories.add(root);
  let totalBytes = 0;
  extract.on("entry", (header, stream, next) => {
    void (async () => {
      if (header.type !== "file") throw new Error(`Portable Mode Package has unsupported TAR entry: ${header.name}`);
      if (!manifestBox.value) {
        if (header.name !== "manifest.json" || typeof header.size !== "number" || !Number.isSafeInteger(header.size) || header.size < 0 || header.size > MAX_PORTABLE_MODE_BUNDLE_MANIFEST_BYTES) {
          throw new Error(`Portable Mode Package must begin with manifest.json of at most ${MAX_PORTABLE_MODE_BUNDLE_MANIFEST_BYTES} bytes`);
        }
        const bytes = Buffer.allocUnsafe(header.size);
        let offset = 0;
        for await (const chunk of stream) {
          const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (part.length > bytes.length - offset) throw new Error("Portable Mode Package manifest exceeds its declared size");
          part.copy(bytes, offset);
          offset += part.length;
        }
        if (offset !== bytes.length) throw new Error("Portable Mode Package manifest is truncated");
        const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)) as unknown;
        checkManifestLimits(raw);
        manifestBox.value = parsePortableModePackage(raw, { storedManifest: true });
        if (reuseInstalledFiles) reuse = preparePortableModeFileReuse(manifestBox.value);
        for (const file of manifestBox.value.files) remainingFiles.set(file.path, file);
        next();
        return;
      }
      const file = remainingFiles.get(header.name);
      if (!file || header.size !== file.bytes) throw new Error(`Portable Mode Package has unexpected or duplicate file: ${header.name}`);
      remainingFiles.delete(header.name);
      totalBytes += file.bytes;
      if (totalBytes > MAX_BUNDLE_BYTES) throw new Error("Portable Mode Package exceeds byte limit");
      const target = join(root, ...file.path.split("/"));
      const parents: string[] = [];
      for (let parent = dirname(target); !directories.has(parent); parent = dirname(parent)) parents.push(parent);
      for (const parent of parents.reverse()) {
        try { mkdirSync(parent); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
        const info = lstatSync(parent);
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Portable Mode Package path traverses a link: ${parent}`);
        directories.add(parent);
      }
      if (reuse?.link(file, target)) {
        const digest = createHash("sha256");
        let incomingBytes = 0;
        for await (const chunk of stream) { digest.update(chunk); incomingBytes += chunk.length; }
        if (incomingBytes !== file.bytes || `sha256:${digest.digest("hex")}` !== file.contentHash) {
          throw new Error(`Portable Mode Package file is tampered: ${file.path}`);
        }
      } else {
        await pipeline(stream, createWriteStream(target, { flags: "wx" }));
        verifyStoredPortableFile(target, file.bytes, file.contentHash);
        reuse?.remember(file, target);
      }
      next();
    })().catch((error) => extract.destroy(error instanceof Error ? error : new Error(String(error))));
  });
  await pipeline(input, boundedTarInput(), extract);
  if (!manifestBox.value || remainingFiles.size) throw new Error("Portable Mode Package payload is incomplete");
  return manifestBox.value;
}
