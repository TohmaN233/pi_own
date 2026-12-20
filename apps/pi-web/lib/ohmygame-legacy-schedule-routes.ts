import type { OhMyGameBindingRecord } from "./ohmygame-session-broker";

type RecordDto = { jobId?: string; state: string; [field: string]: unknown };
interface Page { sourcePresent: boolean | null; records: RecordDto[]; nextAfter?: number; sourceError?: unknown }
interface Migration {
  inspect(options: { projectId?: string; conversationId?: string; after?: number; limit?: number; includePrompts?: boolean }): Promise<Page>;
  migrate(options: { jobIds: string[] }): Promise<Page>;
  targets(jobIds: string[]): { sourcePresent: boolean; records: Array<{ jobId: string; projectId: string; conversationId?: string }> };
  close(): void;
}
export interface LegacyScheduleViewer {
  ownerSessionId: string;
  profileId: string;
  packageContentHash: string;
  assertCurrent(): void;
}
export interface LegacyScheduleRouteOptions {
  viewer: LegacyScheduleViewer;
  createMigration(callbacks: {
    findOwners(input: { projectId: string; conversationId: string }): Promise<OhMyGameBindingRecord[]>;
    authorizeView(input: { projectId?: string; conversationId?: string }): Promise<object>;
    authorizeOwner(input: { binding: OhMyGameBindingRecord; entry: { projectId: string; conversationId: string }; existingJob?: unknown }): Promise<unknown>;
    assertModeSelected(): void;
  }): Migration;
  listBindings(projectId: string): Promise<OhMyGameBindingRecord[]>;
  authorizeRead(binding: OhMyGameBindingRecord, options: { includePrompt: boolean }): Promise<{ prompt: boolean; authorizationRevision?: string; assertCurrent(): void }>;
  authorizeImport(binding: OhMyGameBindingRecord, existingJob?: unknown): Promise<unknown>;
  authorizeOwnerlessView?(input: { projectId: string; conversationId: string }): Promise<{ metadata: boolean; assertCurrent(): void }>;
  claimOwnerless?(input: { projectId: string; conversationId: string; jobId: string }): Promise<void>;
  withProjectFence<T>(projectId: string, work: () => Promise<T>): Promise<T>;
  afterImport(): Promise<void>;
  logger?(event: { event: string; error: string; jobIds?: readonly string[] }): void;
}

const invalid = (message: string) => Object.assign(new Error(message), { statusCode: 400, code: "LEGACY_SCHEDULE_REQUEST_INVALID" });
const denied = (cause: unknown) => Object.assign(new Error("Legacy schedule request authorization changed", { cause }), { statusCode: 403, code: "LEGACY_SCHEDULE_AUTHORIZATION_DENIED" });
export const legacyScheduleImportDenied = (message: string) => Object.assign(new Error(message), { code: "LEGACY_AUTHORIZATION_DENIED" });
const diagnostic = (error: unknown): string => error instanceof Error ? `${error.stack ?? error.message}${error.cause ? `\nCaused by: ${diagnostic(error.cause)}` : ""}` : String(error);
function assertAuthority(work: () => void): void {
  try { work(); }
  catch (error) {
    if (!(error instanceof Error) || error.constructor !== Error || (error as { code?: unknown }).code) throw error;
    throw denied(error);
  }
}
export { assertAuthority as assertLegacyScheduleAuthority };
const unavailable = () => ({ state: "authorization-denied", reason: "Task is unavailable or not authorized for this requester" });
const reasons: Record<string, string> = {
  "pending-authorization": "Task requires current Host authorization before migration",
  migrated: "Task retains its imported journal state; source was retained",
  "authorization-denied": "Task is unavailable or not authorized for this requester",
  "authorization-changed": "Task permissions changed; explicit rescheduling is required",
  "owner-unavailable": "The original owner or target is unavailable",
  "owner-unresolved": "No verified original owner is available",
  "owner-ambiguous": "The original owner cannot be determined uniquely",
  conflict: "The retained source conflicts with an existing task or binding",
  invalid: "The original task has unsupported or invalid fields",
  "source-changed": "The retained source changed; retry after inspection",
};
const publicPage = (page: Page) => ({ ...page, records: page.records.map((record) => ({ ...record, reason: reasons[record.state] ?? "Task could not be authorized" })),
  ...(page.sourceError ? { sourceError: { code: ["LEGACY_SOURCE_UNSAFE", "LEGACY_SOURCE_CHANGED", "LEGACY_SOURCE_INVALID"].includes(String((page.sourceError as { code?: unknown }).code)) ? (page.sourceError as { code: string }).code : "LEGACY_SOURCE_UNAVAILABLE", reason: "The retained task source is unavailable or invalid" } } : {}) });
