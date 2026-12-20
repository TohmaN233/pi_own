import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parentPort, workerData } from "node:worker_threads";
import { createSynchronousRpcClient } from "../sync-bridge/sync-rpc.mjs";
import { workerChannel } from "../runtime/worker-channel.mjs";
import { createWorkerLifecycle } from "../runtime/lifecycle.mjs";
import { createWorkerModelCatalog } from "./model-catalog.mjs";
import { attachWorkerModelExecution } from "./model-execution.mjs";

const scope = new AsyncLocalStorage();
const channel = workerChannel(parentPort);
const synchronous = createSynchronousRpcClient(workerData.syncPort);
globalThis.__PI_OWN_OHMYGAME_LIFECYCLE__ = createWorkerLifecycle();
globalThis.__PI_OWN_OHMYGAME_MODELS__ = createWorkerModelCatalog({ call: (request) => synchronous.call("models", request), resolveScope: () => scope.getStore() ?? {} });
globalThis.__PI_OWN_OHMYGAME_MODEL_EXECUTION__ = attachWorkerModelExecution(channel, {
  resolveAdmission: ({ projectId } = {}) => {
    const current = scope.getStore();
    return current?.ownerSessionId ? { admission: `ticket:${current.ownerSessionId}`, projectId } : undefined;
  },
});
const { createApp } = await import(pathToFileURL(path.join(workerData.sourceRoot, "dist", "daemon", "app.js")).href);
const app = createApp({ dataDirectory: path.join(workerData.directory, "data"), piAgentDirectory: path.join(workerData.directory, "isolated-pi"),
  createSession: async () => { throw new Error("This metadata test must never execute a coding session"); },
  imageFetch: async (url) => { throw new Error(`Unproxied Worker image fetch to ${String(url)}`); },
});
app.addHook("onRequest", (request, _reply, done) => {
  const ownerSessionId = request.headers["x-test-owner"];
  scope.run({ ownerSessionId }, done);
});
parentPort.on("message", async (message) => {
  if (!message || typeof message.operation !== "string") return;
  const { requestId, operation, request } = message;
  try {
    if (operation === "close") {
      await app.close();
      globalThis.__PI_OWN_OHMYGAME_MODEL_EXECUTION__.close();
      workerData.syncPort.close();
      parentPort.postMessage({ requestId, value: "closed" });
      parentPort.close();
      return;
    }
    const response = await app.inject(request);
    parentPort.postMessage({ requestId, value: { statusCode: response.statusCode, body: response.body } });
  } catch (error) { parentPort.postMessage({ requestId, error: error.stack }); }
});
parentPort.postMessage({ ready: true });
