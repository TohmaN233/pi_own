import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";

// Pi Web's launcher sets the server cwd to the installed app directory. Ask
// Node for its native resolver at runtime: bundlers otherwise replace
// createRequire/require.resolve with virtual module IDs rather than paths.
const nodeModule = process.getBuiltinModule("node:module");
const nativeRequire = nodeModule.createRequire(join(process.cwd(), "package.json"));
const packagePath = Reflect.apply(Reflect.get(nativeRequire, "resolve"), nativeRequire, ["pdfjs-dist/package.json"]) as string;
const packageRoot = dirname(packagePath);
const pdfRequire = nodeModule.createRequire(packagePath);
const packageInfo = JSON.parse(readFileSync(packagePath, "utf8")) as { version: string };

export const COURSE_QUALITY_PDF_RENDERER = Object.freeze({
  engine: "pdfjs-dist", version: packageInfo.version, canvas: "@napi-rs/canvas",
  standardFonts: "pdfjs-dist/standard_fonts", useSystemFonts: false, scaleTo: 1800, renderTimeoutMs: 120_000,
});

/** Optional native packaging is required only when the review/render feature is used. */
export function getCourseQualityPdfRendererIdentity() {
  try {
    pdfRequire("@napi-rs/canvas").createCanvas(1, 1);
    const canvasInfo = pdfRequire("@napi-rs/canvas/package.json") as { version: string };
    return { ...COURSE_QUALITY_PDF_RENDERER, canvasVersion: canvasInfo.version };
  } catch (error) {
    throw new Error("Course PDF rendering requires PDF.js's installed @napi-rs/canvas native backend", { cause: error });
  }
}

export interface RenderedCoursePdfPage {
  page: number;
  imagePath: string;
  imageSha256: string;
  data: string;
}

interface NativeCanvasEntry {
  canvas: { width: number; height: number; toBuffer: (mime: "image/png") => Buffer };
  context: CanvasRenderingContext2D;
}
interface NativeCanvasFactory {
  create: (width: number, height: number) => NativeCanvasEntry;
  destroy: (entry: NativeCanvasEntry) => void;
}

/**
 * Render the exact PDF once using PDF.js's own Node canvas backend and bundled
 * standard14 fonts. System font substitution is explicitly disabled. Text
 * extraction stays with the existing pdftotext citation contract in the caller.
 */
export function courseReviewPageNumbers(count: number, pageNumbers?: readonly number[]): number[] {
  if (!Number.isSafeInteger(count) || count < 1 || count > 40) throw new Error("Course PDF page count must be between 1 and 40");
  if (pageNumbers === undefined) return Array.from({ length: count }, (_, index) => index + 1);
  if (!Array.isArray(pageNumbers) || pageNumbers.length > count || new Set(pageNumbers).size !== pageNumbers.length) throw new Error("Course review page scope is invalid");
  const pages = [...pageNumbers].sort((left, right) => left - right);
  if (pages.some(page => !Number.isSafeInteger(page) || page < 1 || page > count)) throw new Error("Course review page is outside the compiled PDF");
  return pages;
}

