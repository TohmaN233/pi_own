"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import styles from "@/app/study/Study.module.css";

type TrainingPhase = "planning" | "probe" | "teach" | "transfer" | "done";

interface TrainingStep {
	title: string;
	prerequisites: number[];
}

interface Training {
	id: string;
	goal: string;
	revision: number;
	phase: TrainingPhase;
	step: number;
	total: number;
	title?: string;
	question?: { prompt: string; choices: string[] };
	explanation?: string;
	feedback?: string;
	passed?: boolean;
	steps?: TrainingStep[];
}

interface ReviewCard {
	id: string;
	revision: number;
	title: string;
	question: string;
	dueAt: string;
	answer?: string;
}

interface Evidence {
	sourceId: string;
	sourceHash: string;
	offset: number;
}

interface Chain {
	id: string;
	premises: string[];
	conclusion: string;
	evidence: Evidence;
	stale?: boolean;
}

interface LearningView {
	training: Training | null;
	reviewCards: ReviewCard[];
	chains: Chain[];
	nextReviewAt?: string;
}

interface PendingStart {
	goal: string;
	requestId: string;
}

export interface StudyLearningProps {
	sessionId: string;
	phaseRevision: number;
	refreshVersion?: number;
	onAsk: (message: string) => Promise<void>;
	onSource: (evidence: Evidence) => void;
}

const LEARNING_URL = "/api/study-research/learning";

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function errorMessage(value: unknown): string {
	if (isRecord(value) && typeof value.error === "string") return value.error;
	return value instanceof Error ? value.message : String(value);
}

async function readResponse(response: Response): Promise<unknown> {
	const text = await response.text();
	if (!text) return null;
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return text;
	}
}

function parseView(value: unknown): LearningView {
	if (!isRecord(value) || !("training" in value) || !Array.isArray(value.reviewCards) || !Array.isArray(value.chains)) {
		throw new Error("学习状态响应格式无效");
	}
	return value as unknown as LearningView;
}

async function getLearningView(sessionId: string, signal?: AbortSignal): Promise<LearningView> {
	const query = new URLSearchParams({ sessionId });
	const response = await fetch(`${LEARNING_URL}?${query}`, { cache: "no-store", signal });
	const value = await readResponse(response);
	if (!response.ok) throw new Error(errorMessage(value));
	return parseView(value);
}

function phaseLabel(phase: TrainingPhase): string {
	switch (phase) {
		case "planning": return "等待计划";
		case "probe": return "回忆";
		case "teach": return "讲解";
		case "transfer": return "迁移练习";
		case "done": return "已完成";
	}
}

function hasAnsweredProgress(training: Training): boolean {
	return training.step > 1
		|| training.phase === "teach"
		|| training.phase === "transfer"
		|| typeof training.passed === "boolean";
}

function completedStepCount(training: Training): number {
	if (training.phase === "transfer" || training.phase === "done") return Math.max(0, training.total);
	return Math.min(Math.max(0, training.total), Math.max(0, training.step - 1));
}

function askForPlanMessage(sessionId: string, phaseRevision: number, training: Training): string {
	return [
		"用户明确要求为这个 Study 目标创建学习计划。请调用 study_training 的 submit_plan action。",
		`sessionId: ${sessionId}`,
		`expectedPhaseRevision: ${phaseRevision}`,
		`trainingId: ${training.id}`,
		`expectedRevision: ${training.revision}`,
		`goal: ${JSON.stringify(training.goal)}`,
		"只通过 study_training 提交计划；不要在对话中展示正确答案或任何选项的答案。",
	].join("\n");
}

function prerequisiteLabel(step: TrainingStep, steps: TrainingStep[]): string | null {
	const indexes = step.prerequisites.filter((index) => Number.isInteger(index) && index >= 0 && index < steps.length);
	if (indexes.length === 0) return null;
	return `前置步骤：${indexes.map((index) => `${index + 1}. ${steps[index]?.title ?? ""}`).join(" · ")}`;
}

