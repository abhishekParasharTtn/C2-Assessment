import type { Team } from '../auth/authorization.js';
import type { Logger } from '../config/logger.js';
import type { Database } from '../database/pool.js';

export const AUDIT_TOOLS = [
  'ask',
  'search_knowledge',
  'get_document_section',
  'list_sources',
] as const;
export type AuditTool = (typeof AUDIT_TOOLS)[number];

export const AUDIT_OUTCOMES = [
  'ok',
  'not_found',
  'unauthorized',
  'error',
  'rate_limited',
  'invalid_request',
] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

/** One external call. There is intentionally no field for keys, answers or document text. */
export interface AuditEntry {
  /** null when the caller could not be authenticated. */
  team: Team | null;
  tool: AuditTool;
  /** The caller's own query/arguments, sanitised on write. null when not recorded. */
  query: string | null;
  outcome: AuditOutcome;
  /** X-Request-Id of the HTTP request, when the call came over HTTP with one. */
  requestId?: string | null;
}

export interface AuditRecorder {
  record(entry: AuditEntry): Promise<void>;
}

const MAX_QUERY_LENGTH = 1000;
// Our own keys, Anthropic-style keys, and long unbroken alphanumeric tokens (hex digests, etc.).
// Hyphenated section slugs such as "5-3-working-from-another-location" must stay readable,
// so the generic pattern excludes "-" and "_".
const SECRET_PATTERNS = [
  /ska_[A-Za-z0-9_-]{8,}/g,
  /sk-ant-[A-Za-z0-9_-]{8,}/g,
  /[A-Za-z0-9]{32,}/g,
];

/** Removes anything key-shaped and caps length, so the log can never hold a credential. */
export function sanitizeQuery(query: string | null): string | null {
  if (query === null) return null;
  let clean = query.slice(0, MAX_QUERY_LENGTH);
  for (const pattern of SECRET_PATTERNS) clean = clean.replace(pattern, '[REDACTED]');
  return clean;
}

/**
 * Writes audit rows to Postgres. A failed write is reported to the application log (with the
 * tool and outcome only, never the query) and does not change the caller's response.
 */
export function createAuditRecorder(db: Pick<Database, 'query'>, logger: Logger): AuditRecorder {
  return {
    async record(entry) {
      try {
        await db.query(
          'INSERT INTO audit_log (team, tool, query, outcome, request_id) VALUES ($1, $2, $3, $4, $5)',
          [
            entry.team,
            entry.tool,
            sanitizeQuery(entry.query),
            entry.outcome,
            entry.requestId ?? null,
          ],
        );
      } catch (error) {
        logger.error(
          { err: error, tool: entry.tool, outcome: entry.outcome },
          'failed to write audit log entry',
        );
      }
    },
  };
}
