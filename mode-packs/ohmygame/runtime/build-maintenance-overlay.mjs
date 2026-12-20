function once(source, before, after) {
  if (source.split(before).length !== 2) throw new Error(`Pinned OhMyGame maintenance dependency changed: ${before.slice(0, 100)}`);
  return source.replace(before, after);
}

/** Compose after the conversation/admission/background overlays, before hashes. */
export function adaptOhMyGameMaintenanceSources({ app, agent, checkpoints }) {
  if ([app, agent, checkpoints].some((source) => typeof source !== "string" || source.includes("__PI_OWN_OHMYGAME_MAINTENANCE__"))) throw new Error("Pinned OhMyGame maintenance overlay was already applied or has missing inputs");
  agent = once(agent, "this.options.onRunCompleted?.(project);", "this.options.onRunCompleted?.(project, { conversationId: active.conversationId, turnId: active.turnId });");
  app = once(app, "const pruneCheckpoints = async (project) => {", "const pruneCheckpoints = async (project, sourceRun) => {");
  const originalReference = app.includes("conversations.referencedSnapshots(project)") ? "conversations.referencedSnapshots(project)" : "referencedSnapshots(sessionDirectory(project))";
  app = once(app, `            await checkpoints.prune(project, async () => new Set([...await ${originalReference}, ...await pluginWrites.snapshots(project)]), {\n                interval: CHECKPOINT_PRUNE_INTERVAL_MS,\n                proceed: idle,\n            });`,
    `            await globalThis.__PI_OWN_OHMYGAME_MAINTENANCE__.run(project, sourceRun, async (claim) => checkpoints.prune(project, async () => new Set([...await globalThis.__PI_OWN_OHMYGAME_MAINTENANCE__.references(claim), ...await pluginWrites.snapshots(project)]), {\n                interval: CHECKPOINT_PRUNE_INTERVAL_MS,\n                proceed: idle,\n                maintenanceClaim: claim,\n            }));`);
  app = once(app, "onRunCompleted: (project) => {", "onRunCompleted: (project, sourceRun) => {");
  app = once(app, "void pruneCheckpoints(project);", "void pruneCheckpoints(project, sourceRun);");
  checkpoints = once(checkpoints, "    prune(project, referenced, options = {}) {\n        const gitdir = checkpointDirectory(project);", `    prune(project, referenced, options = {}) {
        const maintenance = globalThis.__PI_OWN_OHMYGAME_MAINTENANCE__;
        if (!options.maintenanceClaim || typeof maintenance?.deleteObject !== "function" || typeof maintenance?.writeMarker !== "function")
            throw new Error("Checkpoint pruning requires its exact Host project maintenance claim");
        const gitdir = checkpointDirectory(project);`);
  checkpoints = once(checkpoints, "        const pending = this.#prunes.get(gitdir);\n        if (pending)\n            return pending.result;", `        const pending = this.#prunes.get(gitdir);
        if (pending) {
            if (pending.claim !== options.maintenanceClaim) throw new Error("Another maintenance claim owns this pending checkpoint prune");
            return pending.result;
        }`);
  checkpoints = once(checkpoints, "await removeObject(gitdir, object.oid);", "await maintenance.deleteObject(options.maintenanceClaim, object.oid, () => removeObject(gitdir, object.oid));");
  checkpoints = once(checkpoints, "await writeAtomically(gitdir, path.join(gitdir, PRUNED_FILE), JSON.stringify({ at: started }));", "await maintenance.writeMarker(options.maintenanceClaim, () => writeAtomically(gitdir, path.join(gitdir, PRUNED_FILE), JSON.stringify({ at: started })));");
  checkpoints = once(checkpoints, "this.#prunes.set(gitdir, { issued, result });", "this.#prunes.set(gitdir, { issued, result, claim: options.maintenanceClaim });");
  return { app, agent, checkpoints };
}
