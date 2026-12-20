import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { createCourseRmdFigureCapture, importCourseRmdFigures } = await jiti.import("./course-workflow-rmd-assets.ts");
const { CourseBuilderHost } = await jiti.import("../../../packages/course-builder-host/src/index.ts");
const { createCourseWorkflowDomain } = await jiti.import("./course-workflow-domain.ts");
const run = promisify(execFile);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function fixture(t) {
  const taskDirectory = await mkdtemp(join(tmpdir(), "course-rmd-assets-"));
  const database = new DatabaseSync(":memory:");
  const host = new CourseBuilderHost(database);
  const project = host.createProject({courseId:"rmd-figures",title:"Figures",weeks:1,sessionsPerWeek:1,minutesPerSession:50,audience:"Students",language:"English",goals:["Read figures"],beamerProfile:{aspectRatio:"169",fontSize:11,theme:"default",author:"Teacher",institute:"",language:"English",overlayPolicy:"allow",referencesPolicy:"optional",backupSlides:0,speakerNotes:false,preamble:null}});
  const sessionId = "rmd-session";
  host.bindSession(sessionId, project.projectId);
  const semester = host.saveSemesterPlan(sessionId,{title:"Semester",rationale:"Fixture",sessions:[{week:1,session:1,title:"Figures",objectives:["Read figures"],prerequisites:[],topics:["Plots"],materialIds:[],activities:[],understandingEvidence:[],assessment:null,homework:null,courseGoalsCovered:["Read figures"],revisits:[],visualOpportunities:[]}]},0);
  host.reviewSemesterPlan(sessionId,semester.semesterPlanId,1,"approve","Fixture");
  const lesson = host.saveLessonPlan(sessionId,{week:1,session:1,title:"Figures",objectives:["Read figures"],prerequisites:[],misconceptions:[],segments:[{minutes:20,title:"Plot",teacherAction:"Ask",learnerAction:"Explain",checkForUnderstanding:"Describe"}],examples:[],exercises:[],materialIds:[],visualRequests:[],notes:[]},0,1);
  const sourcePath = join(taskDirectory,"source.Rmd");
  await writeFile(sourcePath,"# Figure\n");
  const spec = {taskDirectory,manifestPath:join(taskDirectory,"figures.json"),sourcePath,sourceHash:sha(await readFile(sourcePath)),executionId:"execution-1",projectId:project.projectId,lessonPlanId:lesson.lessonPlanId,sessionId,expectedProjectRevision:host.getProject(project.projectId).revision};
  t.after(async()=>{database.close();await rm(taskDirectory,{recursive:true,force:true});});
  return {host,spec};
}

async function manifest(spec, figures) {
  await writeFile(spec.manifestPath,JSON.stringify({version:1,projectId:spec.projectId,lessonPlanId:spec.lessonPlanId,executionId:spec.executionId,sourcePath:spec.sourcePath,sourceHash:spec.sourceHash,figures}));
}

test("batch imports exact declared figure bytes once with durable source and execution provenance",async(t)=>{
  const {host,spec}=await fixture(t);
  const bytes=Buffer.from("%PDF-1.7\nfixture\n%%EOF\n");
  const path=join(spec.taskDirectory,"figure.pdf");
  await writeFile(path,bytes);
  await manifest(spec,[{path,sha256:sha(bytes)}]);
  const first=await importCourseRmdFigures(host,spec);
  assert.equal(first.length,1);
  assert.equal(first[0].sourceHash,`sha256:${sha(bytes)}`);
  assert.equal(first[0].provenance.sourceHash,`sha256:${spec.sourceHash}`);
  assert.equal(first[0].executionId,spec.executionId);
  assert.deepEqual(Buffer.from(host.getMaterialBytes(spec.sessionId,first[0].materialId)),bytes);
  const again=await importCourseRmdFigures(host,spec);
  assert.equal(again[0].materialId,first[0].materialId);
  assert.equal(again[0].replay,true);
  assert.equal(host.getSnapshotForSession(spec.sessionId).materials.length,1);
});

