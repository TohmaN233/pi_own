// Bundle this entry with platform=node, format=esm before staging it. The Host
// verifies the resulting bytes and launches their data URL, never this source.
import { isMainThread, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { createPortableModeFileIntegrity } from "../../../apps/pi-web/lib/portable-mode-file-integrity.mjs";
import { createSynchronousRpcClient } from "../sync-bridge/sync-rpc.mjs";

if (isMainThread || !workerData?.portableIntegrity || !workerData.syncPort) throw new Error("Portable integrity preload requires its authenticated Host worker context");
const { descriptor, entry } = workerData.portableIntegrity;
const client = createSynchronousRpcClient(workerData.syncPort);
const integrity = createPortableModeFileIntegrity(descriptor,
  (path) => client.call("integrity.lookup", { packageContentHash: descriptor.packageContentHash, path }),
  { authorizeExternal(request) {
    const admission = globalThis.__PI_OWN_OHMYGAME_ADMISSION__;
    if (typeof admission?.currentScope !== "function") throw new Error("External module loading requires an authenticated game request scope");
    return client.call("integrity.authorizeExternal", { ...request, ...admission.currentScope() });
  } });
Object.defineProperty(globalThis, "__PI_OWN_PORTABLE_INTEGRITY__", {
  configurable: false,
  writable: false,
  value: Object.freeze({
    packageRoot: integrity.packageRoot,
    readVerifiedFile(path) {
      if (typeof path !== "string" || !path || path.includes("\\") || path.includes(":") || /[\0-\x1f]/u.test(path)
        || path.split("/").some((part) => !part || part === "." || part === "..")) {
        throw new Error("Portable verified reads require a declared package-relative file path");
      }
      return integrity.readVerifiedFile(join(integrity.packageRoot, path));
    },
  }),
});
integrity.install();
integrity.verifyFile(entry);
await import(pathToFileURL(entry).href);
