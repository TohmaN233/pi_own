import { evolutionScopeMatches } from "../../coding-agent/src/core/harness-evolution/guidance.ts";
import {
	type EvolutionStore,
	evolutionScopeKey,
	hashEvolutionValue,
} from "../../coding-agent/src/core/harness-evolution/store.ts";
import type {
	EvolutionCandidate,
	EvolutionCandidateInput,
	EvolutionContext,
	EvolutionEvaluation,
	EvolutionEvaluationInput,
	EvolutionScope,
} from "../../coding-agent/src/core/harness-evolution/types.ts";
import {
	captureEvolutionJsonValue,
	type EvolutionEvaluator,
	type EvolutionExecutionRequest,
	type EvolutionExecutionResult,
	type EvolutionExpectedCase,
	EvolutionGuidanceRevisionConflictError,
	type EvolutionRunConfiguration,
	type EvolutionSourceCase,
	evaluateEvolutionCandidate,
} from "./harness-evolution.ts";

export interface EvolutionSearchCaseSet {
	expectedCases: readonly EvolutionExpectedCase[];
	cases: readonly EvolutionSourceCase[];
}

export interface EvolutionSearchProbeResult {
	candidate: EvolutionCandidate;
	receipt: EvolutionEvaluation;
	meanGain: number | null;
	source: "candidate" | "composed" | "refined";
	parentCandidateId?: string;
}

export interface EvolutionSearchCompositionRequest {
	scope: EvolutionScope;
	dimension: EvolutionCandidate["dimension"];
	baseRevision: string | null;
	winners: readonly EvolutionSearchProbeResult[];
	evidenceIds: readonly string[];
}

export interface EvolutionSearchRefinementRequest {
	scope: EvolutionScope;
	dimension: EvolutionCandidate["dimension"];
	baseRevision: string | null;
	probes: readonly EvolutionSearchProbeResult[];
	latestProbe: EvolutionSearchProbeResult;
	evidenceIds: readonly string[];
}

export interface HarnessEvolutionSearchOptions {
	store: EvolutionStore;
	/** IDs of already-proposed candidates in one scope and on one exact base revision. */
	candidateIds: readonly string[];
	context: EvolutionContext;
	probe: EvolutionSearchCaseSet;
	qualification: EvolutionSearchCaseSet;
	configuration: EvolutionRunConfiguration;
	evaluator: EvolutionEvaluator;
	execute: (request: EvolutionExecutionRequest) => EvolutionExecutionResult | Promise<EvolutionExecutionResult>;
	/** Probe candidate count, including a possible composed or refined candidate. Defaults to 4; maximum 8. */
	maxCandidates?: number;
	/** Total baseline/candidate arm executions across probe and qualification. Defaults to 64; maximum 256. */
	maxTrials?: number;
	/** A probe must exceed this measured mean gain before refinement stops and qualification may begin. Defaults to 0. */
	minimumProbeGain?: number;
	/** Authors a complete replacement candidate. It must preserve scope/base/dimension and the evidence union. */
	compose?: (request: EvolutionSearchCompositionRequest) => EvolutionCandidateInput | Promise<EvolutionCandidateInput>;
	/** Explicitly authors one complete candidate at a time. Return null to stop bounded refinement. */
	refine?: (
		request: EvolutionSearchRefinementRequest,
	) => EvolutionCandidateInput | null | Promise<EvolutionCandidateInput | null>;
}

export interface HarnessEvolutionSearchResult {
	/** Every completed probe receipt, including ineligible or failed trials. */
	probes: readonly EvolutionSearchProbeResult[];
	/** Eligible probes with a positive measured mean quality gain, ordered best first. */
	rankedProbeCandidateIds: readonly string[];
	/** Present only if a selected probe also passes independent qualification. */
	candidate?: EvolutionCandidate;
	qualification?: {
		candidate: EvolutionCandidate;
		receipt: EvolutionEvaluation;
		meanGain: number | null;
		passed: boolean;
	};
	/** Search stopped before qualification because pinned guidance changed during the run. */
	stoppedReason?: string;
}

