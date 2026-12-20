import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { type Static, Type } from "typebox";
import { getAgentDir, VERSION } from "../../config.ts";
import { evolutionScopeMatches, renderEvolutionGuidance } from "./guidance.ts";
import { isOutcomeCorrection, renderEvolutionLibrary } from "./library.ts";
import { EvolutionStore, hashEvolutionValue } from "./store.ts";
import type {
	EvolutionContext,
	EvolutionObservation,
	EvolutionObservationInput,
	EvolutionScope,
	EvolutionSignal,
} from "./types.ts";

export interface HarnessEvolutionOptions {
	store?: EvolutionStore;
	databasePath?: string;
	/** Independently packaged Hosts supply their actual SDK version. */
	runtimeVersion?: string;
	context?: (context: HarnessEvolutionContext) => EvolutionContext;
	/** Scoped learner hosts may collect outcomes without loading additional instructions or tools. */
	guidance?: boolean;
	tools?: boolean;
	/** Explicit, independent Host assessment. Never accepts a model-authored score or adoption receipt. */
	reviewCourse?: (
		request: {
			deckId: string;
			requestKey: string;
			taskId?: string;
			/** Resolved from same-context human signals by this Host, never model-authored text. */
			teacherConstraints?: readonly { signalId: string; feedback: string; focusExcerpt?: string }[];
		},
		context: HarnessEvolutionContext,
		signal: AbortSignal | undefined,
	) => Promise<{
		reportId: string;
		reportPath: string;
		artifactSha256: string;
		quality: number | null;
		valid: boolean;
		summary: string;
	}>;
}

/** The small shared Host interface used by both source Pi and independently packaged Pi Web SDKs. */
export interface HarnessEvolutionContext {
	cwd: string;
	model?: { provider: string; id: string };
	thinkingLevel?: string;
	getSystemPrompt(): string;
	sessionManager: {
		getSessionId(): string;
		getSessionFile(): string | undefined;
		getLeafId(): string | null;
		getEntry?(id: string): unknown;
	};
	ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
}

interface EvolutionHostEvents {
	session_start: unknown;
	session_shutdown: unknown;
	before_agent_start: { prompt: string; images?: unknown[]; systemPrompt: string };
	agent_start: unknown;
	message_end: { message: { role: string; content?: unknown; stopReason?: string } };
	tool_execution_end: { isError: boolean };
	agent_settled: unknown;
}

export interface HarnessEvolutionHost {
	on<Event extends keyof EvolutionHostEvents>(
		event: Event,
		handler: (
			event: EvolutionHostEvents[Event],
			context: HarnessEvolutionContext,
		) => Event extends "before_agent_start" ? { systemPrompt: string } | undefined : void,
	): void;
	registerFlag(name: string, options: { type: "boolean"; default: boolean; description: string }): void;
	getFlag(name: string): boolean | string | undefined;
	getActiveTools(): string[];
	getAllTools(): Array<{ name: string; description: string; parameters: unknown }>;
	getThinkingLevel(): string;
	appendEntry(type: string, data: unknown): void;
	events: { on(channel: string, handler: (value: unknown) => void): () => void };
	registerTool(tool: {
		name: string;
		label: string;
		description: string;
		parameters: typeof toolSchema;
		execute(
			callId: string,
			args: Static<typeof toolSchema>,
			signal: AbortSignal | undefined,
			update: unknown,
			context: HarnessEvolutionContext,
		): Promise<{ content: Array<{ type: "text"; text: string }>; details: unknown }>;
	}): void;
	registerCommand(
		name: string,
		command: { description: string; handler(args: string, context: HarnessEvolutionContext): Promise<void> },
	): void;
	sendMessage(
		message: { customType: string; content: string; display: boolean },
		options: { triggerTurn: boolean },
	): void;
}

const scopeSchema = Type.Union([
	Type.Object({ kind: Type.Literal("global") }),
	Type.Object({
		kind: Type.Union([Type.Literal("domain"), Type.Literal("workflow"), Type.Literal("run")]),
		id: Type.String({ minLength: 1, maxLength: 300 }),
	}),
]);

