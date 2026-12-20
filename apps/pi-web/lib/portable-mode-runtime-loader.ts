import { assertStartupModeSelection } from "./startup-mode-admission";
import { join } from "node:path";
import { resolve } from "node:path";
import { createJiti } from "jiti/static";
import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import * as piAi from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { PortableModePackage } from "../../../packages/mode-pack-host/src/index.ts";
import * as registry from "./portable-mode-pack-registry";
import { portableModePackageDirectory, readPortableModePackageManifest, portableModePackageIntegrityDescriptor, lookupPortableModeIntegrityFile } from "./portable-mode-pack-registry";
import { createPortableModeFileIntegrity } from "./portable-mode-file-integrity.mjs";

const CONTRACT = "pi-own-portable-runtime/v1";
const HOST_MODULES = [
  "file-access", "harness-server", "mode-pack-inventory", "mode-pack-store",
  "portable-mode-pack-registry", "portable-mode-pack-service", "request-security",
  "rpc-manager", "session-reader", "bundled-domain-workflows", "course-workflow-tasks",
  "ohmygame-runtime-host",
] as const;

export type PortableRuntimeMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface PortableModeRuntime {
  routes: Record<string, Partial<Record<PortableRuntimeMethod, (request: Request) => Promise<Response> | Response>>>;
  extensions: Record<string, ExtensionFactory>;
}

interface RuntimeManifest {
  format: typeof CONTRACT;
  moduleId: string;
  entry: string;
  routes: string[];
  extensionEntries: Record<string, string>;
  hostCapabilities: string[];
  platformImports: string[];
  files: Array<{ path: string; contentHash: string; bytes: number }>;
}

const loaded = new Map<string, Promise<PortableModeRuntime>>();
const integrityByRuntime = new Map<string, ReturnType<typeof createPortableModeFileIntegrity>>();
const runtimeAuthorizations = new Map<string, unknown>();

export function portableModeRuntimeIntegrityStats(packageContentHash: string): ReturnType<ReturnType<typeof createPortableModeFileIntegrity>["stats"]> | null {
  return integrityByRuntime.get(resolve(portableModePackageDirectory(packageContentHash)))?.stats() ?? null;
}

function findArchiveFile(archive: PortableModePackage, path: string): { path: string; bytes: number; contentHash: string } | undefined {
  if (registry.hasPortableModeIndexedLookup && typeof registry.findPortableModeIntegrityFile === "function") {
    return registry.findPortableModeIntegrityFile(archive, path);
  }
  return archive.files.find((entry) => entry.path === path);
}

function runtimeDescriptor(archive: PortableModePackage) {
  const harness = archive.runtimeAssets?.find((asset) => asset.kind === "harness");
  const routeValidation = archive.runtimeAssets?.find((asset) => asset.kind === "route-validation");
  if (!harness || !routeValidation || harness.id !== routeValidation.id || harness.entry !== routeValidation.entry || harness.version !== "1.0.0" || routeValidation.version !== "1.0.0") {
    throw new Error(`Portable module ${archive.moduleId ?? archive.definition.modePackId} lacks a supported harness and route-validation pair`);
  }
  const slashIndex = harness.entry.indexOf("/");
  const candidateManifest = slashIndex > 0 ? `${harness.entry.slice(0, slashIndex + 1)}runtime-manifest.json` : undefined;
  if (candidateManifest && registry.hasPortableModeIndexedLookup && registry.readIndexedPortableRuntimeManifest?.(archive, candidateManifest)) {
    return { harness, routeValidation, manifest: candidateManifest };
  }
  const manifest = harness.files.find((path) => path.endsWith("/runtime-manifest.json"));
  if (!manifest || !routeValidation.files.includes(manifest)) throw new Error("Portable runtime manifest is missing from both assets");
  return { harness, routeValidation, manifest };
}

