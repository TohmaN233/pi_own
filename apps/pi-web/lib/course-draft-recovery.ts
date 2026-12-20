import { createHash } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { canonical } from "./workflow-domain-data.ts";
import { readPrivateFile } from "./atomic-file.ts";

type Item = Record<string, unknown>;
const object = (value: unknown): Item => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Item : {};
const hash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const failure = (message: string): never => { throw Object.assign(new Error(message), { code: "COURSE_RECOVERY_EVIDENCE_REQUIRED" }); };

export function interruptedDeckRecoveryTaskId(runId: string, source: { attemptId: string; toolCallId: string; sha256: string }) {
  if (!runId || !source.attemptId || !source.toolCallId || !/^[a-f0-9]{64}$/u.test(source.sha256)) return failure("Recovery identity requires the exact prior Run and confirmed write");
  const bytes = createHash("sha256").update(JSON.stringify(["course-deck-recovery-v1", runId, source.attemptId, source.toolCallId, source.sha256])).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

/** Select the last completed source write in the exact closed attempt exposed by pi-CAW's inspector. */
export function selectInterruptedDeckDraft(value: unknown, expected: { runId: string; sessionId: string; nodeId: string }) {
  const run = object(value), detail = object(run.detail), transcript = object(detail.transcript);
  const attempts = Array.isArray(detail.attempts) ? detail.attempts.map(object) : [];
  const events = Array.isArray(detail.events) ? detail.events.map(object) : [];
  const last = attempts.at(-1), messages = Array.isArray(transcript.messages) ? transcript.messages.map(object) : [];
  if (run.run_id !== expected.runId || run.main_actor !== expected.sessionId || run.process_cleaned !== false
    || !["failed", "interrupted"].includes(String(run.status)) || !Array.isArray(run.active_nodes) || run.active_nodes.length
    || detail.node_id !== expected.nodeId || object(detail.error).code !== "PI_TURN_INCOMPLETE" || typeof detail.attempt_id !== "string" || last?.id !== detail.attempt_id
    || !["failed", "interrupted"].includes(String(last.status)) || detail.session_count !== 1
    || !events.some(event => event.kind === "session_state" && object(event.metadata).status === "closed")
    || transcript.pending !== false || !Array.isArray(transcript.messages)) return failure("The exact interrupted attempt has no confirmed closed execution session");

  const calls = new Map<string, { path: string; index: number }>();
  let candidate: { path: string; sha256: string; attemptId: string; resultEntryId: string; toolCallId: string; index: number } | undefined;
  for (const [index, entry] of messages.entries()) {
    const message = object(entry.message);
    if (message.role === "assistant" && Array.isArray(message.content)) for (const block of message.content.map(object)) {
      if (block.type !== "toolCall" || block.name !== "write_workspace") continue;
      const input = object(block.input);
      if (typeof block.id !== "string" || typeof input.path !== "string") return failure("A workspace write has no exact call identity and path");
      calls.set(block.id, { path: input.path.replaceAll("\\", "/"), index });
      // A later write without an observed result may still have changed the source.
      candidate = undefined;
    }
    if (message.role !== "toolResult" || message.toolName !== "write_workspace") continue;
    const call = typeof message.toolCallId === "string" ? calls.get(message.toolCallId) : undefined;
    if (!call || message.isError !== false || typeof entry.id !== "string" || !Array.isArray(message.content)) return failure("A workspace write is incomplete or lacks its original call");
    const blocks = message.content.map(object);
    if (blocks.length !== 1 || blocks[0].type !== "text" || typeof blocks[0].text !== "string") return failure("Workspace write receipt is not an exact text result");
    let result: Item;
    try { result = object(JSON.parse(blocks[0].text)); } catch { return failure("Workspace write receipt is not valid JSON"); }
    if (result.path !== call.path || typeof result.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(result.sha256)
      || !/^sources\/.+\.tex$/u.test(call.path) || call.path.includes("\0")
      || call.path.split("/").some(segment => !segment || segment === "." || segment === "..")) return failure("Workspace write receipt does not identify an exact TeX source under sources/");
    candidate = { path: call.path, sha256: result.sha256, attemptId: detail.attempt_id, resultEntryId: entry.id, toolCallId: message.toolCallId as string, index };
    calls.delete(message.toolCallId as string);
  }
  if (!candidate || calls.size) return failure("The last TeX write was not confirmed in the retained transcript page");
  const { index: _index, ...selected } = candidate;
  void _index;
  return selected;
}

/** Replace the one \Bigr} that the compiler reported as an extra frame brace. */
export function repairRecoveredFrameBrace(source: string) {
  const token = "\\Bigr}", matches = [...source.matchAll(/\\Bigr\}/gu)];
  if (matches.length !== 1 || matches[0].index === undefined) return failure("The extra frame brace needs one \\Bigr} token");
  const at = matches[0].index, fixed = source.slice(0, at) + "\\Bigr\\}" + source.slice(at + token.length);
  return { source: fixed, change: { code: "TEX_FRAME_EXTRA_BRACE", command: "Bigr", originalSha256: hash(source), recoveredSha256: hash(fixed) } };
}

