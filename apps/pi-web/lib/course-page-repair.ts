/** Frame segmentation. Overlay commands stay inside a frame and do not by
 * themselves make that frame unrepairable. A PDF page is still not assumed to
 * be a frame; a line-cited defect maps to the frame that contains the TeX line. */
const sharedStateCommand = /\\(?:global|globaldefs|gdef|xdef|def|edef|newcommand|renewcommand|providecommand|let|setcounter|addtocounter|refstepcounter|label|setbeamertemplate|setbeamercolor|setbeamerfont|input|include|csname|catcode|write|openout)\b/gu;

export function splitDeckFrames(source: string): { frames: string[]; between: string[]; lines: number[] } {
  if (/\\(?:verb|lstinline|againframe|input|include|includeonly|catcode|csname)\b|\\frame\s*[{<]|\\begin\s*\{(?:verbatim\*?|lstlisting|minted)\}|allowframebreaks/u.test(source)) throw new Error("Unsupported TeX for page-scoped repair");
  const masked = source.replace(/(^|[^\\])(?:\\\\)*%[^\r\n]*/gmu, match => " ".repeat(match.length));
  const token = /\\(begin|end)\s*\{frame\}/gu;
  const frames: string[] = [], between: string[] = [], lines: number[] = [];
  let start = -1, previous = 0;
  for (const match of masked.matchAll(token)) {
    const index = match.index;
    if (match[1] === "begin") {
      if (start >= 0) throw new Error("Unsupported nested frame");
      between.push(source.slice(previous, index)); start = index;
      lines.push(source.slice(0, index).split("\n").length);
    } else {
      if (start < 0) throw new Error("Unsupported unmatched frame");
      previous = index + match[0].length; frames.push(source.slice(start, previous)); start = -1;
    }
  }
  if (start >= 0 || frames.length === 0 || frames.length > 40) throw new Error("Unsupported frame boundaries");
  between.push(source.slice(previous));
  return { frames, between, lines };
}

/** Revision review scope. An empty list means no frame changed. null means the edit is not confined to existing frames, so the whole deck remains in scope. */
export function revisedDeckReviewPages(baseline: string, current: string, pageCount: number): number[] | null {
  if (!Number.isSafeInteger(pageCount) || pageCount < 1 || pageCount > 40) return null;
  if (baseline === current) return [];
  let before: ReturnType<typeof splitDeckFrames>, after: ReturnType<typeof splitDeckFrames>;
  try { before = splitDeckFrames(baseline); after = splitDeckFrames(current); }
  catch { return null; }
  if (before.frames.length !== after.frames.length || before.frames.length !== pageCount) return null;
  if (before.between.some((text, index) => text !== after.between[index])) return null;
  const pages: number[] = [];
  for (let index = 0; index < before.frames.length; index++) if (before.frames[index] !== after.frames[index]) pages.push(index + 1);
  return pages;
}

export function stageDeckFrames(source: string): { page: number; title: string; text: string }[] {
  const split = splitDeckFrames(source);
  return split.frames.map((frame, index) => ({ page: index + 1, title: frameTitle(frame), text: frame }));
}

export function parseFrameArtifactPath(path: string): { page: number; insertAfter: boolean } | null {
  const match = /^(?:sources\/)?frame-(new-)?(\d+)\.tex$/u.exec(path.replaceAll("\\", "/"));
  if (!match) return null;
  const page = Number(match[2]);
  const insertAfter = Boolean(match[1]);
  if (!Number.isSafeInteger(page) || page < (insertAfter ? 0 : 1) || page > 40) return null;
  return { page, insertAfter };
}

function oneFrame(source: string): string {
  const parsed = splitDeckFrames(source);
  if (parsed.frames.length !== 1 || parsed.between.some(text => text.trim())) throw new Error("A staged edit must contain exactly one frame");
  return parsed.frames[0];
}

function rejectFragileFrameCommands(source: string): void {
  if (/\\makeatletter|\\makeatother|\\@/u.test(source)) throw new Error("A page repair cannot use makeatletter or @-commands inside a frame");
}

function rejectNewSharedState(baselineFrame: string, replacement: string): void {
  rejectFragileFrameCommands(replacement);
  const alreadyPresent = new Set([...(baselineFrame.matchAll(sharedStateCommand))].map(match => match[0]));
  if ([...replacement.matchAll(sharedStateCommand)].some(match => !alreadyPresent.has(match[0]))) throw new Error("A page repair cannot change shared TeX state");
}

/** Assemble a new deck from ordered one-frame files. The Host owns the preamble;
 * unnamed or already saved pages are not present in this input. */
export function assembleFrameDeck(preamble: string, files: readonly { path: string; text: string }[]): string {
  if (files.length === 0 || files.length > 20) throw new Error("A new deck submits 1 to 20 frame files");
  if (/\\begin\s*\{(?:document|frame)\}/u.test(preamble)) throw new Error("Host preamble must not contain a document or frame");
  const parsed = files.map(file => {
    const page = parseFrameArtifactPath(file.path);
    if (!page || page.insertAfter) throw new Error("A new deck frame must be sources/frame-NN.tex");
    return { page: page.page, text: oneFrame(file.text) };
  });
  if (new Set(parsed.map(item => item.page)).size !== parsed.length) throw new Error("A new deck names each frame once");
  parsed.sort((left, right) => left.page - right.page);
  if (parsed.some((item, index) => item.page !== index + 1)) throw new Error("A new deck frame sequence has a gap");
  return `${preamble.trim()}\n\\begin{document}\n${parsed.map(item => item.text).join("\n")}\n\\end{document}\n`;
}

/** Merge only the named frame files into the baseline deck. `sources/frame-NN.tex`
 * replaces frame NN. `sources/frame-new-NN.tex` inserts one frame after frame NN;
 * NN 0 inserts before the first frame. Unnamed frames stay byte-identical. */
export function mergeNamedFrameFiles(baseline: string, files: readonly { path: string; text: string }[]): string {
  if (files.length === 0 || files.length > 8) throw new Error("A staged edit submits 1 to 8 frame files");
  const original = splitDeckFrames(baseline);
  const frames = [...original.frames];
  const between = [...original.between];
  const replacements: { page: number; text: string }[] = [];
  const inserts: { after: number; text: string }[] = [];
  for (const file of files) {
    const parsed = parseFrameArtifactPath(file.path);
    if (!parsed) throw new Error("A staged edit must name sources/frame-NN.tex");
    const frame = oneFrame(file.text);
    if (parsed.insertAfter) {
      if ([...frame.matchAll(sharedStateCommand)].length > 0) throw new Error("A page repair cannot change shared TeX state");
      inserts.push({ after: parsed.page, text: frame });
    } else replacements.push({ page: parsed.page, text: frame });
  }
  if (new Set(replacements.map(item => item.page)).size !== replacements.length || new Set(inserts.map(item => item.after)).size !== inserts.length) throw new Error("A staged edit names each frame once");
  for (const item of replacements) {
    if (item.page > frames.length) throw new Error("Frame page is outside the staged deck");
    rejectNewSharedState(frames[item.page - 1], item.text);
    frames[item.page - 1] = item.text;
  }
  const ordered = inserts.map((item, index) => ({ ...item, index })).sort((a, b) => b.after - a.after || b.index - a.index);
  for (const item of ordered) {
    if (item.after > original.frames.length) throw new Error("Frame page is outside the staged deck");
    frames.splice(item.after, 0, item.text);
    between.splice(item.after + 1, 0, "\n");
  }
  if (frames.length > 40) throw new Error("Unsupported frame boundaries");
  return between.map((segment, index) => segment + (frames[index] ?? "")).join("");
}

export function mergePageRepairs(baseline: string, framePages: readonly number[], failedPages: readonly number[], replacements: readonly string[]): string {
  const original = splitDeckFrames(baseline);
  if (framePages.length !== original.frames.length || new Set(framePages).size !== framePages.length
    || framePages.some(page => !Number.isSafeInteger(page) || page < 1 || page > framePages.length)
    || failedPages.length === 0 || new Set(failedPages).size !== failedPages.length || failedPages.some(page => !framePages.includes(page))) throw new Error("Page mapping is incomplete or ambiguous");
  if (replacements.length !== failedPages.length) throw new Error("Replacement count exceeds or omits the Host repair scope");
  const frames = [...original.frames];
  for (const [index, source] of replacements.entries()) {
    const parsed = splitDeckFrames(source);
    if (parsed.frames.length !== 1 || parsed.between.some(text => text.trim())) throw new Error("A replacement must contain exactly one single frame");
    const frameIndex = framePages.indexOf(failedPages[index]);
    const alreadyPresent = new Set([...(original.frames[frameIndex] ?? "").matchAll(sharedStateCommand)].map(match => match[0]));
    if (/\\makeatletter|\\makeatother|\\@/u.test(source)) throw new Error("A page repair cannot use makeatletter or @-commands inside a frame");
    if ([...source.matchAll(sharedStateCommand)].some(match => !alreadyPresent.has(match[0]))) throw new Error("A page repair cannot change shared TeX state");
    frames[frameIndex] = source;
  }
  return original.between.map((segment, index) => segment + (frames[index] ?? "")).join("");
}

/** A lecture deck stops at 20 frames, including the title. This is a ceiling,
 * not a target: fewer frames are valid, and a kept frame is not rewritten to chase a count. */
export const DECK_FRAME_MAX = 20;

export function normalizeFrameLabel(value: string): string {
  return value.replace(/\$([^$]*)\$/gu, (_match, inner: string) => inner.replace(/\\([A-Za-z]+)/gu, "$1"))
    .replace(/---/g, "-").replace(/--/g, "-").replace(/[{}\\]/g, "").replace(/\s+/gu, " ").trim().toLowerCase();
}

/** Drop only frames absent from an existing-title subsequence. Kept frame bytes stay unchanged. */
export function retainFramesByOutline(source: string, outline: readonly string[]): string {
  if (outline.length < 1 || outline.length > DECK_FRAME_MAX) throw Object.assign(new Error("A deletion outline must keep 1 to 20 existing frames"), { code: "OUTLINE_DELETION_REQUIRED" });
  const split = splitDeckFrames(source);
  const documentTitle = /\\title\{((?:\\.|[^{}])*)\}/u.exec(source)?.[1] ?? "";
  const labels = split.frames.map(frame => normalizeFrameLabel(frameTitle(frame) || documentTitle));
  const wanted = outline.map(item => normalizeFrameLabel(item));
  if (wanted.length === labels.length && wanted.every((label, index) => label === labels[index])) return source;
  if (wanted.length >= labels.length || new Set(wanted).size !== wanted.length) throw Object.assign(new Error("A missing source is not a frame deletion unless the outline drops existing frames"), { code: "OUTLINE_DELETION_REQUIRED" });
  const kept: number[] = [];
  let cursor = 0;
  for (const label of wanted) {
    const index = labels.findIndex((item, position) => position >= cursor && item === label);
    if (index < 0) throw Object.assign(new Error("Deletion outline names a frame that is not in the saved deck"), { code: "OUTLINE_DELETION_REQUIRED" });
    kept.push(index); cursor = index + 1;
  }
  const chunks = [split.between[0]];
  let previous = -1;
  for (const index of kept) {
    if (previous >= 0) chunks.push(index === previous + 1 ? split.between[previous + 1] : "\n");
    chunks.push(split.frames[index]);
    previous = index;
  }
  chunks.push(split.between[split.frames.length]);
  const text = chunks.join("");
  if (countDeckFrames(text) !== outline.length) throw Object.assign(new Error("Deletion did not keep the outlined frames"), { code: "OUTLINE_DELETION_REQUIRED" });
  for (const index of kept) if (!text.includes(split.frames[index])) throw Object.assign(new Error("A kept frame was rewritten"), { code: "OUTLINE_DELETION_REQUIRED" });
  return text;
}

/** Count frames without rejecting preamble commands that page repair cannot merge. */
export function countDeckFrames(source: string): number {
  const masked = source.replace(/(^|[^\\])(?:\\\\)*%[^\r\n]*/gmu, match => " ".repeat(match.length));
  return masked.match(/\\begin\s*\{frame\}/gu)?.length ?? 0;
}

export function assertDeckFrameLimit(frameCount: number, outlineCount = 0): void {
  if (frameCount > DECK_FRAME_MAX || outlineCount > DECK_FRAME_MAX) {
    throw Object.assign(new Error(`A deck has at most ${DECK_FRAME_MAX} frames. This submit has ${frameCount} frames${outlineCount > DECK_FRAME_MAX ? ` and ${outlineCount} outline entries` : ""}. Do not regenerate kept frames; drop only repeated frames until the deck is within the limit.`), { code: "DECK_PAGE_LIMIT" });
  }
}

/** A 50-minute session is designed for 16-20 PDF pages. Other durations are not inferred. */
export function sessionPageBudget(minutes: number): { min: number; max: number } | null {
  return minutes === 50 ? { min: 16, max: 20 } : null;
}

export interface CompileFrameTarget {
  page: number;
  source: string;
  title: string;
  sourceLines: number[];
  pdfPages: number[];
  requiredChange: string;
}

function frameTitle(frame: string): string {
  const title = /\\begin\{frame\}(?:\[[^\]]*\])?\{((?:\\.|[^{}])*)\}/u.exec(frame)?.[1] ?? /\\frametitle\{((?:\\.|[^{}])*)\}/u.exec(frame)?.[1] ?? "";
  return title.trim();
}

