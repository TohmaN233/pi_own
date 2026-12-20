import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, createReadStream, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createJiti } from "jiti";
import tar from "tar-stream";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { readPortableModeBundle, writePortableModeBundle, MAX_PORTABLE_MODE_BUNDLE_MANIFEST_BYTES, MAX_PORTABLE_MODE_BUNDLE_TRANSFER_BYTES } = await jiti.import("./portable-mode-bundle.ts");
const { createStoredPortableModePackage } = await jiti.import("../../../packages/mode-pack-host/src/portable-mode-package.ts");
const hash = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const empty = Buffer.alloc(0);

function directory(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-own-bundle-test-"));
  t.after(() => {
    const target = realpathSync(root);
    const local = relative(realpathSync(tmpdir()), target);
    assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
    rmSync(target, { recursive: true, force: true });
  });
  return root;
}

function archive(files = [{ path: "assets/hello.txt", contentHash: hash(Buffer.from("hello")), bytes: 5 }], withRuntime = false) {
  return createStoredPortableModePackage({
    definition: { version: 1, modePackId: "custom.bundle", revision: 1, title: "Bundle", description: "Bundle test", category: "general", role: "general", runtimeMode: "general", provider: null, model: null, thinkingLevel: "medium", externalKnowledgePolicy: "allow", courseRequired: false, tools: [], components: [], systemPrompt: "Test", instructions: [] },
    resources: [], frontend: null, projectCapabilities: [], targetPlatform: { os: process.platform, arch: process.arch }, externalDependencies: [], files,
    ...(withRuntime ? { runtimeAssets: ["harness", "route-validation"].map((kind) => ({ kind, id: "test", version: "1.0.0", entry: files[0].path, contentHash: files[0].contentHash, files: files.map((file) => file.path) })) } : {}),
  });
}

function rawTar(entries) {
  const pack = tar.pack();
  void (async () => {
    for (const entry of entries) await new Promise((resolve, reject) => pack.entry(entry.header ?? { name: entry.name, size: entry.bytes.length }, entry.bytes, (error) => error ? reject(error) : resolve()));
    pack.finalize();
  })().catch((error) => pack.destroy(error));
  return pack;
}

function manifestEntry(value) { return { name: "manifest.json", bytes: Buffer.from(JSON.stringify(value)) }; }

test("old small TARs round-trip and stream failures retain their real cause", async (t) => {
  const root = directory(t);
  const value = archive();
  const target = join(root, "small.tar");
  await writePortableModeBundle(value, new Map([[value.files[0].path, { bytes: Buffer.from("hello") }]]), target);
  const output = join(root, "output"); mkdirSync(output);
  const imported = await readPortableModeBundle(createReadStream(target), output);
  assert.equal(imported.packageContentHash, value.packageContentHash);
  assert.equal(readFileSync(join(output, value.files[0].path), "utf8"), "hello");
  const failed = new Readable({ read() { this.destroy(new Error("source disconnected")); } });
  await assert.rejects(readPortableModeBundle(failed, output), /source disconnected/u);
});

test("canonical UTF-8 metadata retains escaped characters and unpaired surrogates", async (t) => {
  const root = directory(t);
  const original = archive();
  const description = "汉字 😀 \"quoted\" \\ \n \u0000 \ud800";
  const value = createStoredPortableModePackage({ ...original, definition: { ...original.definition, description } });
  const file = join(root, "unicode.tar");
  await writePortableModeBundle(value, new Map([[value.files[0].path, { bytes: Buffer.from("hello") }]]), file);
  const output = join(root, "output"); mkdirSync(output);
  const imported = await readPortableModeBundle(createReadStream(file), output);
  assert.equal(imported.definition.description, description);
});

