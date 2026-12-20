import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createJiti } from "jiti";
import { contentHash, sha256Hex, stableStringify } from "../packages/harness-core/src/index.ts";
import { createPortableModePackage, prepareModePackSessionBinding } from "../packages/mode-pack-host/src/index.ts";
import { ResourceCatalog, resolveModePackSnapshot } from "../packages/profile-resource-host/src/index.ts";
import { LearningHarness } from "../packages/learning-harness/src/index.ts";
import { parseStartupConfig } from "../apps/pi-web/lib/startup-config.ts";
import { assertStudyWorkerPackageAvailable, createStudyWorkerSessionEligibility, studyWorkerEnvironment, studyWorkerIdentityEnabled } from "../apps/pi-web/lib/startup-worker-admission.ts";
import { runStudyEnvironmentWorker } from "../apps/pi-web/lib/study-environment-worker-service.ts";
import { ensureDetachedStudyExecutionCoordinator, StudyExecutionCoordinator } from "../packages/study-execution-host/src/coordinator.ts";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { runStudyAgentWorker } = await jiti.import("../apps/pi-web/lib/study-agent-worker.ts");

function temporary(t, dispose = () => {}) {
  const root = mkdtempSync(join(tmpdir(), "study-startup-admission-"));
  t.after(() => { dispose(); assert.ok(resolve(root).startsWith(resolve(tmpdir()))); rmSync(root, { recursive: true, force: true }); });
  return root;
}