function overlayCount(frame: string): number {
  let max = 1;
  for (const spec of frame.matchAll(/<(\d+(?:\s*-\s*\d+)?(?:\s*,\s*\d+(?:\s*-\s*\d+)?)*)>/gu)) {
    for (const part of spec[1].split(",")) {
      const end = Number(part.split("-").pop());
      if (Number.isInteger(end) && end > 0 && end < 100) max = Math.max(max, end);
    }
  }
  return Math.max(max, (frame.match(/\\pause\b/gu) ?? []).length + 1);
}

function citedLines(diagnostic: string): number[] {
  const lines = new Set<number>();
  for (const match of diagnostic.matchAll(/(?:detected at line|line)\s+(\d+)/giu)) {
    const line = Number(match[1]);
    if (Number.isSafeInteger(line) && line > 0) lines.add(line);
  }
  return [...lines];
}

interface FrameSpan { frame: string; start: number; end: number; title: string; overlays: number; pdfPages: number[] }

function frameSpans(source: string): FrameSpan[] {
  const split = splitDeckFrames(source);
  let cursor = 1;
  return split.frames.map((frame, index) => {
    const start = split.lines[index];
    const overlays = overlayCount(frame);
    const pdfPages = Array.from({ length: overlays }, (_, offset) => cursor + offset);
    cursor += overlays;
    return { frame, start, end: start + frame.split("\n").length - 1, title: frameTitle(frame), overlays, pdfPages };
  });
}

