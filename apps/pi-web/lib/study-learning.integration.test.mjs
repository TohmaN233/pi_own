import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

test("Study training is opt-in, adapts to a probe, withholds answers and persists review and sourced reasoning", async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-study-learning-"));
  const cwd = join(root, "paper");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "main.tex"), "If A and B hold, then C.\n");
  const environment = {
    PI_LEARNING_HARNESS_DIR: join(root, "harness"),
    PI_CODING_AGENT_DIR: join(root, "agent"),
    PI_MODE_PACK_STORE_PATH: join(root, "modes.json"),
    PI_ENABLED_MODE_MODULES: "study-research",
  };
  const saved = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  const fetchBefore = globalThis.fetch;
  const startupBefore = globalThis.__piStartupConfig;
  Object.assign(process.env, environment);
  globalThis.__piStartupConfig = undefined;
  globalThis.fetch = async () => { throw new Error("Fixture must not call providers"); };
  t.after(() => {
    globalThis.__piLearningHarness?.close();
    globalThis.__piLearningHarness = undefined;
    globalThis.__piStartupConfig = startupBefore;
    globalThis.fetch = fetchBefore;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  const { GET, POST } = await jiti.import("../app/api/study-research/learning/route.ts");
  const { getLearningHarness } = await jiti.import("./harness-server.ts");
  const { ModePackStore } = await jiti.import("./mode-pack-store.ts");
  const { createPersistedGenericSession } = await jiti.import("./rpc-manager.ts");
  const { importStudyPaperFromUserSelection, studyContext, studyManifestInputs } = await jiti.import("./study-research-service.ts");
  const { readStudySources } = await jiti.import("./study-source-reader.ts");
  const { GET: exportGraph } = await jiti.import("../app/api/study-research/export/route.ts");
  const { registerStudyLearningExtension } = await jiti.import("./study-learning-extension.ts");
  const harness = getLearningHarness();
  const snapshot = (await new ModePackStore().resolve("study-research.study", cwd)).snapshot;
  for (const id of ["study", "foreign"]) {
    harness.projectWorkspaces.create({ id, title: id, cwd, defaults: snapshot, courseProjectId: null });
  }
  const session = project => {
    const id = createPersistedGenericSession(cwd, "Training fixture", snapshot);
    harness.projectWorkspaces.move(id, project);
    return id;
  };
  const id = session("study");
  const same = session("study");
  const foreign = session("foreign");
  const origin = "http://127.0.0.1:30141";
  const url = origin + "/api/study-research/learning";
  const headers = { host: "127.0.0.1:30141", origin, "content-type": "application/json", "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" };
  const get = async (sessionId = id) => {
    const result = await GET(new Request(url + "?" + new URLSearchParams({ sessionId }), { headers }));
    const value = await result.json();
    assert.equal(result.status, 200, JSON.stringify(value));
    return value;
  };
  const post = async (body, expected = 200, sessionId = id, useHeaders = headers) => {
    const result = await POST(new Request(url, { method: "POST", headers: useHeaders, body: JSON.stringify({ sessionId, expectedPhaseRevision: 1, ...body }) }));
    const value = await result.json();
    assert.equal(result.status, expected, JSON.stringify(value));
    return value;
  };
  const initial = await get();
  assert.deepEqual(initial, { training: null, reviewCards: [], chains: [] });
  const imported = await importStudyPaperFromUserSelection({ sessionId: id, rootPath: cwd, entryPath: "main.tex", expectedPhaseRevision: 1, expectedProjectRevision: 0 });
  const source = imported.sources[0];
  let tool;
  registerStudyLearningExtension({ registerTool(value) { tool = value; } });
  const question = (prompt, good) => ({ prompt, choices: ["Alternative", good], correct: 1, feedback: "Both conditions are needed." });
  const plan = {
    steps: [{ title: "Joint premises", prerequisites: [], probe: question("Which givens suffice?", "A and B"),
      explanation: "A alone leaves B undetermined.", check: question("Which missing condition rules out the result?", "B fails") }],
    transfer: question("Can this guarantee apply to a new independent example?", "Check both hypotheses"),
    chains: [{ premises: ["A holds", "B holds"], conclusion: "C follows", evidence: { sourceId: source.sourceId, sourceHash: source.contentHash, offset: 0 } }],
  };
  const submitPlan = (trainingId, options = plan, sessionId = id) =>
    tool.execute("fixture-call", { action: "submit_plan", trainingId, ...options }, undefined, undefined, { sessionManager: { getSessionId: () => sessionId } });
  await assert.rejects(submitPlan("made-up"), /user-started/);
  const start = { action: "start", goal: "Reason about joint conditions", requestId: "training-test-1" };
  await post(start, 403, id, { ...headers, origin: "https://untrusted.invalid" });
  const started = (await post(start)).training;
  assert.equal((await post(start)).training.id, started.id);
  await assert.rejects(submitPlan(started.id, plan, foreign), /user-started/);
  await assert.rejects(submitPlan(started.id, { ...plan, steps: [{ ...plan.steps[0], prerequisites: [0] }] }), /cyclic/);
  const bad = { ...plan, chains: [{ ...plan.chains[0], evidence: { ...plan.chains[0].evidence, offset: 1000 } }] };
  await assert.rejects(submitPlan(started.id, bad), /current source/);
  await submitPlan(started.id);
  await submitPlan(started.id);
  const probe = (await get()).training;
  assert.equal(probe.phase, "probe");
  assert.deepEqual(probe.question, { prompt: plan.steps[0].probe.prompt, choices: plan.steps[0].probe.choices });
  const answer = (training, choice, extra = {}, expected = 200) => post({ action: "answer", trainingId: training.id, expectedRevision: training.revision, choice, ...extra }, expected);
  const lesson = (await answer(probe, 0, { reasoning: "I assumed A sufficed", confidence: 90 })).training;
  assert.equal(lesson.phase, "teach");
  assert.equal(lesson.explanation, plan.steps[0].explanation);
  await answer(probe, 1, {}, 409);
  const transfer = await answer(lesson, 1);
  assert.equal(transfer.training.phase, "transfer");
  assert.deepEqual(transfer.reviewCards, []);
  const completed = await answer(transfer.training, 1);
  assert.equal(completed.training.passed, true);
  assert.equal(completed.chains[0].stale, false);
  assert.deepEqual(completed.chains[0].evidence, plan.chains[0].evidence);
  const card = (await get(same)).reviewCards[0];
  assert.equal(card.answer, undefined);
  assert.deepEqual((await get(foreign)).chains, []);
  assert.deepEqual((await get(foreign)).reviewCards, []);
  const rate = { action: "rate", cardId: card.id, expectedRevision: card.revision, rating: "good" };
  await post(rate, 400);
  const revealed = (await post({ ...rate, action: "reveal" })).reviewCards[0];
  assert.match(revealed.answer, /B fails/);
  const scheduled = await post({ ...rate, expectedRevision: revealed.revision });
  assert.deepEqual(scheduled.reviewCards, []);
  assert.ok(Date.parse(scheduled.nextReviewAt) > Date.now());
  await post({ ...rate, expectedRevision: revealed.revision }, 409);

  const followup = (await post({ ...start, requestId: "training-test-2" })).training;
  await submitPlan(followup.id, { ...plan, steps: [...plan.steps, {
    title: "Check a new claim", prerequisites: [0], probe: question("Which evidence is missing?", "The second condition"),
    explanation: "The missing condition must be established separately.", check: question("What should we verify first?", "Each condition separately"),
  }] });
  const confident = (await get()).training;
  const next = (await answer(confident, 1, { confidence: 95 })).training;
  assert.equal(next.phase, "probe");
  assert.equal(next.step, 2);
  assert.deepEqual(next.steps[1].prerequisites, [0]);
  const uncertain = (await answer(next, 1, { confidence: 40 })).training;
  assert.equal(uncertain.phase, "teach");
  assert.equal((await answer(uncertain, 1)).training.phase, "transfer");
  assert.equal((await get(same)).chains.length, 1);
  getLearningHarness().close();
  globalThis.__piLearningHarness = undefined;
  const resumed = (await get()).training;
  assert.equal(resumed.phase, "transfer");
  assert.equal((await get(same)).chains.length, 1);
  assert.deepEqual((await get(same)).reviewCards, []);
  await post({ action: "cancel", trainingId: resumed.id, expectedRevision: resumed.revision });
  assert.equal((await get()).training, null);
  await answer(resumed, 1, {}, 409);

  const repeated = (await post({ ...start, requestId: "training-test-3" })).training;
  await submitPlan(repeated.id);
  const exercise = (await answer((await get()).training, 1)).training;
  const repeatedCompletion = await answer(exercise, 1);
  assert.deepEqual(repeatedCompletion.reviewCards, []);
  assert.equal(repeatedCompletion.nextReviewAt, scheduled.nextReviewAt);

  const { host, scope } = await studyContext(id);
  writeFileSync(join(cwd, "main.tex"), "If A and D hold, then E.\n");
  const [candidate] = studyManifestInputs(await readStudySources(cwd, { entryPath: "main.tex" }));
  const proposal = host.proposeSourceUpdate(scope, {
    sourceId: source.sourceId, candidate, knowledge: { nodes: [], notes: [], relations: [] },
    changeSummary: "The premises changed.", expectedProjectRevision: host.projectRevision(scope).revision,
  });
  host.acceptSourceUpdate(scope, proposal.proposalId, proposal.baseProjectRevision);
  const [outdated] = (await get(same)).chains;
  assert.equal(outdated.stale, true);
  assert.equal(outdated.evidence.sourceHash, source.contentHash);
  const graph = await exportGraph(new Request(origin + "/api/study-research/export?" + new URLSearchParams({ sessionId: same, format: "graph" }), { headers }));
  assert.equal(graph.status, 200);
  assert.deepEqual((await graph.json()).reasoningChains, [outdated]);

  t.mock.timers.enable({ apis: ["Date"], now: new Date(scheduled.nextReviewAt) });
  const dueAgain = (await get(same)).reviewCards;
  assert.equal(dueAgain.length, 1);
  assert.equal(dueAgain[0].id, card.id);
  assert.equal(dueAgain[0].answer, undefined);
});
