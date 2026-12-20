# Author and repair the planned Beamer source

Read the selected product/revision guide, the declared `slide-design.md`, `beamer-figures.md` and `beamer-verification.md`. Consume the supplied `framePlan`; the separate planner has already applied its planning method. Implement the approved lesson and plan as a visual explanation. A content inventory pasted into a frame is not a finished teaching page.

## Preserve the profile and source authority

Preserve the teacher's theme, aspect ratio, readable font size, language, author/institute, preamble, overlay policy, references policy, backup count and notes setting. Add only necessary supported mathematics, table, graphic or diagram packages. Use existing notation/macros consistently. Do not install packages or invent a new preamble to hide an actual dependency error. Do not force the upstream Madrid/SJTU/10pt template or switch fonts silently.

Implement the planned type hierarchy at that profile's base size. Keep ordinary prose at the normal body size, captions/secondary labels subordinate and readable, and reserve larger type for the specific focal formula, value or short question. Do not wrap a whole frame body or column in `\Large`/`\LARGE`, or enlarge all table cells and explanations simply because space is available. When oversized prose causes crowding, restore its role-appropriate size before changing the teacher's base font; preserve the title style and intentional focal emphasis. Regroup content and adjust text/figure proportions instead of deleting required content or globally shrinking the frame.

The saved TeX is the deck's source of truth; genuine computation, source documents and published assets remain separately verified evidence. Author only a newly chosen file under `sources/`; the Host owns commit, identities, compilation and final delivery. Follow literal `generatedAssets.beamerPath` references. Missing required assets are explicit repair errors, never a reason for an old-image or conditional-file fallback.

## Write the mathematics for the learner

Use concise subject language with enough connected explanation to stand alone. A short framing sentence can establish the question or model before a formula. Do not turn the upstream telegraphic preference into unexplained fragments, and do not dump a manuscript onto the page. Define new terms and symbols before use, with assumptions, density support and direction of the claim where they matter. Keep qualifiers beside the claim they qualify. Bold or accent a key term purposefully; avoid making every sentence compete for emphasis.

Subject labels for a hypothesis, assumption, model or statistic are legitimate visual grouping when they help the learner. Keep teacher directions out of visible content without treating every bold mathematical label as a forbidden classroom cue.

Use a definition page to connect motivation, the formal object, and one immediate consequence. State that consequence in the positive. Do not fill the page with sentences of the form "X is not Y". Say a distinction once, on the frame whose purpose is that distinction, and do not reprint the same question or conclusion later in the deck. Do not add a gray or small-print aside that names what this lecture does not cover, did not run, or omitted. If it is not taught on the frame, it is not printed. A construction/algorithm page makes its goal, inputs, transformation and output visible together; attach a complexity, error or validity claim to the step it describes when that claim is part of the lesson. A comparison aligns the same attributes; an insight page states both the observation and why it matters. A theorem states its assumptions and implication; place a substantial proof on a following page or use a clearly labeled sketch as planned. Do not add unrequested backup proofs.

Keep formulas and interpretation close. Break long expressions at meaningful equalities or operators, use aligned mathematics and introduce a useful intermediate quantity when justified. Do not shrink the whole page, resize an unreadable equation or remove an assumption merely to fit a fixed stack. A teacher's five-line limit is a density constraint, not a repeated layout template. Preserve the planned question-before-debrief sequence for a concrete example. State the concept on the closing frame; do not add a blank there just to pose a question. Teacher-action cues, timing, workflow status, seeds and file paths belong in private evidence or comments.

Use meaningful labels for important results when cross-reference navigation helps. References must resolve and actually support the claim. If references are required, use the available inline bibliography mechanism; no BibTeX execution is granted to the author. Do not invent a bibliography, force a penultimate references page, or displace an existing example blank to copy an upstream talk template.

## Compose tables and comparisons

Recreate an authorized source table as a readable LaTeX table from verified values rather than rasterizing it. Use clear horizontal grouping such as `booktabs`, with numbers aligned for comparison, text left aligned and short labels aligned consistently. Avoid unnecessary vertical rules. Center a standalone table within its intended composition or deliberately align it to the surrounding figure/text grid.

Separate the first table rule from the frame title; a rule visually fused with the title bar is a defect even if compilation is clean. Highlight the decisive cell or difference with restrained emphasis, without encoding truth only by color. Use a concise caption or informative title.

When a table is too dense, split at meaningful row groups or reduce unnecessary columns. Repeat complete headers on continuation pages, identify the continuation and keep enough context to interpret each subset. Balance the split rather than leaving a nearly empty last page. A subset may need its own takeaway. Do not impose upstream row/column quotas or resize the whole table below the configured readable size.

## Show algorithms or code only when the lesson requires it

Private R Markdown creates honest values and figures; it is not automatically learner-facing content. The explicit teacher request decides whether any code belongs on the deck. If code is requested, show only the relevant fragment or pseudocode, label its inputs/output and explain the consequential operation. Use `fragile` and appropriate supported listing syntax where necessary, consistent variable/function notation and restrained highlighting of critical lines. Split a long procedure into a high-level view and its meaningful subroutine rather than dumping a source file. Keep reproducibility seeds and execution logs private unless their statistical role is explicitly the subject.

## Revise by diagnosis, with spacing first

Read the exact current source and preserve correct neighboring content, figures, established styling and teacher edits. Use the supplied native diagnostic lines and matching log excerpts for a local compile failure. Do not reread unrelated course material or rerun successful calculations for a composition defect.

For overflow or poor balance: first remove excessive/manual spacing, regroup related objects, consolidate repeated prose, align or break mathematics and move explanations beside the object they explain. Reconsider columns or split at a genuine conceptual boundary within the permitted page range. Resize an image only while its labels remain readable; do not shrink the body to evade the contract. Do not use aggressive negative vertical spacing to pull material outside a box.

Boxes reduce usable internal space. Check their content as a composition, not as an unbounded container: display mathematics plus explanatory prose may overflow vertically, and padding can make a previously fitting equation too wide. Move supporting explanation outside the box, break the expression or reorganize the frame. Compiler warnings can be absent for box-interior clipping, so leave that judgment to actual rendered inspection.

Check package/command spelling for an undefined control sequence, resolve actual references, and address the concrete Host-reported dependency problem. Do not silently replace a required font, fabricate an asset or install an alternative toolchain. Save the corrected source for the deterministic Host stage; do not claim that it compiled or was visually approved before those stages return real evidence.

Provenance: adapted from the saved Beamer reference preamble, hard rules, create phases 3–5, table/code guidance, verification protocol and troubleshooting, plus `upstream-beamer-create-workflow.md` and `upstream-review-actions.md`. Profile-specific settings and Host execution replace the conflicting upstream defaults, not the teaching method.
