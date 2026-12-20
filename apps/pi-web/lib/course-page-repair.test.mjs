import assert from "node:assert/strict";
import test from "node:test";
import { assembleFrameDeck, assertDeckFrameLimit, changedFramePdfPages, countDeckFrames, mapCompileRepairFrames, mapReviewRepairFrames, mergeNamedFrameFiles, mergePageRepairs, retainFramesByOutline, revisedDeckReviewPages, splitDeckFrames } from "./course-page-repair.ts";

const deck = String.raw`\documentclass{beamer}
\begin{document}
\begin{frame}{One}Keep this page.\end{frame}
\begin{frame}{Two}Fix this page.\end{frame}
\begin{frame}{Three}Keep this too.\end{frame}
\end{document}`;
test("a shorter outline drops only absent frames and keeps the others byte-identical", () => {
  const trimmed = retainFramesByOutline(deck, ["One", "Three"]);
  assert.equal(countDeckFrames(trimmed), 2);
  assert.equal(trimmed.includes("Fix this page"), false);
  assert.equal(trimmed.includes(splitDeckFrames(deck).frames[0]), true);
  assert.equal(trimmed.includes(splitDeckFrames(deck).frames[2]), true);
  assert.throws(() => retainFramesByOutline(deck, ["One", "Missing"]), /not in the saved deck/);
  assert.equal(retainFramesByOutline(deck, ["One", "Two", "Three"]), deck);
});

test("staged frame files replace and insert only the named pages", () => {
  const original = splitDeckFrames(deck);
  const replaced = original.frames[1].replace("Fix this page", "Corrected page");
  const inserted = String.raw`\begin{frame}{Added}New page.\end{frame}`;
  const merged = mergeNamedFrameFiles(deck, [
    { path: "sources/frame-02.tex", text: replaced },
    { path: "sources/frame-new-01.tex", text: inserted },
  ]);
  assert.match(merged, /Corrected page/);
  assert.equal(merged.includes("Fix this page"), false);
  assert.equal(merged.includes("Keep this page."), true);
  assert.equal(merged.includes("Keep this too."), true);
  assert.equal(splitDeckFrames(merged).frames.length, 4);
  assert.equal(splitDeckFrames(merged).frames[1], inserted);
  assert.throws(() => mergeNamedFrameFiles(deck, [{ path: "sources/deck.tex", text: replaced }]), /frame-NN/);
});

test("a deck stops at 20 frames and does not treat a preamble command as a frame", () => {
  const frames = index => Array.from({ length: index }, (_, item) => `\\begin{frame}{Frame ${item + 1}}Claim ${item + 1}.\\end{frame}`).join("\n");
  const source = count => `\\documentclass{beamer}\n\\newcommand{\\mathacc}[1]{#1}\n% \\begin{frame}{commented}\n\\begin{document}\n${frames(count)}\n\\end{document}`;
  assert.equal(countDeckFrames(source(20)), 20);
  assert.equal(countDeckFrames(source(21)), 21);
  assert.doesNotThrow(() => assertDeckFrameLimit(20, 20));
  assert.throws(() => assertDeckFrameLimit(21, 0), /DECK_PAGE_LIMIT|at most 20/);
  assert.throws(() => assertDeckFrameLimit(3, 21), /outline/);
});

test("a new deck is assembled from ordered single frames and keeps no extra page text", () => {
  const first = String.raw`\begin{frame}{One}Saved page.\end{frame}`;
  const second = String.raw`\begin{frame}{Two}Next page.\end{frame}`;
  const assembled = assembleFrameDeck(String.raw`\documentclass{beamer}`, [
    { path: "sources/frame-02.tex", text: second },
    { path: "sources/frame-01.tex", text: first },
  ]);
  assert.equal(splitDeckFrames(assembled).frames[0], first);
  assert.equal(splitDeckFrames(assembled).frames[1], second);
  assert.throws(() => assembleFrameDeck(String.raw`\documentclass{beamer}`, [{ path: "sources/deck.tex", text: first }]), /frame-NN/);
  assert.throws(() => assembleFrameDeck(String.raw`\begin{document}`, [{ path: "sources/frame-01.tex", text: first }]), /preamble/);
});

test("Host merges only the reviewed page into the immutable baseline", () => {
  const original = splitDeckFrames(deck);
  const replacement = original.frames[1].replace("Fix this page", "Corrected page");
  assert.equal(mergePageRepairs(deck, [1, 2, 3], [2], [replacement]), deck.replace("Fix this page", "Corrected page"));
  assert.throws(() => mergePageRepairs(deck, [1, 2, 3], [2], [replacement,original.frames[0]]), /scope/i);
  assert.throws(() => mergePageRepairs(deck, [1, 2, 3], [2], [deck]), /single frame/i);
  assert.throws(() => mergePageRepairs(deck, [1, 1, 3], [2], [replacement]), /mapping/i);
  assert.throws(() => mergePageRepairs(deck, [1, 2, 3], [2], [replacement.replace("Corrected page", String.raw`\global\def\x{1}`)]), /shared/i);
  assert.throws(() => mergePageRepairs(deck, [1, 2, 3], [2], [replacement.replace("Corrected page", String.raw`\makeatletter\@rightskip=0pt\makeatother`)]), /makeatletter|@-commands/i);
  assert.throws(() => splitDeckFrames(deck.replace("Keep this page", String.raw`\verb|\end{frame}|`)), /unsupported/i);
});

