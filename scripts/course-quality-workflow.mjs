import { readFileSync } from "node:fs";

export const speechConstraint='Speech constraint: 禁止 meta 用语发言，禁止防御性发言. Write the product itself. Do not narrate this node, the prompt, the schema, your role, or the production process. Do not preview, apologize, self-refer as a model or assistant, or add hedges such as 仅供参考, 请老师自行判断, 可能不准确, or 我无法保证. A real source gap or unresolved conflict is one concrete limitation in the required field, not a disclaimer. Supported claims stay direct.';

export function ensureCourseAuthorSpeech(workflow) {
  for (const author of workflow.nodes.filter(node => node.type === "agent")) {
    if (!author.prompt_template.includes("禁止 meta 用语发言，禁止防御性发言")) {
      author.prompt_template += "\n" + speechConstraint;
    }
  }
}

/** Explicit editor migration. No live writes, model calls or package publication on import. */
export const COURSE_SLIDE_DESIGN_RESOURCE = "workflow-assets/references/slide-design.md";
export const COURSE_SLIDE_DESIGN_GUIDANCE = readFileSync(new URL("../docs/course-workflows/methods/slide-design.md", import.meta.url), "utf8");
export const COURSE_BEAMER_METHOD_RESOURCES = Object.fromEntries(["planning", "authoring", "figures", "verification"].map(role => [role, `workflow-assets/references/beamer-${role}.md`]));
export const COURSE_BEAMER_METHOD_GUIDANCE = Object.fromEntries(Object.entries(COURSE_BEAMER_METHOD_RESOURCES).map(([role, path]) => [path, readFileSync(new URL(`../docs/course-workflows/methods/beamer-${role}.md`, import.meta.url), "utf8")]));
export const COURSE_QUALITY_GUIDANCE = `# Teaching content and private computation

The lesson plan is the content contract. Before writing slides, enumerate its objectives, prerequisites, definitions, derivations, examples, and exercises. State concepts directly. A blank is only a concrete example calculation, and one lecture keeps only a few. Do not plan a concept blank or a closing blank just to pose a question. Map every required item to a planned frame or an explicitly teacher-approved omission. A shorter deck is not automatically better. Preserve the teacher's corrected content and questions; do not replace them with a solved report.

For each example or figure, decide at lesson planning time whether computation is required. Record its teaching purpose, assumptions, data/reference, quantities or plot needed and independent numerical checks. A symbolic explanation does not need a dummy Rmd. If numerical evidence is needed, execute code before authoring the dependent slide. Read the actual output, not merely a success flag or filename. State the estimator, sample, null and interpretation in subject language. If the test or dataset changes, introduce the new context before using symbols or H0.

At every example or model switch, redefine reused symbols by their actual operation and direction. Explain what each count counts before showing its numerical value or asking students to calculate with it. For a planned student computation, provide the inputs, requested operation and opportunity to work before revealing the worked result in its planned debrief.

Keep two audiences separate. Scripts, seeds, paths, execution logs, provenance and source hashes belong to private reproducibility evidence. The learner-facing slide shows the mathematical question, meaningful rounded results, explanatory graphics and interpretation. Do not copy knit/printed-by/according-to-output/this-run language, seeds, internal workflow labels or source paths into slide prose. This does not prohibit a statistical discussion of randomness when it is the actual lesson topic. Rmd is executable supplementary material, not a transcript of the deck.

Layout must be checked on rendered pages. Avoid both sparse fragments that omit necessary context and crowded walls of text or tiny fonts. Retain enough explanation, split an overloaded idea across frames, and use whitespace intentionally for questions and learner work. Do not fill intentional question space with the answer. Never drop a required figure because publishing it is inconvenient: use supported vector graphics from the computed data or report the unmet requirement for repair.

Slide planners and TeX authors read workflow-assets/references/slide-design.md when declared for their node, to plan and implement each frame's focal element, visual hierarchy, grouping and reading order before typesetting. Computation authors instead use the supplied framePlan and their declared workflow-assets/references/beamer-figures.md; do not read guides outside the node's resource catalog. A teacher's five-line limit constrains content density; it is not a five-line page template or evidence that a page is designed.

Honor explicit page ranges, aspect ratio, font sizes and per-slide density limits. Keep an example blank concise while preserving its assumptions, requested calculation, and unanswered numerical result. Do not fill that blank, and do not add a concept blank. Omit nonessential notation or formulas that introduce unexplained prerequisites. Inside each exported figure, allocate separate space for axis titles, tick labels and captions; check their spacing in the actual export before embedding it.

For computational figures, use the actual generatedAssets exported by successful execution. A required empirical simulation figure must show that simulation's outputs; an unexecuted analytic density is not a substitute. Any vector reconstruction must use executed coordinates. Define each new term and theorem condition before using it, and preserve the planned question-before-debrief sequence. A topic label or a solved answer does not replace the learner's requested task.

Use each generatedAssets.beamerPath as the exact literal path directly in \\includegraphics{...}. The compiler supplies these published assets even when no assets folder exists in the author workspace. Do not wrap the path in a macro or IfFileExists check, or fall back to an old, cached or unexecuted figure. A missing required asset is an explicit repair error.

Claims of exactness or approximation must follow the actual statistic, model and assumptions. Qualify an ambiguous blanket claim with scoped mathematical reasoning, including the transformation or calibration that justifies the conclusion. Preserve the lesson's intended comparison and question while making that scope precise.

Before delivery, check six separate dimensions: (1) production meta leakage, (2) readable balanced layout, (3) concepts and symbols defined before use, (4) coverage of required lesson content, (5) plan/code/slide linkage with executed values and stated rounding, (6) contradictory assumptions, hypotheses, values or explanations. Quote page/requirement/output locations for each defect. A compilation receipt is not a quality score. No visual evidence means layout is unassessed. An unassessed dimension or serious defect cannot be offset by the mean score.
`;