/** Fix the single observed collision in the preamble only; every frame stays byte-identical. */
export function repairRecoveredTexPreamble(source: string, diagnostic: { code: string; command: string }) {
  if (diagnostic.code !== "TEX_COMMAND_ALREADY_DEFINED" || !/^[A-Za-z]+$/u.test(diagnostic.command)) return failure("The TeX correction requires a specific observed command collision");
  const escaped = diagnostic.command.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const declaration = new RegExp(`\\\\newcommand(\\*?)\\s*\\{\\\\${escaped}\\}`, "gu");
  const matches = [...source.matchAll(declaration)], documentStart = source.indexOf("\\begin{document}");
  if (matches.length !== 1 || documentStart < 0 || matches[0].index! >= documentStart) return failure("The collided command needs one unambiguous preamble declaration");
  const at = matches[0].index!, original = matches[0][0], replacement = original.replace("\\newcommand", "\\renewcommand");
  const fixed = source.slice(0, at) + replacement + source.slice(at + original.length);
  return { source: fixed, change: { code: diagnostic.code, command: diagnostic.command, originalSha256: hash(source), recoveredSha256: hash(fixed) } };
}

/** Read the receipt-bound old file without following a task-workspace escape. */
export async function readInterruptedDeckSource(taskDirectory: string, selected: { path: string; sha256: string }) {
  const parts = selected.path.split("/");
  if (parts[0] !== "sources" || parts.length < 2 || parts.some(part => !part || part === "." || part === "..")
    || selected.path.includes("\\") || selected.path.includes("\0") || !/^[a-f0-9]{64}$/u.test(selected.sha256)) return failure("Recovered source is outside the exact task scope");
  const root = resolve(taskDirectory), file = resolve(root, ...parts), location = relative(root, file);
  if (!location || location === ".." || location.startsWith(`..${sep}`) || isAbsolute(location)) return failure("Recovered source is outside the exact task scope");
  const physicalRoot = await realpath(root), physicalFile = await realpath(file), physicalLocation = relative(physicalRoot, physicalFile);
  if (!physicalLocation || physicalLocation === ".." || physicalLocation.startsWith(`..${sep}`) || isAbsolute(physicalLocation)
    || resolve(physicalFile) !== file) return failure("Recovered source is outside the physical task scope");
  for (let current = file; current !== root; current = resolve(current, "..")) if ((await lstat(current)).isSymbolicLink()) return failure("Recovered source contains a link outside Host control");
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > 2_097_152) return failure("Recovered source is not a bounded private regular file");
  const bytes = await readFile(file);
  if (bytes.length > 2_097_152 || createHash("sha256").update(bytes).digest("hex") !== selected.sha256) return failure("Recovered source changed after its last successful write");
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch (error) { throw Object.assign(new Error("Recovered TeX source is not valid UTF-8"), { code: "COURSE_RECOVERY_SOURCE_ENCODING", cause: error }); }
  if (!Buffer.from(text, "utf8").equals(bytes)) return failure("Recovered TeX source cannot be reproduced byte for byte");
  return { text, sha256: selected.sha256, bytes: bytes.length };
}

/** Keep the compiler's exact preflight evidence; repair only a diagnosed preamble collision. */
export async function preflightInterruptedDeck(source: string, compile: (source: string) => Promise<{ exitCode: number | null; log: string; pageCount: number | null }>) {
  const first = await compile(source);
  if (typeof first.log !== "string" || first.log.length > 8_388_608) return failure("Recovery compiler returned invalid or excessive diagnostics");
  if (first.exitCode === 0 && Number.isSafeInteger(first.pageCount) && Number(first.pageCount) > 0) return { source, auditLog: first.log, repair: undefined };
  const names = [...new Set([...first.log.matchAll(/LaTeX Error:\s*Command\s+\\([A-Za-z]+)\s+already defined/giu)].map(match => match[1]))];
  const extraFrameBrace = /Argument of \\frame has an extra \}/u.test(first.log);
  if (names.length !== 1 && !extraFrameBrace) return failure(`Recovery compilation failed before an unambiguous repair: ${first.log.slice(-1200)}`);
  const corrected = names.length === 1
    ? repairRecoveredTexPreamble(source, { code: "TEX_COMMAND_ALREADY_DEFINED", command: names[0] })
    : repairRecoveredFrameBrace(source);
  const second = await compile(corrected.source);
  if (typeof second.log !== "string" || second.log.length > 8_388_608) return failure("Recovery compiler returned invalid or excessive diagnostics after the preamble correction");
  if (second.exitCode !== 0 || !Number.isSafeInteger(second.pageCount) || Number(second.pageCount) < 1) return failure(`Recovery compilation failed after the preamble correction: ${second.log.slice(-1200)}`);
  const auditLog = `=== original source ${hash(source)} ===\n${first.log}\n=== corrected source ${hash(corrected.source)} ===\n${second.log}`;
  return { source: corrected.source, auditLog, repair: { ...corrected.change, logSha256: hash(auditLog) } };
}

