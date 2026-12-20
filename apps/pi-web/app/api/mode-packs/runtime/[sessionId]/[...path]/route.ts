import { withPortableStartupRoute } from "@/lib/startup-route-admission";
import { getLiveModePackSnapshot, getPersistedModePackSnapshot, startRpcSession } from "@/lib/rpc-manager";
import { activePortableModePackageManifestForSnapshot } from "@/lib/portable-mode-pack-registry";
import { loadPortableModeRuntime } from "@/lib/portable-mode-runtime-loader";
import type { PortableRuntimeMethod } from "@/lib/portable-mode-runtime-loader";
import { isApiRequestAllowed, isApiRequestLoopback } from "@/lib/request-security";
import { holdPortableFrontendLaunch, releasePortableFrontendSession } from "@/lib/portable-frontend-session-registry";
import { OHMYGAME_WORKER_REPAIR_REQUIRED, ohMyGameExecutionPackage } from "@/lib/ohmygame-runtime-compatibility";

export const dynamic = "force-dynamic";

async function dispatch(request: Request, method: PortableRuntimeMethod, parameters: Promise<{ sessionId: string; path: string[] }>): Promise<Response> {
  if (!isApiRequestAllowed(request)) return Response.json({ error: "Untrusted API request" }, { status: 403 });
  let finishLaunch: (() => void) | undefined;
  try {
    const { sessionId, path } = await parameters;
    if (!sessionId || !Array.isArray(path) || path.length === 0 || path.some((part) => typeof part !== "string" || !part
      || /^(?:\.|%(?:25)*2e){1,2}$/iu.test(part) || /[\\/:*]/u.test(part) || /%(?:25)*(?:2f|5c)/iu.test(part))) {
      throw new Error("Invalid portable module route");
    }
    const query = new URL(request.url).searchParams;
    const hostSessions = query.getAll("__piOwnHostSessionId");
    if (hostSessions.length) {
      const rawPaths = query.getAll("__piOwnGatewayPath");
      if (hostSessions.length !== 1 || hostSessions[0] !== sessionId || path[1] !== "gateway" || path.length < 2
        || (path.length === 2 ? rawPaths.length !== 1 || !rawPaths[0].startsWith("/") : rawPaths.length !== 0)) {
        throw new Error("Portable gateway Host session does not match the active session");
      }
    } else {
      if (query.has("__piOwnGatewayPath")) throw new Error("Portable gateway path has no Host session binding");
      const querySessions = query.getAll("sessionId");
      if (querySessions.length !== 1 || querySessions[0] !== sessionId) throw new Error("Portable module route session does not match the active session");
    }
    const liveSnapshot = getLiveModePackSnapshot(sessionId);
    const route = path.slice(1).join("/");
    const expectedSnapshot = request.headers.get("x-pi-own-mode-snapshot");
    const localFrontend = route === "frontend-session" && !hostSessions.length && expectedSnapshot && isApiRequestLoopback(request);
    const saved = !liveSnapshot && localFrontend && (method === "POST" || method === "DELETE")
      ? await getPersistedModePackSnapshot(sessionId)
      : null;
    const snapshot = liveSnapshot ?? saved?.snapshot;
    // A mode switch may retire the old snapshot before its iframe cleanup
    // arrives. A release can only revoke its exact Host launch identity and
    // does not load the old package or acquire a new runtime lease.
    if (method === "DELETE" && route === "frontend-session") {
      const snapshotId = expectedSnapshot;
      const body: unknown = await request.json();
      if (!snapshotId || !body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid portable frontend release");
      const payload = body as { requestId?: unknown; token?: unknown };
      if (typeof payload.requestId !== "string" || (payload.token !== undefined && typeof payload.token !== "string")) throw new Error("Invalid portable frontend release identity");
      const currentArchive = snapshot?.resourceSnapshotId === snapshotId ? activePortableModePackageManifestForSnapshot(snapshot) : null;
      const currentRuntime = currentArchive?.runtimeAssets?.find((item) => item.kind === "harness")?.id;
      await releasePortableFrontendSession({ sessionId, snapshotId, runtimeId: path[0], requestId: payload.requestId }, payload.token,
        currentRuntime === path[0] && (!saved || currentArchive?.frontend?.launch === "isolated-origin"));
      return new Response(null, { status: 204 });
    }
    if (!snapshot?.packageContentHash) throw new Error("Portable module session is not active");
    if (expectedSnapshot !== null && expectedSnapshot !== snapshot.resourceSnapshotId) throw new Error("Portable module frontend snapshot is stale");
    const archive = activePortableModePackageManifestForSnapshot(snapshot);
    if (!archive?.runtimeAssets?.length) throw new Error("Active module has no packaged runtime");
    const runtimeId = archive.runtimeAssets.find((item) => item.kind === "harness")?.id;
    if (path[0] !== runtimeId) throw new Error("Portable module route belongs to another package");
    if (saved && archive.frontend?.launch !== "isolated-origin") throw new Error("Portable module does not declare an isolated workspace");
    if (method === "POST" && localFrontend && archive.frontend?.launch === "isolated-origin") {
      const body = await request.clone().json() as { requestId?: unknown; parentOrigin?: unknown; packageContentHash?: unknown } | null;
      const origin = new URL(`${new URL(request.url).protocol}//${request.headers.get("host")}`).origin;
      const requestOrigin = request.headers.get("origin");
      if (!body || typeof body.requestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(body.requestId)
        || body.packageContentHash !== snapshot.packageContentHash || body.parentOrigin !== origin || (requestOrigin && requestOrigin !== origin)) {
        throw new Error("Portable module frontend launch does not match the saved binding");
      }
      finishLaunch = holdPortableFrontendLaunch({ sessionId, snapshotId: snapshot.resourceSnapshotId, runtimeId: path[0], requestId: body.requestId });
    }
    request.signal.throwIfAborted();
    const [runtime] = await Promise.all([
      loadPortableModeRuntime(runtimeId === "ohmygame" ? ohMyGameExecutionPackage(archive) : archive),
      saved ? startRpcSession(sessionId, saved.sessionFile, undefined) : undefined,
    ]);
    request.signal.throwIfAborted();
    const active = getLiveModePackSnapshot(sessionId);
    if (active?.resourceSnapshotId !== snapshot.resourceSnapshotId || active?.packageContentHash !== snapshot.packageContentHash) throw new Error("Portable module binding changed while loading its runtime");
    const routeKey = Object.hasOwn(runtime.routes, route) ? route : Object.keys(runtime.routes)
      .filter((key) => key.endsWith("/*") && route.startsWith(key.slice(0, -1)))
      .sort((left, right) => right.length - left.length)[0];
    const handler = routeKey === undefined ? undefined : runtime.routes[routeKey]?.[method];
    if (typeof handler !== "function") return Response.json({ error: `Portable module route is unavailable: ${method} ${route}` }, { status: 404 });
    const response = await withPortableStartupRoute(runtimeId!, () => handler(request), { profileId: snapshot.profileId, moduleId: archive.moduleId, packageContentHash: archive.packageContentHash }, sessionId);
    if (!(response instanceof Response)) throw new Error(`Portable module route did not return a Response: ${method} ${route}`);
    return response;
  } catch (error) {
    console.error("[mode-pack] package-owned route failed", { method, error: error instanceof Error ? error.message : String(error) });
    const detail = error as { statusCode?: unknown; code?: unknown } | null;
    const code = typeof detail?.code === "string" && /^[A-Z0-9_]+$/u.test(detail.code) ? detail.code : undefined;
    if (code === OHMYGAME_WORKER_REPAIR_REQUIRED) return Response.json({ error: (error as Error).message, code }, { status: 503 });
    const status = typeof detail?.statusCode === "number" && Number.isInteger(detail.statusCode)
      && detail.statusCode >= 400 && detail.statusCode < 500 ? detail.statusCode : 400;
    return Response.json({ error: error instanceof Error ? error.message : String(error), ...(code ? { code } : {}) }, { status });
  } finally {
    finishLaunch?.();
  }
}

export function GET(request: Request, context: { params: Promise<{ sessionId: string; path: string[] }> }) {
  return dispatch(request, "GET", context.params);
}
export function POST(request: Request, context: { params: Promise<{ sessionId: string; path: string[] }> }) {
  return dispatch(request, "POST", context.params);
}
export function PUT(request: Request, context: { params: Promise<{ sessionId: string; path: string[] }> }) {
  return dispatch(request, "PUT", context.params);
}
export function PATCH(request: Request, context: { params: Promise<{ sessionId: string; path: string[] }> }) {
  return dispatch(request, "PATCH", context.params);
}
export function DELETE(request: Request, context: { params: Promise<{ sessionId: string; path: string[] }> }) {
  return dispatch(request, "DELETE", context.params);
}
