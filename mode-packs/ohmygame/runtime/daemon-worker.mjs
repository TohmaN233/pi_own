import { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createChildSessionFactory } from "./broker-ipc.mjs";
import { parentPort, workerData } from "node:worker_threads";
import { workerChannel } from "./worker-channel.mjs";
import { createSynchronousRpcClient } from "../sync-bridge/sync-rpc.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { attachWorkerCapabilities } from "../capabilities/runtime-capabilities.mjs";
import { createWorkerLifecycle } from "./lifecycle.mjs";
import { createWorkerModelCatalog } from "../models/model-catalog.mjs";
import { attachWorkerModelExecution } from "../models/model-execution.mjs";
import { attachWorkerPlaytest } from "../desktop-bridge/playtest-ipc.mjs";
import { REQUEST_ADMISSION_HEADER, FINALIZATION_ADMISSION_HEADER, EXECUTION_ADMISSION_HEADER, MEDIA_ADMISSION_HEADER, LAZY_SCOPE_HEADER, describeGatewayAdmission } from "./request-admission.mjs";
import { startWorkerBackgroundSchedulers, stopWorkerBackgroundSchedulers } from "./background-scheduler.mjs";
import { hashRawInput } from "./background-job-contract.mjs";
import { createBundledPluginProvider } from "./bundled-plugin-index.mjs";
import { attachWorkerProjectMaintenance } from "./project-maintenance.mjs";
import { attachWorkerLazyProjectAuthority } from "./lazy-project-authority.mjs";

