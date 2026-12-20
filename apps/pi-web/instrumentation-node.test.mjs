import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

test("Node instrumentation does not import the game bootstrap for unselected modes or an absent journal", async () => {
  const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), "ohmygame-instrumentation-"));
  const listeners = new Map(["SIGINT", "SIGTERM"].map((signal) => [signal, new Set(process.listeners(signal))]));
  let selected = { all: true, modules: ["all"] };
  let calls = 0;
  const { registerNodeInstrumentation } = await createJiti(import.meta.url, { moduleCache: false, virtualModules: {
    "@earendil-works/pi-coding-agent": { getAgentDir: () => root },
    "./lib/http-dispatcher": { configureHttpDispatcher() {} },
    "./lib/agent-event-stream": { closeAllAgentEventStreams() {} },
    "./lib/startup-config": { getStartupConfig: () => selected },
    "./lib/ohmygame-background-bootstrap": { registerOhMyGameBackgroundBootstrap() { calls++; return Promise.resolve(); } },
  } }).import("./instrumentation-node.ts");
  const loadedSqlite = () => process.moduleLoadList.filter((name) => name.includes("sqlite"));
  const before = loadedSqlite();
  try {
    registerNodeInstrumentation();
    await new Promise(setImmediate);
    assert.equal(calls, 0, "all-mode startup without a journal must not load the game bootstrap");
    assert.deepEqual(loadedSqlite(), before);
    mkdirSync(path.join(root, "ohmygame/runtime-data"), { recursive: true });
    writeFileSync(path.join(root, "ohmygame/runtime-data/background-jobs.sqlite"), "only the existence gate is under test");
    selected = { all: false, modules: ["general", "coding"] };
    registerNodeInstrumentation();
    await new Promise(setImmediate);
    assert.equal(calls, 0, "a stored journal cannot enable an unselected module");
    assert.deepEqual(loadedSqlite(), before);
    selected = { all: false, modules: ["module:ohmygame"] };
    registerNodeInstrumentation();
    await new Promise(setImmediate);
    assert.equal(calls, 1, "selected custom modules delegate identity validation to the Host bootstrap");
  } finally {
    for (const [signal, previous] of listeners) for (const listener of process.listeners(signal)) if (!previous.has(listener)) process.off(signal, listener);
    const target = realpathSync(root);
    assert.equal(path.dirname(target).toLowerCase(), realpathSync(os.tmpdir()).toLowerCase());
    assert.ok(path.basename(target).startsWith("ohmygame-instrumentation-"));
    rmSync(target, { recursive: true, force: true });
  }
});
