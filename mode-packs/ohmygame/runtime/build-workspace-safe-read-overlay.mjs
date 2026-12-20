const readerImport = 'import { readWorkspaceFile, workspaceFileExists, isWorkspacePathBoundaryError } from "../../../runtime/workspace-safe-read.mjs";\n';

function once(source, before, after) {
  if (source.split(before).length !== 2) throw new Error(`Pinned workspace-read dependency changed: ${before.slice(0, 120)}`);
  return source.replace(before, after);
}

function scoped(source, start, end, before, after) {
  if (source.split(start).length !== 2 || source.split(end).length !== 2) throw new Error(`Pinned workspace-read function changed: ${start}`);
  const from = source.indexOf(start), to = source.indexOf(end, from);
  if (to < 0) throw new Error(`Pinned workspace-read function order changed: ${start}`);
  return source.slice(0, from) + once(source.slice(from, to), before, after) + source.slice(to);
}

/** Apply to upstream dist/daemon/projects.js after other overlays. */
export function adaptOhMyGameWorkspaceProjects(source) {
  source = once(source, 'import { mapConcurrent } from "./map-concurrent.js";\n', readerImport + 'import { mapConcurrent } from "./map-concurrent.js";\n');
  source = once(source, 'await this.#covers.migrate(projectDirectory, path.join(workspacePath, PROJECT_DATA_DIRECTORY)).catch((cause) => onError?.(projectDirectory, cause));',
    'await this.#covers.migrate(projectDirectory, path.join(workspacePath, PROJECT_DATA_DIRECTORY)).catch((cause) => { if (isWorkspacePathBoundaryError(cause)) throw cause; onError?.(projectDirectory, cause); });');
  source = once(source, 'await migrateProjectLayout(workspacePath).catch((cause) => onError?.(projectDirectory, cause));',
    'await migrateProjectLayout(workspacePath).catch((cause) => { if (isWorkspacePathBoundaryError(cause)) throw cause; onError?.(projectDirectory, cause); });');
  source = scoped(source, '    async load(onError) {', '    async create(', '            catch (cause) {\n                onError?.(projectDirectory, cause);',
    '            catch (cause) {\n                if (isWorkspacePathBoundaryError(cause)) throw cause;\n                onError?.(projectDirectory, cause);');
  source = once(source, 'await readFile(path.join(projectDirectory, "project.json"), "utf8")', 'await readWorkspaceFile(projectDirectory, "project.json", "utf8")');
  source = scoped(source, 'async function isRunnableStartupWorkspace(project) {', '/** Resolve the configured directory', '    catch {\n        return false;',
    '    catch (cause) {\n        if (isWorkspacePathBoundaryError(cause)) throw cause;\n        return false;');
  source = once(source, 'previewWorkspaceStatus(directory.absolutePath, project.startupScript ?? "dev")', 'previewWorkspaceStatus(directory.absolutePath, project.startupScript ?? "dev", project.workspacePath)');
  source = once(source, 'export async function previewWorkspaceStatus(workspacePath, startupScript = "dev") {',
    'export async function previewWorkspaceStatus(workspacePath, startupScript = "dev", authorizedRoot = workspacePath) {');
  source = once(source, 'await readFile(path.join(workspacePath, "package.json"), "utf8")',
    'await readWorkspaceFile(authorizedRoot, path.relative(authorizedRoot, path.join(workspacePath, "package.json")).split(path.sep).join("/"), "utf8")');
  source = scoped(source, 'export async function previewWorkspaceStatus(', 'function isNonServerDevCommand(', '    catch {\n        return { runnable: false,',
    '    catch (cause) {\n        if (isWorkspacePathBoundaryError(cause)) throw cause;\n        return { runnable: false,');
  const indexBefore = 'await exists(path.join(directory.absolutePath, "index.html"))';
  const indexAfter = 'await workspaceFileExists(project.workspacePath, path.relative(project.workspacePath, path.join(directory.absolutePath, "index.html")).split(path.sep).join("/"))';
  if (source.split(indexBefore).length !== 3) throw new Error("Pinned workspace-read index.html checks changed");
  source = source.replaceAll(indexBefore, indexAfter);
  source = scoped(source, 'async function readFolderType(workspacePath) {', '/**\n * The project\'s type for a folder chosen', '    catch {\n        return "unreadable";',
    '    catch (cause) {\n        if (isWorkspacePathBoundaryError(cause)) throw cause;\n        return "unreadable";');
  source = once(source, 'await readFile(destination, "utf8").catch((cause) => { if (cause.code === "ENOENT")',
    'await readWorkspaceFile(workspacePath, PROJECT_SETTINGS_FILE, "utf8").catch((cause) => { if (cause.code === "ENOENT")');
  source = scoped(source, 'async function writeFolderSettings(', '/** The name and settings a folder carries', '    catch {\n        return "failed";',
    '    catch (cause) {\n        if (isWorkspacePathBoundaryError(cause)) throw cause;\n        return "failed";');
  source = once(source, 'parseFolderSettings(await readFile(path.join(workspacePath, ...PROJECT_SETTINGS_FILE.split("/")), "utf8"))',
    'parseFolderSettings(await readWorkspaceFile(workspacePath, PROJECT_SETTINGS_FILE, "utf8"))');
  return scoped(source, 'async function readFolderSettings(', 'function parseFolderSettings(', '    catch (cause) {\n        return cause.code',
    '    catch (cause) {\n        if (isWorkspacePathBoundaryError(cause)) throw cause;\n        return cause.code');
}

