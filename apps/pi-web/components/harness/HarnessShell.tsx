"use client";

import { type ReactNode, useState } from "react";
import { ModePackOverlay, type ModePackStatusKind } from "@/components/mode-packs/ModePackOverlay";
import { HarnessShell as LearningHarnessShell } from "./HarnessShellBase";
import styles from "./HarnessShellModePack.module.css";

/** Show one Mode Pack selector: the reviewed learner bar for courses, or the generic Pi Own bar otherwise. */
export function HarnessShell({ children, capabilities }: { children: ReactNode; capabilities: { courseWorkspace: boolean; studyWorkspace: boolean; learningHarness: boolean } }) {
  const [kind, setKind] = useState<ModePackStatusKind>(null);
  return (
    <div className={kind === "generic" ? styles.generic : styles.shell}>
      <ModePackOverlay onStatusKind={setKind} courseWorkspace={capabilities.courseWorkspace} />
      {capabilities.learningHarness ? <LearningHarnessShell>{children}</LearningHarnessShell> : <div className={styles.lightweight}><div className={styles.spacer} aria-hidden="true" />{children}</div>}
    </div>
  );
}
