import { randomUUID } from "node:crypto";
import type { CreateAgentSessionOptions } from "@earendil-works/pi-coding-agent";
import type { JsonValue } from "vitest-evals/harness";
import {
	evolutionScopeMatches,
	renderEvolutionGuidance,
} from "../../coding-agent/src/core/harness-evolution/guidance.ts";
import {
	type EvolutionStore,
	evolutionScopeKey,
	hashEvolutionValue,
} from "../../coding-agent/src/core/harness-evolution/store.ts";
import type {
	EvolutionCandidate,
	EvolutionContext,
	EvolutionEvaluation,
	EvolutionEvaluationCase,
	EvolutionEvaluationInput,
	EvolutionScope,
	EvolutionSnapshot,
	EvolutionTrialResult,
} from "../../coding-agent/src/core/harness-evolution/types.ts";
import { createPiCodingAgentHarness } from "./pi-harness.ts";

export type EvolutionArm = "baseline" | "candidate";
type EvolutionThinkingLevel = NonNullable<CreateAgentSessionOptions["thinkingLevel"]>;
const EVOLUTION_THINKING_LEVELS: ReadonlySet<string> = new Set([
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);

/** Immutable run identity. A caller must select the model; this module never consults env defaults. */
export interface EvolutionRunConfiguration {
	runtime: string;
	model: { provider: string; id: string };
	thinkingLevel?: EvolutionThinkingLevel;
	tools: JsonValue;
}

export interface EvolutionExpectedCase {
	caseId: string;
	domain: string;
	inputHash: string;
	repetition: number;
}

/** Supplied cases are hashed from their captured JSON bytes before either arm runs. */
export interface EvolutionSourceCase {
	caseId: string;
	domain: string;
	repetition: number;
	input: JsonValue;
}

export interface EvolutionExecutionRequest {
	candidateId: string;
	candidate: EvolutionCandidate;
	arm: EvolutionArm;
	context: EvolutionContext;
	case: Readonly<Omit<EvolutionSourceCase, "input">>;
	input: JsonValue;
	acceptedGuidance: readonly EvolutionSnapshot[];
	guidance: readonly EvolutionSnapshot[];
	configuration: Readonly<EvolutionRunConfiguration>;
	configurationHash: string;
	evaluatorHash: string;
}

export interface EvolutionExecutionResult<Output = unknown> {
	runId: string;
	valid: boolean;
	output?: Output;
	error?: string;
}

export interface EvolutionScoringRequest {
	sourceCase: Readonly<EvolutionSourceCase>;
	baselineOutput: unknown;
	candidateOutput: unknown;
}

export interface EvolutionScore {
	baseline: number | null;
	candidate: number | null;
}

export interface EvolutionEvaluator {
	/** A stable, explicit evaluator name, not a display-only label. */
	identity: string;
	/** Caller-supplied hash of the evaluator implementation and its scoring rules. */
	implementationHash: string;
	score: (request: EvolutionScoringRequest) => EvolutionScore | Promise<EvolutionScore>;
}

export interface EvaluateEvolutionCandidateOptions {
	store: EvolutionStore;
	candidateId: string;
	context: EvolutionContext;
	expectedCases: readonly EvolutionExpectedCase[];
	cases: readonly EvolutionSourceCase[];
	configuration: EvolutionRunConfiguration;
	evaluator: EvolutionEvaluator;
	execute: (request: EvolutionExecutionRequest) => EvolutionExecutionResult | Promise<EvolutionExecutionResult>;
	/** Marks exploratory receipts so the store can reject them for adoption. Omitted for legacy callers. */
	purpose?: EvolutionEvaluationInput["purpose"];
	/** Optional whole-search guidance pin. Every listed scope is checked and included in this receipt. */
	pinnedGuidanceRevisions?: Readonly<EvolutionEvaluationInput["guidanceRevisions"]>;
}

export class EvolutionGuidanceRevisionConflictError extends Error {
	constructor(scope: EvolutionScope, expected: string | null, actual: string | null) {
		super(
			`Evolution guidance revision changed before evaluation for scope ${evolutionScopeKey(scope)}: expected ${revisionLabel(expected)}, found ${revisionLabel(actual)}.`,
		);
		this.name = "EvolutionGuidanceRevisionConflictError";
	}
}

export interface EvolutionPiCodingAgentHarnessOptions {
	name?: string;
	model: { provider: string; id: string };
	thinkingLevel: EvolutionThinkingLevel;
	noTools?: CreateAgentSessionOptions["noTools"];
	acceptedGuidance: readonly EvolutionSnapshot[];
	candidate: EvolutionCandidate;
	arm: EvolutionArm;
}

type CapturedCase = {
	metadata: Omit<EvolutionSourceCase, "input">;
	inputBytes: Uint8Array;
	inputHash: string;
};

type CompletedTrial = {
	result: EvolutionTrialResult;
	hasOutput: boolean;
	output?: unknown;
};

/**
 * Execute the fixed expected case set in baseline/candidate pairs and persist the resulting receipt.
 * The function deliberately records failed, missing, and unscored work as ineligible evidence.
 */
export async function evaluateEvolutionCandidate(
	options: EvaluateEvolutionCandidateOptions,
): Promise<EvolutionEvaluation> {
	const evaluatorInput = options.evaluator;
	const scoreCallback = evaluatorInput?.score;
	const executeCallback = options.execute;
	const purpose = options.purpose;
	if (!evaluatorInput || typeof scoreCallback !== "function") {
		throw new TypeError("evaluator.score must be a function");
	}
	if (typeof executeCallback !== "function") throw new TypeError("execute must be a function");
	const score = scoreCallback.bind(evaluatorInput);
	const execute = executeCallback.bind(options);
	const candidateId = nonempty(options.candidateId, "candidateId");
	const storedCandidate = options.store.candidate(candidateId);
	if (!storedCandidate) throw new Error(`Evolution candidate ${candidateId} does not exist`);
	const candidate = freezeDeep(structuredClone(storedCandidate));
	if (candidate.id !== candidateId) throw new Error("Evolution store returned a candidate with a different identity");

	const context = normalizeContext(options.context);
	const configuration = normalizeConfiguration(options.configuration);
	if (purpose !== undefined && purpose !== "probe" && purpose !== "qualification") {
		throw new TypeError("purpose must be probe or qualification when provided");
	}
	const evaluatorIdentity = nonempty(evaluatorInput.identity, "evaluator.identity");
	const evaluatorImplementationHash = nonempty(evaluatorInput.implementationHash, "evaluator.implementationHash");
	const evaluatorHash = hashEvolutionValue({
		identity: evaluatorIdentity,
		implementationHash: evaluatorImplementationHash,
	});

	const expectedCases = options.expectedCases.map((testCase, index) => normalizeExpectedCase(testCase, index));
	const capturedCases = options.cases.map((testCase, index) => captureCase(testCase, index));
	const pinnedGuidanceRevisions = normalizePinnedGuidanceRevisions(options.pinnedGuidanceRevisions);
	for (const captured of capturedCases) {
		const expectedMatches = expectedCases.filter((expected) => sameCaseIdentity(expected, captured.metadata));
		if (expectedMatches.length > 0 && expectedMatches.some((expected) => expected.inputHash !== captured.inputHash)) {
			throw new Error(
				`Input bytes for case ${captured.metadata.caseId} repetition ${captured.metadata.repetition} do not match the frozen expected input hash.`,
			);
		}
	}

	const scope = freezeDeep(structuredClone(candidate.scope));
	const currentBefore = options.store.snapshot(scope);
	if (currentBefore.revision !== candidate.baseRevision) {
		throw new Error(
			`Evolution scope revision changed before evaluation: expected ${revisionLabel(candidate.baseRevision)}, found ${revisionLabel(currentBefore.revision)}.`,
		);
	}

	const contexts = new Map<string, EvolutionContext>();
	for (const testCase of [...expectedCases, ...capturedCases.map(({ metadata }) => metadata)]) {
		const caseContext = contextForCase(context, testCase);
		if (!evolutionScopeMatches(candidate.scope, caseContext)) {
			throw new Error(
				`Evaluation case ${testCase.caseId} is outside candidate scope ${candidate.scope.kind}${"id" in candidate.scope ? `:${candidate.scope.id}` : ""}.`,
			);
		}
		contexts.set(hashEvolutionValue(caseContext), caseContext);
	}

	const scopesByKey = new Map<string, EvolutionScope>();
	scopesByKey.set(evolutionScopeKey({ kind: "global" }), { kind: "global" });
	for (const caseContext of contexts.values()) {
		for (const applicableScope of scopesForContext(caseContext)) {
			scopesByKey.set(evolutionScopeKey(applicableScope), applicableScope);
		}
	}
	scopesByKey.set(evolutionScopeKey(candidate.scope), candidate.scope);
	for (const binding of pinnedGuidanceRevisions) {
		scopesByKey.set(evolutionScopeKey(binding.scope), binding.scope);
	}
	const pinnedSnapshots = [...scopesByKey.values()]
		.sort(compareScopes)
		.map((pinnedScope) => freezeDeep(structuredClone(options.store.snapshot(pinnedScope))));
	const snapshotByScope = new Map(
		pinnedSnapshots.map((snapshot) => [evolutionScopeKey(snapshot.scope), snapshot] as const),
	);
	const candidateSnapshot = snapshotByScope.get(evolutionScopeKey(candidate.scope));
	if (!candidateSnapshot) throw new Error("Candidate scope snapshot was not pinned");
	if (candidateSnapshot.revision !== candidate.baseRevision) {
		throw new Error(
			`Evolution scope revision changed while guidance was being frozen: expected ${revisionLabel(candidate.baseRevision)}, found ${revisionLabel(candidateSnapshot.revision)}.`,
		);
	}
	for (const binding of pinnedGuidanceRevisions) {
		const snapshot = snapshotByScope.get(evolutionScopeKey(binding.scope));
		if (!snapshot) throw new Error(`Pinned guidance scope ${evolutionScopeKey(binding.scope)} was not captured`);
		if (snapshot.revision !== binding.revision) {
			throw new EvolutionGuidanceRevisionConflictError(binding.scope, binding.revision, snapshot.revision);
		}
	}
	const guidanceRevisions: EvolutionEvaluationInput["guidanceRevisions"] = freezeDeep(
		pinnedSnapshots.map(({ scope: pinnedScope, revision }) => ({
			scope: structuredClone(pinnedScope),
			revision,
		})),
	);

	const acceptedByContext = new Map<string, readonly EvolutionSnapshot[]>();
	for (const [key, caseContext] of contexts) {
		const accepted = scopesForContext(caseContext)
			.map((applicableScope) => snapshotByScope.get(evolutionScopeKey(applicableScope)))
			.filter((snapshot): snapshot is EvolutionSnapshot => snapshot !== undefined && snapshot.candidate !== null)
			.map((snapshot) => structuredClone(snapshot))
			.sort(compareSnapshots);
		acceptedByContext.set(key, freezeDeep(accepted));
	}
	for (const pinnedSnapshot of pinnedSnapshots) {
		const current = options.store.snapshot(pinnedSnapshot.scope);
		if (current.revision !== pinnedSnapshot.revision) {
			throw new Error(
				`Evolution guidance revision changed before evaluation for scope ${evolutionScopeKey(pinnedSnapshot.scope)}: expected ${revisionLabel(pinnedSnapshot.revision)}, found ${revisionLabel(current.revision)}.`,
			);
		}
	}

	const guidanceBindings = [...contexts.entries()].map(([key, caseContext]) => ({
		context: caseContext,
		guidance: (acceptedByContext.get(key) ?? []).map(
			({ scope: acceptedScope, revision, candidate: acceptedCandidate }) => ({
				scope: acceptedScope,
				revision,
				candidateId: acceptedCandidate?.id ?? null,
			}),
		),
		pinnedRevisions: scopesForContext(caseContext).map((applicableScope) => {
			const pinned = snapshotByScope.get(evolutionScopeKey(applicableScope));
			if (!pinned) throw new Error(`Missing pinned evolution scope ${evolutionScopeKey(applicableScope)}`);
			return { scope: pinned.scope, revision: pinned.revision };
		}),
	}));
	const configurationHash = hashEvolutionValue({ configuration, guidanceRevisions, guidanceBindings });
	const frozenConfiguration = freezeDeep(structuredClone(configuration));
	const frozenCandidate = candidate;
	const expectedInput: EvolutionEvaluationInput["expectedCases"] = expectedCases.map((testCase) => ({ ...testCase }));
	const evaluationCases: EvolutionEvaluationCase[] = [];

	for (const captured of capturedCases) {
		const caseContext = contextForCase(context, captured.metadata);
		const acceptedGuidance = acceptedByContext.get(hashEvolutionValue(caseContext));
		if (!acceptedGuidance) throw new Error(`Missing frozen guidance for case ${captured.metadata.caseId}`);
		const testCase = freezeDeep(structuredClone(captured.metadata));
		const baselineGuidance = guidanceForArm(acceptedGuidance, candidate, "baseline");
		const candidateGuidance = guidanceForArm(acceptedGuidance, candidate, "candidate");
		const sourceCase = () => ({ ...testCase, input: parseCapturedInput(captured.inputBytes) });

		const baseline = await executeArm(execute, {
			candidateId,
			candidate: frozenCandidate,
			arm: "baseline",
			context: freezeDeep(structuredClone(caseContext)),
			case: testCase,
			input: parseCapturedInput(captured.inputBytes),
			acceptedGuidance,
			guidance: baselineGuidance,
			configuration: frozenConfiguration,
			configurationHash,
			evaluatorHash,
		});
		const candidateTrial = await executeArm(execute, {
			candidateId,
			candidate: frozenCandidate,
			arm: "candidate",
			context: freezeDeep(structuredClone(caseContext)),
			case: testCase,
			input: parseCapturedInput(captured.inputBytes),
			acceptedGuidance,
			guidance: candidateGuidance,
			configuration: frozenConfiguration,
			configurationHash,
			evaluatorHash,
		});

		let baselineQuality: number | null = null;
		let candidateQuality: number | null = null;
		if (baseline.hasOutput && candidateTrial.hasOutput) {
			try {
				const result = await score({
					sourceCase: sourceCase(),
					baselineOutput: baseline.output,
					candidateOutput: candidateTrial.output,
				});
				baselineQuality = normalizeScore(result?.baseline, "baseline");
				candidateQuality = normalizeScore(result?.candidate, "candidate");
			} catch (error) {
				const message = `Evaluator failed: ${errorMessage(error)}`;
				baseline.result = withTrialError(baseline.result, message);
				candidateTrial.result = withTrialError(candidateTrial.result, message);
			}
		}

		evaluationCases.push({
			...testCase,
			inputHash: captured.inputHash,
			baseline: { ...baseline.result, quality: baselineQuality },
			candidate: { ...candidateTrial.result, quality: candidateQuality },
		});
	}

	const evaluation = options.store.recordEvaluation({
		candidateId,
		baseRevision: candidate.baseRevision,
		...(purpose === undefined ? {} : { purpose }),
		configurationHash,
		evaluatorHash,
		guidanceRevisions,
		expectedCases: expectedInput,
		cases: evaluationCases,
	});
	return evaluation;
}

/**
 * Build a real Pi eval harness that renders the exact same scoped guidance used by the paired runner.
 * The model is required explicitly so this helper cannot select a paid/default provider implicitly.
 */
export function createEvolutionPiCodingAgentHarness(options: EvolutionPiCodingAgentHarnessOptions) {
	const provider = nonempty(options.model?.provider, "model.provider");
	const id = nonempty(options.model?.id, "model.id");
	const thinkingLevel = normalizeThinkingLevel(options.thinkingLevel, "thinkingLevel");
	const candidate = freezeDeep(structuredClone(options.candidate));
	const acceptedGuidance = freezeDeep(structuredClone(options.acceptedGuidance));
	const guidance = guidanceForArm(acceptedGuidance, candidate, options.arm);
	return createPiCodingAgentHarness({
		...(options.name ? { name: options.name } : {}),
		model: { provider, id },
		thinkingLevel,
		...(options.noTools !== undefined ? { noTools: options.noTools } : {}),
		transformSystemPrompt: (defaultPrompt) => `${defaultPrompt}${renderEvolutionGuidance(guidance)}`,
	});
}

/** Shared pure layer replacement, also used by the Pi harness helper. */
export function evolutionGuidanceForArm(
	acceptedGuidance: readonly EvolutionSnapshot[],
	candidate: EvolutionCandidate,
	arm: EvolutionArm,
): readonly EvolutionSnapshot[] {
	return guidanceForArm(acceptedGuidance, freezeDeep(structuredClone(candidate)), arm);
}

function guidanceForArm(
	acceptedGuidance: readonly EvolutionSnapshot[],
	candidate: EvolutionCandidate,
	arm: EvolutionArm,
): readonly EvolutionSnapshot[] {
	const layers = acceptedGuidance.map((snapshot) => structuredClone(snapshot));
	if (arm === "baseline") return freezeDeep(layers);
	const replacement: EvolutionSnapshot = {
		scope: structuredClone(candidate.scope),
		revision: candidate.id,
		candidate: structuredClone(candidate),
	};
	const existingIndex = layers.findIndex(({ scope }) => sameScope(scope, candidate.scope));
	if (existingIndex >= 0) layers[existingIndex] = replacement;
	else layers.push(replacement);
	layers.sort((left, right) => scopeOrder(left.scope) - scopeOrder(right.scope));
	return freezeDeep(layers);
}

function scopeOrder(scope: EvolutionScope): number {
	return { global: 0, domain: 1, workflow: 2, run: 3 }[scope.kind];
}

function compareScopes(left: EvolutionScope, right: EvolutionScope): number {
	return scopeOrder(left) - scopeOrder(right) || evolutionScopeKey(left).localeCompare(evolutionScopeKey(right));
}

function compareSnapshots(left: EvolutionSnapshot, right: EvolutionSnapshot): number {
	return compareScopes(left.scope, right.scope);
}

function scopesForContext(context: EvolutionContext): EvolutionScope[] {
	const scopes: EvolutionScope[] = [{ kind: "global" }];
	if (context.domain !== undefined) scopes.push({ kind: "domain", id: context.domain });
	if (context.workflowId !== undefined) scopes.push({ kind: "workflow", id: context.workflowId });
	if (context.runId !== undefined) scopes.push({ kind: "run", id: context.runId });
	return scopes;
}

function sameScope(left: EvolutionScope, right: EvolutionScope): boolean {
	return left.kind === right.kind && (left.kind === "global" || (right.kind !== "global" && left.id === right.id));
}

function normalizeExpectedCase(value: EvolutionExpectedCase, index: number): EvolutionExpectedCase {
	if (!value || typeof value !== "object") throw new TypeError(`expectedCases[${index}] must be an object`);
	const repetition = value.repetition;
	if (!Number.isSafeInteger(repetition) || repetition < 0) {
		throw new TypeError(`expectedCases[${index}].repetition must be a nonnegative safe integer`);
	}
	return freezeDeep({
		caseId: nonempty(value.caseId, `expectedCases[${index}].caseId`),
		domain: nonempty(value.domain, `expectedCases[${index}].domain`),
		inputHash: nonempty(value.inputHash, `expectedCases[${index}].inputHash`),
		repetition,
	});
}

function normalizePinnedGuidanceRevisions(
	value: EvaluateEvolutionCandidateOptions["pinnedGuidanceRevisions"],
): EvolutionEvaluationInput["guidanceRevisions"] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new TypeError("pinnedGuidanceRevisions must be an array");
	const seen = new Set<string>();
	const bindings = value.map((binding, index) => {
		if (!binding || typeof binding !== "object") {
			throw new TypeError(`pinnedGuidanceRevisions[${index}] must be an object`);
		}
		const scope = freezeDeep(structuredClone(binding.scope));
		const key = evolutionScopeKey(scope);
		if (seen.has(key)) throw new TypeError("pinnedGuidanceRevisions must not contain duplicate scopes");
		seen.add(key);
		const revision = binding.revision;
		if (revision !== null && typeof revision !== "string") {
			throw new TypeError(`pinnedGuidanceRevisions[${index}].revision must be a string or null`);
		}
		if (typeof revision === "string") nonempty(revision, `pinnedGuidanceRevisions[${index}].revision`);
		return { scope, revision };
	});
	return bindings.sort((left, right) => compareScopes(left.scope, right.scope));
}

