import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { mkdir, rmdir } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { allowFileRoot, getAdditionalAllowedRoots } from "./allowed-roots";
import { getAllowedFileRoots } from "./file-access";
import { launchFileManager, revealWindowsFile } from "./open-in-file-manager";
import { hasParentDirectorySegment, isPathWithinRoots } from "./path-security";

export interface OhMyGameDesktopHelperHandle {
  watchStateForOwner(sessionId: string): { visible: boolean; activeSessions: number };
  setWatchVisibleForOwner(sessionId: string, visible: boolean): Promise<{ visible: boolean; activeSessions: number }>;
  capturePreview(
    sessionId: string,
    projectId: string,
    options?: { width?: number; height?: number; settleMs?: number },
    signal?: AbortSignal,
  ): Promise<{ pngBase64: string }>;
  captureNodeThumbnail(
    sessionId: string,
    projectId: string,
    payload: { thumbnailPageUrl: string; viewport: { width: number; height: number }; snapshot?: unknown },
    signal?: AbortSignal,
  ): Promise<{ captured: boolean; error?: string }>;
  startUserRecording(sessionId: string, projectId: string, options?: { maxSeconds?: number }): Promise<unknown>;
  stopUserRecording(sessionId: string, projectId: string): Promise<{ projectId: string; status: string; saved?: { assetId: string; name: string; duration: number; bytes: number } }>;
  userRecordingState(sessionId: string, projectId: string): unknown;
}

export interface OhMyGameDesktopShellActions {
  openProjectFile(filePath: string, mode: string): Promise<void>;
  openDirectory(directoryPath: string): Promise<void>;
  revealItem(filePath: string): Promise<void>;
  openExternalUrl(url: string): Promise<void>;
  moveToTrash(targetPath: string): Promise<void>;
}

export interface OhMyGameDesktopRouteContext {
  sessionId: string;
  ownerCwd: string;
  dataDirectory: string;
  sourceRoot: string;
  assertCurrent(): void;
  isolatedFrontendOrigin(): string | undefined;
  desktopHelper(): OhMyGameDesktopHelperHandle | undefined;
  authorizeProject(projectId: string): Promise<{ workspacePath: string }>;
  daemonJson(path: string, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> }>;
  removeProjectKeepFiles(projectId: string): Promise<{ status: number; body: string }>;
  shellActions?: Partial<OhMyGameDesktopShellActions>;
}

const VALID_ID = /^[A-Za-z0-9_-]{1,200}$/u;
const VALID_PLUGIN_ID = /^[^/\\]{1,200}\/[^/\\]{1,200}$/u;
const OPEN_MODES = new Set(["default", "reveal", "vscode", "cursor", "zed", "text-editor"]);

function execProgram(command: string, args: string[], env?: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(command, args, { windowsHide: true, ...(env ? { env } : {}) }, (error) => {
      if (error) rejectPromise(error);
      else resolvePromise();
    });
  });
}

