import type { DatabaseSync } from "node:sqlite";
import { contentHash, deterministicId, stableStringify } from "../../harness-core/src/index.ts";
import type { Scope } from "./types.ts";

export interface LearningEvidence {
	sourceId: string;
	sourceHash: string;
	offset: number;
}

export interface LearningQuestion {
	prompt: string;
	choices: string[];
	correct: number;
	feedback: string;
}

export interface LearningPlan {
	steps: {
		title: string;
		prerequisites: number[];
		probe: LearningQuestion;
		explanation: string;
		check: LearningQuestion;
	}[];
	transfer: LearningQuestion;
	chains: { premises: string[]; conclusion: string; evidence: LearningEvidence }[];
}

interface Training {
	id: string;
	goal: string;
	revision: number;
	phase: "planning" | "probe" | "teach" | "transfer" | "done" | "cancelled";
	index: number;
	plan: LearningPlan | null;
	passed?: boolean;
	feedback?: string;
}

interface Card {
	id: string;
	revision: number;
	title: string;
	question: string;
	answer: string;
	revealed: boolean;
	dueAt: string;
	schedule: string | null;
}

function validateQuestion(question: LearningQuestion): void {
	if (
		!question.prompt.trim() ||
		!question.feedback.trim() ||
		question.choices.length < 2 ||
		question.choices.length > 5 ||
		question.choices.some((choice) => !choice.trim()) ||
		new Set(question.choices.map((choice) => choice.trim().toLocaleLowerCase())).size !== question.choices.length ||
		!Number.isSafeInteger(question.correct) ||
		question.correct < 0 ||
		question.correct >= question.choices.length
	)
		throw new Error("Invalid question or answer options");
}

/** Browser actions and model authoring use the same phase binding and database. */
export class StudyLearningHost {
	private readonly database: DatabaseSync;
	private readonly checkScope: (scope: Scope) => void;
	private readonly checkEvidence: (scope: Scope, evidence: LearningEvidence) => boolean;
	private readonly clock: () => Date;

	constructor(
		database: DatabaseSync,
		checkScope: (scope: Scope) => void,
		checkEvidence: (scope: Scope, evidence: LearningEvidence) => boolean,
		clock: () => Date,
	) {
		this.database = database;
		this.checkScope = checkScope;
		this.checkEvidence = checkEvidence;
		this.clock = clock;
		this.database.exec(`
			CREATE TABLE IF NOT EXISTS pi_study_training (
				id TEXT PRIMARY KEY, project_id TEXT NOT NULL, session_id TEXT NOT NULL, payload TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS pi_study_training_scope ON pi_study_training (project_id, session_id);
			CREATE TABLE IF NOT EXISTS pi_study_training_attempt (
				training_id TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL,
				PRIMARY KEY (training_id, revision)
			);
			CREATE TABLE IF NOT EXISTS pi_study_training_card (
				id TEXT PRIMARY KEY, project_id TEXT NOT NULL, due_at TEXT NOT NULL, payload TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS pi_study_training_due ON pi_study_training_card (project_id, due_at);
			CREATE TABLE IF NOT EXISTS pi_study_training_review (
				card_id TEXT NOT NULL, revision INTEGER NOT NULL, rating TEXT NOT NULL, rated_at TEXT NOT NULL,
				PRIMARY KEY (card_id, revision)
			);
			CREATE TABLE IF NOT EXISTS pi_study_reasoning_chain (
				id TEXT PRIMARY KEY, project_id TEXT NOT NULL, payload TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS pi_study_reasoning_scope ON pi_study_reasoning_chain (project_id);
		`);
	}

	read(scope: Scope) {
		this.checkScope(scope);
		const latest = this.current(scope);
		const current = latest?.phase === "cancelled" ? undefined : latest;
		const step = current?.plan?.steps[current.index];
		const question =
			current?.phase === "probe"
				? step?.probe
				: current?.phase === "teach"
					? step?.check
					: current?.phase === "transfer"
						? current.plan?.transfer
						: undefined;
		const now = this.clock().toISOString();
		const cards = this.database
			.prepare(`
			SELECT payload FROM pi_study_training_card WHERE project_id = ? AND due_at <= ? ORDER BY due_at, id LIMIT 20
		`)
			.all(scope.projectId, now) as { payload: string }[];
		const upcoming = this.database
			.prepare(
				"SELECT due_at FROM pi_study_training_card WHERE project_id = ? AND due_at > ? ORDER BY due_at LIMIT 1",
			)
			.get(scope.projectId, now) as { due_at: string } | undefined;
		return {
			training: current
				? {
						id: current.id,
						goal: current.goal,
						revision: current.revision,
						phase: current.phase,
						step: Math.min(current.index + 1, current.plan?.steps.length ?? 0),
						total: current.plan?.steps.length ?? 0,
						steps: current.plan?.steps.map(({ title, prerequisites }) => ({ title, prerequisites })),
						title: step?.title,
						explanation: current.phase === "teach" ? step?.explanation : undefined,
						question: question ? { prompt: question.prompt, choices: question.choices } : undefined,
						feedback: current.feedback,
						passed: current.passed,
					}
				: null,
			reviewCards: cards.map(({ payload }) => {
				const card = JSON.parse(payload) as Card;
				return {
					id: card.id,
					revision: card.revision,
					title: card.title,
					question: card.question,
					dueAt: card.dueAt,
					answer: card.revealed ? card.answer : undefined,
				};
			}),
			nextReviewAt: upcoming?.due_at,
			chains: this.readChains(scope, 20),
		};
	}

