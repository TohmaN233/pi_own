import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createOhMyGameDaemonService } from "./daemon-service.mjs";
import { stageLifecycleTestSource } from "./lifecycle-test-fixture.mjs";

// The parent owns this process and removes its private directory after exit.
// Deliberately unconfirmed production shutdown gets no force-cleanup API.
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
let directory;
try {
  directory = await mkdtemp(path.join(tmpdir(), "pi-own-ohmygame-test-"));
  process.send({ type: "directory", directory });
  const sourceRoot = await stageLifecycleTestSource(process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT, path.join(directory, "source"));
  const appPath = path.join(sourceRoot, "dist", "daemon", "app.js");
  const source = await readFile(appPath, "utf8");
  const marker = "checkpoints: {\n            snapshot: snapshotWorkspace,";
  assert.equal(source.split(marker).length, 2);
  await writeFile(appPath, source.replace(marker, 'checkpoints: {\n            snapshot: async () => { throw new Error("injected final checkpoint failure"); },'));
  const { SessionManager } = await import(pathToFileURL(fileURLToPath(new URL("../../../apps/pi-web/node_modules/@earendil-works/pi-coding-agent/dist/index.js", import.meta.url))).href);
  const { CheckpointStore } = await import(pathToFileURL(path.join(sourceRoot, "dist", "daemon", "checkpoints.js")).href);
  const checkpoints = new CheckpointStore();
  const started = deferred();
  const finished = deferred();
  let disposed = false;
  const service = createOhMyGameDaemonService({ sourceRoot, dataDirectory: path.join(directory, "data"), shutdownTimeoutMs: 500, logger: () => {},
    async createSession({ project }) {
      const manager = SessionManager.create(project.workspacePath, path.join(directory, "host-sessions"));
      const listeners = new Set();
      return { sessionManager: manager, get messages() { return manager.buildSessionContext().messages; },
        async prompt(text) {
          const user = { role: "user", content: text, timestamp: Date.now() };
          for (const listener of listeners) listener({ type: "message_start", message: user });
          const commit = await checkpoints.snapshot(project);
          manager.appendCustomEntry("ohmygame-checkpoint", { version: 1, commit });
          for (const listener of listeners) listener({ type: "message_end", message: user });
          manager.appendMessage(user);
          started.resolve(); await finished.promise;
        },
        async abort() { finished.resolve(); }, async dispose() { disposed = true; },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  });
  const lease = await service.acquire({ modeId: "ohmygame", sessionId: "failed-owner" });
  const call = (method, endpoint, body) => lease.gateway(new Request(`http://host${endpoint}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }), endpoint, { queryIsOriginal: true });
  const project = await (await call("POST", "/projects", { name: "Permanent checkpoint failure", type: "general" })).json();
  const conversation = await (await call("POST", `/projects/${project.id}/conversations`, {})).json();
  service.registerSessionBinding({ sessionId: "failed-owner", projectId: project.id, conversationId: conversation.id });
  assert.equal((await call("POST", `/projects/${project.id}/conversations/${conversation.id}/turns`, { prompt: "local synthetic work" })).status, 202);
  await started.promise;
  await assert.rejects(lease.release(), /durability could not be confirmed/u);
  await assert.rejects(service.close(), /durability could not be confirmed/u);
  await assert.rejects(service.close(), /durability could not be confirmed/u);
  assert.equal(disposed, false);
  assert.equal(service.status().leases, 1);
  assert.equal(service.status().bindings, 1);
  assert.equal(service.status().closed, false);
  assert.equal(service.status().fenced, false);
  await new Promise((resolve, reject) => process.send({ type: "result", ok: true }, (error) => error ? reject(error) : resolve()));
  process.exit(0);
} catch (error) {
  await new Promise((resolve) => process.send({ type: "result", ok: false, error: error.stack, directory }, resolve));
  process.exit(1);
}
