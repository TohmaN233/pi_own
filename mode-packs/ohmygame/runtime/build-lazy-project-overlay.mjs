// Experimental only: the Host must supply the authority described by
// lazy-project-authority.mjs before this overlay can be used in a Worker.
function once(source, before, after) {
  if (source.split(before).length !== 2) throw new Error(`Pinned lazy-project dependency changed: ${before.slice(0, 100)}`);
  return source.replace(before, after);
}

function section(source, start, end, replacement) {
  if (source.split(start).length !== 2 || source.split(end).length !== 2) throw new Error(`Pinned lazy-project section changed: ${start}`);
  const from = source.indexOf(start), to = source.indexOf(end, from);
  if (to < 0) throw new Error(`Pinned lazy-project section order changed: ${start}`);
  return source.slice(0, from) + replacement + source.slice(to);
}

/** Apply after the workspace-safe-read overlay to fixed upstream projects.js. */
export function adaptOhMyGameLazyProjects(source) {
  source = once(source, 'import { mapConcurrent } from "./map-concurrent.js";',
    'import { setTimeout as projectRecordDelay } from "node:timers/promises";\nimport { lazyProjectAuthority } from "../../../runtime/lazy-project-authority.mjs";\nimport { readLazyProjectAsset } from "../../../runtime/lazy-project-assets.mjs";\nimport { mapConcurrent } from "./map-concurrent.js";');
  source = once(source, '    #projects = new Map();', '    #projects = new Map();\n    #lazyLoading = new Map();');
  source = section(source, '    async load(onError) {', '    async create(', `    async load() {
        await mkdir(this.#projectsDirectory, { recursive: true });
        await this.#loadLocation();
    }
    async #readAuthorizedTarget(target, id) {
        const storagePath = path.join(this.#projectsDirectory, id);
        if (!isProjectId(id) || target.id !== id || path.relative(storagePath, target.storagePath) !== "")
            throw new Error("Host project target does not match managed storage");
        const fallbackUpdatedAt = (await lstat(storagePath)).mtime.toISOString();
        const record = target.record ?? (target.allowMissingRecord === true ? { version: 2, id, updatedAt: fallbackUpdatedAt } : undefined);
        if (!record || typeof record !== "object" || record.id !== id) throw new Error("Host project record is unavailable or mismatched");
        const workspacePath = record.workspacePath ?? path.join(storagePath, "workspace");
        if (typeof workspacePath !== "string" || !path.isAbsolute(workspacePath) || path.relative(workspacePath, target.workspacePath) !== "")
            throw new Error("Host project workspace target does not match its stored record");
        const loaded = this.#projects.get(id);
        if (loaded && (path.relative(loaded.workspacePath, workspacePath) !== "" || path.relative(loaded.storagePath, storagePath) !== ""))
            throw new Error("Previously loaded project no longer matches the Host target");
        const read = await readProject(storagePath, id, fallbackUpdatedAt, record);
        return { read, storagePath, workspacePath };
    }
    async summary(scope, id) {
        return lazyProjectAuthority().withProject(scope, id, "summary", async (target) => {
            const { read, storagePath, workspacePath } = await this.#readAuthorizedTarget(target, id);
            const available = await isDirectory(workspacePath);
            const loaded = this.#projects.get(id);
            const runnable = !loaded && available ? await isRunnableStartupWorkspace({ ...read.metadata, workspacePath }) : false;
            return loaded ?? projectState(workspacePath, read.metadata, runnable, storagePath, available);
        });
    }
    async summaries(scope) {
        const ids = await lazyProjectAuthority().projectIds(scope);
        const values = await Promise.all(ids.map((id) => this.summary(scope, id)));
        return values.filter(Boolean).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }
    async summaryAsset(scope, id, kind) {
        return lazyProjectAuthority().withProject(scope, id, "summary", async (target) => {
            const { read, storagePath, workspacePath } = await this.#readAuthorizedTarget(target, id);
            const project = projectState(workspacePath, read.metadata, false, storagePath, await isDirectory(workspacePath));
            return readLazyProjectAsset(project, kind);
        });
    }
    async hydrate(scope, id, prepare) {
        return lazyProjectAuthority().withProject(scope, id, "hydrate", async (target) => {
            const authorized = await this.#readAuthorizedTarget(target, id);
            let pending = this.#lazyLoading.get(id);
            if (!pending && !this.#projects.has(id)) {
                pending = (async () => {
                    const { read, storagePath, workspacePath } = authorized;
                    const workspaceAvailable = await isDirectory(workspacePath);
                    if (workspaceAvailable) {
                        await this.#covers.migrate(storagePath, path.join(workspacePath, PROJECT_DATA_DIRECTORY));
                        await migrateProjectLayout(workspacePath);
                    }
                    this.#settings.set(id, read.rewrite || read.settings === "pending"
                        ? await writeProject(storagePath, workspacePath, read.metadata, read.settings)
                        : read.settings);
                    const project = projectState(workspacePath, read.metadata, await isRunnableStartupWorkspace({ ...read.metadata, workspacePath }), storagePath, workspaceAvailable);
                    this.#projects.set(id, project);
                    try { await prepare(project); }
                    catch (error) { this.#projects.delete(id); this.#settings.delete(id); throw error; }
                    return project;
                })();
                this.#lazyLoading.set(id, pending);
                void pending.finally(() => { if (this.#lazyLoading.get(id) === pending) this.#lazyLoading.delete(id); }).catch(() => {});
            }
            return pending ? await pending : this.#projects.get(id);
        });
    }
    async #approveLazyCreated(project) {
        const authority = lazyProjectAuthority();
        const scope = authority.currentScope();
        await authority.approveCreated(scope, { id: project.id, workspacePath: project.workspacePath, storagePath: project.storagePath });
        if (!scope || !authority.isVisible(scope, project.id)) throw new Error("Host did not admit the committed project");
    }
`);
  const parse = `async function readProject(projectDirectory, id, fallbackUpdatedAt) {
    let parsed;
    try {
        parsed = JSON.parse(await readWorkspaceFile(projectDirectory, "project.json", "utf8"));
    }
    catch (error) {
        if (error.code !== "ENOENT")
            throw error;
        parsed = { version: 2, id, updatedAt: fallbackUpdatedAt };
    }`;
  source = once(source, parse, `async function readProject(projectDirectory, id, fallbackUpdatedAt, parsed) {
    if (!parsed) throw new Error("A Host-authorized project record is required");`);
  source = once(source, '        await writeFile(temporary, `\${JSON.stringify(record, null, 2)}\\n`, "utf8");\n        await rename(temporary, destination);',
`        await writeFile(temporary, \`\${JSON.stringify(record, null, 2)}\\n\`, { encoding: "utf8", flag: "wx" });
        // A Windows reader without delete sharing can temporarily block replacement.
        const waits = [25, 50, 100, 200];
        for (let attempt = 0; ; attempt++) {
            try {
                await rename(temporary, destination);
                break;
            }
            catch (cause) {
                if (process.platform !== "win32" || cause.code !== "EPERM" || attempt >= waits.length)
                    throw cause;
                await projectRecordDelay(waits[attempt]);
            }
        }`);
  source = once(source, '        await this.#save(project, { updatedAt: new Date().toISOString() });',
`        try {
            await this.#save(project, { updatedAt: new Date().toISOString() });
        }
        catch (cause) {
            const record = path.join(this.#projectDirectory(id), "project.json");
            if (process.platform !== "win32" || cause.code !== "EPERM" || cause.syscall !== "rename" ||
                typeof cause.dest !== "string" || path.relative(record, cause.dest) !== "")
                throw cause;
            // Recency is advisory. A Windows lock must not reject a new turn.
            console.warn("[ohmygame] Could not save project activity while its record is locked", { projectId: id, error: cause.message });
        }`);
  const reserve = (id, workspace, storage) => `await lazyProjectAuthority().reserveCreated(lazyProjectAuthority().currentScope(), { id: ${id}, workspacePath: ${workspace}, storagePath: ${storage} });`;
  source = once(source, '        if (selectedWorkspacePath === undefined && this.#location) {\n            selectedWorkspacePath = await this.#newFolderIn(this.#location, name?.trim() || defaultProjectName(type));\n        }',
`        if (selectedWorkspacePath === undefined && this.#location) {
            const location = this.#location;
            const authority = lazyProjectAuthority();
            await authority.assertCreateLocation(authority.currentScope(), location);
            selectedWorkspacePath = await this.#newFolderIn(location, name?.trim() || defaultProjectName(type));
        }`);
  const createStart = '        await mkdir(projectDirectory, { recursive: true });\n        if (!hasExternalWorkspace) {';
  source = once(source, createStart, `        ${reserve("id", "workspacePath", "projectDirectory")}\n${createStart}`);
  const duplicateStart = '        try {\n            await cp(source.workspacePath, path.join(duplicateDirectory, "workspace"), {';
  source = once(source, duplicateStart, `        ${reserve("duplicateId", 'path.join(duplicateDirectory, "workspace")', "duplicateDirectory")}\n${duplicateStart}`);
  const importStart = "        const staging = await this.createImportStaging();";
  source = once(source, importStart, `        ${reserve("id", 'path.join(this.#projectDirectory(id), "workspace")', "this.#projectDirectory(id)")}\n${importStart}`);
  source = once(source, '        this.#projects.set(id, project);\n        this.onListChange?.();\n        return project;',
    '        await this.#approveLazyCreated(project);\n        this.#projects.set(id, project);\n        this.onListChange?.();\n        return project;');
  const inserted = '        this.#projects.set(project.id, project);\n        this.onListChange?.();\n        return project;';
  if (source.split(inserted).length !== 3) throw new Error("Pinned lazy-project create/import registration changed");
  source = source.replaceAll(inserted, '        await this.#approveLazyCreated(project);\n' + inserted);
  source = once(source, '        return [...this.#projects.values()]\n            .map((project, index)',
    '        const authority = lazyProjectAuthority(), scope = authority.currentScope();\n        return [...this.#projects.values()].filter((project) => scope && authority.isVisible(scope, project.id))\n            .map((project, index)');
  source = once(source, '    get(id) { return this.#projects.get(id); }',
    '    get(id) { const authority = lazyProjectAuthority(), scope = authority.currentScope(); return scope && authority.isVisible(scope, id) ? this.#projects.get(id) : undefined; }');
  source = once(source, '        return [...this.#projects.values()].find((project) => path.resolve(project.workspacePath) === workspacePath);',
    '        const authority = lazyProjectAuthority(), scope = authority.currentScope();\n        return [...this.#projects.values()].find((project) => scope && authority.isVisible(scope, project.id) && path.resolve(project.workspacePath) === workspacePath);');
  const aggregate = 'for (const project of this.#projects.values()) {';
  if (source.split(aggregate).length !== 3) throw new Error("Pinned lazy-project aggregate scans changed");
  source = source.replaceAll(aggregate, 'for (const project of this.list()) {');
  return source;
}

