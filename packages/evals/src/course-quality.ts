/**
 * Deterministic, evidence-backed course quality scoring.
 *
 * This module deliberately accepts no reviewer-authored scores. Scores are derived from
 * structured findings and evidence below; a layout judgment is accepted only from a complete
 * rendered-page review bound to the current slide artifact. `reviewerKind`, reviewer IDs, and
 * review IDs are supplied by the trusted review runner; this pure scorer checks their binding
 * fields but does not authenticate a signature or reviewer account.
 */

export const COURSE_QUALITY_DIMENSIONS = [
	"metaLeakage",
	"layout",
	"undefinedContext",
	"requiredCoverage",
	"planCodeSlideConsistency",
	"contradictions",
] as const;

export const COURSE_QUALITY_SCORE_RUBRIC = {
	4: "No findings in a completed assessment.",
	3: "Minor findings only.",
	2: "Major findings, with no critical or blocking finding.",
	1: "At least one critical finding, with no blocking finding.",
	0: "At least one blocking finding or known hard failure.",
} as const;

export type CourseQualityDimension = (typeof COURSE_QUALITY_DIMENSIONS)[number];
export type CourseQualitySeverity = "minor" | "major" | "critical" | "blocker";

export type CourseQualityLocation =
	| { kind: "plan"; itemId: string; section: string }
	| { kind: "code"; runId: string; file: string; line?: number }
	| { kind: "slide"; page: number; excerpt: string }
	| { kind: "review"; reviewId: string; page?: number; excerpt?: string };

export interface CourseQualityIssue {
	dimension: CourseQualityDimension | "evidence";
	code: string;
	severity: CourseQualitySeverity;
	message: string;
	evidence: readonly CourseQualityLocation[];
}

export interface CourseLessonRequirement {
	id: string;
	description: string;
	location: { section: string };
}

export interface PlannedStatement {
	id: string;
	description: string;
	/**
	 * Optional exact text alternatives frozen in the lesson plan, such as a required H0 statement.
	 * Matching an exact phrase is a consistency check, not proof of semantic correctness.
	 */
	acceptedPhrases?: readonly string[];
	location: { section: string };
}

export interface PlannedNumericalExample {
	id: string;
	label: string;
	/** Frozen teaching intent. Exercise answers and internal checks need execution, not a displayed answer. */
	display?: "required" | "exercise" | "internal";
	unit?: string;
	/** Maximum absolute display-rounding difference. Defaults to 1e-9. */
	tolerance?: number;
	location: { section: string };
}

export interface CourseQualityInput {
	authorId: string;
	plan: {
		/** SHA-256 of the frozen lesson plan. */
		sha256: string;
		requirements: readonly CourseLessonRequirement[];
		statements: readonly PlannedStatement[];
		numericalExamples: readonly PlannedNumericalExample[];
		/** Prior knowledge and planned retrieval questions, frozen from the lesson rather than invented by the reviewer. */
		prerequisites?: readonly CourseLessonRequirement[];
		diagnosticActivities?: readonly CourseLessonRequirement[];
	};
	execution: {
		/** Successful outputs from actual code executions, keyed to planned numerical examples. */
		numericalEvidence: readonly {
			claimId: string;
			value: number;
			unit?: string;
			runId: string;
			sourceSha256: string;
			location: { file: string; line?: number };
		}[];
	};
	slides: {
		/** SHA-256 of the exact deck reviewed and text-extracted. */
		artifactSha256: string;
		pages: readonly { page: number; text: string }[];
		/** Extracted meaning-context links. A definition must point to quoted slide text. */
		contexts: readonly {
			term: string;
			/** The reviewer may identify a heading that introduces a definition on this same page. */
			usage: { page: number; excerpt: string; isHeading?: boolean };
			definition?: { page: number; excerpt: string };
			prerequisiteId?: string;
			/** Applies only to this question occurrence; a subsequent substantive use needs its own context mapping. */
			diagnosticActivityId?: string;
		}[];
		/** Extracted numeric claims associated with planned examples. */
		numericalClaims: readonly {
			claimId: string;
			value: number;
			unit?: string;
			page: number;
			quote: string;
			/** Exact visible numeric expression, e.g. 1/1000 or 5%. Never executable code. */
			literalExpression?: string;
		}[];
	};
	/**
	 * Structured findings from an independent reviewer who inspected rendered pages and semantics.
	 * There is intentionally no `score` field: only findings, coverage references, and review scope
	 * can affect the result.
	 */
	review?: {
		reviewerKind: "independent-visual-semantic";
		reviewId: string;
		reviewerId: string;
		authorId: string;
		reviewedPlanSha256: string;
		reviewedArtifactSha256: string;
		reviewedPages: readonly number[];
		assessedDimensions: readonly CourseQualityDimension[];
		/** Semantic coverage evidence. Every required item needs at least one grounded excerpt. */
		coverage: readonly { requirementId: string; page: number; excerpt: string }[];
		findings: readonly (Omit<CourseQualityIssue, "dimension"> & { dimension: CourseQualityDimension })[];
	} | null;
}

export interface CourseQualityDimensionResult {
	status: "assessed" | "unassessed";
	score: 0 | 1 | 2 | 3 | 4 | null;
	/** Evidence for a score or issue. Findings also carry their own exact evidence locations. */
	evidence: readonly CourseQualityLocation[];
	issues: readonly CourseQualityIssue[];
	unassessedReason?: string;
}

export interface CourseQualityExactPhraseCheck {
	statementId: string;
	status: "not-configured" | "matched" | "missing";
	matchedPhrase?: string;
}

/**
 * The `valid` and `quality` fields mirror the shape consumed by the harness evolution evaluator.
 * `valid` is a hard gate: a numeric mean never cancels a blocker or missing dimension evidence.
 */
export interface CourseQualityResult {
	planSha256: string;
	artifactSha256: string;
	reviewId: string | null;
	exactPhraseChecks: readonly CourseQualityExactPhraseCheck[];
	/** Complete evidence and no hard-gated finding; a high mean cannot override a blocker. */
	valid: boolean;
	/** Mean of all six assessed 0..4 dimensions, normalized to 0..1; null if any dimension is unknown. */
	quality: number | null;
	dimensions: Readonly<Record<CourseQualityDimension, CourseQualityDimensionResult>>;
	blockers: readonly CourseQualityIssue[];
	evidenceIssues: readonly CourseQualityIssue[];
	/** Plain-language findings suitable for paired-evaluation output and review. */
	feedback: string;
}

export const COURSE_QUALITY_BATCH_SIZE = 10;
export const COURSE_QUALITY_BATCH_WIN_THRESHOLD = 8;

export type CourseQualityBatchOutput =
	| { status: "completed"; baselineHash: string; result: CourseQualityResult }
	| { status: "failed"; baselineHash: string; error: string };

export interface CompareCourseQualityBatchInput {
	/** Hash of the one baseline configuration pinned for every paired run. */
	pinnedBaselineHash: string;
	/** Baseline-arm outputs in case order. Missing tail entries are retained as unknown trials. */
	baselineOutputs: readonly (CourseQualityBatchOutput | null | undefined)[];
	/** Current-arm outputs in the same case order. Missing tail entries are retained as unknown trials. */
	currentOutputs: readonly (CourseQualityBatchOutput | null | undefined)[];
}

