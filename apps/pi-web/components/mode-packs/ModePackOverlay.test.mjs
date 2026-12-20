import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const compile = (source) => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const compiled = compile(await readFile(new URL("./ModePackOverlay.tsx", import.meta.url), "utf8"));
const linkModule = { exports: {} };
vm.runInNewContext(compile(await readFile(new URL("../../lib/course-workspace-link.ts", import.meta.url), "utf8")), {
  module: linkModule, exports: linkModule.exports,
});

function renderOverlay(sessionId, status = null, courseWorkspace = true, error = null) {
  let stateIndex = 0;
  const jsx = (type, props) => ({ type, props });
  const sandboxModule = { exports: {} };
  vm.runInNewContext(compiled, {
    module: sandboxModule, exports: sandboxModule.exports,
    require: (id) => {
      if (id === "react") return {
        useState: (value) => { const index = stateIndex++; return [index === 0 ? status : index === 3 ? error : value, () => {}]; },
        useRef: (value) => ({ current: value }),
        useCallback: (fn) => fn, useMemo: (fn) => fn(), useEffect: () => {},
      };
      if (id === "react/jsx-runtime") return { jsx, jsxs: jsx };
      if (id === "next/navigation") return { useRouter: () => ({}) };
      if (id.endsWith(".css")) return { default: {} };
      if (id.includes("course-workspace-link")) return linkModule.exports;
      if (id.includes("study-mode-phase")) return { studyModePhase: () => null };
      if (id.includes("ModePackFrontend")) return { ModePackFrontend: () => null };
      if (["mode-pack-client", "session-configuration-events", "project-workspaces-client"].some((name) => id.includes(name))) return {};
      throw new Error(`Unexpected overlay import: ${id}`);
    },
  });
  return sandboxModule.exports.SessionModePackOverlay({ sessionId, courseWorkspace });
}

function nodes(tree) {
  if (!tree || typeof tree !== "object") return [];
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  return [tree, ...nodes(tree.props?.children)];
}

const sessionId = "origin/session";
const courseStatus = { sessionId, kind: "generic", packs: [], currentModePackId: "course-builder" };
const courseLinks = (tree) => nodes(tree).filter((node) => node.type === "a" && node.props.href?.startsWith("/course-builder"));

test("the course workspace opens the exact course conversation when the Host enables it", () => {
  const links = courseLinks(renderOverlay(sessionId, courseStatus));
  assert.equal(links.length, 1);
  assert.equal(links[0].props.href, `/course-builder?sessionId=${encodeURIComponent(sessionId)}`);
  assert.equal(courseLinks(renderOverlay(sessionId, courseStatus, false)).length, 0);
});

test("unbound, loading, stale and non-course conversations do not advertise course workspace", () => {
  const gameStatus = { ...courseStatus, currentModePackId: "custom.ohmygame", frontend: { presentation: "workspace" } };
  for (const status of [null, { ...courseStatus, sessionId: "previous-session" }, { ...courseStatus, currentModePackId: "general" }, gameStatus]) {
    assert.equal(courseLinks(renderOverlay(sessionId, status)).length, 0);
  }
  assert.equal(courseLinks(renderOverlay("")).length, 0);
  assert.equal(courseLinks(renderOverlay(sessionId, null, true, "load failed")).length, 0);
});

test("the packaged workspace gets its active mode title without a second native workspace link", () => {
  const title = "OhMyGame";
  const status = { ...courseStatus, currentModePackId: "custom.ohmygame",
    packs: [{ modePackId: "custom.ohmygame", title, selectable: true, missingRequiredResources: [] }],
    frontend: { presentation: "workspace", launch: "isolated-origin" } };
  const frontend = nodes(renderOverlay(sessionId, status)).find((node) => node.type?.name === "ModePackFrontend");
  assert.equal(frontend?.props.workspaceTitle, title);
  assert.equal(courseLinks(renderOverlay(sessionId, { ...courseStatus, frontend: status.frontend })).length, 0);
});
