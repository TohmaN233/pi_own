import { canonical } from "./workflow-domain-data.ts";

/** Recovery can submit only the Host-frozen source, then the regular scoped review route. */
export function assertInterruptedDeckRecoveryWorkflow(value: unknown): void {
  const fail = (): never => { throw new Error("COURSE_RECOVERY_WORKFLOW_UNSAFE: the pinned graph does not preserve the verified interrupted draft and page-scoped review"); };
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail();
  type Item = Record<string, unknown>;
  const record = (item: unknown): Item => item && typeof item === "object" && !Array.isArray(item) ? item as Item : {};
  const graph = value as Item;
  if (!Array.isArray(graph.nodes) || !Array.isArray(graph.edges) || !Array.isArray(graph.loops)) return fail();
  const nodes = graph.nodes.map(record), edges = graph.edges.map(record), loops = graph.loops.map(record);
  const one = (id: string) => { const matches = nodes.filter(item => item.id === id); if (matches.length !== 1) return fail(); return matches[0]; };
  const parent = one("condition_047"), route = one("condition_060"), commit = one("activity_course_resume_commit");
  const exists = (path: string) => ({ op: "exists", args: [{ path }] });
  const firstRound = (path: string) => ({ op: "eq", args: [{ path }, { value: 1 }] });
  const recovery = exists("/nodes/activity_001/output/context/recoveryDraft/files");
  const parentCase = { label: "case_deck_resume", when: recovery };
  const routeCase = { label: "deck_resume", when: { op: "and", args: [recovery, firstRound("/loops/product-repair/round"), firstRound("/loops/slide-deck-repair/round")] } };
  const noTargetsCase = { label: "deck_resume_no_targets", when: recovery };
  const expectedInputs = { taskId: "/inputs/taskId", requestId: "/inputs/commitRequestId", kind: "/nodes/activity_002/output/kind",
    bindingSha256: "/nodes/activity_001/output/bindingSha256", files: "/nodes/activity_001/output/context/recoveryDraft/files",
    title: "/nodes/activity_001/output/context/recoveryDraft/title", frameOutline: "/nodes/activity_001/output/context/recoveryDraft/frameOutline",
    round: "/loops/slide-compile-repair/round", parentRound: "/loops/slide-deck-repair/round" };
  const parentCases = Array.isArray(parent.cases) ? parent.cases : [], routeCases = Array.isArray(route.cases) ? route.cases : [];
  if (canonical(parentCases[0]) !== canonical(parentCase) || record(routeCases[0]).label !== "page_repair"
    || canonical(routeCases[1]) !== canonical(routeCase) || canonical(routeCases[2]) !== canonical(noTargetsCase) || commit.type !== "tool" || record(commit.executor).kind !== "tool"
    || record(commit.executor).tool !== "course_artifact_commit" || canonical(commit.input_bindings) !== canonical(expectedInputs)) return fail();
  const edge = (source: string, target: string, label?: string) => edges.filter(item => item.source === source && item.target === target && (label === undefined || item.label === label)).length === 1;
  if (!edge("condition_047", "condition_060", "case_deck_resume") || !edge("condition_060", "activity_course_resume_commit", "deck_resume")
    || !edge("activity_course_resume_commit", "activity_course_deck_compile") || !edge("condition_060", "activity_course_deck_compile", "deck_resume_no_targets")
    || edges.filter(item => item.source === "activity_course_resume_commit").length !== 1
    || !["product-repair", "slide-deck-repair", "slide-compile-repair"].every(id => {
      const loop = loops.find(item => item.id === id); return Array.isArray(loop?.node_ids) && loop.node_ids.includes("activity_course_resume_commit");
    })) return fail();
  for (const id of ["activity_course_deck_compile", "activity_048", "activity_049"]) {
    const binding = record(record(one(id).input_bindings).files), choices = Array.isArray(binding.coalesce) ? binding.coalesce : [];
    const page = choices.indexOf("/nodes/activity_course_page_commit/output/files"), recovered = choices.indexOf("/nodes/activity_course_resume_commit/output/files");
    if (page !== 0 || recovered <= page || recovered > choices.indexOf("/nodes/activity_018/output/files")) return fail();
  }
}
