import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { type EvolutionLibraryDraft, type EvolutionLibraryEntry, reflectImprovement } from "./library.ts";
import type {
	EvolutionCandidate,
	EvolutionCandidateInput,
	EvolutionContext,
	EvolutionEvaluation,
	EvolutionEvaluationCase,
	EvolutionEvaluationInput,
	EvolutionEvaluationSummary,
	EvolutionObservation,
	EvolutionObservationInput,
	EvolutionProposalApplicability,
	EvolutionScope,
	EvolutionSignal,
	EvolutionSignalInput,
	EvolutionSignalResolution,
	EvolutionSignalResolutionInput,
	EvolutionSnapshot,
	EvolutionTrialResult,
} from "./types.ts";

type SqlRow = Record<string, SQLOutputValue>;
type StoredEvaluation = {
	input: EvolutionEvaluationInput;
	checkedGuidanceRevisions: Array<{ scope: EvolutionScope; revision: string | null }>;
	eligible: boolean;
	reasons: string[];
};

/** A stable SHA-256 digest for JSON-like values, with object keys in sorted order. */
export function hashEvolutionValue(value: unknown): string {
	return createHash("sha256").update(canonicalValue(value, new Set<object>())).digest("hex");
}

/** A stable key for the independent scope revision table. */
export function evolutionScopeKey(scope: EvolutionScope): string {
	return hashEvolutionValue(normalizeScope(scope));
}

function canonicalValue(value: unknown, ancestors: Set<object>): string {
	if (value === null) return "null";
	switch (typeof value) {
		case "string":
			return JSON.stringify(value);
		case "boolean":
			return value ? "true" : "false";
		case "number":
			if (Number.isNaN(value)) return "#NaN";
			if (value === Number.POSITIVE_INFINITY) return "#Infinity";
			if (value === Number.NEGATIVE_INFINITY) return "#-Infinity";
			return JSON.stringify(value);
		case "object": {
			if (ancestors.has(value)) throw new TypeError("Evolution values must not contain cycles");
			ancestors.add(value);
			try {
				if (Array.isArray(value)) {
					const arrayValue = value as unknown[];
					const items: string[] = [];
					if (
						Object.keys(arrayValue).length !== arrayValue.length ||
						Object.getOwnPropertyNames(arrayValue).length !== arrayValue.length + 1
					) {
						throw new TypeError("Evolution arrays must not contain named properties");
					}
					for (let index = 0; index < arrayValue.length; index += 1) {
						if (!Object.hasOwn(arrayValue, index)) throw new TypeError("Evolution arrays must not contain holes");
						items.push(canonicalValue(arrayValue[index], ancestors));
					}
					if (Object.getOwnPropertySymbols(arrayValue).length > 0) {
						throw new TypeError("Evolution arrays must not contain symbol properties");
					}
					return `[${items.join(",")}]`;
				}
				if (!isPlainRecord(value)) throw new TypeError("Evolution values must use plain objects");
				if (Object.getOwnPropertySymbols(value).length > 0) {
					throw new TypeError("Evolution objects must not contain symbol properties");
				}
				if (Object.getOwnPropertyNames(value).length !== Object.keys(value).length) {
					throw new TypeError("Evolution objects must not contain non-enumerable properties");
				}
				const keys = Object.keys(value).sort();
				return `{${keys
					.map((key) => {
						const descriptor = Object.getOwnPropertyDescriptor(value, key);
						if (!descriptor || !("value" in descriptor))
							throw new TypeError("Evolution objects must not contain accessors");
						return `${JSON.stringify(key)}:${canonicalValue(descriptor.value, ancestors)}`;
					})
					.join(",")}}`;
			} finally {
				ancestors.delete(value);
			}
		}
		default:
			throw new TypeError(`Unsupported evolution value type: ${typeof value}`);
	}
}

function isPlainRecord(value: object): value is Record<string, unknown> {
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function record(value: unknown, label: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value) || !isPlainRecord(value)) {
		throw new TypeError(`${label} must be a plain object`);
	}
	return value;
}

function unknownArray(value: unknown, label: string): unknown[] {
	if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
	return value as unknown[];
}

function rejectUnknownFields(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
	const allowedFields = new Set(allowed);
	for (const key of Object.keys(value)) {
		if (!allowedFields.has(key)) throw new TypeError(`${label}.${key} is not supported`);
	}
}

function meaningfulString(value: unknown, label: string, maxLength?: number): string {
	if (typeof value !== "string" || value.trim().length === 0)
		throw new TypeError(`${label} must be a nonempty string`);
	if (maxLength !== undefined && value.length > maxLength)
		throw new RangeError(`${label} must be at most ${maxLength} characters`);
	return value;
}

function nullableRevision(value: unknown, label: string): string | null {
	if (value === null) return null;
	return meaningfulString(value, label);
}

function normalizeScope(value: unknown): EvolutionScope {
	const input = record(value, "scope");
	switch (input.kind) {
		case "global":
			return { kind: "global" };
		case "domain":
		case "workflow":
		case "run":
			return { kind: input.kind, id: meaningfulString(input.id, `scope.${input.kind}.id`) };
		default:
			throw new TypeError("scope.kind must be global, domain, workflow, or run");
	}
}

function normalizeContext(value: unknown): EvolutionContext {
	const input = record(value, "context");
	const context: EvolutionContext = { project: meaningfulString(input.project, "context.project") };
	if (input.domain !== undefined) context.domain = meaningfulString(input.domain, "context.domain");
	if (input.workflowId !== undefined) context.workflowId = meaningfulString(input.workflowId, "context.workflowId");
	if (input.runId !== undefined) context.runId = meaningfulString(input.runId, "context.runId");
	return context;
}

function normalizeObservationInput(value: unknown): EvolutionObservationInput {
	const input = record(value, "observation");
	const rawSource = record(input.source, "observation.source");
	if (rawSource.kind !== "session" && rawSource.kind !== "workflow" && rawSource.kind !== "feedback") {
		throw new TypeError("observation.source.kind is invalid");
	}
	const source: EvolutionObservationInput["source"] = {
		kind: rawSource.kind,
		id: meaningfulString(rawSource.id, "observation.source.id"),
	};
	if (rawSource.locator !== undefined)
		source.locator = meaningfulString(rawSource.locator, "observation.source.locator");
	const outcome = input.outcome;
	if (outcome !== "completed" && outcome !== "failed" && outcome !== "cancelled" && outcome !== "feedback") {
		throw new TypeError("observation.outcome is invalid");
	}
	return {
		source,
		context: normalizeContext(input.context),
		inputHash: meaningfulString(input.inputHash, "observation.inputHash"),
		configurationHash: meaningfulString(input.configurationHash, "observation.configurationHash"),
		outcome,
		summary: meaningfulString(input.summary, "observation.summary", 1000),
	};
}

function normalizeCandidateStringList(value: unknown, label: string): string[] {
	const values = unknownArray(value, label);
	if (values.length < 1 || values.length > 8) {
		throw new RangeError(`${label} must contain between 1 and 8 entries`);
	}
	const normalized = values.map((entry, index) => meaningfulString(entry, `${label}[${index}]`, 400));
	if (new Set(normalized).size !== normalized.length) {
		throw new TypeError(`${label} must not contain duplicates`);
	}
	return normalized;
}

function normalizeProposalApplicability(value: unknown): EvolutionProposalApplicability {
	const input = record(value, "candidate.applicability");
	rejectUnknownFields(
		input,
		["audience", "preservationConstraints", "nonGoals", "avoidGeneralizations", "sourceCorrectionReferences"],
		"candidate.applicability",
	);
	const applicability: EvolutionProposalApplicability = {};
	if (input.audience !== undefined) {
		if (input.audience !== "internal" && input.audience !== "learner-facing" && input.audience !== "both") {
			throw new TypeError("candidate.applicability.audience must be internal, learner-facing, or both");
		}
		applicability.audience = input.audience;
	}
	if (input.preservationConstraints !== undefined) {
		applicability.preservationConstraints = normalizeCandidateStringList(
			input.preservationConstraints,
			"candidate.applicability.preservationConstraints",
		);
	}
	if (input.nonGoals !== undefined) {
		applicability.nonGoals = normalizeCandidateStringList(input.nonGoals, "candidate.applicability.nonGoals");
	}
	if (input.avoidGeneralizations !== undefined) {
		applicability.avoidGeneralizations = normalizeCandidateStringList(
			input.avoidGeneralizations,
			"candidate.applicability.avoidGeneralizations",
		);
	}
	if (input.sourceCorrectionReferences !== undefined) {
		const references = unknownArray(
			input.sourceCorrectionReferences,
			"candidate.applicability.sourceCorrectionReferences",
		);
		if (references.length < 1 || references.length > 4) {
			throw new RangeError(
				"candidate.applicability.sourceCorrectionReferences must contain between 1 and 4 entries",
			);
		}
		applicability.sourceCorrectionReferences = references.map((value, index) => {
			const reference = record(value, `candidate.applicability.sourceCorrectionReferences[${index}]`);
			rejectUnknownFields(
				reference,
				["signalId", "before", "after"],
				`candidate.applicability.sourceCorrectionReferences[${index}]`,
			);
			const before = meaningfulString(
				reference.before,
				`candidate.applicability.sourceCorrectionReferences[${index}].before`,
				1000,
			);
			const after = meaningfulString(
				reference.after,
				`candidate.applicability.sourceCorrectionReferences[${index}].after`,
				1000,
			);
			if (before === after) {
				throw new TypeError(
					`candidate.applicability.sourceCorrectionReferences[${index}] must change the source text`,
				);
			}
			return {
				signalId: meaningfulString(
					reference.signalId,
					`candidate.applicability.sourceCorrectionReferences[${index}].signalId`,
					200,
				),
				before,
				after,
			};
		});
	}
	if (Object.keys(applicability).length === 0) {
		throw new TypeError("candidate.applicability must contain at least one field");
	}
	return applicability;
}

