import { createHash } from "node:crypto";

function replaceOnce(source, original, replacement, label) {
  if (source.split(original).length !== 2) throw new Error(`OhMyGame ${label} changed; review isolated frontend compatibility`);
  return source.replace(original, replacement);
}

/** Apply during renderer build, before the new assets are hashed into its manifest. */
export function adaptIsolatedGameFrontendHtml(html) {
  let result = replaceOnce(html, 'src="./assets/pi-own-bridge.js" data-upstream-entry=', 'src="./assets/pi-own-game-isolation.js" data-upstream-entry=', "portable bootstrap");
  result = replaceOnce(result, "connect-src 'self' blob: http://127.0.0.1:* ws://127.0.0.1:*", "connect-src 'self' blob: http://127.0.0.1:* ws://127.0.0.1:* http://127.0.0.3:* ws://127.0.0.3:*", "renderer connect policy");
  result = replaceOnce(result, "frame-src 'self' http://127.0.0.1:*", "frame-src 'self' http://127.0.0.1:* http://127.0.0.3:*", "renderer frame policy");
  return result;
}

/** Apply to upstream TypeScript via the existing Vite transform. */
export function adaptIsolatedWebGamePlayer(source) {
  return replaceOnce(source, 'const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname);',
    'const loopback = ["127.0.0.1", "127.0.0.3", "localhost", "[::1]"].includes(base.hostname);', "browser game URL validation");
}

/** A sandboxed opener must navigate the blank popup before severing its link. */
export function adaptIsolatedBrowserPlayer(source) {
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const opening = `      popup.opener = null;${newline}      player = { window: popup, ready: Promise.resolve() };`;
  const withoutEarlyDisconnect = "      player = { window: popup, ready: Promise.resolve() };";
  const result = replaceOnce(source, opening, withoutEarlyDisconnect, "browser game popup opening");
  const navigated = replaceOnce(result, `        opening.window.location.href = opening.url;${newline}`, `        opening.window.location.href = opening.url;${newline}        opening.window.opener = null;${newline}`, "browser game popup navigation");
  return replaceOnce(navigated, "    if (!desktop && projectId && playerPath) browserPlayers.observePath(projectId, playerPath);",
    `    const tracker = desktop as (WebGamePlayerBridge & { observePath?: (projectId: string, path: string) => void }) | undefined;${newline}    if (projectId && playerPath) (tracker ?? browserPlayers).observePath?.(projectId, playerPath);`, "hosted browser player path tracking");
}

/** Add the same host-owned migration panel to both upstream overviews. */
export function adaptLegacyScheduledOverview(source, page, panelSource) {
  if (typeof panelSource !== "string" || !panelSource.includes("function PiOwnLegacyScheduledPanel(")) {
    throw new Error("OhMyGame legacy scheduled-task panel is missing");
  }
  const anchors = {
    home: '<div className="home-body">',
    projects: '{actionError || projectActions.error ? <p className="projects-notice"',
  };
  if (!Object.hasOwn(anchors, page)) throw new Error(`Unknown OhMyGame overview: ${page}`);
  const anchor = anchors[page];
  const insertion = page === "home"
    ? `${anchor}\n          <PiOwnLegacyScheduledPanel generation={serviceGeneration} />`
    : `<PiOwnLegacyScheduledPanel generation={serviceGeneration} />\n        ${anchor}`;
  return `${replaceOnce(source, anchor, insertion, `${page} legacy schedule insertion`)}\n${panelSource}\n`;
}