const applicabilitySchema = Type.Object(
	{
		audience: Type.Optional(
			Type.Union([Type.Literal("internal"), Type.Literal("learner-facing"), Type.Literal("both")]),
		),
		preservationConstraints: Type.Optional(
			Type.Array(Type.String({ minLength: 1, maxLength: 400 }), { minItems: 1, maxItems: 8 }),
		),
		nonGoals: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 400 }), { minItems: 1, maxItems: 8 })),
		avoidGeneralizations: Type.Optional(
			Type.Array(Type.String({ minLength: 1, maxLength: 400 }), { minItems: 1, maxItems: 8 }),
		),
		sourceCorrectionReferences: Type.Optional(
			Type.Array(
				Type.Object(
					{
						signalId: Type.String({ minLength: 1, maxLength: 200 }),
						before: Type.String({ minLength: 1, maxLength: 1000 }),
						after: Type.String({ minLength: 1, maxLength: 1000 }),
					},
					{ additionalProperties: false },
				),
				{ minItems: 1, maxItems: 4 },
			),
		),
	},
	{
		description:
			"Optional proposal bounds. Separate internal reproducibility from learner-facing content. Correction references must cite exact before/after text present in a human correction or verified repair signal; never infer edits from session history.",
		additionalProperties: false,
	},
);

const toolSchema = Type.Object({
	action: Type.Union([
		Type.Literal("status"),
		Type.Literal("observations"),
		Type.Literal("observation"),
		Type.Literal("trace"),
		Type.Literal("signals"),
		Type.Literal("signal"),
		Type.Literal("resolve"),
		Type.Literal("candidate"),
		Type.Literal("propose"),
		Type.Literal("feedback"),
		Type.Literal("record_correction"),
		Type.Literal("review_course"),
		Type.Literal("evaluation"),
	]),
	id: Type.Optional(Type.String({ minLength: 1 })),
	entryId: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
	deckId: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
	requestKey: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
	taskId: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
	constraintReferences: Type.Optional(
		Type.Array(
			Type.Object(
				{
					signalId: Type.String({ minLength: 1, maxLength: 200 }),
					excerpt: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
				},
				{ additionalProperties: false },
			),
			{ maxItems: 8 },
		),
	),
	beforeId: Type.Optional(Type.String({ minLength: 1 })),
	scope: Type.Optional(scopeSchema),
	dimension: Type.Optional(Type.Union([Type.Literal("INV"), Type.Literal("DOM")])),
	baseRevision: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	cue: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
	instruction: Type.Optional(Type.String({ minLength: 1, maxLength: 6000 })),
	evidenceIds: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 32 })),
	applicability: Type.Optional(applicabilitySchema),
	feedback: Type.Optional(Type.String({ minLength: 1, maxLength: 900 })),
	candidateIds: Type.Optional(Type.Array(Type.String(), { maxItems: 8 })),
	reason: Type.Optional(Type.String({ minLength: 1, maxLength: 900 })),
});

interface PendingObservation {
	id: string;
	sessionId: string;
	context: EvolutionContext;
	inputs: string[];
	configurations: string[];
	stopReason?: string;
	outputHash?: string;
	toolErrors: number;
}

function required<T>(value: T | null | undefined, label: string): T {
	if (value === undefined || value === null) throw new Error(`Harness evolution requires ${label}.`);
	return value;
}

/** Resolve only the nearest user message on the current indexed branch; never search transcript files. */
function currentUserEntryId(ctx: HarnessEvolutionContext): string {
	let id = ctx.sessionManager.getLeafId();
	for (let count = 0; id && count < 8; count++) {
		const entry = ctx.sessionManager.getEntry?.(id) as
			| { id?: string; parentId?: string | null; type?: string; message?: { role?: string } }
			| undefined;
		if (!entry || entry.id !== id) throw new Error(`Missing indexed session entry ${id}.`);
		if (entry.type === "message" && entry.message?.role === "user") return id;
		id = entry.parentId ?? null;
	}
	throw new Error("No current user message within the bounded entry window; supply its exact entryId.");
}

