const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const nativeProviders = new Set(["codex-cli", "claude-code-cli", "opencode-cli"]);
const modelKey = (model) => JSON.stringify([model.provider, model.id]);

function text(value, field, maximum = 512) {
  if (typeof value !== "string" || !value || value.length > maximum || /[\u0000-\u001f]/u.test(value)) throw new Error(`Invalid OhMyGame model ${field}`);
  return value;
}

function reference(value) {
  if (!value || typeof value !== "object") throw new Error("Invalid OhMyGame model reference");
  return { provider: text(value.provider, "provider", 100), id: text(value.id, "id", 200) };
}

function reasoningLevels(model) {
  return model.reasoningLevels;
}

function safeModel(value) {
  const model = { ...reference(value), name: text(value.name, "name"), reasoning: value.reasoning };
  if (nativeProviders.has(model.provider)) throw new Error("Native CLI model metadata requires an explicit Host runtime adapter");
  if (typeof model.reasoning !== "boolean") throw new Error("Invalid OhMyGame model reasoning capability");
  if (value.enabled === false || value.disabled === true) throw new Error("Disabled models must be removed from the Host model catalog");
  if (value.providerName !== undefined) model.providerName = text(value.providerName, "provider display name");
  if (value.thinkingLevelMap !== undefined) {
    if (!value.thinkingLevelMap || typeof value.thinkingLevelMap !== "object" || Array.isArray(value.thinkingLevelMap)) throw new Error("Invalid OhMyGame thinking level map");
    model.thinkingLevelMap = {};
    for (const [level, mapped] of Object.entries(value.thinkingLevelMap)) {
      if (!levels.includes(level) || mapped !== null && typeof mapped !== "string") throw new Error("Invalid OhMyGame thinking level mapping");
      model.thinkingLevelMap[level] = mapped === null ? null : text(mapped, "thinking level mapping", 100);
    }
  }
  if (!Array.isArray(value.reasoningLevels) || !value.reasoningLevels.length || value.reasoningLevels.some((level) => !levels.includes(level)) || new Set(value.reasoningLevels).size !== value.reasoningLevels.length) throw new Error("Invalid OhMyGame Host reasoning levels");
  model.reasoningLevels = [...value.reasoningLevels];
  if (value.input !== undefined) {
    if (!Array.isArray(value.input) || value.input.some((kind) => !["text", "image"].includes(kind))) throw new Error("Invalid OhMyGame model input capability");
    model.input = [...new Set(value.input)];
  }
  for (const field of ["contextWindow", "maxTokens"]) if (value[field] !== undefined) {
    if (!Number.isSafeInteger(value[field]) || value[field] <= 0) throw new Error(`Invalid OhMyGame model ${field}`);
    model[field] = value[field];
  }
  if (value.cost !== undefined) {
    if (!value.cost || typeof value.cost !== "object") throw new Error("Invalid OhMyGame model cost");
    model.cost = {};
    for (const field of ["input", "output", "cacheRead", "cacheWrite"]) if (value.cost[field] !== undefined) {
      if (!Number.isFinite(value.cost[field]) || value.cost[field] < 0) throw new Error("Invalid OhMyGame model cost");
      model.cost[field] = value.cost[field];
    }
  }
  return model;
}

function safeProvider(value) {
  if (!value || typeof value !== "object") throw new Error("Invalid OhMyGame Host provider summary");
  const provider = {
    id: text(value.id, "provider id", 100),
    name: text(value.name ?? value.id, "provider name", 200),
    configured: Boolean(value.configured),
  };
  if (nativeProviders.has(provider.id)) return null;
  if (value.credentialType !== undefined) {
    if (!["api_key", "oauth", "env"].includes(value.credentialType)) throw new Error("Invalid OhMyGame Host credential type");
    provider.credentialType = value.credentialType;
  }
  if (value.baseUrl !== undefined) {
    const parsed = new URL(text(value.baseUrl, "provider baseUrl", 2000));
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error("Invalid OhMyGame Host provider baseUrl");
    provider.baseUrl = value.baseUrl.replace(/\/$/u, "");
  }
  if (value.isCustom !== undefined) provider.isCustom = Boolean(value.isCustom);
  return provider;
}

/** Reconstruct only metadata that is safe to expose to the mode Worker and iframe. */
export function projectModelCatalog(value) {
  if (!value || !Array.isArray(value.models) || value.models.length > 20_000) throw new Error("Invalid or oversized OhMyGame Host model catalog");
  const result = { revision: text(value.revision, "catalog revision", 256), models: value.models.map(safeModel), defaultReasoningLevel: value.defaultReasoningLevel };
  if (!levels.includes(result.defaultReasoningLevel)) throw new Error("Invalid OhMyGame Host default reasoning level");
  const keys = new Set(result.models.map(modelKey));
  if (keys.size !== result.models.length) throw new Error("Duplicate OhMyGame Host model identity");
  if (value.defaultModel !== undefined) {
    result.defaultModel = reference(value.defaultModel);
    if (!keys.has(modelKey(result.defaultModel))) throw new Error("OhMyGame Host default model is outside the admitted catalog");
  }
  if (value.providers !== undefined) {
    if (!Array.isArray(value.providers) || value.providers.length > 2_000) throw new Error("Invalid OhMyGame Host provider summary list");
    const providers = value.providers.map(safeProvider).filter(Boolean);
    const seenProviders = new Set(providers.map((item) => item.id));
    if (seenProviders.size !== providers.length) throw new Error("Duplicate OhMyGame Host provider summary");
    result.providers = providers;
  }
  if (Buffer.byteLength(JSON.stringify(result)) > 16 * 1024 * 1024) throw new Error("OhMyGame Host model metadata exceeds its 16 MiB limit");
  return result;
}

