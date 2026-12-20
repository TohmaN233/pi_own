import assert from "node:assert/strict";
import test from "node:test";
import {mkdtemp,mkdir,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url,{tsconfigPaths:true});
const {resolveCourseWorkflowQualitySelection,resolveCourseWorkflowQualityBinding,parseCourseWorkflowQualitySelection,readConfiguredCourseReviewProviders}=await jiti.import("./course-workflow-quality-selection.ts");
const {createCourseBuilderExtension}=await jiti.import("./course-builder-extension.ts");
const model={provider:"configured",id:"sol",api:"test",reasoning:true,input:["text","image"],maxTokens:1000,contextWindow:10000};
const context={project:"project",domain:"course-builder"};
const feedback="不要把 seed 写在课件里，保留未回答的结尾问题。";
test("reads the active custom PI_CAW_DIR using the plugin resolver",async t=>{
  const root=await mkdtemp(join(tmpdir(),"course-review-selection-")),custom=join(root,"custom-caw");
  t.after(async()=>{assert(resolve(root).startsWith(resolve(tmpdir())));await rm(root,{recursive:true,force:true});});
  await mkdir(custom);
  const provider={id:"custom-reviewer",name:"Existing reviewer",enabled:true,binding:{provider:"configured",model_id:"sol",thinking:"high",fingerprint:"pin"}};
  await writeFile(join(custom,"settings.json"),JSON.stringify({schema_version:1,providers:[provider],roles:[],routing:{}}));
  assert.deepEqual(await readConfiguredCourseReviewProviders(join(root,"unused-agent"),{PI_CAW_DIR:custom}),[provider]);
});
function fixture(changes={}){
  const calls=[];
  const signal={id:"human-1",kind:"human_correction",context,note:feedback};
  const deps={providers:async()=>{calls.push("settings");return [{id:"pi-reviewer",binding:{provider:model.provider,model_id:model.id,thinking:"high",fingerprint:"configured-fingerprint"}}];},
    model:()=>model,fingerprint:async()=>"configured-fingerprint",signal:id=>{calls.push(id);return signal;},...changes};
  return {deps,calls,signal};
}

