import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createJiti } from "jiti";

const { selectInterruptedDeckDraft, repairRecoveredTexPreamble, readInterruptedDeckSource, preflightInterruptedDeck, interruptedDeckRecoveryTaskId, publishInterruptedRecoveryRecord } = await createJiti(import.meta.url).import("./course-draft-recovery.ts");
const sha = text => createHash("sha256").update(text).digest("hex");
const tex = String.raw`\documentclass{beamer}
\newcommand{\accent}[1]{\textcolor{red}{#1}}
\begin{document}
\begin{frame}{One}\accent{Keep}\end{frame}
\begin{frame}{Two}Keep this too.\end{frame}
\end{document}`;
const evidence = () => ({
  run_id: "run-1", main_actor: "session-1", status: "failed", process_cleaned: false, active_nodes: [],
  detail: { node_id: "activity_055", attempt_id: "attempt-1", session_count: 1,
    attempts: [{ id: "attempt-1", status: "failed" }], error: { code: "PI_TURN_INCOMPLETE" },
    events: [{ kind: "session_state", metadata: { status: "closed" } }],
    transcript: { pending: false, before: null, messages: [
      { id: "call-entry", message: { role: "assistant", content: [{ type: "toolCall", name: "write_workspace", id: "call-1", input: { path: "sources/deck.tex" } }] } },
      { id: "result-entry", message: { role: "toolResult", toolName: "write_workspace", toolCallId: "call-1", isError: false, content: [{ type: "text", text: JSON.stringify({ path: "sources/deck.tex", sha256: sha(tex) }) }] } },
      { id: "error-entry", message: { role: "assistant", stopReason: "error", content: [] } },
    ] },
  },
});

test("an interrupted deck recovers only the latest confirmed source write from the closed exact attempt", () => {
  const found = selectInterruptedDeckDraft(evidence(), { runId: "run-1", sessionId: "session-1", nodeId: "activity_055" });
  assert.deepEqual(found, { path: "sources/deck.tex", sha256: sha(tex), attemptId: "attempt-1", resultEntryId: "result-entry", toolCallId: "call-1" });
  for (const change of [
    e => { e.main_actor = "other"; },
    e => { e.status = "running"; },
    e => { e.detail.error = { code: "OTHER_FAILURE" }; },
    e => { e.detail.events = []; },
    e => { e.detail.transcript.pending = true; },
    e => { e.detail.transcript.messages[1].message.isError = true; },
    e => { e.detail.transcript.messages[0].message.content[0].input.path = "sources/other.tex"; },
    e => { e.detail.transcript.messages[0].message.content[0].input.path = "sources/../outside.tex"; e.detail.transcript.messages[1].message.content[0].text = JSON.stringify({ path: "sources/../outside.tex", sha256: sha(tex) }); },
    e => { e.detail.transcript.messages.push({ message: { role: "assistant", content: [{ type: "toolCall", name: "write_workspace", id: "unsettled", input: { path: "sources/deck.tex" } }] } }); },
  ]) { const value = evidence(); change(value); assert.throws(() => selectInterruptedDeckDraft(value, { runId: "run-1", sessionId: "session-1", nodeId: "activity_055" })); }
});

test("a verified TeX name-collision correction changes only its preamble declaration", () => {
  const fixed = repairRecoveredTexPreamble(tex, { code: "TEX_COMMAND_ALREADY_DEFINED", command: "accent" });
  assert.equal(fixed.source, tex.replace("\\newcommand{\\accent}", "\\renewcommand{\\accent}"));
  assert.equal(fixed.change.originalSha256, sha(tex));
  assert.equal(fixed.change.recoveredSha256, sha(fixed.source));
  assert.equal(fixed.source.slice(fixed.source.indexOf("\\begin{frame}")), tex.slice(tex.indexOf("\\begin{frame}")));
  assert.throws(() => repairRecoveredTexPreamble(tex, { code: "TEX_COMMAND_ALREADY_DEFINED", command: "other" }));
  assert.throws(() => repairRecoveredTexPreamble(tex.replace("\\begin{document}", "\\newcommand{\\accent}[1]{#1}\n\\begin{document}"), { code: "TEX_COMMAND_ALREADY_DEFINED", command: "accent" }));
  assert.throws(() => repairRecoveredTexPreamble(tex, { code: "UNKNOWN", command: "accent" }));
});

test("an extra frame brace is repaired only at the one reported Bigr token", async () => {
  const broken = tex.replace("\\end{frame}", "\\Bigl\\{1\\Bigr}\\end{frame}");
  const result = await preflightInterruptedDeck(broken, async text => text === broken
    ? { exitCode: 1, log: "Argument of \\frame has an extra }.\n", pageCount: null }
    : { exitCode: 0, log: "Output written on deck.pdf (2 pages).", pageCount: 2 });
  assert.equal(result.repair.code, "TEX_FRAME_EXTRA_BRACE");
  assert.equal(result.source, broken.replace("\\Bigr}", "\\Bigr\\}"));
  assert.equal(result.source.split("\\Bigr\\}").length, 2);
});

