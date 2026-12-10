import { describe, expect, it, vi } from 'vitest';
import { AuthorizationError } from '../../src/auth/index.js';
import type { Database } from '../../src/database/pool.js';
import {
  createKnowledgeService,
  formatCitation,
  InvalidQueryError,
  RetrievalUnavailableError,
  type KnowledgeServiceConfig,
  type Reranker,
  type SearchOptions,
} from '../../src/retrieval/index.js';
import { contextFor } from '../helpers/fixtures.js';
import { FakeEmbedder } from '../helpers/fake-embedder.js';

interface Row {
  team: string;
  doc_id: string;
  title: string;
  version: string;
  doc_date: string;
  section_id: string;
  heading: string;
  parent_heading: string | null;
  position: number;
  content: string;
  similarity: number;
}

const row = (overrides: Partial<Row> = {}): Row => ({
  team: 'all',
  doc_id: 'doc-a',
  title: 'Doc A',
  version: '1.0',
  doc_date: '2026-01-01',
  section_id: 'sec',
  heading: 'Section',
  parent_heading: null,
  position: 0,
  content: 'text',
  similarity: 0.5,
  ...overrides,
});

function fakeDb(rows: Row[] | Error = []) {
  const query = vi.fn((_sql: string, _params?: unknown[]) =>
    rows instanceof Error ? Promise.reject(rows) : Promise.resolve({ rows }),
  );
  return { db: { query } as unknown as Pick<Database, 'query'>, query };
}

function scoringReranker(scores: number[] | Error): Reranker & { seen: string[][] } {
  const seen: string[][] = [];
  return {
    model: 'fake-reranker',
    seen,
    score: (_query, passages) => {
      seen.push(passages);
      return scores instanceof Error ? Promise.reject(scores) : Promise.resolve(scores);
    },
  };
}

const config: KnowledgeServiceConfig = { candidateLimit: 20, topK: 5 };

function service(rows: Row[] | Error, reranker: Reranker, cfg: KnowledgeServiceConfig = config) {
  const { db, query } = fakeDb(rows);
  const embedder = new FakeEmbedder();
  return {
    query,
    embedder,
    service: createKnowledgeService({ db, embedder, reranker, config: cfg }),
  };
}

describe('search: input validation', () => {
  const { service: svc, query } = service([], scoringReranker([]));
  const finance = contextFor('finance');

  it.each([
    ['a number', 42],
    ['undefined', undefined],
    ['an object', { text: 'x' }],
    ['an empty string', ''],
    ['whitespace', '   '],
    ['an over-long string', 'x'.repeat(1001)],
  ])('rejects %s as the query', async (_name, value) => {
    await expect(svc.search(finance, value)).rejects.toThrow(InvalidQueryError);
  });

  it.each([0, 21, 1.5, Number.NaN])('rejects topK=%s', async (topK) => {
    await expect(svc.search(finance, 'q', { topK })).rejects.toThrow(InvalidQueryError);
  });

  it('rejects a malformed docIds filter', async () => {
    await expect(svc.search(finance, 'q', { filters: { docIds: [''] } })).rejects.toThrow(
      InvalidQueryError,
    );
    await expect(
      svc.search(finance, 'q', { filters: { docIds: Array.from({ length: 21 }, () => 'a') } }),
    ).rejects.toThrow(InvalidQueryError);
  });

  it('rejects an unknown document-team filter', async () => {
    await expect(
      svc.search(finance, 'q', { filters: { documentTeams: ['everyone' as never] } }),
    ).rejects.toThrow(InvalidQueryError);
  });

  it('never reaches the database for invalid input', () => {
    expect(query).not.toHaveBeenCalled();
  });
});

