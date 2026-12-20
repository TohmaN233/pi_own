import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { canonicalGatewayPath } from "../runtime/gateway.mjs";

export const FRONTEND_ADDRESS = "127.0.0.2";
export const GAME_PREVIEW_ADDRESS = "127.0.0.3";
export const CONTEXT_HEADER = "x-pi-own-game-context";
const MAX_ASSET = 32 * 1024 * 1024;
const MAX_BODY = 128 * 1024 * 1024;
const apiPrefix = "/api/ohmygame/gateway/";
const types = new Map([[".html", "text/html; charset=utf-8"], [".js", "application/javascript; charset=utf-8"], [".css", "text/css; charset=utf-8"],
  [".svg", "image/svg+xml"], [".webp", "image/webp"], [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"],
  [".woff2", "font/woff2"], [".wasm", "application/wasm"], [".json", "application/json; charset=utf-8"]]);
const bannedHeaders = new Set(["authorization", "cookie", "host", "origin", "referer", "connection", "content-length", "transfer-encoding",
  "x-pi-own-mode-snapshot", "x-pi-own-mode-session", "x-pi-own-ohmygame-session", CONTEXT_HEADER]);

function relativeAsset(value) {
  if (typeof value !== "string" || !value || value.startsWith("/") || value.includes("\\") || value.includes(":") ||
      value.split("/").some((part) => !part || part === "." || part === "..")) throw new Error("Invalid isolated frontend asset path");
  return value;
}

function parentOrigin(value) {
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error("Invalid mode Host origin"); }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.origin !== value || parsed.username || parsed.password ||
      !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) throw new Error("The game workspace requires a distinct local Host origin");
  return parsed.origin;
}

function identity(input) {
  if (!input || typeof input !== "object" || typeof input.sessionId !== "string" || !input.sessionId || input.sessionId.length > 128 ||
      typeof input.snapshotId !== "string" || !input.snapshotId || input.snapshotId.length > 256 ||
      typeof input.packageContentHash !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(input.packageContentHash)) throw new Error("Invalid game workspace Host binding");
  return Object.freeze({ sessionId: input.sessionId, snapshotId: input.snapshotId, packageContentHash: input.packageContentHash,
    parentOrigin: parentOrigin(input.parentOrigin) });
}

function boundedBody(input) {
  let bytes = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      callback(bytes > MAX_BODY ? new Error("Game workspace request exceeds 128 MiB") : null, chunk);
    },
  });
  input.pipe(limiter);
  input.on("error", (error) => limiter.destroy(error));
  return Readable.toWeb(limiter);
}

function safeHeaders(input) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(input)) {
    if (bannedHeaders.has(name.toLowerCase()) || name.toLowerCase().startsWith("sec-") || name.toLowerCase().startsWith("proxy-")) continue;
    for (const part of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, part);
  }
  return headers;
}

/**
 * A package-owned loopback origin with no daemon token, user cookie or ambient
 * Host route. A fixed persisted port is required after first launch so normal
 * browser storage survives Host restarts; an occupied port is a visible error.
 */