test("captures real knitr PDF and PNG paths while preserving a source plot hook and fig.process",async(t)=>{
  const rscript=process.env.PI_RSCRIPT_PATH??"C:/Program Files/R/R-4.5.1/bin/Rscript.exe";
  await access(rscript);
  const {host,spec}=await fixture(t);
  const source=['```{r setup, include=FALSE}', 'knitr::opts_chunk$set(fig.path="custom/", fig.process=function(path) { file.copy(path,paste0(path,".copy")); path })', 'old_plot <- knitr::knit_hooks$get("plot")', 'knitr::knit_hooks$set(plot=function(x, options) paste0(old_plot(x,options), "<!--custom plot-->"))', '```', '```{r realpdf, dev="pdf"}', 'plot(1:3, c(2,1,4))', '```', '```{r realpng, dev="png"}', 'plot(1:3, c(4,1,2))', '```', '```{r multidevice, dev=c("pdf","png"), fig.show="hide"}', 'plot(1:3)', '```'].join("\n");
  await writeFile(spec.sourcePath,source);
  spec.sourceHash=sha(source);
  const capture=createCourseRmdFigureCapture(spec);
  const quote=(s)=>JSON.stringify(s.replaceAll("\\","/"));
  const output=join(spec.taskDirectory,"output.md");
  const runner=join(spec.taskDirectory,"runner.R");
  await writeFile(runner,`setwd(${quote(spec.taskDirectory)}); ${capture.prefix}\nknitr::knit(${quote(spec.sourcePath)},output=${quote(output)},quiet=TRUE,envir=new.env());\n${capture.suffix}`);
  await run(rscript,["--vanilla",runner],{cwd:spec.taskDirectory,timeout:30000,maxBuffer:1024*1024});
  const observed=JSON.parse(await readFile(spec.manifestPath,"utf8"));
  assert.equal(observed.figures.length,4);
  assert.ok(observed.figures.some(f=>f.path.endsWith("realpdf-1.pdf")));
  assert.ok(observed.figures.some(f=>f.path.endsWith("realpng-1.png")));
  assert.match(await readFile(output,"utf8"),/<!--custom plot-->/);
  for(const figure of observed.figures) {
    assert.equal(figure.sha256,sha(await readFile(figure.path)));
    await access(`${figure.path}.copy`);
  }
  const imported=await importCourseRmdFigures(host,spec);
  assert.deepEqual(imported.map(f=>f.extension).sort(),["pdf","pdf","png","png"]);
  assert.equal(host.getProject(spec.projectId).revision,spec.expectedProjectRevision+1);
});

test("rejects manifest binding, content, type and confinement violations before any import",async(t)=>{
  const {host,spec}=await fixture(t);
  const path=join(spec.taskDirectory,"figure.pdf");
  const bytes=Buffer.from("%PDF-1.7\nfixture\n%%EOF\n");
  await writeFile(path,bytes);
  const figures=[{path,sha256:sha(bytes)}];
  await manifest(spec,figures);
  for(const patch of [{projectId:"other"},{lessonPlanId:"other"},{executionId:"other"}]) {
    await assert.rejects(importCourseRmdFigures(host,{...spec,...patch}));
  }
  await manifest(spec,[{path,sha256:"0".repeat(64)}]);
  await assert.rejects(importCourseRmdFigures(host,spec),/hash/i);
  await writeFile(path,"unrecognized bytes");
  await manifest(spec,[{path,sha256:sha("unrecognized bytes")}]);
  await assert.rejects(importCourseRmdFigures(host,spec),/PNG|JPEG|PDF/);
  const outside=join(spec.taskDirectory,"..",`escape-${crypto.randomUUID()}.pdf`);
  await writeFile(outside,bytes);
  t.after(()=>rm(outside,{force:true}));
  await manifest(spec,[{path:outside,sha256:sha(bytes)}]);
  await assert.rejects(importCourseRmdFigures(host,spec),/outside|escape/i);
  await manifest(spec,figures);
  await assert.rejects(importCourseRmdFigures(host,{...spec,sourceHash:"0".repeat(64)}),/source|hash/i);
  assert.equal(host.getSnapshotForSession(spec.sessionId).materials.length,0);
});

