import { lstatSync, mkdtempSync, realpathSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { portableModePackageDirectory, readPortableModePackageManifest } from "./portable-mode-pack-registry";

export interface PortableModeExecutionView {
  readonly packageContentHash: string;
  readonly packageRoot: string;
  readonly physicalPackageRoot: string;
  readonly preserveSymlinks: boolean;
  assertCurrent(): void;
  close(): void;
}

const openViews = new Set<PortableModeExecutionView>();
let installedExitHandler = false;

function identity(path: string): string {
  const stat = lstatSync(path, { bigint: true });
  return `${stat.dev}:${stat.ino}`;
}

/** A short logical path for Windows Node package-scope resolution. This is not
 * an integrity bypass: the caller must keep normal per-file verification and
 * use preserve-symlinks in the isolated Worker. No arbitrary target is accepted.
 */
export function createPortableModeExecutionView(packageContentHash: string): PortableModeExecutionView {
  const manifest = readPortableModePackageManifest(packageContentHash);
  if (!manifest || manifest.packageContentHash !== packageContentHash) {
    throw new Error(`Cannot create execution view for an unregistered package: ${packageContentHash}`);
  }
  const storedRoot = portableModePackageDirectory(packageContentHash);
  const physicalPackageRoot = realpathSync(storedRoot);
  const targetStat = lstatSync(physicalPackageRoot);
  if (!targetStat.isDirectory() || targetStat.isSymbolicLink()) throw new Error("Execution view target must be a real package directory");
  const targetIdentity = identity(physicalPackageRoot);
  let closed = false;
  let linkRemoved = false;
  const directory = process.platform === "win32" ? mkdtempSync(join(tmpdir(), "p-")) : null;
  const directoryIdentity = directory ? identity(directory) : null;
  const packageRoot = directory ? join(directory, "p") : physicalPackageRoot;
  let linkIdentity: string | null = null;
  try {
    if (directory) {
      symlinkSync(physicalPackageRoot, packageRoot, "junction");
      linkIdentity = identity(packageRoot);
      if (realpathSync(packageRoot) !== physicalPackageRoot) throw new Error("Execution view junction target mismatch");
    }
  } catch (error) {
    // Creation is exclusive. Only remove our freshly created, identified link.
    try {
      if (directory) {
        const stat = lstatSync(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink() || identity(directory) !== directoryIdentity) {
          throw new Error(`Execution view ownership changed during creation: ${directory}`);
        }
        if (linkIdentity) {
          if (identity(packageRoot) !== linkIdentity) throw new Error(`Execution view junction changed during creation: ${packageRoot}`);
          unlinkSync(packageRoot);
        }
        rmdirSync(directory);
      }
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `Execution view creation and cleanup failed: ${packageContentHash}`);
    }
    throw error;
  }
  function assertDirectory() {
    if (!directory) return;
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || identity(directory) !== directoryIdentity) {
      throw new Error(`Execution view ownership changed: ${directory}`);
    }
  }
  function assertLink() {
    assertDirectory();
    if (!directory || linkRemoved) return;
    const stat = lstatSync(packageRoot);
    if (!stat.isSymbolicLink() || identity(packageRoot) !== linkIdentity || realpathSync(packageRoot) !== physicalPackageRoot) {
      throw new Error(`Execution view junction changed: ${packageRoot}`);
    }
  }
  const view: PortableModeExecutionView = Object.freeze({
    packageContentHash, packageRoot, physicalPackageRoot, preserveSymlinks: Boolean(directory),
    assertCurrent() {
      if (closed || linkRemoved) throw new Error("Execution view is closed");
      const current = readPortableModePackageManifest(packageContentHash);
      if (!current || current.packageContentHash !== packageContentHash || realpathSync(storedRoot) !== physicalPackageRoot || identity(physicalPackageRoot) !== targetIdentity) {
        throw new Error(`Execution view package authority changed: ${packageContentHash}`);
      }
      assertLink();
    },
    close() {
      if (closed) return;
      assertLink();
      if (directory) {
        if (!linkRemoved) { unlinkSync(packageRoot); linkRemoved = true; }
        // Deliberately nonrecursive: unknown contents are an observable error.
        rmdirSync(directory);
      }
      closed = true;
      openViews.delete(view);
    },
  });
  openViews.add(view);
  if (!installedExitHandler) {
    installedExitHandler = true;
    process.once("exit", () => {
      for (const pending of openViews) {
        try { pending.close(); }
        catch (error) {
          process.stderr.write(`Portable execution view cleanup failed (${pending.packageContentHash}, ${pending.packageRoot}): ${String(error)}\n`);
          process.exitCode = process.exitCode || 1;
        }
      }
    });
  }
  try { view.assertCurrent(); }
  catch (error) {
    try { view.close(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], `Execution view validation and cleanup failed: ${packageContentHash}`); }
    throw error;
  }
  return view;
}
