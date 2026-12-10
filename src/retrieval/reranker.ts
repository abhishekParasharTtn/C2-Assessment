import { AutoModelForSequenceClassification, AutoTokenizer, env } from '@huggingface/transformers';
import { withRetry, type RetryOptions } from '../shared/retry.js';

/**
 * Reranker interface: scores how well each passage answers the query. Higher is better; scores are
 * only comparable within one call. The reranker only ever receives passages the caller is already
 * authorised to see (retrieval filters in SQL first).
 */
export interface Reranker {
  readonly model: string;
  /** Returns one score per passage, in the same order. */
  score(query: string, passages: string[]): Promise<number[]>;
}

export class RerankError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'RerankError';
  }
}

/** One loaded model call; injectable so tests need no model files. */
export type PairScorer = (query: string, passages: string[]) => Promise<number[]>;

export interface RerankerOptions {
  model: string;
  cacheDir: string;
  allowRemoteModels: boolean;
  /** Passages per model call. Default 16. */
  batchSize?: number;
  retry?: RetryOptions;
}

export interface RerankerDeps {
  loadScorer?: (model: string, cacheDir: string, allowRemote: boolean) => Promise<PairScorer>;
}

const defaultLoadScorer: NonNullable<RerankerDeps['loadScorer']> = async (
  modelId,
  cacheDir,
  allowRemote,
) => {
  env.cacheDir = cacheDir;
  env.allowRemoteModels = allowRemote;
  const tokenizer = await AutoTokenizer.from_pretrained(modelId);
  // q8 (quantised) scores matched fp32 closely in measurement and the file is 4x smaller.
  const model = await AutoModelForSequenceClassification.from_pretrained(modelId, { dtype: 'q8' });
  return async (query, passages) => {
    const inputs = tokenizer(new Array<string>(passages.length).fill(query), {
      text_pair: passages,
      padding: true,
      truncation: true,
    });
    const output = (await model(inputs)) as {
      logits: { data: Float32Array | readonly number[]; dims: readonly number[] };
    };
    const { data, dims } = output.logits;
    // One relevance logit per (query, passage) pair: shape [n, 1].
    if (dims[0] !== passages.length || (dims[1] ?? 1) !== 1 || data.length !== passages.length) {
      throw new RerankError(`unexpected reranker output shape [${dims.join(', ')}]`, false);
    }
    return Array.from(data);
  };
};

const isRetryable = (error: unknown): boolean =>
  error instanceof RerankError ? error.retryable : true;

export function createCrossEncoderReranker(
  options: RerankerOptions,
  deps: RerankerDeps = {},
): Reranker {
  const batchSize = Math.max(1, options.batchSize ?? 16);
  const loadScorer = deps.loadScorer ?? defaultLoadScorer;
  const retry: RetryOptions = { isRetryable, ...options.retry };

  let scorer: Promise<PairScorer> | null = null;
  const load = (): Promise<PairScorer> => {
    scorer ??= withRetry(
      () => loadScorer(options.model, options.cacheDir, options.allowRemoteModels),
      retry,
    ).catch((cause: unknown) => {
      scorer = null; // do not cache a failed load
      throw new RerankError('reranker model could not be loaded', true, { cause });
    });
    return scorer;
  };

  return {
    model: options.model,
    async score(query, passages) {
      if (passages.length === 0) return [];
      const run = await load();
      const scores: number[] = [];
      for (let start = 0; start < passages.length; start += batchSize) {
        const batch = passages.slice(start, start + batchSize);
        const batchScores = await withRetry(async () => {
          try {
            const result = await run(query, batch);
            if (result.length !== batch.length || !result.every(Number.isFinite)) {
              throw new RerankError('reranker returned invalid scores', false);
            }
            return result;
          } catch (cause) {
            if (cause instanceof RerankError) throw cause;
            throw new RerankError('reranking failed', true, { cause });
          }
        }, retry);
        scores.push(...batchScores);
      }
      return scores;
    },
  };
}
