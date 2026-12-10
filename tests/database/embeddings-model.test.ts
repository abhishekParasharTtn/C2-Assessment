import path from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createTransformersEmbedder,
  toVectorLiteral,
  type Embedder,
} from '../../src/embeddings/index.js';
import { ingestDocuments } from '../../src/ingestion/index.js';
import { hasTestDatabase, openTestDatabase, resetTestDatabase } from '../helpers/test-db.js';

const SAMPLE_DOCS = path.resolve('sample_docs');
const CACHE_DIR = path.resolve('.cache/models');

/**
 * Uses the real all-MiniLM-L6-v2 model (downloaded once into .cache/models).
 * Checks that semantic search finds the right section, which is the property retrieval relies on.
 * Full retrieval accuracy is measured later in the evaluation phase.
 */
describe.skipIf(!hasTestDatabase)('real embedding model: semantic sanity (PostgreSQL)', () => {
  let pool: pg.Pool;
  let embedder: Embedder;

  beforeAll(async () => {
    pool = await openTestDatabase();
    await resetTestDatabase(pool);
    embedder = createTransformersEmbedder({
      model: 'Xenova/all-MiniLM-L6-v2',
      cacheDir: CACHE_DIR,
      allowRemoteModels: true,
    });
    await ingestDocuments({ pool, directory: SAMPLE_DOCS, strategy: 'subsection', embedder });
  }, 300_000);

  afterAll(async () => {
    await resetTestDatabase(pool);
    await pool.end();
  });

  const topSections = async (question: string, limit = 3): Promise<string[]> => {
    const vector = await embedder.embedQuery(question);
    const result = await pool.query<{ doc_id: string; section_id: string }>(
      `SELECT d.doc_id, c.section_id
         FROM document_chunks c JOIN documents d ON d.id = c.document_id
        WHERE d.is_current
        ORDER BY c.embedding <=> $1::vector
        LIMIT $2`,
      [toVectorLiteral(vector), limit],
    );
    return result.rows.map((r) => `${r.doc_id}#${r.section_id}`);
  };

  it('every stored vector is unit length (normalised for cosine search)', async () => {
    const result = await pool.query<{ bad: string }>(
      `SELECT count(*) AS bad FROM document_chunks
        WHERE abs(vector_norm(embedding) - 1) > 0.001`,
    );
    expect(Number(result.rows[0]?.bad)).toBe(0);
  });

  it('finds the annual leave section for a leave question', async () => {
    expect(await topSections('How many days of annual leave do employees get?')).toContain(
      'hr-leave-policy#annual-leave',
    );
  });

  it('finds the approval limits for a purchase-approval question', async () => {
    expect(await topSections('Who must approve a 7,500 USD purchase?')).toContain(
      'finance-budget-approval#approval-limits',
    );
  });

  it('finds the salary band table for a salary-range question', async () => {
    expect(await topSections('What is the salary range for Band C?')).toContain(
      'hr-salary-bands#band-structure',
    );
  });

  it('finds the handbook subsection for a numbered-section question', async () => {
    expect(await topSections('How many days a year can I work from another country?')).toContain(
      'all-employee-handbook#5-3-working-from-another-location',
    );
  });
});
