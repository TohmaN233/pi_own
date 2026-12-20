import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { OhMyGameSessionBroker, readOhMyGameOwnerBindings } = await jiti.import("./ohmygame-session-broker.ts");
const { authorizeOhMyGameProject } = await jiti.import("./ohmygame-project-authorization.ts");
const { OhMyGameLazyProjectAuthority, OhMyGameLegacyWorkspaceConflict } = await jiti.import("./ohmygame-lazy-project-authority.ts");
const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"];
const packageContentHash = `sha256:${"a".repeat(64)}`;

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-own-lazy-authority-"));
  t.after(async () => {
    const relative = path.relative(os.tmpdir(), root);
    assert.ok(relative && !path.isAbsolute(relative) && !relative.startsWith(".."));
    await rm(root, { recursive: true, force: true });
  });
  const dataDirectory = path.join(root, "data"), sourceRoot = path.join(root, "source");
  const ownerA = path.join(root, "owner-a"), ownerB = path.join(root, "owner-b");
  for (const dir of [path.join(dataDirectory, "projects"), path.join(sourceRoot, "plugins"), ownerA, ownerB]) await mkdir(dir, { recursive: true });
  const snapshot = { profileId: "game", packageContentHash, resourceSnapshotId: "snapshot-1" };
  const scopes = new Map([["owner-a", { ownerSessionId: "owner-a", ownerWorkspacePath: ownerA, workspacePath: ownerA, resourceSnapshot: snapshot }],
    ["owner-b", { ownerSessionId: "owner-b", ownerWorkspacePath: ownerB, workspacePath: ownerB, resourceSnapshot: snapshot }]]);
  const active = new Map([["owner-a", true], ["owner-b", true]]), witnesses = new Map([["owner-a", {}], ["owner-b", {}]]);
  const roots = new Map([["owner-a", new Set([ownerA])], ["owner-b", new Set([ownerB])]]);
  const approval = new Map(), setupApproval = new Map(), jobs = new Map(), recoveries = new Map();
  const assertOwner = (scope) => {
    const original = scopes.get(scope.ownerSessionId);
    if (!active.get(scope.ownerSessionId) || !original || scope.ownerWorkspacePath !== original.ownerWorkspacePath
      || scope.resourceSnapshot.packageContentHash !== original.resourceSnapshot.packageContentHash
      || scope.resourceSnapshot.resourceSnapshotId !== original.resourceSnapshot.resourceSnapshotId) throw new Error("Host owner is no longer active");
  };
  const brokerHost = {
    assertScope: assertOwner,
    async reconcileProjectOwnershipIntent(intent) {
      return recoveries.get(intent.mutationId) ?? { outcome: "indeterminate", reason: "fixture evidence is incomplete", action: "inspect the native ledger and binding" };
    },
    ownerWitness: (scope) => witnesses.get(scope.ownerSessionId),
    ownerStatus: (scope, witness) => active.get(scope.ownerSessionId) && witnesses.get(scope.ownerSessionId) === witness ? "current" : "changed",
    assertProjectWorkspace(binding) {
      authorizeOhMyGameProject({ dataDirectory, projectId: binding.projectId, claimedWorkspacePath: binding.scope.workspacePath,
        allowedRoots: () => new Set([...roots.get(binding.scope.ownerSessionId), binding.scope.ownerWorkspacePath]) }).assertCurrent();
    },
    async createPersistedSession() { throw new Error("No Pi writer should be opened"); },
    async startSession() { throw new Error("No Pi writer should be opened"); },
    async readSession() { throw new Error("No Pi writer should be opened"); },
    async closeSession() {}, assertSession() {},
  };
  const broker = new OhMyGameSessionBroker(path.join(root, "ohmygame", "conversation-bindings"), brokerHost);
  for (const scope of scopes.values()) await broker.registerOwner(scope);
  const host = {
    assertOwner,
    allowedRoots: (scope) => roots.get(scope.ownerSessionId),
    async verifyLegacyClaim(scope, candidate, proof) {
      if (approval.get(proof) !== `${scope.ownerSessionId}:${candidate.projectId}:${candidate.workspacePath}`) throw new Error("Host user approval is missing or mismatched");
      return { assertCurrent() { if (!active.get(scope.ownerSessionId) || !approval.has(proof)) throw new Error("Host user approval was revoked"); } };
    },
    async verifyLegacySetupClaim(scope, candidate, proof) {
      if (setupApproval.get(proof) !== `${scope.ownerSessionId}:${candidate.setupId}:${candidate.projectId}`) throw new Error("Host setup approval is missing or mismatched");
      return { assertCurrent() { if (!active.get(scope.ownerSessionId) || !setupApproval.has(proof)) throw new Error("Host setup approval was revoked"); } };
    },
    async verifyBackgroundClaim(scope, job) {
      if (jobs.get(job.jobId) !== `${scope.ownerSessionId}:${job.executionId}:${job.claimEpoch}`) throw new Error("Host journal claim is unavailable");
      return { assertCurrent() { if (jobs.get(job.jobId) !== `${scope.ownerSessionId}:${job.executionId}:${job.claimEpoch}`) throw new Error("Host journal claim was revoked"); } };
    },
  };
  const authority = new OhMyGameLazyProjectAuthority({ dataDirectory, sourceRoot, broker, host });
  const handles = new Map([...scopes].map(([id, scope]) => [id, authority.registerOwner(scope)]));
  async function project(id, workspace) {
    const storage = path.join(dataDirectory, "projects", id), directory = workspace ?? path.join(storage, "workspace");
    await mkdir(directory, { recursive: true }); await mkdir(storage, { recursive: true });
    await writeFile(path.join(storage, "project.json"), JSON.stringify({ version: 2, id, type: "general", updatedAt: new Date().toISOString(), ...(workspace ? { workspacePath: directory } : {}) }));
    return directory;
  }
  async function claim(ownerId, id, workspace) {
    const proof = {};
    approval.set(proof, `${ownerId}:${id}:${workspace}`);
    return authority.claimLegacyProject(handles.get(ownerId), id, proof);
  }
  return { root, dataDirectory, sourceRoot, ownerA, ownerB, scopes, handles, active, roots, approval, setupApproval, jobs, recoveries, broker, brokerHost, host, authority, project, claim };
}

