import { open, lstat, realpath } from "node:fs/promises";
import { Readable } from "node:stream";

async function responseJson(response, label) {
  if (!(response instanceof Response)) throw new Error(`${label} did not return a Response`);
  const length = Number(response.headers.get("content-length") ?? "0");
  if (length > 1024 * 1024) throw new Error(`${label} response is too large`);
  const reader = response.body?.getReader();
  if (!reader) throw new Error(`${label} returned an empty response`);
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > 1024 * 1024) { await reader.cancel(); throw new Error(`${label} response is too large`); }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Error(`${label} returned invalid JSON`); }
  if (!response.ok) throw new Error(`${label} failed (${response.status}): ${typeof value?.message === "string" ? value.message : typeof value?.error === "string" ? value.error : "unknown error"}`);
  return value;
}

/** Same filename convention as the pinned upstream GameRecorder. */
export function gameRecordingName(title, at, extension) {
  if (!(at instanceof Date) || !Number.isFinite(at.getTime()) || typeof title !== "string" || !["mp4", "webm"].includes(extension)) throw new Error("Invalid game recording name");
  const pad = (value) => String(value).padStart(2, "0");
  const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}-${pad(at.getMinutes())}-${pad(at.getSeconds())}`;
  const name = title.replace(/[\\/:*?"<>|\u0000-\u001f]/gu, "-").replace(/^[.\s]+/u, "").trim().slice(0, 120).trim();
  return `${name || "Game"} ${stamp}.${extension}`;
}

/**
 * `gateway(scope, request, path)` is an authenticated in-process call to the
 * mode's private daemon. The renderer and Electron helper never see its token.
 */
export function createPlaytestDaemonAccess({ gateway, authorizeScope, assertProject, now = () => new Date() }) {
  if (![gateway, authorizeScope, assertProject, now].every((item) => typeof item === "function")) throw new TypeError("Game use needs the Host gateway, binding and project checks");
  const check = async (scope) => {
    if (await authorizeScope(scope) !== true) throw new Error("The game-use Host binding is no longer active");
  };
  async function authorizedProject(scope) {
    await check(scope);
    const route = `/projects/${encodeURIComponent(scope.projectId)}`;
    const response = await gateway(scope, new Request(`http://ohmygame.invalid${route}`), route);
    const project = await responseJson(response, "OhMyGame project lookup");
    if (!project || project.id !== scope.projectId || typeof project.workspacePath !== "string") throw new Error("OhMyGame project lookup returned another project");
    await assertProject(scope, project);
    await check(scope);
    return project;
  }
  async function currentPreviewUrl(scope) {
    const project = await authorizedProject(scope);
    if (project.preview?.status !== "ready" || typeof project.preview.url !== "string") throw new Error("The project's game preview is not ready");
    return project.preview.url;
  }
  async function saveRecording(scope, file) {
    await check(scope);
    // Preserve a finished recording even if its preview has since stopped.
    // Its project identity and authorized workspace still have to match.
    await authorizedProject(scope);
    if (!file || typeof file.path !== "string" || !Number.isSafeInteger(file.bytes) || file.bytes < 1 || file.bytes > 200 * 1024 * 1024 ||
        !Number.isFinite(file.duration) || file.duration < 0 || file.duration > 70 || typeof file.title !== "string" || file.title.length > 120 ||
        !((file.mediaType === "video/mp4" && file.extension === "mp4") || (file.mediaType === "video/webm" && file.extension === "webm"))) {
      throw new Error("Invalid authorized game recording");
    }
    const beforePath = await lstat(file.path);
    if (!beforePath.isFile() || beforePath.isSymbolicLink() || await realpath(file.path) !== file.path) throw new Error("The game recording path changed before upload");
    const handle = await open(file.path, "r");
    let stream;
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.size !== file.bytes || before.ino !== beforePath.ino) throw new Error("The game recording changed before upload");
      const name = gameRecordingName(file.title, now(), file.extension);
      const query = new URLSearchParams({ name, mediaType: file.mediaType, duration: file.duration.toFixed(3) });
      const route = `/library/assets/upload?${query}`;
      stream = handle.createReadStream({ autoClose: false });
      const request = new Request(`http://ohmygame.invalid${route}`, { method: "POST", headers: {
        "content-type": "application/octet-stream", "content-length": String(file.bytes),
      }, body: Readable.toWeb(stream), duplex: "half" });
      const response = await gateway(scope, request, route);
      const asset = await responseJson(response, "OhMyGame Library upload");
      const after = await handle.stat();
      if (before.size !== after.size || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs) throw new Error("The game recording changed during upload");
      await check(scope);
      if (typeof asset?.id !== "string" || !asset.id) throw new Error("The Library did not confirm the game recording");
      return { assetId: asset.id, name, duration: file.duration, bytes: file.bytes };
    } finally { stream?.destroy(); await handle.close(); }
  }
  return Object.freeze({ authorizedProject, currentPreviewUrl, saveRecording });
}
