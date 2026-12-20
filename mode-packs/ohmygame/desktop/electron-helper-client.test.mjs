import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { launchElectronPlaytestHelper, verifyPlaytestRecording } from "./electron-helper-client.mjs";

async function temporary(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), "pi-own-playtest-test-"));
  t.after(async () => {
    const relative = path.relative(os.tmpdir(), base);
    if (!relative.startsWith("pi-own-playtest-test-") || path.isAbsolute(relative) || relative.includes(path.sep)) throw new Error("Unsafe test cleanup");
    await rm(base, { recursive: true, force: true });
  });
  return base;
}

class FakeElectron extends EventEmitter {
  connected = true;
  pid = 12345;
  stdout = new Readable({ read() {} });
  stderr = new Readable({ read() {} });
  messages = [];
  send(message, callback) {
    this.messages.push(message);
    callback?.(null);
    if (message.type === "initialize") queueMicrotask(() => this.emit("message", { type: "ready" }));
    if (message.type === "request") queueMicrotask(() => {
      const result = message.request.operation === "shutdown" ? { stopped: true } : { operation: message.request.operation };
      this.emit("message", { type: "response", id: message.id, result });
      if (message.request.operation === "shutdown") setImmediate(() => { this.connected = false; this.emit("exit", 0, null); });
    });
    if (message.type === "recording-result") this.emit("saved", message);
    return true;
  }
  disconnect() { this.connected = false; }
}

test("verifies a recording's private directory, content size and metadata", async (t) => {
  const base = await temporary(t);
  const parent = path.join(base, "ohmygame-recording-123");
  await mkdir(parent);
  const target = path.join(parent, "recording");
  await writeFile(target, "video");
  const file = { path: target, bytes: 5, title: "Agent playtest", duration: 5, mediaType: "video/mp4", extension: "mp4" };
  assert.equal((await verifyPlaytestRecording(base, file)).path, target);
  await assert.rejects(verifyPlaytestRecording(base, { ...file, bytes: 6 }), /changed/u);
  await assert.rejects(verifyPlaytestRecording(parent, { ...file, duration: 500 }), /metadata/u);
  const outside = path.join(base, "outside-recording");
  await writeFile(outside, "video");
  await assert.rejects(verifyPlaytestRecording(parent, { ...file, path: outside }), /outside/u);
});

test("helper client uses its private IPC, validates saved files and waits for a clean exit", async (t) => {
  const temp = await temporary(t);
  const fake = new FakeElectron();
  const failures = [];
  const saved = [];
  let args;
  const helper = await launchElectronPlaytestHelper({
    executable: process.execPath, sourceRoot: process.cwd(), frontendRoot: process.cwd(), temporaryRoot: temp,
    environment: { PATH: path.dirname(process.execPath), PRIVATE_TOKEN: "should-not-propagate" },
    onRecording: async (file) => { saved.push(file); return { assetId: "asset-1", name: "clip.mp4", duration: file.duration, bytes: file.bytes }; },
    onWatchState: () => {}, onFailure: (error) => failures.push(error),
    spawn(executable, arguments_, options) { args = { executable, arguments_, options }; return fake; },
  });
  assert.equal(args.options.windowsHide, true);
  assert.equal(args.options.env.TMP, helper.temporaryDirectory);
  assert.equal(args.options.env.TEMP, helper.temporaryDirectory);
  assert.equal(args.options.env.PRIVATE_TOKEN, undefined);
  assert.equal(await helper.request({ operation: "inspect", sessionId: "a" }).then((value) => value.operation), "inspect");
  const folder = path.join(helper.temporaryDirectory, "ohmygame-recording-abc");
  await mkdir(folder);
  const file = path.join(folder, "recording");
  await writeFile(file, "video");
  const reply = once(fake, "saved");
  fake.emit("message", { type: "recording-save", id: "save-1", file: { path: file, bytes: 5, title: "Playtest", duration: 3, mediaType: "video/webm", extension: "webm" } });
  const [receipt] = await reply;
  assert.equal(receipt.result.assetId, "asset-1");
  assert.equal(saved[0].path, file);
  await helper.close();
  assert.equal(failures.length, 0);
});

test("real child IPC preserves scope and recording receipt without starting a GUI", async (t) => {
  const temp = await temporary(t);
  const fixture = fileURLToPath(new URL("./fake-electron.fixture.mjs", import.meta.url));
  const failures = [];
  const helper = await launchElectronPlaytestHelper({
    executable: process.execPath, sourceRoot: process.cwd(), frontendRoot: process.cwd(), temporaryRoot: temp,
    environment: { PATH: path.dirname(process.execPath), SystemRoot: process.env.SystemRoot ?? "" },
    onRecording: async (file) => ({ assetId: "library-asset", name: "Game.mp4", duration: file.duration, bytes: file.bytes }),
    onWatchState: () => {}, onFailure: (error) => failures.push(error),
    spawn(executable, _arguments, options) { return spawn(executable, [fixture], options); },
  });
  assert.equal((await helper.request({ operation: "open" })).snapshot.sessionId, "game-1");
  assert.equal((await helper.request({ operation: "recordStop", sessionId: "game-1" })).recording.assetId, "library-asset");
  await helper.close();
  assert.deepEqual(failures, []);
});
