function once(source, before, after) {
  if (source.split(before).length !== 2) throw new Error(`Pinned OhMyGame admission dependency changed: ${before.slice(0, 100)}`);
  return source.replace(before, after);
}

/** Preserve the fixed upstream turn/queue identity across the Host session RPC. */
export function adaptOhMyGameAdmissionAgent(source) {
  if (source.includes("__PI_OWN_OHMYGAME_ADMISSION__")) throw new Error("Pinned OhMyGame admission overlay was already applied");
  if (source.split("async function replayQueue(session, steering, pending) {").length !== 2) throw new Error("Pinned OhMyGame replayQueue signature changed");
  const prompt = '    prompt(project, conversation, prompt, references = [], images = [], mode = "normal", mentions = [], turnId = randomUUID(), attachmentContext = "", attachments = []) {';
  source = once(source, prompt, `${prompt}\n        turnId = globalThis.__PI_OWN_OHMYGAME_ADMISSION__.bindTurn(project, conversation, turnId, prompt);`);
  const start = '    #startPrompt(project, conversation, prompt, references, images, turnId, revision, mode = "normal", plan, mentions = [], attachmentContext = "", attachments = [], left) {';
  source = once(source, start, `${start}\n        turnId = globalThis.__PI_OWN_OHMYGAME_ADMISSION__.bindTurn(project, conversation, turnId, prompt);`);
  source = once(source, '        const turnId = randomUUID();\n        const active = {', '        const turnId = randomUUID();\n        globalThis.__PI_OWN_OHMYGAME_ADMISSION__.bindTurn(project, conversation, turnId);\n        const active = {');
  source = once(source, 'await managed.session.followUp(wirePrompt, images.length ? images.map(toPiImage) : undefined);', 'await managed.session.followUp(wirePrompt, images.length ? images.map(toPiImage) : undefined, { ohMyGameTurnId: turnId, ohMyGameQueueMode: "enqueue" });');
  source = once(source, 'await managed.session.prompt(prompt, { images: images.map(toPiImage) });', 'await managed.session.prompt(prompt, { images: images.map(toPiImage), ohMyGameTurnId: active.turnId });');
  source = once(source, 'await managed.session.prompt(prompt);', 'await managed.session.prompt(prompt, { ohMyGameTurnId: active.turnId });');
  source = once(source, 'managed.session.compact(customInstructions).then(', 'managed.session.compact(customInstructions, { ohMyGameTurnId: turnId }).then(');
  const queueStarted = '            appendPromptDetails(this.#sessions.get(key)?.session.sessionManager, started, started.wirePrompt);';
  source = once(source, queueStarted, '            globalThis.__PI_OWN_OHMYGAME_ADMISSION__.queueStarted(projectId, conversationId, started.turnId);\n' + queueStarted);
  source = once(source, '    session.clearQueue();\n    for (const item of steering) {', '    session.clearQueue({ ohMyGameQueueMode: "replay-start", entries: [...steering.map(item => ({ turnId: item.turnId, operation: "steer" })), ...pending.map(item => ({ turnId: item.turnId, operation: "followUp" }))] });\n    for (const item of steering) {');
  source = once(source, 'await session.steer(item.wirePrompt, item.images.length ? item.images.map(toPiImage) : undefined);', 'await session.steer(item.wirePrompt, item.images.length ? item.images.map(toPiImage) : undefined, { ohMyGameTurnId: item.turnId, ohMyGameQueueMode: "replay" });');
  source = once(source, 'await session.followUp(item.wirePrompt, item.images.length ? item.images.map(toPiImage) : undefined);', 'await session.followUp(item.wirePrompt, item.images.length ? item.images.map(toPiImage) : undefined, { ohMyGameTurnId: item.turnId, ohMyGameQueueMode: "replay" });');
  return source;
}

/** Scope interactive generation jobs before exposing or modifying their private records. */
export function adaptOhMyGameToolJobs(app, tools) {
  if (typeof tools !== "string") throw new Error("Pinned OhMyGame ToolRunner source is missing");
  tools = once(tools, `    jobs() {
        return [...this.#jobs.values()]
            .reverse()
            .map(publicJob);
    }
    cancelJob(jobId) {
        const job = this.#jobs.get(jobId);
        if (!job)
            throw new ToolRunError("Generation job not found", 404);`, `    jobs(canRead = () => true) {
        return [...this.#jobs.values()]
            .reverse()
            .filter(canRead)
            .map(publicJob);
    }
    #authorizedJob(jobId, canRead) {
        const job = this.#jobs.get(jobId);
        if (!job || !canRead(job)) throw new ToolRunError("Generation job not found", 404);
        return job;
    }
    jobProject(jobId, canRead) {
        return this.#authorizedJob(jobId, canRead).context?.projectId;
    }
    cancelJob(jobId, canRead = () => true) {
        const job = this.#authorizedJob(jobId, canRead);`);
  tools = once(tools, `    retryJob(jobId) {
        const job = this.#jobs.get(jobId);
        if (!job)
            throw new ToolRunError("Generation job not found", 404);`, `    retryJob(jobId, canRead = () => true) {
        const job = this.#authorizedJob(jobId, canRead);`);
  app = once(app, '    app.get("/tool-jobs", async () => tools.jobs());', `    const jobVisibleTo = (scope) => (job) => {
        if (!scope?.sessionId || scope.revoked || scope.finished) return false;
        const owner = job.metadata?.piOwnHostOwner;
        if (owner && owner !== scope.sessionId) return false;
        return job.context?.projectId ? lazyProjectAuthority().isVisible(scope, job.context.projectId) : owner === scope.sessionId;
    };
    const withAuthorizedToolJob = async (id, operation) => {
        const authority = lazyProjectAuthority(), scope = authority.currentScope();
        const canRead = jobVisibleTo(scope);
        const projectId = tools.jobProject(id, canRead);
        if (!projectId) return operation(canRead);
        return authority.withProject(scope, projectId, "tool-job", () => operation(canRead));
    };
    app.get("/tool-jobs", async () => tools.jobs(jobVisibleTo(lazyProjectAuthority().currentScope())));`);
  app = once(app, `            return reply.code(202).send(tools.start(request.params.toolId, input, {
                title: title?.trim(),`, `            const scope = lazyProjectAuthority().currentScope();
            if (!scope?.sessionId || scope.revoked || scope.finished || (projectId && !lazyProjectAuthority().isVisible(scope, projectId)))
                throw new ToolRunError("Generation requires an active Host workspace", 403);
            return reply.code(202).send(tools.start(request.params.toolId, input, {
                piOwnHostOwner: scope.sessionId,
                title: title?.trim(),`);
  app = once(app, "return reply.send(tools.cancelJob(request.params.jobId));",
    "return reply.send(await withAuthorizedToolJob(request.params.jobId, (guard) => tools.cancelJob(request.params.jobId, guard)));");
  app = once(app, "return reply.code(202).send(tools.retryJob(request.params.jobId));",
    "return reply.code(202).send(await withAuthorizedToolJob(request.params.jobId, (guard) => tools.retryJob(request.params.jobId, guard)));");
  return { app, tools };
}
