import { getSupportedThinkingLevels, type Api, type AssistantMessage, type AssistantMessageEvent, type Context, type Model } from "@earendil-works/pi-ai";
import { getAgentDir, SettingsManager, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { contentHash } from "../../../packages/harness-core/src/canonical.ts";
import { isThinkingLevel, shadowingProjectKeys, writeDefaultPreferences, type DefaultPreferencesEdit } from "./default-preferences";
import { providerDisplayNames } from "./deferred-provider-models";
import { invalidateModelsCache } from "./models-cache";
import { orderSelectorModels, resolveVisibleModels, selectInitialModelScope } from "./model-scope";

export interface OhMyGameHostProviderSummary {
  id: string;
  name: string;
  configured: boolean;
  credentialType?: "api_key" | "oauth" | "env";
  baseUrl?: string;
  isCustom?: boolean;
}

export interface OhMyGameHostTextExecutionRequest {
  model: { provider: string; id: string };
  systemPrompt?: string;
  messages: unknown[];
  maxTokens?: number;
  reasoning?: string;
}

export interface OhMyGameHostMediaFetchRequest {
  providerId: string;
  url: string;
  method?: string;
  headers?: Record<string, string>;
  bodyBase64?: string;
}

export interface OhMyGameHostMediaFetchResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  bodyBase64: string;
}

/** Only public display/selection metadata may cross the daemon boundary. */
export interface OhMyGameModelCatalog {
  revision: string;
  models: Array<{
    provider: string; id: string; name: string; providerName: string; reasoning: boolean;
    reasoningLevels: string[]; input: string[]; contextWindow: number; maxTokens: number;
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
    thinkingLevelMap?: Record<string, string | null>;
  }>;
  providers?: OhMyGameHostProviderSummary[];
  defaultModel?: { provider: string; id: string };
  defaultReasoningLevel: string;
}

export interface OhMyGameModelOwner {
  cwd: string;
  runtime: ModelRuntime;
  /** The parent supplies a generation-bound check, not the worker. */
  assertCurrent(): void;
}

const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
let defaultsQueue: Promise<void> = Promise.resolve();

function checkSettings(settings: SettingsManager) {
  const failures = settings.drainErrors();
  if (failures.length) throw new AggregateError(failures.map((entry) => entry.error), "Cannot read the Host model preferences");
}

