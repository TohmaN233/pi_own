const marker = "        const runtime = plugin ?? options.playtestDriver;";
const replacement = "        const runtime = plugin ?? (options.createOwnedPlaytestDriver ? options.createOwnedPlaytestDriver(project.id, key) : options.playtestDriver);";

function replace(source, before, after) {
  if (source.split(before).length !== 2) throw new Error("OhMyGame playtest bridge changed; review its desktop adapter");
  return source.replace(before, after);
}

/** Select Host-bound drivers while preserving the upstream game-use operations. */
export function adaptOhMyGameDesktopApp(source) {
  if (!source.includes("    const ownedPlaytest = async (project, key) => {") ||
      !source.includes("await ownedPlaytest(project, `${project.id}:${conversation.summary.id}`)")) {
    throw new Error("OhMyGame owned playtest implementation changed; review the desktop bridge");
  }
  source = replace(source, marker, replacement);
  source = replace(source, '    const pluginGamesForPlugins = new PluginGameBridge(async (folder) => {\n        const keys = await Promise.all(projects.list().map(async (project) => ({\n            project,\n            key: await projectFolderKey(project.workspacePath).catch(() => project.workspacePath),\n        })));\n        const project = keys.find((item) => item.key === folder)?.project;',
`    const pluginGamesForPlugins = new PluginGameBridge(async (caller, signal) => {
        const hosted = await options.createPluginPlaytestDriver?.(caller, signal);
        const candidates = hosted ? [projects.get(hosted.projectId)].filter(Boolean) : projects.list();
        const keys = await Promise.all(candidates.map(async (project) => ({
            project,
            key: await projectFolderKey(project.workspacePath).catch(() => undefined),
        })));
        const project = keys.find((item) => item.key === caller.folder)?.project;
        const release = hosted ? () => hosted.driver.close() : undefined;`);
  source = replace(source, '        if (!project)\n            return undefined;\n        const plugin = await pluginGameRuntime(project);',
`        if (!project) {
            await release?.();
            return undefined;
        }
        const plugin = await pluginGameRuntime(project);`);
  return replace(source, '        if (plugin)\n            return {\n                runtime: plugin,\n                provider: plugin.provider,\n                target: async () => ({ runtime: "plugin", provider: plugin.provider, projectPath: project.workspacePath }),\n            };\n        const web = options.playtestDriver;\n        return web && offersGameUse(project, web) ? { runtime: web, target: (signal) => playtestTarget(project, signal) } : undefined;',
`        if (plugin) {
            await release?.();
            return {
                runtime: plugin,
                provider: plugin.provider,
                target: async () => ({ runtime: "plugin", provider: plugin.provider, projectPath: project.workspacePath }),
            };
        }
        const web = hosted?.driver ?? options.playtestDriver;
        if (web && offersGameUse(project, web))
            return { runtime: web, release, target: (signal) => playtestTarget(project, signal) };
        await release?.();
        return undefined;`);
}

export function adaptOhMyGamePluginGameBridge(source) {
  source = replace(source, '        const game = await this.game(caller.folder);', '        const game = await this.game(caller, signal);');
  source = replace(source, '        const owner = await this.#owner(caller, game.runtime);',
    '        const owner = await this.#owner(caller, game.runtime, game.release);\n        signal.throwIfAborted();');
  source = replace(source, '            void owner.driver.cleanup();', '            void this.#dispose(owner).catch((error) => console.error("Plugin game cleanup failed", error));');
  source = replace(source, '        await Promise.allSettled(owners.map((owner) => owner.driver.cleanup()));',
    '        await Promise.allSettled(owners.map((owner) => this.#dispose(owner)));');
  return replace(source, '    async #owner(caller, runtime) {\n        const ownerKey = key(caller.folder, caller.plugin, caller.generation);\n        const existing = this.#owners.get(ownerKey);\n        if (existing?.runtime === runtime)\n            return existing;\n        // The project\'s game runtime was made again; what was open in the old one is closed.\n        if (existing)\n            await existing.driver.cleanup();\n        const owner = { runtime, driver: new OwnedPlaytestDriver(runtime), queues: new Map() };',
`    async #dispose(owner) {
        if (owner.release) await owner.release();
        else await owner.driver.cleanup();
    }
    async #owner(caller, runtime, release) {
        const ownerKey = key(caller.folder, caller.plugin, caller.generation);
        const existing = this.#owners.get(ownerKey);
        if (existing?.runtime === runtime)
            return existing;
        if (existing)
            await this.#dispose(existing);
        const owner = { runtime, release, driver: new OwnedPlaytestDriver(runtime), queues: new Map() };`);
}
