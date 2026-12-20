import { lstatSync } from "node:fs";
import path from "node:path";
import { isExistingPathWithinRoots, isPathWithinRoots, hasParentDirectorySegment } from "./path-security";

/** Deleted paths are allowed only when their closest existing ancestor stays in a trusted root. */
export function isDiffTargetWithinRoots(target: string, roots: Set<string>): boolean {
  if (hasParentDirectorySegment(target)) return false;
  let candidate = target;
  while (isPathWithinRoots(candidate, roots)) {
    try {
      lstatSync(candidate);
      return isExistingPathWithinRoots(candidate, roots);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) return false;
    candidate = parent;
  }
  return false;
}
