import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { CourseBuilderError, type CourseBuilderHost, type CourseBuilderMaterial, type CourseBuilderMaterialInput } from "../../../packages/course-builder-host/src/index.ts";
import type { GeneratedAssetProvenance } from "./course-builder-generated-assets.ts";

export const COURSE_RMD_FIGURE_MANIFEST_VERSION = 1;
const MAX_FIGURES = 128;
const MAX_ASSET_BYTES = 64 * 1024 * 1024;
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;

/** Host-owned execution receipt, never inferred by scanning a figure directory. Hashes are bare SHA256. */
export interface CourseRmdFigureManifest {
  version: 1;
  projectId: string;
  lessonPlanId: string;
  executionId: string;
  sourcePath: string;
  sourceHash: string;
  figures: Array<{ path: string; sha256: string }>;
}

export interface CourseRmdFigureCaptureSpec {
  taskDirectory: string;
  manifestPath: string;
  sourcePath: string;
  sourceHash: string;
  executionId: string;
  projectId: string;
  lessonPlanId: string;
}

export interface ImportCourseRmdFiguresSpec extends CourseRmdFigureCaptureSpec {
  sessionId: string;
  expectedProjectRevision: number;
  assertActive?: () => void | Promise<void>;
}

export interface ImportedCourseRmdFigure {
  projectId: string;
  lessonPlanId: string;
  executionId: string;
  materialId: string;
  beamerPath: string;
  extension: "png" | "jpg" | "pdf";
  /** Native material content hash (sha256: prefix); source-code hash is in provenance. */
  sourceHash: string;
  provenance: GeneratedAssetProvenance;
  projectRevision: number;
  replay: boolean;
}

function fail(code: string, message: string): never { throw new CourseBuilderError(code, message); }
function text(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 32_768) fail("INVALID_INPUT", `${label} must be a non-empty bounded string`);
  return value;
}
function sha(value: Uint8Array | string): string { return createHash("sha256").update(value).digest("hex"); }
function hash(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) fail("INVALID_INPUT", `${label} must be a bare lowercase SHA256 hash`);
  return value;
}
function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
function absolute(root: string, path: string): string { return isAbsolute(path) ? resolve(path) : resolve(root, path); }
function slash(root: string, path: string): string { return relative(root, path).split(sep).join("/"); }
function validateSpec(spec: CourseRmdFigureCaptureSpec): void {
  for (const key of ["taskDirectory", "manifestPath", "sourcePath", "executionId", "projectId", "lessonPlanId"] as const) text(spec[key], key);
  hash(spec.sourceHash, "sourceHash");
  const root = resolve(spec.taskDirectory);
  for (const key of ["manifestPath", "sourcePath"] as const) {
    if (!inside(root, absolute(root, spec[key]))) fail("ASSET_PATH_ESCAPE", `${key} is outside the task directory`);
  }
}

/**
 * Install per-chunk wrappers, preserving source fig.process and plot-hook behavior.
 * fig.process observes each device's actual output; the plot hook also observes cached
 * figures. The successful-run suffix hashes exactly those files, without discovery.
 */
export function createCourseRmdFigureCapture(spec: CourseRmdFigureCaptureSpec): { prefix: string; suffix: string } {
  validateSpec(spec);
  const root = resolve(spec.taskDirectory);
  const q = (value: string): string => JSON.stringify(value.replaceAll("\\", "/"));
  const source = absolute(root, spec.sourcePath);
  const prefix = `
stopifnot(requireNamespace("knitr",quietly=TRUE), requireNamespace("jsonlite",quietly=TRUE), requireNamespace("digest",quietly=TRUE))
.course_rmd_figures <- new.env(parent=baseenv())
.course_rmd_figures$paths <- character()
.course_rmd_figures$record <- function(paths) {
  for (path in paths) {
    if (!is.character(path) || length(path) != 1L || !nzchar(path)) stop("Invalid knitr figure path")
    .course_rmd_figures$paths <- unique(c(.course_rmd_figures$paths, normalizePath(path,winslash="/",mustWork=TRUE)))
  }
  invisible(NULL)
}
stopifnot(identical(digest::digest(file=${q(source)},algo="sha256"),${q(spec.sourceHash)}))
knitr::opts_chunk$set(.courseRmdFigureCapture=TRUE)
knitr::opts_hooks$set(.courseRmdFigureCapture=function(options) {
  process <- options$fig.process
  options$fig.process <- local({ original <- process; function(path, ...) {
    result <- if (is.null(original)) path else original(path, ...)
    .course_rmd_figures$record(result)
    result
  }})
  hook <- knitr::knit_hooks$get("plot")
  if (!isTRUE(attr(hook,"course_rmd_figure_capture"))) {
    wrapped <- local({ original <- hook; function(x, options) {
      result <- original(x, options)
      .course_rmd_figures$record(x)
      result
    }})
    attr(wrapped,"course_rmd_figure_capture") <- TRUE
    knitr::knit_hooks$set(plot=wrapped)
  }
  options
})
`;
  const suffix = `
stopifnot(identical(digest::digest(file=${q(source)},algo="sha256"),${q(spec.sourceHash)}))
.course_rmd_manifest <- list(version=1L,projectId=${q(spec.projectId)},lessonPlanId=${q(spec.lessonPlanId)},executionId=${q(spec.executionId)},sourcePath=${q(source)},sourceHash=${q(spec.sourceHash)},figures=lapply(.course_rmd_figures$paths,function(path) list(path=path,sha256=digest::digest(file=path,algo="sha256"))))
jsonlite::write_json(.course_rmd_manifest,${q(absolute(root, spec.manifestPath))},auto_unbox=TRUE,pretty=TRUE)
`;
  return { prefix, suffix };
}