function captureCase(value: EvolutionSourceCase, index: number): CapturedCase {
	if (!value || typeof value !== "object") throw new TypeError(`cases[${index}] must be an object`);
	if (!Number.isSafeInteger(value.repetition) || value.repetition < 0) {
		throw new TypeError(`cases[${index}].repetition must be a nonnegative safe integer`);
	}
	const input = cloneJsonValue(value.input, `cases[${index}].input`);
	const inputHash = hashEvolutionValue(input);
	const inputBytes = new TextEncoder().encode(JSON.stringify(input));
	return {
		metadata: freezeDeep({
			caseId: nonempty(value.caseId, `cases[${index}].caseId`),
			domain: nonempty(value.domain, `cases[${index}].domain`),
			repetition: value.repetition,
		}),
		inputBytes,
		inputHash,
	};
}

function parseCapturedInput(inputBytes: Uint8Array): JsonValue {
	return JSON.parse(new TextDecoder().decode(inputBytes)) as JsonValue;
}

function cloneJsonValue(value: unknown, label: string, ancestors = new Set<object>()): JsonValue {
	if (value === null) return null;
	if (typeof value === "string" || typeof value === "boolean") return value;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new TypeError(`${label} must contain only finite JSON numbers`);
		return value;
	}
	if (typeof value !== "object") throw new TypeError(`${label} must be JSON-compatible`);
	if (ancestors.has(value)) throw new TypeError(`${label} must not contain cycles`);
	ancestors.add(value);
	try {
		if (Array.isArray(value)) {
			if (Object.getOwnPropertySymbols(value).length > 0)
				throw new TypeError(`${label} must not contain symbol properties`);
			const ownKeys = Reflect.ownKeys(value);
			for (const key of ownKeys) {
				if (key === "length") continue;
				if (typeof key !== "string" || !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length) {
					throw new TypeError(`${label} arrays must not contain extra properties`);
				}
			}
			const output: JsonValue[] = [];
			for (let index = 0; index < value.length; index += 1) {
				const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
				if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
					throw new TypeError(`${label} arrays must not contain holes or accessors`);
				}
				output.push(cloneJsonValue(descriptor.value, `${label}[${index}]`, ancestors));
			}
			return output;
		}
		const prototype = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null)
			throw new TypeError(`${label} must contain only plain objects`);
		if (Object.getOwnPropertySymbols(value).length > 0)
			throw new TypeError(`${label} must not contain symbol properties`);
		const output: Record<string, JsonValue> = {};
		for (const key of Object.keys(value).sort()) {
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
				throw new TypeError(`${label}.${key} must be an enumerable data property`);
			}
			output[key] = cloneJsonValue(descriptor.value, `${label}.${key}`, ancestors);
		}
		return output;
	} finally {
		ancestors.delete(value);
	}
}

