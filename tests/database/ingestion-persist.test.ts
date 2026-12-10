import path from 'node:path';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  EmptyPlanError,
  buildIngestionPlan,
  ingestDocuments,
  persistPlan,
} from '../../src/ingestion/index.js';
import { GENERIC_NOT_FOUND_MESSAGE, lookupSection } from '../../src/retrieval/index.js';
import { TempDocsDir, makeDoc } from '../helpers/doc-fixtures.js';
import { contextFor } from '../helpers/fixtures.js';
import { hasTestDatabase, openTestDatabase, resetTestDatabase } from '../helpers/test-db.js';

const SAMPLE_DOCS = path.resolve('sample_docs');

describe.skipIf(!hasTestDatabase)('ingestion persistence (PostgreSQL)', () => {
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
  afterEach(async () => {
    await dir.remove();
  });

  const count = async (sql: string): Promise<number> =>
    Number((await pool.query<{ n: string }>(sql)).rows[0]?.n);

  describe('the real dataset', () => {
    it('writes 12 documents (11 current) and 237 chunks without an embedder (no vectors)', async () => {
      const report = await ingestDocuments({
        pool,
        directory: SAMPLE_DOCS,
        strategy: 'subsection',
      });
      expect(report.persisted).toEqual({
        inserted: 12,
        updated: 0,
        unchanged: 0,
        removed: 0,
        chunksWritten: 237,
        chunksEmbedded: 0,
      });
      expect(await count('SELECT count(*) AS n FROM documents')).toBe(12);
      expect(await count('SELECT count(*) AS n FROM documents WHERE is_current')).toBe(11);
      expect(await count('SELECT count(*) AS n FROM document_chunks')).toBe(237);
      expect(
        await count('SELECT count(*) AS n FROM document_chunks WHERE embedding IS NOT NULL'),
      ).toBe(0);
    });

    it('stores team, date, version, title and chunk position, one current version per doc_id', async () => {
      await ingestDocuments({ pool, directory: SAMPLE_DOCS, strategy: 'subsection' });
      const bands = await pool.query(
        `SELECT d.title, d.team, d.doc_date::text AS doc_date, d.version, d.chunking_strategy,
                c.section_id, c.heading, c.position
           FROM documents d JOIN document_chunks c ON c.document_id = d.id
          WHERE d.doc_id = 'hr-salary-bands' ORDER BY c.position`,
      );
      expect(bands.rows[0]).toMatchObject({
        title: 'Salary Bands and Compensation',
        team: 'hr',
        doc_date: '2026-03-01',
        version: '3.1',
        chunking_strategy: 'subsection',
        section_id: 'band-structure',
        position: 0,
      });
      const leave = await pool.query<{ version: string; is_current: boolean; chunks: string }>(
        `SELECT d.version, d.is_current, count(c.id) AS chunks
           FROM documents d LEFT JOIN document_chunks c ON c.document_id = d.id
          WHERE d.doc_id = 'hr-leave-policy' GROUP BY d.id ORDER BY d.version`,
      );
      expect(leave.rows.map((r) => [r.version, r.is_current, Number(r.chunks)])).toEqual([
        ['1.0', false, 0],
        ['2.0', true, 4],
      ]);
    });

    it('stores the handbook parent chapter for subsections and numbers are preserved', async () => {
      await ingestDocuments({ pool, directory: SAMPLE_DOCS, strategy: 'subsection' });
      const row = await pool.query<{ heading: string; parent_heading: string }>(
        `SELECT c.heading, c.parent_heading FROM document_chunks c JOIN documents d ON d.id = c.document_id
          WHERE d.doc_id = 'all-employee-handbook' AND c.section_id = '5-3-working-from-another-location'`,
      );
      expect(row.rows[0]).toEqual({
        heading: '5.3 Working from Another Location',
        parent_heading: '5. Remote and Hybrid Working',
      });
    });

    it('is idempotent: a second run changes nothing', async () => {
      await ingestDocuments({ pool, directory: SAMPLE_DOCS, strategy: 'subsection' });
      const second = await ingestDocuments({
        pool,
        directory: SAMPLE_DOCS,
        strategy: 'subsection',
      });
      expect(second.persisted).toEqual({
        inserted: 0,
        updated: 0,
        unchanged: 12,
        removed: 0,
        chunksWritten: 0,
        chunksEmbedded: 0,
      });
      expect(await count('SELECT count(*) AS n FROM document_chunks')).toBe(237);
    });

    it('re-chunks when the strategy changes, even though no text changed', async () => {
      await ingestDocuments({ pool, directory: SAMPLE_DOCS, strategy: 'subsection' });
      const coarse = await ingestDocuments({ pool, directory: SAMPLE_DOCS, strategy: 'chapter' });
      expect(coarse.persisted?.updated).toBe(12);
      const handbook = await count(
        `SELECT count(*) AS n FROM document_chunks c JOIN documents d ON d.id = c.document_id
          WHERE d.doc_id = 'all-employee-handbook'`,
      );
      expect(handbook).toBe(27);
      expect(
        await count(`SELECT count(*) AS n FROM documents WHERE chunking_strategy = 'chapter'`),
      ).toBe(12);
    });

    it('is consistent with access control: hr sees v2 leave and salary bands, others do not', async () => {
      await ingestDocuments({ pool, directory: SAMPLE_DOCS, strategy: 'subsection' });
      const leave = await lookupSection(pool, contextFor('hr'), 'hr-leave-policy', 'annual-leave');
      expect(leave.status === 'found' && leave.section.content).toContain('24 days');
      expect(leave.status === 'found' && leave.section.version).toBe('2.0');

      for (const team of ['finance', 'general'] as const) {
        const bands = await lookupSection(
          pool,
          contextFor(team),
          'hr-salary-bands',
          'band-structure',
        );
        expect(bands).toEqual({ status: 'not_found', message: GENERIC_NOT_FOUND_MESSAGE });
      }
      const handbook = await lookupSection(
        pool,
        contextFor('general'),
        'all-employee-handbook',
        '5-3-working-from-another-location',
      );
      expect(handbook.status === 'found' && handbook.section.content).toContain('20 working days');
    });

    it('does not index the answer key even when ingesting the whole project directory', async () => {
      await ingestDocuments({ pool, directory: path.resolve('.'), strategy: 'subsection' });
      expect(
        await count(`SELECT count(*) AS n FROM document_chunks WHERE content ILIKE '%answer key%'`),
      ).toBe(0);
      expect(await count('SELECT count(*) AS n FROM documents')).toBe(12);
    });
  });

  describe('changes between runs', () => {
    it('updates changed text, removes deleted files, and promotes a new version', async () => {
      const policy = (version: string, status: string, text: string) =>
        makeDoc({ docId: 'policy', version, team: 'hr', status, body: `## Rule\n\n${text}\n` });
      await dir.write('policy_v1.md', policy('1.0', 'current', 'old rule'));
      await dir.write('other.md', makeDoc({ docId: 'other', body: '## Info\n\nsome info\n' }));
      await ingestDocuments({ pool, directory: dir.root, strategy: 'subsection' });

      // v1 is now marked superseded (text changes), "other" is deleted, v2 is added.
      await dir.write('policy_v1.md', policy('1.0', 'superseded by version 2.0', 'old rule'));
      await dir.write('policy_v2.md', policy('2.0', 'current', 'new rule'));
      await dir.delete('other.md');
      const report = await ingestDocuments({ pool, directory: dir.root, strategy: 'subsection' });

      expect(report.persisted).toMatchObject({ inserted: 1, updated: 1, removed: 1 });
      expect(await count(`SELECT count(*) AS n FROM documents WHERE doc_id = 'other'`)).toBe(0);
      const current = await pool.query<{ version: string; content: string }>(
        `SELECT d.version, c.content FROM documents d JOIN document_chunks c ON c.document_id = d.id
          WHERE d.doc_id = 'policy' AND d.is_current`,
      );
      expect(current.rows).toEqual([{ version: '2.0', content: 'new rule' }]);
      // The superseded version's text is gone from the searchable index entirely.
      expect(
        await count(`SELECT count(*) AS n FROM document_chunks WHERE content = 'old rule'`),
      ).toBe(0);
    });

    it('applies a team change from the file immediately', async () => {
      await dir.write(
        'd.md',
        makeDoc({ docId: 'doc', team: 'all', body: '## Info\n\nshared text\n' }),
      );
      await ingestDocuments({ pool, directory: dir.root, strategy: 'subsection' });
      expect((await lookupSection(pool, contextFor('general'), 'doc', 'info')).status).toBe(
        'found',
      );

      await dir.write(
        'd.md',
        makeDoc({ docId: 'doc', team: 'hr', body: '## Info\n\nshared text\n' }),
      );
      await ingestDocuments({ pool, directory: dir.root, strategy: 'subsection' });
      expect((await lookupSection(pool, contextFor('general'), 'doc', 'info')).status).toBe(
        'not_found',
      );
      expect((await lookupSection(pool, contextFor('hr'), 'doc', 'info')).status).toBe('found');
    });

    it('removes a previously indexed document once its file becomes malformed (fail closed)', async () => {
      await dir.write('a.md', makeDoc({ docId: 'doc-a', body: '## Info\n\ntext\n' }));
      await dir.write('b.md', makeDoc({ docId: 'doc-b', body: '## Info\n\ntext\n' }));
      await ingestDocuments({ pool, directory: dir.root, strategy: 'subsection' });
      await dir.write('b.md', makeDoc({ docId: 'doc-b', team: 'oops' }));
      const report = await ingestDocuments({ pool, directory: dir.root, strategy: 'subsection' });
      expect(report.rejected.map((r) => r.file)).toEqual(['b.md']);
      expect(report.persisted?.removed).toBe(1);
      expect(await count(`SELECT count(*) AS n FROM documents WHERE doc_id = 'doc-b'`)).toBe(0);
    });

    it('refuses an empty plan and leaves the index untouched', async () => {
      await ingestDocuments({ pool, directory: SAMPLE_DOCS, strategy: 'subsection' });
      await dir.write('bad.md', 'no front matter');
      const plan = await buildIngestionPlan(dir.root, 'subsection');
      await expect(persistPlan(pool, plan)).rejects.toThrow(EmptyPlanError);
      expect(await count('SELECT count(*) AS n FROM documents')).toBe(12);
      expect(await count('SELECT count(*) AS n FROM document_chunks')).toBe(237);
    });

    it('rolls back completely if any write fails', async () => {
      await dir.write('a.md', makeDoc({ docId: 'doc-a' }));
      await ingestDocuments({ pool, directory: dir.root, strategy: 'subsection' });
      const plan = await buildIngestionPlan(dir.root, 'subsection');
      // Corrupt the plan so the insert of a second document violates a constraint.
      const broken = {
        ...plan,
        documents: [
          ...plan.documents,
          {
            ...plan.documents[0]!,
            file: 'x.md',
            metadata: { ...plan.documents[0]!.metadata, docId: 'doc-x', team: 'general' as never },
          },
        ],
      };
      await expect(persistPlan(pool, broken)).rejects.toThrow();
      expect(await count('SELECT count(*) AS n FROM documents')).toBe(1);
      expect(await count('SELECT count(*) AS n FROM documents WHERE is_current')).toBe(1);
    });
  });
});