	readChains(scope: Scope, limit = -1) {
		this.checkScope(scope);
		const chains = this.database
			.prepare("SELECT id, payload FROM pi_study_reasoning_chain WHERE project_id = ? ORDER BY rowid DESC LIMIT ?")
			.all(scope.projectId, limit) as { id: string; payload: string }[];
		return chains.map(({ id, payload }) => {
			const chain = JSON.parse(payload) as LearningPlan["chains"][number];
			return { ...chain, id, stale: !this.checkEvidence(scope, chain.evidence) };
		});
	}

	start(scope: Scope, goal: string, requestId: string) {
		return this.write(scope, () => {
			const id = deterministicId(
				"study-training",
				{ projectId: scope.projectId, sessionId: scope.sessionId, requestId },
				32,
			);
			const existing = this.current(scope, id);
			const current = this.current(scope);
			if (existing) {
				if (existing.goal !== goal || current?.id !== id || current.phase === "cancelled")
					throw new Error("Training request conflict");
				return this.read(scope);
			}
			if (current && current.phase !== "done" && current.phase !== "cancelled") throw new Error("请先继续当前训练");
			const record: Training = { id, goal, revision: 1, phase: "planning", index: 0, plan: null };
			this.database
				.prepare("INSERT INTO pi_study_training VALUES (?, ?, ?, ?)")
				.run(id, scope.projectId, scope.sessionId, stableStringify(record));
			return this.read(scope);
		});
	}

	cancel(scope: Scope, id: string, revision: number) {
		return this.write(scope, () => {
			const current = this.current(scope);
			if (current?.id !== id || current.revision !== revision || ["done", "cancelled"].includes(current.phase)) {
				throw new Error("Training revision conflict");
			}
			this.saveTraining({ ...current, phase: "cancelled", revision: revision + 1 });
			return this.read(scope);
		});
	}

	submitPlan(scope: Scope, id: string, plan: LearningPlan): void {
		this.write(scope, () => {
			const current = this.current(scope);
			if (current?.id !== id || current.phase === "cancelled") throw new Error("No matching user-started training");
			if (current.plan && contentHash(current.plan) === contentHash(plan)) return;
			if (current.phase !== "planning") throw new Error("Training plan conflict");
			if (!plan.steps.length || plan.steps.length > 6 || plan.chains.length > 5)
				throw new Error("Invalid learning plan size");
			plan.steps.forEach((step, index) => {
				if (
					!step.title.trim() ||
					!step.explanation.trim() ||
					step.prerequisites.some((pre) => !Number.isSafeInteger(pre) || pre < 0 || pre >= index) ||
					new Set(step.prerequisites).size !== step.prerequisites.length
				)
					throw new Error("Invalid or cyclic lesson prerequisites");
				validateQuestion(step.probe);
				validateQuestion(step.check);
				if (step.probe.prompt.trim() === step.check.prompt.trim())
					throw new Error("A lesson check must differ from its probe");
			});
			validateQuestion(plan.transfer);
			if (
				plan.steps.some((step) =>
					[step.probe.prompt.trim(), step.check.prompt.trim()].includes(plan.transfer.prompt.trim()),
				)
			) {
				throw new Error("The transfer exercise must differ from all lesson questions");
			}
			for (const chain of plan.chains) {
				const premises = new Set(chain.premises.map((premise) => premise.trim()));
				if (
					premises.size < 2 ||
					premises.size !== chain.premises.length ||
					premises.has("") ||
					!chain.conclusion.trim() ||
					premises.has(chain.conclusion.trim()) ||
					!Number.isSafeInteger(chain.evidence.offset) ||
					chain.evidence.offset < 0 ||
					!this.checkEvidence(scope, chain.evidence)
				)
					throw new Error("A reasoning chain needs distinct premises and a current source");
			}
			this.saveTraining({ ...current, plan, phase: "probe", revision: current.revision + 1 });
		});
	}

