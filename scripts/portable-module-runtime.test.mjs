import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { stageCoursePdfRuntimeDependencies, assertPortableRuntimeExternalImports } from "./build-portable-module-runtime.mjs";

const root=resolve(import.meta.dirname,".."),web=join(root,"apps/pi-web"),require=createRequire(join(web,"package.json"));
const run=promisify(execFile),hash=bytes=>`sha256:${createHash("sha256").update(bytes).digest("hex")}`;
function symbolPdf(){
  const stream="BT /F1 48 Tf 20 35 Td (m \\273) Tj ET",bodies=["<< /Type /Catalog /Pages 2 0 R >>","<< /Type /Pages /Kids [3 0 R] /Count 1 >>","<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>","<< /Type /Font /Subtype /Type1 /BaseFont /Symbol >>",`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`];
  let text="%PDF-1.4\n";const offsets=[];for(const [index,body]of bodies.entries()){offsets.push(Buffer.byteLength(text));text+=`${index+1} 0 obj\n${body}\nendobj\n`;}
  const xref=Buffer.byteLength(text);return Buffer.from(text+`xref\n0 6\n0000000000 65535 f \n${offsets.map(offset=>`${String(offset).padStart(10,"0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

test("only the declared package-owned PDF.js import crosses the unchanged Host boundary",()=>{
  assert.doesNotThrow(()=>assertPortableRuntimeExternalImports("course-builder",["node:fs","pi-own-host:rpc-manager","@earendil-works/pi-coding-agent","pdfjs-dist/legacy/build/pdf.mjs"],true));
  for(const path of ["pdfjs-dist/other.mjs","@napi-rs/canvas","arbitrary-hyphenated-package","pi-own-host:unapproved"]){assert.throws(()=>assertPortableRuntimeExternalImports("course-builder",[path],true),/undeclared external/);}
  assert.throws(()=>assertPortableRuntimeExternalImports("study-research",["pdfjs-dist/legacy/build/pdf.mjs"],true),/undeclared external/);
  assert.throws(()=>assertPortableRuntimeExternalImports("course-builder",["pdfjs-dist/legacy/build/pdf.mjs"],false),/undeclared external/);
});

const supportedPdfHost = process.arch === "x64" && (process.platform === "win32"
  || (process.platform === "linux" && !!process.report.getReport().header.glibcVersionRuntime));
test("hash-pinned PDF runtime closure renders from declared files outside repository fallback paths",{skip:!supportedPdfHost},async t=>{
  const staging=await mkdtemp(join(tmpdir(),"portable-pdf-stage-")),isolated=await mkdtemp(join(tmpdir(),"portable-pdf-unpacked-"));
  t.after(async()=>{await rm(staging,{recursive:true,force:true});await rm(isolated,{recursive:true,force:true});});
  const closure=stageCoursePdfRuntimeDependencies(staging);
  const native = process.platform === "linux" ? "linux-x64-gnu" : "win32-x64-msvc";
  const canvas = `@napi-rs/canvas-${native}`;
  assert.deepEqual(closure.bundledDependencies.map(p=>[p.name,p.version]),[["pdfjs-dist","6.3.289"],["@napi-rs/canvas","1.0.10"],[canvas,"1.0.10"]]);
  const required = [
    "node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs", "node_modules/pdfjs-dist/standard_fonts/FoxitSymbol.pfb",
    "node_modules/pdfjs-dist/cmaps/Adobe-Japan1-UCS2.bcmap", "node_modules/pdfjs-dist/wasm/openjpeg.wasm",
    "node_modules/pdfjs-dist/iccs/CGATS001Compat-v2-micro.icc", "node_modules/@napi-rs/canvas/js-binding.js",
    `node_modules/${canvas}/skia.${native}.node`,
  ];
  if (process.platform === "win32") required.push(`node_modules/${canvas}/icudtl.dat`);
  for (const path of required) assert.ok(closure.files.some(f=>f.path===path),path);
  const entry=join(staging,"renderer-smoke.mjs");
  await build({absWorkingDir:web,entryPoints:[join(web,"lib/course-quality-pdf-render.ts")],outfile:entry,bundle:true,platform:"node",format:"esm",target:"node22",external:["pdfjs-dist/legacy/build/pdf.mjs"],logLevel:"silent"});
  const entryBytes=await readFile(entry),files=[...closure.files,{path:"renderer-smoke.mjs",bytes:entryBytes.length,contentHash:hash(entryBytes)}];
  for(const file of files){const source=join(staging,file.path),bytes=await readFile(source);assert.equal(bytes.length,file.bytes);assert.equal(hash(bytes),file.contentHash);await mkdir(dirname(join(isolated,file.path)),{recursive:true});await copyFile(source,join(isolated,file.path));}
  await writeFile(join(isolated,"symbol.pdf"),symbolPdf());
  const jitiRoot=dirname(require.resolve("jiti/package.json")),jitiEntry=join(jitiRoot,"lib/jiti-static.mjs");
  const child=`import assert from'node:assert/strict';import Module,{createRequire}from'node:module';import{readFile,writeFile}from'node:fs/promises';import{join,resolve,relative,isAbsolute}from'node:path';import{createJiti}from${JSON.stringify(pathToFileURL(jitiEntry).href)};
    const root=${JSON.stringify(isolated)},hostJiti=${JSON.stringify(jitiRoot)},inside=(base,path)=>{const r=relative(base,path);return r===''||r!=='..'&&!r.startsWith('..'+(process.platform==='win32'?'\\\\':'/'))&&!isAbsolute(r);};
    const original=Module._resolveFilename;Module._resolveFilename=function(request,...args){const result=original.call(this,request,...args);if(isAbsolute(result)&&!inside(root,result)&&!inside(hostJiti,result))throw Error('Repository/host dependency fallback forbidden: '+result);return result;};
    const importer=createJiti(import.meta.url,{tryNative:false,moduleCache:true,fsCache:false}),renderer=await importer.import(join(root,'renderer-smoke.mjs'));
    const pages=await renderer.renderCoursePdfImages(join(root,'symbol.pdf'),1,root,AbortSignal.timeout(20000));
    const local=createRequire(join(root,'renderer-smoke.mjs'));assert.equal(resolve(local.resolve('pdfjs-dist/package.json')),join(root,'node_modules/pdfjs-dist/package.json'));
    assert.throws(()=>local.resolve(${JSON.stringify(require.resolve("pdfjs-dist/package.json"))}),/fallback forbidden/);
    const canvas=local('@napi-rs/canvas'),image=await canvas.loadImage(await readFile(pages[0].imagePath)),target=canvas.createCanvas(1800,900),ctx=target.getContext('2d');ctx.drawImage(image,0,0);const p=ctx.getImageData(0,0,1800,900).data,dark=(x,y)=>p[(y*1800+x)*4]<128;assert(dark(205,620)&&dark(650,430)&&dark(650,500)&&!dark(650,470));
    const native=Object.keys(local.cache).filter(path=>path.endsWith('.node'));assert(native.length>0&&native.every(path=>inside(root,path)));console.log(JSON.stringify({renderer:renderer.getCourseQualityPdfRendererIdentity(),pageCount:pages.length,pngSha256:pages[0].imageSha256,native,isolatedRoot:root,repositoryFallback:false}));`;
  const output=await run(process.execPath,["--input-type=module","-e",child],{cwd:isolated,env:{...process.env,NODE_PATH:""},timeout:60000,maxBuffer:1024*1024});
  const receipt=JSON.parse(output.stdout.trim().split(/\r?\n/u).at(-1));assert.equal(receipt.pageCount,1);assert.equal(receipt.repositoryFallback,false);
  if(process.env.PI_PORTABLE_PDF_SMOKE_EVIDENCE){await mkdir(process.env.PI_PORTABLE_PDF_SMOKE_EVIDENCE,{recursive:true});await copyFile(join(isolated,"page-001.png"),join(process.env.PI_PORTABLE_PDF_SMOKE_EVIDENCE,"isolated-symbol.png"));await writeFile(join(process.env.PI_PORTABLE_PDF_SMOKE_EVIDENCE,"isolated-render-receipt.json"),JSON.stringify({...receipt,files:files.map(f=>({path:f.path,contentHash:f.contentHash,bytes:f.bytes})),stderr:output.stderr},null,2));}
});

test("native closure packaging does not claim unsupported platform qualification",()=>{
  for (const target of [{platform:"linux",arch:"arm64"},{platform:"darwin",arch:"x64"},
    {platform:process.platform==="linux"?"win32":"linux",arch:"x64"}]) {
    assert.throws(()=>stageCoursePdfRuntimeDependencies("unused",target),/win32.*x64.*linux.*glibc/);
  }
});

test("isolated CLI rejects destinations outside its dedicated artifact boundary before building",async()=>{
  await assert.rejects(run(process.execPath,[join(root,"scripts/build-portable-module-runtime.mjs"),"--output-root",root],{cwd:root,timeout:30000}),error=>/dedicated directory beneath \.artifacts/u.test(error.stderr));
});
