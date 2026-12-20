import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import { improveCourseWorkflow, installPageRepairRoute, ensurePageRepairTermination, COURSE_SLIDE_DESIGN_RESOURCE, COURSE_BEAMER_METHOD_RESOURCES } from './course-quality-workflow.mjs';
import {evaluateExpression} from '../apps/pi-web/node_modules/pi-caw/core/workflow-bindings.mjs';
import {initializeLoops,prepareLoops,settleLoops,validateLoopRegions} from '../apps/pi-web/node_modules/pi-caw/core/workflow-loops.mjs';
import {courseWorkflowToolContracts} from '../apps/pi-web/lib/course-workflow-domain.ts';
import {resolveBindings,bindingPointers} from '../apps/pi-web/node_modules/pi-caw/core/workflow-bindings.mjs';
import {hostToolContractsCompatible,hostToolBindingIssues} from '../apps/pi-web/node_modules/pi-caw/core/execution/host-tool-runner.mjs';
import {validateData} from '../apps/pi-web/node_modules/pi-caw/core/workflow-data-schema.mjs';
import {projectNodeContext} from '../apps/pi-web/node_modules/pi-caw/core/workflow-context-projection.mjs';
import {nodePermissions} from '../apps/pi-web/node_modules/pi-caw/core/workflow-execution-envelope.mjs';
import {createPiToolBroker} from '../apps/pi-web/node_modules/pi-caw/core/execution/program-broker.mjs';
import {assertPageRepairWorkflow} from '../apps/pi-web/lib/course-page-repair-admission.ts';
import {readPinnedResource} from '../apps/pi-web/node_modules/pi-caw/lib/resources.mjs';