const overlayDeck = String.raw`\documentclass{beamer}
\begin{document}
\begin{frame}{Keep}One page.\end{frame}
\begin{frame}{Trace}
\only<1>{blank}
\only<2>{value}
\renewcommand{\arraystretch}{0.82}
\end{frame}
\begin{frame}{Close}Done.\end{frame}
\end{document}`;

test("a cited TeX line maps to that frame even when overlays make PDF pages differ", () => {
  const line = overlayDeck.split(/\r?\n/u).findIndex(item => item.includes("blank")) + 1;
  const mapped = mapCompileRepairFrames({deckSource:overlayDeck,diagnostic:`critical OVERFULL_VBOX: Overfull vbox is 14.55104pt beyond its boundary detected at line ${line}`,pageCount:4,minutesPerSession:50});
  assert.equal(mapped.targets.find(target => target.title === "Trace").sourceLines[0], line);
  assert.deepEqual(mapped.targets.find(target => target.title === "Trace").pdfPages, [2, 3]);
  assert.equal(mapped.targets.find(target => target.title === "Keep"), undefined);
  assert.equal(mapped.framePages.length, 3);
  const trace = mapped.targets.find(target => target.title === "Trace").source;
  const repaired = trace.replace("blank", "shorter");
  assert.equal(mergePageRepairs(overlayDeck, mapped.framePages, [mapped.targets.find(target => target.title === "Trace").page], [repaired]).includes("shorter"), true);
  assert.equal(mergePageRepairs(overlayDeck, mapped.framePages, [mapped.targets.find(target => target.title === "Trace").page], [repaired]).includes("One page."), true);
  assert.throws(() => mergePageRepairs(overlayDeck, mapped.framePages, [2], [repaired.replace("arraystretch", "arraystretch}\n\\gdef\\x{1}")]), /shared/i);
});

test("revision review names only changed frames and keeps a preamble change on the whole deck", () => {
  const source = String.raw`\documentclass{beamer}\begin{document}\begin{frame}{One}Keep.\end{frame}\begin{frame}{Two}Change.\end{frame}\end{document}`;
  assert.deepEqual(revisedDeckReviewPages(source, source, 2), []);
  const changed = source.replace("Change.", "Changed.");
  assert.deepEqual(revisedDeckReviewPages(source, changed, 2), [2]);
  assert.equal(revisedDeckReviewPages(source.replace("\\documentclass{beamer}", "\\documentclass[11pt]{beamer}"), source, 2), null);
  assert.equal(revisedDeckReviewPages(source, changed, 3), null);
});

test("a cited PDF page maps to that frame and does not pull in the other frames", () => {
  const mapped = mapReviewRepairFrames(deck, [2]);
  assert.deepEqual(mapped.targets.map(target => target.title), ["Two"]);
  assert.deepEqual(mapped.framePages, [1, 2, 3]);
  assert.equal(mapReviewRepairFrames(deck, [9]), null);
});

test("a later review renders only the PDF pages of changed frames", () => {
  const changed = deck.replace("Fix this page.", "Fixed this page.");
  assert.deepEqual(changedFramePdfPages(deck, changed), [2]);
  assert.deepEqual(changedFramePdfPages(deck, deck), []);
  assert.equal(changedFramePdfPages(deck.replace("\\documentclass{beamer}", "\\documentclass[11pt]{beamer}"), deck), null);
});

test("a 50-minute deck over 20 PDF pages flags only overlay frames", () => {
  const frames = Array.from({length:16}, (_, index) => index < 5
    ? String.raw`\begin{frame}{Extra ${index}}\only<1>{a}\only<2>{b}\end{frame}`
    : String.raw`\begin{frame}{Stay ${index}}Keep.\end{frame}`);
  const source = String.raw`\documentclass{beamer}\begin{document}` + frames.join("") + String.raw`\end{document}`;
  const mapped = mapCompileRepairFrames({deckSource:source,diagnostic:"pageCount=21",pageCount:21,minutesPerSession:50});
  assert.deepEqual(mapped.targets.map(target => target.title), ["Extra 0","Extra 1","Extra 2","Extra 3","Extra 4"]);
  assert.equal(mapped.pageBudget.max, 20);
  assert.equal(mapped.targets.some(target => target.title.startsWith("Stay")), false);
  assert.equal(mapCompileRepairFrames({deckSource:source,diagnostic:"PDF missing",pageCount:null,minutesPerSession:50}), null);
});
