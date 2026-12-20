function once(source, before, after) {
  if (source.split(before).length !== 2) throw new Error(`Pinned OhMyGame background dependency changed: ${before.slice(0, 120)}`);
  return source.replace(before, after);
}

/** Compose only on the verified private build. Never patch the pinned source. */
export function adaptOhMyGameBackgroundSources({ app, agent, schedulerImport = "../../../runtime/background-scheduler.mjs" }) {
  if (typeof schedulerImport !== "string" || !schedulerImport) throw new Error("Missing Host scheduler import");
  app = once(app, 'import { ScheduledMessages } from "./scheduled-messages.js";', `import { HostScheduledMessages as ScheduledMessages } from ${JSON.stringify(schedulerImport)};`);
  app = once(app, 'import { LimitContinuations } from "./limit-continuation.js";', `import { HostLimitContinuations as LimitContinuations } from ${JSON.stringify(schedulerImport)};`);
  app = once(app, 'onLimitChange: (projectId, conversationId, limitReached) => limitContinuations.changed(projectId, conversationId, limitReached),', 'onLimitChange: (projectId, conversationId, limitReached, sourceTurnId) => limitContinuations.changed(projectId, conversationId, limitReached, sourceTurnId),');
  // Host quota evidence determines account/settings/reset. Local native CLI
  // credentials and Worker-local usage snapshots cannot authorize Host input.
  const prefix = '        const provider = (await conversations.model(project, conversation))?.provider;\n        if (!isAgentRuntimeId(provider) || !modelProviderEnabled(provider))\n            return undefined;\n        if (project.pluginType && !(await pluginServices.projectReady(project.workspacePath, project.pluginType.id, "en")).ready)\n            return undefined;\n        const profileId = isAccountRuntimeId(provider) ? await conversations.accountProfileId(project, conversation, provider) : undefined;\n        return {\n            account: `${provider}\\n${profileId ?? ""}`,\n            limits: agentRuntimes.cachedLimits(provider, profileId),\n            enabled: agentRuntimes.settings.get(provider).autoContinue,\n            projectBusy: agents.isProjectBusy(projectId),';
  app = once(app, prefix, '        if (project.pluginType && !(await pluginServices.projectReady(project.workspacePath, project.pluginType.id, "en")).ready) return undefined;\n        agents.restorePlanState(conversation, await conversations.planState(project, conversation));\n        return {\n            projectBusy: agents.isProjectBusy(projectId) || agents.planState(conversation).mode !== "normal",');
  agent = once(agent, 'this.options.onLimitChange?.(projectId, conversationId, limitReached);', 'this.options.onLimitChange?.(projectId, conversationId, limitReached, this.#activeTurns.get(conversationKey(projectId, conversationId))?.turnId);');
  return { app, agent };
}
