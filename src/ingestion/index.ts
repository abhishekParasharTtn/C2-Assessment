import type pg from 'pg';
import type { Embedder } from '../embeddings/embedder.js';
import { buildIngestionPlan } from './plan.js';
import { persistPlan } from './repository.js';
import type { ChunkingStrategy, IngestionReport } from './types.js';

export { chunkDocument, headingNumber, slugify } from './chunker.js';
export { exclusionReason } from './exclusion.js';
export { DocumentFormatError, splitFrontMatter, validateMetadata } from './front-matter.js';
export { buildIngestionPlan } from './plan.js';
export { formatReport } from './report.js';
export { EmptyPlanError, persistPlan } from './repository.js';
export { compareVersions, isSupersededStatus, selectCurrentVersions } from './versioning.js';
export {
  CHUNKING_STRATEGIES,
  type ChunkingStrategy,
  type DocumentChunk,
  type DocumentMetadata,
  type IngestionPlan,
  type IngestionReport,
  type PlannedDocument,
} from './types.js';

/** Plans and, unless `dryRun`, writes the index. Returns the report either way. */
export async function ingestDocuments(options: {
  pool: pg.Pool | null;
  directory: string;
  strategy: ChunkingStrategy;
  dryRun?: boolean;
  /** When given, chunks of new or changed documents are embedded before they are stored. */
  embedder?: Embedder | undefined;
}): Promise<IngestionReport> {
  const plan = await buildIngestionPlan(options.directory, options.strategy);
  if (options.dryRun || options.pool === null) return plan.report;
  return {
    ...plan.report,
    persisted: await persistPlan(options.pool, plan, options.embedder),
  };
}
