import { randomUUID } from "node:crypto";

function messageOf(error) { return (error instanceof Error ? error.message : String(error)).slice(0, 4000); }

/** Private IPC endpoint; the parent owns authorization and every request. */
export function createPlaytestHelperEndpoint({ channel, createDriver, onShutdown = () => {} }) {
  if (!channel || typeof channel.send !== "function" || typeof channel.on !== "function" || typeof createDriver !== "function" || typeof onShutdown !== "function") {
    throw new TypeError("A connected Electron helper channel and driver factory are required");
  }
  const requests = new Map();
  const recordings = new Map();
  let driver;
  let closing = false;
  const send = (message) => new Promise((resolve, reject) => {
    if (channel.connected === false) return reject(new Error("The game-use Host disconnected"));
    try { channel.send(message, (error) => error ? reject(error) : resolve()); }
    catch (error) { reject(error); }
  });
  const saveRecording = (file) => {
    if (closing) return Promise.reject(new Error("The game-use helper is closing"));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        recordings.delete(id);
        reject(new Error("The Host did not confirm the game recording within 120 seconds"));
      }, 120_000);
      recordings.set(id, { resolve, reject, timeout });
      void send({ type: "recording-save", id, file }).catch((error) => {
        const pending = recordings.get(id);
        if (!pending) return;
        recordings.delete(id);
        clearTimeout(timeout);
        reject(error);
      });
    });
  };
  const onWatchState = (state) => { void send({ type: "watch-state", state }).catch((error) => console.error("Game-use watch event failed", messageOf(error))); };
  const onUserRecordingState = (state) => { void send({ type: "user-recording-state", state }).catch((error) => console.error("User game-recording event failed", messageOf(error))); };

  const ready = Promise.resolve().then(() => createDriver({ saveRecording, onWatchState, onUserRecordingState })).then((created) => {
    if (!created || typeof created.request !== "function" || typeof created.close !== "function" || typeof created.setVisible !== "function") {
      throw new Error("The upstream Electron game-use driver is incomplete");
    }
    driver = created;
    return send({ type: "ready" });
  }).catch(async (error) => {
    try { await send({ type: "startup-error", error: messageOf(error) }); }
    catch (cause) { console.error("Game-use startup response failed", messageOf(cause)); }
    throw error;
  });

  const onMessage = (message) => {
    if (!message || typeof message !== "object" || typeof message.type !== "string") return;
    if (message.type === "recording-result") {
      const pending = recordings.get(message.id);
      if (!pending) return;
      recordings.delete(message.id);
      clearTimeout(pending.timeout);
      if (typeof message.error === "string") pending.reject(new Error(message.error));
      else if (message.result && typeof message.result === "object" && typeof message.result.assetId === "string") pending.resolve(message.result);
      else pending.reject(new Error("The Host returned an invalid game recording receipt"));
      return;
    }
    if (message.type === "cancel") { requests.get(message.id)?.abort(new Error("Game-use request cancelled by Host")); return; }
    if (message.type !== "request") return;
    const { id, request } = message;
    if (typeof id !== "string" || !/^[A-Za-z0-9-]{1,80}$/u.test(id) || requests.has(id)) return;
    const controller = new AbortController();
    requests.set(id, controller);
    void (async () => {
      await ready;
      if (closing) throw new Error("The game-use helper is closing");
      if (requests.size > 32) throw new Error("The game-use helper has too many concurrent requests");
      if (!request || typeof request !== "object" || typeof request.operation !== "string") throw new Error("Invalid game-use helper request");
      if (request.operation === "setVisible") {
        if (typeof request.visible !== "boolean") throw new Error("Invalid game-use watch visibility");
        return driver.setVisible(request.visible);
      }
      if (["capturePreview", "captureNodeThumbnail", "userRecordStart", "userRecordStop", "userRecordState"].includes(request.operation)) {
        if (typeof driver[request.operation] !== "function") throw new Error(`Electron helper does not support ${request.operation}`);
        return driver[request.operation](request, controller.signal);
      }
      if (request.operation === "shutdown") {
        if (requests.size !== 1 || recordings.size) throw new Error("Game-use work or recording saves are still active");
        closing = true;
        await driver.close();
        return { stopped: true };
      }
      if (!driver.available) throw new Error("The Electron game-use driver is unavailable");
      return driver.request(request, controller.signal);
    })().then(
      async (result) => {
        await send({ type: "response", id, result });
        if (request.operation === "shutdown") await onShutdown();
      },
      (error) => send({ type: "response", id, error: messageOf(error) }),
    ).catch((error) => console.error("Game-use helper response failed", messageOf(error)))
      .finally(() => requests.delete(id));
  };
  channel.on("message", onMessage);

  return Object.freeze({
    ready,
    /** Called after a clean acknowledgement or a parent disconnect. */
    async disconnect() {
      closing = true;
      channel.removeListener("message", onMessage);
      for (const controller of requests.values()) controller.abort(new Error("Game-use Host disconnected"));
      for (const pending of recordings.values()) { clearTimeout(pending.timeout); pending.reject(new Error("Game-use Host disconnected before saving the recording")); }
      recordings.clear();
      if (driver) await driver.close();
    },
  });
}
