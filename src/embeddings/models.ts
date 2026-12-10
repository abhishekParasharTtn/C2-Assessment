/**
 * Supported embedding models and their documented properties.
 *
 * Pure data (no model code), so configuration validation can use it without loading ONNX.
 * Every model listed here was loaded and its output dimension measured. To add a model:
 * add it here, make sure its dimension equals VECTOR_COLUMN_DIMENSIONS (or add a migration
 * that changes the column and re-ingest), and rebuild the Docker image.
 */

/**
 * Dimension of `document_chunks.embedding` (migration 0006). A model with a different output
 * size cannot be used until the column is migrated; this is checked at startup.
 */
export const VECTOR_COLUMN_DIMENSIONS = 384;

export const EMBEDDING_MODEL_IDS = ['Xenova/all-MiniLM-L6-v2', 'Xenova/bge-small-en-v1.5'] as const;
export type EmbeddingModelId = (typeof EMBEDDING_MODEL_IDS)[number];
export const DEFAULT_EMBEDDING_MODEL: EmbeddingModelId = 'Xenova/all-MiniLM-L6-v2';

export interface EmbeddingModelSpec {
  /** Output vector size. */
  dimensions: number;
  /** How token vectors are collapsed into one sentence vector; wrong pooling = wrong vectors. */
  pooling: 'mean' | 'cls';
  /** Prepended to search queries only. */
  queryPrefix: string;
  /** Prepended to indexed passages only. */
  documentPrefix: string;
}

export const EMBEDDING_MODELS: Readonly<Record<EmbeddingModelId, EmbeddingModelSpec>> = {
  // ~90 MB (fp32 ONNX), English, general purpose. The default.
  'Xenova/all-MiniLM-L6-v2': {
    dimensions: 384,
    pooling: 'mean',
    queryPrefix: '',
    documentPrefix: '',
  },
  // ~133 MB (fp32 ONNX), English. Requires CLS pooling and a query instruction.
  'Xenova/bge-small-en-v1.5': {
    dimensions: 384,
    pooling: 'cls',
    queryPrefix: 'Represent this sentence for searching relevant passages: ',
    documentPrefix: '',
  },
};

/** Cross-encoder used for reranking; loaded as the ~23 MB quantised (q8) ONNX variant. */
export const DEFAULT_RERANKER_MODEL = 'Xenova/ms-marco-MiniLM-L-6-v2';
