import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderEvolutionGuidance } from "../../coding-agent/src/core/harness-evolution/guidance.ts";
import {
	EvolutionStore,
	evolutionScopeKey,
	hashEvolutionValue,
} from "../../coding-agent/src/core/harness-evolution/store.ts";
import type {
	EvolutionCandidate,
	EvolutionEvaluationInput,
	EvolutionScope,
	EvolutionSnapshot,
} from "../../coding-agent/src/core/harness-evolution/types.ts";
import {
	createEvolutionPiCodingAgentHarness,
	type EvaluateEvolutionCandidateOptions,
	type EvolutionExpectedCase,
	type EvolutionPiCodingAgentHarnessOptions,
	type EvolutionRunConfiguration,
	type EvolutionSourceCase,
	evaluateEvolutionCandidate,
	evolutionGuidanceForArm,
} from "../src/harness-evolution.ts";

describe("harness evolution paired evaluation", () => {
	let directory = "";
	let store: EvolutionStore;
	let runSerial = 0;

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "pi-evals-harness-evolution-"));
		store = new EvolutionStore(join(directory, "evolution.sqlite"));
		runSerial = 0;
	});

	afterEach(() => {
		store.close();
		rmSync(directory, { recursive: true, force: true });
	});

	function observe(sourceId: string, domain: string) {
		return store.observe({
			source: { kind: "session", id: sourceId },
			context: { project: "eval-project", domain },
			inputHash: hashEvolutionValue({ sourceId }),
			configurationHash: "observation-config",
			outcome: "completed",
			summary: `Finished ${sourceId}`,
		});
	}

	function propose(
		scope: EvolutionScope,
		instruction: string,
		baseRevision: string | null = null,
	): EvolutionCandidate {
		const evidence =
			scope.kind === "global"
				? [observe(`evidence-${instruction}-math`, "math"), observe(`evidence-${instruction}-science`, "science")]
				: [observe(`evidence-${instruction}`, scope.id)];
		return store.propose({
			dimension: "INV",
			scope,
			baseRevision,
			cue: "When comparing alternative implementations",
			instruction,
			evidenceIds: evidence.map(({ id }) => id),
		});
	}

	function config(modelId = "local-deterministic-model"): EvolutionRunConfiguration {
		return {
			runtime: "pi-evals-local-v1",
			model: { provider: "local-faux", id: modelId },
			tools: [{ name: "read", implementation: "fake-read-v1" }],
		};
	}

	function evaluator(implementationHash = "sha256:score-v1") {
		return {
			identity: "deterministic-output-score",
			implementationHash,
			score: ({ baselineOutput, candidateOutput }: { baselineOutput: unknown; candidateOutput: unknown }) => ({
				baseline: (baselineOutput as { score: number }).score,
				candidate: (candidateOutput as { score: number }).score,
			}),
		};
	}

	function expected(testCases: readonly EvolutionSourceCase[]): EvolutionExpectedCase[] {
		return testCases.map(({ caseId, domain, repetition, input }) => ({
			caseId,
			domain,
			repetition,
			inputHash: hashEvolutionValue(input),
		}));
	}

	function sourceCase(
		caseId: string,
		domain: string,
		input: EvolutionSourceCase["input"],
		repetition = 0,
	): EvolutionSourceCase {
		return { caseId, domain, repetition, input };
	}

	function guidanceRevisionBindings(scopes: readonly EvolutionScope[]) {
		const uniqueScopes = new Map(scopes.map((scope) => [evolutionScopeKey(scope), scope] as const));
		return [...uniqueScopes.values()]
			.sort(
				(left, right) =>
					({ global: 0, domain: 1, workflow: 2, run: 3 })[left.kind] -
						{ global: 0, domain: 1, workflow: 2, run: 3 }[right.kind] ||
					evolutionScopeKey(left).localeCompare(evolutionScopeKey(right)),
			)
			.map((scope) => ({ scope, revision: store.snapshot(scope).revision }));
	}

	function acceptWithSeedEvidence(candidate: EvolutionCandidate): string | null {
		const testCases =
			candidate.scope.kind === "global"
				? [
						{ caseId: "seed-math", domain: "math", inputHash: "seed-math-input", repetition: 0 },
						{ caseId: "seed-science", domain: "science", inputHash: "seed-science-input", repetition: 0 },
					]
				: [{ caseId: "seed-domain", domain: candidate.scope.id, inputHash: "seed-domain-input", repetition: 0 }];
		const input: EvolutionEvaluationInput = {
			candidateId: candidate.id,
			baseRevision: candidate.baseRevision,
			configurationHash: "seed-configuration",
			evaluatorHash: "seed-evaluator",
			guidanceRevisions: guidanceRevisionBindings([
				{ kind: "global" },
				...testCases.map(({ domain }) => ({ kind: "domain" as const, id: domain })),
				candidate.scope,
			]),
			expectedCases: testCases,
			cases: testCases.map((testCase, index) => ({
				...testCase,
				baseline: { runId: `seed-${candidate.id}-${index}-baseline`, valid: false, quality: 0.4 },
				candidate: { runId: `seed-${candidate.id}-${index}-candidate`, valid: true, quality: 0.4 },
			})),
		};
		const receipt = store.recordEvaluation(input);
		expect(receipt.eligible).toBe(true);
		const accepted = store.accept(candidate.id, receipt.id, candidate.baseRevision);
		return accepted.revision;
	}

	it("runs paired local trials from isolated captured input and records the exact case/configuration hashes", async () => {
		const candidate = propose(
			{ kind: "domain", id: "math" },
			"Check the final answer against the requested constraints.",
		);
		const input = { prompt: "Solve this", constraints: ["show units"] };
		const cases = [sourceCase("math-1", "math", input)];
		const calls: Array<{ arm: string; prompt: unknown; guidanceIds: (string | null)[] }> = [];
		const receipt = await evaluateEvolutionCandidate({
			store,
			candidateId: candidate.id,
			context: { project: "eval-project", workflowId: "workflow-a", runId: "run-a" },
			expectedCases: expected(cases),
			cases,
			configuration: config(),
			evaluator: evaluator(),
			execute: ({ arm, input: armInput, guidance }) => {
				calls.push({
					arm,
					prompt: (armInput as { prompt: unknown }).prompt,
					guidanceIds: guidance.map(({ candidate: active }) => active?.id ?? null),
				});
				if (arm === "baseline") (armInput as { prompt: string }).prompt = "mutated by baseline";
				runSerial += 1;
				return {
					runId: `local-${runSerial}`,
					valid: true,
					output: { score: arm === "baseline" ? 0.45 : 0.75 },
				};
			},
		});

		expect(calls.map(({ arm }) => arm)).toEqual(["baseline", "candidate"]);
		expect(calls.map(({ prompt }) => prompt)).toEqual(["Solve this", "Solve this"]);
		expect(calls[0]?.guidanceIds).toEqual([]);
		expect(calls[1]?.guidanceIds).toEqual([candidate.id]);
		expect(receipt.expectedCases).toEqual(expected(cases));
		expect(receipt.cases[0]?.inputHash).toBe(hashEvolutionValue(input));
		expect(receipt.cases[0]?.baseline.quality).toBe(0.45);
		expect(receipt.cases[0]?.candidate.quality).toBe(0.75);
		expect(receipt.guidanceRevisions).toHaveLength(4);
		expect(receipt.guidanceRevisions).toEqual(
			expect.arrayContaining([
				{ scope: { kind: "global" }, revision: null },
				{ scope: { kind: "domain", id: "math" }, revision: null },
				{ scope: { kind: "workflow", id: "workflow-a" }, revision: null },
				{ scope: { kind: "run", id: "run-a" }, revision: null },
			]),
		);
		expect(receipt.eligible).toBe(true);
	});

	it("captures evaluator and executor callbacks before either trial can replace them", async () => {
		const candidate = propose({ kind: "domain", id: "math" }, "Keep each trial on the captured evaluator.");
		const testCase = sourceCase("captured-callbacks", "math", { prompt: "compare" });
		const configuration = config();
		const suppliedEvaluator = evaluator();
		const executionSources: string[] = [];
		let options!: EvaluateEvolutionCandidateOptions;
		options = {
			store,
			candidateId: candidate.id,
			context: { project: "eval-project" },
			expectedCases: expected([testCase]),
			cases: [testCase],
			configuration,
			evaluator: suppliedEvaluator,
			execute: ({ arm }) => {
				executionSources.push(`original:${arm}`);
				if (arm === "baseline") {
					configuration.model.id = "mutated-model-after-baseline";
					suppliedEvaluator.score = () => ({ baseline: 0.99, candidate: 0.01 });
					options.execute = ({ arm: replacementArm }) => {
						executionSources.push(`replacement:${replacementArm}`);
						return {
							runId: `replacement-${replacementArm}`,
							valid: true,
							output: { score: replacementArm === "baseline" ? 0.2 : 0.8 },
						};
					};
				}
				runSerial += 1;
				return {
					runId: `captured-${runSerial}`,
					valid: true,
					output: { score: arm === "baseline" ? 0.2 : 0.8 },
				};
			},
		};
		const receipt = await evaluateEvolutionCandidate(options);
		const reference = await evaluateEvolutionCandidate({
			store,
			candidateId: candidate.id,
			context: { project: "eval-project" },
			expectedCases: expected([testCase]),
			cases: [testCase],
			configuration: config(),
			evaluator: evaluator(),
			execute: ({ arm }) => {
				runSerial += 1;
				return {
					runId: `reference-${runSerial}`,
					valid: true,
					output: { score: arm === "baseline" ? 0.2 : 0.8 },
				};
			},
		});

		expect(executionSources).toEqual(["original:baseline", "original:candidate"]);
		expect(receipt.cases[0]?.baseline.runId).toBe("captured-1");
		expect(receipt.cases[0]?.candidate.runId).toBe("captured-2");
		expect(receipt.cases[0]?.baseline.quality).toBe(0.2);
		expect(receipt.cases[0]?.candidate.quality).toBe(0.8);
		expect(receipt.configurationHash).toBe(reference.configurationHash);
	});

	it("changes receipt identity when the input bytes or explicit model identity changes", async () => {
		const candidate = propose({ kind: "domain", id: "math" }, "Preserve the user's requested units.");
		const firstCase = sourceCase("math-identity", "math", { prompt: "one" });
		const secondCase = sourceCase("math-identity", "math", { prompt: "two" });
		const run = (testCase: EvolutionSourceCase, modelId: string) =>
			evaluateEvolutionCandidate({
				store,
				candidateId: candidate.id,
				context: { project: "eval-project" },
				expectedCases: expected([testCase]),
				cases: [testCase],
				configuration: config(modelId),
				evaluator: evaluator(),
				execute: ({ arm }) => {
					runSerial += 1;
					return {
						runId: `identity-${runSerial}`,
						valid: true,
						output: { score: arm === "baseline" ? 0.2 : 0.7 },
					};
				},
			});
		const first = await run(firstCase, "model-a");
		const changedInput = await run(secondCase, "model-a");
		const changedModel = await run(secondCase, "model-b");
		const changedEvaluator = await evaluateEvolutionCandidate({
			store,
			candidateId: candidate.id,
			context: { project: "eval-project" },
			expectedCases: expected([secondCase]),
			cases: [secondCase],
			configuration: config("model-b"),
			evaluator: evaluator("sha256:score-v2"),
			execute: ({ arm }) => {
				runSerial += 1;
				return {
					runId: `evaluator-identity-${runSerial}`,
					valid: true,
					output: { score: arm === "baseline" ? 0.2 : 0.7 },
				};
			},
		});

		expect(first.cases[0]?.inputHash).not.toBe(changedInput.cases[0]?.inputHash);
		expect(first.id).not.toBe(changedInput.id);
		expect(changedInput.configurationHash).not.toBe(changedModel.configurationHash);
		expect(changedInput.id).not.toBe(changedModel.id);
		expect(changedModel.evaluatorHash).not.toBe(changedEvaluator.evaluatorHash);
		expect(changedModel.id).not.toBe(changedEvaluator.id);
	});

	it("rejects an input whose captured bytes differ from the frozen expected hash before running", async () => {
		const candidate = propose({ kind: "domain", id: "math" }, "Keep calculations auditable.");
		let executions = 0;
		await expect(
			evaluateEvolutionCandidate({
				store,
				candidateId: candidate.id,
				context: { project: "eval-project" },
				expectedCases: [
					{ caseId: "stale", domain: "math", repetition: 0, inputHash: hashEvolutionValue({ prompt: "old" }) },
				],
				cases: [sourceCase("stale", "math", { prompt: "new" })],
				configuration: config(),
				evaluator: evaluator(),
				execute: () => {
					executions += 1;
					return { runId: "should-not-run", valid: true, output: { score: 1 } };
				},
			}),
		).rejects.toThrow(/do not match the frozen expected input hash/);
		expect(executions).toBe(0);
	});

	it("retains executor failures and null scores as visible ineligible evidence", async () => {
		const candidate = propose({ kind: "domain", id: "math" }, "Report uncertainty instead of guessing.");
		const testCase = sourceCase("failed", "math", { prompt: "uncertain" });
		const receipt = await evaluateEvolutionCandidate({
			store,
			candidateId: candidate.id,
			context: { project: "eval-project" },
			expectedCases: expected([testCase]),
			cases: [testCase],
			configuration: config(),
			evaluator: evaluator(),
			execute: ({ arm }) => {
				if (arm === "baseline") throw new Error("local fixture unavailable");
				return {
					runId: "candidate-failed-test",
					valid: false,
					output: { score: 0.9 },
					error: "task assertion failed",
				};
			},
		});

		expect(receipt.eligible).toBe(false);
		expect(receipt.cases[0]?.baseline.error).toMatch(/local fixture unavailable/);
		expect(receipt.cases[0]?.baseline.quality).toBeNull();
		expect(receipt.cases[0]?.candidate.error).toBe("task assertion failed");
		expect(receipt.cases[0]?.candidate.quality).toBeNull();
		expect(receipt.reasons.join(" ")).toMatch(/reported an error|finite quality score|invalid/);
	});

	it("keeps undeclared execution coverage missing instead of fabricating a second case", async () => {
		const candidate = propose({ kind: "domain", id: "math" }, "Check each requested subproblem.");
		const first = sourceCase("math-a", "math", { prompt: "a" });
		const missing = sourceCase("math-b", "math", { prompt: "b" });
		const receipt = await evaluateEvolutionCandidate({
			store,
			candidateId: candidate.id,
			context: { project: "eval-project" },
			expectedCases: expected([first, missing]),
			cases: [first],
			configuration: config(),
			evaluator: evaluator(),
			execute: ({ arm }) => {
				runSerial += 1;
				return { runId: `coverage-${runSerial}`, valid: true, output: { score: arm === "baseline" ? 0.4 : 0.6 } };
			},
		});

		expect(receipt.expectedCases).toHaveLength(2);
		expect(receipt.cases).toHaveLength(1);
		expect(receipt.eligible).toBe(false);
		expect(receipt.reasons.join(" ")).toMatch(/missing expected cases/);
	});

	it("freezes common accepted guidance, replaces only the candidate scope, and accepts retrievable evidence", async () => {
		const global = propose({ kind: "global" }, "List assumptions before changing shared behavior.");
		acceptWithSeedEvidence(global);
		const previousMath = propose({ kind: "domain", id: "math" }, "Check arithmetic once.");
		const mathRevision = acceptWithSeedEvidence(previousMath);
		const candidate = propose({ kind: "domain", id: "math" }, "Check arithmetic twice.", mathRevision);
		const testCase = sourceCase("math-guidance", "math", { prompt: "2 + 2" });
		const seen = new Map<string, readonly EvolutionSnapshot[]>();
		const receipt = await evaluateEvolutionCandidate({
			store,
			candidateId: candidate.id,
			context: { project: "eval-project" },
			expectedCases: expected([testCase]),
			cases: [testCase],
			configuration: config(),
			evaluator: evaluator(),
			execute: ({ arm, guidance }) => {
				seen.set(arm, guidance);
				runSerial += 1;
				return { runId: `guidance-${runSerial}`, valid: true, output: { score: arm === "baseline" ? 0.4 : 0.8 } };
			},
		});

		expect(receipt.eligible).toBe(true);
		const baselineLayers = seen.get("baseline") ?? [];
		const candidateLayers = seen.get("candidate") ?? [];
		expect(baselineLayers.map(({ candidate: active }) => active?.id)).toEqual([global.id, previousMath.id]);
		expect(candidateLayers.map(({ candidate: active }) => active?.id)).toEqual([global.id, candidate.id]);
		expect(candidateLayers[0]?.candidate).toEqual(baselineLayers[0]?.candidate);
		expect(renderEvolutionGuidance(candidateLayers)).toContain("Check arithmetic twice.");
		expect(renderEvolutionGuidance(candidateLayers)).not.toContain("Check arithmetic once.");

		const accepted = store.accept(candidate.id, receipt.id, mathRevision);
		const retrieved = store.guidance({ project: "eval-project", domain: "math" });
		expect(accepted.candidate?.id).toBe(candidate.id);
		expect(retrieved.map(({ candidate: active }) => active?.id)).toEqual([global.id, candidate.id]);
		const piHarness = createEvolutionPiCodingAgentHarness({
			model: { provider: "local-faux", id: "explicit-offline-model" },
			thinkingLevel: "off",
			acceptedGuidance: [retrieved[0]!, retrieved[1]!],
			candidate,
			arm: "candidate",
		});
		expect(piHarness).toBeDefined();
	});

	it("preserves trials while a changed candidate-scope head invalidates the evaluation receipt", async () => {
		const previous = propose({ kind: "domain", id: "math" }, "Use one check.");
		const oldRevision = acceptWithSeedEvidence(previous);
		const candidate = propose({ kind: "domain", id: "math" }, "Use two independent checks.", oldRevision);
		const testCase = sourceCase("stale-head", "math", { prompt: "check" });
		let revoked = false;
		const receipt = await evaluateEvolutionCandidate({
			store,
			candidateId: candidate.id,
			context: { project: "eval-project" },
			expectedCases: expected([testCase]),
			cases: [testCase],
			configuration: config(),
			evaluator: evaluator(),
			execute: ({ arm }) => {
				if (!revoked) {
					store.revoke(candidate.scope, oldRevision);
					revoked = true;
				}
				runSerial += 1;
				return { runId: `stale-head-${runSerial}`, valid: true, output: { score: arm === "baseline" ? 0.4 : 0.8 } };
			},
		});

		expect(receipt.eligible).toBe(false);
		expect(receipt.reasons.join(" ")).toMatch(/revision/i);
		expect(receipt.cases[0]?.baseline.valid).toBe(true);
		expect(receipt.cases[0]?.candidate.valid).toBe(true);
		expect(receipt.cases[0]?.baseline.error).toBeUndefined();
		expect(receipt.cases[0]?.candidate.error).toBeUndefined();
	});

	it("pins inactive cross-scope revisions and preserves trials when shared guidance changes during execution", async () => {
		const global = propose({ kind: "global" }, "Keep shared assumptions explicit.");
		const globalRevision = acceptWithSeedEvidence(global);
		if (globalRevision === null) throw new Error("Global seed evaluation did not produce an accepted revision");
		const candidate = propose({ kind: "domain", id: "math" }, "Check the domain-specific result twice.");
		const testCase = sourceCase("cross-scope-drift", "math", { prompt: "check" });
		let revoked = false;
		const receipt = await evaluateEvolutionCandidate({
			store,
			candidateId: candidate.id,
			context: { project: "eval-project" },
			expectedCases: expected([testCase]),
			cases: [testCase],
			configuration: config(),
			evaluator: evaluator(),
			execute: ({ arm }) => {
				if (!revoked) {
					store.revoke(global.scope, globalRevision);
					revoked = true;
				}
				runSerial += 1;
				return {
					runId: `cross-scope-drift-${runSerial}`,
					valid: true,
					output: { score: arm === "baseline" ? 0.4 : 0.8 },
				};
			},
		});

		expect(receipt.guidanceRevisions).toHaveLength(2);
		expect(receipt.guidanceRevisions).toEqual(
			expect.arrayContaining([
				{ scope: { kind: "global" }, revision: globalRevision },
				{ scope: { kind: "domain", id: "math" }, revision: null },
			]),
		);
		expect(receipt.eligible).toBe(false);
		expect(receipt.reasons.join(" ")).toMatch(/guidance revision/i);
		expect(receipt.cases[0]?.baseline.valid).toBe(true);
		expect(receipt.cases[0]?.candidate.valid).toBe(true);
		expect(receipt.cases[0]?.baseline.error).toBeUndefined();
		expect(receipt.cases[0]?.candidate.error).toBeUndefined();
		const afterRevocation = await evaluateEvolutionCandidate({
			store,
			candidateId: candidate.id,
			context: { project: "eval-project" },
			expectedCases: expected([testCase]),
			cases: [testCase],
			configuration: config(),
			evaluator: evaluator(),
			execute: ({ arm }) => {
				runSerial += 1;
				return {
					runId: `cross-scope-after-revoke-${runSerial}`,
					valid: true,
					output: { score: arm === "baseline" ? 0.4 : 0.8 },
				};
			},
		});
		expect(afterRevocation.eligible).toBe(true);
		expect(afterRevocation.configurationHash).not.toBe(receipt.configurationHash);
	});

	it("keeps the native Pi helper explicit and uses the shared scope replacement", () => {
		const previous = propose({ kind: "domain", id: "math" }, "Old instruction.");
		acceptWithSeedEvidence(previous);
		const candidate = propose(
			{ kind: "domain", id: "math" },
			"New instruction.",
			store.snapshot(previous.scope).revision,
		);
		const accepted = store.guidance({ project: "eval-project", domain: "math" });
		const baseline = evolutionGuidanceForArm(accepted, candidate, "baseline");
		const treatment = evolutionGuidanceForArm(accepted, candidate, "candidate");
		expect(baseline.map(({ candidate: active }) => active?.id)).toEqual([previous.id]);
		expect(treatment.map(({ candidate: active }) => active?.id)).toEqual([candidate.id]);
		const invalidOptions = {
			model: undefined,
			acceptedGuidance: accepted,
			candidate,
			arm: "candidate",
		} as unknown as EvolutionPiCodingAgentHarnessOptions;
		expect(() => createEvolutionPiCodingAgentHarness(invalidOptions)).toThrow(/model.provider/);
		const invalidThinkingOptions = {
			model: { provider: "local-faux", id: "explicit-offline-model" },
			thinkingLevel: undefined,
			acceptedGuidance: accepted,
			candidate,
			arm: "candidate",
		} as unknown as EvolutionPiCodingAgentHarnessOptions;
		expect(() => createEvolutionPiCodingAgentHarness(invalidThinkingOptions)).toThrow(/thinkingLevel/);
	});
});
