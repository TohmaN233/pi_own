/** Adapt MessagePort/Worker to the deliberately small async broker channel. */
export function workerChannel(port) {
  let connected = true;
  port.once("close", () => { connected = false; });
  port.once("exit", () => { connected = false; });
  return {
    get connected() { return connected; },
    send(message, callback = () => {}) {
      try {
        if (!connected) throw new Error("OhMyGame worker disconnected");
        port.postMessage(message);
        callback();
      } catch (error) { callback(error); }
    },
    on(name, listener) { port.on(name === "disconnect" ? "close" : name, listener); },
    once(name, listener) { port.once(name === "disconnect" ? "close" : name, listener); },
    removeListener(name, listener) { port.removeListener(name === "disconnect" ? "close" : name, listener); },
  };
}