const identity = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u0020]/u.test(value);
async function readSelection(request: Request): Promise<{ action: "migrate" | "claim"; ids: string[] }> {
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") throw invalid("Legacy migration requires application/json");
  const reader = request.body?.getReader();
  if (!reader) throw invalid("Legacy migration requires explicit task IDs");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      bytes += item.value.byteLength;
      if (bytes > 32 * 1024) { await reader.cancel(); throw invalid("Legacy migration request exceeds 32 KiB"); }
      chunks.push(item.value);
    }
  } finally { reader.releaseLock(); }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw invalid("Invalid legacy migration JSON"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("Legacy migration requires a JSON object");
  const keys = Object.keys(value);
  if (!Object.hasOwn(value, "jobIds") || keys.some((key) => key !== "jobIds" && key !== "action")) {
    throw invalid("Legacy migration accepts only jobIds and optional action");
  }
  const rawAction = Reflect.get(value, "action");
  if (rawAction !== undefined && rawAction !== "migrate" && rawAction !== "claim") {
    throw invalid("Unsupported legacy schedule action");
  }
  const ids = Reflect.get(value, "jobIds");
  if (!Array.isArray(ids) || ids.length !== 1 || !identity(ids[0])) throw invalid("Legacy migration requires exactly one task ID");
  return { action: rawAction === "claim" ? "claim" : "migrate", ids };
}

/** Host-only HTTP boundary. Neither owners nor package/permission pins come
 * from request fields. Unknown/unassigned records have no implicit view grant. */
