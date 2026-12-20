import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  COURSE_QUALITY_GATE_NODE_ID,
  courseWorkflowQualityGateOutput,
  courseWorkflowQualityGateOutputs,
  reconcileCourseWorkflowQualityRetention,
} = await jiti.import("./course-workflow-quality-retention.ts");
const { createCourseQualityReviewer } = await jiti.import("./course-quality-review.ts");
const { EvolutionStore } = await jiti.import("../../../packages/coding-agent/src/core/harness-evolution/store.ts");

const sha = value => createHash("sha256").update(value).digest("hex");
const task = "task-1";
const session = "session-1";
const projectId = "project-1";
const reportSummary = "The review found a grounded layout issue.";

async function fixture(t, { valid = true, quality = 1, unknownDimension = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "course-quality-retention-"));
  const cwd = join(root, "workspace");
  const agentDir = join(root, "agent");
  const reportDirectory = join(cwd, ".pi", "course-workflow-host", task, "course-quality");
  const requestKey = task + "-review-1";
  const reviewKey = sha(JSON.stringify({ sessionId: session, requestKey }));
  const directory = join(reportDirectory, reviewKey);
  const reportPath = join(directory, "report.json");
  const artifactSha256 = sha("compiled pdf");
  const reportId = "course-quality-" + reviewKey;
  const sourceHash = "sha256:" + sha("tex source");
  const receiptId = "compile-1";
  const dimensionNames = ["metaLeakage", "layout", "undefinedContext", "requiredCoverage", "planCodeSlideConsistency", "contradictions"];
  const scoreDimensions = Object.fromEntries(dimensionNames.map(name => [name, {
    status: unknownDimension && name === "planCodeSlideConsistency" ? "unassessed" : "assessed",
    score: unknownDimension && name === "planCodeSlideConsistency" ? null : 4,
    evidence: [],
    issues: [],
    ...(unknownDimension && name === "planCodeSlideConsistency" ? { unassessedReason: "No usable execution evidence." } : {}),
  }]));
  const frozen = {
    schemaVersion: 1,
    sessionId: session,
    request: { deckId: "deck-1", taskId: task, requestKey, expectedCompile: { receiptId, sourceHash, pdfSha256: artifactSha256 } },
    project: { projectId },
    deck: { deckId: "deck-1", projectId, lessonPlanId: "lesson-1", lessonPlanRevision: 2, revision: 3, sourceHash },
    lesson: { lessonPlanId: "lesson-1", projectId, revision: 2, week: 2, session: 3 },
    receipt: { receiptId, projectId, deckId: "deck-1", deckRevision: 3, sourceHash, pdfHash: "sha256:" + artifactSha256, succeeded: true },
    artifactSha256,
    scoringContract: { semanticRevision: "course-quality-six-dimension-evidence-v1" },
  };
  const report = {
    schemaVersion: 1,
    identity: sha(JSON.stringify(frozen)),
    frozen,
    scorerInput: { slides: { artifactSha256 } },
    score: { artifactSha256, valid, quality, dimensions: scoreDimensions },
    result: { reportId, reportPath, artifactSha256, quality, valid, summary: reportSummary, repairScope: "deck" },
    pairedEvaluation: "not-established",
    adoption: "not-authorized",
  };
  await mkdir(directory, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(reportPath, JSON.stringify(report));
  await writeFile(join(directory, "state.json"), JSON.stringify({
    status: "scored",
    reportId,
    reportPath,
    identity: report.identity,
    reportSha256: sha(JSON.stringify(report)),
  }));
  const output = {
    taskId: task,
    binding: { taskId: task },
    succeeded: valid,
    repairScope: "deck",
    compileReceipt: { succeeded: true, artifacts: [{ format: "tex", output: { sha256: artifactSha256 } }] },
    qualityReview: { reportId, reportPath, artifactSha256, quality, valid },
    feedback: { reportId, reportPath, quality, summary: reportSummary.slice(0, 6000) },
  };
  const nodes = { [COURSE_QUALITY_GATE_NODE_ID]: { status: "succeeded", output } };
  const input = {
    agentDir,
    cwd,
    projectId,
    sessionId: session,
    taskId: task,
    runId: "run-1",
    workflowId: "course-production",
    runStatus: valid ? "succeeded" : "failed",
    nodes,
    lessonTarget: { lessonId: "lesson-1" },
    evolutionContext: { project: resolve(cwd), domain: "course-builder" },
  };
  t.after(async () => {
    assert.ok(resolve(root).startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  return { root, cwd, agentDir, directory, reportPath, report, output, nodes, input, artifactSha256, reportId };
}

test("retains an exact valid gate report once across repeated status reconciliation", async t => {
  const f = await fixture(t);
  const first = await reconcileCourseWorkflowQualityRetention(f.input);
  const second = await reconcileCourseWorkflowQualityRetention(f.input);
  assert.equal(first.status, "retained");
  assert.equal(second.status, "retained");
  assert.equal(first.observationId, second.observationId);
  assert.equal(first.signalId, second.signalId);
  assert.equal(first.valid, true);
  assert.equal(first.quality, 1);

  const store = new EvolutionStore(join(f.agentDir, "harness-evolution.sqlite"), { readOnly: true });
  try {
    const context = { project: resolve(f.cwd), domain: "course-builder", workflowId: "course-production", runId: "run-1" };
    const observations = store.observations(context, 20);
    const signals = store.pendingSignals(context, 20);
    assert.equal(observations.length, 1);
    assert.equal(observations[0].outcome, "feedback");
    assert.equal(observations[0].source.kind, "feedback");
    assert.match(observations[0].summary, /gate=valid/u);
    assert.equal(signals.length, 1);
    assert.equal(signals[0].kind, "quality_review");
    assert.equal(signals[0].observationIds[0], observations[0].id);
    assert.doesNotMatch(observations[0].summary, /paired comparison|adoption qualification/u);
  } finally {
    store.close();
  }
});

test("retains failed and unassessed review scores as feedback, including after a failed terminal Run", async t => {
  const f = await fixture(t, { valid: false, quality: null, unknownDimension: true });
  const status = await reconcileCourseWorkflowQualityRetention(f.input);
  assert.equal(status.status, "retained");
  assert.equal(status.valid, false);
  assert.equal(status.quality, null);
  assert.deepEqual(status.unassessedDimensions, ["planCodeSlideConsistency"]);
  assert.equal(f.output.succeeded, false);

  const store = new EvolutionStore(join(f.agentDir, "harness-evolution.sqlite"), { readOnly: true });
  try {
    const context = { project: resolve(f.cwd), domain: "course-builder", workflowId: "course-production", runId: "run-1" };
    const [observation] = store.observations(context, 20);
    assert.match(observation.summary, /gate=failed/u);
    assert.match(observation.summary, /quality=unassessed/u);
    assert.match(observation.summary, /planCodeSlideConsistency/u);
  } finally {
    store.close();
  }
});

test("retains an exact failed review when Host page mapping is unavailable", async t => {
  const f = await fixture(t, { valid:false, quality:null, unknownDimension:true });
  f.output.repairScope = "evidence-unavailable";
  Object.assign(f.output.feedback, { diagnosticCode:"PAGE_REPAIR_SCOPE_UNAVAILABLE", pageRepair:{status:"unavailable",reason:"The cited page could not be mapped to one source frame."} });
  assert.equal((await reconcileCourseWorkflowQualityRetention(f.input)).status, "retained");
  f.output.feedback.pageRepair.reason = "";
  assert.equal((await reconcileCourseWorkflowQualityRetention(f.input)).status, "failed");
});

test("retains each distinct scored repair-loop round after the current node has reset", async t => {
  const f = await fixture(t);
  const requestKey = task + "-review-2";
  const reviewKey = sha(JSON.stringify({ sessionId: session, requestKey }));
  const reportId = "course-quality-" + reviewKey;
  const directory = join(f.cwd, ".pi", "course-workflow-host", task, "course-quality", reviewKey);
  const reportPath = join(directory, "report.json");
  const report = structuredClone(f.report);
  report.frozen.request.requestKey = requestKey;
  report.identity = sha(JSON.stringify(report.frozen));
  report.result.reportId = reportId;
  report.result.reportPath = reportPath;
  report.result.quality = 0.75;
  report.result.summary = "A second scored round records the repaired deck.";
  report.score.quality = 0.75;
  await mkdir(directory, { recursive: true });
  await writeFile(reportPath, JSON.stringify(report));
  await writeFile(join(directory, "state.json"), JSON.stringify({
    status: "scored",
    reportId,
    reportPath,
    identity: report.identity,
    reportSha256: sha(JSON.stringify(report)),
  }));
  const secondOutput = structuredClone(f.output);
  secondOutput.qualityReview.reportId = reportId;
  secondOutput.qualityReview.reportPath = reportPath;
  secondOutput.qualityReview.quality = 0.75;
  secondOutput.feedback.reportId = reportId;
  secondOutput.feedback.reportPath = reportPath;
  secondOutput.feedback.quality = 0.75;
  secondOutput.feedback.summary = report.result.summary;
  const firstRound = { round: 4, nodes: { [COURSE_QUALITY_GATE_NODE_ID]: { status: "succeeded", output: f.output } } };
  const secondRound = { round: 5, nodes: { [COURSE_QUALITY_GATE_NODE_ID]: { status: "succeeded", output: secondOutput } } };
  const loops = {
    "slide-deck-repair": { rounds: [firstRound, secondRound] },
    "product-repair": { rounds: [firstRound, secondRound] },
  };
  f.input.nodes = { [COURSE_QUALITY_GATE_NODE_ID]: { status: "pending" } };
  f.input.loops = loops;
  f.input.runStatus = "failed";

  assert.deepEqual(courseWorkflowQualityGateOutputs(f.input.nodes, loops, task).map(output => output.qualityReview.reportId), [f.reportId, reportId]);
  assert.deepEqual(courseWorkflowQualityGateOutputs({ [COURSE_QUALITY_GATE_NODE_ID]: { status: "succeeded", output: secondOutput } }, {
    "slide-deck-repair": { rounds: [firstRound] },
  }, task).map(output => output.qualityReview.reportId), [f.reportId, reportId]);
  const first = await reconcileCourseWorkflowQualityRetention(f.input);
  const second = await reconcileCourseWorkflowQualityRetention(f.input);
  assert.equal(first.status, "retained");
  assert.equal(second.status, "retained");
  assert.equal(first.reports.length, 2);
  assert.deepEqual(first.reports.map(item => item.reportId), [f.reportId, reportId]);
  assert.deepEqual(second.reports.map(item => item.reportId), [f.reportId, reportId]);
  assert.equal(first.reportId, reportId);
  assert.equal(first.quality, 0.75);
  assert.equal(first.reports[0].observationId, second.reports[0].observationId);
  assert.equal(first.reports[0].signalId, second.reports[0].signalId);

  const store = new EvolutionStore(join(f.agentDir, "harness-evolution.sqlite"), { readOnly: true });
  try {
    const context = { project: resolve(f.cwd), domain: "course-builder", workflowId: "course-production", runId: "run-1" };
    const observations = store.observations(context, 20);
    const signals = store.pendingSignals(context, 20);
    assert.equal(observations.length, 2);
    assert.equal(signals.length, 2);
    assert.deepEqual(new Set(observations.map(item => item.source.locator)), new Set([f.reportPath, reportPath]));
  } finally {
    store.close();
  }
});

test("skips an explicit compile failure without a report, then retains a later scored round", async t => {
  const f = await fixture(t);
  const failedArtifacts = [{ format: "tex", succeeded: false, diagnostic: "XeLaTeX exit code 1" }];
  const compileFailure = {
    taskId: task,
    binding: { taskId: task },
    succeeded: false,
    repairScope: "deck",
    artifacts: failedArtifacts,
    feedback: {
      summary: "Compilation failed; repair the exact compiler diagnostics before visual review.",
      artifacts: failedArtifacts,
    },
  };
  const loops = { "slide-deck-repair": { rounds: [
    { round: 4, nodes: { [COURSE_QUALITY_GATE_NODE_ID]: { status: "succeeded", output: compileFailure } } },
    { round: 5, nodes: { [COURSE_QUALITY_GATE_NODE_ID]: { status: "succeeded", output: f.output } } },
  ] } };
  const outputs = courseWorkflowQualityGateOutputs({}, loops, task);
  assert.deepEqual(outputs.map(output => output.qualityReview.reportId), [f.reportId]);
  const mapped = { ...compileFailure, feedback: { ...compileFailure.feedback, summary: "Mapped the cited compile defect to 1 frame(s). Repair those frames only.", diagnosticCode:"PAGE_LAYOUT_REPAIR", pageRepair:{status:"ready",targets:[{page:20}]} } };
  assert.deepEqual(courseWorkflowQualityGateOutputs({}, {"slide-deck-repair":{rounds:[{round:1,nodes:{[COURSE_QUALITY_GATE_NODE_ID]:{status:"succeeded",output:mapped}}}]}}, task), []);
  const unavailable = { ...compileFailure, repairScope:"evidence-unavailable", feedback:{...compileFailure.feedback,diagnosticCode:"PAGE_REPAIR_SCOPE_UNAVAILABLE"} };
  assert.deepEqual(courseWorkflowQualityGateOutputs({}, {"slide-deck-repair":{rounds:[{round:1,nodes:{[COURSE_QUALITY_GATE_NODE_ID]:{status:"succeeded",output:unavailable}}}]}}, task), []);
  assert.throws(() => courseWorkflowQualityGateOutputs({}, {"slide-deck-repair":{rounds:[{round:1,nodes:{[COURSE_QUALITY_GATE_NODE_ID]:{status:"succeeded",output:{...mapped,artifacts:[]}}}}]}}, task), /omits its quality report/);
  const waiting = await reconcileCourseWorkflowQualityRetention({ ...f.input, nodes:{[COURSE_QUALITY_GATE_NODE_ID]:{status:"succeeded",output:mapped}}, loops:{}, runStatus:"running" });
  assert.equal(waiting.status, "pending");
  assert.throws(() => courseWorkflowQualityGateOutputs({}, { "slide-deck-repair": { rounds: [
    { round: 4, nodes: { [COURSE_QUALITY_GATE_NODE_ID]: { status: "succeeded", output: { ...compileFailure, qualityReview: {} } } } },
  ] } }, task), /reportId/u);

  const status = await reconcileCourseWorkflowQualityRetention({ ...f.input,
    nodes: { [COURSE_QUALITY_GATE_NODE_ID]: { status: "pending" } },
    loops,
    runStatus: "failed",
  });
  assert.equal(status.status, "retained");
  assert.deepEqual(status.reports.map(item => item.reportId), [f.reportId]);
  const store = new EvolutionStore(join(f.agentDir, "harness-evolution.sqlite"), { readOnly: true });
  try {
    const context = { project: resolve(f.cwd), domain: "course-builder", workflowId: "course-production", runId: "run-1" };
    assert.equal(store.observations(context, 20).length, 1);
    assert.equal(store.pendingSignals(context, 20).length, 1);
    assert.equal(store.observations(context, 20)[0].source.locator, f.reportPath);
  } finally {
    store.close();
  }
});

test("retains the report shape written by the production CourseQualityReviewer service", async t => {
  const root = await mkdtemp(join(tmpdir(), "course-quality-retention-service-"));
  t.after(async () => {
    assert.ok(resolve(root).startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  const cwd = join(root, "workspace");
  const agentDir = join(root, "agent");
  const journalDirectory = join(cwd, ".pi", "course-workflow-host", task);
  const pdf = Buffer.from("%PDF-1.4 course quality service fixture");
  const log = "XeLaTeX fixture success";
  const pageImage = Buffer.from("rendered course page");
  const artifactSha256 = sha(pdf);
  const sourceHash = "sha256:" + sha("tex source");
  const project = { projectId };
  const lesson = {
    lessonPlanId: "lesson-1",
    projectId,
    revision: 2,
    title: "Exchangeability",
    objectives: ["Explain exchangeability"],
    prerequisites: [],
    examples: ["Compare ranks"],
    exercises: ["Count ranks"],
    visualRequests: ["Draw the ranks"],
    materialIds: [],
    segments: [],
    notes: [],
  };
  const deck = {
    deckId: "deck-1",
    projectId,
    lessonPlanId: "lesson-1",
    lessonPlanRevision: 2,
    revision: 3,
    sourceHash,
    source: "\\documentclass{beamer}",
    assetMaterialIds: [],
  };
  const receipt = {
    receiptId: "compile-1",
    projectId,
    deckId: "deck-1",
    deckRevision: 3,
    sourceHash,
    succeeded: true,
    pageCount: 1,
    pdfHash: "sha256:" + artifactSha256,
    logHash: "sha256:" + sha(log),
    createdAt: "2026-10-28T00:00:00.000Z",
  };
  const snapshot = { project, lessonPlans: [lesson], compileReceipts: [receipt], materials: [] };
  const assessment = {
    assessedDimensions: ["metaLeakage", "layout", "undefinedContext", "requiredCoverage", "contradictions"],
    computationalContent: true,
    executionEvidenceSufficient: false,
    executionAssessment: "A planned computation has no exact execution evidence in this fixture.",
    coverage: [
      ["objectives-1", "Explain exchangeability"],
      ["examples-1", "Compare ranks"],
      ["exercises-1", "Count ranks"],
      ["visualRequests-1", "Draw the ranks"],
    ].map(([requirementId, excerpt]) => ({ requirementId, page: 1, excerpt })),
    noteAudit: [],
    findings: [],
    contexts: [],
    claims: [],
    layoutAudit: [{page:1,focalElement:"The comparison of ranks",compositionAssessment:"The comparison leads the page and the supporting exercise follows as one grouped explanation."}],
    repairTargets: [],
  };
  let activeAssessment = assessment;
  const model = { provider: "configured", id: "selected-vision", api: "fixture", input: ["text", "image"], maxTokens: 20_000, contextWindow: 100_000 };
  const review = createCourseQualityReviewer({
    host: async () => ({
      getDeckForCompile: (sessionId, deckId) => {
        assert.equal(sessionId, session);
        assert.equal(deckId, deck.deckId);
        return { project, deck };
      },
      getSnapshotForSession: () => snapshot,
      getCompiledPdf: () => pdf,
      getCompileLog: () => log,
      getMaterialBytes: () => { throw new Error("No materials are selected in this fixture"); },
    }),
    reviewer: async () => ({
      model,
      complete: async () => ({
        content: [{ type: "toolCall", name: "submit_course_review", arguments: activeAssessment }],
        stopReason: "toolUse",
        usage: { input: 1, output: 1 },
      }),
    }),
    render: async (_path, pageCount, outputDirectory) => {
      assert.equal(pageCount, 1);
      return [{
        page: 1,
        text: "Explain exchangeability; compare ranks; count ranks; draw the ranks. Closing question.",
        imagePath: join(outputDirectory, "page-1.png"),
        imageSha256: sha(pageImage),
        data: pageImage.toString("base64"),
      }];
    },
    codeEvidence: async () => ({ status: "unavailable", reason: "Exact task execution is absent." }),
  });
  await mkdir(agentDir, { recursive: true });
  const requestKey = task + "-actual-review";
  const result = await review({
    deckId: deck.deckId,
    taskId: task,
    requestKey,
    expectedCompile: { receiptId: receipt.receiptId, sourceHash, pdfSha256: artifactSha256 },
  }, {
    sessionId: session,
    agentDir: journalDirectory,
    model: { provider: model.provider, id: model.id },
    thinkingLevel: "high",
  });
  const persistedReport = JSON.parse(await readFile(result.reportPath, "utf8"));
  assert.equal(Object.hasOwn(persistedReport, "reportId"), false);
  assert.equal(persistedReport.result.reportId, result.reportId);

  const output = {
    taskId: task,
    binding: { taskId: task },
    succeeded: result.valid,
    repairScope: result.repairScope,
    compileReceipt: { succeeded: true, artifacts: [{ format: "tex", output: { sha256: artifactSha256 } }] },
    qualityReview: {
      reportId: result.reportId,
      reportPath: result.reportPath,
      artifactSha256: result.artifactSha256,
      quality: result.quality,
      valid: result.valid,
    },
    feedback: {
      reportId: result.reportId,
      reportPath: result.reportPath,
      quality: result.quality,
      summary: result.summary.slice(0, 6000),
      ...(result.repairScope === "evidence-unavailable" ? { diagnosticCode: "QUALITY_EVIDENCE_UNAVAILABLE" } : {}),
      findings: result.feedback ?? [],
      repairTargets: result.repairTargets ?? [],
      omittedFindings: 0,
      omittedRepairTargets: 0,
    },
  };
  const cwdResolved = resolve(cwd);
  const status = await reconcileCourseWorkflowQualityRetention({
    agentDir,
    cwd: cwdResolved,
    projectId,
    sessionId: session,
    taskId: task,
    runId: "run-service",
    workflowId: "course-production",
    runStatus: "failed",
    lessonTarget: { lessonId: "lesson-1" },
    evolutionContext: { project: cwdResolved, domain: "course-builder" },
    nodes: { [COURSE_QUALITY_GATE_NODE_ID]: { status: "succeeded", output } },
  });
  assert.equal(status.status, "retained");
  assert.equal(status.valid, false);
  assert.equal(status.quality, null);
  assert.deepEqual(status.unassessedDimensions, ["planCodeSlideConsistency"]);
  assert.equal(result.repairScope, "evidence-unavailable");
  assert.equal(status.reportId, result.reportId);

  const store = new EvolutionStore(join(agentDir, "harness-evolution.sqlite"), { readOnly: true });
  try {
    const context = { project: cwdResolved, domain: "course-builder", workflowId: "course-production", runId: "run-service" };
    assert.equal(store.observations(context, 20).length, 1);
    assert.equal(store.pendingSignals(context, 20).length, 1);
  } finally {
    store.close();
  }

  activeAssessment = {
    ...assessment,
    coverage: assessment.coverage.map((item, index) => index === 0
      ? { ...item, excerpt: "This citation is absent from the rendered page." }
      : item),
  };
  const unassessedResult = await review({
    deckId: deck.deckId,
    taskId: task,
    requestKey: task + "-actual-unassessed-review",
    expectedCompile: { receiptId: receipt.receiptId, sourceHash, pdfSha256: artifactSha256 },
  }, {
    sessionId: session,
    agentDir: journalDirectory,
    model: { provider: model.provider, id: model.id },
    thinkingLevel: "high",
  });
  assert.equal(unassessedResult.valid, false);
  assert.equal(unassessedResult.quality, null);
  assert.equal(unassessedResult.repairScope, "review-unassessed");
  assert.equal(unassessedResult.diagnosticCode, "QUALITY_ASSESSMENT_INVALID");
  const unassessedReport = JSON.parse(await readFile(unassessedResult.reportPath, "utf8"));
  assert.equal(unassessedReport.assessmentStatus, "unassessed");
  assert.ok(Object.values(unassessedReport.score.dimensions).every(dimension => dimension.status === "unassessed"));
  const unassessedOutput = {
    taskId: task,
    binding: { taskId: task },
    succeeded: false,
    repairScope: unassessedResult.repairScope,
    compileReceipt: { succeeded: true, artifacts: [{ format: "tex", output: { sha256: artifactSha256 } }] },
    qualityReview: {
      reportId: unassessedResult.reportId,
      reportPath: unassessedResult.reportPath,
      artifactSha256: unassessedResult.artifactSha256,
      quality: unassessedResult.quality,
      valid: unassessedResult.valid,
    },
    feedback: {
      reportId: unassessedResult.reportId,
      reportPath: unassessedResult.reportPath,
      quality: unassessedResult.quality,
      summary: unassessedResult.summary.slice(0, 6000),
      diagnosticCode: unassessedResult.diagnosticCode,
      findings: [],
      repairTargets: [],
      omittedFindings: 0,
      omittedRepairTargets: 0,
    },
  };
  const unassessedStatus = await reconcileCourseWorkflowQualityRetention({
    agentDir,
    cwd: cwdResolved,
    projectId,
    sessionId: session,
    taskId: task,
    runId: "run-service-unassessed",
    workflowId: "course-production",
    runStatus: "failed",
    lessonTarget: { lessonId: "lesson-1" },
    evolutionContext: { project: cwdResolved, domain: "course-builder" },
    nodes: { [COURSE_QUALITY_GATE_NODE_ID]: { status: "succeeded", output: unassessedOutput } },
  });
  assert.equal(unassessedStatus.status, "retained");
  assert.equal(unassessedStatus.valid, false);
  assert.equal(unassessedStatus.quality, null);
  assert.deepEqual(unassessedStatus.unassessedDimensions, [
    "metaLeakage", "layout", "undefinedContext", "requiredCoverage", "planCodeSlideConsistency", "contradictions",
  ]);
  const unassessedStore = new EvolutionStore(join(agentDir, "harness-evolution.sqlite"), { readOnly: true });
  try {
    const context = { project: cwdResolved, domain: "course-builder", workflowId: "course-production", runId: "run-service-unassessed" };
    assert.equal(unassessedStore.observations(context, 20).length, 1);
    assert.equal(unassessedStore.pendingSignals(context, 20).length, 1);
  } finally {
    unassessedStore.close();
  }
});

test("rejects tampered report bytes and gate metadata that diverges from the report", async t => {
  const tampered = await fixture(t);
  const altered = JSON.parse(await readFile(tampered.reportPath, "utf8"));
  altered.result.quality = 0.25;
  await writeFile(tampered.reportPath, JSON.stringify(altered));
  const tamperedStatus = await reconcileCourseWorkflowQualityRetention(tampered.input);
  assert.equal(tamperedStatus.status, "failed");
  assert.match(tamperedStatus.diagnostic, /report bytes/u);

  const mismatch = await fixture(t);
  mismatch.output.qualityReview.quality = 0.5;
  mismatch.output.feedback.quality = 0.5;
  const mismatchStatus = await reconcileCourseWorkflowQualityRetention(mismatch.input);
  assert.equal(mismatchStatus.status, "failed");
  assert.match(mismatchStatus.diagnostic, /differs from the exact persisted report/u);
});

test("rejects cross-task and cross-source reports", async t => {
  const wrongTask = await fixture(t);
  wrongTask.output.taskId = "task-elsewhere";
  const wrongTaskStatus = await reconcileCourseWorkflowQualityRetention(wrongTask.input);
  assert.equal(wrongTaskStatus.status, "failed");
  assert.match(wrongTaskStatus.diagnostic, /different task/u);

  const crossSource = await fixture(t);
  crossSource.output.qualityReview.reportPath = join(crossSource.cwd, ".pi", "course-workflow-host", "task-elsewhere", "course-quality", "report.json");
  const crossSourceStatus = await reconcileCourseWorkflowQualityRetention(crossSource.input);
  assert.equal(crossSourceStatus.status, "failed");
  assert.match(crossSourceStatus.diagnostic, /outside this exact task/u);
});

test("compile-only outputs and old Runs without the exact review node create no signal", async t => {
  const f = await fixture(t);
  const output = courseWorkflowQualityGateOutput({
    activity_course_deck_compile: { status: "succeeded", output: f.output },
  }, task);
  assert.deepEqual(output, { status: "missing" });

  const status = await reconcileCourseWorkflowQualityRetention({
    ...f.input,
    nodes: { activity_course_deck_compile: { status: "succeeded", output: f.output } },
  });
  assert.equal(status.status, "not-reviewed");
  assert.match(status.diagnostic, /no exact course quality review node/u);
  await assert.rejects(stat(join(f.agentDir, "harness-evolution.sqlite")), { code: "ENOENT" });
});

test("reports explicit not-configured status without inventing an Evolution domain", async t => {
  const f = await fixture(t);
  const status = await reconcileCourseWorkflowQualityRetention({ ...f.input, evolutionContext: undefined });
  assert.equal(status.status, "not-configured");
  assert.match(status.diagnostic, /no domain was inferred/u);
  await assert.rejects(stat(join(f.agentDir, "harness-evolution.sqlite")), { code: "ENOENT" });
});
