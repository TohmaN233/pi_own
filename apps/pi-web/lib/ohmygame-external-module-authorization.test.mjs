import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const { createOhMyGameExternalModuleVerifier } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./ohmygame-external-module-authorization.ts");

test("external imports follow the current project grant and hash only changed files", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-own-game-module-auth-"));
  const own = join(root, "own"), other = join(root, "other"), packageRoot = join(root, "package");
  for (const directory of [own, other, packageRoot]) mkdirSync(directory);
  t.after(() => {
    const local = relative(resolve(tmpdir()), resolve(root));
    assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
    rmSync(root, { recursive: true, force: true });
  });
  const entry = join(own, "plugin.mjs"), foreign = join(other, "plugin.mjs"), parent = join(packageRoot, "entry.mjs");
  writeFileSync(entry, "export default 1\n"); writeFileSync(foreign, "export default 2\n"); writeFileSync(parent, "export {}\n");
  const packageContentHash = `sha256:${"a".repeat(64)}`;
  let current = true;
  const scope = { packageRoot, allowedRoots: new Set([own]), assertCurrent() { if (!current) throw new Error("owner revoked"); } };
  const verifier = createOhMyGameExternalModuleVerifier(packageContentHash);
  const request = { packageContentHash, targetPath: entry, parentPath: parent };
  const first = verifier.authorize(request, scope);
  assert.equal(first.contentHash, `sha256:${createHash("sha256").update("export default 1\n").digest("hex")}`);
  assert.deepEqual(verifier.authorize(request, scope), first);
  assert.equal(verifier.stats().hashOperations, 1);
  assert.throws(() => verifier.authorize({ ...request, targetPath: foreign }, scope), /outside the current Host authorization/u);
  assert.throws(() => verifier.authorize({ ...request, parentPath: foreign }, scope), /outside the current Host authorization/u);
  assert.throws(() => verifier.authorize({ ...request, packageContentHash: `sha256:${"b".repeat(64)}` }, scope), /Invalid/u);
  const previous = statSync(entry);
  writeFileSync(entry, "export default 3\n");
  utimesSync(entry, previous.atime, previous.mtime);
  assert.notEqual(verifier.authorize(request, scope).contentHash, first.contentHash);
  assert.equal(verifier.stats().hashOperations, 2);
  current = false;
  assert.throws(() => verifier.authorize(request, scope), /owner revoked/u);
});
