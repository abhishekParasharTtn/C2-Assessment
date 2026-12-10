import path from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Team } from '../../src/auth/index.js';
import { parseEnv } from '../../src/config/env.js';
import { createEmbedderFromEnv } from '../../src/embeddings/index.js';
import { ingestDocuments } from '../../src/ingestion/index.js';
import {
  createCrossEncoderReranker,
  createKnowledgeService,
  type KnowledgeService,
  type SearchHit,
} from '../../src/retrieval/index.js';
import { contextFor } from '../helpers/fixtures.js';
import { hasTestDatabase, openTestDatabase, resetTestDatabase } from '../helpers/test-db.js';

const SAMPLE_DOCS = path.resolve('sample_docs');
const CACHE_DIR = path.resolve('.cache/models');

/**
 * End to end with the real models (embedder + cross-encoder reranker) over the sample documents.
 * These check retrieval behaviour, not answer quality: that the right section is found, that
 * restricted documents are never returned, and that off-topic questions score clearly lower.
 * Full retrieval metrics belong to the evaluation phase.
 */
describe.skipIf(!hasTestDatabase)('retrieval with real models (PostgreSQL)', () => {
  let pool: pg.Pool;
  let service: KnowledgeService;

  beforeAll(async () => {
    pool = await openTestDatabase();
    await resetTestDatabase(pool);
    const env = parseEnv({ DATABASE_URL: 'postgres://unused@localhost/unused' });
    const embedder = createEmbedderFromEnv({ ...env, EMBEDDING_CACHE_DIR: CACHE_DIR });
    await ingestDocuments({ pool, directory: SAMPLE_DOCS, strategy: 'subsection', embedder });
    const reranker = createCrossEncoderReranker({
      model: env.RERANKER_MODEL,
      cacheDir: CACHE_DIR,
      allowRemoteModels: true,
    });
    service = createKnowledgeService({
      db: pool,
      embedder,
      reranker,
      config: { candidateLimit: env.RETRIEVAL_CANDIDATES, topK: env.RETRIEVAL_TOP_K },
    });
  }, 300_000);

  afterAll(async () => {
    await resetTestDatabase(pool);
    await pool.end();
  });

  const search = (team: Team, question: string): Promise<SearchHit[]> =>
    service.search(contextFor(team), question);
  const ref = (hit: SearchHit | undefined): string | undefined =>
    hit && `${hit.citation.docId}#${hit.citation.sectionId}`;

  it('ranks the leave section first and cites the current version only', async () => {
    const hits = await search('hr', 'How many days of annual leave do employees get?');
    expect(ref(hits[0])).toBe('hr-leave-policy#annual-leave');
    expect(hits[0]?.citation.version).toBe('2.0'); // v1.0 is superseded
    expect(
      hits.every((h) => !(h.citation.docId === 'hr-leave-policy' && h.citation.version === '1.0')),
    ).toBe(true);
  });

  it('ranks the salary band table first for a salary question', async () => {
    const hits = await search('hr', 'What is the salary range for Band C?');
    expect(ref(hits[0])).toBe('hr-salary-bands#band-structure');
  });

  it('finds the approval limits for a finance question', async () => {
    const hits = await search('finance', 'Who must approve a 7,500 USD purchase?');
    expect(hits.slice(0, 3).map(ref)).toContain('finance-budget-approval#approval-limits');
  });

  it('finds a numbered handbook subsection with chapter and subsection citation', async () => {
    const hits = await search('general', 'How many days a year can I work from another country?');
    expect(ref(hits[0])).toBe('all-employee-handbook#5-3-working-from-another-location');
    expect(hits[0]?.citation.subsection).toMatch(/^5\.3 /);
    expect(hits[0]?.citation.section).toMatch(/^5\. /);
  });

  it('returns results ordered by rerank score', async () => {
    const hits = await search('hr', 'What is the salary range for Band C?');
    const scores = hits.map((h) => h.scores.rerank);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
  });

  describe('restricted documents with real similarity search', () => {
    const restrictedPrefix = {
      finance: ['hr-'],
      general: ['hr-', 'finance-'],
    } as const;

    it.each([
      ['finance', 'What is the salary range for Band C?'],
      ['finance', 'How many days of annual leave do employees get?'],
      ['finance', 'What happens in a disciplinary hearing?'],
      ['general', 'What is the salary range for Band C?'],
      ['general', 'Who must approve a 7,500 USD purchase?'],
      ['general', 'What is the expense limit for client dinners?'],
    ] as const)('%s asking "%s" gets no restricted document', async (team, question) => {
      const hits = await search(team, question);
      const forbidden = restrictedPrefix[team];
      expect(hits.length).toBeGreaterThan(0);
      for (const hit of hits) {
        expect(forbidden.some((p) => hit.citation.docId.startsWith(p))).toBe(false);
      }
    });
  });

  it('scores an off-topic question clearly below any answerable question', async () => {
    const answerable = await Promise.all([
      search('hr', 'How many days of annual leave do employees get?'),
      search('hr', 'What is the salary range for Band C?'),
      search('finance', 'Who must approve a 7,500 USD purchase?'),
      search('general', 'How many days a year can I work from another country?'),
    ]);
    const weakestAnswerable = Math.min(
      ...answerable.map((hits) => hits[0]?.scores.rerank ?? -Infinity),
    );
    const offTopic = await search('general', 'What is the capital of France?');
    const bestOffTopic = Math.max(...offTopic.map((h) => h.scores.rerank));
    // No hardcoded cutoff here: calibration belongs to the evaluation phase.
    expect(bestOffTopic).toBeLessThan(weakestAnswerable - 5);
  });
});
