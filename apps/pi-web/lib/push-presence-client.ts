interface PresenceEnvironment {
  endpoint: () => Promise<string | null>;
  visible: () => boolean;
  send: (value: { viewId: string; endpoint: string; sessionId: string | null }) => Promise<void>;
  listen: (refresh: () => void, hide: () => void) => () => void;
  every: (refresh: () => void) => () => void;
  viewId: () => string;
  onError: (error: unknown) => void;
}

function browserEnvironment(): PresenceEnvironment {
  return {
    async endpoint() {
      if (!("Notification" in window) || Notification.permission !== "granted"
        || !("serviceWorker" in navigator) || !("PushManager" in window)) return null;
      const registration = await navigator.serviceWorker.getRegistration();
      return (await registration?.pushManager.getSubscription())?.endpoint ?? null;
    },
    visible: () => document.visibilityState === "visible",
    async send(value) {
      const response = await fetch("/api/push/presence", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(value), keepalive: true,
      });
      if (!response.ok) throw new Error(`Notification presence update failed (${response.status})`);
    },
    listen(refresh, hide) {
      document.addEventListener("visibilitychange", refresh);
      window.addEventListener("pagehide", hide);
      window.addEventListener("pageshow", refresh);
      window.addEventListener("pi-web:push-subscription-ready", refresh);
      return () => {
        document.removeEventListener("visibilitychange", refresh);
        window.removeEventListener("pagehide", hide);
        window.removeEventListener("pageshow", refresh);
        window.removeEventListener("pi-web:push-subscription-ready", refresh);
      };
    },
    every(refresh) { const timer = setInterval(refresh, 15_000); return () => clearInterval(timer); },
    viewId: () => crypto.randomUUID(),
    onError: (error) => console.error("[pi-web] Notification presence update failed", error),
  };
}

/** Shared by ordinary, Course and Study chats, regardless of document focus. */
export function trackPushSessionView(sessionId: string, env: PresenceEnvironment = browserEnvironment()): () => void {
  const viewId = env.viewId();
  let disposed = false;
  let pending = Promise.resolve();
  const publish = (visible: boolean) => {
    // Preserve hide/switch ordering even if registration lookup or HTTP is slow.
    pending = pending.then(async () => {
      const endpoint = await env.endpoint();
      if (endpoint) await env.send({ viewId, endpoint, sessionId: visible && !disposed && env.visible() ? sessionId : null });
    }).catch(env.onError);
  };
  const refresh = () => publish(env.visible());
  const unlisten = env.listen(refresh, () => publish(false));
  const stop = env.every(() => { if (env.visible()) refresh(); });
  refresh();
  return () => { disposed = true; unlisten(); stop(); publish(false); };
}