function parseManifest(archive: PortableModePackage, path: string, runtimeId: string, integrity: ReturnType<typeof createPortableModeFileIntegrity>, validateAllFiles = false): RuntimeManifest {
  const started = performance.now();
  const file = findArchiveFile(archive, path);
  if (!file) throw new Error(`Portable runtime manifest is undeclared: ${path}`);
  const indexedHeader = !validateAllFiles ? registry.readIndexedPortableRuntimeManifest?.(archive, path) : undefined;
  const absolute = join(portableModePackageDirectory(archive.packageContentHash), path);
  const value: RuntimeManifest = indexedHeader
    ? {
        format: indexedHeader.format,
        moduleId: indexedHeader.moduleId,
        entry: indexedHeader.entry,
        routes: indexedHeader.routes,
        extensionEntries: indexedHeader.extensionEntries,
        hostCapabilities: indexedHeader.hostCapabilities,
        platformImports: indexedHeader.platformImports,
        files: [],
      }
    : (JSON.parse(integrity.readVerifiedFile(absolute).toString("utf8")) as RuntimeManifest);
  if (value.format !== CONTRACT || value.moduleId !== runtimeId || !Array.isArray(value.routes)
    || !value.routes.every((route) => typeof route === "string" && !route.includes("..")
      && (route === "" || route.split("/").every((part, index, parts) => part !== "" && part !== "."
        && !/[\\:%?#]/u.test(part) && (!part.includes("*") || part === "*" && index === parts.length - 1 && index > 0))))
    || !value.extensionEntries || typeof value.extensionEntries !== "object" || Array.isArray(value.extensionEntries)
    || !Array.isArray(value.hostCapabilities) || !Array.isArray(value.platformImports) || !Array.isArray(value.files)) {
    throw new Error(`Invalid portable runtime manifest: ${path}`);
  }
  if (value.hostCapabilities.some((name) => !HOST_MODULES.includes(name as typeof HOST_MODULES[number]))) {
    throw new Error(`Portable runtime requires an unknown host capability: ${value.hostCapabilities.join(", ")}`);
  }
  const base = path.slice(0, -"runtime-manifest.json".length);
  if (`${base}${value.entry}` !== archive.runtimeAssets?.find((asset) => asset.kind === "harness")?.entry) {
    throw new Error("Portable runtime entry differs from its manifest");
  }
  if (validateAllFiles) {
    // Full cross-manifest validation belongs to import/explicit verification.
    const files = new Map(archive.files.map((entry) => [entry.path, entry]));
    for (const record of value.files) {
      const declared = files.get(`${base}${record.path}`);
      if (!declared || declared.contentHash !== record.contentHash || declared.bytes !== record.bytes) {
        throw new Error(`Portable runtime file differs from its manifest: ${record.path}`);
      }
    }
  }
  for (const [id, entry] of Object.entries(value.extensionEntries)) {
    if (!id.trim() || typeof entry !== "string" || !findArchiveFile(archive, `${base}${entry}`)) throw new Error(`Portable runtime extension is missing: ${id}`);
    const resource = archive.resources.find((item) => item.kind === "extension" && item.id === id);
    if (!resource || resource.source.type !== "bundled" || resource.source.path !== `${base}${entry}`) {
      throw new Error(`Portable runtime extension resource is not bound to its compiled entry: ${id}`);
    }
  }
  if (file.bytes >= 1024 * 1024) console.info(indexedHeader ? "[mode-pack] indexed runtime manifest verified" : "[mode-pack] large runtime manifest verified", {
    packageContentHash: archive.packageContentHash, bytes: file.bytes, files: indexedHeader ? indexedHeader.fileCount : value.files.length,
    crossCheckedAtImport: validateAllFiles, durationMs: Math.round(performance.now() - started),
    rssMiB: Math.round(process.memoryUsage().rss / 1024 ** 2),
  });
  return value;
}

/** Check the complete runtime catalog once at import, before registration. */
export function validatePortableRuntimeManifestAtImport(archive: PortableModePackage): void {
  const current = readPortableModePackageManifest(archive.packageContentHash);
  if (!current) throw new Error(`Portable runtime package is not registered: ${archive.packageContentHash}`);
  const descriptor = runtimeDescriptor(current);
  const integrity = createPortableModeFileIntegrity(portableModePackageIntegrityDescriptor(current),
    (path: string) => lookupPortableModeIntegrityFile(current, { packageContentHash: current.packageContentHash, path }));
  parseManifest(current, descriptor.manifest, descriptor.harness.id, integrity, true);
}

async function hostVirtualModules(names: readonly string[]): Promise<Record<string, unknown>> {
  const providers: Record<typeof HOST_MODULES[number], () => Promise<unknown>> = {
    "file-access": () => import("./file-access"),
    "harness-server": () => import("./harness-server"),
    "mode-pack-inventory": () => import("./mode-pack-inventory"),
    "mode-pack-store": () => import("./mode-pack-store"),
    "portable-mode-pack-registry": () => import("./portable-mode-pack-registry"),
    "portable-mode-pack-service": () => import("./portable-mode-pack-service"),
    "request-security": () => import("./request-security"),
    "rpc-manager": () => import("./rpc-manager"),
    "session-reader": () => import("./session-reader"),
    "bundled-domain-workflows": () => import("./bundled-domain-workflows"),
    "course-workflow-tasks": () => import("./course-workflow-tasks"),
    "ohmygame-runtime-host": () => import("./ohmygame-runtime-host"),
  };
  const modules = await Promise.all(names.map((name) => providers[name as typeof HOST_MODULES[number]]()));
  return Object.fromEntries(names.map((name, index) => [`pi-own-host:${name}`, modules[index]]));
}

/** Import exactly one verified, package-owned runtime image per content hash.
 * Route handlers and Pi extension factories share its module instance. */
export async function loadPortableModeRuntime(archive: PortableModePackage, options: {
  authorizeExternal?: (request: { packageContentHash: string; targetPath: string; parentPath: string }) => { bytes: number; contentHash: string } | null;
} = {}): Promise<PortableModeRuntime> {
  // A disabled history may outlive its uninstalled package. Reject it before
  // lookup, then independently admit the registered identity before loading.
  assertStartupModeSelection({ ...archive.definition, moduleId: archive.moduleId, packageContentHash: archive.packageContentHash });
  const current = readPortableModePackageManifest(archive.packageContentHash);
  if (!current) throw new Error(`Portable runtime package is not registered: ${archive.packageContentHash}`);
  archive = current;
  assertStartupModeSelection({ ...archive.definition, moduleId: archive.moduleId, packageContentHash: archive.packageContentHash });
  const cacheKey = resolve(portableModePackageDirectory(archive.packageContentHash));
  const prior = loaded.get(cacheKey);
  if (prior) {
    if (runtimeAuthorizations.get(cacheKey) !== options.authorizeExternal) throw new Error("Portable runtime external authorization changed; rebuild its runtime binding");
    return prior;
  }
  const identity = portableModePackageIntegrityDescriptor(archive);
  const integrity = createPortableModeFileIntegrity(identity, (path: string) => lookupPortableModeIntegrityFile(archive, { packageContentHash: archive.packageContentHash, path }), options);
  let hooks: ReturnType<typeof integrity.install> | undefined;
  runtimeAuthorizations.set(cacheKey, options.authorizeExternal);
  const pending = (async () => {
    const descriptor = runtimeDescriptor(archive);
    const manifest = parseManifest(archive, descriptor.manifest, descriptor.harness.id, integrity);
    // Portable runtimes live under the agent data directory, which need not be
    // beneath Pi Web's node_modules. Resolve SDK peers from this Host rather
    // than accidentally requiring a second installation beside the package.
    const virtualModules = {
      ...(await hostVirtualModules(manifest.hostCapabilities)),
      "@earendil-works/pi-coding-agent": piCodingAgent,
      "@earendil-works/pi-ai": piAi,
    };
    const nativeTransform = createJiti(import.meta.url, { fsCache: false }).options.transform;
    if (typeof nativeTransform !== "function") throw new Error("Portable runtime Jiti transformer is unavailable");
    hooks = integrity.install();
    integrityByRuntime.set(cacheKey, integrity);
    const importer = createJiti(import.meta.url, { virtualModules, tryNative: false, moduleCache: true, fsCache: false,
      transform(options) {
        if (!options.filename) throw new Error("Portable runtime transformer omitted its source identity");
        integrity.verifyCompiledSource(options.filename, options.source);
        return nativeTransform(options);
      },
    });
    const loadedModule = await importer.import(join(portableModePackageDirectory(archive.packageContentHash), descriptor.harness.entry));
    if (!loadedModule || typeof loadedModule !== "object" || !("routes" in loadedModule) || !("extensions" in loadedModule)) throw new Error("Portable runtime has no route/extension exports");
    const runtime = loadedModule as PortableModeRuntime;
    if (!runtime.routes || typeof runtime.routes !== "object" || !runtime.extensions || typeof runtime.extensions !== "object") throw new Error("Portable runtime exports are invalid");
    if (Object.keys(runtime.routes).sort().join("\0") !== [...manifest.routes].sort().join("\0")) throw new Error("Portable runtime route exports differ from its manifest");
    if (Object.keys(runtime.extensions).sort().join("\0") !== Object.keys(manifest.extensionEntries).sort().join("\0")) throw new Error("Portable runtime extension exports differ from its manifest");
    for (const [name, route] of Object.entries(runtime.routes)) {
      if (!route || typeof route !== "object" || !["GET", "POST", "PUT", "PATCH", "DELETE"].some((method) => typeof route[method as keyof typeof route] === "function")) {
        throw new Error(`Portable runtime route has no supported handler: ${name}`);
      }
    }
    for (const [name, factory] of Object.entries(runtime.extensions)) if (typeof factory !== "function") throw new Error(`Portable runtime extension is not a factory: ${name}`);
    return runtime;
  })();
  loaded.set(cacheKey, pending);
  try { return await pending; }
  catch (error) {
    if (loaded.get(cacheKey) === pending) loaded.delete(cacheKey);
    if (integrityByRuntime.get(cacheKey) === integrity) integrityByRuntime.delete(cacheKey);
    runtimeAuthorizations.delete(cacheKey);
    hooks?.deregister();
    throw error;
  }
}
