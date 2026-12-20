# Upstream Beamer method coverage

The active resources are adaptations, not an instruction to execute the upstream tools or defaults. Existing teacher intent/profile, approved lesson, explicit task authorization and Host capability boundaries take precedence. The four-field `framePlan` remains unchanged.

Exact saved sources, fully read for this integration, are under `.artifacts/course-quality-closed-loop-20261028/layout-audit/`:

| Source | SHA256 |
|---|---|
| `upstream-beamer-SKILL.md` | `43b86d36b0a1fb3e9d4714bf2a10f9d1a71050d3207638616fa33d9b74eaf237` |
| `upstream-beamer-create-workflow.md` | `368b7c258c7aee5f0ddcadbfe95f2628f45d8030d14901127b2bf2310450c50e` |
| `upstream-review-actions.md` | `b822ab05c967d42d78e34647797bf8ed24e72013aa4986718de429138f4f095e` |
| `upstream-tikz-standards.md` | `e4b0b2fd7fb3583ffd32a64b961a377571b7fdc8411933ef502f32b8ee31ad1a` |

Resource abbreviations below resolve to `workflow-assets/references/`: P=`beamer-planning.md`, A=`beamer-authoring.md`, F=`beamer-figures.md`, V=`beamer-verification.md`, D=`slide-design.md`. Q is the existing `course-quality.md`. Each is packaged in full from `docs/course-workflows/methods/` (Q comes from the migration). Native strict resource reads are tested against those exact bytes.

## Applicable methods and actual consumers

