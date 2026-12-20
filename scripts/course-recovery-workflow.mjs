import { ensurePageRepairWorkerContract } from './course-quality-workflow.mjs';

/** Add a deterministic recovery branch without changing old Run pins or model grants. */
export function installInterruptedDeckRecovery(workflow) {
  const node = id => {
    const value = workflow.nodes.find(item => item.id === id);
    if (!value) throw new Error(`Missing recovery prerequisite ${id}`);
    return value;
  };
  if (workflow.nodes.some(item => item.id === 'activity_course_resume_commit')) throw new Error('Interrupted deck recovery already installed');
  node('activity_course_page_repair');
  ensurePageRepairWorkerContract(workflow);
  const pageCommit = node('activity_course_page_commit'), original = node('activity_018');
  const parent = node('condition_047'), condition = node('condition_060');
  if (pageCommit.executor?.tool !== 'course_artifact_commit' || original.executor?.tool !== 'course_artifact_commit'
    || !Array.isArray(parent.cases) || !Array.isArray(condition.cases) || condition.cases[0]?.label !== 'page_repair')
    throw new Error('Recovery requires the existing Host-scoped page repair graph');
  const exists = path => ({ op: 'exists', args: [{ path }] });
  const firstRound = path => ({ op: 'eq', args: [{ path }, { value: 1 }] });
  const recovery = exists('/nodes/activity_001/output/context/recoveryDraft/files');
  parent.cases.unshift({ label: 'case_deck_resume', when: recovery });
  condition.cases.splice(1, 0, { label: 'deck_resume', when: { op: 'and', args: [recovery,
    firstRound('/loops/product-repair/round'), firstRound('/loops/slide-deck-repair/round')] } });
  // If a later round lacks verified page targets, do not fall through to the
  // whole-deck author. Recompile the retained source and let the loop stop.
  condition.cases.splice(2, 0, { label: 'deck_resume_no_targets', when: recovery });
  const commit = { ...structuredClone(original), id: 'activity_course_resume_commit', name: 'commit verified interrupted deck draft',
    input_bindings: { taskId: '/inputs/taskId', requestId: '/inputs/commitRequestId', kind: '/nodes/activity_002/output/kind',
      bindingSha256: '/nodes/activity_001/output/bindingSha256', files: '/nodes/activity_001/output/context/recoveryDraft/files',
      title: '/nodes/activity_001/output/context/recoveryDraft/title', frameOutline: '/nodes/activity_001/output/context/recoveryDraft/frameOutline',
      round: '/loops/slide-compile-repair/round', parentRound: '/loops/slide-deck-repair/round' } };
  workflow.nodes.push(commit);
  workflow.edges.push({ id: 'edge_course_resume_route', source: parent.id, target: condition.id, label: 'case_deck_resume' },
    { id: 'edge_course_resume_commit', source: condition.id, target: commit.id, label: 'deck_resume' },
    { id: 'edge_course_resume_no_targets', source: condition.id, target: 'activity_course_deck_compile', label: 'deck_resume_no_targets' },
    { id: 'edge_course_resume_compile', source: commit.id, target: 'activity_course_deck_compile' });
  for (const loop of workflow.loops.filter(item => ['product-repair', 'slide-deck-repair', 'slide-compile-repair'].includes(item.id))) loop.node_ids.push(commit.id);
  for (const item of workflow.nodes) for (const [field, binding] of Object.entries(item.input_bindings ?? {})) {
    if (!['files', 'bindingSha256'].includes(field) || !binding || typeof binding !== 'object' || !Array.isArray(binding.coalesce)) continue;
    const originalPath = `/nodes/activity_018/output/${field}`;
    if (!binding.coalesce.includes(originalPath)) continue;
    const pagePath = `/nodes/activity_course_page_commit/output/${field}`;
    if (!binding.coalesce.includes(pagePath)) binding.coalesce.unshift(pagePath);
    binding.coalesce.splice(binding.coalesce.indexOf(originalPath), 0, `/nodes/${commit.id}/output/${field}`);
  }
  return workflow;
}
