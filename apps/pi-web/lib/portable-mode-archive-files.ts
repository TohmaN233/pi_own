import { constants, copyFileSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { PortableModePackage } from "../../../packages/mode-pack-host/src/index.ts";
import { portableModeFileDonors, portableModePackageDirectory, verifyStoredPortableFile } from "./portable-mode-pack-registry";

type ArchiveFile = PortableModePackage["files"][number];
const identity = (file: ArchiveFile) => `${file.bytes}:${file.contentHash}`;
const linkFallbackErrors = new Set(["ENOENT", "EACCES", "EPERM", "EMLINK", "EXDEV", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);
const embeddedNpmFile = /(?:^|\/)node_modules\/(((?:@[^/]+\/)?[^/]+)\/.+)$/u;
const permissionBits = process.platform === "win32" ? 0o222 : 0o7777;
const privateBundledPluginIndex = "module-runtime/upstream/pi-own-bundled-plugins.json";

function commonNpmPackageRoots(modePacksDirectory: string): Map<string, string[]> {
  const packages = new Map<string, string[]>();
  const add = (name: string, directory: string) => {
    const roots = packages.get(name);
    if (roots) roots.push(directory);
    else packages.set(name, [directory]);
  };
  for (const name of ["r", "runtimes"]) {
    const directory = join(modePacksDirectory, name);
    try {
      if (!lstatSync(directory).isDirectory()) continue;
      const parent = realpathSync.native(directory);
      for (const runtime of readdirSync(parent, { withFileTypes: true })) {
        if (!runtime.isDirectory() || !/^[a-f0-9]{40}$/u.test(runtime.name)) continue;
        const root = join(parent, runtime.name);
        try {
          const markerPath = join(root, ".portable-install.json");
          if (!lstatSync(markerPath).isFile()) continue;
          const marker = JSON.parse(readFileSync(markerPath, "utf8"));
          if ((marker.version !== 5 && marker.version !== 6) || !/^sha256:[a-f0-9]{64}$/u.test(marker.nodeModulesHash)
            || !Array.isArray(marker.dependencies) || !marker.dependencies.length) continue;
          const modules = join(root, "node_modules");
          if (!lstatSync(modules).isDirectory()) continue;
          for (const entry of readdirSync(modules, { withFileTypes: true })) {
            if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
            const directory = join(modules, entry.name);
            if (!entry.name.startsWith("@")) add(entry.name, modules);
            else for (const scoped of readdirSync(directory, { withFileTypes: true })) {
              if (scoped.isDirectory()) add(`${entry.name}/${scoped.name}`, modules);
            }
          }
        } catch {
          // Incomplete and legacy cache entries are optional donors, never requirements.
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[mode-pack] common npm cache unavailable for file reuse", { path: directory, error });
    }
  }
  return packages;
}

function linkVerifiedFile(donor: string, destination: string, file: ArchiveFile, mode: number): boolean {
  try {
    const info = lstatSync(donor);
    if (!info.isFile() || (info.mode & permissionBits) !== mode
      || (process.platform === "win32" && info.nlink >= 1023)
      || relative(donor, realpathSync.native(donor)) !== "") return false;
  } catch {
    // The installed copy is only a candidate. The incoming payload was verified independently.
    return false;
  }
  try { linkSync(donor, destination); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    // Windows can report a concurrent NTFS hard-link limit failure as UNKNOWN.
    if (linkFallbackErrors.has(code) || (process.platform === "win32" && code === "UNKNOWN")) return false;
    throw error;
  }
  // Verify the linked file in the private stage before exposing it to any loader.
  try {
    const info = lstatSync(destination);
    if (info.isFile() && (info.mode & permissionBits) === mode) {
      verifyStoredPortableFile(destination, file.bytes, file.contentHash);
      return true;
    }
  } catch {
    // Recover with the incoming bytes before the new package becomes visible.
  }
  unlinkSync(destination);
  return false;
}

/** Both the upload stage and the installation stage can reuse immutable files. */
export function preparePortableModeFileReuse(archive: PortableModePackage, excludeHash?: string) {
  const donors = new Map<string, string>();
  const needed = new Set(archive.files.map(identity));
  for (const installed of portableModeFileDonors(excludeHash)) {
    if (needed.size === 0) break;
    const root = portableModePackageDirectory(installed.packageContentHash);
    try {
      if (!lstatSync(root).isDirectory()) continue;
      const directory = realpathSync.native(root);
      for (const file of installed.files) {
        if (file.path === privateBundledPluginIndex) continue;
        const key = identity(file);
        if (needed.delete(key)) donors.set(key, join(directory, file.path));
      }
    } catch (error) {
      console.warn("[mode-pack] cannot complete the file reuse catalog", { packageContentHash: installed.packageContentHash, error });
    }
  }
  const defaultMode = process.platform === "win32" ? permissionBits : 0o666 & ~process.umask();
  const modePacksDirectory = dirname(dirname(portableModePackageDirectory(archive.packageContentHash)));
  let npmPackageRoots: Map<string, string[]> | undefined;
  return {
    link(file: ArchiveFile, destination: string, source?: string): boolean {
      // The verified bundled-plugin index deliberately requires a private
      // file. Linking it would also invalidate the already-installed donor.
      if (file.path === privateBundledPluginIndex) return false;
      const donor = donors.get(identity(file));
      const npm = embeddedNpmFile.exec(file.path);
      if (!donor && !npm) return false;
      const mode = source === undefined ? defaultMode : statSync(source).mode & permissionBits;
      if (donor && linkVerifiedFile(donor, destination, file, mode)) return true;
      if (!npm) return false;
      npmPackageRoots ??= commonNpmPackageRoots(modePacksDirectory);
      return npmPackageRoots.get(npm[2])?.some(root => linkVerifiedFile(join(root, npm[1]), destination, file, mode)) ?? false;
    },
    remember(file: ArchiveFile, destination: string): void {
      if (file.path === privateBundledPluginIndex) return;
      donors.set(identity(file), destination);
    },
  };
}

export function materializePortableModeArchiveFiles(archive: PortableModePackage, stage: string, sourceDirectory?: string): void {
  const reuse = preparePortableModeFileReuse(archive, archive.packageContentHash);
  const physicalStage = realpathSync.native(stage);
  for (const file of archive.files) {
    const destination = join(physicalStage, file.path);
    mkdirSync(dirname(destination), { recursive: true });
    const source = sourceDirectory === undefined ? undefined : join(sourceDirectory, file.path);
    if (source !== undefined) verifyStoredPortableFile(source, file.bytes, file.contentHash);
    if (reuse.link(file, destination, source)) continue;
    if (source !== undefined) copyFileSync(source, destination, constants.COPYFILE_EXCL);
    else writeFileSync(destination, Buffer.from(file.base64!, "base64"), { flag: "wx" });
    reuse.remember(file, destination);
  }
}
