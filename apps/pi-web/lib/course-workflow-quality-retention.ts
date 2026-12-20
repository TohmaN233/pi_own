import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { EvolutionStore, hashEvolutionValue } from "../../../packages/coding-agent/src/core/harness-evolution/store.ts";
import type { EvolutionContext } from "../../../packages/coding-agent/src/core/harness-evolution/types.ts";

export const COURSE_QUALITY_GATE_NODE_ID = "activity_course_deck_review";

const dimensions = [
  "metaLeakage",
  "layout",
  "undefinedContext",
  "requiredCoverage",
  "planCodeSlideConsistency",
  "contradictions",
] as const;

type RecordValue = Record<string, unknown>;
type RunNode = { status: string; output?: RecordValue };
type LoopRound = { round: number; nodes?: Record<string, RunNode> };
type RunLoop = { rounds?: LoopRound[] };
type LessonTarget = { lessonId: string } | { week: number; session: number };
type EvolutionBinding = { project: string; domain: string };
type RetainedReport = {
  reportId: string;
  observationId: string;
  signalId: string;
  valid: boolean;
  quality: number | null;
  unassessedDimensions: string[];
};

export type CourseWorkflowQualityRetentionStatus =
  | { status: "pending"; diagnostic: string }
  | { status: "not-reviewed"; diagnostic: string }
  | { status: "not-configured"; diagnostic: string; reportId?: string }
  | ({ status: "retained"; reports: RetainedReport[] } & RetainedReport)
  | { status: "failed"; diagnostic: string; reportId?: string; retainedReports?: RetainedReport[] };

export function courseWorkflowQualityGateOutput(
  nodes: Record<string, RunNode>,
  taskId: string,
): { status: "missing" } | { status: "pending"; nodeStatus: string } | { status: "available"; output: RecordValue } {
  const node = nodes[COURSE_QUALITY_GATE_NODE_ID];
  if (!node) return { status: "missing" };
  if (node.status !== "succeeded") return { status: "pending", nodeStatus: node.status };
  if (!isRecord(node.output)) throw new Error("Course quality gate node has no exact output");
  if (node.output.taskId !== taskId) throw new Error("Course quality gate output belongs to a different task");
  return { status: "available", output: node.output };
}

/** Return every distinct scored gate output exposed by this exact Run, including
 * immutable loop snapshots written when a repair loop resets its nodes. */
export function courseWorkflowQualityGateOutputs(
  nodes: Record<string, RunNode>,
  loops: Record<string, RunLoop> | undefined,
  taskId: string,
): RecordValue[] {
  const outputs = new Map<string, RecordValue>();
  const add = (output: unknown) => {
    if (!isRecord(output)) throw new Error("Course quality gate node has no exact output");
    if (output.taskId !== taskId) throw new Error("Course quality gate output belongs to a different task");
    if (!Object.hasOwn(output, "qualityReview") && isUnreviewedCompileFailure(output)) return;
    const metadata = gateMetadata(output);
    const previous = outputs.get(metadata.reportId);
    if (previous && JSON.stringify(previous) !== JSON.stringify(output)) {
      throw new Error("Course quality report identity has conflicting Run outputs");
    }
    outputs.set(metadata.reportId, output);
  };

  for (const loopId of ["slide-deck-repair", "product-repair"]) {
    const rounds = loops?.[loopId]?.rounds;
    if (rounds === undefined) continue;
    if (!Array.isArray(rounds)) throw new Error(`Course quality ${loopId} history is invalid`);
    for (const snapshot of rounds) {
      if (!snapshot || !Number.isSafeInteger(snapshot.round) || snapshot.round < 1) {
        throw new Error(`Course quality ${loopId} snapshot round must be a positive integer`);
      }
      const node = snapshot.nodes?.[COURSE_QUALITY_GATE_NODE_ID];
      if (!node || node.status !== "succeeded") continue;
      add(node.output);
    }
  }
  const current = nodes[COURSE_QUALITY_GATE_NODE_ID];
  if (current?.status === "succeeded") add(current.output);
  return [...outputs.values()];
}

