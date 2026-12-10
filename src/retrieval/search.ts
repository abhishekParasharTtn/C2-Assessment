import type { Logger } from 'pino';
import {
  allowedDocumentTeams,
  assertAccessible,
  AuthorizationError,
  parseDocumentTeam,
  type AuthContext,
  type DocumentTeam,
} from '../auth/authorization.js';
import type { Database } from '../database/pool.js';
import { assertVectorColumnDimensions } from '../database/vector-column.js';
import { embeddingText, toVectorLiteral, type Embedder } from '../embeddings/embedder.js';
import { withRetry } from '../shared/retry.js';
import type { Reranker } from './reranker.js';

/** Everything a caller needs to cite a passage. `section`/`subsection` follow the heading hierarchy. */
export interface Citation {
  documentTitle: string;
  docId: string;
  /** Chapter (handbook) or top-level section (flat documents). */
  section: string;
  /** Numbered subsection inside the chapter; null for flat documents and chapter-level chunks. */
  subsection: string | null;
  version: string;
  date: string;
  /** Stable id usable with get_document_section. */
  sectionId: string;
  chunkIndex: number;
}

export interface SearchHit {
  citation: Citation;
  /** The relevant passage (the chunk text). */
  text: string;
  scores: {
    /** Cosine similarity from the vector search, 1 = identical direction. */
    vector: number;
    /** Cross-encoder relevance logit (unbounded; higher is more relevant). */
    rerank: number;
  };
}

export interface SearchFilters {
  /** Restrict to these documents. Can only narrow results, never widen access. */
  docIds?: readonly string[];
  /** Restrict to these visibility tags. Intersected with what the caller's team may see. */
  documentTeams?: readonly DocumentTeam[];
}

export interface SearchOptions {
  topK?: number;
  filters?: SearchFilters;
  /** Overrides the configured minimum rerank score for this call. */
  minRerankScore?: number;
}

export interface KnowledgeServiceConfig {
  /** Vector-search candidates passed to the reranker. */
  candidateLimit: number;
  /** Results returned when the caller does not specify topK. */
  topK: number;
  /** Results scoring below this rerank score are dropped; undefined = no cutoff. */
  minRerankScore?: number | undefined;
}

export interface KnowledgeService {
  /** Throws if the embedder and database column disagree on vector size. Call at startup. */
  verifyConfiguration(): Promise<void>;
  /**
   * Semantic search over the documents `auth` may read. The caller's team is applied inside the
   * SQL query, before ranking and before the reranker or any caller sees a passage.
   */
  search(auth: AuthContext, query: unknown, options?: SearchOptions): Promise<SearchHit[]>;
}

export class InvalidQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidQueryError';
  }
}

/** Search could not be completed (database, embedding or rerank failure). Never contains query text. */
export class RetrievalUnavailableError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('knowledge search is temporarily unavailable', options);
    this.name = 'RetrievalUnavailableError';
  }
}

export const MAX_QUERY_LENGTH = 1000;
const MAX_FILTER_DOC_IDS = 20;
const MAX_DOC_ID_LENGTH = 200;
const MAX_TOP_K = 20;

interface CandidateRow {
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

// Order of operations is the security property: every filter is in WHERE, so unauthorised and
// superseded rows are excluded before ORDER BY ... LIMIT picks candidates.
const SEARCH_SQL = `
  SELECT d.team, d.doc_id, d.title, d.version, d.doc_date::text AS doc_date,
         c.section_id, c.heading, c.parent_heading, c.position, c.content,
         1 - (c.embedding <=> $1::vector) AS similarity
    FROM document_chunks c
    JOIN documents d ON d.id = c.document_id
   WHERE d.is_current
     AND d.team = ANY($2::text[])
     AND d.embedding_model = $3
     AND c.embedding IS NOT NULL
     AND ($4::text[] IS NULL OR d.doc_id = ANY($4::text[]))
   ORDER BY c.embedding <=> $1::vector, d.doc_id, c.position
   LIMIT $5`;

function validateQuery(query: unknown): string {
  if (typeof query !== 'string') throw new InvalidQueryError('query must be a string');
  const trimmed = query.trim();
  if (trimmed.length === 0) throw new InvalidQueryError('query must not be empty');
  if (trimmed.length > MAX_QUERY_LENGTH) {
    throw new InvalidQueryError(`query must be at most ${MAX_QUERY_LENGTH} characters`);
  }
  return trimmed;
}

function validateTopK(value: number | undefined, fallback: number): number {
  const topK = value ?? fallback;
  if (!Number.isInteger(topK) || topK < 1 || topK > MAX_TOP_K) {
    throw new InvalidQueryError(`topK must be an integer between 1 and ${MAX_TOP_K}`);
  }
  return topK;
}

function validateDocIds(docIds: readonly string[] | undefined): string[] | null {
  if (docIds === undefined) return null;
  if (
    docIds.length > MAX_FILTER_DOC_IDS ||
    !docIds.every((id) => typeof id === 'string' && id.length > 0 && id.length <= MAX_DOC_ID_LENGTH)
  ) {
    throw new InvalidQueryError('docIds must be up to 20 non-empty identifiers');
  }
  return [...docIds];
}

/**
 * The teams to search: what the caller's team may see, narrowed (never widened) by an optional
 * filter. A requested tag the caller cannot read is simply not in the intersection.
 */
function effectiveTeams(
  auth: AuthContext,
  requested: readonly DocumentTeam[] | undefined,
): string[] {
  const allowed = allowedDocumentTeams(auth);
  if (requested === undefined) return [...allowed];
  const tags = requested.map((tag) => parseDocumentTeam(tag));
  if (tags.some((tag) => tag === null)) throw new InvalidQueryError('unknown document team filter');
  return allowed.filter((tag) => tags.includes(tag));
}

const TRANSIENT_DB_CODES = /^(08|57P0|40001$|40P01$|ECONNRESET$|ECONNREFUSED$|ETIMEDOUT$)/;

/** Connection drops, restarts and deadlocks are worth retrying; syntax or data errors are not. */
function isTransientDbError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return (
    (typeof code === 'string' && TRANSIENT_DB_CODES.test(code)) ||
    (typeof message === 'string' && message.startsWith('Connection terminated'))
  );
}

