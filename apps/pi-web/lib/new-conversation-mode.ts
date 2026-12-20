import type { NewConversationMode } from "./mode-pack-client";

/** Automatically enter only when there is one enabled and available choice. */
export function singleAvailableMode(modes: readonly NewConversationMode[]): string | null {
  return modes.length === 1 && modes[0].selectable ? modes[0].modePackId : null;
}