const guidePath = "workflow-assets/references/course-quality.md";
const str = { type: "string", minLength: 1, maxLength: 4096 };
export function improveCourseWorkflow(snapshot, originalResources, options = {}) {
  const workflow = structuredClone(snapshot.workflow);
  if (workflow.id !== "course-production") throw new Error("Expected the existing course-production workflow");
  const node = id => { const value = workflow.nodes.find(item => item.id === id); if (!value) throw new Error(`Missing original node ${id}`); return value; };
  const plan = node("activity_050");
  plan.outputs_schema.properties.result.properties.contentPlan = {
    type: "array", minItems: 1, maxItems: 100, items: { type: "object", additionalProperties: false,
      required: ["requirement", "teachingPurpose", "expectedEvidence"], properties: {
        requirement: str, teachingPurpose: str, expectedEvidence: str,
      } },
  };
  delete plan.outputs_schema.properties.result.properties.needsCode;
  plan.outputs_schema.properties.result.properties.computations = {type:"array", maxItems:100, items:{type:"object",additionalProperties:false,required:["requirement","expectedEvidence"],properties:{requirement:str,expectedEvidence:str}}};
  plan.outputs_schema.properties.result.properties.requiresNewExecution = { type: "boolean" };
  plan.outputs_schema.properties.result.properties.framePlan = {
    type:"array",minItems:1,maxItems:100,items:{type:"object",additionalProperties:false,
      required:["title","contentPlanIndexes","focalElement","composition"],properties:{
        title:str,contentPlanIndexes:{type:"array",minItems:1,maxItems:100,uniqueItems:true,items:{type:"integer",minimum:0,maximum:99}},
        focalElement:str,composition:str,
      }},
  };
  plan.outputs_schema.properties.result.required = ["computations", "contentPlan", "framePlan", "requiresNewExecution"];
  plan.prompt_template = "Read the complete frozen lesson plan (follow its exact workspacePath when projected), teacher request and workflow-assets/references/slide-design.md. For a revision, read the exact verified_context.currentArtifact source at its workspacePath before planning; preserve unrelated content and established designed styling. Produce contentPlan: each required definition, derivation, example, figure, and exercise, its teaching purpose and expected evidence. State each concept once, in the positive. Do not plan a stack of \"X is not Y\" sentences, and do not plan the same question, contrast, or conclusion on more than one frame. Plan a blank only for a concrete example calculation, and keep only a few such blanks in one lecture. Do not plan a concept blank or a closing blank just to pose a question. Then produce framePlan in teaching order. Each frame has a title, contentPlanIndexes containing valid zero-based indexes into contentPlan, a focalElement the learner should notice first, and a composition that specifies main/supporting hierarchy, relative placement, alignment, figure/text relationship and reading order. A topic list or five stacked sentences is not a composition. Preserve the configured theme and teacher constraints; text-led equations or questions may be the focal element without decorative graphics. In computations list every plan item that needs new numerical or graphical evidence not already on the current deck, naming the corresponding requirement and needed output. Set requiresNewExecution true only for that new evidence. A revision that only corrects a symbol, an argument convention, wording, or an already displayed formula is a source edit: computations must be empty and requiresNewExecution must be false. Do not list a notation check, density restatement, or symbol verification as a computation, and do not plan an Rmd whose only job is to restate that formula. Host derives the code route from requiresNewExecution; a non-empty list without that flag does not run code, and a layout or notation decision alone must not trigger numerical execution. Do not invent numbers or silently omit content. Preserve teacher modifications and existing example blanks. Do not add a concept blank or a closing blank just to pose a question. Do not replace an example blank with its numerical answer. Return only the structured result, no files. Read workflow-assets/references/course-quality.md.";
  plan.prompt_template += " Read workflow-assets/references/beamer-planning.md in full. Use the supplied audience, duration and prerequisites; map only selected source evidence and notation, plan motivation-to-definition-to-use, meaningful transitions, mathematical page patterns and learner work. Express that sequence through the existing framePlan composition rather than new fields. The approved lesson and current request authorize drafting; do not reopen an upstream interview or outline approval.";
  const requiresCode = {op:"and",args:[{op:"exists",args:[{path:"/nodes/activity_050/output/result/computations/0"}]},{op:"eq",args:[{path:"/nodes/activity_050/output/result/requiresNewExecution"},{value:true}]}]};
  node("condition_051").cases = [{label:"needs_code",when:requiresCode},{label:"no_code",when:{op:"not",args:[requiresCode]}}];
  for (const id of ["activity_052", "activity_055", "activity_056"]) {
    node(id).input_bindings.contentPlan = "/nodes/activity_050/output/result/contentPlan";
    node(id).input_bindings.framePlan = "/nodes/activity_050/output/result/framePlan";
  }
  for (const id of ["activity_052", "activity_055", "activity_056"]) {
    delete node(id).input_bindings.needsCode;
    node(id).input_bindings.computations = "/nodes/activity_050/output/result/computations";
  }
  // A symbolic lesson bypasses computation. Missing knit evidence is permitted only on this
  // graph branch; a numerical lesson still reaches the deck through successful execution.
  const noCode = workflow.edges.find(edge => edge.source === "condition_051" && edge.label === "no_code");
  if (!noCode) throw new Error("Missing original no-code route");
  noCode.target = "condition_060";
  for (const id of ["activity_055", "activity_056"]) {
    node(id).input_bindings.knit = { coalesce: ["/nodes/activity_054/output", "/nodes/activity_050/output/result"] };
  }
  node("activity_052").prompt_template = "Implement only the computations required by contentPlan, using this lesson's verified references and stated assumptions. Author one executable Rmd at a newly chosen filename under sources/. The result identifies that newly authored file. The Host knits it before the deck node. For each example print the input assumptions, named results and independent checks; keep reproducibility details in this private supplement. Use existing reference code when applicable, but do not import another lesson's constants, dataset, seed or iteration count. Simulation must be reproducible: a private set.seed call belongs in its Rmd, subject to the teacher constraints. Never manufacture output values, reverse engineer code to fit an invented slide statistic, or write TeX. A later node consumes the actual executed output. Apply compileFeedback to the precise failing computation. Read workflow-assets/references/course-quality.md.";
  node("activity_052").prompt_template += " Read workflow-assets/references/beamer-figures.md in full and use framePlan to understand each figure's teaching purpose, relation to nearby explanation and intended readable size. Export legible labels and proportions, purposeful direct labeling, consistent accessible encodings and space for axis titles/captions. Reuse verified successful calculations; a TeX layout-only change is not a reason to repeat numerical execution. Do not scan unrelated source figures or invent an unpublished asset.";
  for (const [id, mode] of [["activity_055", "Author"], ["activity_056", "Revise"]]) {
    node(id).prompt_template = `${mode} the selected Beamer deck using verified_context, contentPlan and computations. When computations is empty or requiresNewExecution is false, edit the current deck source directly and do not wait for or invent an Rmd. A symbol, argument-convention, or already displayed formula correction is that direct edit. knit then contains the planning decision only, not a computation receipt. Otherwise a successful knit receipt and actual output are mandatory; absence is an error. Read the exact executed output files for required calculations; do not treat success metadata as numerical evidence. Match computed examples, data and assumptions to the corresponding plan items. For a symbolic-only route, no code output is required. Preserve correct teacher edits and necessary explanations. State concepts, definitions, and derivations directly and once. Do not teach by stacking "X is not Y" sentences, and do not reprint the same question, contrast, or conclusion on another frame. Author-prompt warnings are not slide text. Do not print a gray or small-print note that something is outside this lecture, was not run, or was omitted. A blank is only a concrete example calculation, and one lecture keeps only a few. Do not add a concept blank or a closing blank just to pose a question. Do not replace an example blank with its numerical answer. Preserve an existing example blank unless the teacher asked to fill it. Produce only one TeX file under sources/ and its semantic result. Read the full applicable product/revision guides and workflow-assets/references/course-quality.md. Use only verified image assets or supported vector graphics from actual computed data; never invent asset paths. Use generatedAssets.beamerPath as an exact literal includegraphics path supplied by the compiler even without a workspace assets folder; no path macro, IfFileExists or old/cached/unexecuted fallback. A missing required asset is an explicit repair error. Check every required contentPlan item against your frames; no silent deletion to fit a page count. Keep the internal coverage and numerical trace in TeX comments, never visible prose. Apply exact compileFeedback without rewriting unrelated correct content.`;
    node(id).prompt_template += " Read workflow-assets/references/slide-design.md and implement framePlan, not a pasted contentPlan list. Use contentPlanIndexes to connect each frame to its required content; realize its focalElement and composition through visible hierarchy, grouping, relative placement and reading order. For a revision, inspect the exact current deck source and preserve unrelated content and established styling. Preserve the intended explanation/figure relationship and purposeful learner working space. A teacher's five-line limit is a density constraint, not a repeated text-stack template. Do not add graphics or cards to every page. Keep the design plan in private evidence or TeX comments, never learner-visible workflow prose.";
    node(id).prompt_template += " Read workflow-assets/references/beamer-authoring.md, workflow-assets/references/beamer-figures.md and workflow-assets/references/beamer-verification.md in full. Implement the planned mathematical page patterns, aligned readable tables and continuations, faithful figures and geometrically correct TikZ; proofread notation, conditions, references and placeholders. Apply spacing-first source repairs, including box interiors, before shrinking content. Honor teacher profile/request over conflicting legacy examples: an existing example blank stays unanswered unless the teacher asked for its numerical answer. Do not add a concept blank or a closing blank just to pose a question. Mathematical subject labels may organize content, and concise language must retain necessary definitions and coherent context. Use only the declared author tools; Host compilation, actual independent scoring and exact reviewed-PDF delivery remain later deterministic stages, not self-certification.";
  }
  const relevant = workflow.nodes.filter(n => n.type === "agent" && /^(lesson |bundle |deck |slide example|judge slide)/.test(n.name ?? ""));
  for (const n of relevant) {
    const roles = n.id === "activity_050" || /^lesson /.test(n.name ?? "") ? ["planning"]
      : n.id === "activity_052" ? ["figures"]
      : /^bundle /.test(n.name ?? "") ? ["planning", "authoring", "figures", "verification"] : ["authoring", "figures", "verification"];
    n.resources = [...new Set([...(n.resources ?? []), guidePath, ...(n.id === "activity_052" ? [] : [COURSE_SLIDE_DESIGN_RESOURCE]), ...roles.map(role => COURSE_BEAMER_METHOD_RESOURCES[role])])];
    if (!["activity_050", "activity_052", "activity_055", "activity_056"].includes(n.id)) n.prompt_template += `\nRead workflow-assets/references/course-quality.md, workflow-assets/references/slide-design.md and the complete applicable methods: ${roles.map(role => COURSE_BEAMER_METHOD_RESOURCES[role]).join(", ")}. Include example-by-example computation requirements and the intended visual purpose, focal relationships, notation introduction, teaching sequence and usable learner-work space in the existing lesson notes/visualRequests fields, not new Host identity fields. This branch does not receive framePlan from the separate deck planner. Preserve teaching content and independent numerical checks. State concepts, definitions, contrasts, and derivations directly. A blank is only a concrete example calculation, and one lecture keeps only a few. Do not add a concept blank or a closing blank just to pose a question. Do not replace an example blank with its numerical answer. Preserve an existing example blank unless the teacher asked to fill it. Do not add upstream interviews, approval gates or unconfigured agents.`;
  }
  ensureCourseAuthorSpeech(workflow);
  addLocalCourseRepairLoops(workflow);
  if (options.qualityGate === true) addCourseQualityGate(workflow, options.toolContracts);
  workflow.status = "draft";
  return { workflow, resources: { ...originalResources, [guidePath]: Buffer.from(COURSE_QUALITY_GUIDANCE), [COURSE_SLIDE_DESIGN_RESOURCE]: Buffer.from(COURSE_SLIDE_DESIGN_GUIDANCE), ...Object.fromEntries(Object.entries(COURSE_BEAMER_METHOD_GUIDANCE).map(([path,text]) => [path,Buffer.from(text)])) } };
}

