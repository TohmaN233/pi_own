import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createCourseQualityReviewer, renderCoursePdf, courseQualityModelIdentity, courseQualityModelFingerprint,courseQualityRepairScope, courseRepairChecklist } = await jiti.import("./course-quality-review.ts");
const courseReviewGuidance = JSON.parse(await readFile(new URL("./course-review-guidance.json", import.meta.url), "utf8"));
const sha = value => createHash("sha256").update(value).digest("hex");
const dimensions = ["metaLeakage", "layout", "undefinedContext", "requiredCoverage", "planCodeSlideConsistency", "contradictions"];

async function fixture(t, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), "course-quality-review-"));
  t.after(async () => {
    assert.ok(resolve(directory).startsWith(join(resolve(tmpdir()), "course-quality-review-")));
    await rm(directory, { recursive: true, force: true });
  });
  const pdf = Buffer.from("%PDF-1.4 fixture"), log = overrides.compileLog ?? "XeLaTeX fixture success", png = Buffer.from("fixture page image");
  const pageTexts = overrides.pageTexts ?? ["Explain exchangeability; compare ranks; count ranks; draw ranks.", "Closing question"];
  const lesson = { lessonPlanId: "lesson", projectId: "project", revision: 2, objectives: ["Explain exchangeability"], prerequisites: [], examples: ["Compare ranks"], exercises: ["Count ranks"], visualRequests: ["Draw the ranks"], materialIds: [], segments: [], notes: [], title: "Ranks" };
  const deck = { deckId: "deck", projectId: "project", lessonPlanId: "lesson", lessonPlanRevision: 2, revision: 3, sourceHash: `sha256:${sha("tex")}`, source: "tex", assetMaterialIds: [] };
  const receipt = { receiptId: "receipt", projectId: "project", deckId: "deck", deckRevision: 3, sourceHash: deck.sourceHash, succeeded: true,
    pageCount: 2, pdfHash: `sha256:${sha(pdf)}`, logHash: `sha256:${sha(log)}`, createdAt: "2026-10-28T00:00:00.000Z" };
  const project = { projectId: "project" };
  let calls = 0, renderCalls = 0, lastPrompt = "";
  const context = { sessionId: "session", agentDir: directory, model: { provider: "configured", id: "selected-vision" }, thinkingLevel: "high" };
  const output = { assessedDimensions: dimensions, computationalContent: false, executionEvidenceSufficient: false, executionAssessment: "No computation required for this conceptual fixture.",
    coverage: ["objectives-1", "examples-1", "exercises-1", "visualRequests-1"].map(requirementId => ({ requirementId, page: 1, excerpt: "Explain exchangeability; compare ranks; count ranks; draw ranks." })),
    findings: [], contexts: [], claims: [], noteAudit: [], layoutAudit: [
      { page: 1, focalElement: "The comparison of ranks", compositionAssessment: "The required ideas form one grouped explanation with a clear first read and supporting content." },
      { page: 2, focalElement: "The unanswered closing question", compositionAssessment: "A single question is given deliberate open space for learner thought; the simple composition is balanced." },
    ] };
  const response = () => ({ content: [{ type: "toolCall", id: "review-submission", name: "submit_course_review", arguments: structuredClone(output) }], stopReason: "toolUse", usage: { input: 25, output: 30 } });
  const dependencies = {
    host: async () => ({ getDeckForCompile: (sessionId, deckId) => { assert.equal(sessionId, "session"); assert.equal(deckId, "deck"); return { project, deck }; },
      getSnapshotForSession: () => ({ project, lessonPlans: [lesson], compileReceipts: [receipt], materials: [] }), getCompiledPdf: () => pdf, getCompileLog: () => log,
      getMaterialBytes: () => { throw new Error("No materials selected"); } }),
    reviewer: async () => ({ model: { ...context.model, api: "fixture", input: ["text", "image"], contextWindow: 100000, maxTokens: 20000 }, complete: async (prompt, pages, signal,attemptContext) => {
      calls++; lastPrompt = prompt; assert.ok(prompt.includes("Draw the ranks")); assert.equal(pages.length, 2); assert.equal(signal.aborted, false);
      return overrides.complete ? overrides.complete(prompt, pages, signal,attemptContext) : response();
    } }),
    render: async (_pdfPath, count, outputDirectory, signal) => {
      renderCalls++; assert.equal(count, 2); signal.throwIfAborted();
      return [1, 2].map(page => ({ page, text: pageTexts[page - 1], imagePath: join(outputDirectory, `page-${page}.png`), data: png.toString("base64"), imageSha256: sha(png) }));
    },
    codeEvidence: async () => ({ status: "unavailable", reason: "Exact fixture execution absent" }),
    ...overrides.dependencies,
  };
  return { directory, context, output, response, deck, lesson, receipt, dependencies, review: createCourseQualityReviewer(dependencies), counts: () => ({ calls, renderCalls }), prompt: () => lastPrompt };
}

test("explicit review freezes all requirements/pages/model and replays the exact persisted result", async t => {
  const f = await fixture(t);
  const request = { deckId: "deck", requestKey: "review-once" };
  const result = await f.review(request, f.context);
  assert.equal(result.valid, true); assert.equal(result.quality, 1);
  const report = JSON.parse(await readFile(result.reportPath, "utf8"));
  assert.deepEqual(report.frozen.requirements.map(item => item.id), ["objectives-1", "examples-1", "exercises-1", "visualRequests-1"]);
  assert.equal(report.pages.length, 2); assert.equal(report.frozen.deck.source, "tex");
  assert.equal(report.frozen.scoringContract.reviewProtocol, "explicit-host-course-review-v9");
  assert.deepEqual(report.frozen.reviewGuidance, { sourcePath: courseReviewGuidance.sourcePath, sha256: courseReviewGuidance.sha256 });
  assert.equal(Object.hasOwn(report.frozen.reviewGuidance, "text"), false);
  assert.ok(f.prompt().includes(courseReviewGuidance.text), "review request must include the complete pinned guide text");
  assert.deepEqual(report.reviewer.layoutAudit.map(item => item.page), [1, 2]);
  assert.equal(report.adoption, "not-authorized"); assert.equal(report.frozen.code.status, "unavailable");
  assert.equal(report.frozen.planSha256, sha(JSON.stringify(f.lesson)));
  assert.equal(Object.hasOwn(report.frozen, "teacherConstraintInventory"), false);
  assert.equal(JSON.parse(await readFile(join(dirname(result.reportPath), "raw-response.json"), "utf8")).usage.output, 30);
  assert.deepEqual(await f.review(request, f.context), result);
  // Empty constraints are identity-compatible with the pre-constraint request shape.
  assert.deepEqual(await f.review({ ...request, teacherConstraints: [] }, f.context), result);
  // A different factory represents another Host instance reading the durable state.
  assert.deepEqual(await createCourseQualityReviewer(f.dependencies)(request, f.context), result);
  assert.deepEqual(f.counts(), { calls: 1, renderCalls: 1 });
});

test("a major text-stack layout finding remains blocking and is tied to concrete visual evidence", async t => {
  let f;
  f = await fixture(t, { complete: async prompt => {
    for (const requirement of ["focal element", "grouping", "alignment", "text/figure relationship", "reading path", "cross-page rhythm", "Even five lines or fewer", "large unused lower area", "layout finding with concrete visual evidence"]) assert.ok(prompt.includes(requirement), `Visual review prompt omitted ${requirement}`);
    assert.ok(prompt.toLowerCase().includes("preserve the required teaching content"));
    return f.response();
  } });
  f.output.layoutAudit = [
    { page: 1, focalElement: "No main element; all five full-width sentences compete equally", compositionAssessment: "Five full-width sentences start at the top with equal emphasis. No group or focal object sets a reading order; most of the lower page is unused without a learner-work purpose." },
    { page: 2, focalElement: "Closing question", compositionAssessment: "The final question is separated from prior explanation and uses the remaining open space for reflection." },
  ];
  f.output.findings.push({ dimension: "layout", code: "TEXT_STACK_WITH_DEAD_SPACE", severity: "major", message: "Repeated full-width, top-aligned sentences have no visual hierarchy and leave a large lower area unused without a learning purpose.", requiredChange: "Group the sentences around a focal example and align the explanation with it.", evidence: [{ kind: "visual", page: 1, observation: "Five equal-weight sentences align at the top; no focal element distinguishes them, while the lower half is blank and has no work prompt." }] });
  const result = await f.review({ deckId: "deck", requestKey: "text-stack-layout" }, f.context);
  const report = JSON.parse(await readFile(result.reportPath, "utf8"));
  assert.equal(result.valid, false);
  assert.equal(report.score.dimensions.layout.score, 2);
  assert.equal(courseRepairChecklist(result.feedback)[0].requiredChange, f.output.findings[0].requiredChange);
  assert.ok(report.score.blockers.some(finding => finding.code === "TEXT_STACK_WITH_DEAD_SPACE"));
  assert.deepEqual(report.reviewer.layoutAudit.map(item => item.page), [1, 2]);
  assert.equal(report.scorerInput.review.findings[0].evidence[0].kind, "review");
});