export async function renderCoursePdfImages(pdfPath: string, count: number, directory: string, inputSignal: AbortSignal, pageNumbers?: readonly number[]): Promise<RenderedCoursePdfPage[]> {
  const selected = courseReviewPageNumbers(count, pageNumbers);
  const signal = AbortSignal.any([inputSignal, AbortSignal.timeout(COURSE_QUALITY_PDF_RENDERER.renderTimeoutMs)]);
  signal.throwIfAborted();
  if (!Number.isSafeInteger(count) || count < 1 || count > 40) throw new Error("Course PDF page count must be between 1 and 40");
  const info = await stat(pdfPath);
  if (!info.isFile() || info.size < 8 || info.size > 32 * 1024 * 1024) throw new Error("Course PDF exceeds its file size bound");
  const bytes = new Uint8Array(await readFile(pdfPath, { signal }));
  if (bytes.length > 32 * 1024 * 1024) throw new Error("Course PDF exceeds its file size bound");
  // PDF.js owns this optional dependency. Feature admission checks the installed
  // native backend explicitly so an omit-optional deployment fails honestly.
  getCourseQualityPdfRendererIdentity();
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  signal.throwIfAborted();
  const resourceFailures: Error[] = [];
  const resourceRoots: Record<string, string> = {
    standardFontDataUrl: join(packageRoot, "standard_fonts"), cMapUrl: join(packageRoot, "cmaps"), wasmUrl: join(packageRoot, "wasm"),
  };
  // PDF.js may catch a missing font and continue drawing a substitute. Retain
  // the error outside its worker protocol and reject instead of scoring that image.
  class StrictBinaryDataFactory {
    async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
      try {
        signal.throwIfAborted();
        if (!Object.hasOwn(resourceRoots, kind) || !/^[A-Za-z0-9_.-]+$/u.test(filename) || filename.includes("..")) throw new Error("Invalid bundled PDF renderer resource request");
        return new Uint8Array(await readFile(join(resourceRoots[kind], filename), { signal }));
      } catch (error) {
        const failure = new Error(`Bundled PDF renderer resource unavailable: ${kind}/${filename}`, { cause: error });
        resourceFailures.push(failure);
        throw failure;
      }
    }
  }
  const dataUrl = (root: string) => root.split(sep).join("/") + "/";
  const task = pdfjs.getDocument({ data: bytes, standardFontDataUrl: dataUrl(resourceRoots.standardFontDataUrl),
    cMapUrl: dataUrl(resourceRoots.cMapUrl), cMapPacked: true, wasmUrl: dataUrl(resourceRoots.wasmUrl),
    BinaryDataFactory: StrictBinaryDataFactory, useWorkerFetch: false, useSystemFonts: false,
    disableFontFace: true, stopAtErrors: true, canvasMaxAreaInBytes: 16 * 1024 * 1024 });
  let rejectAbort: ((reason: unknown) => void) | undefined;
  let rendering: ReturnType<import("pdfjs-dist").PDFPageProxy["render"]> | undefined;
  const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
  const onAbort = () => { rejectAbort!(signal.reason); rendering?.cancel(); };
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    const document = await Promise.race([task.promise, aborted]);
    signal.throwIfAborted();
    if (document.numPages !== count) throw new Error(`Course PDF page count mismatch: receipt ${count}, actual ${document.numPages}`);
    const factory = document.canvasFactory as NativeCanvasFactory;
    const pages: RenderedCoursePdfPage[] = [];
    let totalBytes = 0;
    for (const pageNumber of selected) {
      signal.throwIfAborted();
      const page = await Promise.race([document.getPage(pageNumber), aborted]);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: COURSE_QUALITY_PDF_RENDERER.scaleTo / Math.max(base.width, base.height) });
      if (!Number.isFinite(viewport.width) || !Number.isFinite(viewport.height) || Math.min(viewport.width, viewport.height) <= 0) throw new Error("Course PDF page has invalid dimensions");
      const entry = factory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
      try {
        rendering = page.render({ canvas: entry.canvas as unknown as HTMLCanvasElement, canvasContext: entry.context, viewport });
        await Promise.race([rendering.promise, aborted]);
        signal.throwIfAborted();
        if (resourceFailures.length) throw resourceFailures[0];
        const png = entry.canvas.toBuffer("image/png");
        totalBytes += png.length;
        if (png.length < 8 || png.length > 8 * 1024 * 1024 || totalBytes > 32 * 1024 * 1024 || png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new Error("Rendered course pages exceed their PNG size bound");
        const imagePath = join(directory, `page-${String(pageNumber).padStart(3, "0")}.png`);
        await writeFile(imagePath, png, { signal });
        pages.push({ page: pageNumber, imagePath, imageSha256: createHash("sha256").update(png).digest("hex"), data: png.toString("base64") });
      } finally {
        rendering = undefined;
        factory.destroy(entry);
        page.cleanup();
      }
    }
    return pages;
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
    await task.destroy();
  }
}
