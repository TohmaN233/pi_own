import { AsyncLocalStorage } from "node:async_hooks";
import { closeSync, fstatSync, fsyncSync, openSync, readSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  JOB_DISPATCH_CUSTOM_TYPE, JOB_DISPATCH_FORMAT, JOB_INPUT_CUSTOM_TYPE, JOB_INPUT_FORMAT,
  hashActualInput, hashActualInputs, hashRawInput, hashSubmittedInput, validateAcceptedReceipt,
} from "../../../mode-packs/ohmygame/runtime/background-job-contract.mjs";
import type { OhMyGameCodingSession } from "./ohmygame-session-broker";

interface BackgroundBinding { sessionId: string; projectId: string; conversationId: string }
interface BackgroundJob {
  jobId: string;
  executionId: string;
  ownerSessionId: string;
  projectId: string;
  conversationId: string;
  piSessionId: string;
  turnId: string;
  prompt: string;
  rawInputHash: string;
  submittedInputHash: string;
  submittedInput: { text: string; images: [] };
  expectedActualInputHash?: string;
}
interface Receipt {
  format: string;
  jobId: string;
  executionId: string;
  ownerSessionId: string;
  projectId: string;
  conversationId: string;
  turnId: string;
  rawInputHash: string;
  submittedInputHash: string;
  sessionId: string;
  userEntryId: string;
  userEntryIds?: string[];
  receiptEntryId: string;
  actualInputHash: string;
  acceptedAt: number;
}

const activeAgents = new WeakSet<object>();
const jobContext = new AsyncLocalStorage<object>();

function assertJob(binding: BackgroundBinding, sessionId: string, job: BackgroundJob): void {
  if (!binding || !job || binding.sessionId !== job.ownerSessionId || binding.projectId !== job.projectId
    || binding.conversationId !== job.conversationId || sessionId !== job.piSessionId
    || [job.jobId, job.executionId, job.turnId].some((value) => typeof value !== "string" || !value || value.length > 256)
    || hashRawInput(job.prompt) !== job.rawInputHash || !job.submittedInput
    || hashSubmittedInput(job.submittedInput.text, job.submittedInput.images) !== job.submittedInputHash) {
    throw new Error("OhMyGame background input does not match its Host-authorized job");
  }
}

/** Verify the exact appended JSONL entry through its open handle before fsync.
 * Only the recently appended line and a bounded trailing window are read. */
