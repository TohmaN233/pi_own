import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CourseBuilderHost } from "../../../packages/course-builder-host/src/index.ts";
import { createDefaultCourseBuilderProject } from "./course-builder-defaults.ts";
import { createCourseWorkflowDomain } from "./course-workflow-domain.ts";

const hash = value => createHash("sha256").update(value).digest("hex");
const compiler = process.env.PI_TEST_XELATEX_PATH;
const rscript = process.env.PI_TEST_RSCRIPT ?? "Rscript";
const taskId = "source-binding-regression";
const beamerSource = String.raw`\documentclass{beamer}
\begin{document}
\begin{frame}{Source binding}Compile the persisted source.
\end{frame}
\end{document}`;
const assignmentSource = String.raw`\documentclass{article}
\begin{document}
Independent assignment compilation remains available.
\end{document}
`;

test("Beamer compile binds deck/bundle source while independent TeX stays generic", { skip: !compiler, timeout: 90000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-course-source-binding-"));
  const taskDirectory = join(cwd, "task");
  const dbPath = join(cwd, "course.sqlite");
  let db, reopenedDb;
  try {
    await mkdir(taskDirectory);
    db = new DatabaseSync(dbPath);
    const authoritativeHost = new CourseBuilderHost(db);
    const project = authoritativeHost.createProject({ ...createDefaultCourseBuilderProject(), courseId: "source-binding", weeks: 1, sessionsPerWeek: 1, language: "English" });
    authoritativeHost.bindSession("teacher", project.projectId);
    const semester = authoritativeHost.saveSemesterPlan("teacher", {
      title: "Source binding semester",
      rationale: "Isolated compiler regression",
      sessions: [{ week: 1, session: 1, title: "Persisted source", objectives: ["Compile the exact saved deck"], prerequisites: [], topics: ["Source binding"], materialIds: [], activities: ["Compile"], understandingEvidence: ["Receipt matches the deck"], assessment: null, homework: null, courseGoalsCovered: project.goals, revisits: [], visualOpportunities: [] }],
    }, 0);
    authoritativeHost.reviewSemesterPlan("teacher", semester.semesterPlanId, semester.revision, "approve", "Isolated source-binding regression");
    const lesson = authoritativeHost.saveLessonPlan("teacher", {
      title: "Source binding lesson",
      week: 1,
      session: 1,
      objectives: ["Compile the exact saved deck"],
      prerequisites: [],
      misconceptions: [],
      segments: [{ minutes: 50, title: "Compile", teacherAction: "Compile", learnerAction: "Inspect the receipt", checkForUnderstanding: "Does the receipt match the persisted source?" }],
      examples: [], exercises: [], visualRequests: [], notes: [], materialIds: [],
    }, 0, semester.revision);
    authoritativeHost.reviewLessonPlan("teacher", lesson.lessonPlanId, lesson.revision, "approve", "Isolated source-binding regression");
    const savedDeck = authoritativeHost.saveBeamerDeck("teacher", { lessonPlanId: lesson.lessonPlanId, title: "Persisted source", source: `${beamerSource}\n`, frameOutline: ["Source binding"], assetMaterialIds: [] }, 0, lesson.revision);
    assert.equal(savedDeck.source, beamerSource, "Host stringValue().trim() removes the terminal newline before persistence");

    const domain = createCourseWorkflowDomain({
      sessionId: "teacher", taskId, cwd, taskDirectory, target: { lessonId: lesson.lessonPlanId }, kind: "bundle", materialIds: [],
      storagePaths: [dbPath, `${dbPath}-wal`, `${dbPath}-shm`], getHost: () => authoritativeHost,
      compiler, rscript, trustedExecution: true,
    });
    const sourceRef = async (root, name, source) => {
      const path = join(root, name), bytes = Buffer.from(source, "utf8");
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, bytes);
      return { path, sha256: hash(bytes), bytes: bytes.byteLength };
    };
    const invoke = (selectedDomain, selectedTaskId, workspace, toolId, requestId, input) => selectedDomain.registry[toolId].execute({
      input: { taskId: selectedTaskId, requestId, bindingSha256: selectedDomain.contextBinding().sha256, ...input },
      context: { run_id: selectedTaskId, node_id: toolId, attempt_id: requestId, workspace },
    });
    const compileCommitted = (selectedDomain, selectedTaskId, workspace, requestId, committed) => invoke(
      selectedDomain, selectedTaskId, workspace, "course_artifact_compile", requestId,
      { bindingSha256: committed.bindingSha256, files: committed.files },
    );

    const rawDeckRef = await sourceRef(taskDirectory, "sources/deck.tex", `${beamerSource}\n`);
    const bundleCommit = await invoke(domain, taskId, taskDirectory, "course_artifact_commit", "commit-persisted-deck", {
      kind: "bundle", files: [{ format: "tex", source: rawDeckRef, documentKind: "beamer" }],
    });
    assert.equal(bundleCommit.exit_code, 0, bundleCommit.diagnostic);
    const compiled = await compileCommitted(domain, taskId, taskDirectory, "compile-persisted-deck", bundleCommit.output);
    assert.equal(compiled.exit_code, 0, compiled.diagnostic);
    assert.equal(compiled.output.succeeded, true, JSON.stringify(compiled.output));
    const artifact = compiled.output.artifacts[0];
    assert.equal(artifact.source.sha256, rawDeckRef.sha256, "Domain output retains the caller's original source hash");
    assert.equal(artifact.domainReceipt.deckId, savedDeck.deckId);
    assert.equal(artifact.domainReceipt.deckRevision, savedDeck.revision);
    assert.equal(artifact.domainReceipt.sourceHash, savedDeck.sourceHash, "The native receipt is bound to the persisted canonical source hash");
    assert.equal(artifact.domainReceipt.succeeded, true);
    assert.ok(artifact.domainReceipt.pdfHash);
    const outputPdf = await readFile(artifact.output.path);
    assert.equal(outputPdf.subarray(0, 5).toString(), "%PDF-");
    assert.equal(hash(outputPdf), artifact.output.sha256);

    const deckDirectory = join(cwd, "deck-task");
    await mkdir(deckDirectory);
    const deckDomain = createCourseWorkflowDomain({
      sessionId: "teacher", taskId: "bound-deck-task", cwd, taskDirectory: deckDirectory,
      target: { lessonId: lesson.lessonPlanId }, kind: "deck", materialIds: [],
      storagePaths: [dbPath, `${dbPath}-wal`, `${dbPath}-shm`], getHost: () => authoritativeHost,
      compiler, trustedExecution: true,
    });
    const deckSourceRef = await sourceRef(deckDirectory, "sources/deck.tex", `${beamerSource}\n`);
    const deckCommit = await invoke(deckDomain, "bound-deck-task", deckDirectory, "course_artifact_commit", "commit-bound-deck", {
      kind: "deck", format: "tex", source: deckSourceRef,
    });
    assert.equal(deckCommit.exit_code, 0, deckCommit.diagnostic);
    const deckCompile = await compileCommitted(deckDomain, "bound-deck-task", deckDirectory, "compile-bound-deck", deckCommit.output);
    assert.equal(deckCompile.exit_code, 0, deckCompile.diagnostic);
    assert.equal(deckCompile.output.succeeded, true, JSON.stringify(deckCompile.output));
    assert.equal(deckCompile.output.artifacts[0].source.sha256, deckSourceRef.sha256);
    assert.equal(deckCompile.output.artifacts[0].domainReceipt.sourceHash, savedDeck.sourceHash);
    assert.equal(authoritativeHost.getSnapshotForSession("teacher").compileReceipts.length, 2);

    const mismatchRef = await sourceRef(taskDirectory, "sources/changed-deck.tex", beamerSource.replace("persisted source", "different authored content"));
    const mismatchCommit = await invoke(domain, taskId, taskDirectory, "course_artifact_commit", "commit-changed-deck", {
      kind: "bundle", files: [{ format: "tex", source: mismatchRef, documentKind: "beamer" }],
    });
    assert.equal(mismatchCommit.exit_code, 0, mismatchCommit.diagnostic);
    const mismatch = await compileCommitted(domain, taskId, taskDirectory, "reject-changed-deck", mismatchCommit.output);
    assert.equal(mismatch.exit_code, 1);
    assert.match(mismatch.diagnostic, /BOUND_DECK_SOURCE_MISMATCH/);
    assert.ok(mismatch.diagnostic.includes(savedDeck.sourceHash), "Mismatch diagnostics identify the persisted source hash");
    assert.equal(authoritativeHost.getSnapshotForSession("teacher").compileReceipts.length, 2, "A mismatched source cannot create a generic PDF or domain receipt");

    const rmdRef = await sourceRef(taskDirectory, "sources/deck-task-calculation.Rmd", '# R Markdown with a selected deck\n\n```{r}\nstopifnot(mean(c(1, 3)) == 2)\ncat("RMD_WITH_SELECTED_DECK_OK")\n```\n');
    const rmdCommit = await invoke(domain, taskId, taskDirectory, "course_artifact_commit", "commit-rmd-with-selected-deck", {
      kind: "bundle", files: [{ format: "rmd", source: rmdRef, outputMode: "knit" }],
    });
    assert.equal(rmdCommit.exit_code, 0, rmdCommit.diagnostic);
    const rmdCompile = await compileCommitted(domain, taskId, taskDirectory, "compile-rmd-with-selected-deck", rmdCommit.output);
    assert.equal(rmdCompile.exit_code, 0, rmdCompile.diagnostic);
    assert.equal(rmdCompile.output.succeeded, true, JSON.stringify(rmdCompile.output));
    assert.equal(rmdCompile.output.artifacts[0].format, "rmd");
    assert.equal(rmdCompile.output.artifacts[0].domainReceipt, null, "An Rmd calculation does not claim the selected deck's compile identity");
    assert.match(await readFile(rmdCompile.output.artifacts[0].output.path, "utf8"), /RMD_WITH_SELECTED_DECK_OK/);
    assert.equal(authoritativeHost.getSnapshotForSession("teacher").compileReceipts.length, 2, "Rmd knitting with a deck selected does not add a Beamer receipt");

    const experimentDirectory = join(cwd, "independent-tex-task");
    await mkdir(experimentDirectory);
    const experimentDomain = createCourseWorkflowDomain({
      sessionId: "teacher", taskId: "independent-tex-task", cwd, taskDirectory: experimentDirectory,
      target: { lessonId: lesson.lessonPlanId }, kind: "experiment", materialIds: [],
      storagePaths: [dbPath, `${dbPath}-wal`, `${dbPath}-shm`], getHost: () => authoritativeHost,
      compiler, trustedExecution: true,
    });
    const independentSourceRef = await sourceRef(experimentDirectory, "sources/independent.tex", beamerSource.replace("persisted source", "independent experiment source"));
    const independentCommit = await invoke(experimentDomain, "independent-tex-task", experimentDirectory, "course_artifact_commit", "commit-independent-tex", {
      kind: "experiment", format: "tex", source: independentSourceRef, documentKind: "beamer",
    });
    assert.equal(independentCommit.exit_code, 0, independentCommit.diagnostic);
    const independentCompile = await compileCommitted(experimentDomain, "independent-tex-task", experimentDirectory, "compile-independent-tex", independentCommit.output);
    assert.equal(independentCompile.exit_code, 0, independentCompile.diagnostic);
    assert.equal(independentCompile.output.succeeded, true, JSON.stringify(independentCompile.output));
    assert.equal(independentCompile.output.artifacts[0].domainReceipt, null, "A standalone experiment must not claim the selected deck's identity");
    assert.equal((await readFile(independentCompile.output.artifacts[0].output.path)).subarray(0, 5).toString(), "%PDF-");
    assert.equal(authoritativeHost.getSnapshotForSession("teacher").compileReceipts.length, 2);

    const assignmentRef = await sourceRef(experimentDirectory, "sources/assignment.tex", assignmentSource);
    const assignmentCommit = await invoke(experimentDomain, "independent-tex-task", experimentDirectory, "course_artifact_commit", "commit-generic-assignment", {
      kind: "experiment", format: "tex", source: assignmentRef, documentKind: "assignment",
    });
    assert.equal(assignmentCommit.exit_code, 0, assignmentCommit.diagnostic);
    const generic = await compileCommitted(experimentDomain, "independent-tex-task", experimentDirectory, "compile-generic-assignment", assignmentCommit.output);
    assert.equal(generic.exit_code, 0, generic.diagnostic);
    assert.equal(generic.output.succeeded, true, JSON.stringify(generic.output));
    assert.equal(generic.output.artifacts[0].domainReceipt, null, "Explicit assignment compilation retains the generic path");
    assert.equal((await readFile(generic.output.artifacts[0].output.path)).subarray(0, 5).toString(), "%PDF-");
    assert.equal(authoritativeHost.getSnapshotForSession("teacher").compileReceipts.length, 2);

    reopenedDb = new DatabaseSync(dbPath);
    const reopenedHost = new CourseBuilderHost(reopenedDb);
    const persistedReceipt = reopenedHost.getSnapshotForSession("teacher").compileReceipts.find(receipt => receipt.receiptId === artifact.domainReceipt.receiptId);
    assert.deepEqual(persistedReceipt, artifact.domainReceipt, "The authoritative SQLite store retains the exact successful receipt");
    const persistedPdf = reopenedHost.getCompiledPdf("teacher", artifact.domainReceipt.receiptId);
    assert.equal(Buffer.from(persistedPdf).subarray(0, 5).toString(), "%PDF-");
    assert.equal(`sha256:${hash(persistedPdf)}`, artifact.domainReceipt.pdfHash);
  } finally {
    reopenedDb?.close();
    db?.close();
    const tempRoot = resolve(tmpdir()), target = resolve(cwd);
    assert.ok(target.startsWith(`${tempRoot}${sep}`), `Refusing to remove an unexpected fixture path: ${target}`);
    await rm(target, { recursive: true, force: true });
  }
});
