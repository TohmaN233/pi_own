import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { mkdtemp, mkdir, readFile, writeFile, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CourseBuilderHost, runBoundedProcess } from "../../../packages/course-builder-host/src/index.ts";
import { createDefaultCourseBuilderProject } from "./course-builder-defaults.ts";
import { createCourseWorkflowDomain, courseWorkflowToolContracts, courseWorkflowAuthorSchema, closeUnclosedBeamerFrame, referencedSelectedAssetIds, failedReviewRequiresPageFragments } from "./course-workflow-domain.ts";
import { COURSE_PRODUCTION_BRANCHES, COURSE_PRODUCTION_ROUTE_SCHEMA } from "./course-production-policy.ts";
import { describeCourseBuilderLocalFile } from "./course-builder-local-materials.ts";
import { validateDataSchema } from "pi-caw/core/workflow-data-schema.mjs";
import { HostToolRunner, validateHostToolContract } from "pi-caw/core/execution/host-tool-runner.mjs";

const hash = value => createHash("sha256").update(value).digest("hex");
const draft = { title: "Monte Carlo variance reduction", objectives: ["Explain an unbiased estimator"], prerequisites: ["Sample means"], misconceptions: [], segments: [{ minutes: 50, title: "Estimate then compare", teacherAction: "Explain and simulate", learnerAction: "Compare estimator variance", checkForUnderstanding: "Explain unbiasedness" }], examples: ["Control variates"], exercises: ["Antithetic pair"], visualRequests: [], notes: ["Pending teacher review"] };
const tex = String.raw`\documentclass{beamer}
\begin{document}
\begin{frame}{Monte Carlo}Compare unbiased estimators and variance.\end{frame}
\end{document}`;
async function fixture() {
  const cwd = await mkdtemp(join(tmpdir(), "pi-course-workflow-")), directory = join(cwd, "task"); await mkdir(directory);
  const dbPath = join(cwd, "fixture.sqlite"), db = new DatabaseSync(dbPath), host = new CourseBuilderHost(db);
  const project = host.createProject({ ...createDefaultCourseBuilderProject(), courseId: "workflow-test", weeks: 5, sessionsPerWeek: 2, language: "English" }); host.bindSession("teacher", project.projectId);
  const materials = host.importMaterials("teacher", ["selected", "unrelated"].map(name => ({ name: `${name}.txt`, kind: "text", sourceBytes: Buffer.from(name), extractedText: name === "selected" ? "Control variates reduce estimator variance." : "Unrelated source must not leak" })), 1);
  const semester = host.saveSemesterPlan("teacher", { title: "Semester", rationale: "Course fixture", sessions: Array.from({ length: 10 }, (_, index) => ({ week: Math.floor(index / 2) + 1, session: index % 2 + 1, title: `Session ${index + 1}`, objectives: ["Explain core concept"], prerequisites: [], topics: ["Monte Carlo"], materialIds: [materials[0].materialId], activities: ["Compare"], understandingEvidence: ["Explain"], assessment: null, homework: null, courseGoalsCovered: project.goals, revisits: [], visualOpportunities: [] })) }, 0);
  host.reviewSemesterPlan("teacher", semester.semesterPlanId, 1, "approve", "Teacher fixture approval");
  const options = { sessionId: "teacher", taskId: "task-fixture", cwd, taskDirectory: directory, target: { week: 5, session: 2 }, materialIds: [materials[0].materialId], storagePaths: [dbPath, `${dbPath}-wal`, `${dbPath}-shm`], getHost: () => host, trustedExecution: true, compiler: process.env.PI_TEST_XELATEX_PATH, rscript: process.env.PI_TEST_RSCRIPT };
  const domain = createCourseWorkflowDomain(options);
  // Trusted fixture qualification is external to the pinned implementation,
  // just as production supplies private storage through its session wrapper.
  for (const [id, tool] of Object.entries(domain.registry)) {
    tool.attestation = { ...tool.attestation, storage_capabilities: { write_files: id === "course_task_context" ? [] : options.storagePaths.map(path => resolve(path)),
      write_directories: [resolve(cwd, ".pi", "course-workflow-host", options.taskId)] } };
  }
  let attempt = 0;
  const invoke = (id, input, extra = {}) => domain.registry[id].execute({ input: { taskId: options.taskId, ...input }, context: { run_id: "fixture-run", node_id: id, attempt_id: `attempt-${++attempt}`, workspace: directory }, ...extra });
  return { cwd, directory, db, host, project, materials, options, domain, invoke, close: async () => { db.close(); assert.ok(resolve(cwd).startsWith(resolve(tmpdir()))); await rm(cwd, { recursive: true, force: true }); } };
}
async function source(f, name, value) { const path = join(f.directory, name); await mkdir(dirname(path), { recursive: true }); await writeFile(path, value); return { path, sha256: hash(value), bytes: Buffer.byteLength(value) }; }

test("referenced graphics bind selected assets, and page fragments apply only to a ready review", () => {
  const selected = "course-builder-material_selected";
  const source = String.raw`\includegraphics[width=\linewidth]{assets/${selected}.pdf}\includegraphics{assets/course-builder-material_other.png}`;
  assert.deepEqual(referencedSelectedAssetIds(source, [selected]), [selected]);
  assert.equal(failedReviewRequiresPageFragments({ succeeded: false, feedback: { pageRepair: { status: "ready" } } }), true);
  assert.equal(failedReviewRequiresPageFragments({ succeeded: false, feedback: { pageRepair: { status: "unavailable" } } }), false);
  assert.equal(failedReviewRequiresPageFragments({ succeeded: true, feedback: { pageRepair: { status: "ready" } } }), false);
  assert.equal(failedReviewRequiresPageFragments(null), false);
});

test("one unclosed Beamer frame is closed before the document end and several are left untouched", () => {
  const closed = closeUnclosedBeamerFrame("\\begin{frame}{Open}Missing end.\n\\end{document}\n");
  assert.equal(closed.changed, true);
  assert.match(closed.text, /\\end\{frame\}\n\\end\{document\}/);
  const balanced = closeUnclosedBeamerFrame("\\begin{frame}{Done}Closed.\\end{frame}\n\\end{document}\n");
  assert.equal(balanced.changed, false);
  const two = closeUnclosedBeamerFrame("\\begin{frame}{A}One.\\begin{frame}{B}Two.\n\\end{document}\n");
  assert.equal(two.changed, false);
  assert.deepEqual(two.openLines, [1, 1]);
});

test("master contracts expose one private scalar router and frameOutline uses the direct commit bound", () => {
  const contracts = courseWorkflowToolContracts(); contracts.forEach(validateHostToolContract);
  const route = contracts.find(item=>item.id === "course_task_route");
  assert.deepEqual(route.input_schema.required,["taskId"]); assert.deepEqual(Object.keys(route.input_schema.properties),["taskId"]);
  assert.deepEqual(route.output_schema,COURSE_PRODUCTION_ROUTE_SCHEMA); assert.equal(COURSE_PRODUCTION_BRANCHES.length,22);
  assert.equal(new Set(COURSE_PRODUCTION_BRANCHES).size,22); assert.equal(route.idempotency.mode,"safe");
  const frame = courseWorkflowAuthorSchema("deck").properties.frameOutline;
  assert.deepEqual(frame,contracts.find(item=>item.id === "course_artifact_commit").input_schema.properties.frameOutline);
  assert.equal(frame.maxItems,100); assert.equal(frame.items.maxLength,4096);
});

test("master route uses the prepared product baseline and rejects attempts to choose another branch", async () => {
  const f = await fixture(); try {
    const production = {action:"course-lesson-plan",operation:"new"};
    const options = {...f.options,kind:"lesson",production}, domain = createCourseWorkflowDomain(options);
    production.bindingSha256 = domain.contextBinding().sha256;
    const invoke = (input={taskId:options.taskId})=>domain.registry.course_task_route.execute({input,context:{run_id:"fixture-route",node_id:"route",attempt_id:`route-${Math.random()}`,workspace:f.directory}});
    const routed = await invoke(); assert.equal(routed.exit_code,0,routed.diagnostic);
    assert.deepEqual(routed.output,{action:"course-lesson-plan",product:"lesson",operation:"new",branch:"lesson:new",kind:"lesson"});
    assert.throws(()=>invoke({taskId:options.taskId,branch:"deck:revise"}),{code:"ROUTE_INPUT_SCOPE"});
    f.host.saveLessonPlan("teacher",{week:5,session:2,...draft,materialIds:[f.materials[0].materialId]},0,f.host.getSnapshotForSession("teacher").semesterPlan.revision);
    const stale = await invoke(); assert.equal(stale.exit_code,1); assert.match(stale.diagnostic,/PRODUCTION_OPERATION_MISMATCH|PRODUCTION_BASELINE_CHANGED/);
    const revised = {action:"course-lesson-plan",operation:"revise"}, next = createCourseWorkflowDomain({...f.options,kind:"lesson",production:revised});
    revised.bindingSha256 = next.contextBinding().sha256;
    const result=await next.registry.course_task_route.execute({input:{taskId:f.options.taskId},context:{run_id:"fixture-revise",node_id:"route",attempt_id:"revise",workspace:f.directory}});
    assert.equal(result.exit_code,0,result.diagnostic); assert.equal(result.output.branch,"lesson:revise");
  } finally { await f.close(); }
});

test("master repair can freeze a successful commit even when compilation has not succeeded", async () => {
  const f = await fixture(); try {
    const context=(await f.invoke("course_task_context",{})).output;
    const file=await source(f,"sources/saved.Rmd","# Saved source\n\nRepair the compile configuration.\n");
    const committed=await f.invoke("course_artifact_commit",{requestId:"saved-before-compile",bindingSha256:context.bindingSha256,kind:"experiment",format:"rmd",source:file});
    assert.equal(committed.exit_code,0,committed.diagnostic);
    const receipt=await f.domain.committedReceipt("saved-before-compile"); assert.deepEqual(receipt.files,committed.output.files);
    const production={action:"course-rmd-lab",operation:"revise"}, options={...f.options,taskId:"repair-task",taskDirectory:join(f.cwd,"repair"),target:{course:true},kind:"rmd",production,repairBaselineFiles:[{path:file.path,format:"rmd"}]};
    await mkdir(options.taskDirectory); const repair=createCourseWorkflowDomain(options); production.bindingSha256=repair.contextBinding().sha256;
    const route=await repair.registry.course_task_route.execute({input:{taskId:options.taskId},context:{run_id:"repair",node_id:"route",attempt_id:"route",workspace:options.taskDirectory}});
    assert.equal(route.exit_code,0,route.diagnostic); assert.equal(route.output.branch,"rmd:revise");
    await writeFile(file.path,"Changed after the exact saved receipt");
    const changed=await repair.registry.course_task_route.execute({input:{taskId:options.taskId},context:{run_id:"repair",node_id:"route",attempt_id:"changed",workspace:options.taskDirectory}});
    assert.equal(changed.exit_code,0,changed.diagnostic); assert.equal(changed.output.branch,"rmd:revise", "Teacher edits must not block revision routing");
  } finally {await f.close();}
});
function assetPng() {
  const chunk = (name, data) => {
    const payload = Buffer.concat([Buffer.from(name), data]); let crc = 0xffffffff;
    for (const byte of payload) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); }
    const size = Buffer.alloc(4), checksum = Buffer.alloc(4); size.writeUInt32BE(data.length); checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([size, payload, checksum]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.from([0, 255, 255, 255]))), chunk("IEND", Buffer.alloc(0))]);
}

test("contracts qualify against the actual Host runner and context isolates W5S2/explicit references", async () => {
  const f = await fixture(); try {
    const contracts = courseWorkflowToolContracts(); contracts.forEach(validateHostToolContract);
    for (const [id, tool] of Object.entries(f.domain.registry)) {
      assert.deepEqual(tool.attestation.storage_capabilities, { write_files: id === "course_task_context" ? [] : f.options.storagePaths.map(path => resolve(path)),
        write_directories: [resolve(f.cwd, ".pi", "course-workflow-host", f.options.taskId)] });
      assert.equal(Object.hasOwn(tool.contract ?? contracts.find(contract => contract.id === id), "storage_capabilities"), false, "private Host storage is not a public/model write grant");
    }
    const commitSchema = contracts.find(item => item.id === "course_artifact_commit").output_schema;
    assert.deepEqual(commitSchema.properties.source, contracts.find(item => item.id === "course_artifact_compile").input_schema.properties.source);
    assert.deepEqual(commitSchema.properties.artifact.required, ["deckId", "revision", "sourceHash"]);
    assert.ok(commitSchema.required.includes("files"));
    for (const optionalBranchField of ["source", "artifact"]) assert.ok(!commitSchema.required.includes(optionalBranchField));
    const context = { run_id: "run", node_id: "context", attempt_id: "first", workspace: f.directory, permissions: { access: "bounded_write", allowed_paths: ["."] } };
    const result = await new HostToolRunner({ registry: f.domain.registry }).execute(contracts[0], { taskId: "task-fixture" }, context);
    assert.equal(result.receipt.status, "succeeded", JSON.stringify(result.receipt));
    assert.equal(result.output.bindingSha256, result.output.binding.sha256);
    assert.equal(result.output.context.semester.session.week, 5); assert.equal(result.output.context.semester.session.session, 2);
    assert.equal(result.output.context.materials.length, 1); assert.match(result.output.context.materials[0].text, /Control variates/);
    assert.doesNotMatch(JSON.stringify(result.output), /Unrelated source|unrelated.txt/); assert.equal(result.output.context.semester.sessions, undefined);
    assert.throws(() => f.invoke("course_task_context", { taskId: "foreign-task" }), { code: "TASK_ID_MISMATCH" });
  } finally { await f.close(); }
});

