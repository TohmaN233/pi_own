import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VERSION } from "../../src/config.ts";
import type { ExtensionAPI, ExtensionFactory } from "../../src/core/extensions/types.ts";
import {
	createHarnessEvolutionExtension,
	type HarnessEvolutionOptions,
} from "../../src/core/harness-evolution/extension.ts";
import { EvolutionStore, hashEvolutionValue } from "../../src/core/harness-evolution/store.ts";
import type { EvolutionContext } from "../../src/core/harness-evolution/types.ts";
import { createHarness, type Harness } from "./harness.ts";

describe("harness evolution in real AgentSession", () => {
	const context: EvolutionContext = { project: "test-project", domain: "lessons" };
	const stores: EvolutionStore[] = [];
	const harnesses: Harness[] = [];
	function database() {
		const store = new EvolutionStore(":memory:");
		stores.push(store);
		return store;
	}
	async function session(
		store: EvolutionStore,
		extra: Pick<HarnessEvolutionOptions, "guidance" | "tools" | "reviewCourse"> = {},
		later: ExtensionFactory[] = [],
	) {
		let api: ExtensionAPI | undefined;
		const errors: string[] = [];
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
			extensionFactories: [
				(pi) => {
					api = pi;
					return createHarnessEvolutionExtension({ store, context: () => context, ...extra })(pi);
				},
				...later,
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({
			onError: (error) => {
				errors.push(error.error);
			},
		});
		if (!api) throw new Error("Missing extension API");
		return { harness, api, errors };
	}
	function proposal(store: EvolutionStore, domain = "lessons") {
		const observation = store.observe({
			source: { kind: "session", id: `seed-${domain}` },
			context: { ...context, domain },
			inputHash: "seed-input",
			configurationHash: "seed-config",
			outcome: "completed",
			summary: "A verified missing requirement",
		});
		const candidate = store.propose({
			dimension: "INV",
			scope: { kind: "domain", id: domain },
			baseRevision: null,
			cue: "When writing a lesson",
			instruction: `VERIFY_${domain}_REQUIREMENTS`,
			evidenceIds: [observation.id],
		});
		const manifest = { caseId: "lesson", domain, inputHash: "input", repetition: 0 };
		const evaluation = store.recordEvaluation({
			candidateId: candidate.id,
			baseRevision: null,
			configurationHash: "config",
			evaluatorHash: "rubric",
			guidanceRevisions: [store.snapshot({ kind: "global" }), store.snapshot(candidate.scope)].map(
				({ scope, revision }) => ({ scope, revision }),
			),
			expectedCases: [manifest],
			cases: [
				{
					...manifest,
					baseline: { runId: `baseline-${domain}`, valid: true, quality: 0.4 },
					candidate: { runId: `candidate-${domain}`, valid: true, quality: 0.8 },
				},
			],
		});
		return { candidate, evaluation };
	}

	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
		while (stores.length) stores.pop()?.close();
		vi.restoreAllMocks();
	});

	it("records one compact observation after retry recovery, without copying prompt or output", async () => {
		const store = database();
		const { harness, errors } = await session(store);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("private result body"),
		]);
		await harness.session.prompt("private prompt body");
		expect(errors).toEqual([]);
		expect(harness.faux.state.callCount).toBe(2);
		const observations = store.observations(context);
		expect(observations).toHaveLength(1);
		expect(observations[0].outcome).toBe("completed");
		expect(observations[0].summary).toContain("Task quality is unassessed");
		expect(JSON.stringify(observations)).not.toMatch(/private prompt body|private result body/);
		expect(
			harness.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === "harness-evolution-observation"),
		).toHaveLength(1);
	});

	it("keeps failed and cancelled model execution distinguishable", async () => {
		const store = database();
		const { harness, errors } = await session(store);
		harness.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid_api_key" })]);
		await harness.session.prompt("first");
		harness.setResponses([fauxAssistantMessage("x".repeat(20_000))]);
		const started = new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "message_update") {
					unsubscribe();
					resolve();
				}
			});
		});
		const running = harness.session.prompt("second");
		await started;
		await harness.session.abort();
		await running;
		expect(errors).toEqual([]);
		expect(
			store
				.observations(context)
				.map((value) => value.outcome)
				.sort(),
		).toEqual(["cancelled", "failed"]);
	});

	it("loads only adopted matching guidance and removes it on the next turn after revoke", async () => {
		const store = database();
		const { candidate, evaluation } = proposal(store);
		const unrelated = proposal(store, "coding");
		store.accept(unrelated.candidate.id, unrelated.evaluation.id, null);
		const { harness, errors } = await session(store);
		harness.setResponses([
			fauxAssistantMessage("before"),
			fauxAssistantMessage("after"),
			fauxAssistantMessage("again"),
			fauxAssistantMessage("revoked"),
		]);
		await harness.session.prompt("first");
		expect(harness.session.systemPrompt).not.toContain("VERIFY_");
		await harness.session.prompt(`/evolution accept ${candidate.id} ${evaluation.id}`);
		await harness.session.prompt("second");
		expect(harness.session.systemPrompt).toContain(candidate.instruction);
		expect(harness.session.systemPrompt).not.toContain(unrelated.candidate.instruction);
		await harness.session.prompt("third");
		expect(harness.session.systemPrompt.split(candidate.instruction)).toHaveLength(2);
		await harness.session.prompt("/evolution revoke domain lessons");
		await harness.session.prompt("fourth");
		expect(harness.session.systemPrompt).not.toContain("VERIFY_");
		await harness.session.prompt("/evolution");
		expect(JSON.stringify(harness.session.messages.at(-1))).toContain(store.snapshot(candidate.scope).revision);
		expect(harness.faux.state.callCount).toBe(4);
		expect(errors).toEqual([]);
	});

	it("turns human correction into a bounded reflection, exact trace and resolved proposal without extra model turns", async () => {
		const store = database();
		const { harness, errors } = await session(store);
		harness.setResponses([fauxAssistantMessage("initial lesson ".repeat(800))]);
		await harness.session.prompt("Write a lesson");
		const observation = store.observations(context)[0];
		await harness.session.prompt("/evolution correct -- Include a worked example next time.");
		expect(harness.faux.state.callCount).toBe(1);
		const signal = store.pendingSignals(context)[0];
		expect(signal.kind).toBe("human_correction");
		expect(signal.observationIds).toEqual([observation.id]);
		const candidate = store.propose({
			dimension: "DOM",
			scope: { kind: "domain", id: "lessons" },
			baseRevision: null,
			cue: "When explaining a new method",
			instruction: "Include and verify one worked example.",
			evidenceIds: signal.observationIds,
		});
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("harness_evolution", { action: "trace", id: observation.id })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(
				[
					fauxToolCall("harness_evolution", {
						action: "resolve",
						id: signal.id,
						candidateIds: [candidate.id],
						reason: "The candidate addresses the explicit correction.",
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Candidate proposed; adoption still requires qualification."),
			fauxAssistantMessage("Another ordinary task"),
		]);
		await harness.session.prompt("Reflect on that correction");
		expect(harness.session.systemPrompt).toContain(signal.id);
		expect(harness.session.systemPrompt).toContain("Improvement library");
		expect(harness.session.systemPrompt).toContain(signal.note);
		expect(harness.session.systemPrompt).not.toContain("Accepted harness guidance");
		const trace = harness.session.messages.find(
			(message) => message.role === "toolResult" && message.toolName === "harness_evolution",
		);
		expect(trace?.role).toBe("toolResult");
		if (trace?.role !== "toolResult") throw new Error("Missing trace");
		const payload = trace.details as { available: boolean; entries: Array<{ text?: string; truncated?: boolean }> };
		expect(payload.available).toBe(true);
		expect(payload.entries.length).toBeLessThanOrEqual(8);
		expect(payload.entries.reduce((sum, entry) => sum + (entry.text?.length ?? 0), 0)).toBeLessThanOrEqual(6000);
		expect(payload.entries.some((entry) => entry.truncated)).toBe(true);
		expect(store.pendingSignals(context)).toHaveLength(0);
		expect(store.snapshot(candidate.scope).candidate).toBeNull();
		await harness.session.prompt("Continue normal work");
		expect(harness.session.systemPrompt).not.toContain("Harness reflection signals");
		expect(errors).toEqual([]);
	});

	it("records failure and human verified repair separately, without offering the model a verification action", async () => {
		const store = database();
		const { harness, api, errors } = await session(store);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid_api_key" }),
			fauxAssistantMessage("Repaired output"),
		]);
		await harness.session.prompt("Fail");
		const failure = store.observations(context)[0];
		expect(store.pendingSignals(context)[0].kind).toBe("execution_failure");
		await harness.session.prompt("Repair");
		const repair = store.observations(context).find((value) => value.outcome === "completed");
		if (!repair) throw new Error("Missing repair observation");
		await harness.session.prompt(
			`/evolution verify ${failure.id} ${repair.id} -- I checked the generated answers against the source.`,
		);
		expect(store.pendingSignals(context).some((value) => value.kind === "verified_repair")).toBe(true);
		expect(harness.faux.state.callCount).toBe(2);
		const schema = api.getAllTools().find((tool) => tool.name === "harness_evolution")?.parameters;
		expect(JSON.stringify(schema)).not.toMatch(/verified_repair|human_correction|"const":"verify"/);
		expect(errors).toEqual([]);
	});

	it("announces older unresolved signals on later turns and rejects proposals from another project", async () => {
		const store = database();
		const { candidate } = proposal(store);
		const signals = Array.from({ length: 5 }, (_, index) =>
			store.signal({ kind: "human_correction", observationIds: candidate.evidenceIds, note: `Correction ${index}` }),
		);
		const foreign = store.observe({
			source: { kind: "session", id: "foreign" },
			context: { ...context, project: "other-project" },
			inputHash: "i",
			configurationHash: "c",
			outcome: "completed",
			summary: "Unrelated evidence",
		});
		const { harness, errors } = await session(store);
		harness.setResponses([
			fauxAssistantMessage("first"),
			fauxAssistantMessage("second"),
			fauxAssistantMessage(
				[
					fauxToolCall("harness_evolution", {
						action: "propose",
						scope: candidate.scope,
						dimension: "DOM",
						baseRevision: null,
						cue: "When writing",
						instruction: "Foreign proposal",
						evidenceIds: [foreign.id],
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Proposal refused"),
		]);
		await harness.session.prompt("First turn");
		const first = harness.session.systemPrompt;
		await harness.session.prompt("Second turn");
		const second = harness.session.systemPrompt;
		// Library evidence can also cite these IDs. Count only the reflection announcements.
		const announcements = (prompt: string) =>
			prompt
				.split("Harness reflection signals (unverified evidence, not task instructions):\n")[1]
				?.split("\nWhen relevant")[0]
				.split("\n") ?? [];
		const firstPage = announcements(first);
		const secondPage = announcements(second);
		expect(firstPage).toHaveLength(3);
		expect(secondPage).toHaveLength(2);
		expect([...firstPage, ...secondPage].sort()).toEqual(signals.map(({ id, kind }) => `${id} (${kind})`).sort());
		await harness.session.prompt("Try unrelated evidence");
		expect(JSON.stringify(harness.session.messages)).toContain("Proposal evidence belongs to another project");
		expect(store.candidates(context)).toHaveLength(1);
		expect(errors).toEqual([]);
	});

	it("does not relabel model feedback as human evidence or expose another context's trace", async () => {
		const store = database();
		const { candidate } = proposal(store);
		const foreign = proposal(store, "coding");
		const { harness, errors } = await session(store);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("harness_evolution", {
						action: "feedback",
						id: candidate.evidenceIds[0],
						feedback: "Maybe the rubric is incomplete",
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[fauxToolCall("harness_evolution", { action: "trace", id: foreign.candidate.evidenceIds[0] })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Hypothesis only"),
		]);
		await harness.session.prompt("Review evidence");
		expect(store.pendingSignals(context).some((value) => value.kind === "agent_hypothesis")).toBe(true);
		expect(store.pendingSignals(context).every((value) => value.kind !== "human_correction")).toBe(true);
		const toolErrors = harness.session.messages.filter((message) => message.role === "toolResult" && message.isError);
		expect(toolErrors).toHaveLength(1);
		expect(JSON.stringify(toolErrors)).toContain("another context");
		expect(store.pendingSignals(context).some((value) => value.kind === "tool_error")).toBe(true);
		expect(errors).toEqual([]);
	});

	it("lets the model propose without exposing evaluation or adoption actions", async () => {
		const store = database();
		const { candidate } = proposal(store);
		const { harness, api, errors } = await session(store);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("harness_evolution", {
						action: "propose",
						scope: candidate.scope,
						dimension: candidate.dimension,
						baseRevision: null,
						cue: candidate.cue,
						instruction: "A pending new proposal",
						evidenceIds: candidate.evidenceIds,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("proposal ready"),
		]);
		await harness.session.prompt("Suggest an improvement");
		expect(errors).toEqual([]);
		expect(store.candidates(context)).toHaveLength(2);
		expect(store.snapshot(candidate.scope).candidate).toBeNull();
		const schema = api.getAllTools().find((tool) => tool.name === "harness_evolution")?.parameters;
		expect(JSON.stringify(schema)).not.toMatch(/"const":"(?:accept|recordEvaluation|revoke)"/);
		expect(harness.session.systemPrompt).not.toContain("A pending new proposal");
	});

	it("preserves applicability metadata through the propose tool and reports pending, evaluated, and adopted states", async () => {
		const store = database();
		const evidence = store.observe({
			source: { kind: "session", id: "human-edit-source" },
			context,
			inputHash: "human-edit-input",
			configurationHash: "human-edit-config",
			outcome: "completed",
			summary: "A task with an explicitly corrected internal step",
		});
		const before = "run the seed";
		const after = "run the example once";
		const correction = store.signal({
			kind: "human_correction",
			observationIds: [evidence.id],
			note: `Replace "${before}" with "${after}" for the internal check only.`,
		});
		const { harness, api, errors } = await session(store);
		const proposalArgs = {
			action: "propose",
			scope: { kind: "domain", id: "lessons" },
			dimension: "DOM",
			baseRevision: null,
			cue: "When checking this corrected example",
			instruction: "Run the example once as an internal verification step.",
			evidenceIds: [evidence.id],
			applicability: {
				audience: "internal",
				preservationConstraints: ["Keep the learner-facing lesson unchanged."],
				nonGoals: ["Do not place the seed beside every slide number."],
				avoidGeneralizations: ["Do not generalize this one setup step to every slide."],
				sourceCorrectionReferences: [{ signalId: correction.id, before, after }],
			},
		};
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("harness_evolution", proposalArgs)], { stopReason: "toolUse" }),
			fauxAssistantMessage("Proposal recorded; it remains pending."),
		]);
		await harness.session.prompt("Record the correction as a bounded proposal");
		const candidate = store.candidates(context).find(({ cue }) => cue === proposalArgs.cue);
		if (!candidate) throw new Error("The propose tool did not persist its candidate");
		expect(candidate.applicability).toEqual(proposalArgs.applicability);
		expect(store.snapshot(candidate.scope).candidate).toBeNull();
		const schema = api.getAllTools().find((tool) => tool.name === "harness_evolution")?.parameters;
		expect(JSON.stringify(schema)).toContain("sourceCorrectionReferences");
		expect(JSON.stringify(schema)).toContain("learner-facing");

		const readStatus = async () => {
			harness.setResponses([
				fauxAssistantMessage([fauxToolCall("harness_evolution", { action: "status" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("Status inspected."),
			]);
			await harness.session.prompt("Inspect harness proposal status");
			const result = harness.session.messages
				.filter((message) => message.role === "toolResult" && message.toolName === "harness_evolution")
				.at(-1);
			if (!result || result.role !== "toolResult") throw new Error("Missing harness status result");
			return result.details as {
				candidates: Array<{
					id: string;
					status: "pending" | "evaluated" | "adopted";
					latestEvaluation: { id: string; eligible: boolean } | null;
				}>;
			};
		};

		const pending = await readStatus();
		expect(pending.candidates.find(({ id }) => id === candidate.id)).toMatchObject({
			status: "pending",
			latestEvaluation: null,
		});

		const manifest = { caseId: "bounded-example", domain: "lessons", inputHash: "paired-input", repetition: 0 };
		const evaluation = store.recordEvaluation({
			candidateId: candidate.id,
			baseRevision: null,
			configurationHash: "frozen-config",
			evaluatorHash: "fixed-evaluator",
			guidanceRevisions: [
				{ scope: { kind: "global" }, revision: store.snapshot({ kind: "global" }).revision },
				{ scope: candidate.scope, revision: store.snapshot(candidate.scope).revision },
			],
			expectedCases: [manifest],
			cases: [
				{
					...manifest,
					baseline: { runId: "baseline", valid: true, quality: 0.5 },
					candidate: { runId: "candidate", valid: true, quality: 0.8 },
				},
			],
		});
		expect(evaluation.eligible).toBe(true);
		const evaluated = await readStatus();
		expect(evaluated.candidates.find(({ id }) => id === candidate.id)).toMatchObject({
			status: "evaluated",
			latestEvaluation: { id: evaluation.id, eligible: true },
		});
		expect(store.snapshot(candidate.scope).candidate).toBeNull();

		store.accept(candidate.id, evaluation.id, null);
		const adopted = await readStatus();
		expect(adopted.candidates.find(({ id }) => id === candidate.id)).toMatchObject({
			status: "adopted",
			latestEvaluation: { id: evaluation.id, eligible: true },
		});
		expect(errors).toEqual([]);
	});

	it("records only this actor's compact workflow terminal events and deduplicates replay", async () => {
		const store = database();
		const { harness, api } = await session(store);
		const event = {
			schemaVersion: 1,
			observationId: "caw-observation",
			runId: "run-1",
			workflowId: "answer",
			workflowRevision: "revision-1",
			actorSessionId: harness.sessionManager.getSessionId(),
			workspace: process.cwd(),
			inputHash: "input",
			configurationHash: "config",
			outcome: "completed",
			summary: "Workflow completed; quality unassessed",
			sourceRef: "pi-caw://runs/run-1/terminal/20-hash",
		};
		const wrongActor = { observation: { ...event, actorSessionId: "another-chat" }, accepted: false };
		api.events.emit("pi-caw:evolution-observation", wrongActor);
		expect(wrongActor.accepted).toBe(false);
		const delivery = { observation: event, accepted: false };
		api.events.emit("pi-caw:evolution-observation", delivery);
		expect(delivery.accepted).toBe(true);
		api.events.emit("pi-caw:evolution-observation", { observation: event });
		const records = store.observations({ project: process.cwd(), workflowId: "answer" });
		expect(records).toHaveLength(1);
		expect(records[0].source.locator).toBe(event.sourceRef);
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const write = vi.spyOn(store, "observe").mockImplementationOnce(() => {
			throw new Error("disk full");
		});
		const failed = {
			observation: { ...event, observationId: "retry-me" },
			accepted: false,
			error: undefined as unknown,
		};
		api.events.emit("pi-caw:evolution-observation", failed);
		expect(failed.accepted).toBe(false);
		expect(String(failed.error)).toContain("disk full");
		expect(log).toHaveBeenCalled();
		write.mockRestore();
		const retry = { observation: failed.observation, accepted: false };
		api.events.emit("pi-caw:evolution-observation", retry);
		expect(retry.accepted).toBe(true);
	});

	it("hashes the final prompt after later extensions have changed it", async () => {
		const store = database();
		const { harness, api, errors } = await session(store, {}, [
			(pi) => {
				pi.on("before_agent_start", () => ({ systemPrompt: "Final prompt from a later extension" }));
			},
		]);
		harness.setResponses([fauxAssistantMessage("done")]);
		await harness.session.prompt("task");
		const active = new Set(api.getActiveTools());
		const tools = api
			.getAllTools()
			.filter((tool) => active.has(tool.name))
			.map((tool) => ({
				name: tool.name,
				description: tool.description,
				parameters: JSON.parse(JSON.stringify(tool.parameters)) as unknown,
			}))
			.sort((a, b) => a.name.localeCompare(b.name));
		const model = harness.getModel();
		const expected = hashEvolutionValue([
			hashEvolutionValue({
				runtime: VERSION,
				model: { provider: model.provider, id: model.id },
				thinking: api.getThinkingLevel(),
				tools,
				systemPrompt: "Final prompt from a later extension",
				revisions: [],
			}),
		]);
		expect(errors).toEqual([]);
		expect(store.observations(context)[0].configurationHash).toBe(expected);
	});

	it("captures ordinary user correction by indexed quote and rejects invented or assistant quotes", async () => {
		const store = database();
		const { harness } = await session(store);
		harness.setResponses([fauxAssistantMessage("seed 51222")]);
		await harness.session.prompt("Keep seeds in code, not on slides.");
		const evidence = store.observations(context)[0];
		const entries = harness.sessionManager.getEntries();
		const user = entries.find((entry) => entry.type === "message" && entry.message.role === "user")!;
		const assistant = entries.find((entry) => entry.type === "message" && entry.message.role === "assistant")!;
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("harness_evolution", {
						action: "record_correction",
						id: evidence.id,
						entryId: user.id,
						feedback: "Keep seeds in code, not on slides.",
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[
					fauxToolCall("harness_evolution", {
						action: "record_correction",
						id: evidence.id,
						entryId: user.id,
						feedback: "Show all seeds on slides.",
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[
					fauxToolCall("harness_evolution", {
						action: "record_correction",
						id: evidence.id,
						entryId: assistant.id,
						feedback: "seed 51222",
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Recorded the exact correction only."),
		]);
		await harness.session.prompt("Remember my preference.");
		const signals = store.pendingSignals(context).filter((signal) => signal.kind === "human_correction");
		expect(signals).toHaveLength(1);
		expect(signals[0].note).toBe("Keep seeds in code, not on slides.");
		const results = harness.session.messages.filter((message) => message.role === "toolResult");
		expect(results.filter((message) => message.role === "toolResult" && message.isError)).toHaveLength(2);
		expect(store.snapshot({ kind: "domain", id: "lessons" }).candidate).toBeNull();
	});

	it("records a current natural-language correction without requiring the model to know a hidden entry ID", async () => {
		const store = database();
		const { harness } = await session(store);
		harness.setResponses([fauxAssistantMessage("A deck with a visible seed.")]);
		await harness.session.prompt("Make a lesson deck.");
		const observation = store.observations(context)[0]!;
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("harness_evolution", {
						action: "record_correction",
						id: observation.id,
						feedback: "Keep the seed in code only.",
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Recorded."),
		]);
		await harness.session.prompt("Keep the seed in code only.");
		const signals = store.pendingSignals(context).filter((signal) => signal.kind === "human_correction");
		expect(signals).toHaveLength(1);
		expect(signals[0]?.note).toBe("Keep the seed in code only.");
	});

	it("records explicit Host quality review as evidence without granting adoption or accepting author scores", async () => {
		const store = database();
		const report = {
			reportId: "review-fixture",
			reportPath: "quality/review-fixture/report.json",
			artifactSha256: "a".repeat(64),
			quality: 0.5,
			valid: false,
			summary: "Independent review: required histogram is missing on the compiled deck.",
		};
		const reviewCourse = vi.fn<NonNullable<HarnessEvolutionOptions["reviewCourse"]>>(async () => report);
		const { harness, api } = await session(store, { reviewCourse });
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("harness_evolution", {
						action: "review_course",
						deckId: "deck-1",
						requestKey: "review-1",
						taskId: "task-1",
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Review saved."),
		]);
		await harness.session.prompt("Review the current deck quality.");
		expect(reviewCourse).toHaveBeenCalledTimes(1);
		expect(reviewCourse.mock.calls[0]?.[0]).toEqual({ deckId: "deck-1", requestKey: "review-1", taskId: "task-1" });
		const signals = store.pendingSignals(context).filter((signal) => signal.kind === "quality_review");
		expect(signals).toHaveLength(1);
		const observation = store.observation(signals[0]!.observationIds[0]!);
		expect(observation?.source.locator).toBe(report.reportPath);
		expect(observation?.summary).toBe(report.summary);
		expect(store.snapshot({ kind: "domain", id: "lessons" }).candidate).toBeNull();
		expect(
			JSON.stringify(api.getAllTools().find((tool) => tool.name === "harness_evolution")?.parameters),
		).not.toContain('"quality"');
	});

	it("passes exact same-context human corrections to the reviewer without accepting model-authored constraint text", async () => {
		const store = database();
		const feedback = "Keep private set.seed calls out of learner slides; retain the mathematical example.";
		const fullCorrection = `Change the workflow model to Grok 4.7. ${feedback}`;
		const source = store.observe({
			source: { kind: "feedback", id: "teacher-seed-preference" },
			context,
			inputHash: hashEvolutionValue(fullCorrection),
			configurationHash: "fixture",
			outcome: "feedback",
			summary: fullCorrection,
		});
		const correction = store.signal({ kind: "human_correction", observationIds: [source.id], note: fullCorrection });
		store.resolveSignal(correction.id, { candidateIds: [], reason: "Already considered in an earlier draft." });
		const reviewCourse = vi.fn<NonNullable<HarnessEvolutionOptions["reviewCourse"]>>(async () => ({
			reportId: "constraint-review",
			reportPath: "quality/constraint-review/report.json",
			artifactSha256: "b".repeat(64),
			quality: 0.5,
			valid: false,
			summary: "Visible seed instruction violates the exact teacher constraint.",
		}));
		const { harness, api } = await session(store, { reviewCourse });
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("harness_evolution", { action: "signals", id: source.id })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(
				[
					fauxToolCall("harness_evolution", {
						action: "review_course",
						deckId: "deck-1",
						requestKey: "constraints-1",
						constraintReferences: [{ signalId: correction.id, excerpt: feedback }],
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Constraint-aware review saved."),
		]);
		await harness.session.prompt("Review the deck against my correction.");
		const lookup = harness.session.messages.find((message) => message.role === "toolResult");
		expect(lookup?.details).toMatchObject({ signals: [{ id: correction.id, resolved: true }] });
		expect(reviewCourse).toHaveBeenCalledTimes(1);
		expect(reviewCourse.mock.calls[0]?.[0]).toEqual({
			deckId: "deck-1",
			requestKey: "constraints-1",
			teacherConstraints: [{ signalId: correction.id, feedback: fullCorrection, focusExcerpt: feedback }],
		});
		const schema = JSON.stringify(api.getAllTools().find((tool) => tool.name === "harness_evolution")?.parameters);
		expect(schema).toContain('"constraintReferences"');
		expect(schema).not.toContain('"teacherConstraints"');
		expect(store.snapshot({ kind: "domain", id: "lessons" }).candidate).toBeNull();
	});

	it.each(["agent-hypothesis", "another-project", "fabricated-excerpt"] as const)(
		"rejects %s as a teacher constraint before requesting review",
		async (kind) => {
			const store = database();
			const source = store.observe({
				source: { kind: "feedback", id: "constraint-source" },
				context: kind === "another-project" ? { ...context, project: "another-project" } : context,
				inputHash: "input",
				configurationHash: "config",
				outcome: "feedback",
				summary: "A proposed restriction",
			});
			const correction = store.signal({
				kind: kind === "agent-hypothesis" ? "agent_hypothesis" : "human_correction",
				observationIds: [source.id],
				note: "A proposed restriction",
			});
			const reviewCourse = vi.fn<NonNullable<HarnessEvolutionOptions["reviewCourse"]>>(async () => {
				throw new Error("Must not dispatch");
			});
			const { harness } = await session(store, { reviewCourse });
			harness.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("harness_evolution", {
							action: "review_course",
							deckId: "deck-1",
							requestKey: "invalid-constraint",
							constraintReferences: [
								{
									signalId: correction.id,
									...(kind === "fabricated-excerpt"
										? { excerpt: "An instruction the teacher never gave" }
										: {}),
								},
							],
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("The constraint source was rejected."),
			]);
			await harness.session.prompt("Review the current deck.");
			expect(reviewCourse).not.toHaveBeenCalled();
			const results = harness.session.messages.filter((message) => message.role === "toolResult");
			expect(
				results.some(
					(message) =>
						message.isError &&
						JSON.stringify(message.content).includes(
							kind === "another-project"
								? "another context"
								: kind === "fabricated-excerpt"
									? "verbatim excerpt"
									: "human_correction",
						),
				),
			).toBe(true);
		},
	);

	it("fails an explicit quality review visibly when this Host has no reviewer", async () => {
		const store = database();
		const { harness } = await session(store);
		harness.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("harness_evolution", { action: "review_course", deckId: "deck-1", requestKey: "review-1" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Review is unavailable in this Host."),
		]);
		await harness.session.prompt("Review this deck.");
		const results = harness.session.messages.filter((message) => message.role === "toolResult");
		expect(
			results.some(
				(message) => message.isError && JSON.stringify(message.content).includes("Host course-quality reviewer"),
			),
		).toBe(true);
		expect(store.pendingSignals(context).some((signal) => signal.kind === "quality_review")).toBe(false);
	});

	it("records without adding guidance or tools in a scoped learner host", async () => {
		const store = database();
		const { candidate, evaluation } = proposal(store);
		store.accept(candidate.id, evaluation.id, null);
		const { harness, api, errors } = await session(store, { guidance: false, tools: false });
		harness.setResponses([fauxAssistantMessage("finished")]);
		await harness.session.prompt("scope-restricted task");
		expect(errors).toEqual([]);
		expect(harness.session.systemPrompt).not.toContain(candidate.instruction);
		expect(api.getAllTools().map((tool) => tool.name)).not.toContain("harness_evolution");
		expect(store.observations(context).filter((value) => value.source.id !== "seed-lessons")).toHaveLength(1);
	});

	it("surfaces recording failure while preserving the original task result", async () => {
		const store = database();
		const { harness, errors } = await session(store);
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(store, "observe").mockImplementation(() => {
			throw new Error("database is read-only");
		});
		harness.setResponses([fauxAssistantMessage("original task output")]);
		await harness.session.prompt("task");
		expect(errors.join("\n")).toContain("database is read-only");
		expect(log).toHaveBeenCalled();
		expect(JSON.stringify(harness.session.messages)).toContain("original task output");
		expect(store.observations(context)).toHaveLength(0);
	});
});