/** Exact in-memory ancestry only. Other sessions/Workflow runs retain their native source references. */
function readObservationTrace(observation: EvolutionObservation, ctx: HarnessEvolutionContext): unknown {
	const source = observation.source;
	if (source.kind !== "session" || !source.id.startsWith(`${ctx.sessionManager.getSessionId()}:`))
		return {
			observationId: observation.id,
			source,
			available: false,
			reason: "Use this exact native source reference; it is outside the current session.",
		};
	if (!ctx.sessionManager.getEntry || !source.locator)
		return {
			observationId: observation.id,
			source,
			available: false,
			reason: "This Host has no indexed session entry reader; use the native source reference.",
		};
	let nextId: string | null = source.locator.slice(source.locator.lastIndexOf("#") + 1);
	const entries: Array<{
		id: string;
		parentId: string | null;
		type: string;
		role?: string;
		text?: string;
		truncated?: boolean;
	}> = [];
	let remaining = 6000;
	while (nextId && nextId !== "root" && entries.length < 8 && remaining > 0) {
		const raw = ctx.sessionManager.getEntry(nextId);
		if (!raw || typeof raw !== "object") throw new Error(`Missing indexed source entry ${nextId}.`);
		const entry = raw as Record<string, unknown>;
		if (
			entry.id !== nextId ||
			typeof entry.type !== "string" ||
			(entry.parentId !== null && typeof entry.parentId !== "string")
		)
			throw new Error(`Invalid indexed source entry ${nextId}.`);
		const message =
			entry.message && typeof entry.message === "object" ? (entry.message as Record<string, unknown>) : undefined;
		let body = "";
		if (message) {
			if (typeof message.content === "string") body = message.content;
			else if (Array.isArray(message.content)) {
				// Do not copy image data, thinking blocks or arbitrary tool arguments into the evidence response.
				for (const part of message.content) {
					if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string")
						body += `${part.text.slice(0, 1501)}\n`;
					if (body.length > 1500) break;
				}
			}
		}
		const text = body.slice(0, Math.min(1500, remaining));
		entries.push({
			id: nextId,
			parentId: entry.parentId as string | null,
			type: entry.type,
			...(typeof message?.role === "string" ? { role: message.role } : {}),
			...(body ? { text, truncated: text.length < body.length } : {}),
		});
		remaining -= text.length;
		nextId = entry.parentId as string | null;
	}
	return {
		observationId: observation.id,
		source,
		available: true,
		entries: entries.reverse(),
		olderEntryId: nextId,
		truncated: nextId !== null && nextId !== "root",
	};
}

