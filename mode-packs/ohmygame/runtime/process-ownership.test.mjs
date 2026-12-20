import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";

test("terminating a Worker cannot certify ownership cleanup of its spawned processes", { timeout: 10_000 }, async () => {
  const worker = new Worker(`const { parentPort } = require('node:worker_threads');
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio:'ignore',windowsHide:true});
child.once('error', error => parentPort.postMessage({error:error.message}));
child.once('spawn', () => { child.unref(); parentPort.postMessage({pid:child.pid, ipcConnected:Boolean(process.connected)}); });
setInterval(() => {}, 1000);`, { eval: true });
  let pid;
  try {
    const result = await new Promise((resolve, reject) => { worker.once("message", resolve); worker.once("error", reject); });
    if (result.error) throw new Error(result.error);
    pid = result.pid;
    assert.ok(Number.isInteger(pid) && pid > 0 && pid !== process.pid);
    assert.equal(result.ipcConnected, false);
    await worker.terminate();
    // This exact PID came from the test's spawn event and has no descendants.
    assert.doesNotThrow(() => process.kill(pid, 0));
  } finally {
    await worker.terminate();
    if (pid) {
      try { process.kill(pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
      let exited = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        try { process.kill(pid, 0); }
        catch (error) { if (error.code !== "ESRCH") throw error; exited = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(exited, true, "The test-owned child must exit before completion");
    }
  }
});