export type CourseQualityBatchTrialStatus =
	| "win"
	| "tie"
	| "loss"
	| "dimension-regression"
	| "invalid-current"
	| "unknown";

export interface CourseQualityBatchTrialResult {
	index: number;
	status: CourseQualityBatchTrialStatus;
	reason: string;
	regressedDimensions: readonly CourseQualityDimension[];
}

export interface CourseQualityBatchComparison {
	pinnedBaselineHash: string;
	expectedRuns: 10;
	/** Fixed at 10 even when runs are missing or fail. */
	denominator: 10;
	wins: number;
	ties: number;
	losses: number;
	unknowns: number;
	missing: number;
	failed: number;
	baselineHashMismatches: number;
	planMismatches: number;
	invalidBaselineResults: number;
	invalidCurrentResults: number;
	dimensionRegressionRuns: number;
	meetsExperimentalCriterion: boolean;
	/** This bounded comparison does not establish statistical generalization. */
	statisticalGeneralization: "not-established";
	/** Passing the experiment never authorizes global guidance adoption. */
	globalAutoAdoption: "not-authorized";
	trials: readonly CourseQualityBatchTrialResult[];
	feedback: string;
}

const DEFAULT_NUMERIC_TOLERANCE = 1e-9;
const SHA256_PATTERN = /^[a-f\d]{64}$/iu;
const NUMERIC_PATTERN =
	/(?<![\p{L}\p{N}_])[-+]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?(?![\p{L}\p{N}_])/giu;
const NUMERIC_ATOM = "(?:(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d*)?|\\.\\d+)(?:e[-+]?\\d+)?";

/** Score one frozen lesson artifact. Invalid source shapes throw; missing review evidence stays unknown. */
export function evaluateCourseQuality(input: CourseQualityInput): CourseQualityResult {
	assertInputShape(input);

	const pageByNumber = new Map(input.slides.pages.map((page) => [page.page, page.text]));
	const evidenceIssues: CourseQualityIssue[] = [];
	const reviewIsBound = validateReviewBinding(input, pageByNumber, evidenceIssues);
	const issuesByDimension = new Map<CourseQualityDimension, CourseQualityIssue[]>(
		COURSE_QUALITY_DIMENSIONS.map((dimension) => [dimension, []]),
	);
	const evidenceByDimension = new Map<CourseQualityDimension, CourseQualityLocation[]>(
		COURSE_QUALITY_DIMENSIONS.map((dimension) => [dimension, []]),
	);

	if (reviewIsBound && input.review) {
		for (const page of input.review.reviewedPages) {
			for (const dimension of COURSE_QUALITY_DIMENSIONS) {
				evidenceByDimension.get(dimension)!.push({ kind: "review", reviewId: input.review.reviewId, page });
			}
		}

		for (const finding of input.review.findings) {
			if (!isReviewDimensionAssessed(input.review, finding.dimension)) continue;
			const severity = finding.dimension === "metaLeakage" ? "blocker" : finding.severity;
			issuesByDimension.get(finding.dimension)!.push({ ...finding, severity });
		}
	}

	const reviewAssesses = (dimension: CourseQualityDimension): boolean =>
		reviewIsBound &&
		input.review !== null &&
		input.review !== undefined &&
		isReviewDimensionAssessed(input.review, dimension);

	if (reviewAssesses("requiredCoverage")) {
		assessRequiredCoverage(
			input,
			pageByNumber,
			issuesByDimension.get("requiredCoverage")!,
			evidenceByDimension.get("requiredCoverage")!,
		);
	}
	// Record objective failures even when the visual/semantic review is absent. The dimensions
	// remain unassessed until that review exists, so these checks cannot create a passing score.
	assessContexts(
		input,
		pageByNumber,
		issuesByDimension.get("undefinedContext")!,
		evidenceByDimension.get("undefinedContext")!,
	);
	const exactPhraseChecks = assessPlanStatements(
		input,
		issuesByDimension.get("planCodeSlideConsistency")!,
		evidenceByDimension.get("planCodeSlideConsistency")!,
	);
	assessNumericalExamples(
		input,
		pageByNumber,
		issuesByDimension.get("planCodeSlideConsistency")!,
		evidenceByDimension.get("planCodeSlideConsistency")!,
	);

	const dimensions = Object.fromEntries(
		COURSE_QUALITY_DIMENSIONS.map((dimension) => {
			const issues = issuesByDimension.get(dimension)!;
			const assessed = reviewAssesses(dimension);
			const result: CourseQualityDimensionResult = {
				status: assessed ? "assessed" : "unassessed",
				score: assessed ? scoreDimension(issues) : null,
				evidence: uniqueLocations(evidenceByDimension.get(dimension)!),
				issues: [...issues],
				...(!assessed ? { unassessedReason: unassessedReason(input, dimension, reviewIsBound) } : {}),
			};
			return [dimension, result];
		}),
	) as Record<CourseQualityDimension, CourseQualityDimensionResult>;

	const complete = COURSE_QUALITY_DIMENSIONS.every((dimension) => dimensions[dimension].status === "assessed");
	const blockers = [
		...evidenceIssues,
		...COURSE_QUALITY_DIMENSIONS.flatMap((dimension) => dimensions[dimension].issues.filter(isBlockingIssue)),
	];
	const quality = complete
		? roundScore(
				COURSE_QUALITY_DIMENSIONS.reduce((sum, dimension) => sum + (dimensions[dimension].score ?? 0), 0) /
					(COURSE_QUALITY_DIMENSIONS.length * 4),
			)
		: null;
	const valid = complete && blockers.length === 0;

	return {
		planSha256: input.plan.sha256,
		artifactSha256: input.slides.artifactSha256,
		reviewId: reviewIsBound && input.review ? input.review.reviewId : null,
		exactPhraseChecks,
		valid,
		quality,
		dimensions,
		blockers,
		evidenceIssues,
		feedback: buildFeedback(dimensions, evidenceIssues, complete, valid),
	};
}

/**
 * Compare exactly ten paired outputs against one pinned baseline identity.
 * Missing, failed, mismatched, or otherwise unknown pairs remain in the ten-run denominator.
 * A win requires valid scored results, the same frozen plan, a strictly higher current quality,
 * and no lower-scoring current dimension. Eight wins meet only an experimental criterion; this
 * result is not a statistical-generalization claim and never authorizes global auto-adoption.
 */