test("a new deck commit rejects more than 20 frames without rewriting a 20-frame deck", async () => {
  const f = await fixture(); try {
    const lesson = f.host.saveLessonPlan("teacher", { ...draft, week: 5, session: 2, materialIds: [f.materials[0].materialId] }, 0, 1);
    f.host.reviewLessonPlan("teacher", lesson.lessonPlanId, 1, "approve", "Teacher approval");
    const domain = createCourseWorkflowDomain({ ...f.options, target: { lessonId: lesson.lessonPlanId }, kind: "deck" });
    const context = await domain.registry.course_task_context.execute({ input: { taskId: f.options.taskId }, context: { run_id: "cap", node_id: "context", attempt_id: "1", workspace: f.directory } });
    const frames = count => Array.from({ length: count }, (_, index) => `\\begin{frame}{Frame ${index + 1}}Claim ${index + 1} stays once.\\end{frame}`).join("\n");
    await source(f, "sources/too-many.tex", `\\documentclass{beamer}\\begin{document}\n${frames(21)}\n\\end{document}`);
    const rejected = await domain.registry.course_artifact_commit.execute({ input: { taskId: f.options.taskId, requestId: "too-many", bindingSha256: context.output.bindingSha256, kind: "deck", title: "Too many", frameOutline: Array.from({ length: 21 }, (_, index) => `Frame ${index + 1}`), path: "sources/too-many.tex" }, context: { run_id: "cap", node_id: "commit", attempt_id: "2", workspace: f.directory } });
    assert.equal(rejected.exit_code, 1);
    assert.match(rejected.diagnostic, /DECK_PAGE_LIMIT/);
    assert.equal(f.host.getSnapshotForSession("teacher").decks.length, 0);
    await source(f, "sources/within.tex", `\\documentclass{beamer}\\begin{document}\n${frames(20)}\n\\end{document}`);
    const accepted = await domain.registry.course_artifact_commit.execute({ input: { taskId: f.options.taskId, requestId: "within", bindingSha256: context.output.bindingSha256, kind: "deck", title: "Within", frameOutline: Array.from({ length: 20 }, (_, index) => `Frame ${index + 1}`), path: "sources/within.tex" }, context: { run_id: "cap", node_id: "commit", attempt_id: "3", workspace: f.directory } });
    assert.equal(accepted.exit_code, 0, accepted.diagnostic);
    assert.equal(f.host.getSnapshotForSession("teacher").decks[0].frameOutline.length, 20);
  } finally { await f.close(); }
});

test("Host accepts only reviewed page fragments and assembles the protected deck", {skip:!process.env.PI_TEST_XELATEX_PATH,timeout:90000}, async()=>{
  const f=await fixture(); try {
    const lesson=f.host.saveLessonPlan('teacher',{...draft,week:5,session:2,materialIds:[f.materials[0].materialId]},0,1);
    f.host.reviewLessonPlan('teacher',lesson.lessonPlanId,1,'approve','Teacher approval');
    const baseline=String.raw`\documentclass{beamer}
\begin{document}
\begin{frame}{First}Protected first.\end{frame}
\begin{frame}{Second}Defective second.\end{frame}
\begin{frame}{Third}Protected third.\end{frame}
\end{document}`;
    const domain=createCourseWorkflowDomain({...f.options,kind:'deck',qualityReviewer:{provider:'fixture',id:'sol',thinkingLevel:'high',modelSha256:'a'.repeat(64)},reviewQuality:async(request)=>({valid:false,quality:0.7,artifactSha256:request.expectedCompile.pdfSha256,reportId:'fixture-review',reportPath:join(f.directory,'report.json'),summary:'Repair page two.',repairScope:'deck',feedback:[{dimension:'layout',code:'DEFECT',message:'Fix page two.',evidence:[{kind:'slide',page:2,excerpt:'Defective second.'}]}]})});
    let attempt=0;const invoke=(id,input)=>domain.registry[id].execute({input:{taskId:f.options.taskId,...input},context:{run_id:'page-repair',node_id:id,attempt_id:`attempt-${++attempt}`,workspace:f.directory}});
    await source(f,'sources/baseline.tex',baseline);
    const original=await invoke('course_artifact_commit',{requestId:'baseline',bindingSha256:domain.contextBinding().sha256,kind:'deck',title:'Protected',frameOutline:['First','Second','Third'],path:'sources/baseline.tex'});assert.equal(original.exit_code,0,original.diagnostic);
    const compiled=await invoke('course_artifact_compile',{requestId:'compile',bindingSha256:original.output.bindingSha256,files:original.output.files});assert.equal(compiled.output?.succeeded,true,compiled.diagnostic);
    const review=await invoke('course_artifact_review',{requestId:'review',bindingSha256:compiled.output.bindingSha256,compileReceipt:compiled.output});assert.equal(review.exit_code,0,review.diagnostic);assert.deepEqual(review.output.feedback.pageRepair.targets.map(target=>target.page),[2]);
    await source(f,'sources/full.tex',baseline.replace('Protected first.','Rewritten first.'));
    const whole=await invoke('course_artifact_commit',{requestId:'whole',bindingSha256:domain.contextBinding().sha256,kind:'deck',path:'sources/full.tex'});assert.equal(whole.exit_code,1);assert.match(whole.diagnostic,/PAGE_REPAIR_SCOPE/);
    const wrong=await invoke('course_artifact_commit',{requestId:'wrong-page',bindingSha256:domain.contextBinding().sha256,kind:'deck',reviewReceipt:review.output,pageRepairs:[String.raw`\begin{frame}{First}Wrong.\end{frame}`,String.raw`\begin{frame}{Second}Wrong.\end{frame}`]});assert.equal(wrong.exit_code,1);assert.match(wrong.diagnostic,/PAGE_REPAIR_SCOPE/);
    assert.equal(f.host.getSnapshotForSession('teacher').decks[0].source,baseline);
    const fixed=await invoke('course_artifact_commit',{requestId:'fixed',bindingSha256:domain.contextBinding().sha256,kind:'deck',reviewReceipt:review.output,pageRepairs:[String.raw`\begin{frame}{Second}Repaired second.\end{frame}`]});assert.equal(fixed.exit_code,0,fixed.diagnostic);
    assert.equal(f.host.getSnapshotForSession('teacher').decks[0].source,baseline.replace('Defective second.','Repaired second.'));
  } finally {await f.close();}
});

test("Host refuses full deck replacement when a failed review has no page scope", {skip:!process.env.PI_TEST_XELATEX_PATH,timeout:90000}, async()=>{
  const f=await fixture(); try {
    const lesson=f.host.saveLessonPlan('teacher',{...draft,week:5,session:2,materialIds:[f.materials[0].materialId]},0,1);
    f.host.reviewLessonPlan('teacher',lesson.lessonPlanId,1,'approve','Teacher approval');
    const baseline=String.raw`\documentclass{beamer}\begin{document}\begin{frame}{Protected}Original.\end{frame}\end{document}`;
    const domain=createCourseWorkflowDomain({...f.options,kind:'deck',qualityReviewer:{provider:'fixture',id:'sol',thinkingLevel:'high',modelSha256:'a'.repeat(64)},reviewQuality:async(request)=>({valid:false,quality:0.5,artifactSha256:request.expectedCompile.pdfSha256,reportId:'no-scope',reportPath:join(f.directory,'report.json'),summary:'Shared code defect.',repairScope:'code',feedback:[]})});
    let attempt=0;const invoke=(id,input)=>domain.registry[id].execute({input:{taskId:f.options.taskId,...input},context:{run_id:'no-scope',node_id:id,attempt_id:`attempt-${++attempt}`,workspace:f.directory}});
    await source(f,'sources/baseline.tex',baseline);
    const original=await invoke('course_artifact_commit',{requestId:'baseline',bindingSha256:domain.contextBinding().sha256,kind:'deck',title:'Protected',frameOutline:['Protected'],path:'sources/baseline.tex'});assert.equal(original.exit_code,0,original.diagnostic);
    const compiled=await invoke('course_artifact_compile',{requestId:'compile',bindingSha256:original.output.bindingSha256,files:original.output.files});assert.equal(compiled.output?.succeeded,true,compiled.diagnostic);
    const review=await invoke('course_artifact_review',{requestId:'review',bindingSha256:compiled.output.bindingSha256,compileReceipt:compiled.output});assert.equal(review.output.feedback.pageRepair.status,'unavailable');
    await source(f,'sources/full.tex',baseline.replace('Original.','Rewritten.'));
    const whole=await invoke('course_artifact_commit',{requestId:'whole',bindingSha256:domain.contextBinding().sha256,kind:'deck',path:'sources/full.tex'});
    assert.equal(whole.exit_code,1);assert.match(whole.diagnostic,/PAGE_REPAIR_SCOPE_UNAVAILABLE/);
    assert.equal(f.host.getSnapshotForSession('teacher').decks[0].source,baseline);
  } finally {await f.close();}
});

