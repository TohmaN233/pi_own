import assert from "node:assert/strict";
import { once } from "node:events";
import { MessageChannel, Worker } from "node:worker_threads";
import test from "node:test";
import { createSynchronousRpcServer } from "../sync-bridge/sync-rpc.mjs";
import { bindAdmissionResponse, createRequestAdmissionAuthority, describeGatewayAdmission, describeSynchronousAdmission } from "./request-admission.mjs";

const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
const claim = (action = "conversations.write", conversationId = "conversation") => ({ action, ownerSessionId: "one", projectId: "project", conversationId });

function fixture(options) {
  const events = [];
  const authority = createRequestAdmissionAuthority({ ...options, logger: (event) => events.push(event) });
  let active = true;
  let durable = true;
  const owner = authority.registerOwner({ ownerSessionId: "one", generation: "generation-one", assertActive() { if (!active) throw new Error("owner is no longer active"); } });
  const binding = authority.registerBinding(owner, { projectId: "project", conversationId: "conversation", assertFinalization() { if (!durable) throw new Error("durable binding changed"); } });
  const request = () => authority.issueRequest(owner, { permissions: ["models.read", "conversations.read", "conversations.write"], targets: [{ projectId: "project", conversationId: "conversation" }] });
  return { authority, owner, binding, events, request, endOwner: () => { active = false; }, changeBinding: () => { durable = false; } };
}

test("route grants preserve archive identities and do not give Canvas requests conversation mutations", () => {
  const list = describeGatewayAdmission("GET", "/projects/project/conversations/archived");
  assert.equal(list.conversationId, undefined);
  assert.deepEqual(list.permissions, ["models.read", "conversations.read"]);
  const archived = describeGatewayAdmission("DELETE", "/projects/project/conversations/archived/conversation");
  assert.equal(archived.conversationId, "conversation");
  const canvas = describeGatewayAdmission("POST", "/projects/project/canvas/documents");
  assert.equal(canvas.permissions.includes("conversations.write"), false);
  assert.deepEqual(describeGatewayAdmission("PUT", "/models/default").permissions, ["models.read", "models.defaults.write"]);
  const projected = describeSynchronousAdmission("conversations", { operation: "manager", args: [{ id: "project" }, { summary: { id: "conversation" } }, "appendCustomEntry", "ohmygame-turn-end", {}] });
  assert.deepEqual(projected, { action: "conversations.finalize", projectId: "project", conversationId: "conversation" });
});

test("Host stream renewal remains bound to its live request and stops after revocation", () => {
  let clock = 0;
  const { authority, owner } = fixture({ now: () => clock });
  const admitted = authority.issueRequest(owner, { permissions: ["models.read"], ttlMs: 100 });
  clock = 90; admitted.renew();
  assert.equal(admitted.expiresAt, 190);
  admitted.finish();
  assert.throws(admitted.renew, /no longer/u);
});

test("Host tickets reject guessed owners, forged handles and unrelated RPC targets", async () => {
  const { authority, owner, request, events } = fixture();
  const admitted = request();
  assert.equal(admitted.ticket.length, 43);
  await authority.run(admitted.ticket, claim(), (permit) => assert.equal(permit.ownerSessionId, "one"));
  await assert.rejects(authority.run(undefined, claim(), () => {}), /Host request admission/u);
  await assert.rejects(authority.run(admitted.ticket, { ...claim(), ownerSessionId: "two" }, () => {}), /owner does not match/u);
  await assert.rejects(authority.run(admitted.ticket, claim("conversations.write", "other"), () => {}), /outside/u);
  await assert.rejects(authority.run(admitted.ticket, { action: "models.defaults.write" }, () => {}), /outside/u);
  assert.throws(() => authority.issueRequest({ ...owner }, { permissions: ["models.read"] }), /handle is unavailable/u);
  const secondOwner = authority.registerOwner({ ownerSessionId: "two", generation: "two-generation", assertActive() {} });
  authority.registerBinding(secondOwner, { projectId: "project", conversationId: "other", assertFinalization() {} });
  const wide = authority.issueRequest(owner, { permissions: ["conversations.read"], targets: [{ projectId: "project", includeConversations: true }] });
  await assert.rejects(authority.run(wide.ticket, claim("conversations.read", "other"), () => {}), /durable owner binding/u);
  assert.equal(JSON.stringify(events).includes(admitted.ticket), false);
  admitted.finish(); wide.finish();
  assert.equal(authority.status().requests, 0);
});

