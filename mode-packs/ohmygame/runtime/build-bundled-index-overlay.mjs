function once(source, before, after) {
  if (source.split(before).length !== 2) throw new Error(`Pinned bundled-plugin dependency changed: ${before.slice(0, 100)}`);
  return source.replace(before, after);
}

/** Apply to the pinned compiled PluginIndex. */
export function adaptOhMyGameBundledPluginIndex(source) {
  source = once(source, 'const data = parseJson(await readFile(this.file).catch(() => undefined));', 'const data = await globalThis.__PI_OWN_OHMYGAME_BUNDLED__.loadStoreIndex(this.file);');
  source = once(source, '        const data = {\n            schema: PLUGIN_INDEX_SCHEMA_VERSION,\n            entries: this.entries(),\n        };', '        const data = await globalThis.__PI_OWN_OHMYGAME_BUNDLED__.persistStoreIndex(this.file, this.entries());');
  const anchor = "    /** Forgets one version, or every version when none is given. */\n    remove(id, version) {";
  source = once(source, anchor, `    /** The Host authenticated this index at package import; do not reread its files here. */
    addPrepared(entry) {
        return this.#serial(async () => {
            const entryKey = key(entry.id, entry.version);
            const previous = this.#entries.get(entryKey);
            this.#entries.set(entryKey, entry);
            try { await this.#save(); }
            catch (cause) {
                if (previous) this.#entries.set(entryKey, previous);
                else this.#entries.delete(entryKey);
                throw cause;
            }
        });
    }
${anchor}`);
  const verifyAnchor = "            if (!entry)\n                return false;\n            const files = await readPackage(entry.root).catch(() => undefined);";
  return once(source, verifyAnchor, "            if (!entry)\n                return false;\n            if (await globalThis.__PI_OWN_OHMYGAME_BUNDLED__.verifyIfBundled(entry)) return true;\n            const files = await readPackage(entry.root).catch(() => undefined);");
}

/** Apply to the pinned compiled PluginServices. */
export function adaptOhMyGameBundledPluginServices(source) {
  const start = "    async addBundled(directory) {";
  const end = "    /**\n     * Copies a package into the store and, unless told not to, allows what it";
  if (source.split(start).length !== 2 || source.split(end).length !== 2) throw new Error("Pinned bundled plugin loading method changed");
  const from = source.indexOf(start), to = source.indexOf(end, from);
  if (to < 0) throw new Error("Pinned bundled plugin method order changed");
  source = `${source.slice(0, from)}    async addBundled(directory) {
        await this.#load();
        const entries = await globalThis.__PI_OWN_OHMYGAME_BUNDLED__.entries(directory);
        const results = [];
        for (const entry of entries) {
            await this.index.addPrepared(entry);
            results.push({ ok: true, entry });
            if (entry.id.startsWith("ohmygame/"))
                await this.grants.consent(entry.id, capabilityGrants(entry.manifest));
        }
        // Preserve upstream removal of disappeared copies without re-indexing
        // every remaining historical package during startup.
        const current = new Set(entries.map((entry) => entry.id + "@" + entry.version));
        const provided = new Set(entries.filter((entry) => entry.id.startsWith("ohmygame/")).map((entry) => entry.id));
        const store = path.resolve(this.packagesDirectory) + path.sep;
        for (const entry of this.index.entries()) {
            if (current.has(entry.id + "@" + entry.version)) continue;
            if (!provided.has(entry.id) && !(entry.id.startsWith("ohmygame/") && !entry.root.startsWith(store))) continue;
            try { await lstat(entry.root); }
            catch (cause) {
                if (cause?.code !== "ENOENT") throw cause;
                await this.index.remove(entry.id, entry.version);
            }
        }
        await this.#notify();
        return results;
    }
${source.slice(to)}`;
  source = once(source,
    "await this.addBundled(bundled).catch((error) => onBundledError?.(error));",
    "await this.addBundled(bundled);");
  source = once(source,
    "        return (await this.everyProject(kind)).flatMap((entry) => entry.skills.map((skill) => skillRegistration(entry, path.join(entry.root, skill.path))));",
    "        const entries = await this.everyProject(kind);\n        for (const entry of entries) if (entry.skills.length) await globalThis.__PI_OWN_OHMYGAME_BUNDLED__.verifyIfBundled(entry);\n        return entries.flatMap((entry) => entry.skills.map((skill) => skillRegistration(entry, path.join(entry.root, skill.path))));");
  source = once(source,
    "        return projectSkills(resolved).map((skill) => skillRegistration(this.index.get(skill.plugin), path.join(skill.root, skill.path)));",
    "        for (const plugin of resolved.plugins) if (plugin.status === \"active\" && plugin.entry?.skills.length) await globalThis.__PI_OWN_OHMYGAME_BUNDLED__.verifyIfBundled(plugin.entry);\n        return projectSkills(resolved).map((skill) => skillRegistration(this.index.get(skill.plugin), path.join(skill.root, skill.path)));");
  source = once(source,
    "            for (const server of entry.manifest.contributes?.mcpServers ?? []) {\n                const definition = await this.#mcpDefinition(entry, server);",
    "            for (const server of entry.manifest.contributes?.mcpServers ?? []) {\n                await globalThis.__PI_OWN_OHMYGAME_BUNDLED__.verifyIfBundled(entry);\n                const definition = await this.#mcpDefinition(entry, server);");
  source = once(source,
    "        const file = path.join(entry.root, preset.board);\n        const bytes = await readFile(file);",
    "        const file = path.join(entry.root, preset.board);\n        const bytes = await globalThis.__PI_OWN_OHMYGAME_BUNDLED__.readFileIfBundled(entry, preset.board) ?? await readFile(file);");
  source = once(source,
    "        catch {\n            return { ready: true };\n        }\n        if (!answer || typeof answer !== \"object\" || answer.ready !== false)",
    "        catch (cause) {\n            if (cause?.code === \"BUNDLED_PLUGIN_INTEGRITY\") throw cause;\n            return { ready: true };\n        }\n        if (!answer || typeof answer !== \"object\" || answer.ready !== false)");
  return source;
}

