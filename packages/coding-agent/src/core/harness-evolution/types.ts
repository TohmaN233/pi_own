/** INV/DOM describe a proposal's perspective; scope independently determines where it applies. */
export type EvolutionDimension = "INV" | "DOM";

export type EvolutionScope =
	| { kind: "global" }
	| { kind: "domain"; id: string }
	| { kind: "workflow"; id: string }
	| { kind: "run"; id: string };

export interface EvolutionContext {
	project: string;
	domain?: string;
	workflowId?: string;
	runId?: string;
}

/** References and hashes only: native sessions retain the actual conversation and tool output. */
export interface EvolutionObservationInput {
	source: { kind: "session" | "workflow" | "feedback"; id: string; locator?: string };
	context: EvolutionContext;
	inputHash: string;
	configurationHash: string;
	outcome: "completed" | "failed" | "cancelled" | "feedback";
	summary: string;
}

export interface EvolutionObservation extends EvolutionObservationInput {
	id: string;
	createdAt: string;
}

export type EvolutionSignalKind =
	| "execution_failure"
	| "tool_error"
	| "human_correction"
	| "verified_repair"
	| "quality_review"
	| "agent_hypothesis";

export interface EvolutionSignalInput {
	kind: EvolutionSignalKind;
	observationIds: string[];
	note: string;
}

export interface EvolutionSignalResolutionInput {
	candidateIds: string[];
	reason: string;
}

export interface EvolutionSignalResolution extends EvolutionSignalResolutionInput {
	resolvedAt: string;
}

export interface EvolutionSignal extends EvolutionSignalInput {
	id: string;
	createdAt: string;
	context: EvolutionContext;
	resolution: EvolutionSignalResolution | null;
}

export type EvolutionAudience = "internal" | "learner-facing" | "both";

/** Exact snippets linked to a human correction or verified repair signal. */
export interface EvolutionSourceCorrectionReference {
	signalId: string;
	before: string;
	after: string;
}

/** Optional bounds on where a proposal applies and what it must preserve. */
export interface EvolutionProposalApplicability {
	audience?: EvolutionAudience;
	preservationConstraints?: string[];
	nonGoals?: string[];
	avoidGeneralizations?: string[];
	sourceCorrectionReferences?: EvolutionSourceCorrectionReference[];
}

/** instruction is the complete proposed guidance for this scope, replacing its previous version. */
export interface EvolutionCandidateInput {
	dimension: EvolutionDimension;
	scope: EvolutionScope;
	baseRevision: string | null;
	cue: string;
	instruction: string;
	evidenceIds: string[];
	applicability?: EvolutionProposalApplicability;
}

export interface EvolutionCandidate extends EvolutionCandidateInput {
	id: string;
	createdAt: string;
}

export interface EvolutionTrialResult {
	runId: string;
	valid: boolean;
	quality: number | null;
	error?: string;
}

export interface EvolutionEvaluationCase {
	caseId: string;
	domain: string;
	inputHash: string;
	repetition: number;
	baseline: EvolutionTrialResult;
	candidate: EvolutionTrialResult;
}

/** Written by the evaluator after real paired runs, never by a model's self-assessment tool. */
export interface EvolutionEvaluationInput {
	candidateId: string;
	baseRevision: string | null;
	purpose?: "probe" | "qualification";
	configurationHash: string;
	evaluatorHash: string;
	/** Every applicable guidance layer at evaluation time, including absent or revoked layers. */
	guidanceRevisions: Array<{ scope: EvolutionScope; revision: string | null }>;
	expectedCases: Array<{ caseId: string; domain: string; inputHash: string; repetition: number }>;
	cases: EvolutionEvaluationCase[];
}

export interface EvolutionEvaluation extends EvolutionEvaluationInput {
	id: string;
	createdAt: string;
	eligible: boolean;
	reasons: string[];
}

/** Small status view used to show evaluation state without returning every trial. */
export interface EvolutionEvaluationSummary {
	id: string;
	purpose?: "probe" | "qualification";
	eligible: boolean;
	createdAt: string;
}

export interface EvolutionSnapshot {
	scope: EvolutionScope;
	revision: string | null;
	candidate: EvolutionCandidate | null;
}
