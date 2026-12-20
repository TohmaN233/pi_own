"use client";
import type { ReactNode } from "react";
import { Fragment, Suspense, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { DirectoryPicker } from "@/components/DirectoryPicker";
import { I18nProvider } from "@/hooks/useI18n";
import type { courseBuilderWorkspaceState } from "@/lib/course-builder-service";
import {
	createCourseBuilderSetup,
	setupFromCourseProject,
	parseTeacherProfile,
	projectFromCourseSetup,
	normalizeCourseId,
	parseCourseSetupDraft,
	teacherProfileFromSetup,
	type CourseBuilderSetup,
} from "@/lib/course-builder-onboarding";
import { prepareCourseBuilderUpload } from "@/lib/course-builder-upload";
import { TeacherConversation } from "@/components/course-builder/TeacherConversation";
import { CourseWorkflowTaskControl, type CourseWorkflowTaskControlHandle, type CourseWorkflowLaunch } from "@/components/course-builder/CourseWorkflowTaskControl";
import { SemesterPlanReview } from "@/components/course-builder/SemesterPlanReview";
import { WorkspaceFilePreview } from "@/components/course-builder/WorkspaceFilePreview";
import { resolveCourseArtifactPreview, type WorkspacePreviewTarget } from "@/lib/workspace-preview";
import { ensureCourseBuilderRuntime } from "@/lib/course-builder-runtime-client";
import { notifySessionConfiguration } from "@/lib/session-configuration-events";
import { courseLessonTasks } from "@/lib/course-builder-lesson-tasks";
import { projectAction } from "@/lib/project-workspaces-client";
import { CoverageCheckpoints } from "@/components/course-builder/CoverageCheckpoints";
import { MarkdownBody } from "@/components/MarkdownBody";
import { assignmentMarkdown } from "@/lib/course-builder-assignment-markdown";
import { AssignmentAssets } from "@/components/course-builder/AssignmentAssets";
import { courseWorkspaceErrorLog, courseWorkspaceErrorMessage } from "@/lib/course-workspace-errors";
import { COURSE_REVIEWER_STALE_ERROR, watchCourseReviewerBinding } from "@/lib/course-reviewer-recovery";
import styles from "./CourseBuilder.module.css";
type State = Awaited<ReturnType<typeof courseBuilderWorkspaceState>>;
type TeacherNotesCompileReceiptView = {
	receiptId: string;
	notesId: string;
	notesRevision: number;
	sourceHash: string;
	succeeded: boolean;
	diagnostics?: Array<{ code?: string; severity?: string; message: string }>;
	pageCount?: number | null;
	createdAt?: string;
};
type EntryPhase = "checking" | "ready" | "error";
type MaterialFolderTarget =
	| { kind: "course"; revision: number }
	| { kind: "assignment"; assignmentId: string; title: string; revision: number };

const TEACHER_PROFILE_KEY = "pi-course-builder-teacher-profile-v1";
const SETUP_DRAFT_KEY = "pi-course-builder-new-course-draft-v1";
const WORKSPACE_SECTIONS = [
	["overview", "课程概览"], ["materials", "课程资料"], ["assignments", "Assignment"],
	["agent", "Agent 备课"], ["review", "学期计划"], ["lessons", "单课教案"],
	["coverage", "覆盖进度"], ["outputs", "课件与验收"], ["visuals", "教学可视化"],
] as const;
const TASKS = [
 { title: "分析课程资料", description: "梳理知识链、缺口与冲突，按需读取课程资料。", productAction: "course-material-analysis", message: "分析课程资料，梳理知识链、先修知识、缺口、重复与记号冲突。" },
 { title: "生成/修改学期计划", description: "根据课程目标与现有资料保存待审阅草案。", productAction: "course-semester-plan", message: "生成或按额外要求修改学期计划，保留已有有效内容，保存草案供教师审阅。" },
] as const;

const STATUS_LABELS: Record<string, string> = {
	collecting: "收集资料",
	draft: "草稿",
	"changes-requested": "待修改",
	approved: "已批准",
	compiled: "已编译",
	reviewed: "已检查",
	accepted: "已验收",
	pass: "通过",
	fail: "未通过",
};

function readableError(value: unknown): string {
	return courseWorkspaceErrorMessage(value);
}

function JsonView({ value, label }: { value: unknown; label: string }) {
	const [open, setOpen] = useState(false);
	return (
		<details className={styles.dataDetails} onToggle={(event) => setOpen(event.currentTarget.open)}>
			<summary>{label}</summary>
			{open && <pre>{JSON.stringify(value, null, 2)}</pre>}
		</details>
	);
}

function Field({ label, hint, wide = false, children }: {
	label: string;
	hint?: string;
	wide?: boolean;
	children: ReactNode;
}) {
	return (
		<label className={wide ? styles.wideField : styles.field}>
			<span>{label}</span>
			{children}
			{hint && <small className={styles.hint}>{hint}</small>}
		</label>
	);
}

function StatusBadge({ status }: { status: string }) {
	return <span className={styles.statusBadge}>{STATUS_LABELS[status] ?? status}</span>;
}

function recentFirst<T>(items: readonly T[]): T[] {
	return items.map((item, index) => {
		const identity = item && typeof item === "object" ? item as { createdAt?: unknown; updatedAt?: unknown } : {};
		const time = typeof identity.updatedAt === "string" ? identity.updatedAt : typeof identity.createdAt === "string" ? identity.createdAt : "";
		return { item, index, time };
	})
		.sort((left, right) => right.time.localeCompare(left.time) || right.index - left.index)
		.map(({ item }) => item);
}

function ProgressiveList<T>({
	items, label, unit, className, as = "div", previewCount = 3, getKey, searchText, renderItem,
}: {
	items: readonly T[];
	label: string;
	unit: string;
	className?: string;
	as?: "div" | "ul";
	previewCount?: number;
	getKey: (item: T) => string;
	searchText: (item: T) => string;
	renderItem: (item: T) => ReactNode;
}) {
	const [expanded, setExpanded] = useState(false);
	const [query, setQuery] = useState("");
	const ordered = recentFirst(items);
	const normalizedQuery = query.trim().toLocaleLowerCase();
	const visible = expanded
		? ordered.filter((item) => !normalizedQuery || searchText(item).toLocaleLowerCase().includes(normalizedQuery))
		: ordered.slice(0, previewCount);
	const hiddenCount = Math.max(0, ordered.length - previewCount);
	const Container = as;
	return <>
		{expanded && ordered.length > previewCount && <label className={styles.historySearch}><span>搜索{label}</span><input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={`按标题或状态搜索全部 ${ordered.length} 项`}/></label>}
		<Container className={className}>{visible.map((item) => <Fragment key={getKey(item)}>{renderItem(item)}</Fragment>)}</Container>
		{expanded && visible.length === 0 && <div className={styles.emptyState}>没有匹配的{label}。</div>}
		{hiddenCount > 0 && <button className={styles.historyToggle} type="button" onClick={() => { setExpanded((value) => !value); setQuery(""); }} aria-expanded={expanded}>{expanded ? `收起过往 ${hiddenCount} ${unit}${label}` : `查看过往 ${hiddenCount} ${unit}${label}`}</button>}
	</>;
}

function PageFrame({ sessionId, semesterRevision, navigation, children }: { sessionId: string; semesterRevision?: number; navigation?: ReactNode; children: ReactNode }) {
	const [preview, setPreview] = useState<WorkspacePreviewTarget | null>(null);
	const openFile = useCallback((path: string, cwd?: string) => { setPreview((previous) => ({ kind: "file", path, cwd: cwd ?? (previous?.kind === "file" ? previous.cwd : undefined) })); }, []);
	const closePreview = useCallback(() => { setPreview(null); }, []);
	const conversationHref = sessionId ? `/?session=${encodeURIComponent(sessionId)}` : "/";
	return (
		<main className={styles.page} onClick={(event) => {
			if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
			const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
			if (!link || link.hasAttribute("download") || link.hasAttribute("data-standalone-visual") || link.closest('[aria-label="文件预览"]')) return;
			const target = resolveCourseArtifactPreview(link.getAttribute("href")!, sessionId, window.location.origin);
			if (target) { event.preventDefault(); setPreview(target); }
		}}>
			<header className={styles.header}>
				<div className={styles.headerInner}>
					<Link className={styles.backButton} href={conversationHref} aria-label="返回 Pi 对话">← 返回 Pi</Link>
					<div className={styles.titleBlock}>
						<p className={styles.eyebrow}>Teacher workspace</p>
						<h1 className={styles.title}>备课工作区</h1>
					</div>
					<div className={styles.headerActions}>
						{sessionId && <a className={styles.primaryButton} href={semesterRevision ? "#semester-plan" : "#review"}>{semesterRevision ? `审阅学期计划 · r${semesterRevision}` : "教师审阅"}</a>}
						{sessionId && <Link className={styles.utilityLink} href={`/mode-packs?sessionId=${encodeURIComponent(sessionId)}`}>模式与 Skills</Link>}
					</div>
				</div>
			</header>
			<div className={sessionId ? styles.splitWorkspace : undefined}>
				<div className={sessionId ? styles.workspaceScroll : undefined} data-course-scroll={sessionId ? true : undefined}>{navigation}<div className={styles.content}>{children}</div></div>
				{sessionId && <TeacherConversation key={sessionId} sessionId={sessionId} onOpenFile={openFile}/>}
			</div>
			{preview && <WorkspaceFilePreview target={preview} sessionId={sessionId} onClose={closePreview} onOpenFile={openFile}/>}
		</main>
	);
}

function Intro({ sessionId }: { sessionId: string }) {
	return (
		<>
			<div className={styles.intro}>
				<div>
					<h2>从课程资料到可验收课件</h2>
					<p>先设置课程与教师身份，再让 Agent 分析资料、规划课程和制作单课。每个关键版本都由你审批。</p>
				</div>
				{sessionId && <span className={styles.sessionBadge} title={sessionId}>会话 {sessionId}</span>}
			</div>
		</>
	);
}

function EntryState({ phase, error, onRetry }: { phase: EntryPhase; error: string; onRetry: () => void }) {
	if (phase === "ready") return null;
	if (phase === "error") return <div className={styles.error} role="alert"><strong>无法读取备课工作区</strong><p>{error}</p><button className={styles.primaryButton} type="button" onClick={onRetry}>重新尝试</button><Link className={styles.secondaryButton} href="/course-builder">查看已有课程</Link></div>;
	return <div className={styles.loading} role="status"><span className={styles.spinner}/><strong>正在读取已保存的课程…</strong></div>;
}

function Workspace({ sessionId: sid }: { sessionId: string }) {
	const router = useRouter();
	const [data, setData] = useState<State | null>(null);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const [busy, setBusy] = useState(false);
	const [entryPhase, setEntryPhase] = useState<EntryPhase>("checking");
	const [retryKey, setRetryKey] = useState(0);
	const [setup, setSetup] = useState<CourseBuilderSetup>(() => createCourseBuilderSetup());
	const [draftReady, setDraftReady] = useState(false);
	const creationTime = useRef(new Date().toISOString());
	const [editRevision, setEditRevision] = useState<number | null>(null);
	const [message, setMessage] = useState("");
	const [reviewNotes, setReviewNotes] = useState<Record<string, string>>({});
	const [semesterNote, setSemesterNote] = useState("");
	const [selectedSlot, setSelectedSlot] = useState("");
	const [assignmentTitle, setAssignmentTitle] = useState("");
	const [assignmentBrief, setAssignmentBrief] = useState("");
	const [visualChecked, setVisualChecked] = useState<Record<string, boolean>>({});
	const [activeSection, setActiveSection] = useState("overview");
	const [materialFolderTarget, setMaterialFolderTarget] = useState<MaterialFolderTarget | null>(null);
	const [materialDestination, setMaterialDestination] = useState("");
	const [workflowAssetRefresh, setWorkflowAssetRefresh] = useState(0);
	const workflowControl = useRef<CourseWorkflowTaskControlHandle>(null);
	const operation = useRef(false);
	const operationName = useRef("workspace");
	const refreshRequest = useRef<AbortController | null>(null);


	const updateSetup = <Key extends keyof CourseBuilderSetup>(key: Key, value: CourseBuilderSetup[Key]) => {
		setSetup((current) => ({ ...current, [key]: value }));
	};
	const refresh = useCallback(async () => {
		refreshRequest.current?.abort();
		const request = new AbortController();
		refreshRequest.current = request;
		try {
			const response = await fetch(`/api/course-builder${sid ? `?sessionId=${encodeURIComponent(sid)}` : ""}`, { cache: "no-store", signal: request.signal });
			const value = await response.json() as State & { error?: string };
			if (request.signal.aborted) return;
			if (!response.ok) throw new Error(value.error ?? "无法读取备课工作区");
			setData(value);
		} catch (value) {
			if (!request.signal.aborted) throw value;
		}
	}, [sid]);

	useEffect(() => {
		try {
			const savedDraft = !sid ? window.sessionStorage.getItem(SETUP_DRAFT_KEY) : null;
			setSetup(savedDraft ? parseCourseSetupDraft(savedDraft) : createCourseBuilderSetup(parseTeacherProfile(window.localStorage.getItem(TEACHER_PROFILE_KEY))));
			if (savedDraft) creationTime.current = window.sessionStorage.getItem(`${SETUP_DRAFT_KEY}:createdAt`) ?? creationTime.current;
		} catch (value) {
			console.error("[course-builder] failed to read the local teacher profile", value);
			setNotice("无法读取本机保存的教师偏好；本次将使用默认值。课程项目不受影响。");
		}
		setDraftReady(true);
	}, [sid]);

	useEffect(() => {
		if (!draftReady || sid) return;
		try {
			window.sessionStorage.setItem(SETUP_DRAFT_KEY, JSON.stringify(setup));
			window.sessionStorage.setItem(`${SETUP_DRAFT_KEY}:createdAt`, creationTime.current);
		} catch (value) {
			console.error("[course-builder] could not save form draft", value);
			setNotice("浏览器无法自动保存草稿，请使用“保存草稿文件”保留填写内容。");
		}
	}, [draftReady, setup, sid]);

	useEffect(() => {
		let cancelled = false;
		setEntryPhase("checking");
		setError("");
		void refresh().then(() => { if (!cancelled) setEntryPhase("ready"); }).catch((value) => {
			if (cancelled) return;
			console.error(`[course-builder] workspace read failed: ${readableError(value)}`, courseWorkspaceErrorLog("read", sid, value));
			setError(readableError(value));
			setEntryPhase("error");
		});
		return () => { cancelled = true; refreshRequest.current?.abort(); };
	}, [refresh, retryKey, sid]);

	useEffect(() => {
		if (entryPhase !== "ready") return;
		const timer = window.setInterval(() => {
			void refresh().catch((value) => {
				console.error(`[course-builder] workspace refresh failed: ${readableError(value)}`, courseWorkspaceErrorLog("refresh", sid, value));
				setError(readableError(value));
			});
		}, 2500);
		return () => window.clearInterval(timer);
	}, [entryPhase, refresh, sid]);

	const onReviewerBindingStale = useCallback(() => setError(COURSE_REVIEWER_STALE_ERROR), []);
	useEffect(() => {
		if (entryPhase !== "ready" || error !== COURSE_REVIEWER_STALE_ERROR) return;
		return watchCourseReviewerBinding(sid, {
			onResolved: () => {
				if (operation.current) return false;
				setError(current => current === COURSE_REVIEWER_STALE_ERROR ? "" : current);
				workflowControl.current?.clearResolvedReviewerError();
				setNotice(current => current || "审阅器绑定已恢复。上次任务未启动，请重新发起。");
			},
			onError: value => console.warn("[course-builder] reviewer status recheck failed", courseWorkspaceErrorLog("reviewer-status", sid, value)),
		});
	}, [entryPhase, error, sid]);

	async function perform(action: () => Promise<unknown>) {
		if (operation.current) return;
		operation.current = true;
		operationName.current = "workspace";
		setBusy(true);
		setError("");
		setNotice("");
		try {
			await action();
		} catch (value) {
			console.error(`[course-builder] workspace action ${operationName.current} failed: ${readableError(value)}`, courseWorkspaceErrorLog(operationName.current, sid, value));
			setError(readableError(value));
		} finally {
			operation.current = false;
			setBusy(false);
		}
	}

	async function post(body: Record<string, unknown>) {
		operationName.current = typeof body.action === "string" ? body.action : "workspace-post";
		const startsAgent = body.action === "prompt" || body.action === "lesson_task" || body.action === "teacher_notes_task" || body.action === "command" || body.decision === "request-changes";
		if (startsAgent) await ensureAgentRuntime();
		const response = await fetch("/api/course-builder", {
			method: "POST",
			headers: { "content-type": "application/json", "x-course-builder-teacher": "1" },
			body: JSON.stringify({ sessionId: sid, ...body }),
		});
		const result = await response.json() as { error?: string; sessionId?: string };
		if (!response.ok) throw new Error(result.error ?? "备课操作失败");
		if (startsAgent) notifySessionConfiguration(sid);
		try { await refresh(); }
		catch (cause) { throw new Error(`操作已完成，但工作区刷新失败：${readableError(cause)}。请先核对结果，避免重复操作。`, { cause }); }
		return result;
	}

	async function launchWorkflow(input: CourseWorkflowLaunch) {
		operationName.current = `workflow:${input.productAction}`;
    await ensureAgentRuntime();
    if (!workflowControl.current) throw new Error("任务控制区尚未加载，请重试。");
    await workflowControl.current.launch({ ...input, task: `${input.task}${message.trim() ? `\n教师额外要求：${message.trim()}` : ""}` });
    setNotice("备课任务已启动，产物完成后会出现在工作区，等待教师审阅。");
  }

	async function createProject() {
		const project = projectFromCourseSetup(setup);
		const result = await post(editRevision === null ? { action: "create", project, createdAt: creationTime.current } : { action: "update_project", project, expectedRevision: editRevision });
		setEditRevision(null);
		try {
			window.localStorage.setItem(TEACHER_PROFILE_KEY, JSON.stringify(teacherProfileFromSetup(setup)));
			if (!sid) {
				window.sessionStorage.removeItem(SETUP_DRAFT_KEY);
				window.sessionStorage.removeItem(`${SETUP_DRAFT_KEY}:createdAt`);
			}
		} catch (value) {
			console.error("[course-builder] failed to save the local teacher profile", value);
			setNotice("课程已创建，但浏览器未能保存教师默认信息；下次新建课程时需要重新填写。");
		}
		if (!sid) {
			if (!result.sessionId) throw new Error("课程已提交，但服务器未返回会话标识。请在已有课程中恢复。");
			router.replace(`/course-builder?sessionId=${encodeURIComponent(result.sessionId)}`);
		}
	}

	async function createCourseConversation(projectId: string) {
		operationName.current = "new-course-conversation";
		const result = await projectAction({ action: "new_conversation", projectId, title: "新对话", requestId: crypto.randomUUID() });
		if (!result.href) throw new Error("新课程对话已创建，但没有返回入口。");
		router.push(result.href);
	}

	function exportSetupDraft() {
		const url = URL.createObjectURL(new Blob([JSON.stringify(setup, null, 2)], { type: "application/json" }));
		const link = document.createElement("a");
		link.href = url;
		link.download = "course-setup-draft.json";
		link.click();
		window.setTimeout(() => URL.revokeObjectURL(url), 1000);
	}

	async function ensureAgentRuntime() {
		await ensureCourseBuilderRuntime(sid);
	}

	async function importFiles(files: File[]) {
		operationName.current = "import-materials";
		if (!state) throw new Error("请先建立或恢复课程项目。");
		const prepared = prepareCourseBuilderUpload(files);
		const form = new FormData();
		form.set("expectedRevision", String(state.project.revision));
		if(materialDestination) form.set("root",materialDestination);
		for (const item of prepared.items) form.append("files", item.file, item.uploadName);
		const response = await fetch(`/api/course-builder/import?sessionId=${encodeURIComponent(sid)}`, { method: "POST", body: form });
		const value = await response.json() as { error?: string };
		if (!response.ok) throw new Error(value.error ?? "资料导入失败");
		setNotice(`已将 ${prepared.items.length} 个文件保存到课程已链接的素材文件夹，并登记为按需读取的资料。已批准的课程计划保持有效。`);
		await refresh();
	}

	async function linkMaterialDirectory(path: string) {
		operationName.current = "link-material-directory";
		if (!state) throw new Error("请先建立或恢复课程项目。");
		if (!materialFolderTarget) throw new Error("请选择资料要绑定到课程还是 Assignment。");
		const response = await fetch(`/api/course-builder/link?sessionId=${encodeURIComponent(sid)}`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-course-builder-teacher": "1" },
			body: JSON.stringify({
				path,
				expectedRevision: materialFolderTarget.revision,
				assignmentId: materialFolderTarget.kind === "assignment" ? materialFolderTarget.assignmentId : undefined,
			}),
		});
		const value = await response.json() as { error?: string };
		if (!response.ok) throw new Error(value.error ?? "本地资料文件夹链接失败");
		const target = materialFolderTarget;
		setMaterialFolderTarget(null);
		setNotice(
			target.kind === "assignment"
				? `“${target.title}”的独立资料文件夹已链接；课程链和其他 Assignment 无法读取这些资料。`
				: "课程资料文件夹已链接。系统只保存文件清单与来源身份；Agent 会通过受限工具按需读取内容。",
		);
		await refresh();
	}

	async function createAssignment() {
		const title = assignmentTitle.trim();
		const brief = assignmentBrief.trim();
		if (!title || !brief) throw new Error("请填写 Assignment 名称和要求。");
		await post({ action: "create_assignment", assignment: { title, brief } });
		setAssignmentTitle("");
		setAssignmentBrief("");
		setNotice(`Assignment“${title}”已建立。下一步为它选择独立资料文件夹。`);
	}

	function reviewKey(action: string, id: string, revision: number) {
		return JSON.stringify([sid, action, id, revision]);
	}

	function approve(action: string, id: string, revision: number, decision: "approve" | "request-changes", reviewNote = reviewNotes[reviewKey(action, id, revision)] ?? "") {
		void perform(async () => {
			await post({ action, id, expectedRevision: revision, decision, note: reviewNote, ...(decision === "request-changes" ? { requestId: crypto.randomUUID() } : {}) });
			setNotice(decision === "approve" ? "当前版本已由教师批准。" : "修改意见已发送给 Agent。保存修改稿后会自动标记完成；新稿仍需你审批。");
			if (decision === "request-changes") {
				if (action === "review_semester") setSemesterNote((current) => current === reviewNote ? "" : current);
				else setReviewNotes((current) => {
					const key = reviewKey(action, id, revision);
					if (current[key] !== reviewNote) return current;
					const remaining = { ...current };
					delete remaining[key];
					return remaining;
				});
			}
		});
	}

	const state = data?.snapshot;
	const slot = state?.semesterPlan?.sessions.find((item) => `${item.week}:${item.session}` === selectedSlot);
	const selectedLesson = state?.lessonPlans.filter((item) => item.week === slot?.week && item.session === slot?.session).sort((left, right) => right.revision - left.revision)[0];
	const selectedDeck = selectedLesson ? state?.decks.find((item) => item.lessonPlanId === selectedLesson.lessonPlanId) : undefined;
	const lessonTasks = courseLessonTasks(state?.semesterPlan ?? null, state?.lessonPlans ?? [], slot?.week ?? 0, slot?.session ?? 0, state?.project ?? null);
	const workspaceProjectId = state?.project.projectId;
	useEffect(() => {
		if (entryPhase !== "ready" || !workspaceProjectId || editRevision !== null) return;
		const scroll = document.querySelector<HTMLElement>("[data-course-scroll]");
		const nav = document.querySelector<HTMLElement>("[aria-label='备课工作区目录']");
		if (!scroll || !nav) return;
		const trackSection = () => {
			const top = scroll.getBoundingClientRect().top + nav.offsetHeight + 24;
			let current: string = "overview";
			for (const [id] of WORKSPACE_SECTIONS) {
				if ((document.getElementById(id)?.getBoundingClientRect().top ?? Infinity) <= top) current = id;
			}
			setActiveSection(current);
		};
		const revealReview = () => {
			const hash = window.location.hash;
			const target = document.getElementById(hash.slice(1));
			if (!target || !scroll.contains(target)) return;
			target?.scrollIntoView({ block: "start" });
			target?.focus({ preventScroll: true });
		};
		const measure = () => {
			scroll.style.setProperty("--workspace-nav-height", `${nav.offsetHeight}px`);
			trackSection();
		};
		const observer = new ResizeObserver(measure);
		observer.observe(nav);
		measure();
		revealReview();
		scroll.addEventListener("scroll", trackSection, { passive: true });
		window.addEventListener("hashchange", revealReview);
		return () => { observer.disconnect(); scroll.removeEventListener("scroll", trackSection); window.removeEventListener("hashchange", revealReview); };
	}, [workspaceProjectId, state?.semesterPlan?.semesterPlanId, entryPhase, editRevision]);
	const download = (kind: string, id: string) => `/api/course-builder/export?sessionId=${encodeURIComponent(sid)}&kind=${kind}&id=${encodeURIComponent(id)}`;

	return (
		<PageFrame key={sid} sessionId={sid} semesterRevision={state?.semesterPlan?.revision} navigation={entryPhase === "ready" && state && editRevision === null && (
			<nav className={styles.sectionNav} aria-label="备课工作区目录">
				<span className={styles.navLabel}>模块跳转</span>
				<div className={styles.navLinks}>{WORKSPACE_SECTIONS.map(([id, label]) => <a key={id} href={`#${id}`} aria-current={activeSection === id ? "location" : undefined} onClick={(event) => {
					if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
					const target = document.getElementById(id);
					target?.scrollIntoView({ block: "start" }); target?.focus({ preventScroll: true });
				}}>{label}</a>)}</div>
			</nav>
		)}>
			<Intro sessionId={sid}/>
			<EntryState
				phase={entryPhase}
				error={error}
				onRetry={() => setRetryKey((value) => value + 1)}
			/>
			{entryPhase === "ready" && error && <div className={styles.error} role="alert"><strong>操作没有完成</strong><p>{error}</p></div>}
			{entryPhase === "ready" && notice && <div className={styles.notice} role="status"><strong>工作区已更新</strong><p>{notice}</p></div>}
			{entryPhase === "ready" && data && (!state || editRevision !== null) && (
				<div className={styles.onboarding}>
					<form className={styles.formPanel} onSubmit={(event) => { event.preventDefault(); void perform(createProject); }}>
						<div className={styles.panelHeading}>
							<h3>{editRevision !== null ? "编辑课程设置" : "建立课程"}</h3>
							<p>{editRevision !== null ? "编辑已保存的课程。只有课程目标、课时等教学约束变化才要求调整计划；Assignment 固定格式和课件偏好不会使学期计划失效。" : "填写教学约束即可；也可以直接选择右侧已有课程继续。"}</p>
							{!sid && <p>填好后直接创建课程，系统会为这门课建立会话；点击 Agent 任务后才调用模型。填写内容会在当前标签页自动保存。</p>}
							<div className={styles.buttonRow}><button className={styles.secondaryButton} type="button" onClick={exportSetupDraft}>保存草稿文件</button><label className={styles.secondaryButton}>载入草稿文件<input className={styles.fileInput} type="file" aria-label="载入草稿文件" disabled={busy || editRevision !== null} onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void perform(async () => { if (file.size > 1024 * 1024) throw new Error("草稿文件超过 1 MiB。"); setSetup(parseCourseSetupDraft(await file.text())); creationTime.current = new Date().toISOString(); setNotice("已载入填写内容，尚未创建课程。请核对后点击创建。"); }); }}/></label></div>
						</div>
						<fieldset className={styles.fieldset}>
							<legend className={styles.legend}>教师身份</legend>
							<div className={styles.fieldGrid}>
								<Field label="教师姓名" hint="会写入课件作者；下次新建课程自动带入。">
									<input value={setup.author} onChange={(event) => updateSetup("author", event.target.value)} placeholder="例如：王老师"/>
								</Field>
								<Field label="学校 / 院系" hint="会写入课件机构信息。">
									<input value={setup.institute} onChange={(event) => updateSetup("institute", event.target.value)} placeholder="例如：某大学数学系"/>
								</Field>
							</div>
						</fieldset>
						<fieldset className={styles.fieldset}>
							<legend className={styles.legend}>课程信息</legend>
							<div className={styles.fieldGrid}>
								<Field label="课程名称">
									<input required value={setup.title} onChange={(event) => updateSetup("title", event.target.value)} placeholder="例如：线性代数"/>
								</Field>
								<Field label="课程 ID" hint={`空格和斜杠转换为短横线。系统标识：${normalizeCourseId(setup.courseId) || "请填写课程编号"}`}>
									<input disabled={editRevision !== null} required value={setup.courseId} onChange={(event) => updateSetup("courseId", event.target.value)} placeholder="例如：MATH 101/201"/>
								</Field>
								<Field label="学生阶段与已有基础" wide>
									<input required value={setup.audience} onChange={(event) => updateSetup("audience", event.target.value)} placeholder="例如：大一，学过高中函数与向量"/>
								</Field>
								<Field label="教学周数">
									<input required type="number" min={1} max={60} value={setup.weeks} onChange={(event) => updateSetup("weeks", Number(event.target.value))}/>
								</Field>
								<Field label="每周课次">
									<input required type="number" min={1} max={14} value={setup.sessionsPerWeek} onChange={(event) => updateSetup("sessionsPerWeek", Number(event.target.value))}/>
								</Field>
								<Field label="每课时长（分钟）">
									<input required type="number" min={10} max={360} value={setup.minutesPerSession} onChange={(event) => updateSetup("minutesPerSession", Number(event.target.value))}/>
								</Field>
								<Field label="授课与课件语言">
									<input required value={setup.language} onChange={(event) => updateSetup("language", event.target.value)} placeholder="中文"/>
								</Field>
								<Field label="课程目标" hint="每行一个。Agent 会据此安排活动和理解证据。" wide>
									<textarea required rows={4} value={setup.goalsText} onChange={(event) => updateSetup("goalsText", event.target.value)}/>
								</Field>
							</div>
						</fieldset>
						<fieldset className={styles.fieldset}>
							<legend className={styles.legend}>Assignment 固定格式</legend>
							<div className={styles.fieldGrid}>
								<Field label="每份 Assignment 共用的前缀 / 注意事项" hint="保存在课程中；以后生成每份 Assignment 时自动读取，无需重复发送给 Agent。" wide>
									<textarea rows={5} value={setup.assignmentPreamble} onChange={(event) => updateSetup("assignmentPreamble", event.target.value)} placeholder="例如：提交时间、合作规则、允许使用的工具、统一排版与署名要求。"/>
								</Field>
							</div>
						</fieldset>
						<fieldset className={styles.fieldset}>
							<legend className={styles.legend}>课件偏好</legend>
							<div className={styles.fieldGrid}>
								<Field label="页面比例">
									<select value={setup.aspectRatio} onChange={(event) => updateSetup("aspectRatio", event.target.value as "169" | "43")}><option value="169">16:9 宽屏</option><option value="43">4:3 标准</option></select>
								</Field>
								<Field label="基础字号">
									<input type="number" min={8} max={14} value={setup.fontSize} onChange={(event) => updateSetup("fontSize", Number(event.target.value))}/>
								</Field>
							</div>
							<details className={styles.advanced}>
								<summary>高级 Beamer 设置</summary>
								<div className={`${styles.fieldGrid} ${styles.advancedBody}`}>
									<Field label="Beamer 主题"><input required value={setup.theme} onChange={(event) => updateSetup("theme", event.target.value)}/></Field>
									<Field label="逐步显示">
										<select value={setup.overlayPolicy} onChange={(event) => updateSetup("overlayPolicy", event.target.value as "allow" | "deny")}><option value="allow">允许</option><option value="deny">禁用</option></select>
									</Field>
									<Field label="引用要求">
										<select value={setup.referencesPolicy} onChange={(event) => updateSetup("referencesPolicy", event.target.value as "required" | "optional")}><option value="optional">按需引用</option><option value="required">必须引用</option></select>
									</Field>
									<Field label="备用页数量"><input type="number" min={0} max={20} value={setup.backupSlides} onChange={(event) => updateSetup("backupSlides", Number(event.target.value))}/></Field>
									<label className={`${styles.checkbox} ${styles.wideField}`}><input type="checkbox" checked={setup.speakerNotes} onChange={(event) => updateSetup("speakerNotes", event.target.checked)}/><span>生成讲者备注</span></label>
									<Field label="额外 LaTeX preamble" hint="可留空。这里会原样进入受审查的 Beamer 源码。" wide><textarea rows={3} value={setup.preamble} onChange={(event) => updateSetup("preamble", event.target.value)}/></Field>
								</div>
							</details>
						</fieldset>
						<div className={styles.formFooter}>
							<p>保存设置不会调用模型。修改保存为新修订，已有资料与生成内容保留。</p>
							<button className={styles.primaryButton} type="submit" disabled={busy}>{busy ? "正在保存…" : editRevision !== null ? "保存课程设置" : "创建课程并进入工作区"}</button>
							{editRevision !== null && <button className={styles.secondaryButton} type="button" disabled={busy} onClick={() => setEditRevision(null)}>取消编辑</button>}
						</div>
					</form>
					<aside className={styles.projectPanel}>
						<div className={styles.panelHeading}>
							<h3>继续已有课程</h3>
							<p>直接回到课程原有会话与已保存进度，不创建空对话。</p>
						</div>
						{data.projects.length > 0 ? <ProgressiveList items={data.projects} label="课程" unit="门" className={styles.projectList} getKey={(project) => project.projectId} searchText={(project) => `${project.title} ${project.beamerProfile.author} ${project.audience}`} renderItem={(project) => (
							<div key={project.projectId} className={styles.buttonRow}>
								<button className={styles.projectButton} type="button" disabled={busy || (!sid && !data.projectSessions[project.projectId]?.length) || (!!state && !data.projectSessions[project.projectId]?.length)} onClick={() => { const previous = data.projectSessions[project.projectId]?.[0]; if (previous) { setEditRevision(null); router.push(`/course-builder?sessionId=${encodeURIComponent(previous)}`); } else void perform(() => post({ action: "bind", projectId: project.projectId })); }}>
									<span><strong>{project.title}</strong><small>{project.beamerProfile.author || "未填写教师"} · {project.audience}</small></span><span aria-hidden="true">→</span>
								</button>
								<button className={styles.secondaryButton} type="button" disabled={busy} onClick={() => void perform(() => createCourseConversation(project.projectId))}>新建对话</button>
							</div>
						)} /> : <div className={styles.emptyState}>还没有已有课程。完成左侧表单即可开始。</div>}
						<div className={styles.features}>
							<h4>进入后可以做什么</h4>
							<ul>
								<li>链接任意类型的本地课程资料，按需读取。</li>
								<li>为每个 Assignment 建立独立资料文件夹与审批链。</li>
								<li>让 Agent 分析资料并生成学期与单课计划。</li>
								<li>在教师审批门后制作 Beamer 和教学可视化。</li>
								<li>检查源码、编译结果，再由你逐页验收。</li>
							</ul>
						</div>
					</aside>
				</div>
			)}
			{entryPhase === "ready" && data && state && editRevision === null && (
				<>
					<div className={styles.workspaceHeader} id="overview" tabIndex={-1}>
						<div className={styles.projectHeading}>
							<h2>{state.project.title}</h2>
							<div className={styles.buttonRow}><button className={styles.secondaryButton} type="button" disabled={busy} onClick={() => void perform(() => createCourseConversation(state.project.projectId))}>新建此课程对话</button><button className={styles.secondaryButton} type="button" disabled={busy} onClick={() => { setSetup(setupFromCourseProject(state.project)); setEditRevision(state.project.revision); }}>编辑课程设置</button><Link className={styles.secondaryButton} href="/course-builder">切换 / 继续已有课程</Link></div>
							<p>{state.project.beamerProfile.author || "未填写教师"}{state.project.beamerProfile.institute ? ` · ${state.project.beamerProfile.institute}` : ""} · 项目 <code>{state.project.projectId}</code> · 修订 {state.project.revision}</p>
						</div>
						<p className={styles.runtimeNote}>本地编译：{data.compilerEnabled ? "已启用" : "未启用；计划、可视化和源码生成仍可使用"}</p>
					</div>
					<div className={styles.workspaceGrid}>
						<div className={styles.sections}>
							<section className={styles.workspaceSection} id="materials" tabIndex={-1}>
								<span className={styles.sectionNumber}>STEP 01</span>
								<h3>教师选择文件夹中的参考资料</h3>
								<p className={styles.sectionIntro}>这里仅列出教师选择的素材文件夹参考。系统会从已存储的文件夹按需爬取并读取内容，保留来源身份；生成的课件资产不会混入这份参考清单。</p>
								<Field label="新增素材保存位置"><select value={materialDestination} onChange={event=>setMaterialDestination(event.target.value)}><option value="">使用唯一已链接的素材文件夹</option>{[...new Set(state.materials.flatMap(m=>m.source.storage==="local-link" && m.source.sourceRoot ? [m.source.sourceRoot] : []))].map(root=><option key={root} value={root}>{root}</option>)}</select></Field>
								<div className={styles.upload}>
									<span><strong>本地资料库</strong><br/><small>不按扩展名过滤；未知格式会保留在清单中，实际读取时再报告解析能力。</small></span>
									<div className={styles.uploadActions}>
										<button className={styles.primaryButton} type="button" disabled={busy} onClick={() => setMaterialFolderTarget({ kind: "course", revision: state.project.revision })}>链接本地资料文件夹</button>
										<label className={`${styles.secondaryButton} ${styles.uploadAction}`} data-disabled={busy}>
											上传文件副本
											<input className={styles.fileInput} aria-label="上传资料文件副本" type="file" multiple disabled={busy} onChange={(event) => { const files = Array.from(event.target.files ?? []); event.target.value = ""; if (files.length > 0) void perform(() => importFiles(files)); }}/>
										</label>
									</div>
								</div>
								{state.materials.length > 0 ? <ProgressiveList items={state.materials} label="课程资料" unit="份" as="ul" className={styles.materialList} getKey={(material) => material.materialId} searchText={(material) => `${material.name} ${material.kind}`} renderItem={(material) => <li><strong>{material.name}</strong> · {material.kind} · 教师选择文件夹，按需读取</li>} /> : <div className={styles.emptyState}>尚未连接教师选择的资料文件夹。你也可以先让 Agent 按课程目标规划，但引用与事实依据会较少。</div>}
								<JsonView label="查看资料分析与来源身份" value={{ materials: state.materials, analysis: state.materialAnalysis }}/>
							</section>

							<section className={styles.workspaceSection} id="assignments" tabIndex={-1}>
								<span className={styles.sectionNumber}>STEP 02</span>
								<h3>Assignment 独立工作链</h3>
								<p className={styles.sectionIntro}>在这里从零创建 Assignment，再由 Agent 设计实际题目、提交物、评分标准和教师用解题提示。每个作业都有自己的要求、资料清单、revision 和教师审批；Host 会拒绝课程资料、其他 Assignment 资料与当前作业相互引用。</p>
								<div className={styles.assignmentForm}>
									<Field label="Assignment 名称">
										<input value={assignmentTitle} onChange={(event) => setAssignmentTitle(event.target.value)} placeholder="例如：第一次作业 · 线性映射"/>
									</Field>
									<Field label="作业要求与目标" wide>
										<textarea rows={3} value={assignmentBrief} onChange={(event) => setAssignmentBrief(event.target.value)} placeholder="说明面向哪些学生、覆盖什么内容、题量或提交形式等约束。"/>
									</Field>
									<div className={styles.buttonRow}><button className={styles.primaryButton} type="button" disabled={busy || !assignmentTitle.trim() || !assignmentBrief.trim()} onClick={() => void perform(createAssignment)}>建立 Assignment</button></div>
								</div>
								{state.assignments.length === 0 && <div className={styles.emptyState}>尚未建立 Assignment。建立后先为它选择专属文件夹，再启动 Agent 生成作业、提交要求、评分标准和解题提示。</div>}
								<ProgressiveList items={state.assignments} label="Assignment" unit="个" className={styles.assignmentList} getKey={(assignment) => assignment.assignmentId} searchText={(assignment) => `${assignment.title} ${assignment.brief} ${assignment.status}`} renderItem={(assignment) => {
									const key = reviewKey("review_assignment", assignment.assignmentId, assignment.revision);
									const note = reviewNotes[key] ?? "";
									const setNote = (value: string) => setReviewNotes((current) => ({ ...current, [key]: value }));
									return (
									<article className={styles.assignmentCard} key={assignment.assignmentId}>
										<div className={styles.assignmentHeading}>
											<div><h4>{assignment.title}<StatusBadge status={assignment.status}/></h4><p>{assignment.brief}</p></div>
											<code>r{assignment.revision}</code>
										</div>
										<div className={styles.workflowStrip}>创建作业 <span>→</span> 独立资料 <span>→</span> 设计题目与提交物 <span>→</span> 评分标准与解题提示 <span>→</span> 教师审批</div>
										<div className={styles.buttonRow}>
											<button className={styles.secondaryButton} type="button" disabled={busy} onClick={() => setMaterialFolderTarget({ kind: "assignment", assignmentId: assignment.assignmentId, title: assignment.title, revision: assignment.revision })}>{assignment.materials.length > 0 ? "重新索引专属文件夹" : "选择专属资料文件夹"}</button>
											<button className={styles.primaryButton} type="button" disabled={busy} onClick={() => void perform(async () => {
	                                            await launchWorkflow({ productAction: "course-assignment-plan", assignmentId: assignment.assignmentId, task: "根据该 Assignment 的要求、共用前缀和专属资料，生成或修改结构化作业计划，供教师审阅。" });
                                          })}>生成/修改 Assignment 计划</button>
                                          <button className={styles.secondaryButton} type="button" disabled={busy || !assignment.draft} onClick={() => void perform(() => launchWorkflow({ productAction: "course-assignment-artifacts", assignmentId: assignment.assignmentId, task: "根据当前 Assignment 计划生成或修改学生版 TeX/PDF 与教师解答 Rmd，保留已有有效内容和样式。" }))}>生成/修改学生 TeX 与解答 Rmd</button>
										</div>
										{assignment.materials.length > 0 ? <ul className={styles.materialList}>{assignment.materials.map((material) => <li key={material.materialId}><strong>{material.name}</strong> · {material.kind} · 专属本地链接，按需读取</li>)}</ul> : <div className={styles.emptyState}>尚未选择专属资料文件夹。该 Assignment 仍可按上方要求生成，但不会获得课程或其他作业的资料。</div>}
										{assignment.draft && <div className={styles.assignmentDraft}>
											<h5>Assignment 计划与教师审阅稿</h5>
											<div className={styles.assignmentMarkdownReview}><MarkdownBody>{assignmentMarkdown(assignment, true, state.project)}</MarkdownBody></div>
											<div className={styles.downloadRow}><a className={styles.downloadLink} href={download("assignment-student", assignment.assignmentId)}>预览学生版 .md</a><a className={styles.downloadLink} href={download("assignment-teacher", assignment.assignmentId)}>预览教师版 .md</a></div>
										</div>}
										<AssignmentAssets key={`${assignment.assignmentId}:${workflowAssetRefresh}`} sessionId={sid} assignmentId={assignment.assignmentId} revision={assignment.revision}/>
										<JsonView label="查看 Assignment 草案与独立来源" value={{ assignmentId: assignment.assignmentId, materials: assignment.materials, draft: assignment.draft, review: assignment.review }}/>
										{assignment.status === "draft" && <><Field label="本次 Assignment 审查意见" hint="批准时可留空；要求修改时必须说明原因。" wide><textarea className={styles.reviewBox} rows={2} value={note} onChange={(event) => setNote(event.target.value)}/></Field><div className={styles.buttonRow}><button className={styles.primaryButton} type="button" disabled={busy} onClick={() => approve("review_assignment", assignment.assignmentId, assignment.revision, "approve")}>批准当前 Assignment</button><button className={styles.secondaryButton} type="button" disabled={busy || !note.trim()} onClick={() => approve("review_assignment", assignment.assignmentId, assignment.revision, "request-changes")}>要求修改</button></div></>}
									</article>
								); }} />
							</section>

							<section className={styles.workspaceSection} id="agent" tabIndex={-1}>
								<span className={styles.sectionNumber}>STEP 03</span>
								<h3>让 Agent 开始备课</h3>
								<p className={styles.sectionIntro}>选择生成内容或操作，统一备课流程会根据现有资产处理创建或修订。沿用这条 Pi 对话，完成的产物会回到工作区等待教师审阅。</p>
								<div className={styles.taskGrid}>{TASKS.map((task) => (
									<button className={styles.taskButton} type="button" key={task.title} disabled={busy} onClick={() => void perform(async () => { await launchWorkflow({productAction:task.productAction, course:true, task:task.message}); })}>
										<strong>{task.title}</strong><small>{task.description}</small>
									</button>
								))}</div>
								<Field label="选择备课课次" hint="按学期计划选择周次与主题；可随时切换到其他课次。" wide>
									<select value={slot ? selectedSlot : ""} disabled={busy || !state.semesterPlan?.sessions.length} onChange={(event) => setSelectedSlot(event.target.value)}>
										<option value="">{state.semesterPlan ? "请选择课次…" : "尚无学期计划"}</option>
										{state.semesterPlan?.sessions.map((item) => <option key={`${item.week}:${item.session}`} value={`${item.week}:${item.session}`}>第 {item.week} 周 · 第 {item.session} 次 · {item.title}</option>)}
									</select>
								</Field>
								<div className={styles.taskGrid}>{(["plan", "beamer"] as const).map((kind) => <div key={kind}>
									<button className={styles.taskButton} type="button" disabled={busy || !slot || kind === "beamer" && !selectedLesson} onClick={() => void perform(async () => { await launchWorkflow(kind === "plan" ? {productAction:"course-lesson-plan", week:slot!.week,session:slot!.session, task:"生成或按教师要求修改所选课次的单课教案，保留已有有效内容，保存待审阅草案。"} : {productAction:"course-beamer-deck",lessonId:selectedLesson!.lessonPlanId,task:"生成或按教师要求修改所选课次的 Beamer，保留已有有效内容、视觉与样式，编译 PDF 并等待教师审阅。"}); })}>
										<strong>{kind === "plan" ? "生成/修改单课教案" : "生成/修改所选课次 Beamer"}</strong><small>{lessonTasks.label}</small>
									</button>
                  {kind === "beamer" && <p className={styles.hint}>Beamer 完成后，可使用“生成教师讲稿”单独生成或更新讲稿。</p>}
								</div>)}
								<div>
									<button className={styles.taskButton} type="button" disabled={busy || !selectedDeck} onClick={() => void perform(async () => { await launchWorkflow({productAction:"course-teacher-notes",lessonId:selectedDeck!.lessonPlanId, task:"基于现有 Beamer 生成或修改教师讲稿 TeX/PDF，保持现有课件与有效讲稿内容。"}); })}>
										<strong>生成教师讲稿（TeX）</strong><small>{selectedDeck ? `基于 ${selectedDeck.title} · r${selectedDeck.revision}` : "请先生成所选课次的 Beamer"}</small>
									</button>
									{!selectedDeck && <p className={styles.hint}>只需要已有课件，不需要额外的学期计划或单课审批。</p>}
								</div>
                <p className={styles.hint}>单课教案是本节课的教学目标、讲解顺序和活动安排。Rmd 实验、交互 HTML 或组合产物，请在下方对话中直接提出要求。</p>
                <CourseWorkflowTaskControl sessionId={sid} controlRef={workflowControl} additionalRequirements={message} onReviewerBindingStale={onReviewerBindingStale} onRefresh={async () => { await refresh(); setWorkflowAssetRefresh(value => value + 1); }}/>
								</div>
								<Field label="额外要求" hint="点击上方生成任务时，会把这里的要求一起发送。直接点击“发送给 Agent”则只发送这里的内容。" wide>
									<textarea className={styles.messageBox} rows={4} value={message} onChange={(event) => setMessage(event.target.value)}/>
								</Field>
								<div className={styles.buttonRow}><button className={styles.primaryButton} type="button" disabled={busy || !message.trim()} onClick={() => void perform(async () => { await post({ action: "prompt", message }); setMessage(""); setNotice("输入内容已单独发送给 Agent。"); })}>发送给 Agent</button><Link className={styles.secondaryButton} href={`/?session=${encodeURIComponent(sid)}`}>在完整 Pi 页面打开此会话</Link></div>
							</section>

							<section className={styles.workspaceSection} id="review" tabIndex={-1}>
								<span className={styles.sectionNumber}>STEP 04</span>
								<h3>教师审批</h3>
								<p className={styles.sectionIntro}>Agent 不能替你批准计划。要求修改时必须填写意见，所有审批都绑定到当前版本与内容 Hash。</p>
								{data.deliveryTask && data.deliveryTask.status !== "question" && <article className={styles.reviewArticle} aria-label="当前交付任务"><h4>交付进度：{{routing:"正在确认完整要求",active:"持续处理中",completed:"交付检查通过",blocked:"未完成，需要处理阻碍",cancelled:"已停止"}[data.deliveryTask.status]}</h4><p>已自动续跑 {data.deliveryTask.rounds} 次。{data.deliveryTask.reason}</p><ul>{data.deliveryTask.requirements.map((item)=><li key={item.id}>{data.deliveryTask?.status === "completed" ? "✓ " : "待交付核对："}{item.text}</li>)}</ul></article>}
								{(data.revisionTasks ?? []).length > 0 && <div aria-label="Agent 修改进度"><ProgressiveList items={data.revisionTasks ?? []} label="修改记录" unit="条" getKey={(task) => task.requestId} searchText={(task) => `${task.note} ${task.action} ${task.status}`} renderItem={(task) => <article className={styles.reviewArticle}>
									<strong>{task.action === "review_semester" ? "学期计划" : task.action === "review_lesson" ? "单课计划" : "Assignment"} · {task.status === "completed" ? `已完成修改 · r${task.completedRevision}` : task.status === "failed" ? "发送失败" : task.running ? "已发送 · Agent 运行中" : "修改尚未完成"}</strong>
									<p>{task.note}</p>{task.error && <p role="alert">{task.error}</p>}
									{task.status !== "completed" && !task.running && <button className={styles.secondaryButton} type="button" disabled={busy} onClick={() => approve(task.action, task.targetId, task.baseRevision, "request-changes", task.note)}>重新发送修改要求</button>}
								</article>} /></div>}
								{state.semesterPlan ? <article className={styles.reviewArticle} id="semester-plan" tabIndex={-1}>
									<h4>学期计划 · r{state.semesterPlan.revision}<StatusBadge status={state.semesterPlan.status}/></h4>
									<SemesterPlanReview key={`${state.semesterPlan.semesterPlanId}:${state.semesterPlan.revision}`} plan={state.semesterPlan} materials={state.materials}/>
									<Field label="学期计划审查意见" hint="要求修改时填写具体周次、问题和期望改法；批准时可留空。" wide><textarea className={styles.reviewBox} rows={3} value={semesterNote} onChange={(event) => setSemesterNote(event.target.value)}/></Field>
									<div className={styles.buttonRow}><button className={styles.primaryButton} type="button" disabled={busy} onClick={() => approve("review_semester", state.semesterPlan!.semesterPlanId, state.semesterPlan!.revision, "approve", semesterNote)}>批准当前学期计划</button><button className={styles.secondaryButton} type="button" disabled={busy || !semesterNote.trim()} onClick={() => approve("review_semester", state.semesterPlan!.semesterPlanId, state.semesterPlan!.revision, "request-changes", semesterNote)}>要求修改</button></div>
									<JsonView label="查看原始数据与版本记录" value={state.semesterPlan}/>
									{state.semesterPlan.status === "changes-requested" && state.semesterPlan.review && !(data.revisionTasks ?? []).some((task) => task.targetId === state.semesterPlan!.semesterPlanId && task.baseRevision === state.semesterPlan!.revision) && <button className={styles.secondaryButton} type="button" disabled={busy} onClick={() => approve("review_semester", state.semesterPlan!.semesterPlanId, state.semesterPlan!.revision, "request-changes", state.semesterPlan!.review!.note)}>将已有审查意见发送给 Agent</button>}
								</article> : <div className={styles.emptyState}>Agent 尚未保存学期计划。请先在上一步生成。</div>}
								<div id="lessons" tabIndex={-1} className={styles.outputArticle}>
								<h4>单课教案</h4>
								{state.lessonPlans.length === 0 && <p className={styles.sectionIntro}>尚未生成单课教案。批准学期计划后，选择课次并生成。</p>}
								<ProgressiveList items={state.lessonPlans} label="单课教案" unit="份" getKey={(plan) => plan.lessonPlanId} searchText={(plan) => `${plan.title} ${plan.week} ${plan.session} ${plan.status}`} renderItem={(plan) => {
									const key = reviewKey("review_lesson", plan.lessonPlanId, plan.revision);
									const note = reviewNotes[key] ?? "";
									const setNote = (value: string) => setReviewNotes((current) => ({ ...current, [key]: value }));
									return <article className={styles.reviewArticle} key={plan.lessonPlanId}>
									<h4>第 {plan.week} 周第 {plan.session} 课 · {plan.title} · r{plan.revision}<StatusBadge status={plan.status}/></h4>
									<p><Link className={styles.downloadLink} href={`/course-builder/lesson?sessionId=${encodeURIComponent(sid)}&lessonPlanId=${encodeURIComponent(plan.lessonPlanId)}`} target="_blank">打开教案 · 阅读、编辑与审批 →</Link></p>
									<Field label="单课计划审查意见" wide><textarea className={styles.reviewBox} rows={2} value={note} onChange={(event) => setNote(event.target.value)}/></Field>
									<div className={styles.buttonRow}><button className={styles.primaryButton} type="button" disabled={busy} onClick={() => approve("review_lesson", plan.lessonPlanId, plan.revision, "approve")}>批准当前单课计划</button><button className={styles.secondaryButton} type="button" disabled={busy || !note.trim()} onClick={() => approve("review_lesson", plan.lessonPlanId, plan.revision, "request-changes")}>要求修改</button></div>
								</article>; }} />
								</div>
							</section>

							<CoverageCheckpoints snapshot={state} sessionId={sid} busy={busy} onReload={refresh} onGenerate={(lesson) => void perform(async () => {
								await launchWorkflow({productAction:"course-coverage-checkpoint",lessonId:lesson.lessonPlanId,task:"根据实际保存的教案、课件与来源整理本课覆盖记录，保留原教案和课件，等待教师确认。"});
								setNotice("已让 Agent 整理本课 Checkpoint；已有教案和课件保留，结果在覆盖进度中等待你核对。");
							})}/>
							<section className={styles.workspaceSection} id="outputs" tabIndex={-1}>
								<span className={styles.sectionNumber}>STEP 05</span>
								<h3>课件、可视化与最终验收</h3>
								<p className={styles.sectionIntro}>源码和日志检查只能发现结构问题。接受版本前，请打开 PDF，逐页检查字号、公式、图表、溢出和教学节奏。</p>
								{state.decks.length === 0 && <div className={styles.emptyState}>尚未生成 Beamer 课件。先批准单课计划，再让 Agent 生成课件。</div>}
								<ProgressiveList items={state.decks} label="课件" unit="份" getKey={(deck) => deck.deckId} searchText={(deck) => `${deck.title} ${deck.status} ${deck.revision}`} renderItem={(deck) => {
									const receipt = state.compileReceipts.filter((item) => item.deckId === deck.deckId && item.deckRevision === deck.revision && item.sourceHash === deck.sourceHash).at(-1);
									const review = state.deckReviews.filter((item) => item.deckId === deck.deckId && item.deckRevision === deck.revision && item.sourceHash === deck.sourceHash && item.compileReceiptId === (receipt?.receiptId ?? null)).at(-1);
									const notes = (state.teacherNotes ?? []).find((item) => item.deckId === deck.deckId);
									const notesReceipts = notes ? (((state as State["snapshot"] & { teacherNotesCompileReceipts?: TeacherNotesCompileReceiptView[] }).teacherNotesCompileReceipts ?? []).filter((item) => item.notesId === notes.notesId && item.notesRevision === notes.revision && item.sourceHash === notes.sourceHash).sort((left, right) => (left.createdAt ?? "").localeCompare(right.createdAt ?? ""))) : [];
									const notesReceipt = notesReceipts.at(-1);
									const key = `${deck.deckId}:${deck.revision}:${receipt?.receiptId}`;
									const accepted = deck.status === "accepted" && deck.acceptedReceiptId === receipt?.receiptId;
									const acceptanceReason = accepted ? "当前版本已验收。"
										: !receipt ? "当前版本尚未编译，请先点击“编译当前源码”。"
										: !receipt.succeeded ? "当前版本编译失败，请查看编译日志，修正源码后重新编译。"
										: !review ? "当前版本尚未检查源码和日志，请点击“检查源码和日志”。"
										: review.status !== "pass" ? `源码与日志检查未通过（${review.score} 分），请处理下方问题后重新检查。`
										: !visualChecked[key] ? "编译与源码检查已通过。请打开当前 PDF，逐页检查后勾选确认。" : null;
									return <article className={styles.outputArticle} key={deck.deckId}>
										<h4>{deck.title} · r{deck.revision}<StatusBadge status={deck.status}/></h4>
										<div className={styles.downloadRow}><a className={styles.downloadLink} href={download("tex", deck.deckId)}>编辑 .tex</a>{receipt?.pdfHash && <a className={styles.downloadLink} href={download("pdf", receipt.receiptId)} target="_blank">打开 PDF</a>}{receipt && <a className={styles.downloadLink} href={download("log", receipt.receiptId)}>预览编译日志</a>}</div>
										<div className={styles.downloadRow}>{notes ? <><span>教师讲稿 · r{notes.revision} · 来源课件 r{notes.deckRevision}{(notes.staleReasons ?? []).length > 0 ? ` · ${(notes.staleReasons ?? []).join("；")}` : ""}{notesReceipt ? notesReceipt.succeeded ? " · PDF 已编译" : " · PDF 编译失败" : " · 尚未编译 PDF"}</span><a className={styles.downloadLink} href={download("teacher-notes", notes.notesId)}>打开 / 编辑教师讲稿 .tex</a>{notesReceipt?.succeeded && <a className={styles.downloadLink} href={download("teacher-notes-pdf", notesReceipt.receiptId)}>打开教师讲稿 PDF</a>}{notesReceipt && <a className={styles.downloadLink} href={download("teacher-notes-log", notesReceipt.receiptId)}>预览讲稿编译日志</a>}</> : <span>尚未生成教师讲稿（TeX）</span>}</div>
										<div className={styles.buttonRow}><button className={styles.secondaryButton} type="button" disabled={busy || !data.compilerEnabled} onClick={() => void perform(() => post({ action: "command", command: { action: "compile", id: deck.deckId, expectedRevision: deck.revision } }))}>编译当前源码</button><button className={styles.secondaryButton} type="button" disabled={busy} onClick={() => void perform(() => post({ action: "command", command: { action: "review_deck", id: deck.deckId } }))}>检查源码和日志</button><button className={styles.secondaryButton} type="button" disabled={busy} onClick={() => void perform(async () => { await launchWorkflow({productAction:"course-teacher-notes",lessonId:deck.lessonPlanId,task:"基于现有课件生成或修改教师讲稿 TeX/PDF，保留现有有效解释和未要求修改的内容。"}); })}>生成/更新教师讲稿（TeX）</button></div>
										<JsonView label="Frame 大纲与版本身份" value={deck}/><JsonView label="实际编译回执" value={receipt ?? "当前版本尚未编译。"}/><JsonView label="源码与日志检查" value={review ?? "当前版本尚未检查源码和日志。"}/>
										<div className={styles.acceptanceStatus} id={`acceptance-${deck.deckId}`} role="status">
											<p>{busy ? "正在处理工作区操作，请稍候。" : acceptanceReason ?? "检查已完成，可以接受当前版本。"}</p>
											{review?.status === "fail" && <ul>{review.issues.map((issue, index) => <li key={index}>{issue.location && `${issue.location}：`}{issue.message}</li>)}</ul>}
										</div>
										<label className={styles.checkbox}><input type="checkbox" checked={visualChecked[key] ?? false} onChange={(event) => setVisualChecked((current) => ({ ...current, [key]: event.target.checked }))}/><span>我已打开当前 PDF，逐页检查视觉效果和教学内容。</span></label>
										<div className={styles.buttonRow}><button className={styles.primaryButton} type="button" aria-describedby={`acceptance-${deck.deckId}`} disabled={busy || acceptanceReason !== null} onClick={() => void perform(() => post({ action: "accept", id: deck.deckId, expectedRevision: deck.revision, compileReceiptId: receipt?.receiptId, reviewId: review?.reviewId, visualChecked: true }))}>{accepted ? "当前版本已验收" : "接受当前有据版本"}</button>{deck.status === "accepted" && <button className={styles.secondaryButton} type="button" disabled={busy} onClick={() => void perform(() => post({ action: "revoke_acceptance", id: deck.deckId, expectedRevision: deck.revision }))}>取消验收</button>}</div>
										<p>可随时取消验收，也可直接编辑 .tex 或告诉 Agent 修改要求；新草稿完成验收后只保留当前验收版本。</p>
									</article>;
								}} />
								<div className={styles.outputArticle} id="codes" tabIndex={-1}>
									<h4>Codes</h4>
									<p className={styles.sectionIntro}>本课 R Markdown 从这里打开审阅。任务临时目录不是审阅入口，成功入库后会删掉。</p>
									{state.materials.some((material) => /\.rmd$/i.test(material.name)) ? <ProgressiveList items={state.materials.filter((material) => /\.rmd$/i.test(material.name))} label="代码" unit="份" previewCount={5} className={styles.downloadRow} getKey={(material) => material.materialId} searchText={(material) => material.name} renderItem={(material) => <a className={styles.downloadLink} href={download("material", material.materialId)} target="_blank" rel="noreferrer">Codes · {material.name}</a>} /> : <div className={styles.emptyState}>还没有可审阅的 R Markdown。</div>}
								</div>
								<div className={styles.outputArticle} id="visuals" tabIndex={-1}>
									<h4>教学可视化</h4>
									<p className={styles.sectionIntro}>课堂用可视化应生成保存在课程素材目录里的独立交互网页：有真实控件，参数变化时实时重画，并可单独开一页上课使用。固定渲染器仅保留给明确需要的静态、确定性图示。</p>
									{state.visuals.length > 0 ? <ProgressiveList items={state.visuals} label="可视化" unit="个" className={styles.visualList} getKey={(visual) => visual.visualId} searchText={(visual) => `${visual.title ?? ""} ${visual.learningPurpose}`} renderItem={(visual) => <div className={styles.visualItem}><p><strong>{visual.title ?? "教学可视化"}</strong>{visual.format === "interactive-html" && " · 独立交互网页"}</p><p>{visual.learningPurpose}</p><a className={styles.downloadLink} href={download("visual", visual.visualId)} target="_blank" rel="noreferrer" {...(visual.format === "interactive-html" ? {"data-standalone-visual": true} : {})}>{visual.format === "interactive-html" ? "打开交互网页" : "打开固定图示"}</a></div>} /> : <div className={styles.emptyState}>还没有单独生成的可视化。可在上方额外要求里说明“学生操作什么、实时观察哪张图、由此理解什么”，再让 Agent 生成独立 HTML。</div>}
									<JsonView label="查看可视化规格与生成记录" value={state.visuals}/>
								</div>
							</section>
						</div>
					</div>
				</>
			)}
			{materialFolderTarget && <DirectoryPicker error={error} busy={busy} onCancel={() => setMaterialFolderTarget(null)} onSelect={(path) => void perform(() => linkMaterialDirectory(path))}/>}
		</PageFrame>
	);
}

function SessionWorkspace() {
	const sessionId = useSearchParams().get("sessionId") ?? "";
	return <Workspace key={sessionId} sessionId={sessionId}/>;
}

export default function CourseBuilderPage() {
	return <I18nProvider><Suspense fallback={<PageFrame sessionId=""><div className={styles.loading}><span className={styles.spinner}/><strong>正在打开备课工作区…</strong></div></PageFrame>}><SessionWorkspace/></Suspense></I18nProvider>;
}