test("explicit quality review repairs a compiled deck and final delivery reuses its exact PDF without compilation", {skip:!process.env.PI_TEST_XELATEX_PATH,timeout:90000}, async()=>{
  const f=await fixture();
  try {
    const lesson=f.host.saveLessonPlan('teacher',{...draft,week:5,session:2,materialIds:[f.materials[0].materialId]},0,1);
    f.host.reviewLessonPlan('teacher',lesson.lessonPlanId,1,'approve','Explicit fixture approval');
    const feedback='Do not expose the private seed. Preserve the closing question.';
    const config={provider:'explicit',id:'sol',thinkingLevel:'high',modelSha256:'a'.repeat(64),teacherConstraints:[{signalId:'teacher-correction',feedback,focusExcerpt:'private seed'}]};
    let reviews=0,compiles=0,cancelling=false,unmet=null;
    const recordCompile=f.host.recordCompile.bind(f.host);
    f.host.recordCompile=(...args)=>{compiles++;return recordCompile(...args);};
    const domain=createCourseWorkflowDomain({...f.options,kind:'deck',qualityReviewer:config,reviewQuality:async(request,context)=>{
      reviews++; assert.equal(context.model.id,'sol'); assert.equal(context.thinkingLevel,'high'); assert.equal(context.selection,'task-frozen');assert.equal(context.modelSha256,'a'.repeat(64));
      assert.equal(request.teacherConstraints[0].feedback,feedback); assert.equal(request.expectedCompile.sourceHash,f.host.getSnapshotForSession('teacher').decks[0].sourceHash);
      if(cancelling) await new Promise((_,reject)=>context.signal.addEventListener('abort',()=>reject(new Error('quality dispatch cancelled')),{once:true}));
      return {valid:!unmet&&reviews>1,quality:unmet==='evidence-unavailable'||unmet==='review-unassessed'?null:unmet?0.7:reviews>1?1:0.7,artifactSha256:request.expectedCompile.pdfSha256,reportId:`report-${reviews}`,reportPath:`${f.directory}/review-${reviews}.json`,summary:unmet?'Scored but explicit intervention is required.':reviews>1?'All dimensions assessed.':'Page 1: missing estimator definition.',repairScope:unmet??'deck',feedback:[{dimension:'undefinedContext',code:'DEFINITION_MISSING',message:'Define the estimator on page 1.',evidence:[{kind:'slide',page:1,excerpt:'Monte Carlo'}]}]};
    }});
    config.id='changed-after-freeze'; config.teacherConstraints[0].feedback='changed after freeze';
    let attempt=0;
    const invoke=(id,input)=>domain.registry[id].execute({input:{taskId:f.options.taskId,...input},context:{run_id:'quality',node_id:id,attempt_id:`q-${++attempt}`,workspace:f.directory}});
    const commit=async(name,content)=>{await source(f,`sources/${name}.tex`,content);const result=await invoke('course_artifact_commit',{requestId:name,bindingSha256:domain.contextBinding().sha256,kind:'deck',title:'Quality fixture',frameOutline:['Monte Carlo'],path:`sources/${name}.tex`});assert.equal(result.exit_code,0,result.diagnostic);return result.output;};
    const compile=async(name,saved)=>{const result=await invoke('course_artifact_compile',{requestId:name,bindingSha256:saved.bindingSha256,files:saved.files});assert.equal(result.exit_code,0,result.diagnostic);assert.equal(result.output.succeeded,true,JSON.stringify(result.output));return result.output;};
    const first=await compile('first-compile',await commit('first',tex));
    const failed=await invoke('course_artifact_review',{requestId:'first-review',bindingSha256:first.bindingSha256,compileReceipt:first});
    assert.equal(failed.exit_code,0,failed.diagnostic);assert.equal(failed.output.succeeded,false);assert.equal(failed.output.feedback.findings[0].evidence[0].page,1);
    const blocked=await invoke('course_artifact_compile',{requestId:'blocked-delivery',bindingSha256:failed.output.bindingSha256,qualityReview:failed.output});
    assert.equal(blocked.output.succeeded,false); assert.equal(compiles,1);
    const repaired=await invoke('course_artifact_commit',{requestId:'repaired',bindingSha256:domain.contextBinding().sha256,kind:'deck',reviewReceipt:failed.output,pageRepairs:[String.raw`\begin{frame}{Monte Carlo}Define and compare unbiased estimators and variance.\end{frame}`]});
    assert.equal(repaired.exit_code,0,repaired.diagnostic);
    const second=await compile('second-compile',repaired.output);
    const passed=await invoke('course_artifact_review',{requestId:'second-review',bindingSha256:second.bindingSha256,compileReceipt:second});
    assert.equal(passed.exit_code,0,passed.diagnostic);assert.equal(passed.output.succeeded,true);
    const finalInput={requestId:'final-delivery',bindingSha256:passed.output.bindingSha256,qualityReview:passed.output};
    const delivered=await invoke('course_artifact_compile',finalInput);
    assert.equal(delivered.exit_code,0,delivered.diagnostic);assert.equal(delivered.output.succeeded,true);assert.equal(compiles,2);assert.equal(reviews,2);
    assert.deepEqual(delivered.output.artifacts,second.artifacts);assert.equal(hash(await readFile(delivered.output.artifacts[0].output.path)),passed.output.qualityReview.artifactSha256);
    const accepted=await domain.registry.course_artifact_compile.execute({input:{taskId:f.options.taskId,...finalInput},context:{run_id:'quality',node_id:'activity_049',attempt_id:'accept',workspace:f.directory}});
    assert.equal(accepted.exit_code,0,accepted.diagnostic);assert.deepEqual(accepted.output.artifacts,delivered.output.artifacts);assert.equal(compiles,2,'both final nodes must reuse the reviewed PDF');
    for(const [scope,code] of [['evidence-unavailable','QUALITY_EVIDENCE_UNAVAILABLE'],['plan','QUALITY_PLAN_REPAIR_REQUIRED'],['review-unassessed','QUALITY_ASSESSMENT_INVALID']]) {
      unmet=scope;
      const stopped=await invoke('course_artifact_review',{requestId:`unmet-${scope}`,bindingSha256:second.bindingSha256,compileReceipt:second});
      assert.equal(stopped.exit_code,0,stopped.diagnostic);assert.equal(stopped.output.succeeded,false);assert.equal(stopped.output.repairScope,scope);assert.equal(stopped.output.feedback.diagnosticCode,code);
      assert.equal(stopped.output.qualityReview.quality,scope==='plan'?0.7:null);assert.equal(stopped.output.qualityReview.valid,false);
      assert.equal(stopped.output.qualityReview.reportPath,`${f.directory}/review-${reviews}.json`);assert.equal(compiles,2);
      const journal=JSON.parse(await readFile(join(f.cwd,'.pi','course-workflow-host',f.options.taskId,`request-${stopped.output.hostOperationId}.json`),'utf8'));
      assert.equal(journal.status,'completed');assert.deepEqual(journal.output,stopped.output,'the scored failed review remains available to normal retention');
      for(const nodeId of ['activity_048','activity_049']) {
        const final=await domain.registry.course_artifact_compile.execute({input:{taskId:f.options.taskId,requestId:`terminal-${scope}`,bindingSha256:stopped.output.bindingSha256,qualityReview:stopped.output},context:{run_id:'quality',node_id:nodeId,attempt_id:`terminal-${scope}`,workspace:f.directory}});
        assert.equal(final.exit_code,0,final.diagnostic);assert.equal(final.output.succeeded,false);assert.deepEqual(final.output.qualityReview,stopped.output.qualityReview);assert.equal(final.output.feedback.diagnosticCode,code);assert.equal(compiles,2);
      }
    }
    unmet=null;
    cancelling=true;
    const cancelCall=reviews+1;
    const cancelContext={run_id:'quality',node_id:'cancel-review',attempt_id:'cancel',workspace:f.directory};
    const pending=domain.registry.course_artifact_review.execute({input:{taskId:f.options.taskId,requestId:'cancel-review',bindingSha256:second.bindingSha256,compileReceipt:second},context:cancelContext});
    while(reviews<cancelCall) await new Promise(resolve=>setTimeout(resolve,10));
    const cancelled=await domain.registry.course_artifact_review.cancel({context:cancelContext,reason:'Explicit cancellation'});
    assert.equal(cancelled.termination_confirmed,true);assert.match((await pending).diagnostic,/quality dispatch cancelled/);assert.equal(compiles,2);
    await writeFile(second.artifacts[0].output.path,'changed PDF');
    const tampered=await invoke('course_artifact_compile',finalInput);
    assert.equal(tampered.exit_code,1);assert.match(tampered.diagnostic,/QUALITY_PDF_MISMATCH/);assert.equal(compiles,2);
  } finally {await f.close();}
});

test('outer quality code retry namespaces real commit and knit by parent round without losing first-cycle receipts',{skip:!process.env.PI_TEST_RSCRIPT,timeout:90000},async()=>{
  const f=await fixture();try {
    const invoke=(id,node,input,attempt)=>f.domain.registry[id].execute({input:{taskId:f.options.taskId,...input},context:{run_id:'semantic-code-repair',node_id:node,attempt_id:attempt,workspace:f.directory}});
    const cycles=[];
    for(const parentRound of [1,2]) {
      const round=parentRound===1?3:1;
      const marker=`SUCCESSFUL_COMPUTATION_PARENT_${parentRound}`;
      await source(f,`sources/generator-parent${parentRound}.Rmd`,'# Executed generator\n\n```{r}\ncat("'+marker+'")\n```\n');
      const commitInput={requestId:'semantic-code-commit',parentRound,round,bindingSha256:f.domain.contextBinding().sha256,kind:'experiment',format:'rmd',path:`sources/generator-parent${parentRound}.Rmd`};
      const committed=await invoke('course_artifact_commit','activity_053',commitInput,`commit-parent${parentRound}`);
      assert.equal(committed.exit_code,0,committed.diagnostic);
      const input={requestId:'semantic-code-knit',parentRound,round,bindingSha256:committed.output.bindingSha256,files:committed.output.files};
      const knitted=await invoke('course_artifact_compile','activity_054',input,`knit-parent${parentRound}`);
      assert.equal(knitted.exit_code,0,knitted.diagnostic);assert.equal(knitted.output.succeeded,true,JSON.stringify(knitted.output));
      assert.ok((await readFile(knitted.output.artifacts[0].output.path,'utf8')).includes(marker));
      const journalPath=join(f.cwd,'.pi','course-workflow-host',f.options.taskId,`request-${knitted.output.hostOperationId}.json`);
      cycles.push({committed:committed.output,knitted:knitted.output,commitInput,input,journalPath,journal:await readFile(journalPath,'utf8')});
    }
    assert.notEqual(cycles[0].committed.hostOperationId,cycles[1].committed.hostOperationId);assert.notEqual(cycles[0].knitted.hostOperationId,cycles[1].knitted.hostOperationId);
    assert.match(cycles[0].knitted.hostOperationId,/-p1-r3$/);assert.match(cycles[1].knitted.hostOperationId,/-p2$/);
    assert.deepEqual((await f.domain.committedReceipt('semantic-code-commit')).files,cycles[1].committed.files);
    const oldCommit=await invoke('course_artifact_commit','activity_053',cycles[0].commitInput,'replay-commit-parent1');assert.equal(oldCommit.exit_code,0,oldCommit.diagnostic);
    assert.deepEqual((await f.domain.committedReceipt('semantic-code-commit')).files,cycles[1].committed.files,'old replay cannot rewind the latest completed parent cycle');
    assert.equal(await readFile(cycles[0].journalPath,'utf8'),cycles[0].journal,'second parent cycle preserves exact first successful execution receipt');
    const replay=await invoke('course_artifact_compile','activity_054',cycles[0].input,'replay-parent1');assert.equal(replay.exit_code,0,replay.diagnostic);assert.deepEqual(replay.output,cycles[0].knitted);
  }finally{await f.close();}
});

test('exact commit index retrieves hashed original requests and selects deck products over supplemental Rmd',async()=>{
  const f=await fixture();try {
    const lesson=f.host.saveLessonPlan('teacher',{...draft,week:5,session:2,materialIds:[f.materials[0].materialId]},0,1);f.host.reviewLessonPlan('teacher',lesson.lessonPlanId,1,'approve','Fixture approval');
    const materialRoot=join(f.cwd,'linked-course-material');await mkdir(materialRoot);await writeFile(join(materialRoot,'reference.txt'),'Selected course reference');
    const described=await describeCourseBuilderLocalFile(materialRoot,join(materialRoot,'reference.txt'));f.host.importMaterials('teacher',[described],f.host.getSnapshotForSession('teacher').project.revision);
    const production={action:'course-beamer-deck',operation:'new'},domain=createCourseWorkflowDomain({...f.options,kind:'deck',production,materialRoot});
    const requestId='original-request-'.padEnd(100,'x');
    const invoke=(node,input)=>domain.registry.course_artifact_commit.execute({input:{taskId:f.options.taskId,requestId,...input},context:{run_id:'product-index',node_id:node,attempt_id:`p${input.parentRound}-r${input.round}`,workspace:f.directory}});
    const supplemental=async round=>{await source(f,`sources/supplement-${round}.Rmd`,'# Successful supplement\n');const result=await invoke('activity_053',{parentRound:1,round,bindingSha256:domain.contextBinding().sha256,kind:'rmd',path:`sources/supplement-${round}.Rmd`});assert.equal(result.exit_code,0,result.diagnostic);return result.output;};
    const code=await supplemental(3);assert.equal(code.kind,'rmd');await assert.rejects(domain.committedReceipt(requestId),/no completed deck commit/);
    const decks=[];
    for(const parentRound of [1,2]) {
      await source(f,`sources/frame-01.tex`,String.raw`\begin{frame}{Monte Carlo}Compare unbiased estimators and variance. parent ${parentRound}\end{frame}`);
      const input={parentRound,round:1,bindingSha256:domain.contextBinding().sha256,kind:'deck',title:'Indexed deck',frameOutline:['Monte Carlo'],files:[{format:'tex',path:'sources/frame-01.tex'}]};
      const result=await invoke('activity_018',input);assert.equal(result.exit_code,0,result.diagnostic);assert.equal(result.output.hostOperationId.startsWith(requestId),false,'long operation identities are hashed');
      decks.push({input,output:result.output});
      assert.deepEqual((await domain.committedReceipt(requestId)).files,result.output.files);
      if(parentRound===1) {await supplemental(4);assert.deepEqual((await domain.committedReceipt(requestId)).files,result.output.files,'a later supplemental code commit cannot replace the deck baseline');}
    }
    const replay=await invoke('activity_018',decks[0].input);assert.equal(replay.exit_code,0,replay.diagnostic);
    assert.deepEqual((await domain.committedReceipt(requestId)).files,decks[1].output.files);
    const journal=JSON.parse(await readFile(join(f.cwd,'.pi','course-workflow-host',f.options.taskId,`request-${decks[1].output.hostOperationId}.json`),'utf8'));
    assert.equal(journal.originalRequestId,requestId);assert.equal(journal.parentRound,2);assert.equal(journal.localRound,1);
  }finally{await f.close();}
});

for (const action of ['course-beamer-deck','course-slide-revision']) for (const sameFolder of [false,true]) test(`deck computation commit preserves same-name teacher Rmd (${action}, same folder: ${sameFolder})`,async()=>{
  const f=await fixture();try {
    const lesson=await saveApprovedLesson(f);
    if(action==='course-slide-revision') f.host.saveBeamerDeck('teacher',{lessonPlanId:lesson.lessonPlanId,title:'Existing deck',source:tex,frameOutline:['Monte Carlo'],assetMaterialIds:[]},0,lesson.revision);
    const materialRoot=join(f.cwd,'published-materials'),teacherRoot=sameFolder?materialRoot:join(f.cwd,'teacher-originals');
    await mkdir(materialRoot);if(!sameFolder) await mkdir(teacherRoot);
    const name='monte-carlo-hypothesis-testing.Rmd',teacherPath=join(teacherRoot,name),teacherText='# Teacher-owned original\n\nKeep these edits.\n';
    await writeFile(teacherPath,teacherText);await writeFile(join(materialRoot,'reference.txt'),'Course reference');
    const original=f.host.importMaterials('teacher',[await describeCourseBuilderLocalFile(teacherRoot,teacherPath),await describeCourseBuilderLocalFile(materialRoot,join(materialRoot,'reference.txt'))],f.host.getSnapshotForSession('teacher').project.revision)[0];
    const before=f.host.getSnapshotForSession('teacher');
    const production={action,operation:action==='course-slide-revision'?'revise':'new'};
    const domain=createCourseWorkflowDomain({...f.options,kind:'deck',production,materialRoot});
    assert.equal(f.options.materialIds.includes(original.materialId),false,'same-name original is in the frozen project but not selected as a source');
    const internal=await source(f,`sources/${name}`,'```{r}\ncat(sum(1:3))\n```\n');
    const input={taskId:f.options.taskId,requestId:'intermediate-code',parentRound:1,round:1,bindingSha256:domain.contextBinding().sha256,kind:'rmd',files:[{format:'rmd',path:`sources/${name}`,outputMode:'knit'}]};
    const invoke=attempt=>domain.registry.course_artifact_commit.execute({input,context:{run_id:'internal-computation',node_id:'activity_053',attempt_id:attempt,workspace:f.directory}});
    const saved=await invoke('first');assert.equal(saved.exit_code,0,saved.diagnostic);
    assert.deepEqual(saved.output.source,internal);assert.equal(saved.output.kind,'rmd');assert.equal(saved.output.product,undefined);
    const journal=JSON.parse(await readFile(join(f.cwd,'.pi','course-workflow-host',f.options.taskId,`request-${saved.output.hostOperationId}.json`),'utf8'));
    assert.equal(journal.status,'completed');assert.deepEqual(journal.output.files,saved.output.files);
    assert.deepEqual((await invoke('replay')).output,saved.output,'exact commit replay retains its receipt');
    assert.equal(await readFile(teacherPath,'utf8'),teacherText);
    assert.deepEqual(f.host.getMaterial('teacher',original.materialId),original,'teacher metadata and byte identity stay intact');
    assert.deepEqual(Buffer.from(f.host.getMaterialBytes('teacher',original.materialId)),Buffer.from(teacherText));
    assert.deepEqual(f.host.getSnapshotForSession('teacher'),before,'intermediate code does not add or revise catalog/state records');
    if(!sameFolder) await assert.rejects(access(join(materialRoot,name)),{code:'ENOENT'});
    assert.ok(!saved.effects.outside_paths.includes(join(materialRoot,name)));
  }finally{await f.close();}
});