function normalizeCandidateInput(value: unknown): EvolutionCandidateInput {
	const input = record(value, "candidate");
	if (input.dimension !== "INV" && input.dimension !== "DOM")
		throw new TypeError("candidate.dimension must be INV or DOM");
	const evidenceValues = unknownArray(input.evidenceIds, "candidate.evidenceIds");
	if (evidenceValues.length < 1 || evidenceValues.length > 32) {
		throw new RangeError("candidate.evidenceIds must contain between 1 and 32 identifiers");
	}
	const evidenceIds = evidenceValues.map((id, index) => meaningfulString(id, `candidate.evidenceIds[${index}]`));
	if (new Set(evidenceIds).size !== evidenceIds.length)
		throw new TypeError("candidate.evidenceIds must not contain duplicates");
	return {
		dimension: input.dimension,
		scope: normalizeScope(input.scope),
		baseRevision: nullableRevision(input.baseRevision, "candidate.baseRevision"),
		cue: meaningfulString(input.cue, "candidate.cue", 500),
		instruction: meaningfulString(input.instruction, "candidate.instruction", 6000),
		evidenceIds,
		...(input.applicability === undefined
			? {}
			: { applicability: normalizeProposalApplicability(input.applicability) }),
	};
}

function normalizeTrialResult(value: unknown, label: string): EvolutionTrialResult {
	const input = record(value, label);
	const quality = input.quality;
	if (typeof input.valid !== "boolean") throw new TypeError(`${label}.valid must be a boolean`);
	if (quality !== null && typeof quality !== "number") {
		throw new TypeError(`${label}.quality must be a number or null`);
	}
	if (typeof quality === "number" && Number.isFinite(quality) && (quality < 0 || quality > 1)) {
		throw new RangeError(`${label}.quality must be between 0 and 1`);
	}
	const result: EvolutionTrialResult = {
		runId: meaningfulString(input.runId, `${label}.runId`),
		valid: input.valid,
		quality,
	};
	if (input.error !== undefined) {
		if (typeof input.error !== "string") throw new TypeError(`${label}.error must be a string when present`);
		result.error = input.error;
	}
	return result;
}

function normalizeEvaluationCase(value: unknown, label: string): EvolutionEvaluationCase {
	const input = record(value, label);
	if (typeof input.repetition !== "number" || !Number.isSafeInteger(input.repetition) || input.repetition < 0) {
		throw new TypeError(`${label}.repetition must be a nonnegative safe integer`);
	}
	return {
		caseId: meaningfulString(input.caseId, `${label}.caseId`),
		domain: meaningfulString(input.domain, `${label}.domain`),
		inputHash: meaningfulString(input.inputHash, `${label}.inputHash`),
		repetition: input.repetition,
		baseline: normalizeTrialResult(input.baseline, `${label}.baseline`),
		candidate: normalizeTrialResult(input.candidate, `${label}.candidate`),
	};
}

function normalizeEvaluationInput(value: unknown): EvolutionEvaluationInput {
	const input = record(value, "evaluation");
	if (input.purpose !== undefined && input.purpose !== "probe" && input.purpose !== "qualification") {
		throw new TypeError("evaluation.purpose must be probe or qualification when present");
	}
	const expectedValues = unknownArray(input.expectedCases, "evaluation.expectedCases");
	const caseValues = unknownArray(input.cases, "evaluation.cases");
	const guidanceValues = unknownArray(input.guidanceRevisions, "evaluation.guidanceRevisions");
	const guidanceRevisions = guidanceValues.map((value, index) => {
		const binding = record(value, `evaluation.guidanceRevisions[${index}]`);
		return {
			scope: normalizeScope(binding.scope),
			revision: nullableRevision(binding.revision, `evaluation.guidanceRevisions[${index}].revision`),
		};
	});
	const guidanceKeys = guidanceRevisions.map(({ scope }) => evolutionScopeKey(scope));
	if (new Set(guidanceKeys).size !== guidanceKeys.length) {
		throw new TypeError("evaluation.guidanceRevisions must not contain duplicate scopes");
	}
	guidanceRevisions.sort((left, right) => {
		const leftKey = evolutionScopeKey(left.scope);
		const rightKey = evolutionScopeKey(right.scope);
		return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
	});
	const expectedCases = expectedValues.map((value, index) => {
		const expected = record(value, `evaluation.expectedCases[${index}]`);
		if (
			typeof expected.repetition !== "number" ||
			!Number.isSafeInteger(expected.repetition) ||
			expected.repetition < 0
		) {
			throw new TypeError(`evaluation.expectedCases[${index}].repetition must be a nonnegative safe integer`);
		}
		return {
			caseId: meaningfulString(expected.caseId, `evaluation.expectedCases[${index}].caseId`),
			domain: meaningfulString(expected.domain, `evaluation.expectedCases[${index}].domain`),
			inputHash: meaningfulString(expected.inputHash, `evaluation.expectedCases[${index}].inputHash`),
			repetition: expected.repetition,
		};
	});
	return {
		candidateId: meaningfulString(input.candidateId, "evaluation.candidateId"),
		baseRevision: nullableRevision(input.baseRevision, "evaluation.baseRevision"),
		...(input.purpose === undefined ? {} : { purpose: input.purpose }),
		configurationHash: meaningfulString(input.configurationHash, "evaluation.configurationHash"),
		evaluatorHash: meaningfulString(input.evaluatorHash, "evaluation.evaluatorHash"),
		guidanceRevisions,
		expectedCases,
		cases: caseValues.map((value, index) => normalizeEvaluationCase(value, `evaluation.cases[${index}]`)),
	};
}

function normalizeReflectionSignalInput(value: unknown): EvolutionSignalInput {
	const input = record(value, "reflection signal");
	const kind = input.kind;
	if (
		kind !== "execution_failure" &&
		kind !== "tool_error" &&
		kind !== "human_correction" &&
		kind !== "verified_repair" &&
		kind !== "quality_review" &&
		kind !== "agent_hypothesis"
	) {
		throw new TypeError("reflection signal kind is invalid");
	}
	const observationValues = unknownArray(input.observationIds, "reflection signal observationIds");
	if (observationValues.length < 1 || observationValues.length > 32) {
		throw new RangeError("reflection signal observationIds must contain between 1 and 32 identifiers");
	}
	const observationIds = observationValues.map((id, index) =>
		meaningfulString(id, `reflection signal observationIds[${index}]`),
	);
	if (new Set(observationIds).size !== observationIds.length) {
		throw new TypeError("reflection signal observationIds must not contain duplicates");
	}
	return {
		kind,
		observationIds,
		note: meaningfulString(input.note, "reflection signal note", 1000),
	};
}

function normalizeReflectionSignalResolution(value: unknown): EvolutionSignalResolutionInput {
	const input = record(value, "reflection signal resolution");
	const candidateValues = unknownArray(input.candidateIds, "reflection signal resolution candidateIds");
	if (candidateValues.length > 32) {
		throw new RangeError("reflection signal resolution candidateIds must contain at most 32 identifiers");
	}
	const candidateIds = candidateValues.map((id, index) =>
		meaningfulString(id, `reflection signal resolution candidateIds[${index}]`),
	);
	if (new Set(candidateIds).size !== candidateIds.length) {
		throw new TypeError("reflection signal resolution candidateIds must not contain duplicates");
	}
	return {
		candidateIds,
		reason: meaningfulString(input.reason, "reflection signal resolution reason", 1000),
	};
}

function reflectionSignalIdentity(input: EvolutionSignalInput, context: EvolutionContext): string {
	return hashEvolutionValue({ ...input, context });
}

function normalizeIdentifier(value: unknown, label: string): string {
	return meaningfulString(value, label);
}

function normalizeLimit(value: unknown, defaultValue: number): number {
	if (value === undefined) return defaultValue;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		throw new TypeError("limit must be a nonnegative safe integer");
	}
	return Math.min(value, 50);
}

function asString(row: SqlRow, key: string): string {
	const value = row[key];
	if (typeof value !== "string") throw new Error(`Corrupt evolution store row: ${key} is not text`);
	return value;
}

function asNullableString(row: SqlRow, key: string): string | null {
	const value = row[key];
	if (value === null) return null;
	if (typeof value !== "string") throw new Error(`Corrupt evolution store row: ${key} is not nullable text`);
	return value;
}

function assertDigest(value: string, label: string): string {
	if (!/^[a-f0-9]{64}$/.test(value)) throw new Error(`Corrupt evolution store row: ${label} is not a SHA-256 digest`);
	return value;
}

function parseJsonColumn(row: SqlRow, key: string): unknown {
	const raw = asString(row, key);
	try {
		return JSON.parse(raw) as unknown;
	} catch (error) {
		throw new Error(`Corrupt evolution store row: ${key} is invalid JSON`, { cause: error });
	}
}

