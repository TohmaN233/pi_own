import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import lockfile from "proper-lockfile";
import { getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { MODE_PACK_BINDING_CUSTOM_TYPE, prepareModePackSessionBinding, recoverModePackBindingHistory } from "../../../packages/mode-pack-host/src/index.ts";
import { cacheSessionPath, invalidateSessionListCache, resolveSessionPath } from "./session-reader";
import { readPrivateFile, writePrivateFileAtomic } from "./atomic-file";
import type { OhMyGameSessionBroker, OhMyGameSessionScope } from "./ohmygame-session-broker";

const IMPORT_ENTRY = "pi-web-ohmygame-transcript-import";
interface ImportReceipt {
  version: 1;
  ownerSessionId: string;
  projectId: string;
  sourcePath: string;
  sourceHash: string;
  sessionId: string;
  destination: string;
  staging: string;
  snapshotId: string;
  complete: boolean;
}

interface OhMyGameTranscriptImportOptions {
  broker: OhMyGameSessionBroker;
  scope: OhMyGameSessionScope;
  projectId: string;
  sourcePath: string;
  authorizeSource(sourcePath: string): Promise<void> | void;
}

/** Import into a new Host-owned file. The source JSONL and its directory remain intact. */
export async function importOhMyGameTranscript(options: OhMyGameTranscriptImportOptions): Promise<string> {
  return options.broker.withProjectAdmission(options.projectId, () => importOhMyGameTranscriptAdmitted(options));
}

async function importOhMyGameTranscriptAdmitted(options: OhMyGameTranscriptImportOptions): Promise<string> {
  const { broker, projectId } = options;
  const scope = structuredClone(options.scope);
  scope.workspacePath = await realpath(scope.workspacePath);
  scope.ownerWorkspacePath = await realpath(scope.ownerWorkspacePath);
  if (!isAbsolute(options.sourcePath)) throw new Error("OhMyGame historical transcript must have an absolute source path");
  const sourceDetails = await lstat(options.sourcePath);
  if (!sourceDetails.isFile() || sourceDetails.isSymbolicLink()) throw new Error("OhMyGame historical transcript must be a regular file");
  const sourcePath = await realpath(options.sourcePath);
  await options.authorizeSource(sourcePath);
  const original = await readFile(sourcePath);
  const sourceHash = createHash("sha256").update(original).digest("hex");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(original);
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const entries = lines.map((line, index) => {
    if (!line.trim()) throw new Error(`OhMyGame historical transcript contains an empty line at ${index + 1}`);
    try { return JSON.parse(line) as Record<string, unknown>; }
    catch (cause) { throw new Error(`OhMyGame historical transcript has invalid JSON at line ${index + 1}`, { cause }); }
  });
  const header = entries[0];
  const currentVersion = SessionManager.inMemory(scope.workspacePath).getHeader()?.version;
  if (!header || header.type !== "session" || header.version !== currentVersion || typeof header.id !== "string"
    || !/^[a-f0-9-]{36}$/iu.test(header.id) || typeof header.cwd !== "string" || !isAbsolute(header.cwd)
    || await realpath(header.cwd) !== scope.workspacePath || typeof header.timestamp !== "string" || !Number.isFinite(Date.parse(header.timestamp))) {
    throw new Error("OhMyGame historical transcript has an unsupported Pi format or mismatched project workspace");
  }
  const seen = new Set<string>();
  for (const entry of entries.slice(1)) {
    if (typeof entry.type !== "string" || typeof entry.id !== "string" || !entry.id || seen.has(entry.id)
      || typeof entry.timestamp !== "string" || !Number.isFinite(Date.parse(entry.timestamp))
      || (entry.parentId !== null && (typeof entry.parentId !== "string" || !seen.has(entry.parentId)))) {
      throw new Error("OhMyGame historical transcript has an invalid or unsupported entry tree");
    }
    seen.add(entry.id);
  }
  const sessionId = header.id;
  return broker.withProjectOwnershipMutation(scope, projectId, "import-historical-conversation", async (arm) => {
    await broker.assertProjectOwnership(scope, projectId);
    return broker.withTranscriptOwnershipFence(sessionId, async () => {
      await broker.assertTranscriptNotDeleting(sessionId);
      const receiptsDirectory = join(getAgentDir(), "ohmygame", "import-receipts");
      await mkdir(receiptsDirectory, { recursive: true });
      const receiptId = createHash("sha256").update(JSON.stringify([scope.ownerSessionId, projectId, sourcePath])).digest("hex");
      const receiptPath = join(receiptsDirectory, `${receiptId}.json`);
      const release = await lockfile.lock(join(receiptsDirectory, `session-${sessionId}`), { realpath: false, retries: 0 });
      try {
        let receipt: ImportReceipt | undefined;
        try { receipt = JSON.parse(await readPrivateFile(receiptPath)) as ImportReceipt; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        if (receipt && (receipt.version !== 1 || receipt.ownerSessionId !== scope.ownerSessionId || receipt.projectId !== projectId
          || receipt.sourcePath !== sourcePath || receipt.sourceHash !== sourceHash || receipt.sessionId !== sessionId || typeof receipt.complete !== "boolean" || !isAbsolute(receipt.destination)
          || receipt.staging !== join(receiptsDirectory, `stage-${receiptId}.jsonl`) || typeof receipt.snapshotId !== "string"
          || (!receipt.complete && receipt.snapshotId !== scope.resourceSnapshot.resourceSnapshotId))) {
          throw new Error("OhMyGame historical import receipt conflicts with the source or its owner");
        }
        const knownOwner = await broker.findDurableOwner(projectId, sessionId);
        if (knownOwner && (knownOwner.ownerSessionId !== scope.ownerSessionId || knownOwner.workspacePath !== scope.workspacePath)) throw new Error("OhMyGame historical Pi identity is already owned by another conversation");
        const knownPath = await resolveSessionPath(sessionId);
        if (knownPath && (!receipt || knownPath !== receipt.destination)) throw new Error("OhMyGame historical Pi identity conflicts with an existing Host transcript");
      await arm();
      const allocation = SessionManager.create(scope.workspacePath);
        if (!receipt) {
          const allocatedPath = allocation.getSessionFile();
          if (!allocatedPath) throw new Error("Pi could not allocate a native historical transcript destination");
          const destination = join(dirname(allocatedPath), basename(allocatedPath).replace(allocation.getSessionId(), sessionId));
          receipt = { version: 1, ownerSessionId: scope.ownerSessionId, projectId, sourcePath, sourceHash, sessionId, destination,
            staging: join(receiptsDirectory, `stage-${receiptId}.jsonl`), snapshotId: scope.resourceSnapshot.resourceSnapshotId, complete: false };
          await writePrivateFileAtomic(receiptPath, JSON.stringify(receipt));
        }
        if (dirname(receipt.destination) !== allocation.getSessionDir() || !basename(receipt.destination).endsWith(`_${sessionId}.jsonl`)) throw new Error("OhMyGame import destination escaped its native Host session directory");
        let copied: Buffer | undefined;
        try { copied = await readFile(receipt.destination); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        const published = copied !== undefined;
        if (!published) {
          if (receipt.complete) throw new Error("The completed OhMyGame historical import is missing its Host transcript");
          try { copied = await readFile(receipt.staging); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
          if (!copied) {
            await writeFile(receipt.staging, Buffer.concat([original, text.endsWith("\n") ? Buffer.alloc(0) : Buffer.from("\n")]), { flag: "wx", mode: 0o600 });
            copied = original;
          }
        }
        if (!copied?.subarray(0, original.length).equals(original)) {
          throw new Error("OhMyGame historical import destination differs from its verified source bytes");
        }
        const openedPath = published ? receipt.destination : receipt.staging;
        const targetDetails = await lstat(openedPath);
        if (!targetDetails.isFile() || targetDetails.isSymbolicLink()) throw new Error("OhMyGame historical import target is not a regular Host file");
        const manager = SessionManager.open(openedPath, allocation.getSessionDir());
        if (manager.getSessionId() !== sessionId || !isDeepStrictEqual(manager.getEntries().slice(0, entries.length - 1), entries.slice(1))) {
          throw new Error("Pi did not preserve every historical transcript entry and branch");
        }
        const imports = manager.getEntries().filter((entry) => entry.type === "custom" && entry.customType === IMPORT_ENTRY);
        const provenance = { version: 1, ownerSessionId: scope.ownerSessionId, projectId, sourcePath, sourceHash };
        if (imports.length > 1 || (imports[0]?.type === "custom" && !isDeepStrictEqual(imports[0].data, provenance))) throw new Error("OhMyGame historical import provenance conflicts with the Host transcript");
        if (imports.length === 0) {
          if (published) throw new Error("Published OhMyGame historical transcript is missing its verified import provenance");
          const recovery = recoverModePackBindingHistory(manager.getEntries(), sessionId);
          const prepared = prepareModePackSessionBinding({ sessionId, targetSnapshot: scope.resourceSnapshot, history: recovery.history, inherited: recovery.inherited, idempotencyKey: `ohmygame-import-${receiptId}` });
          if (!prepared.replay) manager.appendCustomEntry(MODE_PACK_BINDING_CUSTOM_TYPE, prepared.binding);
          if (scope.resourceSnapshot.provider && scope.resourceSnapshot.model) manager.appendModelChange(scope.resourceSnapshot.provider, scope.resourceSnapshot.model);
          manager.appendThinkingLevelChange(scope.resourceSnapshot.thinkingLevel);
          manager.appendCustomEntry(IMPORT_ENTRY, provenance);
        }
        await options.authorizeSource(sourcePath);
        if (!published) await rename(receipt.staging, receipt.destination);
        cacheSessionPath(sessionId, receipt.destination);
        await broker.registerPersistedConversation(scope, projectId, sessionId);
        receipt.complete = true;
        await writePrivateFileAtomic(receiptPath, JSON.stringify(receipt));
        invalidateSessionListCache();
        console.info("[ohmygame-broker] imported verified historical Pi transcript", { projectId, sessionId, sourceHash, entryCount: entries.length - 1 });
        return sessionId;
      } finally { await release(); }
    });
  });
}
