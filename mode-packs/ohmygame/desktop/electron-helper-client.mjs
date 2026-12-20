import { randomUUID } from "node:crypto";
import { spawn as spawnProcess } from "node:child_process";
import { lstat, mkdir, mkdtemp, realpath, rmdir, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

function inside(root, target) {
  const local = path.relative(root, target);
  return Boolean(local) && !path.isAbsolute(local) && local !== ".." && !local.startsWith(`..${path.sep}`);
}

/** Recordings can leave only the private temporary directory of their helper. */
export async function verifyPlaytestRecording(directory, file) {
  if (!file || typeof file.path !== "string" || typeof file.title !== "string" || file.title.length > 120 ||
      !Number.isSafeInteger(file.bytes) || file.bytes < 1 || file.bytes > 200 * 1024 * 1024 ||
      !Number.isFinite(file.duration) || file.duration < 0 || file.duration > 70 ||
      !(["video/mp4", "video/webm"].includes(file.mediaType)) ||
      !((file.mediaType === "video/mp4" && file.extension === "mp4") || (file.mediaType === "video/webm" && file.extension === "webm"))) {
    throw new Error("The Electron helper returned invalid game-recording metadata");
  }
  const root = await realpath(directory);
  const candidate = await realpath(file.path);
  const entry = await lstat(file.path);
  const data = await stat(candidate);
  if (!inside(root, candidate) || path.basename(candidate) !== "recording" ||
      !path.basename(path.dirname(candidate)).startsWith("ohmygame-recording-") || entry.isSymbolicLink() ||
      !data.isFile() || data.size !== file.bytes) {
    throw new Error("The Electron helper's game recording is outside its private temporary directory or changed");
  }
  return { ...file, path: candidate };
}

function checkedDuration(value, name) {
  if (!Number.isInteger(value) || value < 100 || value > 180_000) throw new TypeError(`Invalid ${name}`);
  return value;
}

/** Spawn the pinned Electron main process lazily; no upstream daemon is started. */
export async function launchElectronPlaytestHelper({ executable, sourceRoot, frontendRoot, temporaryRoot, environment,
  onRecording, onWatchState, onUserRecordingState = () => {}, onFailure, spawn = spawnProcess, startupTimeoutMs = 30_000, requestTimeoutMs = 60_000, shutdownTimeoutMs = 20_000 }) {
  if (![executable, sourceRoot, frontendRoot, temporaryRoot].every((value) => typeof value === "string" && path.isAbsolute(value)) ||
      !environment || typeof environment !== "object" || typeof onRecording !== "function" || typeof onWatchState !== "function" || typeof onFailure !== "function") {
    throw new TypeError("Electron game use requires verified absolute paths, a restricted environment, and Host callbacks");
  }
  checkedDuration(startupTimeoutMs, "Electron startup timeout");
  checkedDuration(requestTimeoutMs, "Electron request timeout");
  checkedDuration(shutdownTimeoutMs, "Electron shutdown timeout");
  const executableFile = await realpath(executable);
  if (!(await stat(executableFile)).isFile()) throw new Error("The Electron helper executable is not a file");
  for (const candidate of [sourceRoot, frontendRoot]) {
    if (!(await stat(await realpath(candidate))).isDirectory()) throw new Error("The Electron helper package path is not a directory");
  }
  await mkdir(temporaryRoot, { recursive: true });
  const temporary = await mkdtemp(path.join(await realpath(temporaryRoot), "ohmygame-helper-"));
  const script = fileURLToPath(new URL("./electron-helper-entry.mjs", import.meta.url));
  const allowedEnvironment = new Set(["systemroot", "windir", "comspec", "pathext", "path", "processor_architecture", "number_of_processors", "lang", "lc_all", "home", "userprofile", "appdata", "localappdata"]);
  const safeEnvironment = Object.fromEntries(Object.entries(environment).filter(([name, value]) => allowedEnvironment.has(name.toLowerCase()) && typeof value === "string"));
  const child = spawn(executableFile, [script], {
    stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true,
    env: { ...safeEnvironment, TMP: temporary, TEMP: temporary, TMPDIR: temporary },
  });
  const pending = new Map();
  let failure;
  let closed = false;
  let expectingExit = false;
  let shutdownAcknowledged = false;
  let closing;
  let settleReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => { settleReady = resolve; rejectReady = reject; });
  let settleExit;
  const exited = new Promise((resolve) => { settleExit = resolve; });
  const send = (message) => new Promise((resolve, reject) => {
    if (!child.connected) return reject(new Error("Electron game-use helper IPC is disconnected"));
    try { child.send(message, (error) => error ? reject(error) : resolve()); }
    catch (error) { reject(error); }
  });
  const fail = (error) => {
    if (failure) return;
    failure = error instanceof Error ? error : new Error(String(error));
    rejectReady(failure);
    for (const request of pending.values()) request.reject(failure);
    pending.clear();
    onFailure(failure);
  };
  child.once("error", fail);
  child.once("exit", (code, signal) => {
    closed = true;
    settleExit({ code, signal });
    if (!expectingExit || code !== 0 || !shutdownAcknowledged) fail(new Error(`Electron game-use helper exited without a confirmed shutdown (${signal ?? code ?? "unknown"})`));
  });
  for (const [stream, label] of [[child.stdout, "stdout"], [child.stderr, "stderr"]]) {
    stream?.on("data", (chunk) => {
      const value = String(chunk).slice(0, 4000).trim();
      if (value) console.error(`[ohmygame-playtest] ${label}: ${value}`);
    });
  }
  child.on("message", (message) => {
    if (!message || typeof message !== "object") return;
    if (message.type === "ready") { settleReady(); return; }
    if (message.type === "startup-error") { fail(new Error(`Electron game-use helper could not start: ${message.error}`)); return; }
    if (message.type === "watch-state") {
      if (typeof message.state?.visible !== "boolean" || !Number.isSafeInteger(message.state?.activeSessions) || message.state.activeSessions < 0) {
        fail(new Error("Electron game-use helper returned invalid watch state")); return;
      }
      onWatchState(message.state);
      return;
    }
    if (message.type === "user-recording-state") {
      if (message.state && typeof message.state.projectId === "string" && typeof message.state.status === "string") {
        onUserRecordingState(message.state);
      }
      return;
    }
    if (message.type === "recording-save") {
      if (typeof message.id !== "string") { fail(new Error("Electron helper sent an invalid recording request")); return; }
      void verifyPlaytestRecording(temporary, message.file).then(onRecording).then(
        (result) => send({ type: "recording-result", id: message.id, result }),
        (error) => send({ type: "recording-result", id: message.id, error: error instanceof Error ? error.message : String(error) }),
      ).catch(fail);
      return;
    }
    if (message.type !== "response" || typeof message.id !== "string") return;
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (request.operation === "shutdown" && message.result?.stopped === true && !message.error) shutdownAcknowledged = true;
    if (typeof message.error === "string") request.reject(new Error(message.error));
    else if (Object.hasOwn(message, "result")) request.resolve(message.result);
    else request.reject(new Error("Electron game-use helper returned an empty response"));
  });
  const terminateChildTree = () => {
    try { if (child.connected) child.disconnect(); } catch {}
    child.stdout?.destroy();
    child.stderr?.destroy();
    if (!closed && child.pid) {
      if (process.platform === "win32") {
        try { spawnProcess("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).unref(); } catch {}
      }
      try { child.kill("SIGKILL"); } catch {}
    }
    child.unref();
  };
  const timer = setTimeout(() => fail(new Error("Electron game-use helper startup timed out")), startupTimeoutMs);
  try {
    await send({ type: "initialize", sourceRoot, frontendRoot });
    await ready;
  } catch (error) {
    // Do not silently replace an unconfirmed helper process. The owner is
    // fenced; terminate the orphaned process tree so it cannot outlive the Host.
    terminateChildTree();
    throw new Error(`${error instanceof Error ? error.message : String(error)} (helper PID ${child.pid ?? "unknown"}; exit unconfirmed)`, { cause: error });
  } finally { clearTimeout(timer); }

  const request = (value, signal) => {
    if (failure) return Promise.reject(failure);
    if (closed || !child.connected) return Promise.reject(new Error("Electron game-use helper is closed"));
    if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer_ = setTimeout(() => {
        void send({ type: "cancel", id }).catch(fail);
        fail(new Error(`Electron game-use request exceeded ${requestTimeoutMs} ms; cleanup is unconfirmed`));
      }, requestTimeoutMs);
      const abort = () => { void send({ type: "cancel", id }).catch(fail); };
      signal?.addEventListener("abort", abort, { once: true });
      const finish = (fn, result) => { clearTimeout(timer_); signal?.removeEventListener("abort", abort); fn(result); };
      pending.set(id, { operation: value.operation, resolve: (result) => finish(resolve, result), reject: (error) => finish(reject, error) });
      void send({ type: "request", id, request: value }).catch(fail);
    });
  };
  return Object.freeze({
    request,
    setVisible: (visible) => request({ operation: "setVisible", visible }),
    close() {
      if (closing) return closing;
      closing = (async () => {
        if (closed) { if (failure) throw failure; return; }
        expectingExit = true;
        try {
          if (failure) throw failure;
          const result = await request({ operation: "shutdown" });
          if (result?.stopped !== true) throw new Error("Electron game-use helper did not confirm shutdown");
          let timeout;
          const outcome = await Promise.race([exited, new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error("Electron game-use helper did not exit after shutdown")), shutdownTimeoutMs);
          })]).finally(() => clearTimeout(timeout));
          if (outcome.code !== 0) throw new Error("Electron game-use helper exited unsuccessfully");
          try { await rmdir(temporary); }
          catch (error) { if (error.code !== "ENOTEMPTY" && error.code !== "ENOENT") throw error; }
        } catch (error) {
          terminateChildTree();
          fail(error);
          throw error;
        }
      })();
      return closing;
    },
    pid: child.pid,
    temporaryDirectory: temporary,
  });
}
