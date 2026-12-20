import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { createChildSessionFactory } from "./broker-ipc.mjs";
import { workerChannel } from "./worker-channel.mjs";
import { createSynchronousRpcClient } from "../sync-bridge/sync-rpc.mjs";

try {
  const { AgentManager } = await import(pathToFileURL(path.join(workerData.sourceRoot, "dist/daemon/agent.js")).href);
  const { RuntimeEventBus } = await import(pathToFileURL(path.join(workerData.sourceRoot, "dist/shared/events.js")).href);
  const { CheckpointStore } = await import(pathToFileURL(path.join(workerData.sourceRoot, "dist/daemon/checkpoints.js")).href);
  const store = new CheckpointStore();
  const events = new RuntimeEventBus();
  const project = workerData.project;
  const conversation = workerData.conversation;
  const manager = new AgentManager(events, {
    createSession: createChildSessionFactory(workerChannel(parentPort), createSynchronousRpcClient(workerData.syncPort)),
    checkpoints: { snapshot: (value) => store.snapshot(value), changed: (value, from, to) => store.summarize(value, from, to) },
  });
  try {
    manager.restorePlanState(conversation, { mode: "awaiting_approval", plan: { steps: [{ step: "Inspect", status: "pending" }] } });
    await manager.cancelPlan(project, conversation);
    const result = await manager.prompt(project, conversation, "Change the game file").result;
    const checkpoint = events.since(project.id).find((event) => event.type === "checkpoint.created");
    if (!checkpoint) throw new Error("Upstream AgentManager did not observe its real Host checkpoint");
    const changed = await readFile(path.join(project.workspacePath, "game.txt"), "utf8");
    const undone = await manager.undoCheckpoint(project, conversation, checkpoint.data.checkpointId, (range) => store.undo(project, range));
    const restored = await readFile(path.join(project.workspacePath, "game.txt"), "utf8");
    await manager.restoreCheckpoint(project, conversation, checkpoint.data.checkpointId, (commit, rewind) => store.restore(project, commit, rewind));
    parentPort.postMessage({ type: "fixture-result", result, checkpoint: checkpoint.data.checkpointId, changed, restored, undone, events: events.since(project.id).map((event) => event.type), planState: manager.planState(conversation) });
  } finally { await manager.close(); }
} catch (error) {
  parentPort.postMessage({ type: "fixture-result", error: error.stack });
}