/** Verify before every native use, including an already running extension host. */
export function adaptOhMyGameBundledNativePlugins(source) {
  source = once(source,
    "            const entry = await this.#active(key, id);\n            if (!entry.manifest.entrypoints?.native)",
    "            const entry = await this.#active(key, id);\n            const verifiedBundled = await globalThis.__PI_OWN_OHMYGAME_BUNDLED__.verifyIfBundled(entry);\n            if (!entry.manifest.entrypoints?.native)");
  return once(source,
    "            if (!(await this.#index.verify(id, entry.version)))",
    "            if (!verifiedBundled && !(await this.#index.verify(id, entry.version)))");
}

/** Do not serve a changed bundled panel or resource as if it belonged to the package. */
export function adaptOhMyGameBundledPluginUiServer(source) {
  source = once(source, "            let file;\n            let csp;", "            let file;\n            let verifiedBytes;\n            let csp;");
  source = once(source, "                const root = await realpath(entry.root);",
    '                verifiedBytes = await globalThis.__PI_OWN_OHMYGAME_BUNDLED__.readFileIfBundled(entry, `./${relative}`);\n                const root = await realpath(entry.root);');
  source = once(source, "            const stats = await stat(file);", "            const stats = verifiedBytes ? { isFile: () => true, size: verifiedBytes.length } : await stat(file);");
  source = once(source, "            const stream = createReadStream(file);", "            if (verifiedBytes) { outgoing.end(verifiedBytes); return; }\n            const stream = createReadStream(file);");
  return once(source, "        })().catch(() => {\n            if (!outgoing.headersSent)\n                outgoing.writeHead(404);",
    '        })().catch((cause) => {\n            if (cause?.code === "BUNDLED_PLUGIN_INTEGRITY") console.error("[ohmygame] plugin UI integrity verification failed", cause);\n            if (!outgoing.headersSent)\n                outgoing.writeHead(cause?.code === "BUNDLED_PLUGIN_INTEGRITY" ? 500 : 404);');
}