function assertCanonicalPayload(parsed: unknown, normalized: unknown, label: string): void {
	const storedNormalized = JSON.parse(storedJson(normalized)) as unknown;
	if (canonicalValue(parsed, new Set<object>()) !== canonicalValue(storedNormalized, new Set<object>())) {
		throw new Error(`Corrupt evolution store row: ${label} payload does not match its normalized form`);
	}
}

function freezeDeep<T>(value: T): T {
	if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
		for (const child of Object.values(value)) freezeDeep(child);
		Object.freeze(value);
	}
	return value;
}

function observationId(input: EvolutionObservationInput): string {
	return hashEvolutionValue(input);
}

function candidateId(input: EvolutionCandidateInput): string {
	return hashEvolutionValue(input);
}

function caseKey(value: { caseId: string; domain: string; inputHash: string; repetition: number }): string {
	return hashEvolutionValue([value.caseId, value.domain, value.inputHash, value.repetition]);
}

function caseIdentityWithoutInput(value: { caseId: string; domain: string; repetition: number }): string {
	return hashEvolutionValue([value.caseId, value.domain, value.repetition]);
}

function evaluationIdentity(
	input: EvolutionEvaluationInput,
	checkedGuidanceRevisions: Array<{ scope: EvolutionScope; revision: string | null }>,
	eligible: boolean,
	reasons: string[],
): string {
	return hashEvolutionValue({ input, checkedGuidanceRevisions, eligible, reasons });
}

function evaluationReasons(
	input: EvolutionEvaluationInput,
	candidate: EvolutionCandidate,
	checkedGuidanceRevisions: Array<{ scope: EvolutionScope; revision: string | null }>,
): string[] {
	const reasons: string[] = [];
	const scope = candidate.scope;
	const inputBindings = new Map(input.guidanceRevisions.map((binding) => [evolutionScopeKey(binding.scope), binding]));
	const checkedBindings = new Map(
		checkedGuidanceRevisions.map((binding) => [evolutionScopeKey(binding.scope), binding]),
	);
	const add = (reason: string) => {
		if (!reasons.includes(reason)) reasons.push(reason);
	};
	if (input.candidateId !== candidate.id) add("Evaluation candidate ID does not match the stored candidate.");
	if (input.baseRevision !== candidate.baseRevision)
		add("Evaluation base revision does not match the candidate base revision.");
	const requiredScopes: EvolutionScope[] = [{ kind: "global" }];
	for (const id of new Set(input.expectedCases.map((expected) => expected.domain))) {
		requiredScopes.push({ kind: "domain", id });
	}
	requiredScopes.push(scope);
	for (const requiredScope of requiredScopes) {
		if (!inputBindings.has(evolutionScopeKey(requiredScope))) {
			add(`Evaluation guidance bindings omit required scope ${evolutionScopeKey(requiredScope)}.`);
		}
	}
	for (const binding of input.guidanceRevisions) {
		const checked = checkedBindings.get(evolutionScopeKey(binding.scope));
		if (!checked || checked.revision !== binding.revision) {
			if (evolutionScopeKey(binding.scope) === evolutionScopeKey(scope)) {
				add("Candidate base revision is no longer current for its scope.");
			} else {
				add(`Guidance revision is no longer current for scope ${evolutionScopeKey(binding.scope)}.`);
			}
		}
	}
	const candidateBinding = inputBindings.get(evolutionScopeKey(scope));
	if (candidateBinding?.revision !== candidate.baseRevision) {
		add("Candidate scope guidance revision does not match the candidate base revision.");
	}
	const checkedCandidateBinding = checkedBindings.get(evolutionScopeKey(scope));
	if (checkedCandidateBinding?.revision !== candidate.baseRevision) {
		add("Candidate base revision is no longer current for its scope.");
	}
	if (input.expectedCases.length === 0) add("The expected case set is empty.");

	const expectedCounts = new Map<string, number>();
	for (const expected of input.expectedCases) {
		const key = caseKey(expected);
		expectedCounts.set(key, (expectedCounts.get(key) ?? 0) + 1);
	}
	if ([...expectedCounts.values()].some((count) => count > 1)) add("The expected case set contains duplicate cases.");

	const actualCounts = new Map<string, number>();
	for (const actual of input.cases) {
		const key = caseKey(actual);
		actualCounts.set(key, (actualCounts.get(key) ?? 0) + 1);
	}
	if ([...actualCounts.values()].some((count) => count > 1)) add("The evaluation contains duplicate cases.");

	const expectedSet = new Set(expectedCounts.keys());
	const actualSet = new Set(actualCounts.keys());
	if ([...expectedSet].some((key) => !actualSet.has(key))) add("The evaluation is missing expected cases.");
	if ([...actualSet].some((key) => !expectedSet.has(key))) add("The evaluation contains unexpected cases.");
	const expectedWithoutInput = new Map<string, Set<string>>();
	for (const expected of input.expectedCases) {
		const key = caseIdentityWithoutInput(expected);
		const hashes = expectedWithoutInput.get(key) ?? new Set<string>();
		hashes.add(expected.inputHash);
		expectedWithoutInput.set(key, hashes);
	}
	if (
		input.cases.some((actual) => {
			const expectedHashes = expectedWithoutInput.get(caseIdentityWithoutInput(actual));
			return expectedHashes !== undefined && !expectedHashes.has(actual.inputHash);
		})
	) {
		add("An evaluated input hash differs from its expected input.");
	}

	if (scope.kind === "global") {
		const namedDomains = new Set(input.expectedCases.map((expected) => expected.domain));
		if (namedDomains.size < 2) add("A global candidate requires expected cases from at least two named domains.");
	}
	if (scope.kind === "domain") {
		const domainId = scope.id;
		if (
			input.expectedCases.some((expected) => expected.domain !== domainId) ||
			input.cases.some((actual) => actual.domain !== domainId)
		) {
			add("A domain candidate may only be evaluated on cases in its exact domain.");
		}
	}

	const runIds = new Set<string>();
	let duplicateRunId = false;
	for (const testCase of input.cases) {
		for (const trial of [testCase.baseline, testCase.candidate]) {
			if (runIds.has(trial.runId)) duplicateRunId = true;
			runIds.add(trial.runId);
			if (trial.error !== undefined) add(`Trial ${trial.runId} reported an error.`);
			if (trial.quality === null || !Number.isFinite(trial.quality)) {
				add("Every baseline and candidate trial must have a finite quality score.");
			}
		}
	}
	if (duplicateRunId) add("Every baseline and candidate execution must use a distinct run ID.");

	let improved = false;
	for (const testCase of input.cases) {
		if (!expectedSet.has(caseKey(testCase)) || actualCounts.get(caseKey(testCase)) !== 1) continue;
		if (!testCase.candidate.valid) add(`Candidate trial ${testCase.candidate.runId} was invalid.`);
		if (testCase.baseline.valid && !testCase.candidate.valid) add("Candidate validity regressed from the baseline.");
		if (!testCase.baseline.valid && testCase.candidate.valid) improved = true;
		if (
			testCase.baseline.quality !== null &&
			testCase.candidate.quality !== null &&
			Number.isFinite(testCase.baseline.quality) &&
			Number.isFinite(testCase.candidate.quality)
		) {
			if (testCase.candidate.quality < testCase.baseline.quality)
				add("Candidate quality regressed on at least one case.");
			if (testCase.candidate.quality > testCase.baseline.quality) improved = true;
		}
	}
	if (!improved) add("The candidate showed no validity or quality improvement.");
	return reasons;
}

function storedJson(value: unknown): string {
	return JSON.stringify(value, (_key: string, nested: unknown) => {
		if (typeof nested === "number" && !Number.isFinite(nested)) {
			return { $evolutionNonFinite: Number.isNaN(nested) ? "NaN" : nested > 0 ? "Infinity" : "-Infinity" };
		}
		return nested;
	});
}

function reviveStoredEvaluationInput(value: unknown): unknown {
	const input = record(value, "stored evaluation input");
	const caseValues = unknownArray(input.cases, "stored evaluation input.cases");
	const reviveTrial = (value: unknown): unknown => {
		const trial = record(value, "stored evaluation trial");
		const quality = trial.quality;
		if (typeof quality !== "object" || quality === null || Array.isArray(quality)) return value;
		const marker = (quality as Record<string, unknown>).$evolutionNonFinite;
		if (marker === "NaN") return { ...trial, quality: Number.NaN };
		if (marker === "Infinity") return { ...trial, quality: Number.POSITIVE_INFINITY };
		if (marker === "-Infinity") return { ...trial, quality: Number.NEGATIVE_INFINITY };
		throw new Error("Corrupt evolution store row: invalid non-finite quality marker");
	};
	const cases = caseValues.map((value) => {
		const testCase = record(value, "stored evaluation case");
		return {
			...testCase,
			baseline: reviveTrial(testCase.baseline),
			candidate: reviveTrial(testCase.candidate),
		};
	});
	return { ...input, cases };
}

function scopeColumns(scope: EvolutionScope): { key: string; kind: string; id: string | null } {
	return {
		key: evolutionScopeKey(scope),
		kind: scope.kind,
		id: scope.kind === "global" ? null : scope.id,
	};
}

function assertScopeMatchesObservation(scope: EvolutionScope, observation: EvolutionObservationInput): void {
	if (scope.kind === "domain" && observation.context.domain !== scope.id) {
		throw new Error(`Evidence ${observation.source.id} is outside domain scope ${scope.id}`);
	}
	if (scope.kind === "workflow" && observation.context.workflowId !== scope.id) {
		throw new Error(`Evidence ${observation.source.id} is outside workflow scope ${scope.id}`);
	}
	if (scope.kind === "run" && observation.context.runId !== scope.id) {
		throw new Error(`Evidence ${observation.source.id} is outside run scope ${scope.id}`);
	}
}

