import { getStartupConfig } from "@/lib/startup-config";

export const dynamic = "force-dynamic";

/** This endpoint deliberately imports no session, Harness, catalog or Agent. */
export function GET() {
  return Response.json({ ready: true, startup: getStartupConfig() }, { headers: { "Cache-Control": "no-store" } });
}
