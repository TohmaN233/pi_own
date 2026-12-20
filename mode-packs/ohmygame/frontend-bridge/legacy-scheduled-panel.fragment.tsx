// This fragment is compiled into each pinned upstream overview. The two
// overviews already import useEffect, useRef and useState from their own React.
type PiOwnLegacyRecord = {
  index: number;
  state: string;
  jobId?: string;
  legacyId?: string;
  projectId?: string;
  conversationId?: string;
  jobState?: string;
  at?: number;
};
type PiOwnLegacyPage = {
  sourcePresent: boolean | null;
  records: PiOwnLegacyRecord[];
  nextAfter?: number;
  sourceErrorCode?: string;
  cursor: number;
  previous: number[];
};

const PI_OWN_LEGACY_ENDPOINT = "/api/ohmygame/gateway/__pi-own/legacy-scheduled-messages";
const PI_OWN_LEGACY_PROJECTS_ENDPOINT = "/api/ohmygame/gateway/__pi-own/legacy-projects";
type PiOwnLegacyProjectItem = { projectId: string; workspacePath: string; name: string; claimStatus: string };
const PI_OWN_LEGACY_TEXT = {
  en: {
    title: "Previous scheduled messages", loaded: "shown", explanation: "Migration imports these tasks; overdue tasks will not be sent automatically.",
    project: "Project", conversation: "Conversation", time: "Scheduled for", task: "Task", migrate: "Migrate", claim: "Claim & migrate",
    inspectUnassigned: "Include unassigned pre-Host tasks", hideUnassigned: "Hide unassigned pre-Host tasks",
    discoverProjects: "Discover unclaimed projects", claimProject: "Claim project", projectClaimed: "Project claimed. Refresh Home to open it.", noLegacyProjects: "No unclaimed local projects found.",
    loading: "Working…", retry: "Retry", previous: "Previous page", next: "Next page", empty: "No previous scheduled tasks are available for this session.",
    readError: "Could not load scheduled messages.", migrateError: "Migration could not be confirmed. Refresh before trying again.",
    forbidden: "Access to these scheduled messages has changed. Reopen this mode and retry.",
    sourceError: "The previous task source could not be read.", badResponse: "The server returned an invalid response.",
    migrated: "Task imported. This does not mean it was sent.", schedulerError: "The task was retained, but the scheduler did not confirm startup.",
    jobState: "Task status", unknown: "The task needs review.",
    states: {
      "pending-authorization": "Ready to request migration.", "authorization-denied": "Authorization was denied. Check permissions, then retry.",
      "authorization-changed": "Permissions changed. Create a new scheduled task.", conflict: "The saved task conflicts with its previous record. Create a new scheduled task.",
      "owner-unavailable": "The original conversation is unavailable.", "owner-unresolved": "The original owner could not be established.",
      "owner-ambiguous": "The original owner is ambiguous.", invalid: "The previous record is invalid.",
      "source-changed": "The previous source changed. Refresh before trying again.", migrated: "Imported.",
    },
    jobs: { pending: "Pending", missed: "Missed", accepted: "Accepted", completed: "Completed", cancelled: "Cancelled", failed: "Failed" },
  },
  zh: {
    title: "之前的定时消息", loaded: "条已显示", explanation: "迁移会导入任务；已过期的任务不会自动补发。",
    project: "项目", conversation: "对话", time: "计划时间", task: "任务", migrate: "迁移", claim: "认领并迁移",
    inspectUnassigned: "显示未绑定旧任务", hideUnassigned: "隐藏未绑定旧任务",
    discoverProjects: "扫描未认领旧项目", claimProject: "认领项目", projectClaimed: "项目已认领，刷新首页即可打开。", noLegacyProjects: "未发现可认领的本地旧项目。",
    loading: "处理中…", retry: "重试", previous: "上一页", next: "下一页", empty: "当前会话没有可显示的旧定时任务。",
    readError: "无法加载之前的定时消息。", migrateError: "无法确认迁移结果，请刷新后再重试。",
    forbidden: "定时消息的访问权限已变化，请重新打开模式后重试。",
    sourceError: "无法读取之前的任务记录。", badResponse: "服务器返回的数据不符合预期。",
    migrated: "任务已导入，这不代表消息已经发送。", schedulerError: "任务已保留，但未能确认定时器启动。",
    jobState: "任务状态", unknown: "此任务需要检查。",
    states: {
      "pending-authorization": "可以申请迁移。", "authorization-denied": "授权未通过，请检查权限后重试。",
      "authorization-changed": "权限已变化，请重新创建定时任务。", conflict: "已保存任务与原记录冲突，请重新创建定时任务。",
      "owner-unavailable": "原对话当前不可用。", "owner-unresolved": "无法确认原所有者。",
      "owner-ambiguous": "原所有者不唯一。", invalid: "原任务记录无效。",
      "source-changed": "原任务记录已变化，请刷新后重试。", migrated: "已导入。",
    },
    jobs: { pending: "等待执行", missed: "已过期", accepted: "已接收", completed: "已完成", cancelled: "已取消", failed: "失败" },
  },
} as const;