function publicModel(model: Model<Api>, names: Map<string, string>): OhMyGameModelCatalog["models"][number] {
  const map = model.thinkingLevelMap;
  const thinkingLevelMap: Record<string, string | null> = {};
  for (const level of LEVELS) {
    const value = map?.[level];
    if (value === null || typeof value === "string") thinkingLevelMap[level] = value;
  }
  const numbers = [model.contextWindow, model.maxTokens, model.cost?.input, model.cost?.output, model.cost?.cacheRead, model.cost?.cacheWrite];
  if (numbers.some((value) => typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
    throw new Error(`Host model metadata is invalid: ${model.provider}/${model.id}`);
  }
  return {
    provider: model.provider, id: model.id, name: model.name, providerName: names.get(model.provider) ?? model.provider,
    reasoning: model.reasoning, reasoningLevels: getSupportedThinkingLevels(model), input: [...model.input],
    contextWindow: model.contextWindow, maxTokens: model.maxTokens,
    cost: { input: model.cost.input, output: model.cost.output, cacheRead: model.cost.cacheRead, cacheWrite: model.cost.cacheWrite },
    ...(Object.keys(thinkingLevelMap).length ? { thinkingLevelMap } : {}),
  };
}

async function readCatalog(owner: OhMyGameModelOwner, settings: SettingsManager): Promise<OhMyGameModelCatalog> {
  owner.assertCurrent();
  checkSettings(settings);
  const error = owner.runtime.getError();
  if (error) throw new Error("The Host model registry failed to load", { cause: error });
  const scope = await resolveVisibleModels(owner.runtime, settings.getEnabledModels());
  owner.assertCurrent();
  const provider = settings.getDefaultProvider(), modelId = settings.getDefaultModel();
  const selected = selectInitialModelScope(scope, provider && modelId ? { defaultModel: { provider, modelId } } : {});
  const chosen = selected.model ?? orderSelectorModels(scope)[0];
  const names = providerDisplayNames(owner.runtime);
  const models = orderSelectorModels(scope).map((model) => publicModel(model, names));
  const levels = chosen ? getSupportedThinkingLevels(chosen) : ["off"];
  const requested = selected.thinkingLevel ?? (chosen ? settings.getModelThinkingLevel(chosen.provider, chosen.id) : undefined)
    ?? settings.getDefaultThinkingLevel() ?? "off";
  const defaultReasoningLevel = levels.includes(requested) ? requested : levels[0];
  if (!defaultReasoningLevel) throw new Error("The Host default model has no valid reasoning level");
  const credentials = typeof owner.runtime.listCredentials === "function"
    ? new Map((await owner.runtime.listCredentials()).map((cred) => [cred.providerId, cred.type]))
    : new Map<string, string>();
  const providers: OhMyGameHostProviderSummary[] = owner.runtime.getProviders()
    .filter((item) => !["codex-cli", "claude-code-cli", "opencode-cli"].includes(item.id))
    .map((item) => {
      const configured = typeof owner.runtime.hasConfiguredAuth === "function"
        ? owner.runtime.hasConfiguredAuth(item.id)
        : models.some((m) => m.provider === item.id);
      const rawType = credentials.get(item.id);
      const oauth = typeof owner.runtime.isUsingOAuth === "function" && owner.runtime.isUsingOAuth(item.id);
      const credentialType: OhMyGameHostProviderSummary["credentialType"] = oauth || rawType === "oauth"
        ? "oauth"
        : rawType === "api_key"
          ? "api_key"
          : configured
            ? "env"
            : undefined;
      const baseUrl = typeof item.baseUrl === "string" && /^https?:\/\//iu.test(item.baseUrl) ? item.baseUrl.replace(/\/$/u, "") : undefined;
      return {
        id: item.id,
        name: names.get(item.id) ?? item.name ?? item.id,
        configured,
        ...(credentialType ? { credentialType } : {}),
        ...(baseUrl ? { baseUrl } : {}),
      };
    });
  const body = { models, providers, ...(chosen ? { defaultModel: { provider: chosen.provider, id: chosen.id } } : {}), defaultReasoningLevel };
  return { revision: contentHash(body), ...body };
}

/** Every call rereads shared settings, so another Host session's changes are visible. */
export async function readOhMyGameModelCatalog(owner: OhMyGameModelOwner): Promise<OhMyGameModelCatalog> {
  return readCatalog(owner, SettingsManager.create(owner.cwd, getAgentDir()));
}

/** Serialize with other game defaults, verify the catalog revision, and use the Host preference writer. */
export async function writeOhMyGameModelDefaults(
  owner: OhMyGameModelOwner,
  expectedRevision: string,
  value: { model: { provider: string; id: string }; reasoningLevel: unknown },
): Promise<OhMyGameModelCatalog> {
  const operation = defaultsQueue.then(async () => {
    owner.assertCurrent();
    if (typeof expectedRevision !== "string" || !value?.model || typeof value.model.provider !== "string"
      || typeof value.model.id !== "string" || !isThinkingLevel(value.reasoningLevel)) throw new Error("Invalid OhMyGame model defaults");
    const settings = SettingsManager.create(owner.cwd, getAgentDir());
    const catalog = await readCatalog(owner, settings);
    if (catalog.revision !== expectedRevision) throw new Error("The Host model catalog changed; refresh before saving defaults");
    const model = catalog.models.find((entry) => entry.provider === value.model.provider && entry.id === value.model.id);
    if (!model || !model.reasoningLevels.includes(value.reasoningLevel)) throw new Error("The selected Host model or reasoning level is unavailable");
    const edit: DefaultPreferencesEdit = { model: { provider: value.model.provider, modelId: value.model.id }, thinkingLevel: value.reasoningLevel };
    const shadowed = shadowingProjectKeys(settings, edit);
    if (shadowed.length) throw new Error(`Project settings override the requested Host defaults: ${shadowed.join(", ")}`);
    owner.assertCurrent();
    await writeDefaultPreferences(settings, edit);
    invalidateModelsCache();
    owner.assertCurrent();
    return readCatalog(owner, SettingsManager.create(owner.cwd, getAgentDir()));
  });
  defaultsQueue = operation.then(() => undefined, () => undefined);
  return operation;
}

const KNOWN_PROVIDER_ORIGINS: Record<string, string> = {
  openai: "https://api.openai.com",
  openrouter: "https://openrouter.ai",
  google: "https://generativelanguage.googleapis.com",
  anthropic: "https://api.anthropic.com",
  xai: "https://api.x.ai",
};

const OPENROUTER_ATTRIBUTION: Record<string, string> = {
  "HTTP-Referer": "https://ohmygame.ai/",
  "X-OpenRouter-Title": "OhMyGame",
  "X-OpenRouter-Categories": "game,native-app-builder",
};

const MAX_MEDIA_RESPONSE_BYTES = 64 * 1024 * 1024;

function validateUserContext(request: OhMyGameHostTextExecutionRequest, supportsImages: boolean): Context {
  if (request.systemPrompt !== undefined && (typeof request.systemPrompt !== "string" || Buffer.byteLength(request.systemPrompt, "utf8") > 128_000)) {
    throw new Error("Invalid OhMyGame Host system prompt");
  }
  if (!Array.isArray(request.messages) || request.messages.length === 0 || request.messages.length > 16) {
    throw new Error("Invalid OhMyGame Host message list");
  }
  let totalBytes = 0;
  const messages = request.messages.map((raw) => {
    if (!raw || typeof raw !== "object" || (raw as { role?: unknown }).role !== "user") {
      throw new Error("OhMyGame Host text generation accepts user messages only");
    }
    const content = (raw as { content?: unknown }).content;
    const timestamp = typeof (raw as { timestamp?: unknown }).timestamp === "number" && Number.isFinite((raw as { timestamp: number }).timestamp)
      ? (raw as { timestamp: number }).timestamp
      : Date.now();
    if (typeof content === "string") {
      totalBytes += Buffer.byteLength(content, "utf8");
      if (totalBytes > 8 * 1024 * 1024) throw new Error("OhMyGame Host prompt exceeds 8 MiB");
      return { role: "user" as const, content, timestamp };
    }
    if (!Array.isArray(content) || content.length === 0 || content.length > 64) {
      throw new Error("Invalid OhMyGame Host multimodal content");
    }
    const parts = content.map((part) => {
      if (!part || typeof part !== "object") throw new Error("Invalid OhMyGame Host content part");
      const kind = (part as { type?: unknown }).type;
      if (kind === "text") {
        const text = (part as { text?: unknown }).text;
        if (typeof text !== "string") throw new Error("Invalid OhMyGame Host text content part");
        totalBytes += Buffer.byteLength(text, "utf8");
        if (totalBytes > 16 * 1024 * 1024) throw new Error("OhMyGame Host prompt exceeds 16 MiB");
        return { type: "text" as const, text };
      }
      if (kind === "image") {
        if (!supportsImages) throw new Error("The selected Host model does not accept image inputs");
        const data = (part as { data?: unknown }).data;
        const mimeType = (part as { mimeType?: unknown }).mimeType;
        if (typeof data !== "string" || typeof mimeType !== "string" || !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mimeType)) {
          throw new Error("Invalid OhMyGame Host image content part");
        }
        totalBytes += data.length;
        if (totalBytes > 32 * 1024 * 1024) throw new Error("OhMyGame Host image prompt exceeds 32 MiB");
        return { type: "image" as const, data, mimeType };
      }
      throw new Error("Unsupported OhMyGame Host content part");
    });
    return { role: "user" as const, content: parts, timestamp };
  });
  return {
    ...(request.systemPrompt !== undefined ? { systemPrompt: request.systemPrompt } : {}),
    messages,
  };
}

