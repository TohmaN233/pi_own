const DESKTOP_API = "/api/ohmygame/gateway/__pi-own/desktop";
const GATEWAY_API = "/api/ohmygame/gateway";

function detectPlatform(window_) {
  const ua = String(window_.navigator?.userAgent ?? "").toLowerCase();
  if (ua.includes("win")) return "win32";
  if (ua.includes("mac")) return "darwin";
  return "linux";
}

function activeProjectIdFromLocation(window_) {
  const hash = String(window_.location?.hash ?? "");
  const match = /^#\/(?:projects|playtest|thumbnail)\/([^/?#]+)/u.exec(hash);
  return match ? decodeURIComponent(match[1]) : undefined;
}

async function desktopRequest(window_, path, init = {}) {
  const response = await window_.fetch(`${DESKTOP_API}${path}`, {
    ...init,
    headers: {
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(typeof payload?.error === "string" ? payload.error : `Desktop bridge request failed (${response.status})`);
  }
  if (response.status === 204) return undefined;
  return response.json();
}

function openDirectoryPickerModal(window_, { title, kind, allowCreate }) {
  const doc = window_.document;
  if (!doc?.body) return Promise.resolve(undefined);
  return new Promise((resolvePromise) => {
    const backdrop = doc.createElement("div");
    backdrop.setAttribute("data-pi-own-directory-picker", kind);
    backdrop.style.cssText = "position:fixed;inset:0;z-index:2147483646;background:rgba(0,0,0,0.55);display:flex;align-items:center;justify-content:center;padding:16px;font-family:system-ui,-apple-system,sans-serif;";
    const panel = doc.createElement("div");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", title);
    panel.style.cssText = "width:min(620px,100%);max-height:82vh;background:#18181b;color:#f4f4f5;border:1px solid #3f3f46;border-radius:12px;display:flex;flex-direction:column;box-shadow:0 20px 50px rgba(0,0,0,0.5);overflow:hidden;";

    const header = doc.createElement("div");
    header.style.cssText = "padding:14px 16px;border-bottom:1px solid #27272a;font-size:15px;font-weight:600;display:flex;justify-content:space-between;align-items:center;";
    header.textContent = title;

    const pathBar = doc.createElement("div");
    pathBar.style.cssText = "padding:10px 16px;display:flex;gap:8px;border-bottom:1px solid #27272a;";
    const upBtn = doc.createElement("button");
    upBtn.type = "button";
    upBtn.textContent = "上级";
    upBtn.style.cssText = "padding:6px 10px;border-radius:6px;border:1px solid #3f3f46;background:#27272a;color:#e4e4e7;cursor:pointer;font-size:13px;";
    const pathInput = doc.createElement("input");
    pathInput.type = "text";
    pathInput.placeholder = "输入或选择本地绝对文件夹路径...";
    pathInput.setAttribute("aria-label", "Folder path");
    pathInput.style.cssText = "flex:1;padding:6px 10px;border-radius:6px;border:1px solid #3f3f46;background:#09090b;color:#f4f4f5;font-size:13px;";
    const goBtn = doc.createElement("button");
    goBtn.type = "button";
    goBtn.textContent = "前往";
    goBtn.style.cssText = "padding:6px 12px;border-radius:6px;border:1px solid #3f3f46;background:#27272a;color:#e4e4e7;cursor:pointer;font-size:13px;";
    pathBar.append(upBtn, pathInput, goBtn);

    const list = doc.createElement("div");
    list.style.cssText = "flex:1;min-height:220px;max-height:360px;overflow-y:auto;padding:8px 12px;display:flex;flex-direction:column;gap:4px;";

    const notice = doc.createElement("div");
    notice.style.cssText = "padding:0 16px;color:#f87171;font-size:12px;min-height:18px;";

    const footer = doc.createElement("div");
    footer.style.cssText = "padding:12px 16px;border-top:1px solid #27272a;display:flex;justify-content:space-between;align-items:center;gap:8px;";
    const leftActions = doc.createElement("div");
    leftActions.style.cssText = "display:flex;gap:8px;";
    if (allowCreate) {
      const mkdirBtn = doc.createElement("button");
      mkdirBtn.type = "button";
      mkdirBtn.textContent = "新建文件夹";
      mkdirBtn.style.cssText = "padding:6px 12px;border-radius:6px;border:1px solid #3f3f46;background:#27272a;color:#e4e4e7;cursor:pointer;font-size:13px;";
      mkdirBtn.addEventListener("click", async () => {
        const current = pathInput.value.trim();
        if (!current) { notice.textContent = "请先进入一个父文件夹"; return; }
        const folderName = window_.prompt?.("新建文件夹名称：")?.trim();
        if (!folderName) return;
        try {
          notice.textContent = "";
          const created = await desktopRequest(window_, "/directories/mkdir", { method: "POST", body: JSON.stringify({ parent: current, name: folderName }) });
          await loadDirectory(created.path);
        } catch (error) {
          notice.textContent = error instanceof Error ? error.message : String(error);
        }
      });
      leftActions.append(mkdirBtn);
    }

    const rightActions = doc.createElement("div");
    rightActions.style.cssText = "display:flex;gap:8px;";
    const cancelBtn = doc.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = "取消";
    cancelBtn.style.cssText = "padding:6px 14px;border-radius:6px;border:1px solid #3f3f46;background:transparent;color:#d4d4d8;cursor:pointer;font-size:13px;";
    const confirmBtn = doc.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.textContent = "选择此文件夹";
    confirmBtn.setAttribute("data-pi-own-directory-confirm", "true");
    confirmBtn.style.cssText = "padding:6px 14px;border-radius:6px;border:none;background:#2563eb;color:#ffffff;cursor:pointer;font-size:13px;font-weight:500;";
    rightActions.append(cancelBtn, confirmBtn);
    footer.append(leftActions, rightActions);

    panel.append(header, pathBar, list, notice, footer);
    backdrop.append(panel);
    doc.body.append(backdrop);

    let parentPath = "";
    let closed = false;
    const finish = (selected) => {
      if (closed) return;
      closed = true;
      window_.removeEventListener("keydown", onKeyDown);
      backdrop.remove();
      resolvePromise(selected);
    };
    const onKeyDown = (event) => {
      if (event.key === "Escape") finish(undefined);
    };
    window_.addEventListener("keydown", onKeyDown);
    cancelBtn.addEventListener("click", () => finish(undefined));
    backdrop.addEventListener("click", (event) => { if (event.target === backdrop) finish(undefined); });

    function renderItem(label, targetPath) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.textContent = label;
      btn.style.cssText = "text-align:left;padding:7px 10px;border-radius:6px;border:none;background:#27272a;color:#f4f4f5;cursor:pointer;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
      btn.addEventListener("click", () => { void loadDirectory(targetPath); });
      list.append(btn);
    }

    async function loadDirectory(target = "") {
      try {
        notice.textContent = "";
        const query = target ? `?path=${encodeURIComponent(target)}` : "";
        const data = await desktopRequest(window_, `/directories${query}`);
        list.replaceChildren();
        parentPath = data.parentPath ?? "";
        pathInput.value = data.currentPath || "";
        upBtn.disabled = !data.currentPath;
        if (!data.currentPath) {
          for (const root of data.roots ?? []) renderItem(`[授权目录] ${root.path}`, root.path);
          for (const drive of data.drives ?? []) renderItem(`[磁盘] ${drive.name}`, drive.path);
        } else {
          for (const entry of data.entries ?? []) renderItem(`[文件夹] ${entry.name}`, entry.path);
          if (!(data.entries ?? []).length) {
            const empty = doc.createElement("div");
            empty.style.cssText = "padding:16px;color:#a1a1aa;font-size:13px;text-align:center;";
            empty.textContent = "此文件夹下暂无子文件夹，可直接点击“选择此文件夹”。";
            list.append(empty);
          }
        }
      } catch (error) {
        notice.textContent = error instanceof Error ? error.message : String(error);
      }
    }

    upBtn.addEventListener("click", () => { void loadDirectory(parentPath || ""); });
    goBtn.addEventListener("click", () => { void loadDirectory(pathInput.value.trim()); });
    pathInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") { event.preventDefault(); void loadDirectory(pathInput.value.trim()); }
    });
    confirmBtn.addEventListener("click", async () => {
      const chosen = pathInput.value.trim();
      if (!chosen) { notice.textContent = "请先选择或输入一个有效的本地文件夹路径"; return; }
      try {
        confirmBtn.disabled = true;
        const confirmed = await desktopRequest(window_, "/directories/select", {
          method: "POST",
          body: JSON.stringify({ path: chosen, kind }),
        });
        finish(confirmed.path);
      } catch (error) {
        confirmBtn.disabled = false;
        notice.textContent = error instanceof Error ? error.message : String(error);
      }
    });

    void loadDirectory("");
  });
}