test("missing per-page layout audits become an unassessed reviewer error, not an author penalty", async t => {
  const f = await fixture(t);
  delete f.output.layoutAudit;
  const result = await f.review({ deckId: "deck", requestKey: "missing-layout-audits" }, f.context);
  const report = JSON.parse(await readFile(result.reportPath, "utf8"));
  assert.equal(result.quality, null); assert.equal(result.valid, false); assert.equal(result.repairScope, "review-unassessed");
  assert.deepEqual(result.feedback, []); assert.deepEqual(f.counts(), { calls: 2, renderCalls: 1 });
  assert.equal(report.assessmentStatus, "unassessed");
  assert.equal(report.reviewer.layoutAudit, undefined);
  assert.equal(report.assessmentAttempts.length, 2);
  assert.ok(report.assessmentAttempts.every(attempt => attempt.errors.some(error => error.includes("layoutAudit"))));
  assert.equal(report.score.dimensions.layout.status, "unassessed");
  assert.equal(report.score.dimensions.layout.score, null);
  assert.deepEqual(report.score.dimensions.layout.issues, []);
});

test("a pure equation and an unanswered question may use intentional whitespace without graphics quotas", async t => {
  let f;
  f = await fixture(t, {
    pageTexts: ["Explain exchangeability; compare ranks; count ranks; draw ranks. Studentized statistic T = Xbar/(S/sqrt(n)).", "Closing question: Why does this studentized statistic have a t reference law?"],
    complete: async prompt => {
      assert.ok(prompt.includes("A well-composed pure formula or open question may use intentional space"));
      assert.ok(prompt.includes("Do not use keyword rules, pixel/fill percentages, a chart or decoration quota"));
      f.output.layoutAudit = [
        { page: 1, focalElement: "Studentized statistic T = Xbar/(S/sqrt(n))", compositionAssessment: "The equation is the first read, with its symbols explained nearby and clear margins around the mathematical object." },
        { page: 2, focalElement: "The unanswered question about the t reference law", compositionAssessment: "One centered open question has broad deliberate space for learner reasoning; it is an intentional pause and does not need a decorative figure." },
      ];
      return f.response();
    },
  });
  const result = await f.review({ deckId: "deck", requestKey: "intentional-layout-space" }, f.context);
  const report = JSON.parse(await readFile(result.reportPath, "utf8"));
  assert.equal(result.valid, true); assert.equal(result.quality, 1);
  assert.equal(report.reviewer.findings.some(finding => finding.dimension === "layout"), false);
  assert.deepEqual(report.reviewer.layoutAudit.map(item => item.page), [1, 2]);
});

test("task-frozen reviewer binds the full effective model and explicit compile identity with actual image data", async t => {
  const f = await fixture(t, {complete:async (_prompt,pages)=>{
    assert.deepEqual(pages.map(page=>Buffer.from(page.data,'base64').toString()),['fixture page image','fixture page image']);
    return f.response();
  }});
  const reviewer=await f.dependencies.reviewer(f.context), model=courseQualityModelIdentity(reviewer.model);
  const context={...f.context,selection:'task-frozen',modelSha256:courseQualityModelFingerprint(model)};
  const request={deckId:'deck',requestKey:'task-frozen',expectedCompile:{receiptId:f.receipt.receiptId,sourceHash:f.deck.sourceHash,pdfSha256:f.receipt.pdfHash.slice(7)}};
  const result=await f.review(request,context);
  assert.equal(result.valid,true);
  const selectedReviewer=f.dependencies.reviewer;
  f.dependencies.reviewer=async context=>{const selected=await selectedReviewer(context);return {...selected,model:{...selected.model,name:'Renamed display',cost:{input:999,output:999}}};};
  assert.deepEqual(await f.review(request,context),result,'display/pricing updates reuse the exact reviewed result without another call');
  assert.equal(courseQualityModelFingerprint({...model,compat:{newRegistrySetting:true}})===context.modelSha256,false);
  assert.equal(courseQualityModelFingerprint({...model,name:'A different display name',cost:{input:999,output:999}}),context.modelSha256);
  assert.notEqual(courseQualityModelFingerprint({...model,baseUrl:'https://different.example/v1'}),context.modelSha256);
  const privateHeaderModel={...model,headers:{Authorization:'private-test-value'}};
  const safeIdentity=courseQualityModelIdentity(privateHeaderModel);
  assert.equal(JSON.stringify(safeIdentity).includes('private-test-value'),false);
  assert.equal(courseQualityModelFingerprint(safeIdentity),courseQualityModelFingerprint(privateHeaderModel));
  assert.notEqual(courseQualityModelFingerprint({...privateHeaderModel,headers:{Authorization:'changed-test-value'}}),courseQualityModelFingerprint(privateHeaderModel));
  await assert.rejects(f.review({...request,requestKey:'drift'},{...context,modelSha256:'0'.repeat(64)}),/model fingerprint changed/);
  await assert.rejects(f.review({...request,requestKey:'wrong-receipt',expectedCompile:{...request.expectedCompile,receiptId:'different'}},context),/successful PDF receipt/);
  await assert.rejects(f.review({...request,requestKey:'wrong-pdf',expectedCompile:{...request.expectedCompile,pdfSha256:'0'.repeat(64)}},context),/selected compile\/source\/PDF identity/);
  assert.deepEqual(f.counts(),{calls:1,renderCalls:1});
});

test("semantic computation defects route by grounded repair target even after error-free execution",async t=>{
  const source={path:'/frozen/generator.Rmd',sha256:sha('wrong null generator')},output={path:'/frozen/results.md',sha256:sha('executed results')};
  for(const scope of ['code','deck']) {
    const f=await fixture(t,{dependencies:{codeEvidence:async()=>({status:'available',executions:[{executionError:false,source,output}]})}});
    f.output.computationalContent=true;f.output.executionEvidenceSufficient=true;
    f.output.findings.push({dimension:'planCodeSlideConsistency',code:'WRONG_NULL_GENERATOR',severity:'major',message:'The generator uses the wrong H0 despite completing successfully.',requiredChange: "Regenerate the sample under the specified null hypothesis and rerun the calculation.", evidence:[{kind:'slide',page:1,excerpt:'compare ranks'}]});
    f.output.repairTargets=[{findingIndex:0,scope,rationale:scope==='code'?'The frozen Rmd implements a wrong null.':'Verified outputs are correct; only the slide describes a wrong null.',...(scope==='code'?{executionReference:source.path}:{})}];
    const result=await f.review({deckId:'deck',requestKey:`semantic-${scope}`,taskId:'exact-task'},f.context);
    assert.equal(result.valid,false);assert.equal(result.repairScope,scope);
    if(scope==='code')assert.deepEqual(result.repairTargets[0].files,[source]);
    const report=JSON.parse(await readFile(result.reportPath,'utf8'));
    assert.equal(report.frozen.code.executions[0].executionError,false);
    assert.equal(report.reviewer.repairTargets[0].scope,scope);
  }
});

test("dependency repair rejects absent classifications, unknown and ambiguous execution references",async t=>{
  const a={path:'/one/generator.Rmd',sha256:sha('one')},b={path:'/two/generator.Rmd',sha256:sha('two')};
  const f=await fixture(t,{dependencies:{codeEvidence:async()=>({status:'available',executions:[{executionError:false,source:a},{executionError:false,source:b}]})}});
  f.output.computationalContent=true;f.output.executionEvidenceSufficient=true;
  f.output.findings.push({dimension:'planCodeSlideConsistency',code:'BAD_GENERATOR',severity:'major',message:'Executed generator is inconsistent.',requiredChange: "Use the generator from the approved example and refresh the output.", evidence:[{kind:'plan',requirementId:'examples-1'}]});
  const request={deckId:'deck',taskId:'exact-task'};
  await assert.rejects(f.review({...request,requestKey:'missing-target'},f.context),/must classify the repair target for computational finding 0/);
  f.output.repairTargets=[{findingIndex:0,scope:'plan',rationale:'Correct the example sentence.',requirementId:'examples-1'},{findingIndex:0,scope:'plan',rationale:'Correct the exercise sentence.',requirementId:'exercises-1'}];
  const repeated=await f.review({...request,requestKey:'repeated-plan-target'},f.context);
  assert.equal(repeated.repairScope,'plan');
  assert.equal(repeated.repairTargets.length,2);
  for(const [name,reference,expected] of [['unknown','report.json',/unknown exact execution reference/],['ambiguous','generator.Rmd chunk null',/filename is ambiguous/],['plan','examples-1',/unknown exact execution reference/]]) {
    f.output.repairTargets=[{findingIndex:0,scope:'code',rationale:'Repair the generator.',executionReference:reference}];
    await assert.rejects(f.review({...request,requestKey:name},f.context),expected);
  }
});

test("missing genuine computation evidence is explicit unmet evidence rather than code regeneration",async t=>{
  const f=await fixture(t);f.output.computationalContent=true;f.output.executionEvidenceSufficient=false;
  const result=await f.review({deckId:'deck',requestKey:'evidence-unavailable',taskId:'exact-task'},f.context);
  assert.equal(result.valid,false);assert.equal(result.repairScope,'evidence-unavailable');assert.deepEqual(result.repairTargets,[]);
});

