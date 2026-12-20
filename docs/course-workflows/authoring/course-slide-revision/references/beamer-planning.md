# Plan a source-grounded teaching deck

This method adapts the complete planning and pedagogical portions of the saved Beamer Skill and create workflow. Use it with `slide-design.md`. It defines the planner's work; it does not grant new tools or reopen decisions already supplied by the teacher.

## Establish the actual contract

Read the complete selected approved lesson, the current teacher request and the course's Beamer profile. Use their audience, session duration, language, prerequisites, page range, learning objectives and intended activities. An existing approved lesson and an explicit request to produce or revise its deck supply the structure and authorization for drafting. Do not repeat the upstream interview or require a new outline approval. If a material ambiguity actually prevents correct work, identify the precise missing assumption in the private plan rather than inventing a preference or claiming approval.

For a revision, read the exact frozen current deck source through its projected workspacePath before planning changes. Its correct content, notation, figures, theme and established composition are the baseline. Preserve unaffected pages; a local correction is not permission to redesign the entire deck. An explicitly requested design improvement authorizes composition changes within the selected deck while preserving its teaching contract.

## Read before choosing the narrative

Use only the Host-selected lesson and references. Build a source map of the required claims, definitions, assumptions, theorem statements, examples, notation, figures and citations. Follow declared material indexes and exact relevant windows; read the complete relevant argument or caption when an excerpt alone is insufficient. Do not enumerate all course files, scan unrelated materials or claim to have read unexamined ranges.

When approved Markdown and PDF versions are both available, use the structured text to recover hierarchy, equations and notation and the PDF to inspect figures and page context. PDF text alone does not preserve an image or master layout. Missing structure or an unprovided figure is an evidence gap, not permission to guess. Do not require a particular converter, create new tooling or demand that the teacher reimport an already selected source.

Separate source-supported facts, mathematical derivations and claims needing real computation. A named density needs its parameters and support. Record the meaning of symbols before use and redefine a reused symbol when the model, statistic, direction of a comparison or sample changes. Check denominators and index ranges as carefully as headline formulas.

## Turn requirements into a teachable sequence

Start with the concrete problem, question, phenomenon or source-supported contrast that makes the formal object useful. Do not invent a surprising statistic merely to create an opening. Follow motivation with the necessary definition, then a worked example, useful consequence or explicit boundary at the point where it helps understanding. A definition followed only by more definitions is a sign to reconsider the sequence.

Introduce prerequisites before dependent constructions. Add notation incrementally rather than making a page carry several new objects and their consequences at once. Keep formulas with the explanation of what they compute or imply. Separate a substantial theorem from its proof; use an honest proof sketch when the lesson calls for one, and retain required assumptions. A full proof or appendix is included only when the lesson/profile requires it, not to satisfy an upstream backup quota.

Plan transitions at changes of model, question or representation. Comparisons should make corresponding attributes visible together. Across a long formal sequence, look for a useful example, visual explanation, question or learner action; do not mechanically insert a divider every fixed number of pages. Respect the real duration and teacher page constraints instead of replacing them with the upstream minutes-per-slide table.

Keep a substantive ending: return to the opening problem or synthesize the intended result on the frame. Do not add a closing blank just to pose a question. Preserve an existing example blank. A bare courtesy slide cannot replace that purpose. Keep an exercise's inputs, operation and opportunity to work before its later planned debrief; do not print the answer beside an unresolved task.

## Produce the existing three-part semantic plan

- `contentPlan` inventories every required definition, derivation, example, figure, and exercise. State concepts directly. Plan a blank only for a concrete example calculation, and keep only a few such blanks in one lecture, its teaching purpose and expected evidence. Include source limitations honestly; do not silently drop a difficult item.
- `computations` names only requirements that need genuine numerical or graphical execution. A symbolic definition, verbal comparison or change of composition alone does not require R Markdown. Conversely, a required empirical figure cannot be replaced by an unexecuted theoretical sketch.
- `framePlan` gives each frame's title, valid zero-based `contentPlanIndexes`, focal element and composition. Its composition expresses the mathematical page pattern, main/supporting hierarchy, relative placement, reading order, notation introduction and any planned learner working space. Describe the relationship to a plot or table, not just that a plot exists. Use the title/focal element to make the takeaway concrete; do not add extra mechanical fields or copy Host identities.

Within the existing composition description, distinguish the focal display from normal-size explanation and subordinate captions/labels, and allocate the figure/text areas accordingly. Do not plan every sentence as a large display. An information-rich comparison or exercise needs grouping and a usable type hierarchy, not uniformly oversized text. Preserve the teacher's readable base size and requested figure prominence.

These fields can represent definitions, aligned derivations, algorithms, comparisons, examples, figures, text-led reasoning and questions without forcing graphics, boxes or cards onto every page. Preserve the configured theme. Refer to the complete page-design method for hierarchy, alignment, spacing, contrast and purposeful empty space.

Lesson and bundle authors that do not execute the deck planner express the same visual purpose, teaching sequence and source requirements through their existing `notes` and `visualRequests`. They must not refer to a missing planner output.

## Challenge the plan before writing

Check: Does motivation precede formalism? Does notation arrive when needed? Is a definition followed by an intelligible use? Are prerequisites established? Is a dense result split at a logical point? Do transitions mark conceptual pivots? Are semantic colors and emphasis purposeful? Does a comparison align like with like? Is learner work preserved? Does each frame make its key object or question easy to find? Can a student follow the selected lesson without knowing the author's private computation?

Challenge ordering, hidden prerequisites, missing examples, alternative representations, notation collisions, cognitive load and standalone readability. Fix supported planning defects before implementation. These are semantic checks, not an extra interview, a mandatory diagram percentage or a new approval gate.

Provenance: adapted from the saved `upstream-beamer-SKILL.md` create phases 0–3, hard rules and pedagogy/devil's-advocate actions, and `upstream-beamer-create-workflow.md`. Exact originals and their hashes are recorded in `coverage-matrix.md`; upstream theme, quotas and approval mechanics are explicitly adapted there.
