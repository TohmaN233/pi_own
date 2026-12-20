import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { startIsolatedGameFrontend } from "../../../mode-packs/ohmygame/frontend-bridge/isolated-server.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createOhMyGameFrontendHost } = await jiti.import("./ohmygame-frontend-host.ts");
const { releasePortableFrontendOwner, releasePortableFrontendSession } = await jiti.import("./portable-frontend-session-registry.ts");

test("Host frontend launches stay session-bound and reuse their persisted origin after closure", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-own-game-frontend-host-"));
  const frontendRoot = join(root, "frontend"), dataDirectory = join(root, "data");
  mkdirSync(join(frontendRoot, "assets"), { recursive: true });
  const contents = {
    "index.html": '<script type="module" src="./assets/pi-own-game-isolation.js" data-upstream-entry="./assets/main.js"></script>',
    "assets/pi-own-game-isolation.js": "export {};",
  };
  const assets = Object.entries(contents).map(([path, content]) => {
    const bytes = Buffer.from(content);
    writeFileSync(join(frontendRoot, ...path.split("/")), bytes);
    return { path, bytes: bytes.length, contentHash: `sha256:${createHash("sha256").update(bytes).digest("hex")}` };
  });
  const sessionId = randomUUID(), packageContentHash = `sha256:${"a".repeat(64)}`;
  const scope = { sessionId, packageContentHash, snapshotId: "snapshot-a", parentOrigin: "http://127.0.0.1:30141" };
  const identity = () => ({ sessionId, snapshotId: scope.snapshotId, runtimeId: "ohmygame", requestId: randomUUID() });
  let active = true;
  const options = { frontendRoot, dataDirectory, packageContentHash, assets, start: startIsolatedGameFrontend,
    authorize: async (current) => active && current.sessionId === sessionId && current.snapshotId === scope.snapshotId,
    dispatch: async (current, _request, path) => Response.json({ owner: current.sessionId, path }) };
  t.after(async () => {
    active = false;
    await releasePortableFrontendOwner(sessionId);
    const local = relative(resolve(tmpdir()), resolve(root));
    assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
    rmSync(root, { recursive: true, force: true });
  });
  const firstId = identity();
  const first = await createOhMyGameFrontendHost(options).open(firstId, scope, new AbortController().signal);
  assert.equal((await fetch(first.url)).status, 200);
  const response = await fetch(`${first.origin}/api/ohmygame/gateway/projects`, { headers: { "x-pi-own-game-context": first.token, origin: first.origin } });
  assert.deepEqual(await response.json(), { owner: sessionId, path: "/projects" });
  await releasePortableFrontendSession(firstId, first.token);
  const secondId = identity();
  const second = await createOhMyGameFrontendHost(options).open(secondId, scope, new AbortController().signal);
  assert.equal(second.origin, first.origin, "the stable port is reused after the first isolated server closed");
  assert.equal((await fetch(`${second.origin}/api/ohmygame/gateway/projects`, { headers: { "x-pi-own-game-context": first.token, origin: second.origin } })).status, 403);
  active = false;
  assert.equal((await fetch(`${second.origin}/api/ohmygame/gateway/projects`, { headers: { "x-pi-own-game-context": second.token, origin: second.origin } })).status, 403);
  await releasePortableFrontendSession(secondId, second.token);

  active = true;
  const upgradedHash = `sha256:${"b".repeat(64)}`;
  const upgradedScope = { sessionId, packageContentHash: upgradedHash, snapshotId: "snapshot-b", parentOrigin: scope.parentOrigin };
  const upgradedId = { sessionId, snapshotId: upgradedScope.snapshotId, runtimeId: "ohmygame", requestId: randomUUID() };
  const upgradedHost = createOhMyGameFrontendHost({
    ...options,
    packageContentHash: upgradedHash,
    authorizedPredecessorHashes: [packageContentHash],
    authorize: async (current) => active && current.sessionId === sessionId && current.snapshotId === upgradedScope.snapshotId,
  });
  const upgraded = await upgradedHost.open(upgradedId, upgradedScope, new AbortController().signal);
  assert.equal(upgraded.origin, first.origin, "authorized upgraded package inherits predecessor isolated storage origin");
  assert.equal(upgradedHost.originForSession(sessionId), first.origin);
  await releasePortableFrontendSession(upgradedId, upgraded.token);
  assert.equal(upgradedHost.originForSession(sessionId), undefined);
});