async function owned(root: string, input: string, label: string, limit: number): Promise<{ path: string; bytes: Uint8Array }> {
  const lexical = absolute(root, text(input, label));
  if (!inside(root, lexical)) fail("ASSET_PATH_ESCAPE", `${label} is outside the task directory`);
  const path = await realpath(lexical);
  if (!inside(root, path)) fail("ASSET_PATH_ESCAPE", `${label} escaped the task directory`);
  const info = await stat(path);
  if (!info.isFile()) fail("ASSET_NOT_FILE", `${label} must be a file`);
  if (info.size > limit) fail("ASSET_TOO_LARGE", `${label} exceeds its read budget`);
  const bytes = new Uint8Array(await readFile(path));
  if (bytes.byteLength > limit) fail("ASSET_TOO_LARGE", `${label} exceeds its read budget`);
  return { path, bytes };
}

function extension(bytes: Uint8Array): "png" | "jpg" | "pdf" {
  if (bytes.length >= 8 && [137,80,78,71,13,10,26,10].every((byte,index)=>bytes[index]===byte)) return "png";
  if (bytes.length >= 3 && bytes[0]===255 && bytes[1]===216 && bytes[2]===255) return "jpg";
  if (bytes.length >= 5 && Buffer.from(bytes.subarray(0,5)).toString("ascii")==="%PDF-") return "pdf";
  return fail("UNSUPPORTED_ASSET", "R Markdown figure must contain PNG, JPEG, or PDF bytes");
}

