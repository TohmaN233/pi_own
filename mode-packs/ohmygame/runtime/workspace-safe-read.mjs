import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";

export class WorkspacePathBoundaryError extends Error {
  code = "OHMYGAME_WORKSPACE_PATH_UNSAFE";
  constructor(root, relative, reason, cause) {
    super(`Unsafe workspace read (${reason}): ${relative} in ${root}`, cause ? { cause } : undefined);
    this.name = "WorkspacePathBoundaryError";
  }
}

export function isWorkspacePathBoundaryError(error) {
  return error?.code === "OHMYGAME_WORKSPACE_PATH_UNSAFE";
}

const within = (root, target) => {
  const relative = path.relative(root, target);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
};

// Use nanosecond timestamps and file IDs where available. They detect in-place
// changes and replacement without retaining workspace file bytes in memory.
const identity = (stat) => [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");

async function accessWorkspaceFile(root, relative, returnContents, encoding) {
  if (typeof root !== "string" || !path.isAbsolute(root) || typeof relative !== "string" ||
      !relative || relative.includes("\\") || relative.includes(":") || relative.includes("\0") ||
      relative.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new WorkspacePathBoundaryError(String(root), String(relative), "invalid relative path");
  }
  const physicalRoot = await realpath(root);
  const components = relative.split("/");
  const inspected = [];
  let candidate = root;
  for (const [index, component] of components.entries()) {
    candidate = path.join(candidate, component);
    const before = await lstat(candidate, { bigint: true });
    let resolved;
    try { resolved = await realpath(candidate); }
    catch (cause) { throw new WorkspacePathBoundaryError(root, relative, before.isSymbolicLink() ? "broken link" : "path changed during resolution", cause); }
    if (!within(physicalRoot, resolved)) throw new WorkspacePathBoundaryError(root, relative, "link leaves authorized root");
    if (index < components.length - 1 && !before.isDirectory() && !before.isSymbolicLink()) {
      throw new WorkspacePathBoundaryError(root, relative, "non-directory path component");
    }
    inspected.push({ candidate, resolved, stamp: identity(before) });
  }

  const final = inspected.at(-1).resolved;
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let handle;
  try { handle = await open(final, flags); }
  catch (cause) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes(cause?.code)) {
      throw new WorkspacePathBoundaryError(root, relative, "resolved file changed before opening", cause);
    }
    throw cause;
  }
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) throw new WorkspacePathBoundaryError(root, relative, "not a regular file");
    const contents = returnContents ? await handle.readFile() : undefined;
    const after = await handle.stat({ bigint: true });
    let finalRoot;
    try { finalRoot = await realpath(root); }
    catch (cause) { throw new WorkspacePathBoundaryError(root, relative, "root changed during read", cause); }
    if (identity(before) !== identity(after) || finalRoot !== physicalRoot) {
      throw new WorkspacePathBoundaryError(root, relative, "root or file changed during read");
    }
    for (const item of inspected) {
      try {
        if (identity(await lstat(item.candidate, { bigint: true })) !== item.stamp || await realpath(item.candidate) !== item.resolved) {
          throw new WorkspacePathBoundaryError(root, relative, "path changed during read");
        }
      }
      catch (cause) {
        if (isWorkspacePathBoundaryError(cause)) throw cause;
        throw new WorkspacePathBoundaryError(root, relative, "path disappeared during read", cause);
      }
    }
    let finalStat;
    try { finalStat = await lstat(final, { bigint: true }); }
    catch (cause) { throw new WorkspacePathBoundaryError(root, relative, "file disappeared during read", cause); }
    if (identity(finalStat) !== identity(after)) {
      throw new WorkspacePathBoundaryError(root, relative, "file replaced during read");
    }
    return encoding === undefined || !returnContents ? contents : contents.toString(encoding);
  }
  finally { await handle.close(); }
}

/** Root is a Host-authorized directory; relative uses canonical forward slashes. */
export async function readWorkspaceFile(root, relative, encoding) {
  return accessWorkspaceFile(root, relative, true, encoding);
}

export async function workspaceFileExists(root, relative) {
  try {
    await accessWorkspaceFile(root, relative, false);
    return true;
  }
  catch (cause) {
    if (cause?.code === "ENOENT") return false;
    throw cause;
  }
}
