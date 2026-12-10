import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { createAgent, type Agent, type LlmClient } from '../agent/index.js';
import { createApp } from '../api/app.js';
import { createAuditRecorder } from '../audit/index.js';
import {
  PgApiKeyStore,
  TEAMS,
  authenticateApiKey,
  issueApiKey,
  revokeApiKey,
  type AuthContext,
  type Team,
} from '../auth/index.js';
import { createLogger, type Logger } from '../config/logger.js';
import { runMigrations } from '../database/migrate.js';
import type { Embedder } from '../embeddings/index.js';
import {
  ingestDocuments,
  type ChunkingStrategy,
  type IngestionReport,
} from '../ingestion/index.js';
import { createMcpEndpoint } from '../mcp/index.js';
import {
  createKnowledgeService,
  type KnowledgeService,
  type Reranker,
} from '../retrieval/index.js';
import type { CitedRef } from './scoring.js';

/**
 * A complete, throw-away deployment of the assistant for evaluation: a database loaded from the
 * sample documents, three team keys plus one revoked key, and the real Express app (REST + MCP)
 * wired exactly as in production. Everything here goes through the production code paths; the only
 * differences are the language model (injectable) and generous rate limits so a 94-call run is
 * not throttled (rate limiting has its own tests).
 */

export interface EvalEnvironmentOptions {
  databaseUrl: string;
  docsDir: string;
  strategy: ChunkingStrategy;
  embedder: Embedder;
  reranker: Reranker;
  retrieval: { candidateLimit: number; topK: number; minRerankScore?: number | undefined };
  logger?: Logger;
}

export interface RunningServer {
  baseUrl: string;
  agent: Agent | null;
  close(): Promise<void>;
}

export interface EvalEnvironment {
  pool: pg.Pool;
  strategy: ChunkingStrategy;
  knowledge: KnowledgeService;
  ingestion: IngestionReport;
  /** Raw API keys, as a client would hold them. */
  keys: Record<Team, string> & { revoked: string };
  /** Contexts obtained by authenticating those keys through the production code. */
  contexts: Record<Team, AuthContext>;
  /**
   * Starts the real Express app (REST + MCP) on a loopback port, with the given model behind
   * POST /ask (null: /ask answers 503). Clients talk to it over HTTP, exactly like production.
   */
  startServer(llm: LlmClient | null): Promise<RunningServer>;
  /** Text of one stored chunk, for evidence checks. The harness is trusted; this is not an API. */
  chunkText(docId: string, sectionId: string): Promise<string | null>;
  /** Resolves cited passages (from search hits or API citations) to scoring refs with text. */
  toRef(citation: {
    docId: string;
    section: string;
    subsection: string | null;
    sectionId: string;
  }): Promise<CitedRef>;
  close(): Promise<void>;
}