test("slide defects remain a deck repair when computational evidence is missing",async t=>{
  const f=await fixture(t);f.output.computationalContent=true;f.output.executionEvidenceSufficient=false;
  f.output.findings.push({dimension:'layout',code:'CLIPPED_LINE',severity:'major',message:'The final sentence crosses the page edge.',requiredChange: "Reflow the final sentence inside the lower margin.", evidence:[{kind:'visual',page:1,observation:'The last line is cut off at the bottom edge.'}]});
  f.output.repairTargets=[{findingIndex:0,scope:'plan',rationale:'A frozen sentence is too strong.',requirementId:'examples-1'}];
  const result=await f.review({deckId:'deck',requestKey:'deck-despite-missing-evidence',taskId:'exact-task'},f.context);
  assert.equal(result.valid,false);assert.equal(result.repairScope,'deck');
  assert.equal(courseQualityRepairScope({repairTargets:[],findings:[{dimension:'contradictions',severity:'major'}],usableCode:false,executionError:false,consistencyUnassessed:true}),'evidence-unavailable');
  assert.equal(courseQualityRepairScope({repairTargets:[{findingIndex:0,scope:'plan'}],findings:[{dimension:'contradictions',severity:'major'}],usableCode:false,executionError:false,consistencyUnassessed:false}),'plan');
  assert.equal(courseQualityRepairScope({repairTargets:[{findingIndex:0,scope:'code'}],findings:[{dimension:'layout',severity:'major'}],usableCode:true,executionError:false,consistencyUnassessed:false}),'code');
test('review checklist keeps the cited page and required change for the author',()=>{const checklist=courseRepairChecklist([{code:'KERNEL_NOT_DEFINED',dimension:'undefinedContext',message:'Define kernel before the example.',evidence:[{kind:'slide',page:6,excerpt:'Kernel theta'}]},{code:'EXTRA',message:'later'}]);assert.equal(checklist.length,2);assert.equal(checklist[0].page,6);assert.equal(checklist[0].excerpt,'Kernel theta');assert.match(checklist[0].requiredChange,/Define kernel/u);assert.equal(courseRepairChecklist([{message:'problem only',requiredChange:'Write the replacement sentence.',evidence:[{page:2,excerpt:'old'}]}])[0].requiredChange,'Write the replacement sentence.');});
});

test('bad reviewer coverage/context quotations receive one same-model assessment repair with the same rendered PDF',async t=>{
  let firstPages;
  const f=await fixture(t,{complete:async(prompt,pages,_signal,attempt)=>{
    assert.equal(attempt.attempt,f.counts().calls-1);assert.equal(JSON.parse(await readFile(attempt.requestPath,'utf8')).prompt,prompt);
    if(attempt.attempt===0){firstPages=pages;return f.response();}
    assert.strictEqual(pages,firstPages);assert.ok(prompt.includes('coverage[0]'));assert.ok(prompt.includes('contexts[0].usage'));
    f.output.coverage[0].excerpt='Explain exchangeability';f.output.contexts[0].usage.excerpt='compare ranks';f.output.contexts[0].definition.excerpt='Explain exchangeability';return f.response();
  }});
  f.output.coverage[0].excerpt='Fabricated coverage quotation';f.output.contexts=[{term:'exchangeability',usage:{page:1,excerpt:'Fabricated usage quotation'},definition:{page:1,excerpt:'Fabricated definition quotation'}}];
  const result=await f.review({deckId:'deck',requestKey:'repair-assessment'},f.context);
  assert.equal(result.valid,true);assert.equal(result.quality,1);assert.deepEqual(f.counts(),{calls:2,renderCalls:1});
  const report=JSON.parse(await readFile(result.reportPath,'utf8'));assert.equal(report.usedRawResponse,'raw-response-repair-1.json');assert.equal(report.assessmentAttempts.length,2);assert.ok(report.assessmentAttempts[0].errors.length>=3);assert.deepEqual(report.assessmentAttempts[1].errors,[]);
  assert.equal(JSON.parse(await readFile(join(dirname(result.reportPath),'raw-response.json'),'utf8')).content[0].arguments.coverage[0].excerpt,'Fabricated coverage quotation');
  assert.equal(report.score.evidenceIssues.length,0);assert.equal(Object.values(report.score.dimensions).flatMap(d=>d.issues).some(issue=>issue.code==='REVIEW_COVERAGE_UNGROUNDED'),false);
});

test('exhausted reviewer citation repair stays wholly unassessed and never produces author defect feedback',async t=>{
  const f=await fixture(t);f.output.coverage[0].excerpt='Fabricated quotation';
  const result=await f.review({deckId:'deck',requestKey:'unassessed-citations'},f.context);
  assert.equal(result.quality,null);assert.equal(result.valid,false);assert.equal(result.repairScope,'review-unassessed');assert.equal(result.diagnosticCode,'QUALITY_ASSESSMENT_INVALID');assert.deepEqual(result.feedback,[]);assert.deepEqual(f.counts(),{calls:2,renderCalls:1});
  const report=JSON.parse(await readFile(result.reportPath,'utf8'));assert.ok(Object.values(report.score.dimensions).every(d=>d.status==='unassessed'&&d.score===null&&d.issues.length===0));assert.equal(report.assessmentStatus,'unassessed');
});

test('automatic genuine scorer issues are included once in targeted author feedback',async t=>{
  const f=await fixture(t);f.output.coverage=f.output.coverage.filter(item=>item.requirementId!=='visualRequests-1');
  const result=await f.review({deckId:'deck',requestKey:'scorer-feedback'},f.context),report=JSON.parse(await readFile(result.reportPath,'utf8'));
  const issues=Object.values(report.score.dimensions).flatMap(d=>d.issues);assert.ok(issues.length>0);
  for(const issue of issues)assert.ok(result.feedback.some(finding=>finding.code===issue.code&&finding.message===issue.message));
  assert.equal(new Set(result.feedback.map(f=>JSON.stringify(f))).size,result.feedback.length);
});

test('cancellation during assessment correction preserves both raw attempts without scoring',async t=>{
  const controller=new AbortController();
  const f=await fixture(t,{complete:async(_prompt,_pages,_signal,attempt)=>{if(attempt.attempt===1)controller.abort(new Error('Cancel assessment repair'));return f.response();}});
  f.output.coverage[0].excerpt='Fabricated quotation';const request={deckId:'deck',requestKey:'cancel-assessment'};
  await assert.rejects(f.review(request,{...f.context,signal:controller.signal}),/Cancel assessment repair/);assert.deepEqual(f.counts(),{calls:2,renderCalls:1});
  const directory=join(f.directory,'course-quality',sha(JSON.stringify({sessionId:f.context.sessionId,requestKey:request.requestKey})));
  assert.ok(JSON.parse(await readFile(join(directory,'raw-response.json'),'utf8')));assert.ok(JSON.parse(await readFile(join(directory,'raw-response-repair-1.json'),'utf8')));assert.equal(JSON.parse(await readFile(join(directory,'state.json'),'utf8')).status,'failed');
});

test("minor plan and code caveats retain their score and feedback without escalating a passed PDF",async t=>{
  for(const scope of ['plan','code']) {
    const source={path:'/frozen/valid.Rmd',sha256:sha('valid execution')};
    const f=await fixture(t,{dependencies:{codeEvidence:async()=>({status:'available',executions:[{executionError:false,source}]})}});
    f.output.computationalContent=true;f.output.executionEvidenceSufficient=true;
    f.output.findings.push({dimension:'contradictions',code:'MINOR_QUALIFICATION',severity:'minor',message:'A nonblocking mathematical qualification would improve precision.',evidence:[{kind:'plan',requirementId:'examples-1'}]});
    f.output.repairTargets=[{findingIndex:0,scope,rationale:'Optional qualification retained for teacher consideration.',...(scope==='plan'?{requirementId:'examples-1'}:{executionReference:source.path})}];
    const result=await f.review({deckId:'deck',requestKey:`minor-${scope}`,taskId:'exact-task'},f.context);
    assert.equal(result.valid,true);assert.equal(result.quality,0.958333);assert.equal(result.repairScope,'deck');
    assert.equal(result.repairTargets[0].scope,scope);assert.equal(result.feedback[0].code,'MINOR_QUALIFICATION');
    f.output.findings.push({dimension:'requiredCoverage',code:'MAJOR_DECK_OMISSION',severity:'major',message:'A required illustration is missing from the deck.',requiredChange: "Insert the requested illustration next to its explanation.", evidence:[{kind:'plan',requirementId:'visualRequests-1'}]});
    const repair=await f.review({deckId:'deck',requestKey:`major-deck-minor-${scope}`,taskId:'exact-task'},f.context);
    assert.equal(repair.valid,false);assert.equal(repair.repairScope,'deck');assert.equal(repair.repairTargets[0].scope,scope);
  }
});