export function compareCourseQualityBatch(input: CompareCourseQualityBatchInput): CourseQualityBatchComparison {
	assertSha256(input.pinnedBaselineHash, "pinnedBaselineHash");
	if (!Array.isArray(input.baselineOutputs)) throw new TypeError("baselineOutputs must be an array");
	if (!Array.isArray(input.currentOutputs)) throw new TypeError("currentOutputs must be an array");
	if (input.baselineOutputs.length > COURSE_QUALITY_BATCH_SIZE) {
		throw new RangeError(`baselineOutputs cannot exceed ${COURSE_QUALITY_BATCH_SIZE} runs`);
	}
	if (input.currentOutputs.length > COURSE_QUALITY_BATCH_SIZE) {
		throw new RangeError(`currentOutputs cannot exceed ${COURSE_QUALITY_BATCH_SIZE} runs`);
	}

	const counts = {
		wins: 0,
		ties: 0,
		losses: 0,
		unknowns: 0,
		missing: 0,
		failed: 0,
		baselineHashMismatches: 0,
		planMismatches: 0,
		invalidBaselineResults: 0,
		invalidCurrentResults: 0,
		dimensionRegressionRuns: 0,
	};
	const trials: CourseQualityBatchTrialResult[] = [];
	for (let index = 0; index < COURSE_QUALITY_BATCH_SIZE; index++) {
		const baseline = input.baselineOutputs[index];
		const current = input.currentOutputs[index];
		const result = compareCourseQualityTrial(index + 1, input.pinnedBaselineHash, baseline, current, counts);
		trials.push(result);
	}
	const meetsExperimentalCriterion = counts.wins >= COURSE_QUALITY_BATCH_WIN_THRESHOLD;
	const criterion = `${counts.wins}/${COURSE_QUALITY_BATCH_SIZE} valid non-regressing wins`;
	return {
		pinnedBaselineHash: input.pinnedBaselineHash,
		expectedRuns: COURSE_QUALITY_BATCH_SIZE,
		denominator: COURSE_QUALITY_BATCH_SIZE,
		...counts,
		meetsExperimentalCriterion,
		statisticalGeneralization: "not-established",
		globalAutoAdoption: "not-authorized",
		trials,
		feedback: meetsExperimentalCriterion
			? `${criterion} meets the experimental criterion only. Statistical generalization is not established, and global auto-adoption is not authorized.`
			: `${criterion} does not meet the ${COURSE_QUALITY_BATCH_WIN_THRESHOLD}/${COURSE_QUALITY_BATCH_SIZE} experimental criterion. Missing or failed trials remain in the denominator.`,
	};
}

function compareCourseQualityTrial(
	index: number,
	pinnedBaselineHash: string,
	baseline: CourseQualityBatchOutput | null | undefined,
	current: CourseQualityBatchOutput | null | undefined,
	counts: Omit<
		CourseQualityBatchComparison,
		| "pinnedBaselineHash"
		| "expectedRuns"
		| "denominator"
		| "meetsExperimentalCriterion"
		| "statisticalGeneralization"
		| "globalAutoAdoption"
		| "trials"
		| "feedback"
	>,
): CourseQualityBatchTrialResult {
	const unknown = (reason: string): CourseQualityBatchTrialResult => {
		counts.unknowns++;
		return { index, status: "unknown", reason, regressedDimensions: [] };
	};
	const missingOutput = !baseline || !current;
	const failedOutput = baseline?.status === "failed" || current?.status === "failed";
	if (missingOutput) counts.missing++;
	if (failedOutput) counts.failed++;
	if (missingOutput || failedOutput) {
		return unknown(
			"Baseline or current output is missing or failed; this trial remains unknown in the ten-run denominator.",
		);
	}
	if (baseline.baselineHash !== pinnedBaselineHash || current.baselineHash !== pinnedBaselineHash) {
		counts.baselineHashMismatches++;
		return unknown("An arm used a baseline hash other than the pinned baseline.");
	}
	if (!isComparableCourseQualityResult(baseline.result, false)) {
		counts.invalidBaselineResults++;
		return unknown("Baseline quality evidence is incomplete, invalid, or inconsistent with its dimension scores.");
	}
	if (!isComparableCourseQualityResult(current.result)) {
		counts.invalidCurrentResults++;
		return {
			index,
			status: "invalid-current",
			reason: "Current quality evidence is invalid or inconsistent; its score cannot count as a win.",
			regressedDimensions: [],
		};
	}
	if (baseline.result.planSha256 !== current.result.planSha256) {
		counts.planMismatches++;
		return unknown("Baseline and current outputs do not share the same frozen lesson plan.");
	}

	const regressedDimensions = COURSE_QUALITY_DIMENSIONS.filter(
		(dimension) => current.result.dimensions[dimension].score! < baseline.result.dimensions[dimension].score!,
	);
	if (regressedDimensions.length > 0) {
		counts.dimensionRegressionRuns++;
		return {
			index,
			status: "dimension-regression",
			reason: `Current quality regressed in ${regressedDimensions.join(", ")}; aggregate quality cannot offset a dimension regression.`,
			regressedDimensions,
		};
	}
	if (current.result.quality! > baseline.result.quality!) {
		counts.wins++;
		return {
			index,
			status: "win",
			reason: "Current result is valid, strictly higher, and has no dimension regression.",
			regressedDimensions: [],
		};
	}
	if (current.result.quality === baseline.result.quality) {
		counts.ties++;
		return {
			index,
			status: "tie",
			reason: "Current and baseline qualities are equal; ties are not wins.",
			regressedDimensions: [],
		};
	}
	counts.losses++;
	return {
		index,
		status: "loss",
		reason: "Current quality is lower than the pinned baseline.",
		regressedDimensions: [],
	};
}

function isComparableCourseQualityResult(result: CourseQualityResult, requireAcceptable = true): boolean {
	if (
		(requireAcceptable && result.valid !== true) ||
		result.quality === null ||
		!Number.isFinite(result.quality) ||
		result.quality < 0 ||
		result.quality > 1 ||
		!SHA256_PATTERN.test(result.planSha256) ||
		!SHA256_PATTERN.test(result.artifactSha256) ||
		typeof result.reviewId !== "string" ||
		result.reviewId.trim().length === 0 ||
		!Array.isArray(result.blockers) ||
		(requireAcceptable && result.blockers.length > 0) ||
		!Array.isArray(result.evidenceIssues) ||
		result.evidenceIssues.length > 0
	) {
		return false;
	}
	let total = 0;
	for (const dimension of COURSE_QUALITY_DIMENSIONS) {
		const finding = result.dimensions?.[dimension];
		if (
			!finding ||
			finding.status !== "assessed" ||
			finding.score === null ||
			!Number.isInteger(finding.score) ||
			finding.score < 0 ||
			finding.score > 4 ||
			!Array.isArray(finding.issues) ||
			!Array.isArray(finding.evidence) ||
			finding.evidence.length === 0 ||
			finding.issues.some(
				(issue) => !isCourseQualitySeverity(issue.severity) || (requireAcceptable && isBlockingIssue(issue)),
			) ||
			finding.score !== scoreDimension(finding.issues)
		) {
			return false;
		}
		total += finding.score;
	}
	return Math.abs(result.quality - roundScore(total / (COURSE_QUALITY_DIMENSIONS.length * 4))) < 1e-9;
}

