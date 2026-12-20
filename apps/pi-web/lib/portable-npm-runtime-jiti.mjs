// Experimental in-process Jiti boundary; detached consumers are not covered.
import {isBuiltin} from "node:module";
import {dirname,isAbsolute,join,relative,resolve,sep} from "node:path";
import {fileURLToPath} from "node:url";
import {verifyPortableNpmRuntimeSource} from "./portable-npm-runtime-integrity.mjs";
const inside=(root,file)=>{const local=relative(root,file);return local===""||(!isAbsolute(local)&&local!==".."&&!local.startsWith(`..${sep}`));};
function forPath(input){const path=resolve(input);const registry=globalThis[Symbol.for("pi-own.portable-npm-runtime-integrity.v1")];if(!registry)return null;for(const entry of registry.active.values())if(inside(entry.root,path))return entry;return null;}

function prepareRequest(parent, specifier) {
  const entry = forPath(parent);
  if (!entry) throw new Error("Portable npm Jiti request has no authenticated runtime");
  if (typeof specifier !== "string") throw new Error("Portable npm Jiti request is not a string");
  entry.scopes(parent);
  if (specifier.startsWith("file:")) specifier = fileURLToPath(specifier);
  if (isAbsolute(specifier) || specifier.startsWith(".")) {
    const candidate = resolve(dirname(parent), specifier);
    if (!inside(entry.root, candidate)) throw new Error("Portable npm Jiti dependency resolved outside its runtime");
    entry.scopes(join(candidate, "__entry__"));
  } else if (!specifier.startsWith("#")) {
    if (specifier.includes(":") || specifier.includes("\\") || specifier.split("/").some((part) => !part || part === "." || part === "..")) throw new Error("Invalid portable npm module specifier");
    const parts = specifier.split("/"), name = parts[0].startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
    for (let directory = dirname(parent); inside(entry.root, directory); directory = dirname(directory)) {
      const candidate = join(directory, "node_modules", name);
      if (inside(entry.root, candidate)) entry.scopes(join(candidate, "__entry__"));
      if (directory === entry.root) break;
    }
  }
  return entry;
}

const bridgeModule = "pi-own:portable-npm-jiti-integrity";
function createRequestBridge(virtualModules) {
  const virtuals = new Set(Object.keys(virtualModules));
  function resolveRequest(parent, specifier, resolver) {
    if (isBuiltin(specifier) || virtuals.has(specifier)) return undefined;
    const entry = prepareRequest(parent, specifier);
    const result = resolver();
    const filename = typeof result === "string" && result.startsWith("file:") ? fileURLToPath(result) : result;
    if (typeof filename !== "string" || !isAbsolute(filename) || !inside(entry.root, filename)) throw new Error("Portable npm Jiti dependency resolved outside its authenticated runtime");
    entry.scopes(filename);
    // Raw source is checked by transform or Node load, using those exact bytes.
    // Hashing the file here would duplicate work and introduce a second read.
    return result;
  }
  return Object.freeze({
    resolve: resolveRequest,
    call(parent, specifier, resolver, evaluate) { resolveRequest(parent, specifier, resolver); return evaluate(); },
  });
}

/** Wrap the *final* Host compiler transform, preserving its source adaptations.
 * The verified raw source is checked before those adaptations. Child Jiti
 * instances inherit this transform and its request bridge. This does not cover
 * detached processes, direct fs/eval, or custom loaders.
 */
export function protectPortableNpmRuntimeJitiOptions(options) {
  if (typeof options.transform !== "function") throw new Error("Portable npm Jiti protection requires an explicit compiler transform");
  const bridge = createRequestBridge(options.virtualModules ?? {});
  const virtualModules = { ...options.virtualModules, [bridgeModule]: bridge };
  return { ...options, virtualModules, tryNative: false, fsCache: false, moduleCache: false,
    transform(args) {
      const owned = args.filename && verifyPortableNpmRuntimeSource(args.filename, args.source);
      const result = options.transform(args);
      if (!owned) return result;
      const prelude = `const __piOwnNpmIntegrityBridge=require(${JSON.stringify(bridgeModule)});const __piOwnNpmRequire=require,__piOwnNpmImport=jitiImport,__piOwnNpmResolve=jitiESMResolve;
        require=Object.assign(function(id){return __piOwnNpmIntegrityBridge.call(__filename,id,()=>__piOwnNpmRequire.resolve(id),()=>__piOwnNpmRequire(id));},__piOwnNpmRequire);
        require.resolve=Object.assign(function(id,...args){return __piOwnNpmIntegrityBridge.resolve(__filename,id,()=>__piOwnNpmRequire.resolve(id,...args))??__piOwnNpmRequire.resolve(id,...args);},__piOwnNpmRequire.resolve);
        jitiImport=(id,...args)=>__piOwnNpmIntegrityBridge.call(__filename,id,()=>__piOwnNpmResolve(id),()=>__piOwnNpmImport(id,...args));
        jitiESMResolve=(id,...args)=>__piOwnNpmIntegrityBridge.resolve(__filename,id,()=>__piOwnNpmResolve(id,...args))??__piOwnNpmResolve(id,...args);\n`;
      const inject = (code) => code.replace(/^(\s*["']use strict["'];?)/u, `$1\n${prelude}`);
      const prepend = (code) => /^\s*["']use strict["'];?/u.test(code) ? inject(code) : prelude + code;
      return typeof result === "string" ? prepend(result) : { ...result, code: prepend(result.code) };
    },
  };
}

/** Required for the first Jiti import, including a directory main/exports entry.
 * Never call raw importer.import() on an authenticated npm runtime entry.
 */
export function importPortableNpmRuntimeWithJiti(importer, filename, options) {
  const entry = forPath(filename);
  if (!entry) throw new Error("Portable npm entry has no authenticated runtime");
  const parent = join(entry.root, "__entry__.js");
  return createRequestBridge(importer.options.virtualModules ?? {}).call(parent, resolve(filename), () => importer.esmResolve(filename), () => importer.import(filename, options));
}