async function replaySavedReview(t,reportPath) {
  const originalPath=resolve(reportPath),original=JSON.parse(await readFile(originalPath,'utf8'));
  const raw=JSON.parse(await readFile(join(dirname(originalPath),'raw-response.json'),'utf8'));
  assert.deepEqual(raw.content.find(item=>item.type==='toolCall'&&item.name==='submit_course_review').arguments,original.reviewer);
  const frozen=original.frozen,root=await mkdtemp(join(tmpdir(),'course-real-response-replay-'));
  t.after(async()=>{assert.ok(resolve(root).startsWith(join(resolve(tmpdir()),'course-real-response-replay-')));await rm(root,{recursive:true,force:true});});
  const materialBytes=new Map(await Promise.all(frozen.materials.map(async material=>[material.materialId,await readFile(material.metadata.sourcePath)])));
  const pdf=await readFile(join(dirname(originalPath),'artifact.pdf')),log=await readFile(join(dirname(originalPath),'compile.log'),'utf8');
  const pages=await Promise.all(original.pages.map(async page=>({...page,data:(await readFile(page.imagePath)).toString('base64')})));
  let replays=0;
  const replay=createCourseQualityReviewer({host:async()=>({getDeckForCompile:()=>({project:frozen.project,deck:frozen.deck}),
    getSnapshotForSession:()=>({project:frozen.project,lessonPlans:[frozen.lesson],compileReceipts:[frozen.receipt],materials:frozen.materials}),
    getCompiledPdf:()=>pdf,getCompileLog:()=>log,getMaterialBytes:(_session,id)=>materialBytes.get(id)}),
    reviewer:async()=>({model:frozen.model,complete:async()=>{replays++;return raw;}}),render:async()=>pages,codeEvidence:async()=>frozen.code});
  const result=await replay({...frozen.request,requestKey:'offline-saved-v7-baseline-replay'},{sessionId:frozen.sessionId,agentDir:root,model:{provider:frozen.model.provider,id:frozen.model.id},thinkingLevel:frozen.thinkingLevel});
  assert.ok(replays>=1&&replays<=2,'the only completion seam replays saved bytes; no SDK or network dependency exists');
  const replayed=JSON.parse(await readFile(result.reportPath,'utf8'));
  assert.deepEqual(replayed.reviewer,original.reviewer);
  // Replaying creates its own audit identity; every scoring field and evidence
  // location must otherwise remain exactly equal to the original observation.
  if(replayed.assessmentStatus==='assessed')assert.deepEqual(JSON.parse(JSON.stringify(replayed.score.dimensions).replaceAll(result.reportId,original.result.reportId)),original.score.dimensions);
  return {original,replayed,result};
}

test("saved real v7 response without page audits is not accepted as a v8 layout assessment",{skip:!process.env.PI_TEST_COURSE_QUALITY_REPLAY_REPORT},async t=>{
  const {original,replayed,result}=await replaySavedReview(t,process.env.PI_TEST_COURSE_QUALITY_REPLAY_REPORT);
  assert.equal(original.frozen.scoringContract.reviewProtocol,'explicit-host-course-review-v7');assert.equal(original.reviewer.layoutAudit,undefined);assert.equal(original.result.quality,0.375);
  assert.equal(replayed.frozen.scoringContract.reviewProtocol,'explicit-host-course-review-v9');assert.equal(replayed.reviewer.layoutAudit,undefined);
  assert.equal(result.quality,null);assert.equal(result.valid,false);assert.equal(result.repairScope,'review-unassessed');assert.deepEqual(result.feedback,[]);assert.equal(replayed.assessmentStatus,'unassessed');
  assert.ok(replayed.assessmentAttempts.every(attempt=>attempt.errors.some(error=>error.includes('layoutAudit'))));
  assert.equal(replayed.reviewer.findings.some(finding=>finding.code==='UNQUALIFIED_UNIFORM_RANK_WITH_TIES'&&finding.severity==='minor'),true);
  assert.equal(replayed.result.repairTargets.length,0,'The old response remains calibration data and receives no author repair routing');
});

test("saved real pilot proves deck routing while invalid reviewer quotations stay unassessed without author penalties",{skip:!process.env.PI_TEST_COURSE_QUALITY_PILOT_REPORT},async t=>{
  const {original,replayed,result}=await replaySavedReview(t,process.env.PI_TEST_COURSE_QUALITY_PILOT_REPORT);
  assert.equal(result.quality,null);assert.equal(result.valid,false);assert.equal(result.repairScope,'review-unassessed');assert.deepEqual(result.feedback,[]);
  assert.equal(courseQualityRepairScope({repairTargets:original.reviewer.repairTargets,findings:original.reviewer.findings,usableCode:true,executionError:false,consistencyUnassessed:true}),'deck');
  assert.equal(original.result.repairScope,'evidence-unavailable');assert.equal(replayed.assessmentStatus,'unassessed');
  assert.equal(replayed.frozen.code.status,'available');assert.ok(replayed.frozen.code.executions.every(execution=>!execution.executionError));
  assert.ok(replayed.reviewer.findings.some(finding=>finding.code==='EMPIRICAL_NULL_HISTOGRAM_REPLACED'));
  assert.ok(replayed.reviewer.findings.some(finding=>finding.code==='SE_AXIS_EXTRA_SCALE_FACTOR'));
});

test("usable execution and actionable deck findings remain repairable while the original unassessed score stays unknown",async t=>{
  const f=await fixture(t,{dependencies:{codeEvidence:async()=>({status:'available',executions:[{executionError:false,source:{path:'/frozen/correct.Rmd',sha256:sha('correct generator')}}]})}});
  f.output.computationalContent=true;f.output.executionEvidenceSufficient=false;
  f.output.findings.push({dimension:'requiredCoverage',code:'INVENTED_HISTOGRAM',severity:'major',message:'The deck replaced the verified empirical histogram with invented bars.',requiredChange: "Replace the invented bars with the histogram from the verified run.", evidence:[{kind:'slide',page:1,excerpt:'compare ranks'}]});
  f.output.repairTargets=[{findingIndex:0,scope:'deck',rationale:'Verified execution is usable; restore the actual empirical histogram in the deck.'}];
  const result=await f.review({deckId:'deck',requestKey:'repair-known-deck-not-missing-execution',taskId:'exact-task'},f.context);
  assert.equal(result.quality,null);assert.equal(result.valid,false);assert.equal(result.repairScope,'deck');
});

test("explicit teacher constraints preserve negation when focus excerpts contain positive substrings", async t => {
  const feedback = "Do not put the private seed in the lesson slide.";
  const focusExcerpt = "put the private seed in the lesson slide";
  const sourceId = "correction/private-seed-constraint";
  const f = await fixture(t, { complete: async prompt => {
    assert.ok(prompt.includes(feedback));
    assert.ok(prompt.includes(focusExcerpt));
    assert.ok(prompt.includes(sourceId));
    assert.ok(prompt.includes("explicit teacher constraints"));
    assert.ok(prompt.includes("trusted teacher feedback supplied by the Host"));
    assert.ok(prompt.includes("inspect the frozen deck source"));
    assert.ok(prompt.includes("Do not infer the opposite of a negated request from a positive substring"));
    return f.response();
  } });
  f.output.noteAudit.push({ noteId: "teacher-constraint-1", classification: "constraint", outcome: "satisfied",
    rationale: "The private seed call is absent from the learner-facing pages.", references: [] });
  const request = { deckId: "deck", requestKey: "teacher-constraint-prompt", teacherConstraints: [{ signalId: sourceId, feedback, focusExcerpt }] };
  const result = await f.review(request, f.context);
  const report = JSON.parse(await readFile(result.reportPath, "utf8"));
  assert.equal(result.valid, true);
  assert.equal(report.frozen.scoringContract.reviewProtocol, "explicit-host-course-review-v9");
  assert.equal(report.frozen.teacherConstraintInventory[0].signalId, sourceId);
  assert.deepEqual(report.frozen.request.teacherConstraints, [{ signalId: sourceId, feedback, focusExcerpt }]);
  assert.deepEqual(report.frozen.teacherConstraintInventory[0], { id: "teacher-constraint-1", signalId: sourceId, feedback, focusExcerpt });
  assert.equal(report.frozen.request.teacherConstraints[0].feedback, feedback);
  assert.equal(report.reviewer.noteAudit[0].noteId, "teacher-constraint-1");
  assert.equal(report.scorerInput.plan.requirements.some(item => item.id === "teacher-constraint-1" || item.description === feedback), false);
  assert.ok(report.scorerInput.plan.statements.some(item => item.id === "teacher-constraint-1"));
  assert.notEqual(report.frozen.planSha256, sha(JSON.stringify(f.lesson)));
  await assert.rejects(f.review({ ...request, teacherConstraints: [{ signalId: sourceId, feedback: `${feedback} Changed.`, focusExcerpt }] }, f.context), /conflicts with changed frozen evidence/u);
});