test("unowned projects are discoverable without startup scans and require exact user approval", async (t) => {
  const f = await fixture(t), a = await f.project(ids[0]), b = await f.project(ids[1]);
  await mkdir(path.join(a, ".ohmygame"));
  await writeFile(path.join(a, ".ohmygame/settings.json"), JSON.stringify({ version: 1, name: "可认领游戏" }));
  await f.broker.registerPersistedConversation({ ...f.scopes.get("owner-b"), workspacePath: b }, ids[1], "conversation-b");
  const discovered = await f.authority.discoverUnclaimed(f.handles.get("owner-a"));
  assert.deepEqual(discovered.candidates.map((item) => item.projectId), [ids[0]]);
  assert.equal(discovered.candidates[0].name, "可认领游戏");
  assert.equal(discovered.blocked, 1);
  await assert.rejects(f.authority.claimLegacyProject(f.handles.get("owner-a"), ids[0], {}), /approval is missing/);
  await f.claim("owner-a", ids[0], a);
  assert.deepEqual(f.authority.listProjects(f.handles.get("owner-a")), [ids[0]]);
  assert.deepEqual(f.authority.listProjects(f.handles.get("owner-b")), []);
  await assert.rejects(f.claim("owner-b", ids[0], a), /another owner/);
  await assert.rejects(f.authority.openRequest(f.handles.get("owner-b"), new Request("http://example.invalid"), `/projects/${ids[0]}`), /not registered/);
});

test("an upgrade keeps a project with archived conversations bound to its original package", async (t) => {
  const f = await fixture(t);
  const workspace = await f.project(ids[0]);
  await f.claim("owner-a", ids[0], workspace);
  const original = f.scopes.get("owner-a");
  const scope = { ...original, workspacePath: workspace };
  await f.broker.registerPersistedConversation(scope, ids[0], "conversation-a");
  await f.broker.setArchived({ scope, projectId: ids[0], conversationId: "conversation-a" }, true);
  const [record] = await readOhMyGameOwnerBindings(f.root, "owner-a");
  assert.equal(record.archived, true);

  async function switchTo(from, to) {
    await f.authority.drainOwner(from, "package-switch");
    f.broker.completeOwnerDrain(f.broker.beginOwnerDrain("owner-a", "package-switch"));
    f.scopes.set("owner-a", to);
    await f.broker.registerOwner(to);
    return f.authority.registerOwner(to);
  }
  const newScope = { ...original, resourceSnapshot: { ...original.resourceSnapshot, packageContentHash: `sha256:${"c".repeat(64)}` } };
  const next = await switchTo(f.handles.get("owner-a"), newScope);
  assert.deepEqual(await f.authority.migrateAuthorizedPredecessorGrants(next, [packageContentHash]), []);
  assert.deepEqual(f.authority.listProjects(next), []);
  const restored = await switchTo(next, original);
  assert.deepEqual(f.authority.listProjects(restored), [ids[0]]);
  const catalogFile = path.join(f.dataDirectory, "pi-own-project-grants", "catalog.json");
  const catalog = JSON.parse(await readFile(catalogFile, "utf8"));
  catalog.projects[0].packageContentHash = newScope.resourceSnapshot.packageContentHash;
  await writeFile(catalogFile, JSON.stringify(catalog));
  assert.deepEqual(f.authority.listProjects(restored), []);
  await f.authority.registerDurableProject(restored, ids[0], record.conversationId);
  assert.deepEqual(f.authority.listProjects(restored), [ids[0]]);
  assert.deepEqual(await readOhMyGameOwnerBindings(f.root, "owner-a"), [record]);
});

test("Host frontend response exposes an actionable legacy list and requires a Host approval proof", async (t) => {
  const f = await fixture(t), workspace = await f.project(ids[0]);
  await mkdir(path.join(workspace, ".ohmygame"));
  await writeFile(path.join(workspace, ".ohmygame/settings.json"), JSON.stringify({ version: 1, name: "旧游戏" }));
  const listing = await f.authority.legacyProjectResponse(f.handles.get("owner-a"), new Request("http://host.invalid/legacy-projects?limit=10"));
  const page = await listing.json();
  assert.deepEqual(page.candidates.map(({ projectId, name }) => ({ projectId, name })), [{ projectId: ids[0], name: "旧游戏" }]);
  const claimRequest = new Request(`http://host.invalid/legacy-projects/${ids[0]}/claim`, { method: "POST" });
  await assert.rejects(f.authority.legacyProjectResponse(f.handles.get("owner-a"), claimRequest, {}), /approval is missing/);
  const proof = {}; f.approval.set(proof, `owner-a:${ids[0]}:${workspace}`);
  const claimed = await f.authority.legacyProjectResponse(f.handles.get("owner-a"), claimRequest, proof);
  assert.equal(claimed.status, 201);
  assert.equal((await claimed.json()).projectId, ids[0]);
  assert.deepEqual((await (await f.authority.legacyProjectResponse(f.handles.get("owner-a"), new Request("http://host.invalid/legacy-projects"))).json()).candidates, []);
});

test("creation in a legacy folder offers a claim only to an eligible owner and reopens the original project after consent", async (t) => {
  const f = await fixture(t);
  const workspace = await f.project(ids[0], path.join(f.ownerA, "first_game"));
  f.roots.get("owner-b").add(f.ownerA);
  const create = (owner) => f.authority.openRequest(f.handles.get(owner), new Request("http://host.invalid/projects", {
    method: "POST",
    body: JSON.stringify({ type: "web-game", workspacePath: workspace }),
  }), "/projects");
  await assert.rejects(create("owner-a"), (error) => error instanceof OhMyGameLegacyWorkspaceConflict && error.claimableProjectId === ids[0]);
  assert.deepEqual(f.authority.listProjects(f.handles.get("owner-a")), []);
  await f.broker.registerPersistedConversation({ ...f.scopes.get("owner-a"), workspacePath: workspace }, ids[0], "legacy-conversation");
  await assert.rejects(create("owner-b"), (error) => error instanceof OhMyGameLegacyWorkspaceConflict && error.claimableProjectId === undefined);
  await f.claim("owner-a", ids[0], workspace);
  const lease = await create("owner-a");
  try {
    assert.deepEqual(lease.projectIds, [ids[0]]);
  } finally {
    await lease.handlerFinished();
    await lease.outputFinished();
  }
});

test("competing legacy claims serialize and never assign one project to two owners", async (t) => {
  const f = await fixture(t), workspace = await f.project(ids[0]);
  const results = await Promise.allSettled([f.claim("owner-a", ids[0], workspace), f.claim("owner-b", ids[0], workspace)]);
  assert.equal(results.filter((item) => item.status === "fulfilled").length, 1);
  assert.equal(results.filter((item) => item.status === "rejected").length, 1);
  assert.equal(f.authority.listProjects(f.handles.get("owner-a")).length + f.authority.listProjects(f.handles.get("owner-b")).length, 1);
});

