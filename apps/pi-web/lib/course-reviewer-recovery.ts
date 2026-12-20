export const COURSE_REVIEWER_STALE_ERROR = "Configured reviewer binding is stale; rebind that Provider before starting";

/** Read-only: validate the configured reviewer through this live Course session. */
export async function checkCourseReviewerBinding(sessionId: string, signal: AbortSignal): Promise<boolean> {
  const query = new URLSearchParams({ sessionId, reviewerStatus: "1" });
  const response = await fetch(`/api/course-builder/workflows?${query}`, {
    headers: { "x-course-builder-teacher": "1" }, cache: "no-store", signal,
  });
  const body: unknown = await response.json();
  if (!response.ok) {
    const message = body && typeof body === "object" && "error" in body && typeof body.error === "string"
      ? body.error : `Course reviewer status HTTP ${response.status}`;
    throw new Error(message);
  }
  if (body && typeof body === "object" && "ready" in body) {
    if (body.ready === true && "providerId" in body && typeof body.providerId === "string" && body.providerId.trim()) return true;
    if (body.ready === false && "reason" in body && body.reason === "binding-stale") return false;
  }
  throw new Error("Invalid Course reviewer status response");
}

/** Watch only while the specific stale-binding error is visible. */
export function watchCourseReviewerBinding(
  sessionId: string,
  callbacks: { onResolved: () => boolean | void; onError: (error: unknown) => void },
  options: { intervalMs?: number; check?: (sessionId: string, signal: AbortSignal) => Promise<boolean> } = {},
): () => void {
  const controller = new AbortController();
  let closed = false, timer: ReturnType<typeof setTimeout> | undefined, lastError: string | null = null;
  async function check() {
    try {
      const ready = await (options.check ?? checkCourseReviewerBinding)(sessionId, controller.signal);
      if (closed) return;
      if (ready && callbacks.onResolved() !== false) return;
      lastError = null;
    } catch (error) {
      if (closed || controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      if (message !== lastError) callbacks.onError(error);
      lastError = message;
    }
    if (!closed) timer = setTimeout(check, options.intervalMs ?? 15000);
  }
  void check();
  return () => { closed = true; controller.abort(); if (timer !== undefined) clearTimeout(timer); };
}
