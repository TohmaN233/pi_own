/** Direct, unbundled sidecars copied into the portable runtime. */
export const OHMYGAME_RUNTIME_FILES = Object.freeze([
  "runtime/daemon-service.mjs", "runtime/daemon-worker.mjs", "runtime/gateway.mjs",
  "runtime/bundled-plugin-index.mjs", "runtime/bundled-plugin-store.mjs",
  "runtime/workspace-safe-read.mjs",
  "runtime/lazy-project-authority.mjs", "runtime/lazy-project-assets.mjs", "runtime/lazy-project-notices.mjs", "runtime/lazy-request-lifecycle.mjs",
  "runtime/background-job-contract.mjs", "runtime/background-job-journal.mjs", "runtime/background-scheduler.mjs", "runtime/legacy-scheduled-messages.mjs", "runtime/project-maintenance.mjs",
  "runtime/broker-ipc.mjs", "runtime/worker-channel.mjs", "runtime/lifecycle.mjs", "runtime/request-admission.mjs",
  "sync-bridge/sync-rpc.mjs", "capabilities/runtime-capabilities.mjs", "conversations/conversation-manager.mjs",
  "models/model-catalog.mjs", "models/model-execution.mjs", "desktop/playtest-owner.mjs", "desktop/electron-helper-client.mjs",
  "desktop/electron-helper-core.mjs", "desktop/electron-helper-entry.mjs", "desktop/node-thumbnail-preload.cjs", "desktop-bridge/playtest-ipc.mjs",
  "desktop-bridge/daemon-access.mjs", "frontend-bridge/isolated-server.mjs", "capability-marker.mjs",
]);

/** Patches and bootstrap source used to construct the staged runtime. */
export const OHMYGAME_OVERLAY_FILES = Object.freeze([
  "conversations/patch-upstream.mjs", "capabilities/build-overlay.mjs", "runtime/build-lifecycle-overlay.mjs",
  "runtime/worker-integrity-preload.mjs", "runtime/build-admission-overlay.mjs", "models/patch-upstream.mjs", "desktop-bridge/build-overlay.mjs",
  "runtime/build-bundled-index-overlay.mjs",
  "runtime/build-workspace-safe-read-overlay.mjs",
  "runtime/build-lazy-project-overlay.mjs",
  "runtime/build-background-overlay.mjs",
  "runtime/build-maintenance-overlay.mjs",
  "frontend-bridge/build-overlay.mjs",
]);

/** Source inputs whose changes require a fresh renderer build. */
export const OHMYGAME_FRONTEND_FILES = Object.freeze([
  "scripts/build-ohmygame-frontend.mjs", "mode-packs/ohmygame/frontend-bridge/build-overlay.mjs",
  "mode-packs/ohmygame/frontend-bridge/browser-entry.mjs", "mode-packs/ohmygame/frontend-bridge/browser-bootstrap.mjs", "mode-packs/ohmygame/frontend-bridge/desktop-bridge.mjs",
  "mode-packs/ohmygame/frontend-bridge/legacy-scheduled-panel.fragment.tsx", "mode-packs/ohmygame/frontend-bridge/legacy-scheduled-panel.css",
]);

/** Build orchestration and the runtime contract are source, too. */
export const OHMYGAME_STAGING_FILES = Object.freeze([
  "scripts/stage-ohmygame-runtime.mjs", "mode-packs/ohmygame/build-inputs.mjs", "mode-packs/ohmygame/runtime-contract.json",
]);
