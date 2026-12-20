import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

// Compile only the real upstream entry points used by the integration suite.
// Local workspace exports resolve to the pinned source, Pi resolves from Pi Web.
const root = resolve(process.argv[2]);
const alias = {};
for (const name of ["sdk", "server", "games"]) {
  const directory = join(root, "packages", name);
  const pkg = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
  for (const [key, value] of Object.entries(pkg.exports)) {
    alias[pkg.name + key.slice(1)] = join(directory, value["ohmygame-source"]);
  }
}
await build({
  absWorkingDir: root,
  entryPoints: ["agent-tools", "checkpoints", "playable-codebase", "workspace-notice"].map(name => `src/daemon/${name}.ts`),
  outdir: "dist/daemon",
  platform: "node",
  format: "esm",
  target: "node22",
  bundle: true,
  splitting: true,
  packages: "external",
  alias,
});
