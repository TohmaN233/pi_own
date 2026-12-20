import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

test("portable frontend serves only the individually verified asset", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-own-frontend-asset-"));
  t.after(() => { const local = relative(resolve(tmpdir()), resolve(root));
    assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
    rmSync(root, { recursive: true, force: true }); });
  mkdirSync(join(root, "frontend"));
  const content = Buffer.from("export const value = 1;\n"), path = "frontend/index.js";
  writeFileSync(join(root, path), content);
  const record = { path, bytes: content.length, contentHash: `sha256:${createHash("sha256").update(content).digest("hex")}` };
  const snapshot = { resourceSnapshotId: "snap", packageContentHash: "sha256:package" };
  const archive = { packageContentHash: snapshot.packageContentHash, frontend: { assets: [record] }, files: [record] };
  const { findPortableModeIntegrityFile } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./portable-mode-pack-registry.ts");
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true, virtualModules: {
    "@/lib/startup-mode-admission": { assertStartupModeSelection() {} },
    "@/lib/rpc-manager": { getLiveModePackSnapshot: () => snapshot },
    "@/lib/portable-mode-pack-registry": { findPortableModeIntegrityFile, activePortableModePackageManifestForSnapshot: () => archive, portableModePackageDirectory: () => root },
  } });
  const { GET } = await jiti.import("../app/api/mode-packs/frontend/[sessionId]/[snapshotId]/[nonce]/[...asset]/route.ts");
  const context = { params: Promise.resolve({ sessionId: "owner", snapshotId: "snap", nonce: "nonce", asset: ["frontend", "index.js"] }) };
  const response = await GET(new Request("http://localhost/"), context);
  assert.equal(response.status, 200); assert.equal(await response.text(), content.toString());
  assert.match(response.headers.get("Content-Security-Policy"), /sandbox/u);
  writeFileSync(join(root, path), Buffer.from("export const value = 2;\n"));
  const tampered = await GET(new Request("http://localhost/"), context);
  assert.equal(tampered.status, 400);
  assert.match((await tampered.json()).error, /tampered/u);
});
