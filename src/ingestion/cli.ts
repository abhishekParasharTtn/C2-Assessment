import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseEnv } from '../config/env.js';
import { createPool } from '../database/pool.js';
import { assertVectorColumnDimensions } from '../database/vector-column.js';
import { createEmbedderFromEnv } from '../embeddings/factory.js';
import {
  CHUNKING_STRATEGIES,
  ingestDocuments,
  formatReport,
  type ChunkingStrategy,
} from './index.js';

const USAGE = `Usage: npm run ingest -- [--dry-run] [--json] [--strict] [--strategy ${CHUNKING_STRATEGIES.join('|')}]

Reads Markdown documents from DOCS_DIR and (unless --dry-run) updates the database.
The default strategy comes from CHUNKING_STRATEGY.
--strict exits with code 2 if any file was rejected.`;

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'dry-run': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      strict: { type: 'boolean', default: false },
      strategy: { type: 'string' },
    },
  });
  const env = parseEnv();
  const strategy = (values.strategy ?? env.CHUNKING_STRATEGY) as ChunkingStrategy;
  if (!CHUNKING_STRATEGIES.includes(strategy)) throw new Error(USAGE);

  const dryRun = values['dry-run'];
  const pool = dryRun ? null : createPool(env.DATABASE_URL);
  try {
    const embedder = dryRun ? undefined : createEmbedderFromEnv(env);
    if (pool && embedder) {
      await assertVectorColumnDimensions(pool, embedder.dimensions, embedder.model);
    }
    const report = await ingestDocuments({
      pool,
      directory: path.resolve(env.DOCS_DIR),
      strategy,
      dryRun,
      embedder,
    });
    process.stdout.write(
      `${values.json ? JSON.stringify(report, null, 2) : formatReport(report)}\n`,
    );
    // Rejected files mean the index is incomplete; --strict lets CI treat that as a failure.
    if (values.strict && report.rejected.length > 0) process.exitCode = 2;
  } finally {
    await pool?.end();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    process.stderr.write(
      `ingestion failed: ${error instanceof Error ? error.message : 'unknown error'}\n`,
    );
    process.exit(1);
  });
}