export async function reconcileCourseWorkflowQualityRetention(input: {
  agentDir: string;
  cwd: string;
  projectId: string;
  sessionId: string;
  taskId: string;
  runId: string;
  workflowId: string;
  runStatus: string;
  nodes: Record<string, RunNode>;
  loops?: Record<string, RunLoop>;
  lessonTarget?: LessonTarget;
  evolutionContext?: EvolutionBinding;
}): Promise<CourseWorkflowQualityRetentionStatus> {
  let reportId: string | undefined;
  try {
    if (!input.evolutionContext) {
      return { status: "not-configured", diagnostic: "No task-frozen Evolution domain was selected; this review was not retained and no domain was inferred." };
    }

    const outputs = courseWorkflowQualityGateOutputs(input.nodes, input.loops, input.taskId);
    if (!outputs.length) {
      const exactNode = courseWorkflowQualityGateOutput(input.nodes, input.taskId);
      if (exactNode.status === "missing") {
        return { status: "not-reviewed", diagnostic: "This Run has no exact course quality review node; no review signal was created." };
      }
      if (exactNode.status === "pending") {
        const terminal = new Set(["succeeded", "failed", "cancelled", "limit-reached", "needs-input"]);
        return terminal.has(input.runStatus)
          ? { status: "not-reviewed", diagnostic: "The exact review node did not complete; no review signal was created." }
          : { status: "pending", diagnostic: "The exact course quality review node has not produced a completed output yet." };
      }
      if (isUnreviewedCompileFailure(exactNode.output)) {
        const terminal = new Set(["succeeded", "failed", "cancelled", "limit-reached", "needs-input"]);
        return terminal.has(input.runStatus)
          ? { status: "not-reviewed", diagnostic: "Compilation did not pass; no visual quality report was created." }
          : { status: "pending", diagnostic: "Compilation needs repair before visual quality review can run." };
      }
    }

    const retainedReports: RetainedReport[] = [];
    const failures: { reportId: string; diagnostic: string }[] = [];
    for (const output of outputs) {
      const metadata = gateMetadata(output);
      reportId = metadata.reportId;
      try {
        const retained = await retainVerifiedReport(input, metadata);
        retainedReports.push(retained);
        console.info("[course-workflow] quality feedback retained", {
          sessionId: input.sessionId,
          taskId: input.taskId,
          runId: input.runId,
          reportId: metadata.reportId,
          observationId: retained.observationId,
          signalId: retained.signalId,
          valid: retained.valid,
          quality: retained.quality,
        });
      } catch (error) {
        const diagnostic = "Course quality feedback retention failed: " + errorMessage(error);
        console.error("[course-workflow] quality feedback retention failed", {
          sessionId: input.sessionId,
          taskId: input.taskId,
          runId: input.runId,
          reportId: metadata.reportId,
          error,
        });
        failures.push({ reportId: metadata.reportId, diagnostic });
      }
    }
    if (failures.length) {
      return {
        status: "failed",
        diagnostic: failures.map(item => `${item.reportId}: ${item.diagnostic}`).join("; "),
        reportId: failures.at(-1)!.reportId,
        ...(retainedReports.length ? { retainedReports } : {}),
      };
    }
    const latest = retainedReports.at(-1);
    if (!latest) return { status: "not-reviewed", diagnostic: "The exact review node did not complete; no review signal was created." };
    return { status: "retained", ...latest, reports: retainedReports };
  } catch (error) {
    const diagnostic = "Course quality feedback retention failed: " + errorMessage(error);
    console.error("[course-workflow] quality feedback retention failed", {
      sessionId: input.sessionId,
      taskId: input.taskId,
      runId: input.runId,
      reportId,
      error,
    });
    return { status: "failed", diagnostic, ...(reportId ? { reportId } : {}) };
  }
}

