import { env, pipeline } from '@huggingface/transformers';
import { withRetry, type RetryOptions } from '../shared/retry.js';
import {
  EMBEDDING_MODELS,
  VECTOR_COLUMN_DIMENSIONS,
  type EmbeddingModelId,
  type EmbeddingModelSpec,
} from './models.js';

/**
 * Embedding provider interface. The rest of the system (ingestion, retrieval) depends only on
 * this, so the model (or the whole provider) can change without touching the LLM or the agent.
 *
 * Documents and queries are embedded through different methods because some models need
 * different prefixes for each.
 */
export interface Embedder {
  /** Model identifier, stored with each document so model changes trigger re-embedding. */
  readonly model: string;
  readonly dimensions: number;
  embedDocuments(texts: string[]): Promise<number[][]>;
  embedQuery(text: string): Promise<number[]>;
}

/** Raised when embedding fails. `retryable` says whether trying again could help. */
export class EmbeddingError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'EmbeddingError';
  }
}

/** Minimal view of a loaded feature-extraction model; injectable so tests need no model files. */
export type FeatureExtractor = (
  texts: string[],
  options: { pooling: 'mean' | 'cls'; normalize: boolean },
) => Promise<{ data: Float32Array | readonly number[]; dims: readonly number[] }>;

export interface EmbedderOptions {
  model: EmbeddingModelId;
  cacheDir: string;
  /** false = load only from cacheDir (offline). The Docker image runs this way. */
  allowRemoteModels: boolean;
  /** Texts per model call. Default 16. */
  batchSize?: number;
  retry?: RetryOptions;
}

export interface EmbedderDeps {
  loadExtractor?: (
    modelId: string,
    cacheDir: string,
    allowRemote: boolean,
  ) => Promise<FeatureExtractor>;
}

/**
 * Splits a batched tensor (shape [count, dimensions]) into one vector per input text.
 * Validates the shape so a model mismatch fails loudly instead of storing wrong vectors.
 */
export function splitRows(
  data: Float32Array | readonly number[],
  dims: readonly number[],
  count: number,
  dimensions: number,
): number[][] {
  const [rows, width] = dims;
  if (rows !== count || width !== dimensions || data.length !== count * width) {
    throw new EmbeddingError(
      `unexpected embedding shape [${dims.join(', ')}] for ${count} inputs; expected [${count}, ${dimensions}]`,
      false,
    );
  }
  const vectors: number[][] = [];
  for (let row = 0; row < count; row++) {
    const start = row * width;
    vectors.push(Array.from(data.slice(start, start + width)));
  }
  return vectors;
}

/** pgvector text literal, e.g. "[0.1,0.2]". Rejects NaN/Infinity and wrong lengths. */
export function toVectorLiteral(
  vector: readonly number[],
  dimensions: number = VECTOR_COLUMN_DIMENSIONS,
): string {
  if (vector.length !== dimensions || !vector.every(Number.isFinite)) {
    throw new Error('invalid embedding vector');
  }
  return `[${vector.join(',')}]`;
}

/** Text that gets embedded: document title and heading path first, so chunks are findable by context. */
export function embeddingText(
  parts: { title: string; chapter: string; subsection: string | null },
  content: string,
): string {
  const path = [parts.title, parts.chapter, parts.subsection].filter((p): p is string => !!p);
  return `${[...new Set(path)].join(' › ')}\n\n${content}`;
}

const defaultLoadExtractor: NonNullable<EmbedderDeps['loadExtractor']> = async (
  modelId,
  cacheDir,
  allowRemote,
) => {
  env.cacheDir = cacheDir;
  env.allowRemoteModels = allowRemote;
  const extractor = await pipeline('feature-extraction', modelId, { dtype: 'fp32' });
  return (texts, options) => extractor(texts, options);
};

const isRetryable = (error: unknown): boolean =>
  error instanceof EmbeddingError ? error.retryable : true;

export function createTransformersEmbedder(
  options: EmbedderOptions,
  deps: EmbedderDeps = {},
): Embedder {
  const spec: EmbeddingModelSpec | undefined = EMBEDDING_MODELS[options.model];
  if (spec === undefined) throw new Error(`unsupported embedding model "${options.model}"`);
  const batchSize = Math.max(1, options.batchSize ?? 16);
  const loadExtractor = deps.loadExtractor ?? defaultLoadExtractor;
  const retry: RetryOptions = { isRetryable, ...options.retry };

  let extractor: Promise<FeatureExtractor> | null = null;
  const load = (): Promise<FeatureExtractor> => {
    extractor ??= withRetry(
      () => loadExtractor(options.model, options.cacheDir, options.allowRemoteModels),
      retry,
    ).catch((cause: unknown) => {
      extractor = null; // a failed load (e.g. no network on first run) must not be cached
      throw new EmbeddingError('embedding model could not be loaded', true, { cause });
    });
    return extractor;
  };

  const embedBatch = async (texts: string[]): Promise<number[][]> => {
    const model = await load();
    return withRetry(async () => {
      try {
        const output = await model(texts, { pooling: spec.pooling, normalize: true });
        return splitRows(output.data, output.dims, texts.length, spec.dimensions);
      } catch (cause) {
        if (cause instanceof EmbeddingError) throw cause;
        throw new EmbeddingError('embedding inference failed', true, { cause });
      }
    }, retry);
  };

  return {
    model: options.model,
    dimensions: spec.dimensions,
    async embedDocuments(texts) {
      const vectors: number[][] = [];
      for (let start = 0; start < texts.length; start += batchSize) {
        const batch = texts.slice(start, start + batchSize).map((t) => spec.documentPrefix + t);
        vectors.push(...(await embedBatch(batch)));
      }
      return vectors;
    },
    async embedQuery(text) {
      const [vector] = await embedBatch([spec.queryPrefix + text]);
      if (vector === undefined) throw new EmbeddingError('model returned no vector', false);
      return vector;
    },
  };
}