describe('search: team filter handed to the database', () => {
  const teamsFor = async (
    team: 'hr' | 'finance' | 'general',
    options?: SearchOptions,
  ): Promise<unknown> => {
    const { service: svc, query } = service([], scoringReranker([]));
    await svc.search(contextFor(team), 'q', options);
    return query.mock.calls[0]?.[1]?.[1];
  };

  it.each([
    ['hr', ['hr', 'all']],
    ['finance', ['finance', 'all']],
    ['general', ['all']],
  ] as const)('%s searches %j', async (team, expected) => {
    expect(await teamsFor(team)).toEqual(expected);
  });

  it('narrows to the requested tags that the caller may read', async () => {
    expect(await teamsFor('hr', { filters: { documentTeams: ['hr'] } })).toEqual(['hr']);
    expect(await teamsFor('finance', { filters: { documentTeams: ['all', 'hr'] } })).toEqual([
      'all',
    ]);
  });

  it('cannot be widened by a filter', async () => {
    expect(
      await teamsFor('general', { filters: { documentTeams: ['hr', 'finance', 'all'] } }),
    ).toEqual(['all']);
  });

  it('skips the database and the models when the filter leaves nothing readable', async () => {
    const reranker = scoringReranker([]);
    const { service: svc, query, embedder } = service([], reranker);
    const hits = await svc.search(contextFor('finance'), 'q', {
      filters: { documentTeams: ['hr'] },
    });
    expect(hits).toEqual([]);
    expect(query).not.toHaveBeenCalled();
    expect(reranker.seen).toEqual([]);
    expect(embedder.embedded).toBe(0);
  });

  it('filters on current versions and the active embedding model in the SQL itself', async () => {
    const { service: svc, query } = service([], scoringReranker([]));
    await svc.search(contextFor('hr'), 'q');
    const sql = String(query.mock.calls[0]?.[0]);
    expect(sql).toMatch(/WHERE d\.is_current\s+AND d\.team = ANY\(\$2::text\[\]\)/);
    expect(sql).toMatch(/d\.embedding_model = \$3/);
    expect(sql.indexOf('d.team = ANY')).toBeLessThan(sql.indexOf('ORDER BY'));
    expect(sql.indexOf('d.team = ANY')).toBeLessThan(sql.indexOf('LIMIT'));
  });
});

describe('search: defence in depth', () => {
  it('throws if the database ever returns a row the caller may not read, before reranking', async () => {
    const reranker = scoringReranker([1, 1]);
    const { service: svc } = service(
      [row({ team: 'all' }), row({ team: 'hr', doc_id: 'hr-doc', content: 'HR-SECRET' })],
      reranker,
    );
    const error = await svc.search(contextFor('finance'), 'q').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AuthorizationError);
    expect((error as Error).message).not.toContain('HR-SECRET');
    expect(reranker.seen).toEqual([]); // the reranker never saw the unauthorised text
  });

  it('fails closed on a row with an unknown team tag', async () => {
    const { service: svc } = service([row({ team: 'executive' })], scoringReranker([1]));
    await expect(svc.search(contextFor('hr'), 'q')).rejects.toThrow(AuthorizationError);
  });
});

describe('search: ranking and results', () => {
  const rows = [
    row({ doc_id: 'a', section_id: 'a1', position: 0, similarity: 0.9, content: 'A' }),
    row({ doc_id: 'b', section_id: 'b1', position: 1, similarity: 0.8, content: 'B' }),
    row({ doc_id: 'c', section_id: 'c1', position: 2, similarity: 0.7, content: 'C' }),
  ];

  it('orders by rerank score, not by vector similarity', async () => {
    const { service: svc } = service(rows, scoringReranker([-3, 8, 2]));
    const hits = await svc.search(contextFor('hr'), 'q');
    expect(hits.map((h) => h.text)).toEqual(['B', 'C', 'A']);
    expect(hits[0]?.scores).toEqual({ vector: 0.8, rerank: 8 });
  });

  it('returns at most topK results', async () => {
    const { service: svc } = service(rows, scoringReranker([3, 2, 1]));
    expect(await svc.search(contextFor('hr'), 'q', { topK: 2 })).toHaveLength(2);
  });

  it('drops results below the minimum rerank score', async () => {
    const { service: svc } = service(rows, scoringReranker([5, -4, -9]), {
      ...config,
      minRerankScore: -5,
    });
    const hits = await svc.search(contextFor('hr'), 'q');
    expect(hits.map((h) => h.text)).toEqual(['A', 'B']);
    // A per-call value overrides the configured one.
    const strict = await svc.search(contextFor('hr'), 'q', { minRerankScore: 0 });
    expect(strict.map((h) => h.text)).toEqual(['A']);
  });

  it('returns an empty list, without reranking, when nothing matches', async () => {
    const reranker = scoringReranker([]);
    const { service: svc } = service([], reranker);
    expect(await svc.search(contextFor('hr'), 'q')).toEqual([]);
    expect(reranker.seen).toEqual([]);
  });

  it('breaks rerank ties by similarity, then document and position', async () => {
    const tied = [
      row({ doc_id: 'b', position: 1, similarity: 0.5, content: 'low' }),
      row({ doc_id: 'a', position: 0, similarity: 0.9, content: 'high' }),
    ];
    const { service: svc } = service(tied, scoringReranker([1, 1]));
    const hits = await svc.search(contextFor('hr'), 'q');
    expect(hits.map((h) => h.text)).toEqual(['high', 'low']);
  });

  it('fetches at least topK candidates even if candidateLimit is smaller', async () => {
    const { service: svc, query } = service([], scoringReranker([]), {
      candidateLimit: 3,
      topK: 5,
    });
    await svc.search(contextFor('hr'), 'q', { topK: 10 });
    expect(query.mock.calls[0]?.[1]?.[4]).toBe(10);
  });
});

