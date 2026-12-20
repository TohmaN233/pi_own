import { NextResponse } from "next/server";
import type { SessionManager as PiSessionManager } from "@earendil-works/pi-coding-agent";
import { inheritHarnessSessionFileOrDiscard, reconcileHarnessSession } from "@/lib/harness-server";
import { resolveSessionPath } from "@/lib/session-reader";
import { startRpcSession, getRpcSession, setRpcSessionTools } from "@/lib/rpc-manager";
import { cwdMissingBody, missingCwdFromBody } from "@/lib/missing-cwd";
import { EXTENSION_REPORTED_CODE } from "@/lib/agent-client";

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

async function inheritHarnessReplacement(
  parentSessionManager: PiSessionManager,
  commandType: string,
  result: unknown,
): Promise<void> {
  if ((commandType !== "fork" && commandType !== "clone") || !isRecord(result)) return;
  if (result.cancelled !== false || typeof result.newSessionId !== "string") return;
  const childPath = await resolveSessionPath(result.newSessionId);
  if (!childPath) throw new Error(`Forked session ${result.newSessionId} has no persisted JSONL file`);
  await inheritHarnessSessionFileOrDiscard(parentSessionManager, result.newSessionId, childPath);
}

// POST /api/agent/[id] - Send a command to an existing session
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  let commandType: string | undefined;
  let promptAccepted = false;

  try {
    const body = await req.json() as { type: string; [key: string]: unknown };
    commandType = typeof body.type === "string" ? body.type : undefined;
    const requestedToolNames = body.toolNames;
    if (
      requestedToolNames !== undefined
      && (!Array.isArray(requestedToolNames) || requestedToolNames.some((name) => typeof name !== "string"))
    ) {
      throw new Error("toolNames must be an array of strings");
    }
    const toolNames = requestedToolNames as string[] | undefined;

    // Fast path: already-running session
    const existing = getRpcSession(id);
    if (body.type === "set_tools") {
      const filePath = existing?.sessionFile || await resolveSessionPath(id) || undefined;
      if (!existing?.isAlive() && !filePath) {
        return NextResponse.json({ error: "Session not found" }, { status: 404 });
      }
      const changed = await setRpcSessionTools(id, filePath, toolNames);
      reconcileHarnessSession(changed.session.inner.sessionManager);
      return NextResponse.json({
        success: true,
        data: { sessionId: changed.sessionId, recreated: changed.recreated },
      });
    }
    if (existing?.isAlive()) {
      reconcileHarnessSession(existing.inner.sessionManager);
      const result = await existing.send(body);
      await inheritHarnessReplacement(existing.inner.sessionManager, body.type, result);
      promptAccepted = body.type === "prompt";
      return NextResponse.json({ success: true, data: result });
    }

    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      return NextResponse.json({
        error: "Session not found",
        ...(body.type === "prompt"
          ? { code: "prompt_rejected", accepted: false }
          : {}),
      }, { status: 404 });
    }

    const { session } = await startRpcSession(id, filePath, undefined, {
      ...(toolNames !== undefined ? { toolNames } : {}),
    });
    reconcileHarnessSession(session.inner.sessionManager);
    const result = await session.send(body);
    await inheritHarnessReplacement(session.inner.sessionManager, body.type, result);
    promptAccepted = body.type === "prompt";

    return NextResponse.json({ success: true, data: result });
  } catch (error) {
    console.error("[pi-web] Harness-aware agent command failed", { sessionId: id, commandType, error });
    const missingCwd = missingCwdFromBody(error);
    const status = (error as { status?: number } | null)?.status;
    return NextResponse.json({
      error: error instanceof Error ? error.message : String(error),
      ...(missingCwd ? cwdMissingBody(missingCwd) : {}),
      ...((error as { code?: unknown } | null)?.code === EXTENSION_REPORTED_CODE ? { code: EXTENSION_REPORTED_CODE } : {}),
      ...(commandType === "prompt" && !promptAccepted
        ? { code: "prompt_rejected", accepted: false }
        : {}),
    }, { status: status === 404 ? status : 500 });
  }
}

// GET /api/agent/[id] - Get current agent state
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    const session = getRpcSession(id);
    if (!session || !session.isAlive()) {
      return NextResponse.json({ running: false });
    }

    reconcileHarnessSession(session.inner.sessionManager);
    const state = await session.send({ type: "get_state" }) as Record<string, unknown>;
    if (new URL(req.url).searchParams.get("systemPrompt") === "0") delete state.systemPrompt;
    return NextResponse.json({ running: true, state });
  } catch (error) {
    console.error("[pi-web] failed to read Harness-aware agent state", { sessionId: id, error });
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
