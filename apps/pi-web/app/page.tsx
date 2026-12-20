import { getStartupConfig } from "@/lib/startup-config";
import { Suspense } from "react";
import { AppShell } from "@/components/AppShell";
import { HarnessShell } from "@/components/harness/HarnessShell";
import { I18nProvider } from "@/hooks/useI18n";

export default function Home() {
  const startup = getStartupConfig();
  return (
    <Suspense>
      <I18nProvider>
        <HarnessShell capabilities={startup.capabilities}>
          <AppShell courseBuilderOnly={startup.modules.length === 1 && startup.modules[0] === "course-builder"} />
        </HarnessShell>
      </I18nProvider>
    </Suspense>
  );
}
