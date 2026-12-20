import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { MessageChannel, Worker } from "node:worker_threads";
import test from "node:test";
import { createSynchronousRpcServer } from "../sync-bridge/sync-rpc.mjs";
import { workerChannel } from "../runtime/worker-channel.mjs";
import { stageLifecycleTestSource } from "../runtime/lifecycle-test-fixture.mjs";
import { createHostModelCatalog } from "./model-catalog.mjs";
import { attachHostModelExecution } from "./model-execution.mjs";
import { adaptOhMyGameModelsApp } from "./patch-upstream.mjs";

test("fixed upstream routes use each Host owner's catalog for create, switch and reasoning", { skip: !process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT, timeout: 60_000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "pi-own-ohmygame-model-test-"));
  let worker;
  let server;
  try {
    const sourceRoot = await stageLifecycleTestSource(process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT, path.join(directory, "source"));
    const appPath = path.join(sourceRoot, "dist", "daemon", "app.js");
    const original = await readFile(appPath, "utf8");
    assert.throws(() => adaptOhMyGameModelsApp(original.replace("const availableModel = async", "const changedAvailableModel = async")), /Pinned/u);
    const patched = adaptOhMyGameModelsApp(original);
    assert.throws(() => adaptOhMyGameModelsApp(patched), /Pinned/u);
    await writeFile(appPath, patched);
    const catalogs = new Map(["one", "two"].map((owner) => [owner, {
      revision: `${owner}-1`, defaultModel: { provider: "host-private", id: `${owner}/first` }, defaultReasoningLevel: "max",
      providers: [
        { id: "host-private", name: "Host Private", configured: true, credentialType: "api_key", baseUrl: "https://llm.example.invalid/v1" },
        { id: "openrouter", name: "OpenRouter", configured: owner === "one", credentialType: "api_key", baseUrl: "https://openrouter.ai/api/v1" },
      ],
      models: ["first", "second"].map((id) => ({ provider: "host-private", id: `${owner}/${id}`, name: `${owner} ${id}`, reasoning: true, reasoningLevels: ["off", "high", "xhigh", "max"], contextWindow: 32000, maxTokens: 8192, input: ["text", "image"], headers: { Authorization: "never-cross-the-bridge" } })),
    }]));
    const projectOwners = new Map();
    const writes = [];
    const host = createHostModelCatalog({
      resolveBinding(scope) {
        if (!catalogs.has(scope.ownerSessionId)) throw new Error("unknown owner");
        if (scope.projectId && projectOwners.get(scope.projectId) !== scope.ownerSessionId) throw new Error("cross-owner project denied");
        return { ownerSessionId: scope.ownerSessionId, assertCurrent() { if (!catalogs.has(scope.ownerSessionId)) throw new Error("owner lease ended"); } };
      },
      readCatalog: (binding) => catalogs.get(binding.ownerSessionId),
      async setDefaults(binding, change, assertCurrent) {
        assertCurrent();
        const current = catalogs.get(binding.ownerSessionId);
        assert.equal(current.revision, change.expectedRevision);
        writes.push({ owner: binding.ownerSessionId, ...change });
        catalogs.set(binding.ownerSessionId, { ...current, revision: `${binding.ownerSessionId}-2`, defaultModel: change.model, defaultReasoningLevel: change.reasoningLevel });
      },
    });
    const { port1, port2 } = new MessageChannel();
    server = createSynchronousRpcServer(port1, (method, args) => {
      assert.equal(method, "models");
      return host.invoke(args[0]);
    });
    worker = new Worker(new URL("./upstream-worker.fixture.mjs", import.meta.url), { workerData: { directory, sourceRoot, syncPort: port2 }, transferList: [port2], execArgv: [], env: { ...process.env, PI_CODING_AGENT_DIR: path.join(directory, "isolated-pi") } });
    const hostExecCalls = [];
    const hostExec = attachHostModelExecution(workerChannel(worker), {
      async authorize(ticket, claim, run) {
        const ownerSessionId = String(ticket ?? "").startsWith("ticket:") ? String(ticket).slice("ticket:".length) : "";
        if (!catalogs.has(ownerSessionId)) throw new Error("unauthorized execution ticket");
        if (claim.projectId && projectOwners.get(claim.projectId) !== ownerSessionId) throw new Error("cross-owner execution denied");
        return run({ ownerSessionId, signal: new AbortController().signal, assertCurrent() {} });
      },
      async completeSimple(permit, message) {
        hostExecCalls.push({ kind: "completeSimple", owner: permit.ownerSessionId, model: message.model });
        return { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `Host creative output for ${permit.ownerSessionId}` }] };
      },
      async streamSimple(permit, message) {
        hostExecCalls.push({ kind: "streamSimple", owner: permit.ownerSessionId, model: message.model });
        const rawPrompt = JSON.stringify(message.messages);
        const text = rawPrompt.includes('"columns"')
          ? JSON.stringify({ version: 1, id: "items", title: "Items", columns: [{ id: "name", title: "Name", type: "text" }], rows: [{ id: "sword", cells: { name: "Starblade" } }] })
          : "# Host Generated Design\n\nUpdated via Host stream.";
        return (async function* () {
          yield { type: "text_delta", contentIndex: 0, delta: text };
          yield { type: "done", reason: "stop", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] } };
        })();
      },
      async mediaFetch(permit, message) {
        hostExecCalls.push({ kind: "mediaFetch", owner: permit.ownerSessionId, providerId: message.providerId, url: message.url });
        assert.equal(JSON.stringify(message.headers).includes("__pi_own_host_broker__"), false);
        const payload = JSON.stringify({
          data: [{ id: "openai/gpt-image-2.5-flare", name: "GPT Image 2.5", architecture: { input_modalities: ["text"], output_modalities: ["image"] } }],
        });
        return { status: 200, statusText: "OK", headers: { "content-type": "application/json" }, bodyBase64: Buffer.from(payload).toString("base64") };
      },
    });
    const [ready] = await once(worker, "message");
    assert.deepEqual(ready, { ready: true }, "app startup must not require an ambient owner model lookup");
    let serial = 0;
    const pending = new Map();
    worker.on("message", (message) => {
      const item = pending.get(message.requestId);
      if (!item) return;
      pending.delete(message.requestId);
      if (message.error) item.reject(new Error(message.error));
      else item.resolve(message.value);
    });
    const rpc = (operation, request) => new Promise((resolve, reject) => {
      const requestId = ++serial;
      pending.set(requestId, { resolve, reject });
      worker.postMessage({ requestId, operation, request });
    });
    const call = (owner, method, url, payload) => rpc("inject", { method, url, headers: { "x-test-owner": owner }, ...(payload === undefined ? {} : { payload }) });
    const body = (response) => JSON.parse(response.body);
    const listed = await Promise.all([call("one", "GET", "/models?runtimes=1"), call("two", "GET", "/models")]);
    assert.deepEqual(listed.map((response) => body(response).models.map((model) => model.id)), [["one/first", "one/second"], ["two/first", "two/second"]]);
    assert.equal(listed.some((response) => response.body.includes("never-cross-the-bridge")), false);
    assert.deepEqual(body(listed[0]).models[0].reasoningLevels, ["off", "high", "xhigh", "max"]);
    const projects = await Promise.all(["one", "two"].map(async (owner) => {
      const result = await call(owner, "POST", "/projects", { name: owner, type: "general" });
      assert.equal(result.statusCode, 201, result.body);
      const project = body(result);
      projectOwners.set(project.id, owner);
      return project;
    }));
    const project = projects[0];
    const conversationsPath = `/projects/${project.id}/conversations`;
    const created = await call("one", "POST", conversationsPath, {});
    assert.equal(created.statusCode, 201, created.body);
    const conversationPath = `${conversationsPath}/${body(created).id}`;
    const details = await call("one", "GET", conversationPath);
    assert.equal(details.statusCode, 200, details.body);
    assert.deepEqual(body(details).settings.model, { provider: "host-private", id: "one/first" });
    assert.equal(body(details).settings.reasoningLevel, "max");
    assert.equal((await call("one", "POST", conversationsPath, { model: { provider: "host-private", id: "two/first" } })).statusCode, 400);
    assert.equal((await call("two", "POST", conversationsPath, {})).statusCode, 500);
    const switched = await call("one", "PUT", `${conversationPath}/model`, { provider: "host-private", id: "one/second" });
    assert.equal(switched.statusCode, 200, switched.body);
    assert.deepEqual(body(switched).model, { provider: "host-private", id: "one/second" });
    assert.equal((await call("one", "PUT", `${conversationPath}/reasoning`, { level: "xhigh" })).statusCode, 200);
    assert.equal((await call("one", "PUT", `${conversationPath}/reasoning`, { level: "low" })).statusCode, 400);
    assert.equal((await call("one", "PUT", `${conversationPath}/model`, { provider: "host-private", id: "disabled" })).statusCode, 400);
    assert.equal((await call("one", "POST", conversationsPath, { model: { provider: "codex-cli", id: "anything" } })).statusCode, 400);
    assert.equal((await call("one", "PUT", "/models/default", { model: { provider: "host-private", id: "two/first" }, reasoningLevel: "max" })).statusCode, 400);
    assert.equal((await call("one", "PUT", "/models/default", { model: { provider: "host-private", id: "one/second" }, reasoningLevel: "xhigh" })).statusCode, 204);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].owner, "one");
    assert.deepEqual(body(await call("one", "GET", "/models")).defaultModel, { provider: "host-private", id: "one/second" });
    assert.deepEqual(body(await call("two", "GET", "/models")).defaultModel, { provider: "host-private", id: "two/first" });
    assert.equal((await call("one", "PUT", "/settings/onboarding", { status: "completed", step: "start" })).statusCode, 200);
    const updated = await call("one", "POST", conversationsPath, {});
    const updatedDetails = body(await call("one", "GET", `${conversationsPath}/${body(updated).id}`));
    assert.deepEqual(updatedDetails.settings.model, { provider: "host-private", id: "one/second" });
    assert.equal(updatedDetails.settings.reasoningLevel, "xhigh");

    const providerListOne = body(await call("one", "GET", "/settings/providers"));
    const hostProvEntry = providerListOne.find((item) => item.id === "host-private");
    assert.equal(hostProvEntry?.configured, true);
    assert.equal(hostProvEntry?.source, "Pi Host");
    const openRouterOne = providerListOne.find((item) => item.id === "openrouter");
    assert.equal(openRouterOne?.configured, true);
    const openRouterTwo = body(await call("two", "GET", "/settings/providers")).find((item) => item.id === "openrouter");
    assert.equal(openRouterTwo?.configured, false);
    const meshyEntry = providerListOne.find((item) => item.id === "meshy");
    assert.equal(meshyEntry?.configured, false);

    const creative = await call("one", "POST", `/projects/${project.id}/canvas/text/generate`, { instruction: "Write a battle cry" });
    assert.equal(creative.statusCode, 200, creative.body);
    assert.equal(body(creative).text, "Host creative output for one");
    assert.deepEqual(body(creative).model, { provider: "host-private", id: "one/second" });

    const createdDoc = await call("one", "POST", `/projects/${project.id}/canvas/documents`, { title: "GDD" });
    assert.equal(createdDoc.statusCode, 201, createdDoc.body);
    const docDetail = body(createdDoc);
    const generatedDoc = await call("one", "POST", `/projects/${project.id}/canvas/documents/${docDetail.document.id}/generate`, {
      instruction: "Expand core loop",
      revision: docDetail.revision,
    });
    assert.equal(generatedDoc.statusCode, 200, generatedDoc.body);
    assert.equal(body(generatedDoc).status, "complete");
    assert.match(body(generatedDoc).markdown, /Host Generated Design/u);

    const imageCatalog = await call("one", "GET", "/image-models/catalog");
    assert.equal(imageCatalog.statusCode, 200, imageCatalog.body);
    assert.ok(body(imageCatalog).models.some((item) => item.provider === "openrouter" && item.id === "openai/gpt-image-2.5-flare"));
    assert.ok(hostExecCalls.some((item) => item.kind === "mediaFetch" && item.providerId === "openrouter" && item.owner === "one"));

    hostExec.close();
    const exited = once(worker, "exit");
    await rpc("close");
    assert.equal((await exited)[0], 0);
    worker = undefined;
  } finally {
    if (worker) await worker.terminate();
    server?.close();
    const target = await realpath(directory);
    const relative = path.relative(await realpath(tmpdir()), target);
    assert.ok(relative && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
    assert.ok(path.basename(target).startsWith("pi-own-ohmygame-model-test-"));
    await rm(target, { recursive: true, force: true });
  }
});
