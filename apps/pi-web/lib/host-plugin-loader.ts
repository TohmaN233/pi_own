import * as codingAgent from "@earendil-works/pi-coding-agent";
import * as ai from "@earendil-works/pi-ai";
import * as tui from "@earendil-works/pi-tui";
import * as typebox from "typebox";
import { createJiti, type TransformOptions, type TransformResult } from "jiti/static";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

/** Pi AI 1.5 moved Type to TypeBox; existing extensions still import it from pi-ai. */
export function createPiAiPluginFacade<T extends object>(api: T): T & { Type: typeof typebox.Type } {
  const Type = "Type" in api ? api.Type as typeof typebox.Type : typebox.Type;
  if (typeof Type?.Object !== "function") throw new Error("The Host TypeBox schema API is unavailable");
  return { ...api, Type };
}

/** CAW captures physical entries shipped with Pi Web outside generated runtime assets. */
export function hostCawAiCompatEntry(): string {
  return join(dirname(dirname(dirname(codingAgent.getPackageDir()))), "host-plugins", "pi-caw-ai-compat.mjs");
}

export function hostCawMcpCompatEntry(): string {
  return join(dirname(dirname(dirname(codingAgent.getPackageDir()))), "host-plugins", "pi-caw-mcp-compat.mjs");
}

const compileHostSource = createJiti(import.meta.url, { fsCache: false }).options.transform
  ?? (() => { throw new Error("The Host plugin compiler is unavailable"); });
const transformCache = new Map<string, string>();
const transformBudget = 4 * 1024 * 1024;
let transformedBytes = 0;

/** Reuse compiled text only. Each session still evaluates fresh modules. */
export function transformHostPlugin(options: TransformOptions): TransformResult {
  if (options.babel && Object.keys(options.babel).length) return compileHostSource(options);
  const key = createHash("sha256").update(JSON.stringify(options)).digest("hex");
  const cached = transformCache.get(key);
  if (cached !== undefined) {
    transformCache.delete(key);
    transformCache.set(key, cached);
    return { code: cached };
  }
  const result = compileHostSource(options);
  if (result.error) return result;
  const bytes = 2 * (result.code.length + key.length);
  if (bytes > transformBudget) return result;
  for (const [oldKey, oldCode] of transformCache) {
    if (transformedBytes + bytes <= transformBudget) break;
    transformedBytes -= 2 * (oldCode.length + oldKey.length);
    transformCache.delete(oldKey);
  }
  transformedBytes += bytes;
  transformCache.set(key, result.code);
  return result;
}

export function createHostPluginLoader() {
  const pluginAi = createPiAiPluginFacade(ai);
  return createJiti(import.meta.url, {
    moduleCache: false, fsCache: false, tryNative: false, transform: transformHostPlugin,
    virtualModules: { "@earendil-works/pi-coding-agent": codingAgent, "@earendil-works/pi-ai": pluginAi, "@earendil-works/pi-tui": tui, typebox },
  });
}
