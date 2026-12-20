import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	EvolutionStore,
	evolutionScopeKey,
	hashEvolutionValue,
} from "../../coding-agent/src/core/harness-evolution/store.ts";
import type {
	EvolutionCandidate,
	EvolutionCandidateInput,
} from "../../coding-agent/src/core/harness-evolution/types.ts";
import type {
	EvolutionExpectedCase,
	EvolutionRunConfiguration,
	EvolutionSourceCase,
} from "../src/harness-evolution.ts";
import { searchHarnessEvolution } from "../src/harness-evolution-search.ts";

describe("bounded harness evolution search", () => {
	let directory = "";
	let store: EvolutionStore;

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "pi-evals-harness-evolution-search-"));
		store = new EvolutionStore(join(directory, "evolution.sqlite"));
	});

	afterEach(() => {
		store.close();
		rmSync(directory, { recursive: true, force: true });
	});

	function observe(id: string, domain = "math", workflowId?: string) {
		return store.observe({
			source: { kind: "feedback", id },
			context: { project: "search-project", domain, ...(workflowId ? { workflowId } : {}) },
			inputHash: hashEvolutionValue({ id }),
			configurationHash: "search-observation-config",
			outcome: "feedback",
			summary: `Search evidence ${id}`,
		});
	}

	function propose(instruction: string, domain = "math", workflowId?: string): EvolutionCandidate {
		const evidence = observe(`evidence-${domain}-${instruction}`, domain, workflowId);
		return store.propose({
			dimension: "INV",
			scope: { kind: "domain", id: domain },
			baseRevision: store.snapshot({ kind: "domain", id: domain }).revision,
			cue: "When solving a constrained task",
			instruction,
			evidenceIds: [evidence.id],
		});
	}

	function configuration(): EvolutionRunConfiguration {
		return {
			runtime: "local-search-test-v1",
			model: { provider: "local-faux", id: "deterministic-model" },
			thinkingLevel: "off",
			tools: [],
		};
	}

	const evaluator = {
		identity: "search-output-score",
		implementationHash: "sha256:search-score-v1",
		score: ({ baselineOutput, candidateOutput }: { baselineOutput: unknown; candidateOutput: unknown }) => ({
			baseline: (baselineOutput as { score: number }).score,
			candidate: (candidateOutput as { score: number }).score,
		}),
	};

	function sourceCase(caseId: string, input: EvolutionSourceCase["input"]): EvolutionSourceCase {
		return { caseId, domain: "math", repetition: 0, input };
	}

	function caseSet(caseValue: EvolutionSourceCase) {
		return {
			expectedCases: [
				{
					caseId: caseValue.caseId,
					domain: caseValue.domain,
					repetition: caseValue.repetition,
					inputHash: hashEvolutionValue(caseValue.input),
				} satisfies EvolutionExpectedCase,
			],
			cases: [caseValue],
		};
	}

	function runOptions(candidateIds: string[], execute: Parameters<typeof searchHarnessEvolution>[0]["execute"]) {
		return {
			store,
			candidateIds,
			context: { project: "search-project" },
			probe: caseSet(sourceCase("probe-case", { question: "known probe input" })),
			qualification: caseSet(sourceCase("qualification-case", { question: "held-out qualification input" })),
			configuration: configuration(),
			evaluator,
			execute,
		};
	}

	function inputFrom(candidate: EvolutionCandidate, evidenceIds = candidate.evidenceIds): EvolutionCandidateInput {
		return {
			dimension: candidate.dimension,
			scope: candidate.scope,
			baseRevision: candidate.baseRevision,
			cue: candidate.cue,
			instruction: candidate.instruction,
			evidenceIds: [...evidenceIds],
			...(candidate.applicability === undefined ? {} : { applicability: candidate.applicability }),
		};
	}

	it("refines after a failed probe, exposes its receipt, and qualifies only the refined candidate", async () => {
		const original = propose("candidate A");
		const caseIds: string[] = [];
		let refinementCalls = 0;
		const result = await searchHarnessEvolution({
			...runOptions([original.id], ({ arm, candidate, case: testCase }) => {
				caseIds.push(testCase.caseId);
				if (candidate.instruction === original.instruction && arm === "candidate") {
					return { runId: "failed-original", valid: false, error: "tool execution failed" };
				}
				return {
					runId: `${candidate.instruction}-${testCase.caseId}-${arm}`,
					valid: true,
					output: { score: arm === "baseline" ? 0.4 : 0.8 },
				};
			}),
			maxCandidates: 2,
			refine: (request) => {
				refinementCalls += 1;
				expect(request.probes).toHaveLength(1);
				expect(request.latestProbe).toBe(request.probes[0]);
				expect(request.latestProbe.receipt.eligible).toBe(false);
				expect(request.latestProbe.receipt.cases[0]?.candidate.error).toMatch(/tool execution failed/i);
				expect(request.evidenceIds).toEqual(original.evidenceIds);
				return {
					dimension: request.dimension,
					scope: request.scope,
					baseRevision: request.baseRevision,
					cue: "After a failed attempt",
					instruction: "refined positive candidate",
					evidenceIds: [...request.evidenceIds],
				};
			},
		});

		expect(refinementCalls).toBe(1);
		expect(result.probes.map(({ source, parentCandidateId }) => [source, parentCandidateId])).toEqual([
			["candidate", undefined],
			["refined", original.id],
		]);
		expect(result.probes[0]?.receipt.cases[0]?.candidate.error).toMatch(/tool execution failed/i);
		expect(result.qualification?.candidate.id).toBe(result.probes[1]?.candidate.id);
		expect(result.qualification?.receipt.purpose).toBe("qualification");
		expect(result.candidate?.id).toBe(result.probes[1]?.candidate.id);
		expect(caseIds).toEqual([
			"probe-case",
			"probe-case",
			"probe-case",
			"probe-case",
			"qualification-case",
			"qualification-case",
		]);
	});

	it("continues all-negative refinement to maxCandidates without running qualification", async () => {
		const original = propose("candidate A");
		let refinements = 0;
		let qualificationRuns = 0;
		const result = await searchHarnessEvolution({
			...runOptions([original.id], ({ arm, candidate, case: testCase }) => {
				if (testCase.caseId === "qualification-case") qualificationRuns += 1;
				return {
					runId: `${candidate.id}-${testCase.caseId}-${arm}`,
					valid: true,
					output: { score: arm === "baseline" ? 0.6 : 0.4 },
				};
			}),
			maxCandidates: 3,
			refine: (request) => {
				refinements += 1;
				return {
					dimension: request.dimension,
					scope: request.scope,
					baseRevision: request.baseRevision,
					cue: "Try another bounded variant",
					instruction: `negative variant ${request.probes.length}`,
					evidenceIds: [...request.evidenceIds],
				};
			},
		});

		expect(refinements).toBe(2);
		expect(result.probes).toHaveLength(3);
		expect(result.probes.every(({ meanGain }) => meanGain !== null && Math.abs(meanGain + 0.2) < 1e-12)).toBe(true);
		expect(result.qualification).toBeUndefined();
		expect(qualificationRuns).toBe(0);
	});

	it("retains an unknown score for the refinement callback and stops when it returns null", async () => {
		const original = propose("unknown candidate");
		let observedUnknown = false;
		const result = await searchHarnessEvolution({
			...runOptions([original.id], ({ arm, candidate, case: testCase }) => ({
				runId: `${candidate.id}-${testCase.caseId}-${arm}`,
				valid: true,
				output: arm === "baseline" ? { score: 0.4 } : null,
			})),
			refine: (request) => {
				observedUnknown = request.probes.length === 1 && request.latestProbe.meanGain === null;
				expect(request.latestProbe.receipt.cases[0]?.candidate.quality).toBeNull();
				return null;
			},
		});

		expect(observedUnknown).toBe(true);
		expect(result.probes).toHaveLength(1);
		expect(result.probes[0]?.meanGain).toBeNull();
		expect(result.qualification).toBeUndefined();
	});

	it("stops without rerunning a candidate returned by refinement", async () => {
		const original = propose("same candidate");
		let executions = 0;
		let refinements = 0;
		const result = await searchHarnessEvolution({
			...runOptions([original.id], ({ arm, candidate, case: testCase }) => {
				executions += 1;
				return {
					runId: `${candidate.id}-${testCase.caseId}-${arm}`,
					valid: true,
					output: { score: arm === "baseline" ? 0.5 : 0.4 },
				};
			}),
			maxCandidates: 3,
			refine: () => {
				refinements += 1;
				return inputFrom(original);
			},
		});

		expect(refinements).toBe(1);
		expect(executions).toBe(2);
		expect(result.probes).toHaveLength(1);
		expect(result.qualification).toBeUndefined();
	});

	it.each(["scope", "evidence union"] as const)(
		"rejects a refined candidate that changes the original %s",
		async (name) => {
			const candidate = propose(`tamper ${name}`);
			const authored = inputFrom(candidate);
			if (name === "scope") authored.scope = { kind: "domain", id: "science" };
			else authored.evidenceIds = ["tampered-evidence"];
			await expect(
				searchHarnessEvolution({
					...runOptions([candidate.id], ({ arm, candidate: active, case: testCase }) => ({
						runId: `${active.id}-${testCase.caseId}-${arm}`,
						valid: true,
						output: { score: arm === "baseline" ? 0.5 : 0.4 },
					})),
					maxCandidates: 2,
					refine: () => authored,
				}),
			).rejects.toThrow(
				new RegExp(
					name === "scope"
						? "Refined candidate changed scope"
						: "Refined candidate evidenceIds must exactly match",
					"i",
				),
			);
		},
	);

	it("rejects compose and refine together before the first execution", async () => {
		const candidate = propose("mutually exclusive callbacks");
		let executions = 0;
		await expect(
			searchHarnessEvolution({
				...runOptions([candidate.id], () => {
					executions += 1;
					return { runId: `run-${executions}`, valid: true, output: { score: 1 } };
				}),
				compose: () => inputFrom(candidate),
				refine: () => null,
			}),
		).rejects.toThrow(/compose and refine cannot be combined/i);
		expect(executions).toBe(0);
	});

	it("does not expand when the best eligible gain already exceeds the configured threshold", async () => {
		const candidate = propose("above threshold");
		let refinements = 0;
		let qualificationRuns = 0;
		const result = await searchHarnessEvolution({
			...runOptions([candidate.id], ({ arm, candidate: active, case: testCase }) => {
				if (testCase.caseId === "qualification-case") qualificationRuns += 1;
				return {
					runId: `${active.id}-${testCase.caseId}-${arm}`,
					valid: true,
					output: { score: arm === "baseline" ? 0.4 : 0.55 },
				};
			}),
			minimumProbeGain: 0.1,
			refine: () => {
				refinements += 1;
				return null;
			},
		});

		expect(result.probes[0]?.meanGain).toBeCloseTo(0.15);
		expect(refinements).toBe(0);
		expect(qualificationRuns).toBe(2);
		expect(result.qualification?.passed).toBe(true);
	});

	it("freezes refinement inputs and keeps captured configuration, probe, and holdout inputs intact", async () => {
		const candidate = propose("negative candidate");
		const mutableOptions = {
			...runOptions([candidate.id], () => {
				throw new Error("search must use the captured executor");
			}),
			evaluator: { ...evaluator },
		};
		let configIdentity = "";
		let refinementCalls = 0;
		const observedInputs: unknown[] = [];
		const result = await searchHarnessEvolution({
			...mutableOptions,
			execute: ({ arm, candidate: active, case: testCase, input, configuration: capturedConfiguration }) => {
				configIdentity = capturedConfiguration.model.id;
				observedInputs.push(input);
				return {
					runId: `${active.id}-${testCase.caseId}-${arm}`,
					valid: true,
					output: {
						score: arm === "baseline" ? 0.6 : active.instruction === candidate.instruction ? 0.4 : 0.8,
					},
				};
			},
			maxCandidates: 2,
			refine: (request) => {
				refinementCalls += 1;
				expect(Object.isFrozen(request)).toBe(true);
				expect(Object.isFrozen(request.scope)).toBe(true);
				expect(Object.isFrozen(request.evidenceIds)).toBe(true);
				expect(Object.isFrozen(request.probes[0]?.receipt)).toBe(true);
				expect(Reflect.set(request.scope, "id", "science")).toBe(false);
				expect(Reflect.set(request.evidenceIds, "0", "tampered-evidence")).toBe(false);
				expect(Reflect.set(request.probes[0]!.receipt, "eligible", true)).toBe(false);
				(mutableOptions.configuration.model as { id: string }).id = "tampered-model";
				(mutableOptions.probe.cases[0]!.input as { question: string }).question = "tampered probe";
				(mutableOptions.qualification.cases[0]!.input as { question: string }).question = "tampered holdout";
				mutableOptions.evaluator.identity = "tampered-evaluator";
				mutableOptions.evaluator.implementationHash = "sha256:tampered-evaluator";
				mutableOptions.evaluator.score = () => {
					throw new Error("search must use the captured rubric");
				};
				return {
					dimension: request.dimension,
					scope: request.scope,
					baseRevision: request.baseRevision,
					cue: "After a negative result",
					instruction: "refined positive",
					evidenceIds: [...request.evidenceIds],
				};
			},
		});

		expect(refinementCalls).toBe(1);
		expect(result.probes).toHaveLength(2);
		expect(configIdentity).toBe("deterministic-model");
		expect(observedInputs).toEqual([
			{ question: "known probe input" },
			{ question: "known probe input" },
			{ question: "known probe input" },
			{ question: "known probe input" },
			{ question: "held-out qualification input" },
			{ question: "held-out qualification input" },
		]);
		expect(result.probes[0]?.receipt.evaluatorHash).toBe(result.probes[1]?.receipt.evaluatorHash);
		expect(result.probes[0]?.receipt.configurationHash).toBe(result.probes[1]?.receipt.configurationHash);
		expect(result.qualification?.receipt.expectedCases[0]?.inputHash).toBe(
			hashEvolutionValue({ question: "held-out qualification input" }),
		);
		expect(result.qualification?.passed).toBe(true);
	});

	it("stops refinement when a pinned guidance revision drifts inside the callback", async () => {
		const scope = { kind: "domain", id: "math" } as const;
		const acceptedEvidence = observe("accepted-guidance-evidence");
		const accepted = store.propose({
			dimension: "INV",
			scope,
			baseRevision: null,
			cue: "Existing accepted guidance",
			instruction: "Use a proven strategy.",
			evidenceIds: [acceptedEvidence.id],
		});
		const seedCase = sourceCase("accepted-seed", { question: "seed input" });
		const seedExpected: EvolutionExpectedCase[] = [
			{
				caseId: seedCase.caseId,
				domain: seedCase.domain,
				repetition: 0,
				inputHash: hashEvolutionValue(seedCase.input),
			},
		];
		const seedReceipt = store.recordEvaluation({
			candidateId: accepted.id,
			baseRevision: null,
			configurationHash: "accepted-seed-config",
			evaluatorHash: "accepted-seed-evaluator",
			guidanceRevisions: [
				{ scope, revision: null },
				{ scope: { kind: "global" }, revision: null },
			],
			expectedCases: seedExpected,
			cases: seedExpected.map((testCase) => ({
				...testCase,
				baseline: { runId: "accepted-seed-baseline", valid: true, quality: 0.4 },
				candidate: { runId: "accepted-seed-candidate", valid: true, quality: 0.6 },
			})),
		});
		const acceptedRevision = store.accept(accepted.id, seedReceipt.id, null).revision;
		const candidate = store.propose({
			dimension: "INV",
			scope,
			baseRevision: acceptedRevision,
			cue: "A new candidate",
			instruction: "Try a different approach.",
			evidenceIds: [acceptedEvidence.id],
		});
		let qualificationRuns = 0;
		const result = await searchHarnessEvolution({
			...runOptions([candidate.id], ({ arm, candidate: active, case: testCase }) => {
				if (testCase.caseId === "qualification-case") qualificationRuns += 1;
				return {
					runId: `${active.id}-${testCase.caseId}-${arm}`,
					valid: true,
					output: { score: arm === "baseline" ? 0.6 : 0.4 },
				};
			}),
			maxCandidates: 2,
			refine: () => {
				store.revoke(scope, acceptedRevision);
				return inputFrom(candidate);
			},
		});

		expect(result.probes).toHaveLength(1);
		expect(result.stoppedReason).toMatch(/guidance changed during search/i);
		expect(result.qualification).toBeUndefined();
		expect(qualificationRuns).toBe(0);
	});

	it("reserves every possible refinement probe in maxTrials preflight", async () => {
		const candidate = propose("preflight candidate");
		let executions = 0;
		const options = {
			...runOptions([candidate.id], () => {
				executions += 1;
				return { runId: `run-${executions}`, valid: true, output: { score: 1 } };
			}),
			maxCandidates: 3,
			maxTrials: 7,
			refine: () => null,
		};

		await expect(searchHarnessEvolution(options)).rejects.toThrow(/requires 8 paired-arm trials/i);
		expect(executions).toBe(0);
	});

	it("ranks eligible probes, tests a complete evidence-union composition, then qualifies only the best without accepting it", async () => {
		const first = propose("candidate A");
		const second = propose("candidate B");
		const gains: Record<string, number> = { "candidate A": 0.1, "candidate B": 0.2, "complete composition": 0.35 };
		const receiptPurposes: Array<string | undefined> = [];
		const mutableOptions = runOptions([first.id, second.id], () => {
			throw new Error("search must use the captured executor");
		});
		const originalProbeInputHash = mutableOptions.probe.expectedCases[0]!.inputHash;
		const originalQualificationInputHash = mutableOptions.qualification.expectedCases[0]!.inputHash;
		let mutatedInputs = false;
		const observedProbeInputs: unknown[] = [];
		const observedQualificationInputs: unknown[] = [];
		const result = await searchHarnessEvolution({
			...mutableOptions,
			execute: ({ arm, candidate, case: testCase, input, configuration: runConfiguration, context }) => {
				if (!mutatedInputs && testCase.caseId === "probe-case" && arm === "baseline") {
					mutatedInputs = true;
					(mutableOptions.configuration.tools as { changed: boolean }[]).push({ changed: true });
					(mutableOptions.context as { project: string }).project = "mutated-project";
					(mutableOptions.probe.cases[0]!.input as { question: string }).question = "mutated probe input";
					mutableOptions.probe.expectedCases[0]!.inputHash = hashEvolutionValue({
						question: "mutated probe input",
					});
					(mutableOptions.qualification.cases[0]!.input as { question: string }).question =
						"mutated holdout input";
					mutableOptions.qualification.expectedCases[0]!.inputHash = hashEvolutionValue({
						question: "mutated holdout input",
					});
				}
				if (testCase.caseId === "probe-case") observedProbeInputs.push(input);
				if (testCase.caseId === "qualification-case") observedQualificationInputs.push(input);
				expect(runConfiguration.tools).toEqual([]);
				expect(context.project).toBe("search-project");
				return {
					runId: `${candidate.id}-${testCase.caseId}-${arm}`,
					valid: true,
					output: {
						score:
							arm === "baseline"
								? 0.4
								: 0.4 +
									(gains[candidate.instruction] ?? 0) * (testCase.caseId === "qualification-case" ? 0.5 : 1),
					},
				};
			},
			maxCandidates: 3,
			compose: (request): EvolutionCandidateInput => {
				const { scope, dimension, baseRevision, winners, evidenceIds } = request;
				expect(Object.isFrozen(request)).toBe(true);
				expect(Object.isFrozen(scope)).toBe(true);
				expect(Object.isFrozen(winners)).toBe(true);
				expect(Object.isFrozen(winners[0])).toBe(true);
				expect(Object.isFrozen(winners[0]!.candidate)).toBe(true);
				expect(winners[0]!.candidate).not.toBe(second);
				expect(Reflect.set(winners[0]!.candidate, "instruction", "changed by composer")).toBe(false);
				expect(Reflect.set(scope, "id", "science")).toBe(false);
				expect(Reflect.set(evidenceIds, "0", "changed-evidence")).toBe(false);
				expect(winners.map(({ candidate }) => candidate.instruction)).toEqual(["candidate B", "candidate A"]);
				expect(evidenceIds).toEqual([second.evidenceIds[0], first.evidenceIds[0]]);
				return {
					dimension,
					scope,
					baseRevision,
					cue: "When a full replacement is needed",
					instruction: "complete composition",
					evidenceIds: [...evidenceIds],
				};
			},
		});
		receiptPurposes.push(...result.probes.map(({ receipt }) => receipt.purpose));
		if (result.qualification) receiptPurposes.push(result.qualification.receipt.purpose);

		expect(result.probes).toHaveLength(3);
		expect(receiptPurposes).toEqual(["probe", "probe", "probe", "qualification"]);
		expect(result.rankedProbeCandidateIds).toEqual([result.probes[2]!.candidate.id, second.id, first.id]);
		expect(result.qualification?.candidate.id).toBe(result.probes[2]!.candidate.id);
		expect(result.qualification?.receipt.eligible).toBe(true);
		expect(result.qualification?.meanGain).toBeCloseTo(0.175);
		expect(result.qualification?.passed).toBe(true);
		expect(result.candidate?.id).toBe(result.probes[2]!.candidate.id);
		expect(observedProbeInputs).toEqual(Array.from({ length: 6 }, () => ({ question: "known probe input" })));
		expect(observedQualificationInputs).toEqual([
			{ question: "held-out qualification input" },
			{ question: "held-out qualification input" },
		]);
		expect(result.qualification?.receipt.expectedCases[0]?.inputHash).toBe(originalQualificationInputHash);
		expect(result.probes[0]?.receipt.expectedCases[0]?.inputHash).toBe(originalProbeInputHash);
		expect(store.snapshot({ kind: "domain", id: "math" }).revision).toBeNull();
	});

	it("retains ineligible probe receipts and skips qualification when there is no measurable winner", async () => {
		const first = propose("candidate A");
		const second = propose("candidate B");
		const result = await searchHarnessEvolution({
			...runOptions([first.id, second.id], ({ arm, candidate, case: testCase }) => ({
				runId: `${candidate.id}-${testCase.caseId}-${arm}`,
				valid: arm === "baseline",
				output: { score: 0.4 },
			})),
		});

		expect(result.probes).toHaveLength(2);
		expect(result.probes.every(({ receipt }) => !receipt.eligible)).toBe(true);
		expect(result.probes.every(({ receipt }) => receipt.purpose === "probe")).toBe(true);
		expect(result.rankedProbeCandidateIds).toEqual([]);
		expect(result.qualification).toBeUndefined();
		expect(result.candidate).toBeUndefined();
	});

	it.each([
		{
			name: "case IDs",
			qualification: caseSet(sourceCase("probe-case", { question: "different held-out input" })),
		},
		{
			name: "input hashes",
			qualification: caseSet(sourceCase("different-case", { question: "known probe input" })),
		},
	])("rejects overlapping $name before any trial", async ({ qualification }) => {
		const candidate = propose("candidate A");
		let executions = 0;
		await expect(
			searchHarnessEvolution({
				...runOptions([candidate.id], () => {
					executions += 1;
					return { runId: `run-${executions}`, valid: true, output: { score: 1 } };
				}),
				qualification,
			}),
		).rejects.toThrow(/overlap/i);
		expect(executions).toBe(0);
	});

	it("rejects candidate budgets and mixed proposal scopes during preflight", async () => {
		const mathCandidate = propose("candidate A");
		const secondMathCandidate = propose("candidate B");
		const scienceCandidate = propose("candidate B", "science");
		let executions = 0;
		const execute = () => {
			executions += 1;
			return { runId: `run-${executions}`, valid: true, output: { score: 1 } };
		};

		await expect(
			searchHarnessEvolution({
				...runOptions([mathCandidate.id, mathCandidate.id], execute),
			}),
		).rejects.toThrow(/duplicates/i);
		await expect(
			searchHarnessEvolution({
				...runOptions([mathCandidate.id, scienceCandidate.id], execute),
			}),
		).rejects.toThrow(/same scope/i);
		await expect(
			searchHarnessEvolution({
				...runOptions([mathCandidate.id, secondMathCandidate.id], execute),
				maxCandidates: 1,
			}),
		).rejects.toThrow(/exceeds maxCandidates/i);
		await expect(
			searchHarnessEvolution({
				...runOptions([mathCandidate.id, secondMathCandidate.id], execute),
				maxCandidates: 2,
				maxTrials: 5,
			}),
		).rejects.toThrow(/exceeding maxTrials/i);
		expect(executions).toBe(0);
	});

	it("rejects non-JSON suite inputs before invoking the executor", async () => {
		const candidate = propose("candidate A");
		let executions = 0;
		const options = runOptions([candidate.id], () => {
			executions += 1;
			return { runId: `run-${executions}`, valid: true, output: { score: 1 } };
		});
		options.probe.cases[0]!.input = new Date() as unknown as EvolutionSourceCase["input"];
		await expect(searchHarnessEvolution(options)).rejects.toThrow(/plain objects|JSON-compatible/i);
		expect(executions).toBe(0);
	});

	it("pins guidance revisions across probe and qualification runs and stops after a mid-search change", async () => {
		const workflowId = "workflow-pinned";
		const workflowEvidence = observe("workflow-evidence", "math", workflowId);
		const workflowCandidate = store.propose({
			dimension: "INV",
			scope: { kind: "workflow", id: workflowId },
			baseRevision: null,
			cue: "When solving a math task",
			instruction: "Keep the intermediate reasoning organized.",
			evidenceIds: [workflowEvidence.id],
		});
		const seedCase = sourceCase("workflow-seed", { question: "seed" });
		const seedExpected: EvolutionExpectedCase[] = [
			{
				caseId: seedCase.caseId,
				domain: seedCase.domain,
				repetition: 0,
				inputHash: hashEvolutionValue(seedCase.input),
			},
		];
		const seedReceipt = store.recordEvaluation({
			candidateId: workflowCandidate.id,
			baseRevision: null,
			configurationHash: "workflow-seed-config",
			evaluatorHash: "workflow-seed-evaluator",
			guidanceRevisions: [
				{ scope: { kind: "global" }, revision: null },
				{ scope: { kind: "domain", id: "math" }, revision: null },
				{ scope: { kind: "workflow", id: workflowId }, revision: null },
			],
			expectedCases: seedExpected,
			cases: seedExpected.map((testCase) => ({
				...testCase,
				baseline: { runId: "workflow-baseline", valid: true, quality: 0.4 },
				candidate: { runId: "workflow-candidate", valid: true, quality: 0.6 },
			})),
		});
		expect(seedReceipt.reasons).toEqual([]);
		expect(seedReceipt.eligible).toBe(true);
		const acceptedRevision = store.accept(workflowCandidate.id, seedReceipt.id, null).revision;
		const first = propose("candidate A");
		const second = propose("candidate B");
		let revoked = false;
		const result = await searchHarnessEvolution({
			...runOptions([first.id, second.id], ({ arm, candidate, case: testCase, acceptedGuidance }) => {
				if (arm === "baseline") {
					expect(
						acceptedGuidance.some(
							({ scope, candidate: active }) =>
								evolutionScopeKey(scope) === evolutionScopeKey({ kind: "workflow", id: workflowId }) &&
								active?.id === workflowCandidate.id,
						),
					).toBe(true);
				}
				if (arm === "candidate" && !revoked) {
					revoked = true;
					store.revoke({ kind: "workflow", id: workflowId }, acceptedRevision);
				}
				return {
					runId: `${candidate.id}-${testCase.caseId}-${arm}`,
					valid: true,
					output: { score: arm === "baseline" ? 0.4 : 0.8 },
				};
			}),
			context: { project: "search-project", workflowId },
		});

		expect(result.probes).toHaveLength(1);
		expect(result.probes[0]?.receipt.eligible).toBe(false);
		expect(result.stoppedReason).toMatch(/guidance changed during search/i);
		expect(result.qualification).toBeUndefined();
	});

	it("keeps a qualified candidate out of the result when guidance changes during holdout execution", async () => {
		const globalScope = { kind: "global" } as const;
		const globalEvidence = observe("global-evidence");
		const globalCandidate = store.propose({
			dimension: "INV",
			scope: globalScope,
			baseRevision: null,
			cue: "When solving a math task",
			instruction: "Use a global accepted hint.",
			evidenceIds: [globalEvidence.id],
		});
		const seedCases = [
			sourceCase("global-seed-math", { question: "math seed" }),
			{ ...sourceCase("global-seed-science", { question: "science seed" }), domain: "science" },
		];
		const seedExpected: EvolutionExpectedCase[] = seedCases.map((seedCase) => ({
			caseId: seedCase.caseId,
			domain: seedCase.domain,
			repetition: 0,
			inputHash: hashEvolutionValue(seedCase.input),
		}));
		const seedReceipt = store.recordEvaluation({
			candidateId: globalCandidate.id,
			baseRevision: null,
			configurationHash: "global-seed-config",
			evaluatorHash: "global-seed-evaluator",
			guidanceRevisions: [
				{ scope: globalScope, revision: null },
				{ scope: { kind: "domain", id: "math" }, revision: null },
				{ scope: { kind: "domain", id: "science" }, revision: null },
			],
			expectedCases: seedExpected,
			cases: seedExpected.map((testCase) => ({
				...testCase,
				baseline: { runId: `${testCase.caseId}-baseline`, valid: true, quality: 0.4 },
				candidate: { runId: `${testCase.caseId}-candidate`, valid: true, quality: 0.6 },
			})),
		});
		expect(seedReceipt.reasons).toEqual([]);
		expect(seedReceipt.eligible).toBe(true);
		const acceptedGlobalRevision = store.accept(globalCandidate.id, seedReceipt.id, null).revision;
		const candidate = propose("candidate A");
		let revoked = false;
		const result = await searchHarnessEvolution({
			...runOptions([candidate.id], ({ arm, case: testCase, candidate: activeCandidate }) => {
				if (testCase.caseId === "qualification-case" && arm === "candidate" && !revoked) {
					revoked = true;
					store.revoke(globalScope, acceptedGlobalRevision);
				}
				return {
					runId: `${activeCandidate.id}-${testCase.caseId}-${arm}`,
					valid: true,
					output: { score: arm === "baseline" ? 0.4 : 0.8 },
				};
			}),
		});

		expect(result.qualification).toBeDefined();
		expect(result.qualification?.receipt.purpose).toBe("qualification");
		expect(result.qualification?.receipt.eligible).toBe(false);
		expect(result.qualification?.passed).toBe(false);
		expect(result.candidate).toBeUndefined();
		expect(result.stoppedReason).toMatch(/guidance changed during search/i);
	});
});