test("the old source is read only from its exact task and must still match the last write", async t => {
  const root = await mkdtemp(join(tmpdir(), "course-recovery-source-"));
  t.after(async () => { assert.ok(resolve(root).startsWith(resolve(tmpdir()))); await rm(root, { recursive: true, force: true }); });
  await mkdir(join(root, "sources")); await writeFile(join(root, "sources/deck.tex"), tex);
  const selected = selectInterruptedDeckDraft(evidence(), { runId: "run-1", sessionId: "session-1", nodeId: "activity_055" });
  assert.equal((await readInterruptedDeckSource(root, selected)).text, tex);
  await writeFile(join(root, "sources/deck.tex"), `${tex}\n% changed`);
  await assert.rejects(readInterruptedDeckSource(root, selected), /changed/i);
  await assert.rejects(readInterruptedDeckSource(root, { ...selected, path: "sources/../outside.tex" }), /scope/i);
});

test("a preamble correction requires an actual compiler diagnostic and is verified by a second compile", async () => {
  const result = await preflightInterruptedDeck(tex, async text => text === tex
    ? { exitCode: 1, log: String.raw`! LaTeX Error: Command \accent already defined.`, pageCount: null }
    : { exitCode: 0, log: 'Overfull vbox detected at line 10', pageCount: 2 });
  assert.equal(result.source, tex.replace("\\newcommand{\\accent}", "\\renewcommand{\\accent}"));
  assert.equal(result.repair.code, "TEX_COMMAND_ALREADY_DEFINED");
  assert.match(result.auditLog, /already defined/);
  await assert.rejects(preflightInterruptedDeck(tex, async () => ({ exitCode: 1, log: 'connection error', pageCount: null })), /compilation failed/i);
  await assert.rejects(preflightInterruptedDeck(tex, async () => ({ exitCode: 1, log: String.raw`! LaTeX Error: Command \accent already defined.`, pageCount: null })), /after the preamble correction/i);
});

test("the same interrupted write has one stable recovery task identity", () => {
  const selected = selectInterruptedDeckDraft(evidence(), { runId: "run-1", sessionId: "session-1", nodeId: "activity_055" });
  const first = interruptedDeckRecoveryTaskId("run-1", selected);
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  assert.equal(first, interruptedDeckRecoveryTaskId("run-1", selected));
  assert.notEqual(first, interruptedDeckRecoveryTaskId("run-2", selected));
  assert.notEqual(first, interruptedDeckRecoveryTaskId("run-1", { ...selected, sha256: "f".repeat(64) }));
});

test("recovery intent is published atomically and replay reuses the original evidence", async t => {
  const root = await mkdtemp(join(tmpdir(), "course-recovery-record-"));
  t.after(async () => { assert.ok(resolve(root).startsWith(resolve(tmpdir()))); await rm(root, { recursive: true, force: true }); });
  const taskId = "7d2c3c26-8cc7-5d42-a267-9d9a352c7181", auditLog = "exact compiler evidence";
  const record = { taskId, sessionId: "session", projectId: "project", cwd: root, taskDirectory: join(root,"task"), kind: "deck", workflowId: "course-production", productAction: "course-beamer-deck", target: {lessonId:"lesson"}, materialIds: [],
    recoveryDraft: { path: "sources/recovered.tex", sha256: sha(tex), bytes: Buffer.byteLength(tex), title: "Lesson", frameOutline: ["One"], origin: {taskId:"old",runId:"run",attemptId:"attempt",toolCallId:"call",sourceSha256:sha(tex)}, preflightLogSha256: sha(auditLog) } };
  const first = await publishInterruptedRecoveryRecord(root, taskId, record, auditLog);
  assert.equal(first.taskId, taskId);
  const repeated = await publishInterruptedRecoveryRecord(root, taskId, {...record, createdAt:"later"}, "different later preflight");
  assert.equal(repeated.recoveryDraft.preflightLogSha256, sha(auditLog));
  await assert.rejects(publishInterruptedRecoveryRecord(root, taskId, {...record, recoveryDraft:{...record.recoveryDraft,sha256:"f".repeat(64)}}, auditLog), /different evidence/);
});

test("a crash after writing the private compiler log resumes safely and missing published evidence stays an error", async t => {
  const root = await mkdtemp(join(tmpdir(), "course-recovery-resume-"));
  t.after(async () => { assert.ok(resolve(root).startsWith(resolve(tmpdir()))); await rm(root, { recursive: true, force: true }); });
  const taskId = "916dfc59-3419-5759-8664-941ce33ace81", auditLog = "durable preflight";
  const record = {taskId,sessionId:"session",recoveryDraft:{path:"sources/recovered.tex",sha256:sha(tex),bytes:Buffer.byteLength(tex),preflightLogSha256:sha(auditLog)}};
  const pending = join(root,".pending-recovery",taskId);
  await mkdir(pending,{recursive:true});
  await writeFile(join(pending,`recovery-preflight-${sha(auditLog)}.log`),auditLog);
  assert.equal((await publishInterruptedRecoveryRecord(root,taskId,record,auditLog)).taskId,taskId);
  await rm(join(root,taskId,`recovery-preflight-${sha(auditLog)}.log`));
  await assert.rejects(publishInterruptedRecoveryRecord(root,taskId,record,auditLog), {code:"ENOENT"});
});
