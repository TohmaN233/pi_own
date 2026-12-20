import { randomUUID } from "crypto";
import { renameSync, unlinkSync, writeFileSync } from "fs";
import { open, readFile, rename, unlink } from "fs/promises";
import { basename, dirname, join, resolve } from "path";
import { setTimeout as delay } from "timers/promises";

declare global {
  // Shared by route bundles and survives development hot reloads.
  var __piPrivateFileAccess: Map<string, Promise<unknown>> | undefined;
}

/** A Windows reader can prevent replacement, so serialize Host reads and writes per file. */
async function withPrivateFileAccess<T>(path: string, action: (normalized: string) => Promise<T>): Promise<T> {
  const normalized = resolve(path);
  const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
  const pending = globalThis.__piPrivateFileAccess ??= new Map();
  const previous = pending.get(key);
  const run = () => action(normalized);
  // The earlier caller receives its own error; its failure must not prevent later access.
  const operation = previous ? previous.then(run, run) : run();
  pending.set(key, operation);
  try { return await operation; }
  finally { if (pending.get(key) === operation) pending.delete(key); }
}

export function readPrivateFile(path: string): Promise<string> {
  return withPrivateFileAccess(path, (normalized) => readFile(normalized, "utf8"));
}

/** Atomically replace a private record after any readers and earlier writers finish. */
export function writePrivateFileAtomic(path: string, contents: string): Promise<void> {
  return withPrivateFileAccess(path, async (normalized) => {
    const temporary = join(dirname(normalized), `.${basename(normalized)}-${randomUUID()}.tmp`);
    let created = false;
    try {
      const handle = await open(temporary, "wx", 0o600);
      created = true;
      try { await handle.writeFile(contents, "utf8"); await handle.sync(); }
      finally { await handle.close(); }
      // Windows also denies replacement while another process holds the destination.
      // Serialize our own readers above; give an external short-lived reader a bounded
      // chance to close, and surface permanent permission failures to the caller.
      const waits = [25, 50, 100, 200];
      for (let attempt = 0; ; attempt++) {
        try { await rename(temporary, normalized); break; }
        catch (error) {
          if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM" || attempt >= waits.length) throw error;
          console.warn("[atomic-file] Windows blocked replacement; waiting for the external handle", { path: normalized, attempt: attempt + 1, delayMs: waits[attempt] });
          await delay(waits[attempt]);
        }
      }
      created = false;
    } catch (error) {
      if (created) {
        try { await unlink(temporary); }
        catch (cleanupError) {
          if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") {
            throw new AggregateError([error, cleanupError], "Atomic file replacement and temporary-file cleanup failed");
          }
        }
      }
      throw error;
    }
  });
}

/**
 * Replace a file atomically without exposing credentials through default
 * process permissions. The caller must create the parent directory first.
 */
export function writePrivateFileAtomicSync(path: string, contents: string): void {
  const dir = dirname(path);
  const tempPath = join(dir, `.${basename(path)}-${randomUUID()}.tmp`);
  let operationFailed = false;

  try {
    writeFileSync(tempPath, contents, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    renameSync(tempPath, path);
  } catch (error) {
    operationFailed = true;
    throw error;
  } finally {
    try {
      unlinkSync(tempPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !operationFailed) {
        throw error;
      }
    }
  }
}
