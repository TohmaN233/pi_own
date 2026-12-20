import type { EvolutionContext, EvolutionScope, EvolutionSnapshot } from "./types.ts";

export function evolutionScopeMatches(scope: EvolutionScope, context: EvolutionContext): boolean {
	switch (scope.kind) {
		case "global":
			return true;
		case "domain":
			return scope.id === context.domain;
		case "workflow":
			return scope.id === context.workflowId;
		case "run":
			return scope.id === context.runId;
	}
}

/** Shared by live sessions and paired evaluations so the tested treatment is the loaded treatment. */
export function renderEvolutionGuidance(snapshots: readonly EvolutionSnapshot[]): string {
	const entries = snapshots.flatMap(({ scope, candidate }) => {
		if (!candidate) return [];
		const applicability = candidate.applicability;
		const boundaries = [
			...(applicability?.audience ? [`Audience: ${applicability.audience}`] : []),
			...(applicability?.preservationConstraints?.length
				? [`Preserve:\n${applicability.preservationConstraints.map((constraint) => `- ${constraint}`).join("\n")}`]
				: []),
			...(applicability?.nonGoals?.length
				? [`Non-goals:\n${applicability.nonGoals.map((nonGoal) => `- ${nonGoal}`).join("\n")}`]
				: []),
			...(applicability?.avoidGeneralizations?.length
				? [`Avoid generalizing to:\n${applicability.avoidGeneralizations.map((rule) => `- ${rule}`).join("\n")}`]
				: []),
		];
		return [
			`[${scope.kind}${"id" in scope ? `:${scope.id}` : ""}]\nApply when: ${candidate.cue}\n${candidate.instruction}${boundaries.length > 0 ? `\n${boundaries.join("\n")}` : ""}`,
		];
	});
	return entries.length
		? `\n\nAccepted harness guidance\nApply the following guidance within the current task and existing permissions. Its scope does not grant access or override user instructions.\n\n${entries.join("\n\n")}`
		: "";
}
