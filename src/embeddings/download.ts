import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCrossEncoderReranker } from '../retrieval/reranker.js';
import { createTransformersEmbedder } from './embedder.js';
import {
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_RERANKER_MODEL,
  EMBEDDING_MODEL_IDS,
  type EmbeddingModelId,
} from './models.js';

/**
 * Fetches the embedding and reranker models into the cache directory so the app can run offline.
 * The Dockerfile runs this at build time (no database is needed for that); on the host it is
 * optional, because the first ingestion and search download the models anyway.
 */
export async function downloadModels(options: {
  cacheDir: string;
  embeddingModel: EmbeddingModelId;
  rerankerModel: string;
}): Promise<void> {
  const { cacheDir } = options;
  const embedder = createTransformersEmbedder({
    model: options.embeddingModel,
    cacheDir,
    allowRemoteModels: true,
  });
  const vector = await embedder.embedQuery('model warm-up');
  if (vector.length !== embedder.dimensions)
    throw new Error('embedding warm-up returned no vector');
  process.stdout.write(`embedding model ${options.embeddingModel} ready in ${cacheDir}\n`);

  const reranker = createCrossEncoderReranker({
    model: options.rerankerModel,
    cacheDir,
    allowRemoteModels: true,
  });
  const [score] = await reranker.score('model warm-up', ['warm-up passage']);
  if (score === undefined) throw new Error('reranker warm-up returned no score');
  process.stdout.write(`reranker model ${options.rerankerModel} ready in ${cacheDir}\n`);
}

function embeddingModelFromEnv(value: string | undefined): EmbeddingModelId {
  const model = value || DEFAULT_EMBEDDING_MODEL;
  const known = EMBEDDING_MODEL_IDS.find((id) => id === model);
  if (known === undefined) {
    throw new Error(`EMBEDDING_MODEL must be one of: ${EMBEDDING_MODEL_IDS.join(', ')}`);
  }
  return known;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Deliberately reads only these variables: this runs in the image build, where no DATABASE_URL exists.
  downloadModels({
    cacheDir: process.env.EMBEDDING_CACHE_DIR || '.cache/models',
    embeddingModel: embeddingModelFromEnv(process.env.EMBEDDING_MODEL),
    rerankerModel: process.env.RERANKER_MODEL || DEFAULT_RERANKER_MODEL,
  }).catch((error: unknown) => {
    process.stderr.write(
      `model download failed: ${error instanceof Error ? error.message : 'unknown error'}\n`,
    );
    process.exit(1);
  });
}