async function retainVerifiedReport(
  input: {
    agentDir: string;
    cwd: string;
    projectId: string;
    sessionId: string;
    taskId: string;
    runId: string;
    workflowId: string;
    lessonTarget?: LessonTarget;
    evolutionContext?: EvolutionBinding;
  },
  metadata: GateMetadata,
): Promise<RetainedReport> {
  const evolutionContext = input.evolutionContext;
  if (!evolutionContext) throw new Error("Task-frozen Evolution context is unavailable");
  const cwd = resolve(input.cwd);
  if (resolve(evolutionContext.project) !== cwd) throw new Error("Task-frozen Evolution project differs from the exact course workspace");
  if (typeof evolutionContext.domain !== "string" || !evolutionContext.domain.trim()) throw new Error("Task-frozen Evolution domain is invalid");
  if (!isAbsolute(metadata.reportPath)) throw new Error("Course quality report path is not absolute");

  const reportPath = resolve(metadata.reportPath);
  const journalQualityDirectory = resolve(cwd, ".pi", "course-workflow-host", input.taskId, "course-quality");
  const reportDirectory = dirname(reportPath);
  if (
    basename(reportPath) !== "report.json" ||
    resolve(dirname(reportDirectory)) !== journalQualityDirectory ||
    !/^[a-f0-9]{64}$/u.test(basename(reportDirectory))
  ) {
    throw new Error("Course quality report is outside this exact task's private review directory");
  }
  const statePath = join(reportDirectory, "state.json");
  const [physicalReportPath, physicalStatePath] = await Promise.all([realpath(reportPath), realpath(statePath)]);
  if (physicalReportPath !== reportPath || physicalStatePath !== statePath) {
    throw new Error("Course quality report or state path resolves through a symbolic link");
  }
  if ((await lstat(reportPath)).isSymbolicLink() || (await lstat(statePath)).isSymbolicLink()) {
    throw new Error("Course quality report or state file is a symbolic link");
  }
  const [reportBytes, stateBytes] = await Promise.all([readFile(reportPath), readFile(statePath)]);
  const report = parseJson(reportBytes, "course quality report");
  const state = parseJson(stateBytes, "course quality state");
  const reportHash = hashJson(report);
  const expectedKey = hashJson({ sessionId: input.sessionId, requestKey: stringField(record(report.frozen).request, "requestKey") });
  if (basename(reportDirectory) !== expectedKey || metadata.reportId !== "course-quality-" + expectedKey) {
    throw new Error("Course quality report directory does not match its exact session/request identity");
  }
  if (state.status !== "scored" || state.reportPath !== reportPath || state.reportId !== metadata.reportId ||
    state.identity !== report.identity || state.reportSha256 !== reportHash) {
    throw new Error("Course quality state does not attest the exact persisted report bytes and gate identity");
  }
  verifyReport(report, metadata, input);

  const result = record(report.result);
  const score = record(report.score);
  const scoreDimensionRecords = record(score.dimensions);
  const unassessedDimensions = dimensions.filter(name => record(scoreDimensionRecords[name]).status === "unassessed");
  const quality = result.quality as number | null;
  const valid = result.valid as boolean;
  const summary = [
    "Course quality review " + metadata.reportId,
    "gate=" + (valid ? "valid" : "failed"),
    "quality=" + (quality === null ? "unassessed" : quality.toString()),
    "unassessed=" + (unassessedDimensions.length ? unassessedDimensions.join(",") : "none"),
    String(result.summary).slice(0, 600),
  ].join("; ").slice(0, 1000);
  const context: EvolutionContext = {
    project: cwd,
    domain: evolutionContext.domain,
    workflowId: input.workflowId,
    runId: input.runId,
  };
  const sourceId = "course-workflow-review:" + input.runId + ":" + metadata.reportId;
  const storePath = join(resolve(input.agentDir), "harness-evolution.sqlite");
  const store = new EvolutionStore(storePath);
  try {
    const observation = store.observe({
      source: { kind: "feedback", id: sourceId, locator: reportPath },
      context,
      inputHash: metadata.artifactSha256,
      configurationHash: hashEvolutionValue({
        reportId: metadata.reportId,
        reportSha256: reportHash,
        scoringContract: record(record(report.frozen).scoringContract),
      }),
      outcome: "feedback",
      summary,
    });
    const signal = store.signal({ kind: "quality_review", observationIds: [observation.id], note: summary });
    return {
      reportId: metadata.reportId,
      observationId: observation.id,
      signalId: signal.id,
      valid,
      quality,
      unassessedDimensions,
    };
  } finally {
    store.close();
  }
}

