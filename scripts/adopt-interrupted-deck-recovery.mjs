import { readFile } from 'node:fs/promises';
import { createJiti } from '../apps/pi-web/node_modules/jiti/lib/jiti.mjs';
import { installInterruptedDeckRecovery } from './course-recovery-workflow.mjs';
import { ensurePageRepairWorkerContract } from './course-quality-workflow.mjs';
import { resolveBinding } from '../apps/pi-web/node_modules/pi-caw/lib/models.mjs';
import { canonicalJSON } from '../apps/pi-web/node_modules/pi-caw/core/workflow-revisions.mjs';

// This migration uses the exact active session's Workbench and model catalog.
// The temporary Workbench capability is read locally and never logged.
const [sessionId, expectedRevision, mode, origin, pinnedRunId] = process.argv.slice(2);
if (!/^[0-9a-f-]{36}$/.test(sessionId ?? '') || !/^[0-9a-f]{64}$/.test(expectedRevision ?? '') || !['--preview', '--apply'].includes(mode)
  || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin ?? '') || pinnedRunId !== undefined && !/^run-[0-9a-f-]{36}$/.test(pinnedRunId)) {
  throw new Error('Supply the active session ID, exact current Workflow revision, --preview or --apply, local Pi web origin, and optionally one exact already-pinned Run ID');
}
const endpoint = `${origin}/api/agent/${sessionId}`;
const sessionResponse = await fetch(endpoint), session = await sessionResponse.json();
if (!sessionResponse.ok || !session.running || session.state?.isStreaming || session.state?.isPromptRunning || session.state?.isCompacting) throw new Error('The exact Pi session is not available and idle');
const history = await readFile(session.state.sessionFile, 'utf8');
const urls = [...history.matchAll(/http:\/\/127\.0\.0\.1:\d+\/#([a-f0-9]{64})/g)].map(match => match[0]).reverse();
let call;
for (const value of urls) {
  const url = new URL(value), token = url.hash.slice(1);
  const request = async (operation, args = {}) => {
    const response = await fetch(`${url.origin}/api`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ operation, args }), signal: AbortSignal.timeout(30000) });
    const body = await response.json();
    if (!response.ok) throw Object.assign(new Error(`${operation}: ${body.error}`), { code: body.code, details: body.details });
    return body.result;
  };
  try { await request('models'); call = request; break; }
  catch (error) {
    if (error.cause?.code !== 'ECONNREFUSED' && !/Workbench authorization required/.test(error.message)) throw error;
    // Prior Workbench capabilities are expected to expire on session reload.
  }
}
if (!call) throw new Error('No live Workbench for the selected session; open its /caw command first');
const jiti = createJiti(import.meta.url);
const [{ assertPageRepairWorkflow }, { assertInterruptedDeckRecoveryWorkflow }, { courseWorkflowToolContracts }] = await Promise.all([
  jiti.import('../apps/pi-web/lib/course-page-repair-admission.ts'),
  jiti.import('../apps/pi-web/lib/course-recovery-admission.ts'),
  jiti.import('../apps/pi-web/lib/course-workflow-domain.ts'),
]);
const id = 'course-production';
const [current, existing, catalog, runs] = await Promise.all([
  call('get_workflow', { workflow_id: id }), call('workflow_bindings', { workflow_id: id }), call('models'), call('runs'),
]);
if (current.revision_hash !== expectedRevision || current.workflow?.status !== 'ready') throw new Error('The exact Ready Workflow revision changed');
if (!existing.local || existing.stale || !existing.bindings?.providers || existing.blockers?.length) throw new Error('Current Workflow model bindings are missing, stale or unavailable');
if (!Array.isArray(catalog.models) || !Array.isArray(runs)) throw new Error('Active Pi catalog or Run inventory has an invalid shape');
const providers = structuredClone(existing.bindings.providers);
for (const binding of Object.values(providers)) if (binding !== null && canonicalJSON(resolveBinding(binding, catalog.models)) !== canonicalJSON(binding)) throw new Error('A saved model binding no longer matches the active Pi catalog');
const active = runs.filter(run => run.workflow_id === id && ['running', 'waiting_approval', 'cancelling'].includes(run.status));
for (const run of active) {
  const snapshot = await call('run_snapshot', { run_id: run.run_id }), owner = snapshot.host_worker;
  if (run.run_id === pinnedRunId && snapshot.state?.workflow_revision === current.revision_hash
    && snapshot.state?.main_actor === sessionId && owner?.phase === 'running') continue;
  let absent = false;
  if (Number.isInteger(owner?.pid) && owner.pid > 0) {
    try { process.kill(owner.pid, 0); } catch (error) { if (error.code === 'ESRCH') absent = true; else throw error; }
  }
  if (owner?.termination?.confirmed !== true && !(owner?.phase === 'stale' && owner?.outcome?.quiescent === true && absent)) {
    throw new Error(`Course Run still has an unconfirmed execution owner: ${run.run_id}`);
  }
}
const graph = structuredClone(current.workflow);
if (graph.nodes.some(node => node.id === 'activity_course_resume_commit')) ensurePageRepairWorkerContract(graph);
else installInterruptedDeckRecovery(graph);
const contracts = new Map(courseWorkflowToolContracts().map(contract => [contract.id, contract]));
graph.host_tools = graph.host_tools.map(contract => contracts.get(contract.id) ?? contract);
assertPageRepairWorkflow(graph, { allowed_paths: ['.'] });
assertInterruptedDeckRecoveryWorkflow(graph);
const validation = await call('validate', { workflow_id: id, workflow: graph });
if (!validation.valid) throw new Error(`Recovery graph is invalid: ${JSON.stringify(validation.errors)}`);
if (mode === '--preview') {
  console.log(JSON.stringify({ ready: true, revision: current.revision_hash, providerSlots: Object.keys(providers), inspectedRuns: active.length, preservedPinnedRun: pinnedRunId ?? null, graphValid: validation.valid, launchReady: validation.launch_ready, blockers: validation.blockers, modelBindingsVerified: true }));
  process.exit(0);
}
let ownedHead;
try {
  graph.status = 'draft';
  const draft = await call('save', { workflow_id: id, expected_revision: current.revision_hash, workflow: graph });
  ownedHead = draft.revision_hash;
  const bind = async revision => {
    const before = await call('workflow_bindings', { workflow_id: id, revision_hash: revision });
    const after = await call('save_workflow_bindings', { workflow_id: id, workflow_revision: revision, expected_revision: before.revision, providers });
    if (!after.local || after.stale || after.blockers?.length || canonicalJSON(after.bindings.providers) !== canonicalJSON(providers)) throw new Error('Migrated model bindings could not be verified');
  };
  await bind(ownedHead);
  const ready = await call('publish', { workflow_id: id, expected_revision: ownedHead });
  ownedHead = ready.revision_hash;
  await bind(ownedHead);
  const final = await call('read', { workflow_id: id, revision_hash: ownedHead });
  if (final.revision_hash !== ownedHead || final.workflow.status !== 'ready' || !final.validation.launch_ready) throw new Error(`Migrated Workflow is not launch-ready: ${JSON.stringify(final.validation?.blockers)}`);
  assertInterruptedDeckRecoveryWorkflow(final.workflow);
  console.log(JSON.stringify({ previousRevision: current.revision_hash, readyRevision: ownedHead, modelBindingsPreserved: true, launchReady: true }));
} catch (error) {
  if (ownedHead) {
    try {
      const head = await call('get_workflow', { workflow_id: id });
      if (head.revision_hash !== ownedHead) throw new Error('Workflow head changed after the last confirmed migration step; automatic restore is unsafe');
      const restored = await call('restore_revision', { workflow_id: id, revision_hash: current.revision_hash, expected_revision: ownedHead });
      const restoredBindings = await call('workflow_bindings', { workflow_id: id, revision_hash: restored.revision_hash });
      await call('save_workflow_bindings', { workflow_id: id, workflow_revision: restored.revision_hash, expected_revision: restoredBindings.revision, providers });
    } catch (restoreError) { throw new AggregateError([error, restoreError], 'Migration failed and the guarded restore could not be verified'); }
  }
  throw error;
}