function toHit(row: CandidateRow, rerankScore: number): SearchHit {
  return {
    citation: {
      documentTitle: row.title,
      docId: row.doc_id,
      section: row.parent_heading ?? row.heading,
      subsection: row.parent_heading === null ? null : row.heading,
      version: row.version,
      date: row.doc_date,
      sectionId: row.section_id,
      chunkIndex: row.position,
    },
    text: row.content,
    scores: { vector: Number(row.similarity), rerank: rerankScore },
  };
}

/** Human-readable citation, e.g. "Employee Handbook (v4.0) — 5. Remote Work › 5.3 Equipment". */
export function formatCitation(citation: Citation): string {
  const path = [citation.section, citation.subsection].filter((part): part is string => !!part);
  return `${citation.documentTitle} (v${citation.version}) — ${path.join(' › ')}`;
}

export interface KnowledgeServiceDeps {
  db: Pick<Database, 'query'>;
  embedder: Embedder;
  reranker: Reranker;
  config: KnowledgeServiceConfig;
  logger?: Pick<Logger, 'warn'>;
}

export function createKnowledgeService(deps: KnowledgeServiceDeps): KnowledgeService {
  const { db, embedder, reranker, config, logger } = deps;

  return {
    async verifyConfiguration() {
      await assertVectorColumnDimensions(db, embedder.dimensions, embedder.model);
    },

    async search(auth, rawQuery, options = {}) {
      // Input problems are the caller's fault and are reported as such; everything after this
      // point is infrastructure and is reported as "unavailable".
      const query = validateQuery(rawQuery);
      const topK = validateTopK(options.topK, config.topK);
      const docIds = validateDocIds(options.filters?.docIds);
      const teams = effectiveTeams(auth, options.filters?.documentTeams);
      const minScore = options.minRerankScore ?? config.minRerankScore;
      if (teams.length === 0) return []; // nothing this caller may see: no query, no model call

      try {
        const queryVector = await embedder.embedQuery(query);
        const result = await withRetry(
          () =>
            db.query<CandidateRow>(SEARCH_SQL, [
              toVectorLiteral(queryVector, embedder.dimensions),
              teams,
              embedder.model,
              docIds,
              Math.max(config.candidateLimit, topK),
            ]),
          {
            attempts: 2,
            baseDelayMs: 100,
            isRetryable: isTransientDbError,
            onRetry: ({ attempt }) => logger?.warn({ attempt }, 'retrying knowledge search query'),
          },
        );
        const candidates = result.rows;

        // Defence in depth: the SQL filter should make this impossible. If it ever is not, throw
        // before the reranker or the caller sees the text.
        assertAccessible(auth, candidates);
        if (candidates.length === 0) return [];

        const scores = await reranker.score(
          query,
          candidates.map((row) =>
            embeddingText(
              {
                title: row.title,
                chapter: row.parent_heading ?? row.heading,
                subsection: row.parent_heading === null ? null : row.heading,
              },
              row.content,
            ),
          ),
        );

        return candidates
          .map((row, index) => ({ row, score: scores[index] ?? Number.NEGATIVE_INFINITY }))
          .filter(({ score }) => minScore === undefined || score >= minScore)
          .sort(
            (a, b) =>
              b.score - a.score ||
              Number(b.row.similarity) - Number(a.row.similarity) ||
              a.row.doc_id.localeCompare(b.row.doc_id) ||
              a.row.position - b.row.position,
          )
          .slice(0, topK)
          .map(({ row, score }) => toHit(row, score));
      } catch (error) {
        // Authorization violations must surface as such; everything else is an outage.
        if (error instanceof AuthorizationError) throw error;
        throw new RetrievalUnavailableError({ cause: error });
      }
    },
  };
}