test("82,000 real TAR files with the full dependency graph exceed the old metadata limit", { timeout: 240_000 }, async (t) => {
  const root = directory(t);
  const digest = hash(empty);
  let value = archive(Array.from({ length: 82_000 }, (_, index) => ({ path: `module-runtime/upstream/node_modules/@fixture/package-${index % 1024}/dist/source-file-${index}.mjs`, contentHash: digest, bytes: 0 })), true);
  const manifestBytes = Buffer.byteLength(JSON.stringify(value));
  assert.ok(manifestBytes > 4 * 1024 * 1024);
  assert.ok(manifestBytes < MAX_PORTABLE_MODE_BUNDLE_MANIFEST_BYTES);
  const expected = value.packageContentHash;
  let sources = new Map(value.files.map((file) => [file.path, { bytes: empty }]));
  const target = join(root, "large.tar");
  await writePortableModeBundle(value, sources, target);
  value = null;
  sources = null;
  const output = join(root, "large"); mkdirSync(output);
  const imported = await readPortableModeBundle(createReadStream(target), output);
  assert.equal(imported.files.length, 82_000);
  assert.equal(imported.packageContentHash, expected);
  assert.equal(statSync(join(output, imported.files.at(-1).path)).size, 0);
  t.diagnostic(JSON.stringify({ files: imported.files.length, manifestBytes, tarBytes: statSync(target).size, peakRssBytes: process.resourceUsage().maxRSS * 1024 }));
});

test("the explicit isolated large package verifies every streamed file without executing its runtime", { skip: !process.env.PI_TEST_LARGE_MODE_BUNDLE, timeout: 600_000 }, async (t) => {
  const root = directory(t);
  const output = join(root, "payload"); mkdirSync(output);
  const target = resolve(process.env.PI_TEST_LARGE_MODE_BUNDLE);
  assert.ok(statSync(target).isFile());
  const imported = await readPortableModeBundle(createReadStream(target, { signal: t.signal }), output);
  assert.ok(imported.files.length >= 82_000);
  t.diagnostic(JSON.stringify({ files: imported.files.length, payloadBytes: imported.files.reduce((sum, file) => sum + file.bytes, 0), tarBytes: statSync(target).size, peakRssBytes: process.resourceUsage().maxRSS * 1024 }));
});

test("the real large manifest has an independent fresh-process memory probe", { skip: !process.env.PI_TEST_LARGE_MODE_BUNDLE, timeout: 120_000 }, async (t) => {
  const root = directory(t), target = resolve(process.env.PI_TEST_LARGE_MODE_BUNDLE);
  const descriptor = openSync(target, "r"), header = Buffer.alloc(512);
  try { assert.equal(readSync(descriptor, header, 0, 512, 0), 512); } finally { closeSync(descriptor); }
  assert.equal(header.subarray(0, 100).toString("utf8").replace(/\0.*$/u, ""), "manifest.json");
  const size = Number.parseInt(header.subarray(124, 136).toString("ascii").replace(/\0.*$/u, "").trim(), 8);
  assert.ok(size > 4 * 1024 * 1024 && size <= MAX_PORTABLE_MODE_BUNDLE_MANIFEST_BYTES);
  const prefixEnd = 512 + Math.ceil(size / 512) * 512 - 1;
  await assert.rejects(readPortableModeBundle(createReadStream(target, { start: 0, end: prefixEnd, signal: t.signal }), root), /payload is incomplete/u);
  t.diagnostic(JSON.stringify({ manifestBytes: size, peakRssBytes: process.resourceUsage().maxRSS * 1024 }));
});

test("manifest/file/payload limits reject both writer and actual TAR input", async (t) => {
  const root = directory(t);
  const value = archive();
  const invalid = [
    { ...value, files: Array.from({ length: 100_001 }, () => value.files[0]) },
    { ...value, files: [{ ...value.files[0], bytes: 2 * 1024 * 1024 * 1024 + 1 }] },
    { ...value, files: [{ ...value.files[0], bytes: -1 }] },
    { ...value, files: [{ ...value.files[0], bytes: Number.MAX_SAFE_INTEGER }] },
    { ...value, files: [{ ...value.files[0], bytes: 2 * 1024 * 1024 * 1024 }, { ...value.files[0], path: "assets/second", bytes: 1 }] },
  ];
  for (const [index, manifest] of invalid.entries()) {
    const target = join(root, `invalid-${index}.tar`);
    await assert.rejects(writePortableModeBundle(manifest, new Map(), target), /bundle files|payload bytes|invalid file bytes/u);
    assert.equal(existsSync(target), false);
    const output = join(root, `invalid-${index}`); mkdirSync(output);
    await assert.rejects(readPortableModeBundle(rawTar([manifestEntry(manifest)]), output), /bundle files|payload bytes|invalid file bytes/u);
  }
  const oversized = { ...value, definition: { ...value.definition, description: "x".repeat(MAX_PORTABLE_MODE_BUNDLE_MANIFEST_BYTES) } };
  const destination = join(root, "oversized.tar");
  await assert.rejects(writePortableModeBundle(oversized, new Map(), destination), /manifest exceeds/u);
  assert.equal(existsSync(destination), false);
  assert.ok(MAX_PORTABLE_MODE_BUNDLE_TRANSFER_BYTES > 2 * 1024 * 1024 * 1024 + MAX_PORTABLE_MODE_BUNDLE_MANIFEST_BYTES + 100_000 * 1024);
});

