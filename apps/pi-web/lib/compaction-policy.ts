import type { SettingsManager } from "@earendil-works/pi-coding-agent";

/** The context limit, rather than a fixed source-token count, determines when Pi compacts. */
export const AUTO_COMPACTION_CONTEXT_RATIO = 0.8;

export function applyHostCompactionPolicy(settings: SettingsManager): SettingsManager {
  const getCompactionSettings = settings.getCompactionSettings.bind(settings);
  settings.getCompactionSettings = (model) => {
    const configured = getCompactionSettings(model);
    // The SDK types only mention the model identity, but session calls pass the
    // complete active model, whose context window is needed for this policy.
    const contextWindow = (model as { contextWindow?: unknown } | undefined)?.contextWindow;
    if (typeof contextWindow !== "number" || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) {
      return configured;
    }
    return {
      ...configured,
      reserveTokens: contextWindow - Math.floor(contextWindow * AUTO_COMPACTION_CONTEXT_RATIO),
    };
  };
  return settings;
}