test('explicit Rmd product publishes and revises the exact public lab identity',async()=>{
  const f=await fixture();try {
    const lesson=await saveApprovedLesson(f),materialRoot=join(f.cwd,'public-labs');await mkdir(materialRoot);
    await writeFile(join(materialRoot,'reference.txt'),'Course reference');
    f.host.importMaterials('teacher',[await describeCourseBuilderLocalFile(materialRoot,join(materialRoot,'reference.txt'))],f.host.getSnapshotForSession('teacher').project.revision);
    const destination=join(materialRoot,'lab.Rmd');let materialId;
    for(const operation of ['new','revise']) {
      const production={action:'course-rmd-lab',operation},domain=createCourseWorkflowDomain({...f.options,taskId:`public-lab-${operation}`,kind:'rmd',target:{lessonId:lesson.lessonPlanId},production,materialRoot,...(operation==='revise'?{baselineFiles:[{path:destination,format:'rmd'}]}:{})});
      const text=`# Explicit ${operation} lab\n`,file=await source(f,`sources/${operation==='new'?'lab':'revised-lab'}.Rmd`,text);
      const saved=await domain.registry.course_artifact_commit.execute({input:{taskId:`public-lab-${operation}`,requestId:operation,bindingSha256:domain.contextBinding().sha256,kind:'rmd',files:[{format:'rmd',source:file}]},context:{run_id:'public-lab',node_id:'commit',attempt_id:operation,workspace:f.directory}});
      assert.equal(saved.exit_code,0,saved.diagnostic);assert.equal(await readFile(destination,'utf8'),text);
      assert.equal(saved.output.product.metadata.sourcePath,destination);assert.deepEqual(Buffer.from(f.host.getMaterialBytes('teacher',saved.output.product.materialId)),Buffer.from(text));
      if(materialId) assert.equal(saved.output.product.materialId,materialId,'revision syncs the public lab material');else materialId=saved.output.product.materialId;
      assert.equal(f.host.getSnapshotForSession('teacher').materials.filter(item=>item.name==='lab.Rmd').length,1);
    }
  }finally{await f.close();}
});

test('native layout rejection retains compact diagnostics and exact log identity even when XeLaTeX produced twenty pages',{skip:!process.env.PI_TEST_XELATEX_PATH,timeout:90000},async()=>{
  const f=await fixture();try{
    const lesson=f.host.saveLessonPlan('teacher',{...draft,week:5,session:2,materialIds:[f.materials[0].materialId]},0,1);f.host.reviewLessonPlan('teacher',lesson.lessonPlanId,1,'approve','Fixture approval');
    const domain=createCourseWorkflowDomain({...f.options,kind:'deck'});
    const invoke=(id,input)=>domain.registry[id].execute({input:{taskId:f.options.taskId,...input},context:{run_id:'layout-diagnostic',node_id:id,attempt_id:'one',workspace:f.directory}});
    const overflow=String.raw`\documentclass{beamer}
\begin{document}
`+Array.from({length:20},(_,index)=>String.raw`\begin{frame}{Layout ${index+1}}
\rule{2\paperwidth}{1pt}
\end{frame}
`).join('')+String.raw`\end{document}`;
    await source(f,'sources/native-overfull.tex',overflow);
    const committed=await invoke('course_artifact_commit',{requestId:'native-overfull',bindingSha256:domain.contextBinding().sha256,kind:'deck',title:'Native diagnostic fixture',frameOutline:Array.from({length:20},(_,index)=>`Layout ${index+1}`),files:[{format:'tex',path:'sources/native-overfull.tex',expectedPages:20}]});assert.equal(committed.exit_code,0,committed.diagnostic);
    const rejected=await invoke('course_artifact_compile',{requestId:'native-overfull-compile',bindingSha256:committed.output.bindingSha256,files:committed.output.files});assert.equal(rejected.exit_code,0,rejected.diagnostic);assert.equal(rejected.output.succeeded,false);
    const diagnostic=rejected.output.artifacts[0].diagnostic;
    assert.ok(diagnostic.length<=4096);assert.match(diagnostic,/COMPILE_FAILED: XeLaTeX validation failed; exitCode=0; pageCount=20/);assert.match(diagnostic,/critical OVERFULL_HBOX: Overfull hbox is [\d.]+pt beyond its boundary/);assert.match(diagnostic,/lines? \d+/);assert.ok(Number(/shown=8\/(\d+)/u.exec(diagnostic)[1])>=20);
    const logRef=JSON.parse(/logRef=(\{.*?\}); diagnostics=/u.exec(diagnostic)[1]),bytes=await readFile(logRef.path);assert.equal(hash(bytes),logRef.sha256);assert.equal(bytes.length,logRef.bytes);
    assert.match(bytes.toString('utf8'),/20 pages/);
  }finally{await f.close();}
});

test("bundle creates one draft, records observed SQLite effects, replays durable outcome and never self-approves", async () => {
  const f = await fixture(); try {
    const ctx = (await f.invoke("course_task_context", {})).output;
    const files = [{ format: "tex", source: await source(f, "lesson.tex", tex), expectedPages: 1 }, { format: "rmd", source: await source(f, "lesson.Rmd", "# Test\n\n```{r}\nstopifnot(mean(c(1,3)) == 2)\nmean(c(1,3))\n```\n"), outputMode: "knit" }];
    const input = { requestId: "bundle", bindingSha256: ctx.binding.sha256, kind: "bundle", lessonDraft: draft, files };
    const saved = await f.invoke("course_artifact_commit", input); assert.equal(saved.exit_code, 0, saved.diagnostic);
    assert.equal(saved.output.bindingSha256, saved.output.binding.sha256);
    assert.equal(saved.output.lesson.week, 5); assert.equal(saved.output.lesson.session, 2); assert.equal(saved.output.lesson.status, "draft"); assert.equal(saved.output.lesson.review, null);
    assert.equal(f.host.getSnapshotForSession("teacher").decks.length, 0);
    assert.ok(saved.effects.outside_paths.includes(join(f.cwd, "fixture.sqlite")) || saved.effects.outside_paths.some(path => path.endsWith("-wal")));
    const replay = await createCourseWorkflowDomain(f.options).registry.course_artifact_commit.execute({ input: { taskId: "task-fixture", ...input }, context: { run_id: "fixture-run", node_id: "course_artifact_commit", attempt_id: "replay", workspace: f.directory } });
    assert.deepEqual(replay.output, saved.output); assert.equal(f.host.getSnapshotForSession("teacher").lessonPlans[0].revision, 1);
    const forbidden = await f.invoke("course_artifact_commit", { requestId: "not-approved", bindingSha256: saved.output.binding.sha256, kind: "deck", source: files[0].source, title: "Deck", frameOutline: ["Monte Carlo"] });
    assert.equal(forbidden.exit_code, 1); assert.match(forbidden.diagnostic, /LESSON_APPROVAL_REQUIRED/);
    const retryDifferent = await f.invoke("course_artifact_commit", { ...input, lessonDraft: { ...draft, title: "Different" } }); assert.equal(retryDifferent.exit_code, 0, retryDifferent.diagnostic); assert.notEqual(retryDifferent.output.hostOperationId, saved.output.hostOperationId); assert.equal(retryDifferent.output.lesson.title, "Different");
    const replayDifferent = await f.invoke("course_artifact_commit", { ...input, lessonDraft: { ...draft, title: "Different" } }); assert.deepEqual(replayDifferent.output, retryDifferent.output);
  } finally { await f.close(); }
});

test("new semantic paths receive Host hashes and durable replay preserves the captured byte identity", async () => {
  const f = await fixture(); try {
    const ctx = (await f.invoke("course_task_context", {})).output;
    const texRef = await source(f, "sources/new-lesson.tex", tex), rmdRef = await source(f, "sources/new-lesson.Rmd", "# Semantic source\n");
    const input = { taskId: "task-fixture", requestId: "semantic-paths", bindingSha256: ctx.bindingSha256, kind: "bundle", lessonDraft: draft, files: [{ format: "tex", path: "sources/new-lesson.tex", documentKind: "beamer", expectedPages: 1 }, { format: "rmd", path: "sources/new-lesson.Rmd", outputMode: "knit" }] };
    const runner = new HostToolRunner({ registry: f.domain.registry });
    const saved = await runner.execute(f.domain.contracts.find(item => item.id === "course_artifact_commit"), input, { run_id: "semantic", node_id: "course_artifact_commit", attempt_id: "first", workspace: f.directory, permissions: { access: "bounded_write", allowed_paths: ["."] } });
    assert.equal(saved.receipt.status, "succeeded", JSON.stringify(saved.receipt));
    assert.equal(saved.output.bindingSha256, saved.output.binding.sha256);
    assert.deepEqual(saved.output.files, [{ format: "tex", documentKind: "beamer", expectedPages: 1, source: texRef }, { format: "rmd", outputMode: "knit", source: rmdRef }]);
    assert.equal(saved.output.lesson.status, "draft"); assert.equal(saved.output.lesson.review, null); assert.equal(saved.output.files[0].path, undefined);
    await writeFile(texRef.path, `${tex}\nChanged after commit`);
    const replay = await f.invoke("course_artifact_commit", input); assert.deepEqual(replay.output, saved.output); assert.equal(f.host.getSnapshotForSession("teacher").lessonPlans[0].revision, 1);
    const journalPath = join(f.cwd, ".pi", "course-workflow-host", "task-fixture", "request-semantic-paths-course_artifact_commit.json"), legacyJournal = JSON.parse(await readFile(journalPath, "utf8")); delete legacyJournal.output.bindingSha256; await writeFile(journalPath, JSON.stringify(legacyJournal));
    const legacyReplay = await f.invoke("course_artifact_commit", input); assert.deepEqual(legacyReplay.output, saved.output); assert.equal(f.host.getSnapshotForSession("teacher").lessonPlans[0].revision, 1);
    legacyJournal.output.bindingSha256 = "0".repeat(64); await writeFile(journalPath, JSON.stringify(legacyJournal));
    const conflictingReplay = await f.invoke("course_artifact_commit", input); assert.equal(conflictingReplay.exit_code, 1); assert.match(conflictingReplay.diagnostic, /BINDING_OUTPUT_MISMATCH/); assert.equal(f.host.getSnapshotForSession("teacher").lessonPlans[0].revision, 1);
    const changed = await f.invoke("course_artifact_compile", { requestId: "changed-capture", bindingSha256: saved.output.bindingSha256, files: saved.output.files }); assert.equal(changed.exit_code, 1); assert.match(changed.diagnostic, /SOURCE_HASH_MISMATCH/);
    await assert.rejects(runner.execute(f.domain.contracts.find(item => item.id === "course_artifact_compile"), { taskId: "task-fixture", requestId: "path-only-compile", bindingSha256: saved.output.binding.sha256, files: input.files }, { run_id: "semantic", node_id: "compile", attempt_id: "path-only", workspace: f.directory, permissions: { access: "bounded_write", allowed_paths: ["."] } }), { code: "DATA_INVALID" });
  } finally { await f.close(); }
});