/** Opt-in only: historical experiment graphs and their fixed Run revisions stay untouched. */
function addCourseQualityGate(workflow, toolContracts) {
  const reviewContract = toolContracts?.find(contract => contract.id === "course_artifact_review");
  const compileContract = toolContracts?.find(contract => contract.id === "course_artifact_compile");
  if (!reviewContract || reviewContract.permissions.network !== true || !compileContract || compileContract.permissions.network !== false) throw new Error("Quality gate requires explicit current course review and compile tool contracts");
  const currentContracts=new Map();
  for(const contract of toolContracts) {
    if(currentContracts.has(contract.id))throw new Error(`Duplicate supplied current course tool contract ${contract.id}`);
    if(contract.id.startsWith('course_'))currentContracts.set(contract.id,contract);
  }
  for(const id of ['course_task_context','course_task_route','course_artifact_commit','course_artifact_compile','course_artifact_review']) {
    if(!currentContracts.has(id))throw new Error(`Missing explicit current course tool contract ${id}`);
  }
  const refreshed=(workflow.host_tools??[]).map(contract=>{
    if(contract.id.startsWith('course_')&&!currentContracts.has(contract.id))throw new Error(`Missing explicit current course tool contract ${contract.id}`);
    return currentContracts.get(contract.id)??contract;
  });
  for(const contract of currentContracts.values())if(!refreshed.some(existing=>existing.id===contract.id))refreshed.push(contract);
  workflow.host_tools=structuredClone(refreshed);
  const node = id => workflow.nodes.find(item => item.id === id);
  const compile = node("activity_course_deck_compile"), reviewId = "activity_course_deck_review";
  const review = {...structuredClone(compile), id:reviewId, name:"review every rendered deck page", executor:{kind:"tool",tool:"course_artifact_review"},
    input_bindings:{taskId:compile.input_bindings.taskId ?? "/inputs/taskId",requestId:compile.input_bindings.requestId ?? "/inputs/compileRequestId",round:"/loops/slide-deck-repair/round",bindingSha256:`/nodes/${compile.id}/output/bindingSha256`,compileReceipt:`/nodes/${compile.id}/output`},
    outputs_schema:structuredClone(reviewContract.output_schema)};
  workflow.nodes.push(review);
  const edge = workflow.edges.find(item => item.source === compile.id && item.target === "activity_048");
  if (!edge) throw new Error("Missing local deck compile exit for quality gate");
  edge.target = reviewId;
  workflow.edges.push({id:"edge_course_deck_reviewed",source:reviewId,target:"activity_048"});
  const deckLoop = workflow.loops.find(loop => loop.id === "slide-deck-repair");
  deckLoop.node_ids.push(reviewId); deckLoop.exit_node = reviewId;
  // Non-page findings leave the local loop for explicit failure, never for an
  // implicit restart of planning, code generation, or unrelated pages.
  const scopeIs = (id,scope) => ({op:"and",args:[{op:"exists",args:[{path:`/nodes/${id}/output/repairScope`}]},{op:"eq",args:[{path:`/nodes/${id}/output/repairScope`},{value:scope}]}]});
  deckLoop.until = {op:"or",args:[{op:"eq",args:[{path:`/nodes/${reviewId}/output/succeeded`},{value:true}]},...['code','plan','evidence-unavailable','review-unassessed'].map(scope=>scopeIs(reviewId,scope))]};
  deckLoop.feedback_bindings = {compile:`/nodes/${compile.id}/output`,quality:`/nodes/${reviewId}/output/feedback`};
  const outer = workflow.loops.find(loop => loop.id === "product-repair");
  outer.node_ids.push(reviewId);
  const failedReview = {op:"and",args:[{op:"exists",args:[{path:"/nodes/activity_048/output/qualityReview/valid"}]},{op:"eq",args:[{path:"/nodes/activity_048/output/qualityReview/valid"},{value:false}]}]};
  // The finalizer rejects the retained false result. Completing the loop here
  // prevents any review failure from resetting the entire product graph.
  outer.until = {op:"or",args:[outer.until,failedReview,...['code','plan','evidence-unavailable','review-unassessed'].map(scope=>scopeIs('activity_048',scope))]};
  for (const id of ['activity_053','activity_054','activity_018','activity_020',compile.id,reviewId]) node(id).input_bindings.parentRound = '/loops/product-repair/round';
  for (const id of ['activity_018','activity_020']) {
    const previousBinding=node(id).input_bindings.bindingSha256;
    node(id).input_bindings.bindingSha256={coalesce:['/loops/slide-deck-repair/feedback/compile/bindingSha256',...(typeof previousBinding==='string'?[previousBinding]:previousBinding?.coalesce??[])]};
  }
  for (const id of ["activity_048","activity_049"]) {
    const finalCompile = node(id);
    if (!finalCompile) throw new Error(`Missing original delivery node ${id}`);
    finalCompile.input_bindings.qualityReview = {path:`/nodes/${reviewId}/output`,omit_if_missing:true};
    const previousBinding = finalCompile.input_bindings.bindingSha256;
    finalCompile.input_bindings.bindingSha256 = {coalesce:[`/nodes/${reviewId}/output/bindingSha256`,...(typeof previousBinding === "string" ? [previousBinding] : previousBinding?.coalesce ?? [])]};
  }
  const finalizer = node('activity_049');
  finalizer.completion_contract = {on_missing:'block',outcome:'validated_artifact',...finalizer.completion_contract,
    fail_on_false:[...new Set([...(finalizer.completion_contract?.fail_on_false ?? []),'succeeded'])]};
  for (const id of ["activity_055","activity_056"]) {
    node(id).input_bindings.qualityFeedback = {path:"/loops/slide-deck-repair/feedback/quality",default:{}};
    node(id).prompt_template += "\nUse qualityFeedback from the independent all-page visual review to repair identified page, definition and coverage defects while preserving correct content. Compilation alone cannot satisfy these findings. Keep repairs within the deck; a proven computation defect is routed upstream by the Host. For a local compile or layout retry, inspect the failed TeX near the supplied native diagnostic line numbers and the matching log excerpts; reuse the successful computation and assets, revisiting numerical evidence only when the defect requires it.";
  }
  for (const id of ["activity_050","activity_052"]) {
    node(id).input_bindings.qualityFeedback = {path:"/loops/product-repair/feedback/compile/feedback",default:{}};
    node(id).prompt_template += "\nUse qualityFeedback from the prior independent review to address its evidence-backed upstream computation or planning defects. Preserve verified unaffected teaching requirements and successful computations; a runtime success does not excuse a mathematically wrong generator or null hypothesis. Explain repairs in the private numerical checks. Local compileFeedback still identifies syntax/runtime errors.";
  }
  installPageRepairRoute(workflow);
}