	answer(scope: Scope, id: string, revision: number, choice: number, confidence?: number, reasoning?: string) {
		return this.write(scope, () => {
			const current = this.current(scope);
			if (!current?.plan || current.id !== id || current.revision !== revision)
				throw new Error("Training revision conflict");
			const step = current.plan.steps[current.index];
			const question =
				current.phase === "probe"
					? step.probe
					: current.phase === "teach"
						? step.check
						: current.phase === "transfer"
							? current.plan.transfer
							: null;
			if (!question || !Number.isSafeInteger(choice) || choice < 0 || choice >= question.choices.length)
				throw new Error("Invalid training answer");
			const correct = question.correct === choice;
			const next: Training = { ...current, revision: revision + 1 };
			if (current.phase === "transfer") {
				next.phase = "done";
				next.passed = correct;
				next.feedback = question.feedback;
				const dueAt = this.clock().toISOString();
				for (const learned of current.plan.steps) {
					const title = learned.title;
					const question = learned.check.prompt;
					const answer = `${learned.check.choices[learned.check.correct]}\n\n${learned.explanation}`;
					const card: Card = {
						id: deterministicId("study-card", { projectId: scope.projectId, title, question, answer }, 32),
						revision: 1,
						title,
						question,
						answer,
						revealed: false,
						dueAt,
						schedule: null,
					};
					this.database
						.prepare("INSERT INTO pi_study_training_card VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING")
						.run(card.id, scope.projectId, card.dueAt, stableStringify(card));
				}
				for (const chain of current.plan.chains) {
					const chainId = deterministicId("study-chain", { projectId: scope.projectId, ...chain }, 32);
					this.database
						.prepare("INSERT OR IGNORE INTO pi_study_reasoning_chain VALUES (?, ?, ?)")
						.run(chainId, scope.projectId, stableStringify(chain));
				}
			} else if (!correct || (current.phase === "probe" && confidence !== undefined && confidence <= 50)) {
				next.phase = "teach";
				next.feedback = correct
					? "答案正确。先核对理由，再做一道检查题。"
					: current.phase === "probe"
						? question.feedback
						: "再试一次。";
			} else {
				next.index++;
				next.phase = next.index < current.plan.steps.length ? "probe" : "transfer";
				next.feedback = question.feedback;
			}
			this.database.prepare("INSERT INTO pi_study_training_attempt VALUES (?, ?, ?)").run(
				id,
				revision,
				stableStringify({
					phase: current.phase,
					index: current.index,
					choice,
					correct,
					confidence: confidence ?? null,
					reasoning: reasoning ?? null,
				}),
			);
			this.saveTraining(next);
			return this.read(scope);
		});
	}

	reveal(scope: Scope, id: string, revision: number) {
		return this.write(scope, () => {
			const card = this.dueCard(scope, id, revision);
			if (!card.revealed) this.saveCard({ ...card, revealed: true, revision: revision + 1 });
			return this.read(scope);
		});
	}

	rate(
		scope: Scope,
		id: string,
		revision: number,
		rating: string,
		schedule: (prior: string | null, now: Date) => { dueAt: string; state: string },
	) {
		return this.write(scope, () => {
			const card = this.dueCard(scope, id, revision);
			if (!card.revealed) throw new Error("先查看答案再评分");
			const now = this.clock();
			const next = schedule(card.schedule, now);
			this.saveCard({ ...card, dueAt: next.dueAt, schedule: next.state, revealed: false, revision: revision + 1 });
			this.database
				.prepare("INSERT INTO pi_study_training_review VALUES (?, ?, ?, ?)")
				.run(id, revision, rating, now.toISOString());
			return this.read(scope);
		});
	}

	private current(scope: Scope, id?: string): Training | undefined {
		const row = (
			id === undefined
				? this.database
						.prepare(
							"SELECT payload FROM pi_study_training WHERE project_id = ? AND session_id = ? ORDER BY rowid DESC LIMIT 1",
						)
						.get(scope.projectId, scope.sessionId)
				: this.database
						.prepare("SELECT payload FROM pi_study_training WHERE project_id = ? AND session_id = ? AND id = ?")
						.get(scope.projectId, scope.sessionId, id)
		) as { payload: string } | undefined;
		return row ? (JSON.parse(row.payload) as Training) : undefined;
	}

	private saveTraining(record: Training): void {
		this.database
			.prepare("UPDATE pi_study_training SET payload = ? WHERE id = ?")
			.run(stableStringify(record), record.id);
	}

	private dueCard(scope: Scope, id: string, revision: number): Card {
		const row = this.database
			.prepare("SELECT payload FROM pi_study_training_card WHERE project_id = ? AND id = ? AND due_at <= ?")
			.get(scope.projectId, id, this.clock().toISOString()) as { payload: string } | undefined;
		const card = row ? (JSON.parse(row.payload) as Card) : undefined;
		if (card?.revision !== revision) throw new Error("Review card revision conflict");
		return card;
	}

	private saveCard(card: Card): void {
		this.database
			.prepare("UPDATE pi_study_training_card SET due_at = ?, payload = ? WHERE id = ?")
			.run(card.dueAt, stableStringify(card), card.id);
	}

	private write<T>(scope: Scope, work: () => T): T {
		this.database.exec("SAVEPOINT pi_study_learning");
		try {
			this.checkScope(scope);
			const result = work();
			this.database.exec("RELEASE pi_study_learning");
			return result;
		} catch (error) {
			this.database.exec("ROLLBACK TO pi_study_learning; RELEASE pi_study_learning");
			throw error;
		}
	}
}