export class EvolutionStore {
	private readonly db: DatabaseSync;
	private readonly readOnly: boolean;
	private closed = false;

	constructor(path: string, options: { readOnly?: boolean } = {}) {
		const databasePath = meaningfulString(path, "database path");
		this.readOnly = options.readOnly ?? false;
		if (!this.readOnly) mkdirSync(dirname(databasePath), { recursive: true });
		this.db = new DatabaseSync(databasePath, { readOnly: this.readOnly });
		if (this.readOnly) return;
		this.db.exec("PRAGMA journal_mode = WAL");
		this.db.exec("PRAGMA foreign_keys = ON");
		this.db.exec("PRAGMA busy_timeout = 5000");
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS observations (
				id TEXT PRIMARY KEY NOT NULL,
				source_kind TEXT NOT NULL,
				source_id TEXT NOT NULL,
				project TEXT NOT NULL,
				domain TEXT,
				workflow_id TEXT,
				run_id TEXT,
				created_at TEXT NOT NULL,
				payload_json TEXT NOT NULL,
				UNIQUE(source_kind, source_id)
			);
			CREATE INDEX IF NOT EXISTS observations_project_created ON observations(project, created_at DESC, id DESC);
			CREATE INDEX IF NOT EXISTS observations_project_domain_created ON observations(project, domain, created_at DESC, id DESC);
			CREATE INDEX IF NOT EXISTS observations_project_workflow_created ON observations(project, workflow_id, created_at DESC, id DESC);
			CREATE INDEX IF NOT EXISTS observations_project_run_created ON observations(project, run_id, created_at DESC, id DESC);
			CREATE TABLE IF NOT EXISTS reflection_signals (
				id TEXT PRIMARY KEY NOT NULL,
				kind TEXT NOT NULL,
				project TEXT NOT NULL,
				domain TEXT,
				workflow_id TEXT,
				run_id TEXT,
				created_at TEXT NOT NULL,
				payload_json TEXT NOT NULL,
				resolution_json TEXT
			);
			CREATE INDEX IF NOT EXISTS reflection_signals_pending_context_created
				ON reflection_signals(project, domain, workflow_id, run_id, created_at DESC, id DESC)
				WHERE resolution_json IS NULL;
			CREATE INDEX IF NOT EXISTS reflection_signals_pending_project_created
				ON reflection_signals(project, created_at DESC, id DESC)
				WHERE resolution_json IS NULL;
			CREATE INDEX IF NOT EXISTS reflection_signals_pending_project_domain_created
				ON reflection_signals(project, domain, created_at DESC, id DESC)
				WHERE resolution_json IS NULL;
			CREATE INDEX IF NOT EXISTS reflection_signals_pending_project_workflow_created
				ON reflection_signals(project, workflow_id, created_at DESC, id DESC)
				WHERE resolution_json IS NULL;
			CREATE INDEX IF NOT EXISTS reflection_signals_pending_project_run_created
				ON reflection_signals(project, run_id, created_at DESC, id DESC)
				WHERE resolution_json IS NULL;
			CREATE TABLE IF NOT EXISTS reflection_signal_observations (
				signal_id TEXT NOT NULL REFERENCES reflection_signals(id),
				position INTEGER NOT NULL,
				observation_id TEXT NOT NULL REFERENCES observations(id),
				PRIMARY KEY(signal_id, position),
				UNIQUE(signal_id, observation_id)
			);
			CREATE INDEX IF NOT EXISTS reflection_signal_observations_observation
				ON reflection_signal_observations(observation_id, signal_id);
			CREATE TABLE IF NOT EXISTS candidates (
				id TEXT PRIMARY KEY NOT NULL,
				scope_key TEXT NOT NULL,
				scope_kind TEXT NOT NULL,
				scope_id TEXT,
				created_at TEXT NOT NULL,
				payload_json TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS candidates_scope_created ON candidates(scope_kind, scope_id, created_at DESC, id DESC);
			CREATE TABLE IF NOT EXISTS candidate_evidence (
				candidate_id TEXT NOT NULL REFERENCES candidates(id),
				position INTEGER NOT NULL,
				observation_id TEXT NOT NULL REFERENCES observations(id),
				PRIMARY KEY(candidate_id, position),
				UNIQUE(candidate_id, observation_id)
			);
			CREATE INDEX IF NOT EXISTS candidate_evidence_observation ON candidate_evidence(observation_id, candidate_id);
			CREATE TABLE IF NOT EXISTS evaluations (
				id TEXT PRIMARY KEY NOT NULL,
				candidate_id TEXT NOT NULL REFERENCES candidates(id),
				created_at TEXT NOT NULL,
				payload_json TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS evaluations_candidate_created ON evaluations(candidate_id, created_at DESC, id DESC);
			CREATE TABLE IF NOT EXISTS current_scope (
				scope_key TEXT PRIMARY KEY NOT NULL,
				scope_kind TEXT NOT NULL,
				scope_id TEXT,
				revision TEXT NOT NULL,
				candidate_id TEXT REFERENCES candidates(id),
				changed_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS improvement_library (
				id TEXT PRIMARY KEY NOT NULL,
				signal_id TEXT NOT NULL UNIQUE REFERENCES reflection_signals(id),
				project TEXT NOT NULL,
				domain TEXT,
				workflow_id TEXT,
				run_id TEXT,
				created_at TEXT NOT NULL,
				payload_json TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS improvement_library_project_created
				ON improvement_library(project, domain, created_at DESC, id DESC);
		`);
	}

	close(): void {
		if (this.closed) return;
		this.db.close();
		this.closed = true;
	}

	observe(value: EvolutionObservationInput): EvolutionObservation {
		this.assertOpen();
		const input = normalizeObservationInput(value);
		const id = observationId(input);
		return this.transaction(() => {
			const existing = this.db
				.prepare(
					"SELECT id, created_at, payload_json, source_kind, source_id, project, domain, workflow_id, run_id FROM observations WHERE source_kind = ? AND source_id = ?",
				)
				.get(input.source.kind, input.source.id) as SqlRow | undefined;
			if (existing) {
				const observation = this.readObservation(existing);
				if (
					canonicalValue(observationInput(observation), new Set<object>()) !==
					canonicalValue(input, new Set<object>())
				) {
					throw new Error(
						`Observation source ${input.source.kind}:${input.source.id} already exists with different content`,
					);
				}
				return observation;
			}
			const createdAt = new Date().toISOString();
			this.db
				.prepare(
					"INSERT INTO observations (id, source_kind, source_id, project, domain, workflow_id, run_id, created_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.run(
					id,
					input.source.kind,
					input.source.id,
					input.context.project,
					input.context.domain ?? null,
					input.context.workflowId ?? null,
					input.context.runId ?? null,
					createdAt,
					JSON.stringify(input),
				);
			return freezeDeep({ ...input, id, createdAt });
		});
	}

	observation(id: string): EvolutionObservation | null {
		this.assertOpen();
		const normalizedId = normalizeIdentifier(id, "observation id");
		const row = this.db
			.prepare(
				"SELECT id, created_at, payload_json, source_kind, source_id, project, domain, workflow_id, run_id FROM observations WHERE id = ?",
			)
			.get(normalizedId) as SqlRow | undefined;
		return row ? this.readObservation(row) : null;
	}

	observations(context: EvolutionContext, limit = 20): EvolutionObservation[] {
		this.assertOpen();
		const normalized = normalizeContext(context);
		const boundedLimit = normalizeLimit(limit, 20);
		if (boundedLimit === 0) return [];
		const filters = ["project = ?"];
		const parameters: Array<string | number> = [normalized.project];
		if (normalized.domain !== undefined) {
			filters.push("domain = ?");
			parameters.push(normalized.domain);
		}
		if (normalized.workflowId !== undefined) {
			filters.push("workflow_id = ?");
			parameters.push(normalized.workflowId);
		}
		if (normalized.runId !== undefined) {
			filters.push("run_id = ?");
			parameters.push(normalized.runId);
		}
		parameters.push(boundedLimit);
		const rows = this.db
			.prepare(
				`SELECT id, created_at, payload_json, source_kind, source_id, project, domain, workflow_id, run_id FROM observations WHERE ${filters.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`,
			)
			.all(...parameters) as SqlRow[];
		return rows.map((row) => this.readObservation(row));
	}

	/** Host callers must reserve verified_repair for explicit human confirmation. */
	signal(value: EvolutionSignalInput): EvolutionSignal {
		this.assertOpen();
		const input = normalizeReflectionSignalInput(value);
		return this.transaction(() => {
			const observations = input.observationIds.map((id) => {
				const observation = this.observation(id);
				if (!observation) throw new Error(`Reflection signal observation ${id} does not exist`);
				return observation;
			});
			const first = observations[0]!;
			for (const observation of observations.slice(1)) {
				if (
					observation.context.project !== first.context.project ||
					observation.context.domain !== first.context.domain ||
					observation.context.workflowId !== first.context.workflowId ||
					(input.kind !== "verified_repair" && observation.context.runId !== first.context.runId)
				) {
					throw new Error("Reflection signal observations must share their required context.");
				}
			}
			if (input.kind === "verified_repair") {
				if (observations.length < 2) {
					throw new Error("A verified repair requires failure and completed repair observations.");
				}
				if (observations.at(-1)!.outcome !== "completed") {
					throw new Error("A verified repair must end with a completed observation.");
				}
				const hasPriorSignal = this.db
					.prepare(
						"SELECT 1 FROM reflection_signal_observations links JOIN reflection_signals signals ON signals.id = links.signal_id WHERE links.observation_id = ? AND signals.kind IN ('execution_failure', 'tool_error', 'human_correction') LIMIT 1",
					)
					.get(first.id);
				if (first.outcome !== "failed" && first.outcome !== "feedback" && !hasPriorSignal) {
					throw new Error(
						"A verified repair must start from failed or feedback evidence, or a prior failure/correction signal.",
					);
				}
			}

			const context = normalizeContext(first.context);
			const id = reflectionSignalIdentity(input, context);
			const existing = this.db
				.prepare(
					"SELECT id, kind, project, domain, workflow_id, run_id, created_at, payload_json, resolution_json FROM reflection_signals WHERE id = ?",
				)
				.get(id) as SqlRow | undefined;
			if (existing) {
				const saved = this.readReflectionSignal(existing);
				this.writeLibraryEntry(saved);
				return saved;
			}

			const createdAt = new Date().toISOString();
			this.db
				.prepare(
					"INSERT INTO reflection_signals (id, kind, project, domain, workflow_id, run_id, created_at, payload_json, resolution_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
				)
				.run(
					id,
					input.kind,
					context.project,
					context.domain ?? null,
					context.workflowId ?? null,
					context.runId ?? null,
					createdAt,
					JSON.stringify({ ...input, context }),
				);
			for (const [position, observationId] of input.observationIds.entries()) {
				this.db
					.prepare(
						"INSERT INTO reflection_signal_observations (signal_id, position, observation_id) VALUES (?, ?, ?)",
					)
					.run(id, position, observationId);
			}
			const row = this.db
				.prepare(
					"SELECT id, kind, project, domain, workflow_id, run_id, created_at, payload_json, resolution_json FROM reflection_signals WHERE id = ?",
				)
				.get(id) as SqlRow | undefined;
			if (!row) throw new Error(`Reflection signal ${id} was not persisted`);
			const saved = this.readReflectionSignal(row);
			this.writeLibraryEntry(saved);
			return saved;
		});
	}

	/** Retain recorded corrections. A tool error or a single rollout adds no lesson. */
	library(contextValue: EvolutionContext, limit = 6): EvolutionLibraryEntry[] {
		this.assertOpen();
		if (!this.libraryTableReady()) return [];
		this.ensureLibrary(contextValue);
		const context = normalizeContext(contextValue);
		const boundedLimit = normalizeLimit(limit, 6);
		if (boundedLimit === 0) return [];
		const filters = ["project = ?", "json_extract(payload_json, '$.status') = 'experience'"];
		const parameters: Array<string | number> = [context.project];
		if (context.domain !== undefined) {
			filters.push("domain = ?");
			parameters.push(context.domain);
		}
		parameters.push(boundedLimit);
		const rows = this.db
			.prepare(
				`SELECT id, signal_id, project, domain, workflow_id, run_id, created_at, payload_json FROM improvement_library WHERE ${filters.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`,
			)
			.all(...parameters) as SqlRow[];
		return rows.map((row) => this.readLibraryEntry(row));
	}

	reflectionSignal(id: string): EvolutionSignal | null {
		this.assertOpen();
		const normalizedId = normalizeIdentifier(id, "reflection signal id");
		const row = this.db
			.prepare(
				"SELECT id, kind, project, domain, workflow_id, run_id, created_at, payload_json, resolution_json FROM reflection_signals WHERE id = ?",
			)
			.get(normalizedId) as SqlRow | undefined;
		return row ? this.readReflectionSignal(row) : null;
	}

	/** Lists unresolved signals newest first; pass the last returned id as beforeId to continue. */
	pendingSignals(contextValue: EvolutionContext, limit = 3, beforeId?: string): EvolutionSignal[] {
		this.assertOpen();
		const context = normalizeContext(contextValue);
		const boundedLimit = normalizeLimit(limit, 3);
		let cursor: EvolutionSignal | null = null;
		if (beforeId !== undefined) {
			cursor = this.reflectionSignal(normalizeIdentifier(beforeId, "reflection signal cursor"));
			if (!cursor) throw new Error(`Reflection signal cursor ${beforeId} does not exist`);
			if (
				cursor.context.project !== context.project ||
				(context.domain !== undefined && cursor.context.domain !== context.domain) ||
				(context.workflowId !== undefined && cursor.context.workflowId !== context.workflowId) ||
				(context.runId !== undefined && cursor.context.runId !== context.runId)
			) {
				throw new Error("Reflection signal cursor does not match the requested context");
			}
		}
		if (boundedLimit === 0) return [];
		const filters = ["project = ?", "resolution_json IS NULL"];
		const parameters: Array<string | number> = [context.project];
		if (context.domain !== undefined) {
			filters.push("domain = ?");
			parameters.push(context.domain);
		}
		if (context.workflowId !== undefined) {
			filters.push("workflow_id = ?");
			parameters.push(context.workflowId);
		}
		if (context.runId !== undefined) {
			filters.push("run_id = ?");
			parameters.push(context.runId);
		}
		if (cursor) {
			filters.push("(created_at, id) < (?, ?)");
			parameters.push(cursor.createdAt, cursor.id);
		}
		parameters.push(boundedLimit);
		const rows = this.db
			.prepare(
				`SELECT id, kind, project, domain, workflow_id, run_id, created_at, payload_json, resolution_json FROM reflection_signals WHERE ${filters.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`,
			)
			.all(...parameters) as SqlRow[];
		return rows.map((row) => this.readReflectionSignal(row));
	}

	/** Exact indexed provenance lookup, including corrections already resolved into proposals. */
	signalsForObservation(observationId: string, limit = 3, beforeId?: string): EvolutionSignal[] {
		this.assertOpen();
		const sourceId = normalizeIdentifier(observationId, "observation id");
		const boundedLimit = normalizeLimit(limit, 3);
		const parameters: Array<string | number> = [sourceId];
		let cursorFilter = "";
		if (beforeId !== undefined) {
			const cursor = this.reflectionSignal(beforeId);
			if (!cursor || !cursor.observationIds.includes(sourceId)) {
				throw new Error("Reflection signal cursor does not belong to the requested observation");
			}
			cursorFilter = "AND (s.created_at, s.id) < (?, ?)";
			parameters.push(cursor.createdAt, cursor.id);
		}
		parameters.push(boundedLimit);
		const rows = this.db
			.prepare(`SELECT s.id, s.kind, s.project, s.domain, s.workflow_id, s.run_id, s.created_at, s.payload_json, s.resolution_json
			FROM reflection_signal_observations AS link JOIN reflection_signals AS s ON s.id = link.signal_id
			WHERE link.observation_id = ? ${cursorFilter} ORDER BY s.created_at DESC, s.id DESC LIMIT ?`)
			.all(...parameters) as SqlRow[];
		return rows.map((row) => this.readReflectionSignal(row));
	}

	resolveSignal(id: string, resolutionValue: EvolutionSignalResolutionInput): EvolutionSignal {
		this.assertOpen();
		const normalizedId = normalizeIdentifier(id, "reflection signal id");
		const resolution = normalizeReflectionSignalResolution(resolutionValue);
		return this.transaction(() => {
			const row = this.db
				.prepare(
					"SELECT id, kind, project, domain, workflow_id, run_id, created_at, payload_json, resolution_json FROM reflection_signals WHERE id = ?",
				)
				.get(normalizedId) as SqlRow | undefined;
			if (!row) throw new Error(`Reflection signal ${normalizedId} does not exist`);
			const signal = this.readReflectionSignal(row);
			if (signal.resolution) {
				if (
					canonicalValue(
						{ candidateIds: signal.resolution.candidateIds, reason: signal.resolution.reason },
						new Set<object>(),
					) === canonicalValue(resolution, new Set<object>())
				) {
					return signal;
				}
				throw new Error("Reflection signal is already resolved with a different meaning");
			}

			for (const candidateId of resolution.candidateIds) {
				const candidate = this.candidate(candidateId);
				if (!candidate) throw new Error(`Reflection resolution candidate ${candidateId} does not exist`);
				if (!signal.observationIds.every((observationId) => candidate.evidenceIds.includes(observationId))) {
					throw new Error(
						`Reflection resolution candidate ${candidateId} does not cover every signal observation`,
					);
				}
			}

			const savedResolution: EvolutionSignalResolution = {
				...resolution,
				resolvedAt: new Date().toISOString(),
			};
			const result = this.db
				.prepare("UPDATE reflection_signals SET resolution_json = ? WHERE id = ? AND resolution_json IS NULL")
				.run(JSON.stringify(savedResolution), normalizedId);
			if (result.changes !== 1) throw new Error(`Reflection signal ${normalizedId} resolution changed concurrently`);
			const updated = this.db
				.prepare(
					"SELECT id, kind, project, domain, workflow_id, run_id, created_at, payload_json, resolution_json FROM reflection_signals WHERE id = ?",
				)
				.get(normalizedId) as SqlRow | undefined;
			if (!updated) throw new Error(`Reflection signal ${normalizedId} disappeared after resolution`);
			return this.readReflectionSignal(updated);
		});
	}

	propose(value: EvolutionCandidateInput): EvolutionCandidate {
		this.assertOpen();
		const input = normalizeCandidateInput(value);
		const scope = input.scope;
		const columns = scopeColumns(scope);
		return this.transaction(() => {
			const current = this.db.prepare("SELECT revision FROM current_scope WHERE scope_key = ?").get(columns.key) as
				| SqlRow
				| undefined;
			const currentRevision = current ? assertDigest(asString(current, "revision"), "current revision") : null;
			if (currentRevision !== input.baseRevision) {
				throw new Error(`Candidate base revision conflict for ${columns.key}`);
			}
			const evidence: EvolutionObservation[] = [];
			for (const evidenceId of input.evidenceIds) {
				const row = this.db
					.prepare(
						"SELECT id, created_at, payload_json, source_kind, source_id, project, domain, workflow_id, run_id FROM observations WHERE id = ?",
					)
					.get(evidenceId) as SqlRow | undefined;
				if (!row) throw new Error(`Candidate evidence ${evidenceId} does not exist`);
				evidence.push(this.readObservation(row));
			}
			const project = evidence[0]?.context.project;
			if (!project) throw new Error("Candidate evidence is required");
			for (const observation of evidence) {
				if (observation.context.project !== project)
					throw new Error("Candidate evidence must belong to one exact project");
				assertScopeMatchesObservation(scope, observation);
			}
			for (const reference of input.applicability?.sourceCorrectionReferences ?? []) {
				const correction = this.reflectionSignal(reference.signalId);
				if (!correction) throw new Error(`Candidate correction signal ${reference.signalId} does not exist`);
				if (correction.kind !== "human_correction" && correction.kind !== "verified_repair") {
					throw new Error(
						`Candidate correction signal ${reference.signalId} is not human-verified correction evidence`,
					);
				}
				if (correction.context.project !== project) {
					throw new Error(`Candidate correction signal ${reference.signalId} belongs to another project`);
				}
				if (!correction.observationIds.every((observationId) => input.evidenceIds.includes(observationId))) {
					throw new Error(
						`Candidate evidence does not include every observation from correction signal ${reference.signalId}`,
					);
				}
				if (!correction.note.includes(reference.before) || !correction.note.includes(reference.after)) {
					throw new Error(
						`Candidate before/after text must appear exactly in correction signal ${reference.signalId}`,
					);
				}
			}
			const id = candidateId(input);
			const existing = this.db
				.prepare(
					"SELECT id, scope_key, scope_kind, scope_id, created_at, payload_json FROM candidates WHERE id = ?",
				)
				.get(id) as SqlRow | undefined;
			if (existing) {
				const candidate = this.readCandidate(existing);
				if (
					canonicalValue(candidateInput(candidate), new Set<object>()) !== canonicalValue(input, new Set<object>())
				) {
					throw new Error(`Candidate identity conflict for ${id}`);
				}
				return candidate;
			}
			const createdAt = new Date().toISOString();
			this.db
				.prepare(
					"INSERT INTO candidates (id, scope_key, scope_kind, scope_id, created_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)",
				)
				.run(id, columns.key, columns.kind, columns.id, createdAt, JSON.stringify(input));
			const insertEvidence = this.db.prepare(
				"INSERT INTO candidate_evidence (candidate_id, position, observation_id) VALUES (?, ?, ?)",
			);
			for (const [position, evidenceId] of input.evidenceIds.entries()) insertEvidence.run(id, position, evidenceId);
			return freezeDeep({ ...input, id, createdAt });
		});
	}

	candidate(id: string): EvolutionCandidate | null {
		this.assertOpen();
		const normalizedId = normalizeIdentifier(id, "candidate id");
		const row = this.db
			.prepare("SELECT id, scope_key, scope_kind, scope_id, created_at, payload_json FROM candidates WHERE id = ?")
			.get(normalizedId) as SqlRow | undefined;
		return row ? this.readCandidate(row) : null;
	}

	candidates(context: EvolutionContext, limit = 20): EvolutionCandidate[] {
		this.assertOpen();
		const normalized = normalizeContext(context);
		const boundedLimit = normalizeLimit(limit, 20);
		if (boundedLimit === 0) return [];
		const scopes: Array<{ kind: string; id: string | null }> = [{ kind: "global", id: null }];
		if (normalized.domain !== undefined) scopes.push({ kind: "domain", id: normalized.domain });
		if (normalized.workflowId !== undefined) scopes.push({ kind: "workflow", id: normalized.workflowId });
		if (normalized.runId !== undefined) scopes.push({ kind: "run", id: normalized.runId });
		const scopePredicate = scopes
			.map((scope) =>
				scope.id === null ? "(c.scope_kind = ? AND c.scope_id IS NULL)" : "(c.scope_kind = ? AND c.scope_id = ?)",
			)
			.join(" OR ");
		const scopeParameters = scopes.flatMap((scope) => (scope.id === null ? [scope.kind] : [scope.kind, scope.id]));
		const rows = this.db
			.prepare(
				`SELECT c.id, c.scope_key, c.scope_kind, c.scope_id, c.created_at, c.payload_json FROM candidates c WHERE (${scopePredicate}) AND EXISTS (SELECT 1 FROM candidate_evidence ce JOIN observations o ON o.id = ce.observation_id WHERE ce.candidate_id = c.id AND o.project = ?) ORDER BY c.created_at DESC, c.id DESC LIMIT ?`,
			)
			.all(...scopeParameters, normalized.project, boundedLimit) as SqlRow[];
		return rows.map((row) => this.readCandidate(row));
	}

	candidateEvaluationSummary(candidateIdValue: string): EvolutionEvaluationSummary | null {
		this.assertOpen();
		const normalizedId = normalizeIdentifier(candidateIdValue, "candidate id");
		const candidateRow = this.db.prepare("SELECT id FROM candidates WHERE id = ?").get(normalizedId) as
			| SqlRow
			| undefined;
		if (!candidateRow) throw new Error(`Candidate ${normalizedId} does not exist`);
		const row = this.db
			.prepare(
				"SELECT id, candidate_id, created_at, payload_json FROM evaluations WHERE candidate_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
			)
			.get(normalizedId) as SqlRow | undefined;
		if (!row) return null;
		const evaluation = this.readEvaluation(row);
		return {
			id: evaluation.id,
			...(evaluation.purpose === undefined ? {} : { purpose: evaluation.purpose }),
			eligible: evaluation.eligible,
			createdAt: evaluation.createdAt,
		};
	}

	snapshot(scopeValue: EvolutionScope): EvolutionSnapshot {
		this.assertOpen();
		const scope = normalizeScope(scopeValue);
		return this.snapshotFor(scope);
	}

	guidance(contextValue: EvolutionContext): EvolutionSnapshot[] {
		this.assertOpen();
		const context = normalizeContext(contextValue);
		const scopes: EvolutionScope[] = [{ kind: "global" }];
		if (context.domain !== undefined) scopes.push({ kind: "domain", id: context.domain });
		if (context.workflowId !== undefined) scopes.push({ kind: "workflow", id: context.workflowId });
		if (context.runId !== undefined) scopes.push({ kind: "run", id: context.runId });
		return scopes.map((scope) => this.snapshotFor(scope)).filter((snapshot) => snapshot.candidate !== null);
	}

	recordEvaluation(value: EvolutionEvaluationInput): EvolutionEvaluation {
		this.assertOpen();
		const input = normalizeEvaluationInput(value);
		return this.transaction(() => {
			const candidateRow = this.db
				.prepare(
					"SELECT id, scope_key, scope_kind, scope_id, created_at, payload_json FROM candidates WHERE id = ?",
				)
				.get(input.candidateId) as SqlRow | undefined;
			if (!candidateRow) throw new Error(`Evaluation candidate ${input.candidateId} does not exist`);
			const candidate = this.readCandidate(candidateRow);
			const checkedGuidanceRevisions = input.guidanceRevisions.map(({ scope }) => ({
				scope,
				revision: this.currentRevisionFor(scope),
			}));
			const reasons = evaluationReasons(input, candidate, checkedGuidanceRevisions);
			const eligible = reasons.length === 0;
			const id = evaluationIdentity(input, checkedGuidanceRevisions, eligible, reasons);
			const existing = this.db
				.prepare("SELECT id, candidate_id, created_at, payload_json FROM evaluations WHERE id = ?")
				.get(id) as SqlRow | undefined;
			if (existing) return this.readEvaluation(existing);
			const createdAt = new Date().toISOString();
			const payload: StoredEvaluation = { input, checkedGuidanceRevisions, eligible, reasons };
			this.db
				.prepare("INSERT INTO evaluations (id, candidate_id, created_at, payload_json) VALUES (?, ?, ?, ?)")
				.run(id, input.candidateId, createdAt, storedJson(payload));
			return freezeDeep({ ...input, id, createdAt, eligible, reasons: [...reasons] });
		});
	}

	evaluation(id: string): EvolutionEvaluation | null {
		this.assertOpen();
		const normalizedId = normalizeIdentifier(id, "evaluation id");
		const row = this.db
			.prepare("SELECT id, candidate_id, created_at, payload_json FROM evaluations WHERE id = ?")
			.get(normalizedId) as SqlRow | undefined;
		return row ? this.readEvaluation(row) : null;
	}

	accept(
		candidateIdValue: string,
		evaluationIdValue: string,
		expectedRevisionValue: string | null,
	): EvolutionSnapshot {
		this.assertOpen();
		const wantedCandidateId = normalizeIdentifier(candidateIdValue, "candidate id");
		const wantedEvaluationId = normalizeIdentifier(evaluationIdValue, "evaluation id");
		const expectedRevision = nullableRevision(expectedRevisionValue, "expected revision");
		return this.transaction(() => {
			const candidateRow = this.db
				.prepare(
					"SELECT id, scope_key, scope_kind, scope_id, created_at, payload_json FROM candidates WHERE id = ?",
				)
				.get(wantedCandidateId) as SqlRow | undefined;
			if (!candidateRow) throw new Error(`Candidate ${wantedCandidateId} does not exist`);
			const candidate = this.readCandidate(candidateRow);
			const evaluationRow = this.db
				.prepare("SELECT id, candidate_id, created_at, payload_json FROM evaluations WHERE id = ?")
				.get(wantedEvaluationId) as SqlRow | undefined;
			if (!evaluationRow) throw new Error(`Evaluation ${wantedEvaluationId} does not exist`);
			const evaluation = this.readEvaluation(evaluationRow);
			if (evaluation.candidateId !== candidate.id)
				throw new Error("Evaluation does not belong to the requested candidate");
			if (evaluation.purpose === "probe") {
				throw new Error("Probe evaluations cannot be accepted; record a qualification evaluation");
			}
			if (!evaluation.eligible) throw new Error("Ineligible evaluation cannot be accepted");
			if (evaluation.baseRevision !== candidate.baseRevision)
				throw new Error("Evaluation base revision does not match the candidate");
			const columns = scopeColumns(candidate.scope);
			const currentRevision = this.currentRevisionFor(candidate.scope);
			if (currentRevision !== expectedRevision) throw new Error(`Scope revision conflict for ${columns.key}`);
			if (candidate.baseRevision !== expectedRevision)
				throw new Error("Candidate was proposed against a different scope revision");
			for (const binding of evaluation.guidanceRevisions) {
				const currentGuidanceRevision = this.currentRevisionFor(binding.scope);
				if (currentGuidanceRevision !== binding.revision) {
					throw new Error(`Guidance revision conflict for ${evolutionScopeKey(binding.scope)}`);
				}
			}
			const revision = hashEvolutionValue({
				action: "accept",
				scope: candidate.scope,
				previousRevision: currentRevision,
				candidateId: candidate.id,
				evaluationId: evaluation.id,
			});
			this.db
				.prepare(
					"INSERT INTO current_scope (scope_key, scope_kind, scope_id, revision, candidate_id, changed_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(scope_key) DO UPDATE SET scope_kind = excluded.scope_kind, scope_id = excluded.scope_id, revision = excluded.revision, candidate_id = excluded.candidate_id, changed_at = excluded.changed_at",
				)
				.run(columns.key, columns.kind, columns.id, revision, candidate.id, new Date().toISOString());
			return freezeDeep({ scope: candidate.scope, revision, candidate });
		});
	}

	revoke(scopeValue: EvolutionScope, expectedRevisionValue: string | null): EvolutionSnapshot {
		this.assertOpen();
		const scope = normalizeScope(scopeValue);
		const expectedRevision = nullableRevision(expectedRevisionValue, "expected revision");
		const columns = scopeColumns(scope);
		return this.transaction(() => {
			const current = this.db
				.prepare("SELECT revision, candidate_id FROM current_scope WHERE scope_key = ?")
				.get(columns.key) as SqlRow | undefined;
			if (!current) throw new Error(`Scope ${columns.key} has no current revision to revoke`);
			const currentRevision = assertDigest(asString(current, "revision"), "current revision");
			const currentCandidateId = asNullableString(current, "candidate_id");
			if (currentRevision !== expectedRevision) throw new Error(`Scope revision conflict for ${columns.key}`);
			if (currentCandidateId === null) throw new Error(`Scope ${columns.key} has no active candidate to revoke`);
			const revision = hashEvolutionValue({ action: "revoke", scope, previousRevision: currentRevision });
			this.db
				.prepare(
					"UPDATE current_scope SET revision = ?, candidate_id = NULL, changed_at = ? WHERE scope_key = ? AND revision = ?",
				)
				.run(revision, new Date().toISOString(), columns.key, currentRevision);
			return freezeDeep({ scope, revision, candidate: null });
		});
	}

	private snapshotFor(scope: EvolutionScope): EvolutionSnapshot {
		const columns = scopeColumns(scope);
		const current = this.db
			.prepare("SELECT scope_kind, scope_id, revision, candidate_id FROM current_scope WHERE scope_key = ?")
			.get(columns.key) as SqlRow | undefined;
		if (!current) return freezeDeep({ scope, revision: null, candidate: null });
		if (asString(current, "scope_kind") !== columns.kind || asNullableString(current, "scope_id") !== columns.id) {
			throw new Error(`Corrupt evolution store row: current scope key does not match ${columns.key}`);
		}
		const candidateIdValue = asNullableString(current, "candidate_id");
		let candidate: EvolutionCandidate | null = null;
		if (candidateIdValue !== null) {
			const row = this.db
				.prepare(
					"SELECT id, scope_key, scope_kind, scope_id, created_at, payload_json FROM candidates WHERE id = ?",
				)
				.get(candidateIdValue) as SqlRow | undefined;
			if (!row) throw new Error(`Corrupt evolution store row: active candidate ${candidateIdValue} is missing`);
			candidate = this.readCandidate(row);
			if (scopeColumns(candidate.scope).key !== columns.key) {
				throw new Error("Corrupt evolution store row: active candidate has a different scope");
			}
		}
		return freezeDeep({
			scope,
			revision: assertDigest(asString(current, "revision"), "current revision"),
			candidate,
		});
	}

	private currentRevisionFor(scope: EvolutionScope): string | null {
		const columns = scopeColumns(scope);
		const current = this.db
			.prepare("SELECT scope_kind, scope_id, revision FROM current_scope WHERE scope_key = ?")
			.get(columns.key) as SqlRow | undefined;
		if (!current) return null;
		if (asString(current, "scope_kind") !== columns.kind || asNullableString(current, "scope_id") !== columns.id) {
			throw new Error(`Corrupt evolution store row: current scope key does not match ${columns.key}`);
		}
		return assertDigest(asString(current, "revision"), "current revision");
	}

	private readObservation(row: SqlRow): EvolutionObservation {
		const parsed = parseJsonColumn(row, "payload_json");
		const input = normalizeObservationInput(parsed);
		assertCanonicalPayload(parsed, input, "observation");
		const id = asString(row, "id");
		if (observationId(input) !== id)
			throw new Error(`Corrupt evolution store row: observation ${id} has an invalid content hash`);
		if (
			asString(row, "source_kind") !== input.source.kind ||
			asString(row, "source_id") !== input.source.id ||
			asString(row, "project") !== input.context.project ||
			asNullableString(row, "domain") !== (input.context.domain ?? null) ||
			asNullableString(row, "workflow_id") !== (input.context.workflowId ?? null) ||
			asNullableString(row, "run_id") !== (input.context.runId ?? null)
		) {
			throw new Error(`Corrupt evolution store row: observation ${id} index columns do not match its payload`);
		}
		return freezeDeep({ ...input, id, createdAt: validTimestamp(asString(row, "created_at")) });
	}

	private readReflectionSignal(row: SqlRow): EvolutionSignal {
		const parsed = parseJsonColumn(row, "payload_json");
		const payload = record(parsed, "stored reflection signal");
		const input = normalizeReflectionSignalInput(payload);
		const context = normalizeContext(payload.context);
		assertCanonicalPayload(parsed, { ...input, context }, "reflection signal");
		const id = asString(row, "id");
		if (reflectionSignalIdentity(input, context) !== id) {
			throw new Error(`Corrupt evolution store row: reflection signal ${id} has an invalid content hash`);
		}
		if (
			asString(row, "kind") !== input.kind ||
			asString(row, "project") !== context.project ||
			asNullableString(row, "domain") !== (context.domain ?? null) ||
			asNullableString(row, "workflow_id") !== (context.workflowId ?? null) ||
			asNullableString(row, "run_id") !== (context.runId ?? null)
		) {
			throw new Error(`Corrupt evolution store row: reflection signal ${id} index columns do not match its payload`);
		}
		const evidenceRows = this.db
			.prepare(
				"SELECT observation_id FROM reflection_signal_observations WHERE signal_id = ? ORDER BY position LIMIT 33",
			)
			.all(id) as SqlRow[];
		const linkedObservationIds = evidenceRows.map((evidenceRow) => asString(evidenceRow, "observation_id"));
		if (
			canonicalValue(linkedObservationIds, new Set<object>()) !==
			canonicalValue(input.observationIds, new Set<object>())
		) {
			throw new Error(
				`Corrupt evolution store row: reflection signal ${id} evidence links do not match its payload`,
			);
		}

		const rawResolution = asNullableString(row, "resolution_json");
		let resolution: EvolutionSignalResolution | null = null;
		if (rawResolution !== null) {
			let parsedResolution: unknown;
			try {
				parsedResolution = JSON.parse(rawResolution) as unknown;
			} catch (error) {
				throw new Error("Corrupt evolution store row: reflection signal resolution is invalid JSON", {
					cause: error,
				});
			}
			const resolutionRecord = record(parsedResolution, "stored reflection signal resolution");
			const normalizedResolution = normalizeReflectionSignalResolution(resolutionRecord);
			const resolvedAt = validTimestamp(meaningfulString(resolutionRecord.resolvedAt, "resolvedAt"));
			const normalizedPayload = { ...normalizedResolution, resolvedAt };
			assertCanonicalPayload(parsedResolution, normalizedPayload, "reflection signal resolution");
			resolution = normalizedPayload;
		}
		return freezeDeep({
			...input,
			id,
			createdAt: validTimestamp(asString(row, "created_at")),
			context,
			resolution,
		});
	}

	private readCandidate(row: SqlRow): EvolutionCandidate {
		const parsed = parseJsonColumn(row, "payload_json");
		const input = normalizeCandidateInput(parsed);
		assertCanonicalPayload(parsed, input, "candidate");
		const id = asString(row, "id");
		if (candidateId(input) !== id)
			throw new Error(`Corrupt evolution store row: candidate ${id} has an invalid content hash`);
		const columns = scopeColumns(input.scope);
		if (
			asString(row, "scope_key") !== columns.key ||
			asString(row, "scope_kind") !== columns.kind ||
			asNullableString(row, "scope_id") !== columns.id
		) {
			throw new Error(`Corrupt evolution store row: candidate ${id} index columns do not match its payload`);
		}
		const evidenceRows = this.db
			.prepare("SELECT observation_id FROM candidate_evidence WHERE candidate_id = ? ORDER BY position")
			.all(id) as SqlRow[];
		const evidenceIds = evidenceRows.map((evidenceRow) => asString(evidenceRow, "observation_id"));
		if (canonicalValue(evidenceIds, new Set<object>()) !== canonicalValue(input.evidenceIds, new Set<object>())) {
			throw new Error(`Corrupt evolution store row: candidate ${id} evidence bindings do not match its payload`);
		}
		let project: string | undefined;
		for (const evidenceId of evidenceIds) {
			const evidenceRow = this.db
				.prepare(
					"SELECT id, created_at, payload_json, source_kind, source_id, project, domain, workflow_id, run_id FROM observations WHERE id = ?",
				)
				.get(evidenceId) as SqlRow | undefined;
			if (!evidenceRow) throw new Error(`Corrupt evolution store row: candidate evidence ${evidenceId} is missing`);
			const evidence = this.readObservation(evidenceRow);
			if (project !== undefined && evidence.context.project !== project) {
				throw new Error(`Corrupt evolution store row: candidate ${id} combines project evidence`);
			}
			project = evidence.context.project;
			assertScopeMatchesObservation(input.scope, evidence);
		}
		return freezeDeep({ ...input, id, createdAt: validTimestamp(asString(row, "created_at")) });
	}

	private readEvaluation(row: SqlRow): EvolutionEvaluation {
		const parsed = parseJsonColumn(row, "payload_json");
		const envelope = record(parsed, "stored evaluation");
		if (typeof envelope.eligible !== "boolean") {
			throw new Error("Corrupt evolution store row: evaluation receipt is malformed");
		}
		const reasonValues = unknownArray(envelope.reasons, "stored evaluation.reasons");
		const checkedValues = unknownArray(
			envelope.checkedGuidanceRevisions,
			"stored evaluation.checkedGuidanceRevisions",
		);
		const checkedGuidanceRevisions = checkedValues.map((value, index) => {
			const binding = record(value, `stored evaluation.checkedGuidanceRevisions[${index}]`);
			const revision = nullableRevision(
				binding.revision,
				`stored evaluation.checkedGuidanceRevisions[${index}].revision`,
			);
			if (revision !== null) assertDigest(revision, "evaluation checked guidance revision");
			return { scope: normalizeScope(binding.scope), revision };
		});
		const input = normalizeEvaluationInput(reviveStoredEvaluationInput(envelope.input));
		if (
			canonicalValue(
				checkedGuidanceRevisions.map(({ scope }) => evolutionScopeKey(scope)),
				new Set<object>(),
			) !==
			canonicalValue(
				input.guidanceRevisions.map(({ scope }) => evolutionScopeKey(scope)),
				new Set<object>(),
			)
		) {
			throw new Error("Corrupt evolution store row: checked guidance bindings do not match evaluation input");
		}
		const reasons = reasonValues.map((reason, index) =>
			meaningfulString(reason, `stored evaluation.reasons[${index}]`),
		);
		const candidateRow = this.db
			.prepare("SELECT id, scope_key, scope_kind, scope_id, created_at, payload_json FROM candidates WHERE id = ?")
			.get(input.candidateId) as SqlRow | undefined;
		if (!candidateRow)
			throw new Error(`Corrupt evolution store row: evaluation candidate ${input.candidateId} is missing`);
		const candidate = this.readCandidate(candidateRow);
		const recomputedReasons = evaluationReasons(input, candidate, checkedGuidanceRevisions);
		if (
			envelope.eligible !== (recomputedReasons.length === 0) ||
			canonicalValue(reasons, new Set<object>()) !== canonicalValue(recomputedReasons, new Set<object>())
		) {
			throw new Error("Corrupt evolution store row: evaluation eligibility receipt does not match its trials");
		}
		const id = asString(row, "id");
		if (
			asString(row, "candidate_id") !== input.candidateId ||
			evaluationIdentity(input, checkedGuidanceRevisions, envelope.eligible, reasons) !== id
		) {
			throw new Error(`Corrupt evolution store row: evaluation ${id} has an invalid identity`);
		}
		const expectedEnvelope: StoredEvaluation = {
			input,
			checkedGuidanceRevisions,
			eligible: envelope.eligible,
			reasons,
		};
		assertCanonicalPayload(parsed, expectedEnvelope, "evaluation");
		return freezeDeep({
			...input,
			id,
			createdAt: validTimestamp(asString(row, "created_at")),
			eligible: envelope.eligible,
			reasons,
		});
	}

	private libraryTableReady(): boolean {
		return Boolean(
			this.db
				.prepare("SELECT 1 AS ready FROM sqlite_master WHERE type = 'table' AND name = 'improvement_library'")
				.get(),
		);
	}

	private ensureLibrary(contextValue: EvolutionContext): void {
		if (this.readOnly || !this.libraryTableReady()) return;
		const context = normalizeContext(contextValue);
		this.transaction(() => {
			const rows = this.db
				.prepare(
					"SELECT id, kind, project, domain, workflow_id, run_id, created_at, payload_json, resolution_json FROM reflection_signals WHERE project = ? AND kind IN ('human_correction', 'verified_repair') AND NOT EXISTS (SELECT 1 FROM improvement_library WHERE improvement_library.signal_id = reflection_signals.id) ORDER BY created_at ASC, id ASC LIMIT 32",
				)
				.all(context.project) as SqlRow[];
			for (const row of rows) this.writeLibraryEntry(this.readReflectionSignal(row));
		});
	}

	private writeLibraryEntry(signal: EvolutionSignal): void {
		const draft = reflectImprovement(signal);
		if (!draft || !this.libraryTableReady()) return;
		const existing = this.db.prepare("SELECT id FROM improvement_library WHERE signal_id = ?").get(signal.id) as
			| SqlRow
			| undefined;
		if (existing) return;
		const id = hashEvolutionValue({ signalId: signal.id, ...draft });
		const createdAt = new Date().toISOString();
		const payload: EvolutionLibraryDraft & { signalId: string; context: EvolutionContext } = {
			...draft,
			signalId: signal.id,
			context: signal.context,
		};
		this.db
			.prepare(
				"INSERT INTO improvement_library (id, signal_id, project, domain, workflow_id, run_id, created_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				id,
				signal.id,
				signal.context.project,
				signal.context.domain ?? null,
				signal.context.workflowId ?? null,
				signal.context.runId ?? null,
				createdAt,
				JSON.stringify(payload),
			);
	}

	private readLibraryEntry(row: SqlRow): EvolutionLibraryEntry {
		const payload = JSON.parse(asString(row, "payload_json")) as EvolutionLibraryDraft & {
			signalId: string;
			context: EvolutionContext;
		};
		return freezeDeep({
			id: asString(row, "id"),
			signalId: asString(row, "signal_id"),
			createdAt: validTimestamp(asString(row, "created_at")),
			context: payload.context,
			status: payload.status,
			cue: payload.cue,
			lesson: payload.lesson,
			evidence: payload.evidence,
			confidence: payload.confidence,
			verdict: payload.verdict,
		});
	}

	private transaction<T>(action: () => T): T {
		this.assertOpen();
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const result = action();
			this.db.exec("COMMIT");
			return result;
		} catch (error) {
			try {
				this.db.exec("ROLLBACK");
			} catch (rollbackError) {
				throw new AggregateError(
					[error, rollbackError],
					"Evolution store transaction failed and rollback also failed",
				);
			}
			throw error;
		}
	}

	private assertOpen(): void {
		if (this.closed) throw new Error("EvolutionStore is closed");
	}
}

function observationInput(value: EvolutionObservation): EvolutionObservationInput {
	return {
		source: value.source,
		context: value.context,
		inputHash: value.inputHash,
		configurationHash: value.configurationHash,
		outcome: value.outcome,
		summary: value.summary,
	};
}

function candidateInput(value: EvolutionCandidate): EvolutionCandidateInput {
	return {
		dimension: value.dimension,
		scope: value.scope,
		baseRevision: value.baseRevision,
		cue: value.cue,
		instruction: value.instruction,
		evidenceIds: value.evidenceIds,
		...(value.applicability === undefined ? {} : { applicability: value.applicability }),
	};
}

function validTimestamp(value: string): string {
	const parsed = Date.parse(value);
	if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== value) {
		throw new Error("Corrupt evolution store row: created_at is not a canonical timestamp");
	}
	return value;
}
