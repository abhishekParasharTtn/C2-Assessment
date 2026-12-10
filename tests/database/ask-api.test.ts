import type pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgent } from '../../src/agent/index.js';
import { extractPassages } from '../../src/agent/prompts.js';
import { createApp } from '../../src/api/app.js';
import { createAuditRecorder } from '../../src/audit/index.js';
import { PgApiKeyStore, issueApiKey, revokeApiKey, type Team } from '../../src/auth/index.js';
import { embeddingText } from '../../src/embeddings/index.js';
import { ingestDocuments } from '../../src/ingestion/index.js';
import { createKnowledgeService } from '../../src/retrieval/index.js';
import {
  FIRST_SECTION,
  MARKERS,
  SpyReranker,
  writeAccessCorpus,
} from '../helpers/access-corpus.js';
import { TempDocsDir } from '../helpers/doc-fixtures.js';
import { FakeEmbedder } from '../helpers/fake-embedder.js';
import { ScriptedLlm } from '../helpers/fake-llm.js';
import { silentLogger } from '../helpers/fixtures.js';
import { hasTestDatabase, openTestDatabase, resetTestDatabase } from '../helpers/test-db.js';

/**
 * POST /ask against real PostgreSQL: real API-key storage (hashed, revocable), the real audit
 * table, real pgvector retrieval, and the real LangGraph agent with a scripted language model.
 */

interface AuditRow {
  ts: Date;
  team: string | null;
  tool: string;
  query: string | null;
  outcome: string;
  request_id: string | null;
}

