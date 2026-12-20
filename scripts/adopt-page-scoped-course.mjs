import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { courseWorkflowToolContracts } from '../apps/pi-web/lib/course-workflow-domain.ts';
import { assertPageRepairWorkflow } from '../apps/pi-web/lib/course-page-repair-admission.ts';
import { installPageRepairRoute, ensurePageRepairTermination } from './course-quality-workflow.mjs';
import { WorkflowStore } from '../apps/pi-web/node_modules/pi-caw/core/workflow-store.mjs';
import { WorkflowRunStore } from '../apps/pi-web/node_modules/pi-caw/core/workflow-run-store.mjs';
import { validateWorkflowPackage } from '../apps/pi-web/node_modules/pi-caw/core/workflow-package.mjs';
import { canonicalJSON } from '../apps/pi-web/node_modules/pi-caw/core/workflow-revisions.mjs';
import { validateWorkflowGraph } from '../apps/pi-web/node_modules/pi-caw/core/workflow-validator.mjs';
import { publishEditorWorkflow } from '../apps/pi-web/node_modules/pi-caw/core/workflow-editor.mjs';
import { SettingsStore } from '../apps/pi-web/node_modules/pi-caw/lib/settings.mjs';
import { WorkflowBindings } from '../apps/pi-web/node_modules/pi-caw/lib/workflow-bindings.mjs';
import { coreProvider } from '../apps/pi-web/node_modules/pi-caw/lib/models.mjs';

const [stateDirectory, expectedRevision, candidatePath, mode] = process.argv.slice(2);
if (!stateDirectory || !/^[a-f0-9]{64}$/.test(expectedRevision ?? '') || !candidatePath || !['--preview','--apply'].includes(mode)) throw new Error('Supply state directory, exact expected revision, candidate package and --preview or --apply');
const root=resolve(stateDirectory), candidate=validateWorkflowPackage(JSON.parse(await readFile(candidatePath,'utf8')));
const settings=(await new SettingsStore(root).read()).settings;
const store=new WorkflowStore(join(root,'workflows'),{validationContext:{providers:settings.providers.map(coreProvider),host_tools:courseWorkflowToolContracts().map(item=>item.id),tools:['read_workflow_resource']}});
const current=await store.snapshot('course-production');
if(current.revision_hash!==expectedRevision) throw new Error('The installed Workflow changed; inspect its current revision before migrating');
const bindings=await new WorkflowBindings(store).read(current);
if(bindings.local && !bindings.stale) throw new Error('This Workflow has current local model bindings; preserve and revalidate them through the Workbench before migrating');
// Stale revision-specific bindings are already unusable. Leave their records
// untouched and stale; never guess or silently transfer a model selection.
const graph=structuredClone(current.workflow);
if (graph.nodes.some(node => node.id === 'activity_course_page_repair')) ensurePageRepairTermination(graph);
else installPageRepairRoute(graph);
const contracts=new Map(courseWorkflowToolContracts().map(item=>[item.id,item]));
graph.host_tools=graph.host_tools.map(item=>contracts.get(item.id)??item);
const normalized=workflow=>{const copy=structuredClone(workflow);delete copy.revision;delete copy.status;return copy;};
if(canonicalJSON(normalized(graph))!==canonicalJSON(normalized(candidate.snapshot.workflow))) throw new Error('Candidate differs from the exact installed graph and current Host interfaces');
assertPageRepairWorkflow(graph,{allowed_paths:['.']});
const validation=validateWorkflowGraph(graph,store.validationContext);
if(!validation.valid) throw new Error(`Candidate validation failed: ${JSON.stringify(validation.errors)}`);
const active=(await new WorkflowRunStore(join(root,'runs')).list()).filter(run=>['running','waiting_approval','cancelling'].includes(run.status));
if(active.length) throw new Error(`Active Workflow Runs must finish first: ${active.map(run=>run.run_id).join(', ')}`);
if(mode==='--preview') {console.log(JSON.stringify({ready:true,installedRevision:current.revision_hash,candidateRevision:candidate.snapshot.revision_hash,pausedRunsPreserved:true}));process.exit(0);}
graph.status='draft';
const draft=await store.save(graph.id,graph,{expected_revision:current.revision_hash});
try {
  const ready=await publishEditorWorkflow(store,{workflow_id:graph.id,expected_revision:draft.revision_hash});
  console.log(JSON.stringify({previousRevision:current.revision_hash,draftRevision:draft.revision_hash,readyRevision:ready.revision_hash,pausedRunsPreserved:true}));
} catch(error) {
  try {await store.restore(graph.id,current.revision_hash,draft.revision_hash);} catch(rollbackError) {throw new AggregateError([error,rollbackError],'Publication and guarded restore both failed; inspect the current Workflow head');}
  throw error;
}
