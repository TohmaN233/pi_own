import { NextResponse } from "next/server";
import { HostUpgradeError, prepareHostUpgrade } from "@/lib/rpc-manager";
import { hasJsonContentType, isApiRequestAllowed, isApiRequestLoopback } from "@/lib/request-security";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 1_024;

async function readIntent(request: Request): Promise<boolean> {
  if (!request.body) return false;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        return false;
      }
      chunks.push(value);
    }
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return Boolean(body && typeof body === "object" && !Array.isArray(body)
      && Object.keys(body).length === 1 && (body as { confirm?: unknown }).confirm === true);
  } finally {
    reader.releaseLock();
  }
}

/** Explicit local maintenance intent; successful drain remains fenced until process restart. */
export async function POST(request: Request) {
  if (!isApiRequestAllowed(request) || !isApiRequestLoopback(request)) {
    return NextResponse.json({ error: "Host upgrade preparation is allowed only from this computer" }, { status: 403 });
  }
  if (!hasJsonContentType(request)) {
    return NextResponse.json({ error: "Expected application/json" }, { status: 415 });
  }
  try {
    if (!await readIntent(request)) {
      return NextResponse.json({ error: "Expected only { confirm: true }, at most 1024 bytes" }, { status: 400 });
    }
  } catch {
    return NextResponse.json({ error: "Invalid Host upgrade JSON request" }, { status: 400 });
  }
  try {
    return NextResponse.json(await prepareHostUpgrade(), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof HostUpgradeError) {
      return NextResponse.json({
        error: error.message, code: error.code, closedSessionIds: error.closedSessionIds,
        remainingSessionCount: error.remainingSessionCount,
        releasedViewLeaseCount: error.releasedViewLeaseCount,
        ...(error.failedSessionId ? { failedSessionId: error.failedSessionId } : {}),
        ...(error.busyReasons ? { busyReasons: error.busyReasons } : {}),
      }, { status: error.code === "HOST_UPGRADE_BUSY" ? 409 : 500 });
    }
    console.error("[pi-web] Host upgrade preparation failed", error);
    return NextResponse.json({ error: "Host upgrade preparation failed; inspect server diagnostics" }, { status: 500 });
  }
}
