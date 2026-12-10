import { createHash } from 'node:crypto';
import { VECTOR_COLUMN_DIMENSIONS, type Embedder } from '../../src/embeddings/index.js';

/**
 * Deterministic stand-in for the real model: the same text always gets the same unit vector.
 * Used for persistence and access-control tests that must not depend on model files or network.
 */
export function vectorFor(text: string, dimensions = VECTOR_COLUMN_DIMENSIONS): number[] {
  const values: number[] = [];
  for (let block = 0; values.length < dimensions; block++) {
    const digest = createHash('sha256').update(`${block}:${text}`).digest();
    for (const byte of digest) values.push(byte - 127.5);
  }
  const vector = values.slice(0, dimensions);
  const norm = Math.hypot(...vector);
  return vector.map((v) => v / norm);
}

export class FakeEmbedder implements Embedder {
  readonly dimensions = VECTOR_COLUMN_DIMENSIONS;
  /** Number of texts embedded so far; lets tests prove re-runs do no embedding work. */
  embedded = 0;

  constructor(
    readonly model = 'fake/test-model',
    private readonly failOn?: string,
  ) {}

  embedDocuments(texts: string[]): Promise<number[][]> {
    if (this.failOn !== undefined && texts.some((t) => t.includes(this.failOn as string))) {
      return Promise.reject(new Error('simulated embedding failure'));
    }
    this.embedded += texts.length;
    return Promise.resolve(texts.map((text) => vectorFor(text)));
  }

  embedQuery(text: string): Promise<number[]> {
    return Promise.resolve(vectorFor(text));
  }
}