test("does not discover undeclared assets and honors the authorization boundary",async(t)=>{
  const {host,spec}=await fixture(t);
  await mkdir(join(spec.taskDirectory,"unlisted"));
  await writeFile(join(spec.taskDirectory,"unlisted","other.pdf"),"%PDF-1.7\n");
  await manifest(spec,[]);
  assert.deepEqual(await importCourseRmdFigures(host,spec),[]);
  await assert.rejects(importCourseRmdFigures(host,{...spec,assertActive(){throw new Error("cancelled");}}),/cancelled/);
  assert.equal(host.getSnapshotForSession(spec.sessionId).materials.length,0);
});

test("validates the entire batch and rechecks source and binding after authorization",async(t)=>{
  const {host,spec}=await fixture(t);
  const path=join(spec.taskDirectory,"figure.pdf");
  const bytes=Buffer.from("%PDF-1.7\nfixture\n%%EOF\n");
  await writeFile(path,bytes);
  await manifest(spec,[{path,sha256:sha(bytes)},{path:"missing.png",sha256:sha(bytes)}]);
  await assert.rejects(importCourseRmdFigures(host,spec));
  assert.equal(host.getSnapshotForSession(spec.sessionId).materials.length,0);
  await manifest(spec,[{path,sha256:sha(bytes)}]);
  await assert.rejects(importCourseRmdFigures(host,{...spec,assertActive:()=>writeFile(spec.sourcePath,"changed source")}),/source changed/i);
  assert.equal(host.getSnapshotForSession(spec.sessionId).materials.length,0);
});

test("same source/figure identity replays across executions without overwriting original provenance",async(t)=>{
  const {host,spec}=await fixture(t);
  const path=join(spec.taskDirectory,"figure.jpg");
  const bytes=Buffer.from([255,216,255,224,0,16,255,217]);
  await writeFile(path,bytes);
  await manifest(spec,[{path,sha256:sha(bytes)}]);
  const [first]=await importCourseRmdFigures(host,spec);
  const next={...spec,executionId:"execution-2",expectedProjectRevision:first.projectRevision};
  await manifest(next,[{path,sha256:sha(bytes)}]);
  const [replayed]=await importCourseRmdFigures(host,next);
  assert.equal(replayed.materialId,first.materialId);
  assert.equal(replayed.replay,true);
  assert.equal(replayed.executionId,"execution-2");
  assert.equal(host.getMaterial(spec.sessionId,first.materialId).metadata.provenance.executionId,"execution-1");
});

test("rejects canonical path escapes through directory links",async(t)=>{
  const {host,spec}=await fixture(t);
  const outside=await mkdtemp(join(tmpdir(),"course-rmd-outside-"));
  t.after(()=>rm(outside,{recursive:true,force:true}));
  const bytes=Buffer.from("%PDF-1.7\nfixture\n%%EOF\n");
  await writeFile(join(outside,"figure.pdf"),bytes);
  const link=join(spec.taskDirectory,"linked");
  await symlink(outside,link,process.platform==="win32"?"junction":"dir");
  await manifest(spec,[{path:join(link,"figure.pdf"),sha256:sha(bytes)}]);
  await assert.rejects(importCourseRmdFigures(host,spec),/escaped/i);
  assert.equal(host.getSnapshotForSession(spec.sessionId).materials.length,0);
});

