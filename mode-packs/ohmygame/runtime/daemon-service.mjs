import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawn as spawnProcess } from "node:child_process";
import { access, lstat, mkdir, open, readFile, readdir, realpath, stat, symlink } from "node:fs/promises";
import { constants as fsConstants, lstatSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, MessageChannel } from "node:worker_threads";
import { canonicalGatewayPath, forwardOhMyGameRequest } from "./gateway.mjs";
import { attachParentSessionBroker } from "./broker-ipc.mjs";
import { workerChannel } from "./worker-channel.mjs";
import { createSynchronousRpcServer } from "../sync-bridge/sync-rpc.mjs";
import { attachHostCapabilities } from "../capabilities/runtime-capabilities.mjs";
import { attachHostPlaytest } from "../desktop-bridge/playtest-ipc.mjs";
import { bindAdmissionResponse, createRequestAdmissionAuthority, describeGatewayAdmission, describeSynchronousAdmission, isFinalMetadata } from "./request-admission.mjs";
import { BACKGROUND_JOURNAL_FILE, openBackgroundJobJournal, inspectBackgroundJobJournal, hasBackgroundJobWork } from "./background-job-journal.mjs";
import { LIMIT_RESUME_PROMPT, hashRawInput, assertBackgroundTextCommandSafe } from "./background-job-contract.mjs";
import { createBundledPluginStorePreparation } from "./bundled-plugin-store.mjs";
import { createProjectMaintenanceAuthority, attachParentProjectMaintenance } from "./project-maintenance.mjs";
import { createLegacyScheduledMessageMigration, readLegacyScheduledMessageSource } from "./legacy-scheduled-messages.mjs";
import { attachHostModelExecution } from "../models/model-execution.mjs";
import { attachHostLazyProjectAuthority } from "./lazy-project-authority.mjs";

function inside(root, target) {
  const relative = path.relative(root, target);
  return !relative || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

/** Whitelist process infrastructure. Provider keys, user homes and Host Pi config never cross this boundary. */
export function daemonEnvironment(dataDirectory, environment = process.env) {
  const result = {};
  for (const name of ["SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "LANG", "LC_ALL",
    "PROGRAMFILES", "ProgramFiles", "PROGRAMFILES(X86)", "ProgramFiles(x86)", "ProgramW6432", "PROGRAMW6432", "SystemDrive", "SYSTEMDRIVE", "GODOT_PATH"]) {
    if (environment[name]) result[name] = environment[name];
  }
  const hostAgentDir = environment.PI_CODING_AGENT_DIR ? path.resolve(environment.PI_CODING_AGENT_DIR) : null;
  const pathEntries = [path.dirname(process.execPath)];
  const seenPath = new Set([process.platform === "win32" ? pathEntries[0].toLowerCase() : pathEntries[0]]);
  const addPath = (candidate) => {
    if (typeof candidate !== "string" || !candidate.trim() || !path.isAbsolute(candidate)) return;
    const normalized = path.normalize(candidate.trim());
    if (hostAgentDir && inside(hostAgentDir, normalized)) return;
    const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
    if (seenPath.has(key)) return;
    seenPath.add(key);
    pathEntries.push(normalized);
  };
  const sysRoot = environment.SystemRoot ?? environment.SYSTEMROOT ?? environment.WINDIR;
  if (typeof sysRoot === "string" && path.isAbsolute(sysRoot)) {
    for (const sub of ["System32", "", path.join("System32", "Wbem"), path.join("System32", "WindowsPowerShell", "v1.0")]) {
      addPath(sub ? path.join(sysRoot, sub) : sysRoot);
    }
  }
  const rawPathKey = Object.keys(environment).find((key) => key.toUpperCase() === "PATH");
  for (const entry of (rawPathKey ? String(environment[rawPathKey] ?? "") : "").split(path.delimiter)) addPath(entry);
  const home = path.join(dataDirectory, "home");
  return {
    ...result,
    PATH: pathEntries.join(path.delimiter),
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    TMP: path.join(dataDirectory, "tmp"),
    TEMP: path.join(dataDirectory, "tmp"),
    TMPDIR: path.join(dataDirectory, "tmp"),
    PI_CODING_AGENT_DIR: path.join(dataDirectory, "pi-agent"),
    OHMYGAME_DATA_DIR: dataDirectory,
    NODE_ENV: "production",
  };
}

async function detectHostGodot(environment = process.env) {
  const configured = environment.GODOT_PATH;
  if (typeof configured === "string" && path.isAbsolute(configured)) {
    try { await access(configured, fsConstants.X_OK); return configured; } catch {}
  }
  const folders = [];
  if (process.platform === "win32") {
    const local = environment.LOCALAPPDATA ?? environment.LocalAppData;
    const user = environment.USERPROFILE ?? os.homedir();
    const progX86 = environment["PROGRAMFILES(X86)"] ?? environment["ProgramFiles(x86)"] ?? environment.PROGRAMFILES ?? environment.ProgramFiles;
    if (local) folders.push(path.join(local, "Programs", "Godot"), path.join(local, "Microsoft", "WinGet", "Links"));
    if (user) folders.push(path.join(environment.SCOOP ?? path.join(user, "scoop"), "shims"));
    if (progX86) folders.push(path.join(progX86, "Steam", "steamapps", "common", "Godot Engine"));
  } else if (process.platform === "darwin") {
    for (const candidate of ["/Applications/Godot.app/Contents/MacOS/Godot", path.join(os.homedir(), "Applications/Godot.app/Contents/MacOS/Godot")]) {
      try { await access(candidate, fsConstants.X_OK); return candidate; } catch {}
    }
  }
  const winRelease = /^godot_v\d[^\\/]*_(?:win32|win64|windows_arm64)\.exe$/iu;
  const winSteam = /^godot\.windows\.(?:editor|opt\.tools)\.(?:x86_64|64|arm64)\.exe$/iu;
  for (const folder of folders) {
    const exact = process.platform === "win32" ? ["godot.exe", "godot4.exe"] : ["godot", "godot4"];
    const entries = process.platform === "win32" ? await readdir(folder).catch(() => []) : [];
    const released = entries.filter((name) => winRelease.test(name) || winSteam.test(name))
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true, sensitivity: "base" }));
    for (const name of [...exact, ...released]) {
      const candidate = path.join(folder, name);
      try { await access(candidate, fsConstants.X_OK); return candidate; } catch {}
    }
  }
  return undefined;
}

async function linkHostGodotExportTemplates(isolatedAppData, hostEnvironment = process.env) {
  if (process.platform !== "win32") return;
  const hostAppData = hostEnvironment.APPDATA ?? hostEnvironment.AppData;
  if (typeof hostAppData !== "string" || !path.isAbsolute(hostAppData)) return;
  const hostBase = await realpath(hostAppData).catch(() => undefined);
  if (!hostBase) return;
  const hostTemplates = await realpath(path.join(hostBase, "Godot", "export_templates")).catch(() => undefined);
  if (!hostTemplates || !inside(hostBase, hostTemplates)) return;
  const targetParent = path.join(isolatedAppData, "Godot");
  const targetTemplates = path.join(targetParent, "export_templates");
  try { await lstat(targetTemplates); return; } catch (error) { if (error.code !== "ENOENT") return; }
  await mkdir(targetParent, { recursive: true });
  await symlink(hostTemplates, targetTemplates, "junction").catch(() => {});
}

function timeout(promise, milliseconds, message) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); })])
    .finally(() => clearTimeout(timer));
}

