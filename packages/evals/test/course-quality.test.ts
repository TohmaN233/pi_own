import { describe, expect, it } from "vitest";
import {
	COURSE_QUALITY_BATCH_SIZE,
	COURSE_QUALITY_DIMENSIONS,
	type CourseQualityInput,
	type CourseQualityIssue,
	compareCourseQualityBatch,
	courseNumericQuoteGroundsValue,
	evaluateCourseQuality,
	parseCourseNumericalExpression,
} from "../src/course-quality.ts";

const ARTIFACT_HASH = "a".repeat(64);
const PLAN_HASH = "1".repeat(64);
const PINNED_BASELINE_HASH = "c".repeat(64);

function cleanInput(): CourseQualityInput {
	return {
		authorId: "teacher-17",
		plan: {
			sha256: PLAN_HASH,
			requirements: [
				{ id: "state-hypothesis", description: "State the null hypothesis", location: { section: "Objectives" } },
				{
					id: "explain-mean-difference",
					description: "Explain a mean difference",
					location: { section: "Worked example" },
				},
			],
			statements: [
				{
					id: "null-hypothesis",
					description: "Keep the planned null hypothesis H0: μ = 0",
					acceptedPhrases: ["H0: μ = 0"],
					location: { section: "Hypothesis" },
				},
			],
			numericalExamples: [
				{
					id: "mean-difference",
					label: "Mean difference",
					unit: "points",
					tolerance: 0.001,
					location: { section: "Worked example" },
				},
			],
		},
		execution: {
			numericalEvidence: [
				{
					claimId: "mean-difference",
					value: 2.4,
					unit: "points",
					runId: "exec-22",
					sourceSha256: "b".repeat(64),
					location: { file: "analysis.py", line: 38 },
				},
			],
		},
		slides: {
			artifactSha256: ARTIFACT_HASH,
			pages: [
				{ page: 1, text: "H0: μ = 0. We test whether the average score differs from zero." },
				{
					page: 2,
					text: "Mean difference is the difference between the two sample means. The measured mean difference is 2.4 points; p = 0.03.",
				},
			],
			contexts: [
				{
					term: "mean difference",
					usage: { page: 2, excerpt: "The measured mean difference is 2.4 points" },
					definition: { page: 2, excerpt: "Mean difference is the difference between the two sample means." },
				},
			],
			numericalClaims: [
				{
					claimId: "mean-difference",
					value: 2.4,
					unit: "points",
					page: 2,
					quote: "The measured mean difference is 2.4 points",
				},
			],
		},
		review: {
			reviewerKind: "independent-visual-semantic",
			reviewId: "review-51",
			reviewerId: "reviewer-91",
			authorId: "teacher-17",
			reviewedPlanSha256: PLAN_HASH,
			reviewedArtifactSha256: ARTIFACT_HASH,
			reviewedPages: [1, 2],
			assessedDimensions: [...COURSE_QUALITY_DIMENSIONS],
			coverage: [
				{ requirementId: "state-hypothesis", page: 1, excerpt: "H0: μ = 0" },
				{
					requirementId: "explain-mean-difference",
					page: 2,
					excerpt: "Mean difference is the difference between the two sample means.",
				},
			],
			findings: [],
		},
	};
}

function replaceSlideText(input: CourseQualityInput, pageNumber: number, text: string): CourseQualityInput {
	return {
		...input,
		slides: {
			...input.slides,
			pages: input.slides.pages.map((page) => (page.page === pageNumber ? { ...page, text } : page)),
		},
	};
}

function resultWithFinding(
	dimension: CourseQualityIssue["dimension"],
	severity: CourseQualityIssue["severity"],
	code: string,
) {
	if (dimension === "evidence") throw new Error("Test fixture findings must use a course dimension");
	const input = cleanInput();
	input.review!.findings = [
		{
			dimension,
			code,
			severity,
			message: `Fixture ${code} finding.`,
			evidence: [{ kind: "review", reviewId: input.review!.reviewId, page: 1 }],
		},
	];
	return evaluateCourseQuality(input);
}

function completedArm(result: ReturnType<typeof evaluateCourseQuality>, baselineHash = PINNED_BASELINE_HASH) {
	return { status: "completed" as const, baselineHash, result };
}

