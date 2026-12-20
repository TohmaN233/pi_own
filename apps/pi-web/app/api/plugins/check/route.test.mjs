import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { POST } = await jiti.import("./route.ts");

test("plugin update checks reject untrusted requests before remote work", async () => {
  const request = (headers) => new Request("http://localhost/api/plugins/check", {
    method: "POST", headers, body: JSON.stringify({ cwd: process.cwd() }),
  });
  assert.equal((await POST(request({ host: "untrusted.example", "content-type": "application/json" }))).status, 403);
  assert.equal((await POST(request({ host: "localhost", origin: "https://untrusted.example", "content-type": "application/json" }))).status, 403);
  assert.equal((await POST(request({ host: "localhost", "content-type": "text/plain" }))).status, 415);
});
