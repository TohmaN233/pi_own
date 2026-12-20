import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

const MIB = 1024 * 1024;

function positiveByteLimit(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (raw === undefined) return defaultValue;
  const limit = Number(raw);
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error(`${name} must be a positive integer in bytes`);
  return limit;
}

/** Pi's pinned history plugin stages the working tree in its own bare Git repo.
 * Check the same Git-selected files before Git filters can write objects (LFS
 * included). Reject a whole snapshot on overflow so restore never sees a
 * snapshot that silently omitted a file.
 */
export async function checkWorkspaceHistoryStage(
  exec: ExtensionAPI["exec"],
  args: string[],
  options: Parameters<ExtensionAPI["exec"]>[2],
): Promise<void> {
  const workTree = args.indexOf("--work-tree");
  if (workTree < 0 || !args.includes("--git-dir") || args[workTree + 2] !== "add" || args[workTree + 3] !== "-A") return;
  const root = resolve(args[workTree + 1]);
  const gitOptions = args.slice(0, workTree + 2);
  const stagePaths = args.slice(workTree + 4);
  let paths: string[];
  if (stagePaths[0] === "--" && stagePaths[1] === "." && stagePaths.length === 2) {
    paths = ["."];
  } else if (stagePaths[0] === "--pathspec-from-file" && stagePaths[2] === "--pathspec-file-nul" && stagePaths.length === 3) {
    paths = (await readFile(stagePaths[1], "utf8")).split("\0").filter(Boolean);
    if (paths[0] !== "." || paths.slice(1).some(path => !path.startsWith(":(top,literal,exclude)"))) {
      throw new Error("Unsupported workspace-history snapshot pathspec");
    }
  } else {
    throw new Error("Unsupported workspace-history staging command");
  }

  const fileLimit = positiveByteLimit("PI_WORKSPACE_HISTORY_MAX_FILE_BYTES", 64 * MIB);
  const stageLimit = positiveByteLimit("PI_WORKSPACE_HISTORY_MAX_STAGE_BYTES", 256 * MIB);
  const candidates = new Set<string>();
  for (const query of [["diff-files", "--name-only", "--no-renames", "-z"], ["ls-files", "--others", "--exclude-standard", "-z"]]) {
    const result = await exec("git", [...gitOptions, ...query, "--", ...paths], options);
    if (result.code !== 0) throw new Error(`Workspace history could not enumerate snapshot inputs: ${result.stderr || result.stdout}`);
    for (const file of result.stdout.split("\0")) if (file) candidates.add(file);
  }
  let bytes = 0;
  let largest = { file: "", bytes: 0 };
  for (const file of candidates) {
    const destination = resolve(root, file);
    const local = relative(root, destination);
    if (!local || local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local)) {
      throw new Error(`Invalid workspace-history snapshot path: ${file}`);
    }
    const info = await lstat(destination).catch(error => {
      if (error.code === "ENOENT") return undefined; // Deleted tracked paths have no blob to stage.
      throw error;
    });
    if (!info?.isFile()) continue;
    bytes += info.size;
    if (info.size > largest.bytes) largest = { file, bytes: info.size };
    if (info.size > fileLimit || bytes > stageLimit) {
      const diagnostic = { cwd: root, files: candidates.size, bytes, largest, fileLimit, stageLimit };
      console.warn("[workspace-history] snapshot rejected before staging", diagnostic);
      throw new Error(`Workspace history snapshot exceeds its byte budget: ${largest.file} (${largest.bytes} bytes), inspected ${bytes} bytes. Exclude generated files via .gitignore or adjust the workspace history byte limits.`);
    }
  }
  if (candidates.size) console.info("[workspace-history] snapshot inputs", { cwd: root, files: candidates.size, bytes, largest });
}
