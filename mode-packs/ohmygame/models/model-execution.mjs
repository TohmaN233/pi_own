import { randomUUID } from "node:crypto";

export const HOST_MEDIA_TOKEN_PREFIX = "__pi_own_host_broker__:";
const requestType = "ohmygame-model-exec-request";
const eventType = "ohmygame-model-exec-event";
const responseType = "ohmygame-model-exec-response";
const cancelType = "ohmygame-model-exec-cancel";
const MAX_MEDIA_BYTES = 64 * 1024 * 1024;

function send(channel, message) {
  return new Promise((resolve, reject) => {
    if (!channel.connected) return reject(new Error("OhMyGame Host model execution transport disconnected"));
    channel.send(message, (error) => (error ? reject(error) : resolve()));
  });
}

function extractSentinelProvider(headers) {
  if (!headers || typeof headers !== "object") return undefined;
  const cleaned = {};
  let providerId;
  const inspect = (key, rawValue) => {
    const value = String(rawValue ?? "");
    const lower = key.toLowerCase();
    if (lower === "authorization") {
      const match = /^Bearer\s+__pi_own_host_broker__:([A-Za-z0-9._-]+)$/u.exec(value.trim());
      if (match) {
        providerId = match[1];
        return;
      }
    }
    if (lower === "x-goog-api-key" || lower === "x-api-key") {
      if (value.trim().startsWith(HOST_MEDIA_TOKEN_PREFIX)) {
        const candidate = value.trim().slice(HOST_MEDIA_TOKEN_PREFIX.length);
        if (/^[A-Za-z0-9._-]+$/u.test(candidate)) {
          providerId = candidate;
          return;
        }
      }
    }
    cleaned[key] = value;
  };
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    for (const [k, v] of headers.entries()) inspect(k, v);
  } else if (Array.isArray(headers)) {
    for (const entry of headers) if (Array.isArray(entry) && entry.length === 2) inspect(entry[0], entry[1]);
  } else {
    for (const [k, v] of Object.entries(headers)) if (v !== undefined && v !== null) inspect(k, v);
  }
  return providerId ? { providerId, headers: cleaned } : undefined;
}

async function serializeBody(body) {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") {
    const buf = Buffer.from(body, "utf8");
    if (buf.byteLength > MAX_MEDIA_BYTES) throw new Error("OhMyGame Host media request body exceeds 64 MiB");
    return buf.toString("base64");
  }
  if (Buffer.isBuffer(body)) {
    if (body.byteLength > MAX_MEDIA_BYTES) throw new Error("OhMyGame Host media request body exceeds 64 MiB");
    return body.toString("base64");
  }
  if (body instanceof Uint8Array || body instanceof ArrayBuffer) {
    const buf = Buffer.from(body instanceof ArrayBuffer ? body : body.buffer, body instanceof ArrayBuffer ? 0 : body.byteOffset, body.byteLength);
    if (buf.byteLength > MAX_MEDIA_BYTES) throw new Error("OhMyGame Host media request body exceeds 64 MiB");
    return buf.toString("base64");
  }
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    const response = new Response(body);
    const contentType = response.headers.get("content-type") ?? undefined;
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > MAX_MEDIA_BYTES) throw new Error("OhMyGame Host media multipart request exceeds 64 MiB");
    return { base64: buf.toString("base64"), contentType };
  }
  throw new Error("Unsupported OhMyGame Host media request body type");
}