function localTimestamp(value: string): string {
	if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return value;
	return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

export function StudyLearning({ sessionId, phaseRevision, refreshVersion = 0, onAsk, onSource }: StudyLearningProps) {
	const idPrefix = useId();
	const pendingStart = useRef<PendingStart | null>(null);
	const [viewState, setViewState] = useState<{ sessionId: string; view: LearningView } | null>(null);
	const [goal, setGoal] = useState("");
	const [choice, setChoice] = useState("");
	const [confidence, setConfidence] = useState("");
	const [reasoning, setReasoning] = useState("");
	const [planAskAttempted, setPlanAskAttempted] = useState(false);
	const [loading, setLoading] = useState(Boolean(sessionId));
	const [refreshing, setRefreshing] = useState(false);
	const [pendingAction, setPendingAction] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const view = viewState?.sessionId === sessionId ? viewState.view : null;
	const training = view?.training ?? null;
	const completedSteps = training ? completedStepCount(training) : 0;
	const busy = pendingAction !== null;

	useEffect(() => {
		if (!sessionId) {
			setViewState(null);
			setLoading(false);
			return;
		}
		const controller = new AbortController();
		setLoading(true);
		setError(null);
		void getLearningView(sessionId, controller.signal)
			.then((nextView) => setViewState({ sessionId, view: nextView }))
			.catch((value: unknown) => {
				if (!controller.signal.aborted) setError(errorMessage(value));
			})
			.finally(() => {
				if (!controller.signal.aborted) setLoading(false);
			});
		return () => controller.abort();
	}, [sessionId, phaseRevision, refreshVersion]);

	useEffect(() => {
		setPlanAskAttempted(false);
	}, [training?.id]);

	useEffect(() => {
		setChoice("");
		setConfidence("");
		setReasoning("");
	}, [training?.id, training?.revision, training?.phase, training?.step]);

	async function refresh(): Promise<void> {
		if (busy || !sessionId) return;
		setRefreshing(true);
		setError(null);
		setNotice(null);
		try {
			const nextView = await getLearningView(sessionId);
			setViewState({ sessionId, view: nextView });
		} catch (value) {
			setError(errorMessage(value));
		} finally {
			setRefreshing(false);
		}
	}

	async function postAction(action: Record<string, unknown>, successMessage: string): Promise<LearningView | null> {
		if (busy || !sessionId) return null;
		const actionName = typeof action.action === "string" ? action.action : "save";
		const cardId = typeof action.cardId === "string" ? action.cardId : null;
		setPendingAction(cardId ? `${actionName}:${cardId}` : actionName);
		setError(null);
		setNotice(null);
		try {
			const response = await fetch(LEARNING_URL, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ sessionId, expectedPhaseRevision: phaseRevision, ...action }),
			});
			const value = await readResponse(response);
			if (!response.ok) throw new Error(errorMessage(value));
			const nextView = parseView(value);
			setViewState({ sessionId, view: nextView });
			if (action.action === "cancel" || action.action === "start") pendingStart.current = null;
			setNotice(successMessage || null);
			return nextView;
		} catch (value) {
			setError(errorMessage(value));
			return null;
		} finally {
			setPendingAction(null);
		}
	}

	async function startTraining(event: FormEvent<HTMLFormElement>): Promise<void> {
		event.preventDefault();
		const normalizedGoal = goal.trim();
		if (!normalizedGoal || busy) return;
		if (!pendingStart.current || pendingStart.current.goal !== normalizedGoal) {
			const randomBytes = crypto.getRandomValues(new Uint8Array(16));
			pendingStart.current = {
				goal: normalizedGoal,
				requestId: Array.from(randomBytes, (value) => value.toString(16).padStart(2, "0")).join(""),
			};
		}
		const nextView = await postAction({ action: "start", goal: normalizedGoal, requestId: pendingStart.current.requestId }, "");
		if (nextView?.training?.phase === "planning") await askForPlan(nextView.training);
	}

	async function askForPlan(targetTraining?: Training): Promise<void> {
		const selectedTraining = targetTraining ?? training;
		if (!selectedTraining || selectedTraining.phase !== "planning" || busy) return;
		setPendingAction("ask");
		setError(null);
		setNotice(null);
		try {
			await onAsk(askForPlanMessage(sessionId, phaseRevision, selectedTraining));
			setPlanAskAttempted(true);
			setNotice("计划请求已发送。生成后可刷新学习状态。");
		} catch (value) {
			setPlanAskAttempted(true);
			setError(errorMessage(value));
		} finally {
			setPendingAction(null);
		}
	}

	async function submitAnswer(event: FormEvent<HTMLFormElement>): Promise<void> {
		event.preventDefault();
		if (!training || choice === "" || busy) return;
		const answer: Record<string, unknown> = {
			action: "answer",
			trainingId: training.id,
			expectedRevision: training.revision,
			choice: Number(choice),
		};
		if (confidence.trim()) answer.confidence = Number(confidence);
		if (reasoning.trim()) answer.reasoning = reasoning.trim();
		await postAction(answer, "回答已提交。");
	}

	async function revealCard(card: ReviewCard): Promise<void> {
		await postAction({ action: "reveal", cardId: card.id, expectedRevision: card.revision }, "答案已显示。");
	}

	async function rateCard(card: ReviewCard, rating: "again" | "hard" | "good" | "easy"): Promise<void> {
		await postAction({ action: "rate", cardId: card.id, expectedRevision: card.revision, rating }, "复习评分已保存。");
	}

	async function cancelTraining(): Promise<void> {
		if (!training || training.phase === "done" || busy) return;
		if (hasAnsweredProgress(training) && !window.confirm("结束这次学习训练？已提交的作答记录会保留，当前进度将结束。")) return;
		await postAction({ action: "cancel", trainingId: training.id, expectedRevision: training.revision }, "学习训练已结束，可开始新的目标。");
	}

	if (!sessionId) return null;

	return (
		<section className={styles.section} id="study-learning" aria-label="理解训练">
			<header className={styles.sectionHeader}>
				<h3>理解训练</h3>
				<button className={styles.button} type="button" disabled={loading || refreshing || busy} onClick={() => void refresh()}>
					{refreshing ? "刷新中…" : "刷新学习状态"}
				</button>
			</header>

			{loading && !view && <p className={styles.loading} role="status">正在读取学习状态…</p>}
			{error && <p className={styles.error} role="alert">{error}</p>}
			{notice && <p className={styles.formHint} role="status">{notice}</p>}
			{!view && !loading && <div className={styles.empty}><p>暂时无法显示学习状态。可刷新后重试。</p></div>}

			{view && (
				<>
					{training && (
						<article className={styles.planCard}>
							<header className={styles.sectionHeader}>
								<div>
									<h4>{training.title ?? training.goal}</h4>
								</div>
								<span className={styles.statusBadge}>{phaseLabel(training.phase)}</span>
							</header>
			{training.phase !== "planning" && training.total > 0 && <progress max={training.total} value={completedSteps} aria-label={`已完成 ${completedSteps} / ${training.total} 步`} />}
							{training.phase === "planning" && (
								<div className={styles.visualBody}>
									<div className={styles.readerButtons}>
										<button className={styles.buttonPrimary} type="button" disabled={busy} onClick={() => void askForPlan()}>
											{pendingAction === "ask" ? "发送中…" : planAskAttempted ? "重试计划请求" : "请 Agent 创建计划"}
										</button>
									</div>
								</div>
							)}
							{training.explanation && <div className={styles.selectionPanel}><h5>讲解</h5><p>{training.explanation}</p></div>}
							{training.feedback && <p className={styles.notice}>{training.feedback}</p>}
							{typeof training.passed === "boolean" && <p className={training.passed ? styles.severityInfo : styles.severityWarning}>{training.passed ? "本步已通过" : "继续练习"}</p>}

							{training.question && training.phase !== "planning" && training.phase !== "done" && (
								<form className={styles.form} aria-labelledby={`${idPrefix}-question-heading`} onSubmit={(event) => void submitAnswer(event)}>
									<h5 id={`${idPrefix}-question-heading`}>{training.question.prompt}</h5>
									<fieldset className={styles.selectionPanel}>
										<legend>选择一个答案</legend>
										<div className={styles.sourceList}>
											{training.question.choices.map((answerChoice, index) => (
												<label className={styles.note} key={`${index}:${answerChoice}`}>
													<input
														type="radio"
														name={`${idPrefix}-choice`}
														value={index}
														checked={choice === String(index)}
														onChange={(event) => setChoice(event.target.value)}
														required
													/>
													<span>{answerChoice}</span>
												</label>
											))}
										</div>
									</fieldset>
									<div className={styles.dataGrid}>
										<label className={styles.field}>
											<span>信心（可选，0–100）</span>
											<input type="number" name="confidence" min={0} max={100} step={1} value={confidence} onChange={(event) => setConfidence(event.target.value)} />
										</label>
										<label className={styles.field}>
											<span>作答理由（可选）</span>
											<input name="reasoning" value={reasoning} maxLength={2000} onChange={(event) => setReasoning(event.target.value)} />
										</label>
									</div>
									<div className={styles.formFooter}>
										<span className={styles.formHint}>提交后记录本次选择。</span>
										<button className={styles.buttonPrimary} type="submit" disabled={busy}>{pendingAction === "answer" ? "提交中…" : "提交答案"}</button>
									</div>
								</form>
							)}
							{training.steps && training.steps.length > 0 && (
								<details className={styles.debugDetails} open={training.phase === "planning"}>
									<summary>学习计划 · {training.steps.length} 步</summary>
									<ol className={styles.planList}>
										{training.steps.map((step, index) => {
											const prerequisites = prerequisiteLabel(step, training.steps ?? []);
											return (
												<li key={`${index}:${step.title}`} aria-current={training.phase !== "planning" && training.phase !== "done" && training.step === index + 1 ? "step" : undefined}>
													<strong>{index + 1}. {step.title}</strong>
													{prerequisites && <span className={styles.formHint}> · {prerequisites}</span>}
												</li>
											);
										})}
									</ol>
								</details>
							)}

							{training.phase !== "done" && <div className={styles.readerButtons}><button className={styles.button} type="button" disabled={busy} onClick={() => void cancelTraining()}>结束训练</button></div>}
						</article>
					)}

					{(!training || training.phase === "done") && (
						<form className={styles.form} aria-labelledby={`${idPrefix}-start-heading`} onSubmit={(event) => void startTraining(event)}>
							<h4 id={`${idPrefix}-start-heading`}>{training ? "开始新的训练" : "开始训练"}</h4>
							<label className={styles.field}>
								<span>学习目标</span>
								<textarea name="goal" value={goal} onChange={(event) => setGoal(event.target.value)} maxLength={1000} rows={3} required placeholder="例如：理解主要定理的前提与推导" />
							</label>
							<div className={styles.formFooter}>
								<button className={styles.buttonPrimary} type="submit" disabled={busy || loading}>{pendingAction === "start" ? "创建中…" : pendingAction === "ask" ? "发送计划中…" : pendingStart.current ? "重试开始" : "开始训练"}</button>
							</div>
						</form>
					)}

					<section className={styles.visualBody} aria-labelledby={`${idPrefix}-reviews`}>
						<div className={styles.sectionHeader}>
							<div><h4 id={`${idPrefix}-reviews`}>复习卡片</h4></div>
							<span className={styles.statusBadge}>{view.reviewCards.length} 张</span>
						</div>
						{view.reviewCards.length === 0 ? (
							<p className={styles.dim}>暂无待复习卡片。</p>
						) : (
							<ul className={styles.noteList}>
								{view.reviewCards.map((card) => {
									const revealed = card.answer !== undefined;
									return (
										<li className={styles.note} key={card.id}>
											<div className={styles.row}><h5>{card.title}</h5><span className={styles.taskStatus}>r{card.revision}</span></div>
											<p>{card.question}</p>
											<p className={styles.sourceMeta}>到期（本地时间）：<time dateTime={card.dueAt}>{localTimestamp(card.dueAt)}</time></p>
											{revealed ? <p>{card.answer || "（答案为空）"}</p> : <button className={styles.button} type="button" disabled={busy} onClick={() => void revealCard(card)}>{pendingAction === `reveal:${card.id}` ? "显示中…" : "显示答案"}</button>}
											{revealed && <div className={styles.readerButtons} role="group" aria-label={`${card.title} 复习评分`}>
												<button className={styles.button} type="button" disabled={busy} onClick={() => void rateCard(card, "again")}>再复习</button>
												<button className={styles.button} type="button" disabled={busy} onClick={() => void rateCard(card, "hard")}>较难</button>
												<button className={styles.button} type="button" disabled={busy} onClick={() => void rateCard(card, "good")}>记得</button>
												<button className={styles.button} type="button" disabled={busy} onClick={() => void rateCard(card, "easy")}>很容易</button>
											</div>}
										</li>
									);
								})}
							</ul>
						)}
						{view.reviewCards.length === 0 && view.nextReviewAt && <p className={styles.formHint}>下一张预计复习时间（本地）：<time dateTime={view.nextReviewAt}>{localTimestamp(view.nextReviewAt)}</time></p>}
					</section>

					<section className={styles.visualBody} aria-labelledby={`${idPrefix}-chains`}>
						<div className={styles.sectionHeader}>
							<div><h4 id={`${idPrefix}-chains`}>论证链</h4></div>
							<span className={styles.statusBadge}>{view.chains.length} 条</span>
						</div>
						{view.chains.length === 0 ? <p className={styles.dim}>暂无论证链。</p> : (
							<ul className={styles.noteList}>
								{view.chains.map((chain) => (
									<li className={styles.note} key={chain.id}>
										<p>
											{chain.premises.length > 0 ? chain.premises.map((premise, index) => <span key={`${index}:${premise}`}>{index > 0 && <span aria-hidden="true"> + </span>}<strong>P{index + 1}:</strong> {premise}</span>) : <span>无列出的前提</span>}
											<span aria-hidden="true"> ⇒ </span><strong>{chain.conclusion}</strong>
										</p>
										<div className={styles.readerButtons}>
											{chain.stale ? (
												<button className={styles.button} type="button" disabled>来源有新版</button>
											) : (
												<button className={styles.button} type="button" onClick={() => onSource(chain.evidence)}>打开来源</button>
												)}
										</div>
									</li>
								))}
							</ul>
						)}
					</section>
				</>
			)}
		</section>
	);
}
