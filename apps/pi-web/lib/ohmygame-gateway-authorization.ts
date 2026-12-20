import { lstatSync, readFileSync, readdirSync, realpathSync as nodeRealpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { authorizeOhMyGameProject } from "./ohmygame-project-authorization";
import { hasParentDirectorySegment, isPathWithinRoots } from "./path-security";

// Windows resolves junctions in one native call instead of walking each
// ancestor in JavaScript on every authorization pass.
const realpathSync = process.platform === "win32" ? nodeRealpathSync.native : nodeRealpathSync;

interface AuthorizationOptions {
  dataDirectory: string;
  sourceRoot: string;
  allowedRoots(): ReadonlySet<string>;
  logger?(event: { event: string; method?: string; pathname?: string; reason: string }): void;
}

export interface OhMyGameGatewayAuthorization {
  readonly projectIds: string[];
  readonly projectWorkspaces: ReadonlyMap<string, string>;
  /** Revalidate immediately before dispatch. Keep the original Request unchanged. */
  assertCurrent(): void;
}

export class OhMyGameGatewayAuthorizationError extends Error {
  readonly code = "OHMYGAME_GATEWAY_PATH_DENIED";
  readonly statusCode = 403;
}

function denied(message: string): never { throw new OhMyGameGatewayAuthorizationError(message); }

function optionalJson(path: string): Record<string, unknown> | undefined {
  try {
    const entry = lstatSync(path);
    if (!entry.isFile() || entry.isSymbolicLink()) denied("OhMyGame authorization record must be a regular unlinked file");
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) denied("OhMyGame authorization record is invalid");
    return value as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Resolve a future destination through its closest existing parent. */
function physicalPath(path: string, observedPaths: Map<string, string>): string {
  if (!isAbsolute(path) || hasParentDirectorySegment(path) || /[\u0000-\u001f]/u.test(path)) denied("OhMyGame local paths must be absolute and contain no parent-directory segments");
  const target = resolve(path);
  let parent = target;
  for (;;) {
    const known = observedPaths.get(parent);
    if (known !== undefined) return resolve(known, relative(parent, target));
    try {
      const current = realpathSync(parent);
      observedPaths.set(parent, current);
      return resolve(current, relative(parent, target));
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const next = dirname(parent);
      if (next === parent) throw error;
      parent = next;
    }
  }
}

function observation(options: AuthorizationOptions, work: () => void, request?: { method: string; pathname: string }): void {
  try { work(); }
  catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    (options.logger ?? ((event) => console.warn("[ohmygame-gateway] authorization rejected", event)))({ event: "gateway-authorization-denied", ...request, reason });
    if (error instanceof OhMyGameGatewayAuthorizationError) throw error;
    throw new OhMyGameGatewayAuthorizationError(reason);
  }
}

function checksFor(options: AuthorizationOptions) {
  const checks: Array<() => void> = [];
  const projectIds = new Set<string>();
  const projectWorkspaces = new Map<string, string>();
  const observedPaths = new Map<string, string>();
  const resolvePhysical = (path: string) => physicalPath(path, observedPaths);
  const dataRoot = resolvePhysical(options.dataDirectory);
  const sourceRoot = realpathSync(options.sourceRoot);
  const pinRecord = (path: string, project: (value: Record<string, unknown> | undefined) => unknown) => {
    const before = JSON.stringify(project(optionalJson(path)));
    checks.push(() => { if (JSON.stringify(project(optionalJson(path))) !== before) denied("OhMyGame filesystem authorization record changed; retry with fresh authorization"); });
  };
  const local = (path: unknown, roots: () => ReadonlySet<string>, field: string) => {
    if (typeof path !== "string" || !path) denied(`OhMyGame ${field} must name a local path`);
    const expected = resolvePhysical(path);
    const check = () => {
      const current = resolvePhysical(path);
      const physicalRoots = new Set([...roots()].map(resolvePhysical));
      if (current !== expected || !isPathWithinRoots(current, physicalRoots)) denied(`OhMyGame ${field} is outside Host-authorized roots or changed after authorization`);
    };
    check(); checks.push(check);
    return expected;
  };
  const managedRoots = new Set([dataRoot]);
  const managed = (path: string) => {
    const expected = resolvePhysical(path);
    const assertManaged = (current: string) => {
      if (current !== expected || !isPathWithinRoots(current, managedRoots)) denied("OhMyGame managed storage path is outside Host-authorized roots or changed after authorization");
    };
    assertManaged(expected);
    checks.push(() => assertManaged(resolvePhysical(path)));
    return expected;
  };
  for (const name of ["projects", "plugin-store", "plugin-setup", "tools", "library", "logs", "agent-runtimes", "pi-agent", "removed-projects", "external-mcp"]) managed(join(options.dataDirectory, name));
  // A symlink introduced after preflight cannot redirect the daemon's state.
  checks.push(() => { if (resolvePhysical(options.dataDirectory) !== dataRoot || realpathSync(options.sourceRoot) !== sourceRoot) denied("OhMyGame runtime storage/package path changed after authorization"); });
  const project = (id: string) => {
    if (!/^[A-Za-z0-9_-]{1,128}$/u.test(id)) denied("OhMyGame project id is invalid");
    const directory = join(options.dataDirectory, "projects", id);
    managed(directory);
    const record = optionalJson(join(directory, "project.json"));
    if (!record || record.id !== id) denied("OhMyGame project has no authoritative Host-readable project record");
    const claimedWorkspacePath = typeof record.workspacePath === "string" ? record.workspacePath : join(directory, "workspace");
    const ticket = authorizeOhMyGameProject({ dataDirectory: options.dataDirectory, projectId: id, claimedWorkspacePath, allowedRoots: options.allowedRoots });
    checks.push(ticket.assertCurrent);
    projectIds.add(id);
    projectWorkspaces.set(id, ticket.workspacePath);
    return ticket.workspacePath;
  };
  const allProjects = () => {
    const directory = join(options.dataDirectory, "projects");
    managed(directory);
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    for (const entry of entries) if (entry.isDirectory() || entry.isSymbolicLink()) {
      managed(join(directory, entry.name));
      if (optionalJson(join(directory, entry.name, "project.json"))) project(entry.name);
    }
    const names = entries.filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => entry.name).sort();
    checks.push(() => {
      const current = readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => entry.name).sort();
      if (JSON.stringify(current) !== JSON.stringify(names)) denied("OhMyGame project catalog changed; retry with fresh authorization");
    });
  };
  const plugins = () => {
    const store = join(options.dataDirectory, "plugin-store");
    managed(store);
    const index = optionalJson(join(store, "index.json"));
    pinRecord(join(store, "index.json"), (value) => value?.entries);
    if (!index) return;
    if (!Array.isArray(index.entries)) denied("OhMyGame plugin index entries are invalid");
    const roots = () => new Set([...options.allowedRoots(), join(sourceRoot, "plugins"), join(dataRoot, "plugin-store", "packages")]);
    for (const entry of index.entries) {
      if (!entry || typeof entry !== "object" || typeof entry.root !== "string") denied("OhMyGame plugin index contains an invalid package path");
      local(entry.root, roots, "installed/development plugin root");
    }
  };
  const location = () => {
    const record = optionalJson(join(options.dataDirectory, "project-location.json"));
    pinRecord(join(options.dataDirectory, "project-location.json"), (value) => value?.location);
    if (record?.location !== undefined) local(record.location, options.allowedRoots, "configured project location");
  };
  const relativePath = (workspace: string, value: unknown, field: string) => {
    if (typeof value !== "string" || isAbsolute(value) || hasParentDirectorySegment(value) || /[\\:\u0000-\u001f]/u.test(value)) denied(`OhMyGame ${field} must remain project-relative`);
    local(resolve(workspace, value), () => new Set([workspace]), field);
  };
  const agentPaths = () => {
    const state = optionalJson(join(options.dataDirectory, "agent-runtimes.json"));
    pinRecord(join(options.dataDirectory, "agent-runtimes.json"), (value) => ({ profiles: value?.accountProfiles, runtimes: value?.runtimes }));
    const profiles = state?.accountProfiles;
    if (profiles && typeof profiles === "object") for (const entries of Object.values(profiles)) if (Array.isArray(entries)) for (const profile of entries) {
      if (profile?.configDirectory !== undefined) local(profile.configDirectory, () => new Set([...options.allowedRoots(), join(dataRoot, "agent-runtimes", "account-profiles")]), "agent account configuration directory");
    }
    const runtimes = state?.runtimes;
    if (runtimes && typeof runtimes === "object") for (const entry of Object.values(runtimes)) {
      if (entry && typeof entry === "object" && "binaryPath" in entry && entry.binaryPath) local(entry.binaryPath, options.allowedRoots, "stored agent executable");
    }
  };
  const setup = (id: string) => {
    if (!/^[0-9a-f-]{36}$/u.test(id)) denied("OhMyGame plugin setup id is invalid");
    const directory = join(options.dataDirectory, "plugin-setup", id);
    managed(directory);
    const state = optionalJson(join(directory, "state.json"));
    if (!state) denied("OhMyGame plugin setup has no authoritative state record");
    pinRecord(join(directory, "state.json"), (value) => ({ projectId: value?.projectId, draftPath: value?.draftPath }));
    if (typeof state.projectId === "string") project(state.projectId);
    const workspace = managed(join(directory, "workspace"));
    if (state.draftPath !== undefined) relativePath(workspace, state.draftPath, "plugin setup draft path");
    return { workspace, draftPath: typeof state.draftPath === "string" ? resolve(workspace, state.draftPath) : workspace };
  };
  const allSetups = () => {
    const directory = join(options.dataDirectory, "plugin-setup");
    managed(directory);
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    for (const entry of entries) if (entry.isDirectory() || entry.isSymbolicLink()) {
      managed(join(directory, entry.name));
      if (optionalJson(join(directory, entry.name, "state.json"))) setup(entry.name);
    }
  };
  const retryJob = (id: string) => {
    const file = join(options.dataDirectory, "tools", "jobs.json");
    const read = (allowRetired = false) => {
      if (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink()) denied("OhMyGame job authorization record must be a regular unlinked file");
      const jobs: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (!Array.isArray(jobs)) denied("OhMyGame persisted job list is invalid");
      const job = jobs.find((item) => item?.id === id);
      if (!job && !allowRetired) denied("OhMyGame retry job has no persisted authorization record");
      return job;
    };
    const job = read();
    const projectId = job.context?.projectId ?? job.metadata?.context?.projectId;
    if (projectId !== undefined) {
      if (typeof projectId !== "string") denied("OhMyGame persisted tool job project id is invalid");
      project(projectId);
    }
    checks.push(() => {
      // Retrying replaces the original job ID. Project tickets still apply
      // while the Worker is committing and returning the replacement.
      const current = read(true);
      if (current && (current.context?.projectId ?? current.metadata?.context?.projectId) !== projectId) denied("OhMyGame persisted tool job project changed after authorization");
    });
  };
  return { local, managed, project, allProjects, plugins, location, relativePath, agentPaths, setup, allSetups, retryJob,
    result(): OhMyGameGatewayAuthorization {
      return {
        projectIds: [...projectIds], projectWorkspaces: new Map(projectWorkspaces),
        assertCurrent() {
          // Share path resolutions only within one synchronous check. Never
          // carry them into the next authorization or Worker callback.
          observedPaths.clear();
          try { for (const check of checks) check(); }
          finally { observedPaths.clear(); }
        },
      };
    },
  };
}

