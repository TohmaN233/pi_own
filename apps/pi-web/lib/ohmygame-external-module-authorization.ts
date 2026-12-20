import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { isAbsolute } from "node:path";
import { isExistingPathWithinRoots } from "./path-security";

interface ExternalModuleRequest {
  packageContentHash: string;
  targetPath: string;
  parentPath: string;
}

interface ExternalModuleScope {
  packageRoot: string;
  allowedRoots: ReadonlySet<string>;
  assertCurrent(): void;
}

function identity(stat: BigIntStats): string {
  if (!stat.isFile()) throw new Error("OhMyGame external module is not a regular file");
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/**
 * External project plugins are user-authorized mutable code, not package
 * contents. Bind the bytes seen by the loader to the exact Host-granted path
 * at each import; a digest here does not claim package provenance.
 */
export function createOhMyGameExternalModuleVerifier(packageContentHash: string) {
  if (!/^sha256:[a-f0-9]{64}$/u.test(packageContentHash)) throw new Error("Invalid OhMyGame package identity");
  const verified = new Map<string, { identity: string; bytes: number; contentHash: string }>();
  let hashOperations = 0;
  return Object.freeze({
    authorize(request: ExternalModuleRequest, scope: ExternalModuleScope): { bytes: number; contentHash: string } {
      if (!request || request.packageContentHash !== packageContentHash || !isAbsolute(request.targetPath ?? "")
        || !isAbsolute(request.parentPath ?? "") || !isAbsolute(scope.packageRoot ?? "")) {
        throw new Error("Invalid OhMyGame external module request");
      }
      scope.assertCurrent();
      const roots = new Set(scope.allowedRoots);
      if (!isExistingPathWithinRoots(request.targetPath, roots)
        || !isExistingPathWithinRoots(request.parentPath, new Set([...roots, scope.packageRoot]))) {
        throw new Error("OhMyGame external module is outside the current Host authorization");
      }
      const physical = realpathSync(request.targetPath);
      const before = statSync(physical, { bigint: true });
      const stamp = identity(before);
      const cached = verified.get(physical);
      if (cached?.identity === stamp) {
        scope.assertCurrent();
        return { bytes: cached.bytes, contentHash: cached.contentHash };
      }
      const file = openSync(physical, "r");
      const hash = createHash("sha256");
      let bytes = 0;
      try {
        if (identity(fstatSync(file, { bigint: true })) !== stamp) throw new Error("OhMyGame external module changed before reading");
        const buffer = Buffer.allocUnsafe(64 * 1024);
        let count: number;
        while ((count = readSync(file, buffer, 0, buffer.length, null)) > 0) {
          hash.update(buffer.subarray(0, count));
          bytes += count;
        }
        if (identity(fstatSync(file, { bigint: true })) !== stamp) throw new Error("OhMyGame external module changed while reading");
      } finally {
        closeSync(file);
      }
      if (!Number.isSafeInteger(bytes) || BigInt(bytes) !== before.size || realpathSync(request.targetPath) !== physical
        || identity(statSync(physical, { bigint: true })) !== stamp || !isExistingPathWithinRoots(request.targetPath, roots)) {
        throw new Error("OhMyGame external module identity changed during authorization");
      }
      scope.assertCurrent();
      const result = { identity: stamp, bytes, contentHash: `sha256:${hash.digest("hex")}` };
      hashOperations += 1;
      verified.set(physical, result);
      return { bytes: result.bytes, contentHash: result.contentHash };
    },
    stats() { return { files: verified.size, hashOperations }; },
  });
}