function fixture() {
  const names = {start:'start',condition_047:'route',activity_050:'judge slide code need',activity_052:'slide example rmd',activity_053:'commit Rmd',activity_054:'knit',activity_055:'deck new from knit',activity_056:'deck revise from knit',activity_018:'commit deck new',activity_020:'commit deck revised',activity_048:'compile selected',activity_049:'final',activity_013:'lesson new',condition_051:'condition',condition_060:'deck route'};
  const toolIds = new Set(['activity_053','activity_054','activity_018','activity_020','activity_048','activity_049']);
  const nodes=Object.entries(names).map(([id,name])=>({id,name,type:toolIds.has(id)?'tool':id.startsWith('condition')?'condition':'agent',prompt_template:'Original method.',input_bindings:{},resources:[],outputs_schema:{properties:{result:{properties:{needsCode:{type:'boolean'}},required:['needsCode']}}}}));
  const edges=[['condition_051','activity_052','no_code'],['start','condition_047'],['condition_047','activity_050'],['condition_047','activity_013'],['activity_013','activity_048'],['activity_050','condition_051'],['condition_051','activity_052','needs_code'],['activity_052','activity_053'],['activity_053','activity_054'],['activity_054','condition_060'],['condition_060','activity_055','deck_new'],['condition_060','activity_056','deck_revise'],['activity_055','activity_018'],['activity_056','activity_020'],['activity_018','activity_048'],['activity_020','activity_048'],['activity_048','activity_049']].map(([source,target,label],index)=>({id:`edge${index}`,source,target,...(label?{label}:{})}));
  return {workflow:{id:'course-production',status:'ready',nodes,edges,finalization:{node_id:'activity_049'},loops:[{id:'product-repair',entry_node:'condition_047',exit_node:'activity_048',node_ids:nodes.map(n=>n.id).filter(id=>!['start','activity_049'].includes(id)),max_rounds:3,until:{op:'eq',args:[{path:'/nodes/activity_048/output/succeeded'},{value:true}]},feedback_bindings:{compile:'/nodes/activity_048/output'}}]}};
}
test('page repair broker has no write or program execution tools',async t=>{
  const workspace=await mkdtemp(join(tmpdir(),'course-page-broker-'));
  t.after(()=>rm(workspace,{recursive:true,force:true}));
  const broker=await createPiToolBroker({workspace,access:'read_only',allowedPaths:[],runtimeEnvironment:{status:'ready',tools:[]},authorize:async()=>{},onOperation:async()=>{}});
  const names=broker.tools().map(tool=>tool.name);
  assert.ok(names.includes('read_workspace'));
  for(const name of ['write_workspace','mkdir_workspace','run_task_program','run_workspace_program','materialize_workflow_resource']) assert.ok(!names.includes(name),name);
  broker.revoke();
});
test('Host admits the migrated graph only with strict read-only page scope and no program grant',async()=>{
  const bundle=JSON.parse(await readFile(new URL('../mode-packs/domain-workflows/course-production.workflow.json',import.meta.url),'utf8'));
  const graph=structuredClone(bundle.snapshot.workflow),constraints={allowed_paths:['.']};
  if(!graph.nodes.some(node=>node.id==='activity_course_page_repair')) {
    assert.throws(()=>assertPageRepairWorkflow(graph,constraints),/PAGE_REPAIR_WORKFLOW_UNSAFE/);
    installPageRepairRoute(graph);
  }
  ensurePageRepairTermination(graph);
  assert.doesNotThrow(()=>assertPageRepairWorkflow(graph,constraints));
  for(const mutate of [w=>w.requirements.executables.push('node'),w=>w.requirements.mcp_servers.push('unsafe'),w=>{w.nodes.find(n=>n.id==='activity_course_page_repair').access='bounded_write';},w=>{w.nodes.find(n=>n.id==='condition_060').cases.shift();},w=>{w.loops.find(l=>l.id==='product-repair').until={op:'eq',args:[{path:'/nodes/activity_048/output/succeeded'},{value:true}]};},w=>{w.nodes.find(n=>n.id==='activity_049').completion_contract.fail_on_false=[];}]) {
    const changed=structuredClone(graph);mutate(changed);assert.throws(()=>assertPageRepairWorkflow(changed,constraints),/PAGE_REPAIR_WORKFLOW_UNSAFE/);
  }
  assert.throws(()=>assertPageRepairWorkflow(graph,{...constraints,execution_binding:{}}),/PAGE_REPAIR_WORKFLOW_UNSAFE/);
});
test('course migration carries plan into code and deck, retaining original graph and source',()=>{
  const source=fixture(), before=JSON.stringify(source), result=improveCourseWorkflow(source,{'original.md':Buffer.from('original')});
  assert.equal(JSON.stringify(source),before);
  for (const author of result.workflow.nodes.filter(node => node.type === "agent")) {
    assert.equal(author.prompt_template.split("禁止 meta 用语发言，禁止防御性发言").length, 2, author.id);
  }
  assert.equal(result.workflow.edges[0].target,'condition_060');
  assert.equal(source.workflow.edges[0].target,'activity_052');
  const node=id=>result.workflow.nodes.find(n=>n.id===id);
  for(const id of ['activity_052','activity_055','activity_056'])assert.equal(node(id).input_bindings.contentPlan,'/nodes/activity_050/output/result/contentPlan');
  assert.deepEqual(node('activity_050').outputs_schema.properties.result.required,['computations','contentPlan','framePlan','requiresNewExecution']);
  const route=node('condition_051').cases[0].when;
  assert.equal(evaluateExpression(route,{nodes:{activity_050:{output:{result:{computations:[{requirement:'example',expectedEvidence:'actual output'}],requiresNewExecution:true}}}}}),true);
  assert.equal(evaluateExpression(route,{nodes:{activity_050:{output:{result:{computations:[{requirement:'restate the density',expectedEvidence:'printed formula'}],requiresNewExecution:false}}}}}),false);
  assert.equal(evaluateExpression(route,{nodes:{activity_050:{output:{result:{computations:[],requiresNewExecution:true}}}}}),false);
  assert.match(node('activity_050').prompt_template,/notation check, density restatement, or symbol verification/);
  assert.equal(node('activity_050').outputs_schema.properties.result.properties.needsCode,undefined);
  assert.equal(result.workflow.status,'draft');
  assert.match(node('activity_013').prompt_template,/computation requirements/);
  assert.doesNotMatch(node('activity_052').prompt_template,/51222|Dec5|2000/);
  assert.match(result.resources['workflow-assets/references/course-quality.md'].toString(),/unassessed/);
  assert.equal(result.resources['original.md'].toString(),'original');
});

