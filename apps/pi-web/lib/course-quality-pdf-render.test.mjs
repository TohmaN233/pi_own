import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { renderCoursePdfImages, COURSE_QUALITY_PDF_RENDERER, getCourseQualityPdfRendererIdentity } = await jiti.import("./course-quality-pdf-render.ts");
const require = createRequire(import.meta.url);
const pdfRequire = createRequire(require.resolve("pdfjs-dist/package.json"));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const run = promisify(execFile);
export function symbolPdf() {
  // Adobe standard14 Symbol: m = mu, octal273 = approxequal. No system font or embedded font.
  const stream="BT /F1 48 Tf 20 35 Td (m \\273) Tj ET";
  const bodies=["<< /Type /Catalog /Pages 2 0 R >>","<< /Type /Pages /Kids [3 0 R] /Count 1 >>","<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>","<< /Type /Font /Subtype /Type1 /BaseFont /Symbol >>",`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`];
  let value="%PDF-1.4\n"; const offsets=[0];
  bodies.forEach((body,index)=>{offsets.push(Buffer.byteLength(value));value+=`${index+1} 0 obj\n${body}\nendobj\n`;});
  const xref=Buffer.byteLength(value);
  return Buffer.from(value+`xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map(offset=>`${String(offset).padStart(10,"0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}
async function fixture(t) {
  const directory=await mkdtemp(join(tmpdir(),"course-pdfjs-"));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const path=join(directory,"symbol.pdf");await writeFile(path,symbolPdf());
  return {directory,path};
}

test("does not accept PDF.js font substitution after a missing bundled font read",async t=>{
  const f=await fixture(t);
  // PDF.js caches standard-font promises across documents. Fault injection must
  // run in its own process and must not poison unrelated document tests.
  const code=`import assert from 'node:assert/strict';import fs from 'node:fs';import {syncBuiltinESMExports}from'node:module';
    const original=fs.promises.readFile;fs.promises.readFile=async(path,...args)=>{if(String(path).endsWith('FoxitSymbol.pfb'))throw new Error('fixture missing standard font');return original(path,...args);};syncBuiltinESMExports();
    const {renderCoursePdfImages}=await import(${JSON.stringify(new URL("./course-quality-pdf-render.ts",import.meta.url).href)});
    await assert.rejects(renderCoursePdfImages(${JSON.stringify(f.path)},1,${JSON.stringify(f.directory)},AbortSignal.timeout(20000)),/Bundled PDF renderer resource unavailable/);`;
  await run(process.execPath,["--input-type=module","-e",code],{timeout:30000});
});

test("optional native canvas is admitted lazily and fails explicitly when the feature is used",async()=>{
  const code=`import assert from'node:assert/strict';import Module from'node:module';const original=Module._resolveFilename;
    Module._resolveFilename=function(request,...args){if(request.startsWith('@napi-rs/canvas'))throw new Error('optional backend omitted');return original.call(this,request,...args);};
    const module=await import(${JSON.stringify(new URL("./course-quality-pdf-render.ts",import.meta.url).href)});
    assert.equal(module.COURSE_QUALITY_PDF_RENDERER.engine,'pdfjs-dist');assert.throws(()=>module.getCourseQualityPdfRendererIdentity(),/native backend/);`;
  await run(process.execPath,["--input-type=module","-e",code],{timeout:30000});
});

test("renders real standard14 Symbol glyphs using bundled fonts and installed native canvas",async t=>{
  const f=await fixture(t);
  assert.equal(COURSE_QUALITY_PDF_RENDERER.engine,"pdfjs-dist");
  assert.equal(COURSE_QUALITY_PDF_RENDERER.useSystemFonts,false);
  assert.match(pdfRequire("@napi-rs/canvas/package.json").version,/^\d+\./u);
  assert.deepEqual(getCourseQualityPdfRendererIdentity(), {
    engine: "pdfjs-dist", version: require("pdfjs-dist/package.json").version,
    canvas: "@napi-rs/canvas", canvasVersion: pdfRequire("@napi-rs/canvas/package.json").version,
    standardFonts: "pdfjs-dist/standard_fonts", useSystemFonts: false, scaleTo: 1800, renderTimeoutMs: 120_000,
  });
  const [page]=await renderCoursePdfImages(f.path,1,f.directory,AbortSignal.timeout(20000));
  const bytes=await readFile(page.imagePath);
  if (process.env.PI_PDF_RENDER_TEST_OUTPUT) {
    await writeFile(join(process.env.PI_PDF_RENDER_TEST_OUTPUT,"symbol-fixture.pdf"),symbolPdf());
    await writeFile(join(process.env.PI_PDF_RENDER_TEST_OUTPUT,"symbol-fixture-pdfjs.png"),bytes);
  }
  assert.equal(page.imageSha256,sha(bytes));
  assert.equal(page.data,bytes.toString("base64"));
  assert.equal(bytes.readUInt32BE(16),1800);assert.equal(bytes.readUInt32BE(20),900);
  const {loadImage,createCanvas}=pdfRequire("@napi-rs/canvas");
  const image=await loadImage(bytes),canvas=createCanvas(1800,900),context=canvas.getContext("2d");context.drawImage(image,0,0);
  const pixels=context.getImageData(0,0,1800,900).data;
  const dark=(x,y)=>pixels[(y*1800+x)*4]<128;
  // µ has a descender below the baseline; ≈ has two separate parallel strokes.
  // The former broken renderer drew proportional / circled-plus instead.
  assert.ok(dark(205,620),"mu descender must be present");
  assert.ok(dark(650,430)&&dark(650,500),"approximately-equal must have two wave strokes");
  assert.ok(!dark(650,470),"approximately-equal must keep a clear gap between the strokes");
});

test("rejects wrong page counts and malformed PDFs without emitting a partial successful result",async t=>{
  const f=await fixture(t);
  await assert.rejects(renderCoursePdfImages(f.path,2,f.directory,AbortSignal.timeout(20000)),/page count/i);
  await writeFile(f.path,"not a PDF");
  await assert.rejects(renderCoursePdfImages(f.path,1,f.directory,AbortSignal.timeout(20000)),/PDF|document/i);
});

test("honors cancellation before loading and during a rendering operation",async t=>{
  const f=await fixture(t),controller=new AbortController();controller.abort(new Error("cancelled"));
  await assert.rejects(renderCoursePdfImages(f.path,1,f.directory,controller.signal),/cancelled/);
  const active=new AbortController();
  const operation=renderCoursePdfImages(f.path,1,f.directory,active.signal);
  setTimeout(()=>active.abort(new Error("active cancellation")),0);
  await assert.rejects(operation,error=>error.name==="AbortError"||error.message==="active cancellation");
});