/** Import only an exact successful execution's declared figures; one atomic Host batch. */
export async function importCourseRmdFigures(host: CourseBuilderHost, spec: ImportCourseRmdFiguresSpec): Promise<ImportedCourseRmdFigure[]> {
  validateSpec(spec);
  text(spec.sessionId, "sessionId");
  if (!Number.isSafeInteger(spec.expectedProjectRevision) || spec.expectedProjectRevision < 0) fail("INVALID_INPUT", "expectedProjectRevision must be a non-negative integer");
  if (spec.assertActive !== undefined && typeof spec.assertActive !== "function") fail("INVALID_INPUT", "assertActive must be a function");
  const root = await realpath(spec.taskDirectory);
  if (!(await stat(root)).isDirectory()) fail("INVALID_INPUT", "taskDirectory must be a directory");
  const assertBinding = () => {
    const project = host.getProjectForSession(spec.sessionId);
    if (!project || project.projectId !== spec.projectId) fail("PROJECT_BINDING_REQUIRED", "R Markdown project binding changed or mismatched");
    if (host.getAgentAssignmentScope(spec.sessionId) !== null) fail("MATERIAL_SCOPE_MISMATCH", "Assignment-scoped computations cannot import course figures");
    const snapshot = host.getSnapshotForSession(spec.sessionId);
    if (!snapshot?.lessonPlans.some(lesson=>lesson.lessonPlanId===spec.lessonPlanId && lesson.projectId===spec.projectId)) fail("LESSON_PLAN_NOT_FOUND", "R Markdown lesson is unavailable in this project");
    return snapshot;
  };
  assertBinding();
  const source = await owned(root, spec.sourcePath, "R Markdown source", MAX_SOURCE_BYTES);
  if (sha(source.bytes) !== spec.sourceHash) fail("SOURCE_HASH_MISMATCH", "R Markdown source hash changed");
  const manifestFile = await owned(root, spec.manifestPath, "R Markdown figure manifest", MAX_MANIFEST_BYTES);
  const manifest: unknown = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(manifestFile.bytes));
  if (!manifest || typeof manifest!=="object" || Array.isArray(manifest)) fail("INVALID_MANIFEST", "R Markdown figure manifest must be an object");
  const value = manifest as Record<string, unknown>;
  if (value.version!==COURSE_RMD_FIGURE_MANIFEST_VERSION) fail("INVALID_MANIFEST", "Unsupported R Markdown figure manifest version");
  for (const key of ["projectId", "lessonPlanId", "executionId", "sourceHash"] as const) {
    if (value[key]!==spec[key]) fail("MANIFEST_BINDING_MISMATCH", `R Markdown figure manifest ${key} does not match this execution`);
  }
  const manifestSource = await owned(root, text(value.sourcePath,"manifest.sourcePath"), "Manifest source", MAX_SOURCE_BYTES);
  if (manifestSource.path!==source.path || sha(manifestSource.bytes)!==spec.sourceHash) fail("SOURCE_HASH_MISMATCH", "Manifest source differs from the executed source");
  if (!Array.isArray(value.figures) || value.figures.length>MAX_FIGURES) fail("INVALID_MANIFEST", `R Markdown figure manifest must declare at most ${MAX_FIGURES} figures`);
  const prepared: Array<{ input: CourseBuilderMaterialInput; extension: "png"|"jpg"|"pdf"; assetHash: string; provenance: GeneratedAssetProvenance; identity: string }> = [];
  const paths = new Set<string>();
  for (const entry of value.figures) {
    if (!entry || typeof entry!=="object" || Array.isArray(entry)) fail("INVALID_MANIFEST", "R Markdown figure entry must be an object");
    const figure = entry as Record<string,unknown>;
    const expectedHash = hash(figure.sha256,"figure.sha256");
    const file = await owned(root,text(figure.path,"figure.path"),"R Markdown figure",MAX_ASSET_BYTES);
    const assetHash = sha(file.bytes);
    if (assetHash!==expectedHash) fail("ASSET_HASH_MISMATCH", `R Markdown figure hash changed: ${slash(root,file.path)}`);
    if (paths.has(file.path)) fail("INVALID_MANIFEST", "R Markdown figure manifest repeats a path");
    paths.add(file.path);
    const ext = extension(file.bytes);
    const provenance: GeneratedAssetProvenance = {assetPath:file.path,assetRelativePath:slash(root,file.path),sourcePath:source.path,sourceRelativePath:slash(root,source.path),sourceHash:`sha256:${spec.sourceHash}`};
    // Stable across replay and executions of the same source/path/bytes. A fresh
    // source or changed figure produces a different durable material identity.
    const identity = sha(JSON.stringify([spec.projectId,spec.lessonPlanId,spec.sourceHash,provenance.sourceRelativePath,provenance.assetRelativePath,assetHash]));
    prepared.push({identity,extension:ext,assetHash,provenance,input:{name:`generated-rmd-${identity}.${ext}`,kind:"asset",sourceBytes:file.bytes,extractedText:"",metadata:{storage:"generated",materialScope:"course",generatedAsset:true,generatedAssetVersion:1,lessonPlanId:spec.lessonPlanId,purpose:"Figure produced by executed course R Markdown",assetPath:file.path,assetRelativePath:provenance.assetRelativePath,sourcePath:source.path,sourceRelativePath:provenance.sourceRelativePath,sourceHash:provenance.sourceHash,provenance:{...provenance,executionId:spec.executionId,origin:"course-workflow-rmd",figureIdentity:identity}}}});
  }
  await spec.assertActive?.();
  if (sha((await owned(root, spec.sourcePath, "R Markdown source", MAX_SOURCE_BYTES)).bytes) !== spec.sourceHash) fail("SOURCE_HASH_MISMATCH", "R Markdown source changed before figure import");
  // Keep the final binding check adjacent to the synchronous Host mutation.
  const snapshot = assertBinding();
  const replay = prepared.map(item=>snapshot.materials.find(material=>{
    const provenance = material.metadata.provenance;
    return material.kind==="asset" && material.sourceHash===`sha256:${item.assetHash}` && material.metadata.storage==="generated" && material.metadata.generatedAsset===true && material.metadata.lessonPlanId===spec.lessonPlanId && provenance && typeof provenance==="object" && !Array.isArray(provenance) && provenance.figureIdentity===item.identity;
  }));
  const missing = prepared.filter((_,index)=>!replay[index]);
  if (missing.length && snapshot.project.revision!==spec.expectedProjectRevision) fail("REVISION_CONFLICT", `Expected project revision ${spec.expectedProjectRevision}, actual ${snapshot.project.revision}`);
  const imported = missing.length ? host.importMaterials(spec.sessionId,missing.map(item=>item.input),spec.expectedProjectRevision) : [];
  const importedByName = new Map(imported.map(material=>[material.name,material]));
  const projectRevision = host.getProject(spec.projectId).revision;
  const results = prepared.map((item,index): ImportedCourseRmdFigure => {
    const material: CourseBuilderMaterial | undefined = replay[index] ?? importedByName.get(item.input.name);
    if (!material) fail("CORRUPT_STATE", "Host omitted an imported R Markdown figure");
    return {projectId:spec.projectId,lessonPlanId:spec.lessonPlanId,executionId:spec.executionId,materialId:material.materialId,beamerPath:`assets/${material.materialId}.${item.extension}`,extension:item.extension,sourceHash:material.sourceHash,provenance:item.provenance,projectRevision,replay:!!replay[index]};
  });
  console.info("[course-workflow] R Markdown figures verified", {projectId:spec.projectId,lessonPlanId:spec.lessonPlanId,executionId:spec.executionId,sourceHash:spec.sourceHash,figures:results.map(result=>({materialId:result.materialId,sourceHash:result.sourceHash,replay:result.replay})),projectRevision});
  return results;
}
