import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

const LOG_NAME = /^pi-(?:bash|powershell)-[a-f0-9]{16}\.log$/u;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BYTES = 512 * 1024 * 1024;

type Receipt = { file: string; identity: string; createdAt: number };
type RetentionOptions = { tempRoot?: string; now?: number; maxAgeMs?: number; maxBytes?: number };

export function isNativeShellOutputPath(path: string, tempRoot = tmpdir()): boolean {
  return isAbsolute(path) && dirname(resolve(path)) === resolve(tempRoot) && LOG_NAME.test(basename(path));
}

function fileIdentity(stat: { dev: bigint; ino: bigint; birthtimeNs: bigint; mtimeNs: bigint; size: bigint }) {
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs, stat.size].join(":");
}

async function regularFile(path: string) {
  const stat = await lstat(path, { bigint: true }).catch(error => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (stat && (!stat.isFile() || stat.nlink !== 1n)) throw new Error(`Shell output is not a private regular file: ${path}`);
  return stat;
}

/** Receipt creation happens after the SDK closes the native command's file.
 * Only these newly registered outputs participate in retention.
 */
export async function retainClosedShellOutput(agentDir: string, path: string, options: RetentionOptions = {}) {
  const tempRoot = options.tempRoot ?? tmpdir();
  if (!isNativeShellOutputPath(path, tempRoot)) throw new Error(`Unexpected native shell output path: ${path}`);
  const directory = join(agentDir, "shell-output-retention");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw new Error(`Invalid shell output receipt directory: ${directory}`);
  const stat = await regularFile(path);
  if (!stat) throw new Error(`Closed native shell output is missing: ${path}`);
  const createdAt = options.now ?? Date.now();
  const receipt: Receipt = { file: resolve(path), identity: fileIdentity(stat), createdAt };
  const temporary = join(directory, `${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(receipt), { mode: 0o600, flag: "wx" });
    await rename(temporary, join(directory, `${basename(path)}.json`));
  } finally {
    await unlinkIfPresent(temporary);
  }
  await sweepShellOutput(agentDir, options, receipt.file);
}

async function unlinkIfPresent(path: string) {
  try { await unlink(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

export async function sweepShellOutput(agentDir: string, options: RetentionOptions = {}, keptFile?: string) {
  const { tempRoot = tmpdir(), now = Date.now(), maxAgeMs = MAX_AGE_MS, maxBytes = MAX_BYTES } = options;
  const directory = join(agentDir, "shell-output-retention");
  const dirStat = await lstat(directory).catch(error => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!dirStat) return { files: 0, bytes: 0 };
  if (!dirStat.isDirectory()) throw new Error(`Invalid shell output receipt directory: ${directory}`);
  const files: { path: string; receiptPath: string; receipt: Receipt; bytes: number }[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.name.endsWith(".log.json") || !LOG_NAME.test(entry.name.slice(0, -5))) continue;
    const receiptPath = join(directory, entry.name);
    if (!entry.isFile()) throw new Error(`Invalid shell output receipt: ${receiptPath}`);
    let receipt: Receipt;
    try { receipt = JSON.parse(await readFile(receiptPath, "utf8")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (!receipt || typeof receipt.file !== "string" || typeof receipt.identity !== "string"
      || !Number.isSafeInteger(receipt.createdAt) || basename(receipt.file) + ".json" !== entry.name) {
      throw new Error(`Malformed shell output receipt: ${receiptPath}`);
    }
    // A different host temp directory can still have a live owner.
    if (!isNativeShellOutputPath(receipt.file, tempRoot)) continue;
    const stat = await regularFile(receipt.file);
    if (!stat || fileIdentity(stat) !== receipt.identity) {
      await unlinkIfPresent(receiptPath);
      continue;
    }
    files.push({ path: receipt.file, receiptPath, receipt, bytes: Number(stat.size) });
  }
  let bytes = files.reduce((sum, file) => sum + file.bytes, 0);
  let removedFiles = 0, removedBytes = 0;
  files.sort((a, b) => Number(b.bytes > maxBytes) - Number(a.bytes > maxBytes) || a.receipt.createdAt - b.receipt.createdAt);
  for (const file of files) {
    if ((file.path === keptFile && file.bytes <= maxBytes) || (now - file.receipt.createdAt < maxAgeMs && bytes <= maxBytes)) continue;
    const stat = await regularFile(file.path);
    if (stat && fileIdentity(stat) === file.receipt.identity) {
      await unlinkIfPresent(file.path);
      removedFiles++;
      removedBytes += file.bytes;
    }
    await unlinkIfPresent(file.receiptPath);
    bytes -= file.bytes;
  }
  if (removedFiles) console.info("[shell-output] retention", { removedFiles, removedBytes, remainingBytes: bytes });
  return { files: removedFiles, bytes: removedBytes };
}
