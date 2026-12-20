"use client";

import { useEffect, useId, useState } from "react";
import { getNewConversationModes, type NewConversationMode } from "@/lib/mode-pack-client";
import { singleAvailableMode } from "@/lib/new-conversation-mode";
import styles from "./NewConversationModePicker.module.css";

function ModeChoice({ mode, onSelect }: { mode: NewConversationMode; onSelect: (modePackId: string) => void }) {
  const id = useId();
  return <li><button type="button" aria-disabled={!mode.selectable || undefined} aria-labelledby={`${id}-title`} aria-describedby={`${id}-detail`}
    onClick={() => { if (mode.selectable) onSelect(mode.modePackId); }}>
    <strong id={`${id}-title`}>{mode.title}</strong>
    <span id={`${id}-detail`}>{mode.description}{!mode.selectable && <small> {mode.reason || "此模式暂不可用"}</small>}</span>
  </button></li>;
}

/** A fresh conversation has no runtime until a mode has been chosen. */
export function NewConversationModePicker({ cwd, onSelect }: { cwd: string; onSelect: (modePackId: string) => void }) {
  const [modes, setModes] = useState<NewConversationMode[] | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setModes(null); setError("");
    void getNewConversationModes(cwd, controller.signal).then(items => {
      if (controller.signal.aborted) return;
      const automatic = singleAvailableMode(items);
      if (automatic) { onSelect(automatic); return; }
      setModes(items);
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => controller.abort();
  }, [cwd, onSelect, attempt]);

  return <section className={styles.picker} aria-labelledby="new-conversation-mode-title">
    <div className={styles.content}>
      <h2 id="new-conversation-mode-title">选择对话模式</h2>
      <p>选择这次对话要使用的模式。</p>
      {error && <div role="alert" className={styles.error}>{error} <button type="button" onClick={() => setAttempt(value => value + 1)}>重试</button></div>}
      {!modes && !error && <p role="status">正在读取可用模式…</p>}
      {modes && modes.length === 0 && <p role="alert" className={styles.error}>没有已启动的可用模式，请检查启动设置。</p>}
      {modes && modes.length > 0 && <ul className={styles.options} role="list">
        {modes.map(mode => <ModeChoice key={mode.modePackId} mode={mode} onSelect={onSelect} />)}
      </ul>}
    </div>
  </section>;
}