| Upstream method | Node/resource | Existing output or effect | Verification |
|---|---|---|---|
| Read before planning; extract contribution, claims, theorem conditions and source structure | 050/P | Source-backed `contentPlan` requirements and expected evidence | Planner prompt + complete P resource; source/coverage review |
| Prefer structured text for hierarchy and PDF for figures when both selected | 050/P | Accurate source map, no invented missing figure | Scoped reference reading; unsupported evidence remains explicit |
| Audience, duration, depth, prerequisites and notes needs | 050/P, existing course context | Use approved lesson/course/profile values | No repeat interview; actual requirement conflicts reported |
| Detailed ordered outline, figures and notation introduction | 050/P+D | Required `framePlan`: title, contentPlanIndexes, focalElement, composition | Native schema and direct binding projection tests |
| Motivation before definition, useful example/consequence, progressive complexity | 050/P; 055/056/A | Teaching order and implemented frames | V pedagogical review, actual lesson coverage |
| Opening problem/question/phenomenon and substantive ending | 050/P; 055/056/A | Purposeful opening and teacher-preserved closing | V checks ending against teacher intent, not a fixed talk template |
| Definitions, algorithms, comparisons, insights and theorem/proof patterns | 050/P+D; 055/056/A | Existing composition expresses page pattern and sequence | Source checks + rendered independent V lenses |
| Formulas with assumptions, interpretation and implication nearby | 050/P; 055/056/A | Defined quantities, coherent mathematical explanation | Domain/undefined-context/contradiction review |
| Consistent notation, denominators, model changes and abbreviations | 050/P; 052/F; 055/056/A+V | Consistent source/output/slide quantities | Existing executed evidence comparison + proofreading |
| Concise language, precise qualifications, no conversational hedging | 055/056/A | Learner-facing subject content | Source review and V; necessary connected explanation retained |
| Meaningful emphasis, semantic colors, font hierarchy and accessible contrast | 055/056/A+D+F | Visible first/second read; redundant encodings | Every-page rendered review; no Host pixel heuristic |
| Density, purposeful whitespace, box fatigue and visual rhythm | 050/P+D; 055/056/A+V | Deliberate compositions and teaching sequence | V contextual visual judgment, not a graphics/fill quota |
| Columns and aligned parallel comparisons | 055/056/A+D | Relative placement, shared edges, readable gaps | Rendered hierarchy/alignment review |
| Tables: booktabs, numeric/text alignment, title separation and emphasis | 055/056/A | Readable faithful table in TeX | V checks actual table and title bar, not merely compile warnings |
| Table continuation headers, logical row groups, balanced pagination | 050/P; 055/056/A | Coherent planned continuation frames | Coverage + rendered readability review |
| Algorithms/code: goal, input/output, critical operation and short relevant fragment | 050/P; 055/056/A | Conditional learner-facing code only when requested | Teacher constraints + pedagogy; private Rmd is not pasted onto slides |
| Real calculation before numerical slides | 052/F+Q → 053 → 054 | Executed Rmd receipt and published generatedAssets | Existing deterministic knit and source/output identity checks |
| Slide-specific plots: direct labels, readable exports, relevant data, focused panels | 052/F; 055/056/F+D | Actual generated figure sized for the planned purpose | V all-page figure inspection + genuine execution comparison |
| Exact published asset references and faithful crops | 055/056/F | Literal generatedAssets.beamerPath; preserved aspect ratio/meaning | Native asset validation + rendered inspection; no fallback figure |
| Source figure selection, attribution and resolution | 050/P; 055/056/F | Exact selected/published figure or explicit unmet requirement | No source-wide extraction scan; Host acquisition if not available |
| Prefer verified vector sources; recreate tables rather than rasterize | 055/056/F+A | Supported accurate figure/table source | Native supported assets + rendered legibility |
| TikZ labels, consistent lines/points, axes and annotation arrow direction | 055/056/F | Mathematically meaningful TeX diagram | V geometric/semantic inspection of every diagram |
| Compute plotted markers/guides/intersections from the actual function | 052/F when computation needed; 055/056/F | Shared expression/pgfmathsetmacro or verified executed coordinates | Exact math/code comparison and visual point/curve checks |
| Diagram bounding box, mixed content height and short-edge label clearance | 055/056/F+D | Composition fitting this profile's useful page area | V rendered clipping/collision checks, including box interiors |
| Flow, timeline, tree, brace, coordinate and decision patterns | 050/P+D; 055/056/F | Select the relationship the lesson needs | Patterns available without a compulsory diagram count |
| Early compile, polish and repeated verification | 053/054; 018/020 → deck compile → review | Existing code/deck/outer native loops | Current loop tests retain successful computations and exact feedback |
| Compile health: errors, references, labels, page count and native overflow | Deterministic compile nodes | Exact source/PDF/log receipt and bounded diagnostics | Existing Host compiler implementation; V documents its limits |
| Spacing-first repair, equation line breaks and box padding | 055/056/A+V | Targeted corrected TeX under sources/ | Compile diagnostics plus real rendered confirmation |
| Proofreading: grammar, typos, template placeholders and citation consistency | 055/056/A+V; independent review/V | Concrete source/page findings | Planned learner blanks are distinguished from author placeholders |
| Thirteen pedagogical lenses and deck-level checks | 050/P; 055/056/V; independent review/V | Narrative, notation, questions, comparisons, pacing | Contextual V review; no forced divider/example frequency |
| Devil's advocate: order, prerequisites, gaps, alternatives, collisions and load | 050/P; independent review/V | Better existing plan/composition and specific findings | Evidence-backed repair, not generic extra interview questions |
| Domain review: assumptions, derivation, citation fidelity, code/theory and backward logic | independent review/V | Existing six-dimension findings/repair targets | Exact frozen execution/source evidence; source-level scope routed honestly |
| Every-page visual-check, especially compiler-suppressed box clipping | Independent review/V+D | All-page production PDF.js evidence | Same exact PDF; actual visual observations required |
| Independent score → targeted repair → score | Review + native loops | Existing scored review output and preserved failed rounds | Existing scorer/validity contract, no author self-certification |
| Final exact artifact and teacher review | 048/049 Host finalization | Same reviewed PDF/source/receipt, teacher review pending | Existing exact-hash/final false-guard tests; no post-review recompile |

The review runtime consumes V as a build-time static guide through the Root-owned reviewer integration. Merely putting Markdown on a deterministic tool node would not make its code read it. This migration supplies complete agent resources and the shared source for that integration; the review implementation/pin and real matched protocol are verified separately. Builder/default/live adoption is also separate from this private candidate.