/** Worker-side execution client for Host-owned LLM and media requests. No Host credentials enter the Worker. */
export function attachWorkerModelExecution(channel, { resolveAdmission }) {
  if (typeof resolveAdmission !== "function") throw new Error("OhMyGame Worker model execution requires an admission resolver");
  const pending = new Map();
  let closed = false;

  const disconnect = () => {
    closed = true;
    for (const item of pending.values()) item.fail(new Error("OhMyGame Host model execution transport disconnected"));
    pending.clear();
  };

  const listener = (message) => {
    if (!message || typeof message.requestId !== "string") return;
    const item = pending.get(message.requestId);
    if (!item) return;
    if (message.type === eventType) {
      item.push?.(message.event);
      return;
    }
    if (message.type === responseType) {
      pending.delete(message.requestId);
      if (message.error) item.fail(Object.assign(new Error(message.error.message), { statusCode: message.error.statusCode, code: message.error.code }));
      else item.done(message.value);
    }
  };
  channel.on("message", listener);
  channel.once("disconnect", disconnect);

  function invokeStream(payload, signal) {
    if (closed) throw new Error("OhMyGame Host model execution is closed");
    signal?.throwIfAborted();
    const requestId = randomUUID();
    const queue = [];
    let waiter;
    let finished = false;
    let terminalError;
    const wake = () => {
      const current = waiter;
      waiter = undefined;
      current?.();
    };
    const abort = () => {
      void send(channel, { type: cancelType, requestId }).catch(() => {});
    };
    signal?.addEventListener("abort", abort, { once: true });
    pending.set(requestId, {
      push(event) {
        queue.push(event);
        wake();
      },
      done(value) {
        if (value !== undefined) queue.push(value);
        finished = true;
        wake();
      },
      fail(error) {
        terminalError = error;
        finished = true;
        wake();
      },
    });
    const started = send(channel, { type: requestType, requestId, ...payload }).catch((error) => {
      pending.delete(requestId);
      terminalError = error;
      finished = true;
      wake();
    });
    return (async function* () {
      try {
        await started;
        if (signal?.aborted) abort();
        while (true) {
          while (queue.length) yield queue.shift();
          if (terminalError) throw terminalError;
          if (finished) return;
          await new Promise((resolve) => { waiter = resolve; });
        }
      } finally {
        pending.delete(requestId);
        signal?.removeEventListener("abort", abort);
      }
    })();
  }

  async function invokeOnce(payload, signal) {
    if (closed) throw new Error("OhMyGame Host model execution is closed");
    signal?.throwIfAborted();
    const requestId = randomUUID();
    const abort = () => {
      void send(channel, { type: cancelType, requestId }).catch(() => {});
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const promise = new Promise((resolve, reject) => {
        pending.set(requestId, { done: resolve, fail: reject });
      });
      await send(channel, { type: requestType, requestId, ...payload });
      if (signal?.aborted) abort();
      return await promise;
    } finally {
      pending.delete(requestId);
      signal?.removeEventListener("abort", abort);
    }
  }

  return Object.freeze({
    captureScope(projectId) {
      return resolveAdmission({ projectId });
    },
    streamSimple(model, context, options = {}, explicitScope) {
      const scope = explicitScope ?? resolveAdmission({});
      if (!scope?.admission) throw new Error("OhMyGame Host text generation has no active request admission");
      return invokeStream({
        operation: "streamSimple",
        admission: scope.admission,
        scope: { projectId: scope.projectId, conversationId: scope.conversationId },
        model: { provider: model.provider, id: model.id },
        systemPrompt: context?.systemPrompt,
        messages: context?.messages ?? [],
        maxTokens: options?.maxTokens,
        reasoning: options?.reasoning,
      }, options?.signal);
    },
    async completeSimple(model, context, options = {}, explicitScope) {
      const scope = explicitScope ?? resolveAdmission({});
      if (!scope?.admission) throw new Error("OhMyGame Host text completion has no active request admission");
      return invokeOnce({
        operation: "completeSimple",
        admission: scope.admission,
        scope: { projectId: scope.projectId, conversationId: scope.conversationId },
        model: { provider: model.provider, id: model.id },
        systemPrompt: context?.systemPrompt,
        messages: context?.messages ?? [],
        maxTokens: options?.maxTokens,
        reasoning: options?.reasoning,
      }, options?.signal);
    },
    wrapMediaFetch(baseFetch = globalThis.fetch) {
      return async (input, init = {}) => {
        const rawHeaders = init.headers ?? (input instanceof Request ? input.headers : undefined);
        const extracted = extractSentinelProvider(rawHeaders);
        if (!extracted) return baseFetch(input, init);
        const scope = resolveAdmission({});
        if (!scope?.admission) throw new Error("OhMyGame Host media request has no active request admission");
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
        const rawBody = init.body !== undefined ? init.body : input instanceof Request ? await input.arrayBuffer() : undefined;
        const serialized = await serializeBody(rawBody);
        const headers = { ...extracted.headers };
        let bodyBase64;
        if (serialized && typeof serialized === "object") {
          bodyBase64 = serialized.base64;
          if (serialized.contentType && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
            headers["content-type"] = serialized.contentType;
          }
        } else {
          bodyBase64 = serialized;
        }
        const response = await invokeOnce({
          operation: "mediaFetch",
          admission: scope.admission,
          scope: { projectId: scope.projectId, conversationId: scope.conversationId },
          providerId: extracted.providerId,
          url,
          method,
          headers,
          bodyBase64,
        }, init.signal);
        const bytes = response.bodyBase64 ? Buffer.from(response.bodyBase64, "base64") : new Uint8Array(0);
        return new Response(bytes, { status: response.status, statusText: response.statusText ?? "", headers: response.headers ?? {} });
      };
    },
    close() {
      channel.removeListener("message", listener);
      channel.removeListener("disconnect", disconnect);
      disconnect();
    },
  });
}