/**
 * Bounded offline driver for a trusted local suite. It runs the supplied candidates against
 * one disjoint probe split, optionally asks an explicit composer or refiner for complete replacement
 * candidates, then qualifies only a probe above the configured gain threshold on a second disjoint
 * split. It never accepts.
 *
 * `maxCandidates` counts candidate probes (not paired arms); qualification adds at most one
 * additional candidate evaluation. Every configuration, rubric, executor and case set is caller
 * supplied, so this helper never chooses a provider/model or starts background work.
 */
export async function searchHarnessEvolution(
	options: HarnessEvolutionSearchOptions,
): Promise<HarnessEvolutionSearchResult> {
	const context = freezeSearchValue(normalizeContext(captureFrozenJson(options.context, "context")));
	const configuration = captureFrozenJson(options.configuration, "configuration");
	const probe = captureFrozenJson(options.probe, "probe");
	const qualification = captureFrozenJson(options.qualification, "qualification");
	const candidateIdInput = captureFrozenJson(options.candidateIds, "candidateIds");
	const executeCallback = options.execute;
	const evaluatorInput = options.evaluator;
	const scoreCallback = evaluatorInput?.score;
	const composeCallback = options.compose;
	const refineCallback = options.refine;
	if (typeof executeCallback !== "function") throw new TypeError("execute must be a function");
	if (!evaluatorInput || typeof scoreCallback !== "function") {
		throw new TypeError("evaluator.score must be a function");
	}
	if (!configuration || typeof configuration !== "object") {
		throw new TypeError("configuration must be an object");
	}
	const evaluatorIdentity = nonempty(options.evaluator.identity, "evaluator.identity");
	const evaluatorImplementationHash = nonempty(options.evaluator.implementationHash, "evaluator.implementationHash");
	const evaluator = Object.freeze({
		identity: evaluatorIdentity,
		implementationHash: evaluatorImplementationHash,
		score: scoreCallback.bind(evaluatorInput),
	});
	const execute = executeCallback.bind(options);
	if (composeCallback !== undefined && typeof composeCallback !== "function") {
		throw new TypeError("compose must be a function when provided");
	}
	const compose = composeCallback?.bind(undefined);
	if (refineCallback !== undefined && typeof refineCallback !== "function") {
		throw new TypeError("refine must be a function when provided");
	}
	if (compose && refineCallback) {
		throw new TypeError("compose and refine cannot be combined in one search");
	}
	const refine = refineCallback?.bind(undefined);
	const maxCandidates = normalizeCandidateBudget(options.maxCandidates);
	const minimumProbeGain = normalizeMinimumProbeGain(options.minimumProbeGain);
	const candidateIds = normalizeCandidateIds(candidateIdInput);
	if (compose && candidateIds.length < 2) {
		throw new RangeError("compose requires at least two candidateIds");
	}
	if (candidateIds.length > maxCandidates) {
		throw new RangeError(`candidateIds count ${candidateIds.length} exceeds maxCandidates ${maxCandidates}`);
	}
	if (compose && candidateIds.length + 1 > maxCandidates) {
		throw new RangeError("maxCandidates must reserve one probe slot for the composed candidate");
	}
	assertDisjointCases(probe, qualification);
	const maxTrials = normalizeTrialBudget(options.maxTrials);
	const reservedProbeCount = refine ? maxCandidates : candidateIds.length + (compose ? 1 : 0);
	const requiredTrials = requiredTrialCount(reservedProbeCount, probe.cases.length, qualification.cases.length);
	if (requiredTrials > maxTrials) {
		throw new RangeError(`Search requires ${requiredTrials} paired-arm trials, exceeding maxTrials ${maxTrials}`);
	}
	const candidates = loadAndCheckCandidates(options.store, candidateIds, context);
	assertCasesMatchCandidateScopes(candidates, probe, context, "probe");
	assertCasesMatchCandidateScopes(candidates, qualification, context, "qualification");
	const originalEvidenceIds = evidenceUnion(candidates);
	if (refine) assertEvidenceUnionFits(originalEvidenceIds);
	const searchOptions: HarnessEvolutionSearchOptions = {
		store: options.store,
		candidateIds,
		context,
		probe,
		qualification,
		configuration,
		evaluator,
		execute,
		maxCandidates,
		maxTrials,
		...(compose ? { compose } : {}),
	};

	const sharedBaseRevision = candidates[0]!.baseRevision;
	const sharedScope = candidates[0]!.scope;
	const pinnedGuidanceRevisions = pinGuidanceRevisions(options.store, candidates, context, probe, qualification);
	const candidateScopeRevision = pinnedGuidanceRevisions.find(
		({ scope }) => evolutionScopeKey(scope) === evolutionScopeKey(sharedScope),
	)?.revision;
	if (candidateScopeRevision !== sharedBaseRevision) {
		throw new Error(
			`Candidate base revision changed before search: expected ${revisionLabel(sharedBaseRevision)}, found ${revisionLabel(candidateScopeRevision ?? null)}.`,
		);
	}

	const probes: EvolutionSearchProbeResult[] = [];
	for (const candidate of candidates) {
		const receipt = await evaluatePinned(searchOptions, candidate, probe, pinnedGuidanceRevisions, "probe");
		if (receipt instanceof Error) {
			return finishWithoutQualification(probes, receipt.message);
		}
		probes.push({ candidate, receipt, meanGain: measuredMeanGain(receipt), source: "candidate" });
		const conflict = currentPinConflict(options.store, pinnedGuidanceRevisions);
		if (conflict) return finishWithoutQualification(probes, conflict);
	}

	let ranked = rankEligibleProbes(probes);
	if (compose && ranked.length >= 2) {
		const winners = captureFrozenJson(ranked, "compose winners");
		const evidenceIds = evidenceUnion(winners.map(({ candidate }) => candidate));
		assertEvidenceUnionFits(evidenceIds);
		const compositionRequest = captureFrozenJson(
			{
				scope: sharedScope,
				dimension: candidates[0]!.dimension,
				baseRevision: sharedBaseRevision,
				winners,
				evidenceIds,
			},
			"compose request",
		);
		const authored = captureFrozenJson(await compose(compositionRequest), "composed candidate");
		assertComposedCandidate(authored, {
			scope: sharedScope,
			dimension: candidates[0]!.dimension,
			baseRevision: sharedBaseRevision,
			evidenceIds,
		});
		const conflict = currentPinConflict(options.store, pinnedGuidanceRevisions);
		if (conflict) return finishWithoutQualification(probes, conflict);
		const composed = options.store.propose(authored);
		if (
			composed.scope.kind !== sharedScope.kind ||
			evolutionScopeKey(composed.scope) !== evolutionScopeKey(sharedScope)
		) {
			throw new Error("Evolution store returned a composed candidate with a different scope");
		}
		if (composed.baseRevision !== sharedBaseRevision || composed.dimension !== candidates[0]!.dimension) {
			throw new Error("Evolution store returned a composed candidate with a different base revision or dimension");
		}
		if (!sameStringArray(composed.evidenceIds, evidenceIds)) {
			throw new Error("Evolution store returned a composed candidate with evidence outside the winner union");
		}
		if (!probes.some(({ candidate: tested }) => tested.id === composed.id)) {
			const receipt = await evaluatePinned(searchOptions, composed, probe, pinnedGuidanceRevisions, "probe");
			if (receipt instanceof Error) {
				return finishWithoutQualification(probes, receipt.message);
			}
			probes.push({ candidate: composed, receipt, meanGain: measuredMeanGain(receipt), source: "composed" });
			const postComposeConflict = currentPinConflict(options.store, pinnedGuidanceRevisions);
			if (postComposeConflict) return finishWithoutQualification(probes, postComposeConflict);
		}
		ranked = rankEligibleProbes(probes);
	}
	if (refine) {
		while (probes.length < maxCandidates) {
			const bestAboveThreshold = rankEligibleProbes(probes).find(
				({ meanGain }) => meanGain !== null && meanGain > minimumProbeGain,
			);
			if (bestAboveThreshold) break;

			const latestProbe = probes[probes.length - 1];
			if (!latestProbe) throw new Error("Refinement requires at least one completed candidate probe");
			const preCallbackConflict = currentPinConflict(options.store, pinnedGuidanceRevisions);
			if (preCallbackConflict) return finishWithoutQualification(probes, preCallbackConflict);
			const capturedProbes = captureFrozenJson(probes, "refinement probes");
			const refinementRequest = freezeSearchValue({
				scope: structuredClone(sharedScope),
				dimension: candidates[0]!.dimension,
				baseRevision: sharedBaseRevision,
				probes: capturedProbes,
				latestProbe: capturedProbes[capturedProbes.length - 1]!,
				evidenceIds: [...originalEvidenceIds],
			});
			const authored = captureFrozenJson(await refine(refinementRequest), "refined candidate");
			const callbackConflict = currentPinConflict(options.store, pinnedGuidanceRevisions);
			if (callbackConflict) return finishWithoutQualification(probes, callbackConflict);
			if (authored === null) break;
			assertRefinedCandidate(authored, {
				scope: sharedScope,
				dimension: candidates[0]!.dimension,
				baseRevision: sharedBaseRevision,
				evidenceIds: originalEvidenceIds,
			});
			const refined = options.store.propose(authored);
			if (
				refined.scope.kind !== sharedScope.kind ||
				evolutionScopeKey(refined.scope) !== evolutionScopeKey(sharedScope)
			) {
				throw new Error("Evolution store returned a refined candidate with a different scope");
			}
			if (refined.baseRevision !== sharedBaseRevision || refined.dimension !== candidates[0]!.dimension) {
				throw new Error("Evolution store returned a refined candidate with a different base revision or dimension");
			}
			if (!sameStringArray(refined.evidenceIds, originalEvidenceIds)) {
				throw new Error(
					"Evolution store returned a refined candidate with evidence outside the original candidate union",
				);
			}
			if (probes.some(({ candidate: tested }) => tested.id === refined.id)) {
				return finishWithoutQualification(
					probes,
					`Refinement returned duplicate candidate ${refined.id}; stopping search.`,
				);
			}
			const receipt = await evaluatePinned(searchOptions, refined, probe, pinnedGuidanceRevisions, "probe");
			if (receipt instanceof Error) return finishWithoutQualification(probes, receipt.message);
			probes.push({
				candidate: refined,
				receipt,
				meanGain: measuredMeanGain(receipt),
				source: "refined",
				parentCandidateId: latestProbe.candidate.id,
			});
			const postRefinementConflict = currentPinConflict(options.store, pinnedGuidanceRevisions);
			if (postRefinementConflict) return finishWithoutQualification(probes, postRefinementConflict);
		}
		ranked = rankEligibleProbes(probes);
	}

	const best = ranked.find(({ meanGain }) => meanGain !== null && meanGain > minimumProbeGain);
	if (!best) return finishWithoutQualification(probes);
	const qualificationReceipt = await evaluatePinned(
		searchOptions,
		best.candidate,
		qualification,
		pinnedGuidanceRevisions,
		"qualification",
	);
	if (qualificationReceipt instanceof Error) {
		return finishWithoutQualification(probes, qualificationReceipt.message);
	}
	const qualificationGain = measuredMeanGain(qualificationReceipt);
	const pinConflict = currentPinConflict(options.store, pinnedGuidanceRevisions);
	const passed = !pinConflict && qualificationReceipt.eligible && qualificationGain !== null && qualificationGain > 0;
	return {
		probes,
		rankedProbeCandidateIds: rankEligibleProbes(probes).map(({ candidate }) => candidate.id),
		qualification: { candidate: best.candidate, receipt: qualificationReceipt, meanGain: qualificationGain, passed },
		...(passed ? { candidate: best.candidate } : {}),
		...(pinConflict ? { stoppedReason: pinConflict } : {}),
	};
}

