import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// The Run inspector owns the node list and executor history. Keep the fields
// used by the chat card, the native notification and the plugin's dedup check.
function compactCawFeedback(value: unknown): unknown {
  if (!value || typeof value !== "object" || !("nodes" in value)) return value;
  const summary: Record<string, unknown> = { ...value };
  delete summary.nodes;
  return summary;
}

export function cawFeedbackStorageEvents(events: ExtensionAPI["events"]): ExtensionAPI["events"] {
  return {
    emit: events.emit.bind(events),
    on(channel, handler) {
      if (channel !== "pi-caw:run-feedback") return events.on(channel, handler);
      return events.on(channel, value => handler(compactCawFeedback(value)));
    },
  };
}