test("request cancellation and TTL revoke tickets and invalidate in-flight permits", async () => {
  let clock = 0;
  const { authority, owner } = fixture({ now: () => clock });
  const controller = new AbortController();
  const admitted = authority.issueRequest(owner, { permissions: ["models.read"], signal: controller.signal, ttlMs: 50 });
  const gate = deferred();
  let permit;
  const pending = authority.run(admitted.ticket, { action: "models.read" }, async (value) => { permit = value; await gate.promise; });
  controller.abort(new Error("caller cancelled"));
  assert.equal(admitted.signal.aborted, true);
  assert.throws(permit.assertCurrent, /expired or revoked/u);
  gate.resolve();
  await assert.rejects(pending, /expired or revoked/u);
  await assert.rejects(authority.run(admitted.ticket, { action: "models.read" }, () => {}), /valid Host/u);
  const expiring = authority.issueRequest(owner, { permissions: ["models.read"], ttlMs: 50 });
  clock = 51;
  await assert.rejects(authority.run(expiring.ticket, { action: "models.read" }, () => {}), /expired or revoked/u);
  assert.equal(authority.status().requests, 0);
});

test("binary response EOF, cancellation, body failure and no-body responses revoke admission", async () => {
  const { authority, request } = fixture();
  const completed = request();
  const response = bindAdmissionResponse(new Response(new Uint8Array([0, 255, 13])), completed);
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [0, 255, 13]);
  await assert.rejects(authority.run(completed.ticket, claim(), () => {}), /valid Host/u);
  const cancelled = request();
  let sourceCancelled = false;
  const stream = bindAdmissionResponse(new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([1])); }, cancel() { sourceCancelled = true; } })), cancelled);
  const reader = stream.body.getReader();
  await reader.read();
  await authority.run(cancelled.ticket, claim(), () => {});
  await reader.cancel("consumer finished");
  assert.equal(sourceCancelled, true);
  await assert.rejects(authority.run(cancelled.ticket, claim(), () => {}), /valid Host/u);
  const failed = request();
  const failure = bindAdmissionResponse(new Response(new ReadableStream({ pull(controller) { controller.error(new Error("source failed")); } })), failed);
  await assert.rejects(failure.arrayBuffer(), /source failed/u);
  assert.equal(failed.signal.aborted, true);
  const empty = request();
  assert.equal(bindAdmissionResponse(new Response(null, { status: 204 }), empty).status, 204);
  assert.equal(empty.signal.aborted, true);
  assert.equal(authority.status().requests, 0);
});

test("downstream cancellation revokes before upstream cancellation acknowledges", async () => {
  const { authority, request } = fixture();
  const admitted = request();
  const gate = deferred();
  const response = bindAdmissionResponse(new Response(new ReadableStream({ cancel: () => gate.promise })), admitted);
  const cancellation = response.body.cancel("cancel now");
  assert.equal(admitted.signal.aborted, true);
  await assert.rejects(authority.run(admitted.ticket, claim(), () => {}), /valid Host/u);
  gate.resolve(); await cancellation;
});

