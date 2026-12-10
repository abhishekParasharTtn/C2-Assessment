import { z } from 'zod';
import {
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_RERANKER_MODEL,
  EMBEDDING_MODEL_IDS,
} from '../embeddings/models.js';

/**
 * Single source of truth for runtime configuration.
 * The process refuses to start when configuration is invalid (fail fast),
 * and validation errors name the offending variables but never print their values.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z
    .url()
    .refine((value) => /^postgres(ql)?:\/\//.test(value), 'must be a postgres:// URL'),
  // Where documents are read from, and how they are split into chunks.
  DOCS_DIR: z.string().min(1).default('sample_docs'),
  CHUNKING_STRATEGY: z.enum(['subsection', 'chapter']).default('subsection'),
  // Local embedding model cache. The Docker image pre-fills it and runs with remote fetch off.
  EMBEDDING_CACHE_DIR: z.string().min(1).default('.cache/models'),
  EMBEDDING_ALLOW_REMOTE: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  // Embedding and reranking models are independent of the LLM. Supported embedding models and
  // their dimensions are documented in src/embeddings/models.ts. Changing EMBEDDING_MODEL makes
  // the next ingestion re-embed every document.
  EMBEDDING_MODEL: z.enum(EMBEDDING_MODEL_IDS).default(DEFAULT_EMBEDDING_MODEL),
  RERANKER_MODEL: z.string().min(1).default(DEFAULT_RERANKER_MODEL),
  // Retrieval: how many vector-search candidates are reranked, how many results are returned, and
  // an optional minimum rerank score below which results are dropped (unset = no cutoff).
  RETRIEVAL_CANDIDATES: z.coerce.number().int().min(1).max(100).default(20),
  RETRIEVAL_TOP_K: z.coerce.number().int().min(1).max(20).default(5),
  RETRIEVAL_MIN_SCORE: z.coerce.number().finite().optional(),
  // Host names the MCP endpoint answers to (DNS-rebinding protection). The default suits local use
  // and Docker's loopback port mapping; add the public host name when serving remotely.
  MCP_ALLOWED_HOSTS: z
    .string()
    .default('localhost,127.0.0.1,[::1]')
    .transform((value) =>
      value
        .split(',')
        .map((host) => host.trim())
        .filter((host) => host.length > 0),
    )
    .refine((hosts) => hosts.length > 0, 'must list at least one host name'),
  // POST /ask rate limits (fixed one-minute windows, in memory: per server instance).
  // Per IP address, counted before authentication, so guessing keys is throttled.
  RATE_LIMIT_PER_IP_PER_MINUTE: z.coerce.number().int().min(1).max(100_000).default(120),
  // Per API key, counted after authentication; each question costs several model calls.
  RATE_LIMIT_PER_KEY_PER_MINUTE: z.coerce.number().int().min(1).max(100_000).default(20),
  // Needed only by the agent; optional so ingestion, migrations and the MCP server run without it.
  ANTHROPIC_API_KEY: z.string().min(1).optional(),
  // Final answers (quality matters most).
  CLAUDE_MODEL: z.string().min(1).default('claude-sonnet-5-5'),
  // Routing, relevance grading and query rewriting (small outputs; speed matters most).
  CLAUDE_FAST_MODEL: z.string().min(1).default('claude-haiku-5-5'),
});

export type Env = z.infer<typeof envSchema>;

export class EnvValidationError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid environment configuration:\n${issues.map((i) => `  - ${i}`).join('\n')}`);
    this.name = 'EnvValidationError';
  }
}

export function parseEnv(source: NodeJS.ProcessEnv = process.env): Env {
  // docker compose passes unset optional variables as empty strings; treat them as unset.
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, value]) => value !== ''));
  const result = envSchema.safeParse(cleaned);
  if (!result.success) {
    // Report variable names and rule messages only, never the supplied values.
    const issues = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
    throw new EnvValidationError(issues);
  }
  return result.data;
}
