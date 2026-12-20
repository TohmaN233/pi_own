import { createHash } from "node:crypto";

export const JOB_FORMAT = "pi-own-ohmygame-job/v1";
export const JOB_INPUT_FORMAT = "pi-own-ohmygame-job-input/v1";
export const JOB_DISPATCH_FORMAT = "pi-own-ohmygame-job-dispatch/v1";
export const JOB_INPUT_CUSTOM_TYPE = "pi-own-ohmygame-job-input";
export const JOB_DISPATCH_CUSTOM_TYPE = "pi-own-ohmygame-job-dispatch";
export const LIMIT_RESUME_PROMPT = "Continue where you left off.";
export const MAX_JOB_PROMPT_BYTES = 1024 * 1024;

const digest = (text) => `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;

export function jobIdentity(value, field) {
  if (typeof value !== "string" || !value || value.length > 256 || /[\u0000-\u001f]/u.test(value)) throw new Error(`Invalid OhMyGame background job ${field}`);
  return value;
}

export function hashRawInput(prompt) {
  if (typeof prompt !== "string" || !prompt.trim() || Buffer.byteLength(prompt, "utf8") > MAX_JOB_PROMPT_BYTES) throw new Error("OhMyGame background jobs require nonempty text within the upstream JSON body limit");
  return digest(prompt);
}

/** The current background protocol accepts text only. Preserve every text byte. */
export function hashSubmittedInput(text, images = []) {
  hashRawInput(text);
  if (!Array.isArray(images) || images.length) throw new Error("OhMyGame background job input does not admit images");
  return digest(JSON.stringify({ text, images: [] }));
}

/** Shared by the Host preparation barrier and the real JSONL receipt reader. */
function actualContent(message) {
  if (!message || message.role !== "user") throw new Error("OhMyGame background input receipt requires a user message");
  const source = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
  if (!Array.isArray(source) || !source.length) throw new Error("Invalid OhMyGame background user content");
  const content = source.map((item) => {
    if (item?.type === "text" && typeof item.text === "string") return { type: "text", text: item.text };
    if (item?.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string"
      && /^image\/[a-z0-9.+-]+$/u.test(item.mimeType) && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(item.data)) {
      return { type: "image", data: item.data, mimeType: item.mimeType };
    }
    throw new Error("Unsupported OhMyGame background user content; Host must not dispatch it without a canonical receipt");
  });
  if (Buffer.byteLength(JSON.stringify(content), "utf8") > 32 * 1024 * 1024) throw new Error("OhMyGame actual background input exceeds 32 MiB");
  return content;
}

export function hashActualInput(message) {
  return digest(JSON.stringify(actualContent(message)));
}

/** Ordered user-message batch after all Host extension transformations. */
export function hashActualInputs(messages) {
  if (!Array.isArray(messages) || !messages.length || messages.length > 256) throw new Error("Invalid OhMyGame background user-message batch");
  const batch = messages.map((message) => ({ role: "user", content: actualContent(message) }));
  const encoded = JSON.stringify(batch);
  if (Buffer.byteLength(encoded, "utf8") > 32 * 1024 * 1024) throw new Error("OhMyGame actual background input batch exceeds 32 MiB");
  return digest(encoded);
}

export function assertBackgroundTextCommandSafe(prompt) {
  hashRawInput(prompt);
  // AgentSession executes commands before its durable user-message barrier.
  // No generic extension-command idempotency contract exists in this version.
  if (prompt.trimStart().startsWith("/")) throw new Error("OHMYGAME_BACKGROUND_COMMAND_UNSUPPORTED: slash commands require a Host command execution receipt; task retained without dispatch");
}

export function expectedActualInputHash(text) {
  hashRawInput(text);
  return hashActualInput({ role: "user", content: [{ type: "text", text }] });
}

export function validateAcceptedReceipt(receipt, job) {
  if (!receipt || receipt.format !== JOB_INPUT_FORMAT) throw new Error("Invalid OhMyGame Host background input receipt format");
  for (const field of ["jobId", "executionId", "ownerSessionId", "projectId", "conversationId", "turnId", "rawInputHash", "submittedInputHash"]) {
    if (receipt[field] !== job[field]) throw new Error(`OhMyGame Host background receipt changed ${field}`);
  }
  jobIdentity(job.piSessionId, "Host Pi session identity; explicit durable-binding migration required");
  if (receipt.sessionId !== job.piSessionId) throw new Error("OhMyGame background receipt belongs to a different Host Pi session");
  jobIdentity(receipt.userEntryId, "user entry identity");
  jobIdentity(receipt.receiptEntryId, "receipt entry identity");
  if (receipt.userEntryIds !== undefined && (!Array.isArray(receipt.userEntryIds) || !receipt.userEntryIds.length
    || receipt.userEntryIds.length > 256 || new Set(receipt.userEntryIds).size !== receipt.userEntryIds.length
    || !receipt.userEntryIds.includes(receipt.userEntryId))) throw new Error("Invalid OhMyGame background input entry batch");
  for (const id of receipt.userEntryIds ?? []) jobIdentity(id, "user entry identity");
  if (!/^sha256:[0-9a-f]{64}$/u.test(receipt.actualInputHash) || receipt.actualInputHash !== job.expectedActualInputHash) throw new Error("OhMyGame background receipt differs from its Host-prepared input");
  if (!Number.isSafeInteger(receipt.acceptedAt) || receipt.acceptedAt < 0) throw new Error("Invalid OhMyGame background input acceptance time");
  return structuredClone(receipt);
}