function repeated(value: ReturnType<typeof completedArm>, count = COURSE_QUALITY_BATCH_SIZE) {
	return Array.from({ length: count }, () => value);
}

describe("evaluateCourseQuality", () => {
	it("scores a complete clean lesson and returns evidence-backed paired-evaluation fields", () => {
		const result = evaluateCourseQuality(cleanInput());

		expect(result.valid).toBe(true);
		expect(result.quality).toBe(1);
		expect(result).toMatchObject({ planSha256: PLAN_HASH, artifactSha256: ARTIFACT_HASH, reviewId: "review-51" });
		expect(Object.keys(result.dimensions)).toEqual(COURSE_QUALITY_DIMENSIONS);
		for (const finding of Object.values(result.dimensions)) {
			expect(finding).toMatchObject({ status: "assessed", score: 4, issues: [] });
			expect(finding.evidence.length).toBeGreaterThan(0);
		}
		expect(result.feedback).toContain("All six dimensions");
		expect(result.blockers).toEqual([]);
	});

	it.each([
		{
			code: "LAYOUT_TOO_EMPTY",
			message: "Rendered page leaves the key comparison unexplained.",
		},
		{
			code: "LAYOUT_TOO_CROWDED",
			message: "Rendered page has overlapping content and cannot be scanned.",
		},
	])("uses rendered review findings for layout: $code", ({ code, message }) => {
		const input = cleanInput();
		input.review!.findings = [
			{
				dimension: "layout",
				code,
				severity: "major",
				message,
				evidence: [{ kind: "review", reviewId: input.review!.reviewId, page: 1 }],
			},
		];

		const result = evaluateCourseQuality(input);

		expect(result.dimensions.layout).toMatchObject({ status: "assessed", score: 2 });
		expect(result.dimensions.layout.issues[0]?.code).toBe(code);
		expect(result.valid).toBe(false);
		expect(result.quality).toBe(0.916667);
		expect(result.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ code })]));
	});

	it("does not infer layout quality from short or dense extracted text", () => {
		const input = cleanInput();
		input.slides = {
			...input.slides,
			pages: input.slides.pages.map((page) => ({
				...page,
				text: page.page === 1 ? "H0: μ = 0" : `${page.text} ${"dense instructional text ".repeat(300)}`,
			})),
		};
		input.review!.assessedDimensions = COURSE_QUALITY_DIMENSIONS.filter((dimension) => dimension !== "layout");

		const result = evaluateCourseQuality(input);

		expect(result.dimensions.layout).toMatchObject({ status: "unassessed", score: null });
		expect(result.dimensions.layout.unassessedReason).toContain("text length cannot establish visual quality");
		expect(result.quality).toBeNull();
		expect(result.valid).toBe(false);
	});

	it("leaves all dimensions unknown when rendered review evidence is absent, regardless of authored scores", () => {
		const selfScored = {
			...cleanInput(),
			review: null,
			authoredScores: { overall: 1, layout: 4 },
		} as CourseQualityInput;

		const result = evaluateCourseQuality(selfScored);

		expect(result.valid).toBe(false);
		expect(result.quality).toBeNull();
		for (const dimension of Object.values(result.dimensions)) {
			expect(dimension).toMatchObject({ status: "unassessed", score: null });
		}
		expect(result.feedback).toContain("No independent rendered-page review was supplied");
	});

	it("keeps objective numeric failures blocking while the unreviewed dimension remains unassessed", () => {
		const input = replaceSlideText(
			cleanInput(),
			2,
			"Mean difference is the difference between the two sample means. The measured mean difference is 3.4 points; p = 0.03.",
		);
		input.review = null;
		input.slides = {
			...input.slides,
			contexts: input.slides.contexts.map((context) => ({
				...context,
				usage: { ...context.usage, excerpt: "The measured mean difference is 3.4 points" },
			})),
			numericalClaims: input.slides.numericalClaims.map((claim) => ({
				...claim,
				value: 3.4,
				quote: "The measured mean difference is 3.4 points",
			})),
		};

		const result = evaluateCourseQuality(input);

		expect(result.quality).toBeNull();
		expect(result.valid).toBe(false);
		expect(result.dimensions.planCodeSlideConsistency).toMatchObject({ status: "unassessed", score: null });
		expect(result.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ code: "NUMERIC_MISMATCH" })]));
	});

	it("rejects a review that omits rendered pages instead of treating omitted pages as passed", () => {
		const input = cleanInput();
		input.review!.reviewedPages = [1];

		const result = evaluateCourseQuality(input);

		expect(result.quality).toBeNull();
		expect(result.valid).toBe(false);
		expect(result.evidenceIssues[0]).toMatchObject({ code: "INDEPENDENT_REVIEW_UNBOUND", severity: "blocker" });
	});

	it("does not reuse a rendered review from another frozen lesson plan", () => {
		const input = cleanInput();
		input.review!.reviewedPlanSha256 = "2".repeat(64);

		const result = evaluateCourseQuality(input);

		expect(result.quality).toBeNull();
		expect(result.reviewId).toBeNull();
		expect(result.evidenceIssues[0]?.message).toContain("different frozen lesson plan hash");
	});

	it("does not accept the author as the independent reviewer", () => {
		const input = cleanInput();
		input.review!.reviewerId = input.authorId;

		const result = evaluateCourseQuality(input);

		expect(result.valid).toBe(false);
		expect(result.quality).toBeNull();
		expect(result.evidenceIssues[0]?.message).toContain("matches the author");
	});

	it("accepts a grounded same-page explanation regardless of PDF character order, but blocks unexplained earlier pages", () => {
		const input = cleanInput();
		const definition = input.slides.contexts[0]!.definition!;
		const usage = input.slides.contexts[0]!.usage;
		input.slides.pages[1]!.text = `${usage.excerpt}. ${definition.excerpt}`;
		expect(evaluateCourseQuality(input).valid).toBe(true);
		input.slides.pages[0]!.text += ` ${usage.excerpt}.`;
		input.slides.contexts[0]!.usage = { ...usage, page: 1 };
		expect(evaluateCourseQuality(input).dimensions.undefinedContext.issues).toEqual(
			expect.arrayContaining([expect.objectContaining({ code: "UNDEFINED_CONTEXT" })]),
		);
	});

	it("blocks a specialized term whose mapped definition is missing", () => {
		const input = cleanInput();
		input.slides.contexts = [{ term: "mean difference", usage: input.slides.contexts[0]!.usage }];

		const result = evaluateCourseQuality(input);

		expect(result.valid).toBe(false);
		expect(result.dimensions.undefinedContext.score).toBe(0);
		expect(result.dimensions.undefinedContext.issues).toEqual(
			expect.arrayContaining([expect.objectContaining({ code: "UNDEFINED_CONTEXT", severity: "blocker" })]),
		);
	});

	it("accepts an introductory heading followed by a grounded formula definition on the same page", () => {
		const input = cleanInput();
		input.slides.pages[1]!.text += " Upper-tailed p-value. P(T ≥ Tobs | H0).";
		input.slides.contexts = [
			{
				term: "p-value",
				usage: { page: 2, excerpt: "Upper-tailed p-value", isHeading: true },
				definition: { page: 2, excerpt: "P(T ≥ Tobs | H0)" },
			},
		];
		expect(evaluateCourseQuality(input).valid).toBe(true);
		input.slides.pages[0]!.text += " Upper-tailed p-value.";
		input.slides.contexts[0]!.usage.page = 1;
		expect(evaluateCourseQuality(input).dimensions.undefinedContext.issues[0]?.code).toBe("UNDEFINED_CONTEXT");
	});

	it("accepts a grounded definition without a literal repetition of the term", () => {
		const input = cleanInput();
		input.slides.contexts[0]!.definition!.excerpt = "the difference between the two sample means";
		expect(evaluateCourseQuality(input).valid).toBe(true);
	});

	it("respects frozen prior knowledge without forgiving unknown or ungrounded context", () => {
		const input = cleanInput();
		input.plan.prerequisites = [
			{ id: "prior-1", description: "Mean differences", location: { section: "prerequisites[0]" } },
		];
		input.slides.contexts = [
			{ term: "mean difference", usage: input.slides.contexts[0]!.usage, prerequisiteId: "prior-1" },
		];
		expect(evaluateCourseQuality(input).valid).toBe(true);
		input.slides.contexts[0]!.usage.excerpt = "invented slide text";
		expect(evaluateCourseQuality(input).valid).toBe(false);
		input.slides.contexts[0]!.prerequisiteId = "invented-prerequisite";
		expect(() => evaluateCourseQuality(input)).toThrow("unknown frozen lesson context");
	});

	it("permits a planned diagnostic question before explanation, but not a later undefined substantive use", () => {
		const input = cleanInput();
		input.plan.diagnosticActivities = [
			{
				id: "opening-check",
				description: "Ask learners to recall mean difference",
				location: { section: "segments[0].learnerAction" },
			},
		];
		input.slides.pages[0]!.text += " What is a mean difference?";
		input.slides.contexts = [
			{
				term: "mean difference",
				usage: { page: 1, excerpt: "What is a mean difference?" },
				definition: input.slides.contexts[0]!.definition,
				diagnosticActivityId: "opening-check",
			},
		];
		expect(evaluateCourseQuality(input).valid).toBe(true);
		input.slides.contexts = [
			...input.slides.contexts,
			{
				term: "mean difference",
				usage: { page: 1, excerpt: "What is a mean difference?" },
				definition: input.slides.contexts[0]!.definition,
			},
		];
		expect(evaluateCourseQuality(input).dimensions.undefinedContext.issues).toHaveLength(1);
		input.slides.contexts = [{ ...input.slides.contexts[0]!, definition: undefined }];
		expect(evaluateCourseQuality(input).valid).toBe(false);
	});

	it("checks visible fractions and percentages against execution without requiring an unwritten decimal", () => {
		for (const [literalExpression, value] of [
			["12/5", 2.4],
			["240%", 2.4],
			["2.4e0", 2.4],
			["12/(4 + 1)", 2.4],
		] as const) {
			const input = cleanInput();
			input.slides.pages[1]!.text += ` Equivalent value: ${literalExpression} points.`;
			input.slides.numericalClaims = [
				{
					...input.slides.numericalClaims[0]!,
					value,
					literalExpression,
					quote: `Equivalent value: ${literalExpression} points`,
				},
			];
			expect(evaluateCourseQuality(input).valid).toBe(true);
			input.slides.pages[1]!.text += ` Rounded, ${literalExpression}.`;
			input.slides.numericalClaims[0]!.quote = `Rounded, ${literalExpression}.`;
			expect(evaluateCourseQuality(input).valid).toBe(true);
			input.slides.numericalClaims[0]!.value = 12;
			expect(evaluateCourseQuality(input).blockers[0]?.code).toBe("NUMERIC_SLIDE_EVIDENCE_UNGROUNDED");
			input.slides.numericalClaims[0]!.value = value;
			input.execution.numericalEvidence[0]!.value = 99;
			expect(evaluateCourseQuality(input).blockers[0]?.code).toBe("NUMERIC_MISMATCH");
		}
		const input = cleanInput();
		input.slides.numericalClaims[0]!.literalExpression = "12/5";
		expect(evaluateCourseQuality(input).blockers[0]?.code).toBe("NUMERIC_SLIDE_EVIDENCE_UNGROUNDED");
		input.slides.pages[1]!.text += " Ratio: 12/5.";
		input.slides.numericalClaims = [
			{ ...input.slides.numericalClaims[0]!, value: 12, literalExpression: undefined, quote: "Ratio: 12/5" },
		];
		expect(evaluateCourseQuality(input).blockers[0]?.code).toBe("NUMERIC_SLIDE_EVIDENCE_UNGROUNDED");
	});

	it("parses only finite numeric literals, not arbitrary code or symbolic formulae", () => {
		expect(parseCourseNumericalExpression("1/1,000")).toBe(0.001);
		expect(parseCourseNumericalExpression("−2e-3")).toBe(-0.002);
		expect(parseCourseNumericalExpression("1/(999 + 1)")).toBe(0.001);
		expect(parseCourseNumericalExpression("2*(3 + 4)-5/2")).toBe(11.5);
		expect(parseCourseNumericalExpression("1/2/3")).toBe(1 / 6);
		for (const expression of [
			"1/0",
			"1/(N+1)",
			"process.exit()",
			"2,4",
			"5%2",
			"1/",
			"1e999",
			"1/(1/0)",
			"2(3)",
			"(1+2",
			"1+)",
		]) {
			expect(() => parseCourseNumericalExpression(expression)).toThrow();
		}
	});

	it("cannot ground explicit literals using a fraction component, percentage component or digit substring", () => {
		for (const [visible, literalExpression, value] of [
			["12/5", "12", 12],
			["12/5", "2", 2],
			["12/5", "5", 5],
			["240%", "240", 240],
			["123", "23", 23],
			["1 / 2 / 3", "2 / 3", 2 / 3],
		] as const) {
			const input = cleanInput();
			input.slides.pages[1]!.text += ` Ratio: ${visible}.`;
			input.slides.numericalClaims = [
				{ ...input.slides.numericalClaims[0]!, value, literalExpression, quote: `Ratio: ${visible}` },
			];
			input.execution.numericalEvidence[0]!.value = value;
			expect(evaluateCourseQuality(input).blockers[0]?.code).toBe("NUMERIC_SLIDE_EVIDENCE_UNGROUNDED");
		}
	});

	it("grounds spelled cardinal counts without mistaking components of larger numbers", () => {
		expect(courseNumericQuoteGroundsValue("Two exceedances and the +1", 2)).toBe(true);
		for (const [quote, value] of [
			["twenty-five exceedances", 25],
			["one hundred and three trials", 103],
			["one thousand two hundred and five trials", 1205],
			["negative two", -2],
			["twenty-five percent", 0.25],
		] as const) {
			expect(courseNumericQuoteGroundsValue(quote, value)).toBe(true);
		}
		expect(courseNumericQuoteGroundsValue("Two hundred exceedances", 2)).toBe(false);
		expect(courseNumericQuoteGroundsValue("Two hundred exceedances", 2, "two")).toBe(false);
		expect(courseNumericQuoteGroundsValue("Twenty-five percent", 25)).toBe(false);
		expect(courseNumericQuoteGroundsValue("Two exceedances", 2, "two")).toBe(true);
		expect(courseNumericQuoteGroundsValue("Twenty-five percent", 0.25, "twenty-five percent")).toBe(true);
		for (const [quote, value, wrong] of [
			["-two", -2, 2],
			["−two", -2, 2],
			["two%", 0.02, 2],
			["twenty-five %", 0.25, 25],
		] as const) {
			expect(courseNumericQuoteGroundsValue(quote, value)).toBe(true);
			expect(courseNumericQuoteGroundsValue(quote, wrong)).toBe(false);
			expect(courseNumericQuoteGroundsValue(quote, value, quote)).toBe(true);
		}
		expect(courseNumericQuoteGroundsValue("--two", -2)).toBe(false);
		expect(courseNumericQuoteGroundsValue("2 + two", 2, "two")).toBe(false);
	});

	it("compares a worded count with executed values using the same grounding function as adapters", () => {
		const input = cleanInput();
		input.slides.pages[1]!.text += " Two exceedances and the +1.";
		input.slides.numericalClaims = [
			{ ...input.slides.numericalClaims[0]!, value: 2, quote: "Two exceedances and the +1" },
		];
		input.execution.numericalEvidence[0]!.value = 2;
		expect(evaluateCourseQuality(input).valid).toBe(true);
		input.execution.numericalEvidence[0]!.value = 3;
		expect(evaluateCourseQuality(input).blockers[0]?.code).toBe("NUMERIC_MISMATCH");
	});

	it("preserves exercise blanks and internal calculations without relaxing execution or displayed-value checks", () => {
		for (const display of ["exercise", "internal"] as const) {
			const input = cleanInput();
			input.plan.numericalExamples[0]!.display = display;
			input.slides.numericalClaims = [];
			expect(evaluateCourseQuality(input).valid).toBe(true);
			input.execution.numericalEvidence = [];
			expect(evaluateCourseQuality(input).blockers[0]?.code).toBe("NUMERIC_CODE_EVIDENCE_MISSING");

			const wrongAnswer = cleanInput();
			wrongAnswer.plan.numericalExamples[0]!.display = display;
			wrongAnswer.execution.numericalEvidence[0]!.value = 99;
			expect(evaluateCourseQuality(wrongAnswer).blockers[0]?.code).toBe("NUMERIC_MISMATCH");
		}
		const requiredAnswer = cleanInput();
		requiredAnswer.slides.numericalClaims = [];
		expect(evaluateCourseQuality(requiredAnswer).blockers[0]?.code).toBe("NUMERIC_SLIDE_EVIDENCE_MISSING");
	});

	it("rejects numeric evidence with an undeclared claim or nonexistent page instead of silently ignoring it", () => {
		const input = cleanInput();
		input.slides.numericalClaims[0]!.claimId = "unmapped-result";
		expect(() => evaluateCourseQuality(input)).toThrow("no planned numerical example");
		input.slides.numericalClaims[0]!.claimId = "mean-difference";
		input.slides.numericalClaims[0]!.page = 99;
		expect(() => evaluateCourseQuality(input)).toThrow("unknown page 99");
	});

	it("blocks a changed H0 statement even when the independent reviewer cites it for coverage", () => {
		const input = replaceSlideText(
			cleanInput(),
			1,
			"H0: μ ≠ 0. We test whether the average score differs from zero.",
		);
		input.review!.coverage = [
			{ requirementId: "state-hypothesis", page: 1, excerpt: "H0: μ ≠ 0" },
			...input.review!.coverage.slice(1),
		];

		const result = evaluateCourseQuality(input);

		expect(result.valid).toBe(false);
		expect(result.dimensions.planCodeSlideConsistency.score).toBe(0);
		expect(result.dimensions.planCodeSlideConsistency.issues).toEqual(
			expect.arrayContaining([expect.objectContaining({ code: "PLAN_ANCHOR_MISMATCH", severity: "blocker" })]),
		);
	});

	it("treats exact phrase checks as optional and leaves semantic correctness to the independent review", () => {
		const input = cleanInput();
		input.plan.statements = input.plan.statements.map(
			({ acceptedPhrases: _acceptedPhrases, ...statement }) => statement,
		);

		const result = evaluateCourseQuality(input);

		expect(result.valid).toBe(true);
		expect(result.exactPhraseChecks).toEqual([{ statementId: "null-hypothesis", status: "not-configured" }]);
	});

	it("blocks a wrong slide example even when the other dimensions score perfectly", () => {
		const input = replaceSlideText(
			cleanInput(),
			2,
			"Mean difference is the difference between the two sample means. The measured mean difference is 3.4 points; p = 0.03.",
		);
		input.slides = {
			...input.slides,
			contexts: input.slides.contexts.map((context) => ({
				...context,
				usage: { ...context.usage, excerpt: "The measured mean difference is 3.4 points" },
			})),
			numericalClaims: input.slides.numericalClaims.map((claim) => ({
				...claim,
				value: 3.4,
				quote: "The measured mean difference is 3.4 points",
			})),
		};

		const result = evaluateCourseQuality(input);

		expect(result.dimensions.planCodeSlideConsistency.score).toBe(0);
		expect(result.dimensions.planCodeSlideConsistency.issues).toEqual(
			expect.arrayContaining([expect.objectContaining({ code: "NUMERIC_MISMATCH", severity: "blocker" })]),
		);
		expect(result.quality).toBe(0.833333);
		expect(result.valid).toBe(false);
		expect(result.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ code: "NUMERIC_MISMATCH" })]));
	});

	it("blocks meta leakage even if a reviewer labels it as minor", () => {
		const input = cleanInput();
		input.review!.findings = [
			{
				dimension: "metaLeakage",
				code: "META_LEAKAGE",
				severity: "minor",
				message: "A private prompt instruction appears on the slide.",
				evidence: [{ kind: "review", reviewId: input.review!.reviewId, page: 1, excerpt: "private prompt" }],
			},
		];

		const result = evaluateCourseQuality(input);

		expect(result.dimensions.metaLeakage.score).toBe(0);
		expect(result.valid).toBe(false);
		expect(result.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ code: "META_LEAKAGE" })]));
	});

	it("blocks known missing required lesson coverage", () => {
		const input = cleanInput();
		input.review!.coverage = input.review!.coverage.slice(0, 1);

		const result = evaluateCourseQuality(input);

		expect(result.valid).toBe(false);
		expect(result.dimensions.requiredCoverage.score).toBe(0);
		expect(result.dimensions.requiredCoverage.issues).toEqual(
			expect.arrayContaining([expect.objectContaining({ code: "REQUIRED_ITEM_MISSING", severity: "blocker" })]),
		);
	});

	it("throws on duplicate evidence identities rather than choosing one silently", () => {
		const input = cleanInput();
		input.plan.requirements = [input.plan.requirements[0]!, input.plan.requirements[0]!];

		expect(() => evaluateCourseQuality(input)).toThrow("plan.requirements contains duplicate id state-hypothesis");
	});

	it("keeps every finding traceable to evidence locations", () => {
		const input = cleanInput();
		const finding: Omit<CourseQualityIssue, "dimension"> & { dimension: "contradictions" } = {
			dimension: "contradictions",
			code: "CONTRADICTORY_EXPLANATION",
			severity: "major",
			message: "Two pages state different conclusions.",
			evidence: [
				{ kind: "review", reviewId: input.review!.reviewId, page: 1 },
				{ kind: "review", reviewId: input.review!.reviewId, page: 2 },
			],
		};
		input.review!.findings = [finding];

		const result = evaluateCourseQuality(input);

		expect(result.dimensions.contradictions).toMatchObject({ status: "assessed", score: 2 });
		expect(result.dimensions.contradictions.issues[0]?.evidence).toEqual(finding.evidence);
		expect(result.feedback).toContain("CONTRADICTORY_EXPLANATION");
	});

	it("blocks major contradictions even when the aggregate quality remains high", () => {
		const result = resultWithFinding("contradictions", "major", "CONTRADICTORY_CONCLUSIONS");
		expect(result.valid).toBe(false);
		expect(result.blockers).toHaveLength(1);
	});

	it("blocks critical contradictions even when the aggregate quality remains high", () => {
		const result = resultWithFinding("contradictions", "critical", "CONTRADICTORY_CONCLUSIONS");

		expect(result.dimensions.contradictions.score).toBe(1);
		expect(result.quality).toBe(0.875);
		expect(result.valid).toBe(false);
		expect(result.blockers).toEqual(
			expect.arrayContaining([expect.objectContaining({ code: "CONTRADICTORY_CONCLUSIONS", severity: "critical" })]),
		);
	});

	it("anchors a minor finding at score three", () => {
		const result = resultWithFinding("contradictions", "minor", "MINOR_CONTRADICTION_NOTE");

		expect(result.dimensions.contradictions.score).toBe(3);
		expect(result.valid).toBe(true);
	});

	it("blocks major visual defects regardless of the reviewer's diagnostic code spelling", () => {
		const result = resultWithFinding("layout", "major", "histogram-clipping");
		expect(result.valid).toBe(false);
		expect(result.blockers[0]?.code).toBe("histogram-clipping");
	});
});

