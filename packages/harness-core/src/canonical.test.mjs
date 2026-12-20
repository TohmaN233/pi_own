import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createJiti } from "jiti";

const { contentHash, stableStringify } = await createJiti(import.meta.url).import("./canonical.ts");
const oldHash = (value) => `sha256:${createHash("sha256").update(stableStringify(value)).digest("hex")}`;

test("streamed content identities match the existing canonical format for complex JSON", () => {
  const sparse = []; sparse[2] = "after holes";
  const samples = [null, false, "中文😀\n\ud800", 0, -0, 1e100, [], {}, sparse,
    { b: [1, { z: true, a: "text" }], a: null },
    { "10": "ten", "2": "two", "01": "one", nested: { x: -0 } },
    JSON.parse('{"__proto__":{"x":1},"ordinary":true}'),
    { a: "a".repeat(70_000), unicode: "😀".repeat(34_000) }];
  let seed = 0x12345678;
  const random = () => (seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0);
  const sample = (depth) => {
    if (!depth) return [null, random(), `值-${random()}-😀`, Boolean(random() & 1)][random() % 4];
    if (random() & 1) return Array.from({ length: random() % 5 }, () => sample(depth - 1));
    return Object.fromEntries(Array.from({ length: random() % 5 }, (_, index) => [`${random() % 3 ? "key" : ""}${index}`, sample(depth - 1)]));
  };
  for (let index = 0; index < 500; index++) samples.push(sample(4));
  for (const value of samples) assert.equal(contentHash(value), oldHash(value));
});

test("streamed hashing preserves validation failures and getter ordering", () => {
  const invalid = [undefined, NaN, Infinity, { item: undefined }, [undefined], { value: 1n }];
  const cycle = {}; cycle.self = cycle; invalid.push(cycle);
  for (const value of invalid) {
    let expected; try { stableStringify(value); } catch (error) { expected = error.message; }
    assert.ok(expected);
    assert.throws(() => contentHash(value), (error) => error.message === expected);
  }
  const make = () => { let count = 0; return Object.defineProperties({}, {
    "10": { enumerable: true, get: () => ++count }, "2": { enumerable: true, get: () => ++count },
  }); };
  assert.equal(contentHash(make()), oldHash(make()));
});