function createHostedBrowserPlayer(window_, recordingBridge) {
  const players = new Map();
  const listeners = new Set();
  let timer;

  const publish = (projectId) => {
    const state = { projectId, open: players.has(projectId) };
    for (const listener of listeners) listener(state);
  };
  const forget = (projectId, entry) => {
    if (players.get(projectId) !== entry) return;
    players.delete(projectId);
    publish(projectId);
    if (!players.size && timer) {
      window_.clearInterval(timer);
      timer = undefined;
    }
  };
  const ensurePreviewUrl = async (projectId) => {
    const current = await window_.fetch(`${GATEWAY_API}/projects/${encodeURIComponent(projectId)}`);
    const project = await current.json().catch(() => ({}));
    if (!current.ok) throw new Error(project?.error ?? "Project could not be loaded");
    const version = current.headers.get("x-workspace-version") ?? "0";
    const started = await window_.fetch(`${GATEWAY_API}/projects/${encodeURIComponent(projectId)}/preview?reuse=1`, {
      method: "POST",
      headers: { "x-workspace-version": version },
    });
    const result = await started.json().catch(() => ({}));
    if (!started.ok || typeof result?.url !== "string") throw new Error(result?.error ?? "Preview could not start");
    return result.url;
  };
  const playerTargetUrl = (baseUrl, subPath = "/", client) => {
    const base = new URL(baseUrl);
    const target = new URL(subPath, base);
    if (base.protocol !== "http:" || !["127.0.0.1", "127.0.0.3", "localhost", "[::1]"].includes(base.hostname)
      || target.origin !== base.origin || base.username || base.password || target.username || target.password) {
      throw new Error("Play must stay on the project's local game server.");
    }
    target.searchParams.delete("ohmygamePlaytest");
    target.searchParams.set("__ohmygame_view", "player");
    target.searchParams.set("__ohmygame_client", client);
    return target.toString();
  };

  return Object.freeze({
    recording: recordingBridge,
    async state(projectId) {
      const entry = players.get(projectId);
      if (entry?.window?.closed) forget(projectId, entry);
      return { projectId, open: Boolean(entry && !entry.window.closed) };
    },
    async open(projectId, request) {
      let entry = players.get(projectId);
      if (!entry || entry.window.closed) {
        const width = Math.round(request?.viewport?.width || 1280);
        const height = Math.round(request?.viewport?.height || 720);
        const popup = window_.open("about:blank", `ohmygame-player-${projectId}`, `popup,width=${width},height=${height}`);
        if (!popup) throw new Error("Allow popups to open the game player window.");
        // The editor can reload its own iframe after severing the popup's
        // opener. Navigating a detached, cross-origin popup itself is denied.
        const frame = popup.document.createElement("iframe");
        frame.title = "Game preview";
        frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-downloads allow-popups allow-pointer-lock allow-modals");
        frame.allow = "fullscreen; gamepad; autoplay";
        frame.referrerPolicy = "no-referrer";
        frame.style.cssText = "position:fixed;inset:0;width:100%;height:100%;border:0";
        popup.document.title = frame.title;
        popup.document.body.replaceChildren(frame);
        popup.opener = null;
        entry = { window: popup, frame, ready: Promise.resolve(), url: undefined, client: window_.crypto.randomUUID() };
        players.set(projectId, entry);
        publish(projectId);
        timer ??= window_.setInterval(() => {
          for (const [id, item] of players) if (item.window.closed) forget(id, item);
        }, 500);
        const opening = entry;
        opening.ready = ensurePreviewUrl(projectId).then((baseUrl) => {
          if (opening.window.closed) throw new Error("Game player window was closed.");
          opening.url = playerTargetUrl(baseUrl, request?.path || "/", opening.client);
          opening.frame.src = opening.url;
        }).catch((error) => {
          opening.window.close();
          forget(projectId, opening);
          throw error;
        });
      }
      await entry.ready;
      entry.window.focus();
    },
    async close(projectId) {
      const entry = players.get(projectId);
      if (entry) {
        entry.window.close();
        forget(projectId, entry);
      }
    },
    observePath(projectId, path) {
      const entry = players.get(projectId);
      if (entry?.url) entry.url = playerTargetUrl(entry.url, path, entry.client);
    },
    async refresh(projectId, reload = false) {
      const entry = players.get(projectId);
      if (!entry || entry.window.closed) return;
      await entry.ready;
      const baseUrl = await ensurePreviewUrl(projectId);
      if (entry.window.closed || !entry.url) return;
      const current = new URL(entry.url);
      if (!reload && new URL(baseUrl).origin === current.origin) return;
      entry.url = playerTargetUrl(baseUrl, `${current.pathname}${current.search}${current.hash}`, entry.client);
      entry.frame.src = entry.url;
    },
    onState(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  });
}

export function installThumbnailDesktopBridge(window_) {
  const bridge = window_.__piOwnThumbnailBridge;
  const noopUnsubscribe = () => () => {};
  const desktop = Object.freeze({
    __piOwnHosted: true,
    platform: detectPlatform(window_),
    runtime: Object.freeze({ daemonUrl: GATEWAY_API, token: "" }),
    openExternal: async () => {},
    setAppearance: async () => {},
    openProjectFile: async () => {},
    browsePluginDirectory: async () => {},
    revealPluginSkill: async () => {},
    selectPluginDirectory: async () => undefined,
    selectProjectDirectory: async () => undefined,
    clipboard: Object.freeze({ files: async () => [], paste: async () => {} }),
    capturePage: async (bounds) => new Uint8Array(await bridge.capturePage(bounds)),
    nodeThumbnailSnapshot: () => bridge.nodeThumbnailSnapshot(),
    finishNodeThumbnail: (captured, error) => bridge.finishNodeThumbnail(captured, error),
    openPlaytest: async () => {},
    updates: Object.freeze({ state: async () => null, check: async () => {}, download: async () => {}, install: async () => {}, onState: noopUnsubscribe }),
    auth: Object.freeze({ callbackUrl: async () => "", cancel: async () => {}, openUrl: async () => {}, takeCallback: async () => undefined, onCallback: noopUnsubscribe }),
  });
  Object.defineProperty(window_, "ohMyGameDesktop", { value: desktop, configurable: false, writable: false });
}

export function installHostedDesktopBridge(window_, { token, hostOrigin, channelName }) {
  const syncChannel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(`pi-own-ohmygame-sync:${token}`) : null;
  const playableNodeListeners = new Set();
  const showEditorListeners = new Set();
  const prepareCloseListeners = new Set();
  const cancelCloseListeners = new Set();
  const watchListeners = new Set();
  const recordingStateListeners = new Set();
  const recordingSavedListeners = new Set();
  const oauthCallbackListeners = new Set();

  syncChannel?.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || typeof data !== "object") return;
    if (data.type === "open-playable-node" && typeof data.projectId === "string" && typeof data.nodeId === "string") {
      for (const listener of playableNodeListeners) listener(data.projectId, data.nodeId);
      window_.focus?.();
    } else if (data.type === "show-playtest-editor" && typeof data.projectId === "string") {
      for (const listener of showEditorListeners) listener(data.projectId);
      window_.focus?.();
    }
  });

  window_.addEventListener("pagehide", () => {
    for (const listener of prepareCloseListeners) {
      void Promise.resolve().then(listener).catch(() => {});
    }
  });

  window_.addEventListener("message", (event) => {
    if (event.source !== window_.parent || event.origin !== hostOrigin || event.data?.channel !== channelName || event.data?.context !== token) return;
    if (event.data.type === "prepare-close") {
      void Promise.all([...prepareCloseListeners].map((fn) => fn())).then(
        () => window_.parent.postMessage({ channel: channelName, type: "ready-to-close", context: token }, hostOrigin),
        (error) => {
          const text = error instanceof Error ? error.message : String(error);
          for (const cancel of cancelCloseListeners) cancel(text);
          window_.parent.postMessage({ channel: channelName, type: "ready-to-close", context: token, error: text }, hostOrigin);
        },
      );
    }
  });

  let lastWatchKey = "";
  let watchPollTimer;
  const syncWatchPoll = () => {
    if (!watchListeners.size) {
      if (watchPollTimer) { window_.clearInterval(watchPollTimer); watchPollTimer = undefined; }
      return;
    }
    watchPollTimer ??= window_.setInterval(async () => {
      if (window_.document?.hidden) return;
      try {
        const state = await desktopRequest(window_, "/agent-playtests");
        const key = `${Boolean(state?.visible)}:${Number(state?.activeSessions ?? 0)}`;
        if (key !== lastWatchKey) {
          lastWatchKey = key;
          for (const listener of watchListeners) listener(state);
        }
      } catch {}
    }, 2500);
  };

  const emitRecordingState = (state) => {
    for (const listener of recordingStateListeners) listener(state);
  };

  let oauthPollTimer;
  const stopOAuthPoll = () => {
    if (oauthPollTimer) { window_.clearInterval(oauthPollTimer); oauthPollTimer = undefined; }
  };
  const startOAuthPoll = () => {
    if (oauthPollTimer) return;
    oauthPollTimer = window_.setInterval(async () => {
      try {
        const state = await desktopRequest(window_, "/state");
        if (state?.oauthCallbackReady) {
          stopOAuthPoll();
          for (const listener of oauthCallbackListeners) listener();
        }
      } catch {}
    }, 1000);
  };

  const recordingBridge = Object.freeze({
    async start(projectId) {
      const state = await desktopRequest(window_, "/recording/start", {
        method: "POST",
        body: JSON.stringify({ projectId }),
      });
      emitRecordingState(state);
    },
    async stop(projectId) {
      emitRecordingState({ projectId, status: "saving" });
      const state = await desktopRequest(window_, "/recording/stop", {
        method: "POST",
        body: JSON.stringify({ projectId }),
      });
      if (typeof state?.saved?.assetId === "string" && state.saved.assetId) {
        for (const listener of recordingSavedListeners) listener();
      }
      emitRecordingState(state);
    },
    state(projectId) {
      return desktopRequest(window_, `/recording/state?projectId=${encodeURIComponent(projectId)}`);
    },
    onState(listener) {
      recordingStateListeners.add(listener);
      return () => { recordingStateListeners.delete(listener); };
    },
    onSaved(listener) {
      recordingSavedListeners.add(listener);
      return () => { recordingSavedListeners.delete(listener); };
    },
  });

  const openExternal = async (url) => {
    let parsed;
    try { parsed = new URL(url); } catch { throw new Error("Invalid external URL"); }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new Error("Only HTTP and HTTPS external links are allowed");
    }
    const popup = window_.open(parsed.toString(), "_blank", "noopener,noreferrer");
    if (!popup && parsed.protocol === "https:") {
      await desktopRequest(window_, "/oauth/open-url", { method: "POST", body: JSON.stringify({ url: parsed.toString() }) });
    }
  };

  const desktop = Object.freeze({
    __piOwnHosted: true,
    platform: detectPlatform(window_),
    runtime: Object.freeze({ daemonUrl: GATEWAY_API, token: "" }),
    openExternal,
    setAppearance: async () => {},
    focusWindow: async () => { window_.focus?.(); },
    onPrepareClose(listener) {
      prepareCloseListeners.add(listener);
      return () => { prepareCloseListeners.delete(listener); };
    },
    onCancelClose(listener) {
      cancelCloseListeners.add(listener);
      return () => { cancelCloseListeners.delete(listener); };
    },
    openProjectFile: async (projectId, filePath, mode = "default") => {
      await desktopRequest(window_, "/open-project-file", {
        method: "POST",
        body: JSON.stringify({ projectId, path: filePath, mode }),
      });
    },
    browsePluginDirectory: async (pluginId) => {
      await desktopRequest(window_, "/browse-plugin", { method: "POST", body: JSON.stringify({ pluginId }) });
    },
    revealPluginSkill: async (pluginId, skillId) => {
      await desktopRequest(window_, "/reveal-skill", { method: "POST", body: JSON.stringify({ pluginId, skillId }) });
    },
    openLogsDirectory: async () => {
      await desktopRequest(window_, "/open-logs", { method: "POST" });
    },
    selectProjectDirectory: () => openDirectoryPickerModal(window_, {
      title: "选择项目工作区文件夹",
      kind: "project",
      allowCreate: true,
    }),
    selectPluginDirectory: () => openDirectoryPickerModal(window_, {
      title: "选择本地插件目录",
      kind: "plugin",
      allowCreate: false,
    }),
    removeProject: async (projectId) => {
      await desktopRequest(window_, "/remove-project", {
        method: "POST",
        body: JSON.stringify({ projectId }),
      });
    },
    capturePage: async (bounds) => {
      const projectId = activeProjectIdFromLocation(window_);
      if (!projectId) throw new Error("No active project for page capture");
      const response = await window_.fetch(`${DESKTOP_API}/capture-preview`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId,
          width: Math.max(64, Math.round(bounds?.width || 1280)),
          height: Math.max(64, Math.round(bounds?.height || 720)),
        }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body?.error ?? "Preview screenshot failed");
      }
      return new Uint8Array(await response.arrayBuffer());
    },
    prepareNodeThumbnails: async (projectId, batchId, snapshot) => {
      await desktopRequest(window_, "/node-thumbnails/prepare", {
        method: "POST",
        body: JSON.stringify({ projectId, batchId, snapshot }),
      });
    },
    captureNodeThumbnail: async (projectId, nodeId, viewport, batchId) => {
      const thumbnailPageUrl = new URL(`#/thumbnail/${encodeURIComponent(projectId)}/${encodeURIComponent(nodeId)}`, window_.location.href).href;
      return desktopRequest(window_, "/node-thumbnails/capture", {
        method: "POST",
        body: JSON.stringify({ projectId, nodeId, viewport, batchId, thumbnailPageUrl }),
      });
    },
    cancelNodeThumbnails: async (batchId) => {
      await desktopRequest(window_, "/node-thumbnails/cancel", {
        method: "POST",
        body: JSON.stringify({ batchId }),
      });
    },
    openPlaytest: async (projectId, viewport) => {
      const width = Math.round(viewport?.width || 1280);
      const height = Math.round(viewport?.height || 720);
      const url = new URL(`#/playtest/${encodeURIComponent(projectId)}`, window_.location.href).href;
      const popup = window_.open(url, "ohmygame-playtest", `popup,width=${width},height=${height}`);
      popup?.focus?.();
    },
    webGamePlayer: createHostedBrowserPlayer(window_, recordingBridge),
    openPlayableNode: async (projectId, nodeId) => {
      syncChannel?.postMessage({ type: "open-playable-node", projectId, nodeId });
    },
    onOpenPlayableNode(listener) {
      playableNodeListeners.add(listener);
      return () => { playableNodeListeners.delete(listener); };
    },
    showPlaytestEditor: async (projectId) => {
      syncChannel?.postMessage({ type: "show-playtest-editor", projectId });
    },
    onShowPlaytestEditor(listener) {
      showEditorListeners.add(listener);
      return () => { showEditorListeners.delete(listener); };
    },
    agentPlaytests: Object.freeze({
      state: () => desktopRequest(window_, "/agent-playtests"),
      setVisible: async (visible) => {
        const next = await desktopRequest(window_, "/agent-playtests", {
          method: "PUT",
          body: JSON.stringify({ visible: Boolean(visible) }),
        });
        lastWatchKey = `${Boolean(next?.visible)}:${Number(next?.activeSessions ?? 0)}`;
        for (const listener of watchListeners) listener(next);
        return next;
      },
      onState(listener) {
        watchListeners.add(listener);
        syncWatchPoll();
        return () => {
          watchListeners.delete(listener);
          syncWatchPoll();
        };
      },
    }),
    auth: Object.freeze({
      callbackUrl: async () => {
        const data = await desktopRequest(window_, "/oauth/callback-url", { method: "POST" });
        startOAuthPoll();
        return data.url;
      },
      cancel: async () => {
        stopOAuthPoll();
        await desktopRequest(window_, "/oauth", { method: "DELETE" });
      },
      openUrl: openExternal,
      takeCallback: async () => {
        stopOAuthPoll();
        const data = await desktopRequest(window_, "/oauth/take-callback", { method: "POST" });
        return typeof data?.callbackUrl === "string" ? data.callbackUrl : undefined;
      },
      onCallback(listener) {
        oauthCallbackListeners.add(listener);
        return () => { oauthCallbackListeners.delete(listener); };
      },
    }),
  });

  Object.defineProperty(window_, "ohMyGameDesktop", { value: desktop, configurable: false, writable: false });
}