async function evaluatePinned(
	options: HarnessEvolutionSearchOptions,
	candidate: EvolutionCandidate,
	caseSet: EvolutionSearchCaseSet,
	pinnedGuidanceRevisions: EvolutionEvaluationInput["guidanceRevisions"],
	purpose: NonNullable<EvolutionEvaluationInput["purpose"]>,
): Promise<EvolutionEvaluation | Error> {
	try {
		return await evaluateEvolutionCandidate({
			store: options.store,
			candidateId: candidate.id,
			context: options.context,
			expectedCases: caseSet.expectedCases,
			cases: caseSet.cases,
			configuration: options.configuration,
			evaluator: options.evaluator,
			execute: options.execute,
			purpose,
			pinnedGuidanceRevisions,
		});
	} catch (error) {
		if (error instanceof EvolutionGuidanceRevisionConflictError) return error;
		throw error;
	}
}

function finishWithoutQualification(
	probes: EvolutionSearchProbeResult[],
	stoppedReason?: string,
): HarnessEvolutionSearchResult {
	return {
		probes,
		rankedProbeCandidateIds: rankEligibleProbes(probes).map(({ candidate }) => candidate.id),
		...(stoppedReason ? { stoppedReason } : {}),
	};
}

function loadAndCheckCandidates(
	store: EvolutionStore,
	candidateIds: readonly string[],
	context: EvolutionContext,
): EvolutionCandidate[] {
	const candidates = candidateIds.map((candidateId) => {
		const candidate = store.candidate(candidateId);
		if (!candidate) throw new Error(`Evolution candidate ${candidateId} does not exist`);
		if (candidate.id !== candidateId)
			throw new Error(`Evolution store returned a different candidate for ${candidateId}`);
		for (const evidenceId of candidate.evidenceIds) {
			const observation = store.observation(evidenceId);
			if (!observation) throw new Error(`Candidate ${candidate.id} references missing evidence ${evidenceId}`);
			if (observation.context.project !== context.project) {
				throw new Error(
					`Candidate ${candidate.id} evidence belongs to a different project than the search context`,
				);
			}
		}
		return candidate;
	});
	const first = candidates[0]!;
	for (const candidate of candidates.slice(1)) {
		if (evolutionScopeKey(candidate.scope) !== evolutionScopeKey(first.scope)) {
			throw new Error("All search candidates must have the same scope");
		}
		if (candidate.baseRevision !== first.baseRevision) {
			throw new Error("All search candidates must have the same base revision");
		}
		if (candidate.dimension !== first.dimension) {
			throw new Error("All search candidates must have the same proposal dimension");
		}
	}
	return candidates;
}

