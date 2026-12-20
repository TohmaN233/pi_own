import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { MessageChannel, Worker } from "node:worker_threads";
import { attachParentSessionBroker } from "./broker-ipc.mjs";
import { workerChannel } from "./worker-channel.mjs";
import { createSynchronousRpcServer } from "../sync-bridge/sync-rpc.mjs";

test("real upstream AgentManager plans, snapshots, Undoes and restores through the sole Host SessionManager", { skip: !process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT, timeout: 30_000 }, async () => {
  const sourceRoot = process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT;
  const sdk = fileURLToPath(new URL("../../../apps/pi-web/node_modules/@earendil-works/pi-coding-agent/dist/index.js", import.meta.url));
  const { SessionManager } = await import(pathToFileURL(sdk).href);
  const { CheckpointStore } = await import(pathToFileURL(path.join(sourceRoot, "dist/daemon/checkpoints.js")).href);
  const directory = await mkdtemp(path.join(tmpdir(), "pi-own-ohmygame-test-"));
  const workspacePath = path.join(directory, "workspace");
  const storagePath = path.join(directory, "storage");
  await Promise.all([mkdir(workspacePath), mkdir(storagePath)]);
  await writeFile(path.join(workspacePath, "game.txt"), "before\n");
  const project = { id: "game-project", name: "Game", type: "web-game", workspacePath, storagePath, updatedAt: new Date().toISOString(), preview: { status: "waiting" } };
  const manager = SessionManager.create(workspacePath, path.join(directory, "host-sessions"));
  const conversation = { sessionPath: path.join(directory, "unopened-upstream.jsonl"), summary: { id: "conversation", projectId: project.id, title: "Game conversation", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), messageCount: 0 } };
  const binding = Object.freeze({ sessionId: "host-owner", projectId: project.id, conversationId: conversation.summary.id });
  const listeners = new Set();
  const checkpointStore = new CheckpointStore();
  let navigations = 0;
  const session = {
    get messages() { return manager.buildSessionContext().messages; },
    sessionManager: manager,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async prompt(prompt) {
      const user = { role: "user", content: prompt, timestamp: Date.now() };
      for (const listener of listeners) listener({ type: "message_start", message: user });
      const commit = await checkpointStore.snapshot(project);
      manager.appendCustomEntry("ohmygame-checkpoint", { version: 1, commit });
      for (const listener of listeners) listener({ type: "message_end", message: user });
      manager.appendMessage(user);
      await writeFile(path.join(workspacePath, "game.txt"), "after\n");
    },
    async navigateTree(id) { navigations++; manager.branch(id); return { cancelled: false }; },
    async abort() {},
    async dispose() {},
  };
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(new URL("./agent-manager-worker.fixture.mjs", import.meta.url), { workerData: { sourceRoot, project, conversation, syncPort: port2 }, transferList: [port2] });
  const broker = attachParentSessionBroker(workerChannel(worker), { createSession: async () => session, resolveBinding: (projectId, conversationId) => projectId === binding.projectId && conversationId === binding.conversationId ? binding : undefined });
  const synchronous = createSynchronousRpcServer(port1, (method, args) => broker.invokeSynchronous(method, args));
  try {
    const result = await new Promise((resolve, reject) => {
      worker.on("message", (message) => { if (message.type === "fixture-result") resolve(message); });
      worker.once("error", reject);
      worker.once("exit", (code) => reject(new Error(`AgentManager worker exited ${code}`)));
    });
    assert.equal(result.error, undefined, result.error);
    assert.equal(result.result, "completed");
    assert.equal(result.changed, "after\n");
    assert.equal(result.restored, "before\n");
    assert.deepEqual(result.undone.changed, ["game.txt"]);
    assert.deepEqual(result.planState, { mode: "normal" });
    assert.equal(navigations, 1);
    const branch = manager.getBranch();
    assert.ok(branch.some((entry) => entry.type === "custom" && entry.customType === "ohmygame-plan"));
    assert.ok(branch.some((entry) => entry.type === "custom" && entry.customType === "ohmygame-checkpoint-restored"));
    assert.ok(manager.getEntry(result.checkpoint));
  } finally {
    synchronous.close();
    await worker.terminate();
    await broker.close();
    await checkpointStore.settled(project);
    const target = await realpath(directory);
    const root = await realpath(tmpdir());
    const relative = path.relative(root, target);
    assert.ok(relative && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
    await rm(target, { recursive: true, force: true });
  }
});