## Explicit adaptations and exclusions

| Upstream instruction | Replacement and concrete reason |
|---|---|
| Always 10pt, 16:9, Madrid, SJTU presenter/institute | Preserve `verified_context.course.beamerProfile` and explicit teacher values. Those are the actual course/template contract; the upstream example is not institutional authority. |
| Always no overlays; fixed semantic color macros/palette | Honor the supplied overlay policy and established palette. Prefer deliberate progressive frames and redundant accessible encodings where appropriate; do not alter the profile silently. |
| Max boxes/equations/symbols; minimum substantive element; ≤30% text; fixed scales, gaps, dimensions or row counts | Retain cognitive-load, legibility, substantive purpose and collision checks in P/A/F/V. Teacher density/page/font constraints control; useful questions/text-led explanations are valid. No new Host numeric quotas, graphics percentage or fixed fill ratio. |
| Telegraphic keywords | Concise subject language must retain definitions and coherent necessary explanation. Unexplained fragments conflict with this teacher's context requirement. |
| Answer the opening, three takeaways or a courtesy ending | State the concept on the closing frame. Do not add a blank just to pose a question. Preserve an existing example blank. No forced Thank You may replace the concept. |
| Ban teacher labels / emphasize key terms | Ban visible teacher directions and production cues, not mathematical grouping. A bold hypothesis, assumption, model or statistic is allowed when it clarifies hierarchy. |
| Mandatory needs interview and fresh outline approval | Reuse the current explicit task, approved lesson, known audience/duration/profile and existing authorization. Only a real unresolved requirement is surfaced; no inherited additional approval gate. |
| Fixed minutes-per-slide, example/section-divider intervals | Use the approved lesson's actual duration and page range. Retain pacing and visual-rhythm judgments without forcing new pages or deleting planned work. |
| References before Thank You, fixed reference count | Honor referencesPolicy and real source evidence; inline bibliography is supported. Do not invent references or displace an existing example blank. |
| Three–five backup slides and full proof appendix | Honor backupSlides/notes policy and teacher scope. A fixed appendix would violate page limits or add unrequested work. |
| Speaker-note interview and dual-screen option | Preserve the existing profile/teacher note choice. Do not enable notes or change projector settings without that request. |
| Batch shell compile, BibTeX and separate polishing loop | Use current Host XeLaTeX compilation, supported passes/assets and native bounded code/deck loops. Writers lack those shell/publication permissions. No claim of per-batch execution beyond real receipts. |
| Parallel excellence agents and mandatory extra domain agent | Consolidate their applicable proofreading/visual/pedagogical/TikZ/domain lenses into the configured independent reviewer. No implicit models, new agent fleet or hidden network calls. |
| Upstream 100-point deductions and ≥90 delivery threshold | Preserve the existing six-dimension scorer and valid result; no scale mixing or fabricated score. Unassessed evidence cannot pass. |
| PyMuPDF/Poppler renderer fallback, direct PDF fallback | Use production PDF.js and its frozen font/renderer identity for every scoring page. Rendering errors remain explicit; no fallback changes the scored evidence. |
| pdftoppm/pdfimages source-wide extraction, arbitrary figures/ paths | Use exact selected source and available Host-published assets. Unsupported figure acquisition is explicit unmet scope; no scans, guessed filenames or ungranted shell tasks. |
| SVG/Quarto extraction, web conversion | Outside this selected Beamer product. Separate requested HTML/web work uses its own existing branch and authority. |
| Font fallback, package install, resize-to-fit or tiny-label repair | Report actual dependencies; preserve readable profile text. Apply spacing/grouping/line breaks/splitting first. Do not hide an error through a substituted font/asset or unreadable scaling. |
| “Compiled/approved/excellent” after source self-check | Only actual compile receipt plus independent exact-PDF review can establish those stages. Final teacher acceptance remains the existing human UI action. |