/** Publish the private record only after its evidence is durable, without exposing partial task directories. */
export async function publishInterruptedRecoveryRecord<T extends object>(root: string, taskId: string, record: T, auditLog: string): Promise<T> {
  if (!/^[0-9a-f-]{36}$/u.test(taskId) || resolve(await realpath(root)) !== resolve(root) || (await lstat(root)).isSymbolicLink()) return failure("Recovery record root or identity is invalid");
  const final = join(root,taskId), pendingRoot = join(root,".pending-recovery"), pending = join(pendingRoot,taskId);
  const scope = (value: unknown) => {
    const item=object(value), draft=object(item.recoveryDraft), repair=object(draft.repair);
    return { taskId:item.taskId, sessionId:item.sessionId, projectId:item.projectId, cwd:item.cwd, taskDirectory:item.taskDirectory,
      kind:item.kind, workflowId:item.workflowId, productAction:item.productAction, target:item.target, materialIds:item.materialIds,
      attachmentIds:item.attachmentIds, attachmentSources:item.attachmentSources, materialRoot:item.materialRoot, task:item.task,
      production: {action:object(item.production).action,operation:object(item.production).operation,discardBaseline:object(item.production).discardBaseline},
      qualityReviewer:item.qualityReviewer, path:draft.path, sha256:draft.sha256, bytes:draft.bytes, title:draft.title,
      frameOutline:draft.frameOutline, origin:draft.origin, repair: draft.repair ? {code:repair.code,command:repair.command,originalSha256:repair.originalSha256,recoveredSha256:repair.recoveredSha256} : null };
  };
  const readRecord = async (directory: string, allowMissingRecord = false): Promise<T | null> => {
    const path=join(directory,"host-task.json");
    try { await lstat(directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
    if (resolve(await realpath(directory)) !== resolve(directory) || (await lstat(directory)).isSymbolicLink()) return failure("Recovery record directory is a link");
    let info;
    try {
      info=await lstat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && allowMissingRecord) return null;
      throw error;
    }
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || resolve(await realpath(path)) !== resolve(path)) return failure("Recovery task record is not a private regular file");
      const saved=JSON.parse(await readPrivateFile(path)) as T;
      if (canonical(scope(saved)) !== canonical(scope(record))) return failure("Existing recovery task has different evidence");
      const sha=object(object(saved).recoveryDraft).preflightLogSha256;
      if (typeof sha !== "string" || !/^[a-f0-9]{64}$/u.test(sha)) return failure("Recovery preflight evidence is missing");
      const repair=object(object(object(saved).recoveryDraft).repair);
      if (Object.keys(repair).length && repair.logSha256 !== sha) return failure("Recovery preamble correction does not match its compiler evidence");
      const logPath=join(directory,`recovery-preflight-${sha}.log`), logInfo=await lstat(logPath);
      if (!logInfo.isFile() || logInfo.isSymbolicLink() || logInfo.nlink !== 1 || logInfo.size > 16_777_216 || resolve(await realpath(logPath)) !== resolve(logPath)) return failure("Recovery preflight evidence is not a bounded private file");
      const log=await readFile(logPath);
      if (createHash("sha256").update(log).digest("hex") !== sha) return failure("Recovery preflight evidence changed");
      return saved;
  };
  const published=await readRecord(final); if (published) return published;
  await mkdir(pending,{recursive:true});
  for (const directory of [pendingRoot,pending]) if (resolve(await realpath(directory)) !== resolve(directory) || (await lstat(directory)).isSymbolicLink()) return failure("Recovery pending directory is a link");
  let saved=await readRecord(pending,true);
  if (!saved) {
    const logSha=object(object(record).recoveryDraft).preflightLogSha256;
    if (typeof logSha !== "string" || logSha !== hash(auditLog)) return failure("Recovery preflight log does not match its intended receipt");
    const write = async (path: string, contents: string) => {
      try { const handle=await open(path,"wx");try {await handle.writeFile(contents);await handle.sync();} finally {await handle.close();} }
      catch(error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const info=await lstat(path);
        if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || resolve(await realpath(path)) !== resolve(path) || await readFile(path,"utf8") !== contents) throw error;
      }
    };
    await write(join(pending,`recovery-preflight-${logSha}.log`),auditLog);
    await write(join(pending,"host-task.json"),JSON.stringify(record));
    saved=await readRecord(pending);
    if (!saved) return failure("Recovery task record was not durably prepared");
  }
  try { await rename(pending,final); }
  catch (error) {
    if (!["EEXIST","ENOTEMPTY","EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    const other=await readRecord(final); if (!other) throw error; return other;
  }
  return saved;
}
