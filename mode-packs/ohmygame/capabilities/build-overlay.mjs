import { createHash } from "node:crypto";

const marker = "        createSession: options.createSession ?? (async (project, conversation) => {";
const replacement = `        createSession: options.createSession ? async (project, conversation) => {
            const effectiveMcp = await projectMcp(project);
            const projectTools = await projectAgentTools(project, conversation);
            const pluginTools = await pluginServices.agentTools(project.workspacePath);
            const projectToolNames = new Set(projectTools.map((tool) => tool.name));
            return options.createSession(project, conversation, {
                workspacePath: project.workspacePath,
                tools: [...projectTools, ...pluginTools],
                resolvePluginSkills: () => projectPluginSkills(project),
                resolvePluginRoots: async () => {
                    const resolved = await pluginServices.resolve(project.workspacePath);
                    if (!resolved.ok) throw new Error("The project's plugin selection could not be resolved.");
                    return resolved.plugins.filter((plugin) => plugin.status === "active" && plugin.entry).map((plugin) => plugin.entry.root);
                },
                mcpConfig: effectiveMcp,
                guardMcp: projectMcpGuard(project, effectiveMcp),
                filterMcpTools: async (server, names) => {
                    const definition = effectiveMcp.mcpServers[server];
                    if (!definition) throw new Error("The MCP server is outside this project's selected Connections.");
                    const { createJiti } = await import("jiti");
                    const selectors = await createJiti(import.meta.url).import(path.join(repositoryRoot, "node_modules/pi-mcp-adapter/types.ts"));
                    for (const name of names) {
                        const currentNames = selectors.getToolNameCandidates(name, server, definition.toolPrefix ?? "server", false);
                        const legacyNames = selectors.getToolNameCandidates(name, server, definition.toolPrefix ?? "server", true);
                        for (const current of currentNames) legacyNames.delete(current);
                        for (const patterns of [definition.includeTools, definition.excludeTools]) {
                            if (selectors.matchesToolPattern(legacyNames, patterns) && !selectors.matchesToolPattern(currentNames, patterns)) throw new Error("Legacy MCP tool selectors require complete cross-server metadata and are unavailable in this Host bridge.");
                        }
                    }
                    const candidates = new Set(names.flatMap((name) => [...selectors.getToolNameCandidates(name, server, definition.toolPrefix ?? "server", false)]));
                    const index = selectors.createToolSelectorCandidateIndex(candidates);
                    return names.filter((name) => selectors.isToolAllowed(name, server, definition.toolPrefix ?? "server", definition.includeTools, definition.excludeTools, index));
                },
                guardTool: async (name) => {
                    if (projectToolNames.has(name)) return;
                    const current = await pluginServices.agentTools(project.workspacePath);
                    if (!current.some((tool) => tool.name === name)) throw new Error("The project's plugin tool is disabled or its grants changed. Reopen the conversation.");
                },
                snapshotBeforeMessage: () => snapshotWorkspace(project),
                turnNotice: () => readWorkspaceNotice(project),
                instructions: appendSystemPromptForProject(project),
            });
        } : (async (project, conversation) => {`;

/** Apply only to the staged dist file. The archive-pinned source stays intact. */
export function adaptOhMyGameCapabilitiesApp(source) {
  if (source.split(marker).length !== 2) throw new Error("OhMyGame createSession injection point changed; verify its capability overlay");
  const start = source.indexOf(marker);
  const end = source.indexOf("        activeToolNames:", start);
  const blockHash = createHash("sha256").update(source.slice(start, end)).digest("hex");
  if (blockHash !== "816ff3e2bb189d5d098e2b236b4971f4830401ccb8d39f43947e8bfe06221d55") {
    throw new Error("OhMyGame createSession block differs from the verified upstream build");
  }
  for (const required of ["const projectAgentTools = async", "const projectPluginSkills = async", "const projectMcpGuard =", "const snapshotWorkspace ="])
    if (!source.includes(required)) throw new Error(`OhMyGame capability factory is missing ${required}`);
  return source.replace(marker, replacement);
}

export const capabilityOverlayContentHash = `sha256:${createHash("sha256").update(replacement).digest("hex")}`;
