# Executable R Markdown

Student-facing code prints a computed value with print(paste0("label: ", value)). Do not restate the slide in cat prose, page citations, checks, or scope notes.

Every printed number is computed in this file. Do not assign a slide-table decimal, fraction, index, or endpoint as a literal.

A simulation draws from the model the slide states, after set.seed. Do not invent a different toy vector and then print numbers chosen to match a table. The slide uses this run; this run does not copy the slide.

The divisor-N variance is computed from the draws. The N-1 variance is var(draws). Floor-rule indices and quantile endpoints are computed from the same draws. Do not add an example the slide did not ask for.

A typed hand table is data, not a simulation. Distinguish a saved listing, knitting, and rendering. Rendering needs Pandoc. Internal IDs do not belong in visible code.