/** createApp loads/migrates projects and plugin indexes before its first HTTP request. */
export function authorizeOhMyGameGatewayStartup(options: AuthorizationOptions & { lazyProjects?: boolean }): OhMyGameGatewayAuthorization {
  let result!: OhMyGameGatewayAuthorization;
  observation(options, () => {
    const checks = checksFor(options);
    if (!options.lazyProjects) checks.allProjects();
    checks.plugins(); checks.agentPaths();
    if (!options.lazyProjects) checks.location();
    if (!options.lazyProjects) checks.allSetups();
    const authorized = checks.result(); authorized.assertCurrent();
    result = { projectIds: authorized.projectIds, projectWorkspaces: authorized.projectWorkspaces, assertCurrent() { observation(options, authorized.assertCurrent); } };
  });
  return result;
}

function parseUpstreamPath(value: string): URL {
  if (!value.startsWith("/") || value.startsWith("//") || /[\\#\u0000-\u0020]/u.test(value)) denied("OhMyGame gateway upstream path is invalid");
  for (const part of value.split("?", 1)[0].split("/").slice(1)) {
    const decoded = decodeURIComponent(part);
    if (decoded.split("/").some((segment) => segment === "." || segment === "..") || /[\\%\u0000-\u001f]/u.test(decoded)) denied("OhMyGame gateway upstream path is noncanonical");
  }
  return new URL(value, "http://ohmygame.invalid");
}

async function pathBody(request: Request): Promise<Record<string, unknown>> {
  // Upstream accepts an empty body for default project creation. Inspect a
  // clone so the daemon still receives the original stream unchanged.
  if (!request.body) return {};
  const raw = await request.clone().text();
  if (!raw.trim()) return {};
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) denied("OhMyGame path-setting request must have a JSON object body");
  return value as Record<string, unknown>;
}

/**
 * Fixed upstream route audit at f353687d74adb31044cbeaae5d7a16615be24253.
 * Every project route (including registered Canvas, checkpoint and story routes)
 * validates its authoritative record. Library aggregate routes can touch several
 * project workspaces. Plugin catalogs/commands can load indexed development roots.
 * Binary uploads stay streaming and upstream retains its archive/path validation.
 */
export async function authorizeOhMyGameGatewayRequest(options: AuthorizationOptions & {
  request: Request;
  upstreamPath: string;
  scopedTargets?: { projectIds: readonly string[]; setupIds: readonly string[] };
}): Promise<OhMyGameGatewayAuthorization> {
  const { request } = options;
  let url: URL;
  try { url = parseUpstreamPath(options.upstreamPath); }
  catch (error) { observation(options, () => { throw error; }); throw error; }
  const pathname = decodeURIComponent(url.pathname);
  const method = request.method.toUpperCase();
  const context = { method, pathname };
  try {
    const checks = checksFor(options);
    const match = /^\/projects\/([^/]+)(?:\/|$)/u.exec(pathname);
    const reserved = new Set(["folder-type", "import", "activity"]);
    const workspace = match && !reserved.has(match[1]) ? checks.project(match[1]) : undefined;
    if (/^\/(?:projects|plugins|plugin-store|plugin-sources|plugin-themes|composer|models|project-types|agent-notices|agent-runtimes|tools|tool-jobs|connections)(?:\/|$)/u.test(pathname)
      || /^\/settings\/(?:models|providers)(?:\/|$)/u.test(pathname)) checks.plugins();
    if (pathname === "/diagnostics/export") checks.allProjects();
    else if (pathname === "/library/assets" && method === "GET" || /^\/library\/assets\/[^/]+\/references$/u.test(pathname)
      || /^\/library\/assets\/[^/]+$/u.test(pathname) && method === "DELETE" || pathname === "/usage") {
      if (options.scopedTargets) for (const id of options.scopedTargets.projectIds) checks.project(id);
      else checks.allProjects();
    }
    if (pathname.startsWith("/agent-runtimes")) checks.agentPaths();
    const retryJob = /^\/tool-jobs\/([^/]+)\/retry$/u.exec(pathname);
    if (retryJob && method === "POST") checks.retryJob(retryJob[1]);
    const setupMatch = /^\/plugins\/setup-sessions\/([^/]+)(?:\/|$)/u.exec(pathname);
    if (pathname === "/plugins/setup-sessions" && method === "GET") {
      if (options.scopedTargets) for (const id of options.scopedTargets.setupIds) checks.setup(id);
      else checks.allSetups();
    }
    if (setupMatch) {
      const setup = checks.setup(setupMatch[1]);
      for (const value of url.searchParams.getAll("path")) checks.relativePath(setup.draftPath, value, "plugin setup file/icon path");
    }
    if (workspace) for (const field of ["path", "directory", "relativePath"]) for (const value of url.searchParams.getAll(field)) checks.relativePath(workspace, value, `query ${field}`);
    const needsBody = method !== "GET" && method !== "HEAD" && (
      pathname === "/projects" || pathname === "/projects/folder-type" || pathname === "/settings/project-location"
      || /^\/plugin-sources\/(?:inspect|install)$/u.test(pathname) || /^\/plugin-store\/[^/]+\/[^/]+\/export$/u.test(pathname)
      || /^\/agent-runtimes\/[^/]+(?:\/profiles(?:\/[^/]+)?)?$/u.test(pathname)
      || /^\/connections(?:\/[^/]+\/definition)?$/u.test(pathname)
      || /^\/tools\/[^/]+\/jobs$/u.test(pathname)
      || Boolean(workspace && (/\/(?:files|settings\/startup-directory|settings\/run|preview\/inspect|canvas\/folders)$/u.test(pathname)
        || /\/plugin-files\/[^/]+\/[^/]+\/(?:folder|move)$/u.test(pathname))));
    if (needsBody) {
      const body = await pathBody(request);
      if ((pathname === "/projects" || pathname === "/projects/folder-type") && body.workspacePath !== undefined) checks.local(body.workspacePath, options.allowedRoots, "new/adopted project workspace");
      if (pathname === "/projects" && method === "POST" && body.workspacePath === undefined) checks.location();
      if (pathname === "/settings/project-location" && body.location !== null) checks.local(body.location, options.allowedRoots, "project location");
      if (/^\/plugin-sources\/(?:inspect|install)$/u.test(pathname)) {
        const source = body.source as Record<string, unknown> | undefined;
        if (source?.type === "directory") checks.local(source.path, options.allowedRoots, "plugin directory source");
      }
      if (/^\/plugin-store\/[^/]+\/[^/]+\/export$/u.test(pathname)) checks.local(body.folder, options.allowedRoots, "plugin export destination");
      if (pathname.startsWith("/agent-runtimes/")) for (const field of ["configDirectory", "binaryPath"]) if (body[field]) checks.local(body[field], options.allowedRoots, `agent ${field}`);
      if (/^\/tools\/[^/]+\/jobs$/u.test(pathname) && body.projectId !== undefined) {
        if (typeof body.projectId !== "string") denied("OhMyGame tool job project id is invalid");
        checks.project(body.projectId);
      }
      if (pathname.startsWith("/connections")) {
        const definition = body.definition as Record<string, unknown> | undefined;
        if (definition?.cwd !== undefined && typeof definition.cwd === "string" && !definition.cwd.includes("${config.")) {
          if (isAbsolute(definition.cwd)) checks.local(definition.cwd, options.allowedRoots, "Connection cwd");
          else if (hasParentDirectorySegment(definition.cwd) || /[\\:\u0000-\u001f]/u.test(definition.cwd)) denied("OhMyGame relative Connection cwd escaped its eventual project workspace");
        }
        if (typeof definition?.command === "string" && isAbsolute(definition.command)) checks.local(definition.command, options.allowedRoots, "Connection executable");
      }
      if (workspace) for (const field of ["path", "parent", "from", "to", "startupDirectory"]) if (body[field] !== undefined) checks.relativePath(workspace, body[field], `body ${field}`);
    }
    const result = checks.result(); result.assertCurrent();
    return { projectIds: result.projectIds, projectWorkspaces: result.projectWorkspaces, assertCurrent() { observation(options, result.assertCurrent, context); } };
  } catch (error) { observation(options, () => { throw error; }, context); throw error; }
}
