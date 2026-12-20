import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AgentSessionWrapper, startRpcSession, warmSwitchHarnessProfile, withExtensionTools } = await jiti.import("./rpc-manager.ts");
const { getLearningHarness, bindHarnessCourse } = await jiti.import("./harness-server.ts");
const { writeBuiltInSubagentsEnabled } = await jiti.import("./subagent-settings.ts");
const { RuntimeSessionHost } = await jiti.import("../../../packages/pi-runtime-host/src/index.ts");

function assertNativeSubagentProtocol(session, enabled = true) {
  const names = new Set(session.inner.getActiveToolNames());
  for (const retired of ["Agent", "get_subagent_result", "steer_subagent"]) assert.equal(names.has(retired), false, `${retired} is retired`);
  assert.equal(names.has("subagent"), enabled, "the native subagent tool follows the selected profile");
  assert.equal(names.has("subagent_supervisor"), enabled, "the native supervisor tool follows the selected profile");
  if (!enabled) assert.equal(names.has("bg_wait"), false, "background wait is unavailable when built-in subagents are disabled");
}

function registerRpcTestCleanup(t, directory, savedEnvironment, sessions) {
  t.after(async () => {
    const errors = [];
    for (const session of sessions) {
      try { await session.shutdown(); } catch (error) { errors.push(error); }
    }
    try { globalThis.__piLearningHarness?.close(); } catch (error) { errors.push(error); }
    globalThis.__piLearningHarness = undefined;
    for (const [key, value] of Object.entries(savedEnvironment)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    try { await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, "RPC test cleanup failed");
  });
}

function materializeSessionJsonl(manager) {
  manager.appendMessage({ role: "user", content: "persist transcript", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "fixture response" }],
    api: "test",
    provider: "test",
    model: "test",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: Date.now(),
  });
}

test("bound chat-only sessions retain only the internal grounded submit tool", () => {
  const session = {
    settingsManager: { getDefaultTools: () => ["read", "bash"] },
    getAllTools: () => [
      { name: "read" },
      { name: "bash" },
      { name: "submit_grounded_answer" },
      { name: "unrelated_extension" },
    ],
  };
  assert.deepEqual(withExtensionTools(session, [], ["submit_grounded_answer"]), ["submit_grounded_answer"]);
  assert.deepEqual(withExtensionTools(session, [], []), []);
});

test("startRpcSession keeps the grounded tool course-bound until a profile is committed", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-web-rpc-grounded-tools-"));
  const savedEnvironment = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_CODING_AGENT_SESSION_DIR: process.env.PI_CODING_AGENT_SESSION_DIR, PI_LEARNING_HARNESS_DIR: process.env.PI_LEARNING_HARNESS_DIR };
  const sessions = [];
  registerRpcTestCleanup(t, directory, savedEnvironment, sessions);
  process.env.PI_CODING_AGENT_DIR = join(directory, "agent");
  process.env.PI_CODING_AGENT_SESSION_DIR = join(directory, "sessions");
  process.env.PI_LEARNING_HARNESS_DIR = join(directory, "harness");
  await mkdir(process.env.PI_CODING_AGENT_DIR, { recursive: true });
    const bound = await startRpcSession(`bound-${Date.now()}`, "", directory, {
      toolNames: [],
      harnessCourseVersionId: "course-version-fixture",
    });
    sessions.push(bound.session);
    await bound.session.waitUntilReady();
    assert.deepEqual(bound.session.inner.getActiveToolNames(), ["submit_grounded_answer"]);
    assert.ok(bound.session.inner.getAllTools().some((tool) => tool.name === "submit_grounded_answer"));
    await bound.session.send({ type: "reload" });
    assert.deepEqual(bound.session.inner.getActiveToolNames(), ["submit_grounded_answer"]);
    assertNativeSubagentProtocol(bound.session, false);
    await bound.session.shutdown();

    const ordinary = await startRpcSession(`ordinary-${Date.now()}`, "", directory, { toolNames: [] });
    sessions.push(ordinary.session);
    assert.deepEqual(ordinary.session.inner.getActiveToolNames(), []);
    assert.equal(ordinary.session.inner.getAllTools().some((tool) => tool.name === "submit_grounded_answer"), false);
    await ordinary.session.shutdown();
});

const memoryTools = ["memory_write", "scratchpad", "memory_read", "memory_forget", "memory_restore", "memory_search", "memory_status", "recall"];
const profileTools = (session, expected) => assert.deepEqual(session.inner.getActiveToolNames().toSorted(), [...expected, ...memoryTools].toSorted());