/** Map a failed compile to the frames that can be repaired without rewriting the deck.
 * `page` is the 1-based frame ordinal used by the merge, not a PDF page. PDF pages
 * are recorded separately because overlays make those counts differ. */
export function mapCompileRepairFrames(options: {
  deckSource: string;
  compiledSource?: string;
  diagnostic: string;
  pageCount: number | null;
  minutesPerSession: number | null;
}): { framePages: number[]; targets: CompileFrameTarget[]; pageBudget: { min: number; max: number } | null } | null {
  let deck: FrameSpan[];
  let compiled: FrameSpan[];
  try {
    deck = frameSpans(options.deckSource);
    compiled = options.compiledSource && options.compiledSource !== options.deckSource ? frameSpans(options.compiledSource) : deck;
  } catch {
    return null;
  }
  if (deck.length === 0 || deck.length > 40) return null;
  const deckIndex = (frame: string) => {
    const hits = deck.flatMap((item, index) => item.frame === frame ? [index] : []);
    return hits.length === 1 ? hits[0] : -1;
  };
  const selected = new Map<number, { lines: number[]; reasons: string[] }>();
  const add = (index: number, line: number | null, reason: string) => {
    if (index < 0) return;
    const current = selected.get(index) ?? { lines: [], reasons: [] };
    if (line !== null && !current.lines.includes(line)) current.lines.push(line);
    if (!current.reasons.includes(reason)) current.reasons.push(reason);
    selected.set(index, current);
  };
  for (const line of citedLines(options.diagnostic)) {
    const hit = compiled.find(frame => line >= frame.start && line <= frame.end);
    if (!hit) continue;
    const index = deckIndex(hit.frame);
    add(index, line, `TeX line ${line} is inside this frame.`);
  }
  const pageBudget = options.minutesPerSession === null ? null : sessionPageBudget(options.minutesPerSession);
  const pageCount = options.pageCount;
  if (pageBudget && pageCount !== null && pageCount > pageBudget.max && deck.reduce((sum, frame) => sum + frame.overlays, 0) >= pageCount) {
    for (const [index, frame] of deck.entries()) {
      if (frame.overlays <= 1) continue;
      add(index, null, `This frame emits ${frame.overlays} PDF pages. A ${options.minutesPerSession}-minute session is ${pageBudget.min}-${pageBudget.max} PDF pages, and this deck compiled to ${pageCount}. Keep its teaching content and make it one PDF page.`);
    }
  }
  if (selected.size === 0) return null;
  const targets = [...selected.entries()].sort((left, right) => left[0] - right[0]).map(([index, item]) => {
    const frame = deck[index];
    return {
      page: index + 1,
      source: frame.frame,
      title: frame.title,
      sourceLines: item.lines,
      pdfPages: frame.pdfPages,
      requiredChange: `${item.reasons.join(" ")} Replace only this frame. Host page ${index + 1} is the frame ordinal; its PDF pages are ${frame.pdfPages.join(", ")}.`.slice(0, 500),
    };
  });
  if (targets.length > 40 || Buffer.byteLength(JSON.stringify(targets)) > 40000) return null;
  return { framePages: deck.map((_, index) => index + 1), targets, pageBudget };
}