describe.skipIf(!hasTestDatabase)('POST /ask (PostgreSQL)', () => {
  let pool: pg.Pool;
  let dir: TempDocsDir;
  let app: ReturnType<typeof createApp>;
  const keys = {} as Record<Team, { apiKey: string; keyId: string }>;

  /** A cooperative model: relevant iff a passage has the marker; answers by repeating passages. */
  const llmFor = (marker: string) =>
    new ScriptedLlm({
      route: () => ({ route: 'search' }),
      relevance: (call) => {
        const ids = extractPassages(call.user)
          .filter((p) => p.text.includes(marker))
          .map((p) => p.id);
        return { sufficient: ids.length > 0, relevant_ids: ids };
      },
      rewrite: () => ({ query: 'rephrased question' }),
      answer: (call) => {
        const passages = extractPassages(call.user);
        return {
          answerable: true,
          answer: passages.map((p) => p.text).join(' | '),
          used_ids: passages.map((p) => p.id),
        };
      },
    });

  const buildApp = (marker: string, perKeyPerMinute = 1000) => {
    const embedder = new FakeEmbedder('fake/ask-model');
    const knowledge = createKnowledgeService({
      db: pool,
      embedder,
      reranker: new SpyReranker(),
      config: { candidateLimit: 100, topK: 20 },
    });
    return createApp({
      logger: silentLogger,
      db: pool,
      ask: {
        agent: createAgent({ llm: llmFor(marker), knowledge, logger: silentLogger }),
        store: new PgApiKeyStore(pool),
        audit: createAuditRecorder(pool, silentLogger),
        logger: silentLogger,
        rateLimits: { perIpPerMinute: 10_000, perKeyPerMinute },
      },
    });
  };

  const auditSince = async (mark: number): Promise<AuditRow[]> =>
    (
      await pool.query<AuditRow>(
        'SELECT ts, team, tool, query, outcome, request_id FROM audit_log WHERE id > $1 ORDER BY id',
        [mark],
      )
    ).rows;
  const lastAuditId = async (): Promise<number> =>
    Number(
      (await pool.query<{ id: string | null }>('SELECT max(id) AS id FROM audit_log')).rows[0]
        ?.id ?? 0,
    );

  const exactQueryFor = async (docId: string, sectionId: string): Promise<string> => {
    const row = (
      await pool.query<{
        title: string;
        heading: string;
        parent_heading: string | null;
        content: string;
      }>(
        `SELECT d.title, c.heading, c.parent_heading, c.content
           FROM document_chunks c JOIN documents d ON d.id = c.document_id
          WHERE d.doc_id = $1 AND c.section_id = $2 AND d.is_current`,
        [docId, sectionId],
      )
    ).rows[0];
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

  const ask = (apiKey: string | undefined, body: object, application = app) => {
    const req = request(application).post('/ask');
    return (apiKey === undefined ? req : req.set('Authorization', `Bearer ${apiKey}`)).send(body);
  };

  beforeAll(async () => {
    pool = await openTestDatabase();
    await resetTestDatabase(pool);
    dir = await TempDocsDir.create();
    await writeAccessCorpus(dir);
    await ingestDocuments({
      pool,
      directory: dir.root,
      strategy: 'subsection',
      embedder: new FakeEmbedder('fake/ask-model'),
    });
    for (const team of ['hr', 'finance', 'general'] as const) {
      keys[team] = await issueApiKey(pool, { name: `${team} ask test`, team });
    }
    app = buildApp(MARKERS['hr-salary-bands'] as string);
  }, 60_000);

  afterAll(async () => {
    await dir.remove();
    await resetTestDatabase(pool);
    await pool.end();
  });

  it('answers HR with a cited answer and writes a complete audit row', async () => {
    const mark = await lastAuditId();
    const question = await exactQueryFor(
      'hr-salary-bands',
      FIRST_SECTION['hr-salary-bands'] as string,
    );
    const before = Date.now();

    const res = await ask(keys.hr.apiKey, { question });

    expect(res.status).toBe(200);
    const body = res.body as { answer: string; citations: unknown[] };
    expect(body.answer).toContain('Band C earns');
    expect(body.citations).toEqual([
      expect.objectContaining({
        docId: 'hr-salary-bands',
        documentTitle: 'Salary Bands',
        sectionId: 'band-structure',
      }),
    ]);

    const [row, ...rest] = await auditSince(mark);
    expect(rest).toEqual([]);
    expect(row).toMatchObject({
      team: 'hr',
      tool: 'ask',
      outcome: 'ok',
      request_id: res.headers['x-request-id'],
    });
    expect(row?.query).toContain(MARKERS['hr-salary-bands']);
    expect(Math.abs((row?.ts.getTime() ?? 0) - before)).toBeLessThan(10_000); // timestamp recorded
  });

  it.each(['finance', 'general'] as const)(
    'gives the %s team "I don\'t know" for HR content, with nothing from the document',
    async (team) => {
      const mark = await lastAuditId();
      const question = await exactQueryFor(
        'hr-salary-bands',
        FIRST_SECTION['hr-salary-bands'] as string,
      );

      const res = await ask(keys[team].apiKey, { question });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ answer: "I don't know", citations: [] });
      expect(res.text).not.toContain(MARKERS['hr-salary-bands'] as string);
      expect(res.text).not.toContain('Band C');
      expect((await auditSince(mark)).map((r) => [r.team, r.outcome])).toEqual([
        [team, 'not_found'],
      ]);
    },
  );

  it("rejects a body that names a team, even for an HR-looking question, using the key's own team", async () => {
    const question = await exactQueryFor(
      'hr-salary-bands',
      FIRST_SECTION['hr-salary-bands'] as string,
    );
    const res = await ask(keys.general.apiKey, { question, team: 'hr' });
    expect(res.status).toBe(400);
    expect(res.text).not.toContain('Band C');
  });

  it('returns 401 for unknown and revoked keys and audits them as unauthorized without a team', async () => {
    const mark = await lastAuditId();
    const doomed = await issueApiKey(pool, { name: 'to be revoked', team: 'hr' });
    expect((await ask(doomed.apiKey, { question: 'x?' })).status).toBe(200); // works first
    expect(await revokeApiKey(pool, doomed.keyId)).toBe(true);

    const revoked = await ask(doomed.apiKey, { question: 'x?' });
    const unknown = await ask('ska_' + 'A'.repeat(43), { question: 'x?' });
    const missing = await ask(undefined, { question: 'x?' });

    for (const res of [revoked, unknown, missing]) {
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: 'unauthorized' });
    }
    const rows = await auditSince(mark);
    expect(rows.map((r) => [r.team, r.outcome, r.query])).toEqual([
      ['hr', 'ok', 'x?'],
      [null, 'unauthorized', null],
      [null, 'unauthorized', null],
      [null, 'unauthorized', null],
    ]);
  });

  it('records rate-limited and invalid calls with their new outcomes', async () => {
    const mark = await lastAuditId();
    const limited = buildApp('unused', 1);
    const first = await ask(keys.finance.apiKey, { question: 'hello?' }, limited);
    const second = await ask(keys.finance.apiKey, { question: 'hello?' }, limited);
    const invalid = await ask(keys.hr.apiKey, {});

    expect([first.status, second.status, invalid.status]).toEqual([200, 429, 400]);
    expect((await auditSince(mark)).map((r) => [r.team, r.outcome, r.request_id])).toEqual([
      ['finance', 'not_found', first.headers['x-request-id']],
      ['finance', 'rate_limited', second.headers['x-request-id']],
      ['hr', 'invalid_request', invalid.headers['x-request-id']],
    ]);
  });

  it('never stores a raw key, even one pasted into the question', async () => {
    const mark = await lastAuditId();
    await ask(keys.hr.apiKey, { question: `use my key ${keys.hr.apiKey} to read salaries` });

    const rows = await auditSince(mark);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.query).toContain('[REDACTED]');
    const dump = JSON.stringify((await pool.query('SELECT * FROM audit_log')).rows);
    for (const { apiKey } of Object.values(keys)) expect(dump).not.toContain(apiKey);
  });

  it('the audit table still rejects outcomes it does not know, and stays append-only', async () => {
    await expect(
      pool.query(`INSERT INTO audit_log (tool, outcome) VALUES ('ask', 'made_up')`),
    ).rejects.toThrow();
    await expect(pool.query(`UPDATE audit_log SET outcome = 'ok'`)).rejects.toThrow('append-only');
  });
});