test("violated teacher constraints create blocking scored findings with exact signal provenance", async t => {
  const sourceId = "correction/seed-policy/7f4d";
  const f = await fixture(t);
  f.output.noteAudit.push({ noteId: "teacher-constraint-1", classification: "constraint", outcome: "violated",
    rationale: "The prohibited private set.seed call is present in the rendered learner material.", references: [{ page: 1, excerpt: "draw ranks" }] });
  const result = await f.review({ deckId: "deck", requestKey: "teacher-constraint-violation",
    teacherConstraints: [{ signalId: sourceId, feedback: "Private set.seed calls must not appear." }] }, f.context);
  const report = JSON.parse(await readFile(result.reportPath, "utf8"));
  const finding = report.scorerInput.review.findings.find(item => item.code === "TEACHER_CONSTRAINT_VIOLATED");
  assert.equal(result.valid, false);
  assert.equal(report.frozen.teacherConstraintInventory[0].signalId, sourceId);
  assert.ok(finding.message.includes(sourceId));
  assert.equal(finding.evidence.some(item => item.kind === "plan" && item.itemId === "teacher-constraint-1"), true);
  assert.ok(report.score.blockers.some(item => item.code === "TEACHER_CONSTRAINT_VIOLATED" && item.evidence.some(location => location.itemId === "teacher-constraint-1")));
});

test("omitted teacher constraints fail explicitly and unassessed constraints do not reject the Host", async t => {
  const omitted = await fixture(t);
  const request = { deckId: "deck", requestKey: "teacher-constraint-omitted",
    teacherConstraints: [{ signalId: "correction/omitted", feedback: "Keep private set.seed calls off the learner slides." }] };
  await assert.rejects(omitted.review(request, omitted.context), /audit every frozen teacher constraint exactly once; missing teacher-constraint-1 for source signal correction\/omitted/u);
  const failedState = JSON.parse(await readFile(join(omitted.directory, "course-quality", sha(JSON.stringify({ sessionId: omitted.context.sessionId, requestKey: request.requestKey })), "state.json"), "utf8"));
  assert.equal(failedState.status, "failed");

  const unassessed = await fixture(t);
  unassessed.output.noteAudit.push({ noteId: "teacher-constraint-1", classification: "constraint", outcome: "unassessed",
    rationale: "The reviewer cannot determine whether the source-level prohibition was respected.", references: [] });
  const unassessedRequest = { deckId: "deck", requestKey: "teacher-constraint-unassessed",
    teacherConstraints: [{ signalId: "correction/unassessed", feedback: "Do not show private set.seed calls." }] };
  const originalResponse = unassessed.response();
  const unassessedResult = await unassessed.review(unassessedRequest, unassessed.context);
  const directory = join(unassessed.directory, "course-quality", sha(JSON.stringify({ sessionId: unassessed.context.sessionId, requestKey: unassessedRequest.requestKey })));
  assert.deepEqual(JSON.parse(await readFile(join(directory, "raw-response.json"), "utf8")), originalResponse);
  const unassessedState = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
  const unassessedReport = JSON.parse(await readFile(unassessedResult.reportPath, "utf8"));
  assert.equal(unassessedState.status, "scored");
  assert.equal(unassessedResult.valid, true);
  assert.equal(unassessedReport.scorerInput.review.findings.some(item => item.code === "TEACHER_CONSTRAINT_VIOLATED"), false);
  assert.ok(unassessedReport.scorerInput.plan.statements.some(item => item.id === "teacher-constraint-1"));
});

test("teacher constraint input validates unique IDs, nonempty feedback, and the correction signal bound", async t => {
  const f = await fixture(t);
  const base = { deckId: "deck", requestKey: "teacher-constraint-validation" };
  await assert.rejects(f.review({ ...base, teacherConstraints: Array.from({ length: 9 }, (_, index) => ({ signalId: `signal-${index}`, feedback: "Keep this private." })) }, f.context), /at most eight/u);
  await assert.rejects(f.review({ ...base, teacherConstraints: [{ signalId: "same", feedback: "One." }, { signalId: "same", feedback: "Two." }] }, f.context), /Duplicate teacher constraint signalId/u);
  await assert.rejects(f.review({ ...base, teacherConstraints: [{ signalId: "  ", feedback: "Keep this private." }] }, f.context), /Invalid teacher constraint signalId/u);
  await assert.rejects(f.review({ ...base, teacherConstraints: [{ signalId: "blank", feedback: "   " }] }, f.context), /Invalid teacher constraint feedback/u);
  await assert.rejects(f.review({ ...base, teacherConstraints: [{ signalId: "too-long", feedback: "x".repeat(1001) }] }, f.context), /Invalid teacher constraint feedback/u);
  await assert.rejects(f.review({ ...base, teacherConstraints: [{ signalId: "empty-focus", feedback: "Do not show seeds.", focusExcerpt: "" }] }, f.context), /Invalid teacher constraint focusExcerpt/u);
  await assert.rejects(f.review({ ...base, teacherConstraints: [{ signalId: "unknown-focus", feedback: "Do not show seeds.", focusExcerpt: "hide seeds" }] }, f.context), /Invalid teacher constraint focusExcerpt/u);
  await assert.rejects(f.review({ ...base, teacherConstraints: [{ signalId: "long-focus", feedback: "x".repeat(1000), focusExcerpt: "x".repeat(1001) }] }, f.context), /Invalid teacher constraint focusExcerpt/u);
  assert.deepEqual(f.counts(), { calls: 0, renderCalls: 0 });

  f.output.noteAudit.push({ noteId: "teacher-constraint-1", classification: "constraint", outcome: "satisfied",
    rationale: "The exact teacher constraint is respected.", references: [] });
  const maximumFeedback = "x".repeat(1000);
  const result = await f.review({ ...base, teacherConstraints: [{ signalId: "maximum-feedback", feedback: maximumFeedback, focusExcerpt: maximumFeedback }] }, f.context);
  const report = JSON.parse(await readFile(result.reportPath, "utf8"));
  assert.equal(report.frozen.teacherConstraintInventory[0].feedback.length, 1000);
  assert.equal(report.frozen.teacherConstraintInventory[0].focusExcerpt.length, 1000);
  assert.equal(result.valid, true);
});

test("same-key concurrent review joins one independent call; changed identity conflicts", async t => {
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { complete: async () => { await barrier; return f.response(); } });
  const request = { deckId: "deck", requestKey: "concurrent" };
  const first = f.review(request, f.context), second = f.review(request, f.context);
  release();
  assert.deepEqual(await first, await second); assert.equal(f.counts().calls, 1);
  f.lesson.objectives.push("A changed objective");
  await assert.rejects(f.review(request, f.context), /conflicts with changed frozen evidence/u);
  assert.equal(f.counts().calls, 1);
});

test("review preserves prior-knowledge references and planned question context through the scoring interface", async t => {
  const f = await fixture(t);
  f.lesson.prerequisites.push("Learners already know ranks.");
  f.lesson.segments.push({ title: "Retrieval", learnerAction: "Count ranks", checkForUnderstanding: "Explain exchangeability" });
  for (const field of ["learnerAction", "checkForUnderstanding"]) f.output.coverage.push({ requirementId: `segment-1-${field}`, page: 1, excerpt: "Explain exchangeability; compare ranks; count ranks" });
  f.output.contexts.push({ term: "ranks", usage: { page: 1, excerpt: "compare ranks" }, prerequisiteId: "prerequisite-1" });
  const result = await f.review({ deckId: "deck", requestKey: "prior-knowledge" }, f.context);
  assert.equal(result.valid, true);
  const report = JSON.parse(await readFile(result.reportPath, "utf8"));
  assert.deepEqual(report.scorerInput.plan.prerequisites, report.frozen.prerequisites);
  assert.deepEqual(report.scorerInput.plan.diagnosticActivities.map(item => item.id), ["diagnostic-1-learnerAction", "diagnostic-1-checkForUnderstanding"]);
  assert.ok(report.score.dimensions.undefinedContext.evidence.some(item => item.itemId === "prerequisite-1"));
  f.output.contexts[0].prerequisiteId = "invented-prerequisite";
  await assert.rejects(f.review({ deckId: "deck", requestKey: "unknown-prior-knowledge" }, f.context), /unknown frozen lesson context/u);
});

test("successful compiler noise is retained by hash on disk and never sent to the reviewer", async t => {
  const compileLog = "TeX-PACKAGE-LOADING-NOISE\n".repeat(25_000);
  const f = await fixture(t, { compileLog, complete: async prompt => {
    assert.equal(prompt.includes("TeX-PACKAGE-LOADING-NOISE"), false);
    assert.ok(prompt.includes(sha(compileLog)));
    return f.response();
  } });
  const result = await f.review({ deckId: "deck", requestKey: "large-successful-log" }, f.context);
  const report = JSON.parse(await readFile(result.reportPath, "utf8"));
  assert.deepEqual(report.frozen.compileLog, { auditFile: "compile.log", sha256: sha(compileLog), bytes: Buffer.byteLength(compileLog) });
  assert.equal(await readFile(join(dirname(result.reportPath), "compile.log"), "utf8"), compileLog);
  assert.equal(result.valid, true);
  assert.equal(f.counts().calls, 1);
});

test("malformed reviewer output preserves raw response and fails durably without hidden retries", async t => {
  const raw = { content: [{ type: "text", text: "{bad json" }], stopReason: "stop", usage: { output: 4 } };
  const f = await fixture(t, { complete: async () => raw });
  const request = { deckId: "deck", requestKey: "malformed" };
  let failure;
  try { await f.review(request, f.context); } catch (error) { failure = error; }
  assert.match(failure.message, /Course quality review failed/u);
  const directory = failure.message.split("; evidence: ").at(-1);
  assert.deepEqual(JSON.parse(await readFile(join(directory, "raw-response.json"), "utf8")), raw);
  assert.equal(JSON.parse(await readFile(join(directory, "state.json"), "utf8")).status, "failed");
  await assert.rejects(f.review(request, f.context), /failed; request was not repeated/u);
  assert.equal(f.counts().calls, 1);
});

