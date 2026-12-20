import { createHash } from "node:crypto";

function replaceOnce(source, before, after) {
  if (source.split(before).length !== 2) throw new Error(`Pinned OhMyGame model dependency changed: ${before.slice(0, 100)}`);
  return source.replace(before, after);
}

function replaceRange(source, start, end, digest, replacement, offset = 0) {
  const first = source.indexOf(start, offset);
  const last = source.indexOf(end, first + start.length);
  if (first < 0 || last < 0 || createHash("sha256").update(source.slice(first, last)).digest("hex") !== digest) throw new Error(`Pinned OhMyGame model block changed: ${start}`);
  return source.slice(0, first) + replacement + source.slice(last);
}

/** Transform only the immutable source's private staged dist/daemon/app.js copy. */
export function adaptOhMyGameModelsApp(source) {
  source = replaceOnce(source, "    let modelRuntimePromise;", `    const hostModels = globalThis.__PI_OWN_OHMYGAME_MODELS__;
    if (!hostModels || typeof hostModels.catalog !== "function") throw new Error("OhMyGame Host model catalog bridge is missing");
    let modelRuntimePromise;`);
  source = replaceOnce(source, `        await syncOpenAIEndpoint(runtime);
        catalogRefresh.schedule(runtime);
        return runtime;`, `        await syncOpenAIEndpoint(runtime);
        catalogRefresh.schedule(runtime);
        return wrapHostModelRuntime(runtime, hostModels, hostModelExecution);`);
  source = replaceRange(source, "    const availableModel = async (provider, id) => {", "    const publishConversationRenamed =",
    "6d680b8f9cdee56feb06b9d178041ea59908c88cd91247fa24aeec751fd2a072", `    const availableModel = async (provider, id, selection) => {
        const hostModel = hostModels.availableModel(provider, id, selection);
        if (hostModel) return hostRuntimeModel(hostModel);
        if (!providerEnabled(provider)) return undefined;
        const runtime = await getModelRuntime();
        return runtime.__piOwnHasLocalAuth?.(provider) ? resolveModel(runtime, (await runtime.getAvailable(provider)).find((model) => model.id === id)) : undefined;
    };
`);
  source = replaceOnce(source, `        const selected = await availableModel(model.provider, model.id);
        if (!selected || signal.aborted)
            return undefined;
        const runtime = await getModelRuntime();
        return generateProjectName(runtime, selected, prompt, signal);`, `        const selected = await availableModel(model.provider, model.id);
        if (!selected || signal.aborted)
            return undefined;
        const runtime = await getModelRuntime();
        return generateProjectName(runtime, hostRuntimeModel(selected), prompt, signal);`);
  source = replaceOnce(source, `        const runtime = await getModelRuntime();
        const settings = SettingsManager.create(project.workspacePath, piAgentDirectory);
        const provider = settings.getDefaultProvider();
        const id = settings.getDefaultModel();
        const selected = request.body.model ?? (provider && id ? { provider, id } : undefined);
        if (!selected)
            return reply.code(409).send({ error: "No language model is configured" });
        if (!providerEnabled(selected.provider))
            return reply.code(409).send({ error: "The selected provider is disabled. Enable it in Settings to continue." });
        const model = resolveModel(runtime, runtime.getModel(selected.provider, selected.id));
        if (!model || !runtime.hasConfiguredAuth(selected.provider))
            return reply.code(409).send({ error: "The selected language model is not available" });
        if (request.body.reasoningLevel && !supportedReasoningLevels(model).includes(request.body.reasoningLevel)) {
            return reply.code(400).send({ error: "The selected language model does not support this reasoning level" });
        }
        const reasoningLevel = effectiveReasoningLevel(model, request.body.reasoningLevel, defaultReasoningLevel(project.workspacePath, piAgentDirectory));`, `        const runtime = await getModelRuntime();
        const selection = { projectId: project.id };
        const hostDefault = request.body.model ? undefined : await defaultPiModel(selection);
        const selected = request.body.model ?? (hostDefault ? { provider: hostDefault.provider, id: hostDefault.id } : configuredDefaultModel(project.workspacePath, piAgentDirectory));
        if (!selected)
            return reply.code(409).send({ error: "No language model is configured" });
        if (!providerEnabled(selected.provider))
            return reply.code(409).send({ error: "The selected provider is disabled. Enable it in Settings to continue." });
        const hostSelected = hostModels.availableModel(selected.provider, selected.id, selection);
        const localModel = runtime.__piOwnHasLocalAuth?.(selected.provider) ? resolveModel(runtime, runtime.getModel(selected.provider, selected.id)) : undefined;
        const model = localModel ?? (hostSelected ? hostRuntimeModel(hostSelected) : undefined);
        if (!model)
            return reply.code(409).send({ error: "The selected language model is not available" });
        if (request.body.reasoningLevel && !supportedReasoningLevels(model).includes(request.body.reasoningLevel)) {
            return reply.code(400).send({ error: "The selected language model does not support this reasoning level" });
        }
        const fallbackLevel = hostSelected ? hostModels.defaultReasoningLevel(selection) : defaultReasoningLevel(project.workspacePath, piAgentDirectory);
        const reasoningLevel = effectiveReasoningLevel(model, request.body.reasoningLevel, fallbackLevel);`);
  source = replaceRange(source, '    app.get("/models", ', "    const providerSummaries =",
    "227f5b547bcd4c30151ea83ba8fb38405bb07cb40d1ec301268cb8d31c42a13b", `    app.get("/models", async () => hostModels.catalog());
    app.put("/models/default", { schema: agentDefaultsSchema }, async (request, reply) => {
        if (request.body.nativeReasoningLevel !== undefined || isAgentRuntimeId(request.body.model.provider)) return reply.code(400).send({ error: "Native CLI model defaults require an explicit Host runtime adapter" });
        const model = await availableModel(request.body.model.provider, request.body.model.id);
        if (!model) return reply.code(400).send({ error: "Model is not available" });
        if (!supportedReasoningLevels(model).includes(request.body.reasoningLevel)) return reply.code(400).send({ error: "Reasoning level is not available for this model" });
        hostModels.setDefaults(request.body.model, request.body.reasoningLevel);
        return reply.code(204).send();
    });
`);
  source = replaceRange(source, "    async function defaultPiModel() {", '    app.post("/projects/:projectId/conversations", ',
    "e8858d0f0e453edfb0da76dbd0a814196d6b1c3dea7a4a0484a1dac697d7d989", `    async function defaultPiModel(selection) { return hostModels.defaultModel(selection); }
    async function startConversationOnDefault(project, conversation) {
        const selection = { projectId: project.id, conversationId: conversation.summary.id };
        const selected = await defaultPiModel(selection);
        if (!selected) return undefined;
        const model = { provider: selected.provider, id: selected.id };
        conversations.setModel(project, conversation, model);
        conversations.setReasoningLevel(project, conversation, effectiveReasoningLevel(selected, undefined, hostModels.defaultReasoningLevel(selection)));
        return model;
    }
`);
  const conversationStart = source.indexOf('    app.post("/projects/:projectId/conversations", ');
  source = replaceRange(source, "        const defaults = agentRuntimes.settings.defaultModel();", "        if (request.body?.nativeReasoningLevel !== undefined)",
    "4275aa9f629e32f9c0630454a7e84baa9a3f9d67dca093448b397230cdc4b4e5", `        const requestedModel = request.body?.model;
        if (requestedModel && isAgentRuntimeId(requestedModel.provider)) return reply.code(400).send({ error: "Native CLI conversation models require an explicit Host runtime adapter" });
        const piModel = requestedModel ? undefined : await defaultPiModel({ projectId: project.id });
`, conversationStart);
  source = replaceOnce(source, "await availableModel(requestedModel.provider, requestedModel.id)", "await availableModel(requestedModel.provider, requestedModel.id, { projectId: project.id })");
  source = replaceOnce(source, "effectiveReasoningLevel(selectedModel, undefined, defaultReasoningLevel(dataDirectory, piAgentDirectory))", "effectiveReasoningLevel(selectedModel, undefined, hostModels.defaultReasoningLevel({ projectId: project.id }))");
  source = replaceOnce(source, "const agentRuntime = modelRef && isAgentRuntimeId(modelRef.provider) ? modelRef.provider : undefined;", `if (modelRef && isAgentRuntimeId(modelRef.provider)) return reply.code(400).send({ error: "Native CLI conversation models require an explicit Host runtime adapter" });
        const agentRuntime = undefined;`);
  source = replaceOnce(source, `        const runtime = modelRef && !agentRuntime ? await getModelRuntime() : undefined;
        const model = runtime && modelRef ? resolveModel(runtime, runtime.getModel(modelRef.provider, modelRef.id)) : undefined;`, `        const model = modelRef ? await availableModel(modelRef.provider, modelRef.id, { projectId: project.id, conversationId: conversation.summary.id }) : undefined;`);
  source = replaceOnce(source, "const agentModel = isAgentRuntimeId(request.body.provider) ? await agentRuntimes.model(request.body.provider, request.body.id, isAccountRuntimeId(request.body.provider) ? accountProfiles[request.body.provider] ?? \"system\" : undefined) : undefined;", `if (isAgentRuntimeId(request.body.provider)) return reply.code(400).send({ error: "Native CLI conversation models require an explicit Host runtime adapter" });
        const agentModel = undefined;`);
  source = replaceOnce(source, "await availableModel(request.body.provider, request.body.id)", "await availableModel(request.body.provider, request.body.id, { projectId: project.id, conversationId: conversation.summary.id })");
  source = replaceOnce(source, "await availableModel(modelRef.provider, modelRef.id);", "await availableModel(modelRef.provider, modelRef.id, { projectId: project.id, conversationId: conversation.summary.id });");
  source = replaceOnce(source, "if (isAgentRuntimeId(modelRef.provider)) {", `if (isAgentRuntimeId(modelRef.provider)) return reply.code(400).send({ error: "Native CLI reasoning requires an explicit Host runtime adapter" });
        if (isAgentRuntimeId(modelRef.provider)) {`);
  source = replaceOnce(source, "(await availableModel(model.provider, model.id))?.contextWindow", "(await availableModel(model.provider, model.id, { projectId: project.id, conversationId: conversation.summary.id }))?.contextWindow");
  // Conversation routes scope fallback reasoning to the exact conversation.
  const firstConversation = source.indexOf('    app.post("/projects/:projectId/conversations", ');
  const beforeConversations = source.slice(0, firstConversation);
  let conversations = source.slice(firstConversation);
  const fallback = "defaultReasoningLevel(project.workspacePath, piAgentDirectory)";
  if (conversations.split(fallback).length !== 3) throw new Error("Pinned OhMyGame conversation reasoning defaults changed");
  conversations = conversations.replaceAll(fallback, "hostModels.defaultReasoningLevel({ projectId: project.id, conversationId: conversation.summary.id })");
  source = beforeConversations + conversations;
  const onboarding = `            const runtime = await getModelRuntime();
            const available = resolveModels(runtime, (await runtime.getAvailable()).filter((model) => providerEnabled(model.provider)))
                .filter((model) => providerModelSettings.isVisible(model));
            if (!available.length && !(await agentRuntimes.models()).models.length)`;
  source = replaceOnce(source, onboarding, `            const available = hostModels.snapshot().models;
            if (!available.length)`);
  if (!source.includes("supportedReasoningLevels(model)")) throw new Error("Pinned OhMyGame reasoning helper changed");
  source = source.replaceAll("supportedReasoningLevels(", "hostSupportedReasoningLevels(");
  source = replaceOnce(source, "export function createApp(options = {}) {", `function hostSupportedReasoningLevels(model) {
    return Array.isArray(model.reasoningLevels) ? model.reasoningLevels : supportedReasoningLevels(model);
}
function hostRuntimeModel(model) {
    if (!model) return undefined;
    return {
        ...model,
        input: Array.isArray(model.input) && model.input.length ? model.input : ["text"],
        maxTokens: Number.isSafeInteger(model.maxTokens) && model.maxTokens > 0 ? model.maxTokens : 8192,
        contextWindow: Number.isSafeInteger(model.contextWindow) && model.contextWindow > 0 ? model.contextWindow : 128000,
        cost: model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
}
function wrapHostModelRuntime(runtime, hostModels, hostModelExecution) {
    const hasLocalAuth = (id) => runtime.hasConfiguredAuth(id);
    const hostProvider = (id) => !hasLocalAuth(id) ? hostModels.tryProvider?.(id) : undefined;
    const overrides = {
        __piOwnHasLocalAuth: hasLocalAuth,
        hasConfiguredAuth(id) {
            return hasLocalAuth(id) || Boolean(hostModels.tryProvider?.(id)?.configured);
        },
        isUsingOAuth(id) {
            return hasLocalAuth(id) ? runtime.isUsingOAuth(id) : hostModels.tryProvider?.(id)?.credentialType === "oauth";
        },
        getProviderAuthStatus(id) {
            if (hasLocalAuth(id)) return runtime.getProviderAuthStatus(id);
            if (hostModels.tryProvider?.(id)?.configured) return { configured: true, source: "runtime", label: "Pi Host" };
            return runtime.getProviderAuthStatus(id);
        },
        getProvider(id) {
            const base = runtime.getProvider(id);
            const inherited = hostProvider(id);
            if (base && inherited?.configured) {
                const { refreshModels: _, ...rest } = base;
                return { ...rest, ...(inherited.baseUrl ? { baseUrl: inherited.baseUrl } : {}) };
            }
            if (base) return base;
            if (inherited) return { id: inherited.id, name: inherited.name, ...(inherited.baseUrl ? { baseUrl: inherited.baseUrl } : {}), auth: {} };
            return undefined;
        },
        getProviders() {
            const base = runtime.getProviders().map((entry) => overrides.getProvider(entry.id) ?? entry);
            const seen = new Set(base.map((entry) => entry.id));
            for (const inherited of hostModels.tryProviders?.() ?? []) {
                if (!seen.has(inherited.id)) {
                    seen.add(inherited.id);
                    base.push({ id: inherited.id, name: inherited.name, ...(inherited.baseUrl ? { baseUrl: inherited.baseUrl } : {}), auth: {} });
                }
            }
            return base;
        },
        getModels(providerId) {
            const base = [...runtime.getModels(providerId)];
            const seen = new Set(base.map((entry) => \`\${entry.provider}\\u0000\${entry.id}\`));
            for (const model of hostModels.trySnapshot?.()?.models ?? []) {
                if (providerId && model.provider !== providerId) continue;
                const key = \`\${model.provider}\\u0000\${model.id}\`;
                if (!seen.has(key)) {
                    seen.add(key);
                    base.push(hostRuntimeModel(model));
                }
            }
            return base;
        },
        getModel(providerId, modelId) {
            const local = runtime.getModel(providerId, modelId);
            if (local && hasLocalAuth(providerId)) return local;
            const inherited = (hostModels.trySnapshot?.()?.models ?? []).find((entry) => entry.provider === providerId && entry.id === modelId);
            return inherited ? hostRuntimeModel(inherited) : local;
        },
        async getAvailable(providerId, callOptions) {
            const base = [...await runtime.getAvailable(providerId, callOptions)];
            const seen = new Set(base.map((entry) => \`\${entry.provider}\\u0000\${entry.id}\`));
            for (const model of hostModels.trySnapshot?.()?.models ?? []) {
                if (providerId && model.provider !== providerId) continue;
                const key = \`\${model.provider}\\u0000\${model.id}\`;
                if (!seen.has(key)) {
                    seen.add(key);
                    base.push(hostRuntimeModel(model));
                }
            }
            return base;
        },
        async listCredentials(callOptions) {
            const base = [...await runtime.listCredentials(callOptions)];
            const seen = new Set(base.map((entry) => entry.providerId));
            for (const inherited of hostModels.tryProviders?.() ?? []) {
                if (inherited.configured && !seen.has(inherited.id) && (inherited.credentialType === "api_key" || inherited.credentialType === "oauth")) {
                    seen.add(inherited.id);
                    base.push({ providerId: inherited.id, type: inherited.credentialType });
                }
            }
            return base;
        },
        async getAuth(target, callOptions) {
            const providerId = typeof target === "string" ? target : target?.provider;
            if (!providerId || hasLocalAuth(providerId)) return runtime.getAuth(target, callOptions);
            const inherited = hostModels.tryProvider?.(providerId);
            if (inherited?.configured && hostModelExecution) {
                const baseUrl = inherited.baseUrl ?? runtime.getProvider(providerId)?.baseUrl;
                return { auth: { apiKey: "__pi_own_host_broker__:" + providerId, ...(baseUrl ? { baseUrl } : {}) } };
            }
            return runtime.getAuth(target, callOptions);
        },
        completeSimple(model, context, callOptions) {
            if (hasLocalAuth(model.provider) || !hostModelExecution) return runtime.completeSimple(model, context, callOptions);
            return hostModelExecution.completeSimple(model, context, callOptions);
        },
        streamSimple(model, context, callOptions) {
            if (hasLocalAuth(model.provider) || !hostModelExecution) return runtime.streamSimple(model, context, callOptions);
            return hostModelExecution.streamSimple(model, context, callOptions);
        },
    };
    return new Proxy(runtime, {
        get(target, property, receiver) {
            if (Object.hasOwn(overrides, property)) return overrides[property];
            const value = Reflect.get(target, property, receiver);
            return typeof value === "function" ? value.bind(target) : value;
        },
    });
}
export function createApp(options = {}) {
    const hostModelExecution = globalThis.__PI_OWN_OHMYGAME_MODEL_EXECUTION__;
    if (hostModelExecution && typeof hostModelExecution.wrapMediaFetch === "function") {
        options = {
            ...options,
            imageFetch: hostModelExecution.wrapMediaFetch(options.imageFetch),
            videoFetch: hostModelExecution.wrapMediaFetch(options.videoFetch),
            model3DFetch: hostModelExecution.wrapMediaFetch(options.model3DFetch),
            modelDiscoveryFetch: hostModelExecution.wrapMediaFetch(options.modelDiscoveryFetch),
        };
    }`);
  return source;
}