test("rejects Assignment scope at entry and after authorization",async(t)=>{
  const {host,spec}=await fixture(t);
  const path=join(spec.taskDirectory,"figure.pdf");
  const bytes=Buffer.from("%PDF-1.7\nfixture\n%%EOF\n");
  await writeFile(path,bytes);
  await manifest(spec,[{path,sha256:sha(bytes)}]);
  const assignment=host.createAssignment(spec.sessionId,{title:"Homework",brief:"Isolated scope"});
  spec.expectedProjectRevision=host.getProject(spec.projectId).revision;
  host.setAgentAssignmentScope(spec.sessionId,assignment.assignmentId);
  await assert.rejects(importCourseRmdFigures(host,spec),/Assignment/);
  host.setAgentAssignmentScope(spec.sessionId,null);
  await assert.rejects(importCourseRmdFigures(host,{...spec,assertActive:()=>host.setAgentAssignmentScope(spec.sessionId,assignment.assignmentId)}),/Assignment/);
  assert.equal(host.getSnapshotForSession(spec.sessionId).materials.length,0);
});

test("real Rmd figure crosses the private ledger into saved deck assets and XeLaTeX compilation",async(t)=>{
  const rscript=process.env.PI_RSCRIPT_PATH??"C:/Program Files/R/R-4.5.1/bin/Rscript.exe";
  const compiler=process.env.PI_TEST_XELATEX_PATH??"C:/texlive/2020/bin/win32/xelatex.exe";
  await access(rscript); await access(compiler);
  const {host,spec}=await fixture(t);
  host.reviewLessonPlan(spec.sessionId,spec.lessonPlanId,1,"approve","Fixture approval");
  const directory=join(spec.taskDirectory,"domain-task");
  await mkdir(join(directory,"sources"),{recursive:true});
  const options={cwd:spec.taskDirectory,taskDirectory:directory,taskId:"rmd-asset-bridge",sessionId:spec.sessionId,target:{lessonId:spec.lessonPlanId},materialIds:[],kind:"deck",production:{action:"course-beamer-deck",operation:"new"},inMemoryFixture:true,getHost:()=>host,trustedExecution:true,rscript,compiler};
  const domain=createCourseWorkflowDomain(options);
  let attempt=0;
  const invoke=(id,input)=>domain.registry[id].execute({input:{taskId:options.taskId,bindingSha256:domain.contextBinding().sha256,...input},context:{run_id:"asset-bridge",node_id:id,attempt_id:String(++attempt),workspace:directory}});
  const source=join(directory,"sources","empirical.Rmd");
  const rmd='```{r observed, dev="pdf"}\nstopifnot(sum(1:3) == 6)\ncat("OBSERVED_SUM=",sum(1:3),"\\n",sep="")\nplot(c(1,2,3),c(2,1,4))\n```\n';
  await writeFile(source,rmd);
  const committed=await invoke("course_artifact_commit",{requestId:"commit-computation",kind:"rmd",files:[{path:"sources/empirical.Rmd",format:"rmd",outputMode:"knit"}]});
  assert.equal(committed.exit_code,0,committed.diagnostic);
  assert.equal(committed.output.product,undefined);
  assert.equal(host.getSnapshotForSession(spec.sessionId).materials.length,0,'internal Rmd commit requires no public material folder or catalog addition');
  const knitted=await invoke("course_artifact_compile",{requestId:"knit-figure",files:committed.output.files});
  assert.equal(knitted.exit_code,0,knitted.diagnostic);
  assert.equal(knitted.output.succeeded,true,JSON.stringify(knitted.output));
  const figure=knitted.output.artifacts[0].generatedAssets[0];
  assert.equal(figure.extension,"pdf");
  assert.match(await readFile(knitted.output.artifacts[0].output.path,"utf8"),/OBSERVED_SUM=6/);
  assert.equal(figure.provenance.sourceHash,`sha256:${sha(rmd)}`);
  const journal=JSON.parse(await readFile(join(spec.taskDirectory,".pi","course-workflow-host",options.taskId,`request-${knitted.output.hostOperationId}.json`),"utf8"));
  assert.deepEqual(journal.output,knitted.output,'review evidence retains the exact executed output and figures');
  const tex=`\\documentclass{beamer}\n\\usepackage{graphicx}\n\\begin{document}\n\\begin{frame}{Observed figure}\n\\includegraphics[width=0.65\\textwidth]{${figure.beamerPath}}\n\\end{frame}\n\\end{document}\n`;
  const path=join(directory,"sources","deck.tex");
  await writeFile(path,tex);
  // A new domain instance must restore the exact Host-private current ledger.
  const resumed=createCourseWorkflowDomain(options);
  const saved=await resumed.registry.course_artifact_commit.execute({input:{taskId:options.taskId,requestId:"deck-with-figure",bindingSha256:resumed.contextBinding().sha256,kind:"deck",path:"sources/deck.tex",title:"Observed result",frameOutline:["Observed figure"]},context:{run_id:"asset-bridge",node_id:"commit",attempt_id:"resumed",workspace:directory}});
  assert.equal(saved.exit_code,0,saved.diagnostic);
  const deck=host.getSnapshotForSession(spec.sessionId).decks[0];
  assert.deepEqual(deck.assetMaterialIds,[figure.materialId]);
  const compiled=await invoke("course_artifact_compile",{requestId:"compile-deck",files:saved.output.files});
  assert.equal(compiled.exit_code,0,compiled.diagnostic);
  assert.equal(compiled.output.succeeded,true,JSON.stringify(compiled.output));
  assert.equal(compiled.output.artifacts[0].pageCount,1);
  assert.match(Buffer.from(await readFile(compiled.output.artifacts[0].output.path)).toString("ascii",0,5),/%PDF-/);
});