function assertInputShape(input: CourseQualityInput): void {
	if (!input || typeof input !== "object") throw new TypeError("course quality input must be an object");
	nonempty(input.authorId, "authorId");
	nonempty(input.plan?.sha256, "plan.sha256");
	assertSha256(input.plan.sha256, "plan.sha256");
	assertSha256(input.slides?.artifactSha256, "slides.artifactSha256");
	if (!Array.isArray(input.plan.requirements)) throw new TypeError("plan.requirements must be an array");
	if (input.plan.requirements.length === 0)
		throw new TypeError("plan.requirements must contain at least one frozen lesson requirement");
	if (!Array.isArray(input.plan.statements)) throw new TypeError("plan.statements must be an array");
	if (!Array.isArray(input.plan.numericalExamples)) throw new TypeError("plan.numericalExamples must be an array");
	if (!Array.isArray(input.execution?.numericalEvidence))
		throw new TypeError("execution.numericalEvidence must be an array");
	if (!Array.isArray(input.slides?.pages) || input.slides.pages.length === 0) {
		throw new TypeError("slides.pages must contain at least one extracted page");
	}
	if (!Array.isArray(input.slides.contexts)) throw new TypeError("slides.contexts must be an array");
	if (!Array.isArray(input.slides.numericalClaims)) throw new TypeError("slides.numericalClaims must be an array");
	assertUniqueIds(
		input.plan.requirements.map(({ id }) => id),
		"plan.requirements",
	);
	assertUniqueIds(
		input.plan.statements.map(({ id }) => id),
		"plan.statements",
	);
	assertUniqueIds(
		input.plan.numericalExamples.map(({ id }) => id),
		"plan.numericalExamples",
	);
	assertUniqueIds(
		input.execution.numericalEvidence.map(({ claimId }) => claimId),
		"execution.numericalEvidence claimId",
	);
	assertUniqueIds(
		input.slides.pages.map(({ page }) => String(page)),
		"slides.pages page",
	);
	for (const field of ["prerequisites", "diagnosticActivities"] as const) {
		const items = input.plan[field];
		if (items === undefined) continue;
		if (!Array.isArray(items)) throw new TypeError(`plan.${field} must be an array`);
		assertUniqueIds(
			items.map(({ id }) => id),
			`plan.${field}`,
		);
		for (const item of items) {
			nonempty(item.description, `plan.${field} ${item.id} description`);
			nonempty(item.location?.section, `plan.${field} ${item.id} section`);
		}
	}
	for (const page of input.slides.pages) {
		if (!Number.isInteger(page.page) || page.page < 1)
			throw new TypeError("slide page numbers must be positive integers");
		if (typeof page.text !== "string") throw new TypeError(`slide page ${page.page} text must be a string`);
	}
	for (const requirement of input.plan.requirements) {
		nonempty(requirement.id, "plan requirement id");
		nonempty(requirement.description, `plan requirement ${requirement.id} description`);
		nonempty(requirement.location?.section, `plan requirement ${requirement.id} section`);
	}
	for (const statement of input.plan.statements) {
		nonempty(statement.id, "plan statement id");
		nonempty(statement.description, `plan statement ${statement.id} description`);
		nonempty(statement.location?.section, `plan statement ${statement.id} section`);
		if (statement.acceptedPhrases !== undefined && !Array.isArray(statement.acceptedPhrases)) {
			throw new TypeError(`plan statement ${statement.id} acceptedPhrases must be an array when provided`);
		}
		for (const phrase of statement.acceptedPhrases ?? [])
			nonempty(phrase, `plan statement ${statement.id} accepted phrase`);
	}
	for (const example of input.plan.numericalExamples) {
		nonempty(example.id, "planned numerical example id");
		nonempty(example.label, `planned numerical example ${example.id} label`);
		nonempty(example.location?.section, `planned numerical example ${example.id} section`);
		if (example.tolerance !== undefined && (!Number.isFinite(example.tolerance) || example.tolerance < 0)) {
			throw new TypeError(`planned numerical example ${example.id} tolerance must be a finite non-negative number`);
		}
		if (example.display !== undefined && !["required", "exercise", "internal"].includes(example.display)) {
			throw new TypeError(`planned numerical example ${example.id} display must be required, exercise, or internal`);
		}
	}
	for (const evidence of input.execution.numericalEvidence) {
		nonempty(evidence.claimId, "executed numeric claimId");
		nonempty(evidence.runId, `executed numeric claim ${evidence.claimId} runId`);
		assertSha256(evidence.sourceSha256, `executed numeric claim ${evidence.claimId} sourceSha256`);
		if (!Number.isFinite(evidence.value))
			throw new TypeError(`executed numeric claim ${evidence.claimId} value must be finite`);
		nonempty(evidence.location?.file, `executed numeric claim ${evidence.claimId} file`);
		if (
			evidence.location.line !== undefined &&
			(!Number.isInteger(evidence.location.line) || evidence.location.line < 1)
		) {
			throw new TypeError(`executed numeric claim ${evidence.claimId} line must be a positive integer`);
		}
	}
	for (const mapping of input.slides.contexts) {
		nonempty(mapping.term, "context term");
		for (const [reference, inventory] of [
			[mapping.prerequisiteId, input.plan.prerequisites],
			[mapping.diagnosticActivityId, input.plan.diagnosticActivities],
		] as const) {
			if (reference !== undefined && !inventory?.some(({ id }) => id === reference)) {
				throw new TypeError(`context ${mapping.term} references unknown frozen lesson context ${reference}`);
			}
		}
		assertSlideReference(mapping.usage, pageByNumberForValidation(input), `context usage for ${mapping.term}`);
		if (mapping.usage.isHeading !== undefined && typeof mapping.usage.isHeading !== "boolean") {
			throw new TypeError(`context usage for ${mapping.term} isHeading must be a boolean`);
		}
		if (mapping.definition)
			assertSlideReference(
				mapping.definition,
				pageByNumberForValidation(input),
				`context definition for ${mapping.term}`,
			);
	}
	for (const claim of input.slides.numericalClaims) {
		nonempty(claim.claimId, "slide numeric claimId");
		if (!input.plan.numericalExamples.some((example) => example.id === claim.claimId)) {
			throw new TypeError(`slide numeric claim ${claim.claimId} has no planned numerical example`);
		}
		if (!Number.isFinite(claim.value))
			throw new TypeError(`slide numeric claim ${claim.claimId} value must be finite`);
		nonempty(claim.quote, `slide numeric claim ${claim.claimId} quote`);
		if (claim.literalExpression !== undefined) {
			nonempty(claim.literalExpression, `slide numeric claim ${claim.claimId} literalExpression`);
			parseCourseNumericalExpression(claim.literalExpression);
		}
		if (!Number.isInteger(claim.page) || claim.page < 1)
			throw new TypeError(`slide numeric claim ${claim.claimId} page must be a positive integer`);
		if (!input.slides.pages.some((page) => page.page === claim.page)) {
			throw new TypeError(`slide numeric claim ${claim.claimId} cites an unknown page ${claim.page}`);
		}
	}
	if (input.review !== undefined && input.review !== null) {
		nonempty(input.review.reviewId, "review.reviewId");
		nonempty(input.review.reviewerId, "review.reviewerId");
		nonempty(input.review.authorId, "review.authorId");
		if (!Array.isArray(input.review.reviewedPages)) throw new TypeError("review.reviewedPages must be an array");
		if (!Array.isArray(input.review.assessedDimensions))
			throw new TypeError("review.assessedDimensions must be an array");
		if (!Array.isArray(input.review.coverage)) throw new TypeError("review.coverage must be an array");
		if (!Array.isArray(input.review.findings)) throw new TypeError("review.findings must be an array");
		for (const dimension of input.review.assessedDimensions) {
			if (!COURSE_QUALITY_DIMENSIONS.includes(dimension)) {
				throw new TypeError(`review.assessedDimensions contains unknown dimension ${String(dimension)}`);
			}
		}
		for (const coverage of input.review.coverage) {
			nonempty(coverage.requirementId, "review coverage requirementId");
			nonempty(coverage.excerpt, `review coverage ${coverage.requirementId} excerpt`);
			if (!Number.isInteger(coverage.page) || coverage.page < 1) {
				throw new TypeError(`review coverage ${coverage.requirementId} page must be a positive integer`);
			}
		}
		for (const finding of input.review.findings) {
			nonempty(finding.code, "review finding code");
			nonempty(finding.message, `review finding ${finding.code} message`);
			if (!Array.isArray(finding.evidence))
				throw new TypeError(`review finding ${finding.code} evidence must be an array`);
			if (finding.evidence.length === 0)
				throw new TypeError(`review finding ${finding.code} must cite at least one evidence location`);
			if (!COURSE_QUALITY_DIMENSIONS.includes(finding.dimension)) {
				throw new TypeError(`review finding ${finding.code} has unknown dimension ${String(finding.dimension)}`);
			}
			if (!isCourseQualitySeverity(finding.severity)) {
				throw new TypeError(`review finding ${finding.code} has unknown severity ${String(finding.severity)}`);
			}
			for (const location of finding.evidence) assertReviewFindingLocation(input, location, finding.code);
		}
	}
}

