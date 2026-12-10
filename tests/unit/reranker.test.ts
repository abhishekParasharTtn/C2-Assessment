import { describe, expect, it, vi } from 'vitest';
import {
  createCrossEncoderReranker,
  RerankError,
  type PairScorer,
  type RerankerOptions,
} from '../../src/retrieval/index.js';

const fastRetry = { sleep: () => Promise.resolve(), random: () => 0 };

function build(scorer: PairScorer, overrides: Partial<RerankerOptions> = {}) {
  const loader = vi.fn(() => Promise.resolve(scorer));
  const reranker = createCrossEncoderReranker(
    {
      model: 'test/reranker',
      cacheDir: '/unused',
      allowRemoteModels: false,
      retry: fastRetry,
      ...overrides,
    },
    { loadScorer: loader },
  );
  return { reranker, loader };
}

/** Scores a passage by its length so results are easy to predict. */
const byLength: PairScorer = (_query, passages) => Promise.resolve(passages.map((p) => p.length));

describe('reranker', () => {
  it('returns one score per passage, in input order', async () => {
    const { reranker } = build(byLength);
    expect(await reranker.score('q', ['aaa', 'a', 'aa'])).toEqual([3, 1, 2]);
  });

  it('scores in batches and keeps order across batches', async () => {
    const sizes: number[] = [];
    const scorer: PairScorer = (query, passages) => {
      sizes.push(passages.length);
      return byLength(query, passages);
    };
    const { reranker } = build(scorer, { batchSize: 4 });
    const passages = Array.from({ length: 10 }, (_, i) => 'x'.repeat(i + 1));
    expect(await reranker.score('q', passages)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(sizes).toEqual([4, 4, 2]);
  });

  it('does nothing for an empty list (no model load)', async () => {
    const { reranker, loader } = build(byLength);
    expect(await reranker.score('q', [])).toEqual([]);
    expect(loader).not.toHaveBeenCalled();
  });

  it('retries a transient failure', async () => {
    let failures = 1;
    const scorer: PairScorer = (query, passages) =>
      failures-- > 0 ? Promise.reject(new Error('transient')) : byLength(query, passages);
    const { reranker } = build(scorer);
    expect(await reranker.score('q', ['ab'])).toEqual([2]);
  });

  it('fails with a retryable RerankError when the scorer keeps failing', async () => {
    const scorer = vi.fn<PairScorer>(() => Promise.reject(new Error('down')));
    const { reranker } = build(scorer);
    const error = await reranker.score('q', ['a']).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RerankError);
    expect((error as RerankError).retryable).toBe(true);
    expect(scorer).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['NaN', [Number.NaN]],
    ['Infinity', [Number.POSITIVE_INFINITY]],
    ['wrong count', [1, 2]],
  ])('rejects invalid scores (%s) without retrying', async (_name, result) => {
    const scorer = vi.fn<PairScorer>(() => Promise.resolve(result));
    const { reranker } = build(scorer);
    const error = await reranker.score('q', ['a']).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RerankError);
    expect((error as RerankError).retryable).toBe(false);
    expect(scorer).toHaveBeenCalledTimes(1);
  });

  it('does not cache a failed model load', async () => {
    const loader = vi
      .fn<() => Promise<PairScorer>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(byLength);
    const reranker = createCrossEncoderReranker(
      { model: 'test/reranker', cacheDir: '/unused', allowRemoteModels: false, retry: fastRetry },
      { loadScorer: loader },
    );
    await expect(reranker.score('q', ['a'])).rejects.toThrow('reranker model could not be loaded');
    expect(await reranker.score('q', ['a'])).toEqual([1]);
  });
});