/** Apply to the fixed upstream app.js; the Host scope seam remains mandatory. */
export function adaptOhMyGameLazyApp(source) {
  source = once(source, 'export function createApp(options = {}) {',
    'import { lazyProjectAuthority } from "../../../runtime/lazy-project-authority.mjs";\nimport { createLazyNoticeReader } from "../../../runtime/lazy-project-notices.mjs";\nimport { installLazyRequestLifecycle } from "../../../runtime/lazy-request-lifecycle.mjs";\nexport function createApp(options = {}) {');
  source = once(source, '    if (options.logger) {', '    const lazyRequests = installLazyRequestLifecycle(app);\n    if (options.logger) {');
  source = once(source, '            const snapshot = JSON.stringify(projectActivity());\n            for (const send of activityStreams)\n                send(snapshot);',
    '            for (const send of activityStreams)\n                void send();');
  source = once(source, '        projectFolders: () => projectsSkipped ? undefined : projects.list().map((project) => project.workspacePath),',
    '        projectFolders: () => undefined, // Unknown projects may still require old plugin versions.');
  source = sectionReplace(source, '    const externalMcp = new ExternalMcpService({', '    const externalAgentSettings =',
    '        projects: () => projects.list(),',
    '        projects: () => projects.summaries(lazyProjectAuthority().currentScope()),\n        hydrate: (id) => hydrateProject(lazyProjectAuthority().currentScope(), id),');
  source = once(source, '        get: (projectId) => projects.get(projectId),\n        remove: (project) => removeProject(project),',
    '        get: (projectId) => projects.get(projectId),\n        hydrate: (projectId) => hydrateProject(lazyProjectAuthority().currentScope(), projectId),\n        remove: (project) => removeProject(project),');
  const addHook = '    app.get("/health", async () => ({ status: "ok" }));';
  source = once(source, addHook, `    const hydrateProject = async (scope, id) => {
        if (!scope) throw new Error("Project hydration requires a Host scope");
        return projects.hydrate(scope, id, async (project) => {
            projectWrites.initialize(project.id, await readWorkspaceVersion(project));
            await syncPluginType(project).catch((err) => app.log.warn({ err, projectId: project.id }, "Could not update the project's plugin type"));
        });
    };
    app.addHook("preHandler", async (request, reply) => {
        const authority = lazyProjectAuthority(), scope = authority.currentScope();
        if (!scope) throw new Error("Request requires a Host project scope");
        const plan = await authority.planRequest(scope, { method: request.method, url: request.url, route: request.routeOptions.url, params: request.params, body: request.body, externalRoots: request.headers[EXTERNAL_MCP_ROOTS_HEADER] });
        if (!plan || !Array.isArray(plan.hydrate)) throw new Error("Host did not classify the project request");
        const route = request.routeOptions.url ?? "";
        if (route.startsWith("/library/assets") && plan.sharedLibraryAuthorized !== true)
            throw new Error("Host did not authorize access to the shared Library");
        if ((route === "/library/assets" && request.method === "GET" || route === "/library/assets/:assetId/references" || route === "/library/assets/:assetId" && request.method === "DELETE") && plan.includesAllVisibleProjects !== true)
            throw new Error("Host did not authorize a complete project reference query");
        if (route === "/library/assets/:assetId" && request.method === "DELETE" && plan.allProjectReferencesVerified !== true)
            throw new Error("Host did not authorize every project reference to this shared asset");
        if (route === "/diagnostics/export" && plan.globalDiagnosticsAuthorized !== true)
            throw new Error("Host did not authorize shared diagnostic data");
        if (route === EXTERNAL_MCP_PATH && plan.externalMcpAuthorized !== true)
            throw new Error("Host did not authorize the external MCP session");
        if (route === "/projects" && request.method === "POST" && request.body?.workspacePath !== undefined && plan.workspaceRegistrationChecked !== true)
            throw new Error("Host did not verify the selected workspace registration");
        if (plan.existingProjectId && !plan.hydrate.includes(plan.existingProjectId))
            throw new Error("Host did not hydrate the existing project for the selected workspace");
        if ((route === "/usage" || route === "/projects/:projectId/plugin-data/:publisher/:name/usage") && plan.allConversationsAuthorized !== true)
            throw new Error("Host did not authorize every conversation used for statistics");
        const summaryRoute = request.method === "GET" && ["/projects/:projectId/cover", "/projects/:projectId/logo"].includes(request.routeOptions.url);
        if (request.params?.projectId && !summaryRoute && !plan.hydrate.includes(request.params.projectId))
            throw new Error("Host request plan does not authorize the requested project");
        const requestLease = await lazyRequests.begin(request, reply, scope, plan);
        try {
            for (const id of plan.hydrate) await hydrateProject(scope, id);
            await lazyRequests.assert(requestLease);
        } catch (cause) {
            await lazyRequests.failedBeforeHandler(requestLease);
            throw cause;
        }
    });
${addHook}`);
  source = once(source, '    app.get("/agent-notices", async (request) => notices.read(Number(request.query.after ?? 0) || 0));',
    '    const readScopedNotices = createLazyNoticeReader(notices);\n    app.get("/agent-notices", async (request) => readScopedNotices(lazyProjectAuthority().currentScope(), Number(request.query.after ?? 0) || 0));');
  source = once(source, '    const usageIndex = new UsageIndex(() => projects.list());',
`    const usageIndexes = new WeakMap();
    const usageIndex = { stats: () => {
        const authority = lazyProjectAuthority(), identity = authority.usageIdentity(authority.currentScope());
        if (!identity || typeof identity !== "object") throw new Error("Host did not provide an exact usage authorization identity");
        let index = usageIndexes.get(identity);
        if (!index) { index = new UsageIndex(() => projects.list()); usageIndexes.set(identity, index); }
        return index.stats();
    } };`);
  source = sectionReplace(source, '    app.post(EXTERNAL_MCP_PATH, { bodyLimit: 8 * 1024 * 1024 }, async (request, reply) => {', '    // Nothing is pushed to external agents,',
    '        const answer = await externalMcp.handle({',
    '        const authority = lazyProjectAuthority(), scope = authority.currentScope(), previousSession = firstHeader(request.headers["mcp-session-id"]);\n        if (previousSession) await authority.assertExternalSession(scope, previousSession);\n        const answer = await externalMcp.handle({');
  source = sectionReplace(source, '    app.post(EXTERNAL_MCP_PATH, { bodyLimit: 8 * 1024 * 1024 }, async (request, reply) => {', '    // Nothing is pushed to external agents,',
    '        reply.code(answer.status).headers(answer.headers ?? {});',
    '        const issuedSession = answer.headers?.["mcp-session-id"];\n        if (issuedSession && issuedSession !== previousSession) {\n            try { await authority.bindExternalSession(scope, issuedSession); }\n            catch (cause) { await externalMcp.end(request.headers.authorization, issuedSession).catch((error) => app.log.error({ err: error }, "Could not close unbound external MCP session")); throw cause; }\n        }\n        await authority.assertCurrent(scope);\n        reply.code(answer.status).headers(answer.headers ?? {});');
  source = once(source, '    app.delete(EXTERNAL_MCP_PATH, async (request, reply) => reply.code(await externalMcp.end(request.headers.authorization, firstHeader(request.headers["mcp-session-id"]))).send());',
`    app.delete(EXTERNAL_MCP_PATH, async (request, reply) => {
        const authority = lazyProjectAuthority(), scope = authority.currentScope(), session = firstHeader(request.headers["mcp-session-id"]);
        await authority.assertExternalSession(scope, session);
        const status = await externalMcp.end(request.headers.authorization, session);
        if (status === 204) await authority.releaseExternalSession(scope, session);
        await authority.assertCurrent(scope);
        return reply.code(status).send();
    });`);
  const scheduled = '    const scheduledMessages = new ScheduledMessages(dataDirectory, async (projectId, conversationId, prompt) => {';
  source = sectionReplace(source, scheduled, '    agents = ', '        const project = projects.get(projectId);',
    '        const project = await hydrateProject(lazyProjectAuthority().currentScope(), projectId);');
  source = sectionReplace(source, '    const limitContinuations = new LimitContinuations(async (projectId, conversationId) => {', '    agentRuntimes.onLimitsReported',
    '        const project = projects.get(projectId);', '        const project = await hydrateProject(lazyProjectAuthority().currentScope(), projectId);');
  source = once(source, '    app.get("/projects", async () => projects.list().filter((project) => project.type !== "plugin"));\n    const projectActivity = () => ({\n        activity: agents.projectActivity(),\n        names: projects.list().map(({ id, name, nameSource }) => ({ id, name, nameSource })),\n    });\n    app.get("/projects/activity", async () => projectActivity());',
`    app.get("/projects", async () => (await projects.summaries(lazyProjectAuthority().currentScope())).filter((project) => project.type !== "plugin"));
    const projectActivity = async (scope) => {
        const authority = lazyProjectAuthority();
        await authority.assertCurrent(scope);
        const names = (await projects.summaries(scope)).map(({ id, name, nameSource }) => ({ id, name, nameSource }));
        const allowed = new Set(names.map(({ id }) => id));
        const activity = agents.projectActivity().filter(({ projectId }) => allowed.has(projectId));
        await authority.assertCurrent(scope);
        return { activity, names };
    };
    app.get("/projects/activity", async () => projectActivity(lazyProjectAuthority().currentScope()));`);
  source = once(source, '    const openEventStream = (request, reply) => {', '    const openEventStream = (request, reply, validateHeartbeat, heartbeatMs = 15_000) => {');
  source = once(source, '            const heartbeat = setInterval(() => reply.raw.write(": heartbeat\\n\\n"), 15_000);', `            let validatingHeartbeat = false;
            const heartbeat = setInterval(() => {
                if (!validateHeartbeat) { reply.raw.write(": heartbeat\\n\\n"); return; }
                if (validatingHeartbeat) return;
                validatingHeartbeat = true;
                void Promise.resolve().then(validateHeartbeat).then(() => {
                    if (eventStreams.has(close)) reply.raw.write(": heartbeat\\n\\n");
                }, (cause) => {
                    app.log.warn({ err: cause }, "Project activity heartbeat scope expired or failed");
                    close();
                }).finally(() => { validatingHeartbeat = false; });
            }, heartbeatMs);`);
  source = section(source, '    app.get("/projects/activity/events", async (request, reply) => {', '    app.get("/examples",', `    app.get("/projects/activity/events", async (request, reply) => {
        const authority = lazyProjectAuthority(), scope = authority.currentScope();
        await authority.assertCurrent(scope);
        const keepOpen = openEventStream(request, reply, () => authority.runScope(scope, () => authority.assertCurrent(scope)), options.lazyProjectHeartbeatMs ?? 15_000);
        let sent = "", running = false, dirty = false, open = true;
        const send = async () => {
            if (!open) return;
            if (running) { dirty = true; return; }
            running = true;
            return authority.runScope(scope, async () => { try {
                do {
                    dirty = false;
                    const snapshot = JSON.stringify(await projectActivity(scope));
                    await authority.assertCurrent(scope);
                    if (open && snapshot !== sent) { sent = snapshot; reply.raw.write(\`event: activity\\ndata: \${snapshot}\\n\\n\`); }
                } while (dirty && open);
            } catch (cause) {
                open = false;
                activityStreams.delete(send);
                app.log.warn({ err: cause }, "Project activity stream scope expired or failed");
                reply.raw.end();
            } finally { running = false; } });
        };
        activityStreams.add(send);
        keepOpen(() => { open = false; activityStreams.delete(send); });
        await send();
    });
`);
  source = sectionReplace(source, '    app.get("/projects/:projectId/cover", async (request, reply) => {', '    app.get("/projects/:projectId/cover/state",',
    '        if (!projects.get(request.params.projectId))', '        if (!(await projects.summary(lazyProjectAuthority().currentScope(), request.params.projectId)))');
  source = sectionReplace(source, '    app.get("/projects/:projectId/cover", async (request, reply) => {', '    app.get("/projects/:projectId/cover/state",',
    'const cover = await projectCover(request.params.projectId);', 'const cover = await projects.summaryAsset(lazyProjectAuthority().currentScope(), request.params.projectId, "cover");');
  source = sectionReplace(source, '    app.get("/projects/:projectId/logo", async (request, reply) => {', '    app.put("/projects/:projectId/logo",',
    '        if (!projects.get(request.params.projectId))', '        if (!(await projects.summary(lazyProjectAuthority().currentScope(), request.params.projectId)))');
  return sectionReplace(source, '    app.get("/projects/:projectId/logo", async (request, reply) => {', '    app.put("/projects/:projectId/logo",',
    'const logo = await projects.logo(request.params.projectId);', 'const logo = await projects.summaryAsset(lazyProjectAuthority().currentScope(), request.params.projectId, "logo");');
}

