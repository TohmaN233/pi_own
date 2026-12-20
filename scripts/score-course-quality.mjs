// Explicit offline entry for trusted, evidence-producing review runners. No model calls,
// live course mutations, guidance adoption or workflow publication occur here.
import { readFile } from 'node:fs/promises';
import { evaluateCourseQuality, compareCourseQualityBatch } from '../packages/evals/src/course-quality.ts';

const [action, inputPath, ...extra] = process.argv.slice(2);
if (!inputPath || extra.length || !['score', 'compare'].includes(action))
  throw new Error('Usage: node scripts/score-course-quality.mjs score|compare <evidence.json>');
const input = JSON.parse(await readFile(inputPath, 'utf8'));
const result = action === 'score' ? evaluateCourseQuality(input) : compareCourseQualityBatch(input);
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
