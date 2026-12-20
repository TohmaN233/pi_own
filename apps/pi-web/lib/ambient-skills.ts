import { DefaultResourceLoader, getAgentDir, loadSkillsFromDir } from "@earendil-works/pi-coding-agent";
import { localModeSkillsDirectory } from "../../../packages/profile-resource-host/src/index.ts";
import { projectTrustReloadOptions } from "./project-trust";

/** The same global/project Skill registry used by Settings, independent of mode. */
export async function loadAmbientSkills(cwd: string) {
  const agentDir = getAgentDir();
  const loader = new DefaultResourceLoader({ cwd, agentDir, noExtensions: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
  await loader.reload(projectTrustReloadOptions(cwd, agentDir));
  const discovered = loader.getSkills();
  const local = loadSkillsFromDir({ dir: localModeSkillsDirectory(), source: "pi-own-local-skills" });
  return {
    skills: [...local.skills, ...discovered.skills.filter(skill => !local.skills.some(item => item.filePath === skill.filePath))],
    diagnostics: [...local.diagnostics, ...discovered.diagnostics],
  };
}
