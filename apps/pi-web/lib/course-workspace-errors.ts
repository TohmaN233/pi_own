/** Preserve an actionable reason even when an Error is serialized by the dev overlay. */
export function courseWorkspaceErrorMessage(value: unknown): string {
  if (value instanceof Error) return value.message || value.name;
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const item = value as { message?: unknown; error?: unknown; code?: unknown };
    if (typeof item.message === "string" && item.message) return item.message;
    if (typeof item.error === "string" && item.error) return item.error;
    if (typeof item.code === "string" && item.code) return item.code;
  }
  return `未知错误（${value === null ? "null" : typeof value}）`;
}

export function courseWorkspaceErrorLog(action: string, sessionId: string, value: unknown) {
  return { action, sessionId, message: courseWorkspaceErrorMessage(value), name: value instanceof Error ? value.name : typeof value };
}