/** Capture an independent JSON-only value before an evaluation invokes caller callbacks. */
export function captureEvolutionJsonValue(value: unknown, label: string): JsonValue {
	return cloneJsonValue(value, label);
}

function normalizeConfiguration(value: EvolutionRunConfiguration): EvolutionRunConfiguration {
	if (!value || typeof value !== "object") throw new TypeError("configuration must be an object");
	const model = value.model;
	const normalized: EvolutionRunConfiguration = {
		runtime: nonempty(value.runtime, "configuration.runtime"),
		model: {
			provider: nonempty(model?.provider, "configuration.model.provider"),
			id: nonempty(model?.id, "configuration.model.id"),
		},
		...(value.thinkingLevel === undefined
			? {}
			: { thinkingLevel: normalizeThinkingLevel(value.thinkingLevel, "configuration.thinkingLevel") }),
		tools: cloneJsonValue(value.tools, "configuration.tools"),
	};
	return freezeDeep(normalized);
}

function normalizeThinkingLevel(value: unknown, label: string): EvolutionThinkingLevel {
	if (typeof value !== "string" || !EVOLUTION_THINKING_LEVELS.has(value)) {
		throw new TypeError(`${label} must be an explicit supported thinking level`);
	}
	return value as EvolutionThinkingLevel;
}

