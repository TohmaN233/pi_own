import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Script } from "node:vm";
import ts from "typescript";

const sourceText = readFileSync(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const source = ts.createSourceFile("ChatWindow.tsx", sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

/** Runs the real callback without mounting a browser. */
function chatWindowCallback(name, context) {
  function findCallback(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name) return node.initializer.arguments[0];
    return ts.forEachChild(node, findCallback);
  }
  const callback = findCallback(source);
  assert.ok(callback, `${name} callback is present`);
  return new Script(ts.transpileModule(callback.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText).runInNewContext(context);
}

const photo = new File(["x"], "photo.png", { type: "image/png" });
const report = new File(["x"], "report.pdf", { type: "application/pdf" });
const log = new File(["x"], "server.log", { type: "" });

function callbacks() {
  const calls = { files: [], notices: [] };
  const scope = {
    chatInputRef: { current: { addImages: (files) => calls.files.push(...files) } },
    addNotice: (notice) => calls.notices.push([notice.type, notice.message]),
    t: (key, vars) => vars ? `${key} ${JSON.stringify(vars)}` : key,
  };
  return {
    calls,
    attach: chatWindowCallback("onAttachFiles", scope),
    drop: chatWindowCallback("onDrop", scope),
  };
}

test("picked images and documents both use the composer's attachment and extraction path", () => {
  const { calls, attach } = callbacks();
  attach([photo, report, log]);
  assert.deepEqual(calls.files, [photo, report, log]);
  assert.deepEqual(calls.notices, []);
});

test("dragged files use the same path and unsupported folders are reported", () => {
  const { calls, drop } = callbacks();
  drop([{ kind: "file", file: report }, { kind: "folder", name: "notes" }, { kind: "file", file: photo }]);
  assert.deepEqual(calls.files, [report, photo]);
  assert.deepEqual(calls.notices, [["warning", 'chat.dropFoldersUnsupported {"names":"notes"}']]);
});
