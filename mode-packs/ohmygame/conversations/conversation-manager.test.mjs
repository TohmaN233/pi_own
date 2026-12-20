import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { ConversationManager, hostConversationSession } from "./conversation-manager.mjs";
import { patchOhMyGameConversationSources } from "./patch-upstream.mjs";

test("the pinned upstream build has exactly the audited conversation and AgentManager ledger seams", async () => {
  const root = new URL("../../../apps/pi-web/runtime/ohmygame-source/f353687d74adb31044cbeaae5d7a16615be24253/src/daemon/", import.meta.url);
  const app = await readFile(new URL("app.ts", root), "utf8");
  const agent = await readFile(new URL("agent.ts", root), "utf8");
  const usageStats = await readFile(new URL("usage-stats.ts", root), "utf8");
  const pluginSetup = await readFile(new URL("plugin-setup.ts", root), "utf8");
  const patched = patchOhMyGameConversationSources({ app, agent, usageStats, pluginSetup, managerImport: "./host-conversation-manager.mjs" });
  assert.match(patched.app, /import \{ ConversationManager \} from "\.\/host-conversation-manager\.mjs"/u);
  assert.equal(/SessionManager\.open\(/u.test(patched.agent), false);
  assert.equal(patched.agent.match(/hostConversationSession\(/gu)?.length, 3);
  assert.match(patched.app, /conversations\.referencedSnapshots\(project\)/u);
  assert.match(patched.usageStats, /const files = hostConversationFiles\(project\)/u);
  assert.match(patched.pluginSetup, /await importHostConversations\(project/u);
  assert.equal(await readFile(new URL("app.ts", root), "utf8"), app);
  assert.equal(await readFile(new URL("agent.ts", root), "utf8"), agent);
  assert.throws(() => patchOhMyGameConversationSources({ app: app.replace("ConversationManager,", "ChangedManager,"), agent, managerImport: "./host.mjs" }), /import changed/);
});

test("worker manager getters and writes synchronously acknowledge the Host store", async () => {
  const calls = [];
  const project = { id: "project", workspacePath: "workspace" };
  const id = "00000000-0000-7000-8000-000000000001";
  const stored = { summary: { id, projectId: project.id }, sessionPath: `C:/sessions/2026_${id}.jsonl` };
  globalThis.__PI_OWN_OHMYGAME_CONVERSATIONS__ = { call(operation, ...args) {
    calls.push({ operation, args });
    if (operation === "manager" && args[2] === "getBranch") return [{ id: "authoritative-entry" }];
    if (operation === "manager" && args[2] === "appendCustomEntry") return "committed-entry";
    if (operation === "accountProfiles") return { codex: "old-profile" };
  } };
  try {
    const conversations = new ConversationManager(undefined, (_runtime, id) => `resolved-${id}`);
    const view = await conversations.view(project, stored);
    assert.deepEqual(view.getBranch(), [{ id: "authoritative-entry" }]);
    assert.equal(conversations.open(project, stored).appendCustomEntry("ohmygame-plan", {}), "committed-entry");
    assert.equal((await conversations.accountProfiles(project, stored)).codex, "resolved-old-profile");
    assert.deepEqual(hostConversationSession(project, stored.sessionPath).getBranch(), [{ id: "authoritative-entry" }]);
    assert.ok(calls.some((call) => call.operation === "manager" && call.args[2] === "appendCustomEntry"));
  } finally { delete globalThis.__PI_OWN_OHMYGAME_CONVERSATIONS__; }
  assert.throws(() => conversationsWithoutBackend(project, stored), /authoritative Host/);
});

function conversationsWithoutBackend(project, stored) { return new ConversationManager().open(project, stored); }
