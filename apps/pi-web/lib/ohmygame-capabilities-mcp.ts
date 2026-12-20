import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { StdioTransport, StreamableHttpTransport, type JsonRpcMessage } from "@earendil-works/pi-mcp";
import type { McpTransportFactory } from "@earendil-works/pi-coding-agent";
import type { OhMyGameCapabilityClient, OhMyGameCapabilityDescriptor } from "./ohmygame-capabilities";
import { sanitizeProjectCommandEnvironment } from "./project-command-env";

function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) return join(homedir(), value.slice(2));
  return value;
}

// Exact static-resource naming from the pinned adapter's resource-tools.ts.
function resourceToolName(name: string): string {
  const normalized = name.replace(/[^a-zA-Z0-9]/gu, "_").replace(/_+/gu, "_").replace(/^_+/u, "").replace(/_+$/u, "").toLowerCase();
  return `read_${!normalized || /^\d/u.test(normalized) ? `resource${normalized ? `_${normalized}` : ""}` : normalized}`;
}

/** Native transports remain owned by the one Host McpHost and SDK connection. */
export function wrapOhMyGameMcpTransport(
  base: McpTransportFactory,
  descriptor: OhMyGameCapabilityDescriptor,
  client: OhMyGameCapabilityClient,
  assertCurrent: () => void,
  assertWorkdir: (path: string) => void,
  dataDirectory?: string,
): McpTransportFactory {
  return (entry, cwd, authProvider) => {
    assertCurrent();
    const policy = descriptor.mcp.mcpServers[entry.name];
    if (!policy) throw new Error("OhMyGame transport received a server outside its selected project Connections");
    const workdir = "command" in entry.config ? resolve(cwd, expandHome(entry.config.cwd ?? ".")) : undefined;
    if (workdir) assertWorkdir(workdir);
    const check = async () => {
      assertCurrent();
      if (workdir) assertWorkdir(workdir);
      const reason = await client.guardMcp(descriptor.id);
      if (reason) throw new Error(reason);
    };
    let transport;
    if (policy.allowedOrigins !== undefined) {
      if (!("url" in entry.config) || !Array.isArray(policy.allowedOrigins) || policy.allowedOrigins.length === 0) throw new Error("Invalid OhMyGame MCP origin policy");
      const origins = new Set(policy.allowedOrigins.map((origin) => {
        if (typeof origin !== "string" || new URL(origin).origin !== origin || !/^https?:$/u.test(new URL(origin).protocol)) throw new Error("Invalid OhMyGame MCP allowed origin");
        return origin;
      }));
      for (const key of ["auth", "oauth", "requestHeadersCommand", "bearerToken", "bearerTokenEnv", "bearerTokenStore"]) {
        if (policy[key] !== undefined && policy[key] !== false) throw new Error(`OhMyGame restricted MCP server conflicts with ${key}`);
      }
      if (!origins.has(new URL(entry.config.url).origin)) throw new Error("OhMyGame MCP endpoint is outside its network grant");
      // Restricted plugin endpoints use the configured URL and headers literally,
      // without OAuth discovery or redirect fallback, matching upstream grants.
      transport = new StreamableHttpTransport({ url: entry.config.url, headers: entry.config.headers, fetch: async (input, init) => {
        await check();
        const url = new URL(input instanceof Request ? input.url : input);
        if (!origins.has(url.origin)) throw new Error("OhMyGame MCP request escaped its network grant");
        const response = await fetch(input, { ...init, redirect: "manual" });
        if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
          await response.body?.cancel();
          throw new Error(`OhMyGame restricted MCP server returned a forbidden redirect (${response.status})`);
        }
        return response;
      } });
    } else if (policy.literalEnv === true) {
      if (!("command" in entry.config)) throw new Error("OhMyGame literalEnv requires a stdio server");
      const configured = entry.config.env ?? {};
      const environment = { ...sanitizeProjectCommandEnvironment(process.env) };
      for (const key of Object.keys(environment)) {
        if (/(?:API_KEY|TOKEN|SECRET|PASSWORD)$/iu.test(key) || /^PI_(?:CODING_AGENT|LEARNING_HARNESS|MODE_PACK|WEB)/iu.test(key)) {
          delete environment[key];
        }
      }
      if (dataDirectory) {
        const modeHome = join(dataDirectory, "home");
        const modeTmp = join(dataDirectory, "tmp");
        const modeOverrides: Record<string, string> = {
          HOME: modeHome,
          USERPROFILE: modeHome,
          APPDATA: join(modeHome, "AppData", "Roaming"),
          LOCALAPPDATA: join(modeHome, "AppData", "Local"),
          TMP: modeTmp,
          TEMP: modeTmp,
          TMPDIR: modeTmp,
          OHMYGAME_DATA_DIR: dataDirectory,
        };
        for (const [name, value] of Object.entries(modeOverrides)) {
          if (process.platform === "win32") for (const key of Object.keys(environment)) if (key.toUpperCase() === name.toUpperCase()) delete environment[key];
          environment[name] = value;
        }
      }
      for (const [name, value] of Object.entries(configured)) {
        if (process.platform === "win32") for (const key of Object.keys(environment)) if (key.toUpperCase() === name.toUpperCase()) delete environment[key];
        environment[name] = value;
      }
      transport = new StdioTransport({ command: expandHome(entry.config.command), args: entry.config.args?.map(expandHome),
        cwd: resolve(cwd, expandHome(entry.config.cwd ?? ".")), env: environment as Record<string, string>, inheritEnv: false, stderr: "pipe" });
    } else {
      const native = base(entry, cwd, authProvider);
      if (policy.oauth === false) {
        if (!(native instanceof StreamableHttpTransport)) throw new Error("OhMyGame oauth=false requires the native HTTP transport");
        transport = new StreamableHttpTransport({ ...native.options, authProvider: undefined });
      } else transport = native;
    }

    const inventory = new Set<string>();
    const resources = new Map<string, string>();
    const lists = new Map<unknown, { generation: number; kind: "tools" | "resources"; signal?: AbortSignal }>();
    const generations = { tools: 0, resources: 0 };
    let closed = false;
    const close = transport.close.bind(transport);
    transport.close = async () => { closed = true; lists.clear(); return close(); };
    const send = transport.send.bind(transport);
    transport.send = async (message, options) => {
      await check();
      if (closed) throw new Error("OhMyGame MCP transport is closed");
      options?.signal?.throwIfAborted();
      const restrictedTools = (Array.isArray(policy.includeTools) && policy.includeTools.length > 0)
        || (Array.isArray(policy.excludeTools) && policy.excludeTools.length > 0);
      if ("method" in message && message.method.startsWith("resources/") && policy.exposeResources === false) {
        throw new Error("OhMyGame project disabled MCP resources for this server");
      }
      if (restrictedTools && "method" in message && message.method === "resources/templates/list") {
        throw new Error("OhMyGame selected tool grants require a resource-template compatibility mapping before templates may run");
      }
      const params = "params" in message && message.params && typeof message.params === "object"
        ? message.params as Record<string, unknown> : undefined;
      if ("method" in message && (message.method === "tools/list" || message.method === "resources/list") && "id" in message) {
        const kind = message.method === "tools/list" ? "tools" : "resources";
        if (!params?.cursor) { (kind === "tools" ? inventory : resources).clear(); generations[kind] += 1; }
        lists.set(message.id, { generation: generations[kind], kind, signal: options?.signal });
      }
      if ("method" in message && message.method === "tools/call") {
        const name = params?.name;
        if (typeof name !== "string" || !inventory.has(name)) throw new Error("OhMyGame MCP tool was never admitted by tools/list");
        const allowed = await client.filterMcpTools(descriptor.id, entry.name, [...inventory, ...resources.values()]);
        if (!allowed.includes(name)) throw new Error(`OhMyGame project grants deny MCP tool ${name}`);
        await check();
        options?.signal?.throwIfAborted();
      }
      if (restrictedTools && "method" in message && message.method === "resources/read") {
        const uri = params?.uri;
        const name = typeof uri === "string" ? resources.get(uri) : undefined;
        if (!name) throw new Error("OhMyGame restricted MCP resource was never admitted by resources/list");
        const allowed = await client.filterMcpTools(descriptor.id, entry.name, [...inventory, ...resources.values()]);
        if (!allowed.includes(name)) throw new Error(`OhMyGame project grants deny MCP resource ${uri}`);
        await check();
        options?.signal?.throwIfAborted();
      }
      return send(message, options);
    };
    const onMessage = transport.onMessage.bind(transport);
    transport.onMessage = (listener) => onMessage((message) => {
      if (closed) return;
      if (!("id" in message) || !lists.has(message.id) || !("result" in message)) { listener(message); return; }
      const request = lists.get(message.id)!;
      queueMicrotask(() => lists.delete(message.id));
      if (request.signal?.aborted) return;
      if (request.generation !== generations[request.kind]) {
        listener({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "OhMyGame MCP tool inventory changed during discovery" } });
        return;
      }
      const result = message.result as { tools?: Array<{ name: string }>; resources?: Array<{ name: string; uri: string }> };
      const items = request.kind === "tools" ? result.tools : result.resources;
      if (!Array.isArray(items)) { listener(message); return; }
      for (const item of items) {
        if (request.kind === "tools") inventory.add(item.name);
        else if ("uri" in item && typeof item.uri === "string") resources.set(item.uri, resourceToolName(item.name));
      }
      void client.filterMcpTools(descriptor.id, entry.name, [...inventory, ...resources.values()]).then((allowed) => {
        assertCurrent();
        if (closed || request.signal?.aborted) return;
        if (request.generation !== generations[request.kind]) throw new Error("OhMyGame MCP tool inventory changed during discovery");
        const filtered = items.filter((item) => allowed.includes(request.kind === "tools" ? item.name : resourceToolName(item.name)));
        listener({ ...message, result: { ...result, [request.kind]: filtered } } as JsonRpcMessage);
      }).catch((error) => {
        listener({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } });
      });
    });
    return transport;
  };
}
