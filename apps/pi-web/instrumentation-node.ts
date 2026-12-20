import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { configureHttpDispatcher } from "./lib/http-dispatcher";
import { closeAllAgentEventStreams } from "./lib/agent-event-stream";
import { sweepShellOutput } from "./lib/shell-output-retention";
import { getStartupConfig } from "./lib/startup-config";
import { getHostLauncherPid, startHostLauncherLifetime } from "./lib/host-launcher-lifetime";

export function registerNodeInstrumentation(): void {
  configureHttpDispatcher();
  const launcherPid = getHostLauncherPid();
  if (launcherPid !== undefined) startHostLauncherLifetime(launcherPid, async () => {
    const { prepareHostUpgrade } = await import("./lib/rpc-manager");
    await prepareHostUpgrade({ unattended: true });
    console.info("[pi-web] launcher and browser pages closed; Host drained");
    process.exit(0);
  });
  const maintainShellOutput = () => void sweepShellOutput(getAgentDir())
    .catch(error => console.error("[shell-output] scheduled retention failed", error));
  maintainShellOutput();
  const shellMaintenance = setInterval(maintainShellOutput, 24 * 60 * 60 * 1000).unref();
  // Close SSE connections so Next can finish a graceful shutdown.
  const shutdownStreams = () => {
    clearInterval(shellMaintenance);
    closeAllAgentEventStreams();
  };
  process.on("SIGINT", shutdownStreams);
  process.on("SIGTERM", shutdownStreams);
  console.info("[pi-web] runtime storage", {
    agentDirectory: getAgentDir(),
    harnessDirectory: resolve(process.env.PI_LEARNING_HARNESS_DIR || join(getAgentDir(), "learning-harness")),
  });
  // This Host-owned reader opens only an existing identity journal. Runtime
  // activation remains asynchronous, mode-selected and owner-authorized.
  const startup = getStartupConfig();
  if ((startup.all || startup.modules.some((module) => module.startsWith("module:") || module.startsWith("package:")))
    && existsSync(join(getAgentDir(), "ohmygame", "runtime-data", "background-jobs.sqlite"))) {
    const startedAt = Math.floor(Date.now() - process.uptime() * 1000);
    void import("./lib/ohmygame-background-bootstrap")
      .then(({ registerOhMyGameBackgroundBootstrap }) => registerOhMyGameBackgroundBootstrap({ startedAt }))
      .catch((error) => console.error("[pi-web] OhMyGame background recovery could not initialize", error));
  }
}