class PiOwnLegacyHttpError extends Error {
  constructor(readonly status: number) { super(`HTTP ${status}`); }
}
class PiOwnLegacyResponseError extends Error {}

function piOwnLegacySafeText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 512 ? value : undefined;
}

function piOwnLegacySafeCode(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,79}$/u.test(value) ? value : undefined;
}

function piOwnLegacyPage(value: unknown, cursor: number, previous: number[]): PiOwnLegacyPage {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PiOwnLegacyResponseError("Invalid legacy schedule page");
  const page = value as Record<string, unknown>;
  if (![true, false, null].includes(page.sourcePresent as boolean | null) || !Array.isArray(page.records) || page.records.length > 100) {
    throw new PiOwnLegacyResponseError("Invalid legacy schedule page");
  }
  const records: PiOwnLegacyRecord[] = page.records.map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new PiOwnLegacyResponseError("Invalid legacy schedule record");
    const row = value as Record<string, unknown>;
    if (!Number.isSafeInteger(row.index) || (row.index as number) <= cursor || !piOwnLegacySafeText(row.state)) throw new PiOwnLegacyResponseError("Invalid legacy schedule record");
    const at = Number.isSafeInteger(row.at) && (row.at as number) >= 0 && (row.at as number) <= 8_640_000_000_000_000 ? row.at as number : undefined;
    return { index: row.index as number, state: row.state as string, at,
      jobId: piOwnLegacySafeText(row.jobId), legacyId: piOwnLegacySafeText(row.legacyId),
      projectId: piOwnLegacySafeText(row.projectId), conversationId: piOwnLegacySafeText(row.conversationId),
      jobState: piOwnLegacySafeText(row.jobState) };
  });
  if (records.some((record, index) => index > 0 && records[index - 1]!.index >= record.index)) throw new PiOwnLegacyResponseError("Invalid legacy schedule order");
  const nextAfter = page.nextAfter;
  if (nextAfter !== undefined && (!Number.isSafeInteger(nextAfter) || !records.length || nextAfter !== records.at(-1)!.index)) {
    throw new PiOwnLegacyResponseError("Invalid legacy schedule cursor");
  }
  const sourceError = page.sourceError;
  const sourceErrorCode = sourceError && typeof sourceError === "object" && !Array.isArray(sourceError)
    ? piOwnLegacySafeCode((sourceError as Record<string, unknown>).code) ?? "LEGACY_SOURCE_UNAVAILABLE"
    : undefined;
  return { sourcePresent: page.sourcePresent as boolean | null, records, nextAfter: nextAfter as number | undefined, sourceErrorCode, cursor, previous };
}

async function piOwnLegacyRequest(url: string, options: RequestInit): Promise<unknown> {
  const response = await fetch(url, { ...options, cache: "no-store" });
  if (!response.ok) throw new PiOwnLegacyHttpError(response.status);
  try { return await response.json(); }
  catch (error) {
    if (options.signal?.aborted) throw error;
    throw new PiOwnLegacyResponseError("Invalid legacy schedule JSON", { cause: error });
  }
}

