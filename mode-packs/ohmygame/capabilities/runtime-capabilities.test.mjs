import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { attachHostCapabilities, attachWorkerCapabilities } from "./runtime-capabilities.mjs";
import { adaptOhMyGameCapabilitiesApp } from "./build-overlay.mjs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

function channels() {
  const host = new EventEmitter();
  const worker = new EventEmitter();
  for (const [a, b] of [[host, worker], [worker, host]]) {
    a.connected = true;
    a.send = (message, done) => { queueMicrotask(() => b.emit("message", structuredClone(message))); done?.(); };
  }
  return { host, worker };
}

test("actual closures, updates, cancellation, snapshots and revoked leases cross the bridge", async () => {
  const { host, worker } = channels();
  const service = attachWorkerCapabilities(worker);
  let authorized = true;
  const client = attachHostCapabilities(host, { validate() { if (!authorized) throw new Error("lease revoked"); } });
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  const descriptor = await service.register({
    workspacePath: process.cwd(),
    tools: [{ name: "project_write", label: "write", description: "test", parameters: { type: "object" }, async execute(id, params, signal, update) {
      assert.equal(id, "call-1"); assert.deepEqual(params, { value: 2 });
      update({ content: [{ type: "text", text: "writing" }], details: { progress: 1 } });
      started();
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      return { content: [{ type: "text", text: "cancelled" }], details: { cancelled: signal.aborted } };
    } }],
    resolvePluginSkills: async () => [], mcpConfig: { mcpServers: {} }, guardMcp: async () => "plugin disabled", guardTool: async () => {},
    snapshotBeforeMessage: async () => "a".repeat(40),
    turnNotice: async () => "Restored workspace files",
  });
  const controller = new AbortController();
  const updates = [];
  const result = client.execute(descriptor.id, "project_write", "call-1", { value: 2 }, controller.signal, (update) => updates.push(update));
  await startedPromise;
  controller.abort();
  assert.equal((await result).details.cancelled, true);
  assert.equal(updates[0].details.progress, 1);
  assert.equal(await client.snapshot(descriptor.id), "a".repeat(40));
  assert.equal(await client.turnNotice(descriptor.id), "Restored workspace files");
  assert.equal(await client.guardMcp(descriptor.id), "plugin disabled");
  authorized = false;
  await assert.rejects(client.snapshot(descriptor.id), /lease revoked/);
  authorized = true;
  await client.release(descriptor.id);
  await assert.rejects(client.snapshot(descriptor.id), /no longer available/);
  client.close(); await service.close();
});

test("capability registration refuses a missing dynamic tool guard", async () => {
  const { worker } = channels();
  const service = attachWorkerCapabilities(worker);
  await assert.rejects(service.register({ tools: [], resolvePluginSkills: async () => [], snapshotBeforeMessage: async () => "a".repeat(40), guardMcp: async () => undefined, turnNotice: async () => undefined }), /incomplete/);
  await assert.rejects(service.register({ tools: [], resolvePluginSkills: async () => [], snapshotBeforeMessage: async () => "a".repeat(40), guardMcp: async () => undefined, guardTool: async () => undefined }), /incomplete/);
  await service.close();
});

test("failed capability cleanup stays fenced and can be explicitly retried", async () => {
  const { host, worker } = channels();
  const service = attachWorkerCapabilities(worker);
  const client = attachHostCapabilities(host, { validate() {} });
  let closeCalls = 0;
  const descriptor = await service.register({ workspacePath: process.cwd(), tools: [], resolvePluginSkills: async () => [],
    mcpConfig: { mcpServers: {} }, guardMcp: async () => undefined, guardTool: async () => {},
    snapshotBeforeMessage: async () => "a".repeat(40), turnNotice: async () => undefined,
    async close() { if (++closeCalls === 1) throw new Error("context cleanup failed"); } });
  await assert.rejects(client.release(descriptor.id), /context cleanup failed/u);
  await assert.rejects(client.snapshot(descriptor.id), /draining or cleanup failed/u);
  await client.release(descriptor.id);
  assert.equal(closeCalls, 2);
  await assert.rejects(client.snapshot(descriptor.id), /no longer available/u);
  client.close(); await service.close();
});

test("capability overlay pins the complete upstream createSession block", async () => {
  const source = await readFile(fileURLToPath(new URL("../../../apps/pi-web/runtime/ohmygame-source/f353687d74adb31044cbeaae5d7a16615be24253/dist/daemon/app.js", import.meta.url)), "utf8");
  const adapted = adaptOhMyGameCapabilitiesApp(source);
  assert.ok(adapted.includes("snapshotBeforeMessage: () => snapshotWorkspace(project)"));
  assert.ok(adapted.includes("turnNotice: () => readWorkspaceNotice(project)"));
  assert.ok(adapted.includes("tools: [...projectTools, ...pluginTools]"));
  assert.throws(() => adaptOhMyGameCapabilitiesApp(source.replace("const selected = await conversations.model", "const selected = await changed.model")), /differs/);
  assert.throws(() => adaptOhMyGameCapabilitiesApp(adapted), /injection point/);
});
