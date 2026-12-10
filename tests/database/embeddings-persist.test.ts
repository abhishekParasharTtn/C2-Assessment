import path from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildIngestionPlan, ingestDocuments, persistPlan } from '../../src/ingestion/index.js';
import { TempDocsDir, makeDoc } from '../helpers/doc-fixtures.js';
import { FakeEmbedder } from '../helpers/fake-embedder.js';
import { hasTestDatabase, openTestDatabase, resetTestDatabase } from '../helpers/test-db.js';

const SAMPLE_DOCS = path.resolve('sample_docs');

describe.skipIf(!hasTestDatabase)('embedding persistence (PostgreSQL, fake embedder)', () => {
  let pool: pg.Pool;
  let dir: TempDocsDir;

  beforeAll(async () => {
    pool = await openTestDatabase();
  });
  afterAll(async () => {
    await resetTestDatabase(pool);
    await pool.end();
  });
  beforeEach(async () => {
    await resetTestDatabase(pool);
    dir = await TempDocsDir.create();
  });

  const count = async (sql: string): Promise<number> =>
    Number((await pool.query<{ n: string }>(sql)).rows[0]?.n);

  it('the column is a 384-dimension vector (migration 0006)', async () => {
    const result = await pool.query<{ type: string }>(
      `SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute
        WHERE attrelid = 'document_chunks'::regclass AND attname = 'embedding'`,
    );
    expect(result.rows[0]?.type).toBe('vector(384)');
  });

  it('embeds every chunk of the current documents and records the model per document', async () => {
    const embedder = new FakeEmbedder('fake/model-a');
    const report = await ingestDocuments({
      pool,
      directory: SAMPLE_DOCS,
      strategy: 'subsection',
      embedder,
    });
    expect(report.persisted).toMatchObject({
      inserted: 12,
      chunksWritten: 237,
      chunksEmbedded: 237,
    });
    expect(embedder.embedded).toBe(237); // superseded Leave Policy v1 is never embedded
    expect(await count('SELECT count(*) AS n FROM document_chunks WHERE embedding IS NULL')).toBe(
      0,
    );
    expect(
      await count(`SELECT count(*) AS n FROM documents WHERE embedding_model = 'fake/model-a'`),
    ).toBe(11);
    expect(
      await count(
        `SELECT count(*) AS n FROM documents WHERE embedding_model IS NULL AND NOT is_current`,
      ),
    ).toBe(1);
  });

  it('a second run with the same model embeds nothing', async () => {
    const first = new FakeEmbedder('fake/model-a');
    await ingestDocuments({
      pool,
      directory: SAMPLE_DOCS,
      strategy: 'subsection',
      embedder: first,
    });

    const second = new FakeEmbedder('fake/model-a');
    const report = await ingestDocuments({
      pool,
      directory: SAMPLE_DOCS,
      strategy: 'subsection',
      embedder: second,
    });
    expect(report.persisted).toMatchObject({ unchanged: 12, chunksEmbedded: 0 });
    expect(second.embedded).toBe(0);
  });

  it('switching the embedding model re-embeds every current document', async () => {
    await ingestDocuments({
      pool,
      directory: SAMPLE_DOCS,
      strategy: 'subsection',
      embedder: new FakeEmbedder('fake/model-a'),
    });
    const next = new FakeEmbedder('fake/model-b');
    const report = await ingestDocuments({
      pool,
      directory: SAMPLE_DOCS,
      strategy: 'subsection',
      embedder: next,
    });
    expect(report.persisted?.updated).toBe(11);
    expect(next.embedded).toBe(237);
    expect(
      await count(`SELECT count(*) AS n FROM documents WHERE embedding_model = 'fake/model-b'`),
    ).toBe(11);
  });

  it('a run without an embedder never discards existing vectors', async () => {
    await ingestDocuments({
      pool,
      directory: SAMPLE_DOCS,
      strategy: 'subsection',
      embedder: new FakeEmbedder('fake/model-a'),
    });
    await ingestDocuments({ pool, directory: SAMPLE_DOCS, strategy: 'subsection' });
    expect(await count('SELECT count(*) AS n FROM document_chunks WHERE embedding IS NULL')).toBe(
      0,
    );
  });

  it('a changed document is re-embedded; its vector reflects the new text', async () => {
    await dir.write('d.md', makeDoc({ docId: 'doc', body: '## Info\n\noriginal text\n' }));
    await ingestDocuments({
      pool,
      directory: dir.root,
      strategy: 'subsection',
      embedder: new FakeEmbedder(),
    });
    await dir.write('d.md', makeDoc({ docId: 'doc', body: '## Info\n\nrevised text\n' }));
    const embedder = new FakeEmbedder();
    const report = await ingestDocuments({
      pool,
      directory: dir.root,
      strategy: 'subsection',
      embedder,
    });
    expect(report.persisted?.chunksEmbedded).toBe(1);
    expect(embedder.embedded).toBe(1);
  });

  it('an embedding failure rolls back the whole run and leaves the previous index intact', async () => {
    await dir.write('a.md', makeDoc({ docId: 'doc-a', body: '## Info\n\nstable text\n' }));
    await ingestDocuments({
      pool,
      directory: dir.root,
      strategy: 'subsection',
      embedder: new FakeEmbedder('m'),
    });

    await dir.write('a.md', makeDoc({ docId: 'doc-a', body: '## Info\n\nchanged text\n' }));
    await dir.write('b.md', makeDoc({ docId: 'doc-b', body: '## Info\n\nFAIL-HERE\n' }));
    const plan = await buildIngestionPlan(dir.root, 'subsection');
    await expect(persistPlan(pool, plan, new FakeEmbedder('m', 'FAIL-HERE'))).rejects.toThrow(
      'simulated embedding failure',
    );

    const stored = await pool.query<{ content: string; embedding_model: string }>(
      `SELECT c.content, d.embedding_model FROM document_chunks c JOIN documents d ON d.id = c.document_id
        WHERE d.doc_id = 'doc-a'`,
    );
    expect(stored.rows).toEqual([{ content: 'stable text', embedding_model: 'm' }]);
    expect(await count(`SELECT count(*) AS n FROM documents WHERE doc_id = 'doc-b'`)).toBe(0);
  });

  it('stores a 384-dimension vector for every chunk', async () => {
    await ingestDocuments({
      pool,
      directory: SAMPLE_DOCS,
      strategy: 'subsection',
      embedder: new FakeEmbedder(),
    });
    const probe = await pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM document_chunks WHERE embedding IS NOT NULL AND vector_dims(embedding) = 384`,
    );
    expect(Number(probe.rows[0]?.n)).toBe(237);
  });
});
