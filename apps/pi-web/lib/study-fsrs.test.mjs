import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const datePrototypeBefore = Object.getOwnPropertyDescriptors(Date.prototype);
const { scheduleStudyReview } = await jiti.import("./study-fsrs.ts");
const now = new Date("2026-11-24T12:00:00.000Z");

test("loading the scheduler preserves Date.prototype", () => {
	assert.deepEqual(Object.getOwnPropertyDescriptors(Date.prototype), datePrototypeBefore);
});

test("maps study ratings to deterministic FSRS schedules", () => {
	const cases = [
		["again", "2026-11-24T12:01:00.000Z", 1],
		["hard", "2026-11-24T12:06:00.000Z", 1],
		["good", "2026-11-24T12:10:00.000Z", 1],
		["easy", "2026-12-02T12:00:00.000Z", 2],
	];

	for (const [rating, dueAt, expectedState] of cases) {
		const result = scheduleStudyReview(null, rating, now);
		assert.equal(result.dueAt, dueAt);
		const card = JSON.parse(result.state);
		assert.equal(card.due, dueAt);
		assert.equal(card.state, expectedState);
		assert.equal(card.reps, 1);
	}
});

test("restores a serialized card and advances its review history", () => {
	const first = scheduleStudyReview(null, "good", now);
	const nextReview = new Date("2026-11-25T12:00:00.000Z");
	const second = scheduleStudyReview(first.state, "easy", nextReview);
	const card = JSON.parse(second.state);

	assert.equal(card.reps, 2);
	assert.equal(card.last_review, nextReview.toISOString());
	assert.equal(card.due, second.dueAt);
	assert.ok(card.stability > 0);
	assert.equal(JSON.stringify(JSON.parse(second.state)), second.state);
});

test("is deterministic and does not mutate its date input", () => {
	const reviewDate = new Date(now);
	const before = reviewDate.getTime();
	const first = scheduleStudyReview(null, "good", reviewDate);
	const second = scheduleStudyReview(null, "good", reviewDate);

	assert.deepEqual(first, second);
	assert.equal(reviewDate.getTime(), before);
});

test("rejects malformed serialized cards and invalid review inputs", () => {
	const validCard = JSON.parse(scheduleStudyReview(null, "good", now).state);
	const invalidCards = [
		"{",
		"null",
		JSON.stringify({ ...validCard, due: "not a date" }),
		JSON.stringify({ ...validCard, state: 99 }),
		JSON.stringify({ ...validCard, stability: -1 }),
		JSON.stringify({ ...validCard, reps: 1.5 }),
	];

	for (const prior of invalidCards) {
		assert.throws(() => scheduleStudyReview(prior, "good", now), TypeError);
	}
	assert.throws(() => scheduleStudyReview(null, "unknown", now), TypeError);
	assert.throws(() => scheduleStudyReview(null, "good", new Date(Number.NaN)), TypeError);
});
