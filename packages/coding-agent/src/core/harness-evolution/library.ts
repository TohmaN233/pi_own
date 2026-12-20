import type { EvolutionContext, EvolutionSignal } from "./types.ts";

export type EvolutionLibraryConfidence = "low" | "medium";
export type EvolutionLibraryVerdict = "helped" | "confounded";
export type EvolutionLibraryStatus = "experience" | "no_entry";

/** One improvement-library record. Experience is retrieved by cue; it is not adopted guidance. */
export interface EvolutionLibraryEntry {
	id: string;
	signalId: string;
	createdAt: string;
	context: EvolutionContext;
	status: EvolutionLibraryStatus;
	cue: string;
	lesson: string;
	evidence: string;
	confidence: EvolutionLibraryConfidence;
	verdict: EvolutionLibraryVerdict;
}

export interface EvolutionLibraryDraft {
	status: EvolutionLibraryStatus;
	cue: string;
	lesson: string;
	evidence: string;
	confidence: EvolutionLibraryConfidence;
	verdict: EvolutionLibraryVerdict;
}

const CORRECTION =
	/不对|错了|为什么|为何|没给|没有给|应该|不合格|不够|不要|别碰|改成|修订|漏了|缺少|wrong|should|missing|instead|didn'?t/iu;
const FRESH_TASK = /^(?:生成|做一个|帮我|请做|新建|写一份)/u;

/** A follow-up that names a defect in the previous outcome. A new task request is not a lesson. */
export function isOutcomeCorrection(prompt: string): boolean {
	const text = prompt.trim();
	if (!text || text.startsWith("/") || text.length > 4000) return false;
	if (FRESH_TASK.test(text)) return false;
	return CORRECTION.test(text);
}

export function libraryCue(note: string): string {
	const compact = note.replace(/\s+/gu, " ").trim();
	const sentence = compact.split(/(?:[。！？；;]|[.!?](?!\d))/u)[0] ?? compact;
	return sentence.slice(0, 240);
}

/**
 * Harness² retains a lesson only from a recorded contrast.
 * A teacher correction is that contrast, labeled confounded because no probe isolated an edit.
 * A verified repair is the same record after a human checked the repair.
 * Tool errors and single rollouts add no entry.
 */
export function reflectImprovement(signal: EvolutionSignal): EvolutionLibraryDraft | null {
	if (signal.kind !== "human_correction" && signal.kind !== "verified_repair") return null;
	const note = signal.note.replace(/\s+/gu, " ").trim();
	if (note.length < 8) {
		return {
			status: "no_entry",
			cue: "",
			lesson: "",
			evidence: `signal ${signal.id}; note too thin to transfer`,
			confidence: "low",
			verdict: "confounded",
		};
	}
	const verified = signal.kind === "verified_repair";
	return {
		status: "experience",
		cue: libraryCue(note),
		lesson: note.slice(0, 900),
		evidence: verified
			? `signal ${signal.id}; observations ${signal.observationIds.join(", ")}; human checked a repair after a prior failure; adoption of an output alone is not this evidence`
			: `signal ${signal.id}; observations ${signal.observationIds.join(", ")}; teacher correction without an isolated execution probe`,
		confidence: verified ? "medium" : "low",
		verdict: verified ? "helped" : "confounded",
	};
}

/** Index for the improvement harness. It does not replace the execution harness. */
export function renderEvolutionLibrary(entries: readonly EvolutionLibraryEntry[]): string {
	const experience = entries.filter((entry) => entry.status === "experience").slice(0, 6);
	if (experience.length === 0) return "";
	const body = experience
		.map(
			(entry) =>
				`[${entry.confidence}/${entry.verdict}] Apply when: ${entry.cue}\nLesson: ${entry.lesson}\nEvidence: ${entry.evidence}`,
		)
		.join("\n\n");
	return `\n\nImprovement library\nThese entries were retained from a recorded correction or a verified repair. Use one only when its cue matches the current task. They are not accepted execution guidance, they do not replace the current request, and they do not authorize rewriting unrelated work. Low confidence means the teacher named a deficiency and no probe isolated the edit. Medium confidence means a person checked that a later repair addressed an earlier failure.\n\n${body}`;
}
