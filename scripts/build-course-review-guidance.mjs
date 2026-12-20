import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const COURSE_REVIEW_GUIDANCE_SOURCE = 'docs/course-workflows/methods/beamer-verification.md';
export const COURSE_REVIEW_GUIDANCE_PIN = 'apps/pi-web/lib/course-review-guidance.json';
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const sha256 = value => createHash('sha256').update(value).digest('hex');

export function makeCourseReviewGuidance(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error(`Required course review guidance source is empty: ${COURSE_REVIEW_GUIDANCE_SOURCE}`);
  return { schemaVersion: 1, sourcePath: COURSE_REVIEW_GUIDANCE_SOURCE, sha256: sha256(text), text };
}

export async function readCourseReviewGuidance(root = repository) {
  const source = join(root, COURSE_REVIEW_GUIDANCE_SOURCE);
  let text;
  try {
    text = await readFile(source, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`Missing required course review guidance source: ${COURSE_REVIEW_GUIDANCE_SOURCE}`, { cause: error });
    throw error;
  }
  return makeCourseReviewGuidance(text);
}

export async function writeCourseReviewGuidance(root = repository) {
  const guidance = await readCourseReviewGuidance(root);
  const pinPath = join(root, COURSE_REVIEW_GUIDANCE_PIN);
  await mkdir(dirname(pinPath), { recursive: true });
  await writeFile(pinPath, `${JSON.stringify(guidance, null, 2)}\n`);
  return guidance;
}

export async function checkCourseReviewGuidance(root = repository) {
  const expected = await readCourseReviewGuidance(root);
  const pinPath = join(root, COURSE_REVIEW_GUIDANCE_PIN);
  let actual;
  try {
    actual = await readFile(pinPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`Missing generated course review guidance pin: ${COURSE_REVIEW_GUIDANCE_PIN}; run node scripts/build-course-review-guidance.mjs --write`, { cause: error });
    throw error;
  }
  const serialized = `${JSON.stringify(expected, null, 2)}\n`;
  if (actual !== serialized) throw new Error(`Stale course review guidance pin: ${COURSE_REVIEW_GUIDANCE_PIN}; run node scripts/build-course-review-guidance.mjs --write`);
  return expected;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2] ?? '--check';
  if (process.argv.length > 3 || !['--check', '--write'].includes(mode)) throw new Error('Usage: node scripts/build-course-review-guidance.mjs [--check|--write]');
  const guidance = mode === '--write' ? await writeCourseReviewGuidance() : await checkCourseReviewGuidance();
  console.log(`[course-review-guidance] ${mode === '--write' ? 'wrote' : 'verified'} ${guidance.sourcePath} sha256:${guidance.sha256}`);
}