// This entry deliberately imports app.js, never server.js, whose startup enables
// the upstream Pi environment and discovers ambient host configuration.
let app;
let stopping;
let started = false;
if (!parentPort || !workerData?.syncPort) throw new Error("OhMyGame daemon requires its isolated Host worker transport");
const channel = workerChannel(parentPort);
const originalChildSpawn = ChildProcess.prototype.spawn;
ChildProcess.prototype.spawn = function patchedOhMyGameChildSpawn(...args) {
  const result = originalChildSpawn.apply(this, args);
  if (typeof this.pid === "number" && this.pid > 0 && channel.connected) {
    const pid = this.pid;
    channel.send({ type: "worker-child-spawned", pid }, () => {});
    this.once("exit", () => {
      if (channel.connected) channel.send({ type: "worker-child-exited", pid }, () => {});
    });
  }
  return result;
};
const synchronous = createSynchronousRpcClient(workerData.syncPort);
const requestScope = new AsyncLocalStorage();
const bindingAdmissions = new Map();
const turnAdmissions = new Map();
const requestAdmissions = new WeakMap();
const backgroundRequests = new Map();
const admissionKey = ({ projectId, conversationId }) => JSON.stringify([projectId, conversationId]);
function scopeForBinding(binding) {
  if (!binding) return undefined;
  const retained = binding.projectId && binding.conversationId ? bindingAdmissions.get(admissionKey(binding)) : undefined;
  return {
    finished: true,
    binding,
    ...(retained?.sessionId ? { sessionId: retained.sessionId } : {}),
    ...(retained?.ownerKey ? { ownerKey: retained.ownerKey } : {}),
    visibleProjects: new Set(binding.projectId && !retained?.draining ? [binding.projectId] : []),
  };
}
const capabilities = attachWorkerCapabilities(channel, {
  runInScope: (binding, work) => binding ? requestScope.run(scopeForBinding(binding), work) : work(),
});
const lifecycle = createWorkerLifecycle();
const maintenance = attachWorkerProjectMaintenance(channel, { admissionForRun(binding) {
  const stored = turnAdmissions.get(binding.turnId);
  if (!stored || stored.projectId !== binding.projectId || stored.conversationId !== binding.conversationId) throw new Error("Checkpoint maintenance has no exact previously admitted turn");
  return stored.admission;
} });
Object.defineProperty(globalThis, "__PI_OWN_OHMYGAME_MAINTENANCE__", { value: maintenance, writable: false, configurable: false });
function credential(binding = {}, operation) {
  const scope = requestScope.getStore();
  const effective = binding?.projectId && binding?.conversationId ? binding : scope?.binding ?? binding;
  const retained = effective?.projectId && effective?.conversationId ? bindingAdmissions.get(admissionKey(effective)) : undefined;
  if (retained?.draining) return retained.finalization;
  if ((operation === "snapshot" || operation === "modelExecution") && (scope?.execution || scope?.finished)) {
    if (scope?.finalization || retained?.finalization) return scope?.finalization ?? retained?.finalization;
    if (scope?.mediaAdmission) return scope.mediaAdmission;
  }
  if (scope && !scope.finished) {
    if (["create", "prompt", "followUp", "steer", "compact", "clearQueue"].includes(operation) && scope.execution) return scope.execution;
    return scope.admission;
  }
  if (scope?.mediaAdmission) return scope.mediaAdmission;
  if (scope?.execution && scope.binding?.projectId === effective?.projectId && scope.binding?.conversationId === effective?.conversationId) return scope.execution;
  return retained?.execution ?? retained?.finalization;
}
function synchronousCall(method, payload, binding = {}) {
  return synchronous.call(method, { ...payload, admission: credential(binding, payload.operation) });
}
let playtest;
let lazyProjects;
globalThis.__PI_OWN_OHMYGAME_MODELS__ = createWorkerModelCatalog({
  call: (request) => synchronousCall("models", request, request.scope),
  resolveScope: (selection) => {
    const scope = requestScope.getStore();
    return {
      ...(scope?.sessionId ? { ownerSessionId: scope.sessionId } : {}),
      ...(selection?.projectId === undefined && scope?.binding?.projectId ? { projectId: scope.binding.projectId } : {}),
      ...(selection?.conversationId === undefined && scope?.binding?.conversationId ? { conversationId: scope.binding.conversationId } : {}),
    };
  },
});
const modelExecution = attachWorkerModelExecution(channel, {
  resolveAdmission(selection = {}) {
    const scope = requestScope.getStore();
    const projectId = selection.projectId ?? scope?.binding?.projectId;
    const conversationId = selection.conversationId ?? (projectId === scope?.binding?.projectId ? scope?.binding?.conversationId : undefined);
    const binding = { ...(projectId ? { projectId } : {}), ...(conversationId ? { conversationId } : {}) };
    const admission = credential(binding, "modelExecution");
    return admission ? { admission, ...binding } : undefined;
  },
});
globalThis.__PI_OWN_OHMYGAME_MODEL_EXECUTION__ = modelExecution;
globalThis.__PI_OWN_OHMYGAME_LIFECYCLE__ = lifecycle;
globalThis.__PI_OWN_OHMYGAME_CONVERSATIONS__ = Object.freeze({
  call(operation, ...args) {
    const selected = args[1];
    return synchronousCall("conversations", { sessionId: requestScope.getStore()?.sessionId, operation, args }, { projectId: args[0]?.id, conversationId: typeof selected === "string" ? selected : selected?.summary?.id });
  },
});
globalThis.__PI_OWN_OHMYGAME_ADMISSION__ = Object.freeze({
  currentScope() {
    const binding = requestScope.getStore()?.binding;
    if (!binding?.projectId) throw new Error("OhMyGame external module load has no authenticated project scope");
    const admission = credential(binding, "module");
    if (!admission) throw new Error("OhMyGame external module load has no live request or accepted turn admission");
    return { ...binding, admission };
  },
  bindTurn(project, conversation, turnId, rawPrompt) {
    const binding = { projectId: project.id, conversationId: conversation.summary.id };
    const job = requestScope.getStore()?.job;
    if (job) {
      if (job.projectId !== binding.projectId || job.conversationId !== binding.conversationId || hashRawInput(rawPrompt) !== job.rawInputHash) throw new Error("OhMyGame background turn changed its exact persisted raw input/target");
      turnId = job.turnId;
    }
    const admission = credential(binding, "prompt");
    synchronous.call("admission.bindTurn", { ...binding, turnId, admission });
    turnAdmissions.set(turnId, { ...binding, admission });
    return turnId;
  },
  queueStarted(projectId, conversationId, turnId) {
    const stored = turnAdmissions.get(turnId);
    if (!stored || stored.projectId !== projectId || stored.conversationId !== conversationId) throw new Error("OhMyGame queued turn lost its exact admission");
    synchronous.call("admission.queueStarted", { ...stored, turnId });
    const retained = bindingAdmissions.get(admissionKey(stored));
    if (retained) retained.execution = stored.admission;
  },
});

globalThis.__PI_OWN_OHMYGAME_BACKGROUND__ = Object.freeze({
  call(operation, args) {
    return synchronousCall("background", { operation, args }, { projectId: args.projectId, conversationId: args.conversationId });
  },
  request(operation, args) {
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      backgroundRequests.set(requestId, { resolve, reject });
      void send({ type: "background-request", requestId, operation, args }).catch((error) => {
        backgroundRequests.delete(requestId);
        reject(error);
      });
    });
  },
  run(claim, work) {
    const binding = { projectId: claim.job.projectId, conversationId: claim.job.conversationId };
    const ownerKey = claim.ownerSessionId && claim.lazyOwnerGeneration ? `${claim.ownerSessionId}:${claim.lazyOwnerGeneration}` : undefined;
    bindingAdmissions.set(admissionKey(binding), { sessionId: claim.ownerSessionId, ...(ownerKey ? { ownerKey } : {}), execution: claim.admission, finalization: claim.finalization, draining: false });
    return requestScope.run({
      finished: true,
      sessionId: claim.ownerSessionId,
      ...(ownerKey ? { ownerKey, ownerGeneration: claim.lazyOwnerGeneration } : {}),
      ...(claim.lazyScopeId ? { lazyScopeId: claim.lazyScopeId } : {}),
      visibleProjects: new Set([claim.job.projectId]),
      binding,
      job: claim.job,
      execution: claim.admission,
    }, work);
  },
});

