import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false });
const { createWebHarnessEvolutionExtension } = await jiti.import("./harness-evolution.ts");
const { EvolutionStore, hashEvolutionValue } = await jiti.import(
	"../../../packages/coding-agent/src/core/harness-evolution/store.ts",
);
const installedCodingAgent = JSON.parse(
	readFileSync(new URL("../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url), "utf8"),
);

test("installed Pi SDK lifecycle records a completed ordinary session and loads accepted guidance", async () => {
	assert.equal(installedCodingAgent.version, "1.5.2", "the smoke must exercise the installed Web SDK version");
	const root = mkdtempSync(join(tmpdir(), "pi-web-harness-evolution-sdk-"));
	const agentDir = join(root, "agent");
	const projectDir = join(root, "project");
	mkdirSync(agentDir);
	mkdirSync(projectDir);
	const databasePath = join(agentDir, "harness-evolution.sqlite");
	seedAcceptedGlobalGuidance(databasePath, resolve(projectDir));

	const faux = registerFauxProvider();
	const model = faux.getModel();
	const credentials = new InMemoryCredentialStore();
	await credentials.modify(model.provider, async () => ({ type: "api_key", key: "offline-faux-key" }));
	let systemPromptSeenByProvider;
	faux.setResponses([
		(context) => {
			systemPromptSeenByProvider = context.messages
				.filter((message) => message.role === "system")
				.map((message) => JSON.stringify(message))
				.join("\n");
			return fauxAssistantMessage("local complete");
		},
	]);

	let session;
	try {
		const settingsManager = SettingsManager.inMemory();
		const modelRuntime = await ModelRuntime.create({
			credentials,
			modelsPath: null,
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		modelRuntime.registerProvider(model.provider, {
			baseUrl: model.baseUrl,
			api: model.api,
			models: [
				{
					id: model.id,
					name: model.name,
					api: model.api,
					reasoning: model.reasoning,
					input: model.input,
					cost: model.cost,
					contextWindow: model.contextWindow,
					maxTokens: model.maxTokens,
					baseUrl: model.baseUrl,
				},
			],
		});
		const extension = createWebHarnessEvolutionExtension({
			agentDir,
			runtimeVersion: "1.0.4",
			domain: "math",
			tools: true,
			learningScope: false,
		});
		const resourceLoader = new DefaultResourceLoader({
			cwd: projectDir,
			agentDir,
			settingsManager,
			extensionFactories: [extension],
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			systemPrompt: "You are a local test assistant.",
		});
		await resourceLoader.reload();
		assert.deepEqual(resourceLoader.getExtensions().errors, []);
		assert.equal(resourceLoader.getExtensions().extensions.length, 1);

		({ session } = await createAgentSession({
			cwd: projectDir,
			agentDir,
			modelRuntime,
			model,
			thinkingLevel: "off",
			noTools: "builtin",
			resourceLoader,
			sessionManager: SessionManager.inMemory(projectDir),
			settingsManager,
		}));
		const extensionErrors = [];
		await session.bindExtensions({ onError: error => extensionErrors.push(error.error) });
		const nativeSessionId = session.sessionManager.getSessionId();
		await session.prompt("Reply with exactly: local complete.");
		assert.equal(faux.state.callCount, 1, "the installed Pi SDK must make one local faux provider request");
		assert.match(systemPromptSeenByProvider, /Accepted harness guidance/);
		assert.match(systemPromptSeenByProvider, /Check assumptions across domains/);
		await session.prompt("/evolution correct -- Check the explanation against a worked example.");
		assert.equal(faux.state.callCount, 1, "human evidence does not start a model call");
		const pendingStore = new EvolutionStore(databasePath);
		let correction;
		try { correction = pendingStore.pendingSignals({ project: resolve(projectDir), domain: "math" })[0]; }
		finally { pendingStore.close(); }
		assert.equal(correction.kind, "human_correction");
		faux.setResponses([
			(context) => {
				systemPromptSeenByProvider = context.messages.filter(message => message.role === "system").map(message => JSON.stringify(message)).join("\n");
				return fauxAssistantMessage([fauxToolCall("harness_evolution", { action: "trace", id: correction.observationIds[0] })], { stopReason: "toolUse" });
			},
			fauxAssistantMessage("Evidence inspected; no automatic adoption."),
		]);
		await session.prompt("Inspect the correction evidence");
		assert.match(systemPromptSeenByProvider, /Harness reflection signals/);
		const trace = session.messages.find(message => message.role === "toolResult" && message.toolName === "harness_evolution");
		assert.equal(trace?.isError, false);
		assert.equal(trace?.details?.available, true);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("harness_evolution", { action: "record_correction", id: correction.observationIds[0], feedback: "Keep internal seeds out of learner slides." })], { stopReason: "toolUse" }),
			fauxAssistantMessage("The exact current user correction is recorded."),
		]);
		await session.prompt("Keep internal seeds out of learner slides.");
		const captured = session.messages.filter(message => message.role === "toolResult" && message.toolName === "harness_evolution").at(-1);
		assert.equal(captured?.isError, false, JSON.stringify(captured));
		const verifiedStore = new EvolutionStore(databasePath);
		try { assert.ok(verifiedStore.pendingSignals({ project: resolve(projectDir), domain: "math" }).some(signal => signal.kind === "human_correction" && signal.note === "Keep internal seeds out of learner slides.")); }
		finally { verifiedStore.close(); }
		assert.deepEqual(extensionErrors, []);
		// Reload is the SDK lifecycle boundary that emits session_shutdown to extensions;
		// plain AgentSession.dispose() only detaches handlers.
		await session.reload();
		await session.dispose();
		session = undefined;
		const recorded = new EvolutionStore(databasePath);
		try {
			const observations = recorded.observations({ project: resolve(projectDir), domain: "math" });
			const ordinary = observations.filter(
				({ source }) => source.kind === "session" && source.id.startsWith(`${nativeSessionId}:`),
			);
			assert.equal(ordinary.length, 3);
			assert.equal(ordinary[0].outcome, "completed");
			assert.match(ordinary[0].summary, /stop=stop/);
			assert.match(ordinary[0].summary, /Task quality is unassessed/);
			assert.equal(ordinary[0].context.domain, "math");
		} finally {
			recorded.close();
		}
	} finally {
		if (session) {
			try {
				await session.reload();
			} finally {
				await session.dispose();
			}
		}
		faux.unregister();
		rmSync(root, { recursive: true, force: true });
	}
});