test("new path scope, ambiguous references, regular-file limits and formats fail before saving a lesson", async () => {
  const f = await fixture(); try {
    const ctx = (await f.invoke("course_task_context", {})).output;
    const ref = await source(f, "sources/new-lesson.tex", tex); await source(f, "current-context.tex", tex); await source(f, "sources/oversized.tex", "x".repeat(2097153));
    const cases = [
      [{ format: "tex", path: "sources/new-lesson.tex", source: ref }, "FILE_REFERENCE_AMBIGUOUS"],
      [{ format: "tex" }, "FILE_REFERENCE_AMBIGUOUS"],
      [{ format: "tex", path: "current-context.tex" }, "SOURCE_PATH_SCOPE"],
      [{ format: "tex", path: "sources/../current-context.tex" }, "SOURCE_PATH_SCOPE"],
      [{ format: "tex", path: ref.path }, "SOURCE_PATH_SCOPE"],
      [{ format: "tex", path: "sources" }, "SOURCE_PATH_SCOPE"],
      [{ format: "tex", path: "sources/oversized.tex" }, "SOURCE_LIMIT"],
      [{ format: "rmd", path: "sources/new-lesson.tex" }, "ARTIFACT_FORMAT_MISMATCH"],
    ];
    for (let index = 0; index < cases.length; index++) {
      const [file, expected] = cases[index], result = await f.invoke("course_artifact_commit", { requestId: `invalid-new-path-${index}`, bindingSha256: ctx.binding.sha256, kind: "bundle", lessonDraft: draft, files: [file] });
      assert.equal(result.exit_code, 1); assert.ok(result.diagnostic.startsWith(`${expected}:`), result.diagnostic); assert.equal(f.host.getSnapshotForSession("teacher").lessonPlans.length, 0);
    }
  } finally { await f.close(); }
});

test("single experimental artifact captures a semantic path with the same source-bound contract", async () => {
  const f = await fixture(); try {
    const binding = f.domain.contextBinding(), ref = await source(f, "sources/single.Rmd", '# Experiment only\n\n```{r}\nstopifnot(mean(c(1,3)) == 2)\ncat("INDEPENDENT_RMD_CHUNK_OK")\n```\n');
    const input = { requestId: "single-experiment", bindingSha256: binding.sha256, kind: "experiment", format: "rmd", path: "sources/single.Rmd" };
    const result = await new HostToolRunner({ registry: f.domain.registry }).execute(f.domain.contracts.find(item => item.id === "course_artifact_commit"), { taskId: "task-fixture", ...input }, { run_id: "experiment", node_id: "commit", attempt_id: "first", workspace: f.directory, permissions: { access: "bounded_write", allowed_paths: ["."] } });
    assert.equal(result.receipt.status, "succeeded", JSON.stringify(result.receipt)); assert.deepEqual(result.output.source, ref); assert.equal(result.output.teacherReviewPending, true); assert.equal(f.host.getSnapshotForSession("teacher").lessonPlans.length, 0);
    assert.equal(result.output.bindingSha256, result.output.binding.sha256);
    const ambiguous = await f.invoke("course_artifact_commit", { ...input, requestId: "single-ambiguous", source: ref }); assert.equal(ambiguous.exit_code, 1); assert.match(ambiguous.diagnostic, /FILE_REFERENCE_AMBIGUOUS/);
    const outOfScope = await f.invoke("course_artifact_commit", { ...input, requestId: "single-out-of-scope", path: "current-context.Rmd" }); assert.match(outOfScope.diagnostic, /SOURCE_PATH_SCOPE/);
    if (process.env.PI_TEST_RSCRIPT) {
      const compiled = await new HostToolRunner({ registry: f.domain.registry }).execute(f.domain.contracts.find(item => item.id === "course_artifact_compile"), { taskId: "task-fixture", requestId: "single-knit", bindingSha256: result.output.bindingSha256, source: result.output.source, format: "rmd", outputMode: "knit" }, { run_id: "experiment", node_id: "compile", attempt_id: "first", workspace: f.directory, permissions: { access: "bounded_write", allowed_paths: ["."] } });
      assert.equal(compiled.receipt.status, "succeeded", JSON.stringify(compiled.receipt)); assert.equal(compiled.output.succeeded, true, JSON.stringify(compiled.output));
      assert.match(await readFile(compiled.output.artifacts[0].output.path, "utf8"), /INDEPENDENT_RMD_CHUNK_OK/);
      assert.equal(compiled.output.artifacts[0].domainReceipt, null); assert.equal(f.host.getSnapshotForSession("teacher").lessonPlans.length, 0);
    }
  } finally { await f.close(); }
});

test("CAS, source mismatch, authority revocation and teacher-owned fields fail without partial lesson save", async () => {
  const f = await fixture(); try {
    const ctx = (await f.invoke("course_task_context", {})).output;
    const ref = await source(f, "lesson.tex", tex); await writeFile(ref.path, `${tex}\nchanged`);
    const badSource = await f.invoke("course_artifact_commit", { requestId: "changed", bindingSha256: ctx.binding.sha256, kind: "bundle", lessonDraft: draft, files: [{ format: "tex", source: ref }] });
    assert.match(badSource.diagnostic, /SOURCE_HASH_MISMATCH/); assert.equal(f.host.getSnapshotForSession("teacher").lessonPlans.length, 0);
    const approval = await f.invoke("course_artifact_commit", { requestId: "approval", bindingSha256: ctx.binding.sha256, kind: "lesson", draft: { ...draft, status: "approved" } }); assert.match(approval.diagnostic, /HOST_OWNED_FIELDS/);
    let admitted = 0;
    const revoked = await f.invoke("course_artifact_commit", { requestId: "revoked", bindingSha256: ctx.binding.sha256, kind: "lesson", draft }, { authorize: () => { if (++admitted > 1) throw Object.assign(new Error("Owner revoked"), { code: "OWNER_REVOKED" }); } });
    assert.match(revoked.diagnostic, /OWNER_REVOKED/); assert.equal(f.host.getSnapshotForSession("teacher").lessonPlans.length, 0);
    const saved = await f.invoke("course_artifact_commit", { requestId: "first", bindingSha256: ctx.binding.sha256, kind: "lesson", draft }); assert.equal(saved.exit_code, 0);
    assert.equal(saved.output.bindingSha256, saved.output.binding.sha256);
    const stale = await f.invoke("course_artifact_commit", { requestId: "stale", bindingSha256: ctx.binding.sha256, kind: "lesson", draft }); assert.equal(stale.exit_code, 0, stale.diagnostic); assert.equal(f.host.getSnapshotForSession("teacher").lessonPlans[0].revision, 2);
    const unknown = await f.invoke("course_artifact_commit", { requestId: "revoked", bindingSha256: ctx.binding.sha256, kind: "lesson", draft }); assert.match(unknown.diagnostic, /RECONCILE_REQUIRED/);
  } finally { await f.close(); }
});

