import { describe, expect, it } from 'vitest';
import {
  embeddingText,
  splitRows,
  toVectorLiteral,
  VECTOR_COLUMN_DIMENSIONS,
} from '../../src/embeddings/index.js';
import { vectorFor } from '../helpers/fake-embedder.js';

describe('splitRows', () => {
  it('splits a [count, dimensions] tensor into one vector per input, in order', () => {
    const data = new Float32Array(2 * VECTOR_COLUMN_DIMENSIONS);
    data.fill(0.5, 0, VECTOR_COLUMN_DIMENSIONS);
    data.fill(-0.5, VECTOR_COLUMN_DIMENSIONS);
    const [first, second] = splitRows(
      data,
      [2, VECTOR_COLUMN_DIMENSIONS],
      2,
      VECTOR_COLUMN_DIMENSIONS,
    );
    expect(first).toHaveLength(VECTOR_COLUMN_DIMENSIONS);
    expect(first?.every((v) => v === 0.5)).toBe(true);
    expect(second?.every((v) => v === -0.5)).toBe(true);
  });

  it('rejects a tensor whose shape does not match the input count or the model dimension', () => {
    const data = new Float32Array(3 * VECTOR_COLUMN_DIMENSIONS);
    expect(() =>
      splitRows(data, [3, VECTOR_COLUMN_DIMENSIONS], 2, VECTOR_COLUMN_DIMENSIONS),
    ).toThrow('unexpected embedding shape');
    expect(() => splitRows(data, [3, 768], 3, VECTOR_COLUMN_DIMENSIONS)).toThrow(
      'unexpected embedding shape',
    );
  });

  it('rejects a data buffer of the wrong length', () => {
    expect(() =>
      splitRows(new Float32Array(10), [1, VECTOR_COLUMN_DIMENSIONS], 1, VECTOR_COLUMN_DIMENSIONS),
    ).toThrow('unexpected embedding shape');
  });
});

describe('toVectorLiteral', () => {
  it('formats a pgvector literal', () => {
    const vector = Array.from({ length: VECTOR_COLUMN_DIMENSIONS }, (_, i) => i / 1000);
    const literal = toVectorLiteral(vector);
    expect(literal.startsWith('[0,0.001,0.002')).toBe(true);
    expect(literal.endsWith(']')).toBe(true);
    expect(literal.split(',')).toHaveLength(VECTOR_COLUMN_DIMENSIONS);
  });

  it('rejects NaN, infinity and the wrong length', () => {
    const good = vectorFor('x');
    expect(() => toVectorLiteral([...good.slice(1), Number.NaN])).toThrow('invalid embedding');
    expect(() => toVectorLiteral([...good.slice(1), Number.POSITIVE_INFINITY])).toThrow(
      'invalid embedding',
    );
    expect(() => toVectorLiteral(good.slice(1))).toThrow('invalid embedding');
  });
});

describe('embeddingText', () => {
  it('puts title and heading path before the body', () => {
    expect(
      embeddingText(
        {
          title: 'Employee Handbook 2026',
          chapter: '5. Remote and Hybrid Working',
          subsection: '5.3 Working from Another Location',
        },
        'Up to 20 working days.',
      ),
    ).toBe(
      'Employee Handbook 2026 › 5. Remote and Hybrid Working › 5.3 Working from Another Location\n\nUp to 20 working days.',
    );
  });

  it('does not repeat a heading when the chunk is a whole chapter', () => {
    expect(
      embeddingText(
        { title: 'Salary Bands', chapter: 'Band Structure', subsection: null },
        'A 40,000 to 60,000',
      ),
    ).toBe('Salary Bands › Band Structure\n\nA 40,000 to 60,000');
  });

  it('uses the document title alone when the chapter repeats it', () => {
    expect(
      embeddingText({ title: 'Leave Policy', chapter: 'Leave Policy', subsection: null }, 'x'),
    ).toBe('Leave Policy\n\nx');
  });
});
