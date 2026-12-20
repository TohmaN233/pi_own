import { join } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { parentPort, workerData } from "node:worker_threads";

process.env.PI_CODING_AGENT_DIR = join(workerData.directory, "agent");
process.env.OHMYGAME_WORKER_PROBE = "worker-only";
try {
  const { createApp } = await import(pathToFileURL(join(workerData.sourceRoot, "dist/daemon/app.js")).href);
  const sharp = createRequire(join(workerData.sourceRoot, "package.json"))("sharp");
  const image = await sharp({ create: { width: 2, height: 2, channels: 4, background: "#ffffff" } }).png().toBuffer();
  const app = createApp({ dataDirectory: join(workerData.directory, "data"), piAgentDirectory: process.env.PI_CODING_AGENT_DIR,
    createSession: async () => { throw new Error("A Host session broker is required"); } });
  try {
    const result = await app.inject({ method: "POST", url: "/projects", payload: {} });
    parentPort.postMessage({ status: result.statusCode, project: result.json(), imageBytes: image.length, env: process.env.OHMYGAME_WORKER_PROBE });
  } finally { await app.close(); }
} catch (error) {
  parentPort.postMessage({ error: error instanceof Error ? error.stack : String(error) });
}