test("only pre-admitted durable finalization survives request and owner shutdown", async () => {
  const { authority, owner, binding, request, endOwner } = fixture();
  const admitted = request();
  const finalization = authority.issueFinalization(admitted.ticket, binding);
  admitted.finish();
  authority.beginOwnerDrain(owner);
  authority.beginBindingDrain(binding);
  endOwner();
  assert.throws(() => authority.issueFinalization(admitted.ticket, binding), /valid Host/u);
  await authority.run(finalization.ticket, claim("conversations.finalize"), (permit) => permit.assertCurrent());
  await assert.rejects(authority.run(finalization.ticket, { ...claim("conversations.finalize"), ownerSessionId: "two" }, () => {}), /owner does not match/u);
  await assert.rejects(authority.run(finalization.ticket, claim("conversations.write"), () => {}), /outside/u);
  await assert.rejects(authority.run(finalization.ticket, claim("models.defaults.write"), () => {}), /outside/u);
  await assert.rejects(authority.run(finalization.ticket, { action: "models.read" }, () => {}), /exact conversation/u);
  assert.throws(() => authority.releaseBinding(binding), /unconfirmed/u);
  await assert.rejects(authority.completeFinalization(finalization, "receipt", async () => false), /unconfirmed/u);
  assert.equal(authority.status().finalizations, 1);
  assert.equal(authority.status().failures.length, 1);
  await authority.run(finalization.ticket, claim("conversations.finalize"), () => {});
  assert.equal(await authority.completeFinalization(finalization, "receipt", async (identity, receipt) => {
    assert.equal(identity.ownerSessionId, "one"); assert.equal(receipt, "receipt"); return true;
  }), "receipt");
  await assert.rejects(authority.run(finalization.ticket, claim("conversations.finalize"), () => {}), /valid Host/u);
  authority.releaseBinding(binding);
  authority.closeOwner(owner);
  assert.equal(authority.status().owners, 0);
});