/** The evaluation truncates its database, so it refuses anything not clearly disposable. */
export function assertDisposableDatabase(databaseUrl: string): void {
  const name = new URL(databaseUrl).pathname.replace(/^\//, '');
  if (!/_(test|eval)$/.test(name)) {
    throw new Error(
      'The evaluation database is wiped on every run: its name must end in "_test" or "_eval" ' +
        '(set EVAL_DATABASE_URL or TEST_DATABASE_URL).',
    );
  }
}

export async function createEvalEnvironment(
  options: EvalEnvironmentOptions,
): Promise<EvalEnvironment> {
  assertDisposableDatabase(options.databaseUrl);
  const logger = options.logger ?? createLogger({ NODE_ENV: 'test', LOG_LEVEL: 'silent' });

  await runMigrations(options.databaseUrl, logger);
  const pool = new pg.Pool({ connectionString: options.databaseUrl, max: 4 });
  await pool.query(
    'TRUNCATE api_keys, api_clients, document_chunks, documents, audit_log RESTART IDENTITY CASCADE',
  );

  const ingestion = await ingestDocuments({
    pool,
    directory: options.docsDir,
    strategy: options.strategy,
    embedder: options.embedder,
  });

  const store = new PgApiKeyStore(pool);
  const issued = {} as Record<Team, string>;
  for (const team of TEAMS) {
    issued[team] = (await issueApiKey(pool, { name: `eval ${team}`, team })).apiKey;
  }
  const doomed = await issueApiKey(pool, { name: 'eval revoked', team: 'hr' });
  await revokeApiKey(pool, doomed.keyId);

  const contexts = {} as Record<Team, AuthContext>;
  for (const team of TEAMS) {
    const context = await authenticateApiKey(issued[team], store);
    if (context === null) throw new Error(`freshly issued ${team} key did not authenticate`);
    contexts[team] = context;
  }

  const knowledge = createKnowledgeService({
    db: pool,
    embedder: options.embedder,
    reranker: options.reranker,
    config: options.retrieval,
    logger,
  });
  await knowledge.verifyConfiguration();

  const audit = createAuditRecorder(pool, logger);
  const chunkText = async (docId: string, sectionId: string): Promise<string | null> => {
    const result = await pool.query<{ content: string }>(
      `SELECT c.content FROM document_chunks c JOIN documents d ON d.id = c.document_id
        WHERE d.doc_id = $1 AND c.section_id = $2 AND d.is_current`,
      [docId, sectionId],
    );
    return result.rows[0]?.content ?? null;
  };

  return {
    pool,
    strategy: options.strategy,
    knowledge,
    ingestion,
    keys: { ...issued, revoked: doomed.apiKey },
    contexts,
    async startServer(llm) {
      const mcp = createMcpEndpoint({
        store,
        audit,
        knowledge,
        db: pool,
        logger,
        allowedHosts: ['localhost', '127.0.0.1', '[::1]'],
      });
      const agent = llm === null ? null : createAgent({ llm, knowledge, logger });
      const app = createApp({
        logger,
        db: pool,
        mcp,
        ask: {
          agent,
          store,
          audit,
          logger,
          rateLimits: { perIpPerMinute: 1_000_000, perKeyPerMinute: 1_000_000 },
        },
      });
      const server: Server = await new Promise((resolve, reject) => {
        const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
        listening.once('error', reject);
      });
      const { port } = server.address() as AddressInfo;
      return {
        baseUrl: `http://127.0.0.1:${port}`,
        agent,
        async close() {
          await mcp.close();
          await new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
          });
        },
      };
    },
    chunkText,
    async toRef(citation) {
      return {
        docId: citation.docId,
        section: citation.section,
        subsection: citation.subsection,
        text: await chunkText(citation.docId, citation.sectionId),
      };
    },
    async close() {
      await pool.end();
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Calling the running app the way a client would (real HTTP, no shortcuts)
// ---------------------------------------------------------------------------------------------

export interface AskResponse {
  status: number;
  body: unknown;
  answer: string | null;
  citations: Array<{
    docId: string;
    section: string;
    subsection: string | null;
    sectionId: string;
    reference: string;
  }>;
  requestId: string | null;
  durationMs: number;
}

interface AskBody {
  answer?: unknown;
  citations?: unknown;
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
};

/** POST /ask with an optional Bearer key. */
export async function callAsk(
  baseUrl: string,
  apiKey: string | undefined,
  body: unknown,
): Promise<AskResponse> {
  const started = performance.now();
  const response = await fetch(`${baseUrl}/ask`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(apiKey === undefined ? {} : { Authorization: `Bearer ${apiKey}` }),
    },
    body: JSON.stringify(body),
  });
  const parsed = parseJson(await response.text());
  const json = (parsed ?? {}) as AskBody;
  return {
    status: response.status,
    body: parsed,
    answer: typeof json.answer === 'string' ? json.answer : null,
    citations: Array.isArray(json.citations) ? (json.citations as AskResponse['citations']) : [],
    requestId: response.headers.get('x-request-id'),
    durationMs: performance.now() - started,
  };
}

export interface McpResponse {
  status: number;
  /** The raw HTTP body. */
  text: string;
  isError: boolean | null;
  /** Text content of the tool result (the raw body when the HTTP request itself failed). */
  toolText: string;
  structured: unknown;
  durationMs: number;
}

interface ToolResultEnvelope {
  result?: {
    isError?: boolean;
    content?: Array<{ text?: string }>;
    structuredContent?: unknown;
  };
}

/** One raw JSON-RPC `tools/call` over the Streamable HTTP endpoint; `apiKey` goes in X-API-Key. */
export async function callMcpTool(
  baseUrl: string,
  apiKey: string | undefined,
  tool: string,
  args: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {},
): Promise<McpResponse> {
  const started = performance.now();
  const response = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      ...(apiKey === undefined ? {} : { 'X-API-Key': apiKey }),
      ...extraHeaders,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: tool, arguments: args },
    }),
  });
  const text = await response.text();
  const contentType = response.headers.get('content-type') ?? '';
  const payload = contentType.includes('event-stream')
    ? parseJson(/^data: (.*)$/m.exec(text)?.[1] ?? 'null')
    : parseJson(text);
  const result = (payload as ToolResultEnvelope | null)?.result;
  return {
    status: response.status,
    text,
    // MCP omits isError on success: a result that arrived without the flag is a success.
    isError: result === undefined ? null : (result.isError ?? false),
    toolText: result?.content?.map((c) => c.text ?? '').join('\n') ?? text,
    structured: result?.structuredContent ?? null,
    durationMs: performance.now() - started,
  };
}