describe("compareCourseQualityBatch", () => {
	it.each([
		{ wins: 7, expected: false },
		{ wins: 8, expected: true },
	])("requires at least eight wins out of ten: $wins wins", ({ wins, expected }) => {
		const baselineResult = resultWithFinding("contradictions", "minor", "LOWER_BASELINE_SCORE");
		const improvedResult = evaluateCourseQuality(cleanInput());
		const tiedResult = baselineResult;
		const currentResults = [
			...Array.from({ length: wins }, () => completedArm(improvedResult)),
			...Array.from({ length: COURSE_QUALITY_BATCH_SIZE - wins }, () => completedArm(tiedResult)),
		];
		const comparison = compareCourseQualityBatch({
			pinnedBaselineHash: PINNED_BASELINE_HASH,
			baselineOutputs: repeated(completedArm(baselineResult)),
			currentOutputs: currentResults,
		});

		expect(comparison).toMatchObject({
			wins,
			ties: COURSE_QUALITY_BATCH_SIZE - wins,
			denominator: 10,
			meetsExperimentalCriterion: expected,
			statisticalGeneralization: "not-established",
			globalAutoAdoption: "not-authorized",
		});
	});

	it("keeps missing and failed pairs in the fixed denominator", () => {
		const baselineResult = resultWithFinding("contradictions", "major", "LOWER_BASELINE_SCORE");
		const improvedResult = evaluateCourseQuality(cleanInput());
		const failed = { status: "failed" as const, baselineHash: PINNED_BASELINE_HASH, error: "run failed" };
		const comparison = compareCourseQualityBatch({
			pinnedBaselineHash: PINNED_BASELINE_HASH,
			baselineOutputs: repeated(completedArm(baselineResult)),
			currentOutputs: [...repeated(completedArm(improvedResult), 8), failed, undefined],
		});

		expect(comparison).toMatchObject({
			wins: 8,
			unknowns: 2,
			failed: 1,
			missing: 1,
			denominator: 10,
			meetsExperimentalCriterion: true,
		});
	});

	it("does not count ties as wins", () => {
		const sameResult = evaluateCourseQuality(cleanInput());
		const comparison = compareCourseQualityBatch({
			pinnedBaselineHash: PINNED_BASELINE_HASH,
			baselineOutputs: repeated(completedArm(sameResult)),
			currentOutputs: repeated(completedArm(sameResult)),
		});

		expect(comparison).toMatchObject({ wins: 0, ties: 10, unknowns: 0, meetsExperimentalCriterion: false });
	});

	it("does not turn an invalid high current score into a win", () => {
		const baselineResult = resultWithFinding("contradictions", "major", "LOWER_BASELINE_SCORE");
		const invalidHighResult = { ...evaluateCourseQuality(cleanInput()), valid: false, quality: 1 };
		const comparison = compareCourseQualityBatch({
			pinnedBaselineHash: PINNED_BASELINE_HASH,
			baselineOutputs: repeated(completedArm(baselineResult), 1),
			currentOutputs: [completedArm(invalidHighResult)],
		});

		expect(comparison).toMatchObject({ wins: 0, invalidCurrentResults: 1, unknowns: 9, denominator: 10 });
		expect(comparison.trials[0]).toMatchObject({ status: "invalid-current" });
		expect(comparison.meetsExperimentalCriterion).toBe(false);
	});

	it("rejects a claimed high score that disagrees with its dimension findings", () => {
		const baselineResult = resultWithFinding("contradictions", "major", "LOWER_BASELINE_SCORE");
		const forgedHighResult = { ...baselineResult, quality: 1 };
		const comparison = compareCourseQualityBatch({
			pinnedBaselineHash: PINNED_BASELINE_HASH,
			baselineOutputs: repeated(completedArm(baselineResult), 1),
			currentOutputs: [completedArm(forgedHighResult)],
		});

		expect(comparison).toMatchObject({ wins: 0, invalidCurrentResults: 1, unknowns: 9, denominator: 10 });
		expect(comparison.trials[0]).toMatchObject({ status: "invalid-current" });
	});

	it("does not count aggregate gains that regress any dimension", () => {
		const baselineInput = cleanInput();
		baselineInput.review!.findings = [
			{
				dimension: "contradictions",
				code: "CONTRADICTION_NOTE",
				severity: "major",
				message: "Baseline has a notable explanation issue.",
				evidence: [{ kind: "review", reviewId: baselineInput.review!.reviewId, page: 2 }],
			},
		];
		const baselineResult = evaluateCourseQuality(baselineInput);
		const currentResult = resultWithFinding("layout", "minor", "LAYOUT_NOTE");
		expect(currentResult.quality).toBeGreaterThan(baselineResult.quality!);
		const comparison = compareCourseQualityBatch({
			pinnedBaselineHash: PINNED_BASELINE_HASH,
			baselineOutputs: repeated(completedArm(baselineResult), 1),
			currentOutputs: [completedArm(currentResult)],
		});

		expect(comparison).toMatchObject({ wins: 0, dimensionRegressionRuns: 1, unknowns: 9 });
		expect(comparison.trials[0]).toMatchObject({ status: "dimension-regression", regressedDimensions: ["layout"] });
	});

	it("rejects an output arm that is not bound to the pinned baseline hash", () => {
		const result = evaluateCourseQuality(cleanInput());
		const comparison = compareCourseQualityBatch({
			pinnedBaselineHash: PINNED_BASELINE_HASH,
			baselineOutputs: repeated(completedArm(result)),
			currentOutputs: [completedArm(result, "d".repeat(64))],
		});

		expect(comparison).toMatchObject({ wins: 0, baselineHashMismatches: 1, unknowns: 10 });
		expect(comparison.statisticalGeneralization).toBe("not-established");
		expect(comparison.globalAutoAdoption).toBe("not-authorized");
	});
});
