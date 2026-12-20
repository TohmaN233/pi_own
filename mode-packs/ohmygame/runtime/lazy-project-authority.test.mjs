import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import test from "node:test";
import { attachHostLazyProjectAuthority, attachWorkerLazyProjectAuthority } from "./lazy-project-authority.mjs";

test("a revoked browser request can finish an admitted handler and cannot start a new one", async () => {
  const hostChannel = new EventEmitter(), workerChannel = new EventEmitter();
  for (const [from, to] of [[hostChannel, workerChannel], [workerChannel, hostChannel]]) {
    from.connected = true;
    from.send = (message, callback) => {
      queueMicrotask(() => to.emit("message", message));
      callback();
    };
  }
  let checks = 0, handlersFinished = 0, outputsFinished = 0;
  let active = true;
  const host = attachHostLazyProjectAuthority(hostChannel, {
    openRequestScope: async () => ({
      lease: {
        async handlerFinished() { handlersFinished++; },
        async outputFinished() { outputsFinished++; },
      },
      rpc: {
        async dispatch({ operation }) {
          checks++;
          if (operation === "finish-project") return { finished: true };
          if (!active) throw new Error("Host scope revoked");
          if (operation === "begin-project") return { operationId: "read-1", target: {} };
          return { ownerGeneration: "generation" };
        },
      },
    }),
  });
  const worker = attachWorkerLazyProjectAuthority(workerChannel, { requestScope: new AsyncLocalStorage() });
  const opened = await host.openHttpRequest({});
  const scope = { sessionId: "owner", lazyScopeId: opened.scopeId };
  const lease = await worker.beginRequest(scope, { hydrate: [] });
  let checksAtRevoke;
  await assert.rejects(worker.withProject(scope, "project", "hydrate", async () => {
    active = false;
    host.notifyRevoke({ ownerKey: "owner:generation" });
    await Promise.resolve();
    checksAtRevoke = checks;
  }), /revoked/u);
  assert.equal(checks, checksAtRevoke + 1, "the admitted project operation must be finalized at the Host");
  await assert.rejects(worker.assertRequest(scope, lease), /revoked/u);
  assert.equal(checks, checksAtRevoke + 1, "revocation must still deny ordinary calls locally");
  await opened.completeOutput();
  assert.equal(handlersFinished, 0, "socket closure alone cannot finish an admitted handler");
  await worker.finishRequest(scope, lease);
  assert.equal(handlersFinished, 1);
  assert.equal(outputsFinished, 1);

  const denied = await host.openHttpRequest({});
  await assert.rejects(worker.beginRequest({ lazyScopeId: denied.scopeId }, { hydrate: [] }), /revoked/u);
  await denied.completeOutput();
  assert.equal(handlersFinished, 2, "failed admission has no handler left to wait for");
  assert.equal(outputsFinished, 2);
});
