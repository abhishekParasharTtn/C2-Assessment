import { Router } from 'express';
import { isDatabaseReady, type Database } from '../database/pool.js';

/**
 * Unauthenticated operational probes. They expose no data and no error details.
 * - /health: liveness, no dependencies (used by the container healthcheck).
 * - /ready:  readiness, also verifies the database answers.
 */
export function createHealthRouter(db: Pick<Database, 'query'>): Router {
  const router = Router();

  router.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  router.get('/ready', async (_req, res) => {
    const ready = await isDatabaseReady(db);
    res.status(ready ? 200 : 503).json({ status: ready ? 'ok' : 'unavailable' });
  });

  return router;
}