function syncPersistedEntry(file: string, entry: unknown): void {
  const line = Buffer.from(`${JSON.stringify(entry)}\n`, "utf8");
  const fd = openSync(file, "r+");
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size < line.length) throw new Error("OhMyGame background entry is not present in its persisted transcript");
    const size = Math.min(before.size, line.length + 1024 * 1024);
    const offset = before.size - size;
    const tail = Buffer.allocUnsafe(size);
    let read = 0;
    while (read < size) {
      const count = readSync(fd, tail, read, size - read, offset + read);
      if (!count) throw new Error("OhMyGame background transcript was truncated while verifying its entry");
      read += count;
    }
    const index = tail.lastIndexOf(line);
    if (index < 0 || (index > 0 && tail[index - 1] !== 10) || (index === 0 && offset !== 0)) {
      throw new Error("OhMyGame background entry was not durably written to its exact transcript");
    }
    const current = statSync(file);
    const after = fstatSync(fd);
    if (current.dev !== before.dev || current.ino !== before.ino || after.dev !== before.dev || after.ino !== before.ino
      || after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new Error("OhMyGame background transcript changed during verification");
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

/** Host-only acceptance barrier. The user entry is on disk and the job journal
 * is confirmed before the SDK is allowed to call the model. */
export async function runOhMyGameBackgroundInput(options: {
  binding: BackgroundBinding;
  session: OhMyGameCodingSession;
  job: BackgroundJob;
  invoke(): Promise<unknown>;
  bindActualInput(hash: string): Promise<void>;
  confirmAccepted(receipt: Receipt): Promise<void>;
}): Promise<unknown> {
  const { binding, session, job } = options;
  const wrapper = session.authoritativeHostSession;
  assertJob(binding, wrapper.sessionId, job);
  if (typeof options.invoke !== "function" || typeof options.bindActualInput !== "function" || typeof options.confirmAccepted !== "function"
    || !wrapper.sessionFile) throw new Error("OhMyGame background input has no durable Host writer or receipt callbacks");
  if (wrapper.isRunning()) throw new Error("OhMyGame background input must wait for the active Host conversation");
  const command = job.submittedInput.text.startsWith("/") ? job.submittedInput.text.split(" ", 1)[0] : undefined;
  if (command && wrapper.inner.extensionRunner.getCommand(command)) throw new Error("Scheduled extension commands need a durable execution receipt and cannot be dispatched yet");
  const manager = wrapper.inner.sessionManager;
  const agent = wrapper.inner.agent as unknown as {
    prompt(...args: unknown[]): Promise<unknown>;
    subscribe(listener: (event: { type: string; message?: unknown }) => Promise<void>): () => void;
  };
  if (activeAgents.has(agent)) throw new Error("OhMyGame background input already holds this Host conversation");
  activeAgents.add(agent);
  const token = {};
  const common = { jobId: job.jobId, executionId: job.executionId, ownerSessionId: job.ownerSessionId,
    projectId: job.projectId, conversationId: job.conversationId, turnId: job.turnId,
    rawInputHash: job.rawInputHash, submittedInputHash: job.submittedInputHash };
  let targets: object[] | undefined;
  const observed: Array<{ id: string; message: unknown }> = [];
  let accepted = false;
  const originalPrompt = agent.prompt;
  const guardedPrompt = async function (this: unknown, input: unknown, ...rest: unknown[]) {
    if (jobContext.getStore() === token) {
      if (targets) throw new Error("OhMyGame background execution attempted to start a second agent prompt");
      const values = Array.isArray(input) ? input : [input];
      const users = values.filter((value) => value && typeof value === "object" && Reflect.get(value, "role") === "user");
      if (!users.length) throw new Error("OhMyGame background execution requires identifiable user messages");
      targets = users as object[];
    }
    return originalPrompt.call(this, input, ...rest);
  };
  let unsubscribe: (() => void) | undefined;
  let installed = false;
  let failure: unknown;
  let failed = false;
  try {
    const intentId = manager.appendCustomEntry(JOB_DISPATCH_CUSTOM_TYPE, { format: JOB_DISPATCH_FORMAT, ...common });
    const intent = manager.getEntries().find((entry) => entry.id === intentId);
    if (!intent) throw new Error("OhMyGame background dispatch intent is missing from the Host writer");
    syncPersistedEntry(wrapper.sessionFile, intent);
    agent.prompt = guardedPrompt;
    installed = true;
    unsubscribe = agent.subscribe(async (event) => {
      if (jobContext.getStore() !== token || event.type !== "message_end" || !targets || !targets.includes(event.message as object)) return;
      if (accepted) throw new Error("OhMyGame background user input was accepted more than once");
      if (event.message !== targets[observed.length]) throw new Error("OhMyGame background user input order changed");
      const userEntry = manager.getEntries().findLast((entry) => entry.type === "message" && entry.message === event.message);
      if (!userEntry) throw new Error("OhMyGame background user input has no authoritative Host entry");
      syncPersistedEntry(wrapper.sessionFile!, userEntry);
      observed.push({ id: userEntry.id, message: event.message });
      if (observed.length !== targets.length) return;
      const actualInputHash = observed.length === 1 ? hashActualInput(observed[0]!.message) : hashActualInputs(observed.map((item) => item.message));
      await options.bindActualInput(actualInputHash);
      const data = { format: JOB_INPUT_FORMAT, ...common, sessionId: wrapper.sessionId, userEntryId: userEntry.id,
        ...(observed.length > 1 ? { userEntryIds: observed.map((item) => item.id) } : {}),
        actualInputHash, acceptedAt: Date.now() };
      const receiptEntryId = manager.appendCustomEntry(JOB_INPUT_CUSTOM_TYPE, data);
      const entry = manager.getEntries().find((candidate) => candidate.id === receiptEntryId);
      if (!entry || entry.type !== "custom" || !isDeepStrictEqual(entry.data, data)) throw new Error("OhMyGame background receipt changed before persistence");
      syncPersistedEntry(wrapper.sessionFile!, entry);
      await options.confirmAccepted({ ...data, receiptEntryId });
      accepted = true;
    });
    const result = await jobContext.run(token, () => options.invoke());
    if (!accepted) throw new Error("OhMyGame background input completed without a durable user-entry receipt");
    return result;
  } catch (error) {
    failed = true;
    failure = error;
    throw error;
  } finally {
    const cleanup: unknown[] = [];
    try { unsubscribe?.(); } catch (error) { cleanup.push(error); }
    if (installed && agent.prompt !== guardedPrompt) cleanup.push(new Error("OhMyGame background input hook changed before cleanup"));
    else if (installed) {
      try { agent.prompt = originalPrompt; } catch (error) { cleanup.push(error); }
    }
    activeAgents.delete(agent);
    if (cleanup.length) throw new AggregateError(failed ? [failure, ...cleanup] : cleanup, "OhMyGame background input cleanup is unconfirmed");
  }
}

/** A caller must hold the Host's ordinary session writer transition throughout
 * this read. An intent without a receipt stays uncertain: an input extension or
 * command may have performed work before it emitted a user message. */
export async function recoverOhMyGameBackgroundInput(options: {
  binding: BackgroundBinding;
  job: BackgroundJob;
  sessionFile: string;
  assertQuiescent(): Promise<void> | void;
}): Promise<{ status: "accepted"; receipt: Receipt } | { status: "not_started"; quiescentProof: object } | { status: "unconfirmed"; reason: string }> {
  const { binding, job, sessionFile } = options;
  if (!binding || !job || binding.sessionId !== job.ownerSessionId || binding.projectId !== job.projectId || binding.conversationId !== job.conversationId
    || hashRawInput(job.prompt) !== job.rawInputHash || typeof sessionFile !== "string" || !sessionFile || typeof options.assertQuiescent !== "function") {
    throw new Error("Invalid OhMyGame background recovery binding");
  }
  await options.assertQuiescent();
  const before = statSync(sessionFile);
  if (!before.isFile()) throw new Error("OhMyGame background recovery transcript is not a regular file");
  const manager = SessionManager.open(sessionFile, dirname(sessionFile));
  if (manager.getSessionId() !== job.piSessionId) throw new Error("OhMyGame background recovery transcript has another session identity");
  const entries = manager.getEntries();
  const matches = (customType: string) => entries.filter((entry) => entry.type === "custom" && entry.customType === customType
    && entry.data && typeof entry.data === "object" && Reflect.get(entry.data, "jobId") === job.jobId && Reflect.get(entry.data, "executionId") === job.executionId);
  const intents = matches(JOB_DISPATCH_CUSTOM_TYPE), receipts = matches(JOB_INPUT_CUSTOM_TYPE);
  if (intents.length > 1 || receipts.length > 1) return { status: "unconfirmed", reason: "The background execution has conflicting ledger records" };
  const after = statSync(sessionFile);
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    throw new Error("OhMyGame background recovery transcript changed during inspection");
  }
  await options.assertQuiescent();
  if (!intents.length && !receipts.length) return { status: "not_started", quiescentProof: { sessionId: manager.getSessionId(), transcript: sessionFile,
    bytes: after.size, modifiedAt: after.mtimeMs, checkedAt: Date.now() } };
  if (intents.length !== 1 || receipts.length !== 1) return { status: "unconfirmed", reason: "The background dispatch has no complete durable input receipt" };
  const expectedIntent = { format: JOB_DISPATCH_FORMAT, jobId: job.jobId, executionId: job.executionId, ownerSessionId: job.ownerSessionId,
    projectId: job.projectId, conversationId: job.conversationId, turnId: job.turnId, rawInputHash: job.rawInputHash, submittedInputHash: job.submittedInputHash };
  const intentEntry = intents[0];
  if (intentEntry.type !== "custom" || !isDeepStrictEqual(intentEntry.data, expectedIntent)) {
    return { status: "unconfirmed", reason: "The background dispatch intent does not match the authorized job" };
  }
  const receiptEntry = receipts[0];
  if (receiptEntry.type !== "custom" || !receiptEntry.data || typeof receiptEntry.data !== "object") return { status: "unconfirmed", reason: "The background input receipt is malformed" };
  const receipt = { ...receiptEntry.data, receiptEntryId: receiptEntry.id } as Receipt;
  try { validateAcceptedReceipt(receipt, job); }
  catch (error) { return { status: "unconfirmed", reason: error instanceof Error ? error.message : String(error) }; }
  const ids = receipt.userEntryIds ?? [receipt.userEntryId];
  const branch = manager.getBranch(receiptEntry.id);
  const positions = ids.map((id) => branch.findIndex((entry) => entry.id === id));
  const intentPosition = branch.findIndex((entry) => entry.id === intents[0]!.id);
  if (intentPosition < 0 || positions.some((position, index) => position <= intentPosition || index > 0 && position <= positions[index - 1]!)
    || positions.at(-1)! >= branch.length - 1) return { status: "unconfirmed", reason: "The background input receipt does not follow its dispatch and user entries" };
  const users = positions.map((position) => branch[position]);
  if (users.some((entry) => entry?.type !== "message" || entry.message.role !== "user")) return { status: "unconfirmed", reason: "The background input user entries are missing" };
  const messages = users.map((entry) => entry!.type === "message" ? entry.message : undefined);
  const actual = messages.length === 1 ? hashActualInput(messages[0]) : hashActualInputs(messages);
  if (actual !== receipt.actualInputHash) return { status: "unconfirmed", reason: "The background input content no longer matches its receipt" };
  const fd = openSync(sessionFile, "r+");
  try {
    const current = fstatSync(fd);
    if (current.dev !== after.dev || current.ino !== after.ino || current.size !== after.size || current.mtimeMs !== after.mtimeMs) {
      throw new Error("OhMyGame background recovery transcript changed before confirmation");
    }
    fsyncSync(fd);
  } finally { closeSync(fd); }
  await options.assertQuiescent();
  return { status: "accepted", receipt };
}