function selector(value = {}) {
  const result = {};
  for (const field of ["ownerSessionId", "projectId", "conversationId"]) if (value[field] !== undefined) result[field] = text(value[field], `scope ${field}`, 256);
  if (!result.ownerSessionId && !(result.projectId && result.conversationId)) throw new Error("OhMyGame model lookup requires an authenticated owner or durable conversation binding");
  return result;
}

/** resolveBinding must authorize the exact lease/project/conversation and supply assertCurrent(). */
export function createHostModelCatalog({ resolveBinding, readCatalog, setDefaults }) {
  if (typeof resolveBinding !== "function" || typeof readCatalog !== "function") throw new Error("OhMyGame Host model authority is required");
  return {
    async invoke(request, context) {
      if (!request || !["snapshot", "setDefaults"].includes(request.operation)) throw new Error("Unsupported OhMyGame model operation");
      const requested = selector(request.scope);
      const binding = await resolveBinding(requested, context);
      if (!binding || typeof binding.assertCurrent !== "function") throw new Error("OhMyGame Host model binding is unavailable");
      if (requested.ownerSessionId && binding.ownerSessionId !== requested.ownerSessionId) throw new Error("OhMyGame model owner binding does not match");
      binding.assertCurrent();
      const catalog = projectModelCatalog(await readCatalog(binding));
      binding.assertCurrent();
      if (request.operation === "snapshot") return catalog;
      if (typeof setDefaults !== "function") throw new Error("OhMyGame Host default preference mutation is not connected");
      if (request.expectedRevision !== catalog.revision) throw new Error("OhMyGame Host model catalog changed; refresh before saving defaults");
      const model = reference(request.model);
      const selected = catalog.models.find((entry) => modelKey(entry) === modelKey(model));
      if (!selected) throw new Error("OhMyGame model is outside the owner's admitted catalog");
      if (!reasoningLevels(selected).includes(request.reasoningLevel)) throw new Error("OhMyGame reasoning level is unavailable for this model");
      await setDefaults(binding, { model, reasoningLevel: request.reasoningLevel, expectedRevision: catalog.revision }, () => binding.assertCurrent());
      binding.assertCurrent();
      const updated = projectModelCatalog(await readCatalog(binding));
      binding.assertCurrent();
      if (!updated.defaultModel || modelKey(updated.defaultModel) !== modelKey(model) || updated.defaultReasoningLevel !== request.reasoningLevel) throw new Error("OhMyGame Host default preferences did not become effective");
      return updated;
    },
  };
}

/** call uses the authenticated synchronous bridge, which waits for Host confirmation. */
export function createWorkerModelCatalog({ call, resolveScope }) {
  if (typeof call !== "function" || typeof resolveScope !== "function") throw new Error("OhMyGame Worker model bridge is required");
  const invoke = (operation, selection, extra = {}) => {
    if (selection?.ownerSessionId !== undefined) throw new Error("OhMyGame model owner comes from trusted request context");
    const scope = selector({ ...selection, ...resolveScope(selection) });
    const result = call({ operation, scope, ...extra });
    if (result && typeof result.then === "function") throw new Error("OhMyGame Worker model metadata requires a synchronous Host bridge");
    return projectModelCatalog(result);
  };
  const trySnapshot = (selection) => {
    try {
      const candidate = { ...selection, ...resolveScope(selection) };
      if (!candidate.ownerSessionId && !(candidate.projectId && candidate.conversationId)) return undefined;
      return invoke("snapshot", selection);
    } catch {
      return undefined;
    }
  };
  return Object.freeze({
    snapshot(selection) { return invoke("snapshot", selection); },
    trySnapshot,
    tryProviders(selection) { return trySnapshot(selection)?.providers ?? []; },
    tryProvider(id, selection) { return (trySnapshot(selection)?.providers ?? []).find((item) => item.id === id); },
    catalog(selection) {
      const current = invoke("snapshot", selection);
      return {
        models: current.models.map((model) => ({ provider: model.provider, id: model.id, name: model.name, providerName: model.providerName ?? model.provider, reasoningLevels: reasoningLevels(model), ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}) })),
        ...(current.defaultModel ? { defaultModel: current.defaultModel } : {}),
        defaultReasoningLevel: current.defaultReasoningLevel,
      };
    },
    availableModel(provider, id, selection) { return invoke("snapshot", selection).models.find((model) => model.provider === provider && model.id === id); },
    defaultModel(selection) {
      const current = invoke("snapshot", selection);
      return current.defaultModel ? current.models.find((model) => modelKey(model) === modelKey(current.defaultModel)) : undefined;
    },
    defaultReasoningLevel(selection) { return invoke("snapshot", selection).defaultReasoningLevel; },
    setDefaults(model, reasoningLevel, selection) {
      const current = invoke("snapshot", selection);
      return invoke("setDefaults", selection, { model, reasoningLevel, expectedRevision: current.revision });
    },
  });
}