function routedFixture(changes={}){
  const f=fixture(changes),settings={providers:[{id:"pi-reviewer",enabled:true,binding:{provider:model.provider,model_id:model.id,thinking:"high",fingerprint:"configured-fingerprint"}}],routing:{version:1,selection_mode:"automatic",routes:{review:{provider_id:"pi-reviewer",role:"reviewer"}}}};
  return {...f,settings,dependencies:{...f.deps,settings:async()=>{f.calls.push("settings");return settings;}}};
}
test("configured automatic review route resolves one settings snapshot without choosing a model",async()=>{
  const f=routedFixture();
  const result=await resolveCourseWorkflowQualityBinding(undefined,context,f.dependencies);
  assert.equal(result.reviewer.id,model.id);assert.deepEqual(result.selection,{source:"routing.routes.review",providerId:"pi-reviewer"});
  assert.deepEqual(f.calls,["settings"]);
});
test("explicit reviewer selection overrides routing and retains correction IDs",async()=>{
  const f=routedFixture();f.settings.routing={};
  const result=await resolveCourseWorkflowQualityBinding({providerId:"pi-reviewer",constraintReferences:[{signalId:"human-1"}]},context,f.dependencies);
  assert.equal(result.reviewer.teacherConstraints[0].feedback,feedback);assert.deepEqual(result.selection,{source:"explicit",providerId:"pi-reviewer"});
  assert.deepEqual(f.calls,["settings","human-1"]);
});
test("configured route errors and ineligible bindings fail without an alternate reviewer",async()=>{
  for(const routing of [{},{version:1,selection_mode:"fixed",routes:{review:{provider_id:"pi-reviewer"}}},{version:1,selection_mode:"automatic",routes:{review:{provider_id:""}}}]){
    const f=routedFixture();f.settings.routing=routing;
    await assert.rejects(resolveCourseWorkflowQualityBinding(undefined,context,f.dependencies),/automatic.*review route/u);assert.deepEqual(f.calls,["settings"]);
  }
  for(const change of [{fingerprint:async()=>"stale"},{model:()=>({...model,input:["text"]})},{model:()=>({...model,id:"gpt-astra"})},{model:()=>({...model,id:"gpt-luna"})}]){
    const f=routedFixture(change);await assert.rejects(resolveCourseWorkflowQualityBinding(undefined,context,f.dependencies),/stale|vision|Astra|max/u);assert.deepEqual(f.calls,["settings"]);
  }
  for(const providers of [[],[{id:"pi-reviewer",enabled:false,binding:{provider:model.provider,model_id:model.id,thinking:"high",fingerprint:"configured-fingerprint"}}],[{id:"pi-reviewer",enabled:true,binding:null}]]){
    const f=routedFixture();f.settings.providers=providers;
    await assert.rejects(resolveCourseWorkflowQualityBinding(undefined,context,f.dependencies),/missing|disabled|unbound/u);assert.deepEqual(f.calls,["settings"]);
  }
});
test("resolves configured reviewer and exact correction references while retaining full negative meaning",async()=>{
  const f=fixture();
  const result=await resolveCourseWorkflowQualitySelection({providerId:"pi-reviewer",constraintReferences:[{signalId:"human-1",excerpt:"seed"}]},context,f.deps);
  assert.equal(result.provider,model.provider);assert.equal(result.id,model.id);assert.equal(result.thinkingLevel,"high");
  assert.match(result.modelSha256,/^[a-f0-9]{64}$/u);
  assert.deepEqual(result.teacherConstraints,[{signalId:"human-1",feedback,focusExcerpt:"seed"}]);
  assert.deepEqual(f.calls,["settings","human-1"]);
});
test("rejects stale or unsupported reviewer configuration without implicit replacement",async()=>{
  for(const [change,pattern] of [[{fingerprint:async()=>"changed"},/stale/u],[{model:()=>({...model,input:["text"]})},/vision/u],[{model:()=>({...model,id:"gpt-astra"})},/Astra/u],[{model:()=>({...model,id:"gpt-luna"})},/max/u],[{providers:async()=>[]},/missing/u]]){
    await assert.rejects(resolveCourseWorkflowQualitySelection({providerId:"pi-reviewer"},context,fixture(change).deps),pattern);
  }
  const badThinking=fixture({providers:async()=>[{id:"pi-reviewer",binding:{provider:model.provider,model_id:model.id,thinking:"invented-level",fingerprint:"configured-fingerprint"}}]});
  await assert.rejects(resolveCourseWorkflowQualitySelection({providerId:"pi-reviewer"},context,badThinking.deps),/unsupported/u);
});
test("rejects agent-authored, cross-context, duplicated or altered teacher feedback",async()=>{
  for(const [selection,change,pattern] of [
    [{providerId:"pi-reviewer",teacherConstraints:[{feedback:"invented"}]},{},/Invalid/u],
    [{providerId:"pi-reviewer",constraintReferences:[{signalId:"human-1"}]},{signal:()=>({...fixture().signal,kind:"agent_hypothesis"})},/human correction/u],
    [{providerId:"pi-reviewer",constraintReferences:[{signalId:"human-1"}]},{signal:()=>({...fixture().signal,context:{...context,project:"other"}})},/another/u],
    [{providerId:"pi-reviewer",constraintReferences:[{signalId:"human-1",excerpt:"invented"}]},{},/verbatim/u],
    [{providerId:"pi-reviewer",constraintReferences:[{signalId:"human-1"},{signalId:"human-1"}]},{},/distinct/u],
  ])await assert.rejects(resolveCourseWorkflowQualitySelection(selection,context,fixture(change).deps),pattern);
  assert.throws(()=>parseCourseWorkflowQualitySelection({providerId:"pi-reviewer",constraintReferences:Array.from({length:9},(_,i)=>({signalId:String(i)}))}),/Invalid/u);
});
test("native workflow_prepare forwards only configured reviewer selection and source IDs",async()=>{
  const tools=[],captured=[];
  const pi={events:{on:()=>()=>{}},on(){},registerTool:tool=>tools.push(tool)};
  const integration={registry:()=>({}),restore:async()=>{},prepare:async(s,input)=>{captured.push({s,input});return {taskId:"task"};}};
  createCourseBuilderExtension(()=>({}),async()=>{},integration)(pi);
  const selection={providerId:"pi-reviewer",constraintReferences:[{signalId:"human-1"}]};
  const tool=tools.find(t=>t.name==="course_builder");
  const result=await tool.execute("id",{action:"workflow_prepare",spec:{productAction:"course-beamer-deck",lessonId:"lesson",task:"create",qualityReview:selection}},undefined,undefined,{sessionManager:{getSessionId:()=>"session"},isIdle:()=>true});
  assert.equal(result.details.action,"workflow_prepare");assert.deepEqual(captured[0].input.qualityReview,selection);
  await assert.rejects(tool.execute("id",{action:"workflow_prepare",spec:{productAction:"course-beamer-deck",lessonId:"lesson",task:"create",qualityReview:{...selection,teacherConstraints:[]}}},undefined,undefined,{sessionManager:{getSessionId:()=>"session"},isIdle:()=>true}),/Invalid workflow_prepare/u);
});
