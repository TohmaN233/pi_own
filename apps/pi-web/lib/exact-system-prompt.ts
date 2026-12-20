import type { InlineExtension } from "@earendil-works/pi-coding-agent";

export interface ExactSystemPromptRef {
  current?: () => string;
}

export const EXACT_SYSTEM_PROMPT_EXTENSION_NAME = "pi-web-exact-system-prompt";

/** Apply exact host-owned prompts through Pi's per-turn extension contract. */
export function createExactSystemPromptExtension(ref: ExactSystemPromptRef | (() => string | undefined)): InlineExtension {
  return {
    name: EXACT_SYSTEM_PROMPT_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      pi.on("before_agent_start", () => {
        const getPrompt = typeof ref === "function" ? ref : ref.current;
        const systemPrompt = getPrompt?.();
        return systemPrompt === undefined ? undefined : { systemPrompt };
      });
    },
  };
}