describe('search: citation metadata', () => {
  it('splits chapter and subsection for numbered handbook chunks', async () => {
    const handbookRow = row({
      doc_id: 'all-employee-handbook',
      title: 'Employee Handbook 2026',
      version: '4.0',
      section_id: '5-3-working-from-another-location',
      heading: '5.3 Working from Another Location',
      parent_heading: '5. Remote and Hybrid Working',
      position: 40,
      content: 'Up to 20 working days.',
    });
    const { service: svc } = service([handbookRow], scoringReranker([1]));
    const [hit] = await svc.search(contextFor('general'), 'q');
    expect(hit?.citation).toEqual({
      documentTitle: 'Employee Handbook 2026',
      docId: 'all-employee-handbook',
      section: '5. Remote and Hybrid Working',
      subsection: '5.3 Working from Another Location',
      version: '4.0',
      date: '2026-01-01',
      sectionId: '5-3-working-from-another-location',
      chunkIndex: 40,
    });
    expect(hit?.text).toBe('Up to 20 working days.');
    expect(formatCitation(hit!.citation)).toBe(
      'Employee Handbook 2026 (v4.0) — 5. Remote and Hybrid Working › 5.3 Working from Another Location',
    );
  });

  it('uses the heading as the section and no subsection for flat documents', async () => {
    const { service: svc } = service(
      [row({ title: 'Leave Policy', version: '2.0', heading: 'Annual Leave' })],
      scoringReranker([1]),
    );
    const [hit] = await svc.search(contextFor('hr'), 'q');
    expect(hit?.citation.section).toBe('Annual Leave');
    expect(hit?.citation.subsection).toBeNull();
    expect(formatCitation(hit!.citation)).toBe('Leave Policy (v2.0) — Annual Leave');
  });

  it('exposes no team or confidentiality information', async () => {
    const { service: svc } = service([row({ team: 'hr' })], scoringReranker([1]));
    const [hit] = await svc.search(contextFor('hr'), 'q');
    expect(JSON.stringify(hit)).not.toMatch(/"team"|confidential/i);
  });
});

describe('search: failures', () => {
  it('reports a reranker failure as unavailable, without leaking the query', async () => {
    const { service: svc } = service([row()], scoringReranker(new Error('model exploded')));
    const error = await svc.search(contextFor('hr'), 'SECRET-QUERY-TEXT').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RetrievalUnavailableError);
    expect((error as Error).message).not.toContain('SECRET-QUERY-TEXT');
  });

  it('does not silently fall back to unreranked results', async () => {
    const { service: svc } = service([row()], scoringReranker(new Error('down')));
    await expect(svc.search(contextFor('hr'), 'q')).rejects.toThrow(RetrievalUnavailableError);
  });

  it('retries a dropped database connection once', async () => {
    const query = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('Connection terminated'), { code: '57P01' }))
      .mockResolvedValue({ rows: [row()] });
    const svc = createKnowledgeService({
      db: { query },
      embedder: new FakeEmbedder(),
      reranker: scoringReranker([1]),
      config,
    });
    expect(await svc.search(contextFor('hr'), 'q')).toHaveLength(1);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('does not retry a non-transient database error', async () => {
    const query = vi.fn().mockRejectedValue(Object.assign(new Error('syntax'), { code: '42601' }));
    const svc = createKnowledgeService({
      db: { query },
      embedder: new FakeEmbedder(),
      reranker: scoringReranker([1]),
      config,
    });
    await expect(svc.search(contextFor('hr'), 'q')).rejects.toThrow(RetrievalUnavailableError);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('reports an embedding failure as unavailable', async () => {
    const { db } = fakeDb([]);
    const embedder = new FakeEmbedder();
    embedder.embedQuery = () => Promise.reject(new Error('model gone'));
    const svc = createKnowledgeService({ db, embedder, reranker: scoringReranker([]), config });
    await expect(svc.search(contextFor('hr'), 'q')).rejects.toThrow(RetrievalUnavailableError);
  });
});