function sanitizeAssistantMessage(message: AssistantMessage) {
  return {
    role: "assistant" as const,
    content: message.content.flatMap<{ type: "text"; text: string } | { type: "thinking"; thinking: string }>((part) => {
      if (part.type === "text") return [{ type: "text" as const, text: part.text }];
      if (part.type === "thinking") return [{ type: "thinking" as const, thinking: part.thinking }];
      return [];
    }),
    stopReason: message.stopReason,
    ...(message.errorMessage ? { errorMessage: message.errorMessage } : {}),
  };
}

async function resolveAdmittedExecutionModel(owner: OhMyGameModelOwner, request: OhMyGameHostTextExecutionRequest) {
  owner.assertCurrent();
  if (!request?.model || typeof request.model.provider !== "string" || typeof request.model.id !== "string") {
    throw new Error("Invalid OhMyGame Host model reference");
  }
  const catalog = await readCatalog(owner, SettingsManager.create(owner.cwd, getAgentDir()));
  const admitted = catalog.models.find((entry) => entry.provider === request.model.provider && entry.id === request.model.id);
  if (!admitted) throw new Error("The selected language model is outside the owner's admitted Host catalog");
  const model = owner.runtime.getModel(admitted.provider, admitted.id);
  if (!model) throw new Error("The selected language model is unavailable in the Host runtime");
  if (request.reasoning !== undefined && request.reasoning !== "off") {
    if (!isThinkingLevel(request.reasoning) || !admitted.reasoningLevels.includes(request.reasoning)) {
      throw new Error("The selected Host model does not support this reasoning level");
    }
  }
  const maxTokens = request.maxTokens !== undefined
    ? (Number.isSafeInteger(request.maxTokens) && request.maxTokens > 0 && request.maxTokens <= 64_000 ? request.maxTokens : undefined)
    : undefined;
  if (request.maxTokens !== undefined && maxTokens === undefined) throw new Error("Invalid OhMyGame Host maxTokens");
  const context = validateUserContext(request, admitted.input.includes("image"));
  let openRouter = model.provider === "openrouter";
  if (!openRouter && typeof model.baseUrl === "string") {
    try { openRouter = new URL(model.baseUrl).hostname === "openrouter.ai"; } catch {}
  }
  owner.assertCurrent();
  return {
    model,
    context,
    options: {
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      maxRetries: 0,
      ...(request.reasoning && request.reasoning !== "off" && isThinkingLevel(request.reasoning) ? { reasoning: request.reasoning } : {}),
      ...(openRouter ? { headers: { ...OPENROUTER_ATTRIBUTION } } : {}),
    },
  };
}

