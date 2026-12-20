import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { courseWorkflowToolContracts } from '../apps/pi-web/lib/course-workflow-domain.ts';
import { assertPageRepairWorkflow } from '../apps/pi-web/lib/course-page-repair-admission.ts';
import { installPageRepairRoute, ensurePageRepairTermination } from './course-quality-workflow.mjs';
import { WorkflowStore } from '../apps/pi-web/node_modules/pi-caw/core/workflow-store.mjs';
import { validateWorkflowGraph } from '../apps/pi-web/node_modules/pi-caw/core/workflow-validator.mjs';
import { exportWorkflowPackage, validateWorkflowPackage } from '../apps/pi-web/node_modules/pi-caw/core/workflow-package.mjs';
import { publishEditorWorkflow } from '../apps/pi-web/node_modules/pi-caw/core/workflow-editor.mjs';

const [inputPath, outputPath] = process.argv.slice(2);
if (!inputPath || !outputPath || resolve(inputPath) === resolve(outputPath)) throw new Error('Supply distinct existing package input and candidate output paths');
const bundle = JSON.parse(await readFile(inputPath, 'utf8'));
const checked = validateWorkflowPackage(bundle);
if (checked.snapshot.workflow.id !== 'course-production') throw new Error('Expected the exact Course production package');
const graph = structuredClone(checked.snapshot.workflow);
if (graph.nodes.some(node => node.id === 'activity_course_page_repair')) ensurePageRepairTermination(graph);
else installPageRepairRoute(graph);
const contracts = new Map(courseWorkflowToolContracts().map(contract => [contract.id, contract]));
graph.host_tools = graph.host_tools.map(contract => contracts.get(contract.id) ?? contract);
assertPageRepairWorkflow(graph, {allowed_paths:['.']});
const providerIds=[...new Set(graph.nodes.map(node=>node.executor?.provider_id).filter(Boolean))];
const validationContext={providers:providerIds.map(id=>({id,enabled:true,capabilities:{read:true,write:true}})),host_tools:graph.host_tools.map(item=>item.id),tools:['read_workflow_resource']};
const validation=validateWorkflowGraph(graph,validationContext);
if (!validation.launch_ready) throw new Error(`Candidate graph is not structurally launch-ready: ${JSON.stringify(validation)}`);
const temporary=await mkdtemp(join(tmpdir(),'pi-course-page-migration-'));
try {
  const store=new WorkflowStore(temporary,{validationContext});
  await store.initialize();
  await store.install(checked.snapshot,{resources:checked.resources,sourcePackage:bundle,installation:{source:null,package_version:checked.package.version,package_sha256:checked.package_sha256,installed_at:new Date().toISOString()}});
  graph.status='draft';
  const draft=await store.save(graph.id,graph,{expected_revision:checked.snapshot.revision_hash});
  const ready=await publishEditorWorkflow(store,{workflow_id:graph.id,expected_revision:draft.revision_hash});
  const pack=await store.snapshot(graph.id,ready.revision_hash),resources=await store.resources(graph.id,ready.revision_hash);
  const candidate=exportWorkflowPackage(pack,resources,{packageVersion:checked.package.version});
  validateWorkflowPackage(candidate);
  await writeFile(outputPath,JSON.stringify(candidate)+'\n',{flag:'wx'});
  console.log(JSON.stringify({sourceRevision:checked.snapshot.revision_hash,draftRevision:draft.revision_hash,readyRevision:pack.revision_hash,packageSha256:candidate.package_sha256,output:resolve(outputPath)}));
} finally {
  if(!resolve(temporary).startsWith(resolve(tmpdir())+sep)) throw new Error('Temporary store escaped its allocated root');
  await rm(temporary,{recursive:true,force:true});
}
