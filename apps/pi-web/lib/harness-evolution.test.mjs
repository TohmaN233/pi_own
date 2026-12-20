import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false });
const { createWebHarnessEvolutionExtension } = await jiti.import("./harness-evolution.ts");
const { EvolutionStore, hashEvolutionValue } = await jiti.import("../../../packages/coding-agent/src/core/harness-evolution/store.ts");

test("inline harness evolution records ordinary outcomes while respecting scoped and tools-disabled settings", async () => {
	const scenarios = [
		{ name: "ordinary", tools: true, learningScope: false, hasGuidance: true, hasTools: true },
		{ name: "learningScope", tools: true, learningScope: true, hasGuidance: false, hasTools: false },
		{ name: "toolsfalse", tools: false, learningScope: false, hasGuidance: true, hasTools: false },
	];

	for (const scenario of scenarios) {
		const root = mkdtempSync(join(tmpdir(), `pi-web-harness-evolution-${scenario.name}-`));
		const agentDir = join(root, "agent");
		const projectDir = join(root, "project");
		mkdirSync(agentDir);
		mkdirSync(projectDir);
		const databasePath = join(agentDir, "harness-evolution.sqlite");
		seedAcceptedGlobalGuidance(databasePath, resolve(projectDir));

		const handlers = new Map();
		const registrations = { flags: [], tools: [], commands: [], entries: [] };
		const eventListeners = new Map();
		const activeTools = new Set(["read"]);
		const extension = createWebHarnessEvolutionExtension({
			agentDir,
			domain: "math",
			tools: scenario.tools,
			learningScope: scenario.learningScope,
		});
		assert.equal(extension.name, "pi-web-harness-evolution");
		assert.equal(extension.hidden, true);
		extension.factory({
			registerFlag(name, options) { registrations.flags.push({ name, options }); },
			registerTool(definition) { registrations.tools.push(definition); },
			registerCommand(name, definition) { registrations.commands.push({ name, definition }); },
			appendEntry(customType, data) { registrations.entries.push({ customType, data }); },
			sendMessage() {},
			getFlag() { return undefined; },
			getActiveTools() { return [...activeTools]; },
			getAllTools() { return [{ name: "read", description: "Read a fixture", parameters: { type: "object" } }]; },
			getThinkingLevel() { return "off"; },
			on(name, handler) { handlers.set(name, handler); },
			events: {
				on(name, handler) {
					const listeners = eventListeners.get(name) ?? new Set();
					listeners.add(handler);
					eventListeners.set(name, listeners);
					return () => listeners.delete(handler);
				},
			},
		});

		assert.deepEqual(registrations.flags.map(({ name, options }) => [name, options.default]), [["harness-evolution", true]]);
		assert.equal(registrations.tools.some(({ name }) => name === "harness_evolution"), scenario.hasTools);
		assert.equal(registrations.commands.some(({ name }) => name === "evolution"), scenario.hasTools);

		const sessionFile = join(root, "sessions", "session.jsonl");
		let effectiveSystemPrompt = "base prompt";
		const context = {
			cwd: projectDir,
			model: { provider: "offline-fixture", id: "deterministic" },
			thinkingLevel: "off",
			getSystemPrompt: () => effectiveSystemPrompt,
			ui: { notify() {} },
			sessionManager: {
				getSessionId: () => `session-${scenario.name}`,
				getSessionFile: () => sessionFile,
				getLeafId: () => "leaf-1",
			},
		};
		handlers.get("session_start")({}, context);
		const promptResult = handlers.get("before_agent_start")(
			{ prompt: "solve 2 + 2", images: [], systemPrompt: "base prompt" },
			context,
		);
		if (promptResult?.systemPrompt) effectiveSystemPrompt = promptResult.systemPrompt;
		handlers.get("agent_start")({}, context);
		if (scenario.hasGuidance) {
			assert.match(promptResult.systemPrompt, /Accepted harness guidance/);
			assert.match(promptResult.systemPrompt, /Check assumptions across domains/);
		} else {
			assert.equal(promptResult, undefined, "learning-scoped runs do not receive unqualified guidance");
		}
		handlers.get("message_end")({
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "4" }] },
		});
		handlers.get("agent_settled")({}, context);
		handlers.get("session_shutdown")({}, context);

		const recorded = new EvolutionStore(databasePath);
		try {
			const observations = recorded.observations({ project: resolve(projectDir), domain: "math" });
			const settledSessions = observations.filter(({ source }) => source.id.startsWith(`session-${scenario.name}:`));
			assert.equal(settledSessions.length, 1, `${scenario.name} should automatically record one settled session`);
			assert.equal(settledSessions[0].source.kind, "session");
			assert.equal(settledSessions[0].outcome, "completed");
			assert.match(settledSessions[0].summary, /Task quality is unassessed/);
			assert.equal(registrations.entries.length, 1);
			assert.equal(registrations.entries[0].customType, "harness-evolution-observation");
		} finally {
			recorded.close();
			rmSync(root, { recursive: true, force: true });
		}
	}
});

function seedAcceptedGlobalGuidance(databasePath, project) {
	const store = new EvolutionStore(databasePath);
	try {
		const observations = ["math", "science"].map((domain) =>
			store.observe({
				source: { kind: "session", id: `seed-${domain}` },
				context: { project, domain },
				inputHash: hashEvolutionValue({ domain }),
				configurationHash: "seed-configuration",
				outcome: "completed",
				summary: `Verified ${domain} example`,
			}),
		);
		const candidate = store.propose({
			dimension: "INV",
			scope: { kind: "global" },
			baseRevision: null,
			cue: "When a task spans assumptions from different fields",
			instruction: "Check assumptions across domains before reporting the result.",
			evidenceIds: observations.map(({ id }) => id),
		});
		const expectedCases = ["math", "science"].map((domain) => ({
			caseId: `seed-${domain}`,
			domain,
			inputHash: hashEvolutionValue({ input: domain }),
			repetition: 0,
		}));
		const guidanceScopes = [
			{ kind: "global" },
			...expectedCases.map(({ domain }) => ({ kind: "domain", id: domain })),
			candidate.scope,
		];
		const uniqueGuidanceScopes = new Map(
			guidanceScopes.map((scope) => [scope.kind === "global" ? "global" : `${scope.kind}:${scope.id}`, scope]),
		);
		const evaluation = store.recordEvaluation({
			candidateId: candidate.id,
			baseRevision: null,
			configurationHash: "seed-eval-configuration",
			evaluatorHash: "seed-evaluator",
			guidanceRevisions: [...uniqueGuidanceScopes.values()].map((scope) => ({
				scope,
				revision: store.snapshot(scope).revision,
			})),
			expectedCases,
			cases: expectedCases.map((testCase, index) => ({
				...testCase,
				baseline: { runId: `seed-baseline-${index}`, valid: true, quality: 0.3 },
				candidate: { runId: `seed-candidate-${index}`, valid: true, quality: 0.6 },
			})),
		});
		assert.equal(evaluation.eligible, true);
		store.accept(candidate.id, evaluation.id, null);
	} finally {
		store.close();
	}
}