function normalizeCandidateIds(value: readonly string[]): string[] {
	if (!Array.isArray(value) || value.length === 0) {
		throw new RangeError("candidateIds must contain between 1 and maxCandidates identifiers");
	}
	const candidateIds = value.map((candidateId, index) => nonempty(candidateId, `candidateIds[${index}]`));
	if (new Set(candidateIds).size !== candidateIds.length)
		throw new TypeError("candidateIds must not contain duplicates");
	return candidateIds;
}

function assertDisjointCases(probe: EvolutionSearchCaseSet, qualification: EvolutionSearchCaseSet): void {
	assertNonemptyCaseSet(probe, "probe");
	assertNonemptyCaseSet(qualification, "qualification");
	const probeCaseIds = caseIds(probe);
	const qualificationCaseIds = caseIds(qualification);
	const sharedCaseId = [...probeCaseIds].find((caseId) => qualificationCaseIds.has(caseId));
	if (sharedCaseId) throw new Error(`Probe and qualification suites overlap on case ID ${sharedCaseId}`);
	const probeHashes = inputHashes(probe);
	const qualificationHashes = inputHashes(qualification);
	const sharedHash = [...probeHashes].find((inputHash) => qualificationHashes.has(inputHash));
	if (sharedHash) throw new Error(`Probe and qualification suites overlap on input hash ${sharedHash}`);
}

