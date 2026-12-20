import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from "node:fs/promises";
import * as fs from "node:fs/promises";
import * as paths from "node:path";
import * as crypto from "node:crypto";
import vm from "node:vm";
import ts from "typescript";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { createJiti } from "jiti";
import { validatePortableWorkflowPackage } from "pi-caw/core/workflow-package.mjs";
import { revisionHash } from "pi-caw/core/workflow-revisions.mjs";
import { WorkflowStore } from "pi-caw/core/workflow-store.mjs";
import * as cawSettings from "pi-caw/lib/settings.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { assertCourseWorkflowQualityAdmission, startCourseWorkflowTask, registerCourseWorkflowControl } = await jiti.import("./course-workflow-tasks.ts");
const { readBundledDomainWorkflows } = await jiti.import("./bundled-domain-workflows.ts");
const { createDefaultCourseBuilderProject } = await jiti.import("./course-builder-defaults.ts");
const { getLearningHarness } = await jiti.import("./harness-server.ts");
const { cacheSessionPath } = await jiti.import("./session-reader.ts");
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");
const quality = await jiti.import("./course-workflow-quality-selection.ts");
const policy = await jiti.import("./course-production-policy.ts");
const launchState = await jiti.import("./course-workflow-launch-state.ts");
const pageRepairAdmission = await jiti.import("./course-page-repair-admission.ts");
const atomicFile = await jiti.import("./atomic-file.ts");

