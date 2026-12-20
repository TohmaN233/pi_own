import type { Card, CardInput, Grade, State } from "ts-fsrs";

export type StudyRating = "again" | "hard" | "good" | "easy";

type JsonObject = Record<string, unknown>;

function loadFsrs(): typeof import("ts-fsrs") {
	// 5.x installs these unused convenience methods while its module is loading.
	const methods = ["scheduler", "diff", "format", "dueFormat"];
	const prototype = Date.prototype;
	const descriptors = methods.map((name) => Object.getOwnPropertyDescriptor(prototype, name));
	try {
		// eslint-disable-next-line @typescript-eslint/no-require-imports -- Keep synchronous initialization inside the restoration scope.
		return require("ts-fsrs");
	} finally {
		for (const [index, name] of methods.entries()) {
			const descriptor = descriptors[index];
			if (descriptor) Object.defineProperty(prototype, name, descriptor);
			else Reflect.deleteProperty(prototype, name);
		}
	}
}

const { createEmptyCard, fsrs, Rating, State: FsrsState, TypeConvert } = loadFsrs();
const scheduler = fsrs({ enable_fuzz: false });

function isJsonObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidCard(field: string): never {
	throw new TypeError(`Invalid serialized FSRS card: ${field}`);
}

function nonNegativeNumber(value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		return invalidCard(field);
	}
	return value;
}

function nonNegativeInteger(value: unknown, field: string): number {
	const parsed = nonNegativeNumber(value, field);
	if (!Number.isInteger(parsed)) return invalidCard(field);
	return parsed;
}

function cardDate(value: unknown, field: string): Date {
	if (typeof value !== "string" && typeof value !== "number") return invalidCard(field);
	const parsed = new Date(value);
	if (!Number.isFinite(parsed.getTime())) return invalidCard(field);
	return parsed;
}

function cardState(value: unknown): State {
	switch (value) {
		case FsrsState.New:
		case "New":
			return FsrsState.New;
		case FsrsState.Learning:
		case "Learning":
			return FsrsState.Learning;
		case FsrsState.Review:
		case "Review":
			return FsrsState.Review;
		case FsrsState.Relearning:
		case "Relearning":
			return FsrsState.Relearning;
		default:
			return invalidCard("state");
	}
}

function restoreCard(serialized: string): Card {
	let parsed: unknown;
	try {
		parsed = JSON.parse(serialized);
	} catch (error) {
		throw new TypeError("Invalid serialized FSRS card: JSON", { cause: error });
	}
	if (!isJsonObject(parsed)) return invalidCard("shape");

	const input: CardInput = {
		due: cardDate(parsed.due, "due"),
		stability: nonNegativeNumber(parsed.stability, "stability"),
		difficulty: nonNegativeNumber(parsed.difficulty, "difficulty"),
		elapsed_days: nonNegativeNumber(parsed.elapsed_days, "elapsed_days"),
		scheduled_days: nonNegativeNumber(parsed.scheduled_days, "scheduled_days"),
		learning_steps: nonNegativeInteger(parsed.learning_steps, "learning_steps"),
		reps: nonNegativeInteger(parsed.reps, "reps"),
		lapses: nonNegativeInteger(parsed.lapses, "lapses"),
		state: cardState(parsed.state),
	};
	if (parsed.last_review !== undefined && parsed.last_review !== null) {
		input.last_review = cardDate(parsed.last_review, "last_review");
	}
	return TypeConvert.card(input);
}

function ratingValue(rating: StudyRating): Grade {
	switch (rating) {
		case "again":
			return Rating.Again;
		case "hard":
			return Rating.Hard;
		case "good":
			return Rating.Good;
		case "easy":
			return Rating.Easy;
		default:
			throw new TypeError(`Invalid study rating: ${String(rating)}`);
	}
}

export function scheduleStudyReview(
	prior: string | null,
	rating: StudyRating,
	now: Date,
): { dueAt: string; state: string } {
	if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
		throw new TypeError("Invalid study review date");
	}
	const card = prior === null ? createEmptyCard(now) : restoreCard(prior);
	const next = scheduler.next(card, now, ratingValue(rating)).card;
	return { dueAt: next.due.toISOString(), state: JSON.stringify(next) };
}
