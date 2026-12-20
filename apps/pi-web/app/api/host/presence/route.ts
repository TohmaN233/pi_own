import { isApiRequestAllowed, isApiRequestLoopback } from "@/lib/request-security";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function GET(request: Request): Response {
  if (!isApiRequestAllowed(request) || !isApiRequestLoopback(request)) return new Response(null, { status: 403 });
  const lifetime = globalThis.__piWebLauncherLifetime;
  if (!lifetime || request.signal.aborted) return new Response(null, { status: 204 });
  const release = lifetime.acquirePage();
  const heartbeat = new TextEncoder().encode(": Pi Web presence\n\n");
  let stop: () => void = release;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const timer = setInterval(() => {
        if (controller.desiredSize !== null && controller.desiredSize > 0) controller.enqueue(heartbeat);
      }, 15_000).unref();
      stop = () => {
        clearInterval(timer);
        request.signal.removeEventListener("abort", disconnect);
        release();
      };
      const disconnect = () => { stop(); controller.close(); };
      request.signal.addEventListener("abort", disconnect, { once: true });
      controller.enqueue(heartbeat);
    },
    cancel() { stop(); },
  });
  return new Response(stream, { headers: {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-store",
  } });
}
