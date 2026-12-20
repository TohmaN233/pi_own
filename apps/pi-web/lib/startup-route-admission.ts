import type { StartupModeIdentity } from "./startup-config";
import { AsyncLocalStorage } from "node:async_hooks";
import { assertStartupRouteEnabled } from "./startup-config";

type PortableRouteScope = { runtimeId: string; identity?: Readonly<StartupModeIdentity>; sessionId?: string };
declare global { var __piStartupRouteScope: AsyncLocalStorage<PortableRouteScope> | undefined; }
const routeScope = globalThis.__piStartupRouteScope ??= new AsyncLocalStorage<PortableRouteScope>();

/** The verified dispatcher binds the route family to the selected package. */
export function withPortableStartupRoute<T>(runtimeId: string, handler: () => T, identity?: StartupModeIdentity, sessionId?: string): T { return routeScope.run({ runtimeId, ...(identity ? { identity: Object.freeze({ ...identity }) } : {}), ...(sessionId ? { sessionId } : {}) }, handler); }
export function currentStartupRouteIdentity(): Readonly<StartupModeIdentity> | undefined { return routeScope.getStore()?.identity; }
export function currentPortableRouteRuntimeId(): string | undefined { return routeScope.getStore()?.runtimeId; }
/** Session bound by the verified package dispatcher, never a frontend parameter. */
export function currentPortableRouteSessionId(): string | undefined { return routeScope.getStore()?.sessionId; }

/** A package handler may read its session from a body as well as the routed URL. */
export function assertPortableRouteSession(sessionId: string): void {
  const active = routeScope.getStore()?.sessionId;
  if (active && active !== sessionId) throw new Error("Portable module request targets another session");
}

export function startupRouteRefusal(pathname: string): Response | null {
  const runtimeId = routeScope.getStore()?.runtimeId;
  if ((runtimeId === "course-builder" || runtimeId === "study-research") && (pathname === `/api/${runtimeId}` || pathname.startsWith(`/api/${runtimeId}/`))) return null;
  try { assertStartupRouteEnabled(pathname); return null; }
  catch (error) {
    return Response.json({ code: "MODE_DISABLED_AT_STARTUP", error: error instanceof Error ? error.message : String(error) }, { status: 403 });
  }
}
