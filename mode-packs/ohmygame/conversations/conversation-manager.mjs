const READ_METHODS = [
  "getBranch", "getEntries", "buildSessionContext", "getHeader", "getSessionId", "getSessionFile",
  "getSessionName", "getEntry", "getLeafId", "getCwd", "getSessionDir", "isPersisted",
];
const WRITE_METHODS = ["appendCustomEntry", "appendModelChange", "appendThinkingLevelChange", "branch"];

function call(operation, ...args) {
  const backend = globalThis.__PI_OWN_OHMYGAME_CONVERSATIONS__;
  if (typeof backend?.call !== "function") throw new Error("OhMyGame requires the authoritative Host conversation store");
  return backend.call(operation, ...args);
}

function manager(project, stored) {
  const result = {};
  for (const method of [...READ_METHODS, ...WRITE_METHODS]) {
    result[method] = (...args) => call("manager", project, stored, method, ...args);
  }
  return result;
}

/** Host-owned Pi ledgers replace every upstream ConversationManager reader and writer. */
export class ConversationManager {
  constructor(_images, resolveProfileId = (_runtime, id) => id) { this.resolveProfileId = resolveProfileId; }
  forget() { /* The Host store has no worker-local transcript cache. */ }
  async view(project, stored) { call("viewSession", project, stored); return manager(project, stored); }
  open(project, stored) { call("openSession", project, stored); return manager(project, stored); }
  async list(project) { return call("list", project); }
  async create(project, model, reasoningLevel) { return call("create", project, model, reasoningLevel); }
  async branch(project, stored, entryId) { return call("branch", project, stored, entryId); }
  async get(project, id) { return call("get", project, id); }
  async archive(project, id) { return call("archive", project, id); }
  async archived(project) { return call("archived", project); }
  async unarchive(project, id) { return call("unarchive", project, id); }
  async deleteArchived(project, id) { return call("deleteArchived", project, id); }
  async rename(project, id, title) { return call("rename", project, id, title); }
  setInitialTitle(project, id, prompt) { return call("setInitialTitle", project, id, prompt); }
  async model(project, stored) { return call("model", project, stored); }
  setModel(project, stored, model) { return call("setModel", project, stored, model); }
  async lastResponse(project, stored) { return call("lastResponse", project, stored); }
  async reasoningLevel(project, stored) { return call("reasoningLevel", project, stored); }
  setReasoningLevel(project, stored, level) { return call("setReasoningLevel", project, stored, level); }
  async nativeReasoningLevel(project, stored, model) { return call("nativeReasoningLevel", project, stored, model); }
  setNativeReasoningLevel(project, stored, model, level) { return call("setNativeReasoningLevel", project, stored, model, level); }
  async accountProfiles(project, stored) {
    const profiles = call("accountProfiles", project, stored);
    return Object.fromEntries(Object.entries(profiles).map(([runtime, id]) => [runtime, this.resolveProfileId(runtime, id)]));
  }
  async accountProfileId(project, stored, runtime) { return (await this.accountProfiles(project, stored))[runtime] ?? "system"; }
  setAccountProfile(project, stored, runtime, profileId) { return call("setAccountProfile", project, stored, runtime, profileId); }
  async planState(project, stored) { return call("planState", project, stored); }
  async referencedSnapshots(project) { return new Set(call("referencedSnapshots", project)); }
}

export function hostConversationFiles(project) { return call("sessionFiles", project); }
export function importHostConversations(project, sourcePaths) { return call("importLegacy", project, sourcePaths); }

/** Retry an old setup's adoption using one project identity, even after process interruption. */
export async function adoptHostPluginProject(projects, workspace, title, receiptPath) {
  const canonicalWorkspace = await realpath(workspace);
  let receipt;
  try {
    if ((await lstat(receiptPath)).isSymbolicLink()) throw new Error("OhMyGame project adoption receipt contains a link");
    receipt = JSON.parse(await readFile(receiptPath, "utf8"));
  } catch (error) { if (error?.code !== "ENOENT") throw error; }
  if (receipt) {
    const project = projects.get(receipt.projectId);
    if (receipt.version !== 1 || receipt.workspace !== canonicalWorkspace || !project || await realpath(project.workspacePath) !== canonicalWorkspace) {
      throw new Error("OhMyGame project adoption receipt conflicts with its original workspace/project");
    }
    return project;
  }
  const matches = [];
  for (const project of projects.list()) {
    let projectWorkspace;
    try { projectWorkspace = await realpath(project.workspacePath); }
    catch (error) {
      if (error?.code !== "ENOENT") throw error;
      console.warn("[ohmygame-broker] existing project workspace is missing during historical adoption", { projectId: project.id });
      continue;
    }
    if (projectWorkspace === canonicalWorkspace) matches.push(project);
  }
  if (matches.length > 1) throw new Error("OhMyGame historical setup has ambiguous existing project owners");
  const project = matches[0] ?? await projects.create(title, canonicalWorkspace);
  const temporary = join(dirname(receiptPath), `.${basename(receiptPath)}-${randomUUID()}.tmp`);
  let handle;
  let temporaryExists = false;
  try {
    handle = await open(temporary, "wx", 0o600);
    temporaryExists = true;
    await handle.writeFile(JSON.stringify({ version: 1, workspace: canonicalWorkspace, projectId: project.id }), "utf8");
    await handle.sync();
    const closing = handle;
    handle = undefined;
    await closing.close();
    await rename(temporary, receiptPath);
    temporaryExists = false;
  } catch (error) {
    const errors = [error];
    if (handle) {
      try { await handle.close(); }
      catch (cleanup) { errors.push(cleanup); }
    }
    if (temporaryExists) {
      try { await unlink(temporary); }
      catch (cleanup) { errors.push(cleanup); }
    }
    if (errors.length > 1) throw new AggregateError(errors, "OhMyGame project adoption receipt and cleanup failed");
    throw error;
  }
  return project;
}

/** AgentManager's legacy path-based helpers resolve the exact Host identity through RPC. */
export function hostConversationSession(project, sessionPath) {
  if (typeof sessionPath !== "string") throw new Error("Invalid OhMyGame Host transcript path");
  const name = sessionPath.split(/[\\/]/u).at(-1);
  const id = name?.match(/_([a-f0-9-]{36})\.jsonl$/iu)?.[1];
  if (!id) throw new Error("OhMyGame transcript path has no Pi conversation identity");
  const stored = { sessionPath, summary: { id, projectId: project.id } };
  call("openSession", project, stored);
  return manager(project, stored);
}
import { randomUUID } from "node:crypto";
import { lstat, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