test("computational consistency remains unassessed without actual execution, even when reviewer claims full assessment", async t => {
  const f = await fixture(t);
  f.output.computationalContent = true;
  f.output.executionEvidenceSufficient = true;
  // Findings must not accidentally cause the scorer to re-assess the missing dimension.
  f.output.findings.push({ dimension: "planCodeSlideConsistency", code: "CODE_MISSING", severity: "major", message: "Execution is missing", requiredChange: "Execute the approved example and attach its exact result.", evidence: [{ kind: "plan", requirementId: "examples-1" }] });
  const result = await f.review({ deckId: "deck", requestKey: "no-code" }, f.context);
  assert.equal(result.quality, null); assert.equal(result.valid, false);
  const report = JSON.parse(await readFile(result.reportPath, "utf8"));
  assert.equal(report.score.dimensions.planCodeSlideConsistency.status, "unassessed");
  assert.equal(report.reviewer.findings.length, 1);
  assert.match(result.summary, /No exact taskId supplied/u);
  assert.doesNotMatch(result.summary, /did not assess this visual or semantic dimension/u);
});

test("a deck that did not take the Rmd route is not blocked by absent Rmd output", async t => {
  const reason = "This task did not take an Rmd execution route; absence of Rmd output is expected and is not missing computational evidence.";
  const f = await fixture(t, { dependencies: { codeEvidence: async () => ({ status: "not-applicable", taskId: "exact-task", reason }) } });
  f.output.assessedDimensions = f.output.assessedDimensions.filter(item => item !== "planCodeSlideConsistency");
  f.output.computationalContent = true;
  f.output.executionEvidenceSufficient = false;
  f.output.executionAssessment = "No Rmd output was supplied.";
  f.output.findings.push({ dimension: "planCodeSlideConsistency", code: "CODE_MISSING", severity: "major", message: "Execution is missing", requiredChange: "Supply the execution result for the requested example.", evidence: [{ kind: "plan", requirementId: "examples-1" }] });
  const result = await f.review({ deckId: "deck", requestKey: "no-rmd-route", taskId: "exact-task" }, f.context);
  assert.equal(result.valid, true);
  assert.equal(result.quality, 1);
  assert.notEqual(result.repairScope, "evidence-unavailable");
  assert.doesNotMatch(result.summary, /unassessed/u);
  assert.doesNotMatch(result.summary, /did not assess/u);
  assert.doesNotMatch(result.summary, /CODE_MISSING/u);
  const report = JSON.parse(await readFile(result.reportPath, "utf8"));
  assert.equal(report.score.dimensions.planCodeSlideConsistency.status, "assessed");
  assert.equal(report.frozen.code.status, "not-applicable");
  assert.match(f.prompt(), /did not take an Rmd execution route/u);
});

test("a no-Rmd deck still records a visible slide contradiction", async t => {
  const f = await fixture(t, { dependencies: { codeEvidence: async () => ({ status: "not-applicable", reason: "This task did not take an Rmd execution route; absence of Rmd output is expected and is not missing computational evidence." }) } });
  f.output.computationalContent = true;
  f.output.executionEvidenceSufficient = true;
  f.output.findings.push({ dimension: "planCodeSlideConsistency", code: "SLIDE_COUNT_MISSTATED", severity: "major", message: "The slide states the wrong retained count.", requiredChange: "Replace the displayed count with the count in the verified output.", evidence: [{ kind: "slide", page: 1, excerpt: "compare ranks" }] });
  f.output.repairTargets = [{ findingIndex: 0, scope: "deck", rationale: "Correct the visible count on the slide." }];
  const result = await f.review({ deckId: "deck", requestKey: "visible-mismatch", taskId: "exact-task" }, f.context);
  assert.equal(result.valid, false);
  assert.match(result.summary, /SLIDE_COUNT_MISSTATED/u);
  assert.doesNotMatch(result.summary, /did not assess/u);
  const report = JSON.parse(await readFile(result.reportPath, "utf8"));
  assert.equal(report.score.dimensions.planCodeSlideConsistency.status, "assessed");
});

test("error-containing historical Rmd execution never establishes consistency", async t => {
  const f = await fixture(t, { dependencies: { codeEvidence: async () => ({ status: "available", taskId: "exact-task", executions: [{ executionError: true, source: { path: "source.Rmd", sha256: sha("source") } }] }) } });
  f.output.computationalContent = true; f.output.executionEvidenceSufficient = true;
  const result = await f.review({ deckId: "deck", requestKey: "bad-execution", taskId: "exact-task" }, f.context);
  assert.equal(result.quality, null); assert.match(result.summary, /No error-free verified execution provenance/u);
});

test("verified exact earlier execution can ground consistency for current teacher-edited text", async t => {
  const f = await fixture(t, { dependencies: { codeEvidence: async () => ({ status: "available", taskId: "exact-task", runId: "run", executions: [{ executionError: false, source: { path: "source.Rmd", sha256: sha("source") }, output: { path: "output.md", sha256: sha("output") } }] }) } });
  f.output.computationalContent = true; f.output.executionEvidenceSufficient = true;
  f.output.claims.push({ statement: "Ranks agree with execution", page: 1, excerpt: "compare ranks", executionReference: sha("output") });
  const result = await f.review({ deckId: "deck", requestKey: "grounded-code", taskId: "exact-task" }, f.context);
  assert.equal(result.valid, true); assert.equal(result.quality, 1);
});

test("a grounded composite citation resolves to frozen files without rewriting reviewer statements", async t => {
  const source = { path: join("calculation", "source.Rmd"), sha256: sha("source") }, output = { path: join("calculation", "output.md"), sha256: sha("output") };
  const f = await fixture(t, { dependencies: { codeEvidence: async () => ({ status: "available", executions: [{ executionError: false, source, output }] }) } });
  f.output.computationalContent = true; f.output.executionEvidenceSufficient = true;
  const claim = { statement: "Ranks agree with execution", page: 1, excerpt: "compare ranks", executionReference: "source.Rmd, observed-ranks chunk; output.md prints the ranks." };
  f.output.claims.push(claim);
  const result = await f.review({ deckId: "deck", requestKey: "composite-reference", taskId: "exact-task" }, f.context);
  const report = JSON.parse(await readFile(result.reportPath, "utf8"));
  assert.deepEqual(report.reviewer.claims, [claim]);
  assert.deepEqual(report.executionReferenceResolutions, [{ reference: claim.executionReference, files: [source, output] }]);
  assert.equal(f.counts().calls, 1);
});

