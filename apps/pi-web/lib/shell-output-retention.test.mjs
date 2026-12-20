import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { retainClosedShellOutput, sweepShellOutput } from "./shell-output-retention.ts";

test("shell retention reclaims only registered, closed SDK output", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-shell-retention-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agent = join(root, "agent"), tempRoot = join(root, "tmp");
  await mkdir(tempRoot);
  const old = join(tempRoot, "pi-powershell-0000000000000001.log");
  const recent = join(tempRoot, "pi-bash-0000000000000002.log");
  const unmanaged = join(tempRoot, "pi-bash-0000000000000003.log");
  for (const file of [old, recent, unmanaged]) await writeFile(file, "abcdef");
  const options = { tempRoot, maxAgeMs: 100, maxBytes: 10 };
  await retainClosedShellOutput(agent, old, { ...options, now: 100 });
  await retainClosedShellOutput(agent, recent, { ...options, now: 110 });
  await assert.rejects(readFile(old), { code: "ENOENT" });
  assert.equal(await readFile(recent, "utf8"), "abcdef");
  assert.deepEqual(await sweepShellOutput(agent, { ...options, now: 211 }), { files: 1, bytes: 6 });
  assert.equal(await readFile(unmanaged, "utf8"), "abcdef");
  assert.deepEqual(await sweepShellOutput(agent, { ...options, now: 212 }), { files: 0, bytes: 0 });
  await assert.rejects(retainClosedShellOutput(agent, unmanaged, { tempRoot: root }), /Unexpected native shell output path/u);
});

test("reclaiming an oversized spill preserves smaller logs and a replaced filename", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-shell-retention-identity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agent = join(root, "agent"), tempRoot = join(root, "tmp");
  await mkdir(tempRoot);
  const retained = join(tempRoot, "pi-bash-0000000000000010.log");
  const oversized = join(tempRoot, "pi-bash-0000000000000011.log");
  const options = { tempRoot, maxAgeMs: 100, maxBytes: 8 };
  await writeFile(retained, "abcd");
  await retainClosedShellOutput(agent, retained, { ...options, now: 100 });
  await writeFile(oversized, "abcdefghijkl");
  await retainClosedShellOutput(agent, oversized, { ...options, now: 110 });
  await assert.rejects(readFile(oversized), { code: "ENOENT" });
  assert.equal(await readFile(retained, "utf8"), "abcd");
  await rename(retained, join(tempRoot, "old-log"));
  await writeFile(retained, "abcd");
  assert.deepEqual(await sweepShellOutput(agent, { ...options, now: 300 }), { files: 0, bytes: 0 });
  assert.equal(await readFile(retained, "utf8"), "abcd");
});
