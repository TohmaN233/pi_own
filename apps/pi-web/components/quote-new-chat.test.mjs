import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import test from "node:test";
import ts from "typescript";

function callback(file, name, context) {
  const text = readFileSync(new URL(file, import.meta.url), "utf8");
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function find(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name) return node.initializer.arguments[0];
    return ts.forEachChild(node, find);
  }
  const body = find(source);
  assert.ok(body, `${name} callback must exist`);
  return new Script(ts.transpileModule(body.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText).runInNewContext(context);
}

test("asking in a new chat forks from the selected message and carries the question", async () => {
  const calls = [];
  const run = callback("./AppShell.tsx", "handleAskInNewChat", {
    sendAgentCommand: async (id, command) => { calls.push([id, command.type, command.entryId]); return { newSessionId: "child" }; },
    setPendingQuotePrompt: (draft) => calls.push([draft.sessionId, draft.text]),
    handleSessionForked: (id) => calls.push(["open", id]),
    translate: (key) => key,
  });
  await run("Explain this", "parent", "entry-3");
  assert.deepEqual(calls, [["parent", "fork_branch", "entry-3"], ["child", "Explain this"], ["open", "child"]]);
});

test("a failed quote fork neither navigates nor loses the entered question", async () => {
  const calls = [];
  const run = callback("./ChatWindow.tsx", "askSelectionInNewChat", {
    Error,
    sessionIdRef: { current: "parent" }, session: { id: "parent" },
    quoteSubmitting: false, quotedSelection: { sourceEntryId: "entry-3" },
    onAskInNewChat: async () => { throw new Error("fork refused"); },
    setQuoteSubmitting: (value) => calls.push(["submitting", value]),
    setQuoteError: (value) => calls.push(["error", value]),
    quoteChatInputRef: { current: { restoreSubmission: (prompt) => calls.push(["restore", prompt]) } },
    closeQuotedSelection: () => calls.push(["close"]), unlockAudio: () => {},
  });
  await run("Explain this");
  assert.deepEqual(calls, [["submitting", true], ["error", null], ["restore", "Explain this"], ["error", "fork refused"], ["submitting", false]]);
});

test("the selection menu offers both the existing branch and the new side chat", () => {
  const source = readFileSync(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
  assert.match(source, /closest<HTMLElement>\('\[data-message-role="assistant"\]'\)\?\.dataset\.entryId/);
  assert.match(source, /onAskInNewChat && quotedSelection\.sourceEntryId && !bashRunning/);
  assert.match(source, /onSideSession && !isHiddenRelation\(session\?\.relation\)/);
  assert.match(source, /onSend=\{quoteTarget === "new" \? askSelectionInNewChat : askSelectionInSideChat\}/);
});