export async function executeOhMyGameHostCompletion(
  owner: OhMyGameModelOwner,
  request: OhMyGameHostTextExecutionRequest,
  signal?: AbortSignal,
) {
  const resolved = await resolveAdmittedExecutionModel(owner, request);
  const response = await owner.runtime.completeSimple(resolved.model, resolved.context, { ...resolved.options, signal });
  owner.assertCurrent();
  return sanitizeAssistantMessage(response);
}

export async function* executeOhMyGameHostStream(
  owner: OhMyGameModelOwner,
  request: OhMyGameHostTextExecutionRequest,
  signal?: AbortSignal,
): AsyncGenerator<Record<string, unknown>, void, undefined> {
  const resolved = await resolveAdmittedExecutionModel(owner, request);
  const stream: AsyncIterable<AssistantMessageEvent> = owner.runtime.streamSimple(resolved.model, resolved.context, { ...resolved.options, signal });
  for await (const event of stream) {
    owner.assertCurrent();
    if (event.type === "text_delta") {
      yield { type: "text_delta", contentIndex: event.contentIndex, delta: event.delta };
    } else if (event.type === "text_end") {
      yield { type: "text_end", contentIndex: event.contentIndex, content: event.content };
    } else if (event.type === "done") {
      yield { type: "done", reason: event.reason, message: sanitizeAssistantMessage(event.message) };
    } else if (event.type === "error") {
      yield { type: "error", reason: event.reason, error: sanitizeAssistantMessage(event.error) };
    }
  }
}

