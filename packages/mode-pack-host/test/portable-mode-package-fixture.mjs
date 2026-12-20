import { createHash } from "node:crypto";
import { createStoredPortableModePackage } from "../src/portable-mode-package.ts";

export function storedPackage(fileCount = 3, pathLength = 75) {
  const files = Array.from({ length: fileCount }, (_, index) => {
    const directory = `assets/upstream/node_modules/package-${String(index).padStart(6, "0")}/`;
    return {
      path: `${directory}${"x".repeat(Math.max(1, pathLength - directory.length - 4))}.mjs`,
      contentHash: `sha256:${createHash("sha256").update(String(index)).digest("hex")}`,
      bytes: 0,
    };
  });
  const entry = files[0];
  return createStoredPortableModePackage({
    moduleId: "custom.memory",
    definition: {
      version: 1, modePackId: "custom.memory", revision: 1, title: "Parser memory fixture", description: "Stored package validation",
      category: "creative", role: "general", runtimeMode: "general", provider: null, model: null, thinkingLevel: "medium",
      externalKnowledgePolicy: "allow", courseRequired: false, tools: [], components: [], systemPrompt: "Fixture.", instructions: [],
    },
    resources: [], files,
    frontend: { entry: entry.path, assets: [entry] },
    projectCapabilities: [], targetPlatform: { os: process.platform, arch: process.arch }, externalDependencies: [],
    runtimeAssets: ["harness", "route-validation"].map((kind) => ({
      kind, id: "fixture", version: "1.0.0", entry: entry.path, contentHash: entry.contentHash, files: files.map((file) => file.path),
    })),
  });
}
