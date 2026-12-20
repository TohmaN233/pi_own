import assert from "node:assert/strict";
import { createJiti } from "jiti";
import test from "node:test";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createHostLauncherLifetime } = await jiti.import("./host-launcher-lifetime.ts");
const { GET } = await jiti.import("../app/api/host/presence/route.ts");

test("the launcher or any open Pi Web page keeps the Host alive, including across reloads", async (t) => {
  let time = 0, launcher = true, stops = 0;
  globalThis.__piWebLauncherLifetime = createHostLauncherLifetime({
    terminalPresent: () => launcher, stop: async () => { stops++; },
    onStopError: assert.fail, graceMs: 15, now: () => time,
  });
  t.after(() => { delete globalThis.__piWebLauncherLifetime; });
  const lifetime = globalThis.__piWebLauncherLifetime;
  const page = () => GET(new Request("http://127.0.0.1:30141/api/host/presence", {
    headers: { host: "127.0.0.1:30141", "sec-fetch-site": "same-origin" },
  }));
  const first = page();
  const second = page();
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  await first.body.cancel();
  await second.body.cancel();
  await lifetime.check();
  time = 100;
  await lifetime.check();
  assert.equal(stops, 0, "the launching terminal still owns the Host");
  const reopened = page();
  launcher = false;
  time = 200;
  await lifetime.check();
  assert.equal(stops, 0, "closing only the terminal does not drain an open page");
  await reopened.body.cancel();
  await lifetime.check();
  time = 214;
  const reload = page();
  await reload.body.cancel();
  await lifetime.check();
  time = 228;
  await lifetime.check();
  assert.equal(stops, 0, "refresh resets the no-owner grace");
  time = 229;
  await lifetime.check();
  await lifetime.check();
  assert.equal(stops, 1);
});

test("a refused shutdown is retried without treating another live page as idle", async () => {
  let time = 0, attempts = 0;
  const errors = [];
  const lifetime = createHostLauncherLifetime({
    terminalPresent: () => false, graceMs: 3, now: () => time,
    stop: async () => { if (++attempts === 1) throw new Error("running turn"); },
    onStopError: (error) => errors.push(error.message),
  });
  await lifetime.check(); time = 3; await lifetime.check();
  assert.deepEqual(errors, ["running turn"]);
  const close = lifetime.acquirePage();
  time = 8; await lifetime.check();
  assert.equal(attempts, 1);
  close(); await lifetime.check(); time = 11; await lifetime.check();
  assert.equal(attempts, 2);
});