function assertReviewFindingLocation(
	input: CourseQualityInput,
	location: CourseQualityLocation,
	findingCode: string,
): void {
	const label = `review finding ${findingCode} evidence`;
	switch (location.kind) {
		case "plan": {
			const planItemExists = [
				...input.plan.requirements,
				...input.plan.statements,
				...input.plan.numericalExamples,
				...(input.plan.prerequisites ?? []),
				...(input.plan.diagnosticActivities ?? []),
			].some((item) => item.id === location.itemId && item.location.section === location.section);
			if (!planItemExists) throw new TypeError(`${label} references unknown plan item ${location.itemId}`);
			return;
		}
		case "code": {
			const execution = input.execution.numericalEvidence.find(({ runId }) => runId === location.runId);
			if (!execution || execution.location.file !== location.file || execution.location.line !== location.line) {
				throw new TypeError(`${label} references unknown executed code location ${location.file}`);
			}
			return;
		}
		case "slide": {
			assertSlideReference(location, pageByNumberForValidation(input), label);
			if (
				!containsExcerpt(
					input.slides.pages.find(({ page }) => page === location.page)?.text ?? "",
					location.excerpt,
				)
			) {
				throw new TypeError(`${label} excerpt is not present in slide page ${location.page}`);
			}
			return;
		}
		case "review": {
			if (location.reviewId !== input.review?.reviewId)
				throw new TypeError(`${label} references a different review`);
			if (location.page !== undefined && !input.slides.pages.some(({ page }) => page === location.page)) {
				throw new TypeError(`${label} references unknown slide page ${location.page}`);
			}
			if (location.excerpt !== undefined) nonempty(location.excerpt, `${label} excerpt`);
			return;
		}
	}
}

function isCourseQualitySeverity(value: string): value is CourseQualitySeverity {
	return value === "minor" || value === "major" || value === "critical" || value === "blocker";
}

function pageByNumberForValidation(input: CourseQualityInput): Map<number, string> {
	return new Map(input.slides.pages.map((page) => [page.page, page.text]));
}

function assertSlideReference(
	reference: { page: number; excerpt: string },
	pages: Map<number, string>,
	label: string,
): void {
	if (!Number.isInteger(reference.page) || reference.page < 1)
		throw new TypeError(`${label} page must be a positive integer`);
	nonempty(reference.excerpt, `${label} excerpt`);
	if (!pages.has(reference.page)) throw new TypeError(`${label} references unknown slide page ${reference.page}`);
}

function validateReviewBinding(
	input: CourseQualityInput,
	pageByNumber: Map<number, string>,
	evidenceIssues: CourseQualityIssue[],
): boolean {
	const review = input.review;
	if (!review) return false;
	const reviewLocation: CourseQualityLocation = { kind: "review", reviewId: review.reviewId };
	const actualPages = [...pageByNumber.keys()].sort((left, right) => left - right);
	const reviewedPages = [...review.reviewedPages].sort((left, right) => left - right);
	let reason: string | undefined;
	if (review.reviewerKind !== "independent-visual-semantic") {
		reason = "review is not identified as an independent visual and semantic review";
	} else if (review.authorId !== input.authorId || review.reviewerId === review.authorId) {
		reason = "reviewer identity is missing, differs from the author binding, or matches the author";
	} else if (review.reviewedPlanSha256 !== input.plan.sha256) {
		reason = "review is bound to a different frozen lesson plan hash";
	} else if (review.reviewedArtifactSha256 !== input.slides.artifactSha256) {
		reason = "review is bound to a different slide artifact hash";
	} else if (!sameNumbers(actualPages, reviewedPages)) {
		reason = "review does not cover every extracted page of the current slide artifact";
	}
	if (!reason) return true;
	evidenceIssues.push({
		dimension: "evidence",
		code: "INDEPENDENT_REVIEW_UNBOUND",
		severity: "blocker",
		message: reason,
		evidence: [reviewLocation],
	});
	return false;
}

function assessRequiredCoverage(
	input: CourseQualityInput,
	pageByNumber: Map<number, string>,
	issues: CourseQualityIssue[],
	evidence: CourseQualityLocation[],
): void {
	const coverage = input.review!.coverage;
	const coverageByRequirement = new Map<string, (typeof coverage)[number][]>();
	for (const reference of coverage) {
		if (!input.plan.requirements.some(({ id }) => id === reference.requirementId)) {
			issues.push({
				dimension: "requiredCoverage",
				code: "REVIEW_COVERAGE_UNKNOWN_REQUIREMENT",
				severity: "blocker",
				message: `Independent review cited unknown requirement ${reference.requirementId}.`,
				evidence: [
					{ kind: "review", reviewId: input.review!.reviewId, page: reference.page, excerpt: reference.excerpt },
				],
			});
			continue;
		}
		if (!containsExcerpt(pageByNumber.get(reference.page) ?? "", reference.excerpt)) {
			issues.push({
				dimension: "requiredCoverage",
				code: "REVIEW_COVERAGE_UNGROUNDED",
				severity: "blocker",
				message: `Coverage evidence for requirement ${reference.requirementId} is not present in the cited slide text.`,
				evidence: [
					{ kind: "review", reviewId: input.review!.reviewId, page: reference.page, excerpt: reference.excerpt },
				],
			});
			continue;
		}
		const refs = coverageByRequirement.get(reference.requirementId) ?? [];
		refs.push(reference);
		coverageByRequirement.set(reference.requirementId, refs);
		evidence.push({ kind: "slide", page: reference.page, excerpt: reference.excerpt });
	}
	for (const requirement of input.plan.requirements) {
		if ((coverageByRequirement.get(requirement.id)?.length ?? 0) > 0) continue;
		issues.push({
			dimension: "requiredCoverage",
			code: "REQUIRED_ITEM_MISSING",
			severity: "blocker",
			message: `Required lesson item is not evidenced in the reviewed slides: ${requirement.description}.`,
			evidence: [{ kind: "plan", itemId: requirement.id, section: requirement.location.section }],
		});
	}
}

