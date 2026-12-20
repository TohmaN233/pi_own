/** The strict Pi broker can expose programs when executable requirements are
 * present. A page-only repair must not receive that capability. */
export function assertPageRepairWorkflow(workflow: unknown, constraints: unknown): void {
  const fail = () => { throw new Error("PAGE_REPAIR_WORKFLOW_UNSAFE: this Course Workflow needs the Host page-scoped repair route and no executable or MCP grants before it can run."); };
  if (!workflow || typeof workflow !== "object" || Array.isArray(workflow)) return fail();
  type Item = Record<string, unknown>;
  const record = (value: unknown): Item => value && typeof value === "object" && !Array.isArray(value) ? value as Item : {};
  const graph = workflow as Item, requirements=record(graph.requirements);
  if (!constraints || typeof constraints !== "object" || JSON.stringify(constraints) !== JSON.stringify({allowed_paths:["."]})) return fail();
  if (!Array.isArray(graph.nodes) || !Array.isArray(graph.edges) || !Array.isArray(graph.loops)
    || !Array.isArray(requirements.executables) || requirements.executables.length
    || !Array.isArray(requirements.mcp_servers) || requirements.mcp_servers.length
    || graph.nodes.some(node => ["skill_ref","subworkflow"].includes(String(record(node).type)))) return fail();
  const nodes=graph.nodes.map(record),edges=graph.edges.map(record),loops=graph.loops.map(record);
  const repair = nodes.find(node => node.id === "activity_course_page_repair") ?? {};
  const commit = nodes.find(node => node.id === "activity_course_page_commit") ?? {};
  const condition = nodes.find(node => node.id === "condition_060") ?? {};
  const loop = loops.find(item => item.id === "slide-deck-repair") ?? {};
  const outer = loops.find(item => item.id === "product-repair") ?? {};
  const terminal = nodes.find(node => node.id === "activity_049") ?? {};
  // An OR branch must terminate the parent independently of all other
  // conditions. A matching expression buried in an AND is not sufficient.
  const containsExit = (expression: unknown, path: string, value: unknown): boolean => {
    const expr = record(expression), args = Array.isArray(expr.args) ? expr.args : [];
    if (expr.op === "or") return args.some(arg => containsExit(arg, path, value));
    if (expr.op !== "and") return false;
    return args.some(arg => { const item = record(arg); const items = Array.isArray(item.args) ? item.args : []; return item.op === "exists" && items.length === 1 && record(items[0]).path === path; })
      && args.some(arg => { const item = record(arg); const items = Array.isArray(item.args) ? item.args : []; return item.op === "eq" && items.length === 2 && record(items[0]).path === path && record(items[1]).value === value; });
  };
  if (!["activity_048", "activity_course_deck_review"].every(id =>
    containsExit(outer.until, `/nodes/${id}/output/qualityReview/valid`, false)
    && ["code", "plan", "evidence-unavailable", "review-unassessed"].every(value => containsExit(outer.until, `/nodes/${id}/output/repairScope`, value)))
    || !Array.isArray(record(terminal.completion_contract).fail_on_false)
    || !(record(terminal.completion_contract).fail_on_false as unknown[]).includes("succeeded")) return fail();
  const policy = record(repair.skill_policy), commitBindings=record(commit.input_bindings), loopBindings=record(loop.feedback_bindings);
  const firstCase = record(Array.isArray(condition.cases) ? condition.cases[0] : null);
  const when=record(firstCase.when), operands=Array.isArray(when.args) ? when.args : [];
  if (repair.type !== "agent" || repair.access !== "read_only" || JSON.stringify(repair.path_scope) !== "[]"
    || record(repair.executor).kind !== "provider" || repair.runtime_requirements !== undefined
    || policy.mode !== "strict" || policy.implicit !== "deny" || JSON.stringify(policy.ambient_allow) !== "[]" || JSON.stringify(policy.shadowed_skill_paths) !== "[]"
    || record(commit.executor).tool !== "course_artifact_commit"
    || commitBindings.reviewReceipt !== "/loops/slide-deck-repair/feedback/review"
    || commitBindings.pageRepairs !== "/nodes/activity_course_page_repair/output/result/pages"
    || firstCase.label !== "page_repair"
    || when.op !== "exists" || operands.length !== 1 || record(operands[0]).path !== "/loops/slide-deck-repair/feedback/quality/pageRepair/targets" || Object.keys(record(operands[0])).length !== 1
    || loopBindings.review !== "/nodes/activity_course_deck_review/output"
    || !Array.isArray(loop.node_ids) || !loop.node_ids.includes(repair.id) || !loop.node_ids.includes(commit.id)) return fail();
  const outgoing = (id: unknown) => edges.filter(edge => edge.source === id);
  const selected = outgoing(condition.id).filter(edge => edge.label === "page_repair");
  if (selected.length !== 1 || selected[0].target !== repair.id
    || outgoing(repair.id).length !== 1 || outgoing(repair.id)[0].target !== commit.id
    || outgoing(commit.id).length !== 1 || outgoing(commit.id)[0].target !== "activity_course_deck_compile") return fail();
}
