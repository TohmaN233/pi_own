"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { projectAction } from "@/lib/project-workspaces-client";
import type { SessionInfo } from "@/lib/types";
import styles from "../mode-packs/NewConversationModePicker.module.css";

type CourseChoice = { id: string; courseId: string; title: string; createdAt: string };
const courseDate = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });

export function NewCourseConversation({ onCreated, onBack }: { onCreated: (session: SessionInfo) => void; onBack?: () => void }) {
  const titleId = useId();
  const [courses, setCourses] = useState<CourseChoice[] | null>(null);
  const [courseId, setCourseId] = useState("");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [creating, setCreating] = useState(false);
  const requests = useRef(new Map<string, string>());

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    void (async () => {
      const response = await fetch("/api/course-builder?view=project-choices", { cache: "no-store", signal: controller.signal });
      const result = await response.json() as { projects?: CourseChoice[]; error?: string };
      if (!response.ok || !result.projects) throw new Error(result.error ?? "无法读取课程列表");
      if (!controller.signal.aborted) setCourses(result.projects);
    })().catch((cause) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => controller.abort();
  }, [attempt]);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!courseId || creating) return;
    const requestId = requests.current.get(courseId) ?? crypto.randomUUID();
    requests.current.set(courseId, requestId);
    setError("");
    setCreating(true);
    try {
      const result = await projectAction({ action: "new_conversation", projectId: courseId, title: "新对话", requestId });
      if (!result.session) throw new Error("课程对话已保存，但未能读取对话信息。");
      onCreated(result.session);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setCreating(false);
    }
  }

  return <section className={styles.picker} aria-labelledby={titleId}>
    <div className={styles.content}>
      <h2 id={titleId}>新建备课对话</h2>
      {error && <div role="alert" className={styles.error}>{error} {!courses && <button type="button" onClick={() => setAttempt(value => value + 1)}>重试</button>}</div>}
      {!courses && !error && <p role="status">正在读取课程…</p>}
      {courses?.length === 0 && <p>请先在<Link href="/course-builder">备课工作区</Link>建立课程。</p>}
      {!!courses?.length && <form aria-labelledby={titleId} className={styles.courseForm} onSubmit={create}>
        <label>所属课程
          <select required name="courseId" value={courseId} disabled={creating} onChange={(event) => setCourseId(event.target.value)}>
            <option value="" disabled>请选择课程</option>
            {courses.map(course => {
              const sameCourseName = course.courseId && courses.some(other => other.id !== course.id && other.courseId === course.courseId && other.title === course.title);
              const createdAt = new Date(course.createdAt);
              return <option key={course.id} value={course.id}>
                {course.title}{course.courseId ? ` · ${course.courseId}` : ""}{sameCourseName && Number.isFinite(createdAt.getTime()) ? ` · ${courseDate.format(createdAt)}` : ""}
              </option>;
            })}
          </select>
        </label>
        <button type="submit" disabled={creating}>{creating ? "正在创建…" : "新建对话"}</button>
      </form>}
      {onBack && <button className={styles.courseBack} type="button" disabled={creating} onClick={onBack}>返回选择模式</button>}
    </div>
  </section>;
}