test("warm profile switch rebuilds one bound Pi session with a strict snapshot allowlist", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-web-rpc-profile-switch-"));
  const savedEnvironment = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_LEARNING_HARNESS_DIR: process.env.PI_LEARNING_HARNESS_DIR };
  const sessions = [];
  registerRpcTestCleanup(t, directory, savedEnvironment, sessions);
  process.env.PI_CODING_AGENT_DIR = join(directory, "agent");
  process.env.PI_LEARNING_HARNESS_DIR = join(directory, "harness");
  await mkdir(process.env.PI_CODING_AGENT_DIR, { recursive: true });
    const harness = getLearningHarness();
    const course = await harness.publishCourseVersion("switch-course", [{
      name: "course.md", kind: "markdown", mediaType: "text/markdown", content: "# Switch\n\nGrounded evidence.",
    }], { createdAt: "2026-08-30T18:00:00.000Z" });
    let started = await startRpcSession(`switch-${Date.now()}`, "", directory, { harnessCourseVersionId: course.courseVersionId });
    sessions.push(started.session);
    const bound = bindHarnessCourse(started.session.inner.sessionManager, course.courseVersionId);
    started.session.activateHarnessProfile(bound.snapshot);
    profileTools(started.session, ["submit_grounded_answer", "subagent", "bg_wait", "subagent_supervisor", "contact_supervisor", "harness_evolution", "subagent_launch", "ask_user", "codemode"]);
    assertNativeSubagentProtocol(started.session);
    await started.session.send({ type: "reload" });
    profileTools(started.session, ["submit_grounded_answer", "subagent", "bg_wait", "subagent_supervisor", "contact_supervisor", "harness_evolution", "subagent_launch", "ask_user", "codemode"]);
    const subagentSettingsPath = join(process.env.PI_CODING_AGENT_DIR, "agents", "settings.json");
    writeBuiltInSubagentsEnabled(false, subagentSettingsPath);
    await started.session.send({ type: "reload" });
    assertNativeSubagentProtocol(started.session, false);
    profileTools(started.session, ["submit_grounded_answer", "harness_evolution", "ask_user", "codemode"]);
    writeBuiltInSubagentsEnabled(true, subagentSettingsPath);
    await started.session.send({ type: "reload" });
    profileTools(started.session, ["submit_grounded_answer", "subagent", "bg_wait", "subagent_supervisor", "contact_supervisor", "harness_evolution", "subagent_launch", "ask_user", "codemode"]);
    assertNativeSubagentProtocol(started.session);
		materializeSessionJsonl(started.session.inner.sessionManager);
    const sessionId = started.realSessionId;
		const sessionFile = started.session.sessionFile;
		assert.ok(sessionFile);
    const practice = harness.prepareProfileTransition({
      sessionId,
      targetProfileId: "practice",
      expectedSnapshotId: bound.snapshot.resourceSnapshotId,
      idempotencyKey: "test-to-practice",
      createdAt: "2026-08-30T18:00:01.000Z",
    });
    let switched;
    try {
      const switching = warmSwitchHarnessProfile(sessionId, practice);
      await assert.rejects(
        () => started.session.send({ type: "prompt", message: "must not enter while profile changes" }),
        /profile transition is in progress/i,
      );
      switched = await switching;
    } catch (error) {
      console.error("warm profile switch fixture failed", error);
      throw error;
    }
    assert.equal(switched.sessionId, sessionId);
    sessions.push(switched);
    assert.equal(switched.sessionFile, sessionFile);
    profileTools(switched, ["ask_user", "caw", "codemode"]);
    assertNativeSubagentProtocol(switched, false);
    assert.equal(harness.findCurrentSession(sessionId)?.snapshot.profileId, "practice");
    assert.equal(harness.findCurrentSession(sessionId)?.binding.revision, 2);
		const journalEntries = switched.inner.sessionManager.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === "learning-harness:runtime-journal/v1");
		assert.equal(journalEntries.length, 4);
    await assert.rejects(
      () => jiti.import("./rpc-manager.ts").then(({ setRpcSessionTools }) => setRpcSessionTools(sessionId, sessionFile, ["bash"])),
      /Profile selector instead of set_tools/,
    );
    await switched.shutdown();
});

test("profile candidate failure aborts pending state and the transition lock rejects mutations", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-web-rpc-profile-abort-"));
  const savedEnvironment = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_LEARNING_HARNESS_DIR: process.env.PI_LEARNING_HARNESS_DIR };
  const sessions = [];
  registerRpcTestCleanup(t, directory, savedEnvironment, sessions);
  process.env.PI_CODING_AGENT_DIR = join(directory, "agent");
  process.env.PI_LEARNING_HARNESS_DIR = join(directory, "harness");
  await mkdir(process.env.PI_CODING_AGENT_DIR, { recursive: true });
    const harness = getLearningHarness();
    const course = await harness.publishCourseVersion("abort-course", [{
      name: "course.md", kind: "markdown", mediaType: "text/markdown", content: "# Abort\n\nEvidence.",
    }], { createdAt: "2026-08-30T19:00:00.000Z" });
    const started = await startRpcSession(`abort-${Date.now()}`, "", directory, { harnessCourseVersionId: course.courseVersionId });
    sessions.push(started.session);
    const bound = bindHarnessCourse(started.session.inner.sessionManager, course.courseVersionId);
    started.session.activateHarnessProfile(bound.snapshot);
    materializeSessionJsonl(started.session.inner.sessionManager);
    started.session.setProfileTransitionLocked(true);
    await assert.rejects(() => started.session.send({ type: "prompt", message: "blocked" }), /profile transition is in progress/i);
    await started.session.send({ type: "get_state" });
    started.session.setProfileTransitionLocked(false);

    const prepared = harness.prepareProfileTransition({
      sessionId: started.realSessionId,
      targetProfileId: "practice",
      expectedSnapshotId: bound.snapshot.resourceSnapshotId,
      idempotencyKey: "candidate-failure",
      createdAt: "2026-08-30T19:00:01.000Z",
    });
    await assert.rejects(
      () => warmSwitchHarnessProfile(started.realSessionId, {
        idempotencyKey: prepared.idempotencyKey,
        snapshot: { ...prepared.snapshot, resources: [] },
      }),
      /missing its required learning-harness extension/i,
    );
    assert.equal(harness.findCurrentSession(started.realSessionId)?.pendingProfileTransition, null);
    assert.equal(harness.findCurrentSession(started.realSessionId)?.snapshot.resourceSnapshotId, bound.snapshot.resourceSnapshotId);
    assert.equal((await started.session.send({ type: "get_state" })).sessionId, started.realSessionId);
    assert.equal(harness.prepareProfileTransition({
      sessionId: started.realSessionId,
      targetProfileId: "practice",
      expectedSnapshotId: bound.snapshot.resourceSnapshotId,
      idempotencyKey: "retry-after-candidate-failure",
      createdAt: "2026-08-30T19:00:02.000Z",
    }).targetProfileId, "practice");
    harness.abortPreparedProfileTransition(started.realSessionId, "retry-after-candidate-failure", bound.snapshot.resourceSnapshotId);
    await started.session.shutdown();
});