/** Keep the draft and retry the same creation after an explicit legacy claim. */
export function adaptLegacyProjectCreation(source) {
  let result = replaceOnce(source, 'import { createConversation, createProject,', 'import { ApiError, request, createConversation, createProject,', "legacy project create imports");
  result = replaceOnce(result, '  const [error, setError] = useState<string>();', `  const [error, setError] = useState<string>();
  const [claimableProjectId, setClaimableProjectId] = useState<string>();
  const chinese = document.documentElement.lang.toLowerCase().startsWith("zh");`, "legacy project create state");
  result = replaceOnce(result, "async function submit(): Promise<void>", "async function submit(legacyProjectId?: string): Promise<void>", "legacy project submission");
  result = replaceOnce(result, "if (submitting.current || creating || !ready) return;", "if (submitting.current || creating || selectingWorkspace || !ready) return;", "legacy project submit guard");
  result = replaceOnce(result, "try { await create(); }", "try { await create(legacyProjectId); }", "legacy project create call");
  result = replaceOnce(result, "async function create(): Promise<void>", "async function create(legacyProjectId?: string): Promise<void>", "legacy project create handler");
  result = replaceOnce(result, "      if (created.current?.key !== key) created.current = { key, project: await createProject(input) };", `      if (created.current?.key !== key) {
        if (legacyProjectId) {
          await request("/__pi-own/legacy-projects/" + encodeURIComponent(legacyProjectId) + "/claim", { method: "POST" });
          setClaimableProjectId(undefined);
        }
        created.current = { key, project: await createProject(input) };
      }`, "legacy project claim and retry");
  result = replaceOnce(result, "      setCreating(false);", `      if (cause instanceof ApiError && cause.code === "OHMYGAME_LEGACY_WORKSPACE_CONFLICT") {
        setClaimableProjectId(cause.claimableProjectId);
        if (chinese) setError(cause.claimableProjectId ? "此文件夹已有旧版项目。认领后可继续使用它。" : "此文件夹已属于其他项目。请打开原会话，或选择其他文件夹。");
      }
      setCreating(false);`, "legacy project conflict recovery");
  result = replaceOnce(result, '      if ("owner" in picked) setExistingProject(picked.owner);', `      setClaimableProjectId(undefined);
      if ("owner" in picked) setExistingProject(picked.owner);`, "legacy project folder change");
  result = replaceOnce(result, "onClick={() => setWorkspacePath(undefined)}", "onClick={() => { setWorkspacePath(undefined); setClaimableProjectId(undefined); setError(undefined); }}", "legacy project folder clear");
  return replaceOnce(result, '{error ? <p className="new-project-error" role="alert">{error}</p> : null}', `{error ? <p className="new-project-error" role="alert">{error}</p> : null}
        {claimableProjectId ? <Button size="sm" disabled={creating || selectingWorkspace || !ready} onClick={() => void submit(claimableProjectId)}>
          {chinese ? "认领并继续" : "Claim and continue"}
        </Button> : null}`, "legacy project claim button");
}

/** The sidebar keeps its settings menu when the community service is unavailable. */
export function adaptOhMyGameAccountMenu(source, target) {
  if (target === "auth") {
    return replaceOnce(source, 'const LOCAL_SESSION_KEY = "ohmygame-local-debug-session";',
      'export const signInAvailable = Boolean(supabase) || localDebug;\nconst LOCAL_SESSION_KEY = "ohmygame-local-debug-session";',
      "account login availability");
  }
  if (target !== "sidebar") throw new Error(`Unknown OhMyGame account menu target: ${target}`);
  const imported = replaceOnce(source, 'import { useAuth } from "./auth.js";',
    'import { signInAvailable, useAuth } from "./auth.js";', "sidebar auth import");
  const labeled = replaceOnce(imported,
    'const name = signedIn?.name ?? (loading ? t("sidebar.loadingAccount") : t("common.signIn"));',
    'const name = signedIn?.name ?? (signInAvailable ? (loading ? t("sidebar.loadingAccount") : t("common.signIn")) : t("common.settings"));',
    "sidebar account label");
  const menu = replaceOnce(labeled,
    '{ label: t("sidebar.signInEllipsis"), icon: <LogIn size={16} />, disabled: loading, onSelect: auth.openSignIn },',
    '...(signInAvailable ? [{ label: t("sidebar.signInEllipsis"), icon: <LogIn size={16} />, disabled: loading, onSelect: auth.openSignIn }] : []),',
    "sidebar sign-in action");
  return replaceOnce(menu, '<UserRound size={16} /></span>',
    '{signInAvailable ? <UserRound size={16} /> : <Settings size={16} />}</span>', "sidebar settings icon");
}

