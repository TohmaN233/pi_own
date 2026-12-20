// Bind CAW to the active SDK's native MCP modules and its own pi-mcp dependency.
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const sdk = getPackageDir();
const sdkModule = (path) => import(pathToFileURL(join(sdk, "dist", path)).href);
const mcpManifest = findPackageJSON("@earendil-works/pi-mcp", pathToFileURL(join(sdk, "dist/extensions/mcp/runtime.js")).href);
if (!mcpManifest) throw new Error("The active Pi SDK cannot resolve its pi-mcp dependency");
const mcpPackage = JSON.parse(readFileSync(mcpManifest, "utf8"));
const mcpEntry = mcpPackage.exports?.["."]?.import ?? mcpPackage.main;
if (typeof mcpEntry !== "string" || !mcpEntry.startsWith("./")) throw new Error("The active pi-mcp dependency has no import entry");
const mcpPath = resolve(dirname(mcpManifest), mcpEntry);
if (!mcpPath.startsWith(resolve(dirname(mcpManifest)) + sep)) throw new Error("The pi-mcp import entry escapes its package");
const [config, servers, oauth, auth, mcp] = await Promise.all([
  sdkModule("extensions/mcp/config.js"), sdkModule("core/mcp-servers.js"),
  sdkModule("extensions/mcp/oauth.js"), sdkModule("core/auth-storage.js"),
  import(pathToFileURL(mcpPath).href),
]);

export const { loadMcpConfig } = config;
export const { validateMcpServerConfig } = servers;
export const { McpOAuthCredentialStore } = oauth;
export const { FileAuthStorageBackend } = auth;
export const { mcpNamespace } = mcp;
