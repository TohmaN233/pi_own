import {
  createBashToolDefinition,
  createLocalBashOperations,
  createLocalPowerShellOperations,
  createPowerShellToolDefinition,
  getAgentDir,
  type BashOperations,
  type InlineExtension,
  type LoadExtensionsResult,
} from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { retainClosedShellOutput } from "./shell-output-retention";

async function executeWithOutputRetention<T extends { details?: { fullOutputPath?: string } }>(
  execute: (track: (partial: { details?: { fullOutputPath?: string } }) => void) => Promise<T>,
): Promise<T> {
  let outputPath: string | undefined;
  let result: T;
  try {
    result = await execute(partial => { outputPath = partial.details?.fullOutputPath ?? outputPath; });
  } catch (commandError) {
    if (outputPath) {
      try { await retainClosedShellOutput(getAgentDir(), outputPath); }
      catch (retentionError) { throw new AggregateError([commandError, retentionError], "Shell command and output retention both failed"); }
    }
    throw commandError;
  }
  outputPath = result.details?.fullOutputPath ?? outputPath;
  if (outputPath) await retainClosedShellOutput(getAgentDir(), outputPath);
  return result;
}

const HOST_EXTENSION_NAME = "pi-web-project-command-environment";
const HOST_EXTENSION_PATH = `<inline:${HOST_EXTENSION_NAME}>`;
const HOST_POWERSHELL_EXTENSION_NAME = "pi-web-project-command-environment-powershell";
const HOST_POWERSHELL_EXTENSION_PATH = `<inline:${HOST_POWERSHELL_EXTENSION_NAME}>`;
// Pi's own abort path settles well within this once the process tree is gone.
const ABORT_SETTLE_GRACE_MS = 1000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

type ProjectShellSettings = {
  getShellCommandPrefix(): string | undefined;
  getShellPath(): string | undefined;
};

type ProjectCommandBashOperationsOptions = {
  abortSettleGraceMs?: number;
  agentBinDir?: string;
  runtimeBinDirs?: string[];
  baseEnvironment?: NodeJS.ProcessEnv;
  localOperations?: BashOperations;
  platform?: NodeJS.Platform;
  shellPath?: string;
};

type BashExecResult = Awaited<ReturnType<BashOperations["exec"]>>;

function isHostRuntimeVariable(name: string, platform: NodeJS.Platform): boolean {
  const comparableName = platform === "win32" ? name.toUpperCase() : name;
  return comparableName === "PORT"
    || comparableName === "NODE_ENV"
    || comparableName.startsWith("NEXT_")
    // The browser login password guards this server; commands run on behalf of
    // a project (and the model reading their output) have no use for it.
    || comparableName === "PI_WEB_PASSWORD";
}

export function sanitizeProjectCommandEnvironment(
  baseEnvironment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const environment = { ...baseEnvironment };
  for (const name of Object.keys(environment)) {
    if (isHostRuntimeVariable(name, platform)) delete environment[name];
  }
  return environment;
}

function withBinDirectories(
  environment: NodeJS.ProcessEnv,
  binDirectories: readonly string[],
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const pathKey = platform === "win32"
    ? Object.keys(environment).find((name) => name.toUpperCase() === "PATH") ?? "PATH"
    : "PATH";
  const pathDelimiter = platform === "win32" ? ";" : ":";
  const currentPath = environment[pathKey] ?? "";
  const pathEntries = currentPath.split(pathDelimiter).filter(Boolean);
  const additions = binDirectories.filter((directory) => !pathEntries.includes(directory));
  if (additions.length) {
    environment[pathKey] = [...additions, currentPath].filter(Boolean).join(pathDelimiter);
  }
  return environment;
}