function verifyReport(reportValue: unknown, metadata: GateMetadata, input: {
  sessionId: string;
  projectId: string;
  taskId: string;
  lessonTarget?: LessonTarget;
}): void {
  const report = record(reportValue);
  const frozen = record(report.frozen);
  const request = record(frozen.request);
  const expectedCompile = record(request.expectedCompile);
  const result = record(report.result);
  const score = record(report.score);
  const frozenProject = record(frozen.project);
  const frozenDeck = record(frozen.deck);
  const frozenLesson = record(frozen.lesson);
  const frozenReceipt = record(frozen.receipt);
  const scoreDimensions = record(score.dimensions);

  if (report.schemaVersion !== 1 || frozen.schemaVersion !== 1) throw new Error("Unsupported course quality report schema");
  if (typeof report.identity !== "string" || hashJson(frozen) !== report.identity) throw new Error("Course quality frozen report identity is invalid");
  if (report.pairedEvaluation !== "not-established" || report.adoption !== "not-authorized") {
    throw new Error("Course quality report claims evaluation or adoption beyond its observation");
  }
  if (typeof result.summary !== "string") throw new Error("Course quality report summary is invalid");
  if (result.reportId !== metadata.reportId || result.reportPath !== metadata.reportPath) {
    throw new Error("Course quality report ID or path differs from the exact gate output");
  }
  if (frozen.sessionId !== input.sessionId || request.taskId !== input.taskId) throw new Error("Course quality report belongs to a different session or task");
  if (metadata.output.taskId !== input.taskId || record(metadata.output.binding).taskId !== input.taskId) {
    throw new Error("Course quality gate binding differs from the exact task");
  }
  if (
    frozenProject.projectId !== input.projectId ||
    frozenDeck.projectId !== input.projectId ||
    frozenLesson.projectId !== input.projectId ||
    request.deckId !== frozenDeck.deckId ||
    frozenDeck.lessonPlanId !== frozenLesson.lessonPlanId ||
    frozenDeck.lessonPlanRevision !== frozenLesson.revision ||
    frozenReceipt.projectId !== input.projectId ||
    frozenReceipt.deckId !== frozenDeck.deckId ||
    frozenReceipt.deckRevision !== frozenDeck.revision ||
    frozenReceipt.sourceHash !== frozenDeck.sourceHash ||
    frozenReceipt.pdfHash !== "sha256:" + metadata.artifactSha256 ||
    frozenReceipt.succeeded !== true
  ) {
    throw new Error("Course quality report is not bound to this project's exact lesson and deck");
  }
  if (!input.lessonTarget) throw new Error("Course quality gate task has no exact lesson target");
  if ("lessonId" in input.lessonTarget) {
    if (frozenLesson.lessonPlanId !== input.lessonTarget.lessonId) throw new Error("Course quality report belongs to a different lesson target");
  } else if (frozenLesson.week !== input.lessonTarget.week || frozenLesson.session !== input.lessonTarget.session) {
    throw new Error("Course quality report belongs to a different semester lesson target");
  }
  if (
    result.artifactSha256 !== metadata.artifactSha256 ||
    frozen.artifactSha256 !== metadata.artifactSha256 ||
    score.artifactSha256 !== metadata.artifactSha256 ||
    record(record(report.scorerInput).slides).artifactSha256 !== metadata.artifactSha256 ||
    expectedCompile.pdfSha256 !== metadata.artifactSha256 ||
    expectedCompile.receiptId !== frozenReceipt.receiptId ||
    expectedCompile.sourceHash !== frozenReceipt.sourceHash
  ) {
    throw new Error("Course quality report artifact hash differs from the exact gate output");
  }
  const compileReceipt = record(metadata.output.compileReceipt);
  const compileArtifacts = compileReceipt.artifacts;
  if (compileReceipt.succeeded !== true || !Array.isArray(compileArtifacts) || compileArtifacts.length !== 1) {
    throw new Error("Course quality gate output does not retain its one successful compile receipt");
  }
  const compiledArtifact = record(compileArtifacts[0]);
  if (compiledArtifact.format !== "tex" || record(compiledArtifact.output).sha256 !== metadata.artifactSha256) {
    throw new Error("Course quality gate output compile receipt differs from the reviewed artifact");
  }
  const feedback = record(metadata.output.feedback);
  const pageRepair = feedback.pageRepair;
  const blockedScope = metadata.valid === false && metadata.output.repairScope === "evidence-unavailable"
    && (result.repairScope === "deck" || result.repairScope === "code") && isRecord(pageRepair)
    && pageRepair.status === "unavailable" && typeof pageRepair.reason === "string" && pageRepair.reason.trim().length > 0
    && feedback.diagnosticCode === "PAGE_REPAIR_SCOPE_UNAVAILABLE";
  if (
    result.valid !== metadata.valid ||
    score.valid !== metadata.valid ||
    result.quality !== metadata.quality ||
    score.quality !== metadata.quality ||
    metadata.output.succeeded !== metadata.valid ||
    metadata.output.repairScope !== result.repairScope && !blockedScope
  ) {
    throw new Error("Course quality score or gate result differs from the exact persisted report");
  }
  if (
    feedback.reportId !== metadata.reportId ||
    feedback.reportPath !== metadata.reportPath ||
    feedback.quality !== metadata.quality ||
    feedback.summary !== String(result.summary).slice(0, 6000)
  ) {
    throw new Error("Course quality feedback differs from the exact persisted report result");
  }
  const expectedDiagnosticCode = blockedScope ? "PAGE_REPAIR_SCOPE_UNAVAILABLE"
    : result.repairScope === "plan" ? "QUALITY_PLAN_REPAIR_REQUIRED"
    : result.repairScope === "evidence-unavailable" ? "QUALITY_EVIDENCE_UNAVAILABLE"
    : result.repairScope === "review-unassessed" ? "QUALITY_ASSESSMENT_INVALID" : undefined;
  if (feedback.diagnosticCode !== expectedDiagnosticCode) {
    throw new Error(`Course quality terminal diagnostic differs from the exact persisted repair assessment: expected ${String(expectedDiagnosticCode)}, observed ${String(feedback.diagnosticCode)}`);
  }
  if (result.repairScope === "review-unassessed" &&
    (result.diagnosticCode !== "QUALITY_ASSESSMENT_INVALID" || metadata.quality !== null || metadata.valid !== false)) {
    throw new Error("Unassessed reviewer output must retain a null score and failed assessment diagnostic");
  }
  if (typeof metadata.valid !== "boolean") throw new Error("Course quality gate validity is missing");
  if (metadata.quality !== null && (typeof metadata.quality !== "number" || !Number.isFinite(metadata.quality) || metadata.quality < 0 || metadata.quality > 1)) {
    throw new Error("Course quality score is outside its supported range");
  }
  for (const dimension of dimensions) {
    const value = record(scoreDimensions[dimension]);
    if (value.status !== "assessed" && value.status !== "unassessed") throw new Error("Course quality report has an invalid dimension assessment");
    if (result.repairScope === "review-unassessed" && value.status !== "unassessed") throw new Error("Unassessed reviewer output cannot contain assessed dimensions");
    if (value.status === "unassessed" && (typeof value.unassessedReason !== "string" || !value.unassessedReason.trim())) {
      throw new Error("Course quality report omits an unassessed dimension reason");
    }
  }
}