export function courseRepairChecklist(findings: readonly { code?: string; dimension?: string; message?: string; requiredChange?: string; evidence?: readonly unknown[] }[]) {
  return findings.slice(0, 24).map(finding => {
    const evidence = (finding.evidence ?? []).filter((item): item is Record<string, unknown> => !!item && typeof item === "object" && !Array.isArray(item));
    return { code: String(finding.code ?? "").slice(0, 80), dimension: String(finding.dimension ?? "").slice(0, 40),
      page: evidence.find(item => typeof item.page === "number")?.page ?? null,
      excerpt: String(evidence.find(item => typeof item.excerpt === "string")?.excerpt ?? "").slice(0, 240),
      requiredChange: String(finding.requiredChange || finding.message || "").slice(0, 500) };
  });
}

/** Map cited PDF pages to the one frame that contains each page. Ambiguous pages are omitted; an empty result is not a whole-deck repair. */
export function mapReviewRepairFrames(source: string, citedPages: readonly number[]): { framePages: number[]; targets: { page: number; source: string; title: string; pdfPages: number[] }[] } | null {
  let spans: FrameSpan[];
  try { spans = frameSpans(source); } catch { return null; }
  if (spans.length === 0 || spans.length > 40) return null;
  const selected = new Map<number, number[]>();
  for (const page of citedPages) {
    if (!Number.isSafeInteger(page) || page < 1) continue;
    const hits = spans.flatMap((span, index) => span.pdfPages.includes(page) ? [index] : []);
    if (hits.length !== 1) continue;
    const pages = selected.get(hits[0]) ?? [];
    if (!pages.includes(page)) pages.push(page);
    selected.set(hits[0], pages);
  }
  if (selected.size === 0) return null;
  const targets = [...selected.entries()].sort((left, right) => left[0] - right[0]).map(([index, pdfPages]) => ({
    page: index + 1, source: spans[index].frame, title: spans[index].title, pdfPages,
  }));
  if (Buffer.byteLength(JSON.stringify(targets)) > 40000) return null;
  return { framePages: spans.map((_, index) => index + 1), targets };
}

/** PDF pages of frames that changed. null means the edit is not confined to existing frames. */
export function changedFramePdfPages(baseline: string, current: string): number[] | null {
  if (baseline === current) return [];
  let before: ReturnType<typeof splitDeckFrames>, after: ReturnType<typeof splitDeckFrames>;
  try { before = splitDeckFrames(baseline); after = splitDeckFrames(current); } catch { return null; }
  if (before.frames.length !== after.frames.length || before.between.some((text, index) => text !== after.between[index])) return null;
  const spans = frameSpans(current);
  const pages: number[] = [];
  for (let index = 0; index < before.frames.length; index++) if (before.frames[index] !== after.frames[index]) pages.push(...spans[index].pdfPages);
  return pages;
}
