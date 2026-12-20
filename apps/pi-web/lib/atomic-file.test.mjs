import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const { readPrivateFile, writePrivateFileAtomic, writePrivateFileAtomicSync } = await import("./atomic-file.ts");

function createTempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-atomic-file-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("atomically replaces a file with restrictive permissions", (t) => {
  const root = createTempRoot(t);
  const destination = path.join(root, "models.json");
  fs.writeFileSync(destination, "old", { mode: 0o644 });

  writePrivateFileAtomicSync(destination, "new");

  assert.equal(fs.readFileSync(destination, "utf8"), "new");
  assert.deepEqual(fs.readdirSync(root), ["models.json"]);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(destination).mode & 0o777, 0o600);
  }
});

test("keeps the destination and removes the temporary file when replacement fails", (t) => {
  const root = createTempRoot(t);
  const destination = path.join(root, "models.json");
  fs.mkdirSync(destination);

  assert.throws(() => writePrivateFileAtomicSync(destination, "new"));
  assert.equal(fs.statSync(destination).isDirectory(), true);
  assert.deepEqual(fs.readdirSync(root), ["models.json"]);
});

test("concurrent writes to one task record are serialized in submission order", async (t) => {
  const root = createTempRoot(t);
  const destination = path.join(root, "host-task.json");
  fs.writeFileSync(destination, "{}");
  await Promise.all(Array.from({ length: 128 }, (_, index) =>
    writePrivateFileAtomic(destination, JSON.stringify({ index }))));
  assert.deepEqual(JSON.parse(fs.readFileSync(destination, "utf8")), { index: 127 });
  assert.deepEqual(fs.readdirSync(root), ["host-task.json"]);
});

test("concurrent Host readers and writers observe complete records", async (t) => {
  const root = createTempRoot(t);
  const destination = path.join(root, "host-task.json");
  fs.writeFileSync(destination, '{"index":-1}');
  const calls = Array.from({ length: 128 }, (_, index) => [
    writePrivateFileAtomic(destination, JSON.stringify({ index })),
    readPrivateFile(destination).then((text) => assert.equal(JSON.parse(text).index, index)),
  ]).flat();
  await Promise.all(calls);
  assert.deepEqual(fs.readdirSync(root), ["host-task.json"]);
});

test("a failed task write is reported, cleaned up, and does not poison later writes", async (t) => {
  const root = createTempRoot(t);
  const destination = path.join(root, "host-task.json");
  fs.mkdirSync(destination);
  await assert.rejects(writePrivateFileAtomic(destination, "{}"));
  assert.deepEqual(fs.readdirSync(root), ["host-task.json"]);
  fs.rmdirSync(destination);
  await writePrivateFileAtomic(destination, '{"recovered":true}');
  assert.deepEqual(JSON.parse(fs.readFileSync(destination, "utf8")), { recovered: true });
});

test("a short-lived external Windows reader does not reject the task update", { skip: process.platform !== "win32" }, async (t) => {
  const root = createTempRoot(t);
  const destination = path.join(root, "host-task.json");
  fs.writeFileSync(destination, "{}");
  const reader = await fs.promises.open(destination, "r");
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args);
  t.after(() => { console.warn = originalWarn; });
  const update = writePrivateFileAtomic(destination, '{"updated":true}');
  await new Promise((resolve) => setTimeout(resolve, 80));
  await reader.close();
  await update;
  assert.ok(warnings.some(([message]) => message.includes("Windows blocked replacement")));
  assert.deepEqual(JSON.parse(fs.readFileSync(destination, "utf8")), { updated: true });
  assert.deepEqual(fs.readdirSync(root), ["host-task.json"]);
});

test("a persistent external Windows lock remains visible and preserves the previous record", { skip: process.platform !== "win32" }, async (t) => {
  const root = createTempRoot(t);
  const destination = path.join(root, "host-task.json");
  fs.writeFileSync(destination, '{"old":true}');
  const reader = await fs.promises.open(destination, "r");
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args);
  t.after(() => { console.warn = originalWarn; });
  try {
    await assert.rejects(writePrivateFileAtomic(destination, '{"updated":true}'), { code: "EPERM" });
  } finally { await reader.close(); }
  assert.equal(warnings.length, 4);
  assert.deepEqual(JSON.parse(fs.readFileSync(destination, "utf8")), { old: true });
  assert.deepEqual(fs.readdirSync(root), ["host-task.json"]);
});
