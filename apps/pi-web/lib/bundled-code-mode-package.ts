import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parsePortableModePackage, type PortableModePackage } from "../../../packages/mode-pack-host/src/portable-mode-package.ts";

let parsedArchive: PortableModePackage | undefined;

/** Generated at prepare/export time. Read only on a selected Code request;
 * fresh General/Course/Study checkouts need no Code payload to compile. Next's
 * explicit ./runtime/** trace retains the archive in relocated distributions. */
export function bundledCodeModePackage(): PortableModePackage {
  if (!parsedArchive) {
    const cwd = process.cwd();
    const manifest = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { name?: string };
    const root = manifest.name === "@agegr/pi-web" ? cwd
      : manifest.name === "pi-monorepo" ? join(cwd, "apps", "pi-web")
      : null;
    if (!root) throw new Error(`Bundled Code archive requires the Pi Web or repository working directory: ${cwd}`);
    parsedArchive = parsePortableModePackage(JSON.parse(readFileSync(join(root, "runtime", "mode-packs", "coding.archive.json"), "utf8")));
  }
  return parsedArchive;
}

export function isBundledCodeModePackage(hash: string): boolean {
  return bundledCodeModePackage().packageContentHash === hash;
}
