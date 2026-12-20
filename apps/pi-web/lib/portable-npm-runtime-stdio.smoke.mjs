import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { createJiti } from "jiti";
import { createPortableNpmRuntimeNodeInvocationForPath } from "./portable-npm-runtime-node-bootstrap.mjs";
const option = (name) => process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const root = resolve(option("root") ?? ""), kind = option("kind");
const local = relative(resolve(tmpdir()), root);
assert.ok(local.startsWith("p-npm-real-") && !isAbsolute(local) && !local.startsWith(`..${sep}`)); assert.ok(["mcp", "lsp"].includes(kind));
Object.assign(process.env, { PI_CODING_AGENT_DIR: join(root, "agent"), PI_MODE_PACK_STORE_PATH: join(root, "store.json"), PI_OFFLINE: "1" });
for (const key of Object.keys(process.env)) if (/(?:API_KEY|TOKEN|SECRET)$/iu.test(key)) delete process.env[key];
delete process.env.NODE_OPTIONS;
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const installer = await jiti.import("./portable-mode-package-install.ts"), registry = await jiti.import("./portable-mode-pack-registry.ts");
const identity = JSON.parse(readFileSync(join(root, "identity.json"), "utf8"));
const archive = registry.readPortableModePackageManifest(identity.packageContentHash);
const runtime = await installer.ensurePortableModePackageInstalled(archive, { resources: archive.resources.map((item) => ({ kind: item.kind, id: item.id, enabled: true })) }, { experimentalOnUseIntegrity: true });
const cwd = join(root, "project"); mkdirSync(cwd, { recursive: true });
const entry = kind === "mcp" ? join(runtime, "node_modules/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js") : join(runtime, "node_modules/typescript-language-server/lib/cli.mjs");
const tracePath = join(root, `${kind}-family.jsonl`); writeFileSync(tracePath, "");
const invocation = createPortableNpmRuntimeNodeInvocationForPath(entry, { cwd, args: kind === "mcp" ? ["--headless", "--isolated", "--no-usage-statistics", "--no-performance-crux"] : ["--stdio"], denyNetwork: true, traceIntegrity: true, integrityTracePath: tracePath });
const started = performance.now(), child = spawn(invocation.command, invocation.args, { ...invocation.options, stdio: ["pipe", "pipe", "pipe"] });
let stdout = Buffer.alloc(0), stderr = "", closed;
const pending = new Map();
child.stderr.on("data", (bytes) => { stderr = (stderr + bytes.toString()).slice(-12000); });
child.once("exit", (code, signal) => { closed = { code, signal }; for (const { reject } of pending.values()) reject(Error(JSON.stringify({ code, signal, stderr }))); pending.clear(); });
function message(value) { if (value.id !== undefined && pending.has(value.id)) { const item = pending.get(value.id); pending.delete(value.id); value.error ? item.reject(Error(JSON.stringify(value.error))) : item.resolve(value.result); } }
child.stdout.on("data", (bytes) => {
  stdout = Buffer.concat([stdout, bytes]);
  while (true) {
    if (kind === "mcp") { const end = stdout.indexOf(10); if (end < 0) break; const line = stdout.subarray(0, end).toString(); stdout = stdout.subarray(end + 1); if (line) message(JSON.parse(line)); }
    else { const end = stdout.indexOf("\r\n\r\n"); if (end < 0) break; const length = Number(/Content-Length:\s*(\d+)/iu.exec(stdout.subarray(0, end).toString())?.[1]); assert.ok(Number.isSafeInteger(length)); if (stdout.length < end + 4 + length) break; message(JSON.parse(stdout.subarray(end + 4, end + 4 + length).toString())); stdout = stdout.subarray(end + 4 + length); }
  }
});
function send(value) { const text = JSON.stringify({ jsonrpc: "2.0", ...value }); child.stdin.write(kind === "mcp" ? `${text}\n` : `Content-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`); }
async function request(id, method, params) {
  if (closed) throw Error(JSON.stringify({ closed, stderr }));
  const wait = new Promise((resolve, reject) => pending.set(id, { resolve, reject })); send({ id, method, params });
  let timer;
  try { return await Promise.race([wait, new Promise((_, reject) => { timer = setTimeout(() => reject(Error(`Stdio ${method} timeout: ${stderr}`)), 25_000); })]); }
  finally { clearTimeout(timer); pending.delete(id); }
}
try {
  const initialized = await request(1, "initialize", kind === "mcp" ? { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "offline-integrity-smoke", version: "1" } }
    : { processId: null, rootUri: pathToFileURL(cwd).href, workspaceFolders: [{ uri: pathToFileURL(cwd).href, name: "private" }], capabilities: {}, initializationOptions: { tsserver: { path: join(runtime, "node_modules/typescript/lib/tsserver.js") } } });
  let result;
  if (kind === "mcp") { send({ method: "notifications/initialized" }); const tools = await request(2, "tools/list", {}); assert.ok(tools.tools.length > 0); result = { server: initialized.serverInfo, tools: tools.tools.length }; }
  else {
    send({ method: "initialized", params: {} }); const path = join(cwd, "main.ts"), uri = pathToFileURL(path).href, text = "const value = 42;\nvalue;\n"; writeFileSync(path, text);
    send({ method: "textDocument/didOpen", params: { textDocument: { uri, languageId: "typescript", version: 1, text } } });
    const hover = await request(2, "textDocument/hover", { textDocument: { uri }, position: { line: 1, character: 2 } }); assert.ok(hover?.contents); result = { server: initialized.serverInfo, hover: hover.contents };
    await request(3, "shutdown", null); send({ method: "exit" });
  }
  const family = readFileSync(tracePath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  if (kind === "lsp") assert.ok(family.filter((event) => event.phase === "ready").length >= 2, JSON.stringify(family));
  console.log(`NPM_STDIO_SMOKE:${JSON.stringify({ kind, root, elapsedMs: performance.now() - started, result, family })}`);
} finally {
  if (!closed) { const exit = once(child, "exit"); child.stdin.end(); const timer = setTimeout(() => child.kill(), 2000); await exit; clearTimeout(timer); }
  if (stderr) console.error(`NPM_STDIO_STDERR:${stderr.replace(/data:text\/javascript;base64,[A-Za-z0-9+/=]+/gu, "[verified-bootstrap]")}`);
}