/** Feed icon and screenshot validation the Host-verified bytes. */
export function adaptOhMyGameBundledPluginIcons(source) {
  source = once(source, "async function packageFile(root, relative, maxBytes) {\n    const packageRoot = await realpath(root);",
    'async function packageFile(root, relative, maxBytes) {\n    const verified = await globalThis.__PI_OWN_OHMYGAME_BUNDLED__.readFileAtRoot(root, relative);\n    if (verified) {\n        if (verified.length > maxBytes) throw new Error(`Plugin images must be files up to ${maxBytes / 1024 / 1024} MB`);\n        return verified;\n    }\n    const packageRoot = await realpath(root);');
  for (const message of ["Plugin screenshot not found", "Plugin icon not found"]) {
    source = once(source, `        catch {\n            return reply.code(404).send({ error: "${message}" });\n        }`,
      `        catch (cause) {\n            if (cause?.code === "BUNDLED_PLUGIN_INTEGRITY") {\n                app.log.error({ err: cause }, "Bundled plugin image integrity verification failed");\n                return reply.code(500).send({ error: cause.message });\n            }\n            return reply.code(404).send({ error: "${message}" });\n        }`);
  }
  return source;
}

/** Validate before a contributed project template or project file is written. */
export function adaptOhMyGameBundledProjectTypes(source) {
  source = once(source, '    if (!contributed)\n        throw unavailable(`${owner} ${entry.version} has no project type ${typeId}`);\n    await createProjectPlugins({',
    '    if (!contributed)\n        throw unavailable(`${owner} ${entry.version} has no project type ${typeId}`);\n    await globalThis.__PI_OWN_OHMYGAME_BUNDLED__.verifyIfBundled(entry);\n    await createProjectPlugins({');
  source = once(source, "async function copyTemplate(source, target) {", "async function copyTemplate(source, target, entry) {");
  source = once(source, "            await copyTemplate(from, to);", "            await copyTemplate(from, to, entry);");
  source = once(source, "            await copyFile(from, to);",
    '            const relative = path.relative(entry.root, from).split(path.sep).join("/");\n            const verified = await globalThis.__PI_OWN_OHMYGAME_BUNDLED__.readFileIfBundled(entry, relative);\n            if (verified) await writeFile(to, verified);\n            else await copyFile(from, to);');
  return once(source, "        await copyTemplate(path.resolve(entry.root, contributed.template), folder);",
    "        await copyTemplate(path.resolve(entry.root, contributed.template), folder, entry);");
}

/** Apply to the pinned app so integrity failures are not hidden by legacy fallbacks. */
export function adaptOhMyGameBundledPluginApp(source) {
  source = once(source,
    'const pluginServicesReady = pluginServices.ready().catch((err) => app.log.warn({ err }, "Could not load the plugins"));',
    "const pluginServicesReady = pluginServices.ready();");
  source = once(source, '    app.addHook("onReady", async () => {\n        await networkSettings.load();',
    '    app.addHook("onReady", async () => {\n        await pluginServicesReady;\n        await networkSettings.load();');
  source = once(source,
    '                events.publish(project.id, "project.plugins.changed", {});\n    }));',
    '                events.publish(project.id, "project.plugins.changed", {});\n    }), (err) => app.log.error({ err }, "Could not load bundled plugins"));');
  for (const [before, after] of [
    ['pluginServices.skills(project.workspacePath).catch(() => [])', 'pluginServices.skills(project.workspacePath)'],
    ['pluginServices.mcpServers(project.workspacePath).catch(() => ({}))', 'pluginServices.mcpServers(project.workspacePath)'],
    ['pluginServices.everyProjectSkills().catch(() => [])', 'pluginServices.everyProjectSkills()'],
    ['return entry && { plugin: { id, skills: storeSkills(entry) }, root: entry.root };', 'if (entry) await globalThis.__PI_OWN_OHMYGAME_BUNDLED__.verifyIfBundled(entry);\n        return entry && { plugin: { id, skills: storeSkills(entry) }, root: entry.root };'],
    ['return { folder: await exportPlugin(entry, request.body.publisher.trim(), request.body.folder) };', 'await globalThis.__PI_OWN_OHMYGAME_BUNDLED__.verifyIfBundled(entry);\n            return { folder: await exportPlugin(entry, request.body.publisher.trim(), request.body.folder) };'],
  ]) source = once(source, before, after);
  return source;
}
