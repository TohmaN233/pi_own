const marker = "agents = new AgentManager(events, {";
const replacement = "agents = globalThis.__PI_OWN_OHMYGAME_LIFECYCLE__.createAgentManager(AgentManager, events, {";

/** Compose with the other pinned, staged app.js adaptations. */
export function adaptOhMyGameLifecycleApp(source) {
  if (source.includes(replacement)) return source;
  if (source.split(marker).length !== 2) throw new Error("OhMyGame AgentManager construction point changed; verify its lifecycle overlay");
  for (const required of ["onRunFinished:", "checkpoints:", "snapshot:", "changed:"]) {
    if (!source.includes(required)) throw new Error(`OhMyGame AgentManager lifecycle dependency changed: ${required}`);
  }
  return source.replace(marker, replacement);
}
