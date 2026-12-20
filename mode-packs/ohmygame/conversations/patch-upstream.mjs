/** Apply only to a hash-verified private build copy of the pinned upstream source. */
export function patchOhMyGameConversationSources({ app, agent, usageStats, pluginSetup, managerImport }) {
  if (typeof managerImport !== "string" || !managerImport) throw new Error("Missing OhMyGame Host ConversationManager import");
  let count = 0;
  app = app.replace(/import \{([^}]*\bConversationManager\b[^}]*)\} from "\.\/conversations\.js";/gu, (_match, names) => {
    count += 1;
    const retained = names.split(",").map((name) => name.trim()).filter((name) => name && name !== "ConversationManager");
    return `${retained.length ? `import { ${retained.join(", ")} } from "./conversations.js";\n` : ""}import { ConversationManager } from ${JSON.stringify(managerImport)};`;
  });
  if (count !== 1) throw new Error(`Pinned OhMyGame ConversationManager import changed (${count} matches)`);
  const checkpointReferences = "referencedSnapshots(sessionDirectory(project))";
  if (app.split(checkpointReferences).length !== 2) throw new Error("Pinned OhMyGame checkpoint reference scanner changed");
  app = app.replace(checkpointReferences, "conversations.referencedSnapshots(project)");
  const replacements = [
    ["SessionManager.open(sessionPath, sessionDirectory(active.project), active.project.workspacePath)", "hostConversationSession(active.project, sessionPath)"],
    ["SessionManager.open(stored.sessionPath, sessionDirectory(state), state.workspacePath)", "hostConversationSession(state, stored.sessionPath)"],
    ["SessionManager.open(sessionPath, sessionDirectory(project), project.workspacePath)", "hostConversationSession(project, sessionPath)"],
  ];
  for (const [before, after] of replacements) {
    if (agent.split(before).length !== 2) throw new Error(`Pinned OhMyGame AgentManager ledger access changed: ${before}`);
    agent = agent.replace(before, after);
  }
  if (/SessionManager\.open\(/u.test(agent)) throw new Error("Unadapted OhMyGame AgentManager transcript writer");
  agent = `import { hostConversationSession } from ${JSON.stringify(managerImport)};\n${agent}`;
  if (usageStats !== undefined) {
    const scanner = /const directory = sessionDirectory\(project\);\s*const \[active, archived\] = await Promise\.all\(\[\s*sessionFiles\(directory\),\s*sessionFiles\(path\.join\(directory, "archived"\)\),\s*\]\);\s*const files = \[\.\.\.active, \.\.\.archived\];/gu;
    let usageMatches = 0;
    usageStats = usageStats.replace(scanner, () => { usageMatches += 1; return "const files = hostConversationFiles(project);"; });
    if (usageMatches !== 1) throw new Error(`Pinned OhMyGame usage session scanner changed (${usageMatches} matches)`);
    usageStats = `import { hostConversationFiles } from ${JSON.stringify(managerImport)};\n${usageStats}`;
  }
  if (pluginSetup !== undefined) {
    const legacyFiles = "const files = await readdir(from).catch(() => []);";
    if (pluginSetup.split(legacyFiles).length !== 2) throw new Error("Pinned OhMyGame historical setup session enumeration changed");
    pluginSetup = pluginSetup.replace(legacyFiles, "const files = await readdir(from).catch((error) => { if (error.code === \"ENOENT\") return []; throw error; });");
    const projectCreation = "const project = await this.projects.create(title === NEW_PLUGIN_TITLE ? undefined : title, workspace);";
    if (pluginSetup.split(projectCreation).length !== 2) throw new Error("Pinned OhMyGame historical setup project creation changed");
    pluginSetup = pluginSetup.replace(projectCreation, "const project = await adoptHostPluginProject(this.projects, workspace, title === NEW_PLUGIN_TITLE ? undefined : title, path.join(this.#directory(id), \"pi-own-project-adoption.json\"));");
    const migration = /const to = sessionDirectory\(project\);\s*await mkdir\(to, \{ recursive: true \}\);\s*await Promise\.all\(files\.map\(file => rename\(path\.join\(from, file\), path\.join\(to, file\)\)\)\);\s*await rm\(from, \{ recursive: true, force: true \}\);/gu;
    let migrations = 0;
    pluginSetup = pluginSetup.replace(migration, () => {
      migrations += 1;
      return `if (files.some(file => !file.endsWith(".jsonl"))) throw new Error("Historical OhMyGame setup contains unsupported non-transcript entries; its source was preserved");\n    await importHostConversations(project, files.map(file => path.join(from, file)));`;
    });
    if (migrations !== 1) throw new Error(`Pinned OhMyGame historical transcript migration changed (${migrations} matches)`);
    pluginSetup = `import { adoptHostPluginProject, importHostConversations } from ${JSON.stringify(managerImport)};\n${pluginSetup}`;
  }
  return { app, agent, usageStats, pluginSetup };
}
