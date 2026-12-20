# Verify, repair and deliver the exact deck

This is the shared verification method for author source checks and independent review. Author self-checks guide a better draft; they cannot certify execution, assign the quality score or replace an independent rendered-page assessment. Tool nodes do not execute prose: compilation, provenance, feedback routing and delivery remain the actual Host implementations.

## Check the authored source before handing it to the Host

Compare the source with the complete frozen lesson, teacher constraints and frame plan. Check coverage without deleting difficult requirements to make a tidy page. Verify the intended narrative, section transitions, motivation, examples, and learner work. A closing frame states the concept. A blank is only a concrete example calculation, and one lecture keeps only a few. Check notation, hypothesis, denominator and parameter consistency across frames and at changes of model.

Teacher intent controls the upstream conventions: a teacher-preserved example blank must remain unanswered, even when an upstream talk pattern suggests filling it or adding a concept blank. Do not add a closing blank just to pose a question. Meaningful bold subject labels such as a hypothesis, assumption, model or statistic may organize a page; a prohibition on teacher directions does not prohibit those labels. Concise keywords must still have definitions and coherent necessary context, not become disconnected fragments.

Proofread grammar, spelling, duplicated words, unresolved template placeholders and ambiguous abbreviations. A planned learner blank or unanswered exercise is intentional and must not be confused with an unreplaced author placeholder. Check that references support their claims and that equations and conditions are neither missing nor silently strengthened. Correct the source; do not claim a compile or visual inspection that has not happened.

## Deterministic compilation and local feedback

The existing compile stage runs the actual configured XeLaTeX toolchain with its supported passes, published assets and bounded runtime. It records the exit code, page count, PDF/source identities and native diagnostics. Inspect the exact cited log excerpts for errors, undefined commands/references, changed-label warnings, wide equations, overfull boxes and other concrete failures. The current compiler policy, not an imported 90/100 score or shell recipe, determines compile success.

The upstream batching principle means catch defects early and repair the smallest affected unit. Here the supported unit is a committed deck, compiled before independent review. Do not ask a writer to run 5–10-slide shell compiles, BibTeX, package installation or a separate review-agent fleet. A failed R chunk uses the native code loop before TeX; a TeX or visual defect uses the native local deck loop and keeps good computation. Evidence-backed computational defects route upstream. A defective teacher requirement or missing usable provenance is explicit unmet scope, not repeated deck regeneration.

Use spacing-first source repair: regroup, remove excessive/manual spacing, align mathematics, shorten repetition and split at a teaching boundary within the allowed page range. Preserve the configured readable body font. Inspect box interiors and wide tables separately from ordinary hbox warnings. Repair package, citation or font problems from their actual diagnostics rather than applying an unverified fallback.

## Inspect every rendered page

Use the production PDF.js rendering of the exact compiled PDF, including mathematics and figure pages. A clean TeX log does not prove visual correctness: blocks can clip internally without warnings. Check all four edges, every box interior, figure and equation bounds, table-title separation, readable labels/captions, consistent type hierarchy, alignment, contrast and competing emphasis.

Audit the role and necessity of enlarged type. The title, focal formula/value, ordinary explanation and caption must have distinct appropriate emphasis. Report body text or captions that are unnecessarily large, force awkward wraps, crowd learner tasks or squeeze the main figure, even when every glyph stays inside the page. Check figure-led pages for the requested plot prominence and avoid large captions that merely repeat its labels. Repair by restoring normal-size explanation, regrouping and adjusting figure/text areas while preserving required content and readable type; do not prescribe a blanket font reduction.

For each page identify the focal object or learner task and the order of reading. Look for full-width pasted prose, repeated top-aligned text stacks, unmotivated dead space, a main equation indistinguishable from its explanation, unrelated text/figure pairings or a comparison whose organization hides the important difference. Purposeful work space and a plain well-composed question are allowed. Color and boxes alone do not establish design.

Inspect every mathematical diagram for label/curve/node collisions, bounding-box clipping, line and marker semantics, arrow direction, axes, legibility and correct plotted coordinates. Check tables for verified values, alignment, readable headers, logical continuations and separation from the title. Check source figures for faithful crops, adequate resolution and attribution.

## Review teaching and mathematical correctness

Apply the upstream pedagogical lenses with the actual lesson as the contract: motivation before formalism; incremental notation; a definition connected to a useful example; prerequisites before complexity; a dense result developed in intelligible stages; transitions at conceptual pivots; theorem/proof separation when needed; purposeful semantic color; meaningful emphasis/box hierarchy; restraint rather than box fatigue; genuine questions/learner work; a visual explanation before unnecessary notation; and aligned comparisons of related cases.

Judge deck-level narrative, pacing, visual rhythm, notation and prerequisite assumptions. These are contextual judgments, not fixed percentages of graphics, a mandatory divider interval or a requirement to add examples the teacher did not request. Challenge alternative ordering, hidden dependencies, missing explanations, conflicting notation and excessive cognitive load. Distinguish a deliberate diagnostic question before its later explanation from an unsupported explanatory use.

For domain correctness, stress-test assumptions, verify derivation steps and whole/part consistency, check citation fidelity, compare code with the stated mathematical operation, and reason backward from conclusions to their support. Use actual frozen source/output evidence for numerical claims; preserve the distinction between historical verified execution and execution of the current TeX. Unsupported values, mathematically wrong diagrams and incorrect qualifiers are substantive defects, not aesthetic preferences.

Report each issue with its page or requirement, exact source-backed excerpt or concrete visual observation, severity and specific repair. A diagram issue identifies the relevant feature; a source issue identifies the affected expression or assumption. Bad reviewer quotations/references are assessment errors to repair in the bounded reviewer correction, not author defects. An unassessed dimension remains unassessed. Do not fabricate scores or convert an unknown assessment into a passing value.

## Score, repair and deliver

The independent configured reviewer and existing six-dimension scorer own the actual quality result. The upstream proofreading, visual, pedagogy, TikZ and domain lenses are consolidated into this independent all-page review, not replaced by an author approval or unconfigured parallel agents. Preserve critical/major findings and native bounded repair history. Do not introduce the upstream 90/100 rubric, change its deductions into this scorer, or declare an aesthetic pass from an overflow count.

After a supported repair, compile the changed source and independently review that exact new PDF. Successful finalization must deliver the same reviewed PDF with the verified source and compile receipt identities; never recompile it after review or silently switch to a previous successful artifact. If the loop exhausts or review is invalid/unassessed, retain the failed evidence and precise report/error. Do not claim readiness or teacher acceptance. Actual human acceptance remains the existing course UI decision.

Provenance: adapted from the saved Beamer compile/create quality loop, post-creation checklist, review/audit/pedagogy/excellence/devil's-advocate/visual-check/validate actions, domain-review and troubleshooting sections, plus `upstream-review-actions.md` and `upstream-tikz-standards.md`. Full local evidence and exceptions are mapped in `coverage-matrix.md`.
