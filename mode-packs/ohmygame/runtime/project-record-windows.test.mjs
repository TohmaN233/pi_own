import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtempDisposable, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { adaptOhMyGameLazyProjects } from "./build-lazy-project-overlay.mjs";
import { adaptOhMyGameWorkspaceProjects } from "./build-workspace-safe-read-overlay.mjs";

const source = process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT
  ?? fileURLToPath(new URL("../../../apps/pi-web/runtime/ohmygame-source/f353687d74adb31044cbeaae5d7a16615be24253", import.meta.url));
const upstreamProjects = join(source, "dist/daemon/projects.js");

async function holdWithoutDeleteSharing(file) {
  const child = spawn("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-Command",
    "$file = [IO.File]::Open($env:PI_OHMYGAME_TEST_RECORD, 'Open', 'Read', 'Read'); " +
    "try { [Console]::WriteLine('ready'); [Console]::ReadLine() | Out-Null } finally { $file.Dispose() }",
  ], {
    windowsHide: true,
    env: { ...process.env, PI_OHMYGAME_TEST_RECORD: file },
  });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  try {
    const status = await Promise.race([
      once(lines, "line").then(([line]) => line),
      closed.then(([code]) => { throw new Error(`File hold exited with code ${code}`); }),
    ]);
    assert.equal(status, "ready");
  } catch (cause) {
    child.stdin.end();
    await closed;
    throw cause;
  } finally {
    lines.close();
  }
  return async () => {
    child.stdin.end();
    const [code] = await closed;
    assert.equal(code, 0);
  };
}

test("Windows project.json replacement waits for readers and preserves the previous record if the lock persists", {
  skip: process.platform !== "win32" || !existsSync(upstreamProjects), timeout: 20_000,
}, async () => {
  await using fixture = await mkdtempDisposable(join(tmpdir(), "pi-own-project-record-"));
  const destination = join(fixture.path, "project.json");
  const original = await readFile(upstreamProjects, "utf8");
  const patched = adaptOhMyGameLazyProjects(adaptOhMyGameWorkspaceProjects(original));
  const recordStart = patched.indexOf("async function writeRecord(");
  const recordEnd = patched.indexOf("\n/**", recordStart);
  assert.ok(recordStart >= 0 && recordEnd > recordStart);
  const imports = `import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as projectRecordDelay } from "node:timers/promises";`;
  const { writeRecord } = await import("data:text/javascript," + encodeURIComponent(
    imports + "\nexport " + patched.slice(recordStart, recordEnd),
  ));
  await writeFile(destination, '{"version":2,"name":"previous"}\n');
  const release = await holdWithoutDeleteSharing(destination);
  const writing = writeRecord(dirname(destination), { version: 2, name: "next" });
  try {
    const state = await Promise.race([writing.then(() => "done"), delay(100).then(() => "pending")]);
    assert.equal(state, "pending");
  } finally { await release(); }
  await writing;
  const next = await readFile(destination, "utf8");
  assert.equal(JSON.parse(next).name, "next");
  const releaseLongHold = await holdWithoutDeleteSharing(destination);
  try {
    await assert.rejects(writeRecord(dirname(destination), { version: 2, name: "failed" }), { code: "EPERM", syscall: "rename" });
    assert.equal(await readFile(destination, "utf8"), next);
    assert.deepEqual(await readdir(fixture.path), ["project.json"]);
  } finally { await releaseLongHold(); }
});