/** Apply to the pinned staged daemon and Electron files, never the upstream source tree. */
export function adaptIsolatedPreviewSources({ previewProxy, electronPlaytest }) {
  let proxy = replaceOnce(previewProxy, 'server.listen(port, "127.0.0.1");', 'server.listen(port, "127.0.0.3");', "preview proxy bind");
  proxy = replaceOnce(proxy, "origin = `http://127.0.0.1:${address.port}`;", "origin = `http://127.0.0.3:${address.port}`;", "preview proxy origin");
  const desktop = replaceOnce(electronPlaytest,
    'const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";',
    'const loopback = url.hostname === "127.0.0.1" || url.hostname === "127.0.0.3" || url.hostname === "localhost" || url.hostname === "[::1]";', "Electron game URL validation");
  return { previewProxy: proxy, electronPlaytest: desktop };
}

/** Keep Host gateway auth & browser popup activation while exposing `window.ohMyGameDesktop`. */
export function adaptIsolatedHostedDesktop(source, target) {
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  if (target === "api") {
    const withBase = replaceOnce(source, 'const API_BASE = "/api";', 'const API_BASE = "/api/ohmygame/gateway";', "API base");
    const withDesktop = replaceOnce(
      withBase,
      `function desktopRuntime(): DesktopRuntime | undefined {${newline}  const desktop = window.ohMyGameDesktop;`,
      `function desktopRuntime(): DesktopRuntime | undefined {${newline}  const desktop = window.ohMyGameDesktop && !(window.ohMyGameDesktop as { __piOwnHosted?: boolean }).__piOwnHosted ? window.ohMyGameDesktop : undefined;`,
      "hosted desktop runtime header guard",
    );
    const withConflict = replaceOnce(withDesktop, "    readonly panel?: string,", "    readonly panel?: string,\n    readonly claimableProjectId?: string,", "legacy project error data");
    const withBody = replaceOnce(withConflict, "blocked?: unknown; panel?: unknown };", "blocked?: unknown; panel?: unknown; claimableProjectId?: unknown };", "legacy project response data");
    return replaceOnce(withBody, 'typeof body.panel === "string" ? body.panel : undefined);',
      'typeof body.panel === "string" ? body.panel : undefined, typeof body.claimableProjectId === "string" && /^[0-9a-f-]{36}$/iu.test(body.claimableProjectId) ? body.claimableProjectId : undefined);', "legacy project response parsing");
  }
  if (target === "runtime-connection") {
    return replaceOnce(
      source,
      `async function initialize(followService: boolean): Promise<void> {${newline}  const desktop = window.ohMyGameDesktop;`,
      `async function initialize(followService: boolean): Promise<void> {${newline}  const desktop = window.ohMyGameDesktop && !(window.ohMyGameDesktop as { __piOwnHosted?: boolean }).__piOwnHosted ? window.ohMyGameDesktop : undefined;`,
      "hosted desktop runtime connection guard",
    );
  }
  if (target === "main") {
    return replaceOnce(
      source,
      "if (window.ohMyGameDesktop) initSentry();",
      "if (window.ohMyGameDesktop && !(window.ohMyGameDesktop as { __piOwnHosted?: boolean }).__piOwnHosted) initSentry();",
      "hosted desktop Sentry guard",
    );
  }
  if (target === "settings") {
    return replaceOnce(source, "const desktop = Boolean(window.ohMyGameDesktop);",
      "const desktop = Boolean(window.ohMyGameDesktop?.setKeepAwake);", "desktop system settings capability");
  }
  if (target === "playable-editor") {
    return replaceOnce(
      source,
      `    const desktop = window.ohMyGameDesktop;${newline}    let playtest: Window | null = null;`,
      `    const desktop = window.ohMyGameDesktop && !(window.ohMyGameDesktop as { __piOwnHosted?: boolean }).__piOwnHosted ? window.ohMyGameDesktop : undefined;${newline}    let playtest: Window | null = null;`,
      "hosted desktop Playtest popup guard",
    );
  }
  throw new Error(`Unknown OhMyGame hosted desktop target: ${target}`);
}

export const isolatedFrontendOverlayHash = `sha256:${createHash("sha256").update([adaptIsolatedGameFrontendHtml, adaptIsolatedWebGamePlayer, adaptIsolatedBrowserPlayer, adaptLegacyScheduledOverview, adaptLegacyProjectCreation, adaptIsolatedPreviewSources, adaptIsolatedHostedDesktop].map(String).join("\n")).digest("hex")}`;