function seedAcceptedGlobalGuidance(databasePath, project) {
	const store = new EvolutionStore(databasePath);
	try {
		const observations = ["math", "science"].map((domain) =>
			store.observe({
				source: { kind: "session", id: `sdk-seed-${domain}` },
				context: { project, domain },
				inputHash: hashEvolutionValue({ domain }),
				configurationHash: "sdk-seed-configuration",
				outcome: "completed",
				summary: `Verified ${domain} smoke fixture`,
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
			caseId: `sdk-seed-${domain}`,
			domain,
			inputHash: hashEvolutionValue({ input: domain }),
			repetition: 0,
		}));
		const evaluation = store.recordEvaluation({
			candidateId: candidate.id,
			baseRevision: null,
			configurationHash: "sdk-seed-evaluation-configuration",
			evaluatorHash: "sdk-seed-evaluator",
			guidanceRevisions: [
				{ scope: { kind: "global" }, revision: store.snapshot({ kind: "global" }).revision },
				...expectedCases.map(({ domain }) => {
					const scope = { kind: "domain", id: domain };
					return { scope, revision: store.snapshot(scope).revision };
				}),
			],
			expectedCases,
			cases: expectedCases.map((testCase, index) => ({
				...testCase,
				baseline: { runId: `sdk-seed-baseline-${index}`, valid: true, quality: 0.3 },
				candidate: { runId: `sdk-seed-candidate-${index}`, valid: true, quality: 0.6 },
			})),
		});
		assert.equal(evaluation.eligible, true);
		store.accept(candidate.id, evaluation.id, null);
	} finally {
		store.close();
	}
}