test("profile transition acquisition rejects a prompt already waiting for extension admission", async () => {
  const manager = SessionManager.inMemory(tmpdir());
  let releaseBinding;
  const binding = new Promise((resolve) => { releaseBinding = resolve; });
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    subscribe() { return () => {}; },
    extensionRunner: { emit: async () => undefined },
    bindExtensions: async () => binding,
    agent: { state: {} },
    prompt: async (_message, options) => { options.preflightResult?.("started"); },
    dispose() {},
  });
  wrapper.start();
  wrapper.beginExtensionBinding();
  const pendingPrompt = wrapper.send({ type: "prompt", message: "wait for extension bind" });
  await Promise.resolve();
  assert.equal(wrapper.tryAcquireProfileTransition(), false);
  releaseBinding();
  await pendingPrompt;
  assert.equal(wrapper.tryAcquireProfileTransition(), true);
  wrapper.releaseProfileTransition();
  wrapper.destroy();
});

test("reopening a journal-ahead profile uses the reconciled snapshot allowlist in both directions", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-web-rpc-profile-reopen-"));
  const savedEnvironment = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_LEARNING_HARNESS_DIR: process.env.PI_LEARNING_HARNESS_DIR };
  const sessions = [];
  registerRpcTestCleanup(t, directory, savedEnvironment, sessions);
  process.env.PI_CODING_AGENT_DIR = join(directory, "agent");
  process.env.PI_LEARNING_HARNESS_DIR = join(directory, "harness");
  await mkdir(process.env.PI_CODING_AGENT_DIR, { recursive: true });
    let harness = getLearningHarness();
    const course = await harness.publishCourseVersion("reopen-course", [{
      name: "course.md", kind: "markdown", mediaType: "text/markdown", content: "# Reopen\n\nEvidence.",
    }], { createdAt: "2026-08-30T20:00:00.000Z" });
    let started = await startRpcSession(`reopen-${Date.now()}`, "", directory, { harnessCourseVersionId: course.courseVersionId });
    sessions.push(started.session);
    const bound = bindHarnessCourse(started.session.inner.sessionManager, course.courseVersionId);
    started.session.activateHarnessProfile(bound.snapshot);
    materializeSessionJsonl(started.session.inner.sessionManager);
    const sessionId = started.realSessionId;
    const sessionFile = started.session.sessionFile;

    const appendJournalAhead = (prepared, binding) => {
      const runtime = new RuntimeSessionHost(started.session.inner.sessionManager);
      runtime.recordResourceSnapshot({
        version: prepared.snapshot.version,
        resourceSnapshotId: prepared.snapshot.resourceSnapshotId,
        profileId: prepared.snapshot.profileId,
        profileRevision: prepared.snapshot.profileRevision,
        courseVersionId: prepared.snapshot.courseVersionId,
        contentHash: prepared.snapshot.contentHash,
        createdAt: prepared.snapshot.createdAt,
      }, `resource-snapshot:${prepared.snapshot.resourceSnapshotId}`);
      runtime.recordSessionBinding({
        ...binding,
        resourceSnapshotId: prepared.snapshot.resourceSnapshotId,
        revision: binding.revision + 1,
      }, `session-binding:${binding.bindingId}:revision:${binding.revision + 1}`);
    };

    const practice = harness.prepareProfileTransition({
      sessionId, targetProfileId: "practice", expectedSnapshotId: bound.snapshot.resourceSnapshotId,
      idempotencyKey: "reopen-practice", createdAt: "2026-08-30T20:00:01.000Z",
    });
    appendJournalAhead(practice, bound.binding);
    await started.session.shutdown();
    harness.close();
    globalThis.__piLearningHarness = undefined;
    started = await startRpcSession(sessionId, sessionFile, undefined);
    sessions.push(started.session);
    harness = getLearningHarness();
    assert.equal(harness.findCurrentSession(sessionId)?.snapshot.profileId, "practice");
    profileTools(started.session, ["ask_user", "caw", "codemode"]);
    assertNativeSubagentProtocol(started.session, false);

    const learn = harness.prepareProfileTransition({
      sessionId, targetProfileId: "student-learn", expectedSnapshotId: practice.snapshot.resourceSnapshotId,
      idempotencyKey: "reopen-learn", createdAt: "2026-08-30T20:00:02.000Z",
    });
    appendJournalAhead(learn, harness.findCurrentSession(sessionId).binding);
    await started.session.shutdown();
    harness.close();
    globalThis.__piLearningHarness = undefined;
    started = await startRpcSession(sessionId, sessionFile, undefined);
    sessions.push(started.session);
    assert.equal(getLearningHarness().findCurrentSession(sessionId)?.snapshot.profileId, "student-learn");
    profileTools(started.session, ["submit_grounded_answer", "ask_user", "caw", "codemode"]);
    assertNativeSubagentProtocol(started.session, false);
    await started.session.shutdown();
});

