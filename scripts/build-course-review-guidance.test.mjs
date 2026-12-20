import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { checkCourseReviewGuidance, readCourseReviewGuidance, writeCourseReviewGuidance } from './build-course-review-guidance.mjs';

async function temporaryRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'course-review-guidance-'));
  t.after(async () => {
    assert.ok(resolve(root).startsWith(join(resolve(tmpdir()), 'course-review-guidance-')));
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

test('guidance pin preserves exact source bytes and check detects stale source', async t => {
  const root = await temporaryRoot(t);
  const source = join(root, 'docs/course-workflows/methods/beamer-verification.md');
  await mkdir(dirname(source), { recursive: true });
  await writeFile(source, '# Beamer guidance\r\n\r\nUse clear hierarchy.\r\n');
  const pinned = await writeCourseReviewGuidance(root);
  assert.deepEqual(pinned, await checkCourseReviewGuidance(root));
  assert.equal(pinned.text, await readFile(source, 'utf8'));
  await writeFile(source, `${pinned.text}Keep teaching content.\r\n`);
  await assert.rejects(checkCourseReviewGuidance(root), /Stale course review guidance pin/);
});

test('missing required source fails explicitly without a fallback', async t => {
  const root = await temporaryRoot(t);
  await assert.rejects(readCourseReviewGuidance(root), /Missing required course review guidance source: docs\/course-workflows\/methods\/beamer-verification\.md/);
});
