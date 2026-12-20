import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Worker } from "node:worker_threads";

const sourceRoot = fileURLToPath(new URL("../../../apps/pi-web/runtime/ohmygame-source/f353687d74adb31044cbeaae5d7a16615be24253/", import.meta.url));

test("the actual upstream app and native image library initialize in an isolated worker", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-own-game-worker-"));
  const original = process.env.OHMYGAME_WORKER_PROBE;
  const env = Object.fromEntries(["SystemRoot", "WINDIR", "PATH", "TEMP", "TMP"].flatMap((key) => process.env[key] ? [[key, process.env[key]]] : []));
  Object.assign(env, { HOME: directory, USERPROFILE: directory, PI_OFFLINE: "1" });
  const worker = new Worker(new URL("./test-upstream-worker.mjs", import.meta.url), {
    workerData: { directory, sourceRoot }, env,
  });
  try {
    const result = await new Promise((resolveResult, reject) => {
      worker.once("message", resolveResult);
      worker.once("error", reject);
      worker.once("exit", (code) => { if (code !== 0) reject(new Error(`Upstream test worker exited: ${code}`)); });
    });
    if (result.error) throw new Error(result.error);
    assert.equal(result.status, 201);
    assert.ok(result.project.id);
    assert.ok(result.imageBytes > 0);
    assert.equal(result.env, "worker-only");
    assert.equal(process.env.OHMYGAME_WORKER_PROBE, original);
  } finally {
    await worker.terminate();
    if (!resolve(directory).startsWith(`${resolve(tmpdir())}${sep}`)) throw new Error("Unsafe game worker test cleanup");
    await rm(directory, { recursive: true, force: true });
  }
});