test('frame composition is a required semantic plan consumed directly by computation and both deck writers',()=>{
  const {workflow}=improveCourseWorkflow(fixture(),{}),node=id=>workflow.nodes.find(n=>n.id===id);
  const result={computations:[],requiresNewExecution:false,contentPlan:[{requirement:'Distinguish the null and observed sample',teachingPurpose:'Choose the valid sampling mechanism',expectedEvidence:'Aligned mathematical conditions'}],framePlan:[{title:'Which mechanism?',contentPlanIndexes:[0],focalElement:'The null sampling law',composition:'Place the observed sample on the left and the null generator on the right, align their conditions, then read the connecting comparison from left to right.'}]};
  const schema=node('activity_050').outputs_schema.properties.result;
  validateData(result,schema);
  for(const field of ['framePlan','contentPlan','computations']){const missing=structuredClone(result);delete missing[field];assert.throws(()=>validateData(missing,schema));}
  for(const indexes of [[-1],[.5],[0,0]]){const invalid=structuredClone(result);invalid.framePlan[0].contentPlanIndexes=indexes;assert.throws(()=>validateData(invalid,schema));}
  const missingComposition=structuredClone(result);delete missingComposition.framePlan[0].composition;assert.throws(()=>validateData(missingComposition,schema));
  assert.deepEqual(Object.keys(schema.properties.framePlan.items.properties),['title','contentPlanIndexes','focalElement','composition'],'No pixel DSL, theme or diagram quota enters the frame contract');
  const loops={'slide-code-repair':{feedback:{}},'slide-deck-repair':{feedback:{}}};
  const context={loops,nodes:{activity_050:{output:{result}},activity_054:{output:{succeeded:true,artifacts:[]}}}};
  for(const id of ['activity_052','activity_055','activity_056']){
    assert.equal(node(id).input_bindings.framePlan,'/nodes/activity_050/output/result/framePlan');
    const projected=projectNodeContext(node(id),workflow,context);
    assert.deepEqual(projected.inputs.framePlan,result.framePlan);
    assert.deepEqual(projected.inputs.contentPlan,result.contentPlan);
    assert.deepEqual(projected.inputs.framePlan[0].contentPlanIndexes.map(index=>projected.inputs.contentPlan[index].requirement),['Distinguish the null and observed sample']);
    const missing={loops,nodes:{activity_050:{output:{result:{computations:[],contentPlan:result.contentPlan}}}}};
    assert.throws(()=>projectNodeContext(node(id),workflow,missing),'A missing frame plan must not silently become a pasted content list');
  }
  assert.equal(evaluateExpression(node('condition_051').cases[0].when,context),false,'An intentional text-led symbolic frame does not cause an R execution');
  assert.equal(workflow.edges.find(edge=>edge.source==='condition_051'&&edge.label==='no_code').target,'condition_060');
  for(const n of workflow.nodes.filter(n=>!['activity_052','activity_055','activity_056'].includes(n.id)))assert.equal(n.input_bindings.framePlan,undefined,'Other product branches must not depend on an unexecuted deck planner');
  assert.match(node('activity_050').prompt_template,/exact verified_context\.currentArtifact source at its workspacePath before planning/);
});

