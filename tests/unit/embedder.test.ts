import { describe, expect, it, vi } from 'vitest';
import {
  createTransformersEmbedder,
  EMBEDDING_MODELS,
  EMBEDDING_MODEL_IDS,
  EmbeddingError,
  VECTOR_COLUMN_DIMENSIONS,
  type EmbedderOptions,
  type FeatureExtractor,
} from '../../src/embeddings/index.js';

const DIMS = VECTOR_COLUMN_DIMENSIONS;
const fastRetry = { sleep: () => Promise.resolve(), random: () => 0 };

interface Call {
  texts: string[];
  pooling: string;
}

/** Extractor that records its calls and returns a valid [n, 384] tensor. */
function recordingExtractor(calls: Call[] = []): FeatureExtractor {
  return (texts, options) => {
    calls.push({ texts, pooling: options.pooling });
    return Promise.resolve({
      data: new Float32Array(texts.length * DIMS).fill(0.01),
      dims: [texts.length, DIMS],
    });
  };
}

function build(
  extractor: FeatureExtractor,
  overrides: Partial<EmbedderOptions> = {},
  loader = vi.fn(() => Promise.resolve(extractor)),
) {
  const embedder = createTransformersEmbedder(
    {
      model: 'Xenova/all-MiniLM-L6-v2',
      cacheDir: '/unused',
      allowRemoteModels: false,
      retry: fastRetry,
      ...overrides,
    },
    { loadExtractor: loader },
  );
  return { embedder, loader };
}

describe('model registry', () => {
  it('only offers models whose output size fits the database column', () => {
    for (const id of EMBEDDING_MODEL_IDS) {
      expect(EMBEDDING_MODELS[id].dimensions, id).toBe(VECTOR_COLUMN_DIMENSIONS);
    }
  });
});

describe('embedder: batching', () => {
  it('splits documents into batches and keeps the input order', async () => {
    const calls: Call[] = [];
    const { embedder } = build(recordingExtractor(calls), { batchSize: 16 });
    const texts = Array.from({ length: 40 }, (_, i) => `text ${i}`);

    const vectors = await embedder.embedDocuments(texts);

    expect(vectors).toHaveLength(40);
    expect(calls.map((c) => c.texts.length)).toEqual([16, 16, 8]);
    expect(calls.flatMap((c) => c.texts)).toEqual(texts);
  });

  it('returns nothing and loads nothing for an empty list', async () => {
    const { embedder, loader } = build(recordingExtractor());
    expect(await embedder.embedDocuments([])).toEqual([]);
    expect(loader).not.toHaveBeenCalled();
  });

  it('loads the model once for many calls', async () => {
    const { embedder, loader } = build(recordingExtractor());
    await embedder.embedQuery('a');
    await embedder.embedQuery('b');
    await embedder.embedDocuments(['c']);
    expect(loader).toHaveBeenCalledTimes(1);
  });
});

describe('embedder: per-model behaviour', () => {
  it('MiniLM: mean pooling and no prefixes', async () => {
    const calls: Call[] = [];
    const { embedder } = build(recordingExtractor(calls), { model: 'Xenova/all-MiniLM-L6-v2' });
    await embedder.embedQuery('leave?');
    await embedder.embedDocuments(['Annual leave']);
    expect(calls).toEqual([
      { texts: ['leave?'], pooling: 'mean' },
      { texts: ['Annual leave'], pooling: 'mean' },
    ]);
  });

  it('bge: CLS pooling, and the instruction prefix on queries only', async () => {
    const calls: Call[] = [];
    const { embedder } = build(recordingExtractor(calls), { model: 'Xenova/bge-small-en-v1.5' });
    await embedder.embedQuery('leave?');
    await embedder.embedDocuments(['Annual leave']);
    expect(calls[0]?.pooling).toBe('cls');
    expect(calls[0]?.texts[0]).toBe(
      'Represent this sentence for searching relevant passages: leave?',
    );
    expect(calls[1]?.texts).toEqual(['Annual leave']);
  });

  it('exposes the model name and dimensions it was configured with', () => {
    const { embedder } = build(recordingExtractor(), { model: 'Xenova/bge-small-en-v1.5' });
    expect(embedder.model).toBe('Xenova/bge-small-en-v1.5');
    expect(embedder.dimensions).toBe(384);
  });

  it('rejects an unsupported model name', () => {
    expect(() =>
      createTransformersEmbedder({
        model: 'some/unknown-model' as never,
        cacheDir: '/unused',
        allowRemoteModels: false,
      }),
    ).toThrow('unsupported embedding model');
  });
});

describe('embedder: retry and error handling', () => {
  it('retries a transient inference failure and then succeeds', async () => {
    const calls: Call[] = [];
    const good = recordingExtractor(calls);
    let failures = 2;
    const flaky: FeatureExtractor = (texts, options) =>
      failures-- > 0 ? Promise.reject(new Error('transient')) : good(texts, options);
    const { embedder } = build(flaky);
    await expect(embedder.embedQuery('q')).resolves.toHaveLength(DIMS);
    expect(failures).toBe(-1); // two failures then one success
  });

  it('gives up after the configured attempts with a retryable EmbeddingError', async () => {
    const extractor = vi.fn<FeatureExtractor>(() => Promise.reject(new Error('still down')));
    const { embedder } = build(extractor);
    const error = await embedder.embedQuery('q').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EmbeddingError);
    expect((error as EmbeddingError).retryable).toBe(true);
    expect((error as Error).cause).toBeInstanceOf(Error);
    expect(extractor).toHaveBeenCalledTimes(3);
  });

  it('does not retry a wrong-shaped result and reports it as not retryable', async () => {
    const extractor = vi.fn<FeatureExtractor>(() =>
      Promise.resolve({ data: new Float32Array(768), dims: [1, 768] }),
    );
    const { embedder } = build(extractor);
    const error = await embedder.embedDocuments(['x']).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EmbeddingError);
    expect((error as EmbeddingError).retryable).toBe(false);
    expect(extractor).toHaveBeenCalledTimes(1);
  });

  it('retries a failing model load', async () => {
    const extractor = recordingExtractor();
    const loader = vi
      .fn<() => Promise<FeatureExtractor>>()
      .mockRejectedValueOnce(new Error('network'))
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValue(extractor);
    const { embedder } = build(extractor, {}, loader);
    await expect(embedder.embedQuery('q')).resolves.toHaveLength(DIMS);
    expect(loader).toHaveBeenCalledTimes(3);
  });

  it('does not cache a failed load: a later call can succeed', async () => {
    const extractor = recordingExtractor();
    // The first call uses all 3 load attempts and fails; the second call's load succeeds.
    const loader = vi
      .fn<() => Promise<FeatureExtractor>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(extractor);
    const { embedder } = build(extractor, {}, loader);

    await expect(embedder.embedQuery('q')).rejects.toThrow('embedding model could not be loaded');
    await expect(embedder.embedQuery('q')).resolves.toHaveLength(DIMS);
  });

  it('keeps text out of error messages', async () => {
    const { embedder } = build(() => Promise.reject(new Error('down')));
    const error = await embedder.embedQuery('CONFIDENTIAL-QUERY-TEXT').catch((e: unknown) => e);
    expect((error as Error).message).not.toContain('CONFIDENTIAL-QUERY-TEXT');
  });
});
