import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { readPrivateFile, writePrivateFileAtomic } from "./atomic-file";
import { openPortableFrontendSession, releasePortableFrontendSession, type PortableFrontendSessionIdentity } from "./portable-frontend-session-registry";

export interface OhMyGameFrontendScope {
  sessionId: string;
  snapshotId: string;
  packageContentHash: string;
  parentOrigin: string;
}

interface FrontendAsset { path: string; bytes: number; contentHash: string }
interface FrontendServer {
  readonly origin: string;
  readonly port: number;
  register(scope: OhMyGameFrontendScope): Promise<{ token: string; url: string; origin: string }>;
  release(token: string): Promise<void>;
  status(): { sessions: number };
  close(): Promise<void>;
}
export type OhMyGameFrontendFactory = (options: {
  frontendRoot: string;
  assets: FrontendAsset[];
  port: number;
  authorize(scope: OhMyGameFrontendScope): Promise<boolean>;
  dispatch(scope: OhMyGameFrontendScope, request: Request, rawPath: string): Promise<Response>;
  logger(entry: unknown): void;
}) => Promise<FrontendServer>;

interface PortRecord { parentOrigin: string; packageContentHash: string; port: number }

/** A stable per-Host origin preserves native browser storage across restarts. */
export function createOhMyGameFrontendHost(options: {
  dataDirectory: string;
  frontendRoot: string;
  packageContentHash: string;
  authorizedPredecessorHashes?: readonly string[];
  assets: FrontendAsset[];
  start: OhMyGameFrontendFactory;
  authorize(scope: OhMyGameFrontendScope): Promise<boolean>;
  dispatch(scope: OhMyGameFrontendScope, request: Request, rawPath: string): Promise<Response>;
}) {
  const servers = new Map<string, FrontendServer>();
  const queues = new Map<string, Promise<unknown>>();
  const sessionTokens = new Map<string, Map<string, string>>();
  const serialize = async <T>(origin: string, work: () => Promise<T>): Promise<T> => {
    const previous = queues.get(origin);
    const result = previous ? previous.then(work, work) : work();
    queues.set(origin, result);
    try { return await result; }
    finally { if (queues.get(origin) === result) queues.delete(origin); }
  };

  async function startServer(parentOrigin: string): Promise<FrontendServer> {
    mkdirSync(options.dataDirectory, { recursive: true });
    const file = join(options.dataDirectory, "frontend-ports.json");
    const lock = join(options.dataDirectory, "frontend-ports.lock");
    writeFileSync(lock, "lock\n", { flag: "a" });
    const release = await lockfile.lock(lock, { realpath: false, stale: 60_000,
      retries: { retries: 30, factor: 1, minTimeout: 100, maxTimeout: 100 } });
    try {
      let records: PortRecord[] = [];
      try {
        const saved = JSON.parse(await readPrivateFile(file)) as { version?: unknown; records?: unknown };
        if (saved.version !== 1 || !Array.isArray(saved.records)) throw new Error("Invalid OhMyGame frontend port registry");
        records = saved.records as PortRecord[];
        const unique = new Set<string>();
        for (const record of records) {
          if (!record || typeof record.parentOrigin !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(record.packageContentHash ?? "")
            || !Number.isInteger(record.port) || record.port < 1 || record.port > 65535) throw new Error("Invalid OhMyGame frontend port binding");
          const key = JSON.stringify([record.parentOrigin, record.packageContentHash]);
          if (unique.has(key)) throw new Error("Duplicate OhMyGame frontend port binding");
          unique.add(key);
        }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const exactRecord = records.find((item) => item.parentOrigin === parentOrigin && item.packageContentHash === options.packageContentHash);
      let inheritedRecord: PortRecord | undefined;
      if (!exactRecord && options.authorizedPredecessorHashes?.length) {
        for (let idx = options.authorizedPredecessorHashes.length - 1; idx >= 0; idx--) {
          const predHash = options.authorizedPredecessorHashes[idx];
          const match = records.find((item) => item.parentOrigin === parentOrigin && item.packageContentHash === predHash);
          if (match) { inheritedRecord = match; break; }
        }
      }
      const record = exactRecord ?? inheritedRecord;
      const server = await options.start({ frontendRoot: options.frontendRoot, assets: options.assets, port: record?.port ?? 0,
        authorize: options.authorize, dispatch: options.dispatch,
        logger: (entry) => console.info("[ohmygame-frontend]", entry) });
      if (!Number.isInteger(server.port) || server.port < 1 || server.port > 65535
        || server.origin !== `http://127.0.0.2:${server.port}` || (record && server.port !== record.port)) {
        try { await server.close(); }
        catch (cleanup) { throw new Error("Invalid OhMyGame frontend origin and server cleanup failed", { cause: cleanup }); }
        throw new Error("OhMyGame frontend did not preserve its isolated origin binding");
      }
      if (!exactRecord) {
        try {
          const predecessorSet = new Set(options.authorizedPredecessorHashes ?? []);
          const nextRecords = records.filter((item) =>
            !(item.parentOrigin === parentOrigin && (item.packageContentHash === options.packageContentHash
              || (inheritedRecord && predecessorSet.has(item.packageContentHash) && item.port === server.port))),
          );
          nextRecords.push({ parentOrigin, packageContentHash: options.packageContentHash, port: server.port });
          await writePrivateFileAtomic(file, `${JSON.stringify({ version: 1, records: nextRecords })}\n`);
        } catch (error) {
          try { await server.close(); }
          catch (cleanup) { throw new AggregateError([error, cleanup], "OhMyGame frontend port persistence and server cleanup both failed"); }
          throw error;
        }
      }
      return server;
    } finally { await release(); }
  }

  async function serverFor(origin: string): Promise<FrontendServer> {
    const existing = servers.get(origin);
    if (existing) return existing;
    const server = await startServer(origin);
    servers.set(origin, server);
    return server;
  }

  return Object.freeze({
    hasActiveSessions(): boolean {
      return queues.size > 0 || sessionTokens.size > 0;
    },
    originForSession(sessionId: string): string | undefined {
      const tokens = sessionTokens.get(sessionId);
      return tokens ? tokens.values().next().value : undefined;
    },
    async open(identity: PortableFrontendSessionIdentity, scope: OhMyGameFrontendScope, signal: AbortSignal) {
      if (scope.sessionId !== identity.sessionId || scope.snapshotId !== identity.snapshotId || scope.packageContentHash !== options.packageContentHash) {
        throw new Error("OhMyGame frontend does not match its active Host snapshot");
      }
      const cancel = () => {
        void releasePortableFrontendSession(identity).catch((error) => console.error("[ohmygame-frontend] aborted launch cleanup failed", { sessionId: identity.sessionId, error }));
      };
      if (signal.aborted) cancel();
      else signal.addEventListener("abort", cancel, { once: true });
      try {
        return await openPortableFrontendSession(identity, () => serialize(scope.parentOrigin, async () => {
          if (await options.authorize(scope) !== true) throw new Error("OhMyGame frontend Host authorization changed before launch");
          const server = await serverFor(scope.parentOrigin);
          let registration: Awaited<ReturnType<FrontendServer["register"]>>;
          try { registration = await server.register(scope); }
          catch (error) {
            if (server.status().sessions === 0 && servers.get(scope.parentOrigin) === server) {
              try { await server.close(); servers.delete(scope.parentOrigin); }
              catch (cleanup) { throw new AggregateError([error, cleanup], "OhMyGame frontend registration and cleanup both failed"); }
            }
            throw error;
          }
          let owned = sessionTokens.get(identity.sessionId);
          if (!owned) { owned = new Map(); sessionTokens.set(identity.sessionId, owned); }
          owned.set(registration.token, server.origin);
          return { ...registration, async release() {
            await serialize(scope.parentOrigin, async () => {
              await server.release(registration.token);
              if (server.status().sessions === 0 && servers.get(scope.parentOrigin) === server) {
                await server.close();
                servers.delete(scope.parentOrigin);
              }
              const currentOwned = sessionTokens.get(identity.sessionId);
              currentOwned?.delete(registration.token);
              if (currentOwned && currentOwned.size === 0) sessionTokens.delete(identity.sessionId);
            });
          } };
        }), JSON.stringify([scope.parentOrigin, scope.packageContentHash]));
      } finally { signal.removeEventListener("abort", cancel); }
    },
  });
}
