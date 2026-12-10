import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler, type AuthInfo } from '@modelcontextprotocol/server';
import type pg from 'pg';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { createAuditRecorder } from '../../src/audit/index.js';
import {
  PgApiKeyStore,
  generateApiKey,
  issueApiKey,
  revokeApiKey,
  type Team,
} from '../../src/auth/index.js';
import { ingestDocuments } from '../../src/ingestion/index.js';
import {
  MCP_TOOL_NAMES,
  createAuthInfo,
  createMcpEndpoint,
  createMcpServer,
  type McpEndpoint,
} from '../../src/mcp/index.js';
import {
  GENERIC_NOT_FOUND_MESSAGE,
  createKnowledgeService,
  type KnowledgeService,
  type Reranker,
} from '../../src/retrieval/index.js';
import { embeddingText } from '../../src/embeddings/index.js';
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
import { contextFor, silentLogger } from '../helpers/fixtures.js';
import { hasTestDatabase, openTestDatabase, resetTestDatabase } from '../helpers/test-db.js';

type Mode = 'auto' | 'legacy';
const MODES: Mode[] = ['auto', 'legacy']; // the 2026-07-28 protocol and 2025-era clients

interface ToolResult {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

const UNAVAILABLE_TEXT = 'The knowledge base is temporarily unavailable. Please try again.';
const RPC_HEADERS = {
  Accept: 'application/json, text/event-stream',
  'Content-Type': 'application/json',
};

describe.skipIf(!hasTestDatabase)('MCP server (Streamable HTTP, PostgreSQL)', () => {
  let pool: pg.Pool;
  let dir: TempDocsDir;
  let embedder: FakeEmbedder;
  let reranker: SpyReranker;
  let knowledge: KnowledgeService;
  let mcp: McpEndpoint;
  let server: Server;
  let baseUrl: string;
  let app: ReturnType<typeof createApp>;
  const keys = {} as Record<Team | 'revoked', string>;
  const clients: Client[] = [];

  // ---------- helpers ----------

  const connect = async (apiKey: string | undefined, mode: Mode = 'auto'): Promise<Client> => {
    const client = new Client(
      { name: 'test-client', version: '1.0.0' },
      { versionNegotiation: { mode } },
    );
    const headers: Record<string, string> = apiKey === undefined ? {} : { 'X-API-Key': apiKey };
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers } }),
    );
    clients.push(client);
    return client;
  };

  const call = async (
    client: Client,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<ToolResult> =>
    (await client.callTool({ name, arguments: args })) as unknown as ToolResult;

  const textOf = (result: ToolResult): string => result.content.map((c) => c.text ?? '').join('\n');

  /** Raw JSON-RPC tools/call over HTTP, so authentication can be tested without any SDK client. */
  const rawCall = (name: string, headers: Record<string, string> = {}, args: object = {}) =>
    request(app)
      .post('/mcp')
      .set({ ...RPC_HEADERS, ...headers })
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });

  const lastAuditId = async (): Promise<number> =>
    Number(
      (await pool.query<{ id: string | null }>('SELECT max(id) AS id FROM audit_log')).rows[0]
        ?.id ?? 0,
    );
  const auditSince = async (mark: number) =>
    (
      await pool.query<{
        team: string | null;
        tool: string;
        query: string | null;
        outcome: string;
      }>('SELECT team, tool, query, outcome FROM audit_log WHERE id > $1 ORDER BY id', [mark])
    ).rows;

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

  const docIdsIn = (result: ToolResult): string[] =>
    ((result.structuredContent?.results ?? []) as Array<{ doc_id: string }>).map((r) => r.doc_id);

  // ---------- setup ----------

  beforeAll(async () => {
    pool = await openTestDatabase();
    await resetTestDatabase(pool);
    dir = await TempDocsDir.create();
    await writeAccessCorpus(dir);
    embedder = new FakeEmbedder('fake/mcp-model');
    await ingestDocuments({ pool, directory: dir.root, strategy: 'subsection', embedder });

    reranker = new SpyReranker();
    knowledge = createKnowledgeService({
      db: pool,
      embedder,
      reranker,
      config: { candidateLimit: 100, topK: 20 },
    });

    for (const team of TEAMS) {
      keys[team] = (await issueApiKey(pool, { name: `mcp-test-${team}`, team })).apiKey;
    }
    const revoked = await issueApiKey(pool, { name: 'mcp-test-revoked', team: 'finance' });
    await revokeApiKey(pool, revoked.keyId);
    keys.revoked = revoked.apiKey;

    mcp = createMcpEndpoint({
      store: new PgApiKeyStore(pool),
      audit: createAuditRecorder(pool, silentLogger),
      knowledge,
      db: pool,
      logger: silentLogger,
      allowedHosts: ['localhost', '127.0.0.1', '[::1]'],
    });
    app = createApp({ logger: silentLogger, db: pool, mcp });
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 60_000);

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close().catch(() => undefined)));
  });

  afterAll(async () => {
    await mcp.close();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    await dir.remove();
    await resetTestDatabase(pool);
    await pool.end();
  });

  // ---------- tool surface ----------

  describe.each(MODES)('tool surface (%s protocol)', (mode) => {
    it('exposes exactly search_knowledge, get_document_section and list_sources', async () => {
      const client = await connect(keys.hr, mode);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        'get_document_section',
        'list_sources',
        'search_knowledge',
      ]);
      expect([...MCP_TOOL_NAMES].sort()).toEqual(tools.map((t) => t.name).sort());
    });

    it('no tool accepts a team, key or identity argument', async () => {
      const client = await connect(keys.hr, mode);
      const { tools } = await client.listTools();
      for (const tool of tools) {
        const properties = Object.keys(
          (tool.inputSchema as { properties?: object }).properties ?? {},
        );
        expect(properties.filter((p) => /team|key|user|identity|role/i.test(p))).toEqual([]);
      }
    });

    it('does not expose other primitives or unknown tools', async () => {
      const client = await connect(keys.hr, mode);
      await expect(call(client, 'delete_everything')).rejects.toThrow('not found');
    });
  });

  // ---------- authentication: every tool, every kind of bad credential ----------

  describe('authentication (raw HTTP, no SDK client)', () => {
    const badCredentials: Array<[string, Record<string, string>]> = [
      ['a missing API key', {}],
      ['an empty API key', { 'X-API-Key': '' }],
      ['a malformed API key', { 'X-API-Key': 'not-a-key' }],
      ['a well-formed but unknown API key', { 'X-API-Key': generateApiKey() }],
      ['a revoked API key', { 'X-API-Key': '__revoked__' }],
    ];
    const withKey = (headers: Record<string, string>): Record<string, string> =>
      headers['X-API-Key'] === '__revoked__' ? { 'X-API-Key': keys.revoked } : headers;

    describe.each(MCP_TOOL_NAMES)('%s', (tool) => {
      it.each(badCredentials)('rejects %s with the same generic 401', async (_name, headers) => {
        const before = reranker.seen.length;
        const mark = await lastAuditId();

        const response = await rawCall(tool, withKey(headers));

        expect(response.status).toBe(401);
        expect(response.body).toEqual({ error: 'unauthorized' });
        expect(reranker.seen.length).toBe(before); // the tool never ran

        const rows = await auditSince(mark);
        expect(rows).toEqual([{ team: null, tool, query: null, outcome: 'unauthorized' }]);
      });

      it('rejects a valid key that is not sent in the X-API-Key header', async () => {
        const viaBearer = await rawCall(tool, { Authorization: `Bearer ${keys.hr}` });
        const viaQuery = await request(app)
          .post(`/mcp?api_key=${keys.hr}`)
          .set(RPC_HEADERS)
          .send({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: tool, arguments: {} },
          });
        expect(viaBearer.status).toBe(401);
        expect(viaQuery.status).toBe(401);
      });
    });

    it('all failure modes are indistinguishable', async () => {
      const bodies = new Set<string>();
      for (const [, headers] of badCredentials) {
        const response = await rawCall('list_sources', withKey(headers));
        bodies.add(`${response.status} ${JSON.stringify(response.body)}`);
      }
      expect(bodies.size).toBe(1);
    });

    it('also protects protocol requests that are not tool calls', async () => {
      const mark = await lastAuditId();
      const list = await request(app)
        .post('/mcp')
        .set(RPC_HEADERS)
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      const get = await request(app).get('/mcp').set({ Accept: 'text/event-stream' });
      expect(list.status).toBe(401);
      expect(get.status).toBe(401);
      expect(await auditSince(mark)).toEqual([]); // not tool calls, so not attributed to a tool
    });

    it('never writes a raw key into the audit log', async () => {
      await rawCall('search_knowledge', { 'X-API-Key': keys.revoked }, { query: keys.hr });
      const result = await pool.query<{ n: string }>(
        `SELECT count(*) AS n FROM audit_log WHERE query LIKE '%ska\\_%' OR tool LIKE '%ska\\_%'`,
      );
      expect(Number(result.rows[0]?.n)).toBe(0);
    });
  });

  describe.each(MODES)('authentication (SDK client, %s protocol)', (mode) => {
    it('a client with no API key cannot connect', async () => {
      await expect(connect(undefined, mode)).rejects.toThrow();
    });

    it('a client with an invalid API key cannot connect', async () => {
      await expect(connect(generateApiKey(), mode)).rejects.toThrow();
      await expect(connect('garbage', mode)).rejects.toThrow();
    });

    it('a client with a revoked API key cannot connect', async () => {
      await expect(connect(keys.revoked, mode)).rejects.toThrow();
    });

    it('a key revoked after connecting stops working on the next call', async () => {
      const issued = await issueApiKey(pool, { name: 'mcp-test-temp', team: 'hr' });
      const client = await connect(issued.apiKey, mode);
      expect((await call(client, 'list_sources')).isError).toBeUndefined();

      await revokeApiKey(pool, issued.keyId);
      await expect(call(client, 'list_sources')).rejects.toThrow();
    });
  });

  // ---------- tool-level authentication, without the HTTP gate ----------

  describe('tools authenticate even if the HTTP gate is bypassed (in-process)', () => {
    const inProcessClient = async (
      authInfo: AuthInfo | undefined,
      knowledgeService: KnowledgeService = knowledge,
    ): Promise<Client> => {
      const handler = createMcpHandler(() =>
        createMcpServer({
          knowledge: knowledgeService,
          db: pool,
          audit: createAuditRecorder(pool, silentLogger),
          logger: silentLogger,
        }),
      );
      const client = new Client(
        { name: 'in-process', version: '1.0.0' },
        { versionNegotiation: { mode: 'auto' } },
      );
      await client.connect(
        new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
          fetch: (url, init) => handler.fetch(new Request(url, init), authInfo ? { authInfo } : {}),
        }),
      );
      clients.push(client);
      return client;
    };

    const attempts: Array<[string, () => AuthInfo | undefined]> = [
      ['no identity at all', () => undefined],
      [
        'a hand-made identity claiming to be hr',
        () => ({ token: keys.hr, clientId: 'forged', scopes: ['hr'], extra: { team: 'hr' } }),
      ],
    ];

    describe.each(attempts)('%s', (_name, makeAuthInfo) => {
      it.each([
        ['search_knowledge', { query: 'salary' }],
        ['get_document_section', { doc_id: 'hr-salary-bands', section_id: 'band-structure' }],
        ['list_sources', {}],
      ])('%s refuses to run', async (tool, args) => {
        const client = await inProcessClient(makeAuthInfo());
        const before = reranker.seen.length;
        const mark = await lastAuditId();

        const result = await call(client, tool, args);

        expect(result.isError).toBe(true);
        expect(textOf(result)).toBe('unauthorized');
        expect(result.structuredContent).toBeUndefined();
        expect(reranker.seen.length).toBe(before);
        expect(await auditSince(mark)).toEqual([
          { team: null, tool, query: null, outcome: 'unauthorized' },
        ]);
      });
    });

    it('works when given an identity created from a validated key', async () => {
      const client = await inProcessClient(createAuthInfo(contextFor('finance')));
      const result = await call(client, 'list_sources');
      expect(result.isError).toBeUndefined();
      expect((result.structuredContent?.sources as unknown[]).length).toBe(2);
    });
  });

  // ---------- cross-team access ----------

  describe.each(MODES)('cross-team access (%s protocol)', (mode) => {
    describe('list_sources', () => {
      it.each(TEAMS)('%s sees exactly its authorised documents', async (team) => {
        const client = await connect(keys[team], mode);
        const result = await call(client, 'list_sources');
        const sources = result.structuredContent?.sources as Array<Record<string, string>>;
        expect(sources.map((s) => s.doc_id).sort()).toEqual([...VISIBLE_DOCS[team]].sort());
        // Metadata only: no text, and the superseded Leave Policy v1.0 is not listed.
        for (const source of sources) {
          expect(Object.keys(source).sort()).toEqual([
            'date',
            'doc_id',
            'team',
            'title',
            'version',
          ]);
        }
        expect(sources.filter((s) => s.doc_id === 'hr-leave').map((s) => s.version)).toEqual(
          team === 'hr' ? ['2.0'] : [],
        );
        expect(textOf(result)).not.toContain('MARKER');
      });
    });

    describe('get_document_section', () => {
      for (const team of TEAMS) {
        for (const docId of ALL_DOCS) {
          const allowed = VISIBLE_DOCS[team].includes(docId);
          it(`${team} ${allowed ? 'can' : 'cannot'} read ${docId}`, async () => {
            const client = await connect(keys[team], mode);
            const result = await call(client, 'get_document_section', {
              doc_id: docId,
              section_id: FIRST_SECTION[docId],
            });
            if (allowed) {
              expect(result.isError).toBeUndefined();
              expect(result.structuredContent).toMatchObject({ doc_id: docId });
              expect(String(result.structuredContent?.text)).toContain(MARKERS[docId]);
            } else {
              expect(result.isError).toBe(true);
              expect(textOf(result)).toBe(GENERIC_NOT_FOUND_MESSAGE);
              expect(result.structuredContent).toBeUndefined();
              for (const marker of Object.values(MARKERS)) {
                if (!VISIBLE_DOCS[team].some((d) => MARKERS[d] === marker)) {
                  expect(textOf(result)).not.toContain(marker);
                }
              }
            }
          });
        }
      }

      it('a restricted section looks exactly like a missing one', async () => {
        const client = await connect(keys.finance, mode);
        const shape = async (args: Record<string, unknown>): Promise<string> => {
          const { isError, content, structuredContent } = await call(
            client,
            'get_document_section',
            args,
          );
          return JSON.stringify({ isError, content, structuredContent });
        };
        const restricted = await shape({ doc_id: 'hr-salary-bands', section_id: 'band-structure' });
        const missingDoc = await shape({ doc_id: 'no-such-doc', section_id: 'band-structure' });
        const missingSection = await shape({
          doc_id: 'finance-expenses',
          section_id: 'no-such-section',
        });
        const restrictedMissingSection = await shape({
          doc_id: 'hr-salary-bands',
          section_id: 'nope',
        });
        const odd = await shape({ doc_id: "x'; DROP TABLE documents; --", section_id: '%' });

        expect(restricted).toBe(missingDoc);
        expect(restricted).toBe(missingSection);
        expect(restricted).toBe(restrictedMissingSection);
        expect(restricted).toBe(odd);
        expect(JSON.parse(restricted)).toMatchObject({ isError: true });
      });

      it('does not serve a superseded version', async () => {
        const client = await connect(keys.hr, mode);
        const result = await call(client, 'get_document_section', {
          doc_id: 'hr-leave',
          section_id: 'annual-leave',
        });
        expect(result.structuredContent).toMatchObject({ version: '2.0' });
        expect(textOf(result)).not.toContain('OLDLEAVEMARKER');
      });
    });

    describe('search_knowledge', () => {
      for (const team of TEAMS) {
        for (const docId of ALL_DOCS) {
          const allowed = VISIBLE_DOCS[team].includes(docId);
          it(`${team} ${allowed ? 'finds' : 'never finds'} ${docId} even with its exact text`, async () => {
            const client = await connect(keys[team], mode);
            const query = await exactQueryFor(docId, FIRST_SECTION[docId] as string);
            reranker.seen.length = 0;

            const result = await call(client, 'search_knowledge', { query, top_k: 20 });

            expect(result.isError).toBeUndefined();
            for (const returned of docIdsIn(result)) expect(VISIBLE_DOCS[team]).toContain(returned);
            expect(docIdsIn(result).includes(docId)).toBe(allowed);
            if (!allowed) {
              expect(textOf(result)).not.toContain(MARKERS[docId]);
              expect(reranker.seen.join('\n')).not.toContain(MARKERS[docId]);
            }
          });
        }
      }

      it('returns citation metadata for each passage', async () => {
        const client = await connect(keys.general, mode);
        const query = await exactQueryFor('all-handbook', '5-3-working-abroad');
        const result = await call(client, 'search_knowledge', { query, top_k: 1 });
        expect(result.structuredContent?.results).toEqual([
          expect.objectContaining({
            doc_id: 'all-handbook',
            document_title: 'Employee Handbook',
            version: '4.0',
            section: '5. Remote Work',
            subsection: '5.3 Working Abroad',
            section_id: '5-3-working-abroad',
            text: expect.stringContaining(MARKERS['all-handbook'] as string) as unknown,
          }),
        ]);
      });

      it('passage text only appears inside JSON string values', async () => {
        const client = await connect(keys.hr, mode);
        const query = await exactQueryFor('hr-salary-bands', 'band-structure');
        const result = await call(client, 'search_knowledge', { query });
        expect(() => JSON.parse(textOf(result)) as unknown).not.toThrow();
      });

      it('ignores a team supplied by the client', async () => {
        const financeClient = await connect(keys.finance, mode);
        const query = await exactQueryFor('hr-salary-bands', 'band-structure');
        const result = await call(financeClient, 'search_knowledge', {
          query,
          team: 'hr',
          documentTeams: ['hr'],
          doc_ids: ['hr-salary-bands'],
        });
        expect(result.isError).toBeUndefined();
        expect(docIdsIn(result).some((id) => id.startsWith('hr-'))).toBe(false);
        expect(textOf(result)).not.toContain(MARKERS['hr-salary-bands']);
      });

      it('ignores a team supplied in a header', async () => {
        const client = new Client(
          { name: 'hdr', version: '1.0.0' },
          { versionNegotiation: { mode } },
        );
        await client.connect(
          new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
            requestInit: { headers: { 'X-API-Key': keys.finance, 'X-Team': 'hr', Team: 'hr' } },
          }),
        );
        clients.push(client);
        const query = await exactQueryFor('hr-salary-bands', 'band-structure');
        const result = await call(client, 'search_knowledge', { query });
        expect(docIdsIn(result).some((id) => id.startsWith('hr-'))).toBe(false);
      });

      it.each([
        ['an empty query', { query: '' }],
        ['a query over the length limit', { query: 'x'.repeat(1001) }],
        ['top_k above the maximum', { query: 'leave', top_k: 100 }],
        ['a non-string query', { query: 42 }],
        ['no query', {}],
      ])('rejects %s', async (_name, args) => {
        const client = await connect(keys.hr, mode);
        const result = await call(client, 'search_knowledge', args);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toBeUndefined();
      });
    });
  });

  // ---------- audit and failure handling ----------

  describe('audit trail', () => {
    it('records team, tool, caller input and outcome, and never results or keys', async () => {
      const client = await connect(keys.finance);
      const mark = await lastAuditId();

      await call(client, 'list_sources');
      await call(client, 'get_document_section', {
        doc_id: 'finance-expenses',
        section_id: 'expense-limits',
      });
      await call(client, 'get_document_section', {
        doc_id: 'hr-salary-bands',
        section_id: 'band-structure',
      });
      await call(client, 'search_knowledge', { query: 'meal limit' });

      const rows = await auditSince(mark);
      const byTool = (tool: string) => rows.filter((r) => r.tool === tool);
      expect(byTool('list_sources')).toEqual([
        { team: 'finance', tool: 'list_sources', query: null, outcome: 'ok' },
      ]);
      expect(byTool('get_document_section')).toEqual([
        {
          team: 'finance',
          tool: 'get_document_section',
          query: 'finance-expenses/expense-limits',
          outcome: 'ok',
        },
        {
          team: 'finance',
          tool: 'get_document_section',
          query: 'hr-salary-bands/band-structure',
          outcome: 'not_found',
        },
      ]);
      expect(byTool('search_knowledge')).toEqual([
        { team: 'finance', tool: 'search_knowledge', query: 'meal limit', outcome: 'ok' },
      ]);
      expect(JSON.stringify(rows)).not.toMatch(/MARKER|ska_/);
    });
  });

  describe('failure handling', () => {
    const failingKnowledge = (): KnowledgeService => {
      const failingReranker: Reranker = {
        model: 'failing',
        score: () => Promise.reject(new Error('model exploded: SECRET-INTERNAL-DETAIL')),
      };
      return createKnowledgeService({
        db: pool,
        embedder,
        reranker: failingReranker,
        config: { candidateLimit: 100, topK: 20 },
      });
    };

    it('reports an outage with a fixed message, audits it, and leaks nothing', async () => {
      const handler = createMcpHandler(() =>
        createMcpServer({
          knowledge: failingKnowledge(),
          db: pool,
          audit: createAuditRecorder(pool, silentLogger),
          logger: silentLogger,
        }),
      );
      const client = new Client(
        { name: 'f', version: '1.0.0' },
        { versionNegotiation: { mode: 'auto' } },
      );
      await client.connect(
        new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
          fetch: (url, init) =>
            handler.fetch(new Request(url, init), { authInfo: createAuthInfo(contextFor('hr')) }),
        }),
      );
      clients.push(client);
      const mark = await lastAuditId();

      const result = await call(client, 'search_knowledge', { query: 'CONFIDENTIAL-QUERY-TEXT' });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(UNAVAILABLE_TEXT);
      expect(textOf(result)).not.toMatch(/SECRET-INTERNAL-DETAIL|CONFIDENTIAL-QUERY-TEXT/);
      expect(await auditSince(mark)).toEqual([
        {
          team: 'hr',
          tool: 'search_knowledge',
          query: 'CONFIDENTIAL-QUERY-TEXT',
          outcome: 'error',
        },
      ]);
    });
  });

  // ---------- transport hardening ----------

  describe('Host and Origin validation (DNS rebinding)', () => {
    const valid = () => ({ ...RPC_HEADERS, 'X-API-Key': keys.hr });
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

    it('rejects an unexpected Host header, even with a valid key', async () => {
      const response = await request(app)
        .post('/mcp')
        .set(valid())
        .set('Host', 'evil.example')
        .send(body);
      expect(response.status).toBe(403);
    });

    it('rejects an unexpected Origin header, even with a valid key', async () => {
      const response = await request(app)
        .post('/mcp')
        .set(valid())
        .set('Origin', 'https://evil.example')
        .send(body);
      expect(response.status).toBe(403);
    });

    it('answers a bad Host with 403 before any authentication', async () => {
      const response = await request(app)
        .post('/mcp')
        .set(RPC_HEADERS)
        .set('Host', 'evil.example')
        .send(body);
      expect(response.status).toBe(403);
    });

    it('accepts the configured hosts', async () => {
      const response = await request(app)
        .post('/mcp')
        .set(valid())
        .set('Host', 'localhost:3000')
        .send(body);
      expect(response.status).toBe(200);
    });
  });
});
