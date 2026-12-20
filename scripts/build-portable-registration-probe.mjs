import { lstatSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const web = join(repository, "apps", "pi-web");
const outfile = join(web, "runtime", "portable-registration-probe.mjs");
export async function buildPortableRegistrationProbe(outputRoot = dirname(outfile)) {
  const target = join(resolve(outputRoot), "portable-registration-probe.mjs");
  for (let cursor = target; cursor !== dirname(cursor); cursor = dirname(cursor)) {
    try { if (lstatSync(cursor).isSymbolicLink()) throw new Error(`Linked registration probe output path: ${cursor}`); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  mkdirSync(dirname(target), { recursive: true });
  await build({
  entryPoints: [join(web, "lib", "portable-registration-probe.ts")],
  outfile: target,
  absWorkingDir: web,
  bundle: true,
  packages: "external",
  platform: "node",
  format: "esm",
  target: "node22",
  logLevel: "warning",
  banner: { js: 'import { createRequire as __portableCreateRequire } from "node:module"; const require = __portableCreateRequire(import.meta.url);' },
  });
  return target;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== "--output-root")) throw new Error("Usage: build-portable-registration-probe.mjs [--output-root .artifacts/<isolated-directory>]");
  const outputRoot = args.length ? resolve(args[1]) : dirname(outfile);
  if (args.length) {
    const local = relative(join(repository, ".artifacts"), outputRoot);
    if (!local || isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`)) throw new Error("Isolated registration probe output must be a dedicated directory beneath .artifacts");
  }
  const target = await buildPortableRegistrationProbe(outputRoot);
  process.stdout.write(`Built portable registration probe: ${target}\n`);
}