/** A page repair consumes the Host's target fragments, not the full-deck author's resource bundle. */
export function ensurePageRepairWorkerContract(workflow) {
  const repair = workflow.nodes.find(node => node.id === 'activity_course_page_repair');
  if (!repair || repair.access !== 'read_only' || JSON.stringify(repair.path_scope) !== '[]') throw new Error('Page repair must already have a read-only grant');
  repair.resources = [];
  repair.input_bindings = {
    pageScope:'/loops/slide-deck-repair/feedback/quality/pageRepair',
    verified_context:'/nodes/activity_001/output/context',
    qualitySummary:{path:'/loops/slide-deck-repair/feedback/quality/summary',default:''},
    repairChecklist:{path:'/loops/slide-deck-repair/feedback/quality/repairChecklist',default:[]},
  };
  repair.prompt_template = 'Repair only the Host-supplied frames in pageScope.targets. The target source is already supplied; use other context only if necessary. Return exactly one complete replacement frame per target as result.pages, in the same order. Preserve the teaching content and fix the cited defects. Do not write files or return a whole deck, preamble, other page, shared state or additional content. The Host merges these fragments into the exact reviewed baseline.';
  ensureCourseAuthorSpeech(workflow);
  return workflow;
}

/** Repair workers have no write grant. Only the Host merges their page fragments. */
export function ensurePageRepairTermination(workflow) {
  const outer=workflow.loops.find(loop=>loop.id==='product-repair');
  if(!outer || !outer.until) throw new Error('Missing product-repair termination');
  const exits=['activity_048','activity_course_deck_review'].flatMap(id=>{
    const path=`/nodes/${id}/output/qualityReview/valid`, scope=`/nodes/${id}/output/repairScope`;
    return [{op:'and',args:[{op:'exists',args:[{path}]},{op:'eq',args:[{path},{value:false}]}]},
      ...['code','plan','evidence-unavailable','review-unassessed'].map(value=>({op:'and',args:[{op:'exists',args:[{path:scope}]},{op:'eq',args:[{path:scope},{value}]}]}))];
  });
  outer.until={op:'or',args:[outer.until,...exits]};
  // A previous repair attempt routed a later parent round directly into the
  // interior of both deck loops. Parent failure is terminal now; that route
  // is unreachable and also violates the engine's single-entry invariant.
  const parent=workflow.nodes.find(node=>node.id==='condition_047');
  const oldCases=parent?.cases?.filter(item=>item.label==='case_deck_repair_round') ?? [];
  const oldEdges=workflow.edges.filter(edge=>edge.source==='condition_047' && edge.label==='case_deck_repair_round');
  if(oldCases.length || oldEdges.length) {
    if(oldCases.length!==1 || oldEdges.length!==1 || !['activity_course_page_repair','condition_060'].includes(oldEdges[0].target)) throw new Error('Unexpected parent repair route; refusing to rewrite it');
    if(oldEdges[0].target==='activity_course_page_repair') {
      parent.cases=parent.cases.filter(item=>item!==oldCases[0]);
      workflow.edges=workflow.edges.filter(edge=>edge!==oldEdges[0]);
    }
  }
}

