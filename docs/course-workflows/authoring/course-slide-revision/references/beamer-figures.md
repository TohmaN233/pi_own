# Produce and place honest slide figures

Use `framePlan` to identify the figure's teaching purpose, intended page role, relation to nearby explanation and readable display size. Use only selected evidence and supported tools. A layout change does not authorize recomputing valid results, inventing data, scanning unrelated sources or replacing a required empirical figure with an analytic sketch.

## Numerical figures and executed evidence

The R Markdown node implements the required computations before dependent TeX. Keep inputs, sampling law, parameters, statistic, reproducibility seed and independent numerical checks in that private supplement. Retain full precision there; learner-visible values are meaningfully rounded and consistent with the exact executed output. Export the figure actually required by the plan, with adequate room inside the export for axis titles, ticks, labels and captions.

Slide figures differ from journal figures. Remove visual detail that does not support the current comparison, such as minor gridlines, redundant legends or secondary axes. Make labels, symbols, line weights and markers legible at the intended size. Directly label a curve or group when this clarifies the reading. Use a focused accent for the discussed quantity and subordinate reference information. A color-blind-safe contrast and distinct line/marker styles should carry the same meaning; never rely on red versus green alone. Keep the profile's palette and explain the encoding.

Prefer one conceptual message per figure. A meaningful comparison may use aligned panels, but do not shrink an entire multi-panel paper figure into a corner. Give related panels a shared scale when justified and label their roles. Progressive explanation can use separate planned frames when the overlay policy denies overlays; do not expand the page count silently. Do not add plots merely to meet a graphics quota.

The Host publishes successful generated assets and returns `generatedAssets.beamerPath`. The TeX writer uses that exact literal path directly in `includegraphics`, even if no author-workspace assets folder exists. Do not wrap paths in macros or `IfFileExists`, and do not fall back to an old, cached or unexecuted figure. Preserve the aspect ratio. Missing or unsuitable required assets are visible repair errors. Changes only to TeX composition reuse the verified execution; a genuine export defect may require a targeted presentation change while preserving the calculation.

## Mathematical diagrams and TikZ

Use a diagram when geometry or a relationship helps explain the mathematics: a flow from inputs through a transformation to outputs, a timeline, tree, annotated interval, decision branch or coordinate plot. Build it in the saved TeX from verified mathematical content. Do not add decorative boxes or arrows to a page that is clearer as an equation or question.

Choose a consistent visual meaning for solid/dashed lines and filled/hollow points, such as observed versus counterfactual, and state it where needed. Keep axes, data and annotation weights balanced; ensure axes extend past all relevant data. Point annotation arrows from the label to the feature. Place labels clear of curves, nodes, borders and each other; stagger nearby labels instead of squeezing them together.

Every marked point, intersection and dashed-guide endpoint that is supposed to lie on a plotted function must be computed from the same mathematical function. For a curve `f(x)`, compute the marker ordinate `f(x0)` with a shared expression or `pgfmathsetmacro`, and use that value for the point, guide and annotation. Solve an intersection algebraically or through a justified numerical calculation before plotting it. Never choose a convenient-looking ordinate by eye. For an empirical plot, use executed coordinates or the actual published figure rather than substituting an unrelated smooth curve.

Prefer pgfplots for verified numerical data because it manages axes, scaling, ticks and legends. A self-contained vector reconstruction may use actual executed coordinates when that is supported; do not invent a data filename or assume arbitrary external data inputs are permitted by the compiler. Give the plot an explicit width and height consistent with its planned page footprint.

Estimate the diagram's bounding box together with the text, equations and title that share the page. The available area comes from this deck's actual aspect ratio, theme and configured font, not the upstream fixed 10pt/70mm example. For a flow, account for the total widths of nodes, gaps, arrowheads and labels. For a short arrow, compare the edge label width with the gap and move the label or enlarge the gap; do not shrink labels into illegibility. Avoid nested columns and allow meaningful gaps between aligned panels.

For each complex diagram, trace coordinates and meaning, identify geometric errors or collisions, repair them, then let the Host compile and the independent reviewer inspect the rendered result. Native local loops supply bounded repeated verification; do not invent a separate agent or shell loop. A mathematically wrong point is a content defect even if it looks attractive; a correct point with an overlapping label is a concrete presentation defect.

## Selected source figures and tables

When the teacher requests a source figure, use the exact selected source page/caption and a Host-published asset already available to this task. Preserve its scientific meaning, labels and attribution. Text extraction is not figure extraction. Do not invent a `figures/` filename, download an unselected image or run a source-wide extraction script. If the present tool contract cannot publish the required source figure, record the exact unmet page/figure requirement for a scoped Host action rather than omit it or claim success.

Cropping must preserve the information and caption needed for interpretation. Apply supported trim/clip options only to the actual published image, then inspect the rendered result; crop numbers are not proof. Prefer a readable vector source when available; use a suitable bitmap when the published asset is raster, without a blanket ban on PNG. An unreadable low-resolution image needs a better authorized source or an accurate supported redraw. Recreate tables from verified values with the table method rather than extracting a raster table. Cite a figure's actual source where appropriate; never fabricate attribution.

Provenance: adapted from the saved Beamer create figures/extract-figures actions and the full `upstream-tikz-standards.md`, including geometric accuracy, bounding boxes, edge-label clearance, common diagram patterns and iterative review. Numeric example scales, fixed dimensions and standalone SVG/extraction shell recipes are replaced by the actual profile, supported assets and Host execution boundary.