function assertNonemptyCaseSet(value: EvolutionSearchCaseSet, label: string): void {
	if (!value || typeof value !== "object") throw new TypeError(`${label} must be an object`);
	if (!Array.isArray(value.expectedCases) || value.expectedCases.length === 0) {
		throw new RangeError(`${label}.expectedCases must be nonempty`);
	}
	if (!Array.isArray(value.cases) || value.cases.length === 0) {
		throw new RangeError(`${label}.cases must be nonempty`);
	}
}

function caseIds(set: EvolutionSearchCaseSet): Set<string> {
	return new Set([
		...set.expectedCases.map((value, index) => nonempty(value.caseId, `case set expectedCases[${index}].caseId`)),
		...set.cases.map((value, index) => nonempty(value.caseId, `case set cases[${index}].caseId`)),
	]);
}

function inputHashes(set: EvolutionSearchCaseSet): Set<string> {
	return new Set([
		...set.expectedCases.map((value, index) =>
			nonempty(value.inputHash, `case set expectedCases[${index}].inputHash`),
		),
		...set.cases.map((value, index) => {
			if (!value || typeof value !== "object") throw new TypeError(`case set cases[${index}] must be an object`);
			return hashEvolutionValue(value.input);
		}),
	]);
}

function assertCasesMatchCandidateScopes(
	candidates: readonly EvolutionCandidate[],
	caseSet: EvolutionSearchCaseSet,
	context: EvolutionContext,
	label: string,
): void {
	const scope = candidates[0]!.scope;
	for (const testCase of [...caseSet.expectedCases, ...caseSet.cases]) {
		const caseContext = { ...context, domain: nonempty(testCase.domain, `${label} case domain`) };
		if (!evolutionScopeMatches(scope, caseContext)) {
			throw new Error(`${label} case ${nonempty(testCase.caseId, `${label} case ID`)} is outside candidate scope`);
		}
	}
}