export async function startIsolatedGameFrontend({ frontendRoot, assets, port, authorize, dispatch, logger = () => {}, drainTimeoutMs = 10_000 }) {
  if (typeof frontendRoot !== "string" || !path.isAbsolute(frontendRoot) || !Array.isArray(assets) ||
      !Number.isInteger(port) || port < 0 || port > 65535 || !Number.isInteger(drainTimeoutMs) || drainTimeoutMs < 10 || drainTimeoutMs > 60_000 ||
      ![authorize, dispatch, logger].every((value) => typeof value === "function")) {
    throw new TypeError("The isolated game frontend requires verified assets, a local port and Host authorization");
  }
  const root = await realpath(frontendRoot);
  const files = new Map(), verified = new Map();
  for (const asset of assets) {
    const name = relativeAsset(asset.path);
    if (files.has(name) || !Number.isSafeInteger(asset.bytes) || asset.bytes < 0 || asset.bytes > MAX_ASSET ||
        !/^sha256:[a-f0-9]{64}$/u.test(asset.contentHash) || !types.has(path.extname(name).toLowerCase())) throw new Error(`Invalid isolated frontend asset: ${name}`);
    files.set(name, asset);
  }
  if (!files.has("index.html") || !files.has("assets/pi-own-game-isolation.js")) throw new Error("The verified isolated frontend entry is incomplete");
  async function readVerified(name) {
    const asset = files.get(name);
    if (!asset) throw Object.assign(new Error("Isolated frontend asset is not declared"), { status: 404 });
    const absolute = path.resolve(root, ...name.split("/"));
    const local = path.relative(root, absolute);
    if (!local || path.isAbsolute(local) || local === ".." || local.startsWith(`..${path.sep}`)) throw new Error("Isolated frontend asset escapes its package");
    const stamp = (value) => `${value.dev}:${value.ino}:${value.size}:${value.mtimeNs}:${value.ctimeNs}`;
    const initial = await lstat(absolute, { bigint: true });
    if (!initial.isFile() || initial.isSymbolicLink() || initial.size !== BigInt(asset.bytes) || await realpath(absolute) !== absolute) throw new Error("Isolated frontend asset changed");
    const handle = await open(absolute, "r");
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile() || stamp(before) !== stamp(initial)) throw new Error("Isolated frontend asset changed before reading");
      const bytes = await handle.readFile();
      const after = await handle.stat({ bigint: true });
      const current = await lstat(absolute, { bigint: true });
      const identity = stamp(before);
      if (!current.isFile() || current.isSymbolicLink() || identity !== stamp(after) || identity !== stamp(current) || bytes.length !== asset.bytes ||
          await realpath(absolute) !== absolute) throw new Error("Isolated frontend asset changed during reading");
      if (verified.get(name) !== `${identity}:${asset.contentHash}`) {
        if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== asset.contentHash) throw new Error("Isolated frontend asset failed its package hash");
        verified.set(name, `${identity}:${asset.contentHash}`);
      }
      return bytes;
    } finally { await handle.close(); }
  }
  const entry = (await readVerified("index.html")).toString("utf8");
  if (!entry.includes('src="./assets/pi-own-game-isolation.js"') || !entry.includes("data-upstream-entry=")) {
    throw new Error("The isolated frontend bootstrap is not installed");
  }
  const contexts = new Map(), active = new Set();
  let closing = false, origin, closePromise, stopped, closeError;
  const emit = (event, detail = {}) => logger({ component: "ohmygame-isolated-frontend", event, ...detail });
  const deadline = (work) => {
    let timer;
    return Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Game workspace cleanup timed out; binding remains fenced")), drainTimeoutMs); })])
      .finally(() => clearTimeout(timer));
  };
  const server = createServer((request, response) => {
    const controller = new AbortController();
    const record = { controller, token: undefined, done: undefined };
    active.add(record);
    request.once("aborted", () => controller.abort(new Error("Game workspace request was aborted")));
    response.once("close", () => { if (!response.writableFinished) controller.abort(new Error("Game workspace response disconnected")); });
    record.done = (async () => {
      if (closing) throw Object.assign(new Error("The game workspace is closing"), { status: 503 });
      if (request.headers.host !== new URL(origin).host) throw Object.assign(new Error("Invalid isolated frontend Host header"), { status: 421 });
      const raw = request.url ?? "";
      if (!raw.startsWith("/") || raw.startsWith("//") || /[\\#\u0000-\u0020\u007f]/u.test(raw)) throw Object.assign(new Error("Invalid isolated frontend path"), { status: 400 });
      const rawPath = raw.split("?", 1)[0];
      if (rawPath.split("/").some((part) => part === "." || part === "..")) throw Object.assign(new Error("Noncanonical isolated frontend path"), { status: 400 });
      const parsed = new URL(raw, origin);
      if (parsed.origin !== origin) throw Object.assign(new Error("Invalid isolated frontend target"), { status: 400 });
      response.setHeader("x-content-type-options", "nosniff");
      response.setHeader("referrer-policy", "no-referrer");
      response.setHeader("cache-control", "no-store");
      if (parsed.pathname.startsWith(apiPrefix)) {
        if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(request.method)) throw Object.assign(new Error("Unsupported game workspace method"), { status: 405 });
        if (request.headers.origin && request.headers.origin !== origin || request.headers["sec-fetch-site"] && request.headers["sec-fetch-site"] !== "same-origin") {
          throw Object.assign(new Error("Cross-origin game workspace API request denied"), { status: 403 });
        }
        const token = request.headers[CONTEXT_HEADER];
        const context = typeof token === "string" ? contexts.get(token) : undefined;
        if (!context || context.draining) throw Object.assign(new Error("The game workspace Host binding is unavailable"), { status: 403 });
        record.token = token;
        if (await authorize(context.scope) !== true || contexts.get(token) !== context || context.draining) throw Object.assign(new Error("The game workspace Host binding is unavailable"), { status: 403 });
        if (context.active >= 32) throw Object.assign(new Error("The game workspace request limit was reached"), { status: 429 });
        const declared = Number(request.headers["content-length"] ?? "0");
        if (!Number.isFinite(declared) || declared < 0 || declared > MAX_BODY) throw Object.assign(new Error("Game workspace request exceeds 128 MiB"), { status: 413 });
        context.active++;
        try {
          const target = `${parsed.pathname.slice("/api/ohmygame/gateway".length)}${parsed.search}`;
          canonicalGatewayPath(target, undefined, { queryIsOriginal: true });
          const method = request.method;
          const input = new Request(`http://game-host.invalid${target}`, { method, headers: safeHeaders(request.headers), signal: controller.signal,
            ...(method === "GET" ? {} : { body: boundedBody(request), duplex: "half" }) });
          const result = await dispatch(context.scope, input, target);
          if (!(result instanceof Response) || result.status >= 300 && result.status < 400) throw new Error("The Host returned an invalid game workspace response");
          if (contexts.get(token) !== context || await authorize(context.scope) !== true) throw Object.assign(new Error("The game workspace binding changed during the request"), { status: 403 });
          for (const [name, value] of result.headers) {
            if (!["connection", "transfer-encoding", "set-cookie", "content-security-policy", "x-frame-options"].includes(name.toLowerCase())) response.setHeader(name, value);
          }
          response.writeHead(result.status);
          if (result.body) await pipeline(Readable.fromWeb(result.body), response, { signal: controller.signal });
          else response.end();
        } finally { context.active--; }
        return;
      }
      if (request.method !== "GET") throw Object.assign(new Error("Unsupported isolated frontend asset method"), { status: 405 });
      if (/%(?:2e|2f|5c|25)/iu.test(rawPath)) throw Object.assign(new Error("Noncanonical isolated frontend asset path"), { status: 400 });
      const asset = relativeAsset(decodeURIComponent(parsed.pathname.slice(1)));
      if (asset !== "index.html" && path.extname(asset).toLowerCase() === ".html") throw Object.assign(new Error("Isolated frontend document is not exposed"), { status: 404 });
      if (asset === "index.html") {
        const tokens = parsed.searchParams.getAll("context"), parents = parsed.searchParams.getAll("parentOrigin");
        const context = tokens.length === 1 ? contexts.get(tokens[0]) : undefined;
        if (context) record.token = tokens[0];
        if (!context || context.draining || parents.length !== 1 || parents[0] !== context.scope.parentOrigin ||
            await authorize(context.scope) !== true || contexts.get(tokens[0]) !== context || context.draining) {
          throw Object.assign(new Error("The game workspace launch binding is unavailable"), { status: 403 });
        }
        response.setHeader("content-security-policy", `frame-ancestors ${context.scope.parentOrigin} 'self'; object-src 'none'; base-uri 'none'`);
      } else if (parsed.search) throw Object.assign(new Error("Unexpected isolated frontend asset query"), { status: 400 });
      const bytes = await readVerified(asset);
      response.writeHead(200, { "content-type": types.get(path.extname(asset).toLowerCase()), "content-length": String(bytes.length) });
      response.end(bytes);
    })().catch((error) => {
      emit("request-failed", { status: error.status ?? 500, error: error.message });
      if (!response.headersSent) response.writeHead(error.status ?? 500, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" }).end(error.message);
      else if (!response.destroyed) response.destroy(error);
    }).finally(() => { active.delete(record); });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, FRONTEND_ADDRESS, () => { server.removeListener("error", reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === "string" || address.address !== FRONTEND_ADDRESS) throw new Error("The game frontend did not bind its isolated loopback address");
  origin = `http://${FRONTEND_ADDRESS}:${address.port}`;
  server.on("error", (error) => emit("server-error", { error: error.message }));
  emit("listening", { origin });
  return Object.freeze({
    origin, port: address.port,
    async register(input) {
      if (closing) throw new Error("The game workspace is closing");
      const scope = identity(input);
      if (await authorize(scope) !== true) throw new Error("The game workspace Host binding is unavailable");
      if (closing) throw new Error("The game workspace is closing");
      if ([...contexts.values()].some((context) => context.scope.sessionId === scope.sessionId && context.draining)) throw new Error("The previous game workspace is still draining");
      const token = randomBytes(32).toString("base64url");
      contexts.set(token, { scope, active: 0, draining: false });
      const query = new URLSearchParams({ context: token, parentOrigin: scope.parentOrigin });
      return Object.freeze({ token, url: `${origin}/index.html?${query}`, origin, scope });
    },
    async release(token) {
      const context = contexts.get(token);
      if (!context) return;
      if (context.releasing) return context.releasing;
      context.draining = true;
      context.releasing = (async () => {
        const running = [...active].filter((record) => record.token === token);
        for (const record of running) record.controller.abort(new Error("The game workspace Host binding ended"));
        await deadline(Promise.all(running.map((record) => record.done)));
        if (contexts.get(token) === context) contexts.delete(token);
      })().catch((error) => { context.error = error.message; emit("release-failed", { sessionId: context.scope.sessionId, error: error.message }); throw error; })
        .finally(() => { context.releasing = undefined; });
      return context.releasing;
    },
    status() { return { origin, sessions: contexts.size, active: active.size, closing,
      draining: [...contexts.values()].filter((context) => context.draining).length,
      errors: [...contexts.values()].filter((context) => context.error).map((context) => ({ sessionId: context.scope.sessionId, error: context.error })),
      ...(closeError ? { error: closeError } : {}) }; },
    close() {
      if (closePromise) return closePromise;
      closing = true;
      for (const context of contexts.values()) context.draining = true;
      for (const record of active) record.controller.abort(new Error("The game workspace is closing"));
      stopped ??= new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      server.closeAllConnections();
      closePromise = deadline(Promise.all([stopped, ...[...active].map((record) => record.done)]))
        .then(() => { contexts.clear(); closeError = undefined; emit("closed"); })
        .catch((error) => { closeError = error.message; emit("close-failed", { error: error.message }); throw error; })
        .finally(() => { closePromise = undefined; });
      return closePromise;
    },
  });
}
