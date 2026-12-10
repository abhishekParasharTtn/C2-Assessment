import type { Env } from '../config/env.js';
import { createTransformersEmbedder, type Embedder } from './embedder.js';

/** Builds the configured embedder. A new provider would be selected here, behind the same interface. */
export function createEmbedderFromEnv(
  env: Pick<Env, 'EMBEDDING_MODEL' | 'EMBEDDING_CACHE_DIR' | 'EMBEDDING_ALLOW_REMOTE'>,
  options: { onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void } = {},
): Embedder {
  return createTransformersEmbedder({
    model: env.EMBEDDING_MODEL,
    cacheDir: env.EMBEDDING_CACHE_DIR,
    allowRemoteModels: env.EMBEDDING_ALLOW_REMOTE,
    ...(options.onRetry ? { retry: { onRetry: options.onRetry } } : {}),
  });
}