export function createProjectCommandBashOperations(
  options: ProjectCommandBashOperationsOptions = {},
): BashOperations {
  const {
    abortSettleGraceMs = ABORT_SETTLE_GRACE_MS,
    agentBinDir = join(getAgentDir(), "bin"),
    runtimeBinDirs = [],
    baseEnvironment = process.env,
    localOperations = createLocalBashOperations({ shellPath: options.shellPath }),
    platform = process.platform,
  } = options;

  return {
    exec(command, cwd, executionOptions) {
      const environment = withBinDirectories(
        sanitizeProjectCommandEnvironment(executionOptions.env ?? baseEnvironment, platform),
        [agentBinDir, ...runtimeBinDirs],
        platform,
      );
      const { onData, signal, timeout } = executionOptions;
      let released = false;
      const execution = localOperations.exec(command, cwd, {
        ...executionOptions,
        env: environment,
        // Callers finalize their output once the command is released; a
        // survivor must not append to it afterwards.
        onData: (data) => {
          if (!released) onData(data);
        },
      });
      // Pi rejects any other timeout before it starts the command.
      const timeoutMs = typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
        ? timeout * 1000
        : undefined;
      if (!signal && timeoutMs === undefined) return execution;

      // On Stop or a timeout, pi kills the shell's process tree but then keeps
      // reading until every inherited stdout/stderr handle falls idle. A
      // descendant the kill cannot reach (its own session on POSIX, an orphan
      // `taskkill /T` misses on Windows) can keep writing and hold the tool
      // call, and with it Stop and any steering, until the script ends on its
      // own (#647). The errors are pi's own, so the bash tool reports them as
      // "Command aborted" and "Command timed out".
      return new Promise<BashExecResult>((resolve, reject) => {
        const timers: ReturnType<typeof setTimeout>[] = [];
        const release = () => {
          released = true;
          for (const timer of timers) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        };
        const releaseAfter = (delayMs: number, error: Error) => {
          timers.push(setTimeout(() => {
            release();
            reject(error);
          }, Math.min(delayMs, MAX_TIMER_DELAY_MS)));
        };
        const onAbort = () => releaseAfter(abortSettleGraceMs, new Error("aborted"));
        if (timeoutMs !== undefined) {
          releaseAfter(timeoutMs + abortSettleGraceMs, new Error(`timeout:${timeout}`));
        }
        execution.then((result) => {
          release();
          resolve(result);
        }, (error: unknown) => {
          release();
          reject(error);
        });
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}

/** PowerShell receives the identical command-local environment as Bash. The
 * private runtime bin path is supplied only to the spawned command, never by
 * mutating the web host's process environment. */
export function createProjectCommandPowerShellOperations(
  options: ProjectCommandBashOperationsOptions = {},
): BashOperations {
  const {
    agentBinDir = join(getAgentDir(), "bin"),
    runtimeBinDirs = [],
    baseEnvironment = process.env,
    localOperations = createLocalPowerShellOperations(),
    platform = process.platform,
  } = options;

  return {
    exec(command, cwd, executionOptions) {
      const environment = withBinDirectories(
        sanitizeProjectCommandEnvironment(executionOptions.env ?? baseEnvironment, platform),
        [agentBinDir, ...runtimeBinDirs],
        platform,
      );
      return localOperations.exec(command, cwd, { ...executionOptions, env: environment });
    },
  };
}

export function createProjectCommandBashExtension(options: {
  cwd: string;
  settings: ProjectShellSettings;
  runtimeBinDirs?: string[];
}): InlineExtension {
  return {
    name: HOST_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      const displayDefinition = createBashToolDefinition(options.cwd);
      pi.registerTool({
        ...displayDefinition,
        // This stands in for pi's built-in bash, so like it, it is active only when named:
        // by `defaultTools` (pi's default list names it), a preset or `set_tools`. Otherwise
        // pi turns it on at every start and reload, as it does any extension tool, whatever
        // `defaultTools` leaves out (#1235).
        defaultActive: false,
        execute(toolCallId, params, signal, onUpdate, context) {
          const executionDefinition = createBashToolDefinition(options.cwd, {
            commandPrefix: options.settings.getShellCommandPrefix(),
            operations: createProjectCommandBashOperations({
              shellPath: options.settings.getShellPath(),
              runtimeBinDirs: options.runtimeBinDirs,
            }),
          });
          return executeWithOutputRetention(track => executionDefinition.execute(toolCallId, params, signal, partial => {
            track(partial);
            onUpdate?.(partial);
          }, context));
        },
      });
    },
  };
}

/** Match the native PowerShell tool's activation while isolating its child
 * environment. Keep it separate from Bash so user overrides remain independent. */
export function createProjectCommandPowerShellExtension(options: {
  cwd: string;
  runtimeBinDirs?: string[];
}): InlineExtension {
  return {
    name: HOST_POWERSHELL_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      const powerShellDefinition = createPowerShellToolDefinition(options.cwd);
      pi.registerTool({
        ...powerShellDefinition,
        defaultActive: false,
        execute(toolCallId, params, signal, onUpdate, context) {
          const executionDefinition = createPowerShellToolDefinition(options.cwd, {
            operations: createProjectCommandPowerShellOperations({
              runtimeBinDirs: options.runtimeBinDirs,
            }),
          });
          return executeWithOutputRetention(track => executionDefinition.execute(toolCallId, params, signal, partial => {
            track(partial);
            onUpdate?.(partial);
          }, context));
        },
      });
    },
  };
}

export function createProjectCommandExtensions(options: {
  cwd: string;
  settings: ProjectShellSettings;
  runtimeBinDirs?: string[];
}): InlineExtension[] {
  const runtimeBinDirs = options.runtimeBinDirs ?? [];
  const powershell = createProjectCommandPowerShellExtension({ cwd: options.cwd, runtimeBinDirs });
  return [
    createProjectCommandBashExtension({ ...options, runtimeBinDirs }),
    powershell,
  ];
}

function preferUserToolExtension(base: LoadExtensionsResult, hostPath: string, toolName: string): LoadExtensionsResult {
  const hostExtensionIndex = base.extensions.findIndex((extension) => extension.path === hostPath);
  if (hostExtensionIndex < 0) return base;

  const userOwner = base.extensions
    .slice(0, hostExtensionIndex)
    .find((extension) => extension.tools.has(toolName));
  if (!userOwner) return base;

  return {
    ...base,
    extensions: base.extensions.filter((_, index) => index !== hostExtensionIndex),
    errors: base.errors.filter((error) => !(
      error.path === hostPath
      && error.error === `Tool "${toolName}" conflicts with ${userOwner.path}`
    )),
  };
}

export function preferUserBashExtension(base: LoadExtensionsResult): LoadExtensionsResult {
  return preferUserToolExtension(base, HOST_EXTENSION_PATH, "bash");
}

export function preferUserPowerShellExtension(base: LoadExtensionsResult): LoadExtensionsResult {
  return preferUserToolExtension(base, HOST_POWERSHELL_EXTENSION_PATH, "powershell");
}

export function preferUserProjectCommandExtensions(base: LoadExtensionsResult): LoadExtensionsResult {
  return preferUserPowerShellExtension(preferUserBashExtension(base));
}
