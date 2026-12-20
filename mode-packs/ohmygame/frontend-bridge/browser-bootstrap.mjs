import { installHostedDesktopBridge, installThumbnailDesktopBridge } from "./desktop-bridge.mjs";

const CHANNEL = "pi-own-isolated-frontend-v1";
const HEADER = "x-pi-own-game-context";
const API_PREFIX = "/api/ohmygame/gateway/";
const MARKER = "pi-own:ohmygame:isolated-storage-migrated:v1";

function origin(value) {
  try {
    const result = new URL(value);
    if (result.origin !== value || result.origin === "null" || !["http:", "https:"].includes(result.protocol)) throw new Error();
    return result.origin;
  } catch { throw new Error("The game workspace Host origin is invalid"); }
}

function entries(value) {
  if (!Array.isArray(value) || value.length > 10_000 || !value.every((entry) => Array.isArray(entry) && entry.length === 2 &&
      typeof entry[0] === "string" && entry[0].length <= 256 && typeof entry[1] === "string" && entry[1].length <= 2 * 1024 * 1024)) {
    throw new Error("The game workspace storage migration is invalid");
  }
  return value;
}

function migrate(storage, values) {
  if (storage.getItem(MARKER) !== null) return;
  for (const [key, value] of entries(values)) {
    if (key !== MARKER && storage.getItem(key) === null) storage.setItem(key, value);
  }
  storage.setItem(MARKER, "1");
}

function popupBroker(window_, token, ownOrigin) {
  const children = new Set();
  const open = window_.open.bind(window_);
  window_.open = (...args) => {
    for (const child of children) if (child.closed) children.delete(child);
    const popup = open(...args);
    if (popup && args[1] === "ohmygame-playtest") children.add(popup);
    return popup;
  };
  window_.addEventListener("message", (event) => {
    if (event.origin !== ownOrigin || !children.has(event.source) || event.data?.channel !== CHANNEL ||
        event.data.type !== "popup-ready" || event.data.context !== token) return;
    event.source.postMessage({ channel: CHANNEL, type: "popup-accepted", context: token }, ownOrigin);
  });
}

function authorizePopup(window_, token, ownOrigin, timeoutMs) {
  return new Promise((resolve, reject) => {
    let timer;
    const finish = (error) => {
      clearTimeout(timer);
      window_.removeEventListener("message", receive);
      if (error) reject(error); else resolve();
    };
    const receive = (event) => {
      if (event.source === window_.opener && event.origin === ownOrigin && event.data?.channel === CHANNEL &&
          event.data.type === "popup-accepted" && event.data.context === token) finish();
    };
    window_.addEventListener("message", receive);
    timer = setTimeout(() => finish(new Error("The game workspace did not authorize this Playtest window")), timeoutMs);
    window_.opener.postMessage({ channel: CHANNEL, type: "popup-ready", context: token }, ownOrigin);
  });
}

/** Install before upstream modules evaluate. The game and popup keep native Web Storage. */
export async function installIsolatedGameFrontend(window_, { timeoutMs = 10_000 } = {}) {
  const location = new URL(window_.location.href);
  if (location.protocol !== "http:" || location.hostname !== "127.0.0.2" || !location.port) throw new Error("The game frontend is not running on its isolated origin");
  const tokens = location.searchParams.getAll("context"), parents = location.searchParams.getAll("parentOrigin");
  if (tokens.length !== 1 || !/^[A-Za-z0-9_-]{43}$/u.test(tokens[0]) || parents.length !== 1) throw new Error("The game workspace Host binding is missing");
  const token = tokens[0], hostOrigin = origin(parents[0]), ownOrigin = location.origin;
  if (hostOrigin === ownOrigin) throw new Error("The game workspace and Host must use separate origins");

  const nativeFetch = window_.fetch.bind(window_);
  window_.fetch = (input, options) => {
    const resolved = typeof input === "string" || input instanceof URL ? new URL(String(input), window_.location.href) : input;
    const request = new Request(resolved, options);
    const destination = new URL(request.url);
    if (destination.origin !== ownOrigin || !destination.pathname.startsWith(API_PREFIX)) return nativeFetch(request);
    const headers = new Headers(request.headers);
    if (headers.has(HEADER) || headers.has("authorization")) throw new Error("The game workspace request contains a reserved authorization header");
    headers.set(HEADER, token);
    return nativeFetch(new Request(request, { headers, credentials: "omit", redirect: "error" }));
  };

  if (window_.__piOwnThumbnailBridge) {
    window_.localStorage.setItem(MARKER, "1");
    installThumbnailDesktopBridge(window_);
    return;
  }
  if (window_.parent === window_) {
    if (!window_.opener || window_.localStorage.getItem(MARKER) !== "1") throw new Error("Open Playtest from an active game workspace");
    await authorizePopup(window_, token, ownOrigin, timeoutMs);
    installHostedDesktopBridge(window_, { token, hostOrigin, channelName: CHANNEL });
    return;
  }
  const data = await new Promise((resolve, reject) => {
    let timer;
    const finish = (error, value) => {
      clearTimeout(timer);
      window_.removeEventListener("message", receive);
      if (error) reject(error); else resolve(value);
    };
    const receive = (event) => {
      if (event.source !== window_.parent || event.origin !== hostOrigin || !event.data || event.data.channel !== CHANNEL || event.data.context !== token) return;
      if (event.data.type === "storage-error") finish(new Error(typeof event.data.error === "string" ? event.data.error : "Game workspace storage is unavailable"));
      else if (event.data.type === "storage-init") {
        try { finish(undefined, { local: entries(event.data.local), session: entries(event.data.session) }); }
        catch (error) { finish(error); }
      }
    };
    window_.addEventListener("message", receive);
    timer = setTimeout(() => finish(new Error("Game workspace Host initialization timed out")), timeoutMs);
    window_.parent.postMessage({ channel: CHANNEL, type: "ready", context: token }, hostOrigin);
  });
  migrate(window_.localStorage, data.local);
  migrate(window_.sessionStorage, data.session);
  popupBroker(window_, token, ownOrigin);
  installHostedDesktopBridge(window_, { token, hostOrigin, channelName: CHANNEL });
}

export function isIsolatedGameReady(event, frameWindow, isolatedOrigin, token) {
  try {
    return event.source === frameWindow && event.origin !== "null" && new URL(event.origin).origin === origin(isolatedOrigin) &&
      event.data?.channel === CHANNEL && event.data.type === "ready" && event.data.context === token;
  } catch { return false; }
}

export function isolatedStorageReply(token, storage) {
  if (!/^[A-Za-z0-9_-]{43}$/u.test(token)) throw new Error("Invalid game workspace context");
  return { channel: CHANNEL, type: "storage-init", context: token, local: entries(storage.local), session: entries(storage.session) };
}
