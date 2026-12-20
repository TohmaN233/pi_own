import { copyFile, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { adaptOhMyGameLifecycleApp } from "./build-lifecycle-overlay.mjs";
import { adaptOhMyGameAdmissionAgent } from "./build-admission-overlay.mjs";
import { adaptOhMyGameBackgroundSources } from "./build-background-overlay.mjs";

/** Copy immutable build inputs, then write a separate adapted app.js. */
export async function stageLifecycleTestSource(sourceRoot, destination, { background = false } = {}) {
  async function copy(directory, target) {
    await mkdir(target, { recursive: true });
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const source = path.join(directory, entry.name);
      const output = path.join(target, entry.name);
      if (entry.isDirectory()) await copy(source, output);
      else if (entry.isFile()) {
        if (path.relative(sourceRoot, source).replaceAll("\\", "/") === "dist/daemon/app.js") await writeFile(output, adaptOhMyGameLifecycleApp(await readFile(source, "utf8")));
        else if (path.relative(sourceRoot, source).replaceAll("\\", "/") === "dist/daemon/agent.js") await writeFile(output, adaptOhMyGameAdmissionAgent(await readFile(source, "utf8")));
        else await copyFile(source, output);
      } else throw new Error(`Unsupported linked upstream build fixture: ${source}`);
    }
  }
  await copy(path.join(sourceRoot, "dist"), path.join(destination, "dist"));
  if (background) {
    const appPath = path.join(destination, "dist/daemon/app.js");
    const agentPath = path.join(destination, "dist/daemon/agent.js");
    const patched = adaptOhMyGameBackgroundSources({ app: await readFile(appPath, "utf8"), agent: await readFile(agentPath, "utf8"), schedulerImport: new URL("./background-scheduler.mjs", import.meta.url).href });
    await writeFile(appPath, patched.app);
    await writeFile(agentPath, patched.agent);
  }
  await copyFile(path.join(sourceRoot, "package.json"), path.join(destination, "package.json"));
  for (const name of ["node_modules", "packages", "plugins"]) await symlink(path.join(sourceRoot, name), path.join(destination, name), "junction");
  return destination;
}