test("review prompt exposes hash-bound original-path aliases and keeps the full execution audit", async t => {
  const source = { path: "/frozen/prior-run/source.Rmd", originalPath: "/historical/precise-layout-repair.Rmd", sha256: sha("source bytes"), bytes: 42, text: "source fixture" };
  const compiledAlias = "/historical/compiled-223f30df-8fdf-4213-abd9-bf674b37b467-activity_054-0.md";
  const output = { path: "/frozen/prior-run/output.md", originalPath: compiledAlias, sha256: sha("output bytes"), bytes: 24, text: "output fixture" };
  const log = { path: "/frozen/prior-run/compile.log", originalPath: "/historical/compiled-run.log", sha256: sha("log bytes"), bytes: 12, text: `log fixture: ${compiledAlias}` };
  const preflight = { path: "/frozen/prior-run/preflight.log", originalPath: "/historical/compiled-run.preflight.log", sha256: sha("preflight bytes"), bytes: 17, text: "preflight fixture: precise-layout-repair.Rmd" };
  const receiptAlias = "/receipt-private/figure.Rmd";
  let f, capturedPrompt;
  f = await fixture(t, {
    dependencies: { codeEvidence: async () => ({ status: "available", taskId: "exact-task", executions: [{ executionError: false, nodeId: "activity_054", origin: "priorRun", source, output, log, preflight,
      receipt: { source: { ...source }, generatedAssets: [{ provenance: { sourcePath: receiptAlias } }] } }] }) },
    complete: async prompt => {
      capturedPrompt = prompt;
      for (const value of [source.path, source.sha256, source.text, output.path, output.sha256, output.text, log.path, log.sha256, preflight.path, preflight.sha256]) assert.ok(prompt.includes(value), `Reviewer prompt omitted official execution evidence ${value}`);
      for (const alias of [source.originalPath, output.originalPath, "precise-layout-repair.Rmd", "compiled-223f30df-8fdf-4213-abd9-bf674b37b467-activity_054-0.md"]) assert.ok(prompt.includes(alias), `Reviewer prompt omitted supported originalPath alias ${alias}`);
      for (const value of [log.text, preflight.text]) assert.ok(prompt.includes(value), "Reviewer context must preserve hash-bound log/preflight text exactly");
      assert.equal(prompt.includes(receiptAlias), false, "Nested receipt provenance is not part of the public citation inventory");
      assert.ok(prompt.includes("A source/output originalPath is an explicit alias for that same file and hash"));
      return f.response();
    },
  });
  f.output.computationalContent = true; f.output.executionEvidenceSufficient = true;
  const sourceBasename = source.path.split("/").at(-1);
  const historicalOutputBasename = output.originalPath.split("/").at(-1);
  f.output.claims.push(
    { statement: "Historical source alias is grounded", page: 1, excerpt: "compare ranks", executionReference: "precise-layout-repair.Rmd, observed-statistic chunk" },
    { statement: "Canonical source filename is grounded", page: 1, excerpt: "compare ranks", executionReference: sourceBasename },
    { statement: "Source hash is grounded", page: 1, excerpt: "count ranks", executionReference: source.sha256 },
    { statement: "Historical output alias is grounded", page: 1, excerpt: "compare ranks", executionReference: `${historicalOutputBasename}, Observed exponential statistic` },
    { statement: "Output hash is grounded", page: 1, excerpt: "count ranks", executionReference: output.sha256 },
  );
  const result = await f.review({ deckId: "deck", taskId: "exact-task", requestKey: "resolver-backed-projection" }, f.context);
  const report = JSON.parse(await readFile(result.reportPath, "utf8"));
  assert.ok(capturedPrompt);
  assert.equal(report.frozen.code.executions[0].source.originalPath, source.originalPath, "Persisted audit provenance must remain complete");
  assert.equal(report.frozen.code.executions[0].receipt.generatedAssets[0].provenance.sourcePath, receiptAlias);
  assert.equal(report.frozen.code.executions[0].log.text, log.text, "Persisted audit text must remain complete");
  assert.deepEqual(report.executionReferenceResolutions.map(item => item.files), [
    [{ path: source.path, sha256: source.sha256 }],
    [{ path: source.path, sha256: source.sha256 }],
    [{ path: source.path, sha256: source.sha256 }],
    [{ path: output.path, sha256: output.sha256 }],
    [{ path: output.path, sha256: output.sha256 }],
  ]);

  f.output.claims = [{ statement: "Cites an invented alias", page: 1, excerpt: "compare ranks", executionReference: "invented-original.Rmd" }];
  await assert.rejects(f.review({ deckId: "deck", taskId: "exact-task", requestKey: "invented-original-path-alias-rejected" }, f.context), /unknown exact execution reference/u);
  assert.equal(capturedPrompt.includes("invented-original.Rmd"), false, "An invented alias must not appear in the execution inventory");
});

test("a source originalPath alias shared by distinct frozen files is rejected explicitly", async t => {
  const alias = "/historical/shared-generator.Rmd";
  const a = { path: "/frozen/run-a/source.Rmd", originalPath: alias, sha256: sha("run-a") };
  const b = { path: "/frozen/run-b/source.Rmd", originalPath: alias, sha256: sha("run-b") };
  const f = await fixture(t, { dependencies: { codeEvidence: async () => ({ status: "available", executions: [
    { executionError: false, source: a }, { executionError: false, source: b },
  ] }) } });
  f.output.claims.push({ statement: "Cites the shared historical alias", page: 1, excerpt: "compare ranks", executionReference: alias });
  await assert.rejects(f.review({ deckId: "deck", requestKey: "colliding-original-path", taskId: "exact-task" }, f.context), /execution path alias is ambiguous across frozen files/u);
});

test("ambiguous filenames and different paths cannot masquerade as frozen execution evidence", async t => {
  const a = { path: join("a", "output.md"), sha256: sha("a") }, b = { path: join("b", "output.md"), sha256: sha("b") };
  const f = await fixture(t, { dependencies: { codeEvidence: async () => ({ status: "available", executions: [{ executionError: false, output: a }, { executionError: false, output: b }] }) } });
  f.output.computationalContent = true; f.output.executionEvidenceSufficient = true;
  const claim = { statement: "Ranks agree", page: 1, excerpt: "compare ranks", executionReference: "output.md, ranks chunk" };
  f.output.claims.push(claim);
  await assert.rejects(f.review({ deckId: "deck", requestKey: "ambiguous-reference", taskId: "exact-task" }, f.context), /filename is ambiguous/u);
  for (const [index, reference] of ["unknown-output.md", "other/output.md", "output.md.bak"].entries()) {
    claim.executionReference = reference;
    await assert.rejects(f.review({ deckId: "deck", requestKey: `unknown-reference-${index}`, taskId: "exact-task" }, f.context), /unknown exact execution reference/u);
  }
  claim.executionReference = a.sha256;
  const result = await f.review({ deckId: "deck", requestKey: "exact-reference", taskId: "exact-task" }, f.context);
  const report = JSON.parse(await readFile(result.reportPath, "utf8"));
  assert.deepEqual(report.executionReferenceResolutions[0].files, [a]);
});

test("render failure, unsupported vision and abort fail clearly without a model call", async t => {
  const f = await fixture(t, { dependencies: { render: async () => { throw new Error("Poppler unavailable"); } } });
  await assert.rejects(f.review({ deckId: "deck", requestKey: "render-failed" }, f.context), /Poppler unavailable/u);
  assert.equal(f.counts().calls, 0);
  const g = await fixture(t, { dependencies: { reviewer: async () => ({ model: { provider: "configured", id: "selected-vision", input: ["text"] } }) } });
  await assert.rejects(g.review({ deckId: "deck", requestKey: "no-vision" }, g.context), /vision support/u);
  const abort = new AbortController(); abort.abort(new Error("Explicit cancellation"));
  await assert.rejects(g.review({ deckId: "deck", requestKey: "cancelled" }, { ...g.context, signal: abort.signal }), /Explicit cancellation/u);
  await assert.rejects(g.review({ deckId: "deck", requestKey: "astra" }, { ...g.context, model: { provider: "configured", id: "gpt-6-astra" } }), /Astra/u);
  await assert.rejects(g.review({ deckId: "deck", requestKey: "luna" }, { ...g.context, model: { provider: "configured", id: "gpt-6-luna" } }), /max thinking/u);
});

test("unknown claim execution references and persisted report tampering are rejected", async t => {
  const f = await fixture(t);
  f.output.claims.push({ statement: "Invented execution", page: 1, excerpt: "compare ranks", executionReference: "invented-run" });
  await assert.rejects(f.review({ deckId: "deck", requestKey: "bad-reference" }, f.context), /unknown exact execution reference/u);
  f.output.claims = [];
  const request = { deckId: "deck", requestKey: "tamper" }, result = await f.review(request, f.context);
  const report = JSON.parse(await readFile(result.reportPath, "utf8")); report.frozen.deck.source = "tampered";
  await writeFile(result.reportPath, JSON.stringify(report));
  await assert.rejects(f.review(request, f.context), /identity check/u);
});

test("schema-invalid tool arguments are retained rather than repaired through a second call", async t => {
  const raw = { content: [{ type: "toolCall", name: "submit_course_review", arguments: { score: 1 } }], stopReason: "toolUse", usage: { output: 5 } };
  const f = await fixture(t, { complete: async () => raw });
  await assert.rejects(f.review({ deckId: "deck", requestKey: "invalid-tool" }, f.context), /does not match the course quality schema/u);
  assert.equal(f.counts().calls, 1);
});

test("malformed array strings expose exact schema paths without reconstructing missing review content", async t => {
  const f = await fixture(t);
  for (const field of ["coverage", "noteAudit", "findings", "contexts", "claims"]) f.output[field] = '[{"missing":';
  await assert.rejects(f.review({ deckId: "deck", requestKey: "malformed-arrays" }, f.context), error => {
    for (const field of ["coverage", "noteAudit", "findings", "contexts", "claims"]) assert.ok(error.message.includes(`/${field}`), error.message);
    return true;
  });
  assert.equal(f.counts().calls, 1);
});

test("caller cancellation reaches the one real reviewer signal and prevents scoring", async t => {
  const abort = new AbortController();
  const f = await fixture(t, { complete: async (_prompt, _pages, signal) => {
    const stopped = new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    abort.abort(new Error("Review cancelled during dispatch"));
    return stopped;
  } });
  await assert.rejects(f.review({ deckId: "deck", requestKey: "cancel-during-call" }, { ...f.context, signal: abort.signal }), /cancelled during dispatch/u);
  assert.equal(f.counts().calls, 1);
  await assert.rejects(f.review({ deckId: "deck", requestKey: "cancel-during-call" }, f.context), /failed; request was not repeated/u);
});

