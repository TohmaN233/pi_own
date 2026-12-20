import { join, resolve } from "node:path";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { createHarnessEvolutionExtension } from "../../../packages/coding-agent/src/core/harness-evolution/extension.ts";

/** Reuses the Host-selected data directory and exact mode identity. Isolated child sessions do not call this factory. */
export function createWebHarnessEvolutionExtension(options: {
  agentDir: string;
  runtimeVersion?: string;
  domain?: string;
  tools: boolean;
  learningScope: boolean;
}): InlineExtension {
  return {
    name: "pi-web-harness-evolution",
    hidden: true,
    factory: createHarnessEvolutionExtension({
      databasePath: join(options.agentDir, "harness-evolution.sqlite"),
      runtimeVersion: options.runtimeVersion,
      context: ctx => ({ project: resolve(ctx.cwd), domain: options.domain ?? "general" }),
      tools: options.tools && !options.learningScope,
      // Scoped learner sources and answer gates require a separately qualified guidance integration.
      guidance: !options.learningScope,
      reviewCourse: async (request, ctx, signal) => {
        if (!ctx.model) throw new Error("Course quality review requires an explicitly selected model.");
        const { reviewCourseQuality } = await import("./course-quality-review");
        return reviewCourseQuality(request, {
          sessionId: ctx.sessionManager.getSessionId(),
          agentDir: options.agentDir,
          model: ctx.model,
          thinkingLevel: ctx.thinkingLevel,
          signal,
        });
      },
    }),
  };
}
