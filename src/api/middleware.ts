import type { ErrorRequestHandler, RequestHandler } from 'express';
import type { Logger } from '../config/logger.js';
import { assignRequestId, getRequestId } from '../shared/request-id.js';

/**
 * Logs one line per request (method, path without query string, status, duration).
 * Headers, query strings and bodies are deliberately never logged: they can carry
 * API keys or user questions.
 */
export function requestLogger(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const start = process.hrtime.bigint();
    const requestId = assignRequestId(res);
    res.on('finish', () => {
      logger.info(
        {
          requestId,
          method: req.method,
          path: req.path,
          status: res.statusCode,
          durationMs: Number(process.hrtime.bigint() - start) / 1e6,
        },
        'request completed',
      );
    });
    next();
  };
}

export const notFoundHandler: RequestHandler = (_req, res) => {
  res.status(404).json({ error: 'not_found' });
};

/** The HTTP status of a rejected request body (malformed JSON, too large...), if `error` is one. */
export function clientErrorStatus(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) return null;
  const { status, expose } = error as { status?: unknown; expose?: unknown };
  // body-parser / http-errors mark client mistakes with a 4xx status and expose = true.
  return typeof status === 'number' && status >= 400 && status < 500 && expose === true
    ? status
    : null;
}

/** Fixed, generic error body for a client error status. Never echoes the offending input. */
export function clientErrorBody(status: number): { error: string } {
  if (status === 413) return { error: 'payload_too_large' };
  if (status === 415) return { error: 'unsupported_media_type' };
  return { error: 'invalid_request' };
}

/**
 * Last-resort handler. Client mistakes (unparseable or oversized bodies) get a fixed 4xx; anything
 * else is logged server-side (with the request id) and answered with a bare 500, so no stack
 * trace, SQL, host name or other internal detail ever reaches the client.
 */
export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (error: unknown, _req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const status = clientErrorStatus(error);
    if (status !== null) {
      res.status(status).json(clientErrorBody(status));
      return;
    }
    logger.error({ err: error, requestId: getRequestId(res) }, 'unhandled error');
    res.status(500).json({ error: 'internal_error' });
  };
}