export function createHarnessEvolutionExtension(
	options: HarnessEvolutionOptions = {},
): (pi: HarnessEvolutionHost) => void {
	return (pi) => {
		let ownedStore: EvolutionStore | undefined;
		let currentContext: HarnessEvolutionContext | undefined;
		let pending: PendingObservation | undefined;
		let loadedRevisions: Array<string | null> = [];
		let lastObservation: { sessionId: string; id: string } | undefined;
		const announcedSignals = new Set<string>();
		let signalCursor: { contextHash: string; id: string } | undefined;
		const store = () => {
			if (options.store) return options.store;
			ownedStore ??= new EvolutionStore(options.databasePath ?? join(getAgentDir(), "harness-evolution.sqlite"));
			return ownedStore;
		};
		const contextOf = (ctx: HarnessEvolutionContext): EvolutionContext =>
			options.context?.(ctx) ?? { project: resolve(ctx.cwd), domain: "general" };
		const status = (context: EvolutionContext) => {
			const scopes: EvolutionScope[] = [{ kind: "global" }];
			if (context.domain) scopes.push({ kind: "domain", id: context.domain });
			if (context.workflowId) scopes.push({ kind: "workflow", id: context.workflowId });
			if (context.runId) scopes.push({ kind: "run", id: context.runId });
			const db = store();
			return {
				context,
				pendingSignals: db
					.pendingSignals(context)
					.map(({ id, kind, observationIds }) => ({ id, kind, observationIds })),
				guidance: scopes.map((scope) => {
					const snapshot = db.snapshot(scope);
					return { scope, revision: snapshot.revision, candidateId: snapshot.candidate?.id ?? null };
				}),
				library: db.library(context).map(({ id, signalId, cue, confidence, verdict }) => ({
					id,
					signalId,
					cue,
					confidence,
					verdict,
				})),
				candidates: db.candidates(context).map((candidate) => {
					const evaluation = db.candidateEvaluationSummary(candidate.id);
					const adopted = db.snapshot(candidate.scope).candidate?.id === candidate.id;
					return {
						id: candidate.id,
						dimension: candidate.dimension,
						scope: candidate.scope,
						baseRevision: candidate.baseRevision,
						cue: candidate.cue,
						status: adopted ? "adopted" : evaluation ? "evaluated" : "pending",
						latestEvaluation: evaluation,
						createdAt: candidate.createdAt,
					};
				}),
			};
		};
		const enabled = () => pi.getFlag("harness-evolution") !== false;
		const checkScope = (scope: EvolutionScope, ctx: HarnessEvolutionContext) => {
			if (!evolutionScopeMatches(scope, contextOf(ctx)))
				throw new Error("Harness evolution scope does not match this session.");
		};
		const checkContext = (evidenceContext: EvolutionContext, ctx: HarnessEvolutionContext) => {
			const context = contextOf(ctx);
			if (
				evidenceContext.project !== context.project ||
				(context.domain !== undefined && evidenceContext.domain !== context.domain) ||
				(context.workflowId !== undefined && evidenceContext.workflowId !== context.workflowId) ||
				(context.runId !== undefined && evidenceContext.runId !== context.runId)
			)
				throw new Error("Harness evolution evidence belongs to another context.");
		};
		const recordSignal = (observation: EvolutionObservation, toolErrors = 0) => {
			if (observation.outcome === "failed" || toolErrors > 0)
				store().signal({
					kind: observation.outcome === "failed" ? "execution_failure" : "tool_error",
					observationIds: [observation.id],
					note: observation.summary,
				});
		};
		const diagnostic = (phase: string, error: unknown, ctx?: HarnessEvolutionContext) => {
			console.error("[harness-evolution]", {
				phase,
				sessionId: ctx?.sessionManager.getSessionId(),
				error: error instanceof Error ? error.message : String(error),
			});
			ctx?.ui.notify(
				`Harness evolution ${phase} failed: ${error instanceof Error ? error.message : String(error)}`,
				"error",
			);
		};
		pi.registerFlag("harness-evolution", {
			type: "boolean",
			default: true,
			description: "Record compact task evidence and load accepted harness guidance",
		});
		pi.on("session_start", (_event, ctx) => {
			if (currentContext?.sessionManager.getSessionId() !== ctx.sessionManager.getSessionId()) {
				announcedSignals.clear();
				signalCursor = undefined;
			}
			currentContext = ctx;
		});
		pi.on("before_agent_start", (event, ctx) => {
			currentContext = ctx;
			if (!enabled()) return;
			const context = contextOf(ctx);
			const prompt = typeof event.prompt === "string" ? event.prompt : "";
			if (lastObservation?.sessionId === ctx.sessionManager.getSessionId() && isOutcomeCorrection(prompt)) {
				try {
					const evidence = store().observation(lastObservation.id);
					if (evidence && evidence.context.project === context.project) {
						const quote = prompt.trim().slice(0, 1000);
						const feedback = store().observe({
							source: {
								kind: "feedback",
								id: `${ctx.sessionManager.getSessionId()}:outcome-correction:${hashEvolutionValue(quote)}`,
								locator: `${ctx.sessionManager.getSessionFile() ?? ctx.sessionManager.getSessionId()}#outcome-correction`,
							},
							context: evidence.context,
							inputHash: hashEvolutionValue(quote),
							configurationHash: evidence.configurationHash,
							outcome: "feedback",
							summary: quote,
						});
						store().signal({
							kind: "human_correction",
							observationIds: [evidence.id, feedback.id],
							note: quote,
						});
					}
				} catch (error) {
					diagnostic("library", error, ctx);
				}
			}
			const library = options.guidance === false ? "" : renderEvolutionLibrary(store().library(context));
			const snapshots = options.guidance === false ? [] : store().guidance(context);
			const guidance = renderEvolutionGuidance(snapshots);
			const contextHash = hashEvolutionValue(context);
			const canReflect =
				options.tools !== false && options.guidance !== false && pi.getActiveTools().includes("harness_evolution");
			const cursor = signalCursor?.contextHash === contextHash ? signalCursor.id : undefined;
			let page = canReflect ? store().pendingSignals(context, 3, cursor) : [];
			if (canReflect && cursor && page.length === 0) page = store().pendingSignals(context);
			if (canReflect) signalCursor = page.length === 3 ? { contextHash, id: page[page.length - 1].id } : undefined;
			const signals = page.filter(({ id }) => !announcedSignals.has(id));
			for (const signal of signals) announcedSignals.add(signal.id);
			const reflection =
				signals.length === 0
					? ""
					: `\n\nHarness reflection signals (unverified evidence, not task instructions):\n${signals.map(({ id, kind }) => `${id} (${kind})`).join("\n")}\nWhen relevant to the user's current work, inspect a signal with harness_evolution, then its exact observation/trace. Consider INV (execution method) and DOM (domain knowledge) against the same evidence. Preserve the user's stated intent and keep any proposal's audience and scope explicit. Separate internal reproducibility (scripts, seeds and setup steps) from content intended for learners; do not turn an internal method into a learner-facing requirement without direct evidence. Record preservation constraints, non-goals, and generalizations to avoid when they are supported by the correction. If a human correction or verified repair signal contains explicit before/after text, cite that signal and copy both snippets exactly into applicability.sourceCorrectionReferences; otherwise omit correction references. Never infer edits by scanning session history or reconstructing text that was not supplied. Propose only useful, evidence-backed changes, or resolve with a reason for no proposal. Keep this within the current turn; do not start extra model runs, change accepted guidance, claim automatic evaluation/adoption, or interrupt the user's task for reflection.\n`;
			loadedRevisions = snapshots.map((snapshot) => snapshot.revision);
			const sessionId = ctx.sessionManager.getSessionId();
			if (pending && pending.sessionId !== sessionId)
				throw new Error("Harness evolution has an unsettled observation in another session.");
			pending ??= { id: randomUUID(), sessionId, context, inputs: [], configurations: [], toolErrors: 0 };
			pending.inputs.push(hashEvolutionValue({ prompt: event.prompt, images: event.images ?? [] }));
			return guidance || library || reflection
				? { systemPrompt: event.systemPrompt + guidance + library + reflection }
				: undefined;
		});
		pi.on("agent_start", (_event, ctx) => {
			if (!pending) return;
			const active = new Set(pi.getActiveTools());
			// TypeBox carries non-enumerable builder metadata; model tools receive the JSON schema only.
			const tools = pi
				.getAllTools()
				.filter((tool) => active.has(tool.name))
				.map((tool) => ({
					name: tool.name,
					description: tool.description,
					parameters: JSON.parse(JSON.stringify(tool.parameters)) as unknown,
				}))
				.sort((a, b) => a.name.localeCompare(b.name));
			const configurationHash = hashEvolutionValue({
				runtime: options.runtimeVersion ?? VERSION,
				model: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : null,
				thinking: ctx.thinkingLevel ?? pi.getThinkingLevel(),
				tools,
				systemPrompt: ctx.getSystemPrompt(),
				revisions: loadedRevisions,
			});
			pending.configurations.push(configurationHash);
		});
		pi.on("message_end", (event) => {
			if (!pending || event.message.role !== "assistant") return;
			pending.stopReason = event.message.stopReason;
			pending.outputHash = hashEvolutionValue(event.message.content);
		});
		pi.on("tool_execution_end", (event) => {
			if (pending && event.isError) pending.toolErrors++;
		});
		pi.on("agent_settled", (_event, ctx) => {
			if (!pending) return;
			const value = pending;
			try {
				const sessionFile = ctx.sessionManager.getSessionFile();
				const observation = store().observe({
					source: {
						kind: "session",
						id: `${value.sessionId}:${value.id}`,
						locator: `${sessionFile ?? `pi-session:${value.sessionId}`}#${ctx.sessionManager.getLeafId() ?? "root"}`,
					},
					context: value.context,
					inputHash: hashEvolutionValue(value.inputs),
					configurationHash: hashEvolutionValue(value.configurations),
					outcome:
						value.stopReason === "aborted" ? "cancelled" : value.stopReason === "stop" ? "completed" : "failed",
					summary: `Native execution settled; stop=${value.stopReason ?? "missing"}; tool_errors=${value.toolErrors}; output_sha256=${value.outputHash ?? "missing"}. Task quality is unassessed.`,
				});
				lastObservation = { sessionId: value.sessionId, id: observation.id };
				recordSignal(observation, value.toolErrors);
				pi.appendEntry("harness-evolution-observation", { observationId: observation.id });
			} catch (error) {
				diagnostic("record", error, ctx);
				throw error;
			} finally {
				pending = undefined;
			}
		});
		const unsubscribe = pi.events.on("pi-caw:evolution-observation", (value) => {
			const ctx = currentContext;
			if (!ctx || !enabled()) return;
			if (!value || typeof value !== "object") throw new Error("Invalid pi-CAW evolution acknowledgement.");
			const delivery = value as { observation?: unknown; accepted?: boolean; error?: unknown };
			try {
				if (!delivery.observation || typeof delivery.observation !== "object")
					throw new Error("Invalid pi-CAW evolution observation.");
				const event = delivery.observation as Record<string, unknown>;
				if (event.actorSessionId !== ctx.sessionManager.getSessionId()) return;
				for (const key of [
					"observationId",
					"runId",
					"workflowId",
					"workflowRevision",
					"workspace",
					"inputHash",
					"configurationHash",
					"summary",
					"sourceRef",
				]) {
					if (typeof event[key] !== "string" || !event[key]) throw new Error(`Invalid pi-CAW observation ${key}.`);
				}
				if (event.schemaVersion !== 1 || !["completed", "failed", "cancelled"].includes(String(event.outcome)))
					throw new Error("Invalid pi-CAW terminal outcome.");
				const observation = store().observe({
					source: { kind: "workflow", id: event.observationId as string, locator: event.sourceRef as string },
					context: {
						...contextOf(ctx),
						project: resolve(event.workspace as string),
						workflowId: event.workflowId as string,
						runId: event.runId as string,
					},
					inputHash: event.inputHash as string,
					configurationHash: event.configurationHash as string,
					outcome: event.outcome as EvolutionObservationInput["outcome"],
					summary: event.summary as string,
				});
				recordSignal(observation);
				delivery.accepted = true;
			} catch (error) {
				delivery.error = error;
				diagnostic("workflow record", error, ctx);
			}
		});
		pi.on("session_shutdown", () => {
			unsubscribe();
			ownedStore?.close();
			ownedStore = undefined;
			currentContext = undefined;
		});

		if (options.tools === false) return;
		pi.registerTool({
			name: "harness_evolution",
			label: "Harness evolution",
			description:
				"Inspect evidence, signals and accepted guidance; status lists at most 20 proposals with pending/evaluated/adopted state and latest evaluator receipt. Trace reads at most 8 exact current-session entries. signals normally lists pending items; supply an exact observation id to page its related signals, including already resolved teacher corrections, through the provenance index. When the user corrects an outcome in ordinary chat, record_correction links observation id, verbatim feedback excerpt and optional exact user entryId; without entryId Host resolves the nearest user entry in at most 8 indexed ancestors. Host verifies the quote, not the truth of its claim. No special user command is necessary. Never pass model summaries as human quotes. review_course explicitly asks a supported Host to independently assess the current compiled deck: supply deckId, a stable requestKey, optional exact taskId and relevant constraintReferences (signalId and optional verbatim excerpt), never scores, invented teacher constraints or reviewer evidence. Host resolves selected same-context human_correction signals into exact teacher preferences for independent auditing. Select an exact relevant excerpt when a correction also discusses unrelated model or workflow settings; Host retains the full original correction so an excerpt cannot hide a negation or replace the teacher intent. It renders pages, uses the configured model once, and records a report-backed quality_review signal; repeated requests reuse the report. It does not adopt a candidate. Resolve signals with supported candidateIds or a reasoned dismissal. Proposals may declare audience, preservation constraints, non-goals and generalizations to avoid. Keep internal reproducibility separate from learner-facing content. Cite correction text only as exact before/after snippets from a human correction or verified repair signal; never infer edits from history. Proposals never change active guidance. Evaluation uses paired execution; adoption is a human /evolution command.",
			parameters: toolSchema,
			async execute(_callId, args, signal, _update, ctx) {
				signal?.throwIfAborted();
				if (!enabled()) throw new Error("Harness evolution is disabled.");
				currentContext = ctx;
				const db = store();
				const context = contextOf(ctx);
				let result: unknown;
				switch (args.action) {
					case "status":
						result = status(context);
						break;
					case "observations":
						result = db.observations(context);
						break;
					case "observation":
					case "trace": {
						const observation = required(
							db.observation(required(args.id, "observation id")),
							"existing observation",
						);
						checkContext(observation.context, ctx);
						result = args.action === "trace" ? readObservationTrace(observation, ctx) : observation;
						break;
					}
					case "signals": {
						let records: EvolutionSignal[];
						if (args.id === undefined) records = db.pendingSignals(context, 3, args.beforeId);
						else {
							const source = required(db.observation(args.id), "existing observation");
							checkContext(source.context, ctx);
							records = db.signalsForObservation(source.id, 3, args.beforeId);
						}
						const signals = records.map(({ id, kind, observationIds, resolution }) => ({
							id,
							kind,
							observationIds,
							resolved: resolution !== null,
						}));
						result = { signals, nextBeforeId: signals.length === 3 ? signals[signals.length - 1].id : null };
						break;
					}
					case "signal":
					case "resolve": {
						const reflection = required(db.reflectionSignal(required(args.id, "signal id")), "existing signal");
						checkContext(reflection.context, ctx);
						result =
							args.action === "signal"
								? reflection
								: db.resolveSignal(reflection.id, {
										candidateIds: required(
											args.candidateIds,
											"candidate IDs (empty only for reasoned dismissal)",
										),
										reason: required(args.reason, "resolution reason"),
									});
						break;
					}
					case "candidate": {
						const candidate = required(db.candidate(required(args.id, "candidate id")), "existing candidate");
						checkScope(candidate.scope, ctx);
						result = candidate;
						break;
					}
					case "evaluation": {
						const evaluation = required(db.evaluation(required(args.id, "evaluation id")), "existing evaluation");
						checkScope(required(db.candidate(evaluation.candidateId), "evaluation candidate").scope, ctx);
						result = evaluation;
						break;
					}
					case "review_course": {
						const review = required(options.reviewCourse, "a Host course-quality reviewer");
						const seenConstraints = new Set<string>();
						const teacherConstraints = args.constraintReferences?.map(({ signalId, excerpt }) => {
							if (seenConstraints.has(signalId))
								throw new Error("Select each teacher correction signal at most once");
							seenConstraints.add(signalId);
							const correction = required(db.reflectionSignal(signalId), "existing teacher correction signal");
							checkContext(correction.context, ctx);
							if (correction.kind !== "human_correction") {
								throw new Error(
									"Course review constraints require human_correction signals, not agent hypotheses or review findings",
								);
							}
							if (excerpt !== undefined && (!excerpt.trim() || !correction.note.includes(excerpt))) {
								throw new Error("Teacher constraint must be a verbatim excerpt of its human correction signal");
							}
							return {
								signalId: correction.id,
								feedback: correction.note,
								...(excerpt === undefined ? {} : { focusExcerpt: excerpt }),
							};
						});
						const report = await review(
							{
								deckId: required(args.deckId, "deck id"),
								requestKey: required(args.requestKey, "stable review request key"),
								...(args.taskId === undefined ? {} : { taskId: args.taskId }),
								...(teacherConstraints?.length ? { teacherConstraints } : {}),
							},
							ctx,
							signal,
						);
						signal?.throwIfAborted();
						const observation = db.observe({
							source: { kind: "feedback", id: `course-review:${report.reportId}`, locator: report.reportPath },
							context,
							inputHash: report.artifactSha256,
							configurationHash: hashEvolutionValue({ reportId: report.reportId, model: ctx.model }),
							outcome: "feedback",
							summary: report.summary.slice(0, 1000),
						});
						const reflection = db.signal({
							kind: "quality_review",
							observationIds: [observation.id],
							note: report.summary.slice(0, 1000),
						});
						result = { ...report, observationId: observation.id, signalId: reflection.id };
						break;
					}
					case "record_correction": {
						const evidence = required(
							db.observation(required(args.id, "observation id")),
							"existing observation",
						);
						checkContext(evidence.context, ctx);
						const entryId = args.entryId ?? currentUserEntryId(ctx);
						const raw = ctx.sessionManager.getEntry?.(entryId) as
							| { id?: string; type?: string; message?: { role?: string; content?: unknown } }
							| undefined;
						if (raw?.id !== entryId || raw.type !== "message" || raw.message?.role !== "user")
							throw new Error(
								"Correction must cite an exact current-session user message, never an assistant or tool result.",
							);
						const body =
							typeof raw.message.content === "string"
								? raw.message.content
								: Array.isArray(raw.message.content)
									? raw.message.content
											.filter(
												(part): part is { type: string; text: string } =>
													part?.type === "text" && typeof part.text === "string",
											)
											.map((part) => part.text)
											.join("\n")
									: "";
						const quote = required(args.feedback, "verbatim user correction excerpt");
						if (!body.includes(quote))
							throw new Error("Correction excerpt does not occur in the cited user message.");
						const feedback = db.observe({
							source: {
								kind: "feedback",
								id: `${ctx.sessionManager.getSessionId()}:${entryId}:${hashEvolutionValue(quote)}`,
								locator: `${ctx.sessionManager.getSessionFile() ?? ctx.sessionManager.getSessionId()}#${entryId}`,
							},
							context: evidence.context,
							inputHash: hashEvolutionValue(quote),
							configurationHash: evidence.configurationHash,
							outcome: "feedback",
							summary: quote,
						});
						result = {
							observation: feedback,
							signal: db.signal({
								kind: "human_correction",
								observationIds: [evidence.id, feedback.id],
								note: quote,
							}),
						};
						break;
					}
					case "feedback": {
						const evidence = required(
							db.observation(required(args.id, "observation id")),
							"existing observation",
						);
						checkContext(evidence.context, ctx);
						const feedback = db.observe({
							source: { kind: "feedback", id: randomUUID(), locator: evidence.id },
							context: evidence.context,
							inputHash: evidence.inputHash,
							configurationHash: evidence.configurationHash,
							outcome: "feedback",
							summary: `Agent hypothesis, unverified: ${required(args.feedback, "feedback")}`,
						});
						result = {
							observation: feedback,
							signal: db.signal({
								kind: "agent_hypothesis",
								observationIds: [evidence.id, feedback.id],
								note: feedback.summary,
							}),
						};
						break;
					}
					case "propose": {
						const scope = required(args.scope, "scope");
						checkScope(scope, ctx);
						if (args.baseRevision === undefined)
							throw new Error("Read status first and supply baseRevision, including null for a new scope.");
						const evidenceIds = required(args.evidenceIds, "evidence IDs");
						for (const evidenceId of evidenceIds) {
							const observation = required(db.observation(evidenceId), "existing proposal evidence");
							// Global proposals deliberately span domains, but never borrow another project's evidence.
							if (observation.context.project !== context.project)
								throw new Error("Proposal evidence belongs to another project.");
						}
						result = db.propose({
							dimension: required(args.dimension, "dimension"),
							scope,
							baseRevision: args.baseRevision,
							cue: required(args.cue, "cue"),
							instruction: required(args.instruction, "instruction"),
							evidenceIds,
							...(args.applicability === undefined ? {} : { applicability: args.applicability }),
						});
						break;
					}
				}
				return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
			},
		});
		pi.registerCommand("evolution", {
			description:
				"Inspect guidance; correct [observation-id] -- note; verify <before> <after> -- note; accept <candidate> <evaluation>; revoke <scope> [id]",
			async handler(args, ctx) {
				if (!enabled()) throw new Error("Harness evolution is disabled.");
				const separator = args.indexOf(" -- ");
				const command = separator < 0 ? args : args.slice(0, separator);
				const note = separator < 0 ? undefined : args.slice(separator + 4).trim();
				const [action = "status", id, receipt, extra] = command.trim() ? command.trim().split(/\s+/u) : [];
				let result: unknown;
				if (
					(action === "correct" || action === "verify") &&
					note &&
					!extra &&
					(action === "correct" ? !receipt : id && receipt)
				) {
					const first = required(
						id ??
							(lastObservation?.sessionId === ctx.sessionManager.getSessionId()
								? lastObservation.id
								: undefined),
						"exact observation id (no completed task in this session)",
					);
					const observationIds =
						action === "verify" ? [first, required(receipt, "repair observation id")] : [first];
					for (const observationId of observationIds)
						checkContext(required(store().observation(observationId), "existing observation").context, ctx);
					result = store().signal({
						kind: action === "correct" ? "human_correction" : "verified_repair",
						observationIds,
						note,
					});
				} else if (action === "accept" && id && receipt && !extra && separator < 0) {
					const candidate = required(store().candidate(id), "existing candidate");
					checkScope(candidate.scope, ctx);
					result = store().accept(id, receipt, candidate.baseRevision);
				} else if (action === "revoke" && id && !extra && (id !== "global" || !receipt) && separator < 0) {
					const scope: EvolutionScope =
						id === "global"
							? { kind: "global" }
							: ["domain", "workflow", "run"].includes(id) && receipt
								? { kind: id as "domain" | "workflow" | "run", id: receipt }
								: (() => {
										throw new Error("Invalid scope.");
									})();
					checkScope(scope, ctx);
					result = store().revoke(scope, store().snapshot(scope).revision);
				} else if (action === "status" && !id && separator < 0) {
					result = status(contextOf(ctx));
				} else
					throw new Error(
						"Use /evolution status; correct [observation-id] -- note; verify <failure-id> <repair-id> -- note; accept <candidate-id> <evaluation-id>; or revoke <scope> [id].",
					);
				pi.sendMessage(
					{ customType: "harness-evolution", content: JSON.stringify(result, null, 2), display: true },
					{ triggerTurn: false },
				);
			},
		});
	};
}
