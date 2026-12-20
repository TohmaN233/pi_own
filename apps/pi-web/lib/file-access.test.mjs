import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// Loaded through jiti so the module's own extensionless imports resolve the way
// the app resolves them (tsconfig moduleResolution: "bundler"); bare
// `import("./path-security.ts")` only works while that file has no imports.
async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./path-security.ts");
}

test("rejects an existing path that escapes an allowed root through a symlink", async (t) => {
  const { isExistingPathWithinRoots, isPathWithinRoots } = await loadSubject();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-file-access-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const allowed = path.join(base, "allowed");
  const outside = path.join(base, "outside");
  fs.mkdirSync(allowed);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
  const link = path.join(allowed, "link");
  fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  const target = path.join(link, "secret.txt");
  const roots = new Set([allowed]);

  assert.equal(isPathWithinRoots(target, roots), true);
  assert.equal(isExistingPathWithinRoots(target, roots), false);
});

test("rejects a `..` that climbs out beside a link's target", async (t) => {
  const { hasParentDirectorySegment, isExistingPathWithinRoots } = await loadSubject();
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-file-access-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const allowed = path.join(base, "allowed");
  const outside = path.join(base, "outside");
  fs.mkdirSync(allowed);
  fs.mkdirSync(path.join(outside, "linked"), { recursive: true });
  fs.symlinkSync(path.join(outside, "linked"), path.join(allowed, "link"), process.platform === "win32" ? "junction" : "dir");
  const roots = new Set([allowed]);

  // realpathSync reads `allowed/link/..` as `allowed`; opening it lists `outside`.
  const climb = `${allowed}${path.sep}link${path.sep}..`;
  assert.equal(isExistingPathWithinRoots(climb, roots), false);
  assert.equal(isExistingPathWithinRoots(path.join(allowed, "link"), new Set([allowed, outside])), true);

  assert.equal(hasParentDirectorySegment("/a/b/../c"), true);
  assert.equal(hasParentDirectorySegment("C:\\a\\..\\c"), true);
  assert.equal(hasParentDirectorySegment("/a/..b/c.."), false);
  if (process.platform !== "win32") assert.equal(hasParentDirectorySegment("/a/b\\..\\c"), false);
});


test("explicitly selected directories are readable before a session exists", async (t) => {
  const { createJiti } = await import("jiti");
  const { allowFileRoot, getAllowedFileRoots, isExistingFilePathAllowed } =
    await createJiti(import.meta.url).import("./file-access.ts");
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-selected-root-"));
  const selected = path.join(base, "selected");
  const sibling = path.join(base, "sibling");
  fs.mkdirSync(selected);
  fs.mkdirSync(sibling);
  const stateKeys = ["__piAllowedRootsCache", "__piAdditionalAllowedRoots", "__piSessionListCache", "__piSessionListGeneration"];
  const saved = stateKeys.map((key) => globalThis[key]);
  t.after(() => {
    stateKeys.forEach((key, index) => { globalThis[key] = saved[index]; });
    fs.rmSync(base, { recursive: true, force: true });
  });
  globalThis.__piAllowedRootsCache = undefined;
  globalThis.__piAdditionalAllowedRoots = undefined;
  globalThis.__piSessionListGeneration = 0;
  globalThis.__piSessionListCache = { data: [], ts: Date.now(), generation: 0 };
  assert.equal(isExistingFilePathAllowed(selected, await getAllowedFileRoots()), false);
  allowFileRoot(selected);
  const roots = await getAllowedFileRoots();
  assert.equal(isExistingFilePathAllowed(selected, roots), true);
  assert.equal(isExistingFilePathAllowed(sibling, roots), false);
});