test("get_tools preserves the SDK tool definition fields", async () => {
  const source = await readFile(new URL("./rpc-manager-base.ts", import.meta.url), "utf8");
  const getToolsSource = source.slice(
    source.indexOf('case "get_tools"'),
    source.indexOf('case "get_commands"'),
  );

  assert.match(getToolsSource, /\.getAllTools\(\)/);
  assert.match(getToolsSource, /\.\.\.t,/);
  assert.match(getToolsSource, /active: active\.has\(t\.name\)/);
});

test("RPC session startup preloads extension-registered providers before restoring models", async () => {
  const source = await readFile(new URL("./rpc-manager-base.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  assert.match(startupSource, /createAgentSessionServices\(/);
  assert.match(startupSource, /createAgentSessionFromServices\(/);
  assert.doesNotMatch(startupSource, /await createAgentSession\(/);
});

test("obsolete child records remain readable without the old dispatcher", async () => {
  const source = await readFile(new URL("./rpc-manager-base.ts", import.meta.url), "utf8");
  assert.match(source, /readSubagentSessionResources\(/);
  assert.match(source, /createHostBaselineExtensions\(/);
  assert.doesNotMatch(source, /createSubagentController|createSubagentExtension|listSubagentProfiles/);
});

test("running snapshots expose sessions with suppressed completion notifications", async () => {
  const source = await readFile(new URL("./rpc-manager-base.ts", import.meta.url), "utf8");
  const runningRouteSource = await readFile(new URL("../app/api/agent/running/route.ts", import.meta.url), "utf8");
  const sessionsRouteSource = await readFile(new URL("../app/api/sessions/route.ts", import.meta.url), "utf8");
  const snapshotSource = source.slice(
    source.indexOf("export function getCompletionNotificationSuppressedRpcSessionIds"),
    source.indexOf("// ----------------------------------------------------------------------------", source.indexOf("export function getCompletionNotificationSuppressedRpcSessionIds")),
  );

  assert.match(snapshotSource, /session\.isRunning\(\) && session\.hasSuppressedCompletionNotifications\(\)/);
  assert.match(runningRouteSource, /completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds\(\)/);
  assert.match(sessionsRouteSource, /completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds\(\)/);
});

test("RPC session startup resolves and passes the SDK-native enabled model scope", async () => {
  const source = await readFile(new URL("./rpc-manager-base.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));
  const resolveIndex = startupSource.indexOf("resolveVisibleModels(");
  const createIndex = startupSource.indexOf("createAgentSessionFromServices(");

  assert.ok(resolveIndex >= 0);
  assert.ok(createIndex > resolveIndex);
  assert.match(startupSource, /selectInitialModelScope\(/);
  assert.match(startupSource, /scopedModels: \[\.\.\.scope\.scopedModels\]/);
  assert.match(startupSource, /model: startupModel/);
  assert.match(startupSource, /thinkingLevel: initial\.thinkingLevel/);
});

test("RPC session startup treats only sessions with messages as continuing", async () => {
  const source = await readFile(new URL("./rpc-manager-base.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  assert.match(
    startupSource,
    /const hasExistingMessages = branch\.some\(\(entry\) => entry\.type === "message" && entry\.message\.role !== "system"\)/,
  );
  assert.match(startupSource, /const initial = harnessSnapshot \? selectInitialModelScope/);
  assert.match(startupSource, /\}\) : hasExistingMessages/);
  assert.match(startupSource, /getLatestModelChange\(branch as unknown as SessionEntry\[\]\)/);
  assert.match(startupSource, /model: startupModel/);
  assert.doesNotMatch(startupSource, /const initial = sessionFile/);
  assert.match(startupSource, /defaultModel: sessionManager\.buildSessionContext\(\)\.model/);
});

test("RPC session startup opens an existing session file only once and trusts its cwd", async () => {
  const source = await readFile(new URL("./rpc-manager-base.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));
  const routeSource = await readFile(new URL("../app/api/agent/[id]/route.ts", import.meta.url), "utf8");
  const eventRouteSource = await readFile(new URL("../app/api/agent/[id]/events/route.ts", import.meta.url), "utf8");
  const autoNameRouteSource = await readFile(new URL("../app/api/sessions/[id]/auto-name/route.ts", import.meta.url), "utf8");

  assert.equal((startupSource.match(/SessionManager\.open\(/g) ?? []).length, 1);
  assert.match(startupSource, /const sessionCwd = sessionManager\.getCwd\(\)/);
  assert.match(startupSource, /projectTrustReloadOptions\(sessionCwd, agentDir\)/);
  assert.match(startupSource, /cwd: sessionCwd/);
  for (const route of [routeSource, eventRouteSource, autoNameRouteSource]) {
    assert.doesNotMatch(route, /SessionManager\.open\(/);
  }
});

test("RPC wrapper avoids per-chunk idle maintenance", async () => {
  const source = await readFile(new URL("./rpc-manager-base.ts", import.meta.url), "utf8");
  const startSource = source.slice(
    source.indexOf("  start(): void"),
    source.indexOf("  beginExtensionBinding"),
  );

  assert.match(startSource, /IDLE_RESET_EVENT_TYPES\.has\(event\.type\)/);
  assert.doesNotMatch(startSource, /subscribe\(\(event: AgentEvent\) => \{\s*this\.resetIdleTimer\(\)/);
});

test("normal session teardown paths use graceful extension shutdown", async () => {
  const source = await readFile(new URL("./rpc-manager-base.ts", import.meta.url), "utf8");
  const deleteRouteSource = await readFile(new URL("../app/api/sessions/[id]/route.ts", import.meta.url), "utf8");
  const deleteServiceSource = await readFile(new URL("./session-delete.ts", import.meta.url), "utf8");
  const trustRouteSource = await readFile(new URL("../app/api/project-trust/route.ts", import.meta.url), "utf8");
  const idleSource = source.slice(
    source.indexOf("  private resetIdleTimer"),
    source.indexOf("  private persistBashOnlySession"),
  );
  const forkSource = source.slice(
    source.indexOf('case "fork"'),
    source.indexOf('case "clone"'),
  );
  const cloneSource = source.slice(
    source.indexOf('case "clone"'),
    source.indexOf('case "navigate_tree"'),
  );
  const replacementShutdownSource = source.slice(
    source.indexOf("  private async shutdownAfterSessionReplacement"),
    source.indexOf("  async send("),
  );

  assert.match(idleSource, /this\.shutdown\(\{ reason: "reload" \}\)/);
  assert.match(replacementShutdownSource, /await this\.shutdown\(\)/);
  assert.match(forkSource, /shutdownAfterSessionReplacement\("fork"\)/);
  assert.match(cloneSource, /shutdownAfterSessionReplacement\("clone"\)/);
  assert.match(deleteRouteSource, /await deleteSessions\(\[id\]\)/);
  assert.match(deleteServiceSource, /await getRpcSession\(deletedId\)\?\.shutdown\(\)/);
  assert.match(trustRouteSource, /await destroyRpcSessionsForCwd\(result\.cwd\)/);
});

test("clone copies the requested leaf into a child session", async () => {
  const source = await readFile(new URL("./rpc-manager-base.ts", import.meta.url), "utf8");
  const cloneSource = source.slice(
    source.indexOf('case "clone"'),
    source.indexOf('case "navigate_tree"'),
  );

  assert.match(cloneSource, /typeof command\.leafId === "string"/);
  assert.match(cloneSource, /branchHasAssistant/);
  assert.match(cloneSource, /createBranchedSession\(leafId\)/);
  assert.match(cloneSource, /cacheSessionPath\(newSessionId, clonedPath\)/);
  assert.match(cloneSource, /invalidateSessionListCache\(\)/);
  assert.match(cloneSource, /return \{ cancelled: false, newSessionId \}/);
});

test("grounded outbound gate suppresses raw assistant deltas and exposes only the canonical final message", () => {
  const manager = SessionManager.inMemory(tmpdir());
  let subscribed;
  const canonical = { role: "assistant", content: [{ type: "text", text: "<!-- learning-harness:published receipt -->" }] };
  const raw = { role: "assistant", content: [{ type: "text", text: "raw model text" }] };
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionManager: manager,
    isStreaming: true,
    isCompacting: false,
    isBashRunning: false,
    subscribe(listener) { subscribed = listener; return () => {}; },
    extensionRunner: { emit: async () => {} },
    agent: { state: { streamingMessage: raw } },
    dispose() {},
  }, {
    groundedAnswerGate: {
      isActive: () => true,
      suppressSnapshot: () => true,
      enforceFinalMessage: (message) => {
        message.content = canonical.content;
        return message;
      },
    },
  });
  const events = [];
  wrapper.onEvent((event) => events.push(event));
  wrapper.start();
  const user = { role: "user", content: "question" };
  subscribed({ type: "message_start", message: user });
  subscribed({ type: "message_start", message: raw });
  subscribed({ type: "message_update", message: raw, assistantMessageEvent: { type: "text_delta", delta: "raw" } });
  const end = { type: "message_end", message: raw };
  subscribed(end);
  assert.equal(wrapper.streamingMessage, undefined);
  assert.deepEqual(events, [
    { type: "message_start", message: user },
    { type: "message_end", message: raw },
  ]);
  assert.equal(end.message, raw);
  assert.equal(events[1].message, raw);
  assert.deepEqual(raw.content, canonical.content);
  wrapper.destroy();
});

test("root fork materializes an empty child JSONL linked to its exact parent", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-root-fork-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendMessage({ role: "user", content: "root fork fixture", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "fixture response" }],
    api: "test",
    provider: "test",
    model: "test",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const sourceFile = manager.getSessionFile();
  const rootEntry = manager.getBranch().find((entry) => !entry.parentId);
  assert.ok(sourceFile);
  assert.ok(rootEntry);
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: { emit: async () => undefined },
    agent: { state: {} },
    dispose() {},
  });

  try {
    const result = await wrapper.send({ type: "fork", entryId: rootEntry.id });
    assert.equal(result.cancelled, false);
    const sessions = await SessionManager.list(root, sessionDir);
    const childInfo = sessions.find((session) => session.id === result.newSessionId);
    assert.ok(childInfo);
    const child = SessionManager.open(childInfo.path, sessionDir);
    assert.equal(child.getHeader()?.parentSession, sourceFile);
    assert.equal(child.getBranch().length, 0);
  } finally {
    wrapper.destroy();
    const sessions = await SessionManager.list(root, sessionDir);
    await Promise.all(sessions.map((session) => unlink(session.path)));
    await rmdir(sessionDir);
    await rmdir(root);
  }
});

test("fork_branch copies the selected assistant entry without replacing the source session", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-quoted-branch-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendMessage({ role: "user", content: "source prompt", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "selected response" }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const selectedEntryId = manager.getLeafId();
  const sourceFile = manager.getSessionFile();
  let forkedFile;
  let disposed = false;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: {},
    agent: { state: {} },
    dispose() { disposed = true; },
  });

  try {
    const result = await wrapper.send({ type: "fork_branch", entryId: selectedEntryId });
    const sessions = await SessionManager.list(root, sessionDir);
    const forkedInfo = sessions.find((session) => session.id === result.newSessionId);
    assert.ok(forkedInfo);
    forkedFile = forkedInfo.path;
    assert.equal(SessionManager.open(forkedFile, sessionDir).getLeafId(), selectedEntryId);
    assert.equal(manager.getLeafId(), selectedEntryId);
    assert.equal(disposed, false);
  } finally {
    wrapper.destroy();
    if (forkedFile) await unlink(forkedFile);
    if (sourceFile) await unlink(sourceFile);
    await rmdir(sessionDir);
    await rmdir(root);
  }
});

test("fork before the first message persists a reopenable message-free child session", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-root-fork-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  const settingsEntryId = manager.appendModelChange("test", "test-model");
  const firstEntryId = manager.appendMessage({ role: "user", content: "source prompt", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "source response" }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const sourceFile = manager.getSessionFile();
  let forkedFile;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: { emit: async () => {} },
    agent: { state: {} },
    dispose() {},
  });

  try {
    const result = await wrapper.send({ type: "fork", entryId: firstEntryId });
    const sessions = await SessionManager.list(root, sessionDir);
    const forkedInfo = sessions.find((session) => session.id === result.newSessionId);
    assert.ok(forkedInfo);
    forkedFile = forkedInfo.path;

    const forked = SessionManager.open(forkedFile, sessionDir);
    assert.equal(forked.getHeader().parentSession, sourceFile);
    assert.equal(forked.getLeafId(), settingsEntryId);
    assert.deepEqual(forked.getEntries(), [manager.getEntry(settingsEntryId)]);
  } finally {
    wrapper.destroy();
    if (forkedFile) await unlink(forkedFile);
    if (sourceFile) await unlink(sourceFile);
    await rmdir(sessionDir);
    await rmdir(root);
  }
});

function assistantFixture(text) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

test("fork and fork_branch copy finished entries while the source keeps running", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-running-fork-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  const firstUserId = manager.appendMessage({ role: "user", content: "first prompt", timestamp: Date.now() });
  const firstAssistantId = manager.appendMessage(assistantFixture("first response"));
  // The turn the agent is still running: its user message is already on disk.
  const runningUserId = manager.appendMessage({ role: "user", content: "running prompt", timestamp: Date.now() });
  const sourceFile = manager.getSessionFile();
  const sourceBefore = await readFile(sourceFile, "utf8");
  const forkedFiles = [];
  let disposed = false;
  let shutdownEvents = 0;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: true,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: { emit: async () => { shutdownEvents += 1; } },
    agent: { state: {} },
    dispose() { disposed = true; },
  });

  try {
    const forked = await wrapper.send({ type: "fork", entryId: runningUserId });
    const branched = await wrapper.send({ type: "fork_branch", entryId: firstAssistantId });
    const sessions = await SessionManager.list(root, sessionDir);
    for (const result of [forked, branched]) {
      const info = sessions.find((session) => session.id === result.newSessionId);
      assert.ok(info);
      forkedFiles.push(info.path);
      const child = SessionManager.open(info.path, sessionDir);
      assert.equal(child.getHeader().parentSession, sourceFile);
      assert.equal(child.getLeafId(), firstAssistantId);
      assert.deepEqual(child.getEntries().map((entry) => entry.id), [firstUserId, firstAssistantId]);
    }

    assert.equal(wrapper.isAlive(), true);
    assert.equal(disposed, false);
    assert.equal(shutdownEvents, 0);
    assert.equal(manager.getLeafId(), runningUserId);
    assert.equal(await readFile(sourceFile, "utf8"), sourceBefore);
  } finally {
    wrapper.destroy();
    for (const file of forkedFiles) await unlink(file);
    await unlink(sourceFile);
    await rmdir(sessionDir);
    await rmdir(root);
  }
});

test("fork refuses a running shell command and a source not yet written to disk", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-unsaved-fork-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendModelChange("test", "test-model");
  // pi 0.99 writes the file at the first user message. Remove it to exercise
  // the missing-on-disk error without relying on the old flush behavior.
  const userId = manager.appendMessage({ role: "user", content: "first prompt", timestamp: Date.now() });
  const sourceFile = manager.getSessionFile();
  await unlink(sourceFile);
  const inner = {
    sessionId: manager.getSessionId(),
    sessionFile: manager.getSessionFile(),
    sessionManager: manager,
    isStreaming: true,
    isCompacting: false,
    isBashRunning: true,
    extensionRunner: {},
    agent: { state: {} },
    dispose() {},
  };
  const wrapper = new AgentSessionWrapper(inner);

  try {
    await assert.rejects(
      wrapper.send({ type: "fork", entryId: userId }),
      /Cannot fork while a shell command is running/,
    );
    await assert.rejects(
      wrapper.send({ type: "fork_branch", entryId: userId }),
      /Cannot fork while a shell command is running/,
    );

    inner.isBashRunning = false;
    await assert.rejects(
      wrapper.send({ type: "fork", entryId: userId }),
      /has not been saved yet/,
    );
    await assert.rejects(
      wrapper.send({ type: "fork_branch", entryId: userId }),
      /has not been saved yet/,
    );
    assert.equal(wrapper.isAlive(), true);
    assert.deepEqual(await readdir(sessionDir), []);
  } finally {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test("session replacement rejects active work and clone writes one reopenable child", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-clone-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendMessage({ role: "user", content: "clone fixture", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "fixture response" }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const cloneLeafId = manager.getLeafId();
  manager.appendSessionInfo("source-only metadata");

  const sourceFile = manager.getSessionFile();
  let clonedFile;
  let releaseModelRefresh;
  let signalModelRefresh;
  const modelRefreshStarted = new Promise((resolve) => { signalModelRefresh = resolve; });
  const modelRefreshHeld = new Promise((resolve) => { releaseModelRefresh = resolve; });
  let releaseShutdown;
  let signalShutdown;
  const shutdownStarted = new Promise((resolve) => { signalShutdown = resolve; });
  const shutdownHeld = new Promise((resolve) => { releaseShutdown = resolve; });
  let finishPrompt;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    prompt: (_message, options) => new Promise((resolve) => {
      finishPrompt = resolve;
      options.preflightResult?.("started");
    }),
    modelRuntime: {
      getModel: () => undefined,
      refresh: async () => {
        signalModelRefresh();
        await modelRefreshHeld;
      },
    },
    extensionRunner: {
      emit: async () => {
        signalShutdown();
        await shutdownHeld;
        throw new Error("fixture shutdown failure");
      },
    },
    agent: { state: {} },
    dispose() {},
  });

  try {
    const modelChange = wrapper.send({ type: "set_model", provider: "test", modelId: "missing" });
    await modelRefreshStarted;
    await assert.rejects(
      wrapper.send({ type: "clone" }),
      /Cannot clone while another session command is running/,
    );
    releaseModelRefresh();
    await assert.rejects(modelChange, /Model not found/);

    await wrapper.send({ type: "prompt", message: "keep this run active" });
    await assert.rejects(
      wrapper.send({ type: "clone", leafId: cloneLeafId }),
      /Cannot clone while the session is running/,
    );
    assert.ok(finishPrompt);
    finishPrompt();
    await new Promise((resolve) => setImmediate(resolve));

    const firstClone = wrapper.send({ type: "clone", leafId: cloneLeafId });
    await shutdownStarted;
    await assert.rejects(
      wrapper.send({ type: "clone" }),
      /Session is being copied to a new session/,
    );
    let shutdownErrorLog = "";
    const originalConsoleError = console.error;
    console.error = (...args) => { shutdownErrorLog = args.join(" "); };
    let result;
    try {
      releaseShutdown();
      result = await firstClone;
    } finally {
      console.error = originalConsoleError;
    }
    assert.match(shutdownErrorLog, /clone succeeded, but source session shutdown failed/);

    const sessions = await SessionManager.list(root, sessionDir);
    const clonedInfo = sessions.find((session) => session.id === result.newSessionId);
    assert.ok(clonedInfo);
    clonedFile = clonedInfo.path;

    const cloned = SessionManager.open(clonedFile, sessionDir);
    assert.equal(cloned.getHeader().parentSession, sourceFile);
    assert.equal(cloned.getLeafId(), cloneLeafId);
    assert.deepEqual(cloned.buildSessionContext().messages, manager.buildSessionContext().messages);
  } finally {
    wrapper.destroy();
    if (clonedFile) await unlink(clonedFile);
    if (sourceFile) await unlink(sourceFile);
    await rmdir(sessionDir);
    await rmdir(root);
  }
});

test("cancelled session replacement releases its lock", async () => {
  const manager = SessionManager.inMemory(tmpdir());
  let autoRetryEnabled = false;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    setAutoRetryEnabled: (enabled) => { autoRetryEnabled = enabled; },
    extensionRunner: {},
    agent: { state: {} },
    dispose() {},
  });

  try {
    assert.deepEqual(await wrapper.send({ type: "fork", entryId: "missing" }), { cancelled: true });
    await wrapper.send({ type: "set_auto_retry", enabled: true });
    assert.equal(autoRetryEnabled, true);
  } finally {
    wrapper.destroy();
  }
});

