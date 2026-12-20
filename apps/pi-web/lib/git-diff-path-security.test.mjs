import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });

test("the diff endpoint refuses an existing target behind an outside junction", async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-git-diff-route-"));
  const previous = globalThis.__piAllowedRootsCache;
  t.after(() => { globalThis.__piAllowedRootsCache = previous; rmSync(root, { recursive: true, force: true }); });
  const allowed = join(root, "repository"), outside = join(root, "outside"); mkdirSync(allowed); mkdirSync(outside);
  writeFileSync(join(outside, "secret.txt"), "private");
  const link = join(allowed, "linked"); symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  globalThis.__piAllowedRootsCache = { roots: new Set([allowed]), expiresAt: Date.now() + 60000 };
  const { GET } = await jiti.import("../app/api/git/diff/route.ts");
  const { NextRequest } = await import("next/server.js");
  const query = new URLSearchParams({ cwd: allowed, path: join(link, "secret.txt") });
  const response = await GET(new NextRequest(`http://127.0.0.1:30141/api/git/diff?${query}`));
  assert.equal(response.status, 403);
});

test("diff targets stay inside authorized real paths, including deleted files", async t => {
  const { isDiffTargetWithinRoots } = await jiti.import("./git-diff-path-security.ts");
  const root = mkdtempSync(join(tmpdir(), "pi-git-diff-boundary-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const allowed = join(root, "repository"), outside = join(root, "outside");
  mkdirSync(allowed); mkdirSync(outside);
  writeFileSync(join(allowed, "local.txt"), "local");
  writeFileSync(join(outside, "secret.txt"), "private");
  const link = join(allowed, "linked");
  symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  const roots = new Set([allowed]);
  assert.equal(isDiffTargetWithinRoots(join(allowed, "local.txt"), roots), true);
  assert.equal(isDiffTargetWithinRoots(join(allowed, "deleted", "file.txt"), roots), true);
  assert.equal(isDiffTargetWithinRoots(join(link, "secret.txt"), roots), false);
  assert.equal(isDiffTargetWithinRoots(join(link, "missing.txt"), roots), false);
  assert.equal(isDiffTargetWithinRoots(`${link}${sep}..${sep}secret.txt`, roots), false);
});