export const defaultOhMyGameDesktopShellActions: OhMyGameDesktopShellActions = {
  async openProjectFile(filePath, mode) {
    if (mode === "reveal") return this.revealItem(filePath);
    if (mode === "text-editor") {
      if (process.platform === "win32") return execProgram("notepad.exe", [filePath]);
      if (process.platform === "darwin") return execProgram("/usr/bin/open", ["-a", "TextEdit", filePath]);
      return execProgram("xdg-open", [filePath]);
    }
    if (mode === "vscode" || mode === "cursor" || mode === "zed") {
      const target = new URL(`${mode}://file`);
      target.pathname = filePath.replaceAll("\\", "/");
      return this.openExternalUrl(target.toString());
    }
    if (process.platform === "win32") {
      return execProgram("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Start-Process -FilePath $env:PI_OHMYGAME_OPEN_TARGET -ErrorAction Stop",
      ], { ...process.env, PI_OHMYGAME_OPEN_TARGET: filePath });
    }
    if (process.platform === "darwin") return execProgram("/usr/bin/open", [filePath]);
    return execProgram("xdg-open", [filePath]);
  },
  async openDirectory(directoryPath) {
    if (process.platform === "win32") return launchFileManager(directoryPath);
    if (process.platform === "darwin") return execProgram("/usr/bin/open", [directoryPath]);
    return execProgram("xdg-open", [directoryPath]);
  },
  async revealItem(filePath) {
    if (process.platform === "win32") return revealWindowsFile(filePath);
    if (process.platform === "darwin") return execProgram("/usr/bin/open", ["-R", filePath]);
    return execProgram("xdg-open", [dirname(filePath)]);
  },
  async openExternalUrl(url) {
    const parsed = new URL(url);
    if (!["http:", "https:", "vscode:", "cursor:", "zed:"].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new Error("Unsupported external URL scheme");
    }
    if (process.platform === "win32") {
      return execProgram("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Start-Process $env:PI_OHMYGAME_OPEN_URL",
      ], { ...process.env, PI_OHMYGAME_OPEN_URL: parsed.toString() });
    }
    if (process.platform === "darwin") return execProgram("/usr/bin/open", [parsed.toString()]);
    return execProgram("xdg-open", [parsed.toString()]);
  },
  async moveToTrash(targetPath) {
    if (process.platform === "win32") {
      await execProgram("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:PI_OHMYGAME_TRASH_TARGET, 'OnlyErrorDialogs', 'SendToRecycleBin')",
      ], { ...process.env, PI_OHMYGAME_TRASH_TARGET: targetPath });
      return;
    }
    if (process.platform === "darwin") {
      await execProgram("/usr/bin/osascript", [
        "-e",
        "on run argv",
        "-e",
        "tell application \"Finder\" to delete POSIX file (item 1 of argv)",
        "-e",
        "end run",
        targetPath,
      ]);
      return;
    }
    await execProgram("gio", ["trash", targetPath]);
  },
};

interface OAuthFlowEntry {
  generation: number;
  pendingCallback?: string;
  server?: Promise<{ url: string; close(): Promise<void> }>;
}

interface ThumbnailBatchEntry {
  projectId: string;
  snapshot: unknown;
  controller: AbortController;
  requests: number;
}

class SimpleTaskPool {
  readonly #limit: number;
  #running = 0;
  readonly #queue: Array<() => void> = [];

  constructor(limit: number) {
    this.#limit = limit;
  }

  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.#running >= this.#limit) {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        const onAbort = () => {
          const idx = this.#queue.indexOf(start);
          if (idx >= 0) this.#queue.splice(idx, 1);
          rejectPromise(signal?.reason ?? new Error("Cancelled"));
        };
        const start = () => {
          signal?.removeEventListener("abort", onAbort);
          resolvePromise();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        this.#queue.push(start);
      });
    }
    this.#running += 1;
    try {
      return await task();
    } finally {
      this.#running -= 1;
      const next = this.#queue.shift();
      next?.();
    }
  }
}

async function startEphemeralOAuthServer(onCallback: (url: string) => void): Promise<{ url: string; close(): Promise<void> }> {
  const callbackPath = `/auth/callback/${randomBytes(24).toString("base64url")}`;
  let completed = false;
  const server: Server = createServer((req, res) => {
    const addr = server.address();
    if (!req.url || !addr || typeof addr === "string" || completed) {
      res.writeHead(404).end();
      return;
    }
    const parsed = new URL(req.url, `http://127.0.0.1:${addr.port}`);
    if (parsed.pathname !== callbackPath) {
      res.writeHead(404).end();
      return;
    }
    completed = true;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end("<!doctype html><meta charset=\"utf-8\"><title>OhMyGame</title><p>Sign-in complete. You can close this window and return to OhMyGame.</p>");
    onCallback(parsed.href);
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectPromise);
      resolvePromise();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Could not start OAuth callback server");
  return {
    url: `http://127.0.0.1:${addr.port}${callbackPath}`,
    close: () => new Promise<void>((resolvePromise) => {
      if (!server.listening) return resolvePromise();
      server.close(() => resolvePromise());
    }),
  };
}

function isProtectedHostDirectory(candidate: string): boolean {
  const normalized = resolve(candidate);
  const agentDir = resolve(getAgentDir());
  if (isPathWithinRoots(normalized, new Set([agentDir]))) return true;
  if (process.platform === "win32") {
    const sysRoot = process.env.SystemRoot ?? process.env.WINDIR;
    if (sysRoot && isPathWithinRoots(normalized, new Set([resolve(sysRoot)]))) return true;
  } else {
    if (["/etc", "/proc", "/sys", "/dev", "/boot"].some((sys) => isPathWithinRoots(normalized, new Set([sys])))) return true;
  }
  return false;
}

function listWindowsDrives(): Array<{ name: string; path: string }> {
  const drives: Array<{ name: string; path: string }> = [];
  for (let code = 65; code <= 90; code++) {
    const root = `${String.fromCharCode(code)}:\\`;
    try {
      if (existsSync(root) && lstatSync(root).isDirectory()) {
        drives.push({ name: root, path: root });
      }
    } catch {}
  }
  return drives;
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  if (!request.body) return {};
  const raw = await request.text();
  if (!raw.trim()) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected a JSON object request body");
  }
  return parsed as Record<string, unknown>;
}