test("every manual worker rejects builtin Study disabled before opening a database", (t) => {
  const root = temporary(t);
  for (const script of ["study-agent-worker.mjs", "study-environment-worker.mjs", "study-execution-coordinator.mjs"]) {
    const result = spawnSync(process.execPath, ["--import", "tsx", resolve("scripts", script)], {
      encoding: "utf8", windowsHide: true, env: { ...process.env, PI_ENABLED_MODE_MODULES: "general,coding", PI_STARTUP_CONFIG_FINGERPRINT: undefined, PI_LEARNING_HARNESS_DIR: root },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /MODE_DISABLED_AT_STARTUP/);
    assert.doesNotMatch(result.stderr, /Usage:|sqlite|Invalid Study reading worker arguments/);
  }
});

test("worker environment carries the frozen parent selection and rejects another fingerprint", () => {
  const config = parseStartupConfig("study-research");
  const env = studyWorkerEnvironment(resolve(".fixture-agent"), { PI_ENABLED_MODE_MODULES: "all" }, config);
  assert.equal(env.PI_ENABLED_MODE_MODULES, "study-research");
  assert.equal(env.PI_STARTUP_CONFIG_FINGERPRINT, config.fingerprint);
  const result = spawnSync(process.execPath, ["--import", "tsx", resolve("scripts/study-environment-worker.mjs")], {
    encoding: "utf8", windowsHide: true, env: { ...process.env, ...env, PI_STARTUP_CONFIG_FINGERPRINT: "0".repeat(64) },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /STUDY_WORKER_STARTUP_CONFIG_MISMATCH/);
});

test("custom-only startup admits the actual committed parent package and preserves other queued parents", (t) => {
  const root = temporary(t);
  const bytes = Buffer.from("throw new Error('metadata-only; this runtime must never execute');\n");
  const file = { path: "harness/study.mjs", bytes: bytes.length, contentHash: `sha256:${sha256Hex(bytes)}`, base64: bytes.toString("base64") };
  const definition = { version: 1, modePackId: "custom.actual-study.study", revision: 1, title: "Study", description: "fixture", category: "general", role: "general", runtimeMode: "general", provider: null, model: null, thinkingLevel: "medium", externalKnowledgePolicy: "allow", courseRequired: false, tools: [], components: [], systemPrompt: "Study fixture", instructions: [] };
  const archive = createPortableModePackage({ moduleId: "custom.actual-study", definition, resources: [], files: [file], frontend: null, projectCapabilities: [], targetPlatform: { os: process.platform, arch: process.arch }, externalDependencies: [],
    runtimeAssets: [{ kind: "harness", id: "study-research", version: "1", entry: file.path, contentHash: file.contentHash, files: [file.path] }] });
  const snapshot = resolveModePackSnapshot({ pack: archive.definition, catalog: new ResourceCatalog([]), courseVersionId: null, createdAt: "2026-10-15T00:00:00Z" });
  const binding = prepareModePackSessionBinding({ sessionId: "selected-parent", targetSnapshot: snapshot, history: [], idempotencyKey: "fixture", createdAt: "2026-10-15T00:00:00Z" }).binding;
  const sessions = join(root, "sessions", "project"); mkdirSync(sessions, { recursive: true });
  const parent = join(sessions, "2026_selected-parent.jsonl");
  writeFileSync(parent, [{ type: "session", id: "selected-parent" }, { type: "custom", customType: "pi-own:mode-pack-binding", data: binding }].map(value => JSON.stringify(value)).join("\n") + "\n");
  const manifestDir = join(root, "mode-packs", "packages", archive.packageContentHash.slice(7)); mkdirSync(manifestDir, { recursive: true });
  const stored = { ...archive, files: archive.files.map(({ path, bytes, contentHash }) => ({ path, bytes, contentHash })) };
  const manifest = join(manifestDir, "manifest.json"); writeFileSync(manifest, JSON.stringify(stored));
  const startup = parseStartupConfig("module:custom.actual-study");
  const nativeOpen = fs.openSync;
  let manifestOpens = 0;
  fs.openSync = function (file, ...args) {
    if (typeof file === "string" && resolve(file) === resolve(manifest)) manifestOpens += 1;
    return nativeOpen.call(this, file, ...args);
  };
  syncBuiltinESMExports();
  try {
    const cachedEligibility = createStudyWorkerSessionEligibility(root, startup);
    assert.equal(cachedEligibility("selected-parent"), true);
    assert.equal(cachedEligibility("selected-parent"), true);
    assert.doesNotThrow(() => assertStudyWorkerPackageAvailable(root, startup));
    assert.equal(manifestOpens, 1, "one verified read is shared across both worker admission paths");
    const identical = readFileSync(manifest, "utf8"), before = statSync(manifest);
    const replacement = join(manifestDir, "replacement.json");
    writeFileSync(replacement, identical);
    utimesSync(replacement, before.atime, before.mtime);
    renameSync(replacement, manifest);
    assert.equal(cachedEligibility("selected-parent"), true);
    assert.equal(manifestOpens, 2, "a replacement file must be fully verified even if content and size match");
  } finally {
    fs.openSync = nativeOpen;
    syncBuiltinESMExports();
  }
  const originalManifest = readFileSync(manifest, "utf8");
  const replacement = join(manifestDir, "race-replacement.json");
  writeFileSync(replacement, originalManifest); renameSync(replacement, manifest);
  const nativeRead = fs.readFileSync;
  let manifestFd = -1, changedDuringRead = false;
  fs.openSync = function (file, ...args) {
    const fd = nativeOpen.call(this, file, ...args);
    if (typeof file === "string" && resolve(file) === resolve(manifest)) manifestFd = fd;
    return fd;
  };
  fs.readFileSync = function (file, ...args) {
    const result = nativeRead.call(this, file, ...args);
    if (file === manifestFd && !changedDuringRead) {
      changedDuringRead = true;
      writeFileSync(manifest, originalManifest.replace(archive.packageContentHash, `sha256:${"e".repeat(64)}`));
    }
    return result;
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => createStudyWorkerSessionEligibility(root, startup)("selected-parent"), /manifest changed during validation/);
    assert.equal(changedDuringRead, true);
  } finally {
    fs.openSync = nativeOpen; fs.readFileSync = nativeRead;
    syncBuiltinESMExports();
    writeFileSync(manifest, originalManifest);
  }
  const frozenBefore = Object.isFrozen(archive.definition);
  assert.equal(studyWorkerIdentityEnabled(snapshot, archive, startup), true);
  assert.equal(Object.isFrozen(archive.definition), frozenBefore, "the public identity check cannot freeze a caller-owned definition");
  const renamed = { profileId: "custom.renamed.study", packageContentHash: archive.packageContentHash };
  assert.equal(studyWorkerIdentityEnabled(renamed, archive, parseStartupConfig(`package:${archive.packageContentHash}`)), true,
    "an exact package selection preserves the renamed profile layout");
  assert.throws(() => studyWorkerIdentityEnabled({ ...renamed, profileId: "custom.renamed.other" }, archive, startup), /not part of portable module/);
  assert.equal(createStudyWorkerSessionEligibility(root, parseStartupConfig("module:custom.actual-study"))("selected-parent"), true);
  assert.equal(createStudyWorkerSessionEligibility(root, parseStartupConfig(`package:${archive.packageContentHash}`))("selected-parent"), true);
  assert.equal(createStudyWorkerSessionEligibility(root, parseStartupConfig("study-research"))("selected-parent"), false);
  assert.equal(createStudyWorkerSessionEligibility(root, parseStartupConfig("module:custom.other"))("selected-parent"), false);
  assert.equal(createStudyWorkerSessionEligibility(root, parseStartupConfig("module:custom.actual-study"))("missing-parent"), false);
  assert.doesNotThrow(() => assertStudyWorkerPackageAvailable(root, parseStartupConfig("module:custom.actual-study")));
  assert.throws(() => assertStudyWorkerPackageAvailable(root, parseStartupConfig("module:custom.other")), { code: "MODE_DISABLED_AT_STARTUP" });
  const previous = readFileSync(manifest, "utf8");
  const beforeTamper = statSync(manifest);
  const tampered = JSON.stringify({ ...stored, packageContentHash: `sha256:${"f".repeat(64)}` });
  assert.equal(Buffer.byteLength(tampered), beforeTamper.size);
  writeFileSync(manifest, tampered);
  utimesSync(manifest, beforeTamper.atime, beforeTamper.mtime);
  assert.equal(statSync(manifest).size, beforeTamper.size);
  assert.throws(() => createStudyWorkerSessionEligibility(root, parseStartupConfig("module:custom.actual-study"))("selected-parent"), /hash|identity/i);
  writeFileSync(manifest, previous);
  assert.equal(createStudyWorkerSessionEligibility(root, startup)("selected-parent"), true, "a repaired manifest is verified again");
  writeFileSync(manifest, JSON.stringify(archive));
  assert.equal(createStudyWorkerSessionEligibility(root, startup)("selected-parent"), true, "historical embedded manifests remain supported");
  writeFileSync(manifest, previous);
  const eligibility = createStudyWorkerSessionEligibility(root, parseStartupConfig("module:custom.actual-study"), sessions);
  assert.equal(eligibility("selected-parent"), true, "configured flat sessions directory is authoritative");
  writeFileSync(parent, `${JSON.stringify({ type: "session", id: "selected-parent" })}\n`);
  assert.equal(eligibility("selected-parent"), false, "a changed parent binding invalidates admission cached by file stamp");
  assert.equal(createStudyWorkerSessionEligibility(root, parseStartupConfig("study-research"), sessions)("selected-parent"), false, "ordinary session without a validated Harness binding is not a builtin Study parent");
});

test("worker manifest cache evicts least-recently-used identities at its entry limit", (t) => {
  const root = temporary(t), bytes = Buffer.from("export {};\n"), archives = [];
  const definition = { version: 1, modePackId: "custom.cache.study", revision: 1, title: "Study", description: "fixture", category: "general", role: "general", runtimeMode: "general", provider: null, model: null, thinkingLevel: "medium", externalKnowledgePolicy: "allow", courseRequired: false, tools: [], components: [], systemPrompt: "Study fixture", instructions: [] };
  for (let index = 0; index < 257; index++) {
    const file = { path: `harness/study-${index}.mjs`, bytes: bytes.length, contentHash: `sha256:${sha256Hex(bytes)}`, base64: bytes.toString("base64") };
    const archive = createPortableModePackage({ moduleId: "custom.cache", definition, resources: [], files: [file], frontend: null, projectCapabilities: [], targetPlatform: { os: process.platform, arch: process.arch }, externalDependencies: [],
      runtimeAssets: [{ kind: "harness", id: "study-research", version: "1", entry: file.path, contentHash: file.contentHash, files: [file.path] }] });
    const directory = join(root, "mode-packs", "packages", archive.packageContentHash.slice(7)); mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "manifest.json"), JSON.stringify(archive));
    archives.push(archive);
  }
  const nativeOpen = fs.openSync;
  let opens = 0;
  fs.openSync = function (file, ...args) {
    if (typeof file === "string" && file.startsWith(root) && file.endsWith("manifest.json")) opens += 1;
    return nativeOpen.call(this, file, ...args);
  };
  syncBuiltinESMExports();
  try {
    const admit = index => assertStudyWorkerPackageAvailable(root, parseStartupConfig(`package:${archives[index].packageContentHash}`));
    for (let index = 0; index < 256; index++) admit(index);
    assert.equal(opens, 256);
    admit(0);
    assert.equal(opens, 256, "a recently used package stays cached");
    admit(256);
    admit(1);
    assert.equal(opens, 258, "the oldest identity is revalidated after eviction");
    admit(0);
    assert.equal(opens, 258);
  } finally {
    fs.openSync = nativeOpen;
    syncBuiltinESMExports();
  }
});