const send = (message) => new Promise((resolve, reject) => {
  if (!channel.connected) return reject(new Error("OhMyGame parent disconnected"));
  channel.send(message, (error) => error ? reject(error) : resolve());
});

async function shutdown(reason) {
  if (stopping) return stopping;
  stopping = (async () => {
    try {
      if (app) {
        for (const binding of bindingAdmissions.values()) binding.draining = true;
        // Event streams must end before Fastify waits for connections to drain.
        app.server.closeIdleConnections();
        app.server.closeAllConnections();
        await app.close();
      }
      await maintenance.close();
      lazyProjects?.close();
      await capabilities.close();
      modelExecution.close();
      playtest?.close();
      if (channel.connected) await send({ type: "closed", reason });
      process.exit(0);
    } catch (error) {
      if (channel.connected) await send({ type: "failure", phase: "close", error: error.message });
      console.error("OhMyGame daemon close failed", error);
      process.exit(1);
    }
  })();
  return stopping;
}

channel.once("disconnect", () => { void shutdown("parent-disconnected"); });
process.once("SIGTERM", () => { void shutdown("signal"); });
process.once("SIGINT", () => { void shutdown("signal"); });
channel.on("message", (message) => {
  if (message?.type === "background-result") {
    const pending = backgroundRequests.get(message.requestId);
    if (pending) {
      backgroundRequests.delete(message.requestId);
      if (message.error) pending.reject(new Error(message.error));
      else pending.resolve(message.value);
    }
    return;
  }
  if (message?.type === "background-stop") {
    stopWorkerBackgroundSchedulers();
    if (message.requestId) void send({ type: "background-response", requestId: message.requestId, value: { stopped: true } }).catch((error) => console.error("OhMyGame background stop response failed", error));
    return;
  }
  if (message?.type === "background-start") {
    void startWorkerBackgroundSchedulers().then(
      () => send({ type: "background-response", requestId: message.requestId, value: { started: true } }),
      (error) => send({ type: "background-response", requestId: message.requestId, error: error.message }),
    ).catch((error) => console.error("OhMyGame background startup response failed", error));
    return;
  }
  if (message?.type === "lifecycle-request") {
    for (const binding of message.bindings ?? []) {
      const retained = bindingAdmissions.get(admissionKey(binding));
      if (retained) retained.draining = true;
    }
    void (async () => {
      if (!["prepare", "commit"].includes(message.operation)) throw new Error("Invalid OhMyGame lifecycle operation");
      const value = await lifecycle[message.operation](message.bindings, message.receipt);
      if (message.operation === "prepare") await maintenance.drain({ projectIds: [...new Set(message.bindings.map((binding) => binding.projectId))] });
      if (message.operation === "commit") for (const binding of message.bindings) {
        bindingAdmissions.delete(admissionKey(binding));
        for (const [turnId, stored] of turnAdmissions) if (stored.projectId === binding.projectId && stored.conversationId === binding.conversationId) turnAdmissions.delete(turnId);
      }
      return value;
    })().then(
      (value) => send({ type: "lifecycle-response", requestId: message.requestId, value }),
      (error) => send({ type: "lifecycle-response", requestId: message.requestId, error: error.message }),
    ).catch((error) => console.error("OhMyGame lifecycle response failed", error));
    return;
  }
  if (message?.type === "shutdown") void shutdown(message.reason);
  if (message?.type !== "start" || started) return;
  started = true;
  void start(message).catch(async (error) => {
    if (channel.connected) await send({ type: "failure", phase: "start", error: error.message });
    console.error("OhMyGame daemon startup failed", error);
    await shutdown("startup-failed");
  });
});

