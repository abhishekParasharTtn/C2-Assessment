import express, { Router, type RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { LlmUnavailableError, type Agent } from '../agent/index.js';
import type { AuditOutcome, AuditRecorder } from '../audit/index.js';
import {
  getAuthContext,
  requireApiKey,
  type ApiKeyStore,
  type AuthContext,
} from '../auth/index.js';
import type { Logger } from '../config/logger.js';
import { MAX_QUERY_LENGTH, RetrievalUnavailableError } from '../retrieval/index.js';
import { getRequestId } from '../shared/request-id.js';
import { clientErrorBody, clientErrorStatus } from './middleware.js';

/**
 * The request body. Strict on purpose: a `team` (or any other) field is rejected, not ignored,
 * so a client that tries to name its own team learns that the server will never honour it.
 */
export const askBodySchema = z.strictObject({
  question: z.string().trim().min(1).max(MAX_QUERY_LENGTH),
});

export interface RateLimits {
  /** Requests per window from one IP address, counted before authentication (key guessing). */
  perIpPerMinute: number;
  /** Requests per window per API key, counted after authentication (cost control). */
  perKeyPerMinute: number;
  /** Window length; one minute unless a test needs a different one. */
  windowMs?: number;
}

export interface AskRouterDeps {
  /** null when no language model is configured: authenticated callers then get 503. */
  agent: Agent | null;
  store: ApiKeyStore;
  audit: AuditRecorder;
  logger: Logger;
  rateLimits: RateLimits;
}

const MAX_BODY = '8kb';

/** What went wrong, safe to log: a type name and an upstream status, never a message or input. */
function describeFailure(error: unknown): Record<string, unknown> {
  if (error instanceof LlmUnavailableError) {
    const status = (error.cause as { status?: unknown } | undefined)?.status;
    return { failure: error.name, upstreamStatus: typeof status === 'number' ? status : null };
  }
  if (error instanceof RetrievalUnavailableError) return { failure: error.name };
  return { err: error };
}

/**
 * POST /ask. Request flow:
 *
 *   per-IP rate limit -> API key (Authorization: Bearer) -> per-key rate limit -> JSON body
 *   -> schema validation -> agent (with the key's AuthContext) -> audit row -> response
 *
 * Authentication comes before body parsing, so an unauthenticated request gets 401 whatever it
 * sends. The team is taken from the key's database row and nowhere else.
 */
export function createAskRouter(deps: AskRouterDeps): Router {
  const { agent, store, audit, logger, rateLimits } = deps;
  const windowMs = rateLimits.windowMs ?? 60_000;
  const limiterBase = { windowMs, standardHeaders: 'draft-7', legacyHeaders: false } as const;

  /** Records the call, then answers. The audit write never throws (see createAuditRecorder). */
  const respond = async (
    res: Parameters<RequestHandler>[1],
    auth: AuthContext,
    status: number,
    body: unknown,
    outcome: AuditOutcome,
    query: string | null,
    extra: Record<string, unknown> = {},
  ): Promise<void> => {
    const requestId = getRequestId(res);
    await audit.record({ team: auth.team, tool: 'ask', query, outcome, requestId });
    // Application log: who (team), what (endpoint), result. The question itself lives only in the
    // audit table, never in logs.
    logger.info({ requestId, endpoint: 'ask', team: auth.team, outcome, status, ...extra }, 'ask');
    res.status(status).json(body);
  };

  // Before authentication, so guessing keys is throttled and answered 429 whatever the key.
  const ipLimiter = rateLimit({
    ...limiterBase,
    limit: rateLimits.perIpPerMinute,
    handler: (_req, res) => {
      logger.warn({ requestId: getRequestId(res), limiter: 'ip' }, 'rate limit exceeded');
      res.status(429).json({ error: 'rate_limited' });
    },
  });

  const authenticate = requireApiKey({ store, audit, tool: 'ask', credential: 'bearer' });

  const keyLimiter = rateLimit({
    ...limiterBase,
    limit: rateLimits.perKeyPerMinute,
    keyGenerator: (req) => getAuthContext(req).keyId,
    handler: (req, res) => {
      void respond(res, getAuthContext(req), 429, { error: 'rate_limited' }, 'rate_limited', null, {
        limiter: 'key',
      });
    },
  });

  const jsonParser = express.json({ limit: MAX_BODY });
  const parseBody: RequestHandler = (req, res, next) => {
    jsonParser(req, res, (error?: unknown) => {
      if (error === undefined) {
        next();
        return;
      }
      const status = clientErrorStatus(error);
      if (status === null) {
        next(error);
        return;
      }
      void respond(
        res,
        getAuthContext(req),
        status,
        clientErrorBody(status),
        'invalid_request',
        null,
      );
    });
  };

  const handleAsk: RequestHandler = async (req, res) => {
    const auth = getAuthContext(req);

    if (agent === null) {
      logger.warn(
        { requestId: getRequestId(res) },
        'ask called but no language model is configured',
      );
      await respond(res, auth, 503, { error: 'service_unavailable' }, 'error', null);
      return;
    }

    const body = askBodySchema.safeParse(req.body);
    if (!body.success) {
      // Fixed message: nothing from the request is echoed back.
      await respond(
        res,
        auth,
        400,
        { error: 'invalid_request', message: 'Body must be {"question": "<1-1000 characters>"}' },
        'invalid_request',
        null,
      );
      return;
    }
    const { question } = body.data;

    try {
      // The only identity the agent ever sees is the one minted from the API key.
      const result = await agent.ask(auth, question);
      await respond(
        res,
        auth,
        200,
        { answer: result.answer, citations: result.citations },
        result.outcome === 'answered' ? 'ok' : 'not_found',
        question,
        {
          retrievalAttempts: result.retrievalAttempts,
          rewritten: result.rewrittenQuery !== null,
          citations: result.citations.length,
        },
      );
    } catch (error) {
      const unavailable =
        error instanceof LlmUnavailableError || error instanceof RetrievalUnavailableError;
      logger.error(
        { requestId: getRequestId(res), team: auth.team, ...describeFailure(error) },
        'ask failed',
      );
      await respond(
        res,
        auth,
        unavailable ? 503 : 500,
        { error: unavailable ? 'service_unavailable' : 'internal_error' },
        'error',
        question,
      );
    }
  };

  const router = Router();
  router.post('/ask', ipLimiter, authenticate, keyLimiter, parseBody, handleAsk);
  return router;
}