test("clone cancels an assistant-free branch without creating a child session", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-clone-empty-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendMessage({ role: "user", content: "no assistant yet", timestamp: Date.now() });
  const sourceFile = manager.getSessionFile();
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: { emit: async () => {} },
    agent: { state: {} },
    dispose() {},
  });

  try {
    assert.deepEqual(await wrapper.send({ type: "clone" }), { cancelled: true });
    const sessions = await SessionManager.list(root, sessionDir);
    assert.deepEqual(sessions.map((session) => session.id), [manager.getSessionId()]);
  } finally {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test("new-session route applies model scope during construction instead of follow-up commands", async () => {
  const source = await readFile(new URL("../app/api/agent/new/route.ts", import.meta.url), "utf8");

  assert.match(source, /initialModel: \{ provider, modelId \}/);
  assert.match(source, /thinkingLevel: explicitThinkingLevel/);
  assert.doesNotMatch(source, /session\.send\(\{ type: "set_model"/);
  assert.doesNotMatch(source, /session\.send\(\{ type: "set_thinking_level"/);
  assert.match(source, /model: state\.model/);
  assert.match(source, /thinkingLevel: state\.thinkingLevel/);
  assert.match(source, /const courseVersionId = modePackId \? null : harnessCourseVersionId \?\? \(startup\.capabilities\.learningHarness \? selectedCourseVersion\(req\) : null\)/);
  assert.match(source, /harnessCourseVersionId: courseVersionId/);
});

test("prompt routes mark only preflight failures as rejected", async () => {
  const existingRoute = await readFile(new URL("../app/api/agent/[id]/route.ts", import.meta.url), "utf8");
  const newRoute = await readFile(new URL("../app/api/agent/new/route.ts", import.meta.url), "utf8");

  for (const source of [existingRoute, newRoute]) {
    assert.match(source, /let promptAccepted = false/);
    assert.match(source, /await .*\.send\(/);
    assert.match(source, /promptAccepted = .*\.type === "prompt"/);
    assert.match(source, /commandType === "prompt" && !promptAccepted/);
  }
});

test("exact prompts use before_agent_start instead of mutating SDK prompt state", async () => {
  const source = await readFile(new URL("./rpc-manager-base.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));
  const promptSource = source.slice(
    source.indexOf('case "prompt"'),
    source.indexOf('case "abort"'),
  );

  assert.doesNotMatch(source, /state\.systemPrompt =/);
  assert.doesNotMatch(source, /prepareNextTurnWithContext/);
  assert.match(startupSource, /createExactSystemPromptExtension\(exactSystemPromptRef\)/);
  assert.match(startupSource, /exactSystemPromptRef\.current = exactSystemPrompt;/);
  assert.match(promptSource, /acceptPreflight\(disposition\)/);
  assert.doesNotMatch(promptSource, /requestedToolNames/);
});

test("RPC session startup never writes the global model defaults", async () => {
  const source = await readFile(new URL("./rpc-manager-base.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  // A model picked for one chat is session-scoped, as in the TUI. Saving a
  // default is its own request (PUT /api/models/default).
  assert.doesNotMatch(startupSource, /setDefaultModelAndProvider\(|setDefaultThinkingLevel\(/);
  assert.doesNotMatch(source, /startup-preferences/);
});

test("custom extension UI receives the fixed headless terminal facade", async () => {
  const source = await readFile(new URL("./rpc-manager-base.ts", import.meta.url), "utf8");
  const customUiSource = source.slice(
    source.indexOf("private requestExtensionCustomUi"),
    source.indexOf("private requestExtensionUi"),
  );

  assert.match(customUiSource, /createHeadlessCustomUiTui\(/);
  assert.match(customUiSource, /width,/);
});

test("reloading a session invalidates the models cache", async () => {
  const source = await readFile(new URL("./rpc-manager-base.ts", import.meta.url), "utf8");
  const reloadSource = source.slice(
    source.indexOf('case "reload"'),
    source.indexOf('case "abort_compaction"'),
  );

  assert.match(reloadSource, /await this\.inner\.reload\(\)/);
  assert.match(reloadSource, /await this\.inner\.reload\(\);[\s\S]*?invalidateModelsCache\(\)/);
});

test("normal sessions restore persisted tool selections before loading resources", async () => {
  const source = await readFile(new URL("./rpc-manager-base.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));
  const registrationSource = source.slice(
    source.indexOf("function registerRpcWrapper"),
    source.indexOf("const SUBAGENT_CONTROLLER"),
  );

  assert.match(startupSource, /readSessionToolSelection\(sessionManager\.getEntries\(\)/);
  assert.match(startupSource, /const pinnedToolNames = subagentResources\?\.tools \?\? persistedToolNames \?\? requestedToolNames/);
  assert.match(startupSource, /const selectedToolNames = sideChatTools[\s\S]*?: pinnedToolNames/);
  assert.match(startupSource, /appendSessionToolSelection\(sessionManager, requestedToolNames\)/);
  assert.ok(startupSource.indexOf("const chatOnly") < startupSource.indexOf("createAgentSessionServices("));
  assert.match(startupSource, /\.\.\.CHAT_ONLY_RESOURCE_LOADER_OPTIONS/);
  assert.match(startupSource, /const trustReloadOptions = subagentResources[\s\S]*?subagentLoadsResources[\s\S]*?projectTrustReloadOptions\(sessionCwd, agentDir\)/);
  assert.match(registrationSource, /if \(!wrapper\.isChatOnly\(\) \|\| wrapper\.isCourseBound\(\)\) wrapper\.beginExtensionBinding\(\)/);
});

test("crossing the Chat-only boundary persists and rebuilds the wrapper", async () => {
  const source = await readFile(new URL("./rpc-manager-base.ts", import.meta.url), "utf8");
  const switchSource = source.slice(
    source.indexOf("export async function setRpcSessionTools"),
    source.indexOf("export function getRunningRpcSessionIds"),
  );

  assert.match(switchSource, /!hasCurrentResourcePolicy\s*\|\| existing\.isChatOnly\(\) !== \(toolNames\.length === 0\)/);
  assert.match(switchSource, /appendSessionToolSelection\(existing\.inner\.sessionManager, toolNames\)/);
  assert.match(switchSource, /await existing\.shutdown\(\)/);
  assert.match(switchSource, /__recreate__\$\{randomUUID\(\)\}/);
  assert.match(switchSource, /sessionId: started\.realSessionId/);
});
