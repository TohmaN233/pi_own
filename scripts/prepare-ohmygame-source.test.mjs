import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { prepareOhMyGameSource } from "./prepare-ohmygame-source.mjs";

const requireWeb = createRequire(new URL("../apps/pi-web/package.json", import.meta.url));
const tar = requireWeb("tar-stream");
const hash = (value) => createHash("sha256").update(value).digest("hex");
const revision = "a".repeat(40);

async function fixture(t, entries) {
  const root = await mkdtemp(join(tmpdir(), "pi-own-ohmygame-source-test-"));
  t.after(async () => {
    const absolute = resolve(root);
    if (!absolute.startsWith(`${resolve(tmpdir())}${sep}`)) throw new Error("Source test directory escaped its temporary root");
    await rm(absolute, { recursive: true, force: true });
  });
  const pack = tar.pack();
  for (const entry of entries) pack.entry({ name: entry.name, type: entry.type ?? "file", ...(entry.linkname ? { linkname: entry.linkname } : {}) }, entry.content ?? "");
  pack.finalize();
  const chunks = [];
  for await (const chunk of pack) chunks.push(chunk);
  const archiveBytes = gzipSync(Buffer.concat(chunks));
  const archive = join(root, "source.tar.gz");
  await writeFile(archive, archiveBytes);
  const archiveSha256 = hash(archiveBytes);
  const files = entries.filter((entry) => !entry.type || entry.type === "file").map((entry) => {
    const content = Buffer.from(entry.content ?? "");
    return { path: entry.name, bytes: content.length, sha256: hash(content) };
  }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const sourceManifestSha256 = hash(`${JSON.stringify({ version: 1, revision, archiveSha256, files })}\n`);
  return { root, archive, archiveSha256, sourceManifestSha256, revision, outputRoot: join(root, "runtime") };
}

test("extracts the pinned source and verifies every source file on reuse", async (t) => {
  const config = await fixture(t, [{ name: "src/", type: "directory" }, { name: "src/app.js", content: "export const ready = true;\n" }]);
  const target = await prepareOhMyGameSource(config);
  assert.equal(await readFile(join(target, "src", "app.js"), "utf8"), "export const ready = true;\n");
  assert.equal(await prepareOhMyGameSource(config), target);
  await writeFile(join(target, "src", "app.js"), "changed");
  await assert.rejects(prepareOhMyGameSource(config), /source changed/);
});

test("rejects a changed archive or a forged prepared manifest", async (t) => {
  const config = await fixture(t, [{ name: "app.js", content: "original" }]);
  await assert.rejects(prepareOhMyGameSource({ ...config, archiveSha256: "0".repeat(64) }), /archive SHA-256/);
  const target = await prepareOhMyGameSource(config);
  await writeFile(join(target, ".pi-own-source-manifest.json"), "{}\n");
  await assert.rejects(prepareOhMyGameSource(config), /manifest changed/);
});

test("rejects traversal, links and duplicate files without publishing a partial tree", async (t) => {
  for (const [name, entries, expected] of [
    ["traversal", [{ name: "../outside", content: "escape" }], /Invalid OhMyGame archive path/],
    ["link", [{ name: "link", type: "symlink", linkname: "../../outside" }], /Unsupported OhMyGame source entry type/],
    ["duplicate", [{ name: "app.js", content: "first" }, { name: "app.js", content: "second" }], /Duplicate or reserved/],
  ]) {
    await t.test(name, async (subtest) => {
      const config = await fixture(subtest, entries);
      await assert.rejects(prepareOhMyGameSource(config), expected);
      assert.deepEqual(await readdir(config.outputRoot), []);
    });
  }
});