export function installPageRepairRoute(workflow) {
  const node=id=>{const found=workflow.nodes.find(item=>item.id===id);if(!found)throw new Error(`Missing page repair node ${id}`);return found;};
  if(workflow.nodes.some(item=>item.id==='activity_course_page_repair')) throw new Error('Page-scoped repair already installed');
  ensurePageRepairTermination(workflow);
  const original=node('activity_055'), commit=node('activity_018'), compile=node('activity_course_deck_compile');
  const repair={...structuredClone(original),id:'activity_course_page_repair',name:'repair reviewed pages only',access:'read_only',path_scope:[],
    skill_policy:{mode:'strict',implicit:'deny',ambient_allow:[],shadowed_skill_paths:[]},
    input_bindings:{pageScope:'/loops/slide-deck-repair/feedback/quality/pageRepair',verified_context:'/nodes/activity_001/output/context',qualityFeedback:'/loops/slide-deck-repair/feedback/quality'},
    outputs_schema:{type:'object',additionalProperties:false,required:['result'],properties:{result:{type:'object',additionalProperties:false,required:['pages'],properties:{pages:{type:'array',minItems:1,maxItems:40,items:{type:'string',minLength:1,maxLength:40000}}}}}},
    prompt_template:'Repair only the Host-supplied target pages in pageScope.targets. Return the complete replacement frames as result.pages, in the same order as the targets. Do not return or write a whole deck, preamble, other page, shared state or additional files. Other context is read-only. Preserve teaching content and repair the cited defects. Host merges the returned fragments into the exact reviewed baseline.',
    completion_contract:{on_missing:'block',outcome:'artifact'},required_artifacts:[]};
  const pageCommit={...structuredClone(commit),id:'activity_course_page_commit',name:'merge reviewed pages',input_bindings:{taskId:'/inputs/taskId',requestId:'/inputs/commitRequestId',kind:'/nodes/activity_002/output/kind',bindingSha256:'/loops/slide-deck-repair/feedback/review/bindingSha256',reviewReceipt:'/loops/slide-deck-repair/feedback/review',pageRepairs:'/nodes/activity_course_page_repair/output/result/pages',round:'/loops/slide-deck-repair/round',parentRound:'/loops/product-repair/round'}};
  workflow.nodes.push(repair,pageCommit);
  ensurePageRepairWorkerContract(workflow);
  const condition=node('condition_060'); condition.cases ??= [];
  condition.cases.unshift({label:'page_repair',when:{op:'exists',args:[{path:'/loops/slide-deck-repair/feedback/quality/pageRepair/targets'}]}});
  workflow.edges.push({id:'edge_course_page_repair',source:'condition_060',target:repair.id,label:'page_repair'}, {id:'edge_course_page_commit',source:repair.id,target:pageCommit.id}, {id:'edge_course_page_compile',source:pageCommit.id,target:compile.id});
  for(const loop of workflow.loops.filter(item=>['product-repair','slide-deck-repair','slide-compile-repair'].includes(item.id))) loop.node_ids.push(repair.id,pageCommit.id);
  const compileLoop=workflow.loops.find(item=>item.id==='slide-compile-repair');
  if(compileLoop) compileLoop.until={op:'exists',args:[{path:'/nodes/activity_course_deck_compile/output/succeeded'}]};
  const deckLoop=workflow.loops.find(item=>item.id==='slide-deck-repair');
  deckLoop.feedback_bindings.review='/nodes/activity_course_deck_review/output';
  for(const key of ['files','bindingSha256']) {
    const previous=compile.input_bindings[key];
    compile.input_bindings[key]={coalesce:[`/nodes/${pageCommit.id}/output/${key}`,...(typeof previous==='string'?[previous]:previous?.coalesce??[])]};
  }
  return workflow;
}

