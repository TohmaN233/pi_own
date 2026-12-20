import { createRequire } from "node:module";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createPlaytestHelperEndpoint } from "./electron-helper-core.mjs";

// Deliberately no daemon or Pi session is started here. This executable is
// useful only as an IPC child of the selected Mode Pack's Host.
if (!process.versions.electron || typeof process.send !== "function" || !process.connected) {
  throw new Error("OhMyGame game use requires an Electron helper launched by its Host over IPC");
}

async function regularInside(root, relative) {
  if (!path.isAbsolute(root)) throw new Error("The Electron helper requires absolute package paths");
  const base = await realpath(root);
  const candidate = path.resolve(root, relative);
  const physical = await realpath(candidate);
  const local = path.relative(base, physical);
  if (!local || path.isAbsolute(local) || local === ".." || local.startsWith(`..${path.sep}`) || !(await stat(physical)).isFile()) {
    throw new Error(`Invalid Electron helper asset: ${relative}`);
  }
  // Return the short execution-view path on Windows so nested node_modules stay within MAX_PATH.
  return candidate;
}

function assertLoopbackHttpUrl(value, allowedHosts = ["127.0.0.1", "127.0.0.3", "localhost", "[::1]"]) {
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error("Invalid loopback preview URL"); }
  if (parsed.protocol !== "http:" || !allowedHosts.includes(parsed.hostname) || parsed.username || parsed.password || !parsed.port) {
    throw new Error("Electron helper only opens verified local loopback HTTP pages");
  }
  return parsed.toString();
}

function clampCaptureBounds(value, content) {
  if (!value || typeof value !== "object") throw new Error("Invalid capture bounds");
  const nums = [value.x, value.y, value.width, value.height];
  if (!nums.every((n) => typeof n === "number" && Number.isFinite(n))) throw new Error("Invalid capture bounds");
  const x = Math.max(0, Math.round(value.x));
  const y = Math.max(0, Math.round(value.y));
  const width = Math.min(Math.max(1, Math.round(value.width)), Math.max(1, content.width - x));
  const height = Math.min(Math.max(1, Math.round(value.height)), Math.max(1, content.height - y));
  if (width < 1 || height < 1 || width > 4096 || height > 4096) throw new Error("Invalid capture bounds");
  return { x, y, width, height };
}

let initialized = false;
let electronModule;
function forceExit(code) {
  try { if (process.connected) process.disconnect(); } catch {}
  try { electronModule?.app?.exit(code); } catch {}
  process.exit(code);
}
const onInitialize = (message) => {
  if (initialized || message?.type !== "initialize") return;
  initialized = true;
  process.removeListener("message", onInitialize);
  void initialize(message).catch((error) => {
    const detail = error instanceof Error ? error.message : String(error);
    console.error("OhMyGame Electron helper startup failed", detail);
    if (process.connected) process.send?.({ type: "startup-error", error: detail }, () => forceExit(1));
    else forceExit(1);
  });
};
process.on("message", onInitialize);