function sectionReplace(source, start, end, before, after) {
  const from = source.indexOf(start), to = source.indexOf(end, from);
  if (from < 0 || to < 0 || source.indexOf(start, from + 1) >= 0 || source.indexOf(end, to + 1) >= 0) throw new Error(`Pinned lazy-project section changed: ${start}`);
  return source.slice(0, from) + once(source.slice(from, to), before, after) + source.slice(to);
}

/** Apply to upstream plugin-setup.js; setup state is selected by Host ticket. */
export function adaptOhMyGameLazyPluginSetup(source) {
  source = once(source, 'import { randomUUID } from "node:crypto";',
    'import { lazyProjectAuthority } from "../../../runtime/lazy-project-authority.mjs";\nimport { randomUUID } from "node:crypto";');
  source = sectionReplace(source, '    async create(pluginId, mode = pluginId ? "edit" : "create") {', '    async read(id) {',
    '            await this.#save(state);',
    '            await this.#save(state);\n            const authority = lazyProjectAuthority();\n            await authority.approveCreatedSetup(authority.currentScope(), { id, projectId: state.projectId });');
  source = sectionReplace(source, '    async create(pluginId, mode = pluginId ? "edit" : "create") {', '    async read(id) {',
    '        catch (cause) {\n            if (project)', '        catch (cause) {\n            this.#states.delete(id);\n            if (project)');
  source = section(source, '    #loadState(id) {', '    /** One read at a time,', `    #loadState(id) {
        if (!/^[0-9a-f-]{36}$/.test(id)) return Promise.reject(new Error("Invalid plugin setup session"));
        const authority = lazyProjectAuthority(), scope = authority.currentScope();
        return authority.withSetup(scope, id, async (target) => {
            const stored = target.record;
            if (!stored || typeof stored !== "object" || stored.id !== undefined && stored.id !== id) throw new Error("Host setup record is unavailable or mismatched");
            const project = stored.projectId && target.linkedProjectMissing !== true ? await this.projects.hydrate(stored.projectId) : undefined;
            if (project && this.projects.get(stored.projectId) !== project) throw new Error("Host did not admit the linked setup project");
            if (!project && target.allowAdoption !== true) throw new Error("Host did not authorize setup project adoption");
            const loaded = this.#states.get(id);
            if (loaded && loaded.projectId !== stored.projectId) throw new Error("Loaded setup no longer matches the Host record");
            const state = loaded ? Promise.resolve(loaded) : this.#loading.get(id) ?? this.#load(id, stored);
            return this.#forgetUninstalled(await state);
        });
    }
`);
  source = once(source, '    #load(id) {\n        const loading = (async () => {\n            const stored = JSON.parse(await readFile(path.join(this.#directory(id), "state.json"), "utf8"));',
    '    #load(id, stored) {\n        const loading = (async () => {');
  source = section(source, '    async #all() {', '    async remove(id) {', `    async #all(projectId) {
        const authority = lazyProjectAuthority(), scope = authority.currentScope();
        const ids = await authority.setupIds(scope, projectId ? { projectId } : {});
        return Promise.all(ids.map((id) => this.#loadState(id)));
    }
`);
  source = sectionReplace(source, '    async agentTools(project) {', '    #tool(state) {', '(await this.#all()).find(state => state.projectId === project.id)',
    '(await this.#all(project.id)).find(state => state.projectId === project.id)');
  source = sectionReplace(source, '    #tool(state) {', '    #save(state) {',
    '            execute: async (_callId, raw) => {\n                const params = raw;',
    '            execute: async (_callId, raw) => {\n                const authority = lazyProjectAuthority(), scope = authority.currentScope();\n                return authority.withSetup(scope, state.id, async (target) => {\n                if (target.record.projectId !== state.projectId) throw new Error("Host setup target changed before tool execution");\n                const params = raw;');
  return sectionReplace(source, '    #tool(state) {', '    #save(state) {', '                }\n            },\n        };',
    '                }\n                });\n            },\n        };');
}