function assessContexts(
	input: CourseQualityInput,
	pageByNumber: Map<number, string>,
	issues: CourseQualityIssue[],
	evidence: CourseQualityLocation[],
): void {
	for (const mapping of input.slides.contexts) {
		const usageIsGrounded = containsExcerpt(pageByNumber.get(mapping.usage.page) ?? "", mapping.usage.excerpt);
		const prerequisite = input.plan.prerequisites?.find(({ id }) => id === mapping.prerequisiteId);
		const diagnostic = input.plan.diagnosticActivities?.find(({ id }) => id === mapping.diagnosticActivityId);
		const definitionIsGrounded =
			mapping.definition !== undefined &&
			containsExcerpt(pageByNumber.get(mapping.definition.page) ?? "", mapping.definition.excerpt) &&
			// A page is a semantic unit, not the PDF extractor's character order.
			// The independent review can still flag a buried or confusing same-page explanation.
			(diagnostic !== undefined || mapping.definition.page <= mapping.usage.page);
		evidence.push({ kind: "slide", page: mapping.usage.page, excerpt: mapping.usage.excerpt });
		if (mapping.definition)
			evidence.push({ kind: "slide", page: mapping.definition.page, excerpt: mapping.definition.excerpt });
		for (const item of [prerequisite, diagnostic]) {
			if (item) evidence.push({ kind: "plan", itemId: item.id, section: item.location.section });
		}
		if (usageIsGrounded && (prerequisite !== undefined || definitionIsGrounded)) continue;
		issues.push({
			dimension: "undefinedContext",
			code: "UNDEFINED_CONTEXT",
			severity: "blocker",
			message: !usageIsGrounded
				? `Usage evidence for “${mapping.term}” is not grounded in extracted slide text.`
				: `The specialized term “${mapping.term}” has no grounded definition before or at its use.`,
			evidence: [
				{ kind: "slide", page: mapping.usage.page, excerpt: mapping.usage.excerpt },
				...(mapping.definition
					? [{ kind: "slide" as const, page: mapping.definition.page, excerpt: mapping.definition.excerpt }]
					: []),
			],
		});
	}
}

function assessPlanStatements(
	input: CourseQualityInput,
	issues: CourseQualityIssue[],
	evidence: CourseQualityLocation[],
): CourseQualityExactPhraseCheck[] {
	const allSlideText = input.slides.pages.map(({ text }) => text).join("\n");
	const checks: CourseQualityExactPhraseCheck[] = [];
	for (const statement of input.plan.statements) {
		const phrases = statement.acceptedPhrases ?? [];
		if (phrases.length === 0) {
			checks.push({ statementId: statement.id, status: "not-configured" });
			evidence.push({ kind: "plan", itemId: statement.id, section: statement.location.section });
			continue;
		}
		const matchedPhrase = phrases.find((phrase) => containsPhrase(allSlideText, phrase));
		if (matchedPhrase) {
			checks.push({ statementId: statement.id, status: "matched", matchedPhrase });
			evidence.push({ kind: "plan", itemId: statement.id, section: statement.location.section });
			evidence.push(
				...input.slides.pages
					.filter(({ text }) => containsPhrase(text, matchedPhrase))
					.map(({ page }) => ({ kind: "slide" as const, page, excerpt: matchedPhrase })),
			);
			continue;
		}
		checks.push({ statementId: statement.id, status: "missing" });
		issues.push({
			dimension: "planCodeSlideConsistency",
			code: "PLAN_ANCHOR_MISMATCH",
			severity: "blocker",
			message: `The planned statement is absent or changed in the slides: ${statement.description}.`,
			evidence: [{ kind: "plan", itemId: statement.id, section: statement.location.section }],
		});
	}
	return checks;
}

function assessNumericalExamples(
	input: CourseQualityInput,
	pageByNumber: Map<number, string>,
	issues: CourseQualityIssue[],
	evidence: CourseQualityLocation[],
): void {
	const executionById = new Map(input.execution.numericalEvidence.map((item) => [item.claimId, item]));
	const claimsById = new Map<string, (typeof input.slides.numericalClaims)[number][]>();
	for (const claim of input.slides.numericalClaims) {
		const claims = claimsById.get(claim.claimId) ?? [];
		claims.push(claim);
		claimsById.set(claim.claimId, claims);
	}

	for (const planned of input.plan.numericalExamples) {
		const planLocation: CourseQualityLocation = {
			kind: "plan",
			itemId: planned.id,
			section: planned.location.section,
		};
		const executed = executionById.get(planned.id);
		if (!executed) {
			issues.push({
				dimension: "planCodeSlideConsistency",
				code: "NUMERIC_CODE_EVIDENCE_MISSING",
				severity: "blocker",
				message: `Required numerical example “${planned.label}” has no successful executed-code evidence.`,
				evidence: [planLocation],
			});
			continue;
		}
		const codeLocation: CourseQualityLocation = {
			kind: "code",
			runId: executed.runId,
			file: executed.location.file,
			...(executed.location.line === undefined ? {} : { line: executed.location.line }),
		};
		evidence.push(planLocation, codeLocation);
		const expectedUnit = normalizeUnit(planned.unit);
		if (expectedUnit !== normalizeUnit(executed.unit)) {
			issues.push({
				dimension: "planCodeSlideConsistency",
				code: "NUMERIC_CODE_UNIT_MISMATCH",
				severity: "blocker",
				message: `Executed code unit for “${planned.label}” does not match the frozen lesson plan.`,
				evidence: [planLocation, codeLocation],
			});
		}
		const claims = claimsById.get(planned.id) ?? [];
		if (claims.length === 0) {
			if (planned.display === "exercise" || planned.display === "internal") continue;
			issues.push({
				dimension: "planCodeSlideConsistency",
				code: "NUMERIC_SLIDE_EVIDENCE_MISSING",
				severity: "blocker",
				message: `Required numerical example “${planned.label}” is not evidenced in the extracted slides.`,
				evidence: [planLocation],
			});
			continue;
		}
		for (const claim of claims) {
			const slideLocation: CourseQualityLocation = { kind: "slide", page: claim.page, excerpt: claim.quote };
			evidence.push(slideLocation);
			const quoteIsGrounded = containsExcerpt(pageByNumber.get(claim.page) ?? "", claim.quote);
			const quoteHasClaimedValue = courseNumericQuoteGroundsValue(claim.quote, claim.value, claim.literalExpression);
			if (!quoteIsGrounded || !quoteHasClaimedValue) {
				issues.push({
					dimension: "planCodeSlideConsistency",
					code: "NUMERIC_SLIDE_EVIDENCE_UNGROUNDED",
					severity: "blocker",
					message: `Numeric claim evidence for “${planned.label}” does not match its cited slide text.`,
					evidence: [slideLocation],
				});
				continue;
			}
			if (
				!withinTolerance(claim.value, executed.value, planned.tolerance ?? DEFAULT_NUMERIC_TOLERANCE) ||
				normalizeUnit(claim.unit) !== normalizeUnit(executed.unit)
			) {
				issues.push({
					dimension: "planCodeSlideConsistency",
					code: "NUMERIC_MISMATCH",
					severity: "blocker",
					message: `Slide value for “${planned.label}” does not match the executed code result.`,
					evidence: [planLocation, codeLocation, slideLocation],
				});
			}
		}
	}
}

