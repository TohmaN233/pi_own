import { updatePushView } from "@/lib/push-presence";

export async function POST(request: Request): Promise<Response> {
  let value: { viewId?: unknown; endpoint?: unknown; sessionId?: unknown };
  try { value = await request.json(); }
  catch { return Response.json({ error: "Invalid JSON body" }, { status: 400 }); }
  if (!value || typeof value.viewId !== "string" || !value.viewId || value.viewId.length > 128
    || typeof value.endpoint !== "string" || !value.endpoint.startsWith("https://") || value.endpoint.length > 4096
    || (value.sessionId !== null && (typeof value.sessionId !== "string" || !value.sessionId || value.sessionId.length > 128))) {
    return Response.json({ error: "Invalid notification view" }, { status: 400 });
  }
  updatePushView(value.viewId, value.endpoint, value.sessionId);
  return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
}