test("cancellation waits for process-tree close before the operation is quiescent", { timeout: 15000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-course-process-"));
  try {
    const marker = join(dir, "pid.txt"), childMarker = join(dir, "child-pid.txt"), runner = join(dir, "wait.cjs");
    const childCode = `require('node:fs').writeFileSync(${JSON.stringify(childMarker)},String(process.pid));setInterval(()=>{},1000);`;
    await writeFile(runner, `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(childCode)}],{stdio:'ignore',windowsHide:true});require('node:fs').writeFileSync(${JSON.stringify(marker)},String(process.pid));setInterval(()=>{},1000);`);
    const controller = new AbortController();
    const operation = runBoundedProcess({ command: process.execPath, args: [runner], cwd: dir, timeoutMs: 10000, maxOutputBytes: 65536, signal: controller.signal });
    for (let i = 0; i < 100; i++) { try { await access(childMarker); break; } catch { await new Promise(done => setTimeout(done, 20)); } }
    const pid = Number(await readFile(marker, "utf8")), childPid = Number(await readFile(childMarker, "utf8"));
    // Model a descendant still being reaped after the group leader closes.
    // Send the real signal and require the final group probe to reach the OS.
    let groupProbes = 0;
    if (process.platform !== "win32") {
      const kill = process.kill.bind(process);
      t.mock.method(process, "kill", (target, signal) => {
        if (target === -pid && signal === 0 && ++groupProbes === 1) return true;
        return kill(target, signal);
      });
    }
    controller.abort(new Error("Fixture cancellation"));
    await assert.rejects(operation, /Fixture cancellation/);
    if (process.platform !== "win32") assert.ok(groupProbes >= 2, "cancellation must verify the entire process group");
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("existing approved lesson/deck identity, outline and assets survive an exact-source update", async () => {
  const f = await fixture(); try {
    const assetBytes = assetPng(), asset = f.host.importMaterials("teacher", [{ name: "original.png", kind: "asset", sourceBytes: assetBytes, extractedText: "" }], f.host.getSnapshotForSession("teacher").project.revision)[0];
    const lesson = f.host.saveLessonPlan("teacher", { ...draft, week: 5, session: 2, materialIds: [f.materials[0].materialId] }, 0, 1);
    f.host.reviewLessonPlan("teacher", lesson.lessonPlanId, 1, "approve", "Actual teacher fixture review");
    const originalSource = tex.replace("variance.", String.raw`variance.\includegraphics[width=1cm]{assets/${asset.materialId}.png}`);
    const deck = f.host.saveBeamerDeck("teacher", { lessonPlanId: lesson.lessonPlanId, title: "Original", source: originalSource, frameOutline: ["Monte Carlo"], assetMaterialIds: [asset.materialId] }, 0, 1);
    const domain = createCourseWorkflowDomain({ ...f.options, target: { lessonId: lesson.lessonPlanId }, materialIds: [] }), runner = new HostToolRunner({ registry: domain.registry });
    const context = node => ({ run_id: "fixture", node_id: node, attempt_id: node, workspace: f.directory, permissions: { access: "bounded_write", allowed_paths: ["."] } });
    const frozen = await runner.execute(domain.contracts.find(item => item.id === "course_task_context"), { taskId: "task-fixture" }, context("context"));
    assert.equal(frozen.receipt.status, "succeeded", JSON.stringify(frozen.receipt)); assert.deepEqual(frozen.output.context.materials, []);
    const artifactContext = frozen.output.context.currentArtifact;
    assert.equal(artifactContext.workspacePath, `current-${deck.deckId}-1.tex`);
    assert.equal(resolve(f.directory, artifactContext.workspacePath), artifactContext.source.path);
    assert.equal(await readFile(join(f.directory, artifactContext.workspacePath), "utf8"), originalSource);
    assert.deepEqual(frozen.output.context.currentArtifact.assetMaterialIds, [asset.materialId]);
    const forbidden = await source(f, "sources/revised.tex", originalSource.replace("Compare unbiased estimators", "Predict unbiased estimators"));
    const rejected = await runner.execute(domain.contracts.find(item => item.id === "course_artifact_commit"), { taskId: "task-fixture", requestId: "deck-whole", bindingSha256: frozen.output.bindingSha256, kind: "deck", path: "sources/revised.tex" }, context("whole"));
    assert.match(rejected.receipt.diagnostic ?? rejected.diagnostic ?? JSON.stringify(rejected), /FULL_DECK_WRITE_FORBIDDEN|whole slide/i);
    assert.equal(f.host.getSnapshotForSession("teacher").decks[0].revision, 1);
    const frame = String.raw`\begin{frame}{Monte Carlo}Predict unbiased estimators and variance.\includegraphics[width=1cm]{assets/${asset.materialId}.png}\end{frame}`;
    const replacement = await source(f, "sources/frame-01.tex", frame);
    const result = await runner.execute(domain.contracts.find(item => item.id === "course_artifact_commit"), { taskId: "task-fixture", requestId: "deck-update", bindingSha256: frozen.output.bindingSha256, kind: "deck", files: [{ format: "tex", path: "sources/frame-01.tex" }] }, context("commit"));
    assert.equal(result.receipt.status, "succeeded", JSON.stringify(result.receipt)); const updated = f.host.getSnapshotForSession("teacher").decks[0];
    assert.equal(result.output.bindingSha256, result.output.binding.sha256);
    assert.equal(updated.deckId, deck.deckId); assert.equal(updated.revision, 2); assert.equal(updated.title, deck.title); assert.deepEqual(updated.frameOutline, deck.frameOutline); assert.deepEqual(updated.assetMaterialIds, deck.assetMaterialIds);
    assert.match(result.output.source.path, /host-staged-edit-/); assert.equal(updated.source, originalSource.replace("Compare unbiased estimators", "Predict unbiased estimators")); assert.equal(deck.source, originalSource); void forbidden; void replacement;
    assert.deepEqual(result.output.artifact, { deckId: updated.deckId, revision: 2, sourceHash: updated.sourceHash });
    assert.deepEqual(f.host.getDeckForCompile("teacher", deck.deckId).assets[0].bytes, new Uint8Array(assetBytes));
    const ambiguous = await domain.registry.course_artifact_commit.execute({ input: { taskId: "task-fixture", requestId: "deck-ambiguous", bindingSha256: result.output.binding.sha256, kind: "deck", path: "sources/revised.tex", source: replacement }, context: context("ambiguous") }); assert.match(ambiguous.diagnostic, /FILE_REFERENCE_AMBIGUOUS/); assert.equal(f.host.getSnapshotForSession("teacher").decks[0].revision, 2);
    const wrongFormat = await domain.registry.course_artifact_commit.execute({ input: { taskId: "task-fixture", requestId: "deck-wrong-format", bindingSha256: result.output.binding.sha256, kind: "deck", path: "sources/revised.tex", format: "rmd" }, context: context("wrong-format") }); assert.match(wrongFormat.diagnostic, /ARTIFACT_FORMAT_MISMATCH/); assert.equal(f.host.getSnapshotForSession("teacher").decks[0].revision, 2);
    if (process.env.PI_TEST_XELATEX_PATH) {
      const compiled = await runner.execute(domain.contracts.find(item => item.id === "course_artifact_compile"), { taskId: "task-fixture", requestId: "deck-compile", bindingSha256: result.output.bindingSha256, source: result.output.source, format: "tex", documentKind: "beamer", expectedPages: 1 }, context("compile"));
      assert.equal(compiled.receipt.status, "succeeded", JSON.stringify(compiled.receipt)); assert.equal(compiled.output.succeeded, true, JSON.stringify(compiled.output));
      assert.equal(compiled.output.bindingSha256, compiled.output.binding.sha256);
      const receipt = compiled.output.artifacts[0].domainReceipt; assert.equal(receipt.deckId, deck.deckId); assert.equal(receipt.deckRevision, 2); assert.equal(receipt.sourceHash, updated.sourceHash);
      assert.equal(f.host.getSnapshotForSession("teacher").compileReceipts.length, 1);
      assert.equal(hash(await readFile(compiled.output.artifacts[0].output.path)), compiled.output.artifacts[0].output.sha256);
    }
  } finally { await f.close(); }
});

test("unknown includegraphics is a repairable compile diagnostic, not a host-node failure", async () => {
  const f = await fixture(); try {
    f.options.compiler = process.execPath;
    const context = (await f.invoke("course_task_context", {})).output;
    const bad = String.raw`\documentclass{beamer}
\begin{document}
\begin{frame}{Upper tail}
\includegraphics{figure/null-histogram-1.png}
\end{frame}
\end{document}`;
    const ref = await source(f, "sources/unknown-asset.tex", bad);
    const result = await f.invoke("course_artifact_compile", { requestId: "unknown-asset", bindingSha256: context.bindingSha256, files: [{ format: "tex", source: ref, documentKind: "beamer" }] });
    assert.equal(result.exit_code, 0, result.diagnostic);
    assert.equal(result.output.succeeded, false);
    assert.match(result.output.artifacts[0].diagnostic, /UNKNOWN_ASSET: Unknown published graphic: figure\/null-histogram-1.png/);
  } finally { await f.close(); }
});

for (const explicitErrorOption of [false, true]) test(`real Rmd chunk errors fail execution even with error=TRUE (${explicitErrorOption})`, { skip: !process.env.PI_TEST_RSCRIPT, timeout: 30000 }, async () => {
  const f = await fixture(); try {
    const ctx = (await f.invoke("course_task_context", {})).output;
    const text = '# Failed computation\n\n```{r}\nstop("COURSE_NUMERIC_CHECK_FAILED")\n```\n\n```{r}\nwriteLines("must not execute", "after-error.txt")\n```\n';
    const ref = await source(f, "sources/failed-check.Rmd", explicitErrorOption ? text.replace("```{r}", "```{r,error=TRUE}") : text);
    const result = await f.invoke("course_artifact_compile", { requestId: "failed-check", bindingSha256: ctx.binding.sha256, files: [{ format: "rmd", source: ref, outputMode: "knit" }] });
    assert.equal(result.exit_code, 0, result.diagnostic);
    assert.equal(result.output.succeeded, false, "Compilation failures must route into the existing repair loop");
    const diagnostic = result.output.artifacts[0].diagnostic;
    assert.match(diagnostic, /RMD_EXECUTION_FAILED/);
    await assert.rejects(access(join(f.directory, "sources", "after-error.txt")), { code: "ENOENT" });
    const logPath = diagnostic.match(/inspect (.+?\.log)/)?.[1];
    assert.ok(logPath, diagnostic);
    assert.match(await readFile(logPath, "utf8"), /COURSE_NUMERIC_CHECK_FAILED/);
  } finally { await f.close(); }
});

test("real Rmd cancellation returns quiescent evidence and observed partial effects", { skip: !process.env.PI_TEST_RSCRIPT, timeout: 30000 }, async () => {
  const f = await fixture(); try {
    const ctx = (await f.invoke("course_task_context", {})).output;
    const ref = await source(f, "cancel.Rmd", '# Pending\n\n```{r}\nwriteLines(as.character(Sys.getpid()), "running.pid")\nSys.sleep(60)\n```\n');
    const contracts = f.domain.contracts, contract = contracts.find(item => item.id === "course_artifact_compile"), controller = new AbortController();
    const operation = new HostToolRunner({ registry: f.domain.registry }).execute(contract, { taskId: "task-fixture", requestId: "cancel", bindingSha256: ctx.binding.sha256, files: [{ format: "rmd", source: ref }] }, { run_id: "fixture-cancel", node_id: "compile", attempt_id: "first", workspace: f.directory, permissions: { access: "bounded_write", allowed_paths: ["."] } }, { signal: controller.signal });
    const marker = join(f.directory, "running.pid");
    for (let index = 0; index < 500; index++) { try { await access(marker); break; } catch { await new Promise(done => setTimeout(done, 20)); } }
    const pid = Number((await readFile(marker, "utf8")).trim()); controller.abort(new Error("Fixture owner revoked"));
    const result = await operation; assert.equal(result.receipt.status, "cancelled"); assert.equal(result.receipt.reconciliation.termination_confirmed, true); assert.equal(result.output, null); assert.throws(() => process.kill(pid, 0));
    assert.ok(result.receipt.effects.changed_paths.includes("running.pid"));
    const ledger = JSON.parse(await readFile(join(f.cwd, ".pi", "course-workflow-host", "task-fixture", "request-cancel-compile.json"), "utf8")); assert.equal(ledger.status, "started");
  } finally { await f.close(); }
});

test("real experimental W5S2 PDF and executed Rmd stay pending teacher review", { skip: !process.env.PI_TEST_RSCRIPT || !process.env.PI_TEST_XELATEX_PATH, timeout: 90000 }, async () => {
  const f = await fixture(); try {
    const ctx = (await f.invoke("course_task_context", {})).output;
    await source(f, "sources/lesson.tex", tex); await source(f, "sources/lesson.Rmd", "# Computed estimator\n\n```{r}\nset.seed(17)\nx <- rnorm(100)\nstopifnot(length(x)==100)\nmean(x)\n```\n");
    const files = [{ format: "tex", path: "sources/lesson.tex", expectedPages: 1 }, { format: "rmd", path: "sources/lesson.Rmd", outputMode: "knit" }];
    const saved = await f.invoke("course_artifact_commit", { requestId: "real-save", bindingSha256: ctx.bindingSha256, kind: "bundle", lessonDraft: draft, files }); assert.equal(saved.exit_code, 0, saved.diagnostic);
    const compiled = await f.invoke("course_artifact_compile", { requestId: "real-compile", bindingSha256: saved.output.bindingSha256, files: saved.output.files });
    assert.equal(compiled.exit_code, 0, compiled.diagnostic); assert.equal(compiled.output.succeeded, true, JSON.stringify(compiled.output));
    assert.equal(compiled.output.bindingSha256, compiled.output.binding.sha256);
    assert.equal(compiled.output.artifacts[0].pageCount, 1); assert.match(await readFile(compiled.output.artifacts[1].output.path, "utf8"), /Computed estimator/);
    for (const artifact of compiled.output.artifacts) assert.equal(hash(await readFile(artifact.output.path)), artifact.output.sha256);
    assert.equal(f.host.getSnapshotForSession("teacher").lessonPlans[0].status, "draft"); assert.equal(compiled.output.teacherReviewPending, true);
    const mismatched = await f.invoke("course_artifact_compile", { requestId: "wrong-pages", bindingSha256: saved.output.bindingSha256, files: [{ ...saved.output.files[0], expectedPages: 16 }] }); assert.equal(mismatched.output.succeeded, true, mismatched.diagnostic); assert.equal(mismatched.output.artifacts[0].pageCount, 1);
  } finally { await f.close(); }
});
function scoped(f, overrides) {
  const options = { ...f.options, taskId: `scoped-${overrides.kind}`, ...overrides };
  const domain = createCourseWorkflowDomain(options); let attempt = 0;
  const invoke = (id, input, extra={}) => domain.registry[id].execute({input:{taskId:options.taskId,...input},context:{run_id:options.taskId,node_id:id,attempt_id:`attempt-${++attempt}`,workspace:f.directory},...extra});
  return {domain,invoke,options};
}
async function saveApprovedLesson(f) {
  const state=f.host.getSnapshotForSession("teacher");
  const lesson=f.host.saveLessonPlan("teacher",{...draft,week:5,session:2,materialIds:[f.materials[0].materialId]},0,state.semesterPlan.revision);
  return f.host.reviewLessonPlan("teacher",lesson.lessonPlanId,lesson.revision,"approve","Teacher approval");
}
const article=String.raw`\documentclass{article}
\begin{document}Explain unbiased estimators and the variance reduction demonstration.\end{document}`;
const html='<!DOCTYPE html><html><head><title>Variance Explorer</title></head><body><input type="range" id="n"><svg id="plot"><circle r="5"/></svg><script>document.querySelector("#n").oninput=event=>document.querySelector("circle").setAttribute("r",event.target.value);</script></body></html>';

test("recovered deck commit accepts only its frozen source and rejects altered drafts", async () => {
  const f = await fixture();
  try {
    const lesson = await saveApprovedLesson(f);
    const file = await source(f, "sources/recovered.tex", tex);
    const recoveryDraft = { path: "sources/recovered.tex", sha256: file.sha256, bytes: file.bytes, title: "Recovered lesson", frameOutline: ["Monte Carlo"], preflightLogSha256: "a".repeat(64),
      origin: { taskId: "old-task", runId: "old-run", nodeId: "activity_055", attemptId: "old-attempt", resultEntryId: "old-result", toolCallId: "old-call", sourcePath: "sources/old.tex", sourceSha256: file.sha256 } };
    const task = scoped(f, { kind: "deck", target: { lessonId: lesson.lessonPlanId }, recoveryDraft });
    const context = await task.invoke("course_task_context", {});
    assert.equal(context.exit_code, 0, context.diagnostic);
    assert.deepEqual(context.output.context.recoveryDraft.files, [{ format: "tex", path: recoveryDraft.path }]);
    const commit = { bindingSha256: context.output.bindingSha256, kind: "deck", title: recoveryDraft.title, frameOutline: recoveryDraft.frameOutline };
    const wrong = await task.invoke("course_artifact_commit", { ...commit, requestId: "wrong-source", files: [{ format: "tex", path: "sources/other.tex" }] });
    assert.equal(wrong.exit_code, 1); assert.match(wrong.diagnostic, /RECOVERY_SOURCE_MISMATCH/);
    await writeFile(file.path, `${tex}\n% changed`);
    const changed = await task.invoke("course_artifact_commit", { ...commit, requestId: "changed-source", files: [{ format: "tex", path: recoveryDraft.path }] });
    assert.equal(changed.exit_code, 1); assert.match(changed.diagnostic, /RECOVERY_SOURCE_MISMATCH/);
    await writeFile(file.path, tex);
    const saved = await task.invoke("course_artifact_commit", { ...commit, requestId: "saved-source", files: [{ format: "tex", path: recoveryDraft.path }] });
    assert.equal(saved.exit_code, 0, saved.diagnostic);
    assert.equal(f.host.getSnapshotForSession("teacher").decks[0].source, tex);
  } finally { await f.close(); }
});

test("closed author schemas cover every product without Host identities",()=>{
  for(const kind of ["analysis","checkpoint","semester","lesson","deck","teacher-notes","assignment-plan","assignment-artifacts","rmd","html","bundle"]) {
    const schema=courseWorkflowAuthorSchema(kind);validateDataSchema(schema);
    assert.equal(schema.additionalProperties,false);assert.ok(schema.required.includes("files"));
    assert.equal(schema.properties.files.items.additionalProperties,false);
    assert.equal(schema.properties.files.items.properties.source,undefined);
    assert.equal(schema.properties.draft?.properties.materialIds,undefined);
    const findIds=(value,path="")=>Object.entries(value.properties??{}).flatMap(([name,child])=>[...(name.endsWith("Id")||name.endsWith("Ids")?[`${path}.${name}`]:[]),...findIds(child,`${path}.${name}`)]).concat(value.items?findIds(value.items,`${path}[]`):[]);
    assert.deepEqual(findIds(schema),[],`Author schema ${kind} must contain no Host IDs at any depth`);
  }
});

test("semester target preserves omitted content, allocates slot identities and validates state-only commit",async()=>{
 const f=await fixture();try {
   const original=f.host.getSnapshotForSession("teacher").semesterPlan;
   f.host.saveSemesterPlan("teacher",{title:original.title,rationale:original.rationale,sessions:original.sessions.map((slot,index)=>({...slot,revisits:index===0?[{conceptId:"legacy-existing-concept",progression:"transfer",note:"Preserve the established revisit binding"}]:slot.revisits}))},original.revision);
   const task=scoped(f,{kind:"semester",target:{course:true}}),ctx=(await task.invoke("course_task_context",{})).output;
   assert.equal(ctx.context.lesson,null);assert.equal(ctx.context.semester.sessions.length,10);
   const before=f.host.getSnapshotForSession("teacher").semesterPlan;
   const saved=await task.invoke("course_artifact_commit",{requestId:"semester",bindingSha256:ctx.bindingSha256,kind:"semester",draft:{rationale:"Revise sequencing"},files:[]});
   assert.equal(saved.exit_code,0,saved.diagnostic);assert.equal(saved.output.product.title,before.title);assert.deepEqual(saved.output.product.sessions,before.sessions);
   assert.equal(saved.output.product.sessions[0].revisits[0].conceptId,"legacy-existing-concept");
   assert.equal(saved.output.product.status,"draft");assert.equal(saved.output.product.review,null);assert.deepEqual(saved.output.files,[]);
   const validated=await task.invoke("course_artifact_compile",{requestId:"validate",bindingSha256:saved.output.bindingSha256,files:[]});assert.equal(validated.output.succeeded,true);assert.deepEqual(validated.output.artifacts,[]);
   const uncommitted=scoped(f,{kind:"semester",target:{course:true},taskId:"uncommitted-semester"});
   const falseValidation=await uncommitted.invoke("course_artifact_compile",{requestId:"false",bindingSha256:uncommitted.domain.contextBinding().sha256,files:[]});assert.match(falseValidation.diagnostic,/COMMIT_RECEIPT_REQUIRED/);
   f.host.reviewSemesterPlan("teacher",saved.output.product.semesterPlanId,saved.output.product.revision,"approve","Teacher fixture approval for the independent lab");
   const lesson=await saveApprovedLesson(f),root=join(f.cwd,"teacher-materials");await mkdir(root);await writeFile(join(root,"reference.txt"),"Reference");
   f.host.importMaterials("teacher",[await describeCourseBuilderLocalFile(root,join(root,"reference.txt"))],f.host.getSnapshotForSession("teacher").project.revision);
   const lab=scoped(f,{kind:"rmd",target:{lessonId:lesson.lessonPlanId},materialRoot:root});await source(f,"sources/lab.Rmd","# Standalone lab\n");
   const labSaved=await lab.invoke("course_artifact_commit",{requestId:"lab",bindingSha256:lab.domain.contextBinding().sha256,kind:"rmd",files:[{format:"rmd",path:"sources/lab.Rmd"}]});assert.equal(labSaved.exit_code,0,labSaved.diagnostic);assert.equal(await readFile(join(root,"lab.Rmd"),"utf8"),"# Standalone lab\n");
 }finally{await f.close();}
});

test("lesson-only revision preserves fields, gate and Host identity without artifact copies",async()=>{
 const f=await fixture();try {
   const lesson=await saveApprovedLesson(f),task=scoped(f,{kind:"lesson",target:{lessonId:lesson.lessonPlanId}});
   const ctx=(await task.invoke("course_task_context",{})).output;
   const saved=await task.invoke("course_artifact_commit",{requestId:"lesson",bindingSha256:ctx.bindingSha256,kind:"lesson",draft:{notes:["New instructional cue"]},files:[]});
   assert.equal(saved.exit_code,0,saved.diagnostic);assert.equal(saved.output.lesson.lessonPlanId,lesson.lessonPlanId);assert.equal(saved.output.lesson.title,lesson.title);assert.deepEqual(saved.output.lesson.objectives,lesson.objectives);assert.equal(saved.output.lesson.status,"draft");assert.equal(saved.output.lesson.review,null);
   const compiled=await task.invoke("course_artifact_compile",{requestId:"validate",bindingSha256:saved.output.bindingSha256,files:saved.output.files});assert.equal(compiled.output.succeeded,true);
 }finally{await f.close();}
});

test("deck CAS ignores unrelated library additions and notes while target changes still conflict",async()=>{
 const f=await fixture();try {
   const lesson=await saveApprovedLesson(f),deck=f.host.saveBeamerDeck("teacher",{lessonPlanId:lesson.lessonPlanId,title:"Deck",source:tex,frameOutline:["Monte Carlo"],assetMaterialIds:[]},0,lesson.revision);
   const task=scoped(f,{kind:"deck",target:{lessonId:lesson.lessonPlanId},materialIds:[]}),ctx=(await task.invoke("course_task_context",{})).output;
   f.host.importMaterials("teacher",[{name:"another.txt",kind:"text",sourceBytes:Buffer.from("Other"),extractedText:"Other"}],f.host.getSnapshotForSession("teacher").project.revision);
   f.host.saveTeacherNotes("teacher",{deckId:deck.deckId,deckRevision:deck.revision,title:"Notes",source:article},0);
   assert.equal(task.domain.contextBinding().sha256,ctx.bindingSha256);
   await source(f,"sources/frame-01.tex",String.raw`\begin{frame}{Monte Carlo}Compare unbiased estimators and variance.
% corrected
\end{frame}`);
   const saved=await task.invoke("course_artifact_commit",{requestId:"revise",bindingSha256:ctx.bindingSha256,kind:"deck",files:[{format:"tex",path:"sources/frame-01.tex"}]});assert.equal(saved.exit_code,0,saved.diagnostic);assert.equal(saved.output.artifact.deckId,deck.deckId);
   const stale=await task.invoke("course_artifact_commit",{requestId:"stale",bindingSha256:ctx.bindingSha256,kind:"deck",files:[{format:"tex",path:"sources/frame-01.tex"}]});assert.equal(stale.exit_code,0,stale.diagnostic);assert.equal(stale.output.artifact.revision,saved.output.artifact.revision+1);
 }finally{await f.close();}
});

test("teacher notes save on a draft deck and revisions preserve identity plus native compiler options",async()=>{
 const f=await fixture();try {
   const lesson=await saveApprovedLesson(f),deck=f.host.saveBeamerDeck("teacher",{lessonPlanId:lesson.lessonPlanId,title:"Deck",source:tex,frameOutline:["Monte Carlo"],assetMaterialIds:[]},0,lesson.revision);
   assert.equal(deck.status,"draft");
   const task=scoped(f,{kind:"teacher-notes",target:{lessonId:lesson.lessonPlanId}});await source(f,"sources/notes.tex",article);
   const saved=await task.invoke("course_artifact_commit",{requestId:"notes",bindingSha256:task.domain.contextBinding().sha256,kind:"teacher-notes",files:[{format:"tex",path:"sources/notes.tex"}]});assert.equal(saved.exit_code,0,saved.diagnostic);assert.equal(saved.output.product.deckId,deck.deckId);assert.equal(saved.output.files[0].documentKind,"teacher-notes");
   const revised=await task.invoke("course_artifact_commit",{requestId:"notes-revision",bindingSha256:saved.output.bindingSha256,kind:"teacher-notes",files:[{format:"tex",path:"sources/notes.tex"}],title:"Edited script"});assert.equal(revised.output.product.notesId,saved.output.product.notesId);assert.equal(revised.output.product.revision,2);
   if(process.env.PI_TEST_XELATEX_PATH) {const compiled=await task.invoke("course_artifact_compile",{requestId:"notes-compile",bindingSha256:revised.output.bindingSha256,files:revised.output.files});assert.equal(compiled.exit_code,0,compiled.diagnostic);assert.equal(compiled.output.succeeded,true,JSON.stringify(compiled.output));assert.equal(compiled.output.artifacts[0].domainReceipt.notesId,revised.output.product.notesId);assert.ok(f.host.getTeacherNotesPdf("teacher",compiled.output.artifacts[0].domainReceipt.receiptId).byteLength>0);}
 }finally{await f.close();}
});

test("Assignment plans and two source roles stay inside the exact selected Assignment",async()=>{
 const f=await fixture();try {
   const assignment=f.host.createAssignment("teacher",{title:"Variance homework",brief:"Compare estimators"}),other=f.host.createAssignment("teacher",{title:"Other homework",brief:"Unrelated assignment"});
   const root=join(f.cwd,"assignment-references");await mkdir(root);await writeFile(join(root,"reference.txt"),"Assignment only reference");
   const described=await describeCourseBuilderLocalFile(root,join(root,"reference.txt"),{kind:"assignment",assignmentId:assignment.assignmentId,assignmentTitle:assignment.title});
   const materials=f.host.syncAssignmentMaterials("teacher",assignment.assignmentId,root,[described],assignment.revision);
   const outputDirectory=join(f.cwd,"assignment-output");await mkdir(outputDirectory);const student=join(outputDirectory,"student.tex"),solution=join(outputDirectory,"solution.Rmd");await writeFile(student,article);await writeFile(solution,"# Original solution\n");
   const common={target:{assignmentId:assignment.assignmentId},materialIds:[materials[0].materialId],outputDirectory};
   const plan=scoped(f,{...common,kind:"assignment-plan"}),ctx=(await plan.invoke("course_task_context",{})).output;assert.match(ctx.context.materials[0].text,/Assignment only/);assert.doesNotMatch(JSON.stringify(ctx.context),/Other homework|Control variates reduce/);
   const planDraft={overview:"Compare Monte Carlo estimators",tasks:["Estimate variance"],deliverables:["student.tex","solution.Rmd"],rubric:["Correct unbiasedness argument"],solutionNotes:["Use fixed seeds"]};
   const saved=await plan.invoke("course_artifact_commit",{requestId:"plan",bindingSha256:ctx.bindingSha256,kind:"assignment",draft:planDraft,files:[]});assert.equal(saved.exit_code,0,saved.diagnostic);assert.equal(saved.output.product.assignmentId,assignment.assignmentId);assert.equal(saved.output.product.status,"draft");assert.deepEqual(saved.output.product.draft.materialIds,[materials[0].materialId]);
   const checked=await plan.invoke("course_artifact_compile",{requestId:"plan-validation",bindingSha256:saved.output.bindingSha256,files:[]});assert.equal(checked.output.succeeded,true);
   const openingHash=await plan.invoke("course_artifact_compile",{requestId:"plan-opening-hash",bindingSha256:ctx.bindingSha256,files:[]});assert.equal(openingHash.exit_code,0,openingHash.diagnostic);assert.equal(openingHash.output.succeeded,true);
   f.host.setAgentAssignmentScope("teacher",other.assignmentId);
   const artifacts=scoped(f,{...common,kind:"assignment-artifacts",baselineFiles:[{path:student,format:"tex",role:"student"},{path:solution,format:"rmd",role:"solution"}]});await artifacts.invoke("course_task_context",{});await source(f,"sources/student.tex",article+'\n% amended\n');await source(f,"sources/solution.Rmd","# New solution\n");
   const generated=await artifacts.invoke("course_artifact_commit",{requestId:"artifacts",bindingSha256:artifacts.domain.contextBinding().sha256,kind:"assignment",files:[{format:"tex",role:"student",path:"sources/student.tex"},{format:"rmd",role:"solution",path:"sources/solution.Rmd"}]});assert.equal(generated.exit_code,0,generated.diagnostic);assert.match(await readFile(student,"utf8"),/amended/);assert.equal(await readFile(solution,"utf8"),"# New solution\n");assert.ok(generated.effects.outside_paths.includes(student));assert.ok(generated.effects.outside_paths.includes(solution));assert.equal(f.host.getAssignment("teacher",other.assignmentId).draft,null);
   const resumed=scoped(f,artifacts.options);assert.equal(resumed.domain.contextBinding().sha256,generated.output.bindingSha256);const resumedContext=await resumed.invoke("course_task_context",{});assert.equal(resumedContext.exit_code,0,resumedContext.diagnostic);
   if(process.env.PI_TEST_XELATEX_PATH && process.env.PI_TEST_RSCRIPT) {
     const compiled=await resumed.invoke("course_artifact_compile",{requestId:"assignment-compile",bindingSha256:generated.output.bindingSha256,files:generated.output.files});assert.equal(compiled.exit_code,0,compiled.diagnostic);assert.equal(compiled.output.succeeded,true,JSON.stringify(compiled.output));assert.equal(compiled.output.artifacts.length,2);assert.ok((await readFile(join(outputDirectory,"student.pdf"))).subarray(0,5).equals(Buffer.from("%PDF-")));await assert.rejects(access(join(outputDirectory,"solution.md")));assert.equal(compiled.output.artifacts[0].domainReceipt,null);
     const tampered=await resumed.invoke("course_artifact_compile",{requestId:"assignment-pages-tamper",bindingSha256:generated.output.bindingSha256,files:generated.output.files.map(file=>file.format==="tex"?{...file,documentKind:"assignment",expectedPages:99}:file)});assert.equal(tampered.exit_code,1);assert.match(tampered.diagnostic,/COMMIT_RECEIPT_REQUIRED/);
     await source(f,"sources/student-pages.tex",article+'\n% amended\n');await source(f,"sources/solution-pages.Rmd","# New solution\n");
     const pageSource=await resumed.invoke("course_artifact_commit",{requestId:"assignment-pages-commit",bindingSha256:resumed.domain.contextBinding().sha256,kind:"assignment",files:[{format:"tex",role:"student",path:"sources/student-pages.tex",documentKind:"assignment",expectedPages:99},{format:"rmd",role:"solution",path:"sources/solution-pages.Rmd"}]});assert.equal(pageSource.exit_code,0,pageSource.diagnostic);
     const unconstrained=await resumed.invoke("course_artifact_compile",{requestId:"assignment-pages-verified",bindingSha256:pageSource.output.bindingSha256,files:pageSource.output.files});assert.equal(unconstrained.exit_code,0,unconstrained.diagnostic);assert.equal(unconstrained.output.succeeded,true,JSON.stringify(unconstrained.output));assert.ok(unconstrained.output.artifacts[0].pageCount>=1&&unconstrained.output.artifacts[0].pageCount<99);
   }
   const isolated=scoped(f,{...common,kind:"assignment-plan",taskId:"foreign-material",materialIds:[f.materials[0].materialId]});const wrong=await isolated.invoke("course_task_context",{});assert.match(wrong.diagnostic,/MATERIAL_SCOPE_MISMATCH/);
 }finally{await f.close();}
});

test("selected course files classified as assets remain readable references",async()=>{
 const f=await fixture();try {
   const root=join(f.cwd,"code");await mkdir(root);await writeFile(join(root,"Dec1.R"),"mean(x)\n");
   const described=await describeCourseBuilderLocalFile(root,join(root,"Dec1.R"));
   assert.equal(described.kind,"asset");
   const [asset]=f.host.importMaterials("teacher",[described],f.host.getSnapshotForSession("teacher").project.revision);
   const task=scoped(f,{kind:"lesson",target:{week:5,session:2},materialIds:[asset.materialId]});
   const ctx=await task.invoke("course_task_context",{});
   assert.equal(ctx.exit_code,0,ctx.diagnostic);
   assert.equal(ctx.output.context.materials[0].kind,"asset");
   assert.match(ctx.output.context.materials[0].text,/mean\(x\)/);
 }finally{await f.close();}
});

test("interactive HTML uses the real validator and selected material folder; large unrelated library stays unobserved",async()=>{
 const f=await fixture();try {
   const state=f.host.getSnapshotForSession("teacher"),lesson=f.host.saveLessonPlan("teacher",{...draft,week:5,session:2,materialIds:[f.materials[0].materialId]},0,state.semesterPlan.revision);
   const root=join(f.cwd,"teacher-materials");await mkdir(root);await writeFile(join(root,"reference.txt"),"Reference");
   f.host.importMaterials("teacher",[await describeCourseBuilderLocalFile(root,join(root,"reference.txt"))],state.project.revision);
   await Promise.all(Array.from({length:520},(_,index)=>writeFile(join(root,`unrelated-${index}.txt`),"Unrelated content")));
   const task=scoped(f,{kind:"html",target:{lessonId:lesson.lessonPlanId},materialRoot:root});const ctx=(await task.invoke("course_task_context",{})).output;
   assert.ok(ctx);await source(f,"sources/variance.html",html);
   const saved=await task.invoke("course_artifact_commit",{requestId:"html",bindingSha256:ctx.bindingSha256,kind:"html",files:[{format:"html",path:"sources/variance.html"}]});assert.equal(saved.exit_code,0,saved.diagnostic);assert.equal(saved.output.product.format,"interactive-html");assert.equal(saved.output.product.validation.hasControls,true);assert.equal(f.host.getMaterial("teacher",saved.output.product.materialId).metadata.sourceRoot,root);assert.equal(await readFile(join(root,"variance.html"),"utf8"),html);assert.ok(saved.effects.outside_paths.includes(join(root,"variance.html")));assert.ok(saved.effects.outside_paths.every(path=>!path.includes("unrelated-")));
   const validated=await task.invoke("course_artifact_compile",{requestId:"html-validation",bindingSha256:saved.output.bindingSha256,files:saved.output.files});assert.equal(validated.output.succeeded,true);
   await source(f,"sources/invalid.html","<html><body><table>Static</table></body></html>");const invalid=await task.invoke("course_artifact_commit",{requestId:"invalid",bindingSha256:task.domain.contextBinding().sha256,kind:"html",files:[{format:"html",path:"sources/invalid.html"}]});assert.equal(invalid.exit_code,1);assert.match(invalid.diagnostic,/HTML must be 80|requires inline/);await assert.rejects(access(join(root,"invalid.html")));
 }finally{await f.close();}
});

test("material analysis binds its library and checkpoint semantic coverage receives Host IDs and hashes",async()=>{
 const f=await fixture();try {
   const root=join(f.cwd,"analysis-root");await mkdir(root);await writeFile(join(root,"book.txt"),"Estimator sequence");
   const materials=f.host.importMaterials("teacher",[await describeCourseBuilderLocalFile(root,join(root,"book.txt"))],f.host.getSnapshotForSession("teacher").project.revision);
   const analysis=scoped(f,{kind:"analysis",target:{course:true},materialIds:[materials[0].materialId]});
   const values=Object.fromEntries(["topicChains","prerequisiteGaps","duplicates","sequenceGaps","terminologyConflicts","practiceOpportunities","visualOpportunities"].map(name=>[name,[]]));values.topicChains=["Estimator then variance"];
   const saved=await analysis.invoke("course_artifact_commit",{requestId:"analysis",bindingSha256:analysis.domain.contextBinding().sha256,kind:"analysis",draft:values,files:[]});assert.equal(saved.exit_code,0,saved.diagnostic);assert.deepEqual(saved.output.product.materialIds,[materials[0].materialId]);
   const lesson=await saveApprovedLesson(f),checkpoint=scoped(f,{kind:"checkpoint",target:{lessonId:lesson.lessonPlanId},materialIds:[materials[0].materialId]});
   const savedCheckpoint=await checkpoint.invoke("course_artifact_commit",{requestId:"checkpoint",bindingSha256:checkpoint.domain.contextBinding().sha256,kind:"checkpoint",draft:{coverage:[{summary:"Variance reduction",position:"Estimator section",nextLesson:"Control variates"}],completed:["Unbiased estimates"],remaining:["Confidence intervals"],nextLesson:"Control variates"},files:[]});assert.equal(savedCheckpoint.exit_code,0,savedCheckpoint.diagnostic);assert.equal(savedCheckpoint.output.product.status,"planned");assert.equal(savedCheckpoint.output.product.coverage[0].materialId,materials[0].materialId);assert.equal(savedCheckpoint.output.product.coverage[0].sourceHash,materials[0].sourceHash);assert.equal(savedCheckpoint.output.product.confirmedAt,null);
 }finally{await f.close();}
});
import { createJiti } from "jiti";
test("selected attachments freeze verified text only and reject cross-session IDs or changed originals",async()=>{
 const f=await fixture();try {
   const {saveChatAttachment,readChatAttachmentSource}=await createJiti(import.meta.url).import("./chat-attachments.ts");
   const attachment=await saveChatAttachment(f.cwd,new File(["Attached worksheet\n".repeat(1600)],"worksheet.txt"),{sessionId:"teacher",assignmentId:null});
   const verified=await readChatAttachmentSource(f.cwd,attachment.id,{sessionId:"teacher",assignmentId:null});
   const summaries=[{id:verified.id,name:verified.name,sourceHash:verified.sourceHash,textSha256:hash(verified.text)}];
   const task=scoped(f,{kind:"rmd",target:{course:true},materialIds:[],attachmentIds:[attachment.id],attachmentSources:summaries,readAttachment:id=>readChatAttachmentSource(f.cwd,id,{sessionId:"teacher",assignmentId:null})});
   const context=await task.invoke("course_task_context",{});assert.equal(context.exit_code,0,context.diagnostic);assert.equal(context.output.context.attachments.length,1);assert.equal(context.output.context.attachments[0].textWindow.truncated,true);assert.equal(await readFile(join(f.directory,context.output.context.attachments[0].workspaceTextPath),"utf8"),verified.text);assert.equal((await (await import("node:fs/promises")).readdir(f.directory)).some(name=>name.endsWith(".source")),false);
   const foreign=scoped(f,{...task.options,taskId:"foreign-attachment",readAttachment:id=>readChatAttachmentSource(f.cwd,id,{sessionId:"another-session",assignmentId:null})});const wrong=await foreign.invoke("course_task_context",{});assert.equal(wrong.exit_code,1);assert.match(wrong.diagnostic,/another conversation/);
   await writeFile(attachment.path,"Changed original");await source(f,"sources/attachment-lab.Rmd","# Lab\n");const changed=await task.invoke("course_artifact_commit",{requestId:"changed-attachment",bindingSha256:context.output.bindingSha256,kind:"rmd",files:[{format:"rmd",path:"sources/attachment-lab.Rmd"}]});assert.equal(changed.exit_code,1);assert.match(changed.diagnostic,/Attachment content changed/);
 }finally{await f.close();}
});

test("long selected references use bounded text windows and no original binary/source clones",async()=>{
 const f=await fixture();try {
   const bytes=Buffer.from("Long selected reference\n".repeat(3000));
   const [material]=f.host.importMaterials("teacher",[{name:"long.txt",kind:"text",sourceBytes:bytes,extractedText:bytes.toString("utf8")}],f.host.getSnapshotForSession("teacher").project.revision);
   const task=scoped(f,{kind:"rmd",target:{course:true},materialIds:[material.materialId]});
   const result=await task.invoke("course_task_context",{});assert.equal(result.exit_code,0,result.diagnostic);
   const reference=result.output.context.materials[0];assert.equal(reference.text.length,2000);assert.equal(reference.textWindow.totalCharacters,bytes.length);assert.equal(reference.textWindow.truncated,true);assert.equal(reference.source.path,undefined);assert.equal(reference.source.sha256,hash(bytes));assert.equal(await readFile(join(f.directory,reference.workspaceTextPath),"utf8"),bytes.toString("utf8"));
   assert.ok(Buffer.byteLength(JSON.stringify(result.output))<131072);
 }finally{await f.close();}
});
test("first semester sessions choose material ordinals and Host assigns slot identity and goal strings",async()=>{
 const f=await fixture();try {
   const project=f.host.createProject({...createDefaultCourseBuilderProject(),courseId:"first-plan",weeks:1,sessionsPerWeek:2,language:"English"});f.host.bindSession("first-plan",project.projectId);
   const materials=f.host.importMaterials("first-plan",["First reference","Second reference"].map((text,index)=>({name:`book-${index}.txt`,kind:"text",sourceBytes:Buffer.from(text),extractedText:text})),project.revision);
   const task=scoped(f,{sessionId:"first-plan",kind:"semester",taskId:"first-semester",target:{course:true},materialIds:materials.map(item=>item.materialId)});
   const session=index=>({title:`Teaching unit ${index}`,objectives:["Compare estimators"],prerequisites:[],topics:["Variance"],activities:["Explore"],understandingEvidence:["Explain"],assessment:"",homework:"",goalIndexes:project.goals.map((_,index)=>index),materialIndexes:[index],revisits:[{concept:index===0?"Estimator variance":"  estimator   VARIANCE ",progression:index===0?"complexity":"transfer",note:"Use a fresh setting to revisit variance"}],visualOpportunities:[]});
   const generated=await task.invoke("course_artifact_commit",{requestId:"first-plan",bindingSha256:task.domain.contextBinding().sha256,kind:"semester",draft:{title:"Course sequence",rationale:"Variance then control variates",sessions:[session(0),session(1)]},files:[]});assert.equal(generated.exit_code,0,generated.diagnostic);assert.deepEqual(generated.output.product.sessions.map(item=>({week:item.week,session:item.session,materialIds:item.materialIds})),[{week:1,session:1,materialIds:[materials[0].materialId]},{week:1,session:2,materialIds:[materials[1].materialId]}]);assert.deepEqual(generated.output.product.sessions[0].courseGoalsCovered,project.goals);assert.equal(generated.output.product.sessions[0].assessment,null);
   const revisits=generated.output.product.sessions.map(item=>item.revisits[0]);assert.match(revisits[0].conceptId,/^concept_[a-f0-9]{64}$/);assert.equal(revisits[0].conceptId,revisits[1].conceptId);assert.equal(revisits[0].concept,undefined);assert.equal(revisits[0].note,"Use a fresh setting to revisit variance");
   const revision=scoped(f,{sessionId:"first-plan",kind:"semester",taskId:"semester-revision",target:{course:true},materialIds:materials.map(item=>item.materialId)}),invalid=await revision.invoke("course_artifact_commit",{requestId:"reject-concept-id",bindingSha256:revision.domain.contextBinding().sha256,kind:"semester",draft:{sessions:[{revisits:[{conceptId:revisits[0].conceptId,progression:"transfer",note:"Model must not copy this identity"}]},{}]},files:[]});assert.equal(invalid.exit_code,1);assert.match(invalid.diagnostic,/HOST_OWNED_FIELDS/);assert.equal(f.host.getSnapshotForSession("first-plan").semesterPlan.revision,1);
 }finally{await f.close();}
});

test("512 selected reference manifest fits the Host output budget and avoids inline library content",async()=>{
 const f=await fixture();try {
   const added=f.host.importMaterials("teacher",Array.from({length:510},(_,index)=>({name:`bounded-${index}.txt`,kind:"text",sourceBytes:Buffer.from(`Selected reference ${index}`),extractedText:`Selected reference ${index}`})),f.host.getSnapshotForSession("teacher").project.revision);
   const ids=[...f.materials,...added].map(item=>item.materialId),task=scoped(f,{kind:"rmd",target:{course:true},materialIds:ids});
   const result=await task.invoke("course_task_context",{});assert.equal(result.exit_code,0,result.diagnostic);assert.equal(result.output.context.materialCount,512);assert.equal(result.output.context.materials.length,16);assert.equal(result.output.binding.materialIds.length,32);assert.ok(Buffer.byteLength(JSON.stringify(result.output))<131072);
   const manifest=JSON.parse(await readFile(join(f.directory,result.output.context.materialIndexPath),"utf8"));assert.equal(manifest.length,512);assert.equal(manifest[511].materialId,ids[511]);assert.ok(manifest.every(reference=>reference.source.path === undefined));assert.ok(manifest.reduce((sum,item)=>sum+item.text.length,0)<=12000);
 }finally{await f.close();}
});
