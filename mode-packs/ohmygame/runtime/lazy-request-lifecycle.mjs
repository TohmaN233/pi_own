import { lazyProjectAuthority } from "./lazy-project-authority.mjs";

/** A disconnected socket does not release a lease while its handler still runs. */
export function installLazyRequestLifecycle(app) {
  const requests = new WeakMap();
  const finish = (record) => {
    if (!record.handlerDone || !record.outputDone) return Promise.resolve();
    record.ending ??= Promise.resolve().then(() => record.authority.finishRequest(record.scope, record.lease)).catch((error) => {
      app.log.error({ err: error }, "Host project request lease did not close; Host must retain its fence");
      throw error;
    });
    return record.ending;
  };
  app.addHook("onRoute", (route) => {
    const handler = route.handler;
    route.handler = async function (request, reply) {
      const record = requests.get(request);
      if (record) record.handlerStarted = true;
      try { return await handler.call(this, request, reply); }
      finally {
        if (record) { record.handlerDone = true; await finish(record); }
      }
    };
  });
  app.addHook("onSend", async (request, reply, payload) => {
    const record = requests.get(request);
    if (record && reply.statusCode < 400) await record.authority.assertRequest(record.scope, record.lease);
    return payload;
  });
  return {
    async begin(request, reply, scope, plan) {
      const authority = lazyProjectAuthority();
      const lease = await authority.beginRequest(scope, plan);
      const record = { authority, scope, lease, handlerStarted: false, handlerDone: false, outputDone: false };
      requests.set(request, record);
      const outputDone = () => { record.outputDone = true; void finish(record).catch(() => {}); };
      reply.raw.once("finish", outputDone);
      reply.raw.once("close", outputDone);
      if (reply.raw.writableFinished || reply.raw.destroyed) outputDone();
      return record;
    },
    async assert(record) { await record.authority.assertRequest(record.scope, record.lease); },
    async failedBeforeHandler(record) { record.handlerDone = true; await finish(record); },
  };
}
