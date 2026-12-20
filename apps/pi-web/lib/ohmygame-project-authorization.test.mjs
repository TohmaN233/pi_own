import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const { authorizeOhMyGameProject, authorizeOhMyGameLegacyTranscript } = await createJiti(import.meta.url).import("./ohmygame-project-authorization.ts");

function fixture(fn) {
  const directory = mkdtempSync(join(tmpdir(), "pi-own-game-project-auth-"));
  try {
    const dataDirectory = join(directory, "data");
    const projectDirectory = join(dataDirectory, "projects", "project-1");
    const managed = join(projectDirectory, "workspace");
    const external = join(directory, "selected");
    const forbidden = join(directory, "forbidden");
    for (const path of [managed, external, forbidden]) mkdirSync(path, { recursive: true });
    const record = (workspacePath) => writeFileSync(join(projectDirectory, "project.json"), JSON.stringify({ version: 2, id: "project-1", ...(workspacePath ? { workspacePath } : {}) }));
    const allowed = new Set();
    const authorize = (workspacePath) => authorizeOhMyGameProject({ dataDirectory, projectId: "project-1", claimedWorkspacePath: workspacePath, allowedRoots: () => allowed });
    record();
    fn({ directory, managed, external, forbidden, record, allowed, authorize });
  } finally {
    if (!resolve(directory).startsWith(`${resolve(tmpdir())}${sep}`)) throw new Error("Unsafe game project authorization test cleanup");
    rmSync(directory, { recursive: true, force: true });
  }
}

test("a managed project uses its actual daemon-owned record rather than the owner's cwd", () => fixture(({ managed, external, authorize }) => {
  const grant = authorize(managed);
  assert.equal(grant.workspacePath, realpathSync(managed));
  grant.assertCurrent();
  assert.throws(() => authorize(external), /does not match/u);
}));

test("external projects require Host roots and are revalidated on change or revocation", () => fixture(({ external, forbidden, record, allowed, authorize }) => {
  record(external);
  assert.throws(() => authorize(external), /outside Host-authorized roots/u);
  allowed.add(external);
  const grant = authorize(external);
  grant.assertCurrent();
  allowed.clear();
  assert.throws(() => grant.assertCurrent(), /outside Host-authorized roots/u);
  allowed.add(external);
  allowed.add(forbidden);
  record(forbidden);
  assert.throws(() => grant.assertCurrent(), /changed after authorization/u);
}));

test("project paths cannot be supplied by a forged identity or redirected through a link", () => fixture(({ directory, managed, forbidden, record, allowed, authorize }) => {
  assert.throws(() => authorizeOhMyGameProject({ dataDirectory: join(directory, "data"), projectId: "../forbidden", claimedWorkspacePath: managed, allowedRoots: () => allowed }), /Invalid/u);
  const link = join(directory, "selected-link");
  symlinkSync(forbidden, link, "junction");
  allowed.add(managed);
  record(link);
  assert.throws(() => authorize(link), /outside Host-authorized roots/u);
}));

test("legacy setup imports are restricted to the exact project's setup and keep the source readable", () => fixture(({ directory, external, record, allowed, authorize }) => {
  const dataDirectory = join(directory, "data");
  const setup = join(dataDirectory, "plugin-setup", "setup-1");
  const workspace = join(setup, "workspace");
  const sessions = join(setup, "sessions");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(sessions, { recursive: true });
  const sourcePath = join(sessions, "session-1.jsonl");
  writeFileSync(sourcePath, "fixture\n");
  record(workspace);
  assert.equal(authorize(workspace).workspacePath, realpathSync(workspace));
  const grant = authorizeOhMyGameLegacyTranscript({ dataDirectory, projectId: "project-1", sourcePath, allowedRoots: () => allowed });
  assert.equal(grant.sourcePath, realpathSync(sourcePath));
  grant.assertCurrent();
  assert.throws(() => authorizeOhMyGameLegacyTranscript({ dataDirectory, projectId: "project-1", sourcePath: join(external, "other.jsonl"), allowedRoots: () => allowed }), /outside its plugin setup/u);
  record(external);
  allowed.add(external);
  assert.throws(() => grant.assertCurrent(), /does not match|changed after authorization/u);
}));