function PiOwnLegacyScheduledPanel({ generation }: { generation: number }) {
  const text = document.documentElement.lang.toLowerCase().startsWith("zh") ? PI_OWN_LEGACY_TEXT.zh : PI_OWN_LEGACY_TEXT.en;
  const [openedGeneration, setOpenedGeneration] = useState<number | null>(null);
  const expanded = openedGeneration === generation;
  const [page, setPage] = useState<PiOwnLegacyPage | null>(null);
  const [legacyProjects, setLegacyProjects] = useState<PiOwnLegacyProjectItem[] | null>(null);
  const [includeOwnerless, setIncludeOwnerless] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const active = useRef<AbortController | null>(null);

  function clear() {
    const controller = active.current;
    active.current = null;
    controller?.abort();
    setPage(null);
    setLegacyProjects(null);
    setBusy(false);
    setError("");
    setNotice("");
  }

  async function load(cursor: number, previous: number[], signal: AbortSignal, withOwnerless = includeOwnerless) {
    const params = new URLSearchParams({ limit: "100" });
    if (cursor >= 0) params.set("after", String(cursor));
    if (withOwnerless) params.set("includeOwnerless", "1");
    const result = await piOwnLegacyRequest(`${PI_OWN_LEGACY_ENDPOINT}?${params}`, { signal });
    if (!signal.aborted) setPage(piOwnLegacyPage(result, cursor, previous));
  }

  async function run(kind: "read" | "migrate", work: (signal: AbortSignal) => Promise<void>) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError("");
    try {
      await work(controller.signal);
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (failure instanceof PiOwnLegacyHttpError && (failure.status === 401 || failure.status === 403)) {
          setPage(null);
          setNotice("");
          setError(text.forbidden);
        } else {
          const suffix = failure instanceof PiOwnLegacyHttpError ? ` (HTTP ${failure.status})`
            : failure instanceof PiOwnLegacyResponseError ? ` ${text.badResponse}` : "";
          setError((kind === "migrate" ? text.migrateError : text.readError) + suffix);
        }
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  }

  useEffect(() => {
    if (!expanded) {
      clear();
      if (openedGeneration !== null) setOpenedGeneration(null);
      return;
    }
    void run("read", (signal) => load(-1, [], signal));
    return () => { active.current?.abort(); active.current = null; };
  }, [expanded, generation]);

  const refresh = () => { setNotice(""); void run("read", (signal) => load(-1, [], signal)); };
  const toggleOwnerless = () => {
    const next = !includeOwnerless;
    setIncludeOwnerless(next);
    setNotice("");
    void run("read", (signal) => load(-1, [], signal, next));
  };
  const discoverProjects = () => {
    setNotice("");
    void run("read", async (signal) => {
      const res = await piOwnLegacyRequest(`${PI_OWN_LEGACY_PROJECTS_ENDPOINT}?limit=50`, { signal }) as { candidates?: unknown[] };
      const items = Array.isArray(res?.candidates) ? res.candidates.flatMap((raw) => {
        if (!raw || typeof raw !== "object") return [];
        const r = raw as Record<string, unknown>;
        const projectId = piOwnLegacySafeText(r.projectId);
        const name = piOwnLegacySafeText(r.name) ?? projectId;
        const workspacePath = piOwnLegacySafeText(r.workspacePath) ?? "";
        const claimStatus = piOwnLegacySafeText(r.claimStatus) ?? "awaiting-approval";
        return projectId && name ? [{ projectId, name, workspacePath, claimStatus }] : [];
      }) : [];
      if (!signal.aborted) {
        setLegacyProjects(items);
        if (!items.length) setNotice(text.noLegacyProjects);
      }
    });
  };
  const claimLegacyProjectItem = (projectId: string) => {
    setNotice("");
    void run("migrate", async (signal) => {
      await piOwnLegacyRequest(`${PI_OWN_LEGACY_PROJECTS_ENDPOINT}/${encodeURIComponent(projectId)}/claim`, {
        method: "POST",
        signal,
      });
      if (!signal.aborted) {
        setLegacyProjects((prev) => prev ? prev.filter((item) => item.projectId !== projectId) : prev);
        setNotice(text.projectClaimed);
      }
    });
  };
  const migrate = (record: PiOwnLegacyRecord, claim = false) => {
    if (!record.jobId || !page) return;
    setNotice("");
    void run("migrate", async (signal) => {
      const result = await piOwnLegacyRequest(PI_OWN_LEGACY_ENDPOINT, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(claim ? { action: "claim", jobIds: [record.jobId] } : { jobIds: [record.jobId] }), signal,
      });
      if (!result || typeof result !== "object" || Array.isArray(result)) throw new PiOwnLegacyResponseError("Invalid legacy migration result");
      const reply = result as Record<string, unknown>;
      if (!Array.isArray(reply.records) || reply.records.length !== 1) throw new PiOwnLegacyResponseError("Invalid legacy migration result");
      const outcome = reply.records[0] as Record<string, unknown> | null;
      if (!outcome || outcome.jobId !== record.jobId || !piOwnLegacySafeText(outcome.state)) throw new PiOwnLegacyResponseError("Invalid legacy migration result");
      if (signal.aborted) return;
      const state = outcome.state as keyof typeof text.states;
      const message = state === "migrated" ? text.migrated : (text.states[state] ?? text.unknown);
      setNotice(reply.schedulerError ? `${message} ${text.schedulerError}` : message);
      await load(page.cursor, page.previous, signal);
    });
  };

  return (
    <section className="pi-own-legacy" aria-label={text.title}>
      <button type="button" className="pi-own-legacy-toggle" aria-expanded={expanded} onClick={() => {
        if (expanded) { clear(); setOpenedGeneration(null); }
        else setOpenedGeneration(generation);
      }}>
        <strong>{text.title}</strong>{expanded && page?.records.length ? <span>{page.records.length} {text.loaded}</span> : null}
      </button>
      {expanded ? <div className="pi-own-legacy-content">
        <p>{text.explanation}</p>
        {page && !page.records.length && !page.sourceErrorCode ? <p>{text.empty}</p> : null}
        {page?.records.length ? <ul>
          {page.records.map((record) => {
            const state = record.state as keyof typeof text.states;
            const jobState = record.jobState as keyof typeof text.jobs;
            const when = record.at === undefined ? undefined : new Date(record.at);
            const identifier = record.legacyId ?? record.conversationId ?? String(record.index + 1);
            const canMigrate = !!record.jobId && (state === "pending-authorization" || state === "authorization-denied");
            const canClaim = !!record.jobId && state === "owner-unresolved";
            return <li key={record.index}>
              <div className="pi-own-legacy-item">
                <div>
                  <strong>{text.task} {identifier}</strong>
                  {record.projectId ? <span>{text.project}: {record.projectId}</span> : null}
                  {record.conversationId ? <span>{text.conversation}: {record.conversationId}</span> : null}
                  {when ? <span>{text.time}: <time dateTime={when.toISOString()}>{when.toLocaleString()}</time></span> : null}
                  <span>{text.states[state] ?? text.unknown}</span>
                  {record.jobState ? <span>{text.jobState}: {text.jobs[jobState] ?? text.unknown}</span> : null}
                </div>
                {canMigrate ? <button type="button" disabled={busy} aria-label={`${text.migrate} ${identifier}`} onClick={() => migrate(record, false)}>{text.migrate}</button> : null}
                {canClaim ? <button type="button" disabled={busy} aria-label={`${text.claim} ${identifier}`} onClick={() => migrate(record, true)}>{text.claim}</button> : null}
              </div>
            </li>;
          })}
        </ul> : null}
        <div className="pi-own-legacy-actions">
          {page?.previous.length ? <button type="button" disabled={busy} onClick={() => void run("read", (signal) => load(page.previous.at(-1)!, page.previous.slice(0, -1), signal))}>{text.previous}</button> : null}
          {page?.nextAfter !== undefined ? <button type="button" disabled={busy} onClick={() => void run("read", (signal) => load(page.nextAfter!, [...page.previous, page.cursor], signal))}>{text.next}</button> : null}
          <button type="button" disabled={busy} onClick={toggleOwnerless}>{includeOwnerless ? text.hideUnassigned : text.inspectUnassigned}</button>
          <button type="button" disabled={busy} onClick={discoverProjects}>{text.discoverProjects}</button>
          <button type="button" disabled={busy} onClick={refresh}>{text.retry}</button>
        </div>
        {legacyProjects?.length ? <ul>
          {legacyProjects.map((proj) => <li key={proj.projectId}>
            <div className="pi-own-legacy-item">
              <div>
                <strong>{proj.name}</strong>
                <span>{text.project}: {proj.projectId}</span>
              </div>
              {proj.claimStatus === "awaiting-approval" ? <button type="button" disabled={busy} onClick={() => claimLegacyProjectItem(proj.projectId)}>{text.claimProject}</button> : null}
            </div>
          </li>)}
        </ul> : null}
        {page?.sourceErrorCode ? <p role="alert">{text.sourceError} ({page.sourceErrorCode})</p> : null}
        {error ? <p role="alert">{error}</p> : null}
        <p role="status" className="pi-own-legacy-status">{busy ? text.loading : notice}</p>
      </div> : null}
    </section>
  );
}