/** Apply to upstream external-mcp.js; all session/job authority stays in Host. */
export function adaptOhMyGameLazyExternalMcp(source) {
  source = once(source, 'import { randomBytes, randomUUID } from "node:crypto";',
    'import { lazyProjectAuthority } from "../../../runtime/lazy-project-authority.mjs";\nimport { randomBytes, randomUUID } from "node:crypto";');
  source = once(source, 'for (const project of this.#options.projects()) {', 'for (const project of await this.#options.projects()) {');
  source = section(source, '    #project(session) {', '    async #answer(session,', `    async #project(session) {
        return session.projectId ? this.#options.hydrate(session.projectId) : undefined;
    }
`);
  const lookup = 'const project = this.#project(session);';
  if (source.split(lookup).length !== 5) throw new Error("Pinned lazy external-MCP project uses changed");
  source = source.replaceAll(lookup, 'const project = await this.#project(session);');
  source = once(source, 'projects: this.#options.projects().map((project) => ({', 'projects: (await this.#options.projects()).map((project) => ({');
  source = once(source, 'const project = this.#options\n                    .projects()\n                    .find((candidate) => candidate.id === value) ??',
    'const project = (await this.#options.projects())\n                    .find((candidate) => candidate.id === value) ??');
  source = once(source, '                session.explicit = true;\n                await this.#bind(session, project.id);\n                return json(describe(project));',
    '                const ready = await this.#options.hydrate(project.id);\n                if (!ready) return failure("Project is no longer available");\n                session.explicit = true;\n                await this.#bind(session, ready.id);\n                return json(describe(ready));');
  source = once(source, 'return this.#jobCall(name, input);', 'return this.#jobCall(session, name, input);');
  source = once(source, '    async #jobCall(name, input) {\n        const job = typeof input.jobId === "string" ? this.#jobs.get(input.jobId) : undefined;',
    '    async #jobCall(session, name, input) {\n        const authority = lazyProjectAuthority();\n        await authority.assertExternalJob(authority.currentScope(), { jobId: input.jobId, action: name, sessionId: session.id });\n        const job = typeof input.jobId === "string" ? this.#jobs.get(input.jobId) : undefined;');
  const before = `        const job = {
            id: randomUUID(),
            tool: name,
            projectId: project.id,
            status: "running",
            controller,
            done: Promise.resolve(),
        };
        job.done = bridge
            .call(name, input, callId, controller.signal)
            .then((outcome) => {
            job.outcome = outcome;
            if (job.status === "running")
                job.status = outcome.isError ? "failed" : "succeeded";
            job.finishedAt = this.#now();
        });`;
  const after = `        const authority = lazyProjectAuthority(), scope = authority.currentScope(), id = randomUUID();
        const claim = await authority.beginExternalJob(scope, { jobId: id, projectId: project.id, tool: name, sessionId: session.id });
        const job = { id, tool: name, projectId: project.id, status: "running", controller, done: Promise.resolve() };
        const run = Promise.resolve().then(() => authority.runExternalJob(claim, () => bridge.call(name, input, callId, controller.signal)));
        job.done = run.then(async (outcome) => {
            await authority.finishExternalJob(claim, { ok: !outcome.isError });
            return outcome;
        }, async (error) => {
            await authority.finishExternalJob(claim, { ok: false, error: error instanceof Error ? error.message : String(error) });
            throw error;
        }).then((outcome) => {
            job.outcome = outcome;
            if (job.status === "running") job.status = outcome.isError ? "failed" : "succeeded";
            job.finishedAt = this.#now();
        }, (error) => {
            const message = error instanceof Error ? error.message : String(error);
            job.outcome = failure(\`External job failed or its Host receipt is unconfirmed: \${message}\`);
            if (job.status === "running") job.status = "failed";
            job.finishedAt = this.#now();
            console.error("OhMyGame external job failed", { jobId: id, error: message });
        });`;
  return once(source, before, after);
}

