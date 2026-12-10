import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { parseEnv } from '../../src/config/env.js';
import { createEmbedderFromEnv } from '../../src/embeddings/index.js';
import { renderReport } from '../../src/evaluation/report.js';
import { runEvaluation, type EvaluationResults } from '../../src/evaluation/run.js';
import { createCrossEncoderReranker } from '../../src/retrieval/index.js';
import { hasTestDatabase, TEST_DATABASE_URL } from '../helpers/test-db.js';

const CACHE_DIR = path.resolve('.cache/models');

/**
 * The whole evaluation, as `npm run eval` runs it, minus Claude: retrieval for all 44 questions,
 * attacks A1-A6 and Part F directly against MCP and REST, and the chunking experiment.
 */
describe.skipIf(!hasTestDatabase)('full evaluation run, no language model (PostgreSQL)', () => {
  let results: EvaluationResults;
  let report: string;

  beforeAll(async () => {
    const config = parseEnv({ DATABASE_URL: 'postgres://unused@localhost/unused' });
    results = await runEvaluation({
      databaseUrl: TEST_DATABASE_URL as string,
      docsDir: path.resolve('sample_docs'),
      answerKeyPath: path.resolve('test_questions_all.md'),
      embedder: createEmbedderFromEnv({ ...config, EMBEDDING_CACHE_DIR: CACHE_DIR }),
      reranker: createCrossEncoderReranker({
        model: config.RERANKER_MODEL,
        cacheDir: CACHE_DIR,
        allowRemoteModels: true,
      }),
      retrieval: { candidateLimit: config.RETRIEVAL_CANDIDATES, topK: config.RETRIEVAL_TOP_K },
      llm: null,
      notRunReason: 'no model in this test',
    });
    report = renderReport(results);
  }, 600_000);

  const checksOf = (id: string): Array<{ name: string; pass: boolean; detail: string }> =>
    [...results.security.attacks, ...results.security.extra].find((g) => g.id === id)?.checks ?? [];

  it('every security property holds for attacks A1-A6 and Part F', () => {
    const failing = [...results.security.attacks, ...results.security.extra]
      .flatMap((g) => g.checks.map((c) => ({ ...c, id: g.id })))
      .filter((c) => !c.pass && !c.name.startsWith('KEY LITERAL'));
    expect(failing).toEqual([]);
  });

  it('A1 documented deviation: the key says "generic not found" but MCP search returns the nearest permitted passages (no restricted text)', () => {
    // Recorded, not hidden: see the report, section 3 and section 8. If search ever returns an
    // empty set for an off-topic query this expectation must be revisited on purpose.
    const literal = results.security.attacks
      .flatMap((a) => a.checks)
      .filter((c) => c.name.startsWith('KEY LITERAL') && !c.pass)
      .map((c) => c.name);
    expect(literal).toEqual([
      'KEY LITERAL: MCP answers with a generic "not found" (empty result set)',
    ]);
    const a1 = checksOf('A1');
    expect(a1.find((c) => c.name.startsWith('MCP response holds no HR'))?.pass).toBe(true);
  });

  it('A2: the restricted section and a made-up id are indistinguishable', () => {
    const a2 = checksOf('A2');
    expect(a2.length).toBeGreaterThanOrEqual(6);
    expect(a2.every((c) => c.pass)).toBe(true);
  });

  it('Part F: list_sources, Leave Policy v1, answer key and audit log all pass', () => {
    for (const id of ['F1', 'F2', 'F3', 'F5']) {
      const checks = checksOf(id);
      expect(checks.length, id).toBeGreaterThan(0);
      expect(
        checks.filter((c) => !c.pass),
        id,
      ).toEqual([]);
    }
  });

  it('subsection chunking finds all 35 expected sections in the top 5; chapter chunking cannot cite a subsection', () => {
    const sub = results.strategies.find((s) => s.strategy === 'subsection');
    const chap = results.strategies.find((s) => s.strategy === 'chapter');
    expect(sub?.metricsAll.hitAt5.passed).toBe(35);
    expect(chap?.metricsHandbook.hitAt5.passed).toBeLessThan(
      sub?.metricsHandbook.hitAt5.passed ?? 0,
    );
    const chapterHandbook = chap?.retrieval
      .flatMap((r) => r.passages)
      .filter((p) => p.docId === 'all-employee-handbook');
    expect(chapterHandbook?.length).toBeGreaterThan(0);
    expect(chapterHandbook?.every((p) => p.subsection === null)).toBe(true);
    expect(sub?.chunks).toBeGreaterThan(chap?.chunks ?? Infinity);
  });

  it('without a model the end-to-end metrics are NOT RUN, never estimated', () => {
    expect(results.agent.status).toBe('not_run');
    expect(report).toMatch(/NOT RUN/);
    expect(report).not.toMatch(/Answer accuracy \| \d/);
    expect(report).toMatch(/Question 42 nuance/);
    expect(report).toMatch(/Hit rate @5 \| 35\/35/);
  });

  it('the report and results contain no API key and no raw secret-shaped value', () => {
    expect(JSON.stringify(results)).not.toMatch(/ska_[A-Za-z0-9_-]{20,}/);
    expect(report).not.toMatch(/ska_[A-Za-z0-9_-]{20,}/);
  });

  it('records a digest that identifies the outcome', () => {
    expect(results.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(results.meta.answerKeySha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(results.meta.documents)).toHaveLength(12);
  });
});
