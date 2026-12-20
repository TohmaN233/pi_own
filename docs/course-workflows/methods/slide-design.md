# Design a teaching page

A slide is a visual explanation, not a paragraph pasted into a frame. Correct content, five lines and a successful compile do not establish a designed page. Choose a composition that makes the relationship easier to understand, then typeset the content into it. Preserve the teacher's theme, language, aspect ratio, font size, attribution and explicit density limits.

## Plan the page before writing TeX

For each planned frame, identify the content requirements it carries, its title, its focal element and its composition. The focal element is the mathematical object or learner task the audience should notice first. The composition describes where the explanation, evidence, comparison and task belong, how they align, and their order of reading. A list of topics is not a composition.

Use the content to choose the form. These are examples, not a rotation quota:

- A definition can pair a short motivating case with one prominent formula and a nearby explanation of its quantities or conditions.
- An algorithm can show input → transformation → output, with the statistic and sampling law attached to the step where they matter.
- A comparison can align the same attributes in two columns or a compact table. The decisive difference should be easy to locate without reading several prose sentences.
- A derivation can align successive equations and place the reason beside the step it justifies. Do not scatter unrelated formulas across the page.
- A numerical example can group its givens, operation and interpretation. Represent a sequence of observations as an orderly table or purposeful mathematical display rather than a long sentence.
- A figure-led page can give the plot most of the useful area, with a small adjacent interpretation or direct callout. Connect the visual encoding to the question; do not append a duplicate miniature report below it.
- A learner exercise can group the givens and unresolved question, leaving usable working space beside or beneath them. Preserve the planned reveal/debrief on a later page. An open question can be the focal element; it needs no decorative diagram.

An honest text-led page is allowed when the reasoning is verbal. It still needs deliberate grouping, emphasis, line length and spacing. Do not add boxes, arrows, clip art or a diagram solely to meet an invented graphics percentage.

## Make the hierarchy visible

Give each page one clear first read, then a supporting second read. Distinguish the title, main mathematical object, explanation and caption through a consistent type scale, placement and restrained emphasis. Keep body text at the configured readable size. A formula may be prominent without making every surrounding sentence equally large.

Plan font sizes by role. Retain the teacher's body-size baseline for ordinary explanation; give captions and secondary labels a legible subordinate scale. Enlarge only the page's focal formula, value or short question when that emphasis helps. Do not apply `\Large` or `\LARGE` to an entire frame body, column, explanation or table merely to fill space. Oversized prose can make a sparse-looking page crowded, force long wraps and leave the actual figure too small. A large title does not require equally large supporting text.

Choose text/figure proportions together. On a figure-led page, give the plot the requested main area and keep its interpretation concise; do not repeat every plotted label in a large caption. If content crowds the page, first regroup it, remove duplicated wording, adjust columns and restore unnecessarily enlarged prose to its normal role size. Preserve required explanation and readable type; neither shrinking the whole frame nor enlarging everything is a layout strategy. Leave useful learner working space where the activity needs it.

Subject labels such as a hypothesis, assumption or statistic can organize content. They are not teacher directions. Keep planning terms, workflow status, timing, script paths and instructions to the teacher out of visible pages. Put production records in private evidence or source comments.

Use shared left edges, baselines, column widths and meaningful gaps. Parallel cases should look parallel. Group related objects more closely than unrelated ones. Leave air around the focal equation or diagram and between title and body. Center a small self-contained composition optically; do not pin five full-width sentences to the top third and leave the rest of the page dead.

Use the existing theme's colors consistently. An accent should identify the quantity or relationship being discussed; gray can subordinate supporting information. Preserve legible foreground/background contrast. Do not color every term or make every paragraph a card. Preserve each image's aspect ratio and place labels where they remain readable at classroom size.

## Preserve the teaching content

Reorganize and typeset the required explanation; do not achieve tidiness by deleting definitions, assumptions, essential examples, or an existing example blank. Keep mathematical qualifiers near the statement they qualify. At a change of model or example, establish the new objects before reusing their notation.

Honor a teacher's explicit five-line or similar limit as a content-density constraint, not as a page template. Shorten repeated wording, align mathematics or redistribute the teaching sequence within the permitted page range. Do not shrink type, invent an appendix, hide content off-page or count several crowded columns as a single short line. If the constraints genuinely conflict, identify the exact conflict instead of silently omitting content.

Some pages need working space; others need a large formula or visual. Judge empty space by its teaching purpose and the balance of the actual page, not by a fixed fill ratio. Across a deck, let the sequence move between explanation, example, comparison and learner work where the lesson calls for them. Repeating the same five-line text stack on every page is not a visual rhythm.

Use real computed assets and verified values. Layout changes do not authorize replacing an empirical plot with invented data. A correct plot can still need better framing, labels or an explanation of what to compare.

## Inspect the rendered page

Inspect every rendered page, including mathematics and figure-led pages. For each one, be able to name its focal element and explain how grouping, scale and placement support the intended reading. Check the page as a whole before checking individual overflows.

Treat these as design defects even when TeX reports no error:

- connected prose dumped across the width with no visual hierarchy;
- repeated top-aligned text stacks, long lines and unused lower space without a learner-work purpose;
- a main equation, comparison or task that cannot be distinguished from its supporting sentences;
- unnecessarily enlarged body text, captions or labels that compete with the focal object, force awkward wrapping, crowd an exercise or squeeze the main figure;
- text and figure placed next to each other without a clear conceptual relationship;
- competing accents, inconsistent alignment, cramped group spacing or a caption too small to read;
- a table, chart or comparison whose organization makes the relevant difference hard to see.

Plainness alone is not a defect: a well-composed equation or question can be an excellent page. Color, boxes and clip art alone are not evidence of design. Record concrete visual observations and repair the affected composition; do not turn a PDF compile receipt into an aesthetic pass.

Adapted for Pi Own's Beamer workflow from Noi1r/beamer-skill, commit f3d62c07f775530eddb13d435b91a9a86e7c9049 (mathematical slide patterns, tables, figure emphasis and visual rhythm), and OpenMAIC slide-craft, commit 1e10f60b151cedb59ac21ddbcceb5ee0eed9c984 (hierarchy, alignment, spacing and contrast). Both are MIT; licenses are retained in third_party/. Their fixed themes, pixel DSL, numeric quotas and user-approval mechanics are not imported.
