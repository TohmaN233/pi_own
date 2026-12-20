// Browser visibility is transient, per tab and push subscription. Never persist
// it with credentials: a closed/crashed tab must not silence later deliveries.
export const PUSH_VIEW_TTL_MS = 45_000;
interface PushView { endpoint: string; sessionId: string; expiresAt: number }
declare global { var __piWebPushViews: Map<string, PushView> | undefined; }
const views = () => globalThis.__piWebPushViews ??= new Map();

export function updatePushView(viewId: string, endpoint: string, sessionId: string | null, now = Date.now()): void {
  for (const [id, view] of views()) if (view.expiresAt <= now) views().delete(id);
  if (sessionId === null) views().delete(viewId);
  else views().set(viewId, { endpoint, sessionId, expiresAt: now + PUSH_VIEW_TTL_MS });
}

export function hasVisiblePushView(endpoint: string, sessionId: string, now = Date.now()): boolean {
  for (const [id, view] of views()) {
    if (view.expiresAt <= now) views().delete(id);
    else if (view.endpoint === endpoint && view.sessionId === sessionId) return true;
  }
  return false;
}