/** Keep verified computations outside a TeX repair; failed R chunks repair before any deck author runs. */
function addLocalCourseRepairLoops(workflow) {
  const outer = workflow.loops?.find(loop => loop.id === "product-repair");
  if (!outer) throw new Error("Missing original product-repair loop");
  const byId = new Map(workflow.nodes.map(node => [node.id, node]));
  for (const id of ["activity_053", "activity_054", "activity_018", "activity_020", "activity_048", "condition_060"]) {
    if (!byId.has(id)) throw new Error(`Missing original node ${id}`);
  }
  const compileId = "activity_course_deck_compile";
  if (byId.has(compileId) || workflow.loops.some(loop => ["slide-code-repair", "slide-deck-repair"].includes(loop.id))) {
    throw new Error("Course local repair migration has already been applied");
  }
  const compile = structuredClone(byId.get("activity_048"));
  compile.id = compileId;
  compile.name = "compile deck repair";
  compile.input_bindings.files = { coalesce: ["/nodes/activity_018/output/files", "/nodes/activity_020/output/files"] };
  compile.input_bindings.bindingSha256 = { coalesce: ["/nodes/activity_018/output/bindingSha256", "/nodes/activity_020/output/bindingSha256"] };
  compile.input_bindings.round = "/loops/slide-deck-repair/round";
  workflow.nodes.push(compile);
  outer.node_ids.push(compileId);
  for (const id of ["activity_018", "activity_020"]) {
    const edge = workflow.edges.find(edge => edge.source === id && edge.target === "activity_048");
    if (!edge) throw new Error(`Missing original compile route from ${id}`);
    edge.target = compileId;
    byId.get(id).input_bindings.round = "/loops/slide-deck-repair/round";
  }
  workflow.edges.push({id:"edge_course_deck_repaired",source:compileId,target:"activity_048"});
  for (const id of ["activity_053", "activity_054"]) byId.get(id).input_bindings.round = "/loops/slide-code-repair/round";
  byId.get("activity_052").input_bindings.compileFeedback = "/loops/slide-code-repair/feedback";
  for (const id of ["activity_055", "activity_056"]) byId.get(id).input_bindings.compileFeedback = "/loops/slide-deck-repair/feedback";
  const loop = (id, entry, exit, members) => ({id,entry_node:entry,exit_node:exit,node_ids:members,max_rounds:3,
    until:{op:"eq",args:[{path:`/nodes/${exit}/output/succeeded`},{value:true}]},feedback_bindings:{compile:`/nodes/${exit}/output`}});
  workflow.loops.push(
    loop("slide-code-repair","activity_052","activity_054",["activity_052","activity_053","activity_054"]),
    loop("slide-deck-repair","condition_060",compileId,["condition_060","activity_055","activity_056","activity_018","activity_020",compileId]),
  );
}
