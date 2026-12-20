import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

test("game model catalog inherits Host scope and persists defaults without exposing provider secrets", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ohmygame-models-"));
  const cwd = join(root, "project"), agentDir = join(root, "agent");
  await mkdir(cwd); await mkdir(agentDir);
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(basename(root).startsWith("ohmygame-models-"));
    await rm(root, { recursive: true, force: true });
  });
  const {
    readOhMyGameModelCatalog,
    writeOhMyGameModelDefaults,
    executeOhMyGameHostCompletion,
    executeOhMyGameHostStream,
    proxyOhMyGameHostMedia,
  } = await createJiti(import.meta.url).import("./ohmygame-model-catalog.ts");
  const faux = fauxProvider({ models: [{ id: "visible-one" }, { id: "visible-two" }, { id: "hidden-model" }] });
  faux.setResponses([
    fauxAssistantMessage("Polished hero tagline"),
    fauxAssistantMessage("# Revised GDD\n\nCore loop updated."),
  ]);
  const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  runtime.registerNativeProvider(faux.provider);
  const provider = faux.getModel("visible-one").provider;
  // This offline SDK provider has no auth integration. Give the real Host
  // scope resolver its three deterministic models without network credentials.
  const available = runtime.getModels(provider);
  runtime.getAvailable = async (providerId) => !providerId || providerId === provider ? available : [];
  const settings = SettingsManager.create(cwd, agentDir);
  settings.setEnabledModels([`${provider}/visible-one`, `${provider}/visible-two`]);
  settings.setDefaultModelAndProvider(provider, "visible-one");
  settings.setDefaultThinkingLevel("off");
  await settings.flush();
  assert.deepEqual(settings.drainErrors(), []);
  let current = true;
  const owner = { cwd, runtime, assertCurrent() { if (!current) throw new Error("owner revoked"); } };
  const catalog = await readOhMyGameModelCatalog(owner);
  assert.deepEqual(catalog.models.map((model) => model.id), ["visible-one", "visible-two"]);
  assert.deepEqual(catalog.defaultModel, { provider, id: "visible-one" });
  assert.equal(catalog.defaultReasoningLevel, "off");
  assert.ok(catalog.models.every((model) => !Object.hasOwn(model, "baseUrl") && !Object.hasOwn(model, "headers") && !Object.hasOwn(model, "auth")));
  await assert.rejects(writeOhMyGameModelDefaults(owner, catalog.revision, { model: { provider, id: "hidden-model" }, reasoningLevel: "off" }), /unavailable/);
  const changed = await writeOhMyGameModelDefaults(owner, catalog.revision, { model: { provider, id: "visible-two" }, reasoningLevel: "off" });
  assert.deepEqual(changed.defaultModel, { provider, id: "visible-two" });
  assert.notEqual(changed.revision, catalog.revision);
  await assert.rejects(writeOhMyGameModelDefaults(owner, catalog.revision, { model: { provider, id: "visible-one" }, reasoningLevel: "off" }), /catalog changed/);
  const completed = await executeOhMyGameHostCompletion(owner, {
    model: { provider, id: "visible-one" },
    systemPrompt: "Return only text",
    messages: [{ role: "user", content: "Write a hero tagline", timestamp: Date.now() }],
    maxTokens: 200,
  });
  assert.equal(completed.stopReason, "stop");
  assert.equal(completed.content[0].text, "Polished hero tagline");
  await assert.rejects(executeOhMyGameHostCompletion(owner, {
    model: { provider, id: "hidden-model" },
    messages: [{ role: "user", content: "blocked", timestamp: Date.now() }],
  }), /outside the owner's admitted Host catalog/);
  const streamedEvents = [];
  for await (const event of executeOhMyGameHostStream(owner, {
    model: { provider, id: "visible-two" },
    messages: [{ role: "user", content: "Revise GDD", timestamp: Date.now() }],
    maxTokens: 500,
  })) {
    streamedEvents.push(event);
  }
  assert.ok(streamedEvents.some((event) => event.type === "done" && event.message.content[0].text.includes("Revised GDD")));

  await runtime.setRuntimeApiKey("openai", "sk-real-host-secret-never-leak");
  let capturedRequest;
  const mediaResult = await proxyOhMyGameHostMedia(owner, {
    providerId: "openai",
    url: "https://api.openai.com/v1/images/generations",
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer attacker-spoof" },
    bodyBase64: Buffer.from(JSON.stringify({ prompt: "castle" })).toString("base64"),
  }, undefined, async (url, init) => {
    capturedRequest = { url, init };
    return new Response(JSON.stringify({ data: [{ b64_json: "AA==" }] }), { status: 200, headers: { "content-type": "application/json" } });
  });
  assert.equal(mediaResult.status, 200);
  assert.equal(capturedRequest.url, "https://api.openai.com/v1/images/generations");
  assert.equal(capturedRequest.init.headers.authorization, "Bearer sk-real-host-secret-never-leak");
  await assert.rejects(proxyOhMyGameHostMedia(owner, {
    providerId: "openai",
    url: "https://evil.example.com/v1/images/generations",
    method: "POST",
  }, undefined, async () => new Response("nope")), /does not match configured openai endpoint/);

  current = false;
  await assert.rejects(readOhMyGameModelCatalog(owner), /owner revoked/);
});
