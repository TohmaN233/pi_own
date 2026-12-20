import assert from "node:assert/strict";
import test from "node:test";
import { courseQualityScorerIdentity, verifyCourseQualityScorerIdentity } from "./course-quality-scorer-identity.mjs";

test("packaged score identity tolerates checkout newlines but rejects changed implementation", () => {
  const retained = courseQualityScorerIdentity("return oldScore;\r\n");
  assert.deepEqual(Object.keys(retained), ["schemaVersion", "module", "normalization", "sourceSha256"]);
  assert.deepEqual(verifyCourseQualityScorerIdentity("return oldScore;\n", retained), retained);
  assert.throws(() => verifyCourseQualityScorerIdentity("return newScore;\n", retained), /identity is stale/);
});