function isReviewDimensionAssessed(
	review: NonNullable<CourseQualityInput["review"]>,
	dimension: CourseQualityDimension,
): boolean {
	return (
		review.assessedDimensions.includes(dimension) ||
		review.findings.some((finding) => finding.dimension === dimension)
	);
}

function scoreDimension(issues: readonly CourseQualityIssue[]): 0 | 1 | 2 | 3 | 4 {
	if (issues.some((issue) => issue.severity === "blocker")) return 0;
	if (issues.some((issue) => issue.severity === "critical")) return 1;
	if (issues.some((issue) => issue.severity === "major")) return 2;
	if (issues.some((issue) => issue.severity === "minor")) return 3;
	return 4;
}

function isBlockingIssue(issue: CourseQualityIssue): boolean {
	if (issue.severity === "blocker" || issue.severity === "critical") return true;
	if (
		issue.severity === "major" &&
		["contradictions", "undefinedContext", "requiredCoverage", "planCodeSlideConsistency", "layout"].includes(
			issue.dimension,
		)
	)
		return true;
	return false;
}

function unassessedReason(
	input: CourseQualityInput,
	dimension: CourseQualityDimension,
	reviewIsBound: boolean,
): string {
	if (!input.review) return "No independent rendered-page review was supplied.";
	if (!reviewIsBound) return "The independent review is not bound to this author and exact slide artifact.";
	if (!isReviewDimensionAssessed(input.review, dimension)) {
		return dimension === "layout"
			? "The independent reviewer did not assess rendered layout; text length cannot establish visual quality."
			: "The independent reviewer did not assess this visual or semantic dimension.";
	}
	return "Required evidence for this dimension is incomplete.";
}

function buildFeedback(
	dimensions: Readonly<Record<CourseQualityDimension, CourseQualityDimensionResult>>,
	evidenceIssues: readonly CourseQualityIssue[],
	complete: boolean,
	valid: boolean,
): string {
	const lines: string[] = [];
	if (!complete) {
		for (const dimension of COURSE_QUALITY_DIMENSIONS) {
			const result = dimensions[dimension];
			if (result.status === "unassessed") lines.push(`${dimension}: unassessed — ${result.unassessedReason}`);
		}
	}
	for (const issue of [
		...evidenceIssues,
		...COURSE_QUALITY_DIMENSIONS.flatMap((dimension) => dimensions[dimension].issues),
	]) {
		const location = issue.evidence.map(formatLocation).join(", ");
		lines.push(`${issue.dimension} ${issue.code}: ${issue.message}${location ? ` (${location})` : ""}`);
	}
	if (lines.length === 0) {
		return valid
			? "All six dimensions have complete independent evidence; no blocking or reviewer findings were reported."
			: "Course quality is unassessed because independent evidence is incomplete.";
	}
	return lines.join("\n");
}

function formatLocation(location: CourseQualityLocation): string {
	switch (location.kind) {
		case "plan":
			return `plan ${location.section} (${location.itemId})`;
		case "code":
			return `${location.file}${location.line ? `:${location.line}` : ""} (run ${location.runId})`;
		case "slide":
			return `slide ${location.page}: “${location.excerpt}”`;
		case "review":
			return `review ${location.reviewId}${location.page ? `, page ${location.page}` : ""}`;
	}
}

function containsPhrase(text: string, phrase: string): boolean {
	const normalizedText = normalizeText(text);
	const normalizedPhrase = normalizeText(phrase);
	return normalizedPhrase.length > 0 && normalizedText.includes(normalizedPhrase);
}

function containsExcerpt(text: string, excerpt: string): boolean {
	return containsPhrase(text, excerpt);
}

function normalizeText(text: string): string {
	return text
		.normalize("NFKC")
		.replace(/\u2212/gu, "-")
		.replace(/\s+/gu, " ")
		.trim()
		.toLocaleLowerCase("en");
}

function normalizeUnit(unit: string | undefined): string {
	return normalizeText(unit ?? "");
}

function numericValues(text: string): number[] {
	return [...text.matchAll(NUMERIC_PATTERN)]
		.filter(
			(match) =>
				!/\/\s*$/u.test(text.slice(0, match.index)) && !/^\s*[/%]/u.test(text.slice(match.index + match[0].length)),
		)
		.map((match) => Number(match[0].replaceAll(",", "")));
}

/** Constant arithmetic only: numbers, + - * /, parentheses and percent. No variables, functions or code execution. */
export function parseCourseNumericalExpression(expression: string): number {
	const normalized = normalizeText(expression);
	if (!normalized || normalized.length > 256)
		throw new TypeError("Course numeric expression must contain 1..256 characters");
	const wordValue = parseEnglishCardinalExpression(normalized);
	if (wordValue !== undefined) return wordValue;
	const tokens = numericExpressionTokens(expression);
	let cursor = 0;
	function invalid(): never {
		throw new TypeError(`Unsupported course numeric expression: ${expression}`);
	}
	function finite(value: number): number {
		if (!Number.isFinite(value)) throw new TypeError(`Course numeric expression must be finite: ${expression}`);
		return value;
	}
	function primary(): number {
		const token = tokens[cursor++];
		if (token === "+" || token === "-") return (token === "-" ? -1 : 1) * primary();
		let value: number;
		if (token === "(") {
			value = sum();
			if (tokens[cursor++] !== ")") invalid();
		} else {
			if (token === undefined || !/^[\d.]/u.test(token)) invalid();
			value = finite(Number(token.replaceAll(",", "")));
		}
		if (tokens[cursor] === "%") {
			cursor++;
			value /= 100;
		}
		return value;
	}
	function product(): number {
		let value = primary();
		while (tokens[cursor] === "*" || tokens[cursor] === "/") {
			const operator = tokens[cursor++],
				right = primary();
			value = finite(operator === "*" ? value * right : value / right);
		}
		return value;
	}
	function sum(): number {
		let value = product();
		while (tokens[cursor] === "+" || tokens[cursor] === "-") {
			const operator = tokens[cursor++],
				right = product();
			value = finite(operator === "+" ? value + right : value - right);
		}
		return value;
	}
	const value = sum();
	if (cursor !== tokens.length) invalid();
	return value;
}

function numericExpressionTokens(expression: string): string[] {
	const text = normalizeText(expression);
	if (!text || text.length > 256) throw new TypeError("Course numeric expression must contain 1..256 characters");
	const pattern = new RegExp(`${NUMERIC_ATOM}|[()+*/%\\-]`, "uy");
	const tokens: string[] = [];
	for (let position = 0; position < text.length; ) {
		if (/\s/u.test(text[position]!)) {
			position++;
			continue;
		}
		pattern.lastIndex = position;
		const token = pattern.exec(text);
		if (!token) throw new TypeError(`Unsupported course numeric expression: ${expression}`);
		tokens.push(token[0]);
		position = pattern.lastIndex;
	}
	return tokens;
}