function pinGuidanceRevisions(
	store: EvolutionStore,
	candidates: readonly EvolutionCandidate[],
	context: EvolutionContext,
	...caseSets: EvolutionSearchCaseSet[]
): EvolutionEvaluationInput["guidanceRevisions"] {
	const scopes = new Map<string, EvolutionScope>();
	const addScope = (scope: EvolutionScope) => scopes.set(evolutionScopeKey(scope), scope);
	addScope({ kind: "global" });
	for (const candidate of candidates) addScope(candidate.scope);
	for (const caseSet of caseSets) {
		for (const testCase of [...caseSet.expectedCases, ...caseSet.cases]) {
			const caseContext = { ...context, domain: nonempty(testCase.domain, "case domain") };
			addScope({ kind: "global" });
			if (caseContext.domain !== undefined) addScope({ kind: "domain", id: caseContext.domain });
			if (caseContext.workflowId !== undefined) addScope({ kind: "workflow", id: caseContext.workflowId });
			if (caseContext.runId !== undefined) addScope({ kind: "run", id: caseContext.runId });
		}
	}
	return [...scopes.values()]
		.sort(compareScopes)
		.map((scope) => ({ scope: structuredClone(scope), revision: store.snapshot(scope).revision }));
}

function currentPinConflict(
	store: EvolutionStore,
	pinned: EvolutionEvaluationInput["guidanceRevisions"],
): string | undefined {
	for (const binding of pinned) {
		const actual = store.snapshot(binding.scope).revision;
		if (actual !== binding.revision) {
			return `Evolution guidance changed during search for scope ${evolutionScopeKey(binding.scope)}: expected ${revisionLabel(binding.revision)}, found ${revisionLabel(actual)}.`;
		}
	}
	return undefined;
}

function assertEvidenceUnionFits(evidenceIds: readonly string[]): void {
	if (evidenceIds.length > 32) {
		throw new RangeError("Search candidate evidence union exceeds the store limit of 32 identifiers");
	}
}

function evidenceUnion(candidates: readonly EvolutionCandidate[]): string[] {
	const values = new Set<string>();
	for (const candidate of candidates) for (const evidenceId of candidate.evidenceIds) values.add(evidenceId);
	return [...values];
}

function assertComposedCandidate(
	value: EvolutionCandidateInput,
	expected: {
		scope: EvolutionScope;
		dimension: EvolutionCandidate["dimension"];
		baseRevision: string | null;
		evidenceIds: readonly string[];
	},
): void {
	if (!value || typeof value !== "object") throw new TypeError("compose must return a complete candidate input");
	if (value.dimension !== expected.dimension) throw new Error("Composed candidate changed proposal dimension");
	if (evolutionScopeKey(value.scope) !== evolutionScopeKey(expected.scope)) {
		throw new Error("Composed candidate changed scope");
	}
	if (value.baseRevision !== expected.baseRevision) throw new Error("Composed candidate changed base revision");
	if (!Array.isArray(value.evidenceIds) || !sameStringArray(value.evidenceIds, expected.evidenceIds)) {
		throw new Error("Composed candidate evidenceIds must exactly match the union from probe winners");
	}
}

