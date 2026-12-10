import { randomUUID } from 'node:crypto';
import type { Response } from 'express';

export const REQUEST_ID_HEADER = 'X-Request-Id';

/**
 * Gives the response a fresh, server-generated id and returns it. A client-supplied id is never
 * trusted or echoed: it could be used to forge log lines or to collide with another request.
 */
export function assignRequestId(res: Response): string {
  const requestId = randomUUID();
  res.locals.requestId = requestId;
  res.setHeader(REQUEST_ID_HEADER, requestId);
  return requestId;
}

/** The id assigned by `assignRequestId`, or null outside a request that went through it. */
export function getRequestId(res: Response): string | null {
  const value: unknown = res.locals.requestId;
  return typeof value === 'string' ? value : null;
}