type GateMetadata = {
  reportId: string;
  reportPath: string;
  artifactSha256: string;
  quality: number | null;
  valid: boolean;
  output: RecordValue;
};

function gateMetadata(output: RecordValue): GateMetadata {
  if (!Object.hasOwn(output, "qualityReview")) {
    if (isUnreviewedCompileFailure(output)) throw new Error("Unreviewed compile failure has no quality report");
    throw new Error("Course quality gate output omits its quality report");
  }
  const review = record(output.qualityReview);
  const reportId = stringField(review, "reportId");
  const reportPath = stringField(review, "reportPath");
  const artifactSha256 = stringField(review, "artifactSha256");
  const quality = review.quality;
  if (quality !== null && typeof quality !== "number") throw new Error("Course quality gate score must be numeric or null");
  if (typeof review.valid !== "boolean") throw new Error("Course quality gate validity is missing");
  if (!/^[a-f0-9]{64}$/u.test(artifactSha256)) throw new Error("Course quality gate artifact hash is invalid");
  return { reportId, reportPath, artifactSha256, quality: quality as number | null, valid: review.valid, output };
}

function isUnreviewedCompileFailure(output: RecordValue): boolean {
  const feedback = output.feedback;
  if (output.succeeded !== false || !isRecord(feedback) || !Array.isArray(feedback.artifacts) || !Array.isArray(output.artifacts)
    || !output.artifacts.some(item => isRecord(item) && item.succeeded === false)
    || JSON.stringify(feedback.artifacts) !== JSON.stringify(output.artifacts)) return false;
  const scoped = feedback.pageRepair;
  return output.repairScope === "deck" && feedback.summary === "Compilation failed; repair the exact compiler diagnostics before visual review."
    || output.repairScope === "deck" && feedback.diagnosticCode === "PAGE_LAYOUT_REPAIR" && isRecord(scoped) && scoped.status === "ready" && Array.isArray(scoped.targets) && scoped.targets.length > 0
    || output.repairScope === "evidence-unavailable" && feedback.diagnosticCode === "PAGE_REPAIR_SCOPE_UNAVAILABLE";
}

function parseJson(bytes: Buffer, label: string): RecordValue {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8")) as unknown;
  } catch (error) {
    throw new Error(label + " is invalid JSON", { cause: error });
  }
  return record(value, label);
}

function record(value: unknown, label = "value"): RecordValue {
  if (!isRecord(value)) throw new Error(label + " must be an object");
  return value;
}

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(value: unknown, name: string): string {
  const field = record(value)[name];
  if (typeof field !== "string" || !field.trim()) throw new Error(name + " must be a nonempty string");
  return field;
}

function hashJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
