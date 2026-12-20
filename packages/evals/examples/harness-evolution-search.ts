import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	EvolutionStore,
	hashEvolutionValue,
} from "../../coding-agent/src/core/harness-evolution/store.ts";
import type { EvolutionCandidateInput } from "../../coding-agent/src/core/harness-evolution/types.ts";
import type { EvolutionRunConfiguration, EvolutionSourceCase } from "../src/harness-evolution.ts";
import { searchHarnessEvolution } from "../src/harness-evolution-search.ts";

/**
 * Offline protocol demonstration only. Scores are synthetic and establish no real improvement.
 * The database and receipts live in a temporary directory that is removed after this example.
 */
async function main(): Promise<void> {
	const directory = await mkdtemp(join(tmpdir(), "harness-evolution-search-demo-"));
	const store = new EvolutionStore(join(directory, "evolution.sqlite"));
	try {
		const evidenceA = store.observe({
			source: { kind: "feedback", id: "demo-evidence-a" },
			context: { project: "local-demo", domain: "math" },
			inputHash: hashEvolutionValue({ source: "demo-a" }),
			configurationHash: "synthetic-demo-config",
			outcome: "feedback",
			summary: "Synthetic protocol demo evidence A",
		});
		const evidenceB = store.observe({
			source: { kind: "feedback", id: "demo-evidence-b" },
			context: { project: "local-demo", domain: "math" },
			inputHash: hashEvolutionValue({ source: "demo-b" }),
			configurationHash: "synthetic-demo-config",
			outcome: "feedback",
			summary: "Synthetic protocol demo evidence B",
		});
		const scope = { kind: "domain", id: "math" } as const;
		const candidateA = store.propose({
			dimension: "INV",
			scope,
			baseRevision: null,
			cue: "When checking a calculation",
			instruction: "candidate A",
			evidenceIds: [evidenceA.id],
		});
		const candidateB = store.propose({
			dimension: "INV",
			scope,
			baseRevision: null,
			cue: "When checking a calculation",
			instruction: "candidate B",
			evidenceIds: [evidenceB.id],
		});
		const probeCase: EvolutionSourceCase = {
			caseId: "synthetic-probe-case",
			domain: "math",
			repetition: 0,
			input: { question: "synthetic probe" },
		};
		const qualificationCase: EvolutionSourceCase = {
			caseId: "synthetic-qualification-case",
			domain: "math",
			repetition: 0,
			input: { question: "synthetic held-out check" },
		};
		const caseSet = (testCase: EvolutionSourceCase) => ({
			expectedCases: [{
				caseId: testCase.caseId,
				domain: testCase.domain,
				repetition: testCase.repetition,
				inputHash: hashEvolutionValue(testCase.input),
			}],
			cases: [testCase],
		});
		const configuration: EvolutionRunConfiguration = {
			runtime: "synthetic-offline-demo-v1",
			model: { provider: "local-demo", id: "deterministic-protocol-example" },
			thinkingLevel: "off",
			tools: [],
		};
		const gains: Record<string, number> = { "candidate A": 0.1, "candidate B": 0.2, "complete replacement": 0.3 };
		const result = await searchHarnessEvolution({
			store,
			candidateIds: [candidateA.id, candidateB.id],
			context: { project: "local-demo" },
			probe: caseSet(probeCase),
			qualification: caseSet(qualificationCase),
			configuration,
			evaluator: {
				identity: "synthetic-score-rubric",
				implementationHash: "synthetic-protocol-example-v1",
				score: ({ baselineOutput, candidateOutput }) => ({
					baseline: (baselineOutput as { score: number }).score,
					candidate: (candidateOutput as { score: number }).score,
				}),
			},
			execute: ({ arm, candidate, case: testCase }) => ({
				runId: `${candidate.id}-${testCase.caseId}-${arm}`,
				valid: true,
				output: {
					score:
						arm === "baseline"
							? 0.4
							: 0.4 + (gains[candidate.instruction] ?? 0) * (testCase.caseId === qualificationCase.caseId ? 0.4 : 1),
				},
			}),
			maxCandidates: 3,
			compose: ({ scope: compositionScope, dimension, baseRevision, evidenceIds }): EvolutionCandidateInput => ({
				dimension,
				scope: compositionScope,
				baseRevision,
				cue: "When checking a calculation",
				instruction: "complete replacement",
				evidenceIds: [...evidenceIds],
			}),
		});

		console.log("Offline protocol demo only: synthetic scores do not establish real improvement.");
		console.log(`Probe receipts: ${result.probes.map(({ receipt }) => `${receipt.id} (${receipt.eligible ? "eligible" : "ineligible"})`).join(", ")}`);
		if (result.qualification) {
			console.log(
				`Qualification receipt: ${result.qualification.receipt.id} (${result.qualification.passed ? "passed" : "failed"}); candidate ${result.qualification.candidate.id}`,
			);
		} else {
			console.log(`Qualification: not run${result.stoppedReason ? `; ${result.stoppedReason}` : "; no eligible measurable probe winner"}`);
		}
		console.log(`Accepted automatically: no; current math revision is ${store.snapshot(scope).revision ?? "<none>"}.`);
	} finally {
		store.close();
		await rm(directory, { recursive: true, force: true });
	}
}

await main();
