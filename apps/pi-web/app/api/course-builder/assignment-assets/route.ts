import { startupRouteRefusal } from "@/lib/startup-route-admission";
import { isApiRequestAllowed } from "@/lib/request-security";
import { requireCourseBuilderWorkspace, builderError, builderString } from "@/lib/course-builder-request";
import {
	listAssignmentAssets,
	readAssignmentAssetBytes,
	readAssignmentDownload,
	readAssignmentSource,
	saveAssignmentSource,
} from "@/lib/course-builder-assignment-assets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const startupRefusal = startupRouteRefusal("/api/course-builder"); if (startupRefusal) return startupRefusal;

	if (!isApiRequestAllowed(request)) return Response.json({ error: "Untrusted request" }, { status: 403 });
	try {
		const query = new URL(request.url).searchParams;
		const sessionId = builderString(query.get("sessionId"));
		const assignmentId = builderString(query.get("assignmentId"));
		await requireCourseBuilderWorkspace(sessionId);
		const path = query.get("path");
		if (!path) return Response.json(await listAssignmentAssets(sessionId, assignmentId), { headers: { "cache-control": "no-store" } });
		const download = query.get("download") === "1";
		if (query.get("type") === "pdf" || download) {
			const bytes = download ? await readAssignmentDownload(sessionId, assignmentId, path) : await readAssignmentAssetBytes(sessionId, assignmentId, path);
			const filename = (path.split("/").at(-1) ?? "assignment").replace(/[^\p{L}\p{N}._-]+/gu, "-");
			const type = filename.toLowerCase().endsWith(".pdf") ? "application/pdf" : "text/plain; charset=utf-8";
			return new Response(new Uint8Array(bytes), { headers: { "content-type": type, "content-disposition": `${download ? "attachment" : "inline"}; filename="${filename}"`, "cache-control": "no-store", "x-content-type-options": "nosniff" } });
		}
		return Response.json(await readAssignmentSource(sessionId, assignmentId, path), { headers: { "cache-control": "no-store" } });
	} catch (error) {
		return builderError(error);
	}
}

export async function POST(request: Request) {
  const startupRefusal = startupRouteRefusal("/api/course-builder"); if (startupRefusal) return startupRefusal;

	if (!isApiRequestAllowed(request)) return Response.json({ error: "Untrusted request" }, { status: 403 });
	try {
		if (request.headers.get("x-course-builder-teacher") !== "1") return Response.json({ error: "Teacher workspace action required" }, { status: 403 });
		const body = await request.json() as Record<string, unknown>;
		const sessionId = builderString(body.sessionId);
		const assignmentId = builderString(body.assignmentId);
		const relativePath = builderString(body.path);
		if (typeof body.source !== "string") throw new Error("Assignment source must be text");
		const source = body.source;
		const expectedHash = builderString(body.expectedHash);
		if (body.compile !== undefined && typeof body.compile !== "boolean") throw new Error("compile must be boolean");
		await requireCourseBuilderWorkspace(sessionId, true);
		const saved = await saveAssignmentSource({ sessionId, assignmentId, relativePath, source, expectedHash, compile: body.compile === true });
		console.info("[course-builder] teacher saved Assignment source", { sessionId, assignmentId, relativePath, compiled: body.compile === true, compileSucceeded: saved.compile?.succeeded ?? null });
		return Response.json(saved, { headers: { "cache-control": "no-store" } });
	} catch (error) {
		return builderError(error);
	}
}