async function start({ sourceRoot, dataDirectory, token, sessionBrokerModule, enablePlaytest, enableLazyProjects, appOptions = {} }) {
  const piAgentDirectory = path.join(dataDirectory, "pi-agent");
  await mkdir(piAgentDirectory, { recursive: true });
  if (enableLazyProjects) {
    lazyProjects = attachWorkerLazyProjectAuthority(channel, {
      requestScope,
      resolveTurnAdmission(scope) {
        if (!scope?.binding?.projectId) return undefined;
        const admission = credential(scope.binding, "module");
        return admission ? { sessionId: scope.sessionId, binding: scope.binding, admission } : undefined;
      },
    });
    Object.defineProperty(globalThis, "__PI_OWN_OHMYGAME_LAZY_PROJECTS__", { value: lazyProjects, writable: false, configurable: false });
  }
  const { createApp } = await import(pathToFileURL(path.join(sourceRoot, "dist", "daemon", "app.js")).href);
  if (workerData.portableIntegrity) {
    const integrity = globalThis.__PI_OWN_PORTABLE_INTEGRITY__;
    if (!Object.isFrozen(integrity) || typeof integrity?.readVerifiedFile !== "function" || !path.isAbsolute(integrity.packageRoot ?? "")) throw new Error("OhMyGame bundled plugins require the frozen Host portable-integrity provider");
    const toRelative = (absolutePath) => {
      const relative = path.relative(integrity.packageRoot, absolutePath);
      if (!relative || path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) throw new Error("OhMyGame bundled plugin file escapes its verified package");
      return relative.replaceAll(path.sep, "/");
    };
    const { indexPluginPackage } = await import(pathToFileURL(path.join(sourceRoot, "dist", "daemon", "plugin-index.js")).href);
    const provider = createBundledPluginProvider({ bundledDirectory: path.join(sourceRoot, "plugins"), indexPluginPackage,
      packageContentHash: workerData.portableIntegrity.descriptor.packageContentHash,
      readVerifiedIndex: () => integrity.readVerifiedFile(toRelative(path.join(sourceRoot, "pi-own-bundled-plugins.json"))),
      readVerifiedFile: (absolutePath) => integrity.readVerifiedFile(toRelative(absolutePath)) });
    Object.defineProperty(globalThis, "__PI_OWN_OHMYGAME_BUNDLED__", { value: provider, writable: false, configurable: false });
  }
  let createSession = createChildSessionFactory(channel, synchronous, capabilities, { admissionForOperation: credential,
    runEvent: (binding, work) => requestScope.run(scopeForBinding(binding), work) });
  if (sessionBrokerModule) {
    const broker = await import(pathToFileURL(sessionBrokerModule).href);
    if (typeof broker.createSession !== "function") throw new Error("OhMyGame session broker must export createSession");
    createSession = broker.createSession;
  }
  if (enablePlaytest) playtest = attachWorkerPlaytest(channel);
  app = createApp({
    ...appOptions,
    dataDirectory,
    piAgentDirectory,
    accessToken: token,
    createSession,
    ...(playtest ? { createOwnedPlaytestDriver: playtest.createOwnedPlaytestDriver, createPluginPlaytestDriver: playtest.bindPlugin } : {}),
    logger: true,
    logDirectory: path.join(dataDirectory, "logs"),
    allowedOrigins: [],
    pluginFrameAncestors: appOptions.pluginFrameAncestors ?? ["http://127.0.0.2:*"],
    pluginUiPort: 0,
    bundledPluginsDirectory: path.join(sourceRoot, "plugins"),
    pluginUiDirectory: path.join(sourceRoot, "packages", "plugin-ui"),
  });
  app.addHook("onRequest", (request, reply, done) => {
    const sessionId = request.headers["x-pi-own-ohmygame-session"];
    const lazyScopeId = request.headers[LAZY_SCOPE_HEADER];
    const scope = { sessionId: typeof sessionId === "string" ? sessionId : undefined,
      ...(typeof lazyScopeId === "string" ? { lazyScopeId } : {}),
      visibleProjects: new Set(),
      admission: request.headers[REQUEST_ADMISSION_HEADER], execution: request.headers[EXECUTION_ADMISSION_HEADER], finalization: request.headers[FINALIZATION_ADMISSION_HEADER], mediaAdmission: request.headers[MEDIA_ADMISSION_HEADER], finished: false };
    const selected = describeGatewayAdmission(request.method, request.url);
    if (selected.projectId) scope.binding = { projectId: selected.projectId, ...(selected.conversationId ? { conversationId: selected.conversationId } : {}) };
    if (selected.conversationId && scope.finalization) {
      const key = admissionKey(scope.binding);
      const previous = bindingAdmissions.get(key);
      bindingAdmissions.set(key, { sessionId: scope.sessionId ?? previous?.sessionId, ...(previous?.ownerKey ? { ownerKey: previous.ownerKey } : {}), execution: scope.execution ?? previous?.execution, finalization: scope.execution ? scope.finalization : previous?.finalization ?? scope.finalization, draining: previous?.draining ?? false });
    }
    requestAdmissions.set(request, scope);
    reply.raw.once("finish", () => { scope.finished = true; });
    reply.raw.once("close", () => { scope.finished = true; });
    requestScope.run(scope, done);
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  if (stopping) return;
  const address = app.server.address();
  if (!address || typeof address !== "object" || address.address !== "127.0.0.1") throw new Error("OhMyGame daemon did not bind loopback");
  await send({ type: "ready", port: address.port });
}
