import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createPlaytestHelperEndpoint } from "./electron-helper-core.mjs";

function channel() {
  const peer = new EventEmitter();
  peer.connected = true;
  peer.send = (message, callback) => { queueMicrotask(() => peer.emit("out", message)); callback?.(null); };
  return peer;
}

async function response(peer, id) {
  for (;;) {
    const [event] = await once(peer, "out");
    if (event.type === "response" && event.id === id) return event;
  }
}

test("forwards cancellation, recording receipts and watch state to the upstream driver", async () => {
  const peer = channel();
  let saved;
  let driverClosed = 0;
  let shutdown = 0;
  const endpoint = createPlaytestHelperEndpoint({
    channel: peer,
    createDriver({ saveRecording, onWatchState }) {
      saved = saveRecording;
      return {
        available: true,
        request(request, signal) {
          if (request.operation === "open") return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
          return { operation: request.operation };
        },
        setVisible(visible) { const state = { visible, activeSessions: 1 }; onWatchState(state); return state; },
        close() { driverClosed++; },
      };
    },
    onShutdown() { shutdown++; },
  });
  await endpoint.ready;
  const reply = response(peer, "one");
  peer.emit("message", { type: "request", id: "one", request: { operation: "open" } });
  await new Promise((resolve) => setImmediate(resolve));
  peer.emit("message", { type: "cancel", id: "one" });
  assert.match((await reply).error, /cancelled/u);
  const saveMessage = once(peer, "out");
  const save = saved({ path: "recording" });
  const [event] = await saveMessage;
  assert.equal(event.type, "recording-save");
  peer.emit("message", { type: "recording-result", id: event.id, result: { assetId: "library-1" } });
  assert.deepEqual(await save, { assetId: "library-1" });
  const watchMessage = once(peer, "out");
  peer.emit("message", { type: "request", id: "two", request: { operation: "setVisible", visible: true } });
  const [watch] = await watchMessage;
  assert.equal(watch.type, "watch-state");
  assert.equal(watch.state.visible, true);
  await new Promise((resolve) => setImmediate(resolve));
  const closeMessage = response(peer, "three");
  peer.emit("message", { type: "request", id: "three", request: { operation: "shutdown" } });
  assert.deepEqual((await closeMessage).result, { stopped: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(shutdown, 1);
  assert.equal(driverClosed, 1);
  await endpoint.disconnect();
});

test("does not pretend normal Node is an Electron main process", async () => {
  const entry = fileURLToPath(new URL("./electron-helper-entry.mjs", import.meta.url));
  const child = spawn(process.execPath, [entry], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  let error = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { error += chunk; });
  const [code] = await once(child, "exit");
  assert.notEqual(code, 0);
  assert.match(error, /requires an Electron helper/u);
});
