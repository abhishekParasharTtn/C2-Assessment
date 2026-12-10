import path from 'node:path';

/**
 * Files that must never be indexed, even if placed under the documents directory and even if
 * they carry valid front matter: the assessment answer key, test questions, evaluation
 * material and the assessment brief itself. This is a name/path denylist on top of two other
 * layers: ingestion reads only the configured documents directory, and every indexed file
 * must have valid front matter (the answer key has none).
 */
const EXCLUDED_BASENAME =
  /^(test[_-]?questions?|answer[_-]?keys?|evaluation|eval|assessment|test[_-]?cases?)([^a-z0-9]|$)|answer[_-]?key|test[_-]questions|[_-]eval(uation)?s?\.|^readme\./i;
const EXCLUDED_DIRECTORY = /^(eval|evals|evaluation|evaluations|tests?|answer[_-]?keys?)$/i;

export function exclusionReason(relativePath: string): string | null {
  const segments = relativePath.split(path.sep).filter(Boolean);
  const basename = segments.at(-1) ?? '';
  if (EXCLUDED_BASENAME.test(basename)) return 'matches the evaluation/answer-key denylist';
  if (segments.slice(0, -1).some((segment) => EXCLUDED_DIRECTORY.test(segment))) {
    return 'lives in an evaluation/test directory';
  }
  return null;
}