export async function proxyOhMyGameHostMedia(
  owner: OhMyGameModelOwner,
  request: OhMyGameHostMediaFetchRequest,
  signal?: AbortSignal,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<OhMyGameHostMediaFetchResponse> {
  owner.assertCurrent();
  const providerId = typeof request?.providerId === "string" ? request.providerId.trim() : "";
  if (!providerId || !/^[A-Za-z0-9._-]{1,100}$/u.test(providerId) || ["codex-cli", "claude-code-cli", "opencode-cli"].includes(providerId)) {
    throw Object.assign(new Error("Unsupported Host media provider"), { statusCode: 400 });
  }
  if (!owner.runtime.hasConfiguredAuth(providerId)) {
    throw Object.assign(new Error(`Host provider ${providerId} is not configured`), { statusCode: 503 });
  }
  const provider = owner.runtime.getProvider(providerId);
  const authResult = await owner.runtime.getAuth(providerId, { signal });
  owner.assertCurrent();
  const apiKey = authResult?.auth.apiKey;
  if (!apiKey) {
    throw Object.assign(new Error(`Host provider ${providerId} has no usable API key`), { statusCode: 503 });
  }
  let targetUrl: URL;
  try {
    targetUrl = new URL(request.url);
  } catch {
    throw Object.assign(new Error("Invalid Host media request URL"), { statusCode: 400 });
  }
  if (!["http:", "https:"].includes(targetUrl.protocol) || targetUrl.username || targetUrl.password) {
    throw Object.assign(new Error("Unsafe Host media request URL"), { statusCode: 400 });
  }
  const allowedOrigins = new Set<string>();
  for (const candidate of [authResult?.auth.baseUrl, provider?.baseUrl, KNOWN_PROVIDER_ORIGINS[providerId]]) {
    if (typeof candidate === "string" && candidate.trim()) {
      try { allowedOrigins.add(new URL(candidate).origin); } catch {}
    }
  }
  if (!allowedOrigins.has(targetUrl.origin)) {
    throw Object.assign(new Error(`Host media request origin ${targetUrl.origin} does not match configured ${providerId} endpoint`), { statusCode: 403 });
  }
  const forbiddenHeaders = new Set(["authorization", "x-goog-api-key", "x-api-key", "cookie", "host", "connection", "proxy-authorization", "transfer-encoding"]);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(authResult?.auth.headers ?? {})) {
    if (typeof v === "string" && !forbiddenHeaders.has(k.toLowerCase())) headers[k] = v;
  }
  for (const [k, v] of Object.entries(request.headers ?? {})) {
    if (typeof v === "string" && !forbiddenHeaders.has(k.toLowerCase())) headers[k] = v;
  }
  if (providerId === "openrouter" || targetUrl.hostname === "openrouter.ai") {
    for (const [k, v] of Object.entries(OPENROUTER_ATTRIBUTION)) {
      if (!Object.keys(headers).some((existing) => existing.toLowerCase() === k.toLowerCase())) headers[k] = v;
    }
  }
  if (providerId === "google" || targetUrl.hostname === "generativelanguage.googleapis.com") {
    headers["x-goog-api-key"] = apiKey;
  } else {
    headers.authorization = `Bearer ${apiKey}`;
  }
  const method = (request.method ?? "GET").toUpperCase();
  if (!["GET", "POST", "PUT", "DELETE"].includes(method)) {
    throw Object.assign(new Error("Unsupported Host media HTTP method"), { statusCode: 400 });
  }
  const body = request.bodyBase64 !== undefined ? Buffer.from(request.bodyBase64, "base64") : undefined;
  if (body && body.byteLength > MAX_MEDIA_RESPONSE_BYTES) {
    throw Object.assign(new Error("Host media request body exceeds 64 MiB"), { statusCode: 413 });
  }
  const response = await fetchImpl(targetUrl.toString(), {
    method,
    headers,
    ...(body && method !== "GET" ? { body } : {}),
    redirect: "manual",
    signal,
  });
  owner.assertCurrent();
  const responseBytes = Buffer.from(await response.arrayBuffer());
  if (responseBytes.byteLength > MAX_MEDIA_RESPONSE_BYTES) {
    throw Object.assign(new Error("Host media response exceeds 64 MiB"), { statusCode: 502 });
  }
  const responseHeaders: Record<string, string> = {};
  for (const [k, v] of response.headers.entries()) {
    const lower = k.toLowerCase();
    if (!["set-cookie", "connection", "transfer-encoding", "content-encoding", "content-length"].includes(lower)) {
      responseHeaders[lower] = v;
    }
  }
  return {
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders,
    bodyBase64: responseBytes.toString("base64"),
  };
}
