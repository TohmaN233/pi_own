import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as host from "pi-own-host:ohmygame-runtime-host";
import { createOhMyGameDaemonService } from "./runtime/daemon-service.mjs";
import { createHostModelCatalog } from "./models/model-catalog.mjs";
import capabilityMarker from "./capability-marker.mjs";
import { startIsolatedGameFrontend } from "./frontend-bridge/isolated-server.mjs";

const sourceRoot = join(dirname(fileURLToPath(import.meta.url)), "upstream");
const options = { requireWorkerIntegrity: true, createFrontend: startIsolatedGameFrontend };
const gateway = (request) => host.dispatchOhMyGameGateway(request, sourceRoot, createOhMyGameDaemonService, createHostModelCatalog, options);
const frontend = (request) => host.dispatchOhMyGameFrontendSession(request, sourceRoot, createOhMyGameDaemonService, createHostModelCatalog, options);
const legacySchedules = (request) => typeof host.dispatchOhMyGameLegacySchedules === "function"
  ? host.dispatchOhMyGameLegacySchedules(request, sourceRoot, createOhMyGameDaemonService, createHostModelCatalog, options)
  : Response.json({ error: "This Host version has no legacy scheduled-message migration route", code: "LEGACY_SCHEDULE_UNAVAILABLE" }, { status: 503, headers: { "cache-control": "no-store" } });
const handlers = { GET: gateway, POST: gateway, PUT: gateway, PATCH: gateway, DELETE: gateway };

export const routes = { gateway: handlers, "gateway/*": handlers, "frontend-session": { POST: frontend }, "legacy-scheduled-messages": { GET: legacySchedules, POST: legacySchedules } };
export const extensions = { "ohmygame.project-capabilities": capabilityMarker };