export async function respondOhMyGameLegacySchedules(request: Request, options: LegacyScheduleRouteOptions, logicalUrl?: string): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  const { viewer } = options;
  const assertRequest = () => {
    if (request.signal.aborted) throw denied(request.signal.reason);
    assertAuthority(viewer.assertCurrent);
  };
  try {
    assertRequest();
    if (!["GET", "POST"].includes(request.method)) return Response.json({ error: "Legacy schedules support GET and POST", code: "LEGACY_SCHEDULE_METHOD_NOT_ALLOWED" }, { status: 405, headers: { ...headers, allow: "GET, POST" } });
    const url = new URL(logicalUrl ?? request.url, request.url);
    const allowed = new Set(request.method === "GET" ? ["projectId", "conversationId", "after", "limit", "includePrompts", "includeOwnerless", "sessionId"] : ["sessionId"]);
    for (const name of url.searchParams.keys()) if (!allowed.has(name) || url.searchParams.getAll(name).length !== 1) throw invalid("Unsupported or duplicate legacy schedule query");
    if (url.searchParams.has("sessionId") && url.searchParams.get("sessionId") !== viewer.ownerSessionId) throw invalid("Legacy route session differs from its authenticated requester");
    const controllers: Migration[] = [];
    const reads: Array<() => void> = [];
    let imported = false;
    let schedulerAttempted = false;
    const importedIds: string[] = [];
    const scheduleImported = async () => {
      schedulerAttempted = true;
      try { await options.afterImport(); return undefined; }
      catch (error) {
        options.logger?.({ event: "legacy-schedule-scheduler-unavailable", error: diagnostic(error), jobIds: importedIds });
        return { code: "LEGACY_SCHEDULE_SCHEDULER_UNAVAILABLE", reason: "Tasks were retained, but the scheduler did not confirm startup" };
      }
    };
    const makeController = (includePrompt: boolean, lockedProjectId?: string, includeOwnerless = false) => {
      const projects = new Map<string, Promise<OhMyGameBindingRecord[]>>();
      const bindings = (projectId: string) => {
        assertRequest();
        if (!projects.has(projectId)) projects.set(projectId, options.listBindings(projectId));
        return projects.get(projectId)!;
      };
      const own = (record: OhMyGameBindingRecord) => record.ownerSessionId === viewer.ownerSessionId && record.profileId === viewer.profileId && record.packageContentHash === viewer.packageContentHash;
      const controller = options.createMigration({
        assertModeSelected: assertRequest,
        async findOwners(input) { return (await bindings(input.projectId)).filter((record) => record.conversationId === input.conversationId); },
        async authorizeView(input) {
          if (!input.projectId || !input.conversationId) return { metadata: false };
          const matching = (await bindings(input.projectId)).filter((record) => record.conversationId === input.conversationId);
          const mine = matching.filter(own);
          if (mine.length === 1) {
            const permit = await options.authorizeRead(mine[0], { includePrompt });
            assertRequest(); assertAuthority(permit.assertCurrent); reads.push(() => assertAuthority(permit.assertCurrent));
            return { metadata: true, prompt: includePrompt && permit.prompt, ownerSessionId: viewer.ownerSessionId, authorizationRevision: permit.authorizationRevision };
          }
          if (matching.length === 0 && includeOwnerless && options.authorizeOwnerlessView) {
            const ownerless = await options.authorizeOwnerlessView({ projectId: input.projectId, conversationId: input.conversationId });
            assertRequest();
            if (!ownerless.metadata) return { metadata: false };
            assertAuthority(ownerless.assertCurrent);
            reads.push(() => assertAuthority(ownerless.assertCurrent));
            return { metadata: true, prompt: false };
          }
          return { metadata: false };
        },
        async authorizeOwner(input) {
          assertRequest();
          if (!own(input.binding)) throw legacyScheduleImportDenied("Legacy task is not owned by its authenticated requester");
          if (lockedProjectId !== input.binding.projectId) throw legacyScheduleImportDenied("Legacy task project changed before its ownership fence");
          const permit = await options.authorizeImport(input.binding, input.existingJob);
          assertRequest();
          return permit;
        },
      });
      controllers.push(controller);
      return controller;
    };
    try {
      if (request.method === "GET") {
        const result: { projectId?: string; conversationId?: string; after?: number; limit?: number; includePrompts: boolean } = { includePrompts: false };
        for (const key of ["projectId", "conversationId"] as const) if (url.searchParams.has(key)) {
          const value = url.searchParams.get(key); if (!identity(value)) throw invalid(`Invalid legacy ${key}`); result[key] = value;
        }
        for (const key of ["after", "limit"] as const) if (url.searchParams.has(key)) {
          const raw = url.searchParams.get(key)!;
          if (!/^-?\d+$/u.test(raw)) throw invalid(`Invalid legacy ${key}`);
          const value = Number(raw);
          if (!Number.isSafeInteger(value) || key === "after" && value < -1 || key === "limit" && (value < 1 || value > 100)) throw invalid(`Invalid legacy ${key}`);
          result[key] = value;
        }
        const prompt = url.searchParams.get("includePrompts");
        if (prompt !== null && !["0", "1"].includes(prompt)) throw invalid("Invalid legacy prompt projection");
        result.includePrompts = prompt === "1";
        const ownerlessFlag = url.searchParams.get("includeOwnerless");
        if (ownerlessFlag !== null && !["0", "1"].includes(ownerlessFlag)) throw invalid("Invalid legacy ownerless projection");
        const page = await makeController(result.includePrompts, undefined, ownerlessFlag === "1").inspect(result);
        assertRequest(); for (const assert of reads) assert();
        return Response.json(publicPage(page), { headers });
      }
      const selection = await readSelection(request), ids = selection.ids, records: RecordDto[] = [];
      const targets = makeController(false).targets(ids), groups = new Map<string, Array<{ jobId: string; conversationId?: string }>>(), observed = new Map<string, RecordDto>();
      let sourcePresent: boolean | null = targets.sourcePresent;
      for (const jobId of ids) {
        const target = targets.records.find((record) => record.jobId === jobId);
        if (!target) { observed.set(jobId, { jobId, ...unavailable() }); continue; }
        const grouped = groups.get(target.projectId) ?? []; grouped.push({ jobId, conversationId: target.conversationId }); groups.set(target.projectId, grouped);
      }
      for (const [projectId, items] of groups) {
        assertRequest();
        const jobIds = items.map((item) => item.jobId);
        // The project comes from the retained source, then owner/project are
        // reread under the broker's actual ownership fence before committing.
        const result = await options.withProjectFence(projectId, async () => {
          if (selection.action === "claim") {
            if (!options.claimOwnerless) return { sourcePresent, records: jobIds.map((id) => ({ jobId: id, ...unavailable() })) };
            for (const item of items) {
              if (!item.conversationId) return { sourcePresent, records: jobIds.map((id) => ({ jobId: id, ...unavailable() })) };
              const existing = (await options.listBindings(projectId)).filter((row) => row.conversationId === item.conversationId);
              if (existing.length > 0 && !existing.every((row) => row.ownerSessionId === viewer.ownerSessionId && row.profileId === viewer.profileId && row.packageContentHash === viewer.packageContentHash)) {
                return { sourcePresent, records: jobIds.map((id) => ({ jobId: id, ...unavailable() })) };
              }
              if (existing.length === 0) {
                try {
                  await options.claimOwnerless({ projectId, conversationId: item.conversationId, jobId: item.jobId });
                } catch (error) {
                  if ((error as { code?: unknown })?.code === "LEGACY_AUTHORIZATION_DENIED") {
                    return { sourcePresent, records: jobIds.map((id) => ({ jobId: id, ...unavailable() })) };
                  }
                  throw error;
                }
              }
            }
          }
          return makeController(false, projectId).migrate({ jobIds });
        });
        sourcePresent = result.sourcePresent;
        for (const jobId of jobIds) {
          const record = result.records.find((record) => record.jobId === jobId);
          observed.set(jobId, record ?? { jobId, ...unavailable() }); imported ||= record?.state === "migrated";
          if (record?.state === "migrated") importedIds.push(jobId);
        }
      }
      for (const jobId of ids) records.push(observed.get(jobId)!);
      assertRequest();
      for (const assert of reads) assert();
      const page = publicPage({ sourcePresent, records });
      if (imported) {
        const schedulerError = await scheduleImported();
        if (schedulerError) return Response.json({ ...page, schedulerError }, { headers });
      }
      return Response.json(page, { headers });
    } finally {
      if (imported && !schedulerAttempted) await scheduleImported();
      for (const controller of controllers) controller.close();
    }
  } catch (error) {
    const detail = error as { statusCode?: number; code?: string };
    const status = detail.statusCode === 400 && detail.code === "LEGACY_SCHEDULE_REQUEST_INVALID" ? 400 : detail.statusCode === 403 && detail.code === "LEGACY_SCHEDULE_AUTHORIZATION_DENIED" ? 403 : 500;
    options.logger?.({ event: status === 500 ? "legacy-schedule-route-failed" : "legacy-schedule-route-refused", error: diagnostic(error) });
    return Response.json({ error: status === 400 ? (error as Error).message : status === 403 ? "Legacy schedules are unavailable for this requester or mode snapshot" : "Legacy schedule processing failed internally; consult the Host diagnostic log",
      code: status === 400 ? "LEGACY_SCHEDULE_REQUEST_INVALID" : status === 403 ? "LEGACY_SCHEDULE_AUTHORIZATION_DENIED" : "LEGACY_SCHEDULE_INTERNAL_ERROR" }, { status, headers });
  }
}