test("a live detached coordinator with a different startup fingerprint cannot be reused", async (t) => {
  const root = temporary(t);
  const database = new DatabaseSync(":memory:"); t.after(() => database.close());
  const databasePath = join(root, "state.sqlite"), coordinatorId = "primary";
  const launchKey = contentHash({ databasePath, coordinatorId });
  const config = { databasePath, scriptPath: join(root, "worker.mjs"), runRootDirectory: join(root, "runs"), artifactDirectory: join(root, "artifacts"), nodeExecutablePath: process.execPath, intervalMs: 1000, workerLeaseMs: 30000 };
  const record = { version: 1, ...config, launchKey, coordinatorId, workerToken: "fixture-token", processId: null, processCreationIdentity: null, status: "starting", launchedAt: new Date().toISOString(), lastHeartbeatAt: null, leaseExpiresAt: new Date(Date.now() + 30000).toISOString(), lastError: null, startupConfigFingerprint: "a".repeat(64) };
  database.exec("CREATE TABLE pi_study_execution_detached_worker (launch_key TEXT PRIMARY KEY,payload TEXT NOT NULL,payload_hash TEXT NOT NULL)");
  database.prepare("INSERT INTO pi_study_execution_detached_worker VALUES(?,?,?)").run(launchKey, stableStringify(record), contentHash(record));
  await assert.rejects(ensureDetachedStudyExecutionCoordinator(database, { ...config, startupConfigFingerprint: "b".repeat(64) }), { code: "DETACHED_COORDINATOR_CONFIG_CONFLICT" });
  assert.equal(database.prepare("SELECT payload FROM pi_study_execution_detached_worker").get().payload, stableStringify(record));
});

