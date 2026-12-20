/** The opaque package frame can request only its own packaged API and a small
 * set of host session services. The parent owns the origin and credentials. */
export function modePackFrontendApiTarget(options: {
  url: string;
  method: string;
  sessionId: string;
  runtimeId: string | null;
  projectCapabilities?: readonly string[];
}): string {
  const { url, method, sessionId, runtimeId, projectCapabilities = [] } = options;
  if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) throw new Error(`Unsupported portable API method: ${method}`);
  if (!url.startsWith("/api/") || url.startsWith("//") || /[\\\r\n]/u.test(url)) throw new Error("Portable API request must use a local API path");
  const segments = url.split(/[?#]/u, 1)[0].slice("/api/".length).split("/");
  const gateway = Boolean(runtimeId && segments[0] === runtimeId && segments[1] === "gateway" && segments.length > 2);
  const invalidSegment = (part: string, index: number): boolean => {
    if (!part || /^(?:\.|%(?:25)*2e){1,2}$/iu.test(part) || /%(?:25)+(?:2e|2f|5c)/iu.test(part) || /%5c/iu.test(part)) return true;
    if (!/%2f/iu.test(part)) return false;
    if (!gateway || index < 2) return true;
    try {
      const decoded = decodeURIComponent(part);
      return /[\\\u0000-\u001f\u007f]/u.test(decoded) || decoded.split("/").some((piece) => !piece || piece === "." || piece === "..");
    } catch { return true; }
  };
  if (segments.some(invalidSegment)) throw new Error("Portable API path must be canonical");
  const parsed = new URL(url, "http://pi-own.invalid");
  if (parsed.origin !== "http://pi-own.invalid") throw new Error("Portable API request changed origin");
  // An opaque upstream gateway may use its own `sessionId` query parameter.
  // Reserve a separate transport key for the Host binding in that route family.
  if (parsed.searchParams.has("__piOwnHostSessionId") || parsed.searchParams.has("__piOwnGatewayPath")) throw new Error("Portable API request contains a reserved Host parameter");
  if (!gateway && parsed.searchParams.getAll("sessionId").some((value) => value !== sessionId)) throw new Error("Portable API request targets another session");
  if (method === "GET" && parsed.pathname === "/api/pdf-content" && projectCapabilities.includes("host-api:pdf-preview@1")) {
    const file = parsed.searchParams.get("file");
    if (!file || !runtimeId) throw new Error("Portable PDF request has no active source");
    const source = new URL(file, "http://pi-own.invalid");
    if (source.origin !== "http://pi-own.invalid" || !source.pathname.startsWith(`/api/${runtimeId}/`)) throw new Error("Portable PDF source is outside the active package");
    const routed = modePackFrontendApiTarget({ url: `${source.pathname}${source.search}`, method: "GET", sessionId, runtimeId, projectCapabilities });
    return `/api/pdf-content?file=${encodeURIComponent(routed)}`;
  }
  if (runtimeId && (parsed.pathname === `/api/${runtimeId}` || parsed.pathname.startsWith(`/api/${runtimeId}/`))) {
    const suffix = parsed.pathname.slice(`/api/${runtimeId}`.length);
    if (gateway) {
      // Keep the upstream path in an opaque query value: Next decodes %2F in
      // catch-all route parameters, but plugin/model IDs can contain that byte.
      const query = new URLSearchParams({ __piOwnHostSessionId: sessionId, __piOwnGatewayPath: `${suffix.slice("/gateway".length)}${parsed.search}` });
      return `/api/mode-packs/runtime/${encodeURIComponent(sessionId)}/${encodeURIComponent(runtimeId)}/gateway?${query}`;
    }
    parsed.searchParams.set("sessionId", sessionId);
    return `/api/mode-packs/runtime/${encodeURIComponent(sessionId)}/${encodeURIComponent(runtimeId)}${suffix}?${parsed.searchParams}`;
  }
  // Additional mutation methods belong only to the active package's runtime.
  // Existing host services retain their GET/POST capability ceiling.
  if (method !== "GET" && method !== "POST") throw new Error(`Portable API capability is not granted: ${method} ${parsed.pathname}`);
  const sessionAgent = `/api/agent/${encodeURIComponent(sessionId)}`;
  const sessionInfo = `/api/sessions/${encodeURIComponent(sessionId)}`;
  if (parsed.pathname === sessionAgent || parsed.pathname.startsWith(`${sessionAgent}/`)
    || parsed.pathname === sessionInfo || parsed.pathname.startsWith(`${sessionInfo}/`)) {
    return `${parsed.pathname}${parsed.search}`;
  }
  if (method === "GET" && [
    "/api/models", "/api/app-update", "/api/projects", "/api/mode-packs/status",
  ].some((prefix) => parsed.pathname === prefix || parsed.pathname.startsWith(`${prefix}/`))) {
    if (parsed.pathname === "/api/mode-packs/status") parsed.searchParams.set("sessionId", sessionId);
    return `${parsed.pathname}${parsed.search}`;
  }
  if (method === "GET" && parsed.pathname === "/api/cwd/browse" && projectCapabilities.includes("host-api:cwd-browse@1")) {
    return `${parsed.pathname}${parsed.search}`;
  }
  throw new Error(`Portable API capability is not granted: ${method} ${parsed.pathname}`);
}