function normalizeContext(value: EvolutionContext): EvolutionContext {
	if (!value || typeof value !== "object") throw new TypeError("context must be an object");
	return freezeDeep({
		project: nonempty(value.project, "context.project"),
		...(value.domain === undefined ? {} : { domain: nonempty(value.domain, "context.domain") }),
		...(value.workflowId === undefined ? {} : { workflowId: nonempty(value.workflowId, "context.workflowId") }),
		...(value.runId === undefined ? {} : { runId: nonempty(value.runId, "context.runId") }),
	});
}

function contextForCase(context: EvolutionContext, testCase: Pick<EvolutionExpectedCase, "domain">): EvolutionContext {
	return freezeDeep({ ...context, domain: testCase.domain });
}

function sameCaseIdentity(
	left: Pick<EvolutionExpectedCase, "caseId" | "domain" | "repetition">,
	right: Pick<EvolutionExpectedCase, "caseId" | "domain" | "repetition">,
): boolean {
	return left.caseId === right.caseId && left.domain === right.domain && left.repetition === right.repetition;
}

async function executeArm(
	execute: EvaluateEvolutionCandidateOptions["execute"],
	request: EvolutionExecutionRequest,
): Promise<CompletedTrial> {
	try {
		const result = await execute(request);
		if (!result || typeof result !== "object") throw new TypeError("executor result must be an object");
		const runId = nonempty(result.runId, "executor result.runId");
		if (typeof result.valid !== "boolean") throw new TypeError("executor result.valid must be a boolean");
		if (result.error !== undefined && typeof result.error !== "string") {
			throw new TypeError("executor result.error must be a string when provided");
		}
		const hasOutput = Object.hasOwn(result, "output");
		const error = [result.error, ...(!hasOutput ? ["Executor result omitted output"] : [])]
			.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
			.join("; ");
		const trial: EvolutionTrialResult = {
			runId,
			valid: result.valid,
			quality: null,
			...(error ? { error } : {}),
		};
		return { result: trial, hasOutput, ...(hasOutput ? { output: result.output } : {}) };
	} catch (error) {
		return {
			result: {
				runId: `infrastructure-${randomUUID()}`,
				valid: false,
				quality: null,
				error: `Executor failed: ${errorMessage(error)}`,
			},
			hasOutput: false,
		};
	}
}

function normalizeScore(value: unknown, arm: string): number | null {
	if (value === null) return null;
	if (typeof value !== "number") throw new TypeError(`Evaluator ${arm} score must be a number or null`);
	if (Number.isFinite(value) && (value < 0 || value > 1)) {
		throw new RangeError(`Evaluator ${arm} score must be between 0 and 1`);
	}
	return value;
}

function withTrialError(trial: EvolutionTrialResult, message: string): EvolutionTrialResult {
	return { ...trial, error: trial.error ? `${trial.error}; ${message}` : message };
}

function errorMessage(error: unknown): string {
	if (error instanceof Error) return error.message || error.name;
	return String(error);
}

function revisionLabel(revision: string | null): string {
	return revision === null ? "<none>" : revision;
}

function nonempty(value: unknown, label: string): string {
	if (typeof value !== "string" || value.trim().length === 0)
		throw new TypeError(`${label} must be a nonempty string`);
	return value.trim();
}

function freezeDeep<T>(value: T, visited = new Set<object>()): T {
	if (typeof value !== "object" || value === null || visited.has(value)) return value;
	visited.add(value);
	for (const child of Object.values(value as Record<string, unknown>)) freezeDeep(child, visited);
	return Object.freeze(value);
}
