import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { installPageRepairRoute, ensurePageRepairTermination } from './course-quality-workflow.mjs';
import { installInterruptedDeckRecovery } from './course-recovery-workflow.mjs';
import { evaluateExpression } from '../apps/pi-web/node_modules/pi-caw/core/workflow-bindings.mjs';
import { validateLoopRegions } from '../apps/pi-web/node_modules/pi-caw/core/workflow-loops.mjs';
import { assertPageRepairWorkflow } from '../apps/pi-web/lib/course-page-repair-admission.ts';
import { assertInterruptedDeckRecoveryWorkflow } from '../apps/pi-web/lib/course-recovery-admission.ts';
import { initialRunState, graphInfo, setOutcome, advanceRun } from '../apps/pi-web/node_modules/pi-caw/core/workflow-state.mjs';

test('a recovered draft enters a Host-only commit, then existing compile and page-scoped review', async () => {
  const bundle = JSON.parse(await readFile(new URL('../mode-packs/domain-workflows/course-production.workflow.json', import.meta.url), 'utf8'));
  const graph = structuredClone(bundle.snapshot.workflow);
  if (!graph.nodes.some(node => node.id === 'activity_course_page_repair')) installPageRepairRoute(graph);
  ensurePageRepairTermination(graph);
  installInterruptedDeckRecovery(graph);
  assert.equal(validateLoopRegions(graph), true);
  assert.doesNotThrow(() => assertPageRepairWorkflow(graph, { allowed_paths: ['.'] }));
  assert.doesNotThrow(() => assertInterruptedDeckRecoveryWorkflow(graph));
  const node = id => graph.nodes.find(item => item.id === id);
  const recover = node('activity_course_resume_commit');
  const repair = node('activity_course_page_repair');
  assert.deepEqual(repair.resources, []);
  assert.doesNotMatch(repair.prompt_template, /sources\/ starts empty|write those files/i);
  assert.match(repair.prompt_template, /target source is already supplied/);
  assert.equal(recover.type, 'tool');
  assert.equal(recover.executor.tool, 'course_artifact_commit');
  assert.equal(recover.input_bindings.files, '/nodes/activity_001/output/context/recoveryDraft/files');
  assert.ok(graph.edges.some(edge => edge.source === recover.id && edge.target === 'activity_course_deck_compile'));
  assert.ok(graph.loops.find(loop => loop.id === 'slide-deck-repair').node_ids.includes(recover.id));
  const ctx = { nodes: { activity_001: { output: { context: { recoveryDraft: { files: [{ path:'sources/draft.tex', format:'tex' }] } } } } }, loops: { 'product-repair': { round: 1 }, 'slide-deck-repair': { round: 1 } } };
  const route = node('condition_060');
  assert.equal(evaluateExpression(route.cases.find(item => item.label === 'deck_resume').when, ctx), true);
  assert.equal(evaluateExpression(route.cases.find(item => item.label === 'deck_resume').when, { ...ctx, loops: { 'product-repair': { round: 1 }, 'slide-deck-repair': { round: 2 } } }), false);
  assert.equal(evaluateExpression(route.cases.find(item => item.label === 'deck_resume_no_targets').when, ctx), true);
  assert.ok(graph.edges.some(edge => edge.source === 'condition_060' && edge.label === 'deck_resume_no_targets' && edge.target === 'activity_course_deck_compile'));
  assert.equal(evaluateExpression(route.cases.find(item => item.label === 'deck_resume').when, { nodes: {}, loops: ctx.loops }), false);
  for (const id of ['activity_course_deck_compile','activity_048','activity_049']) {
    const binding = node(id).input_bindings.files;
    assert.ok(binding.coalesce.includes('/nodes/activity_course_resume_commit/output/files'), id);
    assert.ok(binding.coalesce.indexOf('/nodes/activity_course_page_commit/output/files') < binding.coalesce.indexOf('/nodes/activity_course_resume_commit/output/files'), 'repaired pages must take precedence');
  }
  for (const mutate of [
    w => { w.nodes.find(item => item.id === recover.id).executor = { kind:'provider', provider_id:'pi-worker' }; },
    w => { w.nodes.find(item => item.id === recover.id).input_bindings.files = '/nodes/activity_055/output/result/files'; },
    w => { w.edges.find(item => item.source === recover.id).target = 'activity_055'; },
    w => { w.nodes.find(item => item.id === 'condition_060').cases = w.nodes.find(item => item.id === 'condition_060').cases.filter(item => item.label !== 'deck_resume'); },
  ]) { const bad = structuredClone(graph); mutate(bad); assert.throws(() => assertInterruptedDeckRecoveryWorkflow(bad), /COURSE_RECOVERY_WORKFLOW_UNSAFE/); }
  assert.throws(() => installInterruptedDeckRecovery(graph), /already installed/);
});