test("reading worker never claims a disabled candidate or constructs a model runtime", async () => {
  const queued = { projectId: "p", sessionId: "disabled-parent", taskId: "task", status: "queued" };
  const before = structuredClone(queued);
  const result = await runStudyAgentWorker({ harness: { studyAgentQueue: { listClaimable: () => [queued], claim: () => { throw new Error("disabled task claimed"); } } }, projectId: "p", agentDir: resolve(".fixture-agent"),
    canStartSession: () => false, createRuntime: () => { throw new Error("model constructed"); } });
  assert.deepEqual(result, { completed: 0, failed: 0 });
  assert.deepEqual(queued, before);
});

test("environment worker skips a disabled durable operation without reading its plan or changing the row", async (t) => {
  let db, harness;
  const root = temporary(t, () => { db?.close(); harness?.close(); });
  const path = join(root, "state.sqlite");
  harness = new LearningHarness({ databasePath: path });
  harness.claimEnvironmentPackageOperation("p", "empty");
  db = new DatabaseSync(path);
  const now = "2026-10-15T00:00:00Z";
  const operation = { operationId: "op", projectId: "p", sessionId: "disabled-parent", planId: "plan", planRevision: 1, planHash: contentHash("plan"), requestId: "request", consentedAt: now, status: "queued", workerId: null, leaseExpiresAt: null, installer: null, installerExitedAt: null, reconciledAt: null, attempts: 0, diagnostic: null, result: null, createdAt: now, updatedAt: now, startedAt: null, completedAt: null };
  const value = { ...operation, contentHash: contentHash(operation) };
  db.prepare("INSERT INTO pi_study_environment_package_operation(operation_id,project_id,session_id,plan_id,request_id,status,lease_expires_at,created_at,updated_at,payload,payload_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run("op", "p", "disabled-parent", "plan", "request", "queued", null, now, now, stableStringify(value), contentHash(value));
  const before = db.prepare("SELECT * FROM pi_study_environment_package_operation").get();
  assert.deepEqual(await runStudyEnvironmentWorker(harness, { projectId: "p", workerId: "disabled", canStartSession: () => false }), { completed: 0, failed: 0, unknown: 0, needsInput: 0 });
  assert.deepEqual(db.prepare("SELECT * FROM pi_study_environment_package_operation").get(), before);
});

test("environment worker keeps waiting when execution blocks claim before eligibility is inspected", async () => {
  let claims = 0;
  let stateReads = 0;
  const canStartSession = sessionId => sessionId === "enabled-parent";
  const harness = {
    claimEnvironmentPackageOperation() { claims++; return null; },
    environmentPackageDrainState(projectId, eligible) {
      assert.equal(projectId, "p");
      assert.equal(eligible, canStartSession);
      assert.equal(eligible("enabled-parent"), true);
      assert.equal(eligible("disabled-parent"), false);
      stateReads++;
      return stateReads === 1
        ? { queued: 1, runnable: 0, waiting: 1, needsInput: 0, activeExecutionJobs: 1 }
        : { queued: 0, runnable: 0, waiting: 0, needsInput: 0, activeExecutionJobs: 0 };
    },
  };
  assert.deepEqual(await runStudyEnvironmentWorker(harness, { projectId: "p", workerId: "waiting", canStartSession }), {
    completed: 0, failed: 0, unknown: 0, needsInput: 0,
  });
  assert.equal(claims, 2, "the same worker must retry after execution can release its resource fence");
  assert.equal(stateReads, 2);
});

test("execution coordinator preserves a disabled queued job and its Host task without calling adapters", async (t) => {
  let harness;
  const root = temporary(t, () => harness?.close());
  harness = new LearningHarness({ databasePath: join(root, "execution.sqlite") });
  harness.projectWorkspaces.create({ id: "p", title: "Fixture", cwd: root, courseProjectId: null, defaults: null });
  harness.projectWorkspaces.move("disabled-parent", "p");
  const phase = harness.studyResearch.bindSession("p", "disabled-parent");
  const scope = { projectId: "p", sessionId: "disabled-parent", expectedPhaseRevision: phase.revision };
  const context = harness.studyResearch.registerTrustedRunnerContext(scope, "fixture");
  harness.studyExecution.configureTrustedPolicy({ maxConcurrentRuns: 1, maxCpuMilliCores: 1000, maxMemoryMiB: 512, leaseDurationMs: 1000 }, 0);
  const manifest = { codeHash: contentHash("code"), parameterHash: contentHash("params"), inputHashes: {}, environmentHash: contentHash("env") };
  const job = harness.studyExecution.enqueueStudy(scope, { dispatchKey: "disabled", kind: "execution", manifest,
    admission: { purpose: "Fixture", language: "python", maxWallSeconds: 1, maxMemoryMiB: 128 }, producerContextId: context.contextId,
    resources: { cpuMilliCores: 100, memoryMiB: 128, wallTimeMs: 500, diskBytes: 1024 }, quota: { maxRuns: 1, maxCumulativeWallTimeMs: 500, maxCumulativeDiskBytes: 1024, expiresAt: null } }).job;
  const tasks = harness.studyResearch.listTasks(scope);
  const coordinator = harness.createStudyExecutionCoordinator({ coordinatorId: "disabled-worker", adapters: [{ kind: "fixture", prepare: () => { throw new Error("disabled execution prepared"); } }], artifactDirectory: join(root, "observations"), canStartJob: candidate => {
    assert.equal(candidate.sessionId, "disabled-parent"); return false;
  } });
  assert.ok(coordinator instanceof StudyExecutionCoordinator);
  assert.deepEqual(await coordinator.tick(), { claimedJobId: null, reconciledJobIds: [] });
  assert.deepEqual(harness.studyExecution.getJob(job.queueJobId), job);
  assert.deepEqual(harness.studyResearch.listTasks(scope), tasks);
});
