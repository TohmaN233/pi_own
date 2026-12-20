import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { validateMcpServerConfig } from "@earendil-works/pi-mcp";
import type { AgentSession, ExtensionFactory, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { loadSkills } from "@earendil-works/pi-coding-agent";
import type { ResourceSnapshot } from "../../../packages/harness-contracts/src/index.ts";
import type { ModeMcpServer } from "./mcp-host";
import { isPathWithinRoots } from "./path-security";
import { wrapOhMyGameMcpTransport } from "./ohmygame-capabilities-mcp";
import type { McpTransportFactory } from "@earendil-works/pi-coding-agent";

export const OHMYGAME_CAPABILITY_RESOURCE = "ohmygame.project-capabilities";
export const OHMYGAME_CHECKPOINT_RESOURCE = "ohmygame.checkpoints";

export interface OhMyGameCapabilityDescriptor {
  version: 1;
  id: string;
  workspacePath: string;
  tools: Array<Pick<ToolDefinition, "name" | "label" | "description" | "parameters"> & Partial<Pick<ToolDefinition, "promptSnippet" | "promptGuidelines">>>;
  skills: Array<{ path: string }>;
  pluginRoots?: string[];
  mcp: { mcpServers: Record<string, Record<string, unknown>>; settings?: Record<string, unknown> };
  instructions: string[];
}

export interface OhMyGameCapabilityClient {
  execute(id: string, name: string, callId: string, params: unknown, signal?: AbortSignal, onUpdate?: (value: unknown) => void): Promise<unknown>;
  snapshot(id: string): Promise<string>;
  turnNotice(id: string): Promise<string | undefined>;
  guardMcp(id: string): Promise<string | undefined>;
  filterMcpTools(id: string, server: string, names: string[]): Promise<string[]>;
  release(id: string): Promise<unknown>;
}

export interface OhMyGameCapabilityBinding {
  sessionId: string;
  workspacePath: string;
  dataDirectory?: string;
  snapshot: ResourceSnapshot;
  descriptor: OhMyGameCapabilityDescriptor;
  client: OhMyGameCapabilityClient;
  /** Read from the Host's saved switches. Rechecked before every execution. */
  disabledToolNames(): readonly string[];
  /** Rechecks the exact owner snapshot, project workspace and active lease. */
  assertCurrent(): void;
  /** New provider/tool work must retain its exact bound conversation. */
  assertExecution?(): void;
  /** Permit only an already-started checkpoint to finish during an owner drain. */
  acquireFinalization?(): () => void;
  assertFinalization?(): void;
  /** Plugin store/development roots authorized by the Host and project grants. */
  allowedPluginRoots(): readonly string[];
}

export interface OhMyGameSessionCapabilities {
  fingerprint: string;
  extensionFactories: Array<{ name: string; factory: ExtensionFactory; hidden: boolean }>;
  skillPaths: string[];
  /** Exact files admitted and pinned by the project capability binding. */
  readonly skillFiles: string[];
  readonly toolNames: string[];
  modeServers: ModeMcpServer[];
  guardMcp(): Promise<string | undefined>;
  wrapModeTransport(base: McpTransportFactory): McpTransportFactory;
  installGuard(session: AgentSession): void;
  verifyLoaded(session: AgentSession): void;
  assertHealthy(): void;
}

export function ohMyGamePermissionProjection(snapshot: ResourceSnapshot) {
  // The Host replaces this provenance marker when only model/thinking settings
  // change; it is not a user instruction or a tool/Skill permission.
  const instructions = snapshot.instructions.map((instruction, index) => index === 1
    && /^(?:Mode Pack content hash|Session Mode Pack settings hash): sha256:[a-f0-9]{64}$/u.test(instruction)
    ? "Host mode settings provenance" : instruction);
  return structuredClone({
    profileId: snapshot.profileId, packageContentHash: snapshot.packageContentHash, role: snapshot.role, mode: snapshot.mode,
    tools: snapshot.tools, resources: snapshot.resources, instructions,
    externalKnowledgePolicy: snapshot.externalKnowledgePolicy,
    modePackSystemPromptMode: snapshot.modePackSystemPromptMode,
    modePackSystemPromptDefaultHash: snapshot.modePackSystemPromptDefaultHash,
  });
}

const registry = new Map<string, { binding: OhMyGameCapabilityBinding; capabilities: OhMyGameSessionCapabilities; permissions: ReturnType<typeof ohMyGamePermissionProjection> }>();

function skillFileStamp(path: string): string {
  const file = statSync(path, { bigint: true });
  if (!file.isFile()) throw new Error("OhMyGame project Skill is not a regular file");
  return `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`;
}

/** Preserve common connection options and refuse grant semantics the native Host cannot enforce. */
export function ohMyGameModeServers(config: OhMyGameCapabilityDescriptor["mcp"]): ModeMcpServer[] {
  if (config.settings && Object.keys(config.settings).length) throw new Error("OhMyGame MCP adapter settings require an explicit native Host compatibility mapping");
  return Object.entries(config.mcpServers).map(([name, source]) => {
    const { disabled, requestTimeoutMs, includeTools, excludeTools, allowedOrigins, literalEnv, toolPrefix, oauth, directTools, exposeResources, ...raw } = source;
    const supported = new Set(["type", "command", "args", "env", "cwd", "url", "headers", "oauth", "enabled", "description", "timeout"]);
    const unsupported = Object.keys(raw).filter((key) => !supported.has(key));
    if (unsupported.length) throw new Error(`OhMyGame MCP server ${name} requires unsupported native Host options: ${unsupported.join(", ")}`);
    for (const selectors of [includeTools, excludeTools]) if (selectors !== undefined && (!Array.isArray(selectors) || selectors.some((value) => typeof value !== "string"))) throw new Error(`Invalid OhMyGame MCP tool selectors for ${name}`);
    if (literalEnv !== undefined && typeof literalEnv !== "boolean") throw new Error(`Invalid OhMyGame MCP literalEnv switch for ${name}`);
    if (exposeResources !== undefined && typeof exposeResources !== "boolean") throw new Error(`Invalid OhMyGame MCP exposeResources switch for ${name}`);
    if (directTools !== undefined && typeof directTools !== "boolean" && (!Array.isArray(directTools) || directTools.some((tool) => typeof tool !== "string"))) throw new Error(`Invalid OhMyGame MCP directTools for ${name}`);
    if (toolPrefix !== undefined && !["none", "short", "server", "mcp"].includes(toolPrefix as string)) throw new Error(`Invalid OhMyGame MCP tool prefix for ${name}`);
    if (allowedOrigins !== undefined && (!Array.isArray(allowedOrigins) || allowedOrigins.length === 0 || allowedOrigins.some((origin) => typeof origin !== "string" || new URL(origin).origin !== origin || !/^https?:$/u.test(new URL(origin).protocol)))) throw new Error(`Invalid OhMyGame MCP origin grant for ${name}`);
    if (allowedOrigins !== undefined && oauth !== undefined && oauth !== false) throw new Error(`OhMyGame MCP origin grant conflicts with oauth for ${name}`);
    if (oauth && typeof oauth === "object") {
      const supportedOAuth = new Set(["clientId", "clientSecret", "callbackPort", "callbackUrl", "scope", "clientName", "clientRegistration", "authServerMetadataUrl"]);
      const unsupportedOAuth = Object.keys(oauth).filter((key) => !supportedOAuth.has(key));
      if (unsupportedOAuth.length) throw new Error(`OhMyGame MCP server ${name} requires unsupported native OAuth options: ${unsupportedOAuth.join(", ")}`);
    }
    if (disabled !== undefined && typeof disabled !== "boolean") throw new Error(`Invalid OhMyGame MCP disabled switch for ${name}`);
    if (requestTimeoutMs !== undefined && (typeof requestTimeoutMs !== "number" || !Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0)) throw new Error(`Invalid OhMyGame MCP timeout for ${name}`);
    if (disabled !== undefined && raw.enabled !== undefined && raw.enabled !== !disabled) throw new Error(`Conflicting OhMyGame MCP enabled switches for ${name}`);
    const directExposure = directTools === undefined ? {} : {
      exposure: directTools === true ? "direct" : "deferred",
      ...(Array.isArray(directTools) ? { toolExposure: Object.fromEntries(directTools.map((tool) => [tool, "direct"])) } : {}),
    };
    const adapted = { ...raw, ...directExposure, ...(oauth === undefined || oauth === false ? {} : { oauth }), ...(disabled === undefined ? {} : { enabled: !disabled }), ...(requestTimeoutMs === undefined ? {} : { timeout: (requestTimeoutMs as number) / 1000 }) };
    const validated = validateMcpServerConfig(name, adapted);
    if (validated.kind === "invalid") throw new Error(`Invalid OhMyGame MCP server ${name}: ${validated.error}`);
    return { name, config: validated.config };
  });
}

export function isOhMyGameCapabilitySelected(snapshot: ResourceSnapshot): boolean {
  return Boolean(snapshot.packageContentHash && snapshot.resources.some((resource) =>
    resource.kind === "extension" && resource.id === OHMYGAME_CAPABILITY_RESOURCE && resource.enabled));
}

/** Called with trusted daemon context before the Host constructs this session. */
export async function registerOhMyGameCapabilities(binding: OhMyGameCapabilityBinding): Promise<OhMyGameSessionCapabilities> {
  binding.assertCurrent();
  if (!binding.snapshot.packageContentHash) throw new Error("OhMyGame checkpoints require a package-bound Host snapshot");
  const selected = isOhMyGameCapabilitySelected(binding.snapshot);
  const descriptor = structuredClone(binding.descriptor);
  if (descriptor.version !== 1 || typeof descriptor.id !== "string" || !descriptor.id
    || realpathSync(descriptor.workspacePath) !== realpathSync(binding.workspacePath)
    || !Array.isArray(descriptor.tools) || !Array.isArray(descriptor.skills) || !Array.isArray(descriptor.instructions)
    || !descriptor.mcp?.mcpServers) throw new Error("Invalid OhMyGame project capability descriptor");
  if (!selected) {
    descriptor.tools = [];
    descriptor.skills = [];
    descriptor.pluginRoots = [];
    descriptor.mcp = { mcpServers: {} };
    descriptor.instructions = [];
  }
  const allNames = new Set<string>();
  for (const tool of descriptor.tools) {
    if (!/^[A-Za-z0-9_.-]+$/u.test(tool.name) || allNames.has(tool.name) || binding.snapshot.tools.includes(tool.name)
      || typeof tool.description !== "string" || !tool.parameters || typeof tool.parameters !== "object") {
      throw new Error(`Invalid or colliding OhMyGame project tool ${tool.name}`);
    }
    allNames.add(tool.name);
  }
  const authorizedPluginRoots = new Set(binding.allowedPluginRoots().map((root) => realpathSync(root)));
  for (const root of descriptor.pluginRoots ?? []) if (!isPathWithinRoots(realpathSync(root), authorizedPluginRoots)) {
    throw new Error("OhMyGame descriptor plugin root escaped the Host-authorized plugin roots");
  }
  const skillPaths = descriptor.skills.map((skill) => {
    const path = realpathSync(skill.path);
    if (!isPathWithinRoots(path, authorizedPluginRoots)) throw new Error("OhMyGame plugin Skill escaped the Host-authorized plugin roots");
    if (!statSync(path).isDirectory() && !statSync(path).isFile()) throw new Error("OhMyGame plugin Skill is not a file or directory");
    return path;
  });
  const loadedSkills = loadSkills({ cwd: binding.workspacePath, agentDir: binding.workspacePath, skillPaths, includeDefaults: false });
  if (loadedSkills.diagnostics.length) throw new Error(`OhMyGame project Skills failed validation: ${loadedSkills.diagnostics.map((item) => item.message).join("; ")}`);
  if (skillPaths.length && !loadedSkills.skills.length) throw new Error("OhMyGame selected plugin Skills produced no loadable Skills");
  const skillPins = loadedSkills.skills.map((skill) => {
    const path = realpathSync(skill.filePath);
    if (!isPathWithinRoots(path, new Set(binding.allowedPluginRoots().map((root) => realpathSync(root))))) throw new Error("OhMyGame loaded Skill escaped its authorized plugin root");
    const stamp = skillFileStamp(path);
    const hash = createHash("sha256").update(readFileSync(path)).digest("hex");
    if (skillFileStamp(path) !== stamp) throw new Error("OhMyGame project Skill changed while it was being registered");
    return { path, hash, stamp };
  });
  const fingerprint = createHash("sha256").update(JSON.stringify({
    descriptor, skillPins: skillPins.map(({ path, hash }) => ({ path, hash })), snapshot: binding.snapshot.contentHash, disabled: [...binding.disabledToolNames()].sort(),
  })).digest("hex");
  const existing = registry.get(binding.sessionId);
  if (existing?.capabilities.fingerprint === fingerprint) return existing.capabilities;
  let checkpointFailure: { cause: unknown } | undefined;
  let stop: (() => void) | undefined;
  const failCheckpoint = (cause: unknown) => { checkpointFailure ??= { cause }; stop?.(); };
  const assertCurrent = (finalizing = false) => {
    if (finalizing && binding.assertFinalization) binding.assertFinalization();
    else binding.assertCurrent();
    if (registry.get(binding.sessionId)?.capabilities !== capabilities) throw new Error("OhMyGame project capability binding was replaced");
    const currentRoots = new Set(binding.allowedPluginRoots().map((root) => realpathSync(root)));
    for (const root of descriptor.pluginRoots ?? []) if (!isPathWithinRoots(realpathSync(root), currentRoots)) throw new Error("OhMyGame plugin root authorization was revoked");
    for (const pin of skillPins) {
      if (realpathSync(pin.path) !== pin.path) throw new Error("OhMyGame project Skill changed after registration; reload the authorized project capabilities");
      const stamp = skillFileStamp(pin.path);
      if (stamp !== pin.stamp) {
        const hash = createHash("sha256").update(readFileSync(pin.path)).digest("hex");
        if (skillFileStamp(pin.path) !== stamp || hash !== pin.hash) throw new Error("OhMyGame project Skill changed after registration; reload the authorized project capabilities");
        pin.stamp = stamp;
      }
    }
    for (const pin of skillPins) if (!isPathWithinRoots(pin.path, currentRoots)) throw new Error("OhMyGame plugin Skill authorization was revoked");
  };
  const assertCheckpoint = () => { if (checkpointFailure) throw checkpointFailure.cause; };
  const assertHealthy = () => { assertCurrent(); assertCheckpoint(); };
  const assertExecution = () => { binding.assertExecution?.(); assertHealthy(); };
  const allowed = (name: string) => !binding.disabledToolNames().includes(name);
  const initiallyAllowed = new Set([...allNames].filter(allowed));
  const modeServers = ohMyGameModeServers(descriptor.mcp);
  const guardMcp = async () => { assertHealthy(); return binding.client.guardMcp(descriptor.id); };
  const toolsFactory: ExtensionFactory = async (pi) => {
    const register = (tool: ToolDefinition) => {
      if (!initiallyAllowed.has(tool.name)) return;
      pi.registerTool({ ...tool, execute: async (...args) => {
        assertExecution();
        if (!allowed(tool.name)) throw new Error(`OhMyGame tool was disabled by the Host: ${tool.name}`);
        return tool.execute(...args);
      } });
    };
    for (const tool of descriptor.tools) register({ ...tool, execute: async (callId, params, signal, onUpdate) =>
      binding.client.execute(descriptor.id, tool.name, callId, params, signal, onUpdate as ((value: unknown) => void) | undefined) as ReturnType<ToolDefinition["execute"]>,
    });
  };
  const checkpointFactory: ExtensionFactory = (pi) => {
    pi.on("message_end", async (event) => {
      if (event.message.role !== "user") return;
      let release: (() => void) | undefined;
      try {
        release = binding.acquireFinalization?.();
        assertCurrent(true); assertCheckpoint();
        const commit = await binding.client.snapshot(descriptor.id);
        assertCurrent(true);
        if (!/^[a-f0-9]{40}$/u.test(commit)) throw new Error("OhMyGame checkpoint store returned an invalid snapshot identity");
        pi.appendEntry("ohmygame-checkpoint", { version: 1, commit });
      } catch (error) {
        failCheckpoint(error);
        pi.appendEntry("ohmygame-checkpoint", { version: 1 });
        throw error;
      } finally { release?.(); }
    });
    pi.on("tool_call", async (event) => {
      try {
        assertExecution();
        if (allNames.has(event.toolName) && !allowed(event.toolName)) return { block: true, reason: "The Host disabled this OhMyGame tool" };
        if (modeServers.some((server) => event.toolName.startsWith(`mcp__${server.name}__`))) {
          const reason = await guardMcp();
          if (reason) return { block: true, reason };
        }
      } catch (error) { return { block: true, reason: error instanceof Error ? error.message : String(error) }; }
    });
    pi.on("before_agent_start", async (event) => {
      try {
        assertExecution();
        const notice = await binding.client.turnNotice(descriptor.id);
        assertHealthy();
        if (notice !== undefined && typeof notice !== "string") throw new Error("OhMyGame workspace restore notice has an invalid value");
        const instructions = [...descriptor.instructions];
        if (notice) instructions.push(`Workspace restore notice (inspect current files before continuing):\n${notice}`);
        return instructions.length ? { systemPrompt: [event.systemPrompt, ...instructions].join("\n\n") } : undefined;
      } catch (error) { failCheckpoint(error); throw error; }
    });
  };
  const capabilities: OhMyGameSessionCapabilities = {
    fingerprint,
    extensionFactories: [
      { name: OHMYGAME_CHECKPOINT_RESOURCE, factory: checkpointFactory, hidden: true },
      ...(selected ? [{ name: OHMYGAME_CAPABILITY_RESOURCE, factory: toolsFactory, hidden: true }] : []),
    ],
    skillPaths: [...new Set(skillPaths)],
    get skillFiles() { assertHealthy(); return skillPins.map((pin) => pin.path); },
    get toolNames() { return [...initiallyAllowed].filter(allowed); },
    modeServers, guardMcp,
    wrapModeTransport: (base) => wrapOhMyGameMcpTransport(base, descriptor, binding.client, assertHealthy, (path) => {
      const roots = new Set([binding.workspacePath, ...binding.allowedPluginRoots()].map((root) => realpathSync(root)));
      if (!isPathWithinRoots(realpathSync(path), roots)) throw new Error("OhMyGame Connection cwd is outside Host-authorized project/plugin roots");
    }, binding.dataDirectory),
    assertHealthy,
    verifyLoaded(session) {
      assertHealthy();
      const core = session.resourceLoader.getExtensions().extensions.find((extension) => extension.path === `<inline:${OHMYGAME_CHECKPOINT_RESOURCE}>`);
      if (!core?.handlers.get("message_end")?.length || !core.handlers.get("tool_call")?.length || !core.handlers.get("before_agent_start")?.length) throw new Error("OhMyGame mandatory checkpoint hooks were not loaded");
      const actualSkills = new Set(session.resourceLoader.getSkills().skills.map((skill) => realpathSync(skill.filePath)));
      for (const pin of skillPins) if (!actualSkills.has(pin.path)) throw new Error(`OhMyGame selected plugin Skill was not loaded: ${pin.path}`);
      const actualTools = session.getAllTools();
      for (const name of initiallyAllowed) {
        const tool = actualTools.find((item) => item.name === name);
        if (!tool || tool.sourceInfo.path !== `<inline:${OHMYGAME_CAPABILITY_RESOURCE}>`) throw new Error(`OhMyGame selected project tool is missing or owned by another extension: ${name}`);
      }
    },
    installGuard(session) {
      const stream = session.agent.streamFunction;
      session.agent.streamFunction = (...args) => { assertExecution(); return stream(...args); };
      const prompt = session.prompt.bind(session);
      session.prompt = async (...args) => {
        binding.assertExecution?.();
        assertCurrent();
        checkpointFailure = undefined;
        try { await prompt(...args); }
        catch (error) { assertCheckpoint(); throw error; }
        assertHealthy();
      };
      stop = () => { void session.abort().catch((error) => console.error("[ohmygame-capabilities] checkpoint abort failed", { sessionId: binding.sessionId, error })); };
    },
  };
  registry.set(binding.sessionId, { binding, capabilities, permissions: ohMyGamePermissionProjection(binding.snapshot) });
  return capabilities;
}

export function getOhMyGameCapabilities(sessionId: string, workspacePath: string, snapshot: ResourceSnapshot): OhMyGameSessionCapabilities | undefined {
  const record = registry.get(sessionId);
  if (!record) return undefined;
  if (!isDeepStrictEqual(ohMyGamePermissionProjection(snapshot), record.permissions) || realpathSync(workspacePath) !== realpathSync(record.binding.workspacePath)) {
    throw new Error("OhMyGame project capabilities belong to another Host workspace or snapshot");
  }
  record.binding.assertCurrent();
  return record.capabilities;
}

export function unregisterOhMyGameCapabilities(sessionId: string, expectedDescriptorId?: string): void {
  const record = registry.get(sessionId);
  if (record && (expectedDescriptorId === undefined || record.binding.descriptor.id === expectedDescriptorId)) registry.delete(sessionId);
}
