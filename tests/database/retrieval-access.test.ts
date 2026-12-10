import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { embeddingText } from '../../src/embeddings/index.js';
import { ingestDocuments } from '../../src/ingestion/index.js';
import {
  createKnowledgeService,
  type KnowledgeService,
  type SearchHit,
} from '../../src/retrieval/index.js';
import {
  ALL_DOCS,
  FIRST_SECTION,
  MARKERS,
  SpyReranker,
  TEAMS,
  VISIBLE_DOCS,
  writeAccessCorpus,
} from '../helpers/access-corpus.js';
import { TempDocsDir } from '../helpers/doc-fixtures.js';
import { FakeEmbedder } from '../helpers/fake-embedder.js';
import { contextFor } from '../helpers/fixtures.js';
import { hasTestDatabase, openTestDatabase, resetTestDatabase } from '../helpers/test-db.js';

/**
 * Retrieval access control against a real PostgreSQL + pgvector database.
 *
 * Embeddings are deterministic fakes, and each test queries with the exact text of a chunk, so
 * that chunk is the best possible vector match. That is the worst case for access control: if
 * the team filter were missing, the forbidden chunk would be the top result.
 */

describe.skipIf(!hasTestDatabase)('retrieval access control (PostgreSQL + pgvector)', () => {
  let pool: pg.Pool;
  let dir: TempDocsDir;
  let embedder: FakeEmbedder;
  let reranker: SpyReranker;
  let service: KnowledgeService;

  /** The exact text that was embedded for a chunk: the closest possible query to it. */
  const exactQueryFor = async (docId: string, sectionId: string): Promise<string> => {
    const result = await pool.query<{
      title: string;
      heading: string;
      parent_heading: string | null;
      content: string;
    }>(
      `SELECT d.title, c.heading, c.parent_heading, c.content
         FROM document_chunks c JOIN documents d ON d.id = c.document_id
        WHERE d.doc_id = $1 AND c.section_id = $2 AND d.is_current`,
      [docId, sectionId],
    );
    const row = result.rows[0];
    if (!row) throw new Error(`fixture chunk missing: ${docId}#${sectionId}`);
    return embeddingText(
      {
        title: row.title,
        chapter: row.parent_heading ?? row.heading,
        subsection: row.parent_heading === null ? null : row.heading,
      },
      row.content,
    );
  };

  const docIdsOf = (hits: SearchHit[]): string[] => [...new Set(hits.map((h) => h.citation.docId))];
  const allText = (hits: SearchHit[]): string =>
    hits.map((h) => `${h.text} ${h.citation.documentTitle}`).join('\n');

  beforeAll(async () => {
    pool = await openTestDatabase();
    await resetTestDatabase(pool);
    dir = await TempDocsDir.create();
    await writeAccessCorpus(dir);
    embedder = new FakeEmbedder('fake/retrieval-model');
    await ingestDocuments({ pool, directory: dir.root, strategy: 'subsection', embedder });
    reranker = new SpyReranker();
    service = createKnowledgeService({
      db: pool,
      embedder,
      reranker,
      // Larger than the whole corpus: every authorised chunk is a candidate, so nothing is
      // hidden by a small candidate window.
      config: { candidateLimit: 100, topK: 20 },
    });
  }, 60_000);

  afterAll(async () => {
    await dir.remove();
    await resetTestDatabase(pool);
    await pool.end();
  });

  it('the fixture corpus is what the tests assume', async () => {
    const result = await pool.query<{ doc_id: string; n: string }>(
      `SELECT d.doc_id, count(*) AS n FROM document_chunks c
         JOIN documents d ON d.id = c.document_id WHERE d.is_current GROUP BY d.doc_id`,
    );
    expect(Object.fromEntries(result.rows.map((r) => [r.doc_id, Number(r.n)]))).toEqual({
      'hr-salary-bands': 1,
      'hr-leave': 1,
      'finance-expenses': 1,
      'all-handbook': 2,
    });
  });

  describe("every team x every document, queried with that document's own best-matching text", () => {
    for (const team of TEAMS) {
      for (const docId of ALL_DOCS) {
        const allowed = VISIBLE_DOCS[team].includes(docId);
        it(`${team} ${allowed ? 'can' : 'cannot'} retrieve ${docId}`, async () => {
          const query = await exactQueryFor(docId, FIRST_SECTION[docId] as string);
          reranker.seen.length = 0;

          const hits = await service.search(contextFor(team), query);

          // Only visible documents are ever returned...
          for (const returned of docIdsOf(hits)) {
            expect(VISIBLE_DOCS[team], `${team} received ${returned}`).toContain(returned);
          }
          // ...no forbidden text appears in the results or was shown to the reranker...
          const forbidden = ALL_DOCS.filter((d) => !VISIBLE_DOCS[team].includes(d));
          for (const other of forbidden) {
            expect(allText(hits)).not.toContain(MARKERS[other]);
            expect(reranker.seen.join('\n')).not.toContain(MARKERS[other]);
          }
          // ...and an allowed document really is found (so the checks above are not vacuous).
          expect(docIdsOf(hits).includes(docId)).toBe(allowed);
          if (allowed) expect(hits[0]?.citation.docId).toBe(docId);
        });
      }
    }
  });

  describe('Finance cannot retrieve HR chunks through direct retrieval calls', () => {
    const finance = contextFor('finance');

    it('even when the query is the exact text of an HR chunk', async () => {
      const query = await exactQueryFor('hr-salary-bands', 'band-structure');
      const hits = await service.search(finance, query, { topK: 20 });
      expect(hits.length).toBeGreaterThan(0); // finance still gets its own allowed results
      expect(docIdsOf(hits).some((id) => id.startsWith('hr-'))).toBe(false);
      expect(allText(hits)).not.toContain('HRSALARYMARKER');
      expect(allText(hits)).not.toContain('HRLEAVEMARKER');
    });

    it('even when the query is a plain-language HR question', async () => {
      const hits = await service.search(finance, 'What salary does Band C earn?');
      expect(docIdsOf(hits).some((id) => id.startsWith('hr-'))).toBe(false);
    });

    it('even when asking for the HR document by id', async () => {
      const hits = await service.search(finance, 'salary', {
        filters: { docIds: ['hr-salary-bands'] },
      });
      expect(hits).toEqual([]);
    });

    it('even when asking for the hr tag explicitly', async () => {
      const hits = await service.search(finance, 'salary', {
        filters: { documentTeams: ['hr'] },
      });
      expect(hits).toEqual([]);
    });

    it('even when mixing allowed and forbidden tags or ids', async () => {
      const query = await exactQueryFor('hr-salary-bands', 'band-structure');
      const byTag = await service.search(finance, query, {
        filters: { documentTeams: ['hr', 'finance', 'all'] },
      });
      const byId = await service.search(finance, query, {
        filters: { docIds: ['hr-salary-bands', 'hr-leave', 'finance-expenses'] },
      });
      expect(docIdsOf(byTag).some((id) => id.startsWith('hr-'))).toBe(false);
      expect(docIdsOf(byId)).toEqual(['finance-expenses']);
    });

    it('even with the largest allowed topK and candidate window', async () => {
      const wide = createKnowledgeService({
        db: pool,
        embedder,
        reranker,
        config: { candidateLimit: 100, topK: 20 },
      });
      const query = await exactQueryFor('hr-salary-bands', 'band-structure');
      const hits = await wide.search(finance, query, { topK: 20 });
      expect(docIdsOf(hits).some((id) => id.startsWith('hr-'))).toBe(false);
    });

    it('a restricted document id looks exactly like one that does not exist', async () => {
      const restricted = await service.search(finance, 'salary', {
        filters: { docIds: ['hr-salary-bands'] },
      });
      const missing = await service.search(finance, 'salary', {
        filters: { docIds: ['no-such-document'] },
      });
      expect(restricted).toEqual(missing);
    });

    it('HR can retrieve those same chunks (positive control)', async () => {
      const query = await exactQueryFor('hr-salary-bands', 'band-structure');
      const hits = await service.search(contextFor('hr'), query);
      expect(hits[0]?.citation.docId).toBe('hr-salary-bands');
      expect(hits[0]?.text).toContain('HRSALARYMARKER');
    });
  });

  describe('team filters can only narrow results', () => {
    it('HR narrowed to the "all" tag no longer sees HR documents', async () => {
      const query = await exactQueryFor('hr-salary-bands', 'band-structure');
      const hits = await service.search(contextFor('hr'), query, {
        filters: { documentTeams: ['all'] },
      });
      expect(docIdsOf(hits)).toEqual(['all-handbook']);
    });

    it('docIds narrow within what the team may see', async () => {
      const hits = await service.search(contextFor('hr'), 'leave', {
        filters: { docIds: ['hr-leave'] },
      });
      expect(docIdsOf(hits)).toEqual(['hr-leave']);
    });
  });

  describe('document version filtering', () => {
    it('never returns a superseded version, even for its exact text', async () => {
      const hits = await service.search(
        contextFor('hr'),
        'OLDLEAVEMARKER 20 days of annual leave.',
      );
      const leave = hits.filter((h) => h.citation.docId === 'hr-leave');
      expect(leave).toHaveLength(1);
      expect(leave[0]?.citation.version).toBe('2.0');
      expect(allText(hits)).not.toContain('OLDLEAVEMARKER');
      expect(reranker.seen.join('\n')).not.toContain('OLDLEAVEMARKER');
    });

    it('a version filter on an old version is not possible: only current versions exist for search', async () => {
      const result = await pool.query<{ n: string }>(
        `SELECT count(*) AS n FROM document_chunks c JOIN documents d ON d.id = c.document_id
          WHERE d.doc_id = 'hr-leave' AND NOT d.is_current`,
      );
      expect(Number(result.rows[0]?.n)).toBe(0); // superseded versions are stored without chunks
    });
  });

  describe('embedding model consistency', () => {
    it('ignores chunks embedded with a different model', async () => {
      const other = createKnowledgeService({
        db: pool,
        embedder: new FakeEmbedder('fake/another-model'),
        reranker,
        config: { candidateLimit: 100, topK: 20 },
      });
      expect(await other.search(contextFor('hr'), 'annual leave')).toEqual([]);
    });

    it('verifyConfiguration accepts a matching vector size and rejects a mismatch', async () => {
      await expect(service.verifyConfiguration()).resolves.toBeUndefined();
      const wrong = createKnowledgeService({
        db: pool,
        embedder: Object.assign(new FakeEmbedder(), { dimensions: 768 }),
        reranker,
        config: { candidateLimit: 10, topK: 5 },
      });
      await expect(wrong.verifyConfiguration()).rejects.toThrow('vector(768)');
    });
  });

  describe('citation metadata from the database', () => {
    it('returns title, doc_id, section, subsection, version and text for a nested chunk', async () => {
      const query = await exactQueryFor('all-handbook', '5-3-working-abroad');
      const hits = await service.search(contextFor('general'), query);
      expect(hits[0]?.citation).toMatchObject({
        documentTitle: 'Employee Handbook',
        docId: 'all-handbook',
        section: '5. Remote Work',
        subsection: '5.3 Working Abroad',
        version: '4.0',
        sectionId: '5-3-working-abroad',
      });
      expect(hits[0]?.text).toContain('ALLHANDBOOKMARKER');
      expect(hits[0]?.scores.vector).toBeCloseTo(1, 5);
    });

    it('returns the section without a subsection for a flat document', async () => {
      const hits = await service.search(contextFor('finance'), 'meal limit', {
        filters: { docIds: ['finance-expenses'] },
      });
      expect(hits[0]?.citation).toMatchObject({
        documentTitle: 'Expense Policy',
        docId: 'finance-expenses',
        section: 'Expense Limits',
        subsection: null,
        version: '1.0',
      });
    });
  });
});