test("legacy claim observes a concurrent foreign durable owner under the shared Host ownership fence", async (t) => {
  const f = await fixture(t), workspace = await f.project(ids[0]);
  let entered, proceed;
  const begun = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { proceed = resolve; });
  const writer = f.broker.withProjectOwnershipFence(ids[0], async () => {
    entered(); await gate;
    await f.broker.registerPersistedConversation({ ...f.scopes.get("owner-b"), workspacePath: workspace }, ids[0], "conversation-b");
  });
  await begun;
  const claiming = f.claim("owner-a", ids[0], workspace);
  proceed(); await writer;
  await assert.rejects(claiming, /another or unresolved durable owner/);
  assert.deepEqual(f.authority.listProjects(f.handles.get("owner-a")), []);
});

test("uncertain native creation retains its error and cannot be claimed before Host evidence resolves it", async (t) => {
  const f = await fixture(t), workspace = await f.project(ids[0]), fakeLedger = path.join(f.root, "partially-created.jsonl");
  f.brokerHost.createPersistedSession = async () => { await writeFile(fakeLedger, "partially-created"); throw new Error("lost native creation response"); };
  await assert.rejects(f.broker.createPersistedConversation({ ...f.scopes.get("owner-a"), workspacePath: workspace }, ids[0]), /lost native creation response/);
  const intent = f.broker.projectOwnershipIntent(ids[0]);
  assert.match(intent.error, /lost native creation response/);
  await assert.rejects(f.claim("owner-b", ids[0], workspace), /fixture evidence is incomplete/);
  assert.equal(await readFile(fakeLedger, "utf8"), "partially-created");
  await assert.rejects(f.broker.resolveProjectOwnershipIntent(ids[0], intent.mutationId, async () => ({ projectId: ids[0], mutationId: "wrong", outcome: "rolled-back", evidence: "wrong identity" })), /exact Host evidence receipt/);
  assert.equal(f.broker.projectOwnershipIntent(ids[0]).mutationId, intent.mutationId);
  await unlink(fakeLedger);
  f.recoveries.set(intent.mutationId, { projectId: ids[0], mutationId: intent.mutationId, outcome: "rolled-back", evidence: "Fixture verified that its injected ledger was removed" });
  await f.claim("owner-b", ids[0], workspace);
  assert.equal(f.broker.projectOwnershipIntent(ids[0]), undefined);
  const receipts = await readdir(path.join(f.root, "ohmygame", "conversation-bindings", "project-ownership-resolutions"));
  assert.equal(receipts.length, 1);
});

test("a revoked approval after catalog persistence cannot expose a half-committed project grant", async (t) => {
  const f = await fixture(t), workspace = await f.project(ids[0]);
  let checks = 0;
  f.host.verifyLegacyClaim = async () => ({ assertCurrent() { if (++checks >= 3) throw new Error("approval was revoked"); } });
  await assert.rejects(f.authority.claimLegacyProject(f.handles.get("owner-a"), ids[0], {}), /approval was revoked/);
  const intent = f.broker.projectOwnershipIntent(ids[0]);
  assert.equal(intent.operation, "claim-legacy-project");
  assert.throws(() => f.authority.listProjects(f.handles.get("owner-a")), /requires Host recovery/);
  await assert.rejects(f.authority.openRequest(f.handles.get("owner-a"), new Request("http://example.invalid"), `/projects/${ids[0]}`), /requires Host recovery/);
  assert.ok(workspace);
});

