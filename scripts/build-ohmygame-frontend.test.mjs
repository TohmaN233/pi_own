import assert from "node:assert/strict";
import test from "node:test";
import { adaptOhMyGameEntry } from "./build-ohmygame-frontend.mjs";

test("upstream renderer starts only after the session-bound bridge bootstrap", () => {
  const html = '<head><script type="module" crossorigin src="./assets/main-ab12.js"></script></head>';
  const adapted = adaptOhMyGameEntry(html);
  assert.match(adapted, /src="\.\/assets\/pi-own-bridge\.js"/);
  assert.match(adapted, /data-upstream-entry="\.\/assets\/main-ab12\.js"/);
  assert.doesNotMatch(adapted, /src="\.\/assets\/main-ab12\.js"/);
});

test("changed or ambiguous renderer entries fail rather than bypassing the bridge", () => {
  assert.throws(() => adaptOhMyGameEntry("<head></head>"), /entry changed/);
  assert.throws(() => adaptOhMyGameEntry('<script type="module" crossorigin src="https://other.example/app.js"></script>'), /entry changed/);
  const script = '<script type="module" crossorigin src="./assets/main.js"></script>';
  assert.throws(() => adaptOhMyGameEntry(script + script), /entry changed/);
});
