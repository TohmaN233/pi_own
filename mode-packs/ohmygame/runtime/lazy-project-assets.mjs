import { isWorkspacePathBoundaryError, readWorkspaceFile } from "./workspace-safe-read.mjs";

async function optional(root, relative) {
  try { return await readWorkspaceFile(root, relative); }
  catch (error) { if (error?.code === "ENOENT") return undefined; throw error; }
}

/** Call only while the Host holds the exact project's read-only operation lease. */
export async function readLazyProjectAsset(project, kind) {
  const { workspacePath, storagePath } = project;
  const get = async (current, legacy) => await optional(workspacePath, `.ohmygame/${current}`) ?? await optional(storagePath, legacy);
  if (kind === "logo") return project.appearance?.logo ? get("logo.webp", "logo.webp") : undefined;
  if (kind !== "cover") throw new Error("Unknown project summary asset");
  const template = project.appearance?.cover === "template";
  if (template && project.type !== "interactive-story") return undefined;
  const state = await get("cover-state.json", "cover-state.json");
  let mode;
  if (state) {
    try {
      const stored = JSON.parse(state.toString())?.mode;
      if (stored === "auto" || stored === "custom") mode = stored;
    } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  const custom = await get("cover.webp", "cover.webp");
  mode ??= custom ? "custom" : "auto";
  const cover = template ? undefined : mode === "custom"
    ? custom ?? await get("cover-frozen.webp", "cover-frozen.webp")
    : await get("local/cover-auto.webp", "cover-auto.webp");
  if (cover || project.type !== "interactive-story" || mode === "custom") return cover;
  let graph;
  try {
    const data = await optional(workspacePath, "graph.json");
    if (!data) return undefined;
    graph = JSON.parse(data.toString());
  } catch (error) {
    if (isWorkspacePathBoundaryError(error)) throw error;
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const ids = Array.isArray(graph?.nodes) ? graph.nodes.flatMap((node) => typeof node?.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(node.id) && node.id.length <= 120 ? [node.id] : []) : [];
  const ordered = ids.includes(graph?.entryNodeId) ? [graph.entryNodeId, ...ids.filter((id) => id !== graph.entryNodeId)] : ids;
  for (const id of ordered) {
    const thumbnail = await optional(workspacePath, `.ohmygame/local/thumbnails/${id}.webp`);
    if (thumbnail) return thumbnail;
  }
  return undefined;
}