/** One service belongs to one selected mode's mutable data directory. No process starts until acquire(). */
export function createOhMyGameDaemonService({ sourceRoot, dataDirectory, frontendRoot, authorizePlaytestBinding, assertPlaytestProject, resolveExternalPlaytestBinding, resolvePluginPlaytestProject, authorizeDesktopProject, startPlaytestHelper, workerEntrypoint, workerBootstrapData, requireWorkerIntegrity = false, preservePackageSymlinks = false, sessionBrokerModule, createSession, modelExecution, lazyProjects, invokeSynchronous, authorizeBackgroundJob, runBackgroundInput, recoverBackgroundInput, resolveBackgroundLimit, projectMaintenance, projectMaintenanceDisabled, logger = (entry) => console.error("[ohmygame]", JSON.stringify(entry)), startupTimeoutMs = 30_000, shutdownTimeoutMs = 10_000, appOptions = {} }) {
  if (!sourceRoot || !dataDirectory || !path.isAbsolute(sourceRoot) || !path.isAbsolute(dataDirectory)) throw new TypeError("OhMyGame requires absolute source and mode-data directories");
  if (sessionBrokerModule && !path.isAbsolute(sessionBrokerModule)) throw new TypeError("OhMyGame session broker module must be absolute");
  let disabledMaintenance;
  if (projectMaintenanceDisabled !== undefined) {
    if (!projectMaintenanceDisabled || projectMaintenance || projectMaintenanceDisabled.enabled !== false
      || !/^sha256:[a-f0-9]{64}$/u.test(projectMaintenanceDisabled.packageContentHash)
      || !Array.isArray(projectMaintenanceDisabled.missingProofs) || !projectMaintenanceDisabled.missingProofs.length
      || projectMaintenanceDisabled.missingProofs.some((proof) => typeof proof !== "string" || !proof.trim() || proof.length > 128)
      || workerBootstrapData?.portableIntegrity && projectMaintenanceDisabled.packageContentHash !== workerBootstrapData.portableIntegrity.descriptor.packageContentHash
      || Object.keys(projectMaintenanceDisabled).some((key) => !["enabled", "packageContentHash", "missingProofs"].includes(key))) {
      throw new TypeError("Disabled OhMyGame checkpoint maintenance requires exact package identity and explicit missing Host proofs");
    }
    disabledMaintenance = Object.freeze({ enabled: false, packageContentHash: projectMaintenanceDisabled.packageContentHash,
      missingProofs: Object.freeze([...projectMaintenanceDisabled.missingProofs]) });
  }
  if (projectMaintenance && (!/^sha256:[a-f0-9]{64}$/u.test(projectMaintenance.packageContentHash) || ["proveCompletedRun", "authorizeProject", "writeReceipt", "assertWriterCoverage"].some((name) => typeof projectMaintenance[name] !== "function")
    || workerBootstrapData?.portableIntegrity && projectMaintenance.packageContentHash !== workerBootstrapData.portableIntegrity.descriptor.packageContentHash)) throw new TypeError("OhMyGame checkpoint maintenance requires exact Host package identity, completed-run proof, all-reference writer coverage and durable receipt callbacks");
  if (typeof preservePackageSymlinks !== "boolean" || preservePackageSymlinks && process.platform !== "win32") throw new TypeError("OhMyGame package symlink preservation requires an explicit Windows Host switch");
  if (requireWorkerIntegrity) {
    const integrity = workerBootstrapData?.portableIntegrity;
    const expectedEntry = fileURLToPath(new URL("./daemon-worker.mjs", import.meta.url));
    let entryMatches = integrity?.entry === expectedEntry;
    if (!entryMatches && preservePackageSymlinks && typeof integrity?.entry === "string" && path.isAbsolute(integrity.entry)
      && path.isAbsolute(integrity.descriptor?.packageRoot ?? "") && inside(integrity.descriptor.packageRoot, integrity.entry)) {
      try {
        const physicalRoot = realpathSync(integrity.descriptor.packageRoot);
        const physicalExpected = realpathSync(expectedEntry);
        const relativeExpected = path.relative(physicalRoot, physicalExpected).replaceAll(path.sep, "/").toLowerCase();
        const relativeSelected = path.relative(integrity.descriptor.packageRoot, integrity.entry).replaceAll(path.sep, "/").toLowerCase();
        entryMatches = inside(physicalRoot, physicalExpected) && relativeExpected === relativeSelected
          && realpathSync(integrity.entry).toLowerCase() === physicalExpected.toLowerCase();
      }
      catch (error) { throw new Error("OhMyGame short package Worker entry could not be resolved", { cause: error }); }
    }
    if (!(workerEntrypoint instanceof URL) || workerEntrypoint.protocol !== "data:" || !integrity
      || !entryMatches || !path.isAbsolute(integrity.descriptor?.packageRoot ?? "")
      || !inside(integrity.descriptor.packageRoot, integrity.entry) || !/^sha256:[0-9a-f]{64}$/u.test(integrity.descriptor.packageContentHash)) throw new Error("OhMyGame requires its Host-verified integrity preload and exact Worker package identity");
  }
  if (frontendRoot !== undefined && (!path.isAbsolute(frontendRoot) || typeof authorizePlaytestBinding !== "function" || typeof assertPlaytestProject !== "function")) {
    throw new TypeError("OhMyGame playtest requires an absolute verified frontend and Host authorization");
  }
  const source = path.resolve(sourceRoot);
  const data = path.resolve(dataDirectory);
  if (inside(source, data) || inside(data, source)) throw new Error("OhMyGame mode-data must be separate from the immutable package");
  const leases = new Map();
  const bindings = new Map();
  const bindingWorkers = new Map();
  const bindingUnregisters = new Map();
  const projectFences = new Map();
  const projectReceipts = new WeakMap();
  const drainingBindings = new Set();
  const drainingOwners = new Set();
  const drainErrors = new Map();
  const bindingKey = (projectId, conversationId) => JSON.stringify([projectId, conversationId]);
  const sessionActive = (sessionId) => [...leases.values()].some((lease) => lease.sessionId === sessionId);
  const resolveBinding = (projectId, conversationId) => {
    const binding = bindings.get(bindingKey(projectId, conversationId));
    return binding && sessionActive(binding.sessionId) ? binding : undefined;
  };
  let current;
  let starting;
  let stopping;
  let disposed = false;
  let phase = "idle";
  let lastError;
  let lastShutdown;
  let fencedError;
  let closingService;
  let closeError;
  let leaseMutation = Promise.resolve();
  let bundledPreparation;
  let bundledIndexCache;
  let bundledSourceRoot;
  let bundledLegacyProofs;
  let bundledPreparing = false;
  let jobJournal;
  let schedulerEnabled = false;
  let schedulerStarting;
  let schedulerStopping;
  const backgroundClaims = new Map();
  const journal = () => jobJournal ??= openBackgroundJobJournal(data);
  const emit = (event, extra = {}) => logger({ component: "ohmygame-daemon", event, phase, leases: leases.size, ...extra });
  const status = () => ({ phase, closed: disposed, fenced: Boolean(fencedError), leases: leases.size, bindings: bindings.size, drainingBindings: drainingBindings.size, drainErrors: [...drainErrors.values()], requests: current?.requests.size ?? 0, workerId: current?.workerId, playtests: current?.playtest?.status() ?? [], admissions: current?.admission?.status(), checkpointMaintenance: disabledMaintenance ?? current?.maintenance?.status(), background: { enabled: schedulerEnabled, claims: [...backgroundClaims.values()].map(({ job }) => ({ jobId: job.jobId, executionId: job.executionId, ownerSessionId: job.ownerSessionId, projectId: job.projectId, conversationId: job.conversationId })) }, projectDrains: [...projectFences.values()].map((entry) => ({ projectId: entry.projectId, phase: entry.phase, drainedOwners: [...entry.owners.keys()], ...(entry.error ? { error: entry.error } : {}) })), ...(lastError ? { error: lastError } : {}), ...(lastShutdown ? { lastShutdown } : {}) });

  async function prepareBundledPluginStore(options = {}) {
    if (bundledPreparing) throw new Error("OhMyGame bundled plugin preparation is already in progress; retry after it settles");
    bundledPreparing = true;
    try { return await prepareBundledPluginStoreUnlocked(options); }
    finally { bundledPreparing = false; }
  }

  async function prepareBundledPluginStoreUnlocked({ legacySources, assertCurrent: hostAssertCurrent } = {}) {
    if (disposed || closingService || closeError) throw new Error("OhMyGame bundled plugin preparation cannot run while closing");
    if (typeof hostAssertCurrent !== "function") throw new Error("OhMyGame bundled plugin preparation requires its synchronous Host snapshot assertion");
    const assertCurrent = () => {
      if (disposed || closingService || closeError) throw new Error("OhMyGame bundled plugin preparation was revoked by service shutdown");
      if (hostAssertCurrent()?.then) throw new Error("OhMyGame bundled plugin snapshot assertion must be synchronous");
    };
    assertCurrent();
    const integrity = workerBootstrapData?.portableIntegrity;
    if (!integrity || typeof invokeSynchronous !== "function") throw new Error("OhMyGame bundled plugin preparation requires its authenticated Host package descriptor");
    legacySources ??= bundledLegacyProofs ? JSON.parse(bundledLegacyProofs) : [];
    if (!Array.isArray(legacySources)) throw new Error("OhMyGame legacy bundled-source proof must be Host-provided records");
    if (bundledLegacyProofs !== undefined && bundledLegacyProofs !== JSON.stringify(legacySources)) {
      if (current || starting) throw new Error("OhMyGame legacy source recovery requires a drained Worker");
      bundledPreparation = undefined;
    }
    if (!bundledPreparation) {
      const physicalPackage = await realpath(integrity.descriptor.packageRoot);
      const localSource = path.relative(integrity.descriptor.packageRoot, source);
      if (!inside(integrity.descriptor.packageRoot, source) || !localSource) throw new Error("OhMyGame bundled source is outside its authenticated package");
      bundledSourceRoot = path.join(physicalPackage, localSource);
      if (await realpath(source) !== bundledSourceRoot) throw new Error("OhMyGame bundled source changed before preparation");
      const indexFile = path.join(source, "pi-own-bundled-plugins.json");
      const relativeIndex = path.relative(integrity.descriptor.packageRoot, indexFile).replaceAll(path.sep, "/");
      const readVerifiedIndex = async () => {
        if (await realpath(source) !== bundledSourceRoot || await realpath(integrity.descriptor.packageRoot) !== physicalPackage) throw new Error("OhMyGame authenticated package execution view changed");
        const expected = await invokeSynchronous("integrity.lookup", [{ packageContentHash: integrity.descriptor.packageContentHash, path: relativeIndex }], { activeSessionIds: [] });
        if (!expected || expected.path !== relativeIndex || !Number.isSafeInteger(expected.bytes) || expected.bytes < 0 || expected.bytes > 32 * 1024 * 1024
          || !/^sha256:[a-f0-9]{64}$/u.test(expected.contentHash)) throw new Error("OhMyGame bundled plugin index has no exact Host file declaration");
        const before = await lstat(indexFile, { bigint: true });
        if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size !== BigInt(expected.bytes)) throw new Error("OhMyGame authenticated bundled plugin index is linked, not regular, or has unexpected size");
        const stamp = `${before.dev}:${before.ino}:${before.size}:${before.mtimeNs}:${before.ctimeNs}:${expected.contentHash}`;
        if (bundledIndexCache?.stamp === stamp) return bundledIndexCache.bytes;
        const handle = await open(indexFile, "r");
        const bytes = Buffer.alloc(expected.bytes);
        try {
          const identity = (info) => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
          if (identity(await handle.stat({ bigint: true })) !== identity(before)) throw new Error("OhMyGame authenticated bundled plugin index changed before read");
          let offset = 0;
          while (offset < bytes.length) {
            const read = await handle.read(bytes, offset, bytes.length - offset, offset);
            if (!read.bytesRead) throw new Error("OhMyGame authenticated bundled plugin index was truncated");
            offset += read.bytesRead;
          }
          if (identity(await handle.stat({ bigint: true })) !== identity(before)) throw new Error("OhMyGame authenticated bundled plugin index changed during read");
        } finally { await handle.close(); }
        const after = await lstat(indexFile, { bigint: true });
        if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs
          || bytes.length !== expected.bytes || `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== expected.contentHash) throw new Error("OhMyGame bundled plugin index changed or failed Host integrity verification");
        bundledIndexCache = { stamp, bytes };
        return bytes;
      };
      bundledLegacyProofs = JSON.stringify(legacySources);
      bundledPreparation = createBundledPluginStorePreparation({ dataDirectory: data, packageContentHash: integrity.descriptor.packageContentHash,
        physicalBundledDirectory: path.join(bundledSourceRoot, "plugins"), readVerifiedIndex, legacySources: structuredClone(legacySources) });
    }
    try { const result = await bundledPreparation({ writable: !current && !starting, assertCurrent }); assertCurrent(); return result; }
    catch (error) { emit("bundled-plugin-store-preparation-failed", { error: error.message, diagnostics: error.diagnostics }); throw error; }
  }

  function assertBackgroundInputAvailable(binding, { executionId } = {}) {
    const claimed = backgroundClaims.get(bindingKey(binding.projectId, binding.conversationId));
    if (claimed && ["accepted", "completed"].includes(journal().get(claimed.job.jobId)?.state)) return;
    if (claimed && (claimed.binding.sessionId !== binding.sessionId || claimed.job.executionId !== executionId)) throw new Error("OHMYGAME_BACKGROUND_INPUT_CLAIMED: exact conversation has a durable background input in flight");
  }

  function completeBackgroundTurn(execution, binding) {
    if (!execution?.job) {
      const original = backgroundClaims.get(bindingKey(binding.projectId, binding.conversationId))?.execution;
      if (!original?.job || !["accepted", "completed"].includes(journal().get(original.job.jobId)?.state)) return;
      execution = original;
    }
    const job = journal().get(execution.job.jobId);
    if (!["accepted", "completed"].includes(job?.state)) throw new Error("OhMyGame background turn ended without a confirmed durable user-input receipt; dispatch remains fenced");
    const activeClaim = backgroundClaims.get(bindingKey(execution.binding.projectId, execution.binding.conversationId));
    journal().complete(execution.job);
    backgroundClaims.delete(bindingKey(execution.binding.projectId, execution.binding.conversationId));
    void activeClaim?.lazyBg?.release().catch(() => {});
    emit("background-turn-completed", { jobId: job.jobId, executionId: job.executionId });
  }

  function admissionOwner(record, sessionId) {
    let handle = record.admissionOwners.get(sessionId);
    if (!handle) {
      handle = record.admission.registerOwner({ ownerSessionId: sessionId, generation: `${record.workerId}:${sessionId}`, assertActive() {
        if (record.ended || record !== current || !sessionActive(sessionId) || drainingOwners.has(sessionId)) throw new Error("OhMyGame request owner lease is unavailable or draining");
      } });
      record.admissionOwners.set(sessionId, handle);
    }
    return handle;
  }

  function admissionBinding(record, binding) {
    const key = bindingKey(binding.projectId, binding.conversationId);
    let handle = record.admissionBindings.get(key);
    if (!handle) {
      handle = record.admission.registerBinding(admissionOwner(record, binding.sessionId), { ...binding, assertFinalization() {
        if (resolveBinding(binding.projectId, binding.conversationId) !== binding || bindingWorkers.get(key) !== record) throw new Error("OhMyGame original durable admission binding changed");
      } });
      record.admissionBindings.set(key, handle);
    }
    return handle;
  }

  const hostContext = (permit, admissionKind = permit.admissionKind) => ({ ...permit, admissionKind, activeSessionIds: [permit.ownerSessionId] });
  const inputHash = (args) => createHash("sha256").update(JSON.stringify(args)).digest("hex");

  function executionFor(record, ticket, binding) {
    const execution = record.executions.get(ticket);
    if (!execution || execution.binding !== binding || record.ended) throw new Error("OhMyGame accepted work admission is unavailable");
    return execution;
  }

  async function authorizeSession(record, message, binding, invoke, session) {
    if (!binding) throw new Error("OhMyGame RPC has no exact session binding");
    const args = message.args ?? [];
    const operation = message.operation;
    if (record.maintenance && (/^sessionManager\.(?:append|branch)/u.test(operation) || operation === "navigateTree")) {
      const original = invoke;
      invoke = () => record.maintenance.withReferenceMutation(binding.projectId, original);
    }
    const selected = { projectId: binding.projectId, conversationId: binding.conversationId };
    const reads = new Set(["getContextUsage", "getAllTools", "getSkills", "sessionManager.getBranch", "sessionManager.buildSessionContext"]);
    const final = ["abort", "dispose", "abortCompaction"].includes(operation) || operation === "clearQueue" && !args[0]
      || operation === "sessionManager.appendCustomEntry" && isFinalMetadata(args[0], args[1]);
    const execution = record.executions.get(message.admission);
    const invokeTerminal = async () => {
      const result = await invoke();
      if (operation === "sessionManager.appendCustomEntry" && args[0] === "ohmygame-turn-end") completeBackgroundTurn(execution, binding);
      if (operation === "abort" || operation === "clearQueue" && !args[0]) {
        for (const item of record.queues.get(bindingKey(binding.projectId, binding.conversationId))?.entries.values() ?? []) if (item.state === "pending") item.state = "cancelled";
      }
      return result;
    };
    if (!execution) {
      if (["prompt", "followUp", "steer", "compact"].includes(operation)) throw new Error("OhMyGame fresh session work requires an accepted turn admission");
      const terminalControl = ["abort", "dispose", "abortCompaction", "clearQueue"].includes(operation);
      return record.admission.run(message.admission, { ...selected, action: final && !terminalControl ? "conversations.finalize" : reads.has(operation) || operation === "create" || terminalControl ? "conversations.read" : "conversations.write" }, (permit) => {
        if (permit.admissionKind === "finalization" && !reads.has(operation) && !final) throw new Error("OhMyGame finalization cannot create a fresh session or change settings");
        return terminalControl || final ? invokeTerminal() : invoke();
      });
    }
    executionFor(record, message.admission, binding);
    const metadata = operation === "prompt" ? args[1] : args[2];
    const key = bindingKey(binding.projectId, binding.conversationId);
    return record.admission.run(execution.finalization.ticket, { ...selected, action: "conversations.read" }, async () => {
      if (reads.has(operation) || final) return final ? invokeTerminal() : invoke();
      execution.authorization?.assertCurrent();
      if (drainingBindings.has(key) || projectFences.has(binding.projectId)) throw new Error("OhMyGame work is draining and cannot start another operation");
      if (operation === "create") {
        if (execution.created) throw new Error("OhMyGame accepted session creation was already consumed");
        execution.created = true;
        execution.running = true;
        try { return await invoke(); }
        finally { execution.running = false; }
      }
      if (["prompt", "followUp", "steer"].includes(operation)) {
        assertBackgroundInputAvailable(binding, { executionId: execution.job?.executionId });
        if (metadata?.ohMyGameQueueMode === "replay") {
          const queue = record.queues.get(key);
          const item = queue?.entries.get(metadata.ohMyGameTurnId);
          const transaction = execution.queueTransaction;
          if (!item || item.state !== "pending" || !transaction?.expected.has(item.turnId) || transaction.replayed.has(item.turnId)
            || transaction.expected.get(item.turnId) !== operation || item.hash !== inputHash(args.slice(0, 2))) throw new Error("OhMyGame queue replay differs from its admitted pending entry");
          const result = await invoke();
          transaction.replayed.add(item.turnId);
          if (transaction.replayed.size === transaction.expected.size) for (const entry of queue.entries.values()) if (entry.state === "pending" && !transaction.expected.has(entry.turnId)) entry.state = "cancelled";
          return result;
        }
        if (!execution.allowInput || execution.inputConsumed || !execution.turnId || metadata?.ohMyGameTurnId !== execution.turnId) throw new Error("OhMyGame turn input is missing its unconsumed accepted work identity");
        execution.inputConsumed = true;
        execution.sourceOperation = operation;
        execution.sourceSession = session;
        emit("turn-input-consumed", { projectId: binding.projectId, conversationId: binding.conversationId, turnId: execution.turnId, operation });
        if (operation !== "prompt") {
          let queue = record.queues.get(key);
          if (!queue) { queue = { entries: new Map() }; record.queues.set(key, queue); }
          queue.entries.set(execution.turnId, { turnId: execution.turnId, hash: inputHash(args.slice(0, 2)), state: "pending", execution });
        }
        execution.running = true;
        try {
          if (!execution.job) return await invoke();
          if (operation !== "prompt" || metadata?.ohMyGameQueueMode || !session || typeof runBackgroundInput !== "function") throw new Error("OhMyGame durable background input requires its direct Host prompt barrier");
          assertBackgroundTextCommandSafe(args[0]);
          const job = journal().bindSubmittedInput(execution.job, args[0], args[1]?.images ?? []);
          return await runBackgroundInput({ binding, session, job: { ...job, submittedInput: { text: args[0], images: [] } }, invoke: () => { execution.authorization.assertCurrent(); return invoke(); },
            bindActualInput: async (hash) => { journal().bindActualInput(execution.job, hash); },
            confirmAccepted: async (receipt) => { journal().confirmAccepted(execution.job, receipt); emit("background-input-accepted", { jobId: job.jobId, executionId: job.executionId }); } });
        }
        catch (error) { if (execution.job) { execution.backgroundSettled = true; journal().noteError(execution.job.jobId, error); } throw error; }
        finally { execution.running = false; }
      }
      if (operation === "compact") {
        assertBackgroundInputAvailable(binding);
        if (!execution.allowCompact || execution.inputConsumed || !execution.turnId || args[1]?.ohMyGameTurnId !== execution.turnId) throw new Error("OhMyGame compaction admission was already consumed or was not granted");
        execution.inputConsumed = true;
        execution.running = true;
        try { return await invoke(); }
        finally { execution.running = false; }
      }
      if (operation === "clearQueue" && args[0]?.ohMyGameQueueMode === "replay-start") {
        if (!execution.allowQueue || !Array.isArray(args[0].entries)) throw new Error("OhMyGame queue change was not admitted");
        const queue = record.queues.get(key) ?? { entries: new Map() };
        const expected = new Map();
        for (const item of args[0].entries) {
          if (expected.has(item.turnId) || !["followUp", "steer"].includes(item.operation) || queue.entries.get(item.turnId)?.state !== "pending") throw new Error("OhMyGame queue rebuild contains an unadmitted entry");
          expected.set(item.turnId, item.operation);
        }
        execution.queueTransaction = { expected, replayed: new Set() };
        const result = await invoke();
        if (!expected.size) for (const item of queue.entries.values()) if (item.state === "pending") item.state = "cancelled";
        return result;
      }
      if (operation === "setActiveToolsByName" || operation === "sessionManager.appendCustomEntry" && ["ohmygame-user-prompt", "ohmygame-plan", "ohmygame-approval"].includes(args[0])) return invoke();
      throw new Error(`OhMyGame accepted turn cannot perform a fresh ${operation} operation`);
    });
  }

  async function authorizeJob(job, phase) {
    if (typeof authorizeBackgroundJob !== "function") throw new Error("OhMyGame Host durable background-job authorization is not configured");
    const permit = await authorizeBackgroundJob(structuredClone(job), { phase });
    if (permit?.deleted === true) return permit;
    if (!permit || permit.ownerSessionId !== job.ownerSessionId || permit.projectId !== job.projectId || permit.conversationId !== job.conversationId || typeof permit.piSessionId !== "string" || !permit.piSessionId || job.piSessionId && permit.piSessionId !== job.piSessionId || typeof permit.assertCurrent !== "function") throw new Error("OhMyGame Host background authorization changed its durable owner/target/Pi identity");
    if (!/^sha256:[0-9a-f]{64}$/u.test(permit.packageContentHash) || typeof permit.authorizationRevision !== "string" || !permit.authorizationRevision
      || job.packageContentHash && permit.packageContentHash !== job.packageContentHash || job.authorizationRevision && permit.authorizationRevision !== job.authorizationRevision) throw new Error("OhMyGame Host background package/authorization revision changed or is missing");
    permit.assertCurrent();
    return permit;
  }

  async function recoverSettledBackgroundClaims(record) {
    for (const [key, claim] of backgroundClaims) {
      if (claim.record !== record || !claim.execution.backgroundSettled || claim.execution.running) continue;
      const job = journal().get(claim.job.jobId);
      if (!["prepared", "dispatching", "cancel-requested"].includes(job?.state)) continue;
      try {
        const evidence = await recoverBackgroundInput({ binding: claim.binding, job });
        if (evidence?.status !== "not_started") { journal().noteError(job.jobId, `Live input recovery remains unconfirmed: ${evidence?.reason ?? "missing quiescent proof"}`); continue; }
        claim.execution.allowInput = false;
        const recovered = journal().recover(job, evidence, { retryNotStarted: true });
        if (["pending", "cancelled"].includes(recovered.state)) {
          backgroundClaims.delete(key);
          emit("background-no-input-recovered", { jobId: job.jobId, executionId: job.executionId });
        }
      } catch (error) { journal().noteError(job.jobId, error); }
    }
  }

  function backgroundExecution(record, job, authorization) {
    const binding = resolveBinding(job.projectId, job.conversationId);
    if (!binding || binding.sessionId !== job.ownerSessionId || bindingWorkers.get(bindingKey(job.projectId, job.conversationId)) !== record) throw new Error("OhMyGame durable background owner has not been safely restored into the selected game runtime");
    if (drainingBindings.has(bindingKey(job.projectId, job.conversationId)) || drainingOwners.has(binding.sessionId) || projectFences.has(job.projectId) || closingService || closeError) throw new Error("OhMyGame background target is draining or fenced");
    assertBackgroundInputAvailable(binding);
    if ([...record.executions.values()].some((entry) => entry.binding === binding && entry.running)) throw new Error("OhMyGame background claim must wait for existing Host conversation work");
    const request = record.admission.issueRequest(admissionOwner(record, binding.sessionId), { permissions: ["models.read", "conversations.read", "conversations.write", "conversations.finalize"], targets: [{ projectId: binding.projectId, conversationId: binding.conversationId }] });
    let finalization;
    try { finalization = record.admission.issueFinalization(request.ticket, admissionBinding(record, binding), { allowWrites: true, ttlMs: 3_600_000 }); }
    finally { request.finish("background-execution-derived"); }
    const ticket = randomBytes(32).toString("base64url");
    const execution = { binding, finalization, allowInput: true, turnId: job.turnId, job, authorization };
    record.executions.set(ticket, execution);
    const key = bindingKey(job.projectId, job.conversationId);
    const retained = record.finalizations.get(key) ?? [];
    retained.push({ writable: true, handle: finalization });
    record.finalizations.set(key, retained);
    backgroundClaims.set(key, { binding, job, record, ticket, execution });
    return { job, admission: ticket, finalization: finalization.ticket, ownerSessionId: binding.sessionId };
  }

  async function backgroundRpc(record, payload) {
    const { operation, args: selected = {} } = payload;
    if (["due", "claim", "release", "failed"].includes(operation)) {
      if (record !== current || record.ended) throw new Error("OhMyGame background Worker generation is unavailable");
      if (["due", "claim"].includes(operation) && (!schedulerEnabled || closingService || closeError)) {
        if (operation === "due") return [];
        throw new Error("OhMyGame background scheduler is disabled or closing");
      }
      if (operation === "due") {
        await recoverSettledBackgroundClaims(record);
        return journal().dueIds().filter((id) => journal().get(id).kind === selected.kind);
      }
      if (operation === "claim") {
        let job = journal().get(selected.jobId);
        if (!job || job.state !== "pending") return undefined;
        const permit = await authorizeJob(job, "prepare");
        if (record !== current || record.ended || !schedulerEnabled || closingService || closeError) return undefined;
        if (permit.deleted) { journal().markDeleted(job.jobId, permit.reason); return undefined; }
        permit.assertCurrent();
        job = journal().bindHostIdentity(job.jobId, permit);
        const claim = journal().prepare(job.jobId, { generation: String(record.workerId) });
        let granted;
        let lazyBg;
        try {
          const dispatchPermit = await authorizeJob(claim, "dispatch");
          if (dispatchPermit.deleted) { journal().markDeleted(job.jobId, dispatchPermit.reason); return undefined; }
          dispatchPermit.assertCurrent();
          if (record.lazyProjects) {
            lazyBg = await record.lazyProjects.openBackgroundJob({
              jobId: claim.jobId,
              executionId: claim.executionId,
              claimEpoch: claim.claimEpoch,
              ownerSessionId: claim.ownerSessionId,
              projectId: claim.projectId,
              conversationId: claim.conversationId,
              piSessionId: dispatchPermit.piSessionId,
              packageContentHash: dispatchPermit.packageContentHash,
            });
          }
          if (record !== current || record.ended || !schedulerEnabled || closingService || closeError) {
            throw new Error("OhMyGame background scheduler stopped before dispatch");
          }
          granted = backgroundExecution(record, claim, dispatchPermit);
          if (lazyBg) {
            granted = { ...granted, lazyScopeId: lazyBg.scopeId, lazyOwnerGeneration: lazyBg.ownerGeneration };
            const tracked = backgroundClaims.get(bindingKey(claim.projectId, claim.conversationId));
            if (tracked) tracked.lazyBg = lazyBg;
          }
          journal().dispatch(claim);
          emit("background-job-dispatched", { jobId: claim.jobId, executionId: claim.executionId, projectId: claim.projectId, conversationId: claim.conversationId });
          return granted;
        } catch (error) {
          await lazyBg?.release().catch(() => {});
          if (journal().get(claim.jobId)?.state === "prepared") {
            if (granted) { record.executions.delete(granted.admission); backgroundClaims.delete(bindingKey(claim.projectId, claim.conversationId)); }
            journal().defer(claim, error);
          }
          throw error;
        }
      }
      const job = journal().get(selected.jobId);
      if (!job) throw new Error("Unknown OhMyGame background job");
      const active = backgroundClaims.get(bindingKey(job.projectId, job.conversationId));
      if (operation === "release") {
        if (!active || active.record !== record || active.job.executionId !== selected.executionId || active.job.claimEpoch !== selected.claimEpoch || active.execution.inputConsumed || active.execution.running) throw new Error("OhMyGame background dispatch already entered Host input or changed claim");
        // Remove permission first. No delayed Worker continuation can consume
        // the old input after the journal becomes eligible for a later attempt.
        record.executions.delete(active.ticket);
        backgroundClaims.delete(bindingKey(job.projectId, job.conversationId));
        await active.lazyBg?.release().catch(() => {});
        return journal().releaseBeforeInput(active.job, selected.reason);
      }
      if (active && !active.execution.inputConsumed && !active.execution.running) {
        record.executions.delete(active.ticket);
        backgroundClaims.delete(bindingKey(job.projectId, job.conversationId));
        await active.lazyBg?.release().catch(() => {});
        journal().releaseBeforeInput(active.job, selected.reason);
      }
      journal().noteError(job.jobId, selected.reason);
      emit("background-job-retained", { jobId: job.jobId, error: selected.reason });
      return;
    }
    const binding = resolveBinding(selected.projectId, selected.conversationId);
    if (!binding) throw new Error("OhMyGame background operation has no exact active conversation binding");
    const execution = record.executions.get(payload.admission);
    const ticket = execution?.finalization.ticket ?? payload.admission;
    const read = ["list", "limitStatus", "limitsReported"].includes(operation);
    const final = operation === "limitChanged";
    return record.admission.run(ticket, { action: read ? "conversations.read" : final ? "conversations.finalize" : "conversations.write", projectId: binding.projectId, conversationId: binding.conversationId }, async (permit) => {
      if (permit.ownerSessionId !== binding.sessionId) throw new Error("OhMyGame background request owner differs from its binding");
      const jobs = () => {
        const result = [];
        let after = "";
        for (;;) {
          const page = journal().list({ ownerSessionId: binding.sessionId, projectId: binding.projectId, conversationId: binding.conversationId, after });
          result.push(...page);
          if (page.length < 100) return result;
          after = page.at(-1).jobId;
        }
      };
      if (operation === "list") return jobs().filter((job) => job.kind === selected.kind && !["accepted"].includes(job.state));
      if (operation === "cancel" || operation === "skipLimit") {
        const matching = operation === "cancel" ? [journal().get(selected.jobId)].filter(Boolean) : jobs().filter((job) => job.kind === "limit-resume");
        for (const job of matching) {
          if (job.ownerSessionId !== binding.sessionId || job.projectId !== binding.projectId || job.conversationId !== binding.conversationId) throw new Error("OhMyGame background cancellation targets another owner/conversation");
          journal().cancel(job.jobId);
          const active = backgroundClaims.get(bindingKey(job.projectId, job.conversationId));
          if (active?.job.jobId === job.jobId) await record.broker.abortBinding(job.projectId, job.conversationId);
        }
        return matching.length > 0;
      }
      if (operation === "limitStatus") {
        const job = jobs().find((job) => job.kind === "limit-resume");
        return job ? { at: job.at, state: job.state === "cancelled" ? "skipped" : "armed" } : undefined;
      }
      if (operation === "limitChanged") {
        if (!selected.limitReached) {
          for (const job of jobs()) if (job.kind === "limit-resume" && ["pending", "missed", "prepared"].includes(job.state)) journal().cancel(job.jobId);
          return;
        }
        if (typeof resolveBackgroundLimit !== "function" || !selected.sourceTurnId) throw new Error("OhMyGame Host authoritative quota evidence is unavailable; automatic continuation was not armed");
        const evidence = await resolveBackgroundLimit({ binding, sourceTurnId: selected.sourceTurnId });
        if (!evidence?.enabled) return;
        if (!Number.isSafeInteger(evidence.resetAt) || !/^sha256:[0-9a-f]{64}$/u.test(evidence.evidenceHash) || typeof evidence.account !== "string") throw new Error("Invalid Host quota reset evidence");
        const jobId = `limit-${createHash("sha256").update(JSON.stringify([binding.sessionId, binding.projectId, binding.conversationId, selected.sourceTurnId, evidence.account, evidence.resetAt])).digest("hex")}`;
        const input = { jobId, kind: "limit-resume", ownerSessionId: binding.sessionId, projectId: binding.projectId, conversationId: binding.conversationId, prompt: LIMIT_RESUME_PROMPT, at: evidence.resetAt, source: { sourceTurnId: selected.sourceTurnId, account: evidence.account, resetAt: evidence.resetAt, evidenceHash: evidence.evidenceHash } };
        const authorization = await authorizeJob(input, "schedule-limit");
        if (authorization.deleted) return;
        authorization.assertCurrent();
        return journal().create({ ...input, piSessionId: authorization.piSessionId, packageContentHash: authorization.packageContentHash, authorizationRevision: authorization.authorizationRevision });
      }
      if (operation !== "schedule" || execution || permit.admissionKind !== "request") throw new Error("OhMyGame background scheduling requires its original authenticated HTTP request");
      const input = { ownerSessionId: binding.sessionId, projectId: binding.projectId, conversationId: binding.conversationId, prompt: selected.prompt, at: selected.at };
      const authorization = await authorizeJob(input, "schedule");
      if (authorization.deleted) throw new Error("OhMyGame background target was authoritatively deleted");
      permit.assertCurrent(); authorization.assertCurrent();
      return journal().create({ ...input, piSessionId: authorization.piSessionId, packageContentHash: authorization.packageContentHash, authorizationRevision: authorization.authorizationRevision });
    });
  }

  async function admittedSynchronous(record, method, args) {
    if (method === "integrity.lookup") return invokeSynchronous(method, args, { activeSessionIds: [] });
    if (method === "session") return record.broker.invokeSynchronous(method, args);
    const payload = args[0];
    if (args.length !== 1 || !payload || typeof payload !== "object") throw new Error("Invalid admitted OhMyGame RPC envelope");
    if (method === "background") return backgroundRpc(record, payload);
    if (method === "admission.bindTurn" || method === "admission.queueStarted") {
      const binding = resolveBinding(payload.projectId, payload.conversationId);
      const execution = executionFor(record, payload.admission, binding);
      return record.admission.run(execution.finalization.ticket, { action: "conversations.read", projectId: binding.projectId, conversationId: binding.conversationId }, () => {
        if (typeof payload.turnId !== "string" || !payload.turnId || payload.turnId.length > 256) throw new Error("Invalid OhMyGame accepted turn identity");
        if (method === "admission.bindTurn") {
          if (execution.turnId && execution.turnId !== payload.turnId) throw new Error("OhMyGame work admission is already bound to another turn");
          execution.turnId = payload.turnId;
          emit("turn-admission-bound", { projectId: binding.projectId, conversationId: binding.conversationId, turnId: execution.turnId });
        } else {
          const entry = record.queues.get(bindingKey(binding.projectId, binding.conversationId))?.entries.get(payload.turnId);
          if (!entry || entry.execution !== execution || entry.state !== "pending") throw new Error("OhMyGame queued turn has no admitted pending identity");
          entry.state = "started";
          emit("queued-input-consumed", { projectId: binding.projectId, conversationId: binding.conversationId, turnId: payload.turnId });
        }
        return { ownerSessionId: binding.sessionId };
      });
    }
    if (typeof invokeSynchronous !== "function") throw new Error(`OhMyGame Host operation is not configured: ${method}`);
    const claim = method === "integrity.authorizeExternal"
      ? { action: "conversations.read", projectId: payload.projectId, conversationId: payload.conversationId }
      : describeSynchronousAdmission(method, payload);
    if (method === "integrity.authorizeExternal" && !claim.projectId) throw new Error("OhMyGame external module verification requires an authenticated project target");
    const execution = record.executions.get(payload.admission);
    const dispatch = (permit, kind) => {
      const work = () => invokeSynchronous(method, args, { ...hostContext(permit, kind), action: claim.action });
      return record.maintenance && method === "conversations" && ["conversations.write", "conversations.finalize"].includes(claim.action)
        ? record.maintenance.withReferenceMutation(claim.projectId, work) : work();
    };
    if (!execution) return record.admission.run(payload.admission, claim, async (permit) => {
      const result = await dispatch(permit);
      if (method === "conversations" && ["create", "branch"].includes(payload.operation) && result?.summary?.id) {
        registerSessionBinding({ sessionId: permit.ownerSessionId, projectId: claim.projectId, conversationId: result.summary.id });
        const binding = resolveBinding(claim.projectId, result.summary.id);
        // Creation itself is Host-authorized. Its returned identity extends only
        // this creating request, never a Worker-supplied conversation claim.
        if (payload.operation === "create") record.admission.admitCreatedConversation(payload.admission, admissionBinding(record, binding));
      }
      return result;
    });
    executionFor(record, payload.admission, resolveBinding(claim.projectId, claim.conversationId));
    const final = claim.action === "conversations.finalize";
    const turnMetadata = method === "conversations" && payload.operation === "manager" && payload.args[2] === "appendCustomEntry"
      && ["ohmygame-user-prompt", "ohmygame-plan", "ohmygame-approval"].includes(payload.args[3]);
    if (!["models.read", "conversations.read"].includes(claim.action) && !final && !turnMetadata) throw new Error("OhMyGame accepted work cannot mutate fresh conversation settings");
    if (drainingBindings.has(bindingKey(claim.projectId, claim.conversationId)) && !final && claim.action !== "conversations.read") throw new Error("OhMyGame draining turn permits only existing durable closure");
    return record.admission.run(execution.finalization.ticket, { ...claim, action: final ? claim.action : "conversations.read" }, async (permit) => {
      const result = await dispatch(permit, final || drainingBindings.has(bindingKey(claim.projectId, claim.conversationId)) ? "finalization" : "execution");
      if (method === "conversations" && payload.operation === "manager" && payload.args[2] === "appendCustomEntry" && payload.args[3] === "ohmygame-turn-end") completeBackgroundTurn(execution, execution.binding);
      return result;
    });
  }

  async function forwardAdmitted(record, sessionId, request, rawPath, { signal, queryIsOriginal = false, authorizedProjectIds = [], deletionReceipt, onComplete = () => {} } = {}) {
    const path = canonicalGatewayPath(rawPath, sessionId, { queryIsOriginal });
    const plan = describeGatewayAdmission(request.method, path, authorizedProjectIds);
    const fence = plan.projectId && projectFences.get(plan.projectId);
    if (plan.conversationId && request.method === "POST" && /\/(?:turns|revise-last|plan\/approve|compact)$/u.test(new URL(path, "http://ohmygame.invalid").pathname)) assertBackgroundInputAvailable({ sessionId, projectId: plan.projectId, conversationId: plan.conversationId });
    if (fence) {
      if (fence.handle !== deletionReceipt || fence.record !== record || request.method !== "DELETE" || new URL(path, "http://ohmygame.invalid").pathname !== `/projects/${encodeURIComponent(plan.projectId)}`) throw new Error("OhMyGame project is fenced for Host-owned deletion");
      plan.permissions = [];
    }
    const admission = record.admission.issueRequest(admissionOwner(record, sessionId), { permissions: plan.permissions, targets: plan.targets, signal: request.signal });
    const renewal = setInterval(() => {
      try { admission.renew(); }
      catch (error) { admission.finish("Host-renewal-denied"); emit("request-admission-renewal-failed", { sessionId, error: error.message }); }
    }, 60_000);
    renewal.unref();
    admission.signal.addEventListener("abort", () => clearInterval(renewal), { once: true });
    const mediaAdmission = plan.backgroundMediaJob
      ? record.admission.issueRequest(admissionOwner(record, sessionId), { permissions: ["models.read"], targets: plan.targets, ttlMs: 900_000 })
      : undefined;
    let finalization;
    let executionTicket;
    let lazyRequest;
    try {
    if (plan.conversationId) {
      const binding = resolveBinding(plan.projectId, plan.conversationId);
      if (!binding || binding.sessionId !== sessionId) { admission.finish("binding-denied"); mediaAdmission?.finish("binding-denied"); throw new Error("OhMyGame gateway conversation has no matching owner binding"); }
      const handle = admissionBinding(record, binding);
      const key = bindingKey(binding.projectId, binding.conversationId);
      let retained = record.finalizations.get(key);
      if (!retained) { retained = []; record.finalizations.set(key, retained); }
      const writable = plan.permissions.includes("conversations.write");
      let selected = retained.find((item) => item.writable === writable);
      if (!selected) {
        selected = { writable, handle: record.admission.issueFinalization(admission.ticket, handle, { allowWrites: writable, ttlMs: 3_600_000 }) };
        retained.push(selected);
      } else record.admission.renewFinalization(selected.handle, { ttlMs: 3_600_000 });
      finalization = selected.handle.ticket;
      if (plan.execution) {
        executionTicket = randomBytes(32).toString("base64url");
        const pathname = new URL(path, "http://ohmygame.invalid").pathname;
        record.executions.set(executionTicket, { binding, finalization: selected.handle, allowInput: request.method === "POST" && /\/(?:turns|revise-last|plan\/approve)$/u.test(pathname), allowCompact: request.method === "POST" && /\/compact$/u.test(pathname), allowQueue: /\/queue\/[^/]+(?:\/steer)?$/u.test(pathname) });
      }
    }
      const combinedSignal = signal ? AbortSignal.any([signal, admission.signal]) : admission.signal;
      if (record.lazyProjects) {
        lazyRequest = await record.lazyProjects.openHttpRequest({
          sessionId,
          request,
          path,
          signal: combinedSignal,
          deletionFence: fence,
        });
      }
      const response = await forwardOhMyGameRequest(request, path, { port: record.port, token: record.token, hostSessionId: sessionId, queryIsOriginal: true,
        admission: admission.ticket, finalization, execution: executionTicket, mediaAdmission: mediaAdmission?.ticket, lazyScopeId: lazyRequest?.scopeId, signal: combinedSignal,
        onComplete: () => {
          admission.finish("upstream-response-closed");
          void lazyRequest?.completeOutput().catch((err) => emit("lazy-request-output-close-failed", { error: err.message }));
          onComplete();
        } });
      if (mediaAdmission && response.status !== 202) mediaAdmission.finish("media-job-not-accepted");
      return bindAdmissionResponse(response, admission);
    } catch (error) {
      admission.finish("gateway-failed");
      mediaAdmission?.finish("gateway-failed");
      await lazyRequest?.completeOutput().catch(() => {});
      onComplete();
      throw error;
    }
  }

  function registerSessionBinding({ sessionId, projectId, conversationId }) {
    if (closingService || closeError) throw new Error("OhMyGame service shutdown cannot register new conversation work");
    if (!sessionActive(sessionId)) throw new Error("OhMyGame Host session has no active game-mode lease");
    if (drainingOwners.has(sessionId)) throw new Error("OhMyGame owner is draining and cannot bind another conversation");
    if (![projectId, conversationId].every((id) => typeof id === "string" && id.trim())) throw new TypeError("OhMyGame binding requires project and conversation IDs");
    if (projectFences.has(projectId)) throw new Error("OhMyGame project is fenced and cannot bind another conversation");
    const key = bindingKey(projectId, conversationId);
    const previous = bindings.get(key);
    if (previous) {
      if (previous.sessionId !== sessionId || bindingWorkers.get(key) !== current) throw new Error("OhMyGame conversation already has another Host binding");
      return bindingUnregisters.get(key);
    }
    const binding = Object.freeze({ sessionId, projectId, conversationId });
    bindings.set(key, binding);
    bindingWorkers.set(key, current);
    if (current) admissionBinding(current, binding);
    emit("session-bound", binding);
    const unregister = () => {
      const work = async () => {
        if (bindings.get(key) !== binding) return;
        await drainBindings([binding], "session-unbound");
        emit("session-unbound", binding);
      };
      const queued = leaseMutation.then(work, work);
      leaseMutation = queued.catch(() => {});
      return queued;
    };
    bindingUnregisters.set(key, unregister);
    return unregister;
  }

  function beginProjectDeletion({ projectId, reason = "Host-project-deletion" }) {
    if (!/^[A-Za-z0-9_-]{1,128}$/u.test(projectId)) throw new Error("Invalid OhMyGame project deletion identity");
    const previous = projectFences.get(projectId);
    if (previous) return previous.handle;
    const record = current;
    if (!record?.ready || record.ended || disposed || !leases.size) throw new Error("OhMyGame project deletion requires a live explicitly selected game runtime");
    const maintenanceId = `project-delete-${randomUUID()}`;
    const leaseId = randomUUID();
    const handle = Object.freeze({ projectId, workerId: record.workerId, receiptId: randomUUID() });
    const fence = { handle, projectId, record, maintenanceId, leaseId, reason, phase: "fenced", owners: new Map(), ownerTargets: new Map() };
    projectFences.set(projectId, fence);
    projectReceipts.set(handle, fence);
    if (record.maintenance) fence.checkpointFence = record.maintenance.fenceProject(projectId);
    record.lazyProjects?.notifyRevoke({ projectId });
    leases.set(leaseId, { sessionId: maintenanceId, async release() { leases.delete(leaseId); if (!leases.size) await stop("project-deletion-maintenance-ended"); } });
    record.admission.beginProjectDrain(projectId);
    emit("project-admission-fenced", { projectId, reason });
    return handle;
  }

  function projectFenceFor(receipt) {
    const fence = projectReceipts.get(receipt);
    if (!fence || projectFences.get(fence.projectId) !== fence || fence.record !== current || fence.record.ended) throw new Error("OhMyGame project deletion receipt belongs to an unavailable worker generation");
    return fence;
  }

  function drainProject({ sessionId, projectId, receipt, reason = "Host-project-deletion" }) {
    const handle = receipt ?? beginProjectDeletion({ projectId, reason });
    const work = async () => {
      const fence = projectFenceFor(handle);
      if (fence.projectId !== projectId) throw new Error("OhMyGame project drain receipt has another project identity");
      if (fence.owners.has(sessionId)) return fence.owners.get(sessionId);
      await fence.record.admission.settleProjectRequests(projectId);
      if (fence.checkpointFence) await fence.record.maintenance.waitForProjectDrain(fence.checkpointFence);
      const selected = [...bindings.values()].filter((binding) => binding.sessionId === sessionId && binding.projectId === projectId);
      if (!fence.ownerTargets.has(sessionId)) fence.ownerTargets.set(sessionId, new Set());
      for (const binding of selected) fence.ownerTargets.get(sessionId).add(binding.conversationId);
      try {
        await fence.record.playtest?.releaseOwnerDesktop(sessionId, projectId);
        await drainBindings(selected, reason);
        const result = Object.freeze({ receipt: handle, ownerSessionId: sessionId, projectId, conversationIds: Object.freeze([...fence.ownerTargets.get(sessionId)]) });
        fence.owners.set(sessionId, result);
        fence.phase = "drained";
        fence.error = undefined;
        return result;
      } catch (error) { fence.phase = "failed"; fence.error = error.message; throw error; }
    };
    const queued = leaseMutation.then(work, work);
    leaseMutation = queued.catch(() => {});
    return queued;
  }

  async function projectRecord(fence) {
    const directory = path.join(fence.record.dataDirectory, "projects", fence.projectId);
    const file = path.join(directory, "project.json");
    try {
      const [folder, entry] = await Promise.all([lstat(directory), lstat(file)]);
      if (!folder.isDirectory() || folder.isSymbolicLink() || !entry.isFile() || entry.isSymbolicLink()) throw new Error("OhMyGame deletion project record must remain unlinked managed storage");
      const bytes = await readFile(file);
      const project = JSON.parse(bytes.toString("utf8"));
      if (project.id !== fence.projectId) throw new Error("OhMyGame deletion project record changed identity");
      return { path: file, contentHash: createHash("sha256").update(bytes).digest("hex") };
    } catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
  }

  function deleteProject(receipt, { keep = false } = {}) {
    const work = async () => {
      const fence = projectFenceFor(receipt);
      if (fence.result) return fence.result;
      await fence.record.admission.settleProjectRequests(fence.projectId);
      if (fence.checkpointFence) await fence.record.maintenance.waitForProjectDrain(fence.checkpointFence);
      if ([...bindings.values()].some((binding) => binding.projectId === fence.projectId)) throw new Error("OhMyGame project deletion still has undrained owner bindings");
      const before = await projectRecord(fence);
      if (!before) throw new Error("OhMyGame project deletion HTTP success is unconfirmed; its managed record is already absent and the Host receipt remains fenced");
      fence.dispatched = true;
      const endpoint = `/projects/${encodeURIComponent(fence.projectId)}${keep ? "?keep=1" : ""}`;
      const response = await forwardAdmitted(fence.record, fence.maintenanceId, new Request(`http://ohmygame.invalid${endpoint}`, { method: "DELETE" }), endpoint, { queryIsOriginal: true, deletionReceipt: receipt });
      const body = await response.text();
      if (response.status < 200 || response.status >= 300) throw new Error(`OhMyGame project deletion HTTP failed (${response.status}): ${body.slice(0, 1024)}`);
      if (await projectRecord(fence)) throw new Error("OhMyGame project deletion returned success while its managed record still exists");
      fence.phase = "deleted";
      fence.result = Object.freeze({ projectId: fence.projectId, httpStatus: response.status, body, projectRecordAbsent: true, originalRecordHash: before.contentHash });
      emit("project-deletion-confirmed", { projectId: fence.projectId, httpStatus: response.status });
      return fence.result;
    };
    const queued = leaseMutation.then(work, work);
    leaseMutation = queued.catch(() => {});
    return queued;
  }

  async function releaseProjectFence(receipt, event) {
    const prior = projectReceipts.get(receipt);
    if (prior?.releaseError) throw prior.releaseError;
    if (prior?.released) return;
    const fence = projectFenceFor(receipt);
    if ([...bindings.values()].some((binding) => binding.projectId === fence.projectId && drainingBindings.has(bindingKey(binding.projectId, binding.conversationId)))) throw new Error("OhMyGame project still has unconfirmed durable closure");
    await fence.record.admission.settleProjectRequests(fence.projectId);
    if (fence.checkpointFence) { await fence.record.maintenance.waitForProjectDrain(fence.checkpointFence); fence.record.maintenance.resumeProject(fence.checkpointFence); }
    fence.record.admission.resumeProject(fence.projectId);
    projectFences.delete(fence.projectId);
    leases.delete(fence.leaseId);
    const owner = fence.record.admissionOwners.get(fence.maintenanceId);
    if (owner) {
      fence.record.admission.beginOwnerDrain(owner);
      await fence.record.admission.settleOwner(owner);
      fence.record.admission.closeOwner(owner);
      fence.record.admissionOwners.delete(fence.maintenanceId);
    }
    fence.released = true;
    emit(event, { projectId: fence.projectId });
    if (!leases.size) {
      try { await stop("project-deletion-maintenance-ended"); }
      catch (error) { fence.releaseError = error; throw error; }
    }
  }

  function restoreProjectAdmission(receipt) {
    const work = async () => {
      const fence = projectReceipts.get(receipt);
      await releaseProjectFence(receipt, "project-admission-restored");
      if (fence?.projectId) fence.record?.lazyProjects?.notifyRevoke({ restoreProjectId: fence.projectId });
    };
    const queued = leaseMutation.then(work, work);
    leaseMutation = queued.catch(() => {});
    return queued;
  }

  function completeProjectDeletion(receipt) {
    const work = async () => {
      const fence = projectReceipts.get(receipt);
      if (!fence?.result?.projectRecordAbsent) throw new Error("OhMyGame project deletion has no confirmed HTTP and filesystem receipt");
      await releaseProjectFence(receipt, "project-deletion-admission-completed");
      return fence.result;
    };
    const queued = leaseMutation.then(work, work);
    leaseMutation = queued.catch(() => {});
    return queued;
  }

  async function start() {
    if (stopping) await stopping;
    if (disposed) throw new Error("OhMyGame service is closed");
    if (closingService || closeError) throw new Error("OhMyGame service shutdown is pending or unconfirmed; retry close after recovery");
    if (fencedError) throw fencedError;
    if (current?.ready && !current.ended) return current;
    if (current?.ended) {
      // An exit event precedes async Host broker disposal. Do not create a
      // replacement writer while the old session's cleanup is unconfirmed.
      const previous = current;
      await timeout(previous.exited, shutdownTimeoutMs, "Previous OhMyGame worker exited but Host session cleanup is still unconfirmed");
      if (previous.failure) throw previous.failure;
      if (current === previous) current = undefined;
    }
    if (starting) return starting;
    starting = (async () => {
      phase = "starting";
      emit("starting");
      try {
        const realSource = await realpath(source);
        const executionSource = preservePackageSymlinks ? source : realSource;
        await stat(path.join(realSource, "dist", "daemon", "app.js"));
        await mkdir(data, { recursive: true });
        const realData = await realpath(data);
        if (inside(realSource, realData) || inside(realData, realSource)) throw new Error("OhMyGame mode-data resolves inside its immutable package");
        const environment = daemonEnvironment(realData);
        if (!environment.GODOT_PATH) {
          const detectedGodot = await detectHostGodot(process.env);
          if (detectedGodot) environment.GODOT_PATH = detectedGodot;
        }
        for (const directory of [environment.HOME, environment.APPDATA, environment.LOCALAPPDATA, environment.TEMP]) {
          await mkdir(directory, { recursive: true });
        }
        await linkHostGodotExportTemplates(environment.APPDATA, process.env);
        if (!leases.size || disposed) throw new Error("OhMyGame startup was cancelled");
        const { port1, port2 } = new MessageChannel();
        const child = new Worker(workerEntrypoint ?? new URL("./daemon-worker.mjs", import.meta.url), {
          env: environment,
          execArgv: preservePackageSymlinks ? ["--preserve-symlinks"] : [],
          stdout: true,
          stderr: true,
          workerData: { ...workerBootstrapData, syncPort: port2 },
          transferList: [port2],
        });
        const channel = workerChannel(child);
        const record = { child, channel, childPids: new Set(), workerId: child.threadId, dataDirectory: realData, ended: false, token: randomBytes(32).toString("base64url"), ready: false, requests: new Set(), lifecyclePending: new Map(), failure: undefined };
        record.admission = createRequestAdmissionAuthority({ drainTimeoutMs: Math.min(shutdownTimeoutMs, 60_000), logger: (entry) => emit(entry.event, entry) });
        record.admissionOwners = new Map();
        record.admissionBindings = new Map();
        record.finalizations = new Map();
        record.executions = new Map();
        record.queues = new Map();
        if (projectMaintenance) record.maintenance = createProjectMaintenanceAuthority({
          workerGeneration: String(record.workerId), packageContentHash: projectMaintenance.packageContentHash,
          drainTimeoutMs: Math.min(shutdownTimeoutMs, 60_000), logger: (entry) => emit(entry.event, entry),
          async authorizeProject(request) {
            const assertCoverage = () => {
              if (record !== current || record.ended || projectMaintenance.assertWriterCoverage({ projectId: request.projectId, workerGeneration: String(record.workerId) })?.then) throw new Error("OhMyGame project maintenance writer coverage is unavailable or asynchronous");
            };
            assertCoverage();
            const result = await projectMaintenance.authorizeProject(request);
            // Let the authority retain even a malformed acquired lease before
            // validating it, so a rejected grant cannot lose its release path.
            if (!result || typeof result.assertCurrent !== "function") return result;
            const original = result.assertCurrent;
            return { ...result, assertCurrent() { assertCoverage(); if (original()?.then) throw new Error("OhMyGame maintenance project assertion must be synchronous"); } };
          },
          writeReceipt: projectMaintenance.writeReceipt,
        });
        if (record.maintenance) {
          let unresolved = [];
          let journalExists = false;
          try { lstatSync(path.join(realData, BACKGROUND_JOURNAL_FILE)); journalExists = true; }
          catch (err) { if (err.code !== "ENOENT") throw err; }
          if (journalExists) {
            if (jobJournal) {
              let after = "";
              for (;;) {
                const page = jobJournal.listUnresolvedMaintenanceReceipts({ after, limit: 100 });
                unresolved.push(...page);
                if (page.length < 100) break;
                after = page.at(-1).claimId;
              }
            } else {
              const startupReader = openBackgroundJobJournal(realData, { readOnly: true });
              try {
                let after = "";
                for (;;) {
                  const page = startupReader.listUnresolvedMaintenanceReceipts({ after, limit: 100 });
                  unresolved.push(...page);
                  if (page.length < 100) break;
                  after = page.at(-1).claimId;
                }
              } finally { startupReader.close(); }
            }
          }
          for (const receipt of unresolved) {
            const restored = record.maintenance.restoreProjectFence(receipt, (row) => row?.durable === true && typeof row.receiptId === "string");
            if (typeof projectMaintenance.resolveStartupReceipt === "function") {
              try {
                await record.maintenance.resolveRestoredFence(restored, (row) => projectMaintenance.resolveStartupReceipt(row));
              } catch (recoveryError) {
                emit("maintenance-restart-fence-retained", { projectId: receipt.projectId, claimId: receipt.claimId, error: recoveryError.message });
              }
            }
          }
        }
        record.maintenanceTransport = attachParentProjectMaintenance(channel, { authority: record.maintenance, logger: (entry) => emit(entry.event, entry),
          async begin(message) {
            const binding = resolveBinding(message.projectId, message.conversationId);
            const execution = executionFor(record, message.admission, binding);
            if (!execution.inputConsumed || execution.turnId !== message.turnId || !["prompt", "followUp", "steer"].includes(execution.sourceOperation)) throw new Error("Checkpoint maintenance source is not an exact previously consumed Host input");
            if (projectFences.has(binding.projectId)) throw new Error("Checkpoint maintenance cannot start after project deletion admission was fenced");
            return record.admission.run(execution.finalization.ticket, { action: "conversations.finalize", projectId: binding.projectId, conversationId: binding.conversationId }, async (permit) => {
              const proof = await projectMaintenance.proveCompletedRun({ binding, turnId: execution.turnId, session: execution.sourceSession, context: hostContext(permit, "finalization") });
              if (!proof || typeof proof.proofId !== "string" || !proof.proofId || typeof proof.assertCurrent !== "function") throw new Error("Host did not prove this exact run's durable checkpoint and turn-end completion");
              const assertCurrent = () => {
                permit.assertCurrent();
                if (record !== current || record.ended || resolveBinding(binding.projectId, binding.conversationId) !== binding) throw new Error("Checkpoint maintenance completed-run binding changed");
                if (proof.assertCurrent()?.then) throw new Error("Host completed-run assertion must be synchronous");
              };
              if (!execution.maintenanceRun) {
                execution.maintenanceRun = record.maintenance.registerRun({ ownerSessionId: binding.sessionId, projectId: binding.projectId, conversationId: binding.conversationId, turnId: execution.turnId, assertCurrent });
                record.maintenance.completeRun(execution.maintenanceRun, { status: "completed" });
              }
              return record.maintenance.begin(execution.maintenanceRun);
            });
          },
        });
        record.finalizationRenewal = setInterval(() => {
          for (const [key, retained] of record.finalizations) {
            const active = drainingBindings.has(key) || [...record.executions.values()].some((execution) => execution.running && bindingKey(execution.binding.projectId, execution.binding.conversationId) === key);
            if (!active) continue;
            for (const selected of retained) if (selected.handle.expiresAt - Date.now() < 300_000) {
              try { record.admission.renewFinalization(selected.handle, { ttlMs: 3_600_000 }); }
              catch (error) { emit("finalization-admission-renewal-failed", { error: error.message }); }
            }
          }
        }, 60_000);
        record.finalizationRenewal.unref();
        if (frontendRoot) {
          record.playtest = attachHostPlaytest(channel, {
            resolveBinding,
            resolveExternalBinding: resolveExternalPlaytestBinding,
            ...(typeof resolvePluginPlaytestProject === "function" ? {
              async resolvePluginProject(folder) {
                const target = await resolvePluginPlaytestProject(folder);
                if (!sessionActive(target.sessionId) || drainingOwners.has(target.sessionId) || projectFences.has(target.projectId)) {
                  throw new Error("OhMyGame plugin playtest project is draining");
                }
                return target;
              },
            } : {}),
            authorizeDesktopProject,
            isBindingDraining: (binding) => drainingBindings.has(bindingKey(binding.projectId, binding.conversationId)),
            authorizeBinding: authorizePlaytestBinding,
            assertProject: (scope, project) => assertPlaytestProject({ sessionId: scope.ownerSessionId, projectId: scope.projectId, conversationId: scope.conversationId }, project),
            sourceRoot: executionSource, frontendRoot: path.resolve(frontendRoot), temporaryRoot: path.join(realData, "playtest"), environment,
            ...(startPlaytestHelper ? { startHelper: startPlaytestHelper } : {}),
            async gateway(scope, request, rawPath) {
              if (record.ended || !record.port || !record.token) throw new Error("OhMyGame game-use gateway binding is unavailable");
              if (scope.conversationId === "__desktop__" || scope.conversationId.startsWith("external:") || scope.conversationId.startsWith("plugin:")) {
                if (!sessionActive(scope.ownerSessionId) || drainingOwners.has(scope.ownerSessionId) || typeof authorizeDesktopProject !== "function" || await authorizeDesktopProject(scope.ownerSessionId, scope.projectId) !== true) {
                  throw new Error("OhMyGame desktop helper gateway binding is unavailable");
                }
              } else {
                const binding = resolveBinding(scope.projectId, scope.conversationId);
                if (!binding || binding.sessionId !== scope.ownerSessionId) throw new Error("OhMyGame game-use gateway binding is unavailable");
              }
              const projectPath = `/projects/${encodeURIComponent(scope.projectId)}`;
              if (!(request.method === "GET" && rawPath === projectPath)
                && !(request.method === "POST" && rawPath.startsWith("/library/assets/upload?"))) throw new Error("OhMyGame game-use gateway route is not allowed");
              return forwardAdmitted(record, scope.ownerSessionId, request, rawPath, { queryIsOriginal: true, authorizedProjectIds: [scope.projectId] });
            },
            onDisconnect(error) {
              fencedError ??= error;
              lastError = fencedError.message;
              emit("playtest-disconnected", { error: error.message });
            },
            logger: (entry) => emit(entry.event, entry),
          });
        }
        const capabilityOwners = new Map();
        record.capabilities = attachHostCapabilities(channel, {
          validate(id) {
            const binding = capabilityOwners.get(id);
            if (!binding || resolveBinding(binding.projectId, binding.conversationId) !== binding) throw new Error("OhMyGame project capability binding is unavailable");
          },
        });
        const executeCapability = record.capabilities.execute;
        record.capabilities.execute = (id, ...args) => {
          const binding = capabilityOwners.get(id);
          if (binding && drainingBindings.has(bindingKey(binding.projectId, binding.conversationId))) throw new Error("OhMyGame project capability is draining and cannot start another tool");
          return executeCapability(id, ...args);
        };
        const createBoundSession = typeof createSession === "function" ? async (request) => {
          let binding;
          if (request.capabilityDescriptor) {
            binding = resolveBinding(request.projectId, request.conversationId);
            if (!binding) throw new Error("OhMyGame project capability has no Host binding");
            capabilityOwners.set(request.capabilityDescriptor.id, binding);
          }
          try { return await createSession({ ...request, capabilityClient: record.capabilities }); }
          catch (error) {
            if (binding && capabilityOwners.get(request.capabilityDescriptor.id) === binding) capabilityOwners.delete(request.capabilityDescriptor.id);
            throw error;
          }
        } : undefined;
        record.broker = attachParentSessionBroker(channel, { createSession: createBoundSession, resolveBinding,
          authorizeOperation: (message, binding, invoke, session) => authorizeSession(record, message, binding, invoke, session),
          isBindingDraining: (binding) => drainingBindings.has(bindingKey(binding.projectId, binding.conversationId)),
          onDisposed(binding, descriptor) { if (descriptor && capabilityOwners.get(descriptor.id) === binding) capabilityOwners.delete(descriptor.id); },
          logger: (entry) => emit(entry.event, entry) });
        if (modelExecution) {
          record.modelExecution = attachHostModelExecution(channel, {
            authorize: (ticket, claim, operation) => record.admission.run(ticket, claim, (permit) => operation(hostContext(permit))),
            ...modelExecution,
            logger: (entry) => emit(entry.event, entry),
          });
        }
        if (lazyProjects) {
          record.lazyProjects = attachHostLazyProjectAuthority(channel, {
            openRequestScope: ({ sessionId, request, path, signal }) => lazyProjects.openRequest({ sessionId, request, path, signal }),
            openBackgroundScope: (job) => lazyProjects.openBackground(job),
            async openDeletionScope(fence) {
              if (fence.record !== record || record.ended || projectFences.get(fence.projectId) !== fence) {
                throw new Error("OhMyGame project deletion fence is no longer active");
              }
              const storagePath = path.join(record.dataDirectory, "projects", fence.projectId);
              const file = path.join(storagePath, "project.json");
              const [folder, entry] = await Promise.all([lstat(storagePath), lstat(file)]);
              if (!folder.isDirectory() || folder.isSymbolicLink() || !entry.isFile() || entry.isSymbolicLink()) {
                throw new Error("OhMyGame deletion project record must remain unlinked managed storage");
              }
              const parsed = JSON.parse(await readFile(file, "utf8"));
              if (!parsed || typeof parsed !== "object" || parsed.id !== fence.projectId) {
                throw new Error("OhMyGame deletion project record identity mismatch");
              }
              const workspacePath = typeof parsed.workspacePath === "string" ? parsed.workspacePath : path.join(storagePath, "workspace");
              const target = Object.freeze({ id: fence.projectId, storagePath, workspacePath, record: Object.freeze(parsed) });
              return {
                lease: { async handlerFinished() {}, async outputFinished() {} },
                rpc: {
                  async dispatch(msg) {
                    if (fence.record !== record || record.ended) throw new Error("Deletion worker exited");
                    switch (msg?.operation) {
                      case "plan-request": return {
                        plan: { hydrate: [fence.projectId] },
                        visibleProjects: [fence.projectId],
                        ownerGeneration: "host-deletion",
                        isHostDeletion: true,
                      };
                      case "assert":
                      case "assert-project":
                      case "finish-project": return { current: true, finished: true, isHostDeletion: true };
                      case "list-projects": return { projectIds: [fence.projectId] };
                      case "begin-project":
                        if (msg.projectId !== fence.projectId) throw new Error("Deletion scope cannot hydrate another project");
                        return { operationId: `del-${randomUUID()}`, target, isHostDeletion: true };
                      default: throw new Error(`Unsupported Host deletion lazy operation: ${msg?.operation}`);
                    }
                  },
                  async closeAfterVerifiedWorkerExit() {},
                },
              };
            },
            async openTurnScope(turnContext) {
              if (turnContext?.externalJob === true) {
                return lazyProjects.openExternalJobScope({
                  ownerSessionId: turnContext.ownerSessionId,
                  projectId: turnContext.projectId,
                });
              }
              const targetBinding = resolveBinding(turnContext?.binding?.projectId, turnContext?.binding?.conversationId);
              if (!targetBinding || !turnContext?.admission) return undefined;
              const exec = record.executions.get(turnContext.admission);
              if (exec) {
                executionFor(record, turnContext.admission, targetBinding);
              } else {
                await record.admission.run(turnContext.admission, {
                  action: "conversations.read",
                  projectId: targetBinding.projectId,
                  conversationId: targetBinding.conversationId,
                }, () => true);
              }
              return lazyProjects.openTurnScope({
                ownerSessionId: targetBinding.sessionId,
                projectId: targetBinding.projectId,
              });
            },
            logger: (entry) => emit(entry.event, entry),
          });
        }
        record.sync = createSynchronousRpcServer(port1, (method, args) => admittedSynchronous(record, method, args));
        const privateToken = record.token;
        current = record;
        record.exited = new Promise((resolve) => child.once("exit", async (code) => {
          record.ended = true;
          try { await timeout(record.maintenanceTransport.disconnect(), shutdownTimeoutMs, "Checkpoint maintenance cleanup is unconfirmed after Worker exit"); }
          catch (error) { record.failure = error; emit("maintenance-cleanup-unconfirmed", { error: error.message }); }
          schedulerEnabled = false;
          clearInterval(record.finalizationRenewal);
          record.sync.close();
          record.token = undefined;
          if (!record.closedReceipt || record.forced) {
            for (const pid of record.childPids) {
              if (process.platform === "win32") {
                try { spawnProcess("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).unref(); } catch {}
              } else {
                try { process.kill(pid, "SIGKILL"); } catch {}
              }
            }
            record.childPids.clear();
          }
          if (!record.closedReceipt) {
            fencedError ??= new Error("OhMyGame worker exited without a confirmed graceful close; plugin subprocess cleanup is unconfirmed and automatic restart is fenced");
            lastError = fencedError.message;
            emit("unexpected-exit-fenced", { workerId: record.workerId, code });
          }
          for (const pending of record.lifecyclePending.values()) pending.reject(new Error("OhMyGame worker exited before drain confirmation"));
          record.lifecyclePending.clear();
          for (const controller of record.requests) controller.abort(new Error("OhMyGame daemon exited"));
          if (current === record && phase !== "stopping") {
            phase = "crashed";
            lastError = `OhMyGame daemon worker exited (code ${code})`;
            emit("crashed", { workerId: record.workerId, code });
          }
          try { await record.playtest?.close(); }
          catch (error) { record.failure = error; emit("playtest-cleanup-failed", { error: error.message }); }
          try { await record.broker.close(); }
          catch (error) { record.failure = error; emit("broker-cleanup-failed", { error: error.message }); }
          await record.lazyProjects?.closeAfterWorkerExit().catch(() => {});
          record.modelExecution?.close();
          record.capabilities.close();
          resolve({ code });
        }));
        // Bound every log chunk and redact the private token before any observer sees it.
        for (const [stream, level] of [[child.stdout, "stdout"], [child.stderr, "stderr"]]) {
          stream.setEncoding("utf8");
          stream.on("data", (chunk) => emit("output", { level, text: chunk.replaceAll(privateToken, "[redacted]").slice(0, 8192) }));
        }
        const ready = new Promise((resolve, reject) => {
          let backgroundQueue = Promise.resolve();
          child.once("error", (error) => {
            const detail = String(error.message).replaceAll(privateToken, "[redacted]").slice(0, 1024);
            record.failure = error;
            emit("worker-error", { workerId: record.workerId, error: detail, ...(error.code ? { code: error.code } : {}) });
            reject(error);
          });
          child.once("exit", (code) => reject(new Error(`OhMyGame worker exited before ready (code ${code})`)));
          child.on("message", (message) => {
            if (message?.type === "background-request") {
              const { requestId, operation, args } = message;
              if (typeof requestId !== "string" || !["due", "claim", "release", "failed"].includes(operation)) return;
              const work = backgroundQueue.then(() => backgroundRpc(record, { operation, args }));
              backgroundQueue = work.catch(() => {});
              void work.then(
                (value) => channel.send({ type: "background-result", requestId, value }, () => {}),
                (error) => channel.send({ type: "background-result", requestId, error: error.message }, () => {}),
              );
              return;
            }
            if (message?.type === "worker-child-spawned" && Number.isSafeInteger(message.pid) && message.pid > 0) {
              record.childPids.add(message.pid);
              return;
            }
            if (message?.type === "worker-child-exited" && Number.isSafeInteger(message.pid)) {
              record.childPids.delete(message.pid);
              return;
            }
            if (message?.type === "closed" && typeof message.reason === "string" && !record.closedReceipt) {
              record.closedReceipt = { reason: message.reason };
              return;
            }
            if (message?.type === "lifecycle-response" || message?.type === "background-response") {
              const pending = record.lifecyclePending.get(message.requestId);
              if (pending) {
                record.lifecyclePending.delete(message.requestId);
                if (message.error) pending.reject(new Error(message.error));
                else pending.resolve(message.value);
              }
              return;
            }
            if (message?.type === "failure") {
              record.failure = new Error(`OhMyGame ${message.phase} failed: ${message.error}`);
              reject(record.failure);
            }
            if (message?.type === "ready") {
              if (!Number.isInteger(message.port) || message.port < 1 || message.port > 65535) return reject(new Error("OhMyGame returned an invalid port"));
              record.port = message.port;
              record.ready = true;
              resolve(record);
            }
          });
          channel.send({ type: "start", sourceRoot: executionSource, dataDirectory: realData, token: record.token, sessionBrokerModule, enablePlaytest: Boolean(record.playtest), enableLazyProjects: Boolean(record.lazyProjects), appOptions }, (error) => { if (error) reject(error); });
        });
        await timeout(ready, startupTimeoutMs, "OhMyGame daemon startup timed out");
        phase = "running";
        lastError = undefined;
        emit("ready", { workerId: record.workerId });
        return record;
      } catch (error) {
        lastError = error.message;
        phase = "failed";
        emit("startup-failed", { error: error.message });
        if (current) {
          try { await stopRecord(current, "startup-failed"); }
          catch (cleanupError) { throw new AggregateError([error, cleanupError], "OhMyGame startup and worker cleanup both failed"); }
        }
        throw error;
      }
    })().finally(() => { starting = undefined; });
    return starting;
  }

  async function stopRecord(record, reason) {
    phase = "stopping";
    emit("stopping", { workerId: record.workerId, reason });
    await timeout(record.maintenanceTransport?.drain(), shutdownTimeoutMs, "Project checkpoint maintenance did not confirm closure before shutdown");
    await record.playtest?.close();
    for (const controller of record.requests) controller.abort(new Error(`OhMyGame service stopping: ${reason}`));
    let forced = Boolean(record.forced);
    if (!record.ended) {
      if (record.channel.connected) record.channel.send({ type: "shutdown", reason }, (error) => { if (error) emit("shutdown-send-failed", { error: error.message }); });
      try { await timeout(record.exited, shutdownTimeoutMs, "OhMyGame graceful shutdown timed out"); }
      catch (error) {
        forced = true;
        record.forced = true;
        // Establish the fence before terminate() or Host cleanup can time out.
        // A later successful cleanup cannot prove plugin child processes ended.
        fencedError = new Error("OhMyGame worker required forced termination; plugin subprocess cleanup is unconfirmed and automatic restart is fenced");
        lastError = fencedError.message;
        emit("shutdown-forced", { workerId: record.workerId, error: error.message });
        await record.child.terminate();
        await timeout(record.exited, shutdownTimeoutMs, "OhMyGame worker exit could not be confirmed");
      }
    }
    record.token = undefined;
    const exit = await timeout(record.exited, shutdownTimeoutMs, "OhMyGame worker exited but Host session cleanup is still unconfirmed");
    lastShutdown = { reason, forced, workerId: record.workerId, code: exit.code };
    if (current === record) current = undefined;
    phase = fencedError ? "failed" : "idle";
    emit("stopped", { reason, forced });
    if (fencedError && record.failure) throw new AggregateError([fencedError, record.failure], "OhMyGame forced shutdown and Host cleanup failed");
    if (fencedError) throw fencedError;
    if (record.failure) { lastError = record.failure.message; throw record.failure; }
  }

  function stop(reason, drainActiveLeases = false) {
    if (stopping) return stopping;
    stopping = (async () => {
      if (starting) {
        if ((!leases.size || drainActiveLeases) && current?.channel.connected) current.channel.send({ type: "shutdown", reason }, (error) => { if (error) emit("shutdown-send-failed", { error: error.message }); });
        try { await starting; }
        catch (error) { emit("startup-ended", { error: error.message }); }
      }
      if (leases.size && !disposed && !drainActiveLeases) return;
      if (current) await stopRecord(current, reason);
    })().finally(() => { stopping = undefined; });
    return stopping;
  }

  async function lifecycleRequest(record, operation, selected, receipt) {
    if (record.ended || !record.channel.connected) throw new Error("OhMyGame worker cannot confirm conversation drain after exit");
    const requestId = randomUUID();
    const response = new Promise((resolve, reject) => {
      record.lifecyclePending.set(requestId, { resolve, reject });
      record.channel.send({ type: "lifecycle-request", requestId, operation, bindings: selected, receipt }, (error) => { if (error) reject(error); });
    });
    try { return await timeout(response, shutdownTimeoutMs, `OhMyGame conversation ${operation} drain timed out; binding is retained`); }
    finally { record.lifecyclePending.delete(requestId); }
  }

  async function drainBindings(selected, reason) {
    if (!selected.length) return;
    const record = current;
    if (!record || record.ended) throw new Error("OhMyGame conversation drain is unconfirmed after worker exit; binding is retained");
    for (const binding of selected) {
      if (bindingWorkers.get(bindingKey(binding.projectId, binding.conversationId)) !== record) throw new Error("OhMyGame original worker cannot confirm this binding's durable drain; binding is retained");
    }
    for (const binding of selected) drainingBindings.add(bindingKey(binding.projectId, binding.conversationId));
    for (const binding of selected) record.admission.beginBindingDrain(admissionBinding(record, binding));
    emit("conversation-drain-started", { reason, conversations: selected.length });
    try {
      const prepared = await lifecycleRequest(record, "prepare", selected);
      await timeout(record.maintenanceTransport?.drain({ projectIds: [...new Set(selected.map((binding) => binding.projectId))] }), shutdownTimeoutMs, "Project checkpoint maintenance must finish before owner bindings can be removed");
      for (const binding of selected) await record.playtest?.releaseBinding(binding);
      const committed = await lifecycleRequest(record, "commit", selected, prepared.receipt);
      for (const binding of selected) {
        await timeout(record.broker.releaseBinding(binding.projectId, binding.conversationId), shutdownTimeoutMs, "OhMyGame Host session disposal is unconfirmed; binding is retained");
      }
      for (const binding of selected) {
        const key = bindingKey(binding.projectId, binding.conversationId);
        for (const finalization of record.finalizations.get(key) ?? []) await record.admission.completeFinalization(finalization.handle, committed.receipt, async (identity, receipt) => {
          return record === current && !record.ended && receipt === prepared.receipt && committed.receipt === prepared.receipt
            && identity.projectId === binding.projectId && identity.conversationId === binding.conversationId;
        });
        record.admission.releaseBinding(admissionBinding(record, binding));
        record.admissionBindings.delete(key);
        record.finalizations.delete(key);
        record.queues.delete(key);
        backgroundClaims.delete(key);
        for (const [ticket, execution] of record.executions) if (execution.binding === binding) record.executions.delete(ticket);
        if (bindings.get(key) === binding) bindings.delete(key);
        bindingUnregisters.delete(key);
        bindingWorkers.delete(key);
        drainingBindings.delete(key);
        drainErrors.delete(key);
      }
      emit("conversation-drained", { reason, conversations: selected.length });
    } catch (error) {
      for (const binding of selected) drainErrors.set(bindingKey(binding.projectId, binding.conversationId), error.message);
      emit("conversation-drain-unconfirmed", { reason, error: error.message });
      throw error;
    }
  }

  async function acquire({ modeId, sessionId, signal } = {}) {
    if (modeId !== "ohmygame") throw new Error("OhMyGame daemon requires explicit game mode selection");
    if (typeof sessionId !== "string" || !sessionId.trim()) throw new TypeError("OhMyGame lease requires a session ID");
    if (disposed) throw new Error("OhMyGame service is closed");
    if (bundledPreparing) throw new Error("OhMyGame bundled plugin preparation is in progress; retry acquisition after it settles");
    signal?.throwIfAborted();
    const id = randomUUID();
    const controller = new AbortController();
    let released = false;
    let releasing;
    const release = (reason = "lease-released") => {
      if (releasing) return releasing;
      const performRelease = async () => {
        const lastLease = leases.size === 1;
        const lastOwnerLease = [...leases.values()].filter((lease) => lease.sessionId === sessionId).length === 1;
        // Even the final lease must first confirm every conversation's
        // checkpoint/turn-end closure. Upstream app.close() itself tolerates
        // settled errors and cannot serve as that durability receipt.
        if (!disposed && lastOwnerLease) {
          await current?.playtest?.releaseOwnerDesktop?.(sessionId);
          const selected = [...bindings.values()].filter((binding) => binding.sessionId === sessionId);
          if (selected.length) {
            drainingOwners.add(sessionId);
            const ownerHandle = current?.admissionOwners.get(sessionId);
            if (ownerHandle) current.admission.beginOwnerDrain(ownerHandle);
            await drainBindings(selected, reason);
            drainingOwners.delete(sessionId);
          }
          const ownerHandle = current?.admissionOwners.get(sessionId);
          if (ownerHandle) {
            current.admission.beginOwnerDrain(ownerHandle);
            await current.admission.settleOwner(ownerHandle);
            current.admission.closeOwner(ownerHandle);
            current.admissionOwners.delete(sessionId);
          }
        }
        released = true;
        signal?.removeEventListener("abort", cancel);
        controller.abort(new Error(`OhMyGame lease ended: ${reason}`));
        const errors = [];
        // The worker's app.close waits for AgentManager turn closure while its
        // original Host bindings still authorize final checkpoint writes.
        const draining = current;
        if (lastLease && draining) {
          try { await stop(reason, true); }
          catch (error) {
            // If the record remains, Host session cleanup is still unconfirmed.
            // Preserve its lease/bindings and return the bounded failure instead
            // of awaiting the same stuck session abort a second time.
            if (current === draining) {
              emit("lease-drain-unconfirmed", { sessionId, error: error.message });
              throw error;
            }
            errors.push(error);
          }
        }
        leases.delete(id);
        emit("lease-released", { sessionId, reason });
        if (!sessionActive(sessionId)) {
          for (const [key, binding] of bindings) if (binding.sessionId === sessionId) { bindings.delete(key); bindingWorkers.delete(key); drainingBindings.delete(key); drainErrors.delete(key); }
          try { await current?.broker.releaseSession(sessionId); } catch (error) { errors.push(error); }
        }
        if (!leases.size) {
          try { await stop(reason); } catch (error) { errors.push(error); }
          if (!schedulerEnabled && jobJournal) {
            try { jobJournal.close(); jobJournal = undefined; } catch (error) { errors.push(error); }
          }
        }
        if (errors.length === 1) throw errors[0];
        if (errors.length) throw new AggregateError(errors, "OhMyGame lease cleanup failed");
      };
      const queued = leaseMutation.then(performRelease, performRelease);
      // The returned promise still reports every failure. The queue must allow
      // a later owner to release after an earlier operation failed.
      leaseMutation = queued.catch(() => {});
      releasing = queued.catch((error) => { if (leases.has(id)) releasing = undefined; throw error; });
      return releasing;
    };
    const cancel = () => { void release("cancelled").catch((error) => emit("cancel-cleanup-failed", { error: error.message, sessionId })); };
    leases.set(id, { release, sessionId });
    signal?.addEventListener("abort", cancel, { once: true });
    emit("lease-acquired", { sessionId });
    try {
      const record = await start();
      if (released) { await releasing; signal?.throwIfAborted(); throw new Error("OhMyGame lease ended during startup"); }
      return {
        release,
        status,
        async gateway(request, rawPath, { queryIsOriginal = false, authorizedProjectIds = [] } = {}) {
          if (disposed || released || record !== current || !record.token || record.ended) throw new Error("OhMyGame daemon lease is unavailable");
          if ((closingService || closeError) && !["GET", "HEAD"].includes(request.method)) throw new Error("OhMyGame service shutdown is pending or unconfirmed");
          if (drainingOwners.has(sessionId)) throw new Error("OhMyGame owner is draining and cannot accept new requests");
          const selected = describeGatewayAdmission(request.method, rawPath, authorizedProjectIds);
          if (selected.conversationId && drainingBindings.has(bindingKey(selected.projectId, selected.conversationId)) && !["GET", "HEAD"].includes(request.method)) throw new Error("OhMyGame conversation is draining and cannot accept new work");
          const requestController = new AbortController();
          record.requests.add(requestController);
          return forwardAdmitted(record, sessionId, request, rawPath, {
            queryIsOriginal, authorizedProjectIds,
            signal: AbortSignal.any([controller.signal, requestController.signal]),
            onComplete: () => record.requests.delete(requestController),
          }).catch((error) => { record.requests.delete(requestController); emit("gateway-failed", { sessionId, error: error.message }); throw error; });
        },
      };
    } catch (error) {
      await release("acquire-failed");
      throw error;
    }
  }

  return {
    acquire,
    createLegacyScheduleMigration(callbacks) {
      if (disposed || closingService || closeError) throw new Error("OhMyGame legacy schedule migration cannot run while closing");
      let reader;
      const journalView = {
        get(jobId) {
          if (jobJournal) return jobJournal.get(jobId);
          if (!reader) {
            try { lstatSync(path.join(data, BACKGROUND_JOURNAL_FILE)); }
            catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
            reader = openBackgroundJobJournal(data, { readOnly: true });
          }
          return reader.get(jobId);
        },
        importLegacySchedule(input, options) {
          reader?.close(); reader = undefined;
          return journal().importLegacySchedule(input, options);
        },
      };
      const controller = createLegacyScheduledMessageMigration({ ...callbacks, dataDirectory: data, journal: journalView, logger: (entry) => emit(entry.event, entry) });
      return Object.freeze({ ...controller,
        targets(jobIds) {
          callbacks.assertModeSelected();
          const selected = new Set(jobIds), source = readLegacyScheduledMessageSource(data);
          return { sourcePresent: source.present, records: source.records.filter((record) => !record.invalid && selected.has(record.jobId))
            .map((record) => ({ jobId: record.jobId, projectId: record.entry.projectId, conversationId: record.entry.conversationId })) };
        },
        close() { reader?.close(); reader = undefined; } });
    },
    getProjectMaintenanceAuthority() {
      if (disabledMaintenance) {
        const error = new Error(`OhMyGame checkpoint maintenance is disabled; missing Host proofs: ${disabledMaintenance.missingProofs.join(", ")}`);
        error.code = "OHMYGAME_PROJECT_MAINTENANCE_DISABLED";
        throw error;
      }
      if (!current?.maintenance || current.ended) throw new Error("OhMyGame Host project maintenance callbacks are not configured for this live generation");
      return current.maintenance;
    },
    withProjectReferenceMutation(projectId, work) {
      if (!current?.maintenance || current.ended) throw new Error("OhMyGame Host project maintenance writer barrier is not configured for this live generation");
      return current.maintenance.withReferenceMutation(projectId, work);
    },
    writeMaintenanceReceipt(payload, options) {
      if (disposed || closingService || closeError) throw new Error("OhMyGame maintenance receipt journal is closing");
      return journal().writeMaintenanceReceipt(payload, options);
    },
    getMaintenanceReceipt(claimId) {
      return journal().getMaintenanceReceipt(claimId);
    },
    listUnresolvedMaintenanceReceipts(options) {
      return journal().listUnresolvedMaintenanceReceipts(options);
    },
    prepareBundledPluginStore,
    desktopHelper() { return current && !current.ended ? current.playtest : undefined; },
    notifyLazyRevoke(payload) { current?.lazyProjects?.notifyRevoke(payload); },
    getBackgroundJob(jobId) { return jobJournal ? jobJournal.get(jobId) : undefined; },
    status,
    hasActiveWork() {
      const admission = current?.admission?.status();
      return Boolean(current?.requests.size || admission?.requests || admission?.inFlight
        || current?.playtest?.status().some((playtest) => playtest.draining || playtest.active || playtest.sessions || playtest.recordings || playtest.error)
        || backgroundClaims.size || projectFences.size
        || [...(current?.executions.values() ?? [])].some((execution) => execution.running));
    },
    registerSessionBinding,
    beginProjectDeletion,
    drainProject,
    deleteProject,
    completeProjectDeletion,
    restoreProjectAdmission,
    assertBackgroundInputAvailable,
    hasBackgroundWork() { return jobJournal && !disposed ? jobJournal.hasWork() : hasBackgroundJobWork(data); },
    readBackgroundJobs(options) { return jobJournal ? jobJournal.list(options) : inspectBackgroundJobJournal(data, options); },
    stopBackgroundScheduler({ reason = "Host-game-mode-disabled" } = {}) {
      if (schedulerStopping) return schedulerStopping;
      schedulerEnabled = false;
      schedulerStopping = (async () => {
        if (schedulerStarting) { try { await schedulerStarting; } catch (error) { emit("background-start-ended-before-stop", { error: error.message }); } finally { schedulerEnabled = false; } }
        const record = current;
        if (!record || record.ended) {
          if (backgroundClaims.size) throw new Error("OhMyGame background stop has unconfirmed claims after Worker exit");
          return { stopped: true, drainedBindings: [] };
        }
        const requestId = randomUUID();
        const response = new Promise((resolve, reject) => {
          record.lifecyclePending.set(requestId, { resolve, reject });
          record.channel.send({ type: "background-stop", requestId }, (error) => { if (error) reject(error); });
        });
        try { await timeout(response, shutdownTimeoutMs, "OhMyGame Worker did not confirm scheduler stop"); }
        finally { record.lifecyclePending.delete(requestId); }
        const selected = [];
        for (const [key, claim] of backgroundClaims) {
          if (claim.record !== record) throw new Error("OhMyGame background claim belongs to another Worker generation");
          if (!claim.execution.inputConsumed && !claim.execution.running) {
            record.executions.delete(claim.ticket);
            journal().releaseBeforeInput(claim.job, reason);
            backgroundClaims.delete(key);
          } else selected.push(claim.binding);
        }
        const drain = () => drainBindings(selected, reason);
        const queued = leaseMutation.then(drain, drain);
        leaseMutation = queued.catch(() => {});
        await queued;
        // A successful real lifecycle drain establishes that no old writer can
        // run again. Ambiguous journal records stay retained for Host recovery.
        for (const binding of selected) backgroundClaims.delete(bindingKey(binding.projectId, binding.conversationId));
        return { stopped: true, drainedBindings: selected.map((binding) => ({ ...binding })) };
      })().finally(() => { schedulerStopping = undefined; });
      return schedulerStopping;
    },
    startBackgroundScheduler() {
      if (schedulerStopping) return Promise.reject(new Error("OhMyGame scheduler stop must be confirmed before restart"));
      if (schedulerStarting) return schedulerStarting;
      schedulerStarting = (async () => {
      const record = current;
      if (!record?.ready || record.ended || !leases.size || disposed || closingService || closeError) throw new Error("OhMyGame scheduler requires an explicitly selected, live game-mode lease");
      if (typeof authorizeBackgroundJob !== "function" || typeof runBackgroundInput !== "function" || typeof recoverBackgroundInput !== "function") throw new Error("OhMyGame durable background Host authorization/input/recovery seams are incomplete");
      if (schedulerEnabled) return { started: true };
      journal().markMissedAtStartup();
      // Ambiguous in-flight jobs require Host writer quiescence and exact
      // transcript evidence; merely reopening the journal never resends them.
      let after = "";
      for (;;) {
        const page = journal().list({ after });
        for (let job of page) if (["prepared", "dispatching", "cancel-requested", "accepted"].includes(job.state)) {
          try {
            const permission = await authorizeJob(job, "recover");
            if (permission.deleted) { journal().noteError(job.jobId, "Deleted target still has unconfirmed dispatch evidence"); continue; }
            job = journal().bindHostIdentity(job.jobId, permission);
            const binding = { sessionId: job.ownerSessionId, projectId: job.projectId, conversationId: job.conversationId };
            const evidence = await recoverBackgroundInput({ binding, job });
            permission.assertCurrent();
            const result = journal().recover(job, evidence);
            if (result.state === "accepted") journal().complete(job);
          } catch (error) { journal().noteError(job.jobId, error); emit("background-recovery-retained", { jobId: job.jobId, error: error.message }); }
        }
        if (page.length < 100) break;
        after = page.at(-1).jobId;
      }
      schedulerEnabled = true;
      const requestId = randomUUID();
      const response = new Promise((resolve, reject) => {
        record.lifecyclePending.set(requestId, { resolve, reject });
        record.channel.send({ type: "background-start", requestId }, (error) => { if (error) reject(error); });
      });
      try { return await timeout(response, startupTimeoutMs, "OhMyGame background scheduler start was not confirmed"); }
      catch (error) { schedulerEnabled = false; record.channel.send({ type: "background-stop" }, () => {}); emit("background-start-failed", { error: error.message }); throw error; }
      finally { record.lifecyclePending.delete(requestId); }
      })().finally(() => { schedulerStarting = undefined; });
      return schedulerStarting;
    },
    close(reason = "service-closed") {
      if (closingService) return closingService;
      const drain = async () => {
        if (projectFences.size) throw new Error("OhMyGame project deletion remains unconfirmed; complete or restore its Host receipt before service shutdown");
        const selected = [...bindings.values()];
        await drainBindings(selected, reason);
        if (current) for (const [sessionId, owner] of current.admissionOwners) {
          current.admission.beginOwnerDrain(owner);
          await current.admission.settleOwner(owner);
          current.admission.closeOwner(owner);
          current.admissionOwners.delete(sessionId);
        }
      };
      const queued = leaseMutation.then(drain, drain);
      leaseMutation = queued.catch(() => {});
      closingService = queued.then(async () => {
        if (fencedError && !current) throw fencedError;
        await stop(reason, true);
        disposed = true;
        const results = await Promise.allSettled([...leases.values()].map((lease) => lease.release(reason)));
        const errors = results.filter((result) => result.status === "rejected").map((result) => result.reason);
        if (errors.length) throw new AggregateError(errors, "OhMyGame service lease cleanup failed");
        closeError = undefined;
        jobJournal?.close();
      }).catch((error) => {
        closeError = error.message;
        lastError = error.message;
        emit("service-close-unconfirmed", { error: error.message });
        throw error;
      }).finally(() => { closingService = undefined; });
      return closingService;
    },
  };
}
