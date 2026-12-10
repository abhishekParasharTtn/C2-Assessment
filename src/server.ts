import { createAgent, createAnthropicLlmFromEnv, type Agent } from './agent/index.js';
import { createApp } from './api/app.js';
import { createAuditRecorder } from './audit/index.js';
import { PgApiKeyStore } from './auth/index.js';
import { EnvValidationError, parseEnv, type Env } from './config/env.js';
import { createLogger } from './config/logger.js';
import { createPool } from './database/pool.js';
import { createEmbedderFromEnv } from './embeddings/index.js';
import { createMcpEndpoint } from './mcp/index.js';
import { createCrossEncoderReranker, createKnowledgeService } from './retrieval/index.js';

function loadEnvOrExit(): Env {
  try {
    return parseEnv();
  } catch (error) {
    // No logger yet; invalid config must still be reported (names only, never values).
    const message = error instanceof EnvValidationError ? error.message : 'unknown config error';
    process.stderr.write(`${message}\n`);
    process.exit(1);
  }
}

async function main(): Promise<void> {
  const env = loadEnvOrExit();
  const logger = createLogger(env);
  const pool = createPool(env.DATABASE_URL);

  const knowledge = createKnowledgeService({
    db: pool,
    embedder: createEmbedderFromEnv(env, {
      onRetry: ({ attempt }) => logger.warn({ attempt }, 'retrying embedding model call'),
    }),
    reranker: createCrossEncoderReranker({
      model: env.RERANKER_MODEL,
      cacheDir: env.EMBEDDING_CACHE_DIR,
      allowRemoteModels: env.EMBEDDING_ALLOW_REMOTE,
    }),
    config: {
      candidateLimit: env.RETRIEVAL_CANDIDATES,
      topK: env.RETRIEVAL_TOP_K,
      minRerankScore: env.RETRIEVAL_MIN_SCORE,
    },
    logger,
  });
  // Fail fast if the configured embedding model does not fit the database column.
  await knowledge.verifyConfiguration();

  const mcp = createMcpEndpoint({
    store: new PgApiKeyStore(pool),
    audit: createAuditRecorder(pool, logger),
    knowledge,
    db: pool,
    logger,
    allowedHosts: env.MCP_ALLOWED_HOSTS,
  });

  let agent: Agent | null = null;
  if (env.ANTHROPIC_API_KEY) {
    agent = createAgent({ llm: createAnthropicLlmFromEnv(env), knowledge, logger });
  } else {
    logger.warn('ANTHROPIC_API_KEY is not set: POST /ask will answer 503 until it is configured');
  }
  const app = createApp({
    logger,
    db: pool,
    mcp,
    ask: {
      agent,
      store: new PgApiKeyStore(pool),
      audit: createAuditRecorder(pool, logger),
      logger,
      rateLimits: {
        perIpPerMinute: env.RATE_LIMIT_PER_IP_PER_MINUTE,
        perKeyPerMinute: env.RATE_LIMIT_PER_KEY_PER_MINUTE,
      },
    },
  });

  const server = app.listen(env.PORT, env.HOST, () => {
    logger.info({ host: env.HOST, port: env.PORT, nodeEnv: env.NODE_ENV }, 'server listening');
  });

  const shutdown = (signal: string): void => {
    logger.info({ signal }, 'shutting down');
    server.close(() => {
      // Stop MCP exchanges first, then release the database; exit non-zero if either fails.
      mcp
        .close()
        .then(() => pool.end())
        .then(
          () => process.exit(0),
          () => process.exit(1),
        );
    });
    // Do not hang forever on open keep-alive connections.
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((error: unknown) => {
  process.stderr.write(
    `startup failed: ${error instanceof Error ? error.message : 'unknown error'}\n`,
  );
  process.exit(1);
});
