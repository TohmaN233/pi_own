import { assertPortableRouteSession, startupRouteRefusal } from "@/lib/startup-route-admission";
import { allowFileRoot } from "@/lib/file-access";
import { randomUUID } from "node:crypto";
import { assertCourseBuilderSession } from "@/lib/course-builder-service";
import { builderError, builderString, readCourseBuilderJson } from "@/lib/course-builder-request";
import { activateGenericModePack, getGenericModePackStatus } from "@/lib/rpc-manager";
import { isApiRequestAllowed } from "@/lib/request-security";
import { COURSE_BUILDER_DRAFT } from "@/lib/course-builder-pack";
import { isCourseBuilderSnapshot } from "@/lib/course-builder-mode";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type ReadyCourseSession = { sourceSessionId: string; sessionId: string; resourceSnapshotId: string; verified: true };
declare global { var __piCourseBuilderRuntimeStarts: Map<string, Promise<ReadyCourseSession>> | undefined; }

/** Join only identical Course Builder restores. Other mode transitions retain their own admission lock. */
function ensureCourseBuilderSession(sourceSessionId: string): Promise<ReadyCourseSession> {
	const pending = globalThis.__piCourseBuilderRuntimeStarts ??= new Map();
	const existing = pending.get(sourceSessionId);
	if (existing) return existing;
	const operation = (async (): Promise<ReadyCourseSession> => {
		assertCourseBuilderSession(sourceSessionId);
		const source = await getGenericModePackStatus(sourceSessionId);
		const cwd = source.runtime.cwd;
		if (!cwd) throw new Error("The original Pi session has no working directory");
		const activeSnapshot = source.runtime.binding?.snapshot;
		const upToDate = activeSnapshot && (activeSnapshot.packageContentHash || activeSnapshot.profileId !== "course-builder" || activeSnapshot.profileRevision >= COURSE_BUILDER_DRAFT.revision);
		const ready = source.runtime.live && source.runtime.verified && !!activeSnapshot && isCourseBuilderSnapshot(activeSnapshot) && upToDate;
		if (!ready && source.runtime.busy) throw new Error("Pi 正在处理消息，请等待当前回复完成。");
		const current = ready
			? source.runtime
			: (await activateGenericModePack({
				sessionId: sourceSessionId,
				modePackId: activeSnapshot && isCourseBuilderSnapshot(activeSnapshot) ? activeSnapshot.profileId : "course-builder",
				expectedSnapshotId: source.runtime.binding?.snapshot.resourceSnapshotId ?? null,
				idempotencyKey: randomUUID(),
			})).runtime;
		allowFileRoot(cwd);
		if (!current.verified || !current.binding?.snapshot || !isCourseBuilderSnapshot(current.binding.snapshot)) {
			throw new Error(current.diagnostic ?? "The Course Builder runtime failed verification");
		}
		const resourceSnapshotId = current.binding.snapshot.resourceSnapshotId;
		console.info(`[course-builder] activated existing session ${sourceSessionId}; snapshot ${resourceSnapshotId}`);
		return { sourceSessionId, sessionId: sourceSessionId, resourceSnapshotId, verified: true };
	})();
	pending.set(sourceSessionId, operation);
	const clear = () => { if (pending.get(sourceSessionId) === operation) pending.delete(sourceSessionId); };
	void operation.then(clear, clear);
	return operation;
}

export async function POST(request: Request) {
  const startupRefusal = startupRouteRefusal("/api/course-builder"); if (startupRefusal) return startupRefusal;

	if (!isApiRequestAllowed(request)) return Response.json({ error: "Untrusted request" }, { status: 403 });
	try {
		const body = await readCourseBuilderJson(request);
		const sourceSessionId = builderString(body.sourceSessionId);
		assertPortableRouteSession(sourceSessionId);
		return Response.json(await ensureCourseBuilderSession(sourceSessionId));
	} catch (error) {
		console.error("[course-builder] failed to activate the existing teacher session", error);
		return builderError(error);
	}
}
