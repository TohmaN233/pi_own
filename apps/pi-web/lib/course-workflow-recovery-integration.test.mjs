import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createJiti } from "jiti";
import { revisionHash } from "pi-caw/core/workflow-revisions.mjs";
import { validatePortableWorkflowPackage } from "pi-caw/core/workflow-package.mjs";
import { installPageRepairRoute, ensurePageRepairTermination } from "../../../scripts/course-quality-workflow.mjs";
import { installInterruptedDeckRecovery } from "../../../scripts/course-recovery-workflow.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");
const { cacheSessionPath } = await jiti.import("./session-reader.ts");
const { getLearningHarness } = await jiti.import("./harness-server.ts");
const { createDefaultCourseBuilderProject } = await jiti.import("./course-builder-defaults.ts");
const { prepareCourseWorkflowTask, resumeInterruptedDeckTask, registerCourseWorkflowControl, assertCourseProductionRunScope } = await jiti.import("./course-workflow-tasks.ts");
const sha = value => createHash("sha256").update(value).digest("hex");

test("closed interrupted deck starts one linked recovery Run with a frozen original and scoped repair", { skip: spawnSync("xelatex", ["--version"], { windowsHide:true }).status !== 0, timeout:60000 }, async t => {
  const root=await mkdtemp(join(tmpdir(),"course-interrupted-resume-")), cwd=join(root,"course"), agent=join(root,"agent"), caw=join(root,"caw");
  await mkdir(cwd);
  const names=["PI_CAW_DIR","PI_CODING_AGENT_DIR","PI_CODING_AGENT_SESSION_DIR","PI_LEARNING_HARNESS_DIR","PI_COURSE_BUILDER_TRUSTED_TEX"];
  const oldEnv=Object.fromEntries(names.map(name=>[name,process.env[name]]));
  Object.assign(process.env,{PI_CAW_DIR:caw,PI_CODING_AGENT_DIR:agent,PI_CODING_AGENT_SESSION_DIR:join(root,"sessions"),PI_LEARNING_HARNESS_DIR:join(root,"harness"),PI_COURSE_BUILDER_TRUSTED_TEX:"1"});
  let release;
  t.after(async()=>{
    release?.(); globalThis.__piCourseWorkflowTasks?.clear(); globalThis.__piLearningHarness?.close(); globalThis.__piLearningHarness=undefined;
    for(const name of names) {if(oldEnv[name]===undefined)delete process.env[name];else process.env[name]=oldEnv[name];}
    assert.ok(resolve(root).startsWith(resolve(tmpdir()))); await rm(root,{recursive:true,force:true});
  });
  const bundle=validatePortableWorkflowPackage(JSON.parse(await readFile(new URL("../../../mode-packs/domain-workflows/course-production.workflow.json",import.meta.url),"utf8")));
  const snapshot=structuredClone(bundle.snapshot); delete snapshot.revision_hash;
  if(!snapshot.workflow.nodes.some(node=>node.id==="activity_course_page_repair")) installPageRepairRoute(snapshot.workflow);
  ensurePageRepairTermination(snapshot.workflow); installInterruptedDeckRecovery(snapshot.workflow);
  const revision=revisionHash(snapshot), pack=join(caw,"workflows/wf-course-production.pack");
  await mkdir(join(pack,"revisions"),{recursive:true});
  await writeFile(join(pack,"revisions",`${revision}.json`),JSON.stringify(snapshot));
  await writeFile(join(pack,"workflow.json"),JSON.stringify({...snapshot,revision_hash:revision}));
  const manager=SessionManager.create(cwd,process.env.PI_CODING_AGENT_SESSION_DIR), sessionId=manager.getSessionId();
  await mkdir(dirname(manager.getSessionFile()),{recursive:true}); await writeFile(manager.getSessionFile(),`${JSON.stringify(manager.getHeader())}\n`); cacheSessionPath(sessionId,manager.getSessionFile());
  const host=getLearningHarness().courseBuilder;
  const project=host.createProject({...createDefaultCourseBuilderProject(),courseId:"recovery-fixture",weeks:1,sessionsPerWeek:1,language:"English"});
  host.bindSession(sessionId,project.projectId);
  const semester=host.saveSemesterPlan(sessionId,{title:"Semester",rationale:"Fixture",sessions:[{week:1,session:1,title:"Lesson",objectives:["Explain a chain"],prerequisites:[],topics:["Chains"],materialIds:[],activities:["Discuss"],understandingEvidence:["Explain"],assessment:null,homework:null,courseGoalsCovered:project.goals,revisits:[],visualOpportunities:[]}]},0);
  host.reviewSemesterPlan(sessionId,semester.semesterPlanId,1,"approve","Fixture approval");
  const lesson=host.saveLessonPlan(sessionId,{week:1,session:1,title:"Lesson",objectives:["Explain a chain"],prerequisites:[],misconceptions:[],segments:[{minutes:50,title:"Chain",teacherAction:"Explain",learnerAction:"Discuss",checkForUnderstanding:"Explain"}],examples:[],exercises:[],visualRequests:[],notes:[],materialIds:[]},0,1);
  host.reviewLessonPlan(sessionId,lesson.lessonPlanId,1,"approve","Fixture approval");
  const reviewer={provider:"fixture",id:"sol",thinkingLevel:"high",modelSha256:"a".repeat(64)};
  const original=await prepareCourseWorkflowTask(sessionId,{productAction:"course-beamer-deck",target:{lessonId:lesson.lessonPlanId},materialIds:[],qualityReviewer:reviewer,task:"Make this lesson's deck."});
  const oldTask=globalThis.__piCourseWorkflowTasks.get(original.taskId), oldRun=`run-${randomUUID()}`;
  Object.assign(oldTask.record,{runId:oldRun,startState:"confirmed",workflowRevision:revision});
  await writeFile(join(cwd,".pi/course-workflow-host",project.projectId,original.taskId,"host-task.json"),JSON.stringify(oldTask.record));
  const source=String.raw`\documentclass{beamer}
\newcommand{\accent}[1]{\textcolor{red}{#1}}
\begin{document}
\begin{frame}{One}\accent{Keep}\end{frame}
\end{document}`;
  await writeFile(join(oldTask.record.taskDirectory,"sources/deck.tex"),source);
  const state={run_id:oldRun,main_actor:sessionId,workflow_id:"course-production",inputs:{taskId:original.taskId},permissions:{workspace:oldTask.record.taskDirectory},status:"failed",updated_at:new Date().toISOString(),nodes:{activity_050:{status:"succeeded",output:{result:{requiresNewExecution:false,framePlan:[{title:"One"}]}}},activity_055:{status:"failed",error:{code:"PI_TURN_INCOMPLETE"}}}};
  const inspection={run_id:oldRun,main_actor:sessionId,status:"failed",process_cleaned:false,active_nodes:[],detail:{node_id:"activity_055",error:{code:"PI_TURN_INCOMPLETE"},attempt_id:"attempt-1",session_count:1,attempts:[{id:"attempt-1",status:"failed"}],events:[{kind:"session_state",metadata:{status:"closed"}}],transcript:{pending:false,before:null,messages:[{id:"call",message:{role:"assistant",content:[{type:"toolCall",name:"write_workspace",id:"write-1",input:{path:"sources/deck.tex"}}]}},{id:"receipt",message:{role:"toolResult",toolName:"write_workspace",toolCallId:"write-1",isError:false,content:[{type:"text",text:JSON.stringify({path:"sources/deck.tex",sha256:sha(source)})}]}},{id:"error",message:{role:"assistant",stopReason:"error",content:[]}}]}}};
  let dispatches=0, live;
  release=registerCourseWorkflowControl(sessionId,async(operation,args)=>{
    if(operation==="list")return [{id:"course-production",status:"ready",enabled:true,revision_hash:revision,validation:{valid:true}}];
    if(operation==="inspect_run")return inspection;
    if(operation==="get")return args.run_id===oldRun ? state : live;
    if(operation==="run") {await assertCourseProductionRunScope(sessionId,{...args,workflow:snapshot.workflow});dispatches++;live={run_id:args.run_id,main_actor:sessionId,workflow_id:"course-production",inputs:args.inputs,permissions:{workspace:args.workspace},status:"running",nodes:{}};return {run_id:args.run_id};}
    throw new Error(`Unexpected control operation ${operation}`);
  });
  const resumed=await resumeInterruptedDeckTask(sessionId,original.taskId);
  assert.equal(resumed.startState,"confirmed"); assert.equal(dispatches,1); assert.notEqual(resumed.taskId,original.taskId);
  assert.equal(resumed.recoveryOf.taskId,original.taskId); assert.equal(resumed.recoveryOf.runId,oldRun);
  assert.equal(await readFile(join(oldTask.record.taskDirectory,"sources/deck.tex"),"utf8"),source);
  const candidate=await readFile(join(resumed.workspace,"sources/recovered.tex"),"utf8");
  assert.equal(candidate,source.replace("\\newcommand{\\accent}","\\renewcommand{\\accent}"));
  const repeated=await resumeInterruptedDeckTask(sessionId,original.taskId);
  assert.equal(repeated.taskId,resumed.taskId); assert.equal(repeated.runId,resumed.runId); assert.equal(dispatches,1);
});