test('the complete central design guide reaches each declared strict node through the actual pinned resource reader',async t=>{
  const {workflow,resources}=improveCourseWorkflow(fixture(),{}),source=await readFile(new URL('../docs/course-workflows/methods/slide-design.md',import.meta.url));
  assert(Buffer.from(resources[COURSE_SLIDE_DESIGN_RESOURCE]).equals(source));
  const directory=await mkdtemp(join(tmpdir(),'course-layout-resource-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const object=join(directory,'design.md');await writeFile(object,resources[COURSE_SLIDE_DESIGN_RESOURCE]);
  const sha256=createHash('sha256').update(source).digest('hex');
  const plan={contentPlan:[],computations:[],framePlan:[]},context={loops:{'slide-code-repair':{feedback:{}},'slide-deck-repair':{feedback:{}}},nodes:{activity_050:{output:{result:plan}},activity_054:{output:{succeeded:true}}}};
  for(const id of ['activity_050','activity_055','activity_056','activity_013']){
    const node=workflow.nodes.find(n=>n.id===id),projected=projectNodeContext(node,workflow,context);
    for(const path of [...node.prompt_template.matchAll(/workflow-assets\/references\/[a-z-]+[.]md/gu)].map(match=>match[0]))assert(projected.references.includes(path),`${id} instructs an undeclared resource read: ${path}`);
    assert(projected.references.includes(COURSE_SLIDE_DESIGN_RESOURCE));
    const declared=projected.references.filter(path=>path===COURSE_SLIDE_DESIGN_RESOURCE).map(path=>({path,sha256,object_path:object}));
    const read=await readPinnedResource(declared,{path:COURSE_SLIDE_DESIGN_RESOURCE});
    assert.equal(read.complete,true);assert.equal(read.content,source.toString('utf8'));
    assert.match(read.content,/content-density constraint, not as a page template/);
    assert.match(read.content,/honest text-led page is allowed/);
    assert.match(read.content,/not a rotation quota/);
    await assert.rejects(readPinnedResource(declared,{path:'unlisted-original-SKILL.md'}),{code:'PI_RESOURCE_NOT_DECLARED'});
  }
});

test('role-scoped full upstream methods are actually readable and share the independent-review source pin',async t=>{
  const source=fixture();source.workflow.nodes.push({id:'fixture_bundle',name:'bundle new',type:'agent',prompt_template:'Original bundle method.',resources:[],input_bindings:{},outputs_schema:{type:'object'}});
  const {workflow,resources}=improveCourseWorkflow(source,{}),directory=await mkdtemp(join(tmpdir(),'course-beamer-methods-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const central={};
  for(const [role,path]of Object.entries(COURSE_BEAMER_METHOD_RESOURCES)){
    const bytes=await readFile(new URL(`../docs/course-workflows/methods/beamer-${role}.md`,import.meta.url));
    assert(Buffer.from(resources[path]).equals(bytes));
    const object=join(directory,`${role}.md`);await writeFile(object,bytes);
    central[path]={path,object_path:object,sha256:createHash('sha256').update(bytes).digest('hex'),text:bytes.toString('utf8')};
  }
  const roleMap={activity_050:['planning'],activity_052:['figures'],activity_055:['authoring','figures','verification'],activity_056:['authoring','figures','verification'],activity_013:['planning'],fixture_bundle:['planning','authoring','figures','verification']};
  const context={loops:{'slide-code-repair':{feedback:{}},'slide-deck-repair':{feedback:{}}},nodes:{activity_050:{output:{result:{contentPlan:[],computations:[],framePlan:[]}}},activity_054:{output:{succeeded:true}}}};
  for(const [id,roles]of Object.entries(roleMap)){
    const node=workflow.nodes.find(n=>n.id===id),projected=projectNodeContext(node,workflow,context);
    const paths=projected.references.filter(path=>Object.values(COURSE_BEAMER_METHOD_RESOURCES).includes(path));
    assert.deepEqual(paths,roles.map(role=>COURSE_BEAMER_METHOD_RESOURCES[role]));
    const declared=paths.map(path=>central[path]);
    for(const path of paths){const result=await readPinnedResource(declared,{path});assert.equal(result.complete,true);assert.equal(result.content,central[path].text);}
    for(const role of Object.keys(COURSE_BEAMER_METHOD_RESOURCES).filter(role=>!roles.includes(role)))await assert.rejects(readPinnedResource(declared,{path:COURSE_BEAMER_METHOD_RESOURCES[role]}),{code:'PI_RESOURCE_NOT_DECLARED'});
    assert.equal(node.input_bindings.framePlan===undefined,!['activity_052','activity_055','activity_056'].includes(id));
  }
  assert(!workflow.nodes.find(n=>n.id==='activity_052').resources.includes(COURSE_SLIDE_DESIGN_RESOURCE),'Computation gets its figure method and plan, not the entire author method stack');
  assert.match(resources['workflow-assets/references/course-quality.md'].toString(),/Slide planners and TeX authors read .* when declared for their node/);
  assert.match(resources['workflow-assets/references/course-quality.md'].toString(),/Computation authors instead use the supplied framePlan and their declared .*beamer-figures[.]md/);
  const staticGuide=JSON.parse(await readFile(new URL('../apps/pi-web/lib/course-review-guidance.json',import.meta.url),'utf8'));
  const verification=central[COURSE_BEAMER_METHOD_RESOURCES.verification];
  assert.equal(staticGuide.text,verification.text);assert.equal(staticGuide.sha256,verification.sha256);
  for(const id of ['activity_055','activity_056'])assert.match(workflow.nodes.find(n=>n.id===id).prompt_template,/existing example blank stays unanswered/);
  assert.equal(workflow.nodes.find(n=>n.id==='activity_050').outputs_schema.properties.result.properties.framePlan.items.required.length,4,'Full method integration does not inflate the frame contract');
});

test('exported shared quality guidance carries transferable teaching and figure checks without a lesson-specific statistical rule',()=>{
  const {workflow,resources}=improveCourseWorkflow(fixture(),{}),guide=resources['workflow-assets/references/course-quality.md'].toString();
  for(const content of [/example or model switch, redefine reused symbols by their actual operation and direction/,/what each count counts before showing its numerical value/,/opportunity to work before revealing the worked result/,/explicit page ranges.*per-slide density limits/,/example blank concise while preserving its assumptions/,/nonessential notation or formulas that introduce unexplained prerequisites/,/separate space for axis titles, tick labels and captions/,/exactness or approximation must follow the actual statistic, model and assumptions/,/scoped mathematical reasoning/])assert.match(guide,content);
  assert.doesNotMatch(guide,/studentized|t[_-]statistic|N\(0,|sigmahat|\\hat\{\\sigma\}/i);
  assert.match(guide,/generatedAssets\.beamerPath as the exact literal path directly in \\includegraphics\{\.\.\.\}/);
  assert.match(guide,/compiler supplies these published assets even when no assets folder exists/);
  assert.match(guide,/Do not wrap the path in a macro or IfFileExists check, or fall back to an old, cached or unexecuted figure/);
  for(const id of ['activity_055','activity_056']) {
    const node=workflow.nodes.find(node=>node.id===id);
    assert.ok(node.resources.includes('workflow-assets/references/course-quality.md'));
    assert.match(node.prompt_template,/generatedAssets\.beamerPath as an exact literal includegraphics path supplied by the compiler even without a workspace assets folder/);
    assert.match(node.prompt_template,/no path macro, IfFileExists or old\/cached\/unexecuted fallback/);
    assert.match(node.prompt_template,/missing required asset is an explicit repair error/);
  }
});
test('failed TeX resets only the local deck region while failed Rmd cannot release a deck',()=>{
  const {workflow}=improveCourseWorkflow(fixture(),{});
  assert.equal(validateLoopRegions(workflow),true);
  for(const [loopId,failedExit,retained] of [['slide-code-repair','activity_054',['activity_050']],['slide-deck-repair','activity_course_deck_compile',['activity_050','activity_052','activity_053','activity_054']]]) {
    const state={status:'running',error:null,permissions:{workspace:process.cwd()},inputs:{},parallel:{},nodes:Object.fromEntries(workflow.nodes.map(n=>[n.id,{status:'pending',attempts:[],active_attempt_id:null,output:null,error:null,approval_id:null,approval_round:0}])),edges:Object.fromEntries(workflow.edges.map(e=>[e.id,'pending']))};
    initializeLoops(state,workflow);
    const loop=workflow.loops.find(l=>l.id===loopId),members=new Set(loop.node_ids);
    state.loops['product-repair'].status='running';state.loops['product-repair'].round=1;
    for(const id of retained){state.nodes[id].status='succeeded';state.nodes[id].output={succeeded:true,verified:id};}
    for(const e of workflow.edges.filter(e=>e.target===loop.entry_node&&!members.has(e.source))){state.nodes[e.source].status='succeeded';state.edges[e.id]='selected';}
    const context=()=>({inputs:state.inputs,nodes:Object.fromEntries(Object.entries(state.nodes).map(([id,n])=>[id,{output:n.output}]))});
    prepareLoops(state,workflow,context());
    for(const id of loop.node_ids){state.nodes[id].status='succeeded';state.nodes[id].output={succeeded:id!==failedExit};}
    const preserved=structuredClone(retained.map(id=>state.nodes[id]));
    settleLoops(state,workflow,undefined,context());
    assert.equal(state.loops[loopId].round,2);
    assert.equal(state.loops['product-repair'].round,1);
    assert.equal(state.nodes[loop.entry_node].status,'pending');
    assert.deepEqual(retained.map(id=>state.nodes[id]),preserved);
    for(const e of workflow.edges.filter(e=>e.source===failedExit&&!members.has(e.target)))assert.equal(state.edges[e.id],'pending');
    assert.equal(state.loops[loopId].feedback.compile.succeeded,false);
  }
});
test('migration fails visibly on a different graph instead of fabricating missing routes',()=>{
  assert.throws(()=>improveCourseWorkflow({workflow:{id:'other'}},{}),/existing course/);
  const source=fixture();source.workflow.nodes=source.workflow.nodes.filter(n=>n.id!=='activity_050');
  assert.throws(()=>improveCourseWorkflow(source,{}),/Missing original node/);
});

test('quality gate is explicit, network-capable and preserves author models and exact reviewed delivery',()=>{
  const source=fixture(); source.workflow.nodes.find(n=>n.id==='activity_055').model={provider:'explicit',id:'sol',thinking:'high'};
  assert.throws(()=>improveCourseWorkflow(source,{}, {qualityGate:true}),/explicit current course review/);
  const {workflow}=improveCourseWorkflow(source,{}, {qualityGate:true,toolContracts:courseWorkflowToolContracts()});
  assert.equal(validateLoopRegions(workflow),true);
  const node=id=>workflow.nodes.find(n=>n.id===id), loop=workflow.loops.find(l=>l.id==='slide-deck-repair');
  const pageRepair=node('activity_course_page_repair'), pageCommit=node('activity_course_page_commit');
  assert.equal(pageRepair.access,'read_only'); assert.deepEqual(pageRepair.path_scope,[]);
  assert.deepEqual(nodePermissions(pageRepair,{permissions:{access:'bounded_write',allowed_paths:['.']}}),{access:'read_only',allowed_paths:[]});
  assert.match(pageRepair.prompt_template,/only.*target/i);
  assert.equal(pageCommit.input_bindings.reviewReceipt,'/loops/slide-deck-repair/feedback/review');
  assert.equal(pageCommit.input_bindings.pageRepairs,'/nodes/activity_course_page_repair/output/result/pages');
  assert.ok(loop.node_ids.includes(pageRepair.id)); assert.ok(loop.node_ids.includes(pageCommit.id));
  const repairCase=node('condition_060').cases.find(item=>item.label==='page_repair');
  assert.equal(evaluateExpression(repairCase.when,{loops:{'slide-deck-repair':{feedback:{quality:{pageRepair:{targets:[{page:2}]}}}}}}),true);
  assert.equal(evaluateExpression(repairCase.when,{loops:{}}),false);
  assert.deepEqual(node('activity_055').model,source.workflow.nodes.find(n=>n.id==='activity_055').model);
  assert.equal(workflow.host_tools.find(t=>t.id==='course_artifact_compile').permissions.network,false);
  assert.equal(workflow.host_tools.find(t=>t.id==='course_artifact_review').permissions.network,true);
  assert.equal(loop.exit_node,'activity_course_deck_review');
  const context=output=>({nodes:{activity_course_deck_review:{output}}});
  assert.equal(evaluateExpression(loop.until,context({succeeded:false,repairScope:'deck'})),false,'compile success cannot release an invalid quality review');
  assert.equal(evaluateExpression(loop.until,context({succeeded:true,repairScope:'deck'})),true);
  assert.equal(evaluateExpression(loop.until,context({succeeded:false,repairScope:'code'})),true,'proven computation defects leave the deck loop for upstream product repair');
  assert.equal(evaluateExpression(workflow.loops.find(l=>l.id==='product-repair').until,{nodes:{activity_048:{output:{succeeded:false}}}}),false);
  const final=node('activity_048');
  Object.values(final.input_bindings).forEach(bindingPointers);
  assert.deepEqual(resolveBindings({qualityReview:final.input_bindings.qualityReview},context({succeeded:true,artifacts:[{output:{sha256:'reviewed-pdf'}}]}),{optionalHostInputs:new Set(['qualityReview'])}).qualityReview.artifacts[0].output.sha256,'reviewed-pdf');
  assert.equal(Object.hasOwn(resolveBindings({qualityReview:final.input_bindings.qualityReview},{nodes:{}},{optionalHostInputs:new Set(['qualityReview'])}),'qualityReview'),false,'other product branches retain their own compilation');
  assert.deepEqual(node('activity_055').input_bindings.qualityFeedback,{path:'/loops/slide-deck-repair/feedback/quality',default:{}});
  assert.deepEqual(resolveBindings({qualityFeedback:node('activity_055').input_bindings.qualityFeedback},{loops:{}}).qualityFeedback,{});
  assert.deepEqual(node('activity_049').input_bindings.qualityReview,final.input_bindings.qualityReview);
  for(const id of ['activity_050','activity_052']) {
    const qualityFeedback=node(id).input_bindings.qualityFeedback;
    assert.deepEqual(resolveBindings({qualityFeedback},{loops:{'product-repair':{feedback:{compile:{feedback:{repairTargets:[{scope:'code',executionReference:'generator.Rmd'}],findings:[{code:'WRONG_H0'}]}}}}}}).qualityFeedback.findings,[{code:'WRONG_H0'}]);
    assert.deepEqual(resolveBindings({qualityFeedback},{loops:{}}).qualityFeedback,{});
  }
  assert.equal(node('activity_052').input_bindings.compileFeedback,'/loops/slide-code-repair/feedback');
  assert.match(node('activity_056').prompt_template,/failed TeX near the supplied native diagnostic line numbers and the matching log excerpts/);
  assert.ok(node('activity_049').completion_contract.fail_on_false.includes('succeeded'));
  for(const id of ['activity_053','activity_054','activity_018','activity_020','activity_course_deck_compile','activity_course_deck_review']) assert.equal(node(id).input_bindings.parentRound,'/loops/product-repair/round');
});

test('scored terminal scopes leave both repair loops without iteration and retain their failed quality output',()=>{
  const {workflow}=improveCourseWorkflow(fixture(),{}, {qualityGate:true,toolContracts:courseWorkflowToolContracts()});
  assert.equal(validateLoopRegions(workflow),true);
  for(const scope of ['plan','evidence-unavailable','review-unassessed']) {
    const state={status:'running',error:null,permissions:{workspace:process.cwd()},inputs:{},parallel:{},nodes:Object.fromEntries(workflow.nodes.map(n=>[n.id,{status:'succeeded',attempts:[],active_attempt_id:null,output:{succeeded:true},error:null,approval_id:null,approval_round:0}])),edges:Object.fromEntries(workflow.edges.map(e=>[e.id,'pending']))};
    initializeLoops(state,workflow);
    for(const id of ['product-repair','slide-deck-repair']) {state.loops[id].status='running';state.loops[id].round=1;}
    state.loops['slide-code-repair'].status='accepted';state.loops['slide-code-repair'].round=1;
    const review={succeeded:false,repairScope:scope,qualityReview:{valid:false,quality:scope==='plan'?0.375:null,reportId:'exact-report',reportPath:'/exact/report.json'},feedback:{diagnosticCode:scope==='plan'?'QUALITY_PLAN_REPAIR_REQUIRED':scope==='review-unassessed'?'QUALITY_ASSESSMENT_INVALID':'QUALITY_EVIDENCE_UNAVAILABLE'}};
    state.nodes.activity_course_deck_review.output=structuredClone(review);
    state.nodes.activity_048.status='pending';state.nodes.activity_048.output=null;state.nodes.activity_049.status='pending';state.nodes.activity_049.output=null;
    const context=()=>({inputs:state.inputs,nodes:Object.fromEntries(Object.entries(state.nodes).map(([id,n])=>[id,{output:n.output}]))});
    settleLoops(state,workflow,undefined,context());
    assert.equal(state.loops['slide-deck-repair'].status,'accepted');assert.equal(state.loops['slide-deck-repair'].round,1);
    assert.deepEqual(state.nodes.activity_course_deck_review.output,review);
    state.nodes.activity_048.status='succeeded';state.nodes.activity_048.output=structuredClone(review);
    settleLoops(state,workflow,undefined,context());
    assert.equal(state.loops['product-repair'].status,'accepted');assert.equal(state.loops['product-repair'].round,1);assert.equal(state.nodes.activity_052.status,'succeeded','successful computation never regenerates for missing evidence or frozen plan intervention');
    assert.deepEqual(state.nodes.activity_course_deck_review.output,review,'normal retention still reads the completed review score/report');
    const finalizer=workflow.nodes.find(node=>node.id==='activity_049');
    assert.equal(finalizer.completion_contract.fail_on_false.some(name=>review[name]===false),true,'Host final completion fails the preserved false quality result');
    assert.equal(state.nodes.activity_049.status,'pending','stopping the loops does not accept or deliver an invalid PDF');
  }
});

test('a failed review never restarts planning or code execution outside the page scope',()=>{
  const {workflow}=improveCourseWorkflow(fixture(),{}, {qualityGate:true,toolContracts:courseWorkflowToolContracts()});
  const state={status:'running',error:null,permissions:{workspace:process.cwd()},inputs:{},parallel:{},nodes:Object.fromEntries(workflow.nodes.map(n=>[n.id,{status:'succeeded',attempts:[],active_attempt_id:null,output:{succeeded:true},error:null,approval_id:null,approval_round:0}])),edges:Object.fromEntries(workflow.edges.map(e=>[e.id,'pending']))};
  initializeLoops(state,workflow);
  for(const id of ['product-repair','slide-deck-repair']) {state.loops[id].status='running';state.loops[id].round=1;}
  state.loops['slide-code-repair'].status='accepted';state.loops['slide-code-repair'].round=1;
  const review={succeeded:false,repairScope:'code',qualityReview:{valid:false,quality:0.5,reportId:'code-defect',reportPath:'/exact/code-report.json'},feedback:{repairTargets:[{scope:'code',executionReference:'generator.Rmd'}]}};
  state.nodes.activity_course_deck_review.output=structuredClone(review);state.nodes.activity_048.output=structuredClone(review);state.nodes.activity_049.status='pending';state.nodes.activity_049.output=null;
  const context=()=>({inputs:state.inputs,nodes:Object.fromEntries(Object.entries(state.nodes).map(([id,n])=>[id,{output:n.output}]))});
  settleLoops(state,workflow,undefined,context());
  assert.equal(state.loops['product-repair'].round,1);assert.equal(state.loops['product-repair'].status,'accepted');
  assert.deepEqual(state.loops['product-repair'].rounds[0].nodes.activity_course_deck_review.output,review);
  assert.equal(state.loops['slide-code-repair'].status,'accepted');assert.equal(state.loops['slide-deck-repair'].status,'accepted');
  for(const id of ['activity_050','activity_052','activity_053','activity_054']) assert.equal(state.nodes[id].status,'succeeded');
  assert.ok(workflow.nodes.find(node=>node.id==='activity_049').completion_contract.fail_on_false.includes('succeeded'));
});

test('local deck rejection binds its next commit to the changed deck without resetting successful computations',()=>{
  const source=fixture();for(const id of ['activity_018','activity_020'])source.workflow.nodes.find(node=>node.id===id).input_bindings.bindingSha256={coalesce:['/loops/product-repair/feedback/compile/bindingSha256','/inputs/initialBinding']};
  const {workflow}=improveCourseWorkflow(source,{}, {qualityGate:true,toolContracts:courseWorkflowToolContracts()});
  const state={status:'running',error:null,permissions:{workspace:process.cwd()},inputs:{initialBinding:'initial-deck'},parallel:{},nodes:Object.fromEntries(workflow.nodes.map(node=>[node.id,{status:'pending',attempts:[],active_attempt_id:null,output:null,error:null,approval_id:null,approval_round:0}])),edges:Object.fromEntries(workflow.edges.map(edge=>[edge.id,'pending']))};
  initializeLoops(state,workflow);state.loops['product-repair'].status='running';state.loops['product-repair'].round=1;state.loops['product-repair'].feedback={compile:{bindingSha256:'outer-deck'}};
  state.loops['slide-code-repair'].status='accepted';state.loops['slide-code-repair'].round=1;state.loops['slide-deck-repair'].status='running';state.loops['slide-deck-repair'].round=1;
  const context=()=>({inputs:state.inputs,loops:state.loops,nodes:Object.fromEntries(Object.entries(state.nodes).map(([id,node])=>[id,{output:node.output}]))});
  const commits=['activity_018','activity_020'].map(id=>workflow.nodes.find(node=>node.id===id));
  for(const node of commits)assert.equal(resolveBindings({bindingSha256:node.input_bindings.bindingSha256},context()).bindingSha256,'outer-deck');
  for(const id of ['activity_050','activity_052','activity_053','activity_054']){state.nodes[id].status='succeeded';state.nodes[id].output={succeeded:true,preserved:id};}
  const retained=structuredClone(['activity_050','activity_052','activity_053','activity_054'].map(id=>state.nodes[id]));
  const deck=workflow.loops.find(loop=>loop.id==='slide-deck-repair');for(const id of deck.node_ids){state.nodes[id].status='succeeded';state.nodes[id].output={succeeded:true};}
  state.nodes.activity_020.output={succeeded:true,bindingSha256:'changed-deck-after-first-commit'};
  state.nodes.activity_course_deck_compile.output={succeeded:true,bindingSha256:'changed-deck-after-first-commit'};
  state.nodes.activity_course_deck_review.output={succeeded:false,repairScope:'deck',bindingSha256:'changed-deck-after-first-commit',feedback:{findings:[{code:'LAYOUT_REPAIR'}]}};
  settleLoops(state,workflow,undefined,context());
  assert.equal(state.loops['slide-deck-repair'].round,2);assert.equal(state.loops['product-repair'].round,1);
  for(const node of commits)assert.equal(resolveBindings({bindingSha256:node.input_bindings.bindingSha256},context()).bindingSha256,'changed-deck-after-first-commit');
  assert.deepEqual(['activity_050','activity_052','activity_053','activity_054'].map(id=>state.nodes[id]),retained);
});

test('quality migration refreshes every course contract and qualifies against the exact current registered interfaces',()=>{
  const current=courseWorkflowToolContracts(),source=fixture();
  source.workflow.host_tools=structuredClone(current.filter(contract=>contract.id!=='course_artifact_review'));
  const staleCommit=source.workflow.host_tools.find(contract=>contract.id==='course_artifact_commit');delete staleCommit.input_schema.properties.parentRound;
  assert.equal(hostToolContractsCompatible(staleCommit,current.find(contract=>contract.id==='course_artifact_commit')),false);
  const registry=Object.fromEntries(current.map(contract=>[contract.id,{contract,identity:contract.identity,execute:async()=>{throw new Error('Qualification must not execute a tool');},cancel:async()=>{throw new Error('Qualification must not cancel a tool');},
    attestation:{qualified:true,cancellable:true,effect_observation:true,tool_identity:contract.identity,broker_id:'exact-current-course-qualification-fixture',evidence_sha256:'a'.repeat(64)}}]));
  assert.ok(hostToolBindingIssues(source.workflow,registry).some(issue=>issue.host_tool_id==='course_artifact_commit'&&issue.code==='HOST_TOOL_UNAVAILABLE'));
  const {workflow}=improveCourseWorkflow(source,{}, {qualityGate:true,toolContracts:current});
  assert.deepEqual(hostToolBindingIssues(workflow,registry),[]);
  for(const contract of current)assert.deepEqual(workflow.host_tools.find(tool=>tool.id===contract.id),contract);
  assert.equal(hostToolContractsCompatible(source.workflow.host_tools.find(contract=>contract.id==='course_artifact_commit'),staleCommit),true,'migration preserves the original frozen package');
  assert.throws(()=>improveCourseWorkflow(source,{}, {qualityGate:true,toolContracts:current.filter(contract=>contract.id!=='course_artifact_commit')}),/Missing explicit current course tool contract course_artifact_commit/);
  assert.throws(()=>improveCourseWorkflow(source,{}, {qualityGate:true,toolContracts:[...current,current[0]]}),/Duplicate supplied current course tool contract/);
});