export function createOhMyGameDesktopController() {
  const oauthFlows = new Map<string, OAuthFlowEntry>();
  const thumbnailBatches = new Map<string, Map<string, ThumbnailBatchEntry>>();
  const thumbnailPool = new SimpleTaskPool(2);

  function getOAuth(sessionId: string): OAuthFlowEntry {
    let entry = oauthFlows.get(sessionId);
    if (!entry) {
      entry = { generation: 0 };
      oauthFlows.set(sessionId, entry);
    }
    return entry;
  }

  async function cancelOAuth(sessionId: string): Promise<void> {
    const entry = oauthFlows.get(sessionId);
    if (!entry) return;
    entry.generation += 1;
    entry.pendingCallback = undefined;
    const active = entry.server;
    entry.server = undefined;
    if (active) {
      await active.then((srv) => srv.close()).catch(() => {});
    }
  }

  async function releaseOwner(sessionId: string): Promise<void> {
    await cancelOAuth(sessionId);
    oauthFlows.delete(sessionId);
    const batches = thumbnailBatches.get(sessionId);
    if (batches) {
      for (const batch of batches.values()) batch.controller.abort();
      thumbnailBatches.delete(sessionId);
    }
  }

  async function handle(request: Request, upstreamPath: string, ctx: OhMyGameDesktopRouteContext): Promise<Response> {
    ctx.assertCurrent();
    const url = new URL(upstreamPath, "http://ohmygame.invalid");
    const subPath = url.pathname.slice("/__pi-own/desktop".length) || "/";
    const method = request.method.toUpperCase();
    const shell: OhMyGameDesktopShellActions = { ...defaultOhMyGameDesktopShellActions, ...ctx.shellActions };
    const noStore = { "cache-control": "no-store" };

    try {
      if (subPath === "/state" && method === "GET") {
        const oauth = oauthFlows.get(ctx.sessionId);
        return Response.json({
          platform: process.platform,
          agentPlaytests: ctx.desktopHelper()?.watchStateForOwner(ctx.sessionId) ?? { visible: false, activeSessions: 0 },
          oauthCallbackReady: Boolean(oauth?.pendingCallback),
        }, { headers: noStore });
      }

      if (subPath === "/directories" && method === "GET") {
        const requested = url.searchParams.get("path")?.trim() ?? "";
        const allowed = await getAllowedFileRoots();
        const roots = Array.from(new Set([
          ctx.ownerCwd,
          os.homedir(),
          ...allowed,
          ...getAdditionalAllowedRoots(),
        ].filter((candidate) => candidate && existsSync(candidate)))).map((item) => ({ name: item, path: resolve(item) }));
        const drives = process.platform === "win32" ? listWindowsDrives() : [{ name: "/", path: "/" }];
        if (!requested) {
          return Response.json({ currentPath: "", parentPath: null, roots, drives, entries: [] }, { headers: noStore });
        }
        if (!isAbsolute(requested) || /[\u0000-\u001f]/u.test(requested)) {
          return Response.json({ error: "Directory path must be absolute" }, { status: 400, headers: noStore });
        }
        const resolved = realpathSync(resolve(requested));
        if (isProtectedHostDirectory(resolved) || !lstatSync(resolved).isDirectory()) {
          return Response.json({ error: "This folder cannot be browsed" }, { status: 403, headers: noStore });
        }
        const parent = dirname(resolved);
        const entries = readdirSync(resolved, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => ({ name: entry.name, path: join(resolved, entry.name) }))
          .filter((entry) => !isProtectedHostDirectory(entry.path))
          .sort((a, b) => a.name.localeCompare(b.name));
        return Response.json({
          currentPath: resolved,
          parentPath: parent !== resolved ? parent : "",
          roots,
          drives,
          entries,
        }, { headers: noStore });
      }

      if (subPath === "/directories/mkdir" && method === "POST") {
        const body = await readJsonBody(request);
        const parent = typeof body.parent === "string" ? body.parent.trim() : "";
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (!parent || !isAbsolute(parent) || !name || name === "." || name === ".." || /[\\/:*?"<>|\u0000-\u001f]/u.test(name)) {
          return Response.json({ error: "Enter a valid folder name" }, { status: 400, headers: noStore });
        }
        const resolvedParent = realpathSync(resolve(parent));
        if (isProtectedHostDirectory(resolvedParent)) {
          return Response.json({ error: "Cannot create a folder inside protected Host storage" }, { status: 403, headers: noStore });
        }
        const created = join(resolvedParent, name);
        await mkdir(created, { recursive: false });
        const canonical = realpathSync(created);
        return Response.json({ path: canonical }, { status: 201, headers: noStore });
      }

      if (subPath === "/directories/select" && method === "POST") {
        const body = await readJsonBody(request);
        const candidate = typeof body.path === "string" ? body.path.trim() : "";
        const kind = body.kind === "plugin" ? "plugin" : "project";
        if (!candidate || !isAbsolute(candidate) || hasParentDirectorySegment(candidate) || /[\u0000-\u001f]/u.test(candidate)) {
          return Response.json({ error: "Choose an existing absolute folder path" }, { status: 400, headers: noStore });
        }
        const canonical = realpathSync(resolve(candidate));
        if (!lstatSync(canonical).isDirectory() || isProtectedHostDirectory(canonical)) {
          return Response.json({ error: "This folder cannot be used as an OhMyGame directory" }, { status: 403, headers: noStore });
        }
        if (kind === "project" && isPathWithinRoots(canonical, new Set([realpathSync(ctx.sourceRoot)]))) {
          return Response.json({ error: "Project workspace cannot be inside the immutable mode package" }, { status: 403, headers: noStore });
        }
        ctx.assertCurrent();
        allowFileRoot(canonical);
        return Response.json({ path: canonical }, { headers: noStore });
      }

      if (subPath === "/remove-project" && method === "POST") {
        const body = await readJsonBody(request);
        const projectId = typeof body.projectId === "string" ? body.projectId : "";
        if (!VALID_ID.test(projectId)) return Response.json({ error: "Invalid project ID" }, { status: 400, headers: noStore });
        const removed = await ctx.removeProjectKeepFiles(projectId);
        if (removed.status < 200 || removed.status >= 300) {
          let message = "The project could not be removed";
          try {
            const parsed = JSON.parse(removed.body) as { error?: unknown };
            if (typeof parsed.error === "string") message = parsed.error;
          } catch {}
          return Response.json({ error: message }, { status: removed.status, headers: noStore });
        }
        let parsed: { movedTo?: unknown } = {};
        if (removed.body.trim()) {
          try { parsed = JSON.parse(removed.body) as { movedTo?: unknown }; } catch {}
        }
        if (parsed.movedTo !== undefined) {
          if (typeof parsed.movedTo !== "string" || !isAbsolute(parsed.movedTo)) {
            return Response.json({ error: "Invalid removed project folder" }, { status: 500, headers: noStore });
          }
          const removedRoot = resolve(ctx.dataDirectory, "removed-projects");
          const statEntry = lstatSync(parsed.movedTo);
          const canonicalMoved = realpathSync(parsed.movedTo);
          if (statEntry.isSymbolicLink() || !statEntry.isDirectory() || !isPathWithinRoots(canonicalMoved, new Set([existsSync(removedRoot) ? realpathSync(removedRoot) : removedRoot]))) {
            return Response.json({ error: "Removed project folder escaped managed storage" }, { status: 500, headers: noStore });
          }
          try {
            await shell.moveToTrash(canonicalMoved);
          } catch {
            return Response.json({
              error: `The project was removed, but its files could not be moved to the Trash. They are in ${canonicalMoved}`,
            }, { status: 500, headers: noStore });
          }
          await rmdir(dirname(canonicalMoved)).catch(() => {});
        }
        return new Response(null, { status: 204, headers: noStore });
      }

      if (subPath === "/open-project-file" && method === "POST") {
        const body = await readJsonBody(request);
        const projectId = typeof body.projectId === "string" ? body.projectId : "";
        const filePath = typeof body.path === "string" ? body.path : "";
        const mode = typeof body.mode === "string" ? body.mode : "default";
        if (!VALID_ID.test(projectId) || !filePath || filePath.length > 1000 || !OPEN_MODES.has(mode)
          || isAbsolute(filePath) || /[\\:\u0000-\u001f]/u.test(filePath)
          || filePath.split("/").some((part) => !part || part === "..")) {
          return Response.json({ error: "Invalid project file request" }, { status: 400, headers: noStore });
        }
        const { workspacePath } = await ctx.authorizeProject(projectId);
        const root = realpathSync.native(workspacePath);
        if (relative(workspacePath, root) !== "") {
          return Response.json({ error: "Project workspace changed after authorization" }, { status: 403, headers: noStore });
        }
        const candidate = resolve(root, filePath);
        let canonicalTarget: string;
        let details;
        try {
          canonicalTarget = realpathSync.native(candidate);
          details = lstatSync(canonicalTarget);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
          return Response.json({ error: "Project file is not available" }, { status: 404, headers: noStore });
        }
        if (canonicalTarget !== candidate || !isPathWithinRoots(canonicalTarget, new Set([root]))) {
          return Response.json({ error: "Project file escaped its authorized workspace" }, { status: 403, headers: noStore });
        }
        if ((!details.isFile() && !details.isDirectory()) || (candidate === root && filePath !== ".")) {
          return Response.json({ error: "Project file is not available" }, { status: 404, headers: noStore });
        }
        ctx.assertCurrent();
        if (mode === "default" && details.isDirectory()) await shell.openDirectory(canonicalTarget);
        else await shell.openProjectFile(canonicalTarget, mode);
        return new Response(null, { status: 204, headers: noStore });
      }

      if (subPath === "/browse-plugin" && method === "POST") {
        const body = await readJsonBody(request);
        const pluginId = typeof body.pluginId === "string" ? body.pluginId : "";
        if (!VALID_PLUGIN_ID.test(pluginId)) return Response.json({ error: "Invalid plugin" }, { status: 400, headers: noStore });
        const located = await ctx.daemonJson(`/plugins/${encodeURIComponent(pluginId)}/directory`);
        if (located.status !== 200 || typeof located.body.path !== "string" || !isAbsolute(located.body.path)) {
          return Response.json({ error: "Plugin directory is not available" }, { status: 404, headers: noStore });
        }
        const canonicalDir = realpathSync(located.body.path);
        const allowedRoots = new Set([
          join(realpathSync(ctx.dataDirectory), "plugin-store", "packages"),
          ctx.ownerCwd,
          ...(await getAllowedFileRoots()),
          ...getAdditionalAllowedRoots(),
        ].filter((item) => existsSync(item)).map((item) => realpathSync(item)));
        if (!isPathWithinRoots(canonicalDir, allowedRoots)) {
          return Response.json({ error: "Plugin directory is outside Host-authorized roots" }, { status: 403, headers: noStore });
        }
        await shell.openDirectory(canonicalDir);
        return new Response(null, { status: 204, headers: noStore });
      }

      if (subPath === "/reveal-skill" && method === "POST") {
        const body = await readJsonBody(request);
        const pluginId = typeof body.pluginId === "string" ? body.pluginId : "";
        const skillId = typeof body.skillId === "string" ? body.skillId : "";
        if (!VALID_PLUGIN_ID.test(pluginId) || !skillId || skillId.length > 1000) {
          return Response.json({ error: "Invalid Plugin Skill" }, { status: 400, headers: noStore });
        }
        const located = await ctx.daemonJson(`/plugins/${encodeURIComponent(pluginId)}/skill-file?id=${encodeURIComponent(skillId)}`);
        if (located.status !== 200 || typeof located.body.path !== "string" || !isAbsolute(located.body.path)) {
          return Response.json({ error: "Plugin Skill is not available" }, { status: 404, headers: noStore });
        }
        const canonicalSkill = realpathSync(located.body.path);
        const allowedRoots = new Set([
          join(realpathSync(ctx.sourceRoot), "plugins"),
          join(realpathSync(ctx.dataDirectory), "plugin-store", "packages"),
          ctx.ownerCwd,
          ...(await getAllowedFileRoots()),
          ...getAdditionalAllowedRoots(),
        ].filter((item) => existsSync(item)).map((item) => realpathSync(item)));
        if (!isPathWithinRoots(canonicalSkill, allowedRoots)) {
          return Response.json({ error: "Plugin Skill path is outside Host-authorized roots" }, { status: 403, headers: noStore });
        }
        await shell.revealItem(canonicalSkill);
        return new Response(null, { status: 204, headers: noStore });
      }

      if (subPath === "/open-logs" && method === "POST") {
        const logsDir = join(ctx.dataDirectory, "logs");
        mkdirSync(logsDir, { recursive: true, mode: 0o700 });
        await shell.openDirectory(realpathSync(logsDir));
        return new Response(null, { status: 204, headers: noStore });
      }

      if (subPath === "/agent-playtests" && method === "GET") {
        const state = ctx.desktopHelper()?.watchStateForOwner(ctx.sessionId) ?? { visible: false, activeSessions: 0 };
        return Response.json(state, { headers: noStore });
      }

      if (subPath === "/agent-playtests" && method === "PUT") {
        const body = await readJsonBody(request);
        if (typeof body.visible !== "boolean") return Response.json({ error: "Invalid visibility" }, { status: 400, headers: noStore });
        const helper = ctx.desktopHelper();
        const state = helper ? await helper.setWatchVisibleForOwner(ctx.sessionId, body.visible) : { visible: false, activeSessions: 0 };
        return Response.json(state, { headers: noStore });
      }

      if (subPath === "/capture-preview" && method === "POST") {
        const body = await readJsonBody(request);
        const projectId = typeof body.projectId === "string" ? body.projectId : "";
        if (!VALID_ID.test(projectId)) return Response.json({ error: "Invalid project ID" }, { status: 400, headers: noStore });
        await ctx.authorizeProject(projectId);
        const helper = ctx.desktopHelper();
        if (!helper) return Response.json({ error: "Desktop preview capture helper is unavailable" }, { status: 503, headers: noStore });
        const width = typeof body.width === "number" ? body.width : undefined;
        const height = typeof body.height === "number" ? body.height : undefined;
        const captured = await helper.capturePreview(ctx.sessionId, projectId, { width, height }, request.signal);
        const png = Buffer.from(captured.pngBase64, "base64");
        return new Response(png, { status: 200, headers: { "content-type": "image/png", "cache-control": "no-store" } });
      }

      if (subPath === "/node-thumbnails/prepare" && method === "POST") {
        const body = await readJsonBody(request);
        const projectId = typeof body.projectId === "string" ? body.projectId : "";
        const batchId = typeof body.batchId === "string" ? body.batchId : "";
        if (!VALID_ID.test(projectId) || !VALID_ID.test(batchId) || !body.snapshot || typeof body.snapshot !== "object") {
          return Response.json({ error: "Invalid thumbnail snapshot" }, { status: 400, headers: noStore });
        }
        await ctx.authorizeProject(projectId);
        let ownerBatches = thumbnailBatches.get(ctx.sessionId);
        if (!ownerBatches) {
          ownerBatches = new Map();
          thumbnailBatches.set(ctx.sessionId, ownerBatches);
        }
        if (ownerBatches.has(batchId)) return Response.json({ error: "Duplicate thumbnail batch" }, { status: 409, headers: noStore });
        ownerBatches.set(batchId, { projectId, snapshot: body.snapshot, controller: new AbortController(), requests: 0 });
        return new Response(null, { status: 204, headers: noStore });
      }

      if (subPath === "/node-thumbnails/cancel" && method === "POST") {
        const body = await readJsonBody(request);
        const batchId = typeof body.batchId === "string" ? body.batchId : "";
        const ownerBatches = thumbnailBatches.get(ctx.sessionId);
        const batch = ownerBatches?.get(batchId);
        batch?.controller.abort();
        if (batch && batch.requests === 0) ownerBatches?.delete(batchId);
        return new Response(null, { status: 204, headers: noStore });
      }

      if (subPath === "/node-thumbnails/capture" && method === "POST") {
        const body = await readJsonBody(request);
        const projectId = typeof body.projectId === "string" ? body.projectId : "";
        const nodeId = typeof body.nodeId === "string" ? body.nodeId : "";
        const batchId = typeof body.batchId === "string" ? body.batchId : "";
        const thumbnailPageUrl = typeof body.thumbnailPageUrl === "string" ? body.thumbnailPageUrl : "";
        const viewport = body.viewport as { width?: unknown; height?: unknown } | undefined;
        if (!VALID_ID.test(projectId) || !VALID_ID.test(nodeId) || !VALID_ID.test(batchId)
          || typeof viewport?.width !== "number" || typeof viewport?.height !== "number") {
          return Response.json({ error: "Invalid thumbnail target" }, { status: 400, headers: noStore });
        }
        const expectedOrigin = ctx.isolatedFrontendOrigin();
        let parsedPage: URL;
        try { parsedPage = new URL(thumbnailPageUrl); }
        catch { return Response.json({ error: "Invalid thumbnail page URL" }, { status: 400, headers: noStore }); }
        if (!expectedOrigin || parsedPage.origin !== expectedOrigin || parsedPage.pathname !== "/index.html"
          || !parsedPage.hash.startsWith(`#/thumbnail/${encodeURIComponent(projectId)}/`)) {
          return Response.json({ error: "Thumbnail page URL does not match active isolated frontend" }, { status: 403, headers: noStore });
        }
        await ctx.authorizeProject(projectId);
        const helper = ctx.desktopHelper();
        if (!helper) return Response.json({ captured: false, error: "Electron thumbnail helper is unavailable." }, { headers: noStore });
        let ownerBatches = thumbnailBatches.get(ctx.sessionId);
        if (!ownerBatches) {
          ownerBatches = new Map();
          thumbnailBatches.set(ctx.sessionId, ownerBatches);
        }
        let batch = ownerBatches.get(batchId);
        if (!batch) {
          batch = { projectId, snapshot: undefined, controller: new AbortController(), requests: 0 };
          ownerBatches.set(batchId, batch);
        } else if (batch.projectId !== projectId) {
          return Response.json({ error: "Invalid thumbnail batch" }, { status: 400, headers: noStore });
        }
        batch.requests += 1;
        const signal = AbortSignal.any([request.signal, batch.controller.signal]);
        try {
          const result = await thumbnailPool.run(
            () => helper.captureNodeThumbnail(ctx.sessionId, projectId, {
              thumbnailPageUrl: parsedPage.toString(),
              viewport: { width: viewport.width as number, height: viewport.height as number },
              ...(batch?.snapshot !== undefined ? { snapshot: batch.snapshot } : {}),
            }, signal),
            signal,
          );
          return Response.json({ captured: result.captured, ...(result.error ? { error: result.error } : {}) }, { headers: noStore });
        } catch (error) {
          return Response.json(
            batch.controller.signal.aborted
              ? { captured: false, error: "The capture was cancelled." }
              : { captured: false, error: error instanceof Error ? error.message : String(error) },
            { headers: noStore },
          );
        } finally {
          batch.requests -= 1;
          if (batch.requests <= 0) ownerBatches.delete(batchId);
        }
      }

      if (subPath === "/recording/state" && method === "GET") {
        const projectId = url.searchParams.get("projectId") ?? "";
        if (!VALID_ID.test(projectId)) return Response.json({ error: "Invalid project ID" }, { status: 400, headers: noStore });
        await ctx.authorizeProject(projectId);
        const state = ctx.desktopHelper()?.userRecordingState(ctx.sessionId, projectId) ?? { projectId, status: "idle" };
        return Response.json(state, { headers: noStore });
      }

      if (subPath === "/recording/start" && method === "POST") {
        const body = await readJsonBody(request);
        const projectId = typeof body.projectId === "string" ? body.projectId : "";
        if (!VALID_ID.test(projectId)) return Response.json({ error: "Invalid project ID" }, { status: 400, headers: noStore });
        await ctx.authorizeProject(projectId);
        const helper = ctx.desktopHelper();
        if (!helper) return Response.json({ error: "Electron game recorder is unavailable" }, { status: 503, headers: noStore });
        const state = await helper.startUserRecording(ctx.sessionId, projectId);
        return Response.json(state, { headers: noStore });
      }

      if (subPath === "/recording/stop" && method === "POST") {
        const body = await readJsonBody(request);
        const projectId = typeof body.projectId === "string" ? body.projectId : "";
        if (!VALID_ID.test(projectId)) return Response.json({ error: "Invalid project ID" }, { status: 400, headers: noStore });
        await ctx.authorizeProject(projectId);
        const helper = ctx.desktopHelper();
        if (!helper) return Response.json({ error: "Electron game recorder is unavailable" }, { status: 503, headers: noStore });
        const state = await helper.stopUserRecording(ctx.sessionId, projectId);
        return Response.json(state, { headers: noStore });
      }

      if (subPath === "/oauth/callback-url" && method === "POST") {
        const flow = getOAuth(ctx.sessionId);
        if (!flow.server) {
          const generation = ++flow.generation;
          const started = startEphemeralOAuthServer((callbackUrl) => {
            if (flow.generation !== generation) return;
            flow.generation += 1;
            flow.pendingCallback = callbackUrl;
            if (flow.server === started) flow.server = undefined;
            void started.then((srv) => srv.close()).catch(() => {});
          });
          flow.server = started;
          void started.catch(() => {
            if (flow.server === started) flow.server = undefined;
          });
        }
        const active = await flow.server;
        return Response.json({ url: active.url }, { headers: noStore });
      }

      if (subPath === "/oauth/open-url" && method === "POST") {
        const body = await readJsonBody(request);
        const authUrl = typeof body.url === "string" ? body.url : "";
        let parsed: URL;
        try { parsed = new URL(authUrl); }
        catch { return Response.json({ error: "Invalid OAuth authorization URL" }, { status: 400, headers: noStore }); }
        if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
          return Response.json({ error: "OAuth authorization URL must use HTTPS" }, { status: 400, headers: noStore });
        }
        await shell.openExternalUrl(parsed.toString());
        return new Response(null, { status: 204, headers: noStore });
      }

      if (subPath === "/oauth/take-callback" && method === "POST") {
        const flow = oauthFlows.get(ctx.sessionId);
        const callbackUrl = flow?.pendingCallback;
        if (flow) flow.pendingCallback = undefined;
        return Response.json({ callbackUrl: callbackUrl ?? null }, { headers: noStore });
      }

      if (subPath === "/oauth" && method === "DELETE") {
        await cancelOAuth(ctx.sessionId);
        return new Response(null, { status: 204, headers: noStore });
      }

      return Response.json({ error: `Unknown OhMyGame desktop route: ${method} ${subPath}` }, { status: 404, headers: noStore });
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500, headers: noStore });
    }
  }

  return Object.freeze({ handle, releaseOwner });
}