export function adaptOhMyGameWorkspaceProjectPlugins(source) {
  return once(readerImport + source, 'await readFile(path.join(folder, PROJECT_FILE_NAME), "utf8")', 'await readWorkspaceFile(folder, PROJECT_FILE_NAME, "utf8")');
}

export function adaptOhMyGameWorkspaceAssetMetadata(source) {
  source = readerImport + source;
  source = once(source, 'loadAssetMetadata(workspacePath).catch(() => undefined)', 'loadAssetMetadata(workspacePath).catch((cause) => { if (isWorkspacePathBoundaryError(cause)) throw cause; return undefined; })');
  const current = 'await readFile(path.join(workspacePath, ASSET_METADATA_FILE), "utf8")';
  if (source.split(current).length !== 3) throw new Error("Pinned workspace-read asset metadata reads changed");
  source = source.replaceAll(current, 'await readWorkspaceFile(workspacePath, ASSET_METADATA_PATH, "utf8")');
  source = scoped(source, 'async function loadAssetMetadata(', 'export async function writeAssetMetadata(', '    catch (error) {\n        return error.code',
    '    catch (error) {\n        if (isWorkspacePathBoundaryError(error)) throw error;\n        return error.code');
  source = once(source, 'await readFile(legacyPath, "utf8")', 'await readWorkspaceFile(workspacePath, LEGACY_ASSET_METADATA_FILE.split(path.sep).join("/"), "utf8")');
  source = scoped(source, 'export async function migrateLegacyAssetMetadata(', 'async function writeMetadata(', '    catch {\n        return;',
    '    catch (cause) {\n        if (isWorkspacePathBoundaryError(cause)) throw cause;\n        return;');
  return scoped(source, 'export async function migrateLegacyAssetMetadata(', 'async function writeMetadata(', '    catch (error) {\n        if (error.code !== "ENOENT")',
    '    catch (error) {\n        if (isWorkspacePathBoundaryError(error)) throw error;\n        if (error.code !== "ENOENT")');
}

export function adaptOhMyGameWorkspaceNotice(source) {
  const before = 'await readFile(noticePath(project), "utf8")';
  if (source.split(before).length !== 3) throw new Error("Pinned workspace-read notice reads changed");
  return (readerImport + source).replaceAll(before,
    'await readWorkspaceFile(project.storagePath ?? path.dirname(project.workspacePath), "workspace-restore-notice.txt", "utf8")');
}

export function adaptOhMyGameWorkspaceCovers(source) {
  source = readerImport + source;
  source = scoped(source, '    migrate(storage, directory) {', '    async #serial(', 'if (!(await exists(source)))',
    'if (!(await workspaceFileExists(storage, path.basename(file))))');
  return scoped(source, '    migrate(storage, directory) {', '    async #serial(',
    'await copyFile(source, path.join(directory, file), constants.COPYFILE_EXCL);',
    'await writeFile(path.join(directory, file), await readWorkspaceFile(storage, path.basename(file)), { flag: "wx" });');
}