function containsNumericalExpression(text: string, expression: string): boolean {
	const quote = normalizeText(text);
	const pattern = new RegExp(
		numericExpressionTokens(expression)
			.map((token) => token.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
			.join("\\s*"),
		"gu",
	);
	return [...quote.matchAll(pattern)].some((match) => {
		const before = quote.slice(0, match.index),
			after = quote.slice(match.index + match[0].length);
		return (
			!/[\p{L}\p{N}_.]$|\d,$/u.test(before) &&
			!/^[\p{L}\p{N}_]|^[,.]\d/u.test(after) &&
			!/[+*/%^×÷·\-(]\s*$/u.test(before) &&
			!/^\s*[+*/%^×÷·\-)]/u.test(after)
		);
	});
}

/** Shared by the scoring service and experiment adapters; a worded count is evidence too. */
export function courseNumericQuoteGroundsValue(text: string, value: number, literalExpression?: string): boolean {
	const worded = englishCardinalExpressions(text);
	if (literalExpression !== undefined) {
		const literal = normalizeText(literalExpression);
		const parsed = parseCourseNumericalExpression(literal);
		if (parseEnglishCardinalExpression(literal) !== undefined) {
			return worded.some(
				(item) => item.expression === literal && withinTolerance(item.value, value, DEFAULT_NUMERIC_TOLERANCE),
			);
		}
		return (
			containsNumericalExpression(text, literalExpression) &&
			withinTolerance(parsed, value, DEFAULT_NUMERIC_TOLERANCE)
		);
	}
	return [...numericValues(text), ...worded.map((item) => item.value)].some((parsed) =>
		withinTolerance(parsed, value, DEFAULT_NUMERIC_TOLERANCE),
	);
}

const CARDINAL_WORDS: Readonly<Record<string, number>> = {
	zero: 0,
	one: 1,
	two: 2,
	three: 3,
	four: 4,
	five: 5,
	six: 6,
	seven: 7,
	eight: 8,
	nine: 9,
	ten: 10,
	eleven: 11,
	twelve: 12,
	thirteen: 13,
	fourteen: 14,
	fifteen: 15,
	sixteen: 16,
	seventeen: 17,
	eighteen: 18,
	nineteen: 19,
	twenty: 20,
	thirty: 30,
	forty: 40,
	fifty: 50,
	sixty: 60,
	seventy: 70,
	eighty: 80,
	ninety: 90,
};
const CARDINAL_SCALES: Readonly<Record<string, number>> = {
	thousand: 1_000,
	million: 1_000_000,
	billion: 1_000_000_000,
};

function parseEnglishCardinal(words: string[]): number | undefined {
	let sign = 1;
	if (words.at(-1) === "percent") {
		sign /= 100;
		words = words.slice(0, -1);
	}
	if (words[0] === "minus" || words[0] === "negative") {
		sign *= -1;
		words = words.slice(1);
	}
	function group(tokens: string[]): number | undefined {
		let hundreds = 0;
		if (tokens[1] === "hundred" && CARDINAL_WORDS[tokens[0]!] >= 1 && CARDINAL_WORDS[tokens[0]!] <= 9) {
			hundreds = CARDINAL_WORDS[tokens[0]!]! * 100;
			tokens = tokens.slice(2);
			if (tokens[0] === "and") tokens = tokens.slice(1);
			if (!tokens.length) return hundreds;
		}
		if (tokens.length === 1 && Object.hasOwn(CARDINAL_WORDS, tokens[0]!))
			return hundreds + CARDINAL_WORDS[tokens[0]!]!;
		if (
			tokens.length === 2 &&
			CARDINAL_WORDS[tokens[0]!] >= 20 &&
			CARDINAL_WORDS[tokens[1]!] >= 1 &&
			CARDINAL_WORDS[tokens[1]!] <= 9
		) {
			return hundreds + CARDINAL_WORDS[tokens[0]!]! + CARDINAL_WORDS[tokens[1]!]!;
		}
		return undefined;
	}
	let total = 0,
		start = 0,
		lastScale = Infinity;
	for (let index = 0; index < words.length; index++) {
		const scale = CARDINAL_SCALES[words[index]!];
		if (scale === undefined) continue;
		const multiplier = group(words.slice(start, index));
		if (scale >= lastScale || multiplier === undefined || multiplier === 0) return undefined;
		total += multiplier * scale;
		lastScale = scale;
		start = index + 1;
	}
	let tail = words.slice(start);
	if (start && tail[0] === "and") tail = tail.slice(1);
	const remainder = tail.length ? group(tail) : start ? 0 : undefined;
	return remainder === undefined ? undefined : sign * (total + remainder);
}

function englishCardinalExpressions(text: string): { expression: string; value: number }[] {
	const atom = [
		...Object.keys(CARDINAL_WORDS),
		...Object.keys(CARDINAL_SCALES),
		"hundred",
		"and",
		"minus",
		"negative",
		"percent",
	].join("|");
	const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])[-+]?\\s*\\b(?:${atom})(?:[\\s-]+(?:${atom}))*\\b(?:\\s*%)?`, "giu");
	const quote = normalizeText(text);
	return [...quote.matchAll(pattern)].flatMap((match) => {
		const before = quote.slice(0, match.index),
			after = quote.slice(match.index + match[0].length);
		if (/[+*/%^×÷·-]\s*$/u.test(before) || /^\s*[+*/%^×÷·-]/u.test(after)) return [];
		// An English connective may follow a completed numeral ("Two exceedances and ...").
		const expression = match[0].trim().replace(/^(?:and\s+)|(?:\s+and)$/gu, "");
		const value = parseEnglishCardinalExpression(expression);
		return value === undefined ? [] : [{ expression, value }];
	});
}

function parseEnglishCardinalExpression(expression: string): number | undefined {
	let words = expression;
	if (/^[-+]\s*[-+]/u.test(words)) return undefined;
	words = words.replace(/^-/u, "negative ").replace(/^\+/u, "").replace(/%$/u, " percent");
	return parseEnglishCardinal(words.trim().split(/[\s-]+/u));
}

function withinTolerance(left: number, right: number, tolerance: number): boolean {
	return Math.abs(left - right) <= tolerance;
}

function sameNumbers(left: readonly number[], right: readonly number[]): boolean {
	return left.length === right.length && left.every((value, index) => value === right[index]);
}

function uniqueLocations(locations: readonly CourseQualityLocation[]): CourseQualityLocation[] {
	const unique = new Map<string, CourseQualityLocation>();
	for (const location of locations) unique.set(JSON.stringify(location), location);
	return [...unique.values()];
}

function roundScore(score: number): number {
	return Math.round(score * 1_000_000) / 1_000_000;
}

function assertSha256(value: string, name: string): void {
	if (!SHA256_PATTERN.test(value)) throw new TypeError(`${name} must be a 64-character SHA-256 hex digest`);
}

function assertUniqueIds(ids: readonly string[], label: string): void {
	const seen = new Set<string>();
	for (const id of ids) {
		nonempty(id, `${label} id`);
		if (seen.has(id)) throw new TypeError(`${label} contains duplicate id ${id}`);
		seen.add(id);
	}
}

function nonempty(value: string, label: string): string {
	if (typeof value !== "string" || value.trim().length === 0)
		throw new TypeError(`${label} must be a non-empty string`);
	return value;
}