test('real graph routing skips full authoring and releases only reviewed target pages after recovery', async () => {
  const bundle=JSON.parse(await readFile(new URL('../mode-packs/domain-workflows/course-production.workflow.json',import.meta.url),'utf8'));
  const workflow=structuredClone(bundle.snapshot.workflow);
  if(!workflow.nodes.some(node=>node.id==='activity_course_page_repair'))installPageRepairRoute(workflow);
  ensurePageRepairTermination(workflow); installInterruptedDeckRecovery(workflow);
  const providers=[...new Set(workflow.nodes.filter(node=>node.executor?.kind==='provider').map(node=>node.executor.provider_id))].map(id=>({id,enabled:true,requires_user_approval:false}));
  const pins={root:{workflow,revision_hash:'a'.repeat(64)},providers};
  const state=initialRunState({runId:'recovery-run',pinsHash:'a'.repeat(64),pins,inputs:{taskId:'task',task:'Recover',commitRequestId:'commit',compileRequestId:'compile'},permissions:{workspace:process.cwd(),access:'bounded_write',allowed_paths:['.']},constraints:{},controlHash:'b'.repeat(64),mainActor:'teacher',requireApproval:false});
  const graph=graphInfo(workflow), done=(id,output)=>{assert.equal(state.nodes[id].status,'ready',id);state.nodes[id].output=output;setOutcome(state,graph,id,'succeeded');advanceRun(state,pins);};
  advanceRun(state,pins);
  done('activity_001',{taskId:'task',binding:{taskId:'task',sha256:'c'.repeat(64)},bindingSha256:'c'.repeat(64),context:{recoveryDraft:{files:[{format:'tex',path:'sources/recovered.tex'}],title:'Lesson',frameOutline:['One','Two']}}});
  done('activity_002',{product:'deck',action:'course-beamer-deck',operation:'new',branch:'deck:new',kind:'deck'});
  assert.equal(state.nodes.activity_050.status,'skipped');
  assert.equal(state.nodes.activity_055.status,'skipped');
  assert.equal(state.nodes.activity_056.status,'skipped');
  const files=[{format:'tex',source:{path:'sources/recovered.tex',sha256:'d'.repeat(64)}}];
  done('activity_course_resume_commit',{taskId:'task',binding:{taskId:'task',sha256:'e'.repeat(64)},bindingSha256:'e'.repeat(64),files,succeeded:true,teacherReviewPending:true});
  done('activity_course_deck_compile',{taskId:'task',binding:{taskId:'task',sha256:'e'.repeat(64)},bindingSha256:'e'.repeat(64),succeeded:false,artifacts:[],teacherReviewPending:true});
  const pageScope={status:'ready',sourceHash:'sha256:'+'d'.repeat(64),framePages:[1,2],targets:[{page:2,source:'\\begin{frame}{Two}bad\\end{frame}'}]};
  done('activity_course_deck_review',{taskId:'task',binding:{taskId:'task',sha256:'e'.repeat(64)},bindingSha256:'e'.repeat(64),succeeded:false,artifacts:[],teacherReviewPending:true,repairScope:'deck',feedback:{pageRepair:pageScope}});
  assert.equal(state.nodes.activity_course_page_repair.status,'ready');
  assert.notEqual(state.nodes.activity_055.status,'ready'); assert.notEqual(state.nodes.activity_056.status,'ready');
  const repair=workflow.nodes.find(node=>node.id==='activity_course_page_repair');
  assert.equal(repair.access,'read_only'); assert.deepEqual(repair.path_scope,[]);
});
