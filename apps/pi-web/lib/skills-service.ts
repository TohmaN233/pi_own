import { getAgentDir, loadSkillsFromDir } from "@earendil-works/pi-coding-agent";
import { localModeSkillsDirectory } from "../../../packages/profile-resource-host/src/index.ts";
import type { SkillInfo, SkillsResponse } from "@/lib/api-types";
import { annotateSkillsWithInstallInfo } from "@/lib/skill-lock";
import { getProjectTrustStatus } from "@/lib/project-trust";
import { loadAmbientSkills } from "./ambient-skills";
import { readLocalSkillLock } from "./local-skill-install";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { load as loadYaml } from "js-yaml";
import { bundledCodeModePackage } from "./bundled-code-mode-package";
import { findPortableModeIntegrityFile, portableModePackageDirectory, readLatestPortableModePackageManifests, verifyStoredPortableFile } from "./portable-mode-pack-registry";
import { ModePackStore } from "./mode-pack-store";
import { isModeEnabledAtStartup } from "./startup-config";

function packagedSkills(): { skills: SkillInfo[]; diagnostics: SkillsResponse["diagnostics"] } {
  const skills: SkillInfo[] = [];
  const diagnostics: SkillsResponse["diagnostics"] = [];
  const seen = new Set<string>();
  // A user-customized Coding installation replaces the shipped default catalog.
  // Deleted Skills must not reappear from the original distribution archive.
  const builtIn = isModeEnabledAtStartup("coding") && !new ModePackStore().getCustom("coding") ? bundledCodeModePackage() : null;
  if (builtIn) for (const resource of builtIn.resources) {
    if (resource.kind !== "skill" || resource.source.type !== "bundled") continue;
    const sourcePath = resource.source.path;
    const entry = builtIn.files.find((file) => file.path === sourcePath);
    if (!entry?.base64) throw new Error(`Bundled Skill is missing its archive bytes: ${resource.id}`);
    const bytes = Buffer.from(entry.base64, "base64");
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (seen.has(digest)) continue;
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(bytes.toString("utf8"));
    if (!match) throw new Error(`Bundled Skill has no frontmatter: ${resource.id}`);
    const metadata = loadYaml(match[1]) as Record<string, unknown> | undefined;
    if (!metadata || typeof metadata.name !== "string" || typeof metadata.description !== "string") {
      throw new Error(`Bundled Skill has invalid frontmatter: ${resource.id}`);
    }
    const filePath = `bundle://coding/${entry.path}`;
    skills.push({
      name: metadata.name,
      description: metadata.description,
      filePath,
      baseDir: filePath.slice(0, -"/SKILL.md".length),
      disableModelInvocation: metadata["disable-model-invocation"] === true,
      sourceInfo: { source: "portable-mode-package", scope: "coding" },
    });
    seen.add(digest);
  }
  const paths: Array<{ path: string; source: string; bytes: number; contentHash: string }> = [];
  for (const archive of readLatestPortableModePackageManifests()) {
    if (!isModeEnabledAtStartup({ modePackId: archive.definition.modePackId, moduleId: archive.moduleId, packageContentHash: archive.packageContentHash })) continue;
    for (const resource of archive.resources) {
      if (resource.kind !== "skill" || resource.source.type !== "bundled") continue;
      const sourcePath = resource.source.path;
      const entry = findPortableModeIntegrityFile(archive, sourcePath);
      if (!entry) throw new Error(`Portable Skill is missing its manifest file: ${archive.packageContentHash}/${resource.id}`);
      const path = join(portableModePackageDirectory(archive.packageContentHash), entry.path);
      if (!existsSync(path)) throw new Error(`Installed portable Skill is missing: ${path}`);
      verifyStoredPortableFile(path, entry.bytes, entry.contentHash);
      paths.push({ path, source: archive.moduleId ?? archive.definition.modePackId, bytes: entry.bytes, contentHash: entry.contentHash });
    }
  }
  for (const entry of paths) {
    // The manifest hash was already verified above; use it for deduplication
    // instead of reading and hashing the same Skill a second time.
    const digest = entry.contentHash.slice("sha256:".length);
    if (seen.has(digest)) continue;
    const loaded = loadSkillsFromDir({ dir: dirname(entry.path), source: "portable-mode-package" });
    verifyStoredPortableFile(entry.path, entry.bytes, entry.contentHash);
    diagnostics.push(...loaded.diagnostics);
    const selected = loaded.skills.find((skill) => resolve(skill.filePath) === resolve(entry.path));
    if (!selected) throw new Error(`Portable Skill did not parse: ${entry.path}`);
    skills.push({ ...selected, sourceInfo: { ...selected.sourceInfo, source: "portable-mode-package", scope: entry.source } } as SkillInfo);
    seen.add(digest);
  }
  return { skills, diagnostics };
}

export async function loadSkillsWithInstallInfo(cwd: string): Promise<SkillsResponse> {
  const agentDir = getAgentDir();
  // This endpoint lists Skills only. Loading unrelated extensions, templates,
  // themes and context files made the list wait for whole Pi resource startup.
  const ambient = await loadAmbientSkills(cwd);
  const directory = localModeSkillsDirectory();
  readLocalSkillLock(directory);
  const combined = ambient.skills;
  const packaged = packagedSkills();
  const existing = new Set(combined.map((skill) => resolve(skill.filePath)));
  return {
    skills: [...annotateSkillsWithInstallInfo(combined as SkillInfo[], { cwd, agentDir, localSkillsDirectory: directory }), ...packaged.skills.filter((skill) => !existing.has(resolve(skill.filePath)))],
    installDirectory: directory,
    diagnostics: [...ambient.diagnostics, ...packaged.diagnostics],
    projectResourcesLoaded: getProjectTrustStatus(cwd, agentDir).trusted,
  };
}
