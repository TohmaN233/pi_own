import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

// This transport belongs on a dedicated MessagePort, not the daemon's general
// event channel. The worker blocks only itself; the Host remains the sole
// owner of the session manager and performs every operation before replying.
const CONTROL_BYTES = 4 * Int32Array.BYTES_PER_ELEMENT;
const CHUNK_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 256 * 1024 * 1024;

function remoteError(error) {
  return { name: error instanceof Error ? error.name : "Error", message: error instanceof Error ? error.message : String(error) };
}

export function createSynchronousRpcClient(port, { timeoutMs = 30_000 } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("Invalid synchronous broker timeout");
  let fenced = false;
  return {
    call(method, ...args) {
      if (fenced) throw new Error("Synchronous broker is fenced after an unconfirmed request");
      if (typeof method !== "string" || !method) throw new Error("Invalid synchronous broker method");
      const id = randomUUID();
      const shared = new SharedArrayBuffer(CONTROL_BYTES + CHUNK_BYTES);
      const control = new Int32Array(shared, 0, 4);
      const payload = new Uint8Array(shared, CONTROL_BYTES);
      const chunks = [];
      let size = 0;
      let confirmed = false;
      const deadline = performance.now() + timeoutMs;
      port.postMessage({ type: "call", id, method, args, shared });
      try {
        for (;;) {
          const remaining = deadline - performance.now();
          if (remaining <= 0 || Atomics.wait(control, 0, 0, remaining) === "timed-out") {
            // The Host may have committed the operation. Never replay or use
            // this client again until the authoritative session is reconciled.
            fenced = true;
            throw new Error(`Synchronous broker request ${method} timed out; outcome is unconfirmed`);
          }
          if (Atomics.load(control, 0) !== 1) throw new Error("Synchronous broker returned an invalid state");
          const length = Atomics.load(control, 1);
          const final = Atomics.load(control, 2);
          if (length < 0 || length > payload.length || (final !== 0 && final !== 1)) throw new Error("Synchronous broker returned an invalid chunk");
          size += length;
          if (size > MAX_RESPONSE_BYTES) throw new Error("Synchronous broker response exceeds its size limit");
          chunks.push(Buffer.from(payload.subarray(0, length)));
          Atomics.store(control, 0, 0);
          port.postMessage({ type: "ack", id });
          if (!final) continue;
          const response = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
          if (!response || typeof response !== "object" || typeof response.ok !== "boolean") throw new Error("Synchronous broker returned an invalid response");
          confirmed = true;
          if (!response.ok) {
            const error = new Error(typeof response.error?.message === "string" ? response.error.message : "Synchronous broker operation failed");
            if (typeof response.error?.name === "string") error.name = response.error.name;
            throw error;
          }
          return response.value;
        }
      } catch (error) {
        if (!confirmed) fenced = true;
        port.postMessage({ type: "cancel", id });
        throw error;
      }
    },
    get fenced() { return fenced; },
  };
}

export function createSynchronousRpcServer(port, invoke) {
  if (typeof invoke !== "function") throw new Error("Synchronous broker requires an operation handler");
  const active = new Map();
  let closed = false;
  const advance = (request) => {
    if (closed || !active.has(request.id)) return;
    const end = Math.min(request.offset + CHUNK_BYTES, request.bytes.length);
    request.payload.set(request.bytes.subarray(request.offset, end));
    Atomics.store(request.control, 1, end - request.offset);
    Atomics.store(request.control, 2, end === request.bytes.length ? 1 : 0);
    request.offset = end;
    Atomics.store(request.control, 0, 1);
    Atomics.notify(request.control, 0);
  };
  const listener = (message) => {
    if (!message || typeof message !== "object" || typeof message.id !== "string") return;
    if (message.type === "cancel") { active.delete(message.id); return; }
    if (message.type === "ack") {
      const request = active.get(message.id);
      if (!request?.bytes) return;
      if (request.offset === request.bytes.length) active.delete(message.id);
      else advance(request);
      return;
    }
    if (closed || message.type !== "call" || active.has(message.id) || typeof message.method !== "string"
      || !Array.isArray(message.args) || !(message.shared instanceof SharedArrayBuffer)
      || message.shared.byteLength !== CONTROL_BYTES + CHUNK_BYTES) return;
    const request = { id: message.id, control: new Int32Array(message.shared, 0, 4), payload: new Uint8Array(message.shared, CONTROL_BYTES), offset: 0, bytes: null };
    active.set(request.id, request);
    void Promise.resolve().then(() => invoke(message.method, message.args)).then(
      (value) => ({ ok: true, value }),
      (error) => ({ ok: false, error: remoteError(error) }),
    ).then((result) => {
      if (!active.has(request.id)) return;
      try {
        request.bytes = Buffer.from(JSON.stringify(result), "utf8");
        if (request.bytes.length > MAX_RESPONSE_BYTES) throw new Error("Synchronous broker response exceeds its size limit");
      } catch (error) {
        request.bytes = Buffer.from(JSON.stringify({ ok: false, error: remoteError(error) }), "utf8");
      }
      advance(request);
    });
  };
  port.on("message", listener);
  port.start();
  return {
    close() {
      closed = true;
      port.off("message", listener);
      active.clear();
      port.close();
    },
    get pending() { return active.size; },
  };
}
