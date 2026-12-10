import express, { type Express } from 'express';
import type { Logger } from '../config/logger.js';
import type { Database } from '../database/pool.js';
import type { McpEndpoint } from '../mcp/index.js';
import { createAskRouter, type AskRouterDeps } from './ask.js';
import { createHealthRouter } from './health.js';
import { errorHandler, notFoundHandler, requestLogger } from './middleware.js';

export interface AppDependencies {
  logger: Logger;
  db: Pick<Database, 'query'>;
  /** MCP endpoint, mounted at /mcp. Omitted in tests that only need the base app. */
  mcp?: McpEndpoint;
  /** POST /ask. Omitted in tests that only need the base app. */
  ask?: AskRouterDeps;
}

/** Builds the Express app from injected dependencies so tests need no real database. */
export function createApp({ logger, db, mcp, ask }: AppDependencies): Express {
  const app = express();
  app.disable('x-powered-by');

  app.use(requestLogger(logger));

  app.use(createHealthRouter(db));
  // Body parsing is per route, not global: /ask authenticates before it reads a body.
  // MCP over Streamable HTTP; authenticated by its own handler chain.
  if (mcp) app.all('/mcp', express.json({ limit: '16kb' }), ...mcp.handlers);
  if (ask) app.use(createAskRouter(ask));

  app.use(notFoundHandler);
  app.use(errorHandler(logger));
  return app;
}
