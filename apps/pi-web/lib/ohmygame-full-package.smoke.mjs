// Isolated offline acceptance for an explicitly pinned newly built archive.
// node apps/pi-web/lib/ohmygame-full-package.smoke.mjs --archive=<path> --expected-package-hash=sha256:<hash>
import assert from "node:assert/strict";
import { createReadStream, closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { freemem, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import dns from "node:dns";
import * as workerThreads from "node:worker_threads";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { createJiti } from "jiti";

const script = fileURLToPath(import.meta.url);
const repository = resolve(dirname(script), "..", "..", "..");
const oldExperimentalHash = "sha256:0be022049eee66c3291153e1261b99dcee8c140ed50c276a45174e19c51784ca";
const smokeHostPlugins = { "pi-caw": false, "pi-subagents": false, "pi-context-usage": false,
  "pi-memory": false, "pi-observational-memory": false };
const option = (name) => process.argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3);
const log = (record) => console.log(`OHMYGAME_FULL_SMOKE:${JSON.stringify(record)}`);

// This function is serialized into a private --import preload. Keep every
// dependency explicit so the same policy runs before package code in Workers.
function installNetworkPolicy(config, modules, preloadUrl) {
  const { http, https, net, tls, dns, workers, ChildProcess, syncBuiltinESMExports, resolve, realpathSync, relative, isAbsolute, sep, readFileSync, createHash } = modules;
  const counts = new Int32Array(config.counts);
  const ports = new Int32Array(config.ports);
  const activeWorkers = new Set();
  const redactBootstrap = (value) => value.replace(/data:text\/javascript;base64,[A-Za-z0-9+/=]+/gu, "data:[verified-worker-bootstrap]");
  const stderrWrite = process.stderr.write;
  process.stderr.write = function (chunk, ...args) {
    return stderrWrite.call(this, typeof chunk === "string" ? redactBootstrap(chunk) : chunk, ...args);
  };
  const deny = (kind, executable) => {
    Atomics.add(counts, kind === "process" ? 4 : kind === "addon" ? 7 : 0, 1);
    const error = new Error(`Offline smoke blocked ${kind}`);
    if (executable) process.stderr.write(`OHMYGAME_SMOKE_DENIED:${JSON.stringify({ kind, executable: String(executable), stack: redactBootstrap(error.stack).slice(0, 4000) })}\n`);
    throw error;
  };
  function endpoint(host, port) {
    if (host !== "127.0.0.1" || !Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535
      || Atomics.load(ports, Number(port)) < 1) deny("network endpoint");
  }
  function urlEndpoint(input) {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.protocol !== "http:" || url.username || url.password) deny("network URL");
    endpoint(url.hostname, Number(url.port || 80));
  }
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const options = typeof first === "object" && first !== null ? first : { port: first, host: args[1] };
    if (options.path) deny("socket path");
    endpoint(options.host ?? options.hostname, options.port);
    Atomics.add(counts, 1, 1);
    return connect.apply(this, args);
  };
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (...args) {
    const first = args[0];
    const options = typeof first === "object" && first !== null ? first : { port: first, host: args[1] };
    if (options.path || options.host !== "127.0.0.1") deny("server binding");
    let registered;
    this.once("listening", () => {
      const address = this.address();
      if (!address || typeof address === "string" || address.address !== "127.0.0.1") { this.close(); deny("server address"); }
      registered = address.port;
      Atomics.add(ports, registered, 1);
      Atomics.add(counts, 2, 1);
    });
    this.once("close", () => { if (registered) Atomics.sub(ports, registered, 1); });
    return listen.apply(this, args);
  };
  const nativeFetch = globalThis.fetch;
  globalThis.fetch = (input, options = {}) => {
    urlEndpoint(input);
    if (options.redirect && options.redirect !== "error") deny("redirect policy");
    return nativeFetch(input, { ...options, redirect: "error" });
  };
  for (const name of ["request", "get"]) {
    const original = http[name];
    http[name] = function (input, ...rest) {
      if (typeof input === "string" || input instanceof URL) urlEndpoint(input);
      else {
        if (input?.protocol && input.protocol !== "http:") deny("HTTP protocol");
        endpoint(input?.hostname ?? input?.host, Number(input?.port ?? 80));
      }
      return original.call(this, input, ...rest);
    };
    https[name] = () => deny("TLS request");
  }
  tls.connect = () => deny("TLS socket");
  process.getBuiltinModule("node:dgram").createSocket = () => deny("UDP socket");
  process.getBuiltinModule("node:http2").connect = () => deny("HTTP2 session");
  process.getBuiltinModule("node:inspector").open = () => deny("inspector listener");
  const childProcesses = process.getBuiltinModule("node:child_process");
  for (const name of ["spawnSync", "execSync", "execFileSync"]) childProcesses[name] = (executable) => deny("process", executable);
  for (const name of ["lookup", "resolve", "resolve4", "resolve6", "resolveAny", "reverse"]) {
    if (typeof dns[name] === "function") {
      const original = dns[name];
      dns[name] = (host, ...args) => { if (host !== "127.0.0.1") deny("DNS"); return original(host, ...args); };
    }
    if (typeof dns.promises[name] === "function") {
      const original = dns.promises[name];
      dns.promises[name] = (host, ...args) => { if (host !== "127.0.0.1") deny("DNS"); return original(host, ...args); };
    }
  }
  for (const resolver of [dns.Resolver?.prototype, dns.promises.Resolver?.prototype]) {
    if (!resolver) continue;
    for (const name of Object.getOwnPropertyNames(resolver)) {
      if (name.startsWith("resolve") || name === "reverse") resolver[name] = () => deny("DNS resolver");
    }
  }
  const spawn = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function (options) {
    const expectedGit = ["rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir", "--show-toplevel", "--abbrev-ref", "HEAD"];
    const git = config.git;
    if (workers.isMainThread && git && (options.file === "git" || resolve(options.file ?? "").toLowerCase() === git.executable.toLowerCase())
      && options.args?.length === 10 && options.args[1] === "-C" && expectedGit.every((value, index) => options.args[index + 3] === value)) {
      const cwd = realpathSync(options.args[2]);
      const local = relative(realpathSync(config.root), cwd);
      if (isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`)) deny("process", options.file);
      if (createHash("sha256").update(readFileSync(git.executable)).digest("hex") !== git.sha256) deny("process", "git executable changed");
      // No inherited Git configuration, helper, alternate repository or protocol.
      // rev-parse is the sole allowed command; Worker subprocesses stay denied.
      options.file = git.executable;
      options.args[0] = git.executable;
      options.args[2] = cwd;
      options.cwd = cwd;
      options.envPairs = (options.envPairs ?? []).filter((value) => !/^(?:GIT_|HOME=|XDG_CONFIG_HOME=|NODE_OPTIONS=)/iu.test(value));
      options.envPairs.push(`HOME=${config.root}`, `XDG_CONFIG_HOME=${config.root}`, "GIT_CONFIG_NOSYSTEM=1",
        `GIT_CONFIG_SYSTEM=${git.emptyConfig}`, `GIT_CONFIG_GLOBAL=${git.emptyConfig}`, "GIT_TERMINAL_PROMPT=0", "GIT_OPTIONAL_LOCKS=0",
        "GIT_ALLOW_PROTOCOL=", "GIT_CONFIG_COUNT=4", "GIT_CONFIG_KEY_0=core.hooksPath", `GIT_CONFIG_VALUE_0=${git.emptyHooks}`,
        "GIT_CONFIG_KEY_1=core.fsmonitor", "GIT_CONFIG_VALUE_1=false", "GIT_CONFIG_KEY_2=credential.helper", "GIT_CONFIG_VALUE_2=",
        "GIT_CONFIG_KEY_3=protocol.allow", "GIT_CONFIG_VALUE_3=never");
      Atomics.add(counts, 8, 1);
      return spawn.call(this, options);
    }
    const executable = resolve(options.file ?? "").toLowerCase();
    const probe = typeof options.args?.[1] === "string" && resolve(options.args[1]).toLowerCase() === config.probePath.toLowerCase();
    if (!workers.isMainThread || executable !== resolve(process.execPath).toLowerCase() || !probe) deny("process", options.file);
    Atomics.add(counts, 5, 1);
    return spawn.call(this, options);
  };
  if (!workers.isMainThread) {
    const nativeDlopen = process.dlopen;
    process.dlopen = function (module, file, ...args) {
      const normalize = (value) => process.platform === "win32" ? value.replace(/^\\\\\?\\/u, "").toLowerCase() : value;
      let physical;
      try { physical = realpathSync(normalize(file)); } catch { return deny("addon", file); }
      const approved = (config.approvedAddons ?? []).find((entry) => normalize(entry.file) === normalize(physical));
      if (!approved || createHash("sha256").update(readFileSync(physical)).digest("hex") !== approved.sha256) deny("addon", file);
      Atomics.add(counts, 9, 1);
      return nativeDlopen.call(this, module, file, ...args);
    };
  }
  const binding = process.binding;
  process.binding = function (name) {
    if (["tcp_wrap", "udp_wrap", "pipe_wrap", "cares_wrap"].includes(name)) deny("raw network binding");
    return binding.call(this, name);
  };
  const NativeWorker = workers.Worker;
  const GuardedWorker = class extends NativeWorker {
    constructor(filename, options = {}) {
      super(filename, { ...options, execArgv: ["--import", preloadUrl, ...(options.execArgv ?? []).filter((item) => item !== preloadUrl)],
        workerData: { ...options.workerData, __piOwnSmokeNetwork: config } });
      Atomics.add(counts, 3, 1);
      activeWorkers.add(this);
      this.once("exit", () => activeWorkers.delete(this));
    }
  };
  // The namespace object is immutable. Its default export owns the builtins.
  modules.workerDefaults.Worker = GuardedWorker;
  syncBuiltinESMExports();
  if (!workers.isMainThread) Atomics.add(counts, 6, 1);
  return {
    activeWorkers,
    stats() { return { blockedNetwork: counts[0], connections: counts[1], listeners: counts[2], workers: counts[3],
      blockedProcesses: counts[4], registrationProbes: counts[5], workerPreloads: counts[6], blockedAddons: counts[7], gitQueries: counts[8], approvedAddons: counts[9] }; },
    assertClean() { if (counts[0] || counts[4] || counts[7]) throw new Error(`Offline smoke policy violations ${JSON.stringify(this.stats())}`); },
    async terminateWorkers() { const remaining = [...activeWorkers]; await Promise.all(remaining.map((worker) => worker.terminate())); return remaining.length; },
  };
}

export function installOfflineSmokePolicy(root, { registrationProbePath, approvedAddons = [] } = {}) {
  safeTemporaryRoot(root);
  const probePath = registrationProbePath ?? ["apps/pi-web/lib/portable-registration-probe.mjs", "apps/pi-web/runtime/portable-registration-probe.mjs"]
    .map((path) => resolve(repository, path)).find((path) => existsSync(path));
  assert.ok(probePath && statSync(probePath).isFile(), "The exact Host registration probe must exist");
  if (registrationProbePath) {
    const local = relative(realpathSync(root), realpathSync(registrationProbePath));
    assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`), "Fixture probes must remain inside smoke storage");
  }
  const gitPath = process.platform === "win32" && process.env.ProgramFiles ? join(process.env.ProgramFiles, "Git", "cmd", "git.exe") : null;
  let git;
  if (gitPath && existsSync(gitPath)) {
    const executable = realpathSync(gitPath), emptyConfig = join(root, "empty-git-config"), emptyHooks = join(root, "empty-git-hooks");
    writeFileSync(emptyConfig, "", { flag: "w" }); mkdirSync(emptyHooks, { recursive: true });
    git = { executable, emptyConfig, emptyHooks, sha256: createHash("sha256").update(readFileSync(executable)).digest("hex") };
  }
  const allowed = approvedAddons.map(({ file, sha256 }) => {
    const physical = realpathSync(file);
    const local = relative(realpathSync(root), physical);
    assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`), "Approved smoke addons must remain inside smoke storage");
    assert.match(sha256, /^[a-f0-9]{64}$/u, "Approved smoke addons require an exact digest");
    return { file: physical, sha256 };
  });
  const config = { root, probePath: resolve(probePath), git, approvedAddons: allowed,
    counts: new SharedArrayBuffer(10 * 4), ports: new SharedArrayBuffer(65536 * 4) };
  const preload = join(root, "offline-network-preload.mjs");
  const imports = `import http from 'node:http';import https from 'node:https';import net from 'node:net';import tls from 'node:tls';import dns from 'node:dns';import * as workers from 'node:worker_threads';import workerDefaults from 'node:worker_threads';import {ChildProcess} from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';import {resolve,relative,isAbsolute,sep} from 'node:path';import {realpathSync,readFileSync} from 'node:fs';import {createHash} from 'node:crypto';`;
  writeFileSync(preload, `${imports}\nconst config=workers.workerData?.__piOwnSmokeNetwork ?? {root:${JSON.stringify(root)},probePath:${JSON.stringify(config.probePath)},git:${JSON.stringify(git)},approvedAddons:${JSON.stringify(allowed)},counts:new SharedArrayBuffer(40),ports:new SharedArrayBuffer(262144)};\nconst audit=(${installNetworkPolicy.toString()})(config,{http,https,net,tls,dns,workers,workerDefaults,ChildProcess,syncBuiltinESMExports,resolve,relative,isAbsolute,sep,realpathSync,readFileSync,createHash},import.meta.url);\nprocess.once('beforeExit',()=>{audit.assertClean();});\n`);
  const preloadUrl = pathToFileURL(preload).href;
  const workerDefaults = process.getBuiltinModule("node:worker_threads");
  const audit = installNetworkPolicy(config, { http, https, net, tls, dns, workers: workerThreads, workerDefaults, ChildProcess, syncBuiltinESMExports, resolve, relative, isAbsolute, sep, realpathSync, readFileSync, createHash }, preloadUrl);
  process.env.NODE_OPTIONS = `--import=${preloadUrl}`;
  return audit;
}

function safeDiagnosticText(value) {
  if (value === undefined || value === null) return null;
  return String(value).replace(/data:text\/javascript;base64,[A-Za-z0-9+/=]+/gu, "data:[verified-worker-bootstrap]").slice(-8192)
    .replace(/(https?:\/\/)[^/@\s]+:[^/@\s]+@/giu, "$1[redacted]@")
    .replace(/((?:api[_-]?key|token|secret)["']?\s*[:=]\s*["']?)[^\s,"']+/giu, "$1[redacted]")
    .replace(/(Bearer\s+)[^\s,"']+/giu, "$1[redacted]");
}

function errorDiagnostics(error) {
  return {
    error: safeDiagnosticText(error instanceof Error ? error.stack : error),
    code: error?.code ?? null,
    signal: error?.signal ?? null,
    killed: error?.killed ?? null,
    stdout: safeDiagnosticText(error?.stdout),
    stderr: safeDiagnosticText(error?.stderr),
    conflicts: error?.conflicts ? safeDiagnosticText(JSON.stringify(error.conflicts)) : null,
  };
}

function safeTemporaryRoot(root) {
  const local = relative(resolve(tmpdir()), resolve(root));
  assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`), "Smoke storage must remain beneath the system temporary directory");
  assert.ok(local.startsWith("ohmygame-full-package-smoke-"), "Smoke storage has an unexpected owner prefix");
  assert.ok(!lstatSync(root).isSymbolicLink(), "Smoke storage cannot be a directory link");
  const physical = relative(realpathSync(tmpdir()), realpathSync(root));
  assert.ok(physical && !isAbsolute(physical) && physical !== ".." && !physical.startsWith(`..${sep}`), "Physical smoke storage escaped the temporary root");
}

function firstManifest(path) {
  const descriptor = openSync(path, "r");
  try {
    const header = Buffer.alloc(512);
    assert.equal(readSync(descriptor, header, 0, header.length, 0), 512);
    assert.equal(header.toString("utf8", 0, 100).replace(/\0.*$/su, ""), "manifest.json");
    const size = Number.parseInt(header.toString("ascii", 124, 136).replace(/\0.*$/su, "").trim(), 8);
    assert.ok(Number.isSafeInteger(size) && size > 0 && size <= 128 * 1024 * 1024);
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const count = readSync(descriptor, bytes, offset, size - offset, 512 + offset);
      assert.ok(count > 0, "Truncated manifest");
      offset += count;
    }
    return JSON.parse(bytes.toString("utf8"));
  } finally { closeSync(descriptor); }
}

export async function verifyBasicGatewayRequests(call) {
  const health = await call("GET", "/health");
  assert.equal(health.status, 200, health.text);
  assert.deepEqual(health.body, { status: "ok" });
  const created = await call("POST", "/projects", { name: "Offline package smoke", type: "interactive-story" });
  assert.equal(created.status, 201, created.text);
  const project = created.body;
  assert.ok(typeof project.id === "string" && typeof project.workspacePath === "string");
  const conversation = await call("POST", `/projects/${encodeURIComponent(project.id)}/conversations`, {});
  assert.equal(conversation.status, 201, conversation.text);
  assert.ok(typeof conversation.body.id === "string");
  const endpoint = `/projects/${encodeURIComponent(project.id)}/conversations/${encodeURIComponent(conversation.body.id)}`;
  const detail = await call("GET", endpoint);
  assert.equal(detail.status, 200, detail.text);
  return { project, conversation: conversation.body, endpoint, detail: detail.body };
}

async function registerOfflineFauxProvider(jiti, root) {
  const { ModelRuntime } = await jiti.import("@earendil-works/pi-coding-agent");
  const { fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } = await jiti.import("@earendil-works/pi-ai");
  const faux = fauxProvider({ models: [{ id: "offline-ohmygame-full-smoke" }] });
  const model = faux.getModel("offline-ohmygame-full-smoke");
  const original = ModelRuntime.create;
  ModelRuntime.create = async function (...args) {
    const runtime = await original.apply(this, args);
    runtime.registerNativeProvider(faux.provider);
    return runtime;
  };
  writeFileSync(join(root, "agent", "settings.json"), JSON.stringify({ defaultProvider: model.provider, defaultModel: model.id,
    defaultThinkingLevel: "off", enabledModels: [`${model.provider}/${model.id}`] }));
  return { model, faux, restore() { ModelRuntime.create = original; },
    preparePlanning(resume) {
      faux.setResponses([async () => {
        await resume;
        return fauxAssistantMessage([fauxText("Offline planning completed.")]);
      }]);
    },
    prepareTurn() { faux.setResponses([
      fauxAssistantMessage([fauxToolCall("update_plan", { plan: [{ step: "Add an offline smoke ending", status: "in_progress" }] })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("playable_add_node", { preset: "ending", id: "offline-smoke-ending", title: "Offline smoke ending" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("Offline smoke completed.")]),
    ]); } };
}

async function readGatewayEvent(send, endpoint, cursor, matches) {
  const abort = new AbortController();
  const deadline = setTimeout(() => abort.abort(new Error("Timed out waiting for the OhMyGame event stream")), 20_000);
  let reader;
  try {
    const response = await send("GET", `${endpoint}?cursor=${cursor}`, undefined, {
      headers: { accept: "text/event-stream" }, signal: abort.signal,
    });
    assert.equal(response.status, 200, response.ok ? undefined : await response.text());
    assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/u);
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    for (;;) {
      const { done, value } = await reader.read();
      assert.ok(!done, "The event stream ended before the expected turn event");
      buffered += decoder.decode(value, { stream: true });
      for (let end = buffered.indexOf("\n\n"); end >= 0; end = buffered.indexOf("\n\n")) {
        const data = buffered.slice(0, end).split("\n").find((line) => line.startsWith("data: "));
        buffered = buffered.slice(end + 2);
        if (!data) continue;
        const event = JSON.parse(data.slice(6));
        assert.ok(event.id > cursor, "A reconnected stream replayed an acknowledged event");
        if (matches(event)) return event;
      }
    }
  } finally {
    clearTimeout(deadline);
    abort.abort();
    await reader?.cancel().catch(() => {});
  }
}

async function verifyRealGateway(jiti, root, owner, snapshot, provider) {
  const { findPortableModeIntegrityFile, readPortableModePackageManifest } = await jiti.import("./portable-mode-pack-registry.ts");
  const { loadPortableModeRuntime } = await jiti.import("./portable-mode-runtime-loader.ts");
  const { withPortableStartupRoute } = await jiti.import("./startup-route-admission.ts");
  const rpc = await jiti.import("./rpc-manager.ts");
  const { resolveSessionPath } = await jiti.import("./session-reader.ts");
  const archive = readPortableModePackageManifest(snapshot.packageContentHash);
  assert.ok(findPortableModeIntegrityFile(archive, "module-runtime/runtime/worker-integrity-preload.mjs"), "The archive must contain the newly built verified Worker bootstrap");
  const runtime = await loadPortableModeRuntime(archive);
  const identity = { modePackId: snapshot.profileId, moduleId: archive.moduleId, packageContentHash: archive.packageContentHash };
  const send = (method, path, body, options = {}) => {
    const url = new URL(`http://smoke.invalid/api/mode-packs/runtime/${owner.sessionId}/ohmygame/gateway`);
    url.searchParams.set("__piOwnGatewayPath", path);
    const request = new Request(url, {
      method, ...options, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    return withPortableStartupRoute("ohmygame", () => runtime.routes.gateway[method](request), identity, owner.sessionId);
  };
  const call = async (method, path, body) => {
    const response = await send(method, path, body);
    const text = await response.text();
    const parsed = text ? JSON.parse(text) : null;
    log({ stage: "gateway", phase: "request", method, path, status: response.status });
    return { status: response.status, text, body: parsed };
  };
  const basic = await verifyBasicGatewayRequests(call);
  const modelsRes = await call("GET", "/models");
  assert.equal(modelsRes.status, 200, modelsRes.text);
  const legacyProjectsRes = await call("GET", "/__pi-own/legacy-projects");
  assert.equal(legacyProjectsRes.status, 200, legacyProjectsRes.text);
  assert.deepEqual(basic.detail.settings?.model, { provider: provider.model.provider, id: provider.model.id }, "The conversation must select the offline faux model before its first turn");
  const workspace = realpathSync(basic.project.workspacePath);
  const local = relative(realpathSync(root), workspace);
  assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`), "The actual project must remain in the isolated smoke storage");
  const dataDirectory = join(root, "agent", "ohmygame", "runtime-data");
  const legacyPath = join(dataDirectory, "scheduled-messages.json");
  const legacy = existsSync(legacyPath) ? JSON.parse(readFileSync(legacyPath, "utf8")) : { messages: [] };
  const legacyId = `offline-smoke-${randomUUID()}`;
  const legacyPrompt = "Retain this expired offline scheduled message.";
  legacy.messages.push({ id: legacyId, projectId: basic.project.id, conversationId: basic.conversation.id, prompt: legacyPrompt, at: 1 });
  const legacyBytes = Buffer.from(JSON.stringify(legacy));
  writeFileSync(legacyPath, legacyBytes);
  const legacyRoute = "/__pi-own/legacy-scheduled-messages";
  const pendingLegacy = await call("GET", `${legacyRoute}?projectId=${encodeURIComponent(basic.project.id)}&limit=100`);
  assert.equal(pendingLegacy.status, 200, pendingLegacy.text);
  const oldTask = pendingLegacy.body.records.find((record) => record.legacyId === legacyId);
  assert.ok(oldTask?.jobId, "The actual Host must expose the owner's matching legacy task");
  assert.equal(Object.hasOwn(oldTask, "prompt"), false, "Legacy task prompts are hidden by default");
  const importedLegacy = await call("POST", legacyRoute, { jobIds: [oldTask.jobId] });
  assert.equal(importedLegacy.status, 200, importedLegacy.text);
  const migrated = importedLegacy.body.records.find((record) => record.jobId === oldTask.jobId);
  assert.equal(migrated?.state, "migrated");
  assert.equal(migrated.jobState, "missed", "An expired legacy task must not dispatch");
  assert.deepEqual(readFileSync(legacyPath), legacyBytes, "Migration must preserve the original legacy source");
  const { DatabaseSync } = await import("node:sqlite");
  const journal = new DatabaseSync(join(dataDirectory, "background-jobs.sqlite"), { readOnly: true });
  try {
    const stored = JSON.parse(journal.prepare("SELECT job FROM jobs WHERE id=?").get(oldTask.jobId).job);
    assert.equal(stored.state, "missed");
    assert.equal(stored.ownerSessionId, owner.sessionId);
    assert.equal(stored.projectId, basic.project.id);
    assert.equal(stored.conversationId, basic.conversation.id);
    assert.equal(stored.piSessionId, basic.conversation.id);
    assert.equal(stored.packageContentHash, snapshot.packageContentHash);
    assert.match(stored.authorizationRevision, /^sha256:[a-f0-9]{64}$/u);
    assert.equal(stored.prompt, legacyPrompt);
    assert.equal(stored.at, 1);
  } finally { journal.close(); }
  provider.prepareTurn();
  const accepted = await call("POST", `${basic.endpoint}/turns`, { prompt: "Add an ending using the selected game tools. This is a completely offline verification." });
  assert.equal(accepted.status, 202, accepted.text);
  const deadline = performance.now() + 120_000;
  let conversation;
  while (performance.now() < deadline) {
    conversation = rpc.getRpcSession(basic.conversation.id);
    if (provider.faux.state.callCount >= 3 && conversation && !conversation.isRunning()
      && conversation.inner.sessionManager.getBranch().some((entry) => entry.type === "custom" && entry.customType === "ohmygame-turn-end")) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(conversation && !conversation.isRunning(), "The actual game round did not finish before its deadline");
  assert.equal(provider.faux.state.callCount, 3, "Only the scripted faux model responses may be consumed");
  const entries = conversation.inner.sessionManager.getBranch();
  for (const name of ["update_plan", "playable_add_node"]) {
    assert.ok(conversation.inner.getActiveToolNames().includes(name), `The selected tool ${name} is unavailable`);
    assert.ok(entries.some((entry) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === name && !entry.message.isError), `The actual ${name} call did not succeed`);
  }
  const graph = JSON.parse(readFileSync(join(workspace, "graph.json"), "utf8"));
  assert.ok(graph.nodes.some((node) => node.id === "offline-smoke-ending"));
  const checkpoints = entries.filter((entry) => entry.type === "custom" && entry.customType === "ohmygame-checkpoint" && /^[a-f0-9]{40}$/u.test(entry.data?.commit));
  assert.ok(checkpoints.length > 0, "The actual game round did not persist a real checkpoint commit");
  assert.ok(entries.some((entry) => entry.type === "custom" && entry.customType === "ohmygame-turn-end"
    && checkpoints.some((checkpoint) => checkpoint.id === entry.data?.checkpoint)
    && /^[0-9a-f]{40}$/u.test(entry.data?.commit)), "The turn end must refer to the persisted Pi checkpoint entry ID");
  const transcript = await resolveSessionPath(basic.conversation.id);
  assert.ok(transcript && readFileSync(transcript, "utf8").includes("Offline smoke completed."));
  const pruneMarker = join(dataDirectory, "projects", basic.project.id, "checkpoints", "ohmygame-pruned.json");
  const pruneDeadline = performance.now() + 10_000;
  while (!existsSync(pruneMarker) && performance.now() < pruneDeadline) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(existsSync(pruneMarker), "The completed turn must authorize checkpoint maintenance with its persisted receipt");
  const resumePlanning = Promise.withResolvers();
  provider.preparePlanning(resumePlanning.promise);
  const planning = await call("POST", `${basic.endpoint}/turns`, { prompt: "Plan the next scene without editing.", mode: "planning" });
  assert.equal(planning.status, 202, planning.text);
  const eventEndpoint = `/projects/${encodeURIComponent(basic.project.id)}/events`;
  const isPlanningEvent = (event, type) =>
    event.type === type && event.conversationId === basic.conversation.id && event.turnId === planning.body.turnId;
  let completedPlanning;
  try {
    const disconnectedAt = await readGatewayEvent(send, eventEndpoint, 0, (event) => isPlanningEvent(event, "agent.started"));
    assert.ok(conversation.isRunning(), "Disconnecting the stream must leave the accepted turn running");
    const detail = await call("GET", basic.endpoint);
    assert.equal(detail.status, 200, detail.text);
    assert.equal(detail.body.conversation.id, basic.conversation.id);
    const restored = readGatewayEvent(send, eventEndpoint, disconnectedAt.id, (event) => isPlanningEvent(event, "agent.completed"));
    resumePlanning.resolve();
    completedPlanning = await restored;
  } finally { resumePlanning.resolve(); }
  const planningDeadline = performance.now() + 30_000;
  while ((provider.faux.state.callCount < 4 || conversation.isRunning()) && performance.now() < planningDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(provider.faux.state.callCount, 4);
  assert.ok(!conversation.isRunning());
  assert.ok(readFileSync(transcript, "utf8").includes("Offline planning completed."));
  const planningTools = conversation.inner.getActiveToolNames();
  for (const tool of ["grep", "find", "ls"]) assert.ok(planningTools.includes(tool), `Planning tool ${tool} must be active`);
  for (const tool of ["bash", "write", "edit"]) assert.ok(!planningTools.includes(tool), `Planning may not activate ${tool}`);
  const reread = await call("GET", basic.endpoint);
  assert.equal(reread.status, 200, reread.text);
  assert.equal(reread.body.conversation.id, basic.conversation.id);
  const messages = reread.body.turns.flatMap((turn) => turn.items);
  for (const text of ["Offline smoke completed.", "Offline planning completed."]) {
    assert.equal(messages.filter((item) => item.type === "agentMessage" && item.text === text).length, 1,
      "Each completed response must appear exactly once in the reopened history");
  }
  const deleted = await call("DELETE", `/projects/${encodeURIComponent(basic.project.id)}?keep=1`);
  assert.equal(deleted.status, 200, deleted.text);
  const retainedWorkspace = realpathSync(deleted.body?.movedTo ?? workspace);
  const retainedLocal = relative(realpathSync(root), retainedWorkspace);
  assert.ok(retainedLocal && !isAbsolute(retainedLocal) && retainedLocal !== ".." && !retainedLocal.startsWith(`..${sep}`));
  const retainedGraph = JSON.parse(readFileSync(join(retainedWorkspace, "graph.json"), "utf8"));
  assert.ok(retainedGraph.nodes.some((node) => node.id === "offline-smoke-ending"));
  assert.equal(existsSync(transcript), false, "Project deletion must remove the authoritative Host conversation transcript");
  assert.equal(rpc.getRpcSession(basic.conversation.id)?.isAlive() ?? false, false);
  const listed = await call("GET", "/projects");
  assert.equal(listed.status, 200, listed.text);
  assert.ok(!listed.body.some((project) => project.id === basic.project.id));
  return { projectId: basic.project.id, conversationId: basic.conversation.id, turnId: accepted.body.turnId,
    providerCalls: provider.faux.state.callCount, resumedTurnId: completedPlanning.turnId,
    tools: ["update_plan", "playable_add_node"], checkpointCommits: checkpoints.map((entry) => entry.data.commit),
    legacyMigration: { state: migrated.state, jobState: migrated.jobState, originalRetained: true },
    projectDeletion: { keptWorkspace: retainedWorkspace, transcriptDeleted: true } };
}

async function childStage(stage, root, archivePath) {
  safeTemporaryRoot(root);
  const agent = join(root, "agent"), cwd = join(root, "project"), manifestPath = join(root, "manifest.json"), payload = join(root, "payload");
  for (const name of Object.keys(process.env)) if (/(?:API_KEY|TOKEN|SECRET)$/iu.test(name)) delete process.env[name];
  Object.assign(process.env, { PI_SKILLS_DIR: join(root, "skills"), PI_CODING_AGENT_DIR: agent,
    PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"), PI_MODE_PACK_STORE_PATH: join(root, "mode-packs.json"),
    PI_LEARNING_HARNESS_DIR: join(root, "harness"), PI_ENABLED_MODE_MODULES: "module:custom.ohmygame",
    ANTHROPIC_API_KEY: "offline-full-package-smoke", PI_OFFLINE: "1" });
  writeFileSync(join(agent, "host-plugins.json"), JSON.stringify(smokeHostPlugins));
  const approvedAddons = [];
  if (stage === "gateway") {
    // The daemon loads sharp and may load msgpackr's optional N-API helper.
    // Permit only those exact authenticated package files, checking at dlopen.
    // This is an offline test exception, not an OS-level network sandbox.
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    assert.equal(manifest.packageContentHash, option("expected-hash"));
    const platform = `${process.platform}-${process.arch}`;
    const sharpPrefix = `module-runtime/upstream/node_modules/@img/sharp-${platform}/lib/`;
    const sharp = manifest.files.filter((file) => file.path.startsWith(sharpPrefix) && /^sharp-[a-z0-9.-]+\.node$/u.test(file.path.slice(sharpPrefix.length)));
    assert.equal(sharp.length, 1, `Expected one pinned sharp native addon for ${platform}`);
    const msgpackPath = `module-runtime/upstream/node_modules/@msgpackr-extract/msgpackr-extract-${platform}/node.napi.node`;
    const optional = manifest.files.filter((file) => file.path === msgpackPath);
    assert.ok(optional.length <= 1, "Duplicate msgpackr native addon in package");
    for (const addon of [...sharp, ...optional]) {
      assert.match(addon.contentHash, /^sha256:[a-f0-9]{64}$/u);
      approvedAddons.push({ file: join(agent, "mode-packs", "packages", manifest.packageContentHash.slice(7), ...addon.path.split("/")),
        sha256: addon.contentHash.slice(7) });
    }
  }
  const network = installOfflineSmokePolicy(root, { approvedAddons });
  let stageFailure;
  let provider;
  try {
  const nativeSpawn = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function (...args) {
    const result = nativeSpawn.apply(this, args);
    if (this.spawnargs?.some((argument) => argument.endsWith("portable-registration-probe.mjs"))) {
      const probeStarted = performance.now();
      let stdout = "", stderr = "";
      this.stdout?.on("data", (chunk) => { stdout = (stdout + chunk.toString()).slice(-8192); });
      this.stderr?.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-8192); });
      this.once("close", (code, signal) => log({ stage, phase: "registration-probe-closed", pid: this.pid,
        elapsedMs: performance.now() - probeStarted, code, signal, killed: this.killed,
        stdout: safeDiagnosticText(stdout), stderr: safeDiagnosticText(stderr), importerPeakRssMiB: process.resourceUsage().maxRSS / 1024 }));
      log({ stage, phase: "registration-probe-started", pid: this.pid });
    }
    return result;
  };
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  if (stage === "gateway") provider = await registerOfflineFauxProvider(jiti, root);
  const { parseStartupConfig } = await jiti.import("./startup-config.ts");
  globalThis.__piStartupConfig = parseStartupConfig("module:custom.ohmygame");
  const started = performance.now();
  const hostSourceSha256 = Object.fromEntries([
    "apps/pi-web/lib/portable-mode-pack-service.ts", "apps/pi-web/lib/portable-mode-runtime-loader.ts", "apps/pi-web/lib/rpc-manager.ts",
    "packages/mode-pack-host/src/portable-mode-package.ts", "packages/harness-core/src/canonical.ts",
  ].map((path) => [path, createHash("sha256").update(readFileSync(join(repository, path))).digest("hex")]));
  log({ stage, phase: "started", root, rssMiB: process.memoryUsage().rss / 1048576, hostSourceSha256 });
  let result;
  if (stage === "extract") {
    const { readPortableModeBundle } = await jiti.import("./portable-mode-bundle.ts");
    const archive = await readPortableModeBundle(createReadStream(archivePath), payload);
    writeFileSync(manifestPath, JSON.stringify(archive));
    writeFileSync(join(root, "archive-identity.json"), JSON.stringify({ packageContentHash: archive.packageContentHash, archivePath, files: archive.files.length }));
    result = { packageContentHash: archive.packageContentHash, files: archive.files.length, payloadBytes: archive.files.reduce((total, file) => total + file.bytes, 0) };
  } else if (stage === "import") {
    const { importPortableModePackageFiles } = await jiti.import("./portable-mode-pack-service.ts");
    const archive = JSON.parse(readFileSync(manifestPath, "utf8"));
    const definition = await importPortableModePackageFiles(archive, payload, cwd);
    if (option("expected-hash")) assert.equal(definition.packageContentHash, option("expected-hash"));
    result = { modePackId: definition.modePackId, packageContentHash: definition.packageContentHash };
  } else if (stage === "runtime") {
    const { ModePackStore } = await jiti.import("./mode-pack-store.ts");
    const { readPortableModePackageManifest } = await jiti.import("./portable-mode-pack-registry.ts");
    const { loadPortableModeRuntime } = await jiti.import("./portable-mode-runtime-loader.ts");
    const definition = new ModePackStore().getCustom("custom.ohmygame");
    assert.ok(definition?.packageContentHash);
    const archive = readPortableModePackageManifest(definition.packageContentHash);
    assert.ok(archive);
    const runtime = await loadPortableModeRuntime(archive);
    result = { packageContentHash: archive.packageContentHash, routes: Object.keys(runtime.routes), extensions: Object.keys(runtime.extensions) };
  } else if (stage === "host" || stage === "gateway") {
    const { ModePackStore } = await jiti.import("./mode-pack-store.ts");
    const rpc = await jiti.import("./rpc-manager.ts");
    const { resolveSessionPath } = await jiti.import("./session-reader.ts");
    const resolved = await new ModePackStore().resolve("custom.ohmygame", cwd);
    const snapshot = provider ? (await rpc.resolveSavedModeSettings(resolved.snapshot,
      { provider: provider.model.provider, model: provider.model.id, thinkingLevel: "off" }, cwd)).snapshot : resolved.snapshot;
    const sessionId = rpc.createPersistedGenericSession(cwd, "Offline full-package smoke", snapshot);
    const sessionFile = await resolveSessionPath(sessionId);
    assert.ok(sessionFile);
    const started = await rpc.startRpcSession(sessionId, sessionFile, undefined);
    try {
      await started.session.waitUntilReady();
      assert.equal(rpc.getLiveModePackSnapshot(sessionId)?.packageContentHash, snapshot.packageContentHash);
      result = { sessionId, packageContentHash: snapshot.packageContentHash, activeTools: started.session.inner.getActiveToolNames(),
        registeredTools: started.session.inner.getAllTools().map((tool) => tool.name), sessionFile };
      if (stage === "gateway") result.gateway = await verifyRealGateway(jiti, root, started.session, snapshot, provider);
    } finally {
      await started.session.shutdown();
      const deadline = performance.now() + 30_000;
      while (network.activeWorkers.size && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      globalThis.__piLearningHarness?.close(); globalThis.__piLearningHarness = undefined;
    }
  } else throw new Error(`Unknown smoke stage ${stage}`);
  network.assertClean();
  log({ stage, phase: "completed", elapsedMs: performance.now() - started,
    peakRssMiB: process.resourceUsage().maxRSS / 1024, finalHeapMiB: process.memoryUsage().heapUsed / 1048576, network: network.stats(), result });
  } catch (error) {
    stageFailure = error;
    log({ stage, phase: "failure-network-audit", network: network.stats() });
    throw error;
  }
  finally {
    const terminated = await network.terminateWorkers();
    provider?.restore();
    if (terminated) {
      log({ stage, phase: "forced-worker-cleanup", terminated });
      if (!stageFailure) throw new Error("Smoke completed with live Workers after normal shutdown");
    }
  }
}

export async function runFullPackageSmoke() {
if (process.argv.includes("--diagnostics-self-test")) {
  const failure = Object.assign(new Error("probe failed"), { code: "ETIMEDOUT", signal: "SIGTERM", killed: true,
    stdout: "token=hidden https://user:password@example.test/probe", stderr: "Authorization: Bearer hidden" });
  const diagnostics = errorDiagnostics(failure);
  assert.equal(diagnostics.signal, "SIGTERM");
  assert.equal(diagnostics.killed, true);
  assert.equal(diagnostics.code, "ETIMEDOUT");
  assert.equal(diagnostics.stdout, "token=[redacted] https://[redacted]@example.test/probe");
  assert.equal(diagnostics.stderr, "Authorization: Bearer [redacted]");
  assert.equal(errorDiagnostics(new Error("wrapped")).signal, null);
  assert.equal(safeDiagnosticText("x".repeat(9000)).length, 8192);
  log({ phase: "diagnostics-self-test-passed" });
} else if (option("child")) {
  const childStarted = performance.now();
  try { await childStage(option("child"), option("root"), option("archive")); }
  catch (error) {
    log({ stage: option("child"), phase: "failed", elapsedMs: performance.now() - childStarted, peakRssMiB: process.resourceUsage().maxRSS / 1024,
      ...errorDiagnostics(error) });
    process.exitCode = 1;
  }
} else {
  const archivePath = resolve(option("archive") ?? join(repository, "apps", "pi-web", "runtime", "mode-packs", "ohmygame.mode-pack.tar"));
  const manifest = firstManifest(archivePath);
  assert.match(option("expected-package-hash") ?? "", /^sha256:[a-f0-9]{64}$/u, "Supply the exact newly built archive hash with --expected-package-hash");
  assert.equal(manifest.packageContentHash, option("expected-package-hash"));
  assert.notEqual(manifest.packageContentHash, oldExperimentalHash, "The historical experimental archive cannot qualify the new daemon integration");
  const payloadBytes = manifest.files.reduce((total, file) => total + file.bytes, 0);
  const disk = statfsSync(tmpdir());
  const availableBytes = disk.bavail * disk.bsize;
  const requiredBytes = payloadBytes * 3 + 2 * 1024 ** 3;
  assert.ok(availableBytes > requiredBytes, `Full smoke needs ${requiredBytes} free temporary bytes, available ${availableBytes}`);
  assert.ok(freemem() > 4 * 1024 ** 3, "Full smoke needs at least 4 GiB currently available physical memory");
  const resumeRoot = option("resume-root");
  const root = resumeRoot ? resolve(resumeRoot) : mkdtempSync(join(tmpdir(), "ohmygame-full-package-smoke-"));
  safeTemporaryRoot(root);
  if (resumeRoot) {
    assert.ok(existsSync(join(root, "manifest.json")) && existsSync(join(root, "payload")), "Resuming requires the retained validated extraction");
    assert.equal(JSON.parse(readFileSync(join(root, "archive-identity.json"), "utf8")).packageContentHash, manifest.packageContentHash, "Retained extraction belongs to another archive");
  }
  else {
    mkdirSync(join(root, "project")); mkdirSync(join(root, "agent"));
    cpSync(join(repository, "skills"), join(root, "skills"), { recursive: true });
    writeFileSync(join(root, "agent", "host-plugins.json"), JSON.stringify(smokeHostPlugins));
  }
  const environment = { ...process.env, PI_SKILLS_DIR: join(root, "skills"), PI_CODING_AGENT_DIR: join(root, "agent"),
    PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"), PI_MODE_PACK_STORE_PATH: join(root, "mode-packs.json"),
    PI_LEARNING_HARNESS_DIR: join(root, "harness"), PI_ENABLED_MODE_MODULES: "module:custom.ohmygame",
    ANTHROPIC_API_KEY: "offline-full-package-smoke", PI_OFFLINE: "1" };
  delete environment.NODE_OPTIONS;
  for (const name of Object.keys(environment)) if (/(?:API_KEY|TOKEN|SECRET)$/iu.test(name) && name !== "ANTHROPIC_API_KEY") delete environment[name];
  log({ phase: "preflight", archivePath, archiveBytes: statSync(archivePath).size, root, resume: Boolean(resumeRoot),
    files: manifest.files.length, payloadBytes, availableTemporaryBytes: availableBytes, requiredTemporaryBytes: requiredBytes,
    packageContentHash: manifest.packageContentHash, hostPluginOverrides: smokeHostPlugins });
  let succeeded = false;
  try {
    const stages = ["extract", "import", "runtime", "host", "gateway"];
    const firstStage = option("from-stage") ?? (resumeRoot ? "import" : "extract");
    assert.ok(stages.includes(firstStage));
    assert.ok(firstStage === "extract" || resumeRoot, "Skipping extraction requires --resume-root with its pinned identity");
    for (const stage of stages.slice(stages.indexOf(firstStage))) {
      await new Promise((resolveStage, reject) => {
        const child = spawn(process.execPath, ["--max-old-space-size=2048", script, `--child=${stage}`, `--root=${root}`, `--archive=${archivePath}`, `--expected-hash=${manifest.packageContentHash}`],
          { cwd: join(repository, "apps/pi-web"), env: environment, stdio: "inherit", windowsHide: true });
        const deadline = setTimeout(() => { child.kill(); }, 10 * 60 * 1000);
        child.once("error", (error) => { clearTimeout(deadline); reject(error); });
        child.once("exit", (code, signal) => {
          clearTimeout(deadline);
          code === 0 ? resolveStage() : reject(new Error(`Full-package smoke stage ${stage} failed (${code ?? signal})`));
        });
      });
    }
    succeeded = true;
  } catch (error) {
    log({ phase: "failed", root, ...errorDiagnostics(error),
      retained: "The isolated failed fixture is retained for diagnosis. It contains no live user storage." });
    process.exitCode = 1;
  } finally {
    if (succeeded && !process.argv.includes("--keep-fixture")) {
      safeTemporaryRoot(root);
      const started = performance.now();
      log({ phase: "cleanup-started", root });
      rmSync(root, { recursive: true, force: true });
      log({ phase: "completed", cleanupMs: performance.now() - started,
        scope: "Verified the pinned archive import, real Host and daemon, project/conversation requests, faux game turn, selected tools and checkpoints." });
    } else if (succeeded) {
      log({ phase: "completed", root, retained: true, scope: "Real daemon and faux game round completed in isolated storage." });
    }
  }
}
}

if (process.argv[1] && resolve(process.argv[1]) === script) await runFullPackageSmoke();
