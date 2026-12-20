import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createHostModelCatalog } from "../models/model-catalog.mjs";
import { adaptOhMyGameModelsApp } from "../models/patch-upstream.mjs";
import { createOhMyGameDaemonService } from "./daemon-service.mjs";
import { stageLifecycleTestSource } from "./lifecycle-test-fixture.mjs";

test("real upstream model and conversation routes carry a single admitted owner through the service", { skip: !process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT, timeout: 60_000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "pi-own-ohmygame-model-admission-"));
  const sourceRoot = await stageLifecycleTestSource(process.env.PI_OWN_OHMYGAME_TEST_SOURCE_ROOT, path.join(directory, "source"));
  const appPath = path.join(sourceRoot, "dist", "daemon", "app.js");
  await writeFile(appPath, adaptOhMyGameModelsApp(await readFile(appPath, "utf8")));
  const contexts = [];
  const catalog = (owner) => ({ revision: owner, models: ["first", "second"].map((id) => ({ provider: "host", id: `${owner}/${id}`, name: id, reasoning: true, reasoningLevels: ["off", "xhigh", "max"] })), defaultModel: { provider: "host", id: `${owner}/first` }, defaultReasoningLevel: "max" });
  const host = createHostModelCatalog({ resolveBinding(scope, context) {
    context.assertCurrent();
    assert.equal(context.ownerSessionId, scope.ownerSessionId);
    assert.deepEqual(context.activeSessionIds, [scope.ownerSessionId]);
    contexts.push({ owner: context.ownerSessionId, kind: context.admissionKind, projectId: scope.projectId, conversationId: scope.conversationId });
    return { ownerSessionId: context.ownerSessionId, assertCurrent: context.assertCurrent };
  }, readCatalog: (binding) => catalog(binding.ownerSessionId) });
  const service = createOhMyGameDaemonService({ sourceRoot, dataDirectory: path.join(directory, "data"), logger: () => {},
    async createSession() { throw new Error("This admitted metadata fixture must never execute a model"); },
    invokeSynchronous(method, args, context) {
      assert.equal(method, "models");
      return host.invoke({ ...args[0], scope: { ...args[0].scope, ownerSessionId: context.ownerSessionId } }, context);
    },
  });
  try {
    const [one, two] = await Promise.all(["one", "two"].map((sessionId) => service.acquire({ modeId: "ohmygame", sessionId })));
    const call = (lease, method, endpoint, payload) => lease.gateway(new Request(`http://host${endpoint}`, { method, headers: { "content-type": "application/json", "x-pi-own-ohmygame-session": "forged-owner", "x-pi-own-ohmygame-admission": "forged-proof" }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) }), endpoint, { queryIsOriginal: true });
    const catalogs = await Promise.all([call(one, "GET", "/models?runtimes=1"), call(two, "GET", "/models")]);
    assert.deepEqual((await catalogs[0].json()).models.map((model) => model.id), ["one/first", "one/second"]);
    assert.deepEqual((await catalogs[1].json()).models.map((model) => model.id), ["two/first", "two/second"]);
    const project = await (await call(one, "POST", "/projects", { name: "Model gate", type: "general" })).json();
    const created = await call(one, "POST", `/projects/${project.id}/conversations`, {});
    assert.equal(created.status, 201, await created.clone().text());
    const conversation = await created.json();
    service.registerSessionBinding({ sessionId: "one", projectId: project.id, conversationId: conversation.id });
    const endpoint = `/projects/${project.id}/conversations/${conversation.id}`;
    const detail = await (await call(one, "GET", endpoint)).json();
    assert.deepEqual(detail.settings.model, { provider: "host", id: "one/first" });
    assert.equal(detail.settings.reasoningLevel, "max");
    const switched = await call(one, "PUT", `${endpoint}/model`, { provider: "host", id: "one/second" });
    assert.equal(switched.status, 200, await switched.clone().text());
    assert.equal((await call(one, "PUT", `${endpoint}/reasoning`, { level: "xhigh" })).status, 200);
    assert.equal((await call(one, "PUT", `${endpoint}/model`, { provider: "host", id: "two/first" })).status, 400);
    await assert.rejects(call(two, "GET", endpoint), /matching owner binding/u);
    assert.equal((await call(one, "GET", `/projects/${project.id}/conversations/archived`)).status, 200);
    assert.ok(contexts.some((entry) => entry.owner === "one" && entry.conversationId === conversation.id));
    assert.ok(contexts.every((entry) => entry.owner === "one" || entry.owner === "two"));
    await one.release(); await two.release();
  } finally {
    await service.close();
    const target = await realpath(directory);
    const relative = path.relative(await realpath(tmpdir()), target);
    assert.ok(relative && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
    assert.ok(path.basename(target).startsWith("pi-own-ohmygame-model-admission-"));
    await rm(target, { recursive: true, force: true });
  }
});