function assertRefinedCandidate(
	value: EvolutionCandidateInput,
	expected: {
		scope: EvolutionScope;
		dimension: EvolutionCandidate["dimension"];
		baseRevision: string | null;
		evidenceIds: readonly string[];
	},
): void {
	if (!value || typeof value !== "object")
		throw new TypeError("refine must return a complete candidate input or null");
	if (value.dimension !== expected.dimension) throw new Error("Refined candidate changed proposal dimension");
	if (evolutionScopeKey(value.scope) !== evolutionScopeKey(expected.scope)) {
		throw new Error("Refined candidate changed scope");
	}
	if (value.baseRevision !== expected.baseRevision) throw new Error("Refined candidate changed base revision");
	if (!Array.isArray(value.evidenceIds) || !sameStringArray(value.evidenceIds, expected.evidenceIds)) {
		throw new Error("Refined candidate evidenceIds must exactly match the original candidate union");
	}
}

function rankEligibleProbes(probes: readonly EvolutionSearchProbeResult[]): EvolutionSearchProbeResult[] {
	return probes
		.filter(({ receipt, meanGain }) => receipt.eligible && meanGain !== null && meanGain > 0)
		.sort((left, right) => right.meanGain! - left.meanGain! || left.candidate.id.localeCompare(right.candidate.id));
}

function measuredMeanGain(receipt: EvolutionEvaluation): number | null {
	if (receipt.cases.length === 0) return null;
	let total = 0;
	for (const testCase of receipt.cases) {
		const baseline = testCase.baseline.quality;
		const candidate = testCase.candidate.quality;
		if (baseline === null || candidate === null || !Number.isFinite(baseline) || !Number.isFinite(candidate)) {
			return null;
		}
		total += candidate - baseline;
	}
	return total / receipt.cases.length;
}

function normalizeCandidateBudget(value: unknown): number {
	if (value === undefined) return 4;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 8) {
		throw new RangeError("maxCandidates must be a safe integer from 1 through 8");
	}
	return value;
}

function normalizeMinimumProbeGain(value: unknown): number {
	if (value === undefined) return 0;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
		throw new RangeError("minimumProbeGain must be a finite number from 0 through 1");
	}
	return value;
}

function normalizeTrialBudget(value: unknown): number {
	if (value === undefined) return 64;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 256) {
		throw new RangeError("maxTrials must be a safe integer from 1 through 256");
	}
	return value;
}

function requiredTrialCount(
	candidateProbeCount: number,
	probeCaseCount: number,
	qualificationCaseCount: number,
): number {
	const total = 2 * candidateProbeCount * probeCaseCount + 2 * qualificationCaseCount;
	if (!Number.isSafeInteger(total)) throw new RangeError("Search trial count exceeds the safe integer range");
	return total;
}

function normalizeContext(value: EvolutionContext): EvolutionContext {
	if (!value || typeof value !== "object") throw new TypeError("context must be an object");
	return {
		project: nonempty(value.project, "context.project"),
		...(value.domain === undefined ? {} : { domain: nonempty(value.domain, "context.domain") }),
		...(value.workflowId === undefined ? {} : { workflowId: nonempty(value.workflowId, "context.workflowId") }),
		...(value.runId === undefined ? {} : { runId: nonempty(value.runId, "context.runId") }),
	};
}

function compareScopes(left: EvolutionScope, right: EvolutionScope): number {
	const order = { global: 0, domain: 1, workflow: 2, run: 3 };
	return order[left.kind] - order[right.kind] || evolutionScopeKey(left).localeCompare(evolutionScopeKey(right));
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((value, index) => value === right[index]);
}

function revisionLabel(revision: string | null): string {
	return revision === null ? "<none>" : revision;
}

function nonempty(value: unknown, label: string): string {
	if (typeof value !== "string" || value.trim().length === 0)
		throw new TypeError(`${label} must be a nonempty string`);
	return value.trim();
}

function captureFrozenJson<T>(value: T, label: string): T {
	return freezeSearchValue(captureEvolutionJsonValue(value, label)) as unknown as T;
}

function freezeSearchValue<T>(value: T, visited = new Set<object>()): T {
	if (typeof value !== "object" || value === null || visited.has(value)) return value;
	visited.add(value);
	for (const child of Object.values(value as Record<string, unknown>)) freezeSearchValue(child, visited);
	return Object.freeze(value);
}
