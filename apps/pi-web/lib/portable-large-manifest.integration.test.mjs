import assert from "node:assert/strict";
import { closeSync, createReadStream, createWriteStream, mkdirSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import test from "node:test";
import { createJiti } from "jiti";

test("a real large manifest is reused only while its validated bytes are unchanged", { timeout: 120_000 }, async (t) => {
  const tar = process.env.PI_OWN_LARGE_PACKAGE_TEST_TAR;
  if (!tar) return t.skip("Set PI_OWN_LARGE_PACKAGE_TEST_TAR to the isolated large-mode test bundle");
  const root = mkdtempSync(join(tmpdir(), "pi-own-large-manifest-"));
  const previous = { agent: process.env.PI_CODING_AGENT_DIR, store: process.env.PI_MODE_PACK_STORE_PATH };
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_MODE_PACK_STORE_PATH = join(root, "store.json");
  t.after(() => {
    previous.agent === undefined ? delete process.env.PI_CODING_AGENT_DIR : process.env.PI_CODING_AGENT_DIR = previous.agent;
    previous.store === undefined ? delete process.env.PI_MODE_PACK_STORE_PATH : process.env.PI_MODE_PACK_STORE_PATH = previous.store;
    const local = relative(resolve(tmpdir()), resolve(root));
    assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
    rmSync(root, { recursive: true, force: true });
  });
  const descriptor = openSync(tar, "r");
  const header = Buffer.alloc(512), prefix = Buffer.alloc(64 * 1024);
  try { assert.equal(readSync(descriptor, header, 0, header.length, 0), 512); readSync(descriptor, prefix, 0, prefix.length, 512); }
  finally { closeSync(descriptor); }
  assert.equal(header.toString("utf8", 0, 100).replace(/\0.*$/su, ""), "manifest.json");
  const size = parseInt(header.toString("ascii", 124, 136).replace(/\0.*$/su, "").trim(), 8);
  const hash = /"packageContentHash":"(sha256:[a-f0-9]{64})"/u.exec(prefix.toString("utf8"))?.[1];
  assert.ok(size > 1024 * 1024 && hash);
  const directory = join(process.env.PI_CODING_AGENT_DIR, "mode-packs", "packages", hash.slice(7));
  mkdirSync(directory, { recursive: true });
  const manifest = join(directory, "manifest.json");
  await pipeline(createReadStream(tar, { start: 512, end: 511 + size }), createWriteStream(manifest, { flags: "wx" }));
  writeFileSync(process.env.PI_MODE_PACK_STORE_PATH, JSON.stringify({ histories: { "custom.ohmygame": [{ packageContentHash: hash }] } }));
  const { readPortableModePackageManifest } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./portable-mode-pack-registry.ts");
  const first = readPortableModePackageManifest(hash);
  const second = readPortableModePackageManifest(hash);
  assert.strictEqual(second, first);
  assert.ok(Object.isFrozen(first) && Object.isFrozen(first.files) && Object.isFrozen(first.files[0]));
  const modified = openSync(manifest, "r+");
  try { writeSync(modified, Buffer.from("!"), 0, 1, 0); } finally { closeSync(modified); }
  assert.throws(() => readPortableModePackageManifest(hash));
});
