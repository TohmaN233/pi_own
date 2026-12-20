import { stat } from "node:fs/promises";
import { ModePackStore } from "@/lib/mode-pack-store";
import { isApiRequestAllowed } from "@/lib/request-security";
import { startupModeSelectionEnabled } from "@/lib/startup-mode-admission";

export const dynamic = "force-dynamic";

/** List the same mode definitions used by activation without creating a session. */
export async function GET(request: Request) {
  if (!isApiRequestAllowed(request)) return Response.json({ error: "Untrusted request" }, { status: 403 });
  try {
    const cwd = new URL(request.url).searchParams.get("cwd")?.trim();
    if (!cwd) return Response.json({ error: "cwd is required" }, { status: 400 });
    if (!(await stat(cwd)).isDirectory()) return Response.json({ error: "Working directory is not a directory" }, { status: 400 });
    const { packs } = await new ModePackStore().list(cwd);
    const modes = packs.filter(item => startupModeSelectionEnabled(item.definition)).map(item => ({
      modePackId: item.definition.modePackId, title: item.definition.title, description: item.definition.description,
      selectable: item.selectable,
      reason: item.packageError ?? [...item.missingRequiredResources.map(value => `missing ${value}`), ...item.identityMismatches.map(value => `changed ${value}`)].join(", "),
    }));
    return Response.json({ cwd, modes }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[mode-packs] failed to list new-conversation modes", error);
    return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
