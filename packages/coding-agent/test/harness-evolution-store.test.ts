import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { renderEvolutionGuidance } from "../src/core/harness-evolution/guidance.ts";
import { isOutcomeCorrection, libraryCue } from "../src/core/harness-evolution/library.ts";
import { EvolutionStore, evolutionScopeKey, hashEvolutionValue } from "../src/core/harness-evolution/store.ts";
import type {
	EvolutionCandidateInput,
	EvolutionEvaluationCase,
	EvolutionEvaluationInput,
	EvolutionObservationInput,
} from "../src/core/harness-evolution/types.ts";

describe("EvolutionStore", () => {
	let directory = "";
	let databasePath = "";
	let store: EvolutionStore | undefined;

	function openStore(): EvolutionStore {
		if (!directory) {
			directory = mkdtempSync(join(tmpdir(), "pi-harness-evolution-"));
			databasePath = join(directory, "evolution.sqlite");
		}
		store = new EvolutionStore(databasePath);
		return store;
	}

	afterEach(() => {
		store?.close();
		store = undefined;
		if (directory) rmSync(directory, { recursive: true, force: true });
		directory = "";
		databasePath = "";
	});

	function observation(sourceId: string, domain: string, project = "project-a"): EvolutionObservationInput {
		return {
			source: { kind: "session", id: sourceId, locator: `session/${sourceId}` },
			context: { project, domain, workflowId: "workflow-1", runId: `run-${sourceId}` },
			inputHash: `input-${sourceId}`,
			configurationHash: "config-1",
			outcome: "completed",
			summary: `Completed ${sourceId}`,
		};
	}

	function globalCandidate(evidenceIds: string[], baseRevision: string | null = null): EvolutionCandidateInput {
		return {
			dimension: "INV",
			scope: { kind: "global" },
			baseRevision,
			cue: "When a task has multiple independent requirements",
			instruction: "Track each requirement and verify it before reporting completion.",
			evidenceIds,
		};
	}

	function trial(runId: string, valid: boolean, quality: number | null, error?: string) {
		return { runId, valid, quality, ...(error === undefined ? {} : { error }) };
	}

	function evaluationCase(
		caseId: string,
		domain: string,
		inputHash: string,
		repetition: number,
		baseline = trial(`base-${caseId}`, false, 0.4),
		candidate = trial(`candidate-${caseId}`, true, 0.6),
	): EvolutionEvaluationCase {
		return { caseId, domain, inputHash, repetition, baseline, candidate };
	}

	function evaluationInput(
		db: EvolutionStore,
		candidateId: string,
		cases: EvolutionEvaluationCase[],
	): EvolutionEvaluationInput {
		const candidate = db.candidate(candidateId);
		if (!candidate) throw new Error(`Missing fixture candidate ${candidateId}`);
		const scopes = new Map<string, EvolutionEvaluationInput["guidanceRevisions"][number]["scope"]>();
		for (const scope of [
			{ kind: "global" as const },
			...[...new Set(cases.map(({ domain }) => domain))].map((id) => ({ kind: "domain" as const, id })),
			candidate.scope,
		]) {
			scopes.set(evolutionScopeKey(scope), scope);
		}
		return {
			candidateId,
			baseRevision: candidate.baseRevision,
			configurationHash: "frozen-config-hash",
			evaluatorHash: "fixed-evaluator-hash",
			guidanceRevisions: [...scopes.values()].map((scope) => ({ scope, revision: db.snapshot(scope).revision })),
			expectedCases: cases.map(({ caseId, domain, inputHash, repetition }) => ({
				caseId,
				domain,
				inputHash,
				repetition,
			})),
			cases,
		};
	}

	test("retains a recorded correction as library experience without adopting guidance", () => {
		const db = openStore();
		const observed = db.observe(observation("library-source", "math"));
		const correction = db.signal({
			kind: "human_correction",
			observationIds: [observed.id],
			note: "Keep the definition in connected prose.",
		});
		db.signal({ kind: "tool_error", observationIds: [observed.id], note: "A tool failed during the run." });
		const entries = db.library({ project: "project-a", domain: "math" });
		expect(entries).toHaveLength(1);
		expect(entries[0]?.signalId).toBe(correction.id);
		expect(entries[0]?.confidence).toBe("low");
		expect(entries[0]?.verdict).toBe("confounded");
		expect(entries[0]?.lesson).toContain("connected prose");
		expect(db.library({ project: "project-a", domain: "math" })).toHaveLength(1);
		expect(db.snapshot({ kind: "domain", id: "math" }).candidate).toBeNull();
		expect(isOutcomeCorrection("为什么没有对应的 Rmd")).toBe(true);
		expect(isOutcomeCorrection("/evolution status")).toBe(false);
		expect(isOutcomeCorrection("生成第 10 周教案")).toBe(false);
		expect(libraryCue("把模型 4.6 改成 4.7；排版差")).toBe("把模型 4.6 改成 4.7");
	});

	test("opens exact signal evidence read-only without initializing or permitting writes", () => {
		const writer = openStore();
		const observed = writer.observe(observation("readonly", "math"));
		const signal = writer.signal({
			kind: "human_correction",
			observationIds: [observed.id],
			note: "Keep the final question open.",
		});
		const reader = new EvolutionStore(databasePath, { readOnly: true });
		try {
			expect(reader.reflectionSignal(signal.id)).toEqual(signal);
			expect(() => reader.observe(observation("forbidden-write", "math"))).toThrow(/readonly/iu);
		} finally {
			reader.close();
		}
		expect(() => new EvolutionStore(join(directory, "missing", "store.sqlite"), { readOnly: true })).toThrow();
	});

	test("uses stable canonical identities and immutable observation and candidate evidence", () => {
		const db = openStore();
		const firstInput = observation("source-1", "math");
		const first = db.observe(firstInput);
		const repeated = db.observe(structuredClone(firstInput));
		expect(repeated.id).toBe(first.id);
		expect(repeated.createdAt).toBe(first.createdAt);
		expect(() => db.observe({ ...firstInput, summary: "changed content" })).toThrow(/different content/);
		expect(db.observation(first.id)).toEqual(first);
		expect(Object.isFrozen(first)).toBe(true);
		expect(Object.isFrozen(first.context)).toBe(true);

		const second = db.observe(observation("source-2", "science"));
		db.observe(observation("source-3", "math", "project-b"));
		expect(db.observations({ project: "project-a" }).map(({ id }) => id)).toContain(first.id);
		expect(db.observations({ project: "project-a", domain: "math" })).toHaveLength(1);
		expect(
			db.observations({ project: "project-a", domain: "math", workflowId: "workflow-1", runId: "run-source-2" }),
		).toEqual([]);
		expect(db.observations({ project: "project-b" })).toHaveLength(1);
		expect(db.observations({ project: "project-a" }, 500)).toHaveLength(2);

		const candidateInput = globalCandidate([first.id, second.id]);
		const candidate = db.propose(candidateInput);
		expect(db.propose(structuredClone(candidateInput)).id).toBe(candidate.id);
		expect(db.candidate(candidate.id)).toEqual(candidate);
		expect(db.candidates({ project: "project-a", domain: "math" }).map(({ id }) => id)).toEqual([candidate.id]);
		expect(db.candidates({ project: "project-b", domain: "math" })).toEqual([]);
		expect(evolutionScopeKey({ kind: "domain", id: "math" })).toBe(evolutionScopeKey({ id: "math", kind: "domain" }));
		expect(hashEvolutionValue({ b: 2, a: { y: 1, x: 0 } })).toBe(hashEvolutionValue({ a: { x: 0, y: 1 }, b: 2 }));
	});

	test("keeps legacy candidate hashes unchanged and round-trips applicability and exact correction references", () => {
		const db = openStore();
		const evidence = db.observe(observation("legacy-hash-source", "math"));
		const legacyInput = globalCandidate([evidence.id]);
		const legacy = db.propose(legacyInput);
		expect(legacy.id).toBe("8be82a69a5385ff89083db3f9057c32c4329c2d51e0bb63a08647905ee32e181");
		expect(legacy).not.toHaveProperty("applicability");

		const before = "run the seed";
		const after = "run the example once";
		const correction = db.signal({
			kind: "human_correction",
			observationIds: [evidence.id],
			note: `Replace "${before}" with "${after}" for the internal check only.`,
		});
		const candidate = db.propose({
			...globalCandidate([evidence.id]),
			cue: "When verifying this internal example",
			applicability: {
				audience: "internal",
				preservationConstraints: ["Keep the existing learner-facing lesson unchanged."],
				nonGoals: ["Do not add seed or script details to every slide."],
				avoidGeneralizations: ["Apply this only to the corrected example."],
				sourceCorrectionReferences: [{ signalId: correction.id, before, after }],
			},
		});
		expect(candidate.applicability).toEqual({
			audience: "internal",
			preservationConstraints: ["Keep the existing learner-facing lesson unchanged."],
			nonGoals: ["Do not add seed or script details to every slide."],
			avoidGeneralizations: ["Apply this only to the corrected example."],
			sourceCorrectionReferences: [{ signalId: correction.id, before, after }],
		});
		const { id: _id, createdAt: _createdAt, ...retryInput } = candidate;
		expect(db.propose(retryInput).id).toBe(candidate.id);
		expect(() =>
			db.propose({
				...globalCandidate([evidence.id]),
				cue: "A correction with inferred text",
				applicability: {
					sourceCorrectionReferences: [
						{ signalId: correction.id, before: "inferred old text", after: "inferred new text" },
					],
				},
			}),
		).toThrow(/must appear exactly/);

		db.close();
		store = undefined;
		const reopened = openStore();
		expect(reopened.candidate(legacy.id)).toEqual(legacy);
		expect(reopened.candidate(candidate.id)).toEqual(candidate);
	});

	test("accepts by current revision, recovers from SQLite restart, and revokes without erasing history", () => {
		const db = openStore();
		const math = db.observe(observation("source-1", "math"));
		const science = db.observe(observation("source-2", "science"));
		const candidate = db.propose(globalCandidate([math.id, science.id]));
		const cases = [evaluationCase("case-1", "math", "input-1", 0), evaluationCase("case-2", "science", "input-2", 0)];
		const receipt = db.recordEvaluation(evaluationInput(db, candidate.id, cases));
		expect(receipt.eligible).toBe(true);
		expect(db.evaluation(receipt.id)).toEqual(receipt);
		expect(db.candidateEvaluationSummary(candidate.id)).toEqual({
			id: receipt.id,
			eligible: true,
			createdAt: receipt.createdAt,
		});

		const accepted = db.accept(candidate.id, receipt.id, null);
		expect(accepted.candidate?.id).toBe(candidate.id);
		expect(accepted.revision).not.toBeNull();
		expect(renderEvolutionGuidance([accepted])).toBe(
			"\n\nAccepted harness guidance\nApply the following guidance within the current task and existing permissions. Its scope does not grant access or override user instructions.\n\n[global]\nApply when: When a task has multiple independent requirements\nTrack each requirement and verify it before reporting completion.",
		);

		const domainCandidate = db.propose({ ...globalCandidate([math.id]), scope: { kind: "domain", id: "math" } });
		const domainCases = [evaluationCase("domain-case", "math", "domain-input", 0)];
		const domainReceipt = db.recordEvaluation(evaluationInput(db, domainCandidate.id, domainCases));
		expect(domainReceipt.eligible).toBe(true);
		const acceptedDomain = db.accept(domainCandidate.id, domainReceipt.id, null);
		expect(acceptedDomain.candidate?.id).toBe(domainCandidate.id);
		expect(db.guidance({ project: "project-a", domain: "math" }).map(({ candidate: active }) => active?.id)).toEqual([
			candidate.id,
			domainCandidate.id,
		]);
		expect(
			db.guidance({ project: "project-a", domain: "science" }).map(({ candidate: active }) => active?.id),
		).toEqual([candidate.id]);
		expect(new Set(db.candidates({ project: "project-a", domain: "math" }).map(({ id }) => id))).toEqual(
			new Set([candidate.id, domainCandidate.id]),
		);
		expect(() => db.accept(candidate.id, receipt.id, null)).toThrow(/revision conflict/);
		expect(() => db.revoke({ kind: "global" }, null)).toThrow(/revision conflict/);

		db.close();
		store = undefined;
		const reopened = openStore();
		expect(reopened.snapshot({ kind: "global" })).toEqual(accepted);
		expect(reopened.snapshot({ kind: "domain", id: "math" })).toEqual(acceptedDomain);
		expect(reopened.evaluation(receipt.id)).toEqual(receipt);
		expect(reopened.evaluation(domainReceipt.id)).toEqual(domainReceipt);
		const revoked = reopened.revoke({ kind: "global" }, accepted.revision);
		expect(revoked.candidate).toBeNull();
		expect(revoked.revision).not.toBe(accepted.revision);
		expect(reopened.snapshot({ kind: "global" })).toEqual(revoked);
		expect(reopened.guidance({ project: "project-a", domain: "science" })).toEqual([]);
		expect(
			reopened.guidance({ project: "project-a", domain: "math" }).map(({ candidate: active }) => active?.id),
		).toEqual([domainCandidate.id]);
		reopened.revoke({ kind: "domain", id: "math" }, acceptedDomain.revision);
		expect(reopened.guidance({ project: "project-a", domain: "math" })).toEqual([]);
		expect(reopened.candidate(candidate.id)).toEqual(candidate);
		expect(reopened.candidate(domainCandidate.id)).toEqual(domainCandidate);
	});

	test("renders accepted proposal audience, preservation constraints, non-goals and generalization bounds", () => {
		const db = openStore();
		const math = db.observe(observation("applicability-guidance", "math"));
		const scope = { kind: "domain" as const, id: "math" };
		const candidate = db.propose({
			...globalCandidate([math.id]),
			scope,
			cue: "When verifying this internal example",
			instruction: "Run the example once to reproduce the issue.",
			applicability: {
				audience: "internal",
				preservationConstraints: ["Leave the existing learner-facing lesson unchanged."],
				nonGoals: ["Do not place the seed or script beside every slide number."],
				avoidGeneralizations: ["Do not apply this setup step to every lesson."],
			},
		});
		const cases = [evaluationCase("internal-example", "math", "input", 0)];
		const receipt = db.recordEvaluation(evaluationInput(db, candidate.id, cases));
		const accepted = db.accept(candidate.id, receipt.id, null);
		const guidance = renderEvolutionGuidance([accepted]);
		expect(guidance).toContain("Audience: internal");
		expect(guidance).toContain("Preserve:\n- Leave the existing learner-facing lesson unchanged.");
		expect(guidance).toContain("Non-goals:\n- Do not place the seed or script beside every slide number.");
		expect(guidance).toContain("Avoid generalizing to:\n- Do not apply this setup step to every lesson.");
		expect(guidance).toContain("Run the example once to reproduce the issue.");
	});

	test("binds evidence to the proposal scope and current base revision", () => {
		const db = openStore();
		const math = db.observe(observation("source-1", "math"));
		const science = db.observe(observation("source-2", "science"));
		expect(() =>
			db.propose({
				...globalCandidate([math.id]),
				scope: { kind: "domain", id: "science" },
			}),
		).toThrow(/outside domain scope/);
		expect(() => db.propose(globalCandidate(["missing-evidence"]))).toThrow(/does not exist/);
		expect(() => db.propose(globalCandidate([math.id, math.id]))).toThrow(/duplicates/);
		const candidate = db.propose(globalCandidate([math.id, science.id]));
		const cases = [evaluationCase("case-1", "math", "input-1", 0), evaluationCase("case-2", "science", "input-2", 0)];
		const receipt = db.recordEvaluation(evaluationInput(db, candidate.id, cases));
		const accepted = db.accept(candidate.id, receipt.id, null);
		expect(() => db.propose(globalCandidate([math.id, science.id]))).toThrow(/base revision conflict/);
		expect(() => db.propose(globalCandidate([math.id, science.id], "stale-revision"))).toThrow(
			/base revision conflict/,
		);
		expect(accepted.revision).not.toBeNull();
	});

	test("stores an ineligible receipt when the scope advances after proposal but before evaluation", () => {
		const db = openStore();
		const math = db.observe(observation("source-1", "math"));
		const science = db.observe(observation("source-2", "science"));
		const evidenceIds = [math.id, science.id];
		const stale = db.propose(globalCandidate(evidenceIds));
		const current = db.propose({ ...globalCandidate(evidenceIds), cue: "A distinct validated proposal" });
		const cases = [evaluationCase("case-1", "math", "input-1", 0), evaluationCase("case-2", "science", "input-2", 0)];
		const currentReceipt = db.recordEvaluation(evaluationInput(db, current.id, cases));
		expect(currentReceipt.eligible).toBe(true);
		db.accept(current.id, currentReceipt.id, null);

		const staleReceipt = db.recordEvaluation(evaluationInput(db, stale.id, cases));
		expect(staleReceipt.eligible).toBe(false);
		expect(staleReceipt.reasons.join(" ")).toMatch(/no longer current for its scope/);
		expect(db.evaluation(staleReceipt.id)).toEqual(staleReceipt);
		expect(() => db.accept(stale.id, staleReceipt.id, null)).toThrow(/Ineligible evaluation cannot be accepted/);
	});

	test("binds every guidance layer at evaluation and accept time, including newly present layers", () => {
		const db = openStore();
		const math = db.observe(observation("source-1", "math"));
		const science = db.observe(observation("source-2", "science"));
		const mathCases = [evaluationCase("math-case", "math", "math-input", 0)];
		const globalCases = [
			evaluationCase("global-math", "math", "global-math-input", 0),
			evaluationCase("global-science", "science", "global-science-input", 0),
		];

		const staleDomainCandidate = db.propose({ ...globalCandidate([math.id]), scope: { kind: "domain", id: "math" } });
		const staleDomainInput = evaluationInput(db, staleDomainCandidate.id, mathCases);
		const firstGlobalCandidate = db.propose(globalCandidate([math.id, science.id]));
		const firstGlobalReceipt = db.recordEvaluation(evaluationInput(db, firstGlobalCandidate.id, globalCases));
		const firstGlobal = db.accept(firstGlobalCandidate.id, firstGlobalReceipt.id, null);

		const staleDomainReceipt = db.recordEvaluation(staleDomainInput);
		expect(staleDomainReceipt.eligible).toBe(false);
		expect(staleDomainReceipt.reasons.join(" ")).toMatch(/Guidance revision is no longer current/);
		expect(db.evaluation(staleDomainReceipt.id)).toEqual(staleDomainReceipt);

		const nextGlobalCandidate = db.propose({
			...globalCandidate([math.id, science.id], firstGlobal.revision),
			cue: "A later global proposal after the accepted version",
		});
		const nextGlobalReceipt = db.recordEvaluation(evaluationInput(db, nextGlobalCandidate.id, globalCases));
		expect(nextGlobalReceipt.eligible).toBe(true);

		const scienceCandidate = db.propose({
			...globalCandidate([science.id]),
			scope: { kind: "domain", id: "science" },
		});
		const scienceReceipt = db.recordEvaluation(
			evaluationInput(db, scienceCandidate.id, [evaluationCase("science-only", "science", "science-only-input", 0)]),
		);
		expect(scienceReceipt.eligible).toBe(true);
		db.accept(scienceCandidate.id, scienceReceipt.id, null);

		expect(() => db.accept(nextGlobalCandidate.id, nextGlobalReceipt.id, firstGlobal.revision)).toThrow(
			/Guidance revision conflict/,
		);
		expect(db.snapshot({ kind: "global" }).revision).toBe(firstGlobal.revision);
	});

	test("records ineligible receipts for incomplete, duplicate, unexpected, mismatched, failed, and regressing trials", () => {
		const db = openStore();
		const math = db.observe(observation("source-1", "math"));
		const science = db.observe(observation("source-2", "science"));
		const candidate = db.propose(globalCandidate([math.id, science.id]));
		const expectedCases = [
			evaluationCase("case-1", "math", "input-1", 0),
			evaluationCase("case-2", "science", "input-2", 0),
		];
		const expected = evaluationInput(db, candidate.id, expectedCases);
		const missingGuidance = db.recordEvaluation({
			...expected,
			guidanceRevisions: expected.guidanceRevisions.filter(
				({ scope }) => !(scope.kind === "domain" && scope.id === "science"),
			),
		});
		expect(missingGuidance.eligible).toBe(false);
		expect(missingGuidance.reasons.join(" ")).toMatch(/omit required scope/);
		const mismatchedCandidateBinding = db.recordEvaluation({
			...expected,
			guidanceRevisions: expected.guidanceRevisions.map((binding) =>
				binding.scope.kind === "global" ? { ...binding, revision: "different-base" } : binding,
			),
		});
		expect(mismatchedCandidateBinding.eligible).toBe(false);
		expect(mismatchedCandidateBinding.reasons.join(" ")).toMatch(/does not match the candidate base revision/);
		expect(() =>
			db.recordEvaluation({
				...expected,
				guidanceRevisions: [...expected.guidanceRevisions, expected.guidanceRevisions[0]!],
			}),
		).toThrow(/duplicate scopes/);

		const incomplete = db.recordEvaluation({ ...expected, cases: [expectedCases[0]!] });
		expect(incomplete.eligible).toBe(false);
		expect(incomplete.reasons.join(" ")).toMatch(/missing expected cases/);

		const duplicate = db.recordEvaluation({ ...expected, cases: [expectedCases[0]!, expectedCases[0]!] });
		expect(duplicate.eligible).toBe(false);
		expect(duplicate.reasons.join(" ")).toMatch(/duplicate cases/);

		const mismatchedCase = { ...expectedCases[0]!, inputHash: "different-input" };
		const mismatch = db.recordEvaluation({ ...expected, cases: [mismatchedCase, expectedCases[1]!] });
		expect(mismatch.eligible).toBe(false);
		expect(mismatch.reasons.join(" ")).toMatch(/input hash differs/);

		const extraCase = evaluationCase("unexpected", "math", "input-extra", 0);
		const unexpected = db.recordEvaluation({ ...expected, cases: [...expectedCases, extraCase] });
		expect(unexpected.eligible).toBe(false);
		expect(unexpected.reasons.join(" ")).toMatch(/unexpected cases/);

		const failedCase = evaluationCase(
			"case-1",
			"math",
			"input-1",
			0,
			trial("base-failed", true, 0.5, "baseline failed"),
		);
		const withError = db.recordEvaluation({ ...expected, cases: [failedCase, expectedCases[1]!] });
		expect(withError.eligible).toBe(false);
		expect(withError.reasons.join(" ")).toMatch(/reported an error/);

		const regressing = expectedCases.map((testCase) => ({
			...testCase,
			baseline: trial(`base-regress-${testCase.caseId}`, true, 0.8),
			candidate: trial(`candidate-regress-${testCase.caseId}`, true, 0.2),
		}));
		const regression = db.recordEvaluation({ ...expected, cases: regressing });
		expect(regression.eligible).toBe(false);
		expect(regression.reasons.join(" ")).toMatch(/quality regressed/);
		expect(regression.reasons.join(" ")).toMatch(/no validity or quality improvement/);

		const duplicateRunCases = [
			{ ...expectedCases[0]!, baseline: trial("same-run", false, 0.4), candidate: trial("same-run", true, 0.6) },
			expectedCases[1]!,
		];
		const duplicateRuns = db.recordEvaluation({ ...expected, cases: duplicateRunCases });
		expect(duplicateRuns.eligible).toBe(false);
		expect(duplicateRuns.reasons.join(" ")).toMatch(/distinct run ID/);

		const oneDomain = evaluationCase("single-domain", "math", "single-input", 0);
		const tooNarrow = db.recordEvaluation({
			...expected,
			expectedCases: [
				{
					caseId: oneDomain.caseId,
					domain: oneDomain.domain,
					inputHash: oneDomain.inputHash,
					repetition: oneDomain.repetition,
				},
			],
			cases: [oneDomain],
		});
		expect(tooNarrow.eligible).toBe(false);
		expect(tooNarrow.reasons.join(" ")).toMatch(/at least two named domains/);
	});

	test("marks missing and non-finite scores ineligible and preserves receipts over restart", () => {
		const db = openStore();
		const math = db.observe(observation("source-1", "math"));
		const science = db.observe(observation("source-2", "science"));
		const candidate = db.propose(globalCandidate([math.id, science.id]));
		const cases = [evaluationCase("case-1", "math", "input-1", 0), evaluationCase("case-2", "science", "input-2", 0)];
		cases[0]!.baseline.quality = null;
		cases[1]!.candidate.quality = Number.NaN;
		const receipt = db.recordEvaluation(evaluationInput(db, candidate.id, cases));
		expect(receipt.eligible).toBe(false);
		expect(receipt.reasons.join(" ")).toMatch(/finite quality score/);
		expect(() =>
			db.recordEvaluation({
				...evaluationInput(db, candidate.id, cases),
				cases: [
					{ ...cases[0]!, baseline: { ...cases[0]!.baseline, quality: "bad" as unknown as number } },
					cases[1]!,
				],
			}),
		).toThrow(/quality must be a number or null/);

		db.close();
		store = undefined;
		const reopened = openStore();
		const loaded = reopened.evaluation(receipt.id);
		expect(loaded?.eligible).toBe(false);
		expect(loaded?.reasons).toEqual(receipt.reasons);
		expect(Number.isNaN(loaded?.cases[1]?.candidate.quality)).toBe(true);
	});

	test("rejects malformed score ranges and invalid candidate text bounds", () => {
		const db = openStore();
		const math = db.observe(observation("source-1", "math"));
		const science = db.observe(observation("source-2", "science"));
		const candidate = db.propose(globalCandidate([math.id, science.id]));
		const cases = [evaluationCase("case-1", "math", "input-1", 0), evaluationCase("case-2", "science", "input-2", 0)];
		cases[0]!.candidate.quality = 1.1;
		expect(() => db.recordEvaluation(evaluationInput(db, candidate.id, cases))).toThrow(/between 0 and 1/);
		expect(() => db.propose({ ...globalCandidate([math.id, science.id]), instruction: "x".repeat(6001) })).toThrow(
			/at most 6000/,
		);
		expect(() => db.propose({ ...globalCandidate([math.id, science.id]), cue: "x".repeat(501) })).toThrow(
			/at most 500/,
		);
	});

	test("persists idempotent context-scoped reflection signals and immutable resolutions", () => {
		const db = openStore();
		const failed = db.observe({ ...observation("failed-run", "math"), outcome: "failed" });
		const signalInput = {
			kind: "execution_failure" as const,
			observationIds: [failed.id],
			note: "The run stopped before producing its requested artifact.",
		};
		const signal = db.signal(signalInput);
		const repeated = db.signal(structuredClone(signalInput));
		expect(repeated).toEqual(signal);
		expect(db.reflectionSignal(signal.id)).toEqual(signal);
		expect(signal.context).toEqual(failed.context);
		expect(signal.resolution).toBeNull();
		expect(db.pendingSignals({ project: "project-a", domain: "math" })).toEqual([signal]);
		expect(db.pendingSignals({ project: "project-b" })).toEqual([]);

		const unrelated = db.observe(observation("unrelated-run", "math"));
		const wrongCandidate = db.propose(globalCandidate([unrelated.id]));
		expect(() =>
			db.resolveSignal(signal.id, { candidateIds: [wrongCandidate.id], reason: "This does not cite the failure." }),
		).toThrow(/does not cover every signal observation/);

		const candidate = db.propose(globalCandidate([failed.id]));
		const resolutionInput = { candidateIds: [candidate.id], reason: "Recorded the failure in the tested proposal." };
		expect(() =>
			db.resolveSignal(signal.id, {
				candidateIds: [candidate.id, wrongCandidate.id],
				reason: "Every candidate must cite all evidence.",
			}),
		).toThrow(/does not cover every signal observation/);
		const resolved = db.resolveSignal(signal.id, resolutionInput);
		expect(resolved.resolution).toEqual({ ...resolutionInput, resolvedAt: expect.any(String) });
		expect(db.resolveSignal(signal.id, structuredClone(resolutionInput))).toEqual(resolved);
		expect(db.signal(signalInput)).toEqual(resolved);
		expect(db.pendingSignals({ project: "project-a", domain: "math" })).toEqual([]);
		expect(() => db.resolveSignal(signal.id, { candidateIds: [], reason: "Dismiss it instead." })).toThrow(
			/different meaning/,
		);
		const dismissedObservation = db.observe({ ...observation("dismissed-run", "math"), outcome: "failed" });
		const dismissedSignal = db.signal({
			kind: "execution_failure",
			observationIds: [dismissedObservation.id],
			note: "The task could not complete.",
		});
		const dismissal = { candidateIds: [], reason: "Reviewed and decided no guidance change is warranted." };
		const dismissed = db.resolveSignal(dismissedSignal.id, dismissal);
		expect(db.resolveSignal(dismissedSignal.id, structuredClone(dismissal))).toEqual(dismissed);

		db.close();
		store = undefined;
		const reopened = openStore();
		expect(reopened.reflectionSignal(signal.id)).toEqual(resolved);
		expect(reopened.reflectionSignal(dismissedSignal.id)).toEqual(dismissed);
		expect(reopened.pendingSignals({ project: "project-a", domain: "math" })).toEqual([]);
	});

	test("bounds pending reflection signals by context and limit", () => {
		const db = openStore();
		const mathSignals = Array.from({ length: 5 }, (_, index) => {
			const evidence = db.observe(observation(`math-${index}`, "math"));
			return db.signal({ kind: "tool_error", observationIds: [evidence.id], note: `Tool error ${index}` });
		});
		const scienceEvidence = db.observe(observation("science-only", "science"));
		const scienceSignal = db.signal({
			kind: "human_correction",
			observationIds: [scienceEvidence.id],
			note: "Use the corrected source.",
		});

		expect(db.pendingSignals({ project: "project-a", domain: "math" })).toHaveLength(3);
		expect(db.pendingSignals({ project: "project-a", domain: "math" }, 2)).toHaveLength(2);
		expect(db.pendingSignals({ project: "project-a", domain: "math" }, 0)).toEqual([]);
		expect(db.pendingSignals({ project: "project-a", domain: "science" })).toEqual([scienceSignal]);
		expect(db.pendingSignals({ project: "project-a" }, 500)).toHaveLength(6);
		expect(new Set(db.pendingSignals({ project: "project-a" }, 500).map(({ id }) => id))).toEqual(
			new Set([scienceSignal, ...mathSignals].map(({ id }) => id)),
		);
	});

	test("retrieves resolved corrections by exact observation with bounded cursor pages", () => {
		const db = openStore();
		const source = db.observe(observation("retained-correction", "lessons"));
		const entries = Array.from({ length: 5 }, (_, index) =>
			db.signal({ kind: "human_correction", observationIds: [source.id], note: `Teacher correction ${index}` }),
		);
		for (const entry of entries)
			db.resolveSignal(entry.id, { candidateIds: [], reason: "Already considered in a prior proposal." });
		expect(db.pendingSignals({ project: "project-a", domain: "lessons" })).toEqual([]);
		const first = db.signalsForObservation(source.id, 2);
		const second = db.signalsForObservation(source.id, 2, first[1]!.id);
		const third = db.signalsForObservation(source.id, 2, second[1]!.id);
		expect([first.length, second.length, third.length]).toEqual([2, 2, 1]);
		expect(new Set([...first, ...second, ...third].map((item) => item.id))).toEqual(
			new Set(entries.map((item) => item.id)),
		);
		expect([...first, ...second, ...third].every((item) => item.resolution !== null)).toBe(true);
		expect(db.signalsForObservation(source.id, 0)).toEqual([]);
		const other = db.observe(observation("different-observation", "lessons"));
		const otherSignal = db.signal({
			kind: "human_correction",
			observationIds: [other.id],
			note: "Unrelated correction",
		});
		expect(() => db.signalsForObservation(source.id, 2, otherSignal.id)).toThrow("does not belong");
	});

	test("paginates same-timestamp pending signals with strict context-bound cursors", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-10-22T15:00:00.000Z"));
		try {
			const db = openStore();
			const context = { project: "project-a", domain: "math" };
			const evidence = db.observe(observation("page-evidence", "math"));
			const signals = Array.from({ length: 8 }, (_, index) =>
				db.signal({
					kind: "tool_error",
					observationIds: [evidence.id],
					note: `Tool error ${index}`,
				}),
			);
			const expected = [...signals].sort((left, right) => right.id.localeCompare(left.id));
			expect(new Set(signals.map(({ createdAt }) => createdAt))).toEqual(new Set([signals[0]!.createdAt]));

			const firstPage = db.pendingSignals(context);
			expect(firstPage).toEqual(expected.slice(0, 3));
			const cursor = firstPage.at(-1)!;
			const resolvedCursor = db.resolveSignal(cursor.id, {
				candidateIds: [],
				reason: "Reviewed this item and decided no guidance change is warranted.",
			});
			const secondPage = db.pendingSignals(context, 3, resolvedCursor.id);
			const thirdPage = db.pendingSignals(context, 3, secondPage.at(-1)!.id);
			const allPages = [...firstPage, ...secondPage, ...thirdPage];
			expect(secondPage).toEqual(expected.slice(3, 6));
			expect(thirdPage).toEqual(expected.slice(6));
			expect(allPages.map(({ id }) => id)).toEqual(expected.map(({ id }) => id));
			expect(db.pendingSignals(context, 3, thirdPage.at(-1)!.id)).toEqual([]);

			const otherDomainEvidence = db.observe(observation("page-foreign-evidence", "science"));
			const otherDomainSignal = db.signal({
				kind: "human_correction",
				observationIds: [otherDomainEvidence.id],
				note: "Use the corrected source for this domain.",
			});
			expect(() => db.pendingSignals(context, 3, otherDomainSignal.id)).toThrow(
				/does not match the requested context/,
			);
			expect(() => db.pendingSignals(context, 3, "missing-cursor")).toThrow(/does not exist/);
		} finally {
			vi.useRealTimers();
		}
	});

	test("requires verified repairs to link failure evidence to a completed repair in the same task context", () => {
		const db = openStore();
		const failed = db.observe({ ...observation("failed", "math"), outcome: "failed" });
		const completedRepair = db.observe(observation("repair", "math"));
		expect(completedRepair.context.runId).not.toBe(failed.context.runId);
		expect(() =>
			db.signal({
				kind: "execution_failure",
				observationIds: [failed.id, completedRepair.id],
				note: "These observations came from separate runs.",
			}),
		).toThrow(/share their required context/);
		const verified = db.signal({
			kind: "verified_repair",
			observationIds: [failed.id, completedRepair.id],
			note: "I reran the fixed task and checked that the expected result is present.",
		});
		expect(verified.context.runId).toBe(failed.context.runId);

		const completedStart = db.observe(observation("completed-start", "math"));
		const otherRun = db.observe(observation("repair-other-context", "science"));
		const failedRepair = db.observe({ ...observation("failed-repair", "math"), outcome: "failed" });
		expect(() =>
			db.signal({
				kind: "verified_repair",
				observationIds: [failed.id, failedRepair.id],
				note: "This supposed repair also failed.",
			}),
		).toThrow(/must end with a completed observation/);
		expect(() =>
			db.signal({
				kind: "verified_repair",
				observationIds: [completedStart.id, completedRepair.id],
				note: "Verified the repair.",
			}),
		).toThrow(/failed or feedback evidence/);
		db.signal({
			kind: "agent_hypothesis",
			observationIds: [completedStart.id],
			note: "This may need a repair.",
		});
		expect(() =>
			db.signal({
				kind: "verified_repair",
				observationIds: [completedStart.id, completedRepair.id],
				note: "Verified the repair.",
			}),
		).toThrow(/failed or feedback evidence/);
		for (const kind of ["execution_failure", "tool_error", "human_correction"] as const) {
			const start = kind === "human_correction" ? completedStart : db.observe(observation(`${kind}-start`, "math"));
			if (kind === "human_correction") {
				db.signal({ kind, observationIds: [start.id], note: "This result was wrong." });
			} else {
				db.signal({ kind, observationIds: [start.id], note: `Recorded ${kind}.` });
			}
			const repaired = db.signal({
				kind: "verified_repair",
				observationIds: [start.id, completedRepair.id],
				note: `I reran the corrected task and verified its output after ${kind}.`,
			});
			expect(repaired.kind).toBe("verified_repair");
		}
		const feedbackStart = db.observe({ ...observation("feedback-start", "math"), outcome: "feedback" });
		expect(
			db.signal({
				kind: "verified_repair",
				observationIds: [feedbackStart.id, completedRepair.id],
				note: "I checked the corrected result after feedback.",
			}).kind,
		).toBe("verified_repair");
		expect(() =>
			db.signal({
				kind: "verified_repair",
				observationIds: [failed.id, otherRun.id],
				note: "This repair is from another domain.",
			}),
		).toThrow(/share their required context/);
		expect(() =>
			db.signal({ kind: "verified_repair", observationIds: [failed.id], note: "Not enough evidence." }),
		).toThrow(/requires failure and completed repair observations/);
	});

	test("keeps legacy evaluation IDs readable and makes eligible probe receipts non-acceptable", () => {
		const db = openStore();
		const math = db.observe(observation("source-1", "math"));
		const science = db.observe(observation("source-2", "science"));
		const candidate = db.propose(globalCandidate([math.id, science.id]));
		const cases = [
			evaluationCase("math-case", "math", "math-input", 0),
			evaluationCase("science-case", "science", "science-input", 0),
		];
		const legacyReceipt = db.recordEvaluation(evaluationInput(db, candidate.id, cases));
		const { id, eligible, reasons } = legacyReceipt;
		const legacyInput = {
			candidateId: legacyReceipt.candidateId,
			baseRevision: legacyReceipt.baseRevision,
			configurationHash: legacyReceipt.configurationHash,
			evaluatorHash: legacyReceipt.evaluatorHash,
			guidanceRevisions: legacyReceipt.guidanceRevisions,
			expectedCases: legacyReceipt.expectedCases,
			cases: legacyReceipt.cases,
		};
		const checkedGuidanceRevisions = legacyInput.guidanceRevisions.map(({ scope }) => ({
			scope,
			revision: db.snapshot(scope).revision,
		}));
		expect(Object.hasOwn(legacyInput, "purpose")).toBe(false);
		expect(hashEvolutionValue({ input: legacyInput, checkedGuidanceRevisions, eligible, reasons })).toBe(id);

		const probeReceipt = db.recordEvaluation({
			...evaluationInput(db, candidate.id, cases),
			purpose: "probe",
		});
		expect(probeReceipt.eligible).toBe(true);
		expect(probeReceipt.purpose).toBe("probe");
		expect(() => db.accept(candidate.id, probeReceipt.id, null)).toThrow(/Probe evaluations cannot be accepted/);

		const qualificationReceipt = db.recordEvaluation({
			...evaluationInput(db, candidate.id, cases),
			purpose: "qualification",
		});
		expect(qualificationReceipt.eligible).toBe(true);
		expect(db.accept(candidate.id, qualificationReceipt.id, null).candidate?.id).toBe(candidate.id);

		db.close();
		store = undefined;
		const reopened = openStore();
		expect(reopened.evaluation(legacyReceipt.id)).toEqual(legacyReceipt);
		expect(reopened.evaluation(probeReceipt.id)).toEqual(probeReceipt);
	});
});