test("TAR duplicate, extra, missing, linked, changed-size and tampered payloads fail", async (t) => {
  const root = directory(t);
  const value = archive();
  const file = { name: value.files[0].path, bytes: Buffer.from("hello") };
  const invalid = [
    [manifestEntry(value), file, file],
    [manifestEntry(value), { name: "extra.txt", bytes: empty }],
    [manifestEntry(value)],
    [manifestEntry(value), { header: { name: file.name, type: "symlink", linkname: "../outside" }, bytes: empty }],
    [manifestEntry(value), { name: file.name, bytes: Buffer.from("shorter!") }],
    [manifestEntry(value), { name: file.name, bytes: Buffer.from("other") }],
  ];
  for (const [index, entries] of invalid.entries()) {
    const output = join(root, `bad-${index}`); mkdirSync(output);
    await assert.rejects(readPortableModeBundle(rawTar(entries), output), /unexpected|duplicate|incomplete|unsupported|tampered/u);
  }
  for (const path of ["../outside", "/outside", "C:/outside", "a/../outside", "a\\outside"]) {
    const output = join(root, `path-${Math.random()}`); mkdirSync(output);
    await assert.rejects(readPortableModeBundle(rawTar([manifestEntry({ ...value, files: [{ ...value.files[0], path }] })]), output), /canonical relative/u);
  }
  const duplicate = join(root, "duplicate-manifest"); mkdirSync(duplicate);
  await assert.rejects(readPortableModeBundle(rawTar([manifestEntry({ ...value, files: [...value.files, ...value.files] })]), duplicate), /duplicate file path/u);
});

test("manifest header size and TAR extension metadata are bounded before body buffering", async (t) => {
  const root = directory(t);
  const headers = await import("tar-stream/headers.js");
  for (const [index, header] of [
    { name: "manifest.json", size: MAX_PORTABLE_MODE_BUNDLE_MANIFEST_BYTES + 1, type: "file" },
    { name: "PaxHeader", size: 64 * 1024 + 1, type: "pax-header" },
  ].entries()) {
    const output = join(root, `header-${index}`); mkdirSync(output);
    const bytes = headers.default.encode({ mode: 0o644, uid: 0, gid: 0, mtime: new Date(0), ...header });
    await assert.rejects(readPortableModeBundle(Readable.from([bytes]), output), /manifest.json of at most|extension metadata limit/u);
  }
});

test("writer reports a bounded TAR extension failure while a buffered entry is backpressured", { timeout: 10_000 }, async (t) => {
  const root = directory(t);
  const path = `assets/${"a".repeat(70_000)}`;
  const value = archive([{ path, bytes: 0, contentHash: hash(empty) }]);
  await assert.rejects(writePortableModeBundle(value, new Map([[path, { bytes: empty }]]), join(root, "long.tar")), /TAR extension metadata limit/u);
});

test("extraction refuses a pre-existing directory link and preserves its external target", async (t) => {
  const root = directory(t);
  const output = join(root, "output"), outside = join(root, "outside"); mkdirSync(output); mkdirSync(outside);
  symlinkSync(outside, join(output, "assets"), process.platform === "win32" ? "junction" : "dir");
  const value = archive();
  await assert.rejects(readPortableModeBundle(rawTar([manifestEntry(value), { name: value.files[0].path, bytes: Buffer.from("hello") }]), output), /traverses a link/u);
  assert.equal(existsSync(join(outside, "hello.txt")), false);
});
