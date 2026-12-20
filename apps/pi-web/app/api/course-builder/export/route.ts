import { startupRouteRefusal } from "@/lib/startup-route-admission";
import { isApiRequestAllowed } from "@/lib/request-security";
import { courseBuilderInteractiveVisual, getCourseBuilderHost } from "@/lib/course-builder-service";
import { requireCourseBuilderWorkspace,builderString,builderError } from "@/lib/course-builder-request";
import { assignmentMarkdown } from "@/lib/course-builder-assignment-markdown";
export const runtime="nodejs";
export const dynamic="force-dynamic";

export async function GET(request:Request) {
  const startupRefusal = startupRouteRefusal("/api/course-builder"); if (startupRefusal) return startupRefusal;

 if(!isApiRequestAllowed(request))return Response.json({error:"Untrusted request"},{status:403});
 try {
  const q=new URL(request.url).searchParams,sid=builderString(q.get("sessionId")),id=builderString(q.get("id"));await requireCourseBuilderWorkspace(sid);
  const host=getCourseBuilderHost(),kind=q.get("kind");let bytes:Uint8Array|string,filename:string,type:string,disposition="attachment",interactiveVisual=false;
  if(kind==="pdf") {bytes=host.getCompiledPdf(sid,id);filename="deck.pdf";type="application/pdf";disposition=q.get("download")==="1"?"attachment":"inline";}
  else if(kind==="log") {bytes=host.getCompileLog(sid,id);filename="compile.log";type="text/plain";}
  else if(kind==="tex") {const d=host.getSnapshotForSession(sid)?.decks.find(d=>d.deckId===id);if(!d)throw new Error("No deck in this project");bytes=d.source;filename="deck.tex";type="text/plain";}
  else if(kind==="teacher-notes") {const notes=host.getTeacherNotes(sid,id);bytes=notes.source;filename="teacher-notes.tex";type="text/plain; charset=utf-8";}
  else if(kind==="teacher-notes-pdf") {bytes=host.getTeacherNotesPdf(sid,id);filename="teacher-notes.pdf";type="application/pdf";disposition=q.get("download")==="1"?"attachment":"inline";}
  else if(kind==="teacher-notes-log") {bytes=host.getTeacherNotesCompileLog(sid,id);filename="teacher-notes-compile.log";type="text/plain; charset=utf-8";}
  else if(kind==="visual") {const v=host.getSnapshotForSession(sid)?.visuals.find(v=>v.visualId===id);if(!v)throw new Error("No visual in this project");interactiveVisual=v.format==="interactive-html";bytes=interactiveVisual ? await courseBuilderInteractiveVisual(sid,id) : v.artifact?.html ?? (()=>{throw new Error("Visual artifact is unavailable")})();filename=interactiveVisual ? `${(v.title || "interactive-visual").replace(/[^\p{L}\p{N}_.-]+/gu,"-")}.html` : "visual.html";type="text/html; charset=utf-8";disposition="inline";}
  else if(kind==="assignment-student"||kind==="assignment-teacher") {const a=host.getAssignment(sid,id),project=host.getProjectForSession(sid);if(!project)throw new Error("No course project");bytes=assignmentMarkdown(a,kind==="assignment-teacher",project);filename=kind==="assignment-teacher"?"assignment-teacher.md":"assignment-student.md";type="text/markdown; charset=utf-8";disposition=q.get("download")==="1"?"attachment":"inline";}
  else if(kind==="material") {const material=host.getMaterial(sid,id);bytes=host.getMaterialBytes(sid,id);filename=material.name.replace(/[^\p{L}\p{N}._-]+/gu,"-");type="text/plain; charset=utf-8";disposition=q.get("download")==="1"?"attachment":"inline";}
  else throw new Error("Unknown export kind");
  return new Response(typeof bytes==="string"?bytes:new Uint8Array(bytes),{headers:{"content-type":type,"content-disposition":`${disposition}; filename="${filename}"`,"cache-control":"no-store","x-content-type-options":"nosniff",...(kind==="visual"?{"content-security-policy":interactiveVisual ? "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" : "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"}:{})}});
 }catch(e){return builderError(e);}
}
