import { parentPort, workerData } from "node:worker_threads";
import { createSynchronousRpcClient } from "./sync-rpc.mjs";

const client = createSynchronousRpcClient(workerData.port, { timeoutMs: workerData.timeoutMs });
try {
  if (workerData.case === "timeout") {
    try { client.call("delayedMutation"); }
    catch (error) {
      let next;
      try { client.call("read"); } catch (failure) { next = failure.message; }
      parentPort.postMessage({ error: error.message, fenced: client.fenced, next });
    }
  } else {
    const first = client.call("appendCustomEntry", "ohmygame-plan", { mode: "planning" });
    const branch = client.call("getBranch");
    const context = client.call("buildSessionContext");
    const big = client.call("large");
    let denied;
    try { client.call("forbidden"); } catch (error) { denied = `${error.name}: ${error.message}`; }
    const second = client.call("appendCustomEntry", "ohmygame-checkpoint", { commit: "abc" });
    client.call("branch", first);
    const rewound = client.call("getBranch");
    parentPort.postMessage({ first, second, branch, context, bigLength: big.length, denied, rewound });
  }
} catch (error) {
  parentPort.postMessage({ fatal: error instanceof Error ? error.stack : String(error) });
}
workerData.port.close();
