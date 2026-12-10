export {
  EmbeddingError,
  createTransformersEmbedder,
  embeddingText,
  splitRows,
  toVectorLiteral,
  type Embedder,
  type EmbedderDeps,
  type EmbedderOptions,
  type FeatureExtractor,
} from './embedder.js';
export { createEmbedderFromEnv } from './factory.js';
export {
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_RERANKER_MODEL,
  EMBEDDING_MODELS,
  EMBEDDING_MODEL_IDS,
  VECTOR_COLUMN_DIMENSIONS,
  type EmbeddingModelId,
  type EmbeddingModelSpec,
} from './models.js';
