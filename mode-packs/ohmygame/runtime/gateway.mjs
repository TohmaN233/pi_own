import http from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { REQUEST_ADMISSION_HEADER, FINALIZATION_ADMISSION_HEADER, EXECUTION_ADMISSION_HEADER, MEDIA_ADMISSION_HEADER, LAZY_SCOPE_HEADER } from "./request-admission.mjs";

const hopHeaders = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];
const privateHeaders = ["authorization", "cookie", "set-cookie", "host", "origin", "referer", "x-pi-own-mode-snapshot", "x-pi-own-mode-session", "x-pi-own-ohmygame-session", REQUEST_ADMISSION_HEADER, FINALIZATION_ADMISSION_HEADER, EXECUTION_ADMISSION_HEADER, MEDIA_ADMISSION_HEADER, LAZY_SCOPE_HEADER];

/** Validate before URL parsing, which would erase dot segments and backslashes. */
export function canonicalGatewayPath(value, hostSessionId, { queryIsOriginal = false } = {}) {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || /[\\#\u0000-\u0020\u007f]/u.test(value)) {
    throw new TypeError("Invalid OhMyGame gateway path");
  }
  const [pathname] = value.split("?", 1);
  if (pathname !== "/") {
    for (const part of pathname.slice(1).split("/")) {
      let decoded;
      try { decoded = decodeURIComponent(part); }
      catch { throw new TypeError("Invalid OhMyGame gateway path encoding"); }
      const segments = decoded.split("/");
      if (segments.some((segment) => !segment || segment === "." || segment === "..") || /[\\%\u0000-\u001f\u007f]/u.test(decoded)) {
        throw new TypeError("Noncanonical OhMyGame gateway path");
      }
    }
  }
  // Reject malformed escapes in the query too, while preserving its original bytes.
  try { decodeURIComponent(value.slice(pathname.length)); }
  catch { throw new TypeError("Invalid OhMyGame gateway query encoding"); }
  if (queryIsOriginal) return value;
  const queryIndex = value.indexOf("?");
  if (queryIndex < 0) return value;
  const fields = value.slice(queryIndex + 1).split("&");
  const decode = (value) => decodeURIComponent(value.replaceAll("+", " "));
  const key = (part) => decode(part.split("=", 1)[0]);
  const reserved = "__piOwnHostSessionId";
  const hasReserved = fields.some((part) => key(part) === reserved);
  const controlKey = hasReserved ? reserved : hostSessionId === undefined ? undefined : "sessionId";
  const query = fields.filter((part) => {
    if (key(part) !== controlKey) return true;
    const separator = part.indexOf("=");
    const value = separator < 0 ? "" : decode(part.slice(separator + 1));
    if (hostSessionId !== undefined && value !== hostSessionId) throw new TypeError("OhMyGame gateway Host session does not match its lease");
    return false;
  }).join("&");
  return query ? `${pathname}?${query}` : pathname;
}

export function gatewayHeaders(input) {
  const headers = new Headers(input);
  const nominated = (headers.get("connection") ?? "").split(",").map((name) => name.trim().toLowerCase()).filter(Boolean);
  for (const name of [...hopHeaders, ...privateHeaders, ...nominated]) headers.delete(name);
  return headers;
}

/** Raw HTTP preserves binary/compressed bytes, status codes and streaming backpressure. */
export async function forwardOhMyGameRequest(request, rawPath, { port, token, signal, hostSessionId, queryIsOriginal, admission, finalization, execution, mediaAdmission, lazyScopeId, onComplete = () => {} }) {
  const path = canonicalGatewayPath(rawPath, hostSessionId, { queryIsOriginal });
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) throw new TypeError("Invalid private daemon endpoint");
  const headers = gatewayHeaders(request.headers);
  headers.set("authorization", `Bearer ${token}`);
  if (hostSessionId) headers.set("x-pi-own-ohmygame-session", hostSessionId);
  if (admission) headers.set(REQUEST_ADMISSION_HEADER, admission);
  if (finalization) headers.set(FINALIZATION_ADMISSION_HEADER, finalization);
  if (execution) headers.set(EXECUTION_ADMISSION_HEADER, execution);
  if (mediaAdmission) headers.set(MEDIA_ADMISSION_HEADER, mediaAdmission);
  if (lazyScopeId) headers.set(LAZY_SCOPE_HEADER, lazyScopeId);
  const combined = signal ? AbortSignal.any([request.signal, signal]) : request.signal;
  combined.throwIfAborted();
  let outgoing;
  let incoming;
  let upload;
  let complete = false;
  const finish = () => {
    if (complete) return;
    complete = true;
    combined.removeEventListener("abort", abort);
    onComplete();
  };
  const abort = () => {
    const error = combined.reason instanceof Error ? combined.reason : new Error("OhMyGame gateway request cancelled");
    outgoing?.destroy(error);
    incoming?.destroy(error);
    upload?.destroy(error);
  };
  combined.addEventListener("abort", abort, { once: true });
  try {
    incoming = await new Promise((resolve, reject) => {
      outgoing = http.request({ hostname: "127.0.0.1", port, path, method: request.method, headers: Object.fromEntries(headers), agent: false }, resolve);
      outgoing.once("error", reject);
      outgoing.once("close", () => { if (!incoming) finish(); });
      if (request.body) {
        upload = Readable.fromWeb(request.body);
        pipeline(upload, outgoing).catch((error) => { outgoing.destroy(error); });
      } else outgoing.end();
    });
    incoming.once("close", finish);
    const responseHeaders = gatewayHeaders(incoming.headers);
    const noBody = request.method === "HEAD" || [204, 205, 304].includes(incoming.statusCode);
    if (noBody) incoming.resume();
    return new Response(noBody ? null : Readable.toWeb(incoming), {
      status: incoming.statusCode,
      statusText: incoming.statusMessage,
      headers: responseHeaders,
    });
  } catch (error) {
    abort();
    finish();
    throw error;
  }
}
