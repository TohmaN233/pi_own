import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const requireWeb = createRequire(join(repository, "apps", "pi-web", "package.json"));
const tar = requireWeb("tar-stream");
const MARKER = ".pi-own-source-manifest.json";
const MAX_FILES = 10_000;
const MAX_FILE_BYTES = 128 * 1024 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;

function childPath(root, path) {
  if (typeof path !== "string" || !path || path.includes("\\") || path.includes(":") || path.includes("\0") || path.startsWith("/")) {
    throw new Error(`Invalid OhMyGame archive path: ${String(path)}`);
  }
  const normalized = path.endsWith("/") ? path.slice(0, -1) : path;
  if (!normalized || normalized.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error(`Invalid OhMyGame archive path: ${path}`);
  }
  const target = resolve(root, ...normalized.split("/"));
  const local = relative(root, target);
  if (!local || isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`)) {
    throw new Error(`OhMyGame archive path escapes its output: ${path}`);
  }
  return { target, normalized };
}

async function assertNoLinks(path) {
  let cursor = resolve(path);
  for (;;) {
    try {
      if ((await lstat(cursor)).isSymbolicLink()) throw new Error(`Linked OhMyGame source path: ${cursor}`);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
}

async function digest(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function verifyPrepared(target, revision, archiveHash, manifestHash) {
  await assertNoLinks(target);
  const markerBytes = await readFile(join(target, MARKER));
  if (createHash("sha256").update(markerBytes).digest("hex") !== manifestHash) throw new Error(`Prepared OhMyGame source manifest changed: ${target}`);
  const marker = JSON.parse(markerBytes.toString("utf8"));
  if (marker.version !== 1 || marker.revision !== revision || marker.archiveSha256 !== archiveHash || !Array.isArray(marker.files)) {
    throw new Error(`Prepared OhMyGame source has a different identity: ${target}`);
  }
  const seen = new Set();
  for (const file of marker.files) {
    const { target: absolute, normalized } = childPath(target, file.path);
    if (seen.has(normalized) || !Number.isSafeInteger(file.bytes) || file.bytes < 0 || !/^[a-f0-9]{64}$/u.test(file.sha256)) {
      throw new Error(`Prepared OhMyGame source manifest is invalid: ${file.path}`);
    }
    seen.add(normalized);
    await assertNoLinks(absolute);
    const details = await lstat(absolute);
    if (!details.isFile() || details.size !== file.bytes || await digest(absolute) !== file.sha256) {
      throw new Error(`Prepared OhMyGame source changed: ${file.path}`);
    }
  }
  if (seen.size === 0 || seen.size > MAX_FILES) throw new Error("Prepared OhMyGame source manifest has an invalid file count");
}

/** Extract a pinned upstream archive into a private generated source tree. */
export async function prepareOhMyGameSource({ archive, archiveSha256, sourceManifestSha256, revision, outputRoot }) {
  if (!/^[a-f0-9]{64}$/u.test(archiveSha256) || !/^[a-f0-9]{64}$/u.test(sourceManifestSha256) || !/^[a-f0-9]{40}$/u.test(revision)) throw new Error("Invalid OhMyGame source pin");
  await assertNoLinks(archive);
  if (await digest(archive) !== archiveSha256) throw new Error("OhMyGame source archive SHA-256 does not match its pin");
  const root = resolve(outputRoot);
  await assertNoLinks(root);
  await mkdir(root, { recursive: true });
  const target = childPath(root, revision).target;
  try {
    await lstat(target);
    await verifyPrepared(target, revision, archiveSha256, sourceManifestSha256);
    console.info(`[ohmygame] verified pinned source ${revision}`);
    return target;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    // Only the target itself may be absent. A missing file in an existing tree
    // is a changed source, not permission to replace it.
    try { await lstat(target); } catch (targetError) {
      if (targetError?.code !== "ENOENT") throw targetError;
      return extractPrepared({ archive, archiveSha256, sourceManifestSha256, revision, root, target });
    }
    throw error;
  }
}

async function extractPrepared({ archive, archiveSha256, sourceManifestSha256, revision, root, target }) {
  const stage = childPath(root, `.ohmygame-${randomUUID()}.building`).target;
  await mkdir(stage);
  let completed = false;
  try {
    const files = [];
    const seen = new Set();
    let total = 0;
    const extract = tar.extract();
    extract.on("entry", (header, input, next) => {
      void (async () => {
        const { target: output, normalized } = childPath(stage, header.name);
        if (normalized === MARKER || seen.has(normalized)) throw new Error(`Duplicate or reserved OhMyGame archive entry: ${normalized}`);
        seen.add(normalized);
        if (seen.size > MAX_FILES) throw new Error("OhMyGame source archive contains too many entries");
        if (header.type === "directory") {
          await mkdir(output, { recursive: true });
          input.resume();
          await new Promise((resolveEntry, rejectEntry) => { input.once("end", resolveEntry); input.once("error", rejectEntry); });
        } else if (header.type === "file") {
          if (!Number.isSafeInteger(header.size) || header.size < 0 || header.size > MAX_FILE_BYTES) throw new Error(`Invalid OhMyGame source size: ${normalized}`);
          total += header.size;
          if (total > MAX_TOTAL_BYTES) throw new Error("OhMyGame source archive exceeds its extraction limit");
          await mkdir(dirname(output), { recursive: true });
          const hash = createHash("sha256");
          let bytes = 0;
          const measure = new Transform({ transform(chunk, _encoding, callback) { bytes += chunk.length; hash.update(chunk); callback(null, chunk); } });
          await pipeline(input, measure, createWriteStream(output, { flags: "wx", mode: header.mode & 0o777 }));
          if (bytes !== header.size) throw new Error(`OhMyGame source length changed during extraction: ${normalized}`);
          files.push({ path: normalized, bytes, sha256: hash.digest("hex") });
        } else {
          throw new Error(`Unsupported OhMyGame source entry type ${header.type}: ${normalized}`);
        }
        next();
      })().catch((error) => extract.destroy(error));
    });
    const archiveHash = createHash("sha256");
    const verifyArchive = new Transform({ transform(chunk, _encoding, callback) { archiveHash.update(chunk); callback(null, chunk); } });
    await pipeline(createReadStream(archive), verifyArchive, createGunzip(), extract);
    if (archiveHash.digest("hex") !== archiveSha256) throw new Error("OhMyGame source archive changed while extracting");
    if (files.length === 0) throw new Error("OhMyGame source archive is empty");
    files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    await writeFile(join(stage, MARKER), `${JSON.stringify({ version: 1, revision, archiveSha256, files })}\n`, { flag: "wx" });
    await verifyPrepared(stage, revision, archiveSha256, sourceManifestSha256);
    await rename(stage, target);
    completed = true;
    console.info(`[ohmygame] prepared pinned source ${revision} (${files.length} files)`);
    return target;
  } finally {
    if (!completed) {
      // The path is freshly generated beneath this exact output root; never
      // recursively remove an existing source tree or a linked directory.
      const local = relative(root, stage);
      if (!local || isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`)) throw new Error(`Unsafe OhMyGame staging cleanup: ${stage}`);
      await assertNoLinks(stage);
      if ((await readdir(root)).includes(local)) await rm(stage, { recursive: true, force: true });
    }
  }
}

async function main() {
  const pinPath = join(repository, "third_party", "ohmygame-source", "source.json");
  const pin = JSON.parse(await readFile(pinPath, "utf8"));
  if (pin.version !== 1 || pin.repository !== "https://github.com/WhiteTowerAI/ohmygame" || pin.archive !== `${pin.revision}.tar.gz`) {
    throw new Error("OhMyGame source manifest is invalid");
  }
  await prepareOhMyGameSource({
    archive: join(dirname(pinPath), pin.archive),
    archiveSha256: pin.sha256,
    sourceManifestSha256: pin.sourceManifestSha256,
    revision: pin.revision,
    outputRoot: join(repository, "apps", "pi-web", "runtime", "ohmygame-source"),
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
