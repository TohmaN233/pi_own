import { lstatSync, readFileSync, realpathSync as nodeRealpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { hasParentDirectorySegment, isExistingPathWithinRoots, isPathWithinRoots } from "./path-security";

const realpathSync = process.platform === "win32" ? nodeRealpathSync.native : nodeRealpathSync;

export interface OhMyGameProjectAuthorization {
  readonly projectId: string;
  readonly workspacePath: string;
  /** Re-read the daemon's project record before each privileged session operation. */
  assertCurrent(): void;
}

/**
 * The game daemon's private project record is authoritative for project paths.
 * `allowedRoots` comes from the Host, not from the renderer or the daemon's
 * request body. A project managed inside its own data directory is permitted;
 * an external workspace must already be granted by the Host.
 */
export function authorizeOhMyGameProject(options: {
  dataDirectory: string;
  projectId: string;
  claimedWorkspacePath: string;
  allowedRoots: () => ReadonlySet<string>;
}): OhMyGameProjectAuthorization {
  const { dataDirectory, projectId, claimedWorkspacePath } = options;
  if (!isAbsolute(dataDirectory) || !/^[A-Za-z0-9_-]{1,128}$/u.test(projectId)) throw new Error("Invalid OhMyGame project identity");
  if (!isAbsolute(claimedWorkspacePath)) throw new Error("Invalid OhMyGame project workspace");
  const dataRoot = realpathSync(dataDirectory);
  const projectsDirectory = join(dataRoot, "projects");
  if (lstatSync(projectsDirectory).isSymbolicLink()) throw new Error("OhMyGame projects directory is a link");
  const projectsRoot = realpathSync(projectsDirectory);
  if (!isPathWithinRoots(projectsRoot, new Set([dataRoot]))) throw new Error("OhMyGame projects directory escaped its data directory");
  const projectDirectory = join(projectsRoot, projectId);
  if (lstatSync(projectDirectory).isSymbolicLink()) throw new Error("OhMyGame project record is a link");
  const realProjectDirectory = realpathSync(projectDirectory);
  if (!isPathWithinRoots(realProjectDirectory, new Set([projectsRoot]))) throw new Error("OhMyGame project record escaped its data directory");
  const recordPath = join(realProjectDirectory, "project.json");
  const checkedWorkspace = (): string => {
    if (lstatSync(projectsDirectory).isSymbolicLink() || realpathSync(projectsDirectory) !== projectsRoot
      || lstatSync(projectDirectory).isSymbolicLink() || realpathSync(projectDirectory) !== realProjectDirectory) {
      throw new Error("OhMyGame project record directory changed after authorization");
    }
    const details = lstatSync(recordPath);
    if (!details.isFile() || details.isSymbolicLink()) throw new Error("OhMyGame project record is not a regular file");
    const record = JSON.parse(readFileSync(recordPath, "utf8")) as { id?: unknown; workspacePath?: unknown };
    if (record.id !== projectId || (record.workspacePath !== undefined && (typeof record.workspacePath !== "string" || !isAbsolute(record.workspacePath)))) {
      throw new Error("OhMyGame project record identity is invalid");
    }
    const workspace = typeof record.workspacePath === "string" ? record.workspacePath : join(realProjectDirectory, "workspace");
    if (hasParentDirectorySegment(workspace)) throw new Error("OhMyGame project workspace is outside Host-authorized roots");
    const canonicalWorkspace = realpathSync(workspace);
    const local = relative(dataRoot, resolve(workspace)).split(sep);
    const setupWorkspace = local.length === 3 && local[0] === "plugin-setup" && /^[A-Za-z0-9_-]{1,128}$/u.test(local[1]) && local[2] === "workspace"
      && !lstatSync(join(dataRoot, "plugin-setup")).isSymbolicLink() && !lstatSync(join(dataRoot, "plugin-setup", local[1])).isSymbolicLink()
      && isExistingPathWithinRoots(workspace, new Set([dataRoot]))
      && isExistingPathWithinRoots(workspace, new Set([join(dataRoot, "plugin-setup", local[1])]));
    const managed = record.workspacePath === undefined && isPathWithinRoots(canonicalWorkspace, new Set([realProjectDirectory])) || setupWorkspace;
    if (!managed && !isExistingPathWithinRoots(workspace, new Set(options.allowedRoots()))) throw new Error("OhMyGame project workspace is outside Host-authorized roots");
    return canonicalWorkspace;
  };
  const workspacePath = checkedWorkspace();
  if (realpathSync(claimedWorkspacePath) !== workspacePath) throw new Error("OhMyGame project workspace does not match its authoritative record");
  return Object.freeze({
    projectId, workspacePath,
    assertCurrent() {
      if (checkedWorkspace() !== workspacePath) throw new Error("OhMyGame project workspace changed after authorization");
    },
  });
}

/** Authorize a single old plugin-setup transcript; import must leave the source intact. */
export function authorizeOhMyGameLegacyTranscript(options: {
  dataDirectory: string;
  projectId: string;
  sourcePath: string;
  allowedRoots: () => ReadonlySet<string>;
}): { readonly sourcePath: string; assertCurrent(): void } {
  const dataRoot = realpathSync(options.dataDirectory);
  if (!isAbsolute(options.sourcePath) || hasParentDirectorySegment(options.sourcePath)) throw new Error("Invalid OhMyGame legacy transcript path");
  const parts = relative(dataRoot, resolve(options.sourcePath)).split(sep);
  if (parts.length !== 4 || parts[0] !== "plugin-setup" || !/^[A-Za-z0-9_-]{1,128}$/u.test(parts[1])
    || parts[2] !== "sessions" || !/^[A-Za-z0-9._-]+\.jsonl$/u.test(parts[3])) {
    throw new Error("OhMyGame legacy transcript is outside its plugin setup");
  }
  const setupDirectory = join(dataRoot, "plugin-setup", parts[1]);
  const project = authorizeOhMyGameProject({ ...options, claimedWorkspacePath: join(setupDirectory, "workspace") });
  const check = () => {
    project.assertCurrent();
    for (const path of [join(dataRoot, "plugin-setup"), setupDirectory, join(setupDirectory, "sessions"), options.sourcePath]) {
      if (lstatSync(path).isSymbolicLink()) throw new Error("OhMyGame legacy transcript path contains a link");
    }
    const source = realpathSync(options.sourcePath);
    if (!lstatSync(source).isFile() || !isPathWithinRoots(source, new Set([join(setupDirectory, "sessions")]))) {
      throw new Error("OhMyGame legacy transcript is outside its plugin setup");
    }
    return source;
  };
  const sourcePath = check();
  return Object.freeze({ sourcePath, assertCurrent() { if (check() !== sourcePath) throw new Error("OhMyGame legacy transcript changed after authorization"); } });
}