test("segment teaching/check purposes and content-note closing questions cannot disappear from coverage", async t => {
  const f = await fixture(t);
  f.lesson.segments.push({ title: "Closing discussion", minutes: 5, teacherAction: "Compare ranks", learnerAction: "Count ranks", checkForUnderstanding: "Why must the observed rank be included?" });
  f.lesson.notes.push("Preserve the closing question: why must the observed rank be included?");
  for (const field of ["teacherAction", "learnerAction"]) f.output.coverage.push({ requirementId: `segment-1-${field}`, page: 1, excerpt: "compare ranks; count ranks" });
  f.output.noteAudit.push({ noteId: "note-1", classification: "content-requirement", outcome: "violated", rationale: "The exact closing question has no semantic counterpart on either rendered page.", references: [] });
  const result = await f.review({ deckId: "deck", requestKey: "missing-closing-content" }, f.context);
  assert.equal(result.valid, false);
  const report = JSON.parse(await readFile(result.reportPath, "utf8"));
  assert.deepEqual(report.frozen.requirements.slice(-3).map(item => item.id), ["segment-1-teacherAction", "segment-1-learnerAction", "segment-1-checkForUnderstanding"]);
  assert.ok(report.score.blockers.some(item => item.code === "REQUIRED_ITEM_MISSING" && item.evidence.some(location => location.itemId === "segment-1-checkForUnderstanding")));
  assert.ok(report.score.blockers.some(item => item.code === "REQUIRED_ITEM_MISSING" && item.evidence.some(location => location.itemId === "note-1")));
});

test("a violated closing-question constraint blocks even when it is not a literal slide-text requirement", async t => {
  const f = await fixture(t);
  f.lesson.notes.push("Keep the teacher's final question rather than deleting the closing interaction.");
  f.output.noteAudit.push({ noteId: "note-1", classification: "constraint", outcome: "violated", rationale: "The final page has only a heading; the requested closing interaction is absent.", references: [{ page: 2, excerpt: "Closing question" }] });
  const result = await f.review({ deckId: "deck", requestKey: "missing-closing-constraint" }, f.context);
  assert.equal(result.valid, false);
  const report = JSON.parse(await readFile(result.reportPath, "utf8"));
  assert.ok(report.score.blockers.some(item => item.code === "LESSON_NOTE_NOT_APPLIED"));
  assert.equal(report.scorerInput.plan.requirements.some(item => item.id === "note-1"), false);
  assert.equal(report.scorerInput.plan.statements[0].id, "note-1");
});

test("internal seeds and intentionally blank exercise answers are audited without forcing note text onto slides", async t => {
  const f = await fixture(t);
  f.lesson.notes.push("Internal execution seed 314159 is provenance, not learner-visible text.", "Keep the rank-count answer blank for student work.");
  f.output.noteAudit.push({ noteId: "note-1", classification: "internal", outcome: "not-applicable", rationale: "This is implementation provenance; the seed is correctly absent from both learner pages.", references: [] },
    { noteId: "note-2", classification: "constraint", outcome: "satisfied", rationale: "The exercise asks learners to count ranks and supplies no answer.", references: [{ page: 1, excerpt: "count ranks" }] });
  const result = await f.review({ deckId: "deck", requestKey: "internal-note" }, f.context);
  assert.equal(result.valid, true); assert.equal(result.quality, 1);
  const report = JSON.parse(await readFile(result.reportPath, "utf8"));
  assert.equal(report.scorerInput.plan.requirements.some(item => item.id.startsWith("note-")), false);
  assert.deepEqual(report.frozen.noteInventory.map(item => item.id), ["note-1", "note-2"]);
  assert.equal(report.reviewer.noteAudit.length, 2);
});

test("every frozen note must be audited once and supplied scorer-source drift conflicts with a persisted request", async t => {
  const f = await fixture(t);
  f.lesson.notes.push("Preserve the final question.");
  await assert.rejects(f.review({ deckId: "deck", requestKey: "unaudited-note" }, f.context), /audit every frozen lesson note exactly once/u);
  f.output.noteAudit.push({ noteId: "note-1", classification: "constraint", outcome: "satisfied", rationale: "The requested closing interaction is supported by the final page.", references: [{ page: 2, excerpt: "Closing question" }] });
  f.dependencies.scorerIdentity = { schemaVersion: 1, module: "packages/evals/src/course-quality.ts", normalization: "utf8-lf", sourceSha256: sha("scorer-before") };
  const request = { deckId: "deck", requestKey: "scorer-drift" }, result = await f.review(request, f.context);
  const report = JSON.parse(await readFile(result.reportPath, "utf8"));
  assert.deepEqual(report.frozen.scoringContract.sourceIdentity, f.dependencies.scorerIdentity);
  f.dependencies.scorerIdentity = { ...f.dependencies.scorerIdentity, sourceSha256: sha("scorer-after") };
  await assert.rejects(f.review(request, f.context), /conflicts with changed frozen evidence/u);
  assert.equal(f.counts().calls, 2); // one rejected note audit, then the one persisted scored review
});

test("a revision review renders only requested pages and does not call the model when nothing changed", async t => {
  const seen = [];
  const f = await fixture(t, { dependencies: {
    render: async (_pdfPath, count, outputDirectory, signal, pages) => {
      assert.equal(count, 2); assert.deepEqual(pages, [1]); signal.throwIfAborted();
      const png = Buffer.from("fixture page image");
      return [{ page: 1, text: "Explain exchangeability; compare ranks; count ranks; draw ranks.", imagePath: join(outputDirectory, "page-001.png"), data: png.toString("base64"), imageSha256: sha(png) }];
    },
    reviewer: async () => ({ model: { provider: "configured", id: "selected-vision", api: "fixture", input: ["text", "image"], contextWindow: 100000, maxTokens: 20000 }, complete: async (prompt, pages) => {
      seen.push(...pages.map(page => page.page));
      assert.match(prompt, /This is a revision review/u);
      const output = structuredClone(f.output);
      output.layoutAudit = [output.layoutAudit[0]];
      return { content: [{ type: "toolCall", id: "review-submission", name: "submit_course_review", arguments: output }], stopReason: "toolUse", usage: { input: 10, output: 10 } };
    } }),
  } });
  const scoped = await f.review({ deckId: "deck", requestKey: "changed-page", pages: [1] }, f.context);
  assert.equal(scoped.valid, true);
  assert.deepEqual(seen, [1]);
  const unchanged = await fixture(t);
  const skipped = await unchanged.review({ deckId: "deck", requestKey: "unchanged-pages", pages: [] }, unchanged.context);
  assert.equal(skipped.valid, true);
  assert.equal(skipped.quality, null);
  assert.match(skipped.summary, /changed no frame/u);
  assert.deepEqual(unchanged.counts(), { calls: 0, renderCalls: 0 });
});

test("a page-scoped finding can cite a lesson action that coverage did not list", async t => {
  const f = await fixture(t, { dependencies: {
    render: async (_pdfPath, count, outputDirectory, signal, pages) => {
      assert.equal(count, 2); assert.deepEqual(pages, [1]); signal.throwIfAborted();
      const png = Buffer.from("fixture page image");
      return [{ page: 1, text: "Explain exchangeability; compare ranks; count ranks; draw ranks.", imagePath: join(outputDirectory, "page-001.png"), data: png.toString("base64"), imageSha256: sha(png) }];
    },
    reviewer: async () => ({ model: { provider: "configured", id: "selected-vision", api: "fixture", input: ["text", "image"], contextWindow: 100000, maxTokens: 20000 }, complete: async () => {
      const output = structuredClone(f.output);
      output.layoutAudit = [output.layoutAudit[0]];
      output.findings.push({ dimension: "requiredCoverage", code: "CANCELLATION_CHECK_NOT_ELICITED", severity: "major", message: "The page states the conclusion without the planned check.", requiredChange: "Add the planned check before the conclusion.", evidence: [{ kind: "slide", page: 1, excerpt: "Explain exchangeability; compare ranks; count ranks; draw ranks." }, { kind: "plan", requirementId: "segment-1-learnerAction" }] });
      return { content: [{ type: "toolCall", id: "review-submission", name: "submit_course_review", arguments: output }], stopReason: "toolUse", usage: { input: 10, output: 10 } };
    } }),
  } });
  f.lesson.segments.push({ title: "Acceptance", minutes: 10, teacherAction: "Show the ratio", learnerAction: "Explain cancellation", checkForUnderstanding: "Name what cancels" });
  const result = await f.review({ deckId: "deck", requestKey: "cited-plan-item", pages: [1] }, f.context);
  assert.equal(typeof result.valid, "boolean");
  assert.doesNotMatch(result.summary ?? "", /unknown plan item/u);
});

test("production Poppler renderer persists every page image and extracted text", async t => {
  const f = await fixture(t);
  // A self-contained two-page PDF fixture; no course data or candidate code runs.
  const stream = label => `BT /F1 24 Tf 30 120 Td (${label}) Tj ET`;
  const bodies = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", ...["First page", "Second page"].map(label => `<< /Length ${Buffer.byteLength(stream(label))} >>\nstream\n${stream(label)}\nendstream`)];
  let pdf = "%PDF-1.4\n"; const offsets = [0];
  bodies.forEach((body, index) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${index + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 8\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  const pdfPath = join(f.directory, "fixture.pdf"); await writeFile(pdfPath, pdf);
  let pages;
  try { pages = await renderCoursePdf(pdfPath, 2, f.directory, AbortSignal.timeout(20000)); }
  catch (error) {
    if (/ENOENT/u.test(error.message)) { t.skip("Poppler is not installed on this test host"); return; }
    throw error;
  }
  assert.deepEqual(pages.map(page => page.page), [1, 2]);
  assert.match(pages[0].text, /First page/u); assert.match(pages[1].text, /Second page/u);
  for (const page of pages) assert.equal(sha(await readFile(page.imagePath)), page.imageSha256);
});
