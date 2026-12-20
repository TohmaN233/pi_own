const CHECK_INTERVAL_MS = 2_000;
const NO_OWNER_GRACE_MS = 15_000;

export function getHostLauncherPid(): number | undefined {
  const value = Number(process.env.PI_WEB_LAUNCHER_PID);
  return Number.isSafeInteger(value) && value > 0 && value !== process.pid ? value : undefined;
}

export function createHostLauncherLifetime(options: {
  terminalPresent(): boolean;
  stop(): Promise<void>;
  onStopError(error: unknown): void;
  now?: () => number;
  graceMs?: number;
}) {
  let pages = 0;
  let absentSince: number | undefined;
  let stopping = false;
  let stopped = false;
  const now = options.now ?? Date.now;
  return {
    acquirePage(): () => void {
      pages++;
      absentSince = undefined;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        pages--;
      };
    },
    async check(): Promise<void> {
      if (stopping || stopped) return;
      if (pages > 0 || options.terminalPresent()) {
        absentSince = undefined;
        return;
      }
      const current = now();
      absentSince ??= current;
      if (current - absentSince < (options.graceMs ?? NO_OWNER_GRACE_MS)) return;
      stopping = true;
      try {
        await options.stop();
        stopped = true;
      } catch (error) { options.onStopError(error); }
      finally { stopping = false; }
    },
  };
}

declare global {
  var __piWebLauncherLifetime: ReturnType<typeof createHostLauncherLifetime> | undefined;
}

export function startHostLauncherLifetime(pid: number, stop: () => Promise<void>): void {
  if (globalThis.__piWebLauncherLifetime) return;
  let lastError: string | undefined;
  const lifetime = createHostLauncherLifetime({
    terminalPresent() {
      try { process.kill(pid, 0); return true; }
      catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
    },
    stop,
    onStopError(error) {
      const message = error instanceof Error ? error.message : String(error);
      if (lastError !== message) console.warn("[pi-web] unattended Host is waiting for safe shutdown", message);
      lastError = message;
    },
  });
  globalThis.__piWebLauncherLifetime = lifetime;
  setInterval(() => void lifetime.check(), CHECK_INTERVAL_MS).unref();
}
