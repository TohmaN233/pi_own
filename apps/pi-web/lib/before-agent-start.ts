import type { BeforeAgentStartEvent } from "@earendil-works/pi-coding-agent";

/** The upgraded SDK starts turns from either a user prompt or an extension message. */
export function beforeAgentStartText(event: BeforeAgentStartEvent): string {
  if ("prompt" in event) return event.prompt;
  const content = event.message.content;
  return typeof content === "string" ? content : content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
}