test("a successful zero-figure compile replaces the previous task figure ledger",async(t)=>{
  const {host,spec}=await fixture(t);
  host.reviewLessonPlan(spec.sessionId,spec.lessonPlanId,1,"approve","Fixture approval");
  const directory=join(spec.taskDirectory,"zero-task");
  await mkdir(join(directory,"sources"),{recursive:true});
  const options={cwd:spec.taskDirectory,taskDirectory:directory,taskId:"zero-figure-bridge",sessionId:spec.sessionId,target:{lessonId:spec.lessonPlanId},materialIds:[],inMemoryFixture:true,getHost:()=>host,trustedExecution:true,rscript:process.env.PI_RSCRIPT_PATH??"C:/Program Files/R/R-4.5.1/bin/Rscript.exe"};
  const domain=createCourseWorkflowDomain(options);
  let attempt=0;
  const invoke=(id,input)=>domain.registry[id].execute({input:{taskId:options.taskId,bindingSha256:domain.contextBinding().sha256,...input},context:{run_id:"zero-figures",node_id:id,attempt_id:String(++attempt),workspace:directory}});
  for(const [name,rmd,count] of [["has-figure","```{r old, dev='pdf'}\nplot(1:3)\n```\n",1],["no-figure","```{r}\nsum(1:3)\n```\n",0]]) {
    const path=join(directory,"sources",`${name}.Rmd`);
    await writeFile(path,rmd);
    const result=await invoke("course_artifact_compile",{requestId:name,source:{path,sha256:sha(rmd)},format:"rmd"});
    assert.equal(result.exit_code,0,result.diagnostic);
    assert.equal(result.output.succeeded,true,JSON.stringify(result.output));
    assert.equal(result.output.artifacts[0].generatedAssets.length,count);
  }
  await writeFile(join(directory,"sources","deck.tex"),"\\documentclass{beamer}\n\\begin{document}\n\\begin{frame}{Current}No figure.\\end{frame}\n\\end{document}\n");
  const saved=await invoke("course_artifact_commit",{requestId:"without-old-figure",kind:"deck",path:"sources/deck.tex",title:"Current",frameOutline:["Current"]});
  assert.equal(saved.exit_code,0,saved.diagnostic);
  assert.deepEqual(host.getSnapshotForSession(spec.sessionId).decks[0].assetMaterialIds,[]);
});