test("UI-shaped prepare freezes the configured route only for the selected gated deck graph",async t=>{
  const root=await mkdtemp(join(tmpdir(),"course-review-route-prepare-")),cwd=join(root,"course"),agent=join(root,"agent"),caw=join(root,"caw");await mkdir(cwd);
  t.after(async()=>{assert.ok(paths.resolve(root).startsWith(paths.resolve(tmpdir())));await rm(root,{recursive:true,force:true});});
  const bundle=(await readBundledDomainWorkflows()).find(entry=>entry.id==="course-production"),{snapshot:source}=validatePortableWorkflowPackage(JSON.parse(await readFile(bundle.packagePath,"utf8")));
  const writeRevision=async gated=>{const snapshot=structuredClone(source);delete snapshot.revision_hash;for(const node of snapshot.workflow.nodes)if(node.executor?.tool==="course_artifact_review")node.executor.tool="course_artifact_compile";if(gated)snapshot.workflow.nodes.find(node=>node.executor?.tool==="course_artifact_compile").executor.tool="course_artifact_review";const revision=revisionHash(snapshot),directory=join(caw,"workflows/wf-course-production.pack/revisions");await mkdir(directory,{recursive:true});await writeFile(join(directory,`${revision}.json`),JSON.stringify(snapshot));return revision;};
  const legacy=await writeRevision(false),gated=await writeRevision(true);
  // The current Head is gated; an explicitly selected older immutable graph
  // must still prepare without settings reads or an historical graph search.
  let selectedRevision=gated,settingsReads=0,bindings=0,dispatches=0,lastDomainOptions;
  const model={provider:"configured",id:"sol",api:"test",reasoning:true,input:["text","image"],maxTokens:1000,contextWindow:10000};
  const provider=id=>({id,enabled:true,binding:{provider:model.provider,model_id:model.id,thinking:"high",fingerprint:"pin"}});
  const settings={providers:[provider("pi-reviewer"),provider("explicit-reviewer")],routing:{version:1,selection_mode:"automatic",routes:{review:{provider_id:"pi-reviewer",role:"reviewer"}}}};
  const snapshot={project:{projectId:"project"},lessonPlans:[{lessonPlanId:"lesson",week:1,session:1,materialIds:[]}],decks:[],teacherNotes:[],assignments:[],materials:[]};
  const dependency={
    "node:crypto":crypto,"node:fs/promises":fs,"node:path":paths,
    "@earendil-works/pi-coding-agent":{getAgentDir:()=>agent},
    "./course-workflow-domain":{createCourseWorkflowDomain:options=>{lastDomainOptions=options;return {binding:{},contracts:[],contextBinding:()=>({sha256:"c".repeat(64)})};},courseWorkflowToolContracts:()=>[],COURSE_WORKFLOW_TOOL_IDENTITIES:{}},
    "./course-builder-service":{getCourseBuilderHost:()=>({getSnapshotForSession:()=>snapshot,listCoverageCheckpoints:()=>[]}),courseBuilderSessionCwd:async()=>cwd},
    "./course-builder-revisions":{},"./chat-attachments":{},"./course-builder-assignment-assets":{},"./course-builder-material-library":{},"./course-page-repair-admission":pageRepairAdmission,"./atomic-file":atomicFile,
    "./course-workflow-launch-state":launchState,"./course-production-policy":policy,"./course-workflow-quality-retention":{},
    "./course-workflow-quality-selection":{prepareCourseWorkflowQualityBinding:async(_session,_cwd,selection)=>{bindings++;return {...await quality.resolveCourseWorkflowQualityBinding(selection,{project:cwd,domain:"course-builder"},{settings:async()=>{settingsReads++;return settings;},model:()=>model,fingerprint:async()=>"pin",signal:()=>null}),evolutionContext:{project:cwd,domain:"course-builder"}};}},
    "pi-caw/core/workflow-store.mjs":{WorkflowStore},"pi-caw/lib/settings.mjs":cawSettings,
  };
  const compiled=ts.transpileModule(await readFile(new URL("./course-workflow-tasks.ts",import.meta.url),"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,taskModule={exports:{}};
  vm.runInNewContext(compiled,{module:taskModule,exports:taskModule.exports,console,Buffer,structuredClone,process:{env:{PI_CAW_DIR:caw}},require:id=>{assert.ok(id in dependency,`unexpected task dependency ${id}`);return dependency[id];}});
  const api=taskModule.exports;api.registerCourseWorkflowControl("session",async operation=>{if(operation==="run")dispatches++;assert.equal(operation,"list");return [{id:"course-production",status:selectedRevision===legacy?"draft":"ready",enabled:selectedRevision!==legacy,revision_hash:selectedRevision,validation:{valid:true}}];});
  const input={productAction:"course-beamer-deck",target:{lessonId:"lesson"},task:"Generate the requested slides."};
  const prepared=await api.prepareCourseWorkflowTask("session",input),record=JSON.parse(await readFile(join(cwd,".pi/course-workflow-host/project",prepared.taskId,"host-task.json"),"utf8"));
  assert.deepEqual(record.selection,{source:"routing.routes.review",providerId:"pi-reviewer",workflowRevision:gated});assert.equal(record.qualityReviewer.id,"sol");assert.match(record.qualityReviewer.modelSha256,/^[a-f0-9]{64}$/u);assert.equal(record.qualityReviewer.thinkingLevel,"high");assert.equal(lastDomainOptions.qualityReviewer.id,"sol");assert.equal(settingsReads,1);assert.equal(record.runId,undefined);
  selectedRevision=legacy;await api.prepareCourseWorkflowTask("session",input);assert.equal(settingsReads,1);assert.equal(lastDomainOptions.qualityReviewer,undefined);
  selectedRevision="f".repeat(64);await api.prepareCourseWorkflowTask("session",{...input,productAction:"course-lesson-plan"});assert.equal(settingsReads,1);
  await api.prepareCourseWorkflowTask("session",{...input,qualityReview:{providerId:"explicit-reviewer"}});assert.equal(settingsReads,2);assert.equal(lastDomainOptions.qualityReviewer.id,"sol");
  const trusted={provider:"trusted",id:"trusted-model",thinkingLevel:"high",modelSha256:"a".repeat(64)};await api.prepareCourseWorkflowTask("session",{...input,qualityReviewer:trusted});assert.equal(settingsReads,2);assert.equal(lastDomainOptions.qualityReviewer.id,"trusted-model");
  selectedRevision=gated;settings.routing={};const before=await readdir(join(cwd,".pi/course-workflow-host/project"));
  await assert.rejects(api.prepareCourseWorkflowTask("session",input),/automatic.*review route/u);assert.deepEqual(await readdir(join(cwd,".pi/course-workflow-host/project")),before);assert.equal(dispatches,0);assert.equal(settingsReads,3);assert.equal(bindings,3);
});

test("public launch checks the exact catalog revision in custom CAW storage before preflight, intent or model dispatch", { timeout: 30000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "course-quality-admission-"));
  const saved = Object.fromEntries(["PI_CAW_DIR", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR", "PI_LEARNING_HARNESS_DIR"].map(key => [key, process.env[key]]));
  Object.assign(process.env, { PI_CAW_DIR: join(root, "custom-caw"), PI_CODING_AGENT_DIR: join(root, "agent"), PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"), PI_LEARNING_HARNESS_DIR: join(root, "harness") });
  let release, taskId;
  t.after(async () => {
    release?.();
    globalThis.__piCourseWorkflowTasks?.delete(taskId);
    globalThis.__piLearningHarness?.close(); globalThis.__piLearningHarness = undefined;
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  });
  const bundle = (await readBundledDomainWorkflows()).find(entry => entry.id === "course-production");
  const { snapshot: source } = validatePortableWorkflowPackage(JSON.parse(await readFile(bundle.packagePath, "utf8")));
  // Admission only needs verified graph metadata; deliberately provide no resource objects.
  const writeRevision = async snapshot => {
    delete snapshot.revision_hash;
    const revision = revisionHash(snapshot), pack = join(process.env.PI_CAW_DIR, "workflows", "wf-course-production.pack");
    await mkdir(join(pack, "revisions"), { recursive: true });
    await writeFile(join(pack, "revisions", `${revision}.json`), JSON.stringify(snapshot));
    await writeFile(join(pack, "workflow.json"), JSON.stringify({ ...snapshot, revision_hash: revision }));
    return revision;
  };
  const legacy = structuredClone(source);
  for (const node of legacy.workflow.nodes) if (node.executor?.tool === "course_artifact_review") node.executor.tool = "course_artifact_compile";
  const legacyRevision = await writeRevision(legacy);
  const gated = structuredClone(source);
  const tool = gated.workflow.nodes.find(node => node.executor?.kind === "tool" && node.executor.tool === "course_artifact_compile");
  assert.ok(tool); tool.executor.tool = "course_artifact_review";
  const gatedRevision = await writeRevision(gated);
  const reviewer = { provider: "explicit-provider", id: "explicit-model", thinkingLevel: "high", modelSha256: "a".repeat(64) };
  await assertCourseWorkflowQualityAdmission(legacyRevision, "deck", undefined); // Head is gated; exact older nongated pin remains allowed.
  await assertCourseWorkflowQualityAdmission(gatedRevision, "deck", reviewer);
  await assert.rejects(assertCourseWorkflowQualityAdmission(gatedRevision, "deck", { ...reviewer, modelSha256: undefined }), { code: "COURSE_QUALITY_REVIEWER_REQUIRED" });
  await assert.rejects(assertCourseWorkflowQualityAdmission("f".repeat(64), "deck", reviewer), { code: "ENOENT" });
  for (const kind of ["semester", "lesson", "analysis", "rmd", "teacher-notes", "assignment-plan", "assignment-artifacts", "html", "bundle", "checkpoint"])
    await assertCourseWorkflowQualityAdmission(gatedRevision, kind, undefined);

  const cwd = join(root, "course"); await mkdir(cwd);
  const manager = SessionManager.create(cwd, process.env.PI_CODING_AGENT_SESSION_DIR), sessionId = manager.getSessionId();
  await mkdir(dirname(manager.getSessionFile()), { recursive: true });
  await writeFile(manager.getSessionFile(), `${JSON.stringify(manager.getHeader())}\n`); cacheSessionPath(sessionId, manager.getSessionFile());
  const host = getLearningHarness().courseBuilder, project = host.createProject(createDefaultCourseBuilderProject()); host.bindSession(sessionId, project.projectId);
  taskId = randomUUID();
  const record = { version: 1, sessionId, cwd, projectId: project.projectId, taskId, taskDirectory: join(cwd, ".pi", "course-builder", project.projectId, "workflow-tasks", taskId), workflowId: "course-production", productAction: "course-beamer-deck", kind: "deck", production: { action: "course-beamer-deck", operation: "new", bindingSha256: "b".repeat(64) }, target: { lessonId: "selected-lesson" }, materialIds: [], task: "Prepare the requested deck.", createdAt: new Date().toISOString() };
  let revision = gatedRevision, preflights = 0, runDispatches = 0;
  const domain = { binding: {}, registry: { course_task_context: { execute: async () => { preflights++; throw new Error("ADMITTED_TO_PREFLIGHT"); } } } };
  (globalThis.__piCourseWorkflowTasks ??= new Map()).set(taskId, { record, domain });
  release = registerCourseWorkflowControl(sessionId, async operation => {
    if (operation === "list") return [{ id: "course-production", status: "ready", enabled: true, revision_hash: revision, validation: { valid: true } }];
    if (operation === "run") runDispatches++;
    throw new Error(`Unexpected control operation ${operation}`);
  });
  await assert.rejects(startCourseWorkflowTask(sessionId, taskId), error => {
    assert.equal(error.code, "COURSE_QUALITY_REVIEWER_REQUIRED");
    assert.match(error.message, /qualityReview\.providerId.*existing enabled, bound reviewer Provider/u);
    assert.equal(error.details.revision_hash, gatedRevision); return true;
  });
  assert.equal(preflights, 0); assert.equal(runDispatches, 0); assert.equal(record.runId, undefined); assert.equal(record.startState, undefined);
  record.qualityReviewer = reviewer;
  await assert.rejects(startCourseWorkflowTask(sessionId, taskId), /ADMITTED_TO_PREFLIGHT/u);
  delete record.qualityReviewer; revision = legacyRevision;
  await assert.rejects(startCourseWorkflowTask(sessionId, taskId), /ADMITTED_TO_PREFLIGHT/u);
  revision = gatedRevision; record.kind = "semester"; record.productAction = "course-semester-plan";
  record.production.action = record.productAction; record.target = { course: true };
  await assert.rejects(startCourseWorkflowTask(sessionId, taskId), /ADMITTED_TO_PREFLIGHT/u);
  assert.equal(preflights, 3); assert.equal(runDispatches, 0);
});
