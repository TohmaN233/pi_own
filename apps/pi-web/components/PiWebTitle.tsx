"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { AppUpdateResponse } from "@/lib/api-types";

/**
 * The sidebar's brand with the files below the sessions (its toolbar row,
 * components/SessionSidebar.tsx; the tabs layout has its tabs there), with
 * the old sidebar's easter egg: a click scrambles "Pi Web" into the versions
 * (pi-web's, a "p", pi's) in the accent; they scramble back after
 * VERSION_SHOWN_MS, or at once on a second click.
 */

export const BRAND_TEXT = "Pi Web";
/** How long the versions stay, counted from the click that showed them. */
export const VERSION_SHOWN_MS = 3000;
/** The text settles left to right over its length times this many frames. */
export const SCRAMBLE_FRAMES_PER_CHAR = 4;
export const SCRAMBLE_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*";

/** The versions as the brand shows them: "0.11.0p1.1.0". */
export function brandVersionText(appVersion: string | undefined, piVersion: string | undefined): string {
  return `${appVersion ?? "0.0.0"}p${piVersion ?? "0.0.0"}`;
}

/** How many frames `target` takes to settle. */
export function scrambleFrameCount(target: string): number {
  return target.length * SCRAMBLE_FRAMES_PER_CHAR;
}

/**
 * The scramble's text at `frame` (from 0): spaces kept, the characters
 * settling left to right, every one not yet settled random; `target` itself
 * from the last frame on. The length never changes, so in the brand's code
 * type neither does the width while it scrambles.
 */
export function scrambleFrame(target: string, frame: number, random: () => number = Math.random): string {
  const total = scrambleFrameCount(target);
  if (frame >= total) return target;
  const settled = Math.floor((frame / total) * target.length);
  let text = "";
  for (let index = 0; index < target.length; index++) {
    const char = target[index];
    text += char === " " || index < settled ? char : SCRAMBLE_CHARS[Math.floor(random() * SCRAMBLE_CHARS.length)];
  }
  return text;
}

/**
 * `target`, scrambled into place whenever it changes (never on mount): one
 * frame at a time until every character has settled. Under
 * prefers-reduced-motion the text is swapped at once.
 */
function useScramble(target: string): string {
  const [text, setText] = useState(target);
  const shownRef = useRef(target);
  useEffect(() => {
    if (shownRef.current === target) return;
    shownRef.current = target;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      setText(target);
      return;
    }
    const totalFrames = scrambleFrameCount(target);
    let frame = 0;
    let request = 0;
    const step = () => {
      frame += 1;
      setText(scrambleFrame(target, frame));
      if (frame < totalFrames) request = requestAnimationFrame(step);
    };
    // The new length at once, so the row is fitted to it before it paints.
    setText(scrambleFrame(target, 0));
    request = requestAnimationFrame(step);
    return () => cancelAnimationFrame(request);
  }, [target]);
  return text;
}

export function PiWebTitle({ onWidthChange }: {
  /**
   * After a commit that changed the text's length (in its code type, its
   * width): the toolbar row fits its labels again, before that paints.
   */
  onWidthChange?: () => void;
}) {
  const { t } = useI18n();
  const [versionShown, setVersionShown] = useState(false);
  const [piUpdate, setPiUpdate] = useState<AppUpdateResponse | null>(null);
  const [webUpdate, setWebUpdate] = useState<AppUpdateResponse | null>(null);
  const [webCheck, setWebCheck] = useState<"idle" | "checking" | "current" | "error">("idle");
  const [webCheckError, setWebCheckError] = useState<string | null>(null);
  const revertTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const appVersion = process.env.NEXT_PUBLIC_APP_VERSION;
  const piVersion = process.env.NEXT_PUBLIC_PI_VERSION;
  const text = useScramble(versionShown ? brandVersionText(appVersion, piVersion) : BRAND_TEXT);

  useLayoutEffect(() => {
    onWidthChange?.();
  }, [text.length, onWidthChange, webCheck, webUpdate, piUpdate]);

  useEffect(() => {
    let cancelled = false;
    void fetch("/api/pi-core-update", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Pi core update check returned HTTP ${response.status}`);
        return await response.json() as AppUpdateResponse;
      })
      .then((result) => {
        if (!cancelled && result.updateAvailable && result.latestVersion && result.releaseUrl) setPiUpdate(result);
      })
      .catch((error: unknown) => {
        if (!cancelled) console.warn("[pi-web] Pi core update status is unavailable", error);
      });
    return () => { cancelled = true; };
  }, []);

  const checkWebUpdate = useCallback(async () => {
    setWebCheck("checking");
    setWebCheckError(null);
    try {
      const response = await fetch("/api/app-update?refresh=1", { cache: "no-store" });
      const result = await response.json() as AppUpdateResponse & { error?: string };
      if (!response.ok || result.error) throw new Error(result.error ?? `HTTP ${response.status}`);
      setWebUpdate(result.updateAvailable ? result : null);
      setWebCheck(result.updateAvailable ? "idle" : "current");
    } catch (error) {
      setWebCheckError(error instanceof Error ? error.message : String(error));
      setWebCheck("error");
      console.warn("[pi-web] manual update check failed", error);
    }
  }, []);

  useEffect(() => () => {
    if (revertTimerRef.current) clearTimeout(revertTimerRef.current);
  }, []);

  const handleClick = () => {
    if (revertTimerRef.current) clearTimeout(revertTimerRef.current);
    revertTimerRef.current = null;
    if (versionShown) {
      setVersionShown(false);
      return;
    }
    setVersionShown(true);
    revertTimerRef.current = setTimeout(() => {
      revertTimerRef.current = null;
      setVersionShown(false);
    }, VERSION_SHOWN_MS);
  };

  // The name says what the click shows, so the versions need no click (and
  // no scrambled text is ever read out: the name stays the same).
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
    <button
      type="button"
      className={`sidebar-brand${versionShown ? " is-version" : ""}`}
      aria-label={t("sidebar.brandLabel", { app: appVersion ?? "0.0.0", pi: piVersion ?? "0.0.0" })}
      onClick={handleClick}
    >
      {text}
    </button>
    <button type="button" onClick={() => void checkWebUpdate()} disabled={webCheck === "checking"} title={webCheckError ?? "检查 Pi Web 更新"} aria-label="检查 Pi Web 更新" style={{ background: "none", border: 0, padding: 0, color: webCheck === "error" ? "#f87171" : "var(--text-muted)", cursor: "pointer", fontSize: 10, whiteSpace: "nowrap" }}>
      {webCheck === "checking" ? "检查中…" : webCheck === "current" ? "已是最新" : webCheck === "error" ? "检查失败" : "检查更新"}
    </button>
    {webUpdate && <a href={webUpdate.releaseUrl} target="_blank" rel="noopener noreferrer" title={t("appUpdate.releaseNotes", { version: webUpdate.latestVersion })} style={{ color: "var(--accent)", fontSize: 10, whiteSpace: "nowrap" }}>web ↑ v{webUpdate.latestVersion}</a>}
    {piUpdate && <a href={piUpdate.releaseUrl} target="_blank" rel="noopener noreferrer" title={t("piCoreUpdate.releaseNotes", { version: piUpdate.latestVersion })} aria-label={t("piCoreUpdate.releaseNotes", { version: piUpdate.latestVersion })} style={{ color: "var(--accent)", fontSize: 10, whiteSpace: "nowrap" }}>↑ v{piUpdate.latestVersion}</a>}
    </div>
  );
}