/** Read the Library index at startup; inspect each old asset only when used. */
export function adaptOhMyGameLazyAssetLibrary(source) {
  source = once(source, 'import { randomUUID } from "node:crypto";',
    'import { lazyProjectAuthority } from "../../../runtime/lazy-project-authority.mjs";\nimport { randomUUID } from "node:crypto";');
  source = once(source, '    #state = emptyLibrary();', '    #state = emptyLibrary();\n    #dimensionCache = new Map();\n    #dimensionPending = new Map();');
  source = section(source, '    async load() {', '    list() {', `    async load() {
        try {
            const parsed = JSON.parse(await readFile(this.#metadataFile, "utf8"));
            const stored = parseLibrary(parsed);
            if (!stored) throw new Error("Invalid Library metadata");
            this.#state = stored;
        } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
`);
  source = once(source, '        return [...this.#state.assets].sort((left, right) => right.createdAt.localeCompare(left.createdAt));',
    '        return this.#state.assets.map((asset) => { const dimensions = this.#dimensionCache.get(asset.id); return dimensions ? { ...asset, ...dimensions } : asset; }).sort((left, right) => right.createdAt.localeCompare(left.createdAt));');
  source = once(source, '        return this.#state.assets.find((asset) => asset.id === id);',
    '        const asset = this.#state.assets.find((item) => item.id === id), dimensions = this.#dimensionCache.get(id);\n        return asset && dimensions ? { ...asset, ...dimensions } : asset;');
  source = sectionReplace(source, '    async add(fileName, contents, options = {}) {', '    async addFile(',
    '            const id = randomUUID();', '            await mkdir(this.#filesDirectory, { recursive: true });\n            const id = randomUUID();');
  source = sectionReplace(source, '    async addFile(fileName, sourcePath, options = {}) {', '    async content(',
    '            const id = randomUUID();', '            await mkdir(this.#filesDirectory, { recursive: true });\n            const id = randomUUID();');
  source = sectionReplace(source, '    async content(id) {', '    async rename(', '        const asset = this.get(id);', '        const asset = await this.ensureDimensions(id);');
  source = once(source, '    async rename(id, name) {', `    async ensureDimensions(id) {
        const pending = this.#dimensionPending.get(id);
        if (pending) return pending;
        const operation = (async () => {
            const original = this.#state.assets.find((item) => item.id === id);
            const asset = this.get(id);
            if (!asset) throw new AssetLibraryError("Library asset not found", 404);
            if (asset.width !== undefined || (asset.mediaType !== "image" && asset.mediaType !== "video")) return asset;
            const file = this.#contentPath(asset.id, asset.name);
            for (const directory of [path.dirname(this.#filesDirectory), this.#filesDirectory]) {
                let info;
                try { info = await lstat(directory); }
                catch (error) { if (error.code === "ENOENT") throw new AssetLibraryError("Library asset content not found", 404); throw error; }
                if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Unsafe Library directory for dimensions");
            }
            let before;
            try { before = await lstat(file); }
            catch (error) { if (error.code === "ENOENT") throw new AssetLibraryError("Library asset content not found", 404); throw error; }
            if (before.isSymbolicLink() || !before.isFile()) throw new Error("Unsafe Library asset for dimensions");
            const updated = await this.#withDimensions(asset);
            const after = await lstat(file);
            if (after.isSymbolicLink() || !after.isFile() || ["dev", "ino", "size", "mtimeMs", "ctimeMs"].some((key) => before[key] !== after[key]))
                throw new Error("Library asset changed while reading dimensions");
            const current = this.#state.assets.find((item) => item.id === id);
            if (!current) throw new AssetLibraryError("Library asset not found", 404);
            if (current !== original) return this.get(id);
            if (updated !== asset) {
                this.#dimensionCache.set(id, { width: updated.width, height: updated.height });
            }
            return updated;
        })();
        this.#dimensionPending.set(id, operation);
        const release = () => { if (this.#dimensionPending.get(id) === operation) this.#dimensionPending.delete(id); };
        void operation.then(release, release);
        return operation;
    }
    async maintainDimensions(id) {
        const authority = lazyProjectAuthority(), scope = authority.currentScope();
        return authority.withLibraryMaintenance(scope, id, async () => {
            await this.ensureDimensions(id);
            return this.#mutate(async () => {
                if (!this.#state.assets.some((asset) => asset.id === id)) throw new AssetLibraryError("Library asset not found", 404);
                const dimensions = this.#dimensionCache.get(id);
                if (dimensions) {
                    const state = { ...this.#state, assets: this.#state.assets.map((asset) => asset.id === id ? { ...asset, ...dimensions } : asset) };
                    await this.#write(state);
                    this.#state = state;
                }
                return this.get(id);
            });
        });
    }
    async rename(id, name) {`);
  return sectionReplace(source, '    async delete(id) {', '    #existing(sourceKey) {',
    '            await rm(this.#contentPath(asset.id, asset.name), { force: true });',
    '            await rm(this.#contentPath(asset.id, asset.name), { force: true });\n            this.#dimensionCache.delete(id);');
}
