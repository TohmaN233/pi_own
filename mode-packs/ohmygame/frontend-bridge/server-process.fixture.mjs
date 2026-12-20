import { startIsolatedGameFrontend } from "./isolated-server.mjs";

let server, session;
process.on("message", (message) => {
  if (message?.type === "start") {
    void (async () => {
      server = await startIsolatedGameFrontend({ ...message.options, authorize: async () => true,
        dispatch: async () => new Response("ok"), logger: () => {} });
      session = await server.register(message.scope);
      process.send({ type: "ready", port: server.port, origin: server.origin, url: session.url, token: session.token });
    })().catch((error) => { process.send({ type: "error", error: error.message }); });
  }
  if (message?.type === "stop") {
    void (async () => { await server.release(session.token); await server.close(); process.send({ type: "stopped" }, () => process.disconnect()); })()
      .catch((error) => process.send({ type: "error", error: error.message }));
  }
});
