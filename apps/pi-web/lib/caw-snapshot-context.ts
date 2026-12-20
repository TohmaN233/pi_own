import type { AgentMessage } from "@earendil-works/pi-agent-core";

const SNAPSHOT_PROJECTION_THRESHOLD = 12_000;
const SNAPSHOT_CHUNK_CHARS = 6_000;

type RecordValue = Record<string, unknown>;
type SnapshotMessage = Extract<AgentMessage, { role: "toolResult" }>;

function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
}

function short(value: unknown, max = 400): unknown {
  if (typeof value === "string") return value.length > max ? `${value.slice(0, max)}…` : value;
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  const obj = record(value);
  if (!obj) return undefined;
  return Object.fromEntries(["code", "message", "kind", "status", "phase", "sequence", "run_status"].flatMap(key => {
    const item = short(obj[key], max);
    return item === undefined ? [] : [[key, item]];
  }));
}

function bounded(value: unknown, path: string, maxChars = 2_000): unknown {
  if (value === undefined) return undefined;
  const json = JSON.stringify(value);
  return json.length <= maxChars ? value : { omitted: true, chars: json.length, snapshot_path: path, preview: json.slice(0, 200) };
}

function snapshotText(message: SnapshotMessage): string | undefined {
  const details = record(message.details);
  if (message.toolName !== "caw" || message.isError || details?.action !== "run_snapshot") return undefined;
  if (!Array.isArray(message.content) || message.content.length !== 1 || message.content[0].type !== "text") return undefined;
  return message.content[0].text;
}

function snapshotSummary(text: string, callId: string): string {
  let value: RecordValue | undefined;
  try { value = record(JSON.parse(text)); }
  catch (error) {
    // Preserve the exact source in the ledger and tell the model how to inspect it.
    console.error("[caw-snapshot-context] malformed snapshot", { callId, error: error instanceof Error ? error.message : String(error) });
  }
  const state = record(value?.state), nodes = record(state?.nodes) ?? {};
  const allNodes = Object.entries(nodes).map(([id, item]) => {
    const node = record(item);
    const pathId = id.replaceAll("~", "~0").replaceAll("/", "~1");
    return { id, status: short(node?.status), error: bounded(node?.error, `/state/nodes/${pathId}/error`), active_attempt_id: short(node?.active_attempt_id) };
  });
  // Show failures and active work first; all omitted nodes remain accessible by path.
  allNodes.sort((a, b) => Number(Boolean(b.error) || ["failed", "blocked", "running", "claimed"].includes(String(b.status)))
    - Number(Boolean(a.error) || ["failed", "blocked", "running", "claimed"].includes(String(a.status))));
  const worker = record(value?.host_worker);
  const events = Array.isArray(value?.events) ? value.events : [];
  return JSON.stringify({
    context_projection: "pi-caw-run-snapshot-v1",
    ...(value ? {} : { parse_error: "Snapshot is not valid JSON; inspect the saved raw result with snapshot_path set to an empty string." }),
    source_tool_call_id: callId, original_chars: text.length,
    state: { run_id: short(state?.run_id), status: short(state?.status), workflow_id: short(state?.workflow_id),
      updated_at: short(state?.updated_at), error: bounded(state?.error, "/state/error"),
      nodes: Object.fromEntries(allNodes.slice(0, 30).map(({ id, ...node }) => [id, node])),
      omitted_node_count: Math.max(0, allNodes.length - 30) },
    event_count: events.length, recent_events: events.slice(-5).map((item, index) => bounded(item, `/events/${Math.max(0, events.length - 5) + index}`, 600)),
    host_worker: worker ? { status: short(worker.status), phase: short(worker.phase), pid: short(worker.pid),
      process_id: short(worker.process_id), owner_id: short(worker.owner_id), heartbeat_at: short(worker.heartbeat_at),
      error: bounded(worker.error, "/host_worker/error"), termination: bounded(worker.termination, "/host_worker/termination") } : null,
    next: bounded(value?.next, "/next", 4_000),
    detail_access: { action: "run_snapshot", args: { snapshot_call_id: callId, snapshot_path: "", snapshot_offset: 0 },
      instructions: "The original snapshot is retained in this session. Read a JSON Pointer such as /state/nodes/<node-id>/output, then follow next_offset until null." },
  });
}

/** Only model-bound context is projected; the full tool result remains in the session ledger. */
export function projectCawSnapshotMessages(messages: AgentMessage[]): AgentMessage[] {
  let count = 0, originalChars = 0, projectedChars = 0;
  const result = messages.map(message => {
    if (message.role !== "toolResult") return message;
    const text = snapshotText(message);
    if (text === undefined || text.length <= SNAPSHOT_PROJECTION_THRESHOLD) return message;
    const projected = snapshotSummary(text, message.toolCallId);
    count++; originalChars += text.length; projectedChars += projected.length;
    return { ...message, content: [{ type: "text" as const, text: projected }] };
  });
  if (count) console.info("[caw-snapshot-context] projected", { count, originalChars, projectedChars });
  return result;
}

/** Read one bounded page from an exact saved tool result belonging to this conversation. */
export function readCawSnapshotChunk(branch: Array<{ type: string; message?: AgentMessage }>, callId: unknown, pointer: unknown, offset: unknown) {
  if (typeof callId !== "string" || !callId || callId.length > 512) throw new Error("snapshot_call_id must identify a saved caw run_snapshot result");
  if (typeof pointer !== "string" || (pointer !== "" && !pointer.startsWith("/")) || pointer.length > 2_048) throw new Error("snapshot_path must be an empty string or a JSON Pointer");
  if (!Number.isSafeInteger(offset) || (offset as number) < 0) throw new Error("snapshot_offset must be a non-negative integer");
  const match = [...branch].reverse().find(entry => entry.type === "message" && entry.message?.role === "toolResult"
    && entry.message.toolCallId === callId && snapshotText(entry.message) !== undefined);
  const message = match?.message;
  if (!message || message.role !== "toolResult") throw new Error("No matching caw run_snapshot result exists in this conversation branch");
  const source = snapshotText(message)!;
  let serialized = source;
  if (pointer) {
    let current: unknown;
    try { current = JSON.parse(source); } catch { throw new Error("Saved snapshot is not valid JSON; use an empty snapshot_path to inspect the raw result"); }
    for (const segment of pointer.slice(1).split("/")) {
      if (/~(?![01])/u.test(segment)) throw new Error("Invalid JSON Pointer escape");
      const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
      if (current === null || typeof current !== "object" || !Object.hasOwn(current, key)) throw new Error(`Snapshot path does not exist: ${pointer}`);
      current = (current as RecordValue)[key];
    }
    serialized = JSON.stringify(current);
    if (serialized === undefined) throw new Error("Snapshot path is not JSON serializable");
  }
  const start = offset as number;
  if (start > serialized.length) throw new Error("snapshot_offset exceeds the selected value length");
  const end = Math.min(start + SNAPSHOT_CHUNK_CHARS, serialized.length);
  return { snapshot_call_id: callId, snapshot_path: pointer, snapshot_offset: start, total_chars: serialized.length,
    next_offset: end < serialized.length ? end : null, chunk: serialized.slice(start, end) };
}
