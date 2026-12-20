import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { hashActualInput, hashActualInputs, hashRawInput, hashSubmittedInput } from "../../../mode-packs/ohmygame/runtime/background-job-contract.mjs";

const { runOhMyGameBackgroundInput, recoverOhMyGameBackgroundInput } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./ohmygame-background-input.ts");

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-own-game-background-input-")), sessions = join(root, "sessions");
  mkdirSync(sessions);
  const fresh = SessionManager.create(root, sessions);
  const sessionFile = fresh.getSessionFile();
  writeFileSync(sessionFile, `${JSON.stringify(fresh.getHeader())}\n`, { flag: "wx" });
  const manager = SessionManager.open(sessionFile, sessions);
  const sessionId = manager.getSessionId();
  t.after(() => {
    const local = relative(resolve(tmpdir()), resolve(root));
    assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
    rmSync(root, { recursive: true, force: true });
  });
  const listeners = new Set();
  const events = [];
  const agent = {
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async prompt(messages) {
      for (const message of Array.isArray(messages) ? messages : [messages]) {
        for (const listener of listeners) await listener({ type: "message_end", message });
      }
      events.push("model");
    },
  };
  agent.subscribe(async (event) => { if (event.type === "message_end") manager.appendMessage(event.message); });
  const wrapper = { sessionId, sessionFile, isRunning: () => false,
    inner: { agent, sessionManager: manager, extensionRunner: { getCommand: (name) => name === "/danger" ? {} : undefined } } };
  const binding = { sessionId: "owner-a", projectId: "project-a", conversationId: "imported-conversation-a" };
  const text = "original scheduled text";
  const job = { jobId: "job-a", executionId: "execution-a", ownerSessionId: "owner-a", projectId: "project-a", conversationId: binding.conversationId, piSessionId: sessionId,
    turnId: "turn-a", prompt: text, rawInputHash: hashRawInput(text), submittedInputHash: hashSubmittedInput(text), submittedInput: { text, images: [] } };
  return { root, manager, sessionFile, session: { authoritativeHostSession: wrapper }, binding, job, agent, events };
}

test("background input records the final SDK messages before the model is allowed to run", async (t) => {
  const f = fixture(t), confirmations = [];
  const messages = [{ role: "user", content: [{ type: "text", text: "expanded skill content" }], timestamp: Date.now() },
    { role: "user", content: [{ type: "image", data: "YQ==", mimeType: "image/png" }], timestamp: Date.now() }];
  await runOhMyGameBackgroundInput({ ...f, invoke: () => f.agent.prompt(messages),
    async bindActualInput(hash) { f.events.push("bind"); assert.equal(hash, hashActualInputs(messages)); },
    async confirmAccepted(receipt) { f.events.push("confirm"); confirmations.push(receipt); },
  });
  assert.deepEqual(f.events, ["bind", "confirm", "model"]);
  assert.equal(confirmations[0].userEntryIds.length, 2);
  const entries = readFileSync(f.sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(entries.some((entry) => entry.id === confirmations[0].receiptEntryId && entry.customType === "pi-own-ohmygame-job-input"));
  const recovered = await recoverOhMyGameBackgroundInput({ binding: f.binding, job: { ...f.job, expectedActualInputHash: confirmations[0].actualInputHash },
    sessionFile: f.sessionFile, assertQuiescent() {} });
  assert.equal(recovered.status, "accepted");
  assert.deepEqual(recovered.receipt, confirmations[0]);
});

test("an unconfirmed receipt never permits the model and leaves durable recovery evidence", async (t) => {
  const f = fixture(t);
  const message = { role: "user", content: [{ type: "text", text: "expanded" }], timestamp: Date.now() };
  await assert.rejects(runOhMyGameBackgroundInput({ ...f, invoke: () => f.agent.prompt([message]),
    async bindActualInput(hash) { assert.equal(hash, hashActualInput(message)); },
    async confirmAccepted() { throw new Error("journal write failed"); },
  }), /journal write failed/u);
  assert.deepEqual(f.events, []);
  const entries = readFileSync(f.sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(entries.some((entry) => entry.customType === "pi-own-ohmygame-job-dispatch"));
  assert.ok(entries.some((entry) => entry.customType === "pi-own-ohmygame-job-input"));
  const recovered = await recoverOhMyGameBackgroundInput({ binding: f.binding, job: { ...f.job, expectedActualInputHash: hashActualInput(message) },
    sessionFile: f.sessionFile, assertQuiescent() {} });
  assert.equal(recovered.status, "accepted", "a receipt written before a lost journal response prevents resending");
});

test("recovery distinguishes no dispatch from an uncertain dispatch without replaying it", async (t) => {
  const f = fixture(t);
  const recovery = () => recoverOhMyGameBackgroundInput({ binding: f.binding, job: f.job, sessionFile: f.sessionFile, assertQuiescent() {} });
  assert.equal((await recovery()).status, "not_started");
  await assert.rejects(runOhMyGameBackgroundInput({ ...f, invoke: async () => { throw new Error("preflight interrupted"); },
    async bindActualInput() {}, async confirmAccepted() {} }), /preflight interrupted/u);
  assert.equal((await recovery()).status, "unconfirmed");
});

test("a registered extension command is rejected before dispatch or intent mutation", async (t) => {
  const f = fixture(t), text = "/danger";
  const job = { ...f.job, prompt: text, rawInputHash: hashRawInput(text), submittedInputHash: hashSubmittedInput(text), submittedInput: { text, images: [] } };
  await assert.rejects(runOhMyGameBackgroundInput({ ...f, job, invoke: async () => { throw new Error("must not execute"); }, async bindActualInput() {}, async confirmAccepted() {} }), /extension commands/u);
  assert.equal(f.manager.getEntries().length, 0);
});
