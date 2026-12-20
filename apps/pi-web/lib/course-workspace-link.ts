/** Preserve the initiating conversation even before its mode has loaded. */
export function courseWorkspaceHref(sessionId: string): string {
  return sessionId ? `/course-builder?sessionId=${encodeURIComponent(sessionId)}` : "/course-builder";
}
