// Feasibility boundary only. Production MCP/LSP/subagent launchers do not call
// this module. Do not remove their complete verification based on this probe.
import { resolve, join, relative, isAbsolute, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { portableNpmRuntimeBindingForPath } from "./portable-npm-runtime-integrity.mjs";

function assertJsonData(value, seen = new Set()) {
  if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value)) return;
  if (!value || typeof value !== "object" || seen.has(value) || !Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error("Child virtual modules must be plain JSON data");
  seen.add(value);
  for (const item of Object.values(value)) assertJsonData(item, seen);
  seen.delete(value);
}

/** A small Host-authenticated hash descriptor crosses the process boundary;
 * the large index is read/authenticated once by the child, never JSON-cloned in
 * argv. All preload implementation imports point into the trusted Host image.
 * loader=node covers ordinary Node ESM/CJS/JSON/addons. loader=jiti uses the
 * controlled experimental Host Jiti pipeline, not a package's custom loader.
 */
export function createPortableNpmRuntimeNodeInvocation({ runtimeDirectory, packageContentHash, entry, args = [], environment = process.env, loader = "node", virtualModules = {}, cwd, denyNetwork = false, traceIntegrity = false, integrityTracePath }) {
  const root = resolve(runtimeDirectory), registry = globalThis[Symbol.for("pi-own.portable-npm-runtime-integrity.v1")];
  const binding = registry?.active.get(root);
  if (!binding || !binding.packages.has(packageContentHash)) throw new Error("Node bootstrap requires an active Host-authenticated npm runtime binding");
  const filename = resolve(root, entry), local = relative(root, filename);
  if (!local || isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`) || !portableNpmRuntimeBindingForPath(filename)?.file) throw new Error("Node bootstrap entry is outside its authenticated runtime");
  if (!["node", "jiti"].includes(loader) || !Array.isArray(args) || args.some((arg) => typeof arg !== "string")) throw new Error("Unsupported portable Node bootstrap invocation");
  // Only JSON data virtual peers are transportable in this experiment. Real
  // Host APIs require an explicit child authority/RPC contract.
  assertJsonData(virtualModules);
  const peers = JSON.parse(JSON.stringify(virtualModules));
  if (integrityTracePath !== undefined && !isAbsolute(integrityTracePath)) throw new Error("Integrity trace path must be an absolute Host-owned path");
  const packet = { root, packageContentHash, indexHash: binding.indexHash, filename, loader, virtualModules: peers, denyNetwork, traceIntegrity, integrityTracePath };
  const integrityUrl = new URL("./portable-npm-runtime-integrity.mjs", import.meta.url).href;
  const jitiGuardUrl = new URL("./portable-npm-runtime-jiti.mjs", import.meta.url).href;
  const jitiUrl = import.meta.resolve("jiti/static");
  const source = `import {readFileSync,appendFileSync} from 'node:fs';import {createHash} from 'node:crypto';
    import {resolve} from 'node:path';import {fileURLToPath} from 'node:url';import {syncBuiltinESMExports} from 'node:module';
    import childProcess from 'node:child_process';import workerThreads from 'node:worker_threads';import net from 'node:net';import tls from 'node:tls';
    import {validatePortableNpmRuntimeIndex,registerPortableNpmRuntimeIntegrity,portableNpmRuntimeBindingForPath} from ${JSON.stringify(integrityUrl)};
    const packet=${JSON.stringify(packet)};
    const jitiModule=packet.loader==='jiti'?await import(${JSON.stringify(jitiUrl)}):null;
    const jitiGuard=packet.loader==='jiti'?await import(${JSON.stringify(jitiGuardUrl)}):null;
    const text=readFileSync(packet.root+'/.portable-integrity-index.json','utf8');
    if(!text.endsWith('\\n')||'sha256:'+createHash('sha256').update(text.slice(0,-1)).digest('hex')!==packet.indexHash)throw Error('Child npm integrity index differs from Host pin');
    const index=validatePortableNpmRuntimeIndex(JSON.parse(text));
    registerPortableNpmRuntimeIntegrity({runtimeDirectory:packet.root,packageContentHash:packet.packageContentHash,indexHash:packet.indexHash,index});
    const stderrWrite=process.stderr.write;process.stderr.write=function(chunk,...args){return stderrWrite.call(this,typeof chunk==='string'?chunk.replace(/data:text\\/javascript;base64,[A-Za-z0-9+/=]+/g,'[verified-npm-bootstrap]'):chunk,...args);};
    const audit=event=>{if(!packet.traceIntegrity)return;const record={...event,pid:process.pid,ppid:process.ppid,threadId:workerThreads.threadId,indexHash:packet.indexHash};const json=JSON.stringify(record);stderrWrite.call(process.stderr,'PORTABLE_NPM_INTEGRITY:'+json+'\\n');if(packet.integrityTracePath)appendFileSync(packet.integrityTracePath,json+'\\n');};
    audit({phase:'ready',script:process.argv[1]});
    const preload=import.meta.url;
    function childArgs(args,entryRequired=true,cwd=process.cwd()){
      let entrySeen=false;
      for(let i=0;i<args.length;i++){
        const arg=args[i];if(arg==='--import'&&args[i+1]===preload){i++;continue;}
        if(arg==='--import='+preload)continue;
        if(['--enable-source-maps','--no-warnings','--experimental-transform-types','--experimental-strip-types'].includes(arg))continue;
        if(/^--(?:max-old-space-size|max-semi-space-size|stack-size)=[0-9]+$/.test(arg))continue;
        if(['--max-old-space-size','--max-semi-space-size','--stack-size'].includes(arg)&&/^[0-9]+$/.test(args[i+1])){i++;continue;}
        if(arg.startsWith('-'))throw Error('Portable npm child has an unsupported executable loader option: '+arg);
        if(!entryRequired||!portableNpmRuntimeBindingForPath(resolve(cwd,arg))?.file)throw Error('Portable npm child entry is not declared');
        entrySeen=true;break;
      }
      if(entryRequired&&!entrySeen)throw Error('Portable npm child has no declared script entry');
      return args.includes(preload)||args.includes('--import='+preload)?args:['--import',preload,...args];
    }
    function nodeCommand(file){if(file==='node'||file==='node.exe'||resolve(file).toLowerCase()===resolve(process.execPath).toLowerCase())return process.execPath;throw Error('Portable npm child executable requires explicit Host authorization: '+file);}
    const nativeSpawn=childProcess.ChildProcess.prototype.spawn;
    childProcess.ChildProcess.prototype.spawn=function(options){options.file=nodeCommand(options.file);options.args=[process.execPath,...childArgs(options.args.slice(1),true,options.cwd??process.cwd())];options.envPairs=(options.envPairs??[]).filter(item=>!/^NODE_OPTIONS=/i.test(item));audit({phase:'node-spawn'});return nativeSpawn.call(this,options);};
    const nativeSpawnSync=childProcess.spawnSync;
    childProcess.spawnSync=(file,args=[],options={})=>nativeSpawnSync(nodeCommand(file),childArgs(args,true,options.cwd??process.cwd()),{...options,shell:false,env:Object.fromEntries(Object.entries(options.env??process.env).filter(([key])=>key!=='NODE_OPTIONS'))});
    childProcess.execSync=()=>{throw Error('Portable npm shell subprocess is unsupported');};
    childProcess.execFileSync=(file,args=[],options={})=>{const result=childProcess.spawnSync(file,args,options);if(result.error)throw result.error;if(result.status!==0)throw Object.assign(Error('Portable npm child failed'),result);return result.stdout;};
    const NativeWorker=workerThreads.Worker;
    workerThreads.Worker=class extends NativeWorker{constructor(file,options={}){const path=file instanceof URL?fileURLToPath(file):resolve(file);if(options.eval||!portableNpmRuntimeBindingForPath(path)?.file)throw Error('Portable npm Worker entry is not declared');super(file,{...options,execArgv:childArgs(options.execArgv??[],false)});}};
    if(packet.denyNetwork){const deny=()=>{throw Error('Offline portable npm child denied network');};globalThis.fetch=deny;net.Socket.prototype.connect=deny;net.Server.prototype.listen=deny;tls.connect=deny;}
    syncBuiltinESMExports();
    Object.defineProperty(globalThis,'__PI_OWN_PORTABLE_NPM_BOOTSTRAP__',{value:Object.freeze({packageContentHash:packet.packageContentHash,indexHash:packet.indexHash}),configurable:false,writable:false});
    if(packet.loader==='jiti')Object.defineProperty(globalThis,'__PI_OWN_PORTABLE_NPM_RUN__',{configurable:false,writable:false,value:()=>{
      const compiler=jitiModule.createJiti(${JSON.stringify(import.meta.url)},{tryNative:false,fsCache:false});
      const importer=jitiModule.createJiti(${JSON.stringify(pathToFileURL(join(root, "entry.cjs")).href)},jitiGuard.protectPortableNpmRuntimeJitiOptions({transform:compiler.options.transform,virtualModules:packet.virtualModules}));
      return jitiGuard.importPortableNpmRuntimeWithJiti(importer,packet.filename);
    }});
  `;
  const preload = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
  const env = Object.fromEntries(Object.entries(environment).filter(([key]) => !/^(?:NODE_OPTIONS|NODE_PATH|JITI_.*|TS_NODE_.*)$/iu.test(key)));
  if (loader === "node") return Object.freeze({ command: process.execPath, args: ["--import", preload, filename, ...args], options: { cwd: cwd ?? root, env, windowsHide: true, shell: false } });
  const run = "await globalThis.__PI_OWN_PORTABLE_NPM_RUN__();";
  return Object.freeze({ command: process.execPath, args: ["--import", preload, "--input-type=module", "--eval", run, "--", ...args], options: { cwd: cwd ?? root, env, windowsHide: true, shell: false } });
}

export function createPortableNpmRuntimeNodeInvocationForPath(entry, options = {}) {
  const binding = portableNpmRuntimeBindingForPath(entry);
  if (!binding?.file) throw new Error("Portable npm Node entry is not declared");
  return createPortableNpmRuntimeNodeInvocation({ ...options, entry, runtimeDirectory: binding.runtimeDirectory, packageContentHash: binding.packageContentHashes[0] });
}
