import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = await readFile(new URL("./PdfPreview.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;

function harness() {
  const refs = [];
  let cursor = 0;
  let effects = [];
  let receive;
  const messages = [];
  const contentWindow = { postMessage: (message) => messages.push(message) };
  const sandboxModule = { exports: {} };
  vm.runInNewContext(compiled, {
    module: sandboxModule, exports: sandboxModule.exports,
    window: { location: { origin: "http://localhost" }, addEventListener: (_name, fn) => { receive = fn; }, removeEventListener: () => {} },
    require: (id) => {
      if (id === "react") return {
        useRef: (value) => { const index = cursor++; return refs[index] ??= { current: value }; },
        useEffect: (fn) => effects.push(fn),
      };
      if (id === "react/jsx-runtime") return { jsx: (type, props) => ({ type, props }) };
      throw new Error(`Unexpected PDF import: ${id}`);
    },
  });
  return {
    messages,
    render: (props) => {
      cursor = 0; effects = [];
      const tree = sandboxModule.exports.PdfPreview(props);
      refs[0].current = { contentWindow };
      for (const effect of effects) effect();
      return tree;
    },
    receive: (data, origin = "http://localhost", frame = contentWindow) => receive({ data, origin, source: frame }),
  };
}

test("editing or compiling disables source navigation without reloading the PDF iframe", () => {
  const h = harness();
  const props = { url: "/api/files/slides.pdf", title: "slides" };
  const initial = h.render({ ...props, onSourceLocate: () => {} });
  const edited = h.render(props);
  assert.equal(edited.props.src, initial.props.src, "a source-sync switch must not navigate the reader back to page 1");
});

test("a new compile restores the latest reading position and ignores other files and frames", () => {
  const h = harness();
  h.render({ url: "/api/files/slides.pdf?v=1", title: "slides" });
  const viewport = { page: 6, offset: 0.3, left: 0, zoom: 1.25, fitWidth: true };
  h.receive({ type: "pi-pdf-viewport", file: "/api/files/slides.pdf?v=1", ...viewport });
  h.receive({ type: "pi-pdf-viewport", file: "/api/files/other.pdf", ...viewport, page: 1 });
  h.receive({ type: "pi-pdf-viewport", file: "/api/files/slides.pdf?v=1", ...viewport, page: 2 }, "http://other-host");
  h.receive({ type: "pi-pdf-viewport", file: "/api/files/slides.pdf?v=1", ...viewport, page: 3 }, "http://localhost", {});
  h.render({ url: "/api/files/slides.pdf?v=2", title: "slides" });
  h.receive({ type: "pi-pdf-ready", file: "/api/files/slides.pdf?v=2" });
  const restore = h.messages.findLast((message) => message.type === "pi-pdf-restore");
  assert.ok(restore, "the new reader must restore its predecessor's viewport before navigation");
  assert.deepEqual(JSON.parse(JSON.stringify(restore)), { type: "pi-pdf-restore", file: "/api/files/slides.pdf?v=2", ...viewport });
});