test("a process interrupted after a durable ownership intent is recovered on the next Host fence", async (t) => {
  const f = await fixture(t), workspace = await f.project(ids[0]), evidence = path.join(f.root, "completed-effect.json");
  const input = { directory: path.join(f.root, "ohmygame", "conversation-bindings"), projectId: ids[0], scope: { ...f.scopes.get("owner-a"), workspacePath: workspace },
    brokerModule: new URL("./ohmygame-session-broker.ts", import.meta.url).href, evidence };
  const script = `
    import { createJiti } from "jiti";
    import { writeFile } from "node:fs/promises";
    const input = JSON.parse(process.argv[1]);
    const jiti = createJiti(import.meta.url, { interopDefault: true });
    const { OhMyGameSessionBroker } = await jiti.import(input.brokerModule);
    const host = { assertScope() {}, assertProjectWorkspace() {}, async reconcileProjectOwnershipIntent() { return { outcome: "indeterminate", reason: "unfinished", action: "inspect" }; } };
    const broker = new OhMyGameSessionBroker(input.directory, host);
    await broker.withProjectOwnershipMutation(input.scope, input.projectId, "interrupted-fixture", async (arm) => {
      await arm();
      await writeFile(input.evidence, JSON.stringify({ projectId: input.projectId, ownerSessionId: input.scope.ownerSessionId }));
      process.exit(73);
    });
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(input)], { cwd: process.cwd(), encoding: "utf8", timeout: 5000 });
  assert.equal(child.status, 73, child.stderr || child.stdout);
  const intent = f.broker.projectOwnershipIntent(ids[0]);
  assert.equal(intent.operation, "interrupted-fixture");
  await assert.rejects(f.broker.withProjectOwnershipFence(ids[0], async () => {}), /fixture evidence is incomplete/);
  const observed = JSON.parse(await readFile(evidence, "utf8"));
  assert.deepEqual(observed, { projectId: ids[0], ownerSessionId: "owner-a" });
  f.recoveries.set(intent.mutationId, { projectId: ids[0], mutationId: intent.mutationId, outcome: "committed", evidence: "Fixture inspected the persisted effect and exact owner" });
  assert.equal(await f.broker.withProjectOwnershipFence(ids[0], async () => "recovered"), "recovered");
  assert.equal(f.broker.projectOwnershipIntent(ids[0]), undefined);
  assert.equal((await readdir(path.join(f.root, "ohmygame", "conversation-bindings", "project-ownership-resolutions"))).length, 1);
});

test("a later broker registration must revalidate the Host grant inside the ownership fence", async (t) => {
  const f = await fixture(t), workspace = await f.project(ids[0]);
  await f.claim("owner-a", ids[0], workspace);
  f.brokerHost.assertProjectOwnership = (scope, id) => f.authority.assertProjectOwnership(scope, id);
  await f.broker.registerPersistedConversation({ ...f.scopes.get("owner-a"), workspacePath: workspace }, ids[0], "conversation-a");
  await assert.rejects(f.broker.registerPersistedConversation({ ...f.scopes.get("owner-b"), workspacePath: workspace }, ids[0], "conversation-b"), /not registered/);
  const records = await f.broker.listProjectConversationBindings(ids[0]);
  assert.deepEqual(records.map((record) => record.ownerSessionId), ["owner-a"]);
});

test("discovery honors dynamic Host roots and rejects linked project-record directories", async (t) => {
  const f = await fixture(t), workspace = path.join(f.root, "external-workspace");
  await f.project(ids[0], workspace);
  const linked = path.join(f.root, "untrusted-project");
  await mkdir(linked);
  await writeFile(path.join(linked, "project.json"), JSON.stringify({ version: 2, id: ids[1], workspacePath: linked }));
  await symlink(linked, path.join(f.dataDirectory, "projects", ids[1]), "junction");
  let page = await f.authority.discoverUnclaimed(f.handles.get("owner-a"));
  assert.deepEqual(page.candidates, []); assert.equal(page.blocked, 2);
  f.roots.get("owner-a").add(workspace);
  page = await f.authority.discoverUnclaimed(f.handles.get("owner-a"));
  assert.deepEqual(page.candidates.map((item) => item.projectId), [ids[0]]); assert.equal(page.blocked, 1);
  await f.claim("owner-a", ids[0], workspace);
  const lease = await f.authority.openRequest(f.handles.get("owner-a"), new Request("http://example.invalid"), `/projects/${ids[0]}`);
  f.authority.projectTarget(lease, ids[0]);
  f.roots.get("owner-a").delete(workspace);
  assert.throws(() => lease.assertCurrent(), /authorized|allowed|outside/i);
  assert.equal(lease.signal.aborted, true);
  await lease.handlerFinished(); await lease.outputFinished();
});

test("actual broker durable binding restores only its exact owner and package", async (t) => {
  const f = await fixture(t), workspace = await f.project(ids[0]);
  await f.broker.registerPersistedConversation({ ...f.scopes.get("owner-a"), workspacePath: workspace }, ids[0], "conversation-a");
  await assert.rejects(f.authority.registerDurableProject(f.handles.get("owner-b"), ids[0], "conversation-a"), /another owner/);
  assert.equal((await f.authority.registerDurableProject(f.handles.get("owner-a"), ids[0], "conversation-a")).workspacePath, workspace);
  assert.deepEqual(f.authority.listProjects(f.handles.get("owner-a")), [ids[0]]);
});

test("a project with durable conversations from multiple owners cannot be registered to either owner", async (t) => {
  const f = await fixture(t), workspace = await f.project(ids[0]);
  await f.broker.registerPersistedConversation({ ...f.scopes.get("owner-a"), workspacePath: workspace }, ids[0], "conversation-a");
  await f.broker.registerPersistedConversation({ ...f.scopes.get("owner-b"), workspacePath: workspace }, ids[0], "conversation-b");
  await assert.rejects(f.authority.registerDurableProject(f.handles.get("owner-a"), ids[0], "conversation-a"), /multiple or unresolved durable owners/);
  await assert.rejects(f.authority.registerDurableProject(f.handles.get("owner-b"), ids[0], "conversation-b"), /multiple or unresolved durable owners/);
});

test("same-owner grants from an older package remain discoverable but require a Host migration", async (t) => {
  const f = await fixture(t), workspace = await f.project(ids[0]);
  await f.claim("owner-a", ids[0], workspace);
  const original = f.handles.get("owner-a");
  await f.authority.drainOwner(original, "package-upgrade");
  const drain = f.broker.beginOwnerDrain("owner-a", "package-upgrade"); f.broker.completeOwnerDrain(drain);
  const scope = { ...f.scopes.get("owner-a"), resourceSnapshot: { ...f.scopes.get("owner-a").resourceSnapshot, packageContentHash: `sha256:${"b".repeat(64)}` } };
  f.scopes.set("owner-a", scope);
  await f.broker.registerOwner(scope);
  const replacement = f.authority.registerOwner(scope); f.handles.set("owner-a", replacement);
  assert.deepEqual(f.authority.listProjects(replacement), []);
  const page = await f.authority.discoverUnclaimed(replacement);
  assert.equal(page.candidates[0].projectId, ids[0]);
  assert.equal(page.candidates[0].claimStatus, "package-migration-required");
  await assert.rejects(f.claim("owner-a", ids[0], workspace), /another owner, workspace or package/);
});

test("request lease revocation stops use but keeps the real broker deletion fence until both sides finish", async (t) => {
  const f = await fixture(t), workspace = await f.project(ids[0]); await f.claim("owner-a", ids[0], workspace);
  const controller = new AbortController();
  const lease = await f.authority.openRequest(f.handles.get("owner-a"), new Request("http://example.invalid"), `/projects/${ids[0]}`, { signal: controller.signal });
  assert.equal(f.authority.projectTarget(lease, ids[0]).workspacePath, workspace);
  let deleted = false;
  const deletion = f.broker.beginProjectDeletion({ scope: { ...f.scopes.get("owner-a"), workspacePath: workspace }, projectId: ids[0] }, async () => {}).then(() => { deleted = true; });
  for (let i = 0; !f.broker.isProjectDeleting(ids[0]) && i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.throws(() => lease.assertCurrent(), /deletion/);
  assert.equal(lease.signal.aborted, true);
  await lease.handlerFinished();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(deleted, false, "disconnect or handler completion alone cannot release the project fence");
  await lease.outputFinished(); await lease.settled(); await deletion;
  assert.equal(deleted, true);
});

test("project deletion drains an admitted writer waiting for the ownership fence without deadlocking", { timeout: 3000 }, async (t) => {
  const f = await fixture(t), workspace = await f.project(ids[0]);
  let unlock, entered;
  const acquired = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { unlock = resolve; });
  const blocker = f.broker.withProjectOwnershipFence(ids[0], async () => { entered(); await gate; });
  await acquired;
  const writing = f.broker.registerPersistedConversation({ ...f.scopes.get("owner-a"), workspacePath: workspace }, ids[0], "queued-conversation");
  const deletion = f.broker.beginProjectDeletion({ scope: { ...f.scopes.get("owner-a"), workspacePath: workspace }, projectId: ids[0] }, async () => {});
  for (let i = 0; !f.broker.isProjectDeleting(ids[0]) && i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.equal(f.broker.isProjectDeleting(ids[0]), true);
  unlock(); await blocker; await writing;
  const handle = await deletion, status = await f.broker.projectDeletionStatus(handle);
  assert.deepEqual(status.entries.map((entry) => entry.binding.conversationId), ["queued-conversation"]);
});

test("ownership fence releases after failure and rejects cross-project nested acquisition", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.broker.withProjectOwnershipFence(ids[0], async () => { throw new Error("failed transaction"); }), /failed transaction/);
  assert.equal(await f.broker.withProjectOwnershipFence(ids[0], () => f.broker.withProjectOwnershipFence(ids[0], async () => "released")), "released");
  await assert.rejects(f.broker.withProjectOwnershipFence(ids[0], () => f.broker.withProjectOwnershipFence(ids[1], async () => {})), /another OhMyGame project ownership fence/);
});

test("concurrent registrations in different projects cannot claim one native Pi transcript twice", async (t) => {
  const f = await fixture(t), a = await f.project(ids[0]), b = await f.project(ids[1]);
  const registrations = await Promise.allSettled([
    f.broker.registerPersistedConversation({ ...f.scopes.get("owner-a"), workspacePath: a }, ids[0], "shared-native-session"),
    f.broker.registerPersistedConversation({ ...f.scopes.get("owner-b"), workspacePath: b }, ids[1], "shared-native-session"),
  ]);
  assert.equal(registrations.filter((result) => result.status === "fulfilled").length, 1);
  const failed = registrations.find((result) => result.status === "rejected");
  assert.match(failed.reason.message, /already registered to another conversation\/project/);
  const records = [...await f.broker.listProjectConversationBindings(ids[0]), ...await f.broker.listProjectConversationBindings(ids[1])];
  assert.equal(records.length, 1);
});

test("SSE holds project admission only while each authorized summary operation is active", async (t) => {
  const f = await fixture(t), workspace = await f.project(ids[0]); await f.claim("owner-a", ids[0], workspace);
  const stream = await f.authority.openRequest(f.handles.get("owner-a"), new Request("http://example.invalid"), "/projects/activity/events");
  assert.throws(() => f.authority.projectTarget(stream, ids[0]), /scoped project operation/);
  const operation = await f.authority.beginProjectOperation(stream, ids[0]);
  assert.equal(operation.target.workspacePath, workspace);
  let deleted = false;
  const deletion = f.broker.beginProjectDeletion({ scope: { ...f.scopes.get("owner-a"), workspacePath: workspace }, projectId: ids[0] }, async () => {}).then(() => { deleted = true; });
  for (let i = 0; !f.broker.isProjectDeleting(ids[0]) && i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 2));
  await new Promise((resolve) => setTimeout(resolve, 20)); assert.equal(deleted, false);
  await operation.finish(); await deletion;
  assert.equal(deleted, true, "an idle SSE connection does not indefinitely block project deletion");
  stream.revoke("test-finished"); await stream.handlerFinished(); await stream.outputFinished();
});

test("a live browser event stream keeps its lazy lease through the original deadline", async (t) => {
  const f = await fixture(t), owner = f.handles.get("owner-a");
  const workspace = await f.project(ids[0]);
  await f.claim("owner-a", ids[0], workspace);
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"] });
  const controller = new AbortController();
  const request = new Request("http://host.invalid/projects/activity/events", {
    headers: { accept: "text/event-stream" }, signal: controller.signal,
  });
  const stream = await f.authority.openRequest(owner, request, "/projects/activity/events", { ttlMs: 1000, signal: request.signal });
  const ordinary = await f.authority.openRequest(owner, new Request("http://host.invalid/projects"), "/projects", { ttlMs: 1000 });
  try {
    for (let step = 0; step < 4; step++) t.mock.timers.tick(500);
    assert.throws(() => ordinary.assertCurrent(), /expired/);
    stream.assertCurrent();
    f.active.set("owner-a", false);
    t.mock.timers.tick(500);
    assert.equal(stream.signal.aborted, true, "a renewal must revalidate the current Host owner");
  } finally {
    controller.abort();
    await stream.handlerFinished(); await stream.outputFinished();
    await ordinary.handlerFinished(); await ordinary.outputFinished();
    t.mock.timers.reset();
  }
});

test("Worker RPC is tied to its Host lease and revoked operations can only be drained by their own request", async (t) => {
  const f = await fixture(t), a = await f.project(ids[0]), b = await f.project(ids[1]);
  await f.claim("owner-a", ids[0], a); await f.claim("owner-b", ids[1], b);
  const leaseA = await f.authority.openRequest(f.handles.get("owner-a"), new Request("http://example.invalid"), "/projects/activity/events");
  const leaseB = await f.authority.openRequest(f.handles.get("owner-b"), new Request("http://example.invalid"), "/projects/activity/events");
  const rpcA = f.authority.createWorkerRpc(leaseA), rpcB = f.authority.createWorkerRpc(leaseB);
  assert.deepEqual(await rpcA.dispatch({ version: 1, operation: "list-projects" }), { projectIds: [ids[0]] });
  await assert.rejects(rpcA.dispatch({ version: 1, operation: "begin-project", projectId: ids[1] }), /outside this request/);
  const operation = await rpcA.dispatch({ version: 1, operation: "begin-project", projectId: ids[0] });
  assert.equal(operation.target.workspacePath, a);
  await assert.rejects(rpcB.dispatch({ version: 1, operation: "finish-project", operationId: operation.operationId }), /foreign/);
  assert.deepEqual(await rpcA.dispatch({ version: 1, operation: "assert-project", operationId: operation.operationId }), { current: true });
  f.active.set("owner-a", false);
  await assert.rejects(rpcA.dispatch({ version: 1, operation: "assert-project", operationId: operation.operationId }), /no longer active/);
  assert.equal(leaseA.signal.aborted, true);
  assert.deepEqual(await rpcA.dispatch({ version: 1, operation: "finish-project", operationId: operation.operationId }), { finished: true });
  await rpcA.closeAfterVerifiedWorkerExit(); await leaseA.handlerFinished(); await leaseA.outputFinished();
  await assert.rejects(rpcA.dispatch({ version: 1, operation: "assert" }), /closed/);
  await leaseB.handlerFinished(); await leaseB.outputFinished();
});

test("background leases require a real durable binding and an independently validated journal claim", async (t) => {
  const f = await fixture(t), workspace = await f.project(ids[0]);
  await f.broker.registerPersistedConversation({ ...f.scopes.get("owner-a"), workspacePath: workspace }, ids[0], "conversation-a");
  await f.authority.registerDurableProject(f.handles.get("owner-a"), ids[0], "conversation-a");
  const job = { jobId: "job-1", executionId: "execution-1", claimEpoch: 1, ownerSessionId: "owner-a", projectId: ids[0], conversationId: "conversation-a", piSessionId: "conversation-a", packageContentHash };
  await assert.rejects(f.authority.openBackground(f.handles.get("owner-a"), job), /journal claim/);
  f.jobs.set(job.jobId, "owner-a:execution-1:1");
  const lease = await f.authority.openBackground(f.handles.get("owner-a"), job);
  assert.equal(f.authority.projectTarget(lease, ids[0]).workspacePath, workspace);
  f.jobs.delete(job.jobId);
  assert.throws(() => lease.assertCurrent(), /claim was revoked/);
  await lease.handlerFinished(); await lease.settled();
});

async function historicalBinding(f) {
  const workspace = await f.project(ids[0]);
  const record = { version: 1, phase: "bound", ownerSessionId: "owner-a", projectId: ids[0], conversationId: "legacy-conversation-id",
    piSessionId: "persisted-native-pi-id", workspacePath: workspace, profileId: "game", packageContentHash, creationSnapshotId: "snapshot-1" };
  const name = `${createHash("sha256").update(JSON.stringify([record.ownerSessionId, record.projectId, record.conversationId])).digest("hex")}.json`;
  const file = path.join(f.root, "ohmygame", "conversation-bindings", name);
  await mkdir(path.dirname(file), { recursive: true });
  // Represents an existing imported/older Host binding, read through the real
  // broker's canonical identity/parser path. No new Pi writer is opened.
  await writeFile(file, JSON.stringify(record));
  assert.deepEqual(await f.broker.findDurableOwner(record.projectId, record.conversationId), record);
  await f.authority.registerDurableProject(f.handles.get("owner-a"), record.projectId, record.conversationId);
  const job = { jobId: "legacy-job", executionId: "legacy-execution", claimEpoch: 1, ownerSessionId: record.ownerSessionId,
    projectId: record.projectId, conversationId: record.conversationId, piSessionId: record.piSessionId, packageContentHash };
  f.jobs.set(job.jobId, "owner-a:legacy-execution:1");
  return { record, file, job };
}

test("real broker historical conversation and Pi identities stay distinct while exact background claims work", async (t) => {
  const f = await fixture(t), { record, job } = await historicalBinding(f);
  const lease = await f.authority.openBackground(f.handles.get("owner-a"), job);
  assert.equal(f.authority.projectTarget(lease, record.projectId).workspacePath, record.workspacePath);
  lease.assertCurrent();
  f.jobs.delete(job.jobId);
  assert.throws(() => lease.assertCurrent(), /claim was revoked/u);
  await lease.handlerFinished(); await lease.settled();
});

test("historical binding rejects a conversation ID substituted for Pi ID, foreign owners/packages and archived targets", async (t) => {
  const f = await fixture(t), { record, file, job } = await historicalBinding(f);
  const owner = f.handles.get("owner-a");
  for (const piSessionId of [record.conversationId, "another-native-pi"]) await assert.rejects(f.authority.openBackground(owner, { ...job, piSessionId }), /Pi identity differs/u);
  await assert.rejects(f.authority.openBackground(owner, { ...job, piSessionId: "" }), /claim identity/u);
  await assert.rejects(f.authority.openBackground(f.handles.get("owner-b"), job), /claim identity/u);
  await assert.rejects(f.authority.openBackground(owner, { ...job, packageContentHash: `sha256:${"b".repeat(64)}` }), /claim identity/u);
  await writeFile(file, JSON.stringify({ ...record, archived: true }));
  await assert.rejects(f.authority.openBackground(owner, job), /binding is unavailable/u);
});

test("a Pi binding changed during asynchronous Host journal verification cannot acquire a background lease", async (t) => {
  const f = await fixture(t), { record, file, job } = await historicalBinding(f);
  const original = f.host.verifyBackgroundClaim;
  f.host.verifyBackgroundClaim = async (scope, claim) => {
    const witness = await original(scope, claim);
    await writeFile(file, JSON.stringify({ ...record, piSessionId: "changed-native-pi" }));
    return witness;
  };
  await assert.rejects(f.authority.openBackground(f.handles.get("owner-a"), job), /Pi identity changed during Host authorization/u);
});

test("owner drain revokes new work and waits for handler and output before generation replacement", async (t) => {
  const f = await fixture(t), workspace = await f.project(ids[0]); await f.claim("owner-a", ids[0], workspace);
  const owner = f.handles.get("owner-a"), lease = await f.authority.openRequest(owner, new Request("http://example.invalid"), `/projects/${ids[0]}`);
  let finished = false;
  const draining = f.authority.drainOwner(owner, "owner-ended").then(() => { finished = true; });
  assert.equal(lease.signal.aborted, true);
  assert.throws(() => f.authority.registerOwner(f.scopes.get("owner-a")), /has not drained/);
  await lease.handlerFinished(); await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(finished, false);
  await lease.outputFinished(); await draining;
  assert.throws(() => f.authority.registerOwner(f.scopes.get("owner-a")), /has not drained/);
  const brokerDrain = f.broker.beginOwnerDrain("owner-a", "test-restart");
  f.broker.completeOwnerDrain(brokerDrain);
  await f.broker.registerOwner(f.scopes.get("owner-a"));
  const replacement = f.authority.registerOwner(f.scopes.get("owner-a"));
  assert.notEqual(replacement.generation, owner.generation);
  assert.throws(() => f.authority.listProjects(owner), /revoked/);
  assert.deepEqual(f.authority.listProjects(replacement), [ids[0]]);
});

test("Host-reserved creation binds the committed project and rejects forged reservations", async (t) => {
  const f = await fixture(t);
  const lease = await f.authority.openRequest(f.handles.get("owner-a"), new Request("http://example.invalid", { method: "POST", body: "{}", headers: { "content-type": "application/json" } }), "/projects");
  const reservation = f.authority.reserveManagedProject(lease);
  await f.project(reservation.projectId);
  await assert.rejects(f.authority.approveCreatedProject(lease, { projectId: reservation.projectId }), /foreign/);
  const approved = await f.authority.approveCreatedProject(lease, reservation);
  assert.equal(approved.id, reservation.projectId);
  assert.deepEqual(lease.projectIds, [reservation.projectId]);
  assert.deepEqual(f.authority.listProjects(f.handles.get("owner-a")), [reservation.projectId]);
  await lease.handlerFinished(); await lease.outputFinished();
});

test("the Worker can approve new managed and external projects before any conversation has a workspace ticket", async (t) => {
  const f = await fixture(t);
  f.brokerHost.assertProjectWorkspace = () => { throw new Error("OhMyGame project has no current Host workspace authorization"); };
  const owner = f.handles.get("owner-a");
  for (const [id, externalPath] of [[ids[0], undefined], [ids[1], path.join(f.ownerA, "new-game")]]) {
    const request = new Request("http://example.invalid/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(externalPath ? { workspacePath: externalPath } : {}),
    });
    const lease = await f.authority.openRequest(owner, request, "/projects");
    const workspacePath = await f.project(id, externalPath);
    const storagePath = path.join(f.dataDirectory, "projects", id);
    try {
      const rpc = f.authority.createWorkerRpc(lease);
      const approval = { version: 1, operation: "approve-created", id, storagePath, workspacePath };
      await assert.rejects(rpc.dispatch({ ...approval, workspacePath: f.ownerB }), /workspace differs from its Host grant/u);
      const result = await rpc.dispatch(approval);
      assert.equal(result.approved, true);
      assert.equal(result.target.workspacePath, workspacePath);
      assert.ok(f.authority.listProjects(owner).includes(id));
      assert.ok(!f.authority.listProjects(f.handles.get("owner-b")).includes(id));
    } finally {
      await lease.handlerFinished();
      await lease.outputFinished();
    }
  }
});

test("a recorded creation interrupted after writing files reopens the same project and excludes another owner", async (t) => {
  const f = await fixture(t);
  const owner = f.handles.get("owner-a"), id = ids[0], workspacePath = path.join(f.ownerA, "saved-game");
  await mkdir(workspacePath);
  const request = () => new Request("http://example.invalid/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspacePath }) });
  const lease = await f.authority.openRequest(owner, request(), "/projects");
  const storagePath = path.join(f.dataDirectory, "projects", id);
  await f.authority.createWorkerRpc(lease).dispatch({ version: 1, operation: "reserve-created", id, storagePath, workspacePath });
  await f.project(id, workspacePath);
  await writeFile(path.join(workspacePath, "index.html"), "keep existing game");
  await lease.handlerFinished();
  await lease.outputFinished();
  f.roots.get("owner-b").add(f.ownerA);
  await assert.rejects(f.claim("owner-b", id, workspacePath), /Host creation reservation/u);
  const recovered = await f.authority.openRequest(owner, request(), "/projects");
  try {
    const rpc = f.authority.createWorkerRpc(recovered);
    const plan = await rpc.dispatch({ version: 1, operation: "plan-request" });
    assert.equal(plan.plan.existingProjectId, id);
    assert.deepEqual(f.authority.listProjects(owner), [id]);
    assert.equal(await readFile(path.join(workspacePath, "index.html"), "utf8"), "keep existing game");
  } finally {
    await recovered.handlerFinished();
    await recovered.outputFinished();
  }
});

test("duplicate and ZIP import approve only managed destinations even with an external project default", async (t) => {
  const f = await fixture(t);
  const owner = f.handles.get("owner-a");
  await f.claim("owner-a", ids[0], await f.project(ids[0]));
  await writeFile(path.join(f.dataDirectory, "project-location.json"), JSON.stringify({ location: f.ownerA }));
  for (const [id, route] of [[ids[1], `/projects/${ids[0]}/duplicate`], [ids[2], "/projects/import"]]) {
    const lease = await f.authority.openRequest(owner, new Request("http://example.invalid" + route, { method: "POST" }), route);
    try {
      const storagePath = path.join(f.dataDirectory, "projects", id);
      const rpc = f.authority.createWorkerRpc(lease);
      const outside = path.join(f.ownerA, id);
      await f.project(id, outside);
      await assert.rejects(rpc.dispatch({ version: 1, operation: "approve-created", id, storagePath, workspacePath: outside }), /authorized Host destination/u);
      const workspacePath = await f.project(id);
      const result = await rpc.dispatch({ version: 1, operation: "approve-created", id, storagePath, workspacePath });
      assert.equal(result.target.workspacePath, workspacePath);
    } finally {
      await lease.handlerFinished();
      await lease.outputFinished();
    }
  }
});

test("setup scope requires its exact registered project and separate Host user approval", async (t) => {
  const f = await fixture(t), setup = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const workspace = path.join(f.dataDirectory, "plugin-setup", setup, "workspace");
  await f.project(ids[0], workspace);
  await writeFile(path.join(f.dataDirectory, "plugin-setup", setup, "state.json"), JSON.stringify({ id: setup, projectId: ids[0], mode: "create" }));
  await f.claim("owner-a", ids[0], workspace);
  await assert.rejects(f.authority.claimLegacySetup(f.handles.get("owner-a"), setup, {}), /setup approval/);
  const proof = {}; f.setupApproval.set(proof, `owner-a:${setup}:${ids[0]}`);
  await f.authority.claimLegacySetup(f.handles.get("owner-a"), setup, proof);
  const lease = await f.authority.openRequest(f.handles.get("owner-a"), new Request("http://example.invalid"), "/plugins/setup-sessions");
  assert.deepEqual(lease.setupIds, [setup]);
  assert.equal((await f.authority.setupTarget(lease, setup)).projectId, ids[0]);
  await assert.rejects(f.authority.setupTarget(lease, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"), /outside/);
  await lease.handlerFinished(); await lease.outputFinished();
});

test("shared Library, usage, diagnostics, external MCP, setup creation and predecessor migration enforce Host boundaries", async (t) => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  const { MessageChannel } = await import("node:worker_threads");
  const { workerChannel } = await import("../../../mode-packs/ohmygame/runtime/worker-channel.mjs");
  const { attachHostLazyProjectAuthority, attachWorkerLazyProjectAuthority, lazyProjectAuthority } = await import("../../../mode-packs/ohmygame/runtime/lazy-project-authority.mjs");

  const f = await fixture(t);
  const wsA = await f.project(ids[0]);
  const wsB = await f.project(ids[1]);
  await f.claim("owner-a", ids[0], wsA);

  const libGetLease = await f.authority.openRequest(f.handles.get("owner-a"), new Request("http://example.invalid/library/assets"), "/library/assets");
  const libGetPlan = await f.authority.createWorkerRpc(libGetLease).dispatch({ version: 1, operation: "plan-request" });
  assert.equal(libGetPlan.plan.sharedLibraryAuthorized, true);
  assert.equal(libGetPlan.plan.includesAllVisibleProjects, true);
  assert.deepEqual(libGetPlan.plan.hydrate, [ids[0]]);
  await libGetLease.handlerFinished(); await libGetLease.outputFinished();

  const assetId = "44444444-4444-4444-8444-444444444444";
  await assert.rejects(
    f.authority.openRequest(f.handles.get("owner-a"), new Request(`http://example.invalid/library/assets/${assetId}`, { method: "DELETE" }), `/library/assets/${assetId}`),
    /ownership of all runtime project references/,
  );
  await assert.rejects(
    f.authority.openRequest(f.handles.get("owner-a"), new Request("http://example.invalid/diagnostics/export", { method: "POST" }), "/diagnostics/export"),
    /exclusive ownership of all runtime projects/,
  );

  await f.claim("owner-a", ids[1], wsB);
  const libDelLease = await f.authority.openRequest(f.handles.get("owner-a"), new Request(`http://example.invalid/library/assets/${assetId}`, { method: "DELETE" }), `/library/assets/${assetId}`);
  const libDelPlan = await f.authority.createWorkerRpc(libDelLease).dispatch({ version: 1, operation: "plan-request" });
  assert.equal(libDelPlan.plan.allProjectReferencesVerified, true);
  await libDelLease.handlerFinished(); await libDelLease.outputFinished();

  const diagLease = await f.authority.openRequest(f.handles.get("owner-a"), new Request("http://example.invalid/diagnostics/export", { method: "POST" }), "/diagnostics/export");
  const diagPlan = await f.authority.createWorkerRpc(diagLease).dispatch({ version: 1, operation: "plan-request" });
  assert.equal(diagPlan.plan.globalDiagnosticsAuthorized, true);
  await diagLease.handlerFinished(); await diagLease.outputFinished();

  const { port1, port2 } = new MessageChannel();
  const hostChan = workerChannel(port1), workerChan = workerChannel(port2);
  const reqScope = new AsyncLocalStorage();
  const oldGlobal = globalThis.__PI_OWN_OHMYGAME_LAZY_PROJECTS__;
  const hostTransport = attachHostLazyProjectAuthority(hostChan, {
    async openRequestScope({ sessionId, request, path }) {
      const lease = await f.authority.openRequest(f.handles.get(sessionId), request, path);
      return { lease, rpc: f.authority.createWorkerRpc(lease) };
    },
    async openTurnScope({ ownerSessionId, projectId }) {
      const lease = await f.authority.openRequest(f.handles.get(ownerSessionId), new Request(`http://example.invalid/projects/${projectId}`), `/projects/${projectId}`);
      return { lease, rpc: f.authority.createWorkerRpc(lease) };
    },
  });
  const workerTransport = attachWorkerLazyProjectAuthority(workerChan, { requestScope: reqScope });
  globalThis.__PI_OWN_OHMYGAME_LAZY_PROJECTS__ = workerTransport;
  t.after(async () => {
    workerTransport.close();
    await hostTransport.closeAfterWorkerExit();
    port1.close(); port2.close();
    if (oldGlobal === undefined) delete globalThis.__PI_OWN_OHMYGAME_LAZY_PROJECTS__;
    else globalThis.__PI_OWN_OHMYGAME_LAZY_PROJECTS__ = oldGlobal;
  });

  const verifiedAuthority = lazyProjectAuthority();
  const mcpReq = await hostTransport.openHttpRequest({
    sessionId: "owner-a",
    request: new Request("http://example.invalid/external-mcp", { method: "POST" }),
    path: "/external-mcp",
  });
  const scope = { sessionId: "owner-a", lazyScopeId: mcpReq.scopeId, visibleProjects: new Set() };
  await verifiedAuthority.runScope(scope, async () => {
    const plan = await verifiedAuthority.planRequest(scope, { method: "POST", route: "/external-mcp", url: "/external-mcp" });
    assert.equal(plan.externalMcpAuthorized, true);
    const reqLease = await verifiedAuthority.beginRequest(scope, plan);
    await verifiedAuthority.bindExternalSession(scope, "mcp-sess-1");
    await verifiedAuthority.assertExternalSession(scope, "mcp-sess-1");
    const jobId = "55555555-5555-4555-8555-555555555555";
    const jobClaim = await verifiedAuthority.beginExternalJob(scope, { jobId, projectId: ids[0], tool: "generate_image", sessionId: "mcp-sess-1" });
    await verifiedAuthority.assertExternalJob(scope, { jobId, sessionId: "mcp-sess-1" });
    await verifiedAuthority.finishRequest(scope, reqLease);
    await mcpReq.completeOutput();
    const jobOut = await verifiedAuthority.runExternalJob(jobClaim, async () => {
      assert.equal(verifiedAuthority.isVisible(verifiedAuthority.currentScope(), ids[0]), true);
      return "job-done";
    });
    assert.equal(jobOut, "job-done");
    await verifiedAuthority.finishExternalJob(jobClaim, { ok: true });
  });

  const setupCreateReq = await hostTransport.openHttpRequest({
    sessionId: "owner-a",
    request: new Request("http://example.invalid/plugins/setup-sessions", { method: "POST" }),
    path: "/plugins/setup-sessions",
  });
  const setupScope = { sessionId: "owner-a", lazyScopeId: setupCreateReq.scopeId, visibleProjects: new Set() };
  await verifiedAuthority.runScope(setupScope, async () => {
    const plan = await verifiedAuthority.planRequest(setupScope, { method: "POST", route: "/plugins/setup-sessions", url: "/plugins/setup-sessions" });
    const reqLease = await verifiedAuthority.beginRequest(setupScope, plan);
    const setupId = "66666666-6666-4666-8666-666666666666";
    const setupProjId = "77777777-7777-4777-8777-777777777777";
    const setupWs = path.join(f.dataDirectory, "plugin-setup", setupId, "workspace");
    await f.project(setupProjId, setupWs);
    await writeFile(path.join(f.dataDirectory, "plugin-setup", setupId, "state.json"), JSON.stringify({ id: setupId, projectId: setupProjId, mode: "create" }));
    await verifiedAuthority.approveCreated(setupScope, { id: setupProjId, storagePath: path.join(f.dataDirectory, "projects", setupProjId), workspacePath: setupWs });
    assert.equal(verifiedAuthority.isVisible(setupScope, setupProjId), true);
    await verifiedAuthority.approveCreatedSetup(setupScope, { id: setupId, projectId: setupProjId });
    await verifiedAuthority.finishRequest(setupScope, reqLease);
  });
  await setupCreateReq.completeOutput();

  const oldHandle = f.handles.get("owner-a");
  await f.authority.drainOwner(oldHandle, "upgrade");
  const drain = f.broker.beginOwnerDrain("owner-a", "upgrade"); f.broker.completeOwnerDrain(drain);
  const nextHash = `sha256:${"c".repeat(64)}`;
  const nextScope = { ...f.scopes.get("owner-a"), resourceSnapshot: { ...f.scopes.get("owner-a").resourceSnapshot, packageContentHash: nextHash } };
  f.scopes.set("owner-a", nextScope);
  await f.broker.registerOwner(nextScope);
  const nextHandle = f.authority.registerOwner(nextScope);
  f.handles.set("owner-a", nextHandle);
  assert.deepEqual(f.authority.listProjects(nextHandle), []);
  const migrated = await f.authority.migrateAuthorizedPredecessorGrants(nextHandle, [packageContentHash]);
  assert.equal(migrated.length, 3);
  assert.equal(f.authority.listProjects(nextHandle).length, 3);
  assert.equal(f.authority.listSetups(nextHandle).length, 1);
});
