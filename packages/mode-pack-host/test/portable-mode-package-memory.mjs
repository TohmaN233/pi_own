// Reproduce with node --experimental-strip-types packages/mode-pack-host/test/portable-mode-package-memory.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const argument = (name, fallback) => {
  const value = process.argv.find((item) => item.startsWith(`--${name}=`));
  const result = value ? Number(value.slice(name.length + 3)) : fallback;
  assert.ok(Number.isSafeInteger(result) && result > 0, `Invalid --${name}`);
  return result;
};
const fileCount = argument("files", 84_000), pathLength = argument("path-length", 80), repeats = argument("repeats", 2);
const archivePath = process.argv.find((item) => item.startsWith("--archive="))?.slice("--archive=".length);
const directory = mkdtempSync(join(tmpdir(), "portable-package-memory-"));
const modulePath = fileURLToPath(new URL("../src/portable-mode-package.ts", import.meta.url));
const canonicalPath = fileURLToPath(new URL("../../harness-core/src/canonical.ts", import.meta.url));
const canonicalSource = readFileSync(canonicalPath, "utf8");
const source = readFileSync(modulePath, "utf8");
const comparison = "assertDependencyGraphMatches(root.dependencyGraph, expected);";
assert.equal(source.split(comparison).length, 2, "The exact graph comparison seam changed");
const baseline = source.replace('import { contentHash }', 'import { contentHash, stableStringify }').replace(comparison,
  'if (stableStringify(root.dependencyGraph) !== stableStringify(expected)) throw new Error("Dependency graph mismatch");');
const run = (args) => {
  const result = spawnSync(process.execPath, args, { encoding: "utf8", windowsHide: true, maxBuffer: 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`Memory benchmark child failed: ${result.error?.message ?? result.stderr}`);
  return result.stdout.trim();
};
try {
  for (const [name, contents] of [["canonical-graph", baseline], ["structural-graph", source]]) {
    await build({ stdin: { contents, resolveDir: dirname(modulePath), sourcefile: modulePath, loader: "ts" },
      bundle: true, platform: "node", format: "esm", outfile: join(directory, `${name}.mjs`), logLevel: "silent",
      plugins: [{ name: "freeze-shared-hash-implementation", setup(builder) {
        builder.onLoad({ filter: /[\\/]harness-core[\\/]src[\\/]canonical\.ts$/ }, () => ({ contents: canonicalSource, loader: "ts" }));
      } }],
    });
  }
  const manifest = join(directory, "manifest.json");
  if (archivePath) {
    const archive = openSync(archivePath, "r");
    try {
      const header = Buffer.alloc(512);
      assert.equal(readSync(archive, header, 0, header.length, 0), 512);
      assert.equal(header.toString("utf8", 0, 100).replace(/\0.*$/su, ""), "manifest.json", "Expected manifest.json as the first tar entry");
      const sizeText = header.toString("ascii", 124, 136).replace(/\0.*$/su, "").trim();
      assert.match(sizeText, /^[0-7]+$/u);
      const size = Number.parseInt(sizeText, 8);
      assert.ok(Number.isSafeInteger(size) && size > 0);
      const bytes = Buffer.alloc(size);
      let read = 0;
      while (read < size) {
        const count = readSync(archive, bytes, read, size - read, 512 + read);
        assert.ok(count > 0, "The manifest tar entry ended early");
        read += count;
      }
      writeFileSync(manifest, bytes);
    } finally { closeSync(archive); }
  } else {
    const fixtureUrl = new URL("./portable-mode-package-fixture.mjs", import.meta.url).href;
    run(["--experimental-strip-types", "--input-type=module", "-e", `
      import { writeFileSync } from 'node:fs';
      import { storedPackage } from ${JSON.stringify(fixtureUrl)};
      writeFileSync(${JSON.stringify(manifest)}, JSON.stringify(storedPackage(${fileCount}, ${pathLength})));
    `]);
  }
  const measure = join(directory, "measure.mjs");
  writeFileSync(measure, `
    import { readFileSync } from 'node:fs';
    import { pathToFileURL } from 'node:url';
    const { parsePortableModePackage } = await import(pathToFileURL(process.argv[2]).href);
    global.gc();
    const input = JSON.parse(readFileSync(process.argv[3], 'utf8'));
    const before = process.memoryUsage();
    const started = performance.now();
    const parsed = parsePortableModePackage(input, { storedManifest: true });
    const elapsedMs = performance.now() - started;
    const usage = process.memoryUsage();
    console.log(JSON.stringify({ packageContentHash: parsed.packageContentHash, files: parsed.files.length,
      nodes: parsed.dependencyGraph.nodes.length, edges: parsed.dependencyGraph.edges.length,
      beforeRssMiB: before.rss / 1048576, peakRssMiB: process.resourceUsage().maxRSS / 1024,
      finalHeapMiB: usage.heapUsed / 1048576, elapsedMs }));
  `);
  const results = [];
  for (let repeat = 0; repeat < repeats; repeat++) for (const variant of ["canonical-graph", "structural-graph"]) {
    const result = JSON.parse(run(["--expose-gc", measure, join(directory, `${variant}.mjs`), manifest]));
    results.push({ variant, repeat: repeat + 1, ...result });
    console.log(JSON.stringify(results.at(-1)));
  }
  assert.equal(new Set(results.map((item) => item.packageContentHash)).size, 1, "Graph validation changed the package identity");
  const manifestBytes = readFileSync(manifest).length;
  console.log(JSON.stringify({ summary: true, node: process.version, platform: process.platform, arch: process.arch,
    manifestBytes, manifestMiB: manifestBytes / 1048576, fileCount: results[0].files,
    input: archivePath ? "first tar manifest entry only" : "synthetic", ...(archivePath ? {} : { pathLength }),
    sharedCanonicalSourceSha256: createHash("sha256").update(canonicalSource).digest("hex"),
    baseline: "Original graph stableStringify comparison with the same frozen current harness-core contentHash as the structural comparison",
  }));
} finally {
  const local = relative(resolve(tmpdir()), resolve(directory));
  assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
  rmSync(directory, { recursive: true, force: true });
}