test("finalization waits for admitted writes and retains state after bounded confirmation failure", async () => {
  const { authority, owner, binding, request } = fixture({ drainTimeoutMs: 20 });
  const admitted = request();
  const finalization = authority.issueFinalization(admitted.ticket, binding);
  admitted.finish();
  authority.beginBindingDrain(binding);
  const writeGate = deferred();
  const write = authority.run(finalization.ticket, claim("conversations.finalize"), async (permit) => { await writeGate.promise; permit.assertCurrent(); });
  let confirmed = false;
  const completion = authority.completeFinalization(finalization, "receipt", async () => { confirmed = true; return true; });
  await assert.rejects(authority.run(finalization.ticket, claim("conversations.finalize"), () => {}), /cannot admit/u);
  await assert.rejects(completion, /timed out.*retained/u);
  assert.equal(confirmed, false);
  assert.equal(authority.status().bindings, 1);
  writeGate.resolve(); await write;
  const finalConfirmation = deferred();
  const timed = authority.completeFinalization(finalization, "late-receipt", () => finalConfirmation.promise);
  await assert.rejects(timed, /timed out/u);
  finalConfirmation.resolve(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(authority.status().finalizations, 1, "a late confirmation cannot delete retained state");
  await authority.completeFinalization(finalization, "verified-retry", async () => true);
  authority.releaseBinding(binding);
  authority.beginOwnerDrain(owner); authority.closeOwner(owner);
});

test("one conversation can finish while another conversation remains active", async () => {
  const { authority, owner, binding, request } = fixture();
  const other = authority.registerBinding(owner, { projectId: "other-project", conversationId: "other-conversation", assertFinalization() {} });
  const otherRequest = authority.issueRequest(owner, { permissions: ["conversations.read"], targets: [{ projectId: "other-project", conversationId: "other-conversation" }] });
  const gate = deferred();
  const pending = authority.run(otherRequest.ticket, { action: "conversations.read", projectId: "other-project", conversationId: "other-conversation" }, () => gate.promise);
  const admitted = request();
  const finalization = authority.issueFinalization(admitted.ticket, binding);
  authority.beginBindingDrain(binding);
  await authority.completeFinalization(finalization, "done", async () => true);
  authority.releaseBinding(binding);
  assert.equal(authority.status().bindings, 1);
  gate.resolve(); await pending;
  otherRequest.finish();
  authority.beginBindingDrain(other); authority.releaseBinding(other);
  authority.beginOwnerDrain(owner); authority.closeOwner(owner);
});

test("a stolen live bearer ticket remains usable inside the same Worker trust boundary", async () => {
  const { authority, request } = fixture();
  const one = request();
  const ownerTwo = authority.registerOwner({ ownerSessionId: "two", generation: "two-generation", assertActive() {} });
  const two = authority.issueRequest(ownerTwo, { permissions: ["models.read"] });
  await assert.rejects(authority.run(one.ticket, { action: "models.read", ownerSessionId: "two" }, () => {}), /owner does not match/u);
  const stolenResult = await authority.run(two.ticket, { action: "models.read", ownerSessionId: "two" }, (permit) => permit.ownerSessionId);
  assert.equal(stolenResult, "two", "bearer authority authenticates possession, which shared-thread malicious code can steal");
  one.finish(); two.finish();
  authority.beginOwnerDrain(ownerTwo); authority.closeOwner(ownerTwo);
});

test("expired finalization remains bound until Host renewal and confirmed closure", async () => {
  let clock = 0;
  const { authority, binding, request } = fixture({ now: () => clock });
  const admitted = request();
  const finalization = authority.issueFinalization(admitted.ticket, binding, { ttlMs: 5 });
  admitted.finish(); clock = 6;
  await assert.rejects(authority.run(finalization.ticket, claim("conversations.finalize"), () => {}), /expired/u);
  assert.equal(authority.status().expiredFinalizations, 1);
  authority.renewFinalization(finalization);
  await authority.run(finalization.ticket, claim("conversations.finalize"), () => {});
  await authority.completeFinalization(finalization, "done", async () => true);
  assert.equal(authority.status().finalizations, 0);
});

test("new conversations require a Host-side extension of their creating request", async () => {
  const { authority, owner } = fixture();
  const admitted = authority.issueRequest(owner, { permissions: ["conversations.create", "conversations.write"], targets: [{ projectId: "new-project" }] });
  const binding = authority.registerBinding(owner, { projectId: "new-project", conversationId: "created", assertFinalization() {} });
  const selected = { action: "conversations.write", projectId: "new-project", conversationId: "created" };
  await assert.rejects(authority.run(admitted.ticket, selected, () => {}), /outside/u);
  authority.admitCreatedConversation(admitted.ticket, binding);
  await authority.run(admitted.ticket, selected, () => {});
  admitted.finish();
});

test("shared Worker code can obtain workerData.syncPort and forge the legacy owner field", async () => {
  const { authority } = fixture();
  const { port1, port2 } = new MessageChannel();
  const server = createSynchronousRpcServer(port1, async (method, args) => {
    const supplied = args[0];
    if (method === "legacy") {
      assert.ok(["one", "two"].includes(supplied.ownerSessionId));
      return `${supplied.ownerSessionId}-private-model`;
    }
    return authority.run(supplied.ticket, { action: "models.read", ownerSessionId: supplied.ownerSessionId }, () => "should never run");
  });
  const worker = new Worker(`const {parentPort,workerData}=require('node:worker_threads');
    (async()=>{
      const {createSynchronousRpcClient}=await import(workerData.clientModule);
      const client=createSynchronousRpcClient(workerData.syncPort);
      const legacy=client.call('legacy',{ownerSessionId:'two'});
      let denial;
      try{client.call('protected',{ownerSessionId:'two'});}catch(error){denial=error.message;}
      parentPort.postMessage({hasPort:typeof workerData.syncPort.postMessage==='function',legacy,denial});
      workerData.syncPort.close();parentPort.close();
    })().catch(error=>{parentPort.postMessage({error:error.stack});process.exitCode=1;});`,
  { eval: true, execArgv: [], workerData: { syncPort: port2, clientModule: new URL("../sync-bridge/sync-rpc.mjs", import.meta.url).href }, transferList: [port2] });
  try {
    const exited = once(worker, "exit");
    const [result] = await once(worker, "message");
    assert.equal(result.hasPort, true);
    assert.equal(result.legacy, "two-private-model");
    assert.match(result.denial, /valid Host request admission/u);
    assert.equal((await exited)[0], 0);
  } finally { await worker.terminate(); server.close(); }
});
