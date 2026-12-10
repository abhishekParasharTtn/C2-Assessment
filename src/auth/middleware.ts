import type { Request, RequestHandler } from 'express';
import type { AuditRecorder, AuditTool } from '../audit/index.js';
import { getRequestId } from '../shared/request-id.js';
import { authenticateApiKey } from './authenticate.js';
import type { AuthContext } from './authorization.js';
import type { ApiKeyStore } from './key-store.js';

export const API_KEY_HEADER = 'x-api-key';

/** Where a route expects the API key: the `X-API-Key` header, or `Authorization: Bearer <key>`. */
export type CredentialSource = 'x-api-key' | 'bearer';

const BEARER_PATTERN = /^bearer ([^\s]+)$/i;

/**
 * Reads the raw key from the configured place only. A key in the other place is ignored, and a
 * malformed header yields undefined, which authentication then rejects like any missing key.
 */
function extractApiKey(req: Request, source: CredentialSource): string | undefined {
  if (source === 'x-api-key') return req.header(API_KEY_HEADER);
  return BEARER_PATTERN.exec(req.header('authorization') ?? '')?.[1];
}

/**
 * The auth context lives in a WeakMap keyed by the request object rather than on `req`, so no
 * header, query string or body field can ever populate or overwrite it.
 */
const contexts = new WeakMap<Request, AuthContext>();

/** Returns the authenticated context. Throws if the route forgot `requireApiKey`. */
export function getAuthContext(req: Request): AuthContext {
  const context = contexts.get(req);
  if (!context) throw new Error('request is not authenticated');
  return context;
}

export interface RequireApiKeyOptions {
  store: ApiKeyStore;
  audit: AuditRecorder;
  /**
   * The tool this route serves; recorded in the audit log for rejected calls. A function lets a
   * route that serves several tools (MCP) name the one being called; returning null skips the
   * audit row for requests that are not a tool call.
   */
  tool: AuditTool | ((req: Request) => AuditTool | null);
  /** Defaults to `x-api-key`. */
  credential?: CredentialSource;
}

/**
 * Authenticates the API key (default: `X-API-Key` header; `credential: 'bearer'` for
 * `Authorization: Bearer`). Every failure mode (missing, empty, repeated,
 * malformed, unknown, revoked) produces the same 401 body, and is audited as `unauthorized`
 * with no team and no query. Raw keys are never logged or stored.
 */
export function requireApiKey({
  store,
  audit,
  tool,
  credential = 'x-api-key',
}: RequireApiKeyOptions): RequestHandler {
  return async (req, res, next) => {
    const context = await authenticateApiKey(extractApiKey(req, credential), store);
    if (context === null) {
      const auditedTool = typeof tool === 'function' ? tool(req) : tool;
      if (auditedTool !== null) {
        await audit.record({
          team: null,
          tool: auditedTool,
          query: null,
          outcome: 'unauthorized',
          requestId: getRequestId(res),
        });
      }
      if (credential === 'bearer') res.setHeader('WWW-Authenticate', 'Bearer');
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    contexts.set(req, context);
    next();
  };
}