async function initialize({ sourceRoot, frontendRoot }) {
  if (typeof sourceRoot !== "string" || typeof frontendRoot !== "string") throw new Error("The Electron helper package configuration is missing");
  const [packageFile, driverFile, recorderFile, preloadFile, recorderPage] = await Promise.all([
    regularInside(sourceRoot, "package.json"),
    regularInside(sourceRoot, "dist/desktop/playtest-driver.js"),
    regularInside(sourceRoot, "dist/desktop/game-recorder.js"),
    regularInside(sourceRoot, "dist/desktop/game-recorder-preload.cjs"),
    regularInside(frontendRoot, "game-recorder.html"),
  ]);
  const thumbnailPreload = fileURLToPath(new URL("./node-thumbnail-preload.cjs", import.meta.url));
  const electron = createRequire(packageFile)("electron");
  electronModule = electron;
  if (!electron?.app || typeof electron.app.whenReady !== "function") throw new Error("The Electron main-process API is unavailable");
  electron.app.on("window-all-closed", () => {
    // Keep the IPC helper alive after temporary offscreen capture/recording windows close.
  });
  const [{ ElectronPlaytestDriver }, { GameRecorder }] = await Promise.all([
    import(pathToFileURL(driverFile).href), import(pathToFileURL(recorderFile).href),
  ]);
  if (typeof ElectronPlaytestDriver !== "function" || typeof GameRecorder !== "function") throw new Error("The pinned upstream game-use desktop classes are unavailable");
  await electron.app.whenReady();

  const { BrowserWindow, ipcMain } = electron;
  const thumbnailSenders = new Map();
  ipcMain.handle("pi-own:thumbnail-snapshot", (event) => {
    const entry = thumbnailSenders.get(event.sender.id);
    if (!entry) throw new Error("Invalid thumbnail snapshot source");
    return entry.snapshot;
  });
  ipcMain.handle("pi-own:thumbnail-capture-page", async (event, rectangle) => {
    const entry = thumbnailSenders.get(event.sender.id);
    if (!entry || entry.window.isDestroyed()) throw new Error("Invalid thumbnail capture source");
    const bounds = clampCaptureBounds(rectangle, entry.window.getContentBounds());
    const image = await entry.window.webContents.capturePage(bounds);
    return new Uint8Array(image.toPNG());
  });
  ipcMain.handle("pi-own:thumbnail-finish", (event, captured, error) => {
    const entry = thumbnailSenders.get(event.sender.id);
    if (!entry) return;
    entry.finish(captured === true
      ? { captured: true }
      : { captured: false, error: typeof error === "string" && error ? error.slice(0, 500) : "The capture failed." });
  });

  let recorder;
  const userRecordings = new Map();
  const temporaryWindows = new Set();

  const endpoint = createPlaytestHelperEndpoint({
    channel: process,
    createDriver({ saveRecording, onWatchState, onUserRecordingState }) {
      const publishUserState = (state) => {
        if (state.status === "idle") {
          const existing = userRecordings.get(state.projectId);
          if (existing?.window && !existing.window.isDestroyed()) existing.window.destroy();
          userRecordings.delete(state.projectId);
        } else {
          const prev = userRecordings.get(state.projectId);
          if (prev) prev.state = state;
        }
        onUserRecordingState?.(state);
      };
      recorder = new GameRecorder({
        hostUrl: pathToFileURL(recorderPage).href,
        preloadPath: preloadFile,
        save: saveRecording,
        onSaving: (id) => {
          if (typeof id === "string" && id.startsWith("user:")) {
            const projectId = id.slice("user:".length);
            if (userRecordings.has(projectId)) publishUserState({ projectId, status: "saving" });
          }
        },
      });
      const upstream = new ElectronPlaytestDriver(onWatchState, undefined, recorder);
      return {
        get available() { return upstream.available; },
        request: (request, signal) => upstream.request(request, signal),
        setVisible: (visible) => upstream.setVisible(visible),
        async capturePreview(request, signal) {
          const url = assertLoopbackHttpUrl(request.url);
          const width = Math.min(Math.max(64, Math.round(Number(request.width) || 1280)), 2560);
          const height = Math.min(Math.max(64, Math.round(Number(request.height) || 720)), 2560);
          const settleMs = Math.min(Math.max(50, Math.round(Number(request.settleMs) || 350)), 5000);
          const win = new BrowserWindow({
            show: false,
            width,
            height,
            useContentSize: true,
            webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
          });
          temporaryWindows.add(win);
          win.webContents.setAudioMuted(true);
          win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
          const onAbort = () => { if (!win.isDestroyed()) win.destroy(); };
          signal?.addEventListener("abort", onAbort, { once: true });
          try {
            signal?.throwIfAborted();
            await win.loadURL(url);
            await new Promise((resolve) => setTimeout(resolve, settleMs));
            signal?.throwIfAborted();
            const image = await win.webContents.capturePage();
            const png = image.toPNG();
            return { operation: "capturePreview", pngBase64: png.toString("base64") };
          } finally {
            signal?.removeEventListener("abort", onAbort);
            temporaryWindows.delete(win);
            if (!win.isDestroyed()) win.destroy();
          }
        },
        async captureNodeThumbnail(request, signal) {
          const url = assertLoopbackHttpUrl(request.thumbnailPageUrl, ["127.0.0.2"]);
          const width = Math.min(Math.max(64, Math.round(Number(request.viewport?.width) || 1280)), 2560);
          const height = Math.min(Math.max(64, Math.round(Number(request.viewport?.height) || 720)), 2560);
          const timeoutMs = Math.min(Math.max(1000, Math.round(Number(request.timeoutMs) || 20_000)), 30_000);
          let finish;
          const done = new Promise((resolve) => { finish = resolve; });
          const timer = setTimeout(() => finish({ captured: false, error: `The Scene did not finish within ${Math.round(timeoutMs / 1000)} seconds.` }), timeoutMs);
          const onAbort = () => finish({ captured: false, error: "The capture was cancelled." });
          signal?.addEventListener("abort", onAbort, { once: true });
          const win = new BrowserWindow({
            show: false,
            width,
            height,
            useContentSize: true,
            webPreferences: { preload: thumbnailPreload, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
          });
          temporaryWindows.add(win);
          win.webContents.setAudioMuted(true);
          win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
          const senderId = win.webContents.id;
          thumbnailSenders.set(senderId, { window: win, snapshot: request.snapshot, finish });
          win.once("closed", () => {
            thumbnailSenders.delete(senderId);
            finish({ captured: false, error: "The capture window closed." });
          });
          try {
            if (signal?.aborted) return { operation: "captureNodeThumbnail", captured: false, error: "The capture was cancelled." };
            const result = await Promise.race([
              win.loadURL(url).then(() => done),
              done,
            ]);
            return { operation: "captureNodeThumbnail", ...result };
          } catch (error) {
            return { operation: "captureNodeThumbnail", captured: false, error: error instanceof Error ? error.message : String(error) };
          } finally {
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            thumbnailSenders.delete(senderId);
            temporaryWindows.delete(win);
            if (!win.isDestroyed()) win.destroy();
          }
        },
        async userRecordStart(request) {
          const projectId = String(request.projectId ?? "");
          const recordKey = `user:${projectId}`;
          if (!projectId || userRecordings.has(projectId) || recorder.isRecording(recordKey)) {
            throw new Error("This game is already recording.");
          }
          const url = assertLoopbackHttpUrl(request.url);
          const maxSeconds = Math.min(Math.max(1, Math.round(Number(request.maxSeconds) || 60)), 60);
          const title = typeof request.title === "string" && request.title.trim() ? request.title.trim().slice(0, 120) : "Game";
          const win = new BrowserWindow({
            show: false,
            width: 1280,
            height: 720,
            useContentSize: true,
            webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
          });
          win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
          try {
            await win.loadURL(url);
            const { outcome } = await recorder.start(recordKey, win.webContents, { title, maxSeconds });
            const startedState = { projectId, status: "recording", startedAt: Date.now(), maxSeconds };
            userRecordings.set(projectId, { window: win, state: startedState, outcome });
            onUserRecordingState?.(startedState);
            void outcome.then(
              (saved) => publishUserState({ projectId, status: "idle", saved }),
              (error) => publishUserState({ projectId, status: "idle", error: error instanceof Error ? error.message : String(error) }),
            );
            return { operation: "userRecordStart", state: startedState };
          } catch (error) {
            if (!win.isDestroyed()) win.destroy();
            throw error;
          }
        },
        async userRecordStop(request) {
          const projectId = String(request.projectId ?? "");
          const entry = userRecordings.get(projectId);
          if (!entry) return { operation: "userRecordStop", state: { projectId, status: "idle" } };
          recorder.stop(`user:${projectId}`);
          const saved = await entry.outcome;
          return { operation: "userRecordStop", state: { projectId, status: "idle", saved } };
        },
        userRecordState(request) {
          const projectId = String(request.projectId ?? "");
          return { operation: "userRecordState", state: userRecordings.get(projectId)?.state ?? { projectId, status: "idle" } };
        },
        close() {
          for (const win of [...temporaryWindows]) { if (!win.isDestroyed()) win.destroy(); }
          temporaryWindows.clear();
          for (const entry of userRecordings.values()) { if (!entry.window.isDestroyed()) entry.window.destroy(); }
          userRecordings.clear();
          upstream.close();
          recorder.close();
        },
      };
    },
    async onShutdown() {
      await endpoint.disconnect();
      forceExit(0);
    },
  });
  process.once("disconnect", () => {
    void endpoint.disconnect().catch((error) => console.error("OhMyGame Electron helper disconnect failed", error))
      .finally(() => forceExit(0));
  });
  await endpoint.ready;
}