/** Host-side handler executing LLM streams/completions and origin-pinned media requests using Host credentials. */
export function attachHostModelExecution(channel, { authorize, streamSimple, completeSimple, mediaFetch, logger = () => {} }) {
  if (typeof authorize !== "function") throw new Error("OhMyGame Host model execution requires admission authorization");
  const active = new Map();
  let closed = false;

  const listener = (message) => {
    if (closed || !message || typeof message.requestId !== "string") return;
    if (message.type === cancelType) {
      active.get(message.requestId)?.abort(new Error("OhMyGame Worker cancelled Host model execution"));
      return;
    }
    if (message.type !== requestType) return;
    const controller = new AbortController();
    active.set(message.requestId, controller);
    void (async () => {
      const claim = {
        action: "models.read",
        ...(message.scope?.projectId ? { projectId: message.scope.projectId } : {}),
        ...(message.scope?.conversationId ? { conversationId: message.scope.conversationId } : {}),
      };
      return authorize(message.admission, claim, async (permit) => {
        const signal = AbortSignal.any([controller.signal, permit.signal]);
        if (message.operation === "streamSimple") {
          if (typeof streamSimple !== "function") throw new Error("Host streamSimple is not configured");
          const stream = await streamSimple(permit, message, signal);
          for await (const event of stream) {
            permit.assertCurrent();
            await send(channel, { type: eventType, requestId: message.requestId, event });
          }
          return undefined;
        }
        if (message.operation === "completeSimple") {
          if (typeof completeSimple !== "function") throw new Error("Host completeSimple is not configured");
          return completeSimple(permit, message, signal);
        }
        if (message.operation === "mediaFetch") {
          if (typeof mediaFetch !== "function") throw new Error("Host mediaFetch is not configured");
          return mediaFetch(permit, message, signal);
        }
        throw new Error(`Unsupported OhMyGame Host model execution operation: ${String(message.operation)}`);
      });
    })().then(
      (value) => send(channel, { type: responseType, requestId: message.requestId, value }),
      (error) => send(channel, { type: responseType, requestId: message.requestId, error: { message: error instanceof Error ? error.message : String(error), statusCode: error?.statusCode, code: error?.code } }),
    ).catch((error) => logger({ event: "model-execution-response-failed", error: error instanceof Error ? error.message : String(error) }))
      .finally(() => { active.delete(message.requestId); });
  };

  channel.on("message", listener);
  return Object.freeze({
    close() {
      closed = true;
      channel.removeListener("message", listener);
      for (const controller of active.values()) controller.abort(new Error("OhMyGame Host model execution closed"));
      active.clear();
    },
  });
}
