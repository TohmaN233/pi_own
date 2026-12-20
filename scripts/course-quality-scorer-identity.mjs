import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { checkCourseReviewGuidance } from "./build-course-review-guidance.mjs";

const modulePath = "packages/evals/src/course-quality.ts";
const sourceUrl = new URL(`../${modulePath}`, import.meta.url);
const identityUrl = new URL("../apps/pi-web/lib/course-quality-scorer-identity.json", import.meta.url);

// The scorer is self-contained. Package its source identity once; ordinary review
// requests import the JSON and never inspect the repository or dependency tree.
export function courseQualityScorerIdentity(source) {
  return { schemaVersion: 1, module: modulePath, normalization: "utf8-lf",
    sourceSha256: createHash("sha256").update(source.replace(/\r\n/gu, "\n")).digest("hex") };
}

export function verifyCourseQualityScorerIdentity(source, retained) {
  const actual = courseQualityScorerIdentity(source);
  if (JSON.stringify(actual) !== JSON.stringify(retained)) {
    throw new Error("Course quality scorer identity is stale. Regenerate with node scripts/course-quality-scorer-identity.mjs --write after reviewing scorer changes.");
  }
  return actual;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--write")) throw new Error("Usage: node scripts/course-quality-scorer-identity.mjs [--write]");
  const source = await readFile(sourceUrl, "utf8");
  if (args[0] === "--write") await writeFile(identityUrl, `${JSON.stringify(courseQualityScorerIdentity(source), null, 2)}\n`);
  else {
    await checkCourseReviewGuidance();
    verifyCourseQualityScorerIdentity(source, JSON.parse(await readFile(identityUrl, "utf8")));
  }
}
